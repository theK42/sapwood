// Excel's database functions: DSUM(database, field, criteria) and the rest. The database is a
// table with headings in its first row; the criteria, headings with conditions under them. A
// row of the database counts when it meets every condition of any one row of the criteria.

import { numberList, type Ctx, type Fn } from "./args.ts";
import { type Expr, given } from "./bind.ts";
import { criterion } from "./criteria.ts";
import { STATS } from "./stats.ts";
import { FError, type Scalar, type Value, err, isArray, isErr, scalar, toText } from "./values.ts";

const VALUE = err("#VALUE!");

const name = (v: Scalar): string => {
  const t = toText(v);
  return isErr(t) ? "" : t.trim().toLowerCase();
};
/** The rows of a range (or array, as Google Sheets takes). */
function range(e: Expr, v: Value): Scalar[][] | FError {
  if (isArray(v)) return v.rows;
  const x = scalar(v);
  if (isErr(x)) return x;
  return e.k === "ref" ? [[x]] : new FError("#VALUE!", "Expected a range");
}

/** The field's cells in the rows that meet the criteria (the rows' first cells for DCOUNT without a field, as 1s). */
function matching(args: Expr[], ctx: Ctx, optional: boolean): Scalar[] | FError {
  if (args.length !== 3) return VALUE;
  const db = range(args[0]!, ctx.eval(args[0]!));
  const f = scalar(ctx.eval(args[1]!));
  const criteria = range(args[2]!, ctx.eval(args[2]!));
  if (isErr(db)) return db;
  if (isErr(f)) return f;
  if (isErr(criteria)) return criteria;
  const heads = db[0]!.map(name);
  let at: number | null = null;
  if (given(args[1]) || !optional) {
    const i = typeof f === "number" ? Math.trunc(f) - 1 : typeof f === "string" ? heads.indexOf(name(f)) : -1;
    if (i < 0 || i >= heads.length) return new FError("#VALUE!", "The database has no such field");
    at = i;
  }
  if (criteria.length < 2) return new FError("#VALUE!", "Criteria are headings with conditions under them");
  const cols = criteria[0]!.map((h) => heads.indexOf(name(h)));
  const tests: ((row: Scalar[]) => boolean)[][] = [];
  for (const row of criteria.slice(1)) {
    const all: ((row: Scalar[]) => boolean)[] = [];
    for (const [j, c] of row.entries()) {
      if (c === null || c === "") continue; // anything
      if (isErr(c)) return c;
      const col = cols[j]!;
      if (col < 0) return new FError("#VALUE!", "A condition's heading isn't one of the database's");
      const test = criterion(c, true);
      all.push((r) => test(r[col]!));
    }
    tests.push(all);
  }
  return db.slice(1).filter((r) => tests.some((all) => all.every((t) => t(r)))).map((r) => (at === null ? 1 : r[at]!));
}

/** A database function of the matching cells. */
const ofCells = (f: (cells: Scalar[]) => Value, optional = false): Fn => (args, ctx) => {
  const cells = matching(args, ctx, optional);
  return isErr(cells) ? cells : f(cells);
};
/** One of the matching numbers; the first error among the cells is the result. */
const ofNumbers = (f: (xs: number[]) => Value): Fn => ofCells((cells) => {
  const xs = numberList({ k: "omit" }, { kind: "array", rows: [cells] });
  return isErr(xs) ? xs : f(xs);
});
/** The same, as the function of that name does it. */
const as = (fn: string): Fn => ofCells((cells) => STATS[fn]!([{ k: "omit" }], { eval: () => ({ kind: "array", rows: [cells] }) }));

export const DATABASE: Record<string, Fn> = {
  DSUM: ofNumbers((xs) => xs.reduce((a, b) => a + b, 0)),
  DPRODUCT: ofNumbers((xs) => (xs.length ? xs.reduce((a, b) => a * b) : 0)),
  DAVERAGE: ofNumbers((xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : err("#DIV/0!"))),
  DMAX: ofNumbers((xs) => (xs.length ? xs.reduce((a, b) => Math.max(a, b)) : 0)),
  DMIN: ofNumbers((xs) => (xs.length ? xs.reduce((a, b) => Math.min(a, b)) : 0)),
  DCOUNT: ofCells((cells) => cells.filter((x) => typeof x === "number").length, true),
  DCOUNTA: ofCells((cells) => cells.filter((x) => x !== null).length, true),
  /** DGET: the one match's cell: #VALUE! if there's none, #NUM! if there are more. */
  DGET: ofCells((cells) => (cells.length === 0 ? VALUE : cells.length > 1 ? err("#NUM!") : cells[0]!)),
  DVAR: as("VAR.S"),
  DVARP: as("VAR.P"),
  DSTDEV: as("STDEV.S"),
  DSTDEVP: as("STDEV.P"),
};
