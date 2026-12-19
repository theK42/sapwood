// The Rust core held to its own invariants by random changes: patches, previews, schema edits,
// raw ops, undo and redo, one after another on a small project with most of what a schema can ask
// for (world.ts). After each:
//
// - its ops on the document before give the document after, and its inverse on that one gives the
//   one before back;
// - the document reads back the same from its lines;
// - now and then, and at the end, the project kept up between changes reads the same as one built
//   from its document afresh: issues, entities, references, reads and exports (but where spills
//   compete: see sameAsAfresh);
// - at the end, undoing every change gives the first document back, and redoing them all the
//   last one the history has.
//
// RUNS sets how many projects; SEED with FCPATH runs one case again (fast-check's seed and path, as
// a failure says them), and QUICK=1 stops at the first failure without shrinking it. TRACE=<file>
// keeps the last case's calls, one JSON line each.

import { appendFileSync, writeFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { RustSapwood } from "../api/served.ts";
import type { Op } from "../ops/ops.ts";
import type { RustDoc, RustReadable } from "../rust.ts";
import { int, pick, type Gen } from "./edits.ts";
import { forRust, genPatch, genPreview, genSchemaCall, View, type Call } from "./patches.ts";
import { answer, exported, readsOf } from "./reads.ts";
import { rustDoc } from "./docs.ts";
import { canonLines, isWasm } from "./rust.ts";
import { rust } from "./sapwood.ts";
import { genOp, issuesThere, start } from "./world.ts";

const RUNS = Number(process.env.RUNS ?? 150);
const core = rust();

/** Whether two documents are the same: by their lines in the browser's core, which can't compare them. */
const same = (a: RustDoc, b: RustDoc): boolean => (isWasm ? JSON.stringify(canonLines(a.lines())) === JSON.stringify(canonLines(b.lines())) : a.same(b));

/** The ops and inverse of what a call gave, where it changed something. */
function opsOf(r: unknown): { ops: Op[]; inverse: Op[] } | null {
  const c = r as { ops?: Op[]; inverse?: Op[] } | null;
  return c && Array.isArray(c.ops) && Array.isArray(c.inverse) && c.ops.length ? { ops: c.ops, inverse: c.inverse } : null;
}

/** Whether some formula's spill is blocked: by another's, which of them spills is first come, first served. */
const blocked = (r: RustReadable, s: RustSapwood): boolean =>
  [...s.doc.sheets.values()].some((x) => answer(r.version(), { name: "rows", args: { sheet: x.id, from: 0, count: 100_000 } }).includes("is in the way of its result"));

/**
 * The same, read of both: the project kept up and one built from its document. Two formulas
 * whose spills would overlap are an exception: which spills is the one worked out first, and a
 * project built afresh works them out in another order than the edits came in.
 */
async function sameAsAfresh(s: RustSapwood, g: Gen | null, why: () => string): Promise<void> {
  const fresh = new core.Writer(s.state, s.idSalt);
  try {
    await sameAs(s, fresh, g, why);
  } catch (e) {
    if (!blocked(s.w, s) && !blocked(fresh, s)) throw e;
  }
}
async function sameAs(s: RustSapwood, fresh: RustReadable, g: Gen | null, why: () => string): Promise<void> {
  const kept: RustReadable = s.w;
  expect(issuesThere(kept), why()).toEqual(issuesThere(fresh));
  expect(JSON.parse(kept.projection()), why()).toEqual(JSON.parse(fresh.projection()));
  for (const id of g ? [pick(g, ["a", "b", "c", "n", "t", "A"])] : ["a", "b"])
    for (const type of [undefined, "Weapon"]) expect(kept.references(id, type), `refs of ${id}, ${type}: ${why()}`).toEqual(fresh.references(id, type));
  const [v, w] = [kept.version(), fresh.version()];
  for (const q of readsOf(new View(s), g)) expect(answer(v, q), `${JSON.stringify(q)}: ${why()}`).toEqual(answer(w, q));
  for (const opts of [{ allowInvalid: true, skipPlugins: true, commit: "c1", branch: "main" }, g && int(g, 1) ? { allowInvalid: true, skipPlugins: true, refs: "id" } : {}])
    expect(await exported(v, opts), `export ${JSON.stringify(opts)}: ${why()}`).toEqual(await exported(w, opts));
}

describe("the Rust core's changes", () => {
  const run = async (g: Gen, count: number) => {
    const s = new RustSapwood(core, rustDoc(start), pick(g, ["", "k3_"]));
    const first = s.state;
    const log: string[] = [];
    const why = () => log.slice(-12).join("\n");
    if (process.env.TRACE) writeFileSync(process.env.TRACE, "");
    let n = 0;
    const call = (view: View): Call | null => {
      const k = int(g, 11);
      if (k === 0) return { name: pick(g, ["undo", "redo"]), args: {} };
      if (k <= 2) {
        const op = genOp(g, view.doc, () => `w${++n}`);
        return op && "kind" in op ? { name: "ops", args: { ops: [op] } } : null;
      }
      if (k === 3) return int(g, 2) ? genSchemaCall(g, view) : genPreview(g, view);
      return { name: "patch", args: { patches: Array.from({ length: int(g, 3) ? 1 : 2 + int(g, 1) }, () => genPatch(g, view)) } };
    };
    for (let i = 0; i < count; i++) {
      const view = new View(s);
      const c = call(view);
      if (!c) continue;
      const args = forRust(view, c);
      if (!args) continue;
      log.push(JSON.stringify(c));
      if (process.env.TRACE) appendFileSync(process.env.TRACE, `${log.at(-1)}\n`);
      const before = s.state;
      const r = s.w.call(c.name, JSON.stringify(args));
      const after = s.state;
      const change = typeof r === "string" ? opsOf(JSON.parse(r)) : null;
      if (typeof r !== "string" || (!change && c.name !== "undo" && c.name !== "redo")) expect(same(after, before), `nothing changed: ${why()}`).toBe(true);
      // (A document's own apply is a server's: not in the browser's core.)
      if (change && !isWasm) {
        const forth = before.fork();
        forth.apply(JSON.stringify(change.ops));
        expect(same(forth, after), `its ops: ${why()}`).toBe(true);
        const back = after.fork();
        back.apply(JSON.stringify(change.inverse));
        expect(same(back, before), `its inverse: ${why()}`).toBe(true);
      }
      expect(same(core.Doc.fromLines(after.lines()), after), `read back: ${why()}`).toBe(true);
      if (int(g, 5) === 0) await sameAsAfresh(s, g, why);
    }
    if (process.env.TRACE) appendFileSync(process.env.TRACE, "read all\n");
    await sameAsAfresh(s, g, why);
    if (process.env.TRACE) appendFileSync(process.env.TRACE, "undo all\n");
    // From the end of the history: what was undone last redone first.
    while (s.redo());
    const last: RustDoc = s.state;
    while (s.undo());
    expect(same(s.state, first), `all undone: ${why()}`).toBe(true);
    while (s.redo());
    expect(same(s.state, last), `all redone: ${why()}`).toBe(true);
  };
  it("keep to its invariants for random patches", async () => {
    await fc.assert(fc.asyncProperty(fc.gen(), (g) => run(g, 10)), process.env.SEED ? { seed: Number(process.env.SEED), path: process.env.FCPATH ?? "", endOnFailure: true } : { numRuns: RUNS, interruptAfterTimeLimit: 540_000, endOnFailure: process.env.QUICK === "1", ...(process.env.RUNS ? {} : { seed: 1 }) });
  }, 600_000);

  it("reads the same kept up as afresh, all of it, on the first project", async () => {
    await sameAsAfresh(new RustSapwood(core, rustDoc(start)), null, () => "the first project");
  });
});
