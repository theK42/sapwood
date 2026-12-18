// The Rust core's changes against this core's (docs/rust-core.md, step 5): the same patches asked
// of both, one after another, with the same ops, inverse and report, or the same refusal, and the
// same project after. Skipped if the Rust core isn't built (npm run rust).
//
// RUNS sets how many projects, and QUICK=1 stops at the first difference without shrinking it.
// To look into one: TRACE=<file> keeps the last case's calls, one JSON line each, and DUMP=<file>
// its first document and salt; SEED with FCPATH runs one case again (fast-check's seed and path,
// as a failure says them). TALLY=<file> counts the calls made and how each went.

import { appendFileSync, writeFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Sapwood } from "../api/sapwood.ts";
import { stableJson } from "../formula/content.ts";
import { docLines } from "../ops/doclines.ts";
import { cloneDoc } from "../ops/doc.ts";
import type { Op } from "../ops/ops.ts";
import { Project } from "../project/project.ts";
import { formatSchema, parseSchema } from "../schema/yaml.ts";
import { int, pick, type Gen } from "./edits.ts";
import { canonLines, isWasm, loadRust, toRust } from "./rust.ts";
import { genOp, same, sameHistory, start } from "./rust.world.ts";
import { bothChanges, genPatch, genPreview, genSchemaCall, type Call } from "./rust.writes.ts";

const rust = loadRust()!;
const RUNS = Number(process.env.RUNS ?? 300);

/** A document's lines as comparable text: a layout's columns may have their keys in another order. */
const lines = (l: Iterable<string>) => canonLines(l).map((x) => (x.startsWith('{"sheet"') ? stableJson(JSON.parse(x)) : x));

describe.skipIf(!rust)("the Rust core's changes", () => {
  const run = async (g: Gen, count: number) => {
    const p = Project.fromDoc(cloneDoc(start));
    p.wb.idSalt = pick(g, ["", "k3_"]);
    const s = new Sapwood(p);
    const w = new rust.Writer(toRust(rust, p.doc), p.wb.idSalt);
    const log: string[] = [];
    // Every list of ops applied, previews' and what took them back among them, as if each were a commit.
    const first = cloneDoc(p.doc), was = w.doc(), steps: Op[][] = [];
    const apply = p.apply.bind(p);
    p.apply = (ops) => {
      const inverse = apply(ops);
      steps.push([...ops]);
      return inverse;
    };
    // Rows and columns made past a sheet's end go into the document on their own.
    const grows = p as unknown as { syncAppends(inverse: Op[]): Op[] };
    const grow = grows.syncAppends.bind(p);
    grows.syncAppends = (inverse) => {
      const ops = grow(inverse);
      if (ops.length) steps.push([...ops]);
      return ops;
    };
    if (process.env.TRACE) writeFileSync(process.env.TRACE, "");
    // The case's first document and salt, to replay it from (zz-replay).
    if (process.env.DUMP) writeFileSync(process.env.DUMP, [JSON.stringify({ salt: p.wb.idSalt }), ...docLines(p.doc)].join("\n"));
    const why = () => log.slice(-12).join("\n");
    let n = 0;
    const call = (): Call | null => {
      const k = int(g, 11);
      if (k === 0) return { name: pick(g, ["undo", "redo"]), args: {} };
      if (k <= 2) {
        const op = genOp(g, p, () => `w${++n}`);
        return op && "kind" in op ? { name: "ops", args: { ops: [op] } } : null;
      }
      if (k === 3) return int(g, 2) ? genSchemaCall(g, s) : genPreview(g, s);
      return { name: "patch", args: { patches: Array.from({ length: int(g, 3) ? 1 : 2 + int(g, 1) }, () => genPatch(g, s)) } };
    };
    // Raw ops can leave a schema that its own YAML doesn't read as. A change to a dimension reads it
    // here, and is refused for that; the Rust core has no YAML to read. Such an op is undone.
    let odd = false;
    for (let i = 0; i < count; i++) {
      const c: Call | null = odd ? { name: "undo", args: {} } : call();
      if (!c) continue;
      if (odd) i--;
      log.push(JSON.stringify(c));
      if (process.env.TRACE) appendFileSync(process.env.TRACE, `${log.at(-1)}\n`);
      const { here, there } = bothChanges(s, w, c);
      if (process.env.TALLY) appendFileSync(process.env.TALLY, `${c.name} ${(c.args["patches"] as { op: string }[] | undefined)?.map((x) => x.op).join("+") ?? ""} ${here === 0 ? "unread" : (here as { refused?: string } | null)?.refused ?? `ok ${((here as { ops?: unknown[] } | null)?.ops?.length ?? 0) > 0}`}\n`);
      odd = c.name === "ops" && here !== null && parseSchema(formatSchema(p.doc.schema)).issues.length > 0;
      if (here === null) expect.fail(`this core failed: ${String(there)}\n${why()}`);
      expect(there, why()).toEqual(here);
      expect(lines(w.doc().lines()), why()).toEqual(lines(docLines(p.doc)));
      if (int(g, 5) === 0) await same(p, w, g, why);
    }
    await same(p, w, g, why);
    if (!isWasm) sameHistory(rust, g, first, was, steps, why); // history is the server's
  };
  it("are the same for random patches", async () => {
    await fc.assert(fc.asyncProperty(fc.gen(), (g) => run(g, 10)), process.env.SEED ? { seed: Number(process.env.SEED), path: process.env.FCPATH ?? "", endOnFailure: true } : process.env.RUNS ? { numRuns: RUNS, interruptAfterTimeLimit: 540_000, endOnFailure: process.env.QUICK === "1" } : { numRuns: RUNS, seed: 1 });
  }, 600_000);
});
