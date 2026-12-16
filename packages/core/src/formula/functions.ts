// Function library. Every function receives unevaluated argument expressions and
// evaluates what it needs through ctx, so lazy functions (IF, IFERROR) and
// reference-sensitive ones (SUM ignores text in ranges but coerces literals) need no
// special casing in the evaluator.

import { type Expr, given } from "./bind.ts";
import { criterion, wildcard } from "./criteria.ts";
import { DATABASE } from "./database.ts";
import { MATHS } from "./maths.ts";
import { STATS } from "./stats.ts";
import { DATES } from "./dates.ts";
import { COMPLEX } from "./complex.ts";
import { FINANCE } from "./finance.ts";
import { ARRAYS } from "./arrays.ts";
import { numberToCol } from "./parse.ts";
import { TEXT } from "./text.ts";
import { LAMBDAS } from "./lambda.ts";
import { applyFormat, applyTextFormat } from "./numfmt.ts";
import {
  type ArrayValue, type EntityValue, FError, type Scalar, type Value,
  column, compare, err, isArray, isEntity, isErr, scalar, toBool, toNumber, toText,
} from "./values.ts";

export interface Ctx {
  eval(e: Expr): Value;
  /**
   * Evaluate in array mode, as functions that want arrays read their arguments (FILTER's
   * conditions, SUMPRODUCT, ARRAYFORMULA): operators work cell by cell over ranges and arrays
   * (`A1:A9 > 1` is a column of TRUE/FALSE) instead of reading the formula's row of them.
   */
  evalArray(e: Expr): Value;
  /** A LAMBDA called with these values (#VALUE! if `fn` isn't one). */
  apply(fn: Value, args: Value[]): Value;
  /**
   * The range of this many rows and columns from a reference's top-left cell, as SUMIF reads a
   * sum range shaped unlike its criteria range; null if `e` isn't a reference.
   */
  area(e: Expr, rows: number, cols: number): Value | null;
  /** The entity with this ID, of one of these types (or traits) if given (§5.2). */
  entity(id: string, types?: string): EntityValue | FError;
  /** A field of the entity with this ID; for REFS, of the types the ref field refers to. */
  entityField(id: string, field: string, types?: readonly string[] | "any"): Value;
  /** The types a ref field of the rule's entity refers to (REFS). */
  refTargets(field: string): readonly string[] | "any" | undefined;
  /** Every entity of a type the formula can reach, in document order: their IDs, or one field of each. */
  entitiesOfType(type: string, field: string | null): Scalar[] | FError;
  /**
   * A number in [0, 1) for RAND and the like, fixed by the formula's cell (its IDs, which stay
   * as rows and columns move) and by how many it has asked for so far, so every recalculation and
   * export gives the same ones. An error outside a cell.
   */
  random(): number | FError;
  /** The formula in a reference's (top-left) cell, as the grid shows it; null if it holds none. */
  formulaText(e: Expr): string | null | FError;
  /**
   * SHEET and SHEETS: a sheet's number (a reference's, one named in text, or the formula's own
   * when `e` is undefined; 0 if it has none) among the sheets the formula can reach, and how many
   * of those there are.
   */
  sheetNumber(e: Expr | undefined): { index: number; count: number } | FError;
  /** 1-based position of a reference, or of the formula's own cell when `e` is undefined. */
  position(e: Expr | undefined): { row: number; col: number } | FError;
}

export type Fn = (args: Expr[], ctx: Ctx) => Value;

const isRefExpr = (e: Expr): boolean => e.k === "ref" || e.k === "range";

function arity(args: Expr[], min: number, max = min): FError | null {
  return args.length < min || args.length > max ? err("#VALUE!") : null;
}

/** Numbers from aggregate arguments: literals are coerced, references keep numbers only. */
function numbers(args: Expr[], ctx: Ctx, out: number[]): FError | null {
  for (const a of args) {
    const v = ctx.eval(a);
    if (isArray(v)) {
      for (const row of v.rows) for (const x of row) {
        if (isErr(x)) return x;
        if (typeof x === "number") out.push(x);
      }
    } else if (isRefExpr(a)) {
      if (isErr(v)) return v;
      if (typeof v === "number") out.push(v);
    } else {
      const n = toNumber(v);
      if (isErr(n)) return n;
      out.push(n);
    }
  }
  return null;
}

function all(args: Expr[], ctx: Ctx): Scalar[] {
  const out: Scalar[] = [];
  for (const a of args) {
    const v = ctx.eval(a);
    if (isArray(v)) for (const row of v.rows) for (const x of row) out.push(x); // one by one: a whole row can be past the stack's limit
    else out.push(scalar(v));
  }
  return out;
}

/**
 * AND and OR's values: in ranges, blanks and text are skipped; typed in, text is TRUE or FALSE
 * or #VALUE!. #VALUE! if nothing's left to test, as in Excel (AND of text alone).
 */
function logicals(args: Expr[], ctx: Ctx): boolean[] | FError {
  const out: boolean[] = [];
  for (const a of args) {
    if (a.k === "omit") continue;
    const v = ctx.eval(a);
    const typed = !isArray(v) && a.k !== "ref" && a.k !== "range";
    for (const x of isArray(v) ? v.rows.flat() : [scalar(v)]) {
      if (typed && typeof x === "string") {
        const t = x.trim().toUpperCase();
        if (t !== "TRUE" && t !== "FALSE") return new FError("#VALUE!", "Expected TRUE or FALSE");
        out.push(t === "TRUE");
        continue;
      }
      if (x === null || typeof x === "string") continue;
      const b = toBool(x);
      if (isErr(b)) return b;
      out.push(b);
    }
  }
  return out.length === 0 && !args.some((a) => a.k === "omit") ? new FError("#VALUE!", "Nothing to test") : out;
}

/**
 * Functions that came from Excel's Analysis ToolPak. Unlike the rest, they don't take
 * TRUE/FALSE for a number: QUOTIENT(TRUE, 1) is #VALUE!.
 */
const TOOLPAK = new Set([
  "ACCRINT", "BESSELI", "BESSELJ", "BESSELK", "BESSELY", "BIN2DEC", "BIN2HEX", "BIN2OCT", "COUPDAYS",
  "CUMIPMT", "CUMPRINC", "DEC2BIN", "DEC2HEX", "DEC2OCT", "DELTA", "DISC", "DOLLARDE", "DOLLARFR", "EDATE", "EFFECT", "EOMONTH",
  "ERF", "ERFC", "FVSCHEDULE", "GCD", "GESTEP", "HEX2BIN", "HEX2DEC", "HEX2OCT", "ISEVEN", "ISODD", "LCM",
  "MROUND", "MULTINOMIAL", "NETWORKDAYS", "NOMINAL", "OCT2BIN", "OCT2DEC", "OCT2HEX", "PRICEDISC", "QUOTIENT", "TBILLEQ", "TBILLPRICE", "TBILLYIELD", "WEEKNUM", "WORKDAY", "XIRR", "XNPV", "YEARFRAC",
]);
const isToolPak = (name: string) => TOOLPAK.has(name) || (name.startsWith("IM") && name !== "INDEX");

function asArray(v: Value): ArrayValue {
  return isArray(v) ? v : { kind: "array", rows: [[scalar(v)]] };
}

function roundToStep(args: Expr[], ctx: Ctx, f: (x: number) => number): Value {
  const xs = nums2(args, ctx);
  if (isErr(xs)) return xs;
  const [x, step] = xs;
  if (x === 0) return 0;
  if (step === 0) return f === Math.ceil ? 0 : err("#DIV/0!"); // as Excel: CEILING(x, 0) is 0, FLOOR(x, 0) an error
  if (x > 0 && step < 0) return err("#NUM!");
  // A negative x with a negative step rounds away from zero as a positive one would.
  const r = x < 0 && step < 0 ? -f(-x / -step) * -step : f(x / step) * step;
  return Number(r.toPrecision(15));
}

/**
 * An argument that must be a range: a reference, or an array (as Google Sheets takes). Excel
 * won't take COUNTIF(3, 1).
 */
function rangeArg(e: Expr, ctx: Ctx): ArrayValue | FError {
  const v = ctx.eval(e);
  return isRefExpr(e) || isArray(v) ? asArray(v) : new FError("#VALUE!", "Expected a range");
}

/**
 * SUMIF and AVERAGEIF: the cells of a range that meet a criterion, and the cells of the values
 * range in the same places (it takes the criteria range's shape, from its own top-left cell).
 */
function ifs(args: Expr[], ctx: Ctx, how: "sum" | "average"): Value {
  const range = arity(args, 2, 3) ?? rangeArg(args[0]!, ctx);
  if (isErr(range)) return range;
  const test = criterion(scalar(ctx.eval(args[1]!)));
  let values = given(args[2]) ? asArray(ctx.eval(args[2])) : range;
  const h = range.rows.length;
  const w = range.rows[0]?.length ?? 0;
  if (given(args[2]) && (values.rows.length !== h || (values.rows[0]?.length ?? 0) !== w)) {
    const v = ctx.area(args[2], h, w); // the criteria range's shape, from the sum range's top-left cell
    if (v !== null) values = asArray(v);
  }
  let total = 0;
  let n = 0;
  range.rows.forEach((row, r) =>
    row.forEach((x, c) => {
      const v = values.rows[r]?.[c];
      if (test(x) && typeof v === "number") (total += v), n++;
    }),
  );
  if (how === "sum") return total;
  return n ? total / n : err("#DIV/0!");
}

/**
 * COUNTIFS(range1, criterion1, ...), and SUMIFS, AVERAGEIFS, MAXIFS and MINIFS(values, range1,
 * criterion1, ...): the cells where every range meets its criterion, as COUNTIF tests them.
 * Every range is the same shape as the first (or the values), or it's #VALUE!.
 */
function multi(args: Expr[], ctx: Ctx, how: "count" | "sum" | "average" | "max" | "min"): Value {
  const from = how === "count" ? 0 : 1;
  if (args.length < from + 2 || (args.length - from) % 2 !== 0) return err("#VALUE!");
  const shape = (a: ArrayValue) => `${a.rows.length}x${a.rows[0]?.length ?? 0}`;
  let values: ArrayValue | null = null;
  if (from === 1) {
    const v = rangeArg(args[0]!, ctx);
    if (isErr(v)) return v;
    values = v;
  }
  let first = values;
  const tests: { cells: Scalar[]; test: (v: Scalar) => boolean }[] = [];
  for (let i = from; i < args.length; i += 2) {
    const range = rangeArg(args[i]!, ctx);
    if (isErr(range)) return range;
    first ??= range;
    if (shape(range) !== shape(first)) return new FError("#VALUE!", "The ranges aren't the same size");
    const c = scalar(ctx.eval(args[i + 1]!));
    if (isErr(c)) return c;
    tests.push({ cells: range.rows.flat(), test: criterion(c) });
  }
  const n = tests[0]!.cells.length;
  const vs = values?.rows.flat() ?? [];
  let count = 0;
  let total = 0;
  let best: number | null = null;
  for (let k = 0; k < n; k++) {
    if (!tests.every((t) => t.test(t.cells[k]!))) continue;
    if (how === "count") {
      count++;
      continue;
    }
    const v = vs[k];
    if (typeof v !== "number") continue; // text, TRUE/FALSE and blanks aren't summed
    count++;
    total += v;
    best = best === null ? v : how === "max" ? Math.max(best, v) : Math.min(best, v);
  }
  if (how === "count") return count;
  if (how === "sum") return total;
  if (how === "average") return count ? total / count : err("#DIV/0!");
  return best ?? 0;
}

/** Two arguments as numbers, or the first error. */
function nums2(args: Expr[], ctx: Ctx): [number, number] | FError {
  if (args.length !== 2) return err("#VALUE!");
  const a = toNumber(ctx.eval(args[0]!));
  const b = toNumber(ctx.eval(args[1]!));
  return isErr(a) ? a : isErr(b) ? b : [a, b];
}

/** `n` arguments as whole numbers (truncated, as Excel does), or the first error. */
function ints(args: Expr[], ctx: Ctx, n: number): number[] | FError {
  if (args.length !== n) return err("#VALUE!");
  const out: number[] = [];
  for (const a of args) {
    const x = toNumber(ctx.eval(a));
    if (isErr(x)) return x;
    out.push(Math.trunc(x));
  }
  return out;
}

const num1 = (f: (x: number) => number): Fn => (args, ctx) => {
  const bad = arity(args, 1);
  if (bad) return bad;
  const x = toNumber(ctx.eval(args[0]!));
  if (isErr(x)) return x;
  const r = f(x);
  return Number.isFinite(r) ? r : err("#NUM!");
};

const text1 = (f: (s: string) => Value): Fn => (args, ctx) => {
  const bad = arity(args, 1);
  if (bad) return bad;
  const s = toText(ctx.eval(args[0]!));
  return isErr(s) ? s : f(s);
};

function roundTo(x: number, digits: number, mode: "half" | "up" | "down"): number {
  // Past what a double holds, rounding changes nothing (or leaves nothing).
  if (digits > 15) return x;
  if (digits < -308) return 0;
  const f = 10 ** digits;
  const y = Math.abs(x) * f;
  // Nudge by an epsilon so 2.675 rounds as Excel does, not as binary floats do.
  const r = mode === "half" ? Math.round(y + 1e-9) : mode === "up" ? Math.ceil(y - 1e-9) : Math.floor(y + 1e-9);
  return (Math.sign(x) * r) / f;
}

const round = (mode: "half" | "up" | "down"): Fn => (args, ctx) => {
  const bad = arity(args, 1, 2);
  if (bad) return bad;
  const x = toNumber(ctx.eval(args[0]!));
  const d = args[1] ? toNumber(ctx.eval(args[1])) : 0;
  if (isErr(x)) return x;
  if (isErr(d)) return d;
  return roundTo(x, Math.trunc(d), mode);
};

/** Exact match position (1-based) in a flat list, or 0. With `wild`, text keys may use wildcards (MATCH, VLOOKUP). */
function findExact(list: Scalar[], key: Scalar, wild = false): number {
  const re = wild && typeof key === "string" ? wildcard(key) : null;
  for (let i = 0; i < list.length; i++) {
    const v = list[i]!;
    if (re ? typeof v === "string" && re.test(v) : compare(v, key) === 0 && v !== null) return i + 1;
  }
  return 0;
}

/**
 * XLOOKUP's and XMATCH's search: a 1-based position, or 0. match_mode 0 exact, -1 exact or the
 * next smaller, 1 exact or the next larger, 2 wildcards; search_mode 1 first to last, -1 last
 * to first, 2 and -2 a binary search of sorted data (searched here in full, which finds the
 * same for sorted data). Next smaller and larger go by Excel's order: numbers, then text, then TRUE/FALSE.
 */
function xfind(list: Scalar[], key: Scalar, mode: number, search: number): number | FError {
  if (![0, -1, 1, 2].includes(mode) || ![1, -1, 2, -2].includes(search)) return err("#VALUE!");
  const order = search === -1 ? list.map((_, i) => list.length - 1 - i) : list.map((_, i) => i);
  const re = mode === 2 && typeof key === "string" ? wildcard(key) : null;
  let best = -1;
  for (const i of order) {
    const v = list[i]!;
    if (v === null || isErr(v)) continue;
    if (re ? typeof v === "string" && re.test(v) : compare(v, key) === 0 && typeof v === typeof key) return i + 1;
    if (mode !== 1 && mode !== -1) continue;
    const c = compare(v, key) as number;
    if (mode === -1 ? c > 0 : c < 0) continue;
    if (best < 0) best = i;
    else {
      const d = compare(v, list[best]!) as number;
      if (mode === -1 ? d > 0 : d < 0) best = i;
    }
  }
  return best + 1;
}

/** XLOOKUP's and XMATCH's optional modes: match_mode (default 0) and search_mode (default 1). */
function xmodes(args: Expr[], ctx: Ctx, from: number): [number, number] | FError {
  const m = given(args[from]) ? toNumber(ctx.eval(args[from])) : 0;
  const s = given(args[from + 1]) ? toNumber(ctx.eval(args[from + 1]!)) : 1;
  if (isErr(m)) return m;
  if (isErr(s)) return s;
  return [Math.trunc(m), Math.trunc(s)];
}

/** Approximate match: last position whose value <= key, in an ascending list. */
function findApprox(list: Scalar[], key: Scalar): number {
  let lo = 0;
  let hi = list.length - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const c = compare(list[mid]!, key);
    if (isErr(c)) return 0;
    if (c <= 0) {
      best = mid + 1;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return best;
}

/** Approximate match in a descending list: the last position whose value >= key. */
function findApproxDesc(list: Scalar[], key: Scalar): number {
  let best = 0;
  for (let i = 0; i < list.length; i++) {
    const c = compare(list[i]!, key);
    if (isErr(c) || c < 0) break;
    best = i + 1;
  }
  return best;
}

const flat = (a: ArrayValue): Scalar[] =>
  a.rows.length === 1 ? a.rows[0]! : a.rows.map((r) => r[0] ?? null);

/** What SUBTOTAL and AGGREGATE do, from 1. */
const TOTALS = ["AVERAGE", "COUNT", "COUNTA", "MAX", "MIN", "PRODUCT", "STDEV.S", "STDEV.P", "SUM", "VAR.S", "VAR.P"];

/** VLOOKUP and HLOOKUP. */
const tableLookup = (across: boolean): Fn => (args, ctx) => {
  const bad = arity(args, 3, 4);
  if (bad) return bad;
  const key = scalar(ctx.eval(args[0]!));
  const { rows } = asArray(ctx.eval(args[1]!));
  const at = toNumber(ctx.eval(args[2]!));
  const approx = args[3] ? toBool(ctx.eval(args[3])) : true;
  if (isErr(key)) return key;
  if (isErr(at)) return at;
  if (isErr(approx)) return approx;
  const n = Math.trunc(at);
  if (n < 1) return err("#VALUE!");
  if (n > (across ? rows.length : (rows[0]?.length ?? 0))) return err("#REF!");
  const first = across ? rows[0]! : rows.map((r) => r[0] ?? null);
  const i = approx ? findApprox(first, key) : findExact(first, key, true);
  return i ? (across ? rows[n - 1]![i - 1]! : rows[i - 1]![n - 1]!) : err("#N/A");
};
/** A test of one value. */
const is = (f: (v: Scalar) => boolean): Fn => (args, ctx) => (args.length === 1 ? f(scalar(ctx.eval(args[0]!))) : err("#VALUE!"));
/** ISEVEN and ISODD, by the whole part. */
const parity = (odd: number): Fn => (args, ctx) => {
  if (args.length !== 1) return err("#VALUE!");
  const n = toNumber(ctx.eval(args[0]!));
  return isErr(n) ? n : Math.abs(Math.trunc(n) % 2) === odd;
};
const constant = (v: Scalar): Fn => (args) => (args.length === 0 ? v : err("#VALUE!"));

export const FUNCTIONS: Record<string, Fn> = {
  // ---------------------------------------------------------- math and aggregates
  SUM: (args, ctx) => {
    const xs: number[] = [];
    const e = numbers(args, ctx, xs);
    return e ?? xs.reduce((a, b) => a + b, 0);
  },
  PRODUCT: (args, ctx) => {
    const xs: number[] = [];
    const e = numbers(args, ctx, xs);
    return e ?? (xs.length ? xs.reduce((a, b) => a * b, 1) : 0); // no numbers at all: 0, as in Excel
  },
  /** Elementwise products, summed. Arrays the same shape; what isn't a number counts as 0. */
  /** ARRAYFORMULA(expression), as in Google Sheets: the expression in array mode (Ctx.evalArray). */
  ARRAYFORMULA: (args, ctx) => (args.length === 1 ? ctx.evalArray(args[0]!) : err("#VALUE!")),
  SUMPRODUCT: (args, ctx) => {
    if (args.length === 0) return err("#VALUE!");
    const arrays = args.map((a) => asArray(ctx.evalArray(a))); // SUMPRODUCT((A1:A9>1)*B1:B9)
    const h = arrays[0]!.rows.length;
    const w = arrays[0]!.rows[0]?.length ?? 0;
    if (arrays.some((a) => a.rows.length !== h || (a.rows[0]?.length ?? 0) !== w)) return err("#VALUE!");
    let total = 0;
    for (let r = 0; r < h; r++)
      for (let c = 0; c < w; c++) {
        let p = 1;
        for (const a of arrays) {
          const x = a.rows[r]![c] ?? null;
          if (isErr(x)) return x;
          p *= typeof x === "number" ? x : 0;
        }
        total += p;
      }
    return total;
  },
  COMBIN: (args, ctx) => {
    const ab = ints(args, ctx, 2);
    if (isErr(ab)) return ab;
    const [n, k] = ab as [number, number];
    if (n < 0 || k < 0 || k > n) return err("#NUM!");
    let r = 1;
    for (let i = 1; i <= Math.min(k, n - k) && Number.isFinite(r); i++) r = (r * (n - Math.min(k, n - k) + i)) / i;
    return Number.isFinite(r) ? Math.round(r) : err("#NUM!");
  },
  PERMUT: (args, ctx) => {
    const ab = ints(args, ctx, 2);
    if (isErr(ab)) return ab;
    const [n, k] = ab as [number, number];
    if (n < 0 || k < 0 || k > n) return err("#NUM!");
    let r = 1;
    for (let i = 0; i < k && Number.isFinite(r); i++) r *= n - i;
    return Number.isFinite(r) ? r : err("#NUM!");
  },
  AVERAGE: (args, ctx) => {
    const xs: number[] = [];
    const e = numbers(args, ctx, xs);
    if (e) return e;
    return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : err("#DIV/0!");
  },
  MIN: (args, ctx) => {
    const xs: number[] = [];
    const e = numbers(args, ctx, xs);
    return e ?? (xs.length ? xs.reduce((a, b) => Math.min(a, b)) : 0);
  },
  MAX: (args, ctx) => {
    const xs: number[] = [];
    const e = numbers(args, ctx, xs);
    return e ?? (xs.length ? xs.reduce((a, b) => Math.max(a, b)) : 0);
  },
  // From references and arrays, numbers; typed in, anything that reads as one (TRUE, "10").
  COUNT: (args, ctx) => {
    let n = 0;
    for (const a of args) {
      const v = ctx.eval(a);
      if (isArray(v)) for (const row of v.rows) n += row.filter((x) => typeof x === "number").length;
      else if (isRefExpr(a)) n += typeof v === "number" ? 1 : 0;
      else if (a.k === "omit") n++; // left out between commas: a 0, counted (COUNT(1,,2) is 3)
      else n += isErr(toNumber(v)) || scalar(v) === null ? 0 : 1;
    }
    return n;
  },
  COUNTA: (args, ctx) => all(args, ctx).filter((v) => v !== null).length,
  COUNTBLANK: (args, ctx) => all(args, ctx).filter((v) => v === null || v === "").length,
  COUNTIF: (args, ctx) => {
    const v = arity(args, 2) ?? rangeArg(args[0]!, ctx);
    if (isErr(v)) return v;
    const range = v.rows.flat(); // every cell, however many columns
    const test = criterion(scalar(ctx.eval(args[1]!)));
    return range.filter(test).length;
  },
  SUMIF: (args, ctx) => ifs(args, ctx, "sum"),
  COUNTIFS: (args, ctx) => multi(args, ctx, "count"),
  SUMIFS: (args, ctx) => multi(args, ctx, "sum"),
  AVERAGEIFS: (args, ctx) => multi(args, ctx, "average"),
  MAXIFS: (args, ctx) => multi(args, ctx, "max"),
  MINIFS: (args, ctx) => multi(args, ctx, "min"),
  AVERAGEIF: (args, ctx) => ifs(args, ctx, "average"),
  ABS: num1(Math.abs),
  /** ATAN2(x, y): the angle of the point (x, y). */
  ATAN2: (args, ctx) => {
    const xy = nums2(args, ctx);
    if (isErr(xy)) return xy;
    const [x, y] = xy;
    return x === 0 && y === 0 ? err("#DIV/0!") : Math.atan2(y, x);
  },
  /** FLOOR(x, step) and CEILING(x, step): Excel's legacy forms. Zero rounds to 0; a negative step needs a negative x. */
  FLOOR: (args, ctx) => roundToStep(args, ctx, Math.floor),
  CEILING: (args, ctx) => roundToStep(args, ctx, Math.ceil),
  TANH: num1(Math.tanh),
  COTH: num1((x) => (x === 0 ? NaN : 1 / Math.tanh(x))),
  FISHERINV: num1(Math.tanh),
  /**
   * LOOKUP(key, lookup, [result]): the last position whose value <= key, in an ascending
   * list. With one array, it searches its first row if it's wider than tall, else its first
   * column, and returns from the last row or column.
   */
  LOOKUP: (args, ctx) => {
    const bad = arity(args, 2, 3);
    if (bad) return bad;
    const key = scalar(ctx.eval(args[0]!));
    if (isErr(key)) return key;
    const a = asArray(ctx.eval(args[1]!));
    const h = a.rows.length;
    const w = a.rows[0]?.length ?? 0;
    let look: Scalar[];
    let ret: Scalar[];
    if (args[2]) {
      look = a.rows.flat();
      ret = asArray(ctx.eval(args[2])).rows.flat();
    } else if (w > h) {
      look = a.rows[0]!;
      ret = a.rows[h - 1]!;
    } else {
      look = a.rows.map((r) => r[0] ?? null);
      ret = a.rows.map((r) => r[w - 1] ?? null);
    }
    const i = findApprox(look, key);
    return i && i <= ret.length ? ret[i - 1]! : err("#N/A");
  },
  /** ACOT: between 0 and pi, as in Excel. */
  ACOT: num1((x) => Math.PI / 2 - Math.atan(x)),
  SQRT: num1((x) => (x < 0 ? NaN : Math.sqrt(x))),
  INT: num1(Math.floor),
  EXP: num1(Math.exp),
  LN: num1((x) => (x <= 0 ? NaN : Math.log(x))),
  ROUND: round("half"),
  TRUNC: (args, ctx) => {
    const bad = arity(args, 1, 2);
    if (bad) return bad;
    const x = toNumber(ctx.eval(args[0]!));
    const d = args[1] ? toNumber(ctx.eval(args[1])) : 0;
    if (isErr(x)) return x;
    if (isErr(d)) return d;
    return x < 0 ? -roundTo(-x, Math.trunc(d), "down") : roundTo(x, Math.trunc(d), "down");
  },
  ROUNDUP: round("up"),
  ROUNDDOWN: round("down"),
  MOD: (args, ctx) => {
    const bad = arity(args, 2);
    if (bad) return bad;
    const a = toNumber(ctx.eval(args[0]!));
    const b = toNumber(ctx.eval(args[1]!));
    if (isErr(a)) return a;
    if (isErr(b)) return b;
    if (b === 0) return err("#DIV/0!");
    return a - b * Math.floor(a / b); // sign follows divisor, as in Excel
  },
  POWER: (args, ctx) => {
    const bad = arity(args, 2);
    if (bad) return bad;
    const a = toNumber(ctx.eval(args[0]!));
    const b = toNumber(ctx.eval(args[1]!));
    if (isErr(a)) return a;
    if (isErr(b)) return b;
    const r = a ** b;
    return Number.isFinite(r) ? r : err("#NUM!");
  },

  // ---------------------------------------------------------- logic
  IF: (args, ctx) => {
    const bad = arity(args, 2, 3);
    if (bad) return bad;
    const c = toBool(ctx.eval(args[0]!));
    if (isErr(c)) return c;
    if (c) return ctx.eval(args[1]!);
    return args[2] ? ctx.eval(args[2]) : false;
  },
  IFS: (args, ctx) => {
    if (args.length < 2 || args.length % 2 !== 0) return new FError("#VALUE!", "IFS takes conditions and values in pairs");
    for (let i = 0; i + 1 < args.length; i += 2) {
      const c = toBool(ctx.eval(args[i]!));
      if (isErr(c)) return c;
      if (c) return ctx.eval(args[i + 1]!);
    }
    return err("#N/A");
  },
  /**
   * SUBTOTAL(function, ref1, ...): AVERAGE (1), COUNT, COUNTA, MAX, MIN, PRODUCT, STDEV.S, STDEV.P,
   * SUM, VAR.S, VAR.P (11), of the references. 101 to 111 are the same: there are no hidden rows.
   */
  SUBTOTAL: (args, ctx) => {
    if (args.length < 2) return err("#VALUE!");
    const n = toNumber(ctx.eval(args[0]!));
    if (isErr(n)) return n;
    const k = Math.trunc(n) % 100;
    const name = TOTALS[k - 1];
    if (!name || (Math.trunc(n) > 11 && Math.trunc(n) < 101) || Math.trunc(n) > 111) return err("#VALUE!");
    return callFunction(name, args.slice(1), ctx);
  },
  /**
   * AGGREGATE(function, options, ref1, ...): SUBTOTAL's 11, MEDIAN (12) and MODE.SNGL, and of an
   * array and a k, LARGE (14), SMALL, PERCENTILE.INC, QUARTILE.INC, PERCENTILE.EXC, QUARTILE.EXC.
   * Options 2, 3, 6 and 7 leave errors out; the rest are about hidden rows, and there are none.
   */
  AGGREGATE: (args, ctx) => {
    if (args.length < 3) return err("#VALUE!");
    const k = toNumber(ctx.eval(args[0]!));
    const options = toNumber(ctx.eval(args[1]!));
    if (isErr(k)) return k;
    if (isErr(options)) return options;
    const n = Math.trunc(k);
    const how = Math.trunc(options);
    const name = [...TOTALS, "MEDIAN", "MODE.SNGL", "LARGE", "SMALL", "PERCENTILE.INC", "QUARTILE.INC", "PERCENTILE.EXC", "QUARTILE.EXC"][n - 1];
    if (!name || how < 0 || how > 7 || (n >= 14 && args.length !== 4)) return err("#VALUE!");
    const rest = args.slice(2);
    if (!(how & 2)) return callFunction(name, rest, ctx);
    const lists = n >= 14 ? rest.slice(0, 1) : rest;
    return callFunction(name, rest, {
      ...ctx,
      eval: (e) => {
        const v = ctx.eval(e);
        if (!lists.includes(e)) return v;
        return column((isArray(v) ? v.rows.flat() : [scalar(v)]).filter((x) => !isErr(x)));
      },
    });
  },
  ISERR: is((v) => isErr(v) && v.code !== "#N/A"),
  ISNA: is((v) => isErr(v) && v.code === "#N/A"),
  ISLOGICAL: is((v) => typeof v === "boolean"),
  ISNONTEXT: is((v) => typeof v !== "string"),
  ISEVEN: parity(0),
  ISODD: parity(1),
  NA: constant(err("#N/A")),
  TRUE: constant(true),
  FALSE: constant(false),
  /** N(value): a number as it is, TRUE as 1, anything else but an error as 0. */
  N: (args, ctx) => {
    if (args.length !== 1) return err("#VALUE!");
    const v = scalar(ctx.eval(args[0]!));
    return typeof v === "number" || isErr(v) ? v : Number(v === true);
  },
  /** CHOOSE(i, a, b, ...): only the one chosen is evaluated. */
  CHOOSE: (args, ctx) => {
    if (args.length < 2) return err("#VALUE!");
    const i = toNumber(ctx.eval(args[0]!));
    if (isErr(i)) return i;
    const k = Math.trunc(i);
    return k >= 1 && k < args.length ? ctx.eval(args[k]!) : err("#VALUE!");
  },
  /** SWITCH(x, v1, r1, v2, r2, ..., [default]): the result for the first value equal to x. */
  SWITCH: (args, ctx) => {
    if (args.length < 3) return err("#VALUE!");
    const x = scalar(ctx.eval(args[0]!));
    if (isErr(x)) return x;
    let i = 1;
    for (; i + 1 < args.length; i += 2) {
      const v = scalar(ctx.eval(args[i]!));
      if (isErr(v)) return v;
      if (compare(x, v) === 0) return ctx.eval(args[i + 1]!); // a blank is 0 or "", as in Excel
    }
    return i < args.length ? ctx.eval(args[i]!) : err("#N/A");
  },
  IFERROR: (args, ctx) => {
    const bad = arity(args, 2);
    if (bad) return bad;
    const v = ctx.eval(args[0]!);
    return isErr(scalar(v)) ? ctx.eval(args[1]!) : v;
  },
  IFNA: (args, ctx) => {
    const bad = arity(args, 2);
    if (bad) return bad;
    const v = ctx.eval(args[0]!);
    const s = scalar(v);
    return isErr(s) && s.code === "#N/A" ? ctx.eval(args[1]!) : v;
  },
  AND: (args, ctx) => {
    const bs = logicals(args, ctx);
    return isErr(bs) ? bs : !args.some((a) => a.k === "omit") && bs.every((b) => b); // a left-out argument is FALSE
  },
  OR: (args, ctx) => {
    const bs = logicals(args, ctx);
    return isErr(bs) ? bs : bs.some((b) => b);
  },
  /** XOR(logical1, ...): whether an odd number of them are TRUE. */
  XOR: (args, ctx) => {
    const bs = logicals(args, ctx);
    return isErr(bs) ? bs : bs.filter((b) => b).length % 2 === 1;
  },
  NOT: (args, ctx) => {
    const bad = arity(args, 1);
    if (bad) return bad;
    const b = toBool(ctx.eval(args[0]!));
    return isErr(b) ? b : !b;
  },
  ISBLANK: (args, ctx) => scalar(ctx.eval(args[0]!)) === null,
  /** Sapwood's: a blank, on purpose. An override written =BLANK() takes the value away (§15.2). */
  BLANK: () => null,
  ISERROR: (args, ctx) => isErr(scalar(ctx.eval(args[0]!))),
  ISNUMBER: (args, ctx) => typeof scalar(ctx.eval(args[0]!)) === "number",
  ISTEXT: (args, ctx) => typeof scalar(ctx.eval(args[0]!)) === "string",
  /** 1 number (a blank too), 2 text, 4 TRUE/FALSE, 16 an error, 64 an array. */
  TYPE: (args, ctx) => {
    const v = ctx.eval(args[0]!);
    if (isArray(v)) return 64;
    const s = scalar(v);
    return isErr(s) ? 16 : typeof s === "string" ? 2 : typeof s === "boolean" ? 4 : 1;
  },

  // ---------------------------------------------------------- text
  CONCAT: (args, ctx) => {
    let s = "";
    for (const v of all(args, ctx)) {
      const t = toText(v);
      if (isErr(t)) return t;
      s += t;
    }
    return s;
  },
  /**
   * TEXT(value, format_text): a number in one of Excel's formats (numfmt.ts): "#,##0.00",
   * "yyyy-mm-dd", "0%", "# ?/?". Numeric text is the number; other text goes in the format's
   * text section (@), or as it is.
   */
  TEXT: (args, ctx) => {
    const bad = arity(args, 2);
    if (bad) return bad;
    const v = scalar(ctx.eval(args[0]!));
    const f = toText(scalar(ctx.eval(args[1]!)));
    if (isErr(v)) return v;
    if (isErr(f)) return f;
    if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
    let x: number | string = v ?? 0;
    if (typeof x === "string") {
      const n = x.trim() === "" ? null : toNumber(x);
      if (n === null || isErr(n)) return applyTextFormat(x, f);
      x = n;
    }
    return applyFormat(x, f) ?? new FError("#VALUE!", "A date before 1899-12-30");
  },
  /** RAND(): a number from 0 up to 1, the same every time for its cell (Ctx.random). */
  RAND: (args, ctx) => (args.length === 0 ? ctx.random() : err("#VALUE!")),
  /** RANDBETWEEN(bottom, top): a whole number from bottom to top, fixed for its cell, as RAND. */
  RANDBETWEEN: (args, ctx) => {
    const ns = nums2(args, ctx);
    if (isErr(ns)) return ns;
    const lo = Math.ceil(ns[0]);
    const hi = Math.floor(ns[1]);
    if (lo > hi) return err("#NUM!");
    const r = ctx.random();
    return isErr(r) ? r : lo + Math.floor(r * (hi - lo + 1));
  },
  /**
   * RANDARRAY([rows], [columns], [min], [max], [whole_number]): an array of them (1 by 1, from
   * 0 to 1, by default), fixed for its cell, as RAND.
   */
  RANDARRAY: (args, ctx) => {
    if (args.length > 5) return err("#VALUE!");
    const d = [1, 1, 0, 1, 0];
    const n: number[] = [];
    for (let i = 0; i < 5; i++) {
      const a = args[i];
      const x = given(a) ? toNumber(ctx.eval(a)) : d[i]!;
      if (isErr(x)) return x;
      n.push(x);
    }
    const [rows, cols, min, max, whole] = [Math.trunc(n[0]!), Math.trunc(n[1]!), n[2]!, n[3]!, n[4] !== 0];
    if (rows < 0 || cols < 0 || min > max) return err("#VALUE!");
    if (rows === 0 || cols === 0) return new FError("#CALC!", "An empty array");
    if (rows * cols > 1_000_000) return err("#NUM!");
    const [lo, hi] = whole ? [Math.ceil(min), Math.floor(max)] : [min, max];
    if (whole && lo > hi) return err("#VALUE!");
    const out: Scalar[][] = [];
    for (let r = 0; r < rows; r++) {
      const row: Scalar[] = [];
      for (let c = 0; c < cols; c++) {
        const x = ctx.random();
        if (isErr(x)) return x;
        row.push(whole ? lo + Math.floor(x * (hi - lo + 1)) : lo + x * (hi - lo));
      }
      out.push(row);
    }
    return { kind: "array", rows: out };
  },
  /** CONCATENATE(text1, ...): one value each, unlike CONCAT (a range where one goes is its row's cell). */
  CONCATENATE: (args, ctx) => {
    let s = "";
    for (const a of args) {
      const t = toText(scalar(ctx.eval(a)));
      if (isErr(t)) return t;
      s += t;
    }
    return s;
  },
  LEN: text1((s) => s.length),
  /** PROPER: each letter after something that isn't a letter in capitals, the rest in lower case ("1+i" is "1+I"). */
  PROPER: text1((s) => s.toLowerCase().replace(/(^|[^\p{L}])(\p{L})/gu, (_, a: string, b: string) => a + b.toUpperCase())),
  UPPER: text1((s) => s.toUpperCase()),
  LOWER: text1((s) => s.toLowerCase()),
  TRIM: text1((s) => s.trim().replace(/ +/g, " ")),
  LEFT: (args, ctx) => {
    const s = toText(ctx.eval(args[0]!));
    const n = args[1] ? toNumber(ctx.eval(args[1])) : 1;
    if (isErr(s)) return s;
    if (isErr(n)) return n;
    if (n < 0) return err("#VALUE!");
    return s.slice(0, Math.trunc(n));
  },
  RIGHT: (args, ctx) => {
    const s = toText(ctx.eval(args[0]!));
    const n = args[1] ? toNumber(ctx.eval(args[1])) : 1;
    if (isErr(s)) return s;
    if (isErr(n)) return n;
    if (n < 0) return err("#VALUE!");
    const k = Math.trunc(n);
    return k === 0 ? "" : s.slice(-k);
  },
  MID: (args, ctx) => {
    const bad = arity(args, 3);
    if (bad) return bad;
    const s = toText(ctx.eval(args[0]!));
    const start = toNumber(ctx.eval(args[1]!));
    const n = toNumber(ctx.eval(args[2]!));
    if (isErr(s)) return s;
    if (isErr(start)) return start;
    if (isErr(n)) return n;
    if (start < 1 || n < 0) return err("#VALUE!");
    const from = Math.trunc(start) - 1;
    return s.slice(from, from + Math.trunc(n));
  },

  // ---------------------------------------------------------- formula and sheet info
  /** FORMULATEXT(reference): the cell's formula as text; #N/A if it holds none. */
  FORMULATEXT: (args, ctx) => {
    if (args.length !== 1) return err("#VALUE!");
    const t = ctx.formulaText(args[0]!);
    return t === null ? new FError("#N/A", "The cell holds no formula") : t;
  },
  /** ISFORMULA(reference): whether the cell holds a formula. */
  ISFORMULA: (args, ctx) => {
    if (args.length !== 1) return err("#VALUE!");
    const a = args[0]!;
    if (a.k !== "ref" && a.k !== "range") return new FError("#VALUE!", "ISFORMULA takes a cell reference");
    const t = ctx.formulaText(a);
    return isErr(t) ? t : t !== null;
  },
  /** ISREF(value): whether it's a reference to cells (A1, B2:C9, or a LET name for one). */
  ISREF: (args) => (args.length === 1 ? args[0]!.k === "ref" || args[0]!.k === "range" : err("#VALUE!")),
  /** AREAS(reference): how many areas it has. A reference here is always one area. */
  AREAS: (args) => {
    if (args.length !== 1) return err("#VALUE!");
    return args[0]!.k === "ref" || args[0]!.k === "range" ? 1 : new FError("#VALUE!", "AREAS takes a reference");
  },
  /**
   * SHEET([value]): the number of a reference's sheet, of a sheet named in text ("Items", or
   * "DLC/Items"), or of the formula's own, counting the sheets its pack can reach.
   */
  SHEET: (args, ctx) => {
    if (args.length > 1) return err("#VALUE!");
    const r = ctx.sheetNumber(given(args[0]) ? args[0] : undefined);
    if (isErr(r)) return r;
    return r.index === 0 ? new FError("#N/A", "There's no sheet here") : r.index;
  },
  /** SHEETS([reference]): how many sheets the formula's pack can reach; 1 for a reference. */
  SHEETS: (args, ctx) => {
    if (args.length > 1) return err("#VALUE!");
    const a = args[0];
    if (given(a)) {
      if (a.k !== "ref" && a.k !== "range") return new FError("#VALUE!", "SHEETS takes a reference");
      const r = ctx.sheetNumber(a);
      return isErr(r) ? r : 1;
    }
    const r = ctx.sheetNumber(undefined);
    return isErr(r) ? r : r.count;
  },

  // ---------------------------------------------------------- lookup
  ROW: (args, ctx) => {
    const p = ctx.position(args[0]);
    return isErr(p) ? p : p.row;
  },
  COLUMN: (args, ctx) => {
    const p = ctx.position(args[0]);
    return isErr(p) ? p : p.col;
  },
  ROWS: (args, ctx) => {
    const v = ctx.eval(args[0]!);
    return isErr(v) ? v : asArray(v).rows.length;
  },
  COLUMNS: (args, ctx) => {
    const v = ctx.eval(args[0]!);
    return isErr(v) ? v : (asArray(v).rows[0]?.length ?? 0);
  },
  /** INDEX(array, row, [col]): a cell; row 0 is a whole column, col 0 a whole row (as arrays). */
  INDEX: (args, ctx) => {
    const bad = arity(args, 2, 3);
    if (bad) return bad;
    const a = asArray(ctx.eval(args[0]!));
    let r = toNumber(ctx.eval(args[1]!));
    let c = args[2] ? toNumber(ctx.eval(args[2])) : 1;
    if (isErr(r)) return r;
    if (isErr(c)) return c;
    r = Math.trunc(r);
    c = Math.trunc(c);
    if (a.rows.length === 1 && !args[2]) [r, c] = [1, r]; // INDEX(row_vector, n)
    else if ((a.rows[0]?.length ?? 0) === 1 && c === 0) c = 1; // a column has one cell per row
    if (r < 0 || c < 0) return err("#VALUE!");
    if (r === 0 && c === 0) return a;
    if (r === 0) return a.rows.every((row) => c <= row.length) ? { kind: "array", rows: a.rows.map((row) => [row[c - 1] ?? null]) } : err("#REF!");
    if (c === 0) return a.rows[r - 1] ? { kind: "array", rows: [a.rows[r - 1]!] } : err("#REF!");
    const v = a.rows[r - 1]?.[c - 1];
    return v === undefined ? err("#REF!") : v;
  },
  MATCH: (args, ctx) => {
    const bad = arity(args, 2, 3);
    if (bad) return bad;
    const key = scalar(ctx.eval(args[0]!));
    const within = asArray(ctx.eval(args[1]!));
    if (within.rows.length > 1 && (within.rows[0]?.length ?? 0) > 1) return new FError("#N/A", "MATCH looks along one row or column");
    const list = flat(within);
    const mode = args[2] ? toNumber(ctx.eval(args[2])) : 1;
    if (isErr(mode)) return mode;
    const i = mode === 0 ? findExact(list, key, true) : mode < 0 ? findApproxDesc(list, key) : findApprox(list, key);
    return i ? i : err("#N/A");
  },
  VLOOKUP: tableLookup(false),
  /** HLOOKUP(key, table, row, [approximate]): the key in the first row, the value under it. */
  HLOOKUP: tableLookup(true),
  /**
   * XLOOKUP(key, lookup_array, return_array, [if_not_found], [match_mode], [search_mode]): from
   * a column, the return array's row where the key is (a whole row, if it's wider); from a
   * row, its column.
   */
  XLOOKUP: (args, ctx) => {
    const bad = arity(args, 3, 6);
    if (bad) return bad;
    const key = scalar(ctx.eval(args[0]!));
    const look = asArray(ctx.eval(args[1]!));
    const ret = asArray(ctx.eval(args[2]!));
    const modes = xmodes(args, ctx, 4);
    if (isErr(modes)) return modes;
    const byRow = look.rows.length > 1 || (look.rows[0]?.length ?? 0) === 1; // a column (or one cell)
    if (!byRow && look.rows.length !== 1) return err("#VALUE!");
    const list = byRow ? look.rows.map((r) => r[0] ?? null) : look.rows[0]!;
    if (byRow ? ret.rows.length !== list.length : (ret.rows[0]?.length ?? 0) !== list.length) return err("#VALUE!");
    const i = xfind(list, key, modes[0], modes[1]);
    if (isErr(i)) return i;
    if (!i) return given(args[3]) ? ctx.eval(args[3]) : err("#N/A");
    const out: Scalar[][] = byRow ? [ret.rows[i - 1]!] : ret.rows.map((r) => [r[i - 1] ?? null]);
    return out.length === 1 && out[0]!.length === 1 ? out[0]![0]! : { kind: "array", rows: out };
  },
  /** XMATCH(key, lookup_array, [match_mode], [search_mode]): XLOOKUP's search, as a position. */
  XMATCH: (args, ctx) => {
    const bad = arity(args, 2, 4);
    if (bad) return bad;
    const key = scalar(ctx.eval(args[0]!));
    const look = asArray(ctx.eval(args[1]!));
    if (look.rows.length > 1 && (look.rows[0]?.length ?? 0) > 1) return err("#N/A");
    const modes = xmodes(args, ctx, 2);
    if (isErr(modes)) return modes;
    const i = xfind(flat(look), key, modes[0], modes[1]);
    return isErr(i) ? i : i || err("#N/A");
  },
  /** ADDRESS(row, column, [abs_num], [a1], [sheet_text]): "$B$3", "B$3", "R3C[2]", "'My Sheet'!$B$3". */
  ADDRESS: (args, ctx) => {
    const bad = arity(args, 2, 5);
    if (bad) return bad;
    const r = toNumber(ctx.eval(args[0]!));
    const c = toNumber(ctx.eval(args[1]!));
    const abs = given(args[2]) ? toNumber(ctx.eval(args[2])) : 1;
    const a1 = given(args[3]) ? toBool(ctx.eval(args[3])) : true;
    const sheet = given(args[4]) ? toText(ctx.eval(args[4])) : "";
    if (isErr(r)) return r;
    if (isErr(c)) return c;
    if (isErr(abs)) return abs;
    if (isErr(a1)) return a1;
    if (isErr(sheet)) return sheet;
    const [row, col, mode] = [Math.trunc(r), Math.trunc(c), Math.trunc(abs)];
    if (row < 1 || col < 1 || col > 16384 || row > 1048576 || mode < 1 || mode > 4) return err("#VALUE!");
    const rowAbs = mode === 1 || mode === 2;
    const colAbs = mode === 1 || mode === 3;
    const at = a1
      ? `${colAbs ? "$" : ""}${numberToCol(col)}${rowAbs ? "$" : ""}${row}`
      : `R${rowAbs ? row : `[${row}]`}C${colAbs ? col : `[${col}]`}`;
    if (sheet === "") return at;
    return `${/^[A-Za-z_][A-Za-z0-9_.]*$/.test(sheet) ? sheet : `'${sheet.replaceAll("'", "''")}'`}!${at}`;
  },

  // ---------------------------------------------------------- Sapwood
  /** ENTITY(id, [type]): the entity with that ID; the type (or trait) says which when types share it (§5.2). */
  ENTITY: (args, ctx) => {
    const bad = arity(args, 1, 2);
    if (bad) return bad;
    const id = toText(ctx.eval(args[0]!));
    const type = given(args[1]) ? toText(ctx.eval(args[1]!)) : undefined;
    if (isErr(id)) return id;
    if (isErr(type)) return type;
    return ctx.entity(id, type || undefined);
  },
  /** ENTITIES("Type") -> column of IDs; ENTITIES("Type", "field") -> column of that field. */
  ENTITIES: (args, ctx) => {
    const bad = arity(args, 1, 2);
    if (bad) return bad;
    const type = toText(ctx.eval(args[0]!));
    const field = args[1] ? toText(ctx.eval(args[1])) : null;
    if (isErr(type)) return type;
    if (isErr(field)) return field;
    const values = ctx.entitiesOfType(type, field);
    return isErr(values) ? values : column(values);
  },
  /**
   * JSONLIST(value1, [value2, ...]): a JSON list of every value given, arrays row by row, as
   * text a list field's JSON cell reads (§6.5.1). Blanks are skipped; text is quoted and
   * escaped, numbers stay numbers, TRUE and FALSE are true and false, an entity is its ID.
   * The first error given is the result.
   */
  JSONLIST: (args, ctx) => {
    if (args.length === 0) return err("#VALUE!");
    const out: (string | number | boolean)[] = [];
    for (const a of args) {
      const v = ctx.eval(a);
      if (isEntity(v)) {
        out.push(v.id);
        continue;
      }
      for (const x of isArray(v) ? v.rows.flat() : [scalar(v)]) {
        if (isErr(x)) return x;
        if (x !== null && x !== "") out.push(x);
      }
    }
    return JSON.stringify(out);
  },
  /**
   * REFS(refField, "otherField"): follow a ref or list<ref> field of the current entity
   * and return `otherField` of each target. Rule-only; the first argument is a field name.
   */
  REFS: (args, ctx) => {
    const bad = arity(args, 2);
    if (bad) return bad;
    const a0 = args[0]!;
    if (a0.k !== "name") return err("#VALUE!");
    const raw = scalar(ctx.eval(a0));
    const field = toText(ctx.eval(args[1]!));
    if (isErr(raw)) return raw;
    if (isErr(field)) return field;
    let ids: string[];
    if (raw === null || raw === "") ids = [];
    else if (typeof raw === "string" && raw.trimStart().startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) return err("#VALUE!");
        ids = parsed.map(String);
      } catch {
        return err("#VALUE!");
      }
    } else ids = [String(raw)];
    const targets = ctx.refTargets(a0.name);
    return column(ids.map((id) => scalar(ctx.entityField(id, field, targets))));
  },
};

Object.assign(FUNCTIONS, MATHS, STATS, DATABASE, DATES, COMPLEX, FINANCE, ARRAYS, TEXT, LAMBDAS);

/** Every function a formula can call, by name. */
export function functionNames(): string[] {
  return Object.keys(FUNCTIONS).sort();
}

/** How many arguments these take, [min, max], for those that don't check for themselves. */
const ARITY: Record<string, [number, number]> = {
  SUM: [1, 255], PRODUCT: [1, 255], AVERAGE: [1, 255], MIN: [1, 255], MAX: [1, 255], COUNT: [1, 255], COUNTA: [1, 255],
  COUNTBLANK: [1, 1], AND: [1, 255], OR: [1, 255], CONCAT: [1, 255], CONCATENATE: [1, 255], TYPE: [1, 1],
  ISBLANK: [1, 1], BLANK: [0, 0], ISERROR: [1, 1], ISNUMBER: [1, 1], ISTEXT: [1, 1],
  LEFT: [1, 2], RIGHT: [1, 2], ROWS: [1, 1], COLUMNS: [1, 1], ROW: [0, 1], COLUMN: [0, 1],
};

export { isToolPak };

/** Functions left out on purpose, and why: their #NAME? says so, where a misspelt name says there's no such function. */
const NOT_OFFERED: Record<string, string> = {};
const because = (names: string[], why: string) => {
  for (const n of names) NOT_OFFERED[n] = `${n} isn't offered${why}`;
};
because(["NOW", "TODAY"], ": a formula gives the same result every time, so exports are reproducible. Type the date, or DATE(year, month, day)");
because(["INDIRECT", "OFFSET"], ": a reference made from text or counts can't follow rows and columns as they move. Use INDEX, or a range");
because(
  ["QUERY", "IMPORTRANGE", "IMPORTXML", "IMPORTHTML", "IMPORTDATA", "IMPORTFEED", "GOOGLEFINANCE", "GOOGLETRANSLATE", "DETECTLANGUAGE", "IMAGE", "SPARKLINE"],
  ": it's Google Sheets', and reaches outside the sheet",
);
because(
  ["WEBSERVICE", "FILTERXML", "RTD", "CALL", "REGISTER.ID", "STOCKHISTORY", "CUBEKPIMEMBER", "CUBEMEMBER", "CUBEMEMBERPROPERTY", "CUBERANKEDMEMBER", "CUBESET", "CUBESETCOUNT", "CUBEVALUE", "PY"],
  ": it reaches outside the workbook",
);
because(
  ["GROUPBY", "PIVOTBY", "FORECAST.ETS", "FORECAST.ETS.CONFINT", "FORECAST.ETS.SEASONALITY", "FORECAST.ETS.STAT", "ODDFPRICE", "ODDFYIELD", "ODDLPRICE", "ODDLYIELD", "AMORDEGRC", "AMORLINC", "CELL", "INFO"],
  " yet",
);

export function callFunction(name: string, args: Expr[], ctx: Ctx): Value {
  const n = Object.hasOwn(ARITY, name) ? ARITY[name]! : null;
  if (n && (args.length < n[0] || args.length > n[1])) return err("#VALUE!");
  // Object.hasOwn: not "constructor".
  const f = Object.hasOwn(FUNCTIONS, name) ? FUNCTIONS[name] : undefined;
  if (f && isToolPak(name)) {
    // Each argument evaluated once, for the check and then the function: evaluating twice
    // would double the work at every level of QUOTIENT(QUOTIENT(...)).
    const seen = new Map<Expr, Value>();
    const once: Ctx = {
      ...ctx,
      eval: (e) => {
        if (!args.includes(e)) return ctx.eval(e);
        if (!seen.has(e)) seen.set(e, ctx.eval(e));
        return seen.get(e)!;
      },
    };
    // (ACCRINT's calc_method is TRUE/FALSE.)
    if (args.some((a, i) => !(name === "ACCRINT" && i === 7) && typeof once.eval(a) === "boolean")) return new FError("#VALUE!", `${name} doesn't take TRUE or FALSE`);
    return f(args, once);
  }
  return f ? f(args, ctx) : new FError("#NAME?", NOT_OFFERED[name] ?? `There's no function ${name}`);
}
