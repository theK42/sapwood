// A load test: a team at work on one large project, through a real server, over HTTP.
//
//   node packages/server/bench/load.ts setup <dir> [rows] [formula share]
//   node packages/server/bench/load.ts run <dir> [--minutes 10] [--speed 1] [--branches 3] [--hot 0] [--profile seconds] [--heap 24000] [--port 8431] [--node "<node flags>"] [--rust on|check]
//
// setup makes the project (core's generated large project), its users and their tokens in <dir>.
// run starts a server on it (memory and event-loop delay logged by memlog.ts), waits for its
// first read and validation, then lets the team loose for --minutes and reports what each kind
// of request took, how long the server was held up, and its memory.
//
// The team, and how often each does what at a busy hour (mean seconds between; --speed divides
// them all). Writers aren't here: they don't use it.
//
//   release managers (3)   web: scroll, edit, search; land their task every 15 min
//   content designers (10) web: scroll, edit often, search, search cells; land every 20 min
//   system designers (3)   web: scroll a lot, edit now and then, search cells
//   artists (10)           CLI: a few new entities every 6 min, validate, land every third time
//   engineers (8)          search, entities, references, queries; --branches of them on a branch
//                          of their own, adding throwaway entities there
//   product managers (5)   MCP: queries, now and then an entity or two
//   QA and producers (10)  view and search only, at the head
//
// Every web user's view is read again when a task lands (as the web app does on the event).
// --rust on has the Rust core hold the projects (serve --rust on); check has it check reads of
// branches: differences and failures it logs are listed at the end.
// --hot N puts a quarter of web edits on the first N rows of one sheet, so tasks conflict.

import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { definitionFileDoc, writeLinesSync } from "@thek42/sapwood-core/node";
import { LARGE_SCHEMA, largeRowLines } from "../../core/src/testing/large.ts";
import { Auth } from "../src/auth.ts";
import { Db } from "../src/db.ts";
import { Repo } from "../src/repo.ts";
import type { RustStatus } from "../src/rustreads.ts";

type Role = "viewer" | "editor" | "developer";
interface Persona {
  kind: string;
  count: number;
  role: Role;
}
const TEAM: Persona[] = [
  { kind: "release", count: 3, role: "editor" },
  { kind: "content", count: 10, role: "editor" },
  { kind: "system", count: 3, role: "editor" },
  { kind: "artist", count: 10, role: "editor" },
  { kind: "engineer", count: 8, role: "developer" },
  { kind: "pm", count: 5, role: "editor" },
  { kind: "viewer", count: 10, role: "viewer" },
];

const [cmd, dirArg] = process.argv.slice(2);
if ((cmd !== "setup" && cmd !== "run") || !dirArg) {
  console.error("load.ts setup <dir> [rows] [formula share] | run <dir> [--minutes] [--speed] [--branches] [--heap] [--port]");
  process.exit(2);
}
const dir = resolve(dirArg);
const flag = (name: string, dflt: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? dflt : Number(process.argv[i + 1]);
};

// ------------------------------------------------------------ setup

function setup(): void {
  const pos = process.argv.slice(4).filter((a) => !a.startsWith("--"));
  const rows = Number(pos[0] ?? 2_000_000), formulas = Number(pos[1] ?? 0.2);
  mkdirSync(dir, { recursive: true });
  const db = join(dir, "load.sqlite");
  if (existsSync(db)) throw new Error(`${db} is there already`);
  const t = performance.now();
  const rowsFile = join(dir, "rows.jsonl");
  writeLinesSync(rowsFile, largeRowLines({ rows, formulas }));
  const d = new Db(db);
  const auth = new Auth(d);
  auth.addUser("admin", "admin", "load");
  new Repo(d).init(definitionFileDoc(LARGE_SCHEMA, rowsFile), "admin");
  const tokens: Record<string, { kind: string; token: string }> = {};
  for (const p of TEAM)
    for (let i = 1; i <= p.count; i++) {
      const login = `${p.kind}${i}`;
      auth.addUser(login, p.role, "load");
      tokens[login] = { kind: p.kind, token: auth.createToken(login, { name: "load", scopes: {}, expires: null }, "load").token };
    }
  d.close();
  writeFileSync(join(dir, "tokens.json"), JSON.stringify(tokens));
  console.log(`${rows} rows, ${formulas * 100}% formulas, ${Object.keys(tokens).length} users: ${((performance.now() - t) / 1000).toFixed(0)} s`);
}

// ------------------------------------------------------------ run

interface Stat {
  ms: number[];
  errors: Map<string, number>;
}

async function run(): Promise<void> {
  const minutes = flag("minutes", 10), speed = flag("speed", 1), branches = flag("branches", 3), heap = flag("heap", 24000), port = flag("port", 8431), hot = flag("hot", 0), profile = flag("profile", 0);
  const base = `http://127.0.0.1:${port}`;
  const nodeFlags = process.argv.includes("--node") ? (process.argv[process.argv.indexOf("--node") + 1] ?? "").split(" ").filter(Boolean) : [];
  const rust = process.argv.includes("--rust") ? process.argv[process.argv.indexOf("--rust") + 1] : undefined;
  const tokens = JSON.parse(readFileSync(join(dir, "tokens.json"), "utf8")) as Record<string, { kind: string; token: string }>;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const memlog = join(dir, `mem-${stamp}.jsonl`);
  const out = join(dir, `run-${stamp}.txt`);
  const say = (s: string) => (console.log(s), appendFileSync(out, s + "\n"));
  say(`speed ${speed}, ${minutes} min, ${branches} engineer branches, heap ${heap} MB${rust ? `, the Rust core ${rust}` : ""}${nodeFlags.length ? `, node ${nodeFlags.join(" ")}` : ""}${hot ? `, a quarter of web edits on the first ${hot} rows of a sheet` : ""}`);

  let admin = "";
  if (rust) {
    // To ask what the Rust core did, at the end.
    const d = new Db(join(dir, "load.sqlite"));
    admin = new Auth(d).createToken("admin", { name: "load", expires: new Date(Date.now() + 86_400_000).toISOString() }, "load").token;
    d.close();
  }
  const server: ChildProcess = spawn(
    process.execPath,
    [`--max-old-space-size=${heap}`, ...nodeFlags, "--import", pathToFileURL(join(import.meta.dirname, "memlog.ts")).href, join(import.meta.dirname, "../src/main.ts"), "serve", ...(rust ? ["--rust", rust] : []), "--port", String(port), "--db", join(dir, "load.sqlite")],
    { env: { ...process.env, SAPWOOD_MEMLOG: memlog, ...(profile ? { SAPWOOD_PROFILE: `${join(dir, `cpu-${stamp}.cpuprofile`)}:${profile}` } : {}) }, stdio: ["ignore", "pipe", "pipe"] },
  );
  const serverLog = join(dir, `server-${stamp}.txt`);
  server.stdout!.on("data", (b) => appendFileSync(serverLog, b));
  server.stderr!.on("data", (b) => appendFileSync(serverLog, b));
  let serverExit: string | null = null;
  server.on("exit", (code, sig) => (serverExit = `server exited: ${code ?? sig}`));

  const stats = new Map<string, Stat>();
  /** What the server said, for each kind of refusal: the first few, with when and what was sent. */
  const why = new Map<string, string[]>();
  const t00 = performance.now();
  const record = (label: string, ms: number, error?: string) => {
    let s = stats.get(label);
    if (!s) stats.set(label, (s = { ms: [], errors: new Map() }));
    if (error) s.errors.set(error, (s.errors.get(error) ?? 0) + 1);
    else s.ms.push(ms);
  };
  let stopping = false;
  /** A request as a user; its time recorded under `label`. Throws on an error answer (after recording it). */
  async function call<T = unknown>(login: string, label: string, method: string, path: string, body?: unknown): Promise<T> {
    const t = performance.now();
    let res: Response;
    try {
      res = await fetch(base + path, {
        method,
        headers: { authorization: `Bearer ${tokens[login]!.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (e) {
      // What went wrong underneath (fetch says only "fetch failed"): the socket's error code or message.
      const cause = (e as { cause?: { code?: string; message?: string } }).cause;
      record(label, 0, `fetch: ${(e as Error).message}${cause ? ` (${cause.code ?? cause.message})` : ""}`);
      throw Object.assign(e as Error, { recorded: true });
    }
    const text = await res.text();
    const ms = performance.now() - t;
    if (!res.ok) {
      let code = String(res.status);
      let message = text.slice(0, 300);
      try {
        const e = (JSON.parse(text) as { error: { code: string; message?: string } }).error;
        code += ` ${e.code}`;
        message = e.message ?? message;
      } catch {}
      record(label, ms, code);
      const seen = why.get(`${label}: ${code}`) ?? [];
      const sent = body === undefined ? "" : ` (sent ${JSON.stringify(body).slice(0, 300)})`;
      if (seen.length < 5) seen.push(`at ${((performance.now() - t00) / 1000).toFixed(0)} s, ${login}, ${method} ${path}: ${message}${sent}`);
      why.set(`${label}: ${code}`, seen);
      throw Object.assign(new Error(`${label}: ${code}`), { recorded: true });
    }
    record(label, ms);
    return (text ? JSON.parse(text) : null) as T;
  }

  // The server, up.
  const t0 = performance.now();
  for (;;) {
    if (serverExit) throw new Error(serverExit);
    try {
      if ((await fetch(`${base}/healthz`)).ok) break;
    } catch {}
    await sleep(200);
  }
  say(`server up: ${s(performance.now() - t0)}`);
  // Its head read and validated, as the first user to come would wait for.
  const t1 = performance.now();
  let outline: Outline;
  for (;;) {
    outline = await call<Outline>(Object.keys(tokens)[0]!, "warm: head outline", "GET", "/api/branches/main/outline");
    if (!("validating" in outline.validation)) break;
    await sleep(1000);
  }
  say(`head read and validated: ${s(performance.now() - t1)}`);
  stats.clear();

  const sheets = outline.doc.sheets.map((x) => ({ id: x.id, name: x.name, rows: outline.rows[x.id] ?? 0, cols: x.cols.order }));
  const shape = outline.shape;
  const sheetOf = (prefix: string) => pick(sheets.filter((x) => x.name.startsWith(prefix)));
  const hotSheet = sheets.find((x) => x.name === "Items1") ?? sheets[0]!;
  const count = (type: string) => outline.types[type] ?? 0;

  // Web users read their view again when a task lands, as the event makes the web app do.
  const landed = new Set<() => void>();
  const announce = () => {
    for (const f of landed) f();
  };

  const wait = (mean: number) => sleep(Math.min(-Math.log(1 - Math.random()) * mean, mean * 4) * (1000 / speed));
  /** Do `fn` every `mean` seconds or so (at random), until the end. */
  const every = async (mean: number, fn: () => Promise<unknown>) => {
    await wait(mean); // users don't all start at once
    while (!stopping) {
      try {
        await fn();
      } catch (e) {
        if (!(e as { recorded?: boolean }).recorded) record("(the load test's own error)", 0, (e as Error).message);
      }
      await wait(mean);
    }
  };

  /** A web user's place: their current task, its view, a sheet they're on. */
  async function webUser(login: string, branch: string, o: { edit: number; land: number | null; cells: number; scroll: number }): Promise<void> {
    let task = (await call<Task | null>(login, "task: current", "GET", `/api/branches/${branch}/tasks/current`)) ?? (await call<Task>(login, "task: new", "POST", `/api/branches/${branch}/tasks`, {}));
    let sheet = pick(sheets);
    // The rows last read, with their sheet: `sheet` may change while a read is under way, and
    // an edit must name the sheet its row is on (else the server rightly refuses it).
    let window: { on: typeof sheet; rows: RowsJson["rows"] } | null = null;
    const at = () => `/api/tasks/${task.id}`;
    const read = async (label: string) => {
      const on = sheet;
      window = { on, rows: (await call<RowsJson>(login, label, "GET", `${at()}/sheets/${on.id}/rows?from=${Math.floor(Math.random() * Math.max(1, on.rows - 60))}&count=60`)).rows };
    };
    const look = async (why: string) => {
      await call(login, `web: outline (${why})`, "GET", `${at()}/outline?shape=${shape}`);
      await read(`web: rows (${why})`);
    };
    await look("open");
    landed.add(() => void sleep(Math.random() * 2000).then(() => look("after a land")).catch(() => {}));
    const loops = [
      every(o.scroll, async () => {
        if (Math.random() < 0.1) sheet = pick(sheets);
        await read("web: rows (scroll)");
      }),
      every(o.edit, async () => {
        // Now and then (with --hot) on rows others are editing too: the first few of one sheet.
        const hotOne = hot > 0 && Math.random() < 0.25;
        const w = window;
        if (!hotOne && !w) return;
        const on = hotOne ? hotSheet : w!.on;
        const rows = hotOne ? (await call<RowsJson>(login, "web: rows (scroll)", "GET", `${at()}/sheets/${on.id}/rows?from=0&count=${hot}`)).rows : w!.rows;
        const row = (hotOne ? [pick(rows ?? [])] : rows)?.find((r) => r?.cells[0] && FIELD[(r.cells[0] as { input: string }).input] !== undefined);
        if (!row) return;
        const col = on.cols[2 + FIELD[(row.cells[0] as { input: string }).input]!]!;
        await call(login, hotOne ? "web: edit a cell (a hot row)" : "web: edit a cell", "POST", `${at()}/ops`, { ops: [{ kind: "setCell", sheet: on.id, row: row.id, col, content: { v: `${login} ${Date.now()}` } }] });
        await call(login, "web: outline (after an edit)", "GET", `${at()}/outline?shape=${shape}`);
      }),
      every(90, () => call(login, "search names", "GET", `${at()}/search?q=${pick(WORDS)}_${Math.floor(Math.random() * 1000)}`)),
      every(o.cells, () => call(login, "search cells", "GET", `${at()}/search-cells?q=${pick(WORDS)}+${pick(WORDS)}&limit=50`)),
    ];
    if (o.land !== null)
      loops.push(
        every(o.land, async () => {
          await call(login, "land: validate first", "GET", `${at()}/validate`);
          try {
            await call(login, "land", "POST", `${at()}/land`, { message: `${login}'s work` });
          } catch {
            await call(login, "land: abandon (after a refusal)", "POST", `${at()}/abandon`).catch(() => {});
          }
          task = await call<Task>(login, "task: new", "POST", `/api/branches/${branch}/tasks`, {});
          announce();
          await look("new task");
        }),
      );
    await Promise.all(loops);
  }

  let made = 0;
  const item = (login: string) => ({
    op: "create",
    type: "Item",
    sheet: sheetOf("Items").name,
    fields: { $id: `${login}_item_${++made}`, name: "new thing", value: 10, weight: 1.5, icon: "icon.png", owner: `character_${Math.floor(Math.random() * count("Character"))}`, description: "made by the load test" },
  });

  async function artist(login: string): Promise<void> {
    let n = 0;
    await every(360, async () => {
      await call(login, "cli: patches (a few new entities)", "POST", "/api/branches/main/patches", Array.from({ length: 3 + Math.floor(Math.random() * 6) }, () => item(login)));
      const t = (await call<Task>(login, "task: current", "GET", "/api/branches/main/tasks/current"))!;
      await call(login, "cli: validate", "GET", `/api/tasks/${t.id}/validate`);
      if (++n % 3 === 0) {
        await call(login, "land", "POST", `/api/tasks/${t.id}/land`, { message: "new items" }).catch(() => call(login, "land: abandon (after a refusal)", "POST", `/api/tasks/${t.id}/abandon`));
        announce();
      }
    });
  }

  async function engineer(login: string, own: boolean, i: number): Promise<void> {
    let branch = "main";
    if (own) {
      await wait(60 * (i + 1));
      branch = `eng-${login}`;
      await call(login, "branch: create", "POST", "/api/branches", { name: branch, from: "main" });
      await call(login, "branch: first read (outline)", "GET", `/api/branches/${branch}/outline`);
    }
    const place = `/api/branches/${branch}`;
    await Promise.all([
      every(20, () => call(login, "search names", "GET", `${place}/search?q=${pick(["item", "line", "event", "character"])}_${Math.floor(Math.random() * 100000)}`)),
      every(45, () => call(login, "entity", "GET", `${place}/entities/item_${Math.floor(Math.random() * count("Item"))}`)),
      every(180, () => call(login, "references", "GET", `${place}/refs/character_${Math.floor(Math.random() * count("Character"))}`)),
      every(300, () => call(login, "search cells", "GET", `${place}/search-cells?q=${pick(WORDS)}+${pick(WORDS)}&limit=50`)),
      every(600, () => call(login, "query (a small type)", "GET", `/api/branches/${branch}/query/Character?where=hp%3E900`)),
      ...(own ? [every(600, () => call(login, "engineer: test data on a branch", "POST", `${place}/patches`, [item(login), item(login)]))] : []),
    ]);
  }

  async function pm(login: string): Promise<void> {
    await Promise.all([
      every(240, () => call(login, "query (a small type)", "GET", "/api/branches/main/query/Character?where=hp%3E900")),
      every(120, () => call(login, "entity", "GET", `/api/branches/main/entities/character_${Math.floor(Math.random() * count("Character"))}`)),
      every(900, async () => {
        await call(login, "mcp: patch", "POST", "/api/branches/main/patches", [item(login)]);
        const t = (await call<Task>(login, "task: current", "GET", "/api/branches/main/tasks/current"))!;
        await call(login, "mcp: validate", "GET", `/api/tasks/${t.id}/validate`);
      }),
    ]);
  }

  async function viewer(login: string): Promise<void> {
    const place = "/api/branches/main";
    let sheet = pick(sheets);
    const look = (why: string) => call(login, `view: rows (${why})`, "GET", `${place}/sheets/${sheet.id}/rows?from=${Math.floor(Math.random() * Math.max(1, sheet.rows - 60))}&count=60`);
    landed.add(() => void sleep(Math.random() * 2000).then(() => look("after a land")).catch(() => {}));
    await Promise.all([
      every(8, () => (Math.random() < 0.1 && (sheet = pick(sheets)), look("scroll"))),
      every(15, () => call(login, "search names", "GET", `${place}/search?q=${pick(["item", "line", "event"])}_${Math.floor(Math.random() * 100000)}`)),
      every(20, () => call(login, "entity", "GET", `${place}/entities/line_${Math.floor(Math.random() * count("Line"))}`)),
      every(120, () => call(login, "references", "GET", `${place}/refs/character_${Math.floor(Math.random() * count("Character"))}`)),
      every(300, () => call(login, "search cells", "GET", `${place}/search-cells?q=${pick(WORDS)}+${pick(WORDS)}&limit=50`)),
    ]);
  }

  const users: Promise<void>[] = [];
  let engineers = 0;
  for (const [login, { kind }] of Object.entries(tokens)) {
    const go = (p: Promise<void>) => users.push(p.catch((e) => say(`${login} stopped: ${(e as Error).message}`)));
    if (kind === "release") go(webUser(login, "main", { scroll: 5, edit: 30, land: 900, cells: 1800 }));
    else if (kind === "content") go(webUser(login, "main", { scroll: 4, edit: 20, land: 1200, cells: 600 }));
    else if (kind === "system") go(webUser(login, "main", { scroll: 3, edit: 120, land: null, cells: 300 }));
    else if (kind === "artist") go(artist(login));
    else if (kind === "engineer") go(engineer(login, engineers < branches, engineers++));
    else if (kind === "pm") go(pm(login));
    else if (kind === "viewer") go(viewer(login));
  }

  const start = Date.now();
  const progress = setInterval(() => {
    const done = [...stats.values()].reduce((n, x) => n + x.ms.length, 0);
    console.log(`  ${((Date.now() - start) / 60000).toFixed(1)} min: ${done} requests${serverExit ? `; ${serverExit}` : ""}`);
  }, 30000);
  await sleep(minutes * 60000);
  stopping = true;
  clearInterval(progress);
  await Promise.race([Promise.all(users), sleep(60000)]);

  // ---------------------------------------------------------- the report
  say("");
  say(`${"request".padEnd(44)} ${"n".padStart(6)} ${"p50".padStart(8)} ${"p95".padStart(8)} ${"p99".padStart(8)} ${"max".padStart(8)}  errors`);
  for (const [label, st] of [...stats].sort((a, b) => a[0].localeCompare(b[0]))) {
    const v = st.ms.sort((a, b) => a - b);
    const q = (p: number) => (v.length ? s(v[Math.min(v.length - 1, Math.floor(p * v.length))]!) : "-");
    const errs = [...st.errors].map(([k, n]) => `${k} ×${n}`).join(", ");
    say(`${label.padEnd(44)} ${String(v.length).padStart(6)} ${q(0.5).padStart(8)} ${q(0.95).padStart(8)} ${q(0.99).padStart(8)} ${q(1).padStart(8)}  ${errs}`);
  }
  if (why.size) {
    say("");
    say("why requests were refused (the first few of each):");
    for (const [k, v] of why) for (const m of v) say(`  ${k}: ${m}`);
  }
  const mem = existsSync(memlog) ? readFileSync(memlog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { t: number; heap: number; rss: number; lagMax: number; minor?: number; major?: number; gcMax?: number }).filter((m) => m.t >= start) : [];
  if (mem.length) {
    const gb = (n: number) => `${(n / 2 ** 30).toFixed(1)} GB`;
    const lags = mem.map((m) => m.lagMax);
    say("");
    say(`server heap: ${gb(mem[0]!.heap)} at the start, ${gb(Math.max(...mem.map((m) => m.heap)))} at most, ${gb(mem.at(-1)!.heap)} at the end; rss at most ${gb(Math.max(...mem.map((m) => m.rss)))}`);
    say(`event loop held up: at most ${s(Math.max(...lags))}; seconds held over 1 s: ${lags.filter((x) => x > 1000).length}, over 5 s: ${lags.filter((x) => x > 5000).length} (of ${mem.length})`);
    const sum = (k: "minor" | "major") => mem.reduce((a, m) => a + (m[k] ?? 0), 0);
    say(`garbage collection: minor ${s(sum("minor"))}, major ${s(sum("major"))}, longest pause ${s(Math.max(0, ...mem.map((m) => m.gcMax ?? 0)))}`);
  }
  if (rust === "check") {
    const did = (await (await fetch(`${base}/api/rust`, { headers: { authorization: `Bearer ${admin}` } })).json()) as RustStatus;
    say(`the Rust core answered ${did.answered} reads and checked ${did.checked}: ${did.differed} differed, ${did.failed} failed; copies of ${did.copies.map((c) => c.branch).join(", ")}`);
  }
  if (rust) {
    const said = readFileSync(serverLog, "utf8").split("\n").filter((l) => l.startsWith("The Rust core") && !l.includes("(--rust"));
    say(`the Rust core said ${said.length} things went wrong${said.length ? ":" : ""}`);
    for (const l of said.slice(0, 20)) say(`  ${l.slice(0, 600)}`);
  }
  if (serverExit) say(serverExit);
  if (profile) {
    // The profile is written when it's stopped; the server is killed at once after this (on Windows, without a signal it can act on).
    const file = join(dir, `cpu-${stamp}.cpuprofile`);
    writeFileSync(file + ".stop", "");
    for (let i = 0; i < 120 && !existsSync(file); i++) await new Promise((r) => setTimeout(r, 1000));
    await new Promise((r) => setTimeout(r, 3000));
  }
  server.kill();
}

// ------------------------------------------------------------ helpers

/** The column, after type and ID, of a text field to edit, by type. */
const FIELD: Record<string, number> = { Character: 0, Item: 0, Line: 1, Event: 8, Str: 0 };
const WORDS = ["sword", "the", "fire", "old", "shield", "dragon", "night", "gold", "water", "king"];

interface Outline {
  doc: { sheets: { id: string; name: string; cols: { order: string[] } }[] };
  rows: Record<string, number>;
  types: Record<string, number>;
  validation: { errors: number } | { validating: unknown };
  shape: string;
}
interface Task {
  id: number;
}
interface RowsJson {
  rows: { id: string; cells: (0 | { input: string })[] }[];
}

function pick<T>(xs: readonly T[]): T {
  return xs[Math.floor(Math.random() * xs.length)]!;
}
function sleep(ms: number): Promise<void> {
  return new Promise((go) => setTimeout(go, ms));
}
function s(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms.toFixed(0)} ms`;
}

if (cmd === "setup") setup();
else {
  await run();
  process.exit(0);
}
