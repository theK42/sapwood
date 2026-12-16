// Excel's functions that make arrays (MMULT, LINEST, TREND, SORT, HSTACK and the like) and a
// few text ones (DOLLAR, FIXED, NUMBERVALUE, ERROR.TYPE). On a scratch sheet an array spills into the
// cells below and to the right (engine.ts); elsewhere a cell shows its top-left value.

import { type Expr, given } from "./bind.ts";
import { numberList } from "./args.ts";
import { type ArrayValue, FError, type Scalar, type Value, column, compare, err, isArray, isErr, scalar, toBool, toNumber, toText } from "./values.ts";

type Ctx = { eval(e: Expr): Value; evalArray(e: Expr): Value };
type Fn = (args: Expr[], ctx: Ctx) => Value;

const NUM = err("#NUM!");
const VALUE = err("#VALUE!");
const NA = err("#N/A");
/** The most cells an array made from nothing has. */
const MAX_CELLS = 1_000_000;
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

/** A square matrix's determinant, by elimination with partial pivoting. */
function determinant(a: number[][]): number {
  const m = a.map((r) => [...r]);
  const n = m.length;
  let det = 1;
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(m[r]![c]!) > Math.abs(m[p]![c]!)) p = r;
    if (m[p]![c] === 0) return 0;
    if (p !== c) {
      [m[c], m[p]] = [m[p]!, m[c]!];
      det = -det;
    }
    det *= m[c]![c]!;
    for (let r = c + 1; r < n; r++) {
      const f = m[r]![c]! / m[c]![c]!;
      for (let j = c; j < n; j++) m[r]![j]! -= f * m[c]![j]!;
    }
  }
  return det;
}

/** TOCOL and TOROW: an array's cells in order (by row, or by column), some skipped. */
function line(args: Expr[], ctx: Ctx, column: boolean): Value {
  if (args.length < 1 || args.length > 3) return VALUE;
  const a = asArray(ctx.eval(args[0]!));
  const ignore = given(args[1]) ? trunc(ctx.eval(args[1])) : 0;
  const byCol = given(args[2]) ? toBool(ctx.eval(args[2])) : false;
  if (isErr(ignore)) return ignore;
  if (isErr(byCol)) return byCol;
  if (ignore < 0 || ignore > 3) return VALUE;
  const w = a.rows[0]?.length ?? 0;
  const cells = byCol ? Array.from({ length: w }, (_, c) => a.rows.map((r) => r[c] ?? null)).flat() : a.rows.flat();
  const kept = cells.filter((x) => !((ignore & 1 && x === null) || (ignore & 2 && isErr(x))));
  if (kept.length === 0) return EMPTY();
  return array(column ? kept.map((x) => [x]) : [kept]);
}

/** WRAPROWS and WRAPCOLS. */
function wrap(args: Expr[], ctx: Ctx, rows: boolean): Value {
  if (args.length < 2 || args.length > 3) return VALUE;
  const a = asArray(ctx.eval(args[0]!));
  if (a.rows.length > 1 && (a.rows[0]?.length ?? 0) > 1) return VALUE; // a row or a column
  const n = trunc(ctx.eval(args[1]!));
  if (isErr(n)) return n;
  if (n < 1 || n > MAX_CELLS) return NUM;
  const pad: Scalar = given(args[2]) ? scalar(ctx.eval(args[2])) : NA;
  const xs = a.rows.flat();
  const lines: Scalar[][] = [];
  for (let i = 0; i < xs.length; i += n) {
    const l = xs.slice(i, i + n);
    lines.push([...l, ...new Array<Scalar>(n - l.length).fill(pad)]);
  }
  return array(rows ? lines : Array.from({ length: n }, (_, r) => lines.map((l) => l[r]!)));
}

/** Inverse of a square matrix by Gauss-Jordan elimination; null if singular. */
function inverse(a: number[][]): number[][] | null {
  const n = a.length;
  const size = a.map((_, c) => a.reduce((s, row) => Math.max(s, Math.abs(row[c]!)), 0));
  const m = a.map((row, i) => [...row, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(m[r]![c]!) > Math.abs(m[p]![c]!)) p = r;
    if (!(Math.abs(m[p]![c]!) > 1e-14 * size[c]!)) return null;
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

/** The mean: exactly the value, when they're all the same. */
const mean = (xs: number[]): number => (xs.every((x) => x === xs[0]) ? (xs[0] ?? NaN) : xs.reduce((s, x) => s + x, 0) / xs.length);

/**
 * Least squares of y on the x columns, with a constant or through 0: measured from the means, so
 * large x's (dates) lose no digits. Null if the columns depend on each other.
 */
function fit(y: number[], xs: number[][], withConst: boolean): { beta: number[]; b: number; inv: number[][]; mx: number[]; my: number } | null {
  const k = xs[0]?.length ?? 0;
  const mx = Array.from({ length: k }, (_, j) => (withConst ? mean(xs.map((r) => r[j]!)) : 0));
  const my = withConst ? mean(y) : 0;
  const X = xs.map((r) => r.map((x, j) => x - mx[j]!));
  const xtx = mx.map((_, i) => mx.map((_, j) => X.reduce((s, r) => s + r[i]! * r[j]!, 0)));
  const xty = mx.map((_, i) => X.reduce((s, r, t) => s + r[i]! * (y[t]! - my), 0));
  const inv = inverse(xtx);
  if (!inv) return null;
  const beta = inv.map((row) => row.reduce((s, v, j) => s + v * xty[j]!, 0));
  return { beta, b: my - beta.reduce((s, v, j) => s + v * mx[j]!, 0), inv, mx, my };
}

/**
 * LINEST: y on the x columns, with a constant term or through 0. The coefficients, the
 * last variable first, then the constant; and with `stats`, Excel's four rows more.
 */
function linest(y: number[], xs: number[][], withConst: boolean, stats: boolean): Value {
  const n = y.length;
  const k = xs[0]?.length ?? 0;
  const f = fit(y, xs, withConst);
  if (!f) return NUM;
  const { beta, b, inv, mx, my } = f;
  const first: Scalar[] = [...beta].reverse();
  first.push(b);
  if (!stats) return array([first]);
  const fitted = xs.map((r) => r.reduce((s, x, j) => s + (x - mx[j]!) * beta[j]!, my));
  const ssresid = y.reduce((s, v, t) => s + (v - fitted[t]!) ** 2, 0);
  const ssreg = fitted.reduce((s, v) => s + (v - my) ** 2, 0);
  const df = n - k - (withConst ? 1 : 0);
  const sey = df > 0 ? Math.sqrt(ssresid / df) : NaN;
  const se = beta.map((_, j) => Math.sqrt(inv[j]![j]!) * sey);
  const seb = Math.sqrt(1 / n + mx.reduce((s, p, i) => s + mx.reduce((t, q, j) => t + p * q * inv[i]![j]!, 0), 0)) * sey;
  const pad = (row: Scalar[]) => [...row, ...Array<Scalar>(k + 1 - row.length).fill(NA)];
  const num = (x: number): Scalar => (Number.isFinite(x) ? x : NUM);
  return array([
    first,
    [...se.reverse().map(num), withConst ? num(seb) : NA],
    pad([num(ssreg / (ssreg + ssresid)), num(sey)]),
    pad([num(ssreg / k / (ssresid / df)), df]),
    pad([ssreg, ssresid]),
  ]);
}

/** The known y's of a regression, and its x columns: one row per observation. */
interface Known {
  y: number[];
  xs: number[][];
  /** Observations across a row, so that variables go down. */
  byRow: boolean;
  /** One variable, its x's laid out as the y's. */
  alike: boolean;
}
function known(args: Expr[], ctx: Ctx): Known | FError {
  const ym = matrix(ctx.eval(args[0]!));
  if (isErr(ym)) return ym;
  const byRow = ym.length === 1 && (ym[0]?.length ?? 0) > 1;
  const y = ym.flat();
  if (!given(args[1])) return { y, xs: y.map((_, t) => [t + 1]), byRow, alike: true };
  const xm = matrix(ctx.eval(args[1]));
  if (isErr(xm)) return xm;
  const [h, w] = [xm.length, xm[0]?.length ?? 0];
  const one = () => xm.flat().map((v) => [v]);
  if (h === ym.length && w === ym[0]!.length) return { y, xs: one(), byRow, alike: true };
  if (byRow && w === y.length) return { y, xs: y.map((_, t) => xm.map((row) => row[t]!)), byRow, alike: false };
  if (!byRow && h === y.length) return { y, xs: xm, byRow, alike: false };
  if (!byRow && h === 1 && w === y.length) return { y, xs: one(), byRow, alike: true };
  return err("#REF!");
}

/** LINEST's and LOGEST's arguments: y, the x columns (one row per observation), and the flags. */
function regression(args: Expr[], ctx: Ctx): { y: number[]; xs: number[][]; withConst: boolean; stats: boolean } | FError {
  if (args.length < 1 || args.length > 4) return VALUE;
  const k = known(args, ctx);
  const withConst = given(args[2]) ? toBool(ctx.eval(args[2])) : true;
  const stats = given(args[3]) ? toBool(ctx.eval(args[3])) : false;
  if (isErr(k)) return k;
  if (isErr(withConst)) return withConst;
  if (isErr(stats)) return stats;
  return { y: k.y, xs: k.xs, withConst, stats };
}

/**
 * TREND and GROWTH(known_ys, [known_xs], [new_xs], [const]): the fitted line's (or curve's) y
 * at each new x. One variable's are laid out as its x's; several variables', a column (or a
 * row, if the observations go across).
 */
const trend = (curve: boolean): Fn => (args, ctx) => {
  if (args.length < 1 || args.length > 4) return VALUE;
  const k = known(args, ctx);
  const at = given(args[2]) ? matrix(ctx.eval(args[2])) : null;
  const withConst = given(args[3]) ? toBool(ctx.eval(args[3])) : true;
  if (isErr(k)) return k;
  if (isErr(at)) return at;
  if (isErr(withConst)) return withConst;
  if (curve && k.y.some((v) => v <= 0)) return NUM;
  const f = fit(curve ? k.y.map(Math.log) : k.y, k.xs, withConst);
  if (!f) return NUM;
  const value = (xs: number[]): Scalar => {
    const v = xs.reduce((s, x, j) => s + (x - f.mx[j]!) * f.beta[j]!, f.my);
    const r = curve ? Math.exp(v) : v;
    return Number.isFinite(r) ? r : NUM;
  };
  const n = f.beta.length;
  if (n === 1 && at) return array(at.map((row) => row.map((x) => value([x]))));
  if (at && (k.byRow ? at.length : at[0]!.length) !== n) return err("#REF!");
  const points = !at ? k.xs : k.byRow ? at[0]!.map((_, t) => at.map((row) => row[t]!)) : at;
  const out = points.map(value);
  if (at || !k.alike) return k.byRow ? array([out]) : column(out);
  const w = asArray(ctx.eval(given(args[1]) ? args[1] : args[0]!)).rows[0]!.length;
  return array(Array.from({ length: out.length / w }, (_, r) => out.slice(r * w, (r + 1) * w)));
};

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
  if (d < -21) return 0;
  return Math.sign(x) * shifted(Math.round(shifted(a, d)), -d);
}
/** A number with its decimal point moved `d` places to the right, as written (String may give it an exponent already: 1e-7). */
function shifted(x: number, d: number): number {
  const [m, e = "0"] = String(x).split("e");
  return Number(`${m}e${Number(e) + d}`);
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

/** 0 to n - 1 in the order of keys, ties kept in order. Blanks go last either way. */
function sorted(n: number, keys: { v: Scalar[]; order: number }[]): number[] {
  return Array.from({ length: n }, (_, i) => i).sort((x, y) => {
    for (const k of keys) {
      const p = k.v[x]!;
      const q = k.v[y]!;
      if (p === null || q === null) {
        if (p !== q) return p === null ? 1 : -1;
        continue;
      }
      const c = compare(p, q);
      const d = isErr(c) ? Number(isErr(p)) - Number(isErr(q)) : c; // errors after the rest
      if (d !== 0) return d * k.order;
    }
    return x - y;
  });
}

/** HSTACK and VSTACK: arrays side by side or one under another, #N/A where one is shorter. */
const stack = (down: boolean): Fn => (args, ctx) => {
  if (args.length < 1) return VALUE;
  const all = args.map((a) => asArray(ctx.eval(a)).rows);
  const size = (rows: Scalar[][], d: boolean) => (d ? rows.length : (rows[0]?.length ?? 0));
  const long = all.reduce((s, rows) => s + size(rows, down), 0);
  const wide = all.reduce((s, rows) => Math.max(s, size(rows, !down)), 0);
  if (long * wide > MAX_STACK) return NUM;
  if (!down) return array(Array.from({ length: wide }, (_, r) => all.flatMap((rows) => rows[r] ?? new Array<Scalar>(size(rows, false)).fill(NA))));
  return array(all.flatMap((rows) => rows.map((row) => [...row, ...new Array<Scalar>(wide - row.length).fill(NA)])));
};
/** The most cells arrays put together have. */
const MAX_STACK = 20_000_000;

/** TAKE and DROP(array, rows, [columns]): from the start, or with a negative count the end. */
const part = (take: boolean): Fn => (args, ctx) => {
  if (args.length < 2 || args.length > 3) return VALUE;
  const rows = asArray(ctx.eval(args[0]!)).rows;
  const counts = [1, 2].map((i) => (given(args[i]) ? trunc(ctx.eval(args[i])) : null));
  for (const c of counts) if (isErr(c)) return c;
  const span = (n: number, c: number | null): [number, number] => {
    if (c === null) return [0, n];
    if (take) return c < 0 ? [Math.max(0, n + c), n] : [0, Math.min(n, c)];
    return c < 0 ? [0, Math.max(0, n + c)] : [Math.min(n, c), n];
  };
  const [a, b] = span(rows.length, counts[0] as number | null);
  const [c, d] = span(rows[0]?.length ?? 0, counts[1] as number | null);
  return a === b || c === d ? EMPTY() : array(rows.slice(a, b).map((r) => r.slice(c, d)));
};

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
    if (rows * cols > MAX_CELLS) return NUM;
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

  /**
   * SORTBY(array, by_array1, [sort_order1], ...): the array's rows sorted by columns as tall
   * (or its columns by rows as wide), ascending (1) or descending (-1), ties kept in order.
   * Blanks go last either way.
   */
  SORTBY: (args, ctx) => {
    if (args.length < 2) return VALUE;
    const a = asArray(ctx.eval(args[0]!));
    const h = a.rows.length;
    const w = a.rows[0]?.length ?? 0;
    const keys: { v: Scalar[]; order: number }[] = [];
    let byRows: boolean | null = null;
    for (let i = 1; i < args.length; i += 2) {
      const b = asArray(ctx.eval(args[i]!));
      const order = given(args[i + 1]) ? toNumber(ctx.eval(args[i + 1]!)) : 1;
      if (isErr(order)) return order;
      if (order !== 1 && order !== -1) return VALUE;
      // A column as tall as the array sorts its rows; a row as wide, its columns (one cell sorts one cell).
      const col = b.rows.length === h && (b.rows[0]?.length ?? 0) === 1 && (h > 1 || w === 1);
      const row = b.rows.length === 1 && (b.rows[0]?.length ?? 0) === w && w > 1;
      const rowsHere = col ? true : row ? false : null;
      if (rowsHere === null || (byRows !== null && byRows !== rowsHere)) return VALUE;
      byRows = rowsHere;
      keys.push({ v: b.rows.flat(), order });
    }
    const idx = sorted(byRows ? h : w, keys);
    return array(byRows ? idx.map((i) => a.rows[i]!) : a.rows.map((r) => idx.map((i) => r[i] ?? null)));
  },
  /** SORT(array, [sort_index], [sort_order], [by_col]): its rows by a column, or with by_col its columns by a row; several of each, as arrays. */
  SORT: (args, ctx) => {
    if (args.length < 1 || args.length > 4) return VALUE;
    const a = asArray(ctx.eval(args[0]!));
    const list = (i: number): (number | FError)[] => (given(args[i]) ? asArray(ctx.eval(args[i])).rows.flat().map(trunc) : [1]);
    const by = list(1);
    const orders = list(2);
    const byCol = given(args[3]) ? toBool(ctx.eval(args[3])) : false;
    if (isErr(byCol)) return byCol;
    const n = byCol ? a.rows.length : (a.rows[0]?.length ?? 0);
    const keys: { v: Scalar[]; order: number }[] = [];
    if (orders.length !== 1 && orders.length !== by.length) return VALUE;
    for (const [i, at] of by.entries()) {
      const order = orders[orders.length === 1 ? 0 : i]!;
      if (isErr(at)) return at;
      if (isErr(order)) return order;
      if (at < 1 || at > n || (order !== 1 && order !== -1)) return VALUE;
      keys.push({ v: byCol ? a.rows[at - 1]! : a.rows.map((r) => r[at - 1]!), order });
    }
    const idx = sorted(byCol ? (a.rows[0]?.length ?? 0) : a.rows.length, keys);
    return array(byCol ? a.rows.map((r) => idx.map((i) => r[i]!)) : idx.map((i) => a.rows[i]!));
  },
  TREND: trend(false),
  GROWTH: trend(true),
  HSTACK: stack(false),
  VSTACK: stack(true),
  TAKE: part(true),
  DROP: part(false),
  /** EXPAND(array, rows, [columns], [pad_with]): made as large, padded with #N/A. */
  EXPAND: (args, ctx) => {
    if (args.length < 2 || args.length > 4) return VALUE;
    const rows = asArray(ctx.eval(args[0]!)).rows;
    const h = given(args[1]) ? trunc(ctx.eval(args[1])) : rows.length;
    const w = given(args[2]) ? trunc(ctx.eval(args[2])) : rows[0]!.length;
    const pad: Scalar = given(args[3]) ? scalar(ctx.eval(args[3])) : NA;
    if (isErr(h)) return h;
    if (isErr(w)) return w;
    if (h < rows.length || w < rows[0]!.length) return VALUE;
    if (h * w > MAX_CELLS) return NUM;
    return array(Array.from({ length: h }, (_, r) => Array.from({ length: w }, (_, c) => (r < rows.length && c < rows[0]!.length ? rows[r]![c]! : pad))));
  },
  TRANSPOSE: (args, ctx) => {
    if (args.length !== 1) return VALUE;
    const rows = asArray(ctx.eval(args[0]!)).rows;
    return array(rows[0]!.map((_, c) => rows.map((r) => r[c]!)));
  },
  /** MUNIT(n): the identity matrix. */
  MUNIT: (args, ctx) => {
    if (args.length !== 1) return VALUE;
    const n = trunc(ctx.eval(args[0]!));
    if (isErr(n)) return n;
    if (n < 1) return VALUE;
    if (n * n > MAX_CELLS) return NUM;
    return array(Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => Number(r === c))));
  },
  /** TOCOL(array, [ignore], [scan_by_column]): one column; ignore 1 skips blanks, 2 errors, 3 both. */
  TOCOL: (args, ctx) => line(args, ctx, true),
  /** TOROW(array, [ignore], [scan_by_column]): one row, as TOCOL. */
  TOROW: (args, ctx) => line(args, ctx, false),
  /** WRAPROWS(vector, wrap_count, [pad_with]): a row or column into rows of wrap_count, the last padded (#N/A). */
  WRAPROWS: (args, ctx) => wrap(args, ctx, true),
  /** WRAPCOLS(vector, wrap_count, [pad_with]): into columns of wrap_count. */
  WRAPCOLS: (args, ctx) => wrap(args, ctx, false),
  /** MDETERM(array): a square matrix's determinant. */
  MDETERM: (args, ctx) => {
    if (args.length !== 1) return VALUE;
    const m = matrix(ctx.eval(args[0]!));
    if (isErr(m)) return m;
    if (m.length === 0 || m.some((r) => r.length !== m.length)) return VALUE;
    return determinant(m);
  },
  /** MINVERSE(array): a square matrix's inverse; #NUM! if it has none. */
  MINVERSE: (args, ctx) => {
    if (args.length !== 1) return VALUE;
    const m = matrix(ctx.eval(args[0]!));
    if (isErr(m)) return m;
    if (m.length === 0 || m.some((r) => r.length !== m.length)) return VALUE;
    if (determinant(m) === 0) return NUM;
    const inv = inverse(m);
    return inv ? array(inv) : NUM;
  },
  /** PERCENTOF(data_subset, data_all): the subset's sum as a fraction of the whole's. */
  PERCENTOF: (args, ctx) => {
    if (args.length !== 2) return VALUE;
    const part = numberList(args[0]!, ctx.eval(args[0]!));
    const whole = numberList(args[1]!, ctx.eval(args[1]!));
    if (isErr(part)) return part;
    if (isErr(whole)) return whole;
    const total = whole.reduce((s, x) => s + x, 0);
    return total === 0 ? err("#DIV/0!") : part.reduce((s, x) => s + x, 0) / total;
  },
  /**
   * TRIMRANGE(range, [trim_rows], [trim_cols]): the range without its blank rows and columns at
   * the edges: 0 none, 1 leading, 2 trailing, 3 both (the default).
   */
  TRIMRANGE: (args, ctx) => {
    if (args.length < 1 || args.length > 3) return VALUE;
    const a = asArray(ctx.eval(args[0]!));
    const tr = given(args[1]) ? trunc(ctx.eval(args[1])) : 3;
    const tc = given(args[2]) ? trunc(ctx.eval(args[2])) : 3;
    if (isErr(tr)) return tr;
    if (isErr(tc)) return tc;
    if (tr < 0 || tr > 3 || tc < 0 || tc > 3) return VALUE;
    const blankRow = (r: number) => a.rows[r]!.every((x) => x === null);
    const blankCol = (c: number) => a.rows.every((r) => (r[c] ?? null) === null);
    let [r0, r1, c0, c1] = [0, a.rows.length - 1, 0, (a.rows[0]?.length ?? 0) - 1];
    if (tr & 1) while (r0 <= r1 && blankRow(r0)) r0++;
    if (tr & 2) while (r1 >= r0 && blankRow(r1)) r1--;
    if (tc & 1) while (c0 <= c1 && blankCol(c0)) c0++;
    if (tc & 2) while (c1 >= c0 && blankCol(c1)) c1--;
    if (r0 > r1 || c0 > c1) return EMPTY();
    return array(a.rows.slice(r0, r1 + 1).map((r) => r.slice(c0, c1 + 1)));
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
    const n = Number(digits) / 100 ** pct;
    return Number.isFinite(n) ? n : VALUE;
  },
  /** ERROR.TYPE(value): Excel's number for an error (#DIV/0! is 2); #N/A for anything else. */
  "ERROR.TYPE": (args, ctx) => {
    if (args.length !== 1) return VALUE;
    const v = scalar(ctx.eval(args[0]!));
    return isErr(v) ? (ERROR_NUMBERS[v.code] ?? NA) : NA;
  },
};

