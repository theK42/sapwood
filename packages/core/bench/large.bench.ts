// Memory and timings on a generated large project (src/testing/large.ts; DESIGN §12.4):
// making the document, its size as JSON, building a project from it, validating, and an edit.
//
//   node --expose-gc --max-old-space-size=24000 packages/core/bench/large.bench.ts [rows] [formula share]
//
// e.g. `… 2000000 0.2`. Heap is measured after a garbage collection, so run with --expose-gc.

import { docToJson, type Doc } from "../src/ops/doc.ts";
import { Project } from "../src/project/project.ts";
import { validate } from "../src/project/validate.ts";
import { Ref } from "../src/project/values.ts";
import { largeDoc } from "../src/testing/large.ts";

const rows = Number(process.argv[2] ?? 100_000);
const formulas = Number(process.argv[3] ?? 0);

const gc = (globalThis as { gc?: () => void }).gc;
if (!gc) console.log("(run with --expose-gc for heap figures)");
const heap = (): number => {
  gc?.();
  return process.memoryUsage().heapUsed;
};
const mb = (n: number) => `${(n / 2 ** 20).toFixed(0)} MB`;

function time<T>(label: string, fn: () => T): T {
  const t = performance.now();
  const out = fn();
  console.log(`${label.padEnd(44)} ${(performance.now() - t).toFixed(0).padStart(9)} ms`);
  return out;
}

const cellsOf = (doc: Doc) => [...doc.sheets.values()].reduce((n, s) => n + s.cells.size, 0);
const formulasOf = (doc: Doc) => [...doc.sheets.values()].reduce((n, s) => n + [...s.cells.values()].filter((c) => c !== null && "f" in c).length, 0);

const h0 = heap();
const doc = time("make the document", () => largeDoc({ rows, formulas }));
const h1 = heap();
const cells = cellsOf(doc);
const fs = formulasOf(doc);
console.log(`${rows} rows, ${doc.sheets.size} sheets, ${cells} cells, ${fs} formulas (${((fs / cells) * 100).toFixed(1)}%)`);
console.log(`  heap, the document: ${mb(h1 - h0)} (${((h1 - h0) / cells).toFixed(0)} bytes a cell)`);

try {
  const json = time("the document as one JSON string", () => JSON.stringify(docToJson(doc)));
  console.log(`  ${mb(json.length)} of JSON`);
} catch (e) {
  console.log(`  failed: ${(e as Error).message}`);
}

let p: Project;
try {
  p = time("build a project (Project.fromDoc)", () => Project.fromDoc(doc));
} catch (e) {
  console.log(`  failed: ${(e as Error).message}`);
  process.exit(0);
}
const h2 = heap();
console.log(`  heap, the project besides the document: ${mb(h2 - h1)} (${((h2 - h1) / cells).toFixed(0)} bytes a cell)`);

const v = time("validate", () => validate(p));
console.log(`  ${v.issues.length} issues`);
const h3 = heap();
console.log(`  heap, what validation keeps (rows as read, each entity's checks): ${mb(h3 - h2)}; document and project together ${mb(h3 - h0)}`);
time("validate again", () => validate(p));

const items = [...p.wb.sheets.values()].find((s) => s.name === "Items1")!.id;
time("an edit (an item's value)", () => p.set(items, "D1", "123"));
time("  then validate", () => validate(p));
// The ID most referred to, changed and back: its references are checked again.
const refCount = new Map<string, number>();
for (const e of p.project().entities) for (const [, f] of e.fields) if (f.value instanceof Ref) refCount.set(f.value.id, (refCount.get(f.value.id) ?? 0) + 1);
const [id, refs] = [...refCount].sort((a, b) => b[1] - a[1])[0]!;
const target = p.project().entities.find((x) => x.id === id)!;
const b = `B${p.wb.sheet(target.at.sheet).rows.posOf(target.at.row)}`;
time(`an ID changed (${refs} references to it)`, () => p.set(target.at.sheet, b, `${id}_x`));
console.log(`  then validate: ${time("  then validate", () => validate(p)).errors} errors`);
time("  and back", () => p.set(target.at.sheet, b, id));
console.log(`  then validate: ${time("  then validate", () => validate(p)).errors} errors`);
console.log(`heap at the end: ${mb(heap())}`);
