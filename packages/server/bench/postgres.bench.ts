// How long Postgres takes as the record (postgres.ts): copying a database in, filling the
// working copy from it at start, and what a write waits.
//
//   node --max-old-space-size=24000 packages/server/bench/postgres.bench.ts <database file> <folder for Postgres>
//
// Runs a Postgres of its own (embedded-postgres) in the folder, on this machine: over a real
// network, add the time to carry the database's size, and a few round trips to each write.
// Each part runs in a process of its own, as a server starting does: with another project held
// in memory, filling takes several times as long.

import { fork } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import EmbeddedPostgres from "embedded-postgres";
import { Db } from "../src/db.ts";
import { PgMirror } from "../src/postgres.ts";
import { Repo } from "../src/repo.ts";

const [file, dir, part] = process.argv.slice(2);
if (!file || !dir) throw new Error("postgres.bench.ts <database file> <folder for Postgres>");
const time = async <T>(what: string, f: () => T | Promise<T>): Promise<T> => {
  const t = performance.now();
  const r = await f();
  console.log(`${what}: ${((performance.now() - t) / 1000).toFixed(2)} s`);
  return r;
};

const url = "postgres://postgres:bench@127.0.0.1:54329/postgres";
const local = join(dir, "bench.sqlite");

if (part === "prepare") {
  for (const x of ["", "-wal", "-shm"]) rmSync(local + x, { force: true });
  copyFileSync(file, local);
  const db = new Db(local);
  const repo = new Repo(db);
  await time("first read of main, with no values saved", () => repo.head("main"));
  await time("validating, and saving values and checks", () => repo.background.idle());
  db.close();
  console.log(`SQLite file: ${(statSync(local).size / 1e6).toFixed(0)} MB`);
} else if (part === "copy") {
  const db = new Db(local);
  await time("copy a SQLite database to Postgres", () => PgMirror.copy(db, { url }));
  db.close();
  const plain = new Db(file); // as it came, with no values saved
  await PgMirror.copy(plain, { url, schema: "plain" });
  plain.close();
} else if (part === "values") {
  // Everyone's values saved at once, with the whole project in memory: the most that's ever sent behind people's backs.
  const work = await PgMirror.open({ url, schema: "plain", workDir: dir });
  const r = new Repo(work);
  r.head("main");
  await r.background.idle();
  const held = monitorEventLoopDelay({ resolution: 10 });
  held.enable();
  await time("sending values and checks with the project in memory", () => (work.mirror as PgMirror).flush());
  console.log(`  the server held up meanwhile: p50 ${(held.percentile(50) / 1e6).toFixed(0)} ms, p99 ${(held.percentile(99) / 1e6).toFixed(0)} ms, most ${(held.max / 1e6).toFixed(0)} ms`);
  await work.mirror!.close();
} else if (part === "sqlite") {
  const db = new Db(local);
  const r = new Repo(db);
  await time("for comparison, from the SQLite file itself: the first read of main", () => r.head("main"));
  db.close();
} else if (part === "serve") {
  const work = await time("start: fill the working copy", () => PgMirror.open({ url, log: (l) => console.log(`  ${l}`), workDir: dir }));
  const r = new Repo(work);
  await time("then the first read of main", () => r.head("main"));
  const waits: number[] = [];
  for (let i = 0; i < 300; i++) {
    work.audit("bench", "bench", { i });
    const t = performance.now();
    await work.durable();
    waits.push(performance.now() - t);
  }
  waits.sort((a, b) => a - b);
  console.log(`a small write waits: p50 ${waits[150]!.toFixed(1)} ms, p95 ${waits[285]!.toFixed(1)} ms`);
  await time("stopping", () => work.mirror!.close());
} else {
  const data = join(dir, "pgdata");
  rmSync(data, { recursive: true, force: true });
  const server = new EmbeddedPostgres({ databaseDir: data, port: 54329, user: "postgres", password: "bench", persistent: false, onLog: () => {}, onError: () => {}, initdbFlags: ["--encoding=UTF8", "--locale=C"] });
  await server.initialise();
  await server.start();
  try {
    for (const p of ["prepare", "copy", "sqlite", "serve", "values"]) {
      const [code] = (await once(fork(import.meta.filename, [file, dir, p]), "exit")) as [number];
      if (code !== 0) throw new Error(`${p} failed`);
    }
    const c = server.getPgClient();
    await c.connect();
    const size = await c.query<{ s: string }>("SELECT pg_size_pretty(pg_database_size('postgres')) AS s");
    await c.end();
    console.log(`size in Postgres: ${size.rows[0]!.s}`);
  } finally {
    await server.stop();
  }
}
process.exit(0); // a Repo's timers would keep it
