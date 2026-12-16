// The Rust core's formula engine against this one on a whole large project (docs/rust-core.md,
// step 2): working it out, restoring saved values, and edits, every value of which must match.
//
//   npm run rust
//   node --expose-gc --max-old-space-size=20000 packages/core/bench/rust.engine.bench.ts [rows | FILE] [formula share]
//
// FILE: a document in lines (core's docLines). Exits with 1 if anything differs.

import { createReadStream, existsSync, mkdtempSync, openSync, rmSync, writeSync, closeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { FError } from "../src/formula/values.ts";
import { liveIds, type Doc } from "../src/ops/doc.ts";
import { docFromLines, docLines } from "../src/ops/doclines.ts";
import type { Op } from "../src/ops/ops.ts";
import { Project } from "../src/project/project.ts";
import { largeDoc } from "../src/testing/large.ts";
import { loadRust, type RustEngine } from "../src/testing/rust.ts";

const rust = loadRust();
if (!rust) throw new Error("The Rust core isn't built: npm run rust");
const what = process.argv[2] ?? "100000";
const gc = (globalThis as { gc?: () => void }).gc ?? (() => {});
const mb = (n: number) => `${Math.round(n / 2 ** 20)} MB`;

let differ = 0;
async function time<T>(label: string, fn: () => T | Promise<T>): Promise<T> {
  const t = performance.now();
  const out = await fn();
  console.log(`${label.padEnd(48)} ${(performance.now() - t).toFixed(0).padStart(7)} ms`);
  return out;
}
const shown = (v: unknown): unknown => (v instanceof FError ? (v.detail === undefined ? { e: v.code } : { e: v.code, m: v.detail }) : typeof v === "number" && !Number.isFinite(v) ? { n: String(v) } : typeof v === "string" ? v.toWellFormed() : (v ?? null));
/** Numbers as text to 12 digits: `**` differs in the last place now and then (docs/rust-core.md). */
const near = (x: unknown, y: unknown) => x === y || (typeof x === "number" && typeof y === "number" && Math.abs(x - y) <= 1e-12 * Math.max(Math.abs(x), Math.abs(y))) || JSON.stringify(x) === JSON.stringify(y);

/** Every value of every sheet, as both have it. */
function compare(label: string, p: Project, r: RustEngine): void {
  let [cells, apart] = [0, 0];
  for (const s of p.doc.sheets.values()) {
    const there = JSON.parse(r.cells(s.id)) as [string, string, unknown, number, string | null][];
    let here = 0;
    const cols = liveIds(s.cols);
    for (const row of liveIds(s.rows)) for (const col of cols) if (p.engine.cellById(s.id, row, col).value !== null) here++;
    let full = 0;
    for (const [row, col, v] of there) {
      if (s.rows.dead.has(row) || s.cols.dead.has(col)) continue;
      if (v !== null) full++;
      cells++;
      const w = shown(p.engine.cellById(s.id, row, col).value);
      if (!near(v, w) && ++apart <= 5) console.log(`    ${s.name} ${row}|${col} ${p.engine.formulaById(s.id, row, col) ?? ""}: ${JSON.stringify(w)}  Rust: ${JSON.stringify(v)}`);
    }
    if (here !== full && ++apart <= 5) console.log(`    ${s.name}: ${here} cells with values, Rust ${full}`);
  }
  differ += apart;
  console.log(`  ${apart ? "DIFFERS " : "the same"}  ${label}: ${cells} cells${apart ? `, ${apart} apart` : ""}`);
}

const dir = mkdtempSync(join(tmpdir(), "sapwood-rust-"));
try {
  let file = what;
  if (!existsSync(what)) {
    file = join(dir, "doc.jsonl");
    const f = openSync(file, "w");
    for (const l of docLines(largeDoc({ rows: Number(what), formulas: Number(process.argv[3] ?? 0.2) }))) writeSync(f, `${l}\n`);
    closeSync(f);
  }
  gc();
  const rss = () => process.memoryUsage().rss;
  const rss0 = rss();
  const d = await time("Rust: read", () => rust.Doc.read(file));
  console.log(`${"".padEnd(48)} ${mb(rss() - rss0).padStart(10)} more in the process`);
  const r = await time("Rust: work it out", () => new rust.Engine(d));
  console.log(`${"".padEnd(48)} ${mb(rss() - rss0).padStart(10)} more in the process, with the document; ${r.evaluations} evaluations`);

  const lines: string[] = [];
  for await (const l of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) if (l) lines.push(l);
  const doc: Doc = docFromLines(lines);
  lines.length = 0;
  gc();
  const heap0 = process.memoryUsage().heapUsed;
  const p = await time("TypeScript: work it out", () => Project.fromDoc(doc));
  gc();
  console.log(`${"".padEnd(48)} ${mb(process.memoryUsage().heapUsed - heap0).padStart(10)} of heap, beside the document`);
  compare("every value", p, r);

  const ids = [...doc.sheets.keys()];
  const saved = await time("Rust: values to save", () => `[${ids.map((s) => `[${JSON.stringify(s)},${r.saved(s)}]`).join()}]`);
  const back = await time("Rust: work it out from those", () => new rust.Engine(d, saved));
  console.log(`${"".padEnd(48)} ${mb(saved.length).padStart(10)} of text; ${back.evaluations} evaluations`);
  compare("every value, restored", p, back);

  /** The same edits to both: numbers in cells formulas read, each on its own, then all at once. */
  let seed = 12345;
  const int = (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) >>> 8) % n;
  const sheets = [...doc.sheets.values()].filter((s) => s.kind === "data" && s.rows.order.length > 10);
  const edits: Op[] = [];
  while (edits.length < 2000) {
    const s = sheets[int(sheets.length)]!;
    const [row, col] = [s.rows.order[int(s.rows.order.length)]!, s.cols.order[2 + int(s.cols.order.length - 2)]!];
    const c = s.cells.get(`${row}|${col}`);
    if (c && "v" in c && typeof c.v === "number") edits.push({ kind: "setCell", sheet: s.id, row, col, content: { v: c.v + 1 + int(50) } });
    else if (c && "f" in c && int(4) === 0) edits.push({ kind: "setCell", sheet: s.id, row, col, content: { v: int(100) } });
  }
  r.takeChanged();
  const one = JSON.stringify(edits.slice(0, 1000).map((e) => [e]));
  const each = (JSON.parse(one) as Op[][]).map((e) => JSON.stringify(e));
  await time("Rust: 1,000 edits, one by one", () => each.forEach((e) => r.apply(e)));
  await time("TypeScript: 1,000 edits, one by one", () => edits.slice(0, 1000).forEach((e) => p.apply([e])));
  const rest = JSON.stringify(edits.slice(1000));
  const undo = await time("Rust: 1,000 edits at once", () => r.apply(rest));
  const undoHere = await time("TypeScript: 1,000 edits at once", () => p.apply(edits.slice(1000)));
  compare("every value after them", p, r);
  await time("Rust: undone", () => r.apply(undo));
  await time("TypeScript: undone", () => p.apply(undoHere));
  const big = sheets.sort((a, b) => b.rows.order.length - a.rows.order.length)[0]!;
  const rows: Op[] = [{ kind: "delete", sheet: big.id, axis: "row", ids: big.rows.order.slice(100, 1100) }, { kind: "insert", sheet: big.id, axis: "row", after: big.rows.order[9]!, ids: ["new1", "new2"] }];
  await time("Rust: 1,000 rows deleted, 2 inserted", () => r.apply(JSON.stringify(rows)));
  await time("TypeScript: 1,000 rows deleted, 2 inserted", () => p.apply(rows));
  compare("every value after that", p, r);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(differ ? `\n${differ} differ` : "\nEverything the same");
process.exitCode = differ ? 1 : 0;
