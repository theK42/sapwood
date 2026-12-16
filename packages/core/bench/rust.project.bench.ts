// The Rust core's validation against this one on a whole large project (docs/rust-core.md, step
// 3): in full, then after edits, every issue of which must match.
//
//   npm run rust
//   node --expose-gc --max-old-space-size=20000 packages/core/bench/rust.project.bench.ts [rows | FILE]
//
// FILE: a document in lines (core's docLines). Exits with 1 if anything differs.

import { createReadStream, existsSync, mkdtempSync, openSync, rmSync, writeSync, closeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { type Doc } from "../src/ops/doc.ts";
import { docFromLines, docLines } from "../src/ops/doclines.ts";
import type { Op } from "../src/ops/ops.ts";
import { Project, type Issue } from "../src/project/project.ts";
import { findReferences } from "../src/project/refs.ts";
import { validate } from "../src/project/validate.ts";
import { largeDoc } from "../src/testing/large.ts";
import { loadRust } from "../src/testing/rust.ts";

const rust = loadRust();
if (!rust) throw new Error("The Rust core isn't built: npm run rust");
const what = process.argv[2] ?? "100000";
const gc = (globalThis as { gc?: () => void }).gc ?? (() => {});
const rss = () => process.memoryUsage().rss;
const mb = (n: number) => `${Math.round(n / 2 ** 20)} MB`;
let differ = 0;

/** The same done by both, timed. */
async function both<A, B>(label: string, there: () => A | Promise<A>, here: () => B): Promise<[A, B]> {
  let t = performance.now();
  const a = await there();
  const rustMs = performance.now() - t;
  t = performance.now();
  const b = here();
  console.log(`${label.padEnd(44)} ${rustMs.toFixed(1).padStart(9)} ms in Rust ${(performance.now() - t).toFixed(1).padStart(9)} ms in TypeScript`);
  return [a, b];
}
const text = (i: Issue) => JSON.stringify([i.level, i.code, i.message, i.at?.sheet, i.at?.row, i.at?.col, i.also]);
function same(label: string, there: Issue[], here: Issue[]): void {
  let apart = there.length === here.length ? 0 : 1;
  for (let i = 0; i < here.length && apart < 4; i++) if (!there[i] || text(there[i]!) !== text(here[i]!)) (apart++, console.log(`    ${text(here[i]!)}\n    Rust: ${there[i] && text(there[i]!)}`));
  differ += apart;
  console.log(`  ${apart ? "DIFFERS " : "the same"}  ${label}: ${here.length} issues${apart ? `, Rust ${there.length}` : ""}`);
}

const dir = mkdtempSync(join(tmpdir(), "sapwood-rust-"));
try {
  let file = what;
  if (!existsSync(what)) {
    file = join(dir, "doc.jsonl");
    const f = openSync(file, "w");
    for (const l of docLines(largeDoc({ rows: Number(what), formulas: 0.2 }))) writeSync(f, `${l}\n`);
    closeSync(f);
  }
  const lines: string[] = [];
  for await (const l of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) if (l) lines.push(l);
  const doc: Doc = docFromLines(lines);
  lines.length = 0;
  gc();
  const d = await rust.Doc.read(file);
  const [r, p] = await both("formulas", () => new rust.Project(d), () => Project.fromDoc(doc));
  const was = rss();
  r.count();
  console.log(`${"".padEnd(44)} ${mb(rss() - was).padStart(9)} more kept by Rust for validation`);
  const fresh = new rust.Project(d);
  await both("validate in full", () => fresh.count(), () => validate(p).issues.length);
  const list = () => JSON.parse(r.issues()) as Issue[];
  same("in full", list(), validate(p).issues);

  let seed = 12345;
  const int = (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) >>> 8) % n;
  const sheets = [...doc.sheets.values()].filter((s) => s.kind === "data" && s.rows.order.length > 10);
  const cell = (c = int(6)): Op => {
    const s = sheets[int(sheets.length)]!;
    const row = s.rows.order[int(s.rows.order.length)]!;
    return { kind: "setCell", sheet: s.id, row, col: s.cols.order[Math.min(c, s.cols.order.length - 1)]!, content: { v: ["x", "7", 3, "item_1", "character_2", "Item"][int(6)]! } };
  };
  const step = async (label: string, edits: Op[][], show = false) => {
    await both(label, () => edits.forEach((e) => (r.apply(JSON.stringify(e)), r.count())), () => edits.forEach((e) => (p.apply(e), validate(p))));
    if (show) same(label, list(), validate(p).issues);
  };
  await step("50 cells, validated after each", Array.from({ length: 50 }, () => [cell(2 + int(6))]), true);
  await step("10 IDs changed, validated after each", Array.from({ length: 10 }, () => [cell(1)]), true);
  await step("2,000 cells at once", [Array.from({ length: 2000 }, () => cell())], true);
  const big = sheets.sort((a, b) => b.rows.order.length - a.rows.order.length)[0]!;
  await step("1,000 rows deleted", [[{ kind: "delete", sheet: big.id, axis: "row", ids: big.rows.order.slice(100, 1100) }]], true);
  const field = doc.schema.types.flatMap((t) => t.fields).find((f) => f.type.kind === "string")!;
  await step("a field made required", [[{ kind: "setSchema", id: field.id, key: "required", value: true } as Op]], true);
  await step("a sheet renamed", [[{ kind: "renameSheet", sheet: big.id, name: "Renamed" }]], true);
  const [a, b] = await both("references of an ID", () => JSON.parse(r.references("item_1")) as { references: unknown[] }, () => findReferences(p, "item_1"));
  if (JSON.stringify(a.references) !== JSON.stringify(JSON.parse(JSON.stringify(b.references)))) (differ++, console.log("  DIFFERS   references"));
  else console.log(`  the same  ${b.references.length} references`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(differ ? `\n${differ} differ` : "\nEverything the same");
process.exitCode = differ ? 1 : 0;
