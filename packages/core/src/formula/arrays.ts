// Excel's functions that make arrays (MMULT, FREQUENCY, LINEST, LOGEST, CHOOSECOLS,
// CHOOSEROWS, UNIQUE) and a few text ones (DOLLAR, FIXED, NUMBERVALUE, ERROR.TYPE), written
// here because formula.js's are wrong or missing. On a scratch sheet an array spills into the
// cells below and to the right (engine.ts); elsewhere a cell shows its top-left value.

import { type Expr, given } from "./bind.ts";
import { numberList } from "./library.ts";
import { type ArrayValue, FError, type Scalar, type Value, compare, err, isArray, isErr, scalar, toBool, toNumber, toText } from "./values.ts";

type Ctx = { eval(e: Expr): Value; evalArray(e: Expr): Value };
type Fn = (args: Expr[], ctx: Ctx) => Value;

const NUM = err("#NUM!");
const VALUE = err("#VALUE!");
const NA = err("#N/A");
const EMPTY = () => new FError("#CALC!", "The result is empty");

const asArray = (v: Value): ArrayValue => (isArray(v) ? v : { kind: "array", rows: [[scalar(v)]] });
const array = (rows: Scalar[][]): ArrayValue => ({ kind: "array", rows });

/** A matrix of numbers; any cell that isn't one is #VALUE!. */
function matrix(v: Value): number[][] | FError {
  const out: number[][] = [];
  for (const row of asArray(v).rows) {
    const r: number[] = [];
    for (const x of row) {
      if (isErr(x)) return x;
      if (typeof x !== "number") return VALUE;
      r.push(x);
    }
    out.push(r);
  }
  return out;
}

/** Inverse of a square matrix by Gauss-Jordan elimination; null if singular. */
function inverse(a: number[][]): number[][] | null {
  const n = a.length;
  const m = a.map((row, i) => [...row, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(m[r]![c]!) > Math.abs(m[p]![c]!)) p = r;
    if (Math.abs(m[p]![c]!) < 1e-12) return null;
    [m[c], m[p]] = [m[p]!, m[c]!];
    const pivot = m[c]![c]!;
    for (let j = 0; j < 2 * n; j++) m[c]![j]! /= pivot;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = m[r]![c]!;
      if (f !== 0) for (let j = 0; j < 2 * n; j++) m[r]![j]! -= f * m[c]![j]!;
    }
  }
  return m.map((row) => row.slice(n));
}

/**
 * Least squares, as LINEST: y on the columns of x, with or without a constant. Coefficients
 * last variable first, then the constant; and with `stats`, Excel's four rows more.
 */
function linest(y: number[], xs: number[][], withConst: boolean, stats: boolean): Value {
  const n = y.length;
  const k = xs[0]?.length ?? 0;
  const X = xs.map((row) => (withConst ? [...row, 1] : row));
  const p = k + (withConst ? 1 : 0);
  const xtx = Array.from({ length: p }, (_, i) => Array.from({ length: p }, (_, j) => X.reduce((s, r) => s + r[i]! * r[j]!, 0)));
  const xty = Array.from({ length: p }, (_, i) => X.reduce((s, r, t) => s + r[i]! * y[t]!, 0));
  const inv = inverse(xtx);
  if (!inv) return NUM;
  const beta = inv.map((row) => row.reduce((s, v, j) => s + v * xty[j]!, 0));
  const coefs = beta.slice(0, k).reverse();
  const b = withConst ? beta[k]! : 0;
  const first: Scalar[] = [...coefs, b];
  if (!stats) return array([first]);
  const fitted = X.map((r) => r.reduce((s, v, j) => s + v * beta[j]!, 0));
  const mean = y.reduce((s, v) => s + v, 0) / n;
  const ssresid = y.reduce((s, v, t) => s + (v - fitted[t]!) ** 2, 0);
  const ssreg = withConst ? fitted.reduce((s, f) => s + (f - mean) ** 2, 0) : fitted.reduce((s, f) => s + f * f, 0);
  const df = n - p;
  const sey = df > 0 ? Math.sqrt(ssresid / df) : NaN;
  const se = beta.map((_, j) => Math.sqrt(inv[j]![j]! * sey * sey));
  const pad = (row: Scalar[]) => [...row, ...Array<Scalar>(k + 1 - row.length).fill(NA)];
  const num = (x: number): Scalar => (Number.isFinite(x) ? x : NUM);
  return array([
    first,
    [...se.slice(0, k).reverse().map(num), withConst ? num(se[k]!) : NA],
    pad([num(ssreg / (ssreg + ssresid)), num(sey)]),
    pad([num(ssreg / k / (ssresid / df)), df]),
    pad([ssreg, ssresid]),
  ]);
}

/** LINEST's and LOGEST's arguments: y, the x columns (one row per observation), and the flags. */
function regression(args: Expr[], ctx: Ctx): { y: number[]; xs: number[][]; withConst: boolean; stats: boolean } | FError {
  if (args.length < 1 || args.length > 4) return VALUE;
  const ym = matrix(ctx.eval(args[0]!));
  if (isErr(ym)) return ym;
  const byRow = ym.length === 1 && (ym[0]?.length ?? 0) > 1; // y across a row: observations are columns
  const y = ym.flat();
  let xs: number[][];
  if (given(args[1])) {
    const xm = matrix(ctx.eval(args[1]));
    if (isErr(xm)) return xm;
    if (byRow) {
      if ((xm[0]?.length ?? 0) !== y.length) return err("#REF!");
      xs = y.map((_, t) => xm.map((row) => row[t]!));
    } else if (xm.length === y.length) xs = xm;
    else if (xm.length === 1 && xm[0]!.length === y.length) xs = xm[0]!.map((v) => [v]);
    else return err("#REF!");
  } else xs = y.map((_, t) => [t + 1]);
  const withConst = given(args[2]) ? toBool(ctx.eval(args[2])) : true;
  const stats = given(args[3]) ? toBool(ctx.eval(args[3])) : false;
  if (isErr(withConst)) return withConst;
  if (isErr(stats)) return stats;
  return { y, xs, withConst, stats };
}

const trunc = (v: Value): number | FError => {
  const n = toNumber(v);
  return isErr(n) ? n : Math.trunc(n);
};

/** Rows or columns picked by number from 1, or from the end when negative. */
function choose(args: Expr[], ctx: Ctx, cols: boolean): Value {
  if (args.length < 2) return VALUE;
  const a = asArray(ctx.eval(args[0]!));
  const lines = cols ? (a.rows[0] ?? []).map((_, c) => a.rows.map((r) => r[c] ?? null)) : a.rows;
  const picked: Scalar[][] = [];
  for (const e of args.slice(1)) {
    const v = ctx.eval(e);
    for (const x of asArray(v).rows.flat()) {
      const i = trunc(x);
      if (isErr(i)) return i;
      const at = i < 0 ? lines.length + i : i - 1;
      if (i === 0 || at < 0 || at >= lines.length) return VALUE;
      picked.push(lines[at]!);
    }
  }
  return array(cols ? (picked[0] ?? []).map((_, r) => picked.map((line) => line[r] ?? null)) : picked);
}

/** A number rounded half away from zero to `d` places (negative: to tens, hundreds...), exactly as written. */
function roundTo(x: number, d: number): number {
  const a = Math.abs(x);
  if (a >= 1e21 || d > 15) return x; // past a double's digits, rounding changes nothing
  return Math.sign(x) * Number(`${Math.round(Number(`${a}e${d}`))}e${-d}`);
}

/** A number with `d` decimals (0 if negative) and, unless `plain`, thousands commas. */
function grouped(x: number, d: number, plain: boolean): string {
  let s = Math.abs(x).toFixed(Math.min(Math.max(d, 0), 100));
  if (d > 100) s += "0".repeat(d - 100);
  if (plain) return s;
  const [whole, frac] = s.split(".") as [string, string?];
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (frac !== undefined ? `.${frac}` : "");
}

/** DOLLAR and FIXED: a number, the decimals (at most 127), as text. */
function formatted(args: Expr[], ctx: Ctx, max: number, f: (x: number, d: number, flag: boolean) => string): Value {
  if (args.length < 1 || args.length > max) return VALUE;
  const x = toNumber(ctx.eval(args[0]!));
  if (isErr(x)) return x;
  const d = args[1] ? trunc(ctx.eval(args[1])) : 2;
  if (isErr(d)) return d;
  if (d > 127) return VALUE;
  const flag = args[2] ? toBool(ctx.eval(args[2])) : false;
  if (isErr(flag)) return flag;
  return f(roundTo(x, d), d, flag);
}

const ERROR_NUMBERS: Record<string, number> = { "#NULL!": 1, "#DIV/0!": 2, "#VALUE!": 3, "#REF!": 4, "#NAME?": 5, "#NUM!": 6, "#N/A": 7, "#SPILL!": 9, "#CALC!": 14 };

export const ARRAYS: Record<string, Fn> = {
  MMULT: (args, ctx) => {
    if (args.length !== 2) return VALUE;
    const a = matrix(ctx.eval(args[0]!));
    const b = matrix(ctx.eval(args[1]!));
    if (isErr(a)) return a;
    if (isErr(b)) return b;
    if ((a[0]?.length ?? 0) !== b.length) return VALUE;
    return array(a.map((row) => (b[0] ?? []).map((_, j) => row.reduce((s, v, i) => s + v * b[i]![j]!, 0))));
  },
  /** FREQUENCY(data, bins): how many values fall in each bin (up to and including it), and above the last. */
  FREQUENCY: (args, ctx) => {
    if (args.length !== 2) return VALUE;
    const data = numberList(args[0]!, ctx.eval(args[0]!));
    const bins = numberList(args[1]!, ctx.eval(args[1]!));
    if (isErr(data)) return data;
    if (isErr(bins)) return bins;
    if (bins.length === 0) return array([[data.length]]);
    const order = bins.map((b, i) => [b, i] as const).sort((x, y) => x[0] - y[0]);
    const counts = Array<number>(bins.length + 1).fill(0);
    for (const v of data) {
      const at = order.findIndex(([b]) => v <= b);
      counts[at < 0 ? bins.length : order[at]![1]]!++;
    }
    return array(counts.map((c) => [c]));
  },
  LINEST: (args, ctx) => {
    const r = regression(args, ctx);
    return isErr(r) ? r : linest(r.y, r.xs, r.withConst, r.stats);
  },
  /** LOGEST: y = b * m1^x1 * m2^x2 ..., fitted as LINEST on ln(y). */
  LOGEST: (args, ctx) => {
    const r = regression(args, ctx);
    if (isErr(r)) return r;
    if (r.y.some((v) => v <= 0)) return NUM;
    const out = linest(r.y.map(Math.log), r.xs, r.withConst, r.stats);
    if (!isArray(out)) return out;
    const first = out.rows[0]!.map((v) => (typeof v === "number" ? Math.exp(v) : v));
    return array([first, ...out.rows.slice(1)]);
  },
  CHOOSECOLS: (args, ctx) => choose(args, ctx, true),
  CHOOSEROWS: (args, ctx) => choose(args, ctx, false),
  /** UNIQUE(array, [by_col], [exactly_once]): rows (or columns) in order of first appearance, case-insensitively. */
  UNIQUE: (args, ctx) => {
    if (args.length < 1 || args.length > 3) return VALUE;
    const a = asArray(ctx.eval(args[0]!));
    const byCol = args[1] ? toBool(ctx.eval(args[1])) : false;
    const once = args[2] ? toBool(ctx.eval(args[2])) : false;
    if (isErr(byCol)) return byCol;
    if (isErr(once)) return once;
    const lines = byCol ? (a.rows[0] ?? []).map((_, c) => a.rows.map((r) => r[c] ?? null)) : a.rows;
    const same = (x: Scalar[], y: Scalar[]) => x.every((v, i) => compare(v ?? "", y[i] ?? "") === 0 && typeof (v ?? "") === typeof (y[i] ?? ""));
    const groups: { line: Scalar[]; n: number }[] = [];
    for (const line of lines) {
      const g = groups.find((x) => same(x.line, line));
      if (g) g.n++;
      else groups.push({ line, n: 1 });
    }
    const kept = groups.filter((g) => !once || g.n === 1).map((g) => g.line);
    if (kept.length === 0) return EMPTY();
    return array(byCol ? kept[0]!.map((_, r) => kept.map((line) => line[r] ?? null)) : kept);
  },

  /** SEQUENCE(rows, [columns], [start], [step]): numbers counting along each row, then down. */
  SEQUENCE: (args, ctx) => {
    if (args.length < 1 || args.length > 4) return VALUE;
    const n: number[] = [];
    for (const [i, d] of [[0, 1], [1, 1], [2, 1], [3, 1]] as const) {
      const x = given(args[i]) ? toNumber(ctx.eval(args[i])) : d; // a blank cell is 0; left out, the default
      if (isErr(x)) return x;
      n.push(i < 2 ? Math.trunc(x) : x);
    }
    const [rows, cols, start, step] = n as [number, number, number, number];
    if (rows < 0 || cols < 0) return VALUE;
    if (rows === 0 || cols === 0) return EMPTY();
    if (rows * cols > 1_000_000) return NUM;
    return array(Array.from({ length: rows }, (_, r) => Array.from({ length: cols }, (_, c) => start + (r * cols + c) * step)));
  },
  /**
   * FILTER(array, include, [if_empty]): the rows of an array where include (a column as tall)
   * is true, or its columns where include (a row as wide) is; if_empty, or #CALC!, if none.
   */
  FILTER: (args, ctx) => {
    if (args.length < 2 || args.length > 3) return VALUE;
    const a = asArray(ctx.eval(args[0]!));
    const inc = asArray(ctx.evalArray(args[1]!)); // FILTER(A1:C9, B1:B9 > 30)
    const h = a.rows.length;
    const w = a.rows[0]?.length ?? 0;
    const flags = inc.rows.flat();
    const byRow = inc.rows.length === h && (inc.rows[0]?.length ?? 0) === 1;
    const byCol = inc.rows.length === 1 && (inc.rows[0]?.length ?? 0) === w;
    if (!byRow && !byCol) return VALUE;
    const keep: boolean[] = [];
    for (const f of flags) {
      if (isErr(f)) return f;
      if (typeof f === "string") return VALUE;
      keep.push(f === true || (typeof f === "number" && f !== 0));
    }
    const out = byRow && !(byCol && h === 1) ? a.rows.filter((_, r) => keep[r]) : a.rows.map((row) => row.filter((_, c) => keep[c]));
    if (out.length === 0 || out[0]!.length === 0) return given(args[2]) ? ctx.eval(args[2]) : new FError("#CALC!", "No rows match");
    return array(out);
  },

  /** DOLLAR(number, [decimals]): "$1,234.57", negatives in brackets: "($1,234.57)". */
  DOLLAR: (args, ctx) => formatted(args, ctx, 2, (x, d) => (x < 0 ? `($${grouped(x, d, false)})` : `$${grouped(x, d, false)}`)),
  /** FIXED(number, [decimals], [no_commas]): "1,234.57". */
  FIXED: (args, ctx) => formatted(args, ctx, 3, (x, d, plain) => (x < 0 ? "-" : "") + grouped(x, d, plain)),
  /** NUMBERVALUE(text, [decimal_separator], [group_separator]): text as a number, whatever its locale. */
  NUMBERVALUE: (args, ctx) => {
    if (args.length < 1 || args.length > 3) return VALUE;
    const t = toText(ctx.eval(args[0]!));
    if (isErr(t)) return t;
    const sep = (i: number, d: string): string | FError => {
      if (!args[i]) return d;
      const s = toText(ctx.eval(args[i]!));
      return isErr(s) ? s : s === "" ? d : s[0]!; // blank: the default
    };
    const dec = sep(1, ".");
    const grp = sep(2, ",");
    if (isErr(dec)) return dec;
    if (isErr(grp)) return grp;
    if (dec === grp) return VALUE;
    let s = t.replace(/\s/g, "");
    if (s === "") return 0;
    let pct = 0;
    while (s.endsWith("%")) (s = s.slice(0, -1)), pct++;
    const at = s.indexOf(dec);
    if (at >= 0 && s.indexOf(dec, at + 1) >= 0) return VALUE;
    const [whole, frac = ""] = at >= 0 ? [s.slice(0, at), s.slice(at + 1)] : [s, ""];
    if (frac.includes(grp)) return VALUE;
    const digits = whole.split(grp).join("") + (at >= 0 ? `.${frac}` : "");
    if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(digits)) return VALUE;
    return Number(digits) / 100 ** pct;
  },
  /** ERROR.TYPE(value): Excel's number for an error (#DIV/0! is 2); #N/A for anything else. */
  "ERROR.TYPE": (args, ctx) => {
    if (args.length !== 1) return VALUE;
    const v = scalar(ctx.eval(args[0]!));
    return isErr(v) ? (ERROR_NUMBERS[v.code] ?? NA) : NA;
  },
};

