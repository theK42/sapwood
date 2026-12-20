// Postgres as the record (DESIGN §12.5). The server works on a SQLite file as always, but the
// file is scratch: it's filled from Postgres at start, and every change committed to it is sent
// on to Postgres before anyone is told of it. So the server's code stays synchronous, reads cost
// no network, and a machine whose disk is thrown away loses nothing it said was saved.
//
// What changed is noted by SQLite itself: temporary triggers on each table note the key of each
// row written, in the transaction that writes it. Sending reads those rows as they are by then,
// and puts them in Postgres in one transaction, so Postgres only ever has whole changes; changes
// made while one is being sent go together in the next.
//
// Two streams. What people did (commits, tasks, users, …) is what a response waits for. Snapshots
// and saved values are big, and can be worked out again from the rest, so they follow on their
// own connection, and nothing waits for them, except a project's first commit, which has nothing
// before it to be worked out from.
//
// One server writes at a time: it holds an advisory lock, and each taking of the lock counts up
// an epoch, which every write checks. A server that lost the lock without noticing (its network
// went, another took over) finds the epoch moved and stops.

import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import pg from "pg";
import { Db, DB_VERSION, DbVersionError, MIGRATIONS, NotSaved, type Mirror } from "./db.ts";

export interface PostgresOptions {
  /** postgres://user:password@host:port/database, with any of node-postgres's parameters (sslmode, …). */
  url: string;
  /** The Postgres schema the tables are in, made if it isn't there (default sapwood). */
  schema?: string;
  /** Where the working copy goes (default: the system's temporary folder). Needs room for the whole database. */
  workDir?: string;
  /** Said to whoever runs the server. Never has the URL in it. */
  log?: (line: string) => void;
  /** Give up at once if another server has the lock, rather than wait for it. */
  noWait?: boolean;
  /** Stops the waiting. */
  signal?: AbortSignal;
  /** It can't go on: another server took over, or Postgres refused a change. The working copy may be ahead of the record: stop. */
  fatal?: (e: Error) => void;
  /** How long a response waits for Postgres before it says the change may not be saved (default 30 s). */
  ackTimeoutMs?: number;
}

/** Whether a database is named by a Postgres URL, rather than a file. */
export const isPostgres = (db: string): boolean => /^postgres(ql)?:\/\//.test(db);

/** A Postgres URL as it can be shown: where, and no password. */
export function shown(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname}`;
  } catch {
    return "Postgres";
  }
}

/** Another server has this database, or took it over. */
export class NotTheWriter extends Error {}

type Value = string | number | null;
interface Table {
  name: string;
  cols: { name: string; int: boolean; required: boolean }[];
  /** The columns its rows are known by, and sent by. */
  key: string[];
}
interface Batch {
  table: Table;
  rows: Value[][];
  gone: Value[][];
}

/** Sent apart, as they can be worked out again: each piece once, and lists of them a commit at a time. */
const PIECES = "doc_pieces";
const LISTS = ["snapshot_pieces", "snapshot_values"];
const CACHE = new Set([PIECES, ...LISTS]);
/** Only ever added to, with a key that may be too long for Postgres to index (2.7 kB): no key there, and a row sent twice is read once. */
const APPENDED = new Set(["commit_keys"]);

const q = (name: string) => `"${name.replaceAll('"', '""')}"`;
const list = (names: string[]) => names.map(q).join(", ");
const type = (c: { int: boolean }) => (c.int ? "bigint" : "text");
const sleep = (ms: number) => new Promise<void>((go) => setTimeout(go, ms));

/** The tables as SQLite has them, so that Postgres's follow the migrations with nothing said twice. */
function tablesOf(db: Db): Table[] {
  const names = db.all<{ name: string }>("SELECT name FROM main.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid").map((r) => r.name);
  return names.map((name) => {
    const cols = db.all<{ name: string; type: string; notnull: number; pk: number }>(`PRAGMA main.table_info(${q(name)})`);
    for (const c of cols) if (c.type !== "TEXT" && c.type !== "INTEGER") throw new Error(`${name}.${c.name} is ${c.type}: Postgres gets only TEXT and INTEGER columns`);
    const key = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
    if (!key.length) throw new Error(`Table ${name} has no primary key, which sending its rows to Postgres needs`);
    return { name, key, cols: cols.map((c) => ({ name: c.name, int: c.type === "INTEGER", required: c.notnull === 1 || c.pk > 0 })) };
  });
}

/** Whether trying again may work: the connection went, or Postgres is restarting, full or failing over. */
export function passing(e: unknown): boolean {
  if (e instanceof NotTheWriter) return false;
  const code = (e as { code?: unknown }).code;
  // SQLSTATEs are five characters, with a digit; ECONNRESET and the like aren't.
  if (typeof code !== "string" || !/^(?=.*\d)[0-9A-Z]{5}$/.test(code)) return true;
  return /^(08|53|40|57P|25006)/.test(code);
}

const types: pg.CustomTypesConfig = {
  getTypeParser: ((oid: number, format?: "text") => (oid === pg.types.builtins.INT8 ? Number : pg.types.getTypeParser(oid, format))) as pg.CustomTypesConfig["getTypeParser"],
};

/**
 * A folder for a working copy, named for this process. Those a killed server left are cleared
 * away first: each is as big as the database. (One with this process's number is from before:
 * in a container, a server's number is the same each time.)
 */
function workDir(parent: string): string {
  for (const name of readdirSync(parent)) {
    const pid = /^sapwood-work-(\d+)-/.exec(name)?.[1];
    if (pid === undefined || mine.has(name)) continue;
    let alive = Number(pid) !== process.pid;
    if (alive)
      try {
        process.kill(Number(pid), 0);
      } catch (e) {
        alive = (e as { code?: string }).code !== "ESRCH";
      }
    if (!alive) rmSync(join(parent, name), { recursive: true, force: true });
  }
  const dir = mkdtempSync(join(parent, `sapwood-work-${process.pid}-`));
  mine.add(basename(dir));
  return dir;
}
/** Working copies this process made. */
const mine = new Set<string>();

export class PgMirror implements Mirror {
  private readonly opts: PostgresOptions;
  private readonly schema: string;
  private readonly log: (line: string) => void;
  private readonly ackTimeoutMs: number;
  private epoch = 0;
  private db: Db | null = null;
  private tables: Table[] = [];
  private main: pg.Client | null = null;
  private cache: pg.Client | null = null;
  /** The main connection's process in Postgres, ended when we connect again: it may not know we've gone, and holds the lock. */
  private backend: { pid: number; started: string } | null = null;

  /** Counts of what's been written here, and sent. */
  private wrote = 0;
  private sent = 0;
  private waiters: { until: number; ok: () => void; fail: (e: Error) => void }[] = [];
  private sending: Promise<void> | null = null;
  private caching: Promise<void> | null = null;
  private failure: Error | null = null;
  private closing = false;
  private lastTrouble = 0;
  private anyDirty: () => boolean = () => false;
  private onClosed: () => void = () => {};

  private constructor(opts: PostgresOptions) {
    this.opts = opts;
    this.schema = opts.schema ?? "sapwood";
    this.log = opts.log ?? (() => {});
    this.ackTimeoutMs = opts.ackTimeoutMs ?? 30_000;
  }

  // ------------------------------------------------------------ starting

  /** Take the database, and fill a working copy from it (moving it to this Sapwood's version). */
  static async open(opts: PostgresOptions): Promise<Db> {
    const m = new PgMirror(opts);
    const dir = workDir(opts.workDir ?? tmpdir());
    let db: Db | null = null;
    try {
      await m.take();
      const path = join(dir, "work.sqlite");
      const version = await m.version();
      if (version > 0) await m.fill(path, version);
      db = new Db(path, MIGRATIONS, { backup: false });
      db.sql.exec("PRAGMA synchronous = OFF"); // the record is Postgres
      if (db.migrated) {
        if (version > 0) m.log(`Moving the database from version ${version} to ${DB_VERSION}: ${db.migrated.steps.join("; ")}.`);
        await m.copyAll(db);
      }
      m.follow(db, () => rmSync(dir, { recursive: true, force: true }));
      return db;
    } catch (e) {
      db?.close();
      await m.disconnect();
      rmSync(dir, { recursive: true, force: true });
      throw e;
    }
  }

  /** Copy a whole SQLite database into Postgres, which must have no project in it. */
  static async copy(db: Db, opts: PostgresOptions): Promise<void> {
    const m = new PgMirror({ ...opts, noWait: true });
    try {
      await m.take();
      if ((await m.version()) > 0 && (await m.main!.query("SELECT 1 FROM meta WHERE key = 'initialized'")).rows.length)
        throw new Error("That Postgres database has a project already: nothing was copied");
      await m.copyAll(db);
    } finally {
      await m.disconnect();
    }
  }

  /**
   * A copy of the database as it is at one moment, in a SQLite file of its own, while a server
   * goes on using it: nothing is locked, and nothing written to the copy goes back.
   */
  static async read(opts: PostgresOptions, path: string): Promise<Db> {
    const m = new PgMirror(opts);
    try {
      m.main = await m.connect();
      const version = await m.version();
      if (version === 0) throw new Error("There is no Sapwood database there");
      await m.fill(path, version);
      return new Db(path, MIGRATIONS, { backup: false });
    } finally {
      await m.disconnect();
    }
  }

  private async connect(): Promise<pg.Client> {
    const c = new pg.Client({ connectionString: this.opts.url, application_name: "sapwood", keepAlive: true, connectionTimeoutMillis: 10_000, query_timeout: 120_000, types });
    c.on("error", () => {}); // each query fails with it; an idle one's going is seen by `end`
    try {
      await c.connect();
      await c.query(`SET search_path TO ${q(this.schema)}`);
      // So that Postgres soon lets go of the lock of a server whose machine vanished.
      await c.query("SET tcp_keepalives_idle = 15; SET tcp_keepalives_interval = 5; SET tcp_keepalives_count = 3").catch(() => {});
      return c;
    } catch (e) {
      void c.end().catch(() => {});
      throw e;
    }
  }

  /** Connect, and hold the lock: waiting for another server to let it go. */
  private async take(): Promise<void> {
    const c = (this.main = await this.connect());
    let told = false;
    while (!(await this.lock(c))) {
      if (this.opts.noWait) throw new NotTheWriter("A Sapwood server is running on that Postgres database: stop it first, or use its Admin page");
      if (!told) this.log("Another Sapwood server is running on this Postgres database: waiting for it to stop.");
      told = true;
      await sleep(500);
      this.opts.signal?.throwIfAborted();
    }
    // Asked first: making what's there already would need the right to make schemas.
    if (!(await c.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [this.schema])).rows.length) await c.query(`CREATE SCHEMA ${q(this.schema)}`);
    await c.query("CREATE TABLE IF NOT EXISTS writer (one boolean PRIMARY KEY CHECK (one), epoch bigint NOT NULL, at timestamptz NOT NULL)");
    const r = await c.query<{ epoch: number }>("INSERT INTO writer VALUES (true, 1, now()) ON CONFLICT (one) DO UPDATE SET epoch = writer.epoch + 1, at = now() RETURNING epoch");
    this.epoch = r.rows[0]!.epoch;
  }

  private async lock(c: pg.Client): Promise<boolean> {
    const r = await c.query<{ got: boolean; pid: number; started: string }>(
      "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS got, pid, backend_start::text AS started FROM pg_stat_activity WHERE pid = pg_backend_pid()",
      [`sapwood:${this.schema}`],
    );
    const { got, pid, started } = r.rows[0]!;
    if (got) this.backend = { pid, started };
    return got;
  }

  /** The version of the database in Postgres; 0 for none. */
  private async version(): Promise<number> {
    const c = this.main!;
    if (!(await c.query("SELECT 1 FROM pg_tables WHERE schemaname = $1 AND tablename = 'meta'", [this.schema])).rows.length) return 0;
    const meta = new Map((await c.query<{ key: string; value: string }>("SELECT key, value FROM meta")).rows.map((r) => [r.key, r.value]));
    const v = Number(meta.get("db_version"));
    if (!Number.isInteger(v) || v < 1) throw new DbVersionError(`The database's version is unreadable: ${meta.get("db_version")}`);
    if (v > DB_VERSION) throw new DbVersionError(`This database is at version ${v}, from Sapwood ${meta.get("db_version_by")}; this Sapwood reads up to version ${DB_VERSION}. Use a newer Sapwood.`);
    return v;
  }

  /** Make the working copy, with the tables of the version the record is at, and read every row into it. */
  private async fill(path: string, version: number): Promise<void> {
    const from = performance.now();
    const c = this.main!;
    const db = new Db(path, MIGRATIONS.slice(0, version), { backup: false });
    let size = 0;
    try {
      db.sql.exec("PRAGMA synchronous = OFF; PRAGMA foreign_keys = OFF; BEGIN");
      await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      for (const t of tablesOf(db)) {
        const cols = list(t.cols.map((x) => x.name));
        db.sql.exec(`DELETE FROM ${q(t.name)}`); // a new database has its version in it
        const add = db.sql.prepare(`INSERT OR IGNORE INTO ${q(t.name)} (${cols}) VALUES (${t.cols.map(() => "?").join(", ")})`);
        await c.query(`DECLARE rows NO SCROLL CURSOR FOR SELECT ${cols} FROM ${q(t.name)}`);
        const fetch = () => {
          const r = c.query<Value[]>({ text: `FETCH ${t.name === PIECES ? 100 : 5000} FROM rows`, rowMode: "array" });
          r.catch(() => {}); // heard when it's waited for
          return r;
        };
        // The next rows are on their way while these are written.
        for (let next = fetch(); ; ) {
          const { rows } = await next;
          if (!rows.length) break;
          next = fetch();
          for (const r of rows) {
            add.run(...r);
            for (const v of r) if (typeof v === "string") size += v.length;
          }
        }
        await c.query("CLOSE rows");
      }
      await c.query("COMMIT");
      db.sql.exec("COMMIT");
    } finally {
      db.close();
    }
    this.log(`Read the database from Postgres: ${(size / 1e6).toFixed(0)} MB in ${((performance.now() - from) / 1000).toFixed(1)} s.`);
  }

  /** Make Postgres's tables anew from the working copy's, with every row, in one transaction. */
  private async copyAll(db: Db): Promise<void> {
    const c = this.main!;
    await c.query("BEGIN");
    await this.fence(c);
    const old = await c.query<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname = $1", [this.schema]);
    const tables = tablesOf(db);
    const ours = new Set([...tables.map((t) => t.name), "snapshots"]); // (snapshots: version 1's)
    for (const { tablename } of old.rows) if (ours.has(tablename)) await c.query(`DROP TABLE ${q(tablename)}`);
    for (const t of tables) {
      await c.query(`CREATE TABLE ${q(t.name)} (${t.cols.map((x) => `${q(x.name)} ${type(x)}${x.int ? "" : ' COLLATE "C"'}${x.required ? " NOT NULL" : ""}`).join(", ")})`);
      const cols = t.cols.map((x) => x.name);
      let rows: Value[][] = [];
      let size = 0;
      for (const r of db.sql.prepare(`SELECT ${list(cols)} FROM ${q(t.name)}`).iterate() as Iterable<Record<string, Value>>) {
        const row = cols.map((x) => r[x]!);
        rows.push(row);
        for (const v of row) size += typeof v === "string" ? v.length : 8;
        if (rows.length < 5000 && size < 4e6) continue;
        await this.insert(c, t, rows);
        rows = [];
        size = 0;
      }
      if (rows.length) await this.insert(c, t, rows);
      if (!APPENDED.has(t.name)) await c.query(`ALTER TABLE ${q(t.name)} ADD PRIMARY KEY (${list(t.key)})`);
    }
    await c.query("COMMIT");
  }

  private async insert(c: pg.Client, t: Table, rows: Value[][], conflict = ""): Promise<void> {
    const into = `INSERT INTO ${q(t.name)} (${list(t.cols.map((x) => x.name))})`;
    if (t.name === PIECES) {
      // Few and long: each its own parameter, which needs no quoting as an array's do.
      const w = t.cols.length;
      await c.query(`${into} VALUES ${rows.map((_, i) => `(${t.cols.map((_, k) => `$${i * w + k + 1}`).join(", ")})`).join(", ")} ${conflict}`, rows.flat());
      return;
    }
    for (let i = 0; i < rows.length; i += 5000) {
      const some = rows.slice(i, i + 5000);
      await c.query(
        `${into} SELECT * FROM unnest(${t.cols.map((x, k) => `$${k + 1}::${type(x)}[]`).join(", ")}) ${conflict}`,
        t.cols.map((_, k) => some.map((r) => r[k]!)),
      );
    }
  }

  /** In a transaction: that this server is still the one that writes, and stays so until the transaction ends. */
  private async fence(c: pg.Client): Promise<void> {
    const r = await c.query<{ epoch: number }>("SELECT epoch FROM writer FOR SHARE");
    if (r.rows[0]?.epoch !== this.epoch) throw new NotTheWriter("Another Sapwood server has taken over this Postgres database");
  }

  // ------------------------------------------------------------ following

  /** Note what changes in the working copy from here on, and send it. */
  private follow(db: Db, onClosed: () => void): void {
    this.db = db;
    this.onClosed = onClosed;
    this.tables = tablesOf(db);
    for (const t of this.tables) {
      const key = LISTS.includes(t.name) ? ["commit_id"] : t.key;
      const dirty = q(`dirty_${t.name}`);
      const note = (row: "NEW" | "OLD") => `INSERT OR IGNORE INTO ${dirty} VALUES (${key.map((k) => `${row}.${q(k)}`).join(", ")});`;
      db.sql.exec(`
        CREATE TEMP TABLE ${dirty} (${list(key)}, PRIMARY KEY (${list(key)})) WITHOUT ROWID;
        CREATE TEMP TRIGGER ${q(`${t.name}_added`)} AFTER INSERT ON main.${q(t.name)} BEGIN ${note("NEW")} END;
        CREATE TEMP TRIGGER ${q(`${t.name}_changed`)} AFTER UPDATE ON main.${q(t.name)} BEGIN ${note("OLD")} ${note("NEW")} END;
        CREATE TEMP TRIGGER ${q(`${t.name}_removed`)} AFTER DELETE ON main.${q(t.name)} BEGIN ${note("OLD")} END;
      `);
    }
    const any = db.sql.prepare(`SELECT ${this.tables.filter((t) => !CACHE.has(t.name)).map((t) => `EXISTS (SELECT 1 FROM temp.${q(`dirty_${t.name}`)})`).join(" OR ")} AS any`);
    this.anyDirty = () => (any.get() as { any: number }).any === 1;
    db.mirror = this;
    this.watch();
  }

  /** The main connection going while idle: connect again at once, as the lock went with it. */
  private watch(): void {
    const c = this.main!;
    c.once("end", () => {
      if (this.main !== c || this.closing || this.failure) return;
      this.main = null;
      this.sending ??= this.sendAll();
    });
  }

  /** Something was committed to the working copy. */
  committed(): void {
    if (this.failure) return;
    if (this.anyDirty()) {
      this.wrote++;
      this.sending ??= this.sendAll();
    }
    this.caching ??= this.cacheAll();
  }

  /** Resolves once all that's been committed here is in Postgres (null: it is). Rejects with NotSaved. */
  durable(): Promise<void> | null {
    if (this.failure) return Promise.reject(new NotSaved(this.failure.message, true));
    if (this.sent >= this.wrote) return null;
    const until = this.wrote;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== w);
        reject(new NotSaved("Postgres isn't answering: a change just made may not be saved. Try again in a moment"));
      }, this.ackTimeoutMs);
      const w = {
        until,
        ok: () => (clearTimeout(timer), resolve()),
        fail: (e: Error) => (clearTimeout(timer), reject(new NotSaved(e.message, true))),
      };
      this.waiters.push(w);
    });
  }

  /** Take the rows changed since the last time, as they are now, from every table but the cache's. */
  private takeBatch(): Batch[] {
    const db = this.db!;
    const out: Batch[] = [];
    for (const t of this.tables) {
      if (CACHE.has(t.name)) continue;
      const dirty = `temp.${q(`dirty_${t.name}`)}`;
      if (!db.one(`SELECT 1 FROM ${dirty} LIMIT 1`)) continue;
      const on = t.key.map((k) => `t.${q(k)} = d.${q(k)}`).join(" AND ");
      const cols = t.cols.map((c) => c.name);
      // (CROSS JOIN: SQLite goes through the few changed keys, not the table.)
      const rows = db.all<Record<string, Value>>(`SELECT ${cols.map((c) => `t.${q(c)}`).join(", ")} FROM ${dirty} d CROSS JOIN main.${q(t.name)} t ON ${on}`).map((r) => cols.map((c) => r[c]!));
      const gone = db.all<Record<string, Value>>(`SELECT d.* FROM ${dirty} d WHERE NOT EXISTS (SELECT 1 FROM main.${q(t.name)} t WHERE ${on})`).map((r) => t.key.map((k) => r[k]!));
      db.sql.exec(`DELETE FROM ${dirty}`);
      out.push({ table: t, rows, gone });
    }
    return out;
  }

  private async sendAll(): Promise<void> {
    await null; // `sending` is set, and what's committed in this turn goes together
    try {
      while (!this.main || this.sent < this.wrote) {
        const upTo = this.wrote;
        const batch = this.takeBatch();
        // A first commit is nothing without its snapshot.
        const first = batch.some((b) => b.table.name === "commits" && b.rows.some((r) => r[b.table.cols.findIndex((c) => c.name === "parent")] === null));
        if (first) await (this.caching ??= this.cacheAll());
        await this.retrying(
          async () => {
            const c = this.main ?? (await this.again());
            if (batch.length) await this.send(c, batch);
          },
          () => this.drop("main"),
        );
        this.sent = upTo;
        const done = this.waiters.filter((w) => w.until <= upTo);
        this.waiters = this.waiters.filter((w) => w.until > upTo);
        for (const w of done) w.ok();
      }
    } catch (e) {
      this.fail(e as Error);
    } finally {
      this.sending = null; // in the turn the loop found nothing left
    }
  }

  private async send(c: pg.Client, batch: Batch[]): Promise<void> {
    await c.query("BEGIN");
    await this.fence(c);
    for (const { table: t, gone } of batch) {
      if (!gone.length) continue;
      const key = t.key.map((k) => t.cols.find((x) => x.name === k)!);
      await c.query(
        `DELETE FROM ${q(t.name)} t USING unnest(${key.map((k, i) => `$${i + 1}::${type(k)}[]`).join(", ")}) AS d(${list(t.key)}) WHERE ${t.key.map((k) => `t.${q(k)} = d.${q(k)}`).join(" AND ")}`,
        t.key.map((_, i) => gone.map((r) => r[i]!)),
      );
    }
    for (const { table: t, rows } of batch) {
      if (!rows.length) continue;
      const rest = t.cols.map((x) => x.name).filter((x) => !t.key.includes(x));
      const conflict = APPENDED.has(t.name) ? "" : `ON CONFLICT (${list(t.key)}) DO ${rest.length ? `UPDATE SET ${rest.map((x) => `${q(x)} = excluded.${q(x)}`).join(", ")}` : "NOTHING"}`;
      await this.insert(c, t, rows, conflict);
    }
    await c.query("COMMIT");
  }

  /** Send the snapshots and saved values: pieces first, so that a list in Postgres always has every piece it names. */
  private async cacheAll(): Promise<void> {
    await null;
    const db = this.db!;
    const pieces = this.tables.find((t) => t.name === PIECES)!;
    const lists = this.tables.filter((t) => LISTS.includes(t.name));
    const drop = () => this.drop("cache");
    const client = async () => (this.cache ??= await this.connect());
    try {
      for (;;) {
        const hashes = db.all<{ hash: string }>(`SELECT hash FROM temp.${q(`dirty_${PIECES}`)} LIMIT 100`).map((r) => r.hash);
        if (hashes.length) {
          const rows: Value[][] = [];
          let size = 0;
          for (const h of hashes) {
            const { data } = db.one<{ data: string }>("SELECT data FROM doc_pieces WHERE hash = ?", h)!;
            rows.push([h, data]);
            if ((size += data.length) > 2e6) break; // not to hold everyone else up
          }
          await this.retrying(async () => this.insert(await client(), pieces, rows, "ON CONFLICT DO NOTHING"), drop);
          const sent = db.sql.prepare(`DELETE FROM temp.${q(`dirty_${PIECES}`)} WHERE hash = ?`);
          for (const r of rows) sent.run(r[0]!);
          continue;
        }
        // No piece is left to send, so every piece a list names now, in this same turn, is there.
        let next: { t: Table; commit: string } | null = null;
        for (const t of lists) {
          const r = db.one<{ commit_id: string }>(`SELECT commit_id FROM temp.${q(`dirty_${t.name}`)} LIMIT 1`);
          if (r) next ??= { t, commit: r.commit_id };
        }
        if (!next) return;
        const { t, commit } = next;
        const cols = t.cols.map((c) => c.name);
        const rows = db.all<Record<string, Value>>(`SELECT ${list(cols)} FROM ${q(t.name)} WHERE commit_id = ?`, commit).map((r) => cols.map((c) => r[c]!));
        db.sql.prepare(`DELETE FROM temp.${q(`dirty_${t.name}`)} WHERE commit_id = ?`).run(commit);
        await this.retrying(async () => {
          const c = await client();
          await c.query("BEGIN");
          await this.fence(c);
          await c.query(`DELETE FROM ${q(t.name)} WHERE commit_id = $1`, [commit]);
          await this.insert(c, t, rows);
          await c.query("COMMIT");
        }, drop);
      }
    } catch (e) {
      this.fail(e as Error);
    } finally {
      this.caching = null;
    }
  }

  // ------------------------------------------------------------ trouble

  /** Do it until it works, or can't. What's sent is whole rows, so sending it twice is as once. */
  private async retrying(fn: () => Promise<void>, drop: () => void): Promise<void> {
    for (let wait = 100; ; wait = Math.min(wait * 2, 5000)) {
      if (this.failure) throw this.failure;
      try {
        return await fn();
      } catch (e) {
        drop();
        if (!passing(e) || this.closing) throw e;
        if (Date.now() - this.lastTrouble > 30_000) {
          this.lastTrouble = Date.now();
          this.log(`Postgres: ${(e as Error).message || (e as { code?: string }).code}. Trying again; changes wait until it answers.`);
        }
        await sleep(wait);
      }
    }
  }

  /** Connect the main connection again and take the lock back, if nobody has taken over. */
  private async again(): Promise<pg.Client> {
    const c = await this.connect();
    try {
      await this.fence(c);
      const old = this.backend;
      if (old) await c.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid = $1 AND backend_start = $2::timestamptz", [old.pid, old.started]);
      for (let n = 0; !(await this.lock(c)); n++) {
        if (n > 100) throw new Error("The lock isn't free yet");
        await sleep(100);
      }
      await this.fence(c); // another may have had it in between
    } catch (e) {
      void c.end().catch(() => {});
      throw e;
    }
    this.main = c;
    this.watch();
    return c;
  }

  private drop(which: "main" | "cache"): void {
    const c = this[which];
    this[which] = null;
    if (c) void c.end().catch(() => {});
  }

  private fail(e: Error): void {
    if (this.failure) return;
    this.failure = e;
    for (const w of this.waiters.splice(0)) w.fail(e);
    if (!this.closing) this.opts.fatal?.(e);
  }

  /** Wait until everything is in Postgres, snapshots and values too. */
  async flush(): Promise<void> {
    for (;;) {
      if (this.failure) throw this.failure;
      const now = this.sending ?? this.caching;
      if (!now) return;
      await now;
    }
  }

  private closed: Promise<void> | null = null;

  /** Send what's left (for up to `withinMs`), let the lock go, and throw the working copy away. */
  close(withinMs = 20_000): Promise<void> {
    return (this.closed ??= this.shut(withinMs));
  }

  private async shut(withinMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error("Postgres isn't answering")), withinMs)));
    try {
      await Promise.race([this.flush(), late]);
    } catch (e) {
      this.log(`Stopped before everything was sent to Postgres: ${(e as Error).message}.`);
    }
    clearTimeout(timer);
    this.closing = true;
    this.fail(new Error("The server is stopping"));
    const left = [this.sending, this.caching];
    await this.disconnect();
    await Promise.all(left);
    this.db!.close();
    this.onClosed();
  }

  private async disconnect(): Promise<void> {
    this.closing = true;
    const cs = [this.main, this.cache];
    this.main = this.cache = null;
    await Promise.all(cs.map((c) => c && Promise.race([c.end().catch(() => {}), sleep(2000)])));
  }
}
