// The Rust core against this one on a whole large project (docs/rust-core.md, step 1): reading and
// writing its lines, then thousands of ops, their inverses, and rebases, all of which must match.
//
//   npm run rust
//   node --expose-gc --max-old-space-size=16000 packages/core/bench/rust.bench.ts [rows | FILE] [formula share]
//
// FILE: a document in lines (core's docLines). Exits with 1 if anything differs.

import { createHash } from "node:crypto";
import { closeSync, createReadStream, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloneDoc, type Doc } from "../src/ops/doc.ts";
import { docFromLines, docLines } from "../src/ops/doclines.ts";
import { applyOps, type Op } from "../src/ops/ops.ts";
import { conflictId, rebase } from "../src/ops/rebase.ts";
import { reconcile } from "../src/ops/reconcile.ts";
import { schemaNodes } from "../src/ops/schema.ts";
import { largeDoc } from "../src/testing/large.ts";
import { canonLines, canonOps, canonRebase, loadRust, rebaseRust, type RustDoc } from "../src/testing/rust.ts";
import { createInterface } from "node:readline";

const rust = loadRust();
if (!rust) throw new Error("The Rust core isn't built: npm run rust");
const what = process.argv[2] ?? "100000";
const formulas = Number(process.argv[3] ?? 0.2);
const gc = (globalThis as { gc?: () => void }).gc;
const mb = (n: number) => `${Math.round(n / 2 ** 20)} MB`;
const dir = mkdtempSync(join(tmpdir(), "sapwood-rust-"));

let differs = 0;
const check = (label: string, same: boolean) => {
  if (!same) differs++;
  console.log(`  ${same ? "the same" : "DIFFERS "}  ${label}`);
};
async function time<T>(label: string, fn: () => T | Promise<T>): Promise<T> {
  const t = performance.now();
  const out = await fn();
  console.log(`${label.padEnd(44)} ${(performance.now() - t).toFixed(0).padStart(7)} ms`);
  return out;
}
const hashFile = async (path: string) => {
  const h = createHash("sha256");
  for await (const b of createReadStream(path)) h.update(b as Buffer);
  return h.digest("hex");
};
const save = (doc: Doc, path: string) => {
  const f = openSync(path, "w");
  for (const l of docLines(doc)) writeSync(f, `${l}\n`);
  closeSync(f);
};
const linesOf = async (path: string) => {
  const out: string[] = [];
  for await (const l of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) if (l) out.push(l);
  return out;
};

/** The same numbers every run. */
let seed = 12345;
const int = (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) >>> 8) % n;

/** Writes, inserts, moves and deletes all over the sheets. */
function edits(doc: Doc, n: number, tag: string): Op[] {
  const sheets = [...doc.sheets.values()].filter((s) => s.rows.order.length > 10 && s.cols.order.length > 2);
  const ops: Op[] = [];
  const gone = new Set<string>();
  const row = (s: (typeof sheets)[number]): string => {
    for (;;) {
      const r = s.rows.order[int(s.rows.order.length)]!;
      if (!gone.has(`${s.id}/${r}`) && !s.rows.dead.has(r)) return r;
    }
  };
  for (let i = 0; i < n; i++) {
    const s = sheets[int(sheets.length)]!;
    const k = int(20);
    const col = s.cols.order[2 + int(s.cols.order.length - 2)]!;
    if (k < 14) ops.push({ kind: "setCell", sheet: s.id, row: row(s), col, content: k === 0 ? null : { v: k < 7 ? int(1000) / 8 : `text ${tag} ${i}` } });
    else if (k === 14) ops.push({ kind: "setFormat", sheet: s.id, row: row(s), col, format: { bold: true } });
    else if (k < 17) ops.push({ kind: "insert", sheet: s.id, axis: "row", after: row(s), ids: [`${tag}${i}`, `${tag}${i}b`] });
    else if (k === 17) ops.push({ kind: "move", sheet: s.id, axis: "row", after: s.rows.order[int(5)]!, ids: [s.rows.order[10 + int(s.rows.order.length - 10)]!].filter((r) => !gone.has(`${s.id}/${r}`)) });
    else {
      const r = row(s);
      gone.add(`${s.id}/${r}`);
      ops.push({ kind: "delete", sheet: s.id, axis: "row", ids: [r] });
    }
  }
  return ops.filter((o) => o.kind !== "move" || o.ids.length);
}

const digest = (lines: string[]) => {
  const h = createHash("sha256");
  for (const l of lines) h.update(l).update("\n");
  return h.digest("hex");
};
const sameDoc = (label: string, r: RustDoc, d: Doc) => check(label, digest(canonLines(r.lines())) === digest(canonLines(docLines(d))));

try {
  const file = join(dir, "doc.jsonl");
  if (/^\d+$/.test(what)) {
    const made = largeDoc({ rows: Number(what), formulas });
    save(made, file);
  } else save(docFromLines(await linesOf(what)), file);
  gc?.();

  const rss0 = process.memoryUsage().rss;
  const r = await time("Rust: read", () => rust.Doc.read(file));
  console.log(`${"".padEnd(44)} ${mb(process.memoryUsage().rss - rss0).padStart(10)} more in the process`);
  await time("Rust: write", () => r.write(join(dir, "rust.jsonl")));
  check("the file written back, byte for byte", (await hashFile(file)) === (await hashFile(join(dir, "rust.jsonl"))));

  gc?.();
  const heap0 = process.memoryUsage().heapUsed;
  const doc = await time("TypeScript: read", async () => docFromLines(await linesOf(file)));
  gc?.();
  console.log(`${"".padEnd(44)} ${mb(process.memoryUsage().heapUsed - heap0).padStart(10)} of heap`);

  const cells = [...doc.sheets.values()].reduce((n, s) => n + s.cells.size, 0);
  console.log(`${[...doc.sheets.values()].reduce((n, s) => n + s.rows.order.length, 0)} rows, ${cells} cells, ${doc.sheets.size} sheets\n`);

  const step = async (label: string, ops: Op[]) => {
    const json = JSON.stringify(ops);
    const [a, b] = [r.fork(), cloneDoc(doc)];
    const back = await time(`Rust: ${label}`, () => a.apply(json));
    const want = await time(`TypeScript: ${label}`, () => applyOps(b, ops));
    sameDoc("the document", a, b);
    check("the inverse ops", digest(canonOps(JSON.parse(back) as Op[])) === digest(canonOps(want)));
    a.apply(back);
    check("undone, the document it was", a.same(r));
  };
  await step("5,000 edits", edits(doc, 5000, "e"));
  const big = [...doc.sheets.values()].sort((a, b) => b.rows.order.length - a.rows.order.length)[0]!;
  await step("insert 100,000 rows", [{ kind: "insert", sheet: big.id, axis: "row", after: big.rows.order[9]!, ids: Array.from({ length: 100_000 }, (_, i) => `new${i}`) }]);
  // Names as they are in the project: an ID that's referred to, and a type.
  const nodes = [...schemaNodes(doc.schema)];
  const type = nodes.find(([, n]) => n.parent === "types");
  const id = big.cells.get(`${big.rows.order[5]}|${big.cols.order[1]}`);
  if (id && "v" in id && typeof id.v === "string") await step(`rename ${id.v}`, [{ kind: "renameId", from: id.v, to: "renamed_by_the_bench" }]);
  if (type) await step(`rename the type ${String(type[1].def.name)}`, [{ kind: "renameType", id: type[0], name: "RenamedByTheBench" }]);

  const [theirs, mine] = [edits(doc, 3000, "t"), edits(doc, 3000, "m")];
  // Enough of the same cells, for conflicts.
  for (const op of theirs.slice(0, 500)) if (op.kind === "setCell" && !mine.some((m) => (m.kind === "delete" || m.kind === "move") && m.sheet === op.sheet && m.ids.includes(op.row))) mine.push({ ...op, content: { v: "mine" } });
  const wins: string[] = [];
  const want = await time("TypeScript: rebase 3,000 edits over 3,000", () => rebase(doc, theirs, mine, (c) => (int(2) ? "theirs" : (wins.push(conflictId(c)), "mine"))));
  const got = await time("Rust: rebase 3,000 edits over 3,000", () => rebaseRust(r, theirs, mine, wins, false));
  check(`ops, origins and ${want.conflicts.length} conflicts`, JSON.stringify(got.result) === JSON.stringify(canonRebase(want)));
  sameDoc("the document", got.state, want.state);
  const back = await time("Rust: reconcile it with the base", () => got.state.reconcile(r));
  const ops = await time("TypeScript: reconcile it with the base", () => reconcile(want.state, doc));
  check("the ops between them", back !== null && ops !== null && digest(canonOps(JSON.parse(back) as Op[])) === digest(canonOps(ops)));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(differs ? `\n${differs} differ` : "\nEverything the same");
process.exitCode = differs ? 1 : 0;
