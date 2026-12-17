// The Rust core's reads against this one's on a whole large project (docs/rust-core.md, step
// 4), as a server would use it: a head that moves on with commits, off this thread, and is read
// meanwhile. Every answer, and the export, must match.
//
//   npm run rust
//   node --expose-gc --max-old-space-size=20000 packages/core/bench/rust.reads.bench.ts [rows | FILE]
//
// FILE: a document in lines (core's docLines). Exits with 1 if anything differs.

import { createReadStream, existsSync } from "node:fs";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { comparable, readByName, type ReadArgs, type ReadName } from "../src/api/reads.ts";
import { ApiError, Sapwood } from "../src/api/sapwood.ts";
import { ExportRefused } from "../src/export/json.ts";
import { docFromLines, docLines } from "../src/ops/doclines.ts";
import type { Op } from "../src/ops/ops.ts";
import { isRefusal, type RustVersion } from "../src/rust.ts";
import { largeDoc } from "../src/testing/large.ts";
import { loadRust } from "../src/testing/rust.ts";

const rust = loadRust();
if (!rust) throw new Error("The Rust core isn't built: npm run rust");
const what = process.argv[2] ?? "100000";
const gc = (globalThis as { gc?: () => void }).gc ?? (() => {});
const mb = (n: number) => `${Math.round(n / 2 ** 20)} MB`;
const ms = (n: number) => `${n.toFixed(1).padStart(9)} ms`;
let differ = 0;
const now = () => performance.now();

const lines: string[] = [];
if (existsSync(what)) for await (const l of createInterface({ input: createReadStream(what), crlfDelay: Infinity })) l && lines.push(l);
else for (const l of docLines(largeDoc({ rows: Number(what), formulas: 0.2 }))) lines.push(l);

/** The longest this thread was held up while something ran. */
async function held<T>(f: () => Promise<T>): Promise<[T, number, number]> {
  const h = monitorEventLoopDelay({ resolution: 1 });
  h.enable();
  const t = now();
  const r = await f();
  const took = now() - t;
  await new Promise((go) => setTimeout(go, 5));
  h.disable();
  return [r, took, h.max / 1e6];
}

gc();
const was = process.memoryUsage().rss;
const head = new rust.Head();
let v: RustVersion;
{
  const [first, took, stop] = await held(() => (head.add(lines), head.open()));
  v = first;
  console.log(`Rust: read from ${lines.length} lines and validated in ${ms(took)}, ${mb(process.memoryUsage().rss - was)} more; this thread held up ${ms(stop)} at most`);
}
{
  // Another branch's copy being read, as a server does: what small reads wait meanwhile.
  let opening = true;
  const other = new rust.Head();
  for (let i = 0; i < lines.length; i += 8) other.add(lines.slice(i, i + 8));
  const waits: number[] = [];
  const [, took] = await held(async () => {
    const p = other.open().finally(() => (opening = false));
    while (opening) {
      const from = now();
      await v.ask("search", '{"query":"a","entities":5}');
      waits.push(now() - from);
    }
    await p;
  });
  waits.sort((a, b) => a - b);
  console.log(`Rust: ${waits.length} searches by name while another copy was read in ${ms(took)}: ${ms(waits[waits.length >> 1]!)}, ${ms(waits.at(-1)!)} at most`);
}
let t = now();
const s = Sapwood.fromDoc(docFromLines(lines));
lines.length = 0;
s.validate();
console.log(`TypeScript: the same in ${ms(now() - t)}\n`);

const sheets = [...s.doc.sheets.values()].filter((x) => x.kind === "data" && x.rows.order.length > 10).sort((a, b) => b.rows.order.length - a.rows.order.length);
const big = sheets[0]!;
const type = [...s.project.schema.types.keys()].find((x) => !s.project.schema.types.get(x)!.def.singleton)!;
const ids = (s.entityList(type, { limit: 40 }) as { rows?: { id?: string }[] }).rows?.flatMap((r) => r.id ?? []) ?? [];
const id = ids[7] ?? "item_7";
const locale = s.project.schema.settings?.dimensions?.locale?.values?.[1] ?? "fr";

const reads: [ReadName, ReadArgs][] = [
  ["outline", {}],
  ["rows", { sheet: big.id, from: Math.floor(big.rows.order.length / 2), count: 100 }],
  ["issueRows", { offset: 0, limit: 200 }],
  ["validate", { offset: 0, limit: 200 }],
  ["refs", { id }],
  ["search", { query: id.slice(0, -1) }],
  ["search", { query: "zzz-none" }],
  ["searchCells", { query: "zzz-none" }],
  ["searchCells", { query: "1" }],
  ["rowPos", { sheet: big.id, row: big.rows.order[big.rows.order.length >> 1]! }],
  ["form", { id }],
  ["formsAt", { rows: big.rows.order.slice(50, 150).map((row) => ({ sheet: big.id, row })) }],
  ["idSuggestions", { prefix: id.slice(0, -1), limit: 5 }],
  ["entityList", { type, offset: 0, limit: 100 }],
  ["entityList", { type, search: "zzz", offset: 0, limit: 100 }],
  ["typeView", { type }],
  ["typeRows", { type, from: 1000, count: 100 }],
  ["placing", { type }],
  ["get", { id }],
  ["query", { type, where: ["$id=" + id] }],
  ["translationLines", { locale }],
];
const buffer = (b: Uint8Array) => Buffer.from(b.buffer, b.byteOffset, b.byteLength);

/** Every read by both, timed and compared; the second time asked is shown too, where things kept show. */
async function all(label: string, show: boolean): Promise<void> {
  if (show) console.log(`${label.padEnd(50)}      Rust    again  TypeScript    again`);
  let apart = 0;
  for (const [name, args] of reads) {
    const json = JSON.stringify(args);
    const here = (): string => {
      try {
        return JSON.stringify(readByName(s, name, args) ?? null);
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        return JSON.stringify(`${e.code}: ${e.message}`);
      }
    };
    const times: number[] = [];
    let there = "", mine = "";
    for (let i = 0; i < 2; i++) {
      const from = now();
      const r = await v.ask(name, json);
      times.push(now() - from);
      there = isRefusal(r) ? JSON.stringify(`${r.code}: ${r.message}`) : buffer(r).toString();
    }
    for (let i = 0; i < 2; i++) {
      const from = now();
      mine = here();
      times.push(now() - from);
    }
    if (show) console.log(`  ${`${name} ${json}`.slice(0, 46).padEnd(46)} ${times.map((x) => x.toFixed(1).padStart(9)).join(" ")}  ${(mine.length / 1024).toFixed(0)} KB`);
    if (comparable(name, there) === comparable(name, mine)) continue;
    apart++;
    const a = comparable(name, there), b = comparable(name, mine);
    let i = 0;
    while (a[i] === b[i]) i++;
    console.log(`  DIFFERS  ${name} ${json.slice(0, 200)}\n    Rust:       ${a.slice(Math.max(0, i - 80), i + 160)}\n    TypeScript: ${b.slice(Math.max(0, i - 80), i + 160)}`);
  }
  differ += apart;
  console.log(`  ${apart ? `${apart} DIFFER` : "all the same"}  ${label}`);
}

async function exports(label: string): Promise<void> {
  const opts = { allowInvalid: true, skipPlugins: true };
  const [r, took, stop] = await held(() => v.export(JSON.stringify(opts)));
  const there = isRefusal(r) ? r.message : (JSON.parse(r.files()) as { path: string; sha256: string }[]).map((f) => `${f.path} ${f.sha256}`).join("\n");
  const from = now();
  let here: string, bytes = 0;
  try {
    here = s.export(opts).map((f) => ((bytes += f.bytes), `${f.path} ${f.sha256}`)).join("\n");
  } catch (e) {
    if (!(e instanceof ExportRefused)) throw e;
    here = e.message;
  }
  console.log(`  export of ${mb(bytes)}: ${ms(took)} in Rust (this thread held up ${ms(stop)}), ${ms(now() - from)} in TypeScript`);
  if (there !== here) (differ++, console.log(`  DIFFERS  the export ${label}\n${there.slice(0, 500)}\n${here.slice(0, 500)}`));
  else console.log(`  the same  the export ${label}`);
}

await all("as read", true);
await exports("as read");

let seed = 12345;
const int = (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) >>> 8) % n;
const cell = (c = int(6)): Op => {
  const x = sheets[int(sheets.length)]!;
  return { kind: "setCell", sheet: x.id, row: x.rows.order[int(x.rows.order.length)]!, col: x.cols.order[Math.min(c, x.cols.order.length - 1)]!, content: { v: ["x", "7", 3, "item_1", "character_2", "Item"][int(6)]! } };
};
async function step(label: string, commits: Op[][]): Promise<void> {
  const took: number[] = [], waits: number[] = [];
  let worst = 0;
  for (const ops of commits) {
    // As it moves on, the version before is read: how long that takes meanwhile.
    let moving = true;
    const reading = (async () => {
      const at = v;
      while (moving) {
        const from = now();
        await at.ask("form", JSON.stringify({ id }));
        waits.push(now() - from);
      }
    })();
    const [next, ms, stop] = await held(() => head.apply([JSON.stringify(ops)]));
    moving = false;
    await reading;
    v = next;
    took.push(ms);
    worst = Math.max(worst, stop);
  }
  const from = now();
  for (const ops of commits) (s.project.apply(ops), s.validate());
  const here = (now() - from) / commits.length;
  const mid = (l: number[]) => l.sort((a, b) => a - b)[l.length >> 1] ?? 0;
  console.log(`\n${label}: a commit ${ms(mid(took))} in Rust (${ms(Math.max(...took))} at most), ${ms(here)} in TypeScript; reads meanwhile ${ms(mid(waits))}, ${ms(Math.max(0, ...waits))} at most; this thread held up ${ms(worst)}`);
  await all(`after ${label}`, false);
}
await step("30 commits of a cell", Array.from({ length: 30 }, () => [cell(2 + int(6))]));
await step("5 commits of an ID", Array.from({ length: 5 }, () => [cell(1)]));
await step("a commit of 2,000 cells", [Array.from({ length: 2000 }, () => cell())]);
await step("a commit deleting 1,000 rows", [[{ kind: "delete", sheet: big.id, axis: "row", ids: big.rows.order.slice(200, 1200) }]]);
const field = s.doc.schema.types.flatMap((x) => x.fields).find((f) => f.type.kind === "string")!;
await step("a field made required", [[{ kind: "setSchema", id: field.id, key: "required", value: true } as Op]]);
await step("a sheet renamed", [[{ kind: "renameSheet", sheet: big.id, name: "Renamed" }]]);
await exports("after them");
console.log(`\nMemory: ${mb(process.memoryUsage().rss)}`);
console.log(differ ? `\n${differ} differ` : "\nEverything the same");
process.exitCode = differ ? 1 : 0;
