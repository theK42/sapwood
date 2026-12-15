// Postgres as the record (postgres.ts), against a real Postgres, which these tests start for
// themselves (embedded-postgres, a development dependency).

import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, connect, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { docsEqual, Sapwood } from "@thek42/sapwood-core";
import { runAdmin, type Running } from "./admin.ts";
import { Auth } from "./auth.ts";
import { Db, DB_VERSION, DbVersionError, MIGRATIONS, NotSaved } from "./db.ts";
import { Events } from "./events.ts";
import { PROJECT, SCHEMA } from "./fixtures.ts";
import { createApp } from "./http.ts";
import { NotTheWriter, passing, PgMirror, shown, type PostgresOptions } from "./postgres.ts";
import { Repo } from "./repo.ts";

const freePort = () =>
  new Promise<number>((go) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => go(port));
    });
  });

let dir: string;
let server: EmbeddedPostgres;
let port: number;
let url: string;
let admin: pg.Client;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "sapwood-pg-"));
  port = await freePort();
  server = new EmbeddedPostgres({ databaseDir: join(dir, "data"), port, user: "postgres", password: "test", persistent: false, onLog: () => {}, onError: () => {}, initdbFlags: ["--encoding=UTF8", "--locale=C"] });
  await server.initialise();
  await server.start();
  url = `postgres://postgres:test@127.0.0.1:${port}/postgres`;
  admin = new pg.Client(url);
  admin.on("error", () => {});
  await admin.connect();
}, 120_000);

afterAll(async () => {
  await admin?.end();
  await server?.stop();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}, 60_000);

const opened: Db[] = [];
const toClose: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of toClose.splice(0).reverse()) await f();
  for (const db of opened.splice(0)) await db.mirror!.close();
});

let schemas = 0;
const fresh = () => `s${++schemas}`;
const open = async (schema: string, opts: Partial<PostgresOptions> = {}) => {
  const db = await PgMirror.open({ url, schema, noWait: true, workDir: dir, ...opts });
  opened.push(db);
  return db;
};
const close = async (db: Db) => {
  opened.splice(opened.indexOf(db), 1);
  await db.mirror!.close();
};
/** Every row of every table, as text, in order. */
const contents = (db: Db) => {
  const names = db.all<{ name: string }>("SELECT name FROM main.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => r.name);
  return Object.fromEntries(names.map((n) => [n, db.all(`SELECT * FROM "${n}"`).map((r) => JSON.stringify(Object.entries(r).sort())).sort()]));
};
const started = (db: Db, opts = {}) => {
  new Auth(db).addUser("ada", "admin", "test");
  const repo = new Repo(db, opts);
  repo.init(Sapwood.load(SCHEMA, PROJECT).doc, "ada");
  return repo;
};
/** Make, change and land a task. */
const land = (repo: Repo, n: number) => {
  const t = repo.createTask("main", "ada");
  repo.write(t.id, "ada", (s) => s.set("w1", { damage: n }));
  return repo.land(t.id, "ada", { message: `damage ${n}` });
};

describe("Postgres as the record", () => {
  it("a server started again, on an empty disk, has everything", async () => {
    const schema = fresh();
    const db = await open(schema);
    const repo = started(db, { snapshotEvery: 3 });
    for (let i = 1; i <= 7; i++) land(repo, i);
    repo.createBranch("side", "main", "ada");
    const t = repo.createTask("side", "ada");
    repo.write(t.id, "ada", (s) => s.set("a1", { speed: 5 }));
    repo.write(t.id, "ada", (s) => s.set("a1", { speed: 6 }));
    repo.undo(t.id, "ada");
    const token = new Auth(db).createToken("ada", { name: "x", scopes: {}, expires: null }, "ada").token;
    await (db.mirror as PgMirror).flush();
    const was = contents(db);
    const doc = repo.stateAt(repo.branch("main").head);
    await close(db);
    expect(readdirSync(dir).filter((f) => f.startsWith("sapwood-work-"))).toEqual([]); // the working copy is gone

    const again = await open(schema);
    expect(contents(again)).toEqual(was);
    const repo2 = new Repo(again);
    expect(docsEqual(repo2.stateAt(repo2.branch("main").head), doc)).toBe(true);
    expect(repo2.head("main").get("w1").damage).toBe(7);
    expect(repo2.view(t.id).get("a1").speed).toBe(5);
    expect(new Auth(again).authenticate(token)?.login).toBe("ada");
    // Numbers go on from where they were.
    expect(repo2.createTask("main", "ada").id).toBe(t.id + 1);
  });

  it("removals get there, and what's taken back never does", async () => {
    const schema = fresh();
    const db = await open(schema);
    const auth = new Auth(db);
    started(db);
    auth.addUser("bob", "editor", "ada");
    db.run("INSERT INTO user_identities (issuer, subject, login) VALUES ('i', 's', 'bob')");
    await db.durable();
    auth.removeUser("bob", "ada"); // its identity goes with it, by the foreign key
    expect(() => db.tx(() => {
      auth.addUser("eve", "admin", "ada");
      throw new Error("no");
    })).toThrow("no");
    await db.durable();
    const { rows } = await admin.query(`SELECT login FROM ${schema}.users`);
    expect(rows).toEqual([{ login: "ada" }]);
    expect((await admin.query(`SELECT * FROM ${schema}.user_identities`)).rows).toEqual([]);
  });

  it("a crash loses nothing that was said to be saved, snapshots or not", async () => {
    const schema = fresh();
    const db = await open(schema);
    const repo = started(db, { snapshotEvery: 2 });
    for (let i = 1; i <= 5; i++) land(repo, i);
    await db.durable(); // not flush: snapshots may still be on their way
    // As a crash leaves it: a copy read while the first still runs.
    const path = join(dir, `${schema}.sqlite`);
    const copy = await PgMirror.read({ url, schema }, path);
    const r = new Repo(copy);
    expect(r.head("main").get("w1").damage).toBe(5);
    expect(r.branch("main").head).toBe(repo.branch("main").head);
    // Every list of pieces has its pieces.
    expect(copy.all("SELECT * FROM snapshot_pieces s WHERE NOT EXISTS (SELECT 1 FROM doc_pieces p WHERE p.hash = s.hash)")).toEqual([]);
    copy.close();
  });

  it("clears away the working copies of servers that were killed, and no others", async () => {
    const work = mkdtempSync(join(dir, "work-"));
    for (const n of [`sapwood-work-${process.pid}-old`, "sapwood-work-999999999-old", `sapwood-work-${process.ppid}-live`, "other"]) mkdirSync(join(work, n));
    const db = await open(fresh(), { workDir: work });
    const db2 = await open(fresh(), { workDir: work });
    expect(readdirSync(work).sort()).toEqual([expect.stringMatching(/^other$/), ...[expect.any(String), expect.any(String), expect.any(String)]]);
    expect(readdirSync(work)).toContain(`sapwood-work-${process.ppid}-live`);
    await close(db);
    await close(db2);
    expect(readdirSync(work).sort()).toEqual(["other", `sapwood-work-${process.ppid}-live`]);
  });

  it("text of every kind comes back the same; a NUL is refused as the request's mistake", async () => {
    const schema = fresh();
    const db = await open(schema);
    const odd = ['{"a","b\\"}', "NULL", "", "é 漢字 😀", "line\nbreak\ttab \\N \\\\", "'; DROP TABLE users; --"];
    for (const [i, t] of odd.entries()) db.setMeta(`odd${i}`, t);
    expect(() => db.setMeta("nul", "a\0b")).toThrow("NUL");
    const was = contents(db);
    await close(db);
    expect(contents(await open(schema))).toEqual(was);
  });

  it("only one server has it at a time: another waits, then goes on from there", async () => {
    const schema = fresh();
    const db = await open(schema);
    const repo = started(db);
    await expect(open(schema)).rejects.toThrow(NotTheWriter);
    const lines: string[] = [];
    const next = open(schema, { noWait: false, log: (l) => lines.push(l) });
    await expect.poll(() => lines).toContain("Another Sapwood server is running on this Postgres database: waiting for it to stop.");
    land(repo, 42);
    await close(db);
    expect(new Repo(await next).head("main").get("w1").damage).toBe(42);
  });

  it("a server that was taken over can't write, and stops", async () => {
    const schema = fresh();
    let stopped: Error | null = null;
    const db = await open(schema, { fatal: (e) => (stopped = e) });
    started(db);
    await (db.mirror as PgMirror).flush();
    await admin.query(`UPDATE ${schema}.writer SET epoch = epoch + 1`); // as another taking over does
    db.setMeta("late", "1");
    await expect(db.durable()).rejects.toThrow(NotSaved);
    expect(stopped).toBeInstanceOf(NotTheWriter);
    expect((await admin.query(`SELECT 1 FROM ${schema}.meta WHERE key = 'late'`)).rows).toEqual([]);
    await expect(db.durable()).rejects.toMatchObject({ final: true });
  });

  it("connections cut while idle, and while writing, are made again and nothing is lost", async () => {
    const schema = fresh();
    const db = await open(schema);
    const cut = () => admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'sapwood'");
    const repo = started(db, { snapshotEvery: 2 });
    for (let i = 1; i <= 12; i++) {
      land(repo, i);
      if (i % 2) await cut();
      else await db.durable();
    }
    await (db.mirror as PgMirror).flush();
    await cut();
    // Idle, it takes the lock back by itself.
    await expect.poll(async () => (await admin.query("SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE locktype = 'advisory' AND application_name = 'sapwood'")).rows.length, { timeout: 5000 }).toBe(1);
    const was = contents(db);
    await close(db);
    expect(contents(await open(schema))).toEqual(was);
  });

  it("moves an older database to this version, in Postgres too", async () => {
    const schema = fresh();
    const file = join(dir, `${schema}-old.sqlite`);
    const old = new Db(file, MIGRATIONS.slice(0, 4));
    old.run("INSERT INTO users (login, role, created_at) VALUES ('ada', 'admin', 'then')");
    await PgMirror.copy(old, { url, schema });
    old.close();
    const lines: string[] = [];
    const db = await open(schema, { log: (l) => lines.push(l) });
    expect(lines.join()).toContain(`from version 4 to ${DB_VERSION}`);
    expect(db.one("SELECT login FROM users")).toEqual({ login: "ada" });
    expect((await admin.query(`SELECT value FROM ${schema}.meta WHERE key = 'db_version'`)).rows).toEqual([{ value: String(DB_VERSION) }]);
    expect((await admin.query(`SELECT * FROM ${schema}.commit_keys`)).rows).toEqual([]);
  });

  it("refuses a database a newer Sapwood moved forward, and leaves it alone", async () => {
    const schema = fresh();
    await close(await open(schema));
    await admin.query(`UPDATE ${schema}.meta SET value = '99' WHERE key = 'db_version'`);
    await expect(open(schema)).rejects.toThrow(DbVersionError);
    expect((await admin.query(`SELECT value FROM ${schema}.meta WHERE key = 'db_version'`)).rows).toEqual([{ value: "99" }]);
  });

  it("knows what may pass from what won't", () => {
    expect(passing(Object.assign(new Error(), { code: "ECONNRESET" }))).toBe(true);
    expect(passing(new Error("Connection terminated unexpectedly"))).toBe(true);
    expect(passing(Object.assign(new Error(), { code: "57P01" }))).toBe(true);
    expect(passing(Object.assign(new Error(), { code: "23505" }))).toBe(false);
    expect(passing(new NotTheWriter())).toBe(false);
    expect(shown("postgres://me:secret@db.example:5432/game?sslmode=require")).toBe("db.example:5432/game");
  });
});

/** A connection to Postgres that can be held up, as a network may. */
async function line(): Promise<{ url: string; hold(): void; go(): void }> {
  const pairs: [Socket, Socket][] = [];
  let held = false;
  const proxy: Server = createServer((a) => {
    const b = connect(port, "127.0.0.1");
    pairs.push([a, b]);
    for (const [x, y] of [[a, b], [b, a]] as const) {
      x.on("data", (d) => y.write(d));
      x.on("error", () => {});
      x.on("close", () => y.destroy());
      if (held) x.pause();
    }
  });
  const at = await new Promise<number>((go) => proxy.listen(0, "127.0.0.1", () => go((proxy.address() as { port: number }).port)));
  const set = (h: boolean) => {
    held = h;
    for (const p of pairs) for (const s of p) if (h) s.pause(); else s.resume();
  };
  toClose.push(() => {
    for (const p of pairs) for (const s of p) s.destroy();
    proxy.close();
  });
  return { url: `postgres://postgres:test@127.0.0.1:${at}/postgres`, hold: () => set(true), go: () => set(false) };
}

describe("what people are told", () => {
  const serving = async (opts: Partial<PostgresOptions> = {}) => {
    const l = await line();
    const db = await open(fresh(), { url: l.url, ...opts });
    const repo = started(db);
    const auth = new Auth(db);
    const { token } = auth.createToken("ada", { name: "x", scopes: {}, expires: null }, "ada");
    await (db.mirror as PgMirror).flush();
    const events = new Events(repo, auth);
    toClose.unshift(() => l.go()); // (run last: what's left can be sent)
    toClose.push(() => events.stop());
    const app = createApp(repo, auth, { events });
    const ask = (path: string, body?: unknown) =>
      app.request(path, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const me = auth.authenticate(token)!;
    await (db.mirror as PgMirror).flush();
    return { ...l, db, repo, events, ask, token, me };
  };

  it("an answer, and an event, wait until the change is in Postgres", async () => {
    const s = await serving();
    const heard: string[] = [];
    s.events.add({ token: s.token, principal: s.me, branches: null, send: (t) => heard.push((JSON.parse(t) as { type: string }).type), close: () => {} });
    s.hold();
    let answered = false;
    const r = Promise.resolve(s.ask("/api/branches", { name: "side", from: "main" })).then((x) => ((answered = true), x));
    await new Promise((go) => setTimeout(go, 300));
    expect(s.repo.branch("side").name).toBe("side"); // made here,
    expect(answered).toBe(false); // but nobody's told,
    expect(heard).toEqual(["hello"]);
    expect((await s.ask("/healthz")).status).toBe(200); // and the server is well
    s.go();
    expect((await r).status).toBe(201);
    await expect.poll(() => heard).toContain("branch");
  });

  it("with Postgres away too long, says the change may not be saved; it's saved once it's back", async () => {
    const s = await serving({ ackTimeoutMs: 200 });
    s.hold();
    const r = await s.ask("/api/branches", { name: "side", from: "main" });
    expect(r.status).toBe(503);
    expect(await r.json()).toMatchObject({ error: { code: "not-saved" } });
    s.go();
    await (s.db.mirror as PgMirror).flush();
    expect((await s.ask("/api/branches")).status).toBe(200);
  });
});

describe("sapwood-server on Postgres", () => {
  const command = async (schema: string, ...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const exits: number[] = [];
    const r = await runAdmin(argv, { cwd: dir, env: { SAPWOOD_DB: url, SAPWOOD_DB_SCHEMA: schema, SAPWOOD_WORK_DIR: dir }, out: (l) => out.push(l), err: (l) => err.push(l), exit: (c) => exits.push(c) });
    return { r, out, err, exits };
  };

  it("init, users, tokens, serve and backup", async () => {
    const schema = fresh();
    writeFileSync(join(dir, "schema.yaml"), SCHEMA);
    writeFileSync(join(dir, "project.yaml"), PROJECT);
    expect((await command(schema, "init", "--admin", "ada", "--schema", "schema.yaml", "--from", "project.yaml")).r).toBe(0);
    expect((await command(schema, "init", "--admin", "ada")).r).toBe(1); // already started
    const token = (await command(schema, "token", "ada", "--name", "x")).out.at(-1)!;
    expect(token).toMatch(/^swd_/);

    const at = await freePort();
    const s = await command(schema, "serve", "--port", String(at));
    const running = s.r as Running;
    const get = (path: string) => fetch(`http://127.0.0.1:${at}${path}`, { headers: { authorization: `Bearer ${token}` } });
    try {
      expect(await (await get("/healthz")).json()).toMatchObject({ ok: true }); // from the start
      await running.ready;
      expect(((await (await get("/api/branches/main/entities/w1")).json()) as { damage: number }).damage).toBe(10);
      expect(s.out.join("\n")).not.toContain("postgres:test"); // no password is said
      const u = await command(schema, "user", "add", "bob", "--role", "editor");
      expect(u).toMatchObject({ r: 1, err: [expect.stringContaining("A Sapwood server is running on that Postgres database")] });
      const b = await command(schema, "backup", `${schema}-copy.sqlite`, "--verify");
      expect(b.r).toBe(0);
      expect(b.out.at(-1)).toContain("its branch matches the database (1 commits");
    } finally {
      await running.close();
    }
    const copy = new Db(join(dir, `${schema}-copy.sqlite`));
    expect(new Repo(copy).head("main").get("w1").damage).toBe(10);
    copy.close();

    // And back into another, from the file.
    const other = fresh();
    expect((await command(other, "copy", url, "--db", `${schema}-copy.sqlite`)).r).toBe(0);
    expect((await command(other, "copy", url, "--db", `${schema}-copy.sqlite`)).err.join()).toContain("has a project already");
    expect((await command(other, "user", "add", "bob", "--role", "editor")).out.at(-1)).toBe("Added bob as editor.");
  });

  it("serve without a project says so and ends", async () => {
    const s = await command(fresh(), "serve", "--port", String(await freePort()));
    await (s.r as Running).ready;
    expect(s.exits).toEqual([1]);
    expect(s.err.join()).toContain("run sapwood-server init first");
  });
});
