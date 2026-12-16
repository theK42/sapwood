// The Rust core's formulas against this core's (docs/rust-core.md, step 2): parsed, bound,
// written and worked out. Skipped if the Rust core isn't built (npm run rust).

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { formulaR1C1, moveFormula } from "../formula/bind.ts";
import { Project } from "../project/project.ts";
import { cloneDoc } from "../ops/doc.ts";
import type { Op } from "../ops/ops.ts";
import { anyStart } from "./anyEdits.ts";
import { int, pick, type Gen } from "./edits.ts";
import { genFormula, type FormulaWords } from "./formulas.ts";
import { applyRust, loadRust, toRust } from "./rust.ts";

const rust = loadRust()!;
const RUNS = Number(process.env.RUNS ?? 1000);
const prop = (name: string, body: (g: Gen) => void, runs = RUNS) => it(name, () => fc.assert(fc.property(fc.gen(), body), { numRuns: runs }), 600_000);

const WORDS: FormulaWords = { sheets: ["S", "T", "'U'", "n", "'root/S'", "'dlc/T'", "Nope", "'nope/S'"], rows: 12, cols: 9 };

describe.skipIf(!rust)("the Rust core's formulas", () => {
  prop("bind what's typed, and write it, as this one does", (g) => {
    const p = Project.fromDoc(cloneDoc(anyStart));
    p.wb.idSalt = "z";
    const r = toRust(rust, p.doc);
    const sheet = pick(g, [...p.doc.sheets.values()].filter((s) => s.kind !== "arm")).id;
    const input = int(g, 6) === 0 ? pick(g, ["", "'", "'=1", " 12 ", "1e3", "+.5", "true", "FALSE", "TRUE ", "0x10", "-", "=", "1.", " 1 ", "Infinity"]) : genFormula(g, WORDS);
    if (/[a-z$]\d{5,}|\d{5,}\s*:|:\s*\$?\d{5,}/i.test(input)) return; // a row far past the end: every row up to it is made
    const content = p.parseInput(sheet, input);
    const got = JSON.parse(r.parseInput(sheet, input, "z")) as { content: unknown; appends: [string, "row" | "col", string[]][] };
    expect(got.content, input).toEqual(JSON.parse(JSON.stringify(content)));
    const past: Record<string, string[]> = {};
    for (const s of p.wb.sheets.values())
      for (const axis of ["row", "col"] as const) {
        const ids = (axis === "row" ? s.rows : s.cols).order().slice((axis === "row" ? p.doc.sheets.get(s.id)!.rows : p.doc.sheets.get(s.id)!.cols).order.length);
        if (ids.length) past[`${s.id} ${axis}`] = ids;
      }
    expect(Object.fromEntries(got.appends.map(([s, axis, ids]) => [`${s} ${axis}`, ids]))).toEqual(past);
    if (!content) return;

    // In a cell, then written as rows and columns move under it.
    const d = p.doc.sheets.get(sheet)!;
    const [row, col] = [d.rows.order.at(1) ?? d.rows.order[0]!, d.cols.order.at(-1)!];
    const ops: Op[] = got.appends.map(([s, axis, ids]) => ({ kind: "insert", sheet: s, axis, after: p.doc.sheets.get(s)![axis === "row" ? "rows" : "cols"].order.at(-1) ?? null, ids }));
    ops.push({ kind: "setCell", sheet, row, col, content });
    const q = Project.fromDoc(cloneDoc(p.doc));
    const apply = (op: Op) => {
      q.apply([op]);
      expect(applyRust(r, [op])?.error).toBeUndefined();
      expect(r.formulaText(sheet, row, col), `${input} after ${JSON.stringify(op)}`).toBe(q.engine.formulaById(sheet, row, col));
    };
    for (const op of ops) apply(op);
    for (let i = 0; i < 3; i++) {
      const s = pick(g, [...q.doc.sheets.values()].filter((s) => s.rows.order.length > 2));
      const axis = pick(g, ["row", "col"] as const);
      const ax = axis === "row" ? s.rows : s.cols;
      const live = ax.order.filter((x) => !ax.dead.has(x) && x !== (s.id === sheet ? row : ""));
      const ids = axis === "col" ? live.slice(2) : live;
      if (ids.length < 2) continue;
      const id = pick(g, ids);
      if (int(g, 1) === 0) apply({ kind: "delete", sheet: s.id, axis, ids: [id] });
      else apply({ kind: "insert", sheet: s.id, axis, after: id, ids: [`new${i}`] });
    }
  });

  prop("move and compare formula text as this one does", (g) => {
    const input = int(g, 9) === 0 ? "text" : genFormula(g, WORDS);
    const [r, c] = [int(g, 8) - 4, int(g, 8) - 4];
    expect(rust.moveFormula(input, r, c), input).toBe(moveFormula(input, r, c));
    expect(rust.formulaR1C1(input, 1 + int(g, 5), 1 + int(g, 5)) === null, input).toBe(formulaR1C1(input, 1, 1) === null);
    expect(rust.formulaR1C1(input, 3, 4), input).toBe(formulaR1C1(input, 3, 4));
  });
});
