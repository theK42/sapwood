// How Excel's functions read their arguments: numbers, TRUE/FALSE, and lists of numbers.

import { type Expr, given } from "./bind.ts";
import { type FError, type Scalar, type Value, err, isArray, isErr, scalar, toBool, toNumber } from "./values.ts";

export type Ctx = { eval(e: Expr): Value };
export type Fn = (args: Expr[], ctx: Ctx) => Value;

/** A number, or #NUM! for one that isn't finite. */
export const result = (x: number): Value => (Number.isFinite(x) ? x : err("#NUM!"));

/** The arguments as numbers (min..max of them), or the first error. */
export function nums(args: Expr[], ctx: Ctx, min: number, max = min): number[] | FError {
  if (args.length < min || args.length > max) return err("#VALUE!");
  const out: number[] = [];
  for (const a of args) {
    const x = toNumber(ctx.eval(a));
    if (isErr(x)) return x;
    out.push(x);
  }
  return out;
}

/** A function of numbers: `f` gets them, already checked for count and errors. */
export const fn = (min: number, max: number, f: (xs: number[]) => Value): Fn => (args, ctx) => {
  const xs = nums(args, ctx, min, max);
  return isErr(xs) ? xs : f(xs);
};

/** A function of `n` numbers, then TRUE or FALSE (whether a distribution is cumulative). */
export const flagged = (n: number, f: (xs: number[], flag: boolean) => Value): Fn => (args, ctx) => {
  if (args.length !== n + 1) return err("#VALUE!");
  const xs = nums(args.slice(0, n), ctx, n);
  const c = toBool(ctx.eval(args[n]!));
  return isErr(xs) ? xs : isErr(c) ? c : f(xs, c);
};

/** An optional argument as a number: its default when there is none, or it's left out between commas. */
export function optional(args: Expr[], ctx: Ctx, i: number, d: number): number | FError {
  return given(args[i]) ? toNumber(ctx.eval(args[i])) : d;
}

/**
 * The numbers of a list argument, as Excel reads them: from a range or array only the numbers
 * count (blanks, text and TRUE/FALSE are skipped); typed in, a value is converted. Or the first error.
 */
export function numberList(e: Expr, v: Value): number[] | FError {
  if (isArray(v)) {
    const out: number[] = [];
    for (const row of v.rows) for (const x of row) {
      if (isErr(x)) return x;
      if (typeof x === "number") out.push(x);
    }
    return out;
  }
  const s = scalar(v);
  if (isErr(s)) return s;
  if (e.k === "omit") return [0]; // left out between commas: 0, counted (STDEV(1,,3))
  if (e.k === "ref") return typeof s === "number" ? [s] : []; // a single cell is a range too
  if (s === null) return [];
  if (typeof s === "boolean") return [s ? 1 : 0];
  if (typeof s === "string") {
    const n = s.trim() === "" ? NaN : Number(s);
    return Number.isFinite(n) ? [n] : err("#VALUE!");
  }
  return [s];
}

/** All the numbers of the arguments, as number lists; or the first error. */
export function allNumbers(args: Expr[], ctx: Ctx): number[] | FError {
  if (args.length === 0) return err("#VALUE!");
  const out: number[] = [];
  for (const a of args) {
    const xs = numberList(a, ctx.eval(a));
    if (isErr(xs)) return xs;
    for (const x of xs) out.push(x); // one by one: a column can be past the stack's limit
  }
  return out;
}
/** A function of a list of numbers, over all its arguments. */
export const ofList = (f: (xs: number[]) => Value): Fn => (args, ctx) => {
  const xs = allNumbers(args, ctx);
  return isErr(xs) ? xs : f(xs);
};

/**
 * Values for the "A" functions (STDEVA, MINA, ...): from a range, blanks are skipped, text
 * counts as 0 and TRUE/FALSE as 1/0; typed in, text must read as a number.
 */
export const ofValues = (f: (xs: number[]) => Value): Fn => (args, ctx) => {
  if (args.length === 0) return err("#VALUE!");
  const out: number[] = [];
  for (const a of args) {
    const v = ctx.eval(a);
    if (isArray(v) || a.k === "ref") {
      for (const row of isArray(v) ? v.rows : [[scalar(v)]]) for (const x of row) {
        if (isErr(x)) return x;
        if (x !== null) out.push(typeof x === "number" ? x : x === true ? 1 : 0);
      }
      continue;
    }
    const s = scalar(v);
    if (s === null) continue;
    const n = typeof s === "string" ? numberList(a, s) : toNumber(s);
    if (isErr(n)) return n;
    out.push(typeof n === "number" ? n : n[0]!);
  }
  return f(out);
};

/**
 * Two lists read in pairs (x and y), each cell with the one at its place in the other: a pair
 * where either isn't a number is skipped. #N/A if one is longer.
 */
export function pairs(a: Value, b: Value): [number[], number[]] | FError {
  const cells = (v: Value): Scalar[] => (isArray(v) ? v.rows.flat() : [scalar(v)]);
  const [xs, ys] = [cells(a), cells(b)];
  if (xs.length !== ys.length) return err("#N/A");
  const out: [number[], number[]] = [[], []];
  for (let k = 0; k < xs.length; k++) {
    const x = xs[k]!;
    const y = ys[k]!;
    if (isErr(x)) return x;
    if (isErr(y)) return y;
    if (typeof x === "number" && typeof y === "number") (out[0].push(x), out[1].push(y));
  }
  return out;
}
