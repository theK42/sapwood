// The functions that take a LAMBDA: MAP, REDUCE, SCAN, BYROW, BYCOL and MAKEARRAY. LET, LAMBDA
// and ISOMITTED themselves need the names in scope, so the engine evaluates them (Engine.call).

import { type Expr, given } from "./bind.ts";
import { type ArrayValue, FError, type LambdaValue, type Scalar, type Value, err, isArray, isErr, isLambda, scalar, toNumber } from "./values.ts";

type Ctx = { eval(e: Expr): Value; evalArray(e: Expr): Value; apply(fn: Value, args: Value[]): Value };
type Fn = (args: Expr[], ctx: Ctx) => Value;

const VALUE = err("#VALUE!");
const NA = err("#N/A");
const array = (rows: Scalar[][]): ArrayValue => ({ kind: "array", rows });

/** The most cells MAKEARRAY makes. */
const MAX_CELLS = 1_000_000;

/** The last argument, a LAMBDA taking `n` parameters. */
function lambdaOf(e: Expr | undefined, ctx: Ctx, n: number): LambdaValue | FError {
  if (!e) return VALUE;
  const f = ctx.eval(e);
  if (isErr(f)) return f;
  if (!isLambda(f)) return new FError("#VALUE!", "Expected a LAMBDA");
  if (f.params.length !== n) return new FError("#VALUE!", `The LAMBDA needs ${n} parameter${n === 1 ? "" : "s"} here`);
  return f;
}

/** An array argument as rows, read in array mode (MAP(A1:A3*2, ...)). */
function grid(e: Expr, ctx: Ctx): Scalar[][] {
  const v = ctx.evalArray(e);
  return isArray(v) ? v.rows : [[scalar(v)]];
}

/** What a LAMBDA gave for one cell: a single value (an array in a cell is #CALC!, as in Excel). */
function one(v: Value): Scalar {
  if (isArray(v)) {
    if (v.rows.length === 1 && v.rows[0]!.length === 1) return v.rows[0]![0]!;
    return new FError("#CALC!", "The LAMBDA gave an array where one value goes");
  }
  return scalar(v);
}

export const LAMBDAS: Record<string, Fn> = {
  /**
   * MAP(array1, [array2, ...], lambda): the LAMBDA on each cell (and the cells at the same place
   * in the other arrays). A single value goes with every cell; past a smaller array's edge, #N/A.
   */
  MAP: (args, ctx) => {
    if (args.length < 2) return VALUE;
    const fn = lambdaOf(args.at(-1), ctx, args.length - 1);
    if (isErr(fn)) return fn;
    const gs = args.slice(0, -1).map((a) => grid(a, ctx));
    const h = Math.max(...gs.map((g) => g.length));
    const w = Math.max(...gs.map((g) => g[0]?.length ?? 0));
    const at = (g: Scalar[][], i: number, j: number): Scalar => {
      if (g.length === 1 && g[0]!.length === 1) return g[0]![0]!;
      const v = g[i]?.[j];
      return v === undefined ? NA : v; // a blank cell is null
    };
    return array(Array.from({ length: h }, (_, i) => Array.from({ length: w }, (_, j) => one(ctx.apply(fn, gs.map((g) => at(g, i, j)))))));
  },
  /** REDUCE([initial_value], array, lambda(accumulator, value)): the accumulator through every cell, by rows. */
  REDUCE: (args, ctx) => {
    if (args.length !== 3) return VALUE;
    const fn = lambdaOf(args[2], ctx, 2);
    if (isErr(fn)) return fn;
    let acc: Value = given(args[0]) ? ctx.eval(args[0]) : 0;
    for (const x of grid(args[1]!, ctx).flat()) acc = ctx.apply(fn, [acc, x]);
    return acc;
  },
  /** SCAN([initial_value], array, lambda(accumulator, value)): REDUCE's accumulator after each cell, in the array's shape. */
  SCAN: (args, ctx) => {
    if (args.length !== 3) return VALUE;
    const fn = lambdaOf(args[2], ctx, 2);
    if (isErr(fn)) return fn;
    let acc: Value = given(args[0]) ? ctx.eval(args[0]) : 0;
    return array(
      grid(args[1]!, ctx).map((r) =>
        r.map((x) => {
          const v = one(ctx.apply(fn, [acc, x]));
          acc = v;
          return v;
        }),
      ),
    );
  },
  /** BYROW(array, lambda(row)): one value from each row, as a column. */
  BYROW: (args, ctx) => {
    if (args.length !== 2) return VALUE;
    const fn = lambdaOf(args[1], ctx, 1);
    if (isErr(fn)) return fn;
    return array(grid(args[0]!, ctx).map((r) => [one(ctx.apply(fn, [array([r])]))]));
  },
  /** BYCOL(array, lambda(column)): one value from each column, as a row. */
  BYCOL: (args, ctx) => {
    if (args.length !== 2) return VALUE;
    const fn = lambdaOf(args[1], ctx, 1);
    if (isErr(fn)) return fn;
    const g = grid(args[0]!, ctx);
    const w = g[0]?.length ?? 0;
    return array([Array.from({ length: w }, (_, j) => one(ctx.apply(fn, [array(g.map((r) => [r[j] ?? null]))])))]);
  },
  /** MAKEARRAY(rows, cols, lambda(row, col)): an array of the LAMBDA's values at each 1-based row and column. */
  MAKEARRAY: (args, ctx) => {
    if (args.length !== 3) return VALUE;
    const rv = ctx.eval(args[0]!);
    const cv = ctx.eval(args[1]!);
    if (isArray(rv) || isArray(cv)) return VALUE; // a count, not an array
    const r = toNumber(rv);
    const c = toNumber(cv);
    if (isErr(r)) return r;
    if (isErr(c)) return c;
    const h = Math.trunc(r);
    const w = Math.trunc(c);
    if (h < 1 || w < 1) return VALUE;
    if (h * w > MAX_CELLS) return new FError("#NUM!", "Too many cells");
    const fn = lambdaOf(args[2], ctx, 2);
    if (isErr(fn)) return fn;
    return array(Array.from({ length: h }, (_, i) => Array.from({ length: w }, (_, j) => one(ctx.apply(fn, [i + 1, j + 1])))));
  },
  // Evaluated by the engine, which has the names in scope; here so they're listed as functions.
  LET: () => VALUE,
  LAMBDA: () => VALUE,
  ISOMITTED: () => VALUE,
};
