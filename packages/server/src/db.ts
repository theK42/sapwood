// The server's SQLite database (DESIGN §12.3), through Node's built-in node:sqlite. One
// file holds the commit graph, tasks, users and tokens. Everything here is synchronous,
// so the server's writes, lands among them, happen one at a time.

import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { docFromJson, SAPWOOD_VERSION } from "@thek42/sapwood-core";
import { indexAllCommits } from "./historyIndex.ts";
import { writeSnapshot } from "./snapshots.ts";
import { defaultCore } from "./core.ts";

/**
 * The tables as of database version 1. Frozen: a change to the tables (or to the JSON stored in
 * them: ops, documents, scopes) is a new migration in MIGRATIONS, never an edit here.
 */
const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS branches (
  name TEXT PRIMARY KEY,
  parent TEXT,
  fork_commit TEXT,
  head TEXT NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  base_commit TEXT,
  base_point TEXT,
  net TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS commits (
  id TEXT PRIMARY KEY,
  branch TEXT NOT NULL,
  depth INTEGER NOT NULL,
  parent TEXT,
  parent2 TEXT,
  task INTEGER,
  author TEXT NOT NULL,
  message TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS commit_ops (
  commit_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  op TEXT NOT NULL,
  PRIMARY KEY (commit_id, seq)
);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  branch TEXT NOT NULL,
  owner TEXT NOT NULL,
  name TEXT,
  base TEXT NOT NULL,
  state TEXT NOT NULL,
  landed_commit TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS tasks_branch ON tasks (branch, state);
CREATE TABLE IF NOT EXISTS task_changes (
  task INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  ops TEXT NOT NULL,
  inverse TEXT NOT NULL,
  undone INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (task, seq)
);
CREATE TABLE IF NOT EXISTS current_tasks (
  user TEXT NOT NULL,
  branch TEXT NOT NULL,
  task INTEGER NOT NULL,
  PRIMARY KEY (user, branch)
);
CREATE TABLE IF NOT EXISTS snapshots (commit_id TEXT PRIMARY KEY, doc TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS users (login TEXT PRIMARY KEY, role TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS oauth_clients (id TEXT PRIMARY KEY, name TEXT NOT NULL, redirect_uris TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS oauth_codes (hash TEXT PRIMARY KEY, client TEXT NOT NULL, redirect_uri TEXT NOT NULL, challenge TEXT NOT NULL, login TEXT NOT NULL, expires TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS access_requests (login TEXT PRIMARY KEY, first_at TEXT NOT NULL, last_at TEXT NOT NULL, tries INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user TEXT NOT NULL,
  name TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE,
  scopes TEXT NOT NULL,
  expires TEXT,
  revoked INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL
);
`;

/**
 * A step of the database's layout: from version `to - 1` to `to`. `up` runs inside the
 * transaction that sets the new version, so a step that fails leaves the database as it was.
 * Steps are applied in order and never changed once released; a fix is a further step.
 */
export interface Migration {
  to: number;
  /** What it changes, said to whoever runs the server. */
  what: string;
  up(db: Db): void;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    to: 1,
    what: "the tables",
    up(db) {
      db.sql.exec(SCHEMA_V1);
      // Databases from before versions were kept (before 2026-12-01) have the tables, but may
      // be missing columns added since; these steps used to run on every open.
      const has = (table: string, col: string) => db.all<{ name: string }>(`PRAGMA table_info(${table})`).some((c) => c.name === col);
      // Branches' net change (2026-11-21).
      if (!has("branches", "net"))
        db.sql.exec("ALTER TABLE branches ADD COLUMN base_commit TEXT; ALTER TABLE branches ADD COLUMN base_point TEXT; ALTER TABLE branches ADD COLUMN net TEXT NOT NULL DEFAULT '[]'; UPDATE branches SET base_commit = fork_commit, base_point = fork_commit WHERE parent IS NOT NULL;");
      // A task's revision, which a browser's copy of the task is checked against (2026-11-22).
      if (!has("tasks", "rev")) db.sql.exec("ALTER TABLE tasks ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;");
      // When each token was last used (2026-11-26), for the admin page.
      if (!has("tokens", "last_used")) db.sql.exec("ALTER TABLE tokens ADD COLUMN last_used TEXT;");
      // The GitHub account a user signed in with first, by its numeric ID (logins can be renamed).
      if (!has("users", "github_id")) db.sql.exec("ALTER TABLE users ADD COLUMN github_id INTEGER; CREATE UNIQUE INDEX users_github_id ON users (github_id);");
    },
  },
  {
    to: 2,
    what: "snapshots stored in pieces, each piece once however many snapshots share it",
    up(db) {
      // DESIGN §12.4: a whole document as one string fails past about 512 MB, and a full copy at
      // every snapshot grows with the project rather than with what changed (snapshots.ts).
      db.sql.exec(`
        CREATE TABLE doc_pieces (hash TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE snapshot_pieces (commit_id TEXT NOT NULL, seq INTEGER NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (commit_id, seq));
      `);
      // Snapshots from before were whole documents; any that exist are small enough to have been one string.
      for (const r of db.all<{ commit_id: string; doc: string }>("SELECT commit_id, doc FROM snapshots")) writeSnapshot(db, r.commit_id, defaultCore().of(docFromJson(JSON.parse(r.doc))));
      db.sql.exec("DROP TABLE snapshots");
    },
  },
  {
    to: 3,
    what: "snapshots' formula values, so a project built from one needn't work them out again",
    up(db) {
      // DESIGN §12.4 step 3: lines of values in doc_pieces, listed per commit. No longer written
      // or read: the Rust core works a project's values out quicker than it would read them.
      db.sql.exec("CREATE TABLE snapshot_values (commit_id TEXT NOT NULL, seq INTEGER NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (commit_id, seq));");
    },
  },
  {
    to: 4,
    what: "each commit's inverse, so a document at an earlier commit is a later one taken back",
    up(db) {
      // The ops that take a commit back to its first parent, as a JSON list; none for commits
      // from before, or made while the parent's document wasn't at hand (Repo.addCommit).
      db.sql.exec("CREATE TABLE commit_inverses (commit_id TEXT PRIMARY KEY, ops TEXT NOT NULL);");
    },
  },
  {
    to: 5,
    what: "an index of what each commit touched, so an entity's or a cell's history needn't replay every commit",
    up(db) {
      // Keys from core's applyIndexed (`e:<id>`, `c:<sheet>|<row>|<col>`, …, `*`), each commit's
      // written as it's made; those from before are indexed now, replaying the commits once.
      db.sql.exec("CREATE TABLE commit_keys (key TEXT NOT NULL, commit_id TEXT NOT NULL, PRIMARY KEY (key, commit_id)) WITHOUT ROWID;");
      indexAllCommits(db, defaultCore());
    },
  },
  {
    to: 6,
    what: "who each user is at an OpenID Connect provider, for signing in with Okta and the like",
    up(db) {
      // A user's ID at each provider (its subject), bound at their first sign-in there, as
      // users.github_id is for GitHub; gone with the user.
      db.sql.exec(
        "CREATE TABLE user_identities (issuer TEXT NOT NULL, subject TEXT NOT NULL, login TEXT NOT NULL REFERENCES users (login) ON DELETE CASCADE, PRIMARY KEY (issuer, subject)); CREATE UNIQUE INDEX user_identities_login ON user_identities (issuer, login);",
      );
    },
  },
];

/** The database version this Sapwood reads and writes: the last migration's. */
export const DB_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.to;

/** A database this Sapwood can't open: one a newer Sapwood has moved past what it knows. */
export class DbVersionError extends Error {}

/** What opening a database did to its version. */
export interface Migrated {
  from: number;
  to: number;
  /** Each step's `what`, in order. */
  steps: string[];
  /** The copy made before the steps ran, for a database that had data in it. */
  backup?: string;
}

/**
 * Where the database's changes are sent on to, when the file is only a working copy
 * (postgres.ts): told of each transaction once it's committed here.
 */
export interface Mirror {
  committed(): void;
  /** Resolves once all that's committed is in the record; null if it is already. Rejects with NotSaved. */
  durable(): Promise<void> | null;
  /** Send what's left, then close the database and the mirror. */
  close(): Promise<void>;
}

/** A change isn't known to be in the record: yet, or (`final`) it never will be, and the server is stopping. */
export class NotSaved extends Error {
  readonly final: boolean;
  constructor(message: string, final = false) {
    super(message);
    this.final = final;
  }
}
/** Text the record can't hold. */
export class DbTextError extends Error {}

export type Row = Record<string, string | number | null>;
type Param = string | number | null;

export class Db {
  readonly sql: DatabaseSync;
  /** Set when the file is a working copy of a record kept elsewhere (Postgres). */
  mirror: Mirror | null = null;
  private depth = 0;
  /** Waiting for the transaction to commit (afterCommit). */
  private readonly committed: (() => void)[] = [];

  /** What opening it did to the database's version, if anything (a new database counts, from 0). */
  readonly migrated: Migrated | undefined;

  /**
   * Open (or create) the database file; ":memory:" for tests. A database at an older version
   * is moved to DB_VERSION, after a copy of it is made beside it (`<file>.v<n>.bak`); one at a
   * newer version is refused with a DbVersionError. `backup: false` makes no copy.
   */
  constructor(path: string, migrations: readonly Migration[] = MIGRATIONS, opts: { backup?: boolean } = {}) {
    this.sql = new DatabaseSync(path);
    try {
      this.sql.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
      this.migrated = this.migrate(path, migrations, opts.backup ?? true);
    } catch (e) {
      this.sql.close();
      throw e;
    }
  }

  private migrate(path: string, migrations: readonly Migration[], copy: boolean): Migrated | undefined {
    const latest = migrations[migrations.length - 1]!.to;
    const table = (name: string) => this.one("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name) !== undefined;
    const stored = table("meta") ? this.meta("db_version") : undefined;
    // No version kept: a new database (0), or one from before versions were kept, which
    // migration 1 brings up to date in place.
    const from = stored !== undefined ? Number(stored) : 0;
    if (!Number.isInteger(from) || from < 0) throw new DbVersionError(`The database's version is unreadable: ${stored}`);
    if (from > latest) {
      const by = this.meta("db_version_by");
      throw new DbVersionError(
        `This database is at version ${from}${by ? `, from Sapwood ${by}` : ""}; this Sapwood (${SAPWOOD_VERSION}) reads up to version ${latest}. Use a newer Sapwood.`,
      );
    }
    if (from === latest) return undefined;
    const steps = migrations.filter((m) => m.to > from);
    let backup: string | undefined;
    if (copy && from > 0 && path !== ":memory:" && path !== "") {
      // VACUUM INTO can't run in a transaction, and makes a consistent copy while others read.
      // A copy left by an earlier try that failed is kept; this one takes the next name.
      backup = `${path}.v${from}.bak`;
      for (let n = 2; existsSync(backup); n++) backup = `${path}.v${from}-${n}.bak`;
      this.backupTo(backup);
    }
    this.tx(() => {
      for (const m of steps) m.up(this);
      this.setMeta("db_version", String(latest));
      this.setMeta("db_version_by", SAPWOOD_VERSION);
    });
    return { from, to: latest, steps: steps.map((m) => m.what), ...(backup !== undefined && { backup }) };
  }

  all<T = Row>(query: string, ...params: Param[]): T[] {
    return this.sql.prepare(query).all(...params) as T[];
  }

  one<T = Row>(query: string, ...params: Param[]): T | undefined {
    return this.sql.prepare(query).get(...params) as T | undefined;
  }

  run(query: string, ...params: Param[]): { changes: number; lastInsertRowid: number } {
    // Postgres's text can't have a NUL in it: refused here, where it's one request's error.
    if (this.mirror && params.some((p) => typeof p === "string" && p.includes("\0"))) throw new DbTextError("Text can't have a NUL character in it");
    const r = this.sql.prepare(query).run(...params);
    if (this.depth === 0) this.mirror?.committed();
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  }

  /** Run `fn` in one transaction: all of it is written, or none. Nests. */
  tx<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.sql.exec("BEGIN IMMEDIATE");
    this.depth++;
    let out: T;
    try {
      out = fn();
      this.sql.exec("COMMIT");
    } catch (e) {
      this.sql.exec("ROLLBACK");
      this.committed.length = 0;
      throw e;
    } finally {
      this.depth--;
    }
    this.mirror?.committed();
    for (const f of this.committed.splice(0)) f();
    return out;
  }

  /** Run `fn` once what's being written now is committed: now, outside a transaction; never, if it's rolled back. */
  afterCommit(fn: () => void): void {
    if (this.depth > 0) this.committed.push(fn);
    else fn();
  }

  /** Resolves once all that's written is sure to last: null, nearly always, as without a mirror it is. */
  durable(): Promise<void> | null {
    return this.mirror?.durable() ?? null;
  }

  /**
   * Copy the database to a new file, as it is at one moment, while others go on reading and
   * writing (VACUUM INTO). The file must not exist yet. Not inside a transaction.
   */
  backupTo(path: string): void {
    if (existsSync(path)) throw new Error(`${path} exists already: back up to a new file`);
    this.sql.exec(`VACUUM INTO '${path.replaceAll("'", "''")}'`);
  }

  meta(key: string): string | undefined {
    return this.one<{ value: string }>("SELECT value FROM meta WHERE key = ?", key)?.value;
  }

  setMeta(key: string, value: string): void {
    this.run("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, value);
  }

  audit(actor: string, action: string, detail: unknown): void {
    this.run("INSERT INTO audit (at, actor, action, detail) VALUES (?, ?, ?, ?)", now(), actor, action, JSON.stringify(detail));
  }

  close(): void {
    this.closed = true;
    this.sql.close();
  }

  private closed = false;

  /** Whether it's still open (work finishing in the background after it's closed finds it isn't). */
  get open(): boolean {
    return !this.closed;
  }
}

export const now = (): string => new Date().toISOString();
