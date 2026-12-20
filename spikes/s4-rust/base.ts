// TypeScript's side: makes the generated project's lines, and its answers to compare with.
//   node --expose-gc --max-old-space-size=24000 base.ts <dir> <rows>
import { existsSync, openSync, writeFileSync, writeSync, closeSync } from "node:fs";
import { searchCells } from "../../packages/core/src/api/search.ts";
import { docFromAnyLines, docLines } from "../../packages/core/src/index.ts";
import { readLinesSync, writeLinesSync } from "../../packages/core/src/node.ts";
import { Project } from "../../packages/core/src/project/project.ts";
import { largeDoc } from "../../packages/core/src/testing/large.ts";
import { QUERIES } from "./queries.ts";

const [dir, rows] = process.argv.slice(2) as [string, string];
const file = `${dir}/doc-${rows}.jsonl`;
if (!existsSync(file)) writeLinesSync(file, docLines(largeDoc({ rows: Number(rows), formulas: 0.2 })));
const gc = (globalThis as { gc?: () => void }).gc!;
const time = <T>(label: string, f: () => T): T => {
  const t = performance.now();
  const r = f();
  console.log(`${label}: ${(performance.now() - t).toFixed(1)} ms`);
  return r;
};
const mem = (label: string) => {
  gc(), gc();
  const m = process.memoryUsage();
  console.log(`  ${label}: heap ${(m.heapUsed / 2 ** 20).toFixed(0)} MB, process ${(m.rss / 2 ** 20).toFixed(0)} MB`);
};
mem("empty");
const doc = time("read the document", () => docFromAnyLines(readLinesSync(file)));
mem("the document");
const p = time("build the project, every formula worked out", () => Project.fromDoc(doc));
mem("with the engine");
searchCells(p, "warm"); // formulas' text is kept from the first search on
const answers = Object.fromEntries(QUERIES.map((q) => [q, time(`search ${JSON.stringify(q)}`, () => searchCells(p, q))]));
mem("after searches");
writeFileSync(`${dir}/searches-${rows}.json`, JSON.stringify(answers));
const sheet = (name: string) => [...p.wb.sheets.values()].find((s) => s.name === name)!.id;
p.set(sheet("Items1"), "D1", "123");
p.set(sheet("Characters1"), "E1", "123");
p.set(sheet("Characters1"), "F2", "4.5");
const fd = openSync(`${dir}/values-${rows}.jsonl`, "w");
let buf: string[] = [];
const flush = () => (writeSync(fd, buf.join("\n") + "\n"), (buf = []));
for (const s of p.wb.sheets.keys())
  p.engine.forEachFormula(s, (row, col, value, text) => {
    buf.push(JSON.stringify([s, row, col, value, text()]));
    if (buf.length > 20000) flush();
  });
flush();
closeSync(fd);
