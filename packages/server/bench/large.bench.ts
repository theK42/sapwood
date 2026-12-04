// Storage at scale (DESIGN §12.4, ROADMAP Phase 6 step 2), on a generated large project
// (core's src/testing/large.ts): the import file in rows read a line at a time, the server's
// first snapshot and one after a small change, reading a snapshot back, and the project file.
// Nothing here builds a formula engine except --export, which builds the project to export it.
//
// --tasks: open tasks on the server (DESIGN §12.4 step 3, task overlays): the head's first read
// and its full validation in slices (step 4), tasks' first reads and edits, switching between
// them, landing, and the memory each keeps.
//
//   node --expose-gc --max-old-space-size=26000 packages/server/bench/large.bench.ts [rows] [formula share] [item sheets] [--export] [--tasks]

import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyOps, cloneDoc, type Doc, docFromAnyLines, docLines, docsEqual, Project, exportJson } from "@thek42/sapwood-core";
import { definitionFileDoc, readLinesSync, writeLinesSync, writeTextSync } from "@thek42/sapwood-core/node";
import { LARGE_SCHEMA, largeRowLines } from "../../core/src/testing/large.ts";
import { Db } from "../src/db.ts";
import { Repo } from "../src/repo.ts";
import { snapshotStats, writeSnapshot, writeValues } from "../src/snapshots.ts";

const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const rows = Number(args[0] ?? 100_000);
const formulas = Number(args[1] ?? 0);
const itemSheets = args[2] === undefined ? undefined : Number(args[2]);
const gc = (globalThis as { gc?: () => void }).gc;
const heap = () => (gc?.(), process.memoryUsage().heapUsed);
const mb = (n: number) => `${(n / 2 ** 20).toFixed(0)} MB`;
function time<T>(label: string, fn: () => T): T {
  const t = performance.now();
  const out = fn();
  console.log(`${label.padEnd(48)} ${(performance.now() - t).toFixed(0).padStart(9)} ms`);
  return out;
}

const dir = mkdtempSync(join(tmpdir(), "sapwood-large-"));
try {
  console.log(`${rows} rows, ${(formulas * 100).toFixed(0)}% formulas${itemSheets === undefined ? "" : `, ${itemSheets} item sheets`}`);
  const rowsFile = join(dir, "project.rows.jsonl");
  time("write the import file (rows form)", () => writeLinesSync(rowsFile, largeRowLines({ rows, formulas, ...(itemSheets === undefined ? {} : { itemSheets }) })));
  console.log(`  ${mb(statSync(rowsFile).size)}`);

  const h0 = heap();
  const doc = time("read it: the document, a line at a time (as init does)", () => definitionFileDoc(LARGE_SCHEMA, rowsFile));
  console.log(`  heap, the document: ${mb(heap() - h0)}`);

  const db = new Db(join(dir, "sapwood.sqlite"));
  const repo = new Repo(db);
  const first = time("init: the first snapshot", () => repo.init(doc, "ada"));
  const s1 = snapshotStats(db);
  console.log(`  ${s1.pieces} pieces, ${mb(s1.bytes)}; database ${mb(statSync(join(dir, "sapwood.sqlite")).size)}`);

  // Each copy read back is let go once checked, so the next steps aren't timed under its memory.
  let read: Doc | undefined = time("read the snapshot back (a fresh server)", () => new Repo(db).stateAt(first.id));
  console.log(`  the same document: ${docsEqual(read, doc)}`);
  read = undefined;

  // A small change: one cell on the largest sheet, near its middle.
  let changed: Doc | undefined = cloneDoc(doc);
  const big = [...changed.sheets.values()].reduce((a, b) => (b.rows.order.length > a.rows.order.length ? b : a));
  applyOps(changed, [{ kind: "setCell", sheet: big.id, row: big.rows.order[Math.floor(big.rows.order.length / 2)]!, col: big.cols.order[2]!, content: { v: "changed" } }]);
  time("a second snapshot, after one cell changed", () => writeSnapshot(db, "after-one-cell", changed));
  changed = undefined;
  const s2 = snapshotStats(db);
  console.log(`  added ${s2.pieces - s1.pieces} piece(s), ${((s2.bytes - s1.bytes) / 1024).toFixed(0)} KB`);

  const projectFile = join(dir, "sapwood.json");
  time("write the project file (in lines)", () => writeLinesSync(projectFile, docLines(doc)));
  console.log(`  ${mb(statSync(projectFile).size)}`);
  let back: Doc | undefined = time("read it back", () => docFromAnyLines(readLinesSync(projectFile)));
  console.log(`  the same document: ${docsEqual(back, doc)}`);
  back = undefined;

  if (process.argv.includes("--tasks")) {
    const items = [...doc.sheets.values()].find((x) => x.name === "Items1")!;
    const row = (i: number) => items.rows.order[i]!;
    const col = items.cols.order[3]!;
    const setOp = (i: number, v: number) => ({ kind: "setCell" as const, sheet: items.id, row: row(i), col, content: { v } });
    let h = heap();
    const s = time("the head's first read (worked out, its values saved)", () => repo.head("main"));
    console.log(`  heap, the head's project: ${mb(heap() - h)}`);
    // Its full validation, as the server runs it in the background: slices of 50 ms, with requests answered between.
    const slices: number[] = [];
    time("  then its full validation, in 50 ms slices", () => {
      for (;;) {
        const t = performance.now();
        const at = s.validateSlice(50);
        slices.push(performance.now() - t);
        if (!at) break;
      }
    });
    console.log(`  ${slices.length} slices, the longest ${Math.max(...slices).toFixed(0)} ms`);
    time("  then save its checks (as the server does once it's validated)", () => writeValues(db, repo.branch("main").head, s.project));
    console.log(`  values and checks saved: ${mb(snapshotStats(db).bytes - s2.bytes)}`);
    // (Only a number kept from it: the rest measures one project.)
    const worked = time("a fresh server's first read (from saved values and checks)", () => new Repo(db).head("main").project.engine.lastEvaluations);
    console.log(`  ${worked} formulas worked out`);
    const errors = time("a fresh server's first read and validation", () => new Repo(db).head("main").validate().errors);
    console.log(`  ${errors} errors`);
    h = heap();
    const tasks = [1, 2, 3].map((n) => repo.createTask("main", `user${n}`));
    tasks.forEach((t, n) => time(`task ${n + 1}: first read, an edit, validate`, () => {
      repo.view(t.id);
      repo.write(t.id, `user${n + 1}`, (x) => x.applyOps([setOp(n, 1000 + n)]));
      repo.view(t.id).validate();
    }));
    console.log(`  heap, three open tasks: ${mb(heap() - h)}`);
    for (let i = 0; i < 3; i++) time(`switch to each task and validate it (${i + 1})`, () => {
      for (const t of tasks) repo.view(t.id).validate();
    });
    time("land task 1", () => repo.land(tasks[0]!.id, "user1"));
    time("task 2, brought up to the head, validated", () => repo.view(tasks[1]!.id).validate());
    const landed = time("land task 2", () => repo.land(tasks[1]!.id, "user2"));
    time("save the head's values and checks again (as a land with a snapshot does)", () => writeValues(db, landed.commit.id, repo.head("main").project));
    console.log(`heap after the lands: ${mb(heap())}`);
  }
  db.close();

  if (process.argv.includes("--export")) {
    const p = time("build the project (for export)", () => Project.fromDoc(doc));
    const files = time("export", () => exportJson(p, { allowInvalid: true }));
    let bytes = 0;
    time("write the export files", () => {
      for (const f of files) {
        writeTextSync(join(dir, f.path), f.parts);
        bytes += f.bytes;
      }
    });
    console.log(`  ${files.length} files, ${mb(bytes)}`);
  }
  console.log(`heap at the end: ${mb(heap())}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
