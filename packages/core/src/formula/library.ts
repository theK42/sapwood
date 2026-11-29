// The long tail of Excel's functions, from formula.js (MIT): statistics, financial, math and
// trig, engineering, text. Our own functions (functions.ts) come first; these fill in the
// rest. formula.js is close to Excel but not exact, so values are adapted on the way in and
// out, and the functions it gets wrong are fixed here or left out (library.oracle.ts compares
// it with IronCalc). See docs/formula-functions.md.
//
// Left out on purpose:
// - Volatile functions (NOW, TODAY, RAND, RANDBETWEEN): an export must be the same every time.
// - Dates and times: formula.js's are JS Dates in the machine's time zone. dates.ts has its own,
//   on UTC serial numbers. The financial functions that take dates (XNPV, ACCRINT, ...) are
//   left out until they're checked the same way.
// - What functions.ts has, which takes references and evaluates lazily as Excel does.

import * as F from "@formulajs/formulajs";
import type { Expr } from "./bind.ts";
import { LIBRARY_ARITY } from "./library-arity.ts";
import type { ErrorCode } from "./parse.ts";
import { type FError, type Scalar, type Value, err, formatNumber, isArray, isEntity, isErr } from "./values.ts";

type Ctx = { eval(e: Expr): Value };
type Fn = (args: Expr[], ctx: Ctx) => Value;
type Raw = (...args: unknown[]) => unknown;

const ERRORS = F.utils.errors as Record<string, Error>;
/** Our error codes as formula.js's error objects, and back. */
const TO_FJ = new Map<ErrorCode, Error>();
const FROM_FJ = new Map<string, ErrorCode>();
for (const e of Object.values(ERRORS)) {
  const code = e.message as ErrorCode;
  TO_FJ.set(code, e);
  FROM_FJ.set(e.message, code);
}
FROM_FJ.set("#GETTING_DATA", "#N/A");
FROM_FJ.set("#CALC!", "#VALUE!");

/** formula.js's dates and times: dates.ts has its own, and the financial ones that take dates wait. */
const DATES = new Set([
  "DATE", "DATEDIF", "DATEVALUE", "DAY", "DAYS", "DAYS360", "EDATE", "EOMONTH", "HOUR", "ISOWEEKNUM",
  "MINUTE", "MONTH", "NETWORKDAYS", "NETWORKDAYS.INTL", "NETWORKDAYSINTL", "SECOND", "TIME", "TIMEVALUE",
  "WEEKDAY", "WEEKNUM", "WORKDAY", "WORKDAY.INTL", "WORKDAYINTL", "YEAR", "YEARFRAC",
  // Financial functions whose arguments are dates.
  "ACCRINT", "COUPDAYS", "DISC", "PRICEDISC", "TBILLEQ", "TBILLPRICE", "TBILLYIELD", "XIRR", "XNPV",
]);
const VOLATILE = new Set(["NOW", "TODAY", "RAND", "RANDBETWEEN"]);
/**
 * formula.js's own that are wrong in ways not worth adapting, or that need references, or
 * lazy evaluation: functions.ts has (or will have) its own.
 */
const NOT_TAKEN = new Set([
  "ROW", "COLUMN", "ROWS", "COLUMNS", "INDEX", "MATCH", "VLOOKUP", "IF", "IFS", "IFERROR", "IFNA", "AND", "OR", "NOT",
  "CHOOSE", "SWITCH", // lazy in Excel: an error in a branch not taken isn't the result
  "ERROR", "ERROR.TYPE", // need the error itself, which formula.js can't tell apart from others it doesn't know
  "UNIQUE", // returns its input unchanged
]);

/** The complex-number functions. */
const IM = [
  "IMABS", "IMAGINARY", "IMARGUMENT", "IMCONJUGATE", "IMCOS", "IMCOSH", "IMCOT", "IMCSC", "IMCSCH", "IMDIV", "IMEXP",
  "IMLN", "IMLOG10", "IMLOG2", "IMPRODUCT", "IMREAL", "IMSEC", "IMSECH", "IMSIN", "IMSINH", "IMSQRT", "IMSUB", "IMSUM", "IMTAN",
];

/**
 * Not offered yet: formula.js gives wrong answers for valid input (bench/library.oracle.ts
 * shows where), and fixing them is work still to do. Taking one off this list means fixing
 * it first, until the oracle test (library.oracle.test.ts) passes with it.
 */
const NOT_YET = new Set([
  // Complex numbers: formatting ("1-1i" for "1-i", 16 digits for 15) and some results.
  ...IM, "COMPLEX", "IMPOWER",
  // Depreciation and cash flows.
  "DB", "DDB", "SYD", "IRR", "MIRR", "FVSCHEDULE", "DOLLARDE", "DOLLAR", "FIXED",
  // Combinatorics and series that overflow or don't truncate.
  "COMBINA", "MULTINOMIAL", "SERIESSUM", "BINOM.DIST.RANGE",
  // Distributions and tests with wrong results.
  "BETADIST", "HYPGEOM.DIST", "HYPGEOMDIST", "BESSELI", "F.TEST", "FTEST", "Z.TEST", "ZTEST",
  // Arrays: results that need spilling to be useful, or that differ.
  "MMULT", "FREQUENCY", "LINEST", "LOGEST", "CHOOSECOLS", "CHOOSEROWS",
  // Text: custom separators read wrongly.
  "NUMBERVALUE",
]);

/**
 * Arguments that are lists of numbers, as Excel reads them: from a range or array only the
 * numbers count (blanks, text and TRUE/FALSE are skipped); typed in, a value is converted.
 * formula.js counts blanks and text in a range as 0, so these are read here instead.
 * `true`: every argument; a number list: those argument positions (0-based).
 */
const NUMBER_LISTS: Record<string, true | number[]> = {};
for (const n of [
  "AVEDEV", "DEVSQ", "GEOMEAN", "HARMEAN", "KURT", "MEDIAN", "MODE", "MODE.SNGL", "MODESNGL", "MODE.MULT", "MODEMULT",
  "SKEW", "SKEW.P", "SKEWP", "STDEV", "STDEV.S", "STDEVS", "STDEV.P", "STDEVP", "VAR", "VAR.S", "VARS", "VAR.P", "VARP",
  "SUMSQ", "GCD", "LCM",
]) NUMBER_LISTS[n] = true;
for (const n of [
  "LARGE", "SMALL", "PERCENTILE", "PERCENTILE.INC", "PERCENTILEINC", "PERCENTILE.EXC", "PERCENTILEEXC",
  "QUARTILE", "QUARTILE.INC", "QUARTILEINC", "QUARTILE.EXC", "QUARTILEEXC", "TRIMMEAN",
  "PERCENTRANK", "PERCENTRANK.INC", "PERCENTRANKINC", "PERCENTRANK.EXC", "PERCENTRANKEXC",
]) NUMBER_LISTS[n] = [0];
for (const n of ["RANK", "RANK.EQ", "RANKEQ", "RANK.AVG", "RANKAVG"]) NUMBER_LISTS[n] = [1];
NUMBER_LISTS.NPV = Array.from({ length: 254 }, (_, i) => i + 1); // NPV(rate, value1, ...)

/**
 * Pairs of lists (x and y): Excel skips a pair where either isn't a number. formula.js
 * counts them as 0. The two lists, by position.
 */
const PAIRED: Record<string, [number, number]> = {};
for (const n of ["CORREL", "PEARSON", "COVAR", "COVARIANCE.P", "COVARIANCEP", "COVARIANCE.S", "COVARIANCES", "RSQ", "SLOPE", "INTERCEPT", "STEYX"]) PAIRED[n] = [0, 1];
PAIRED.FORECAST = [1, 2];
PAIRED["FORECAST.LINEAR"] = [1, 2];

/** Argument positions (0-based), or every argument. */
type At = readonly number[] | "all";
const has = (at: At | undefined, i: number) => at !== undefined && (at === "all" || at.includes(i));

/** Text arguments: Excel turns a number into text there (CODE(65) is CODE("65")); formula.js refuses it. */
const TEXT_AT: Record<string, At> = {
  CLEAN: [0], CODE: [0], UNICODE: [0], SUBSTITUTE: [0, 1, 2], REPLACE: [0, 3], SEARCH: [0, 1], FIND: [0, 1],
  REPT: [0], EXACT: [0, 1], PROPER: [0], NUMBERVALUE: [0, 1, 2], TEXTJOIN: "all", TEXT: [1],
  HEX2BIN: [0], HEX2DEC: [0], HEX2OCT: [0], OCT2BIN: [0], OCT2DEC: [0], OCT2HEX: [0], BIN2DEC: [0], BIN2HEX: [0], BIN2OCT: [0], DECIMAL: [0],
};
for (const n of IM) TEXT_AT[n] = "all";
TEXT_AT.IMPOWER = [0];
/** Array arguments: a single value is a 1x1 array to Excel; formula.js wants rows. */
const ARRAY_AT: Record<string, At> = {
  HSTACK: "all", VSTACK: "all", TRANSPOSE: [0], MMULT: [0, 1], SORT: [0], TAKE: [0], DROP: [0], EXPAND: [0],
  CHOOSECOLS: [0], CHOOSEROWS: [0], SUMPRODUCT: "all", SUMX2MY2: [0, 1], SUMX2PY2: [0, 1], SUMXMY2: [0, 1],
  LOOKUP: [1, 2], FREQUENCY: [0, 1], TRIMMEAN: [0], MIRR: [0], IRR: [0], NPV: [], FVSCHEDULE: [1],
};
/** Whole-number arguments: Excel truncates (COMBIN(4, 1.5) is COMBIN(4, 1)); formula.js doesn't. */
const INT_AT: Record<string, At> = {
  COMBIN: [0, 1], COMBINA: [0, 1], PERMUT: [0, 1], PERMUTATIONA: [0, 1], FACT: [0], FACTDOUBLE: [0], MULTINOMIAL: "all",
  LCM: "all", GCD: "all", DEC2BIN: [0, 1], DEC2HEX: [0, 1], DEC2OCT: [0, 1], BASE: [0, 1, 2], DECIMAL: [1],
  LARGE: [1], SMALL: [1], REPT: [1], CHAR: [0], UNICHAR: [0], ROMAN: [0, 1], SUBTOTAL: [0], AGGREGATE: [0, 1],
  "BINOM.DIST": [0, 1], BINOMDIST: [0, 1], "BINOM.DIST.RANGE": [0, 1, 2], "BINOM.INV": [0], CRITBINOM: [0],
  "NEGBINOM.DIST": [0, 1], NEGBINOMDIST: [0, 1], "HYPGEOM.DIST": [0, 1, 2, 3], HYPGEOMDIST: [0, 1, 2, 3],
  "POISSON.DIST": [0], POISSON: [0], "CHISQ.DIST": [], SERIESSUM: [], SUBSTITUTE: [3], REPLACE: [1, 2],
  TAKE: [1, 2], DROP: [1, 2], EXPAND: [1, 2], CHOOSECOLS: "all", CHOOSEROWS: "all", "QUARTILE.INC": [1], "QUARTILE.EXC": [1], QUARTILE: [1],
  SORT: [1, 2], BITAND: [0, 1], BITOR: [0, 1], BITXOR: [0, 1], BITLSHIFT: [0, 1], BITRSHIFT: [0, 1],
  "T.DIST": [1], "T.DIST.2T": [1], "T.DIST.RT": [1], TDIST: [1, 2], "T.INV": [1], "T.INV.2T": [1], TINV: [1],
  "F.DIST": [1, 2], "F.DIST.RT": [1, 2], FDIST: [1, 2], "F.INV": [1, 2], "F.INV.RT": [1, 2], FINV: [1, 2],
  "CHISQ.INV": [1], "CHISQ.INV.RT": [1], CHIINV: [1], "CHISQ.DIST.RT": [1], CHIDIST: [1],
  "CONFIDENCE.T": [2], "CONFIDENCE.NORM": [2], CONFIDENCE: [2], DB: [3, 4], DDB: [], SYD: [],
};
INT_AT.BESSELI = [1];
INT_AT.BESSELJ = [1];
INT_AT.BESSELK = [1];
INT_AT.BESSELY = [1];
/**
 * TRUE/FALSE arguments: Excel takes any number, 0 being FALSE; formula.js wants a boolean
 * (a distribution's `cumulative`) or exactly 0 or 1 (a payment's `type`, here as 0 or 1).
 */
const BOOL_AT: Record<string, At> = {
  "T.DIST": [2], "NORM.DIST": [3], NORMDIST: [3], "NORM.S.DIST": [1], "LOGNORM.DIST": [3], "CHISQ.DIST": [2],
  "BETA.DIST": [3], "BINOM.DIST": [3], BINOMDIST: [3], "EXPON.DIST": [2], EXPONDIST: [2], "F.DIST": [3],
  "GAMMA.DIST": [3], GAMMADIST: [3], "NEGBINOM.DIST": [3], "POISSON.DIST": [2], POISSON: [2],
  "WEIBULL.DIST": [3], WEIBULL: [3], "HYPGEOM.DIST": [4], TEXTJOIN: [1],
};
const TYPE_AT: Record<string, number> = { PMT: 4, PV: 4, FV: 4, NPER: 4, RATE: 4, IPMT: 5, PPMT: 5 };
/**
 * Excel's older names, as the newer functions they mean: formula.js has some of them
 * differently (TINV one-tailed, NORMSDIST not cumulative). A name, and what's added after
 * the arguments.
 */
const LEGACY: Record<string, { as: string; extra?: unknown[] }> = {
  NORMSDIST: { as: "NORM.S.DIST", extra: [true] }, NORMSINV: { as: "NORM.S.INV" },
  LOGNORMDIST: { as: "LOGNORM.DIST", extra: [true] }, LOGINV: { as: "LOGNORM.INV" }, "ISO.CEILING": { as: "CEILING.PRECISE" },
  // formula.js has these only as groups (STDEV.S, STDEV.P), not as functions of their own.
  STDEV: { as: "STDEV.S" }, VAR: { as: "VAR.S" }, RANK: { as: "RANK.EQ" }, CONFIDENCE: { as: "CONFIDENCE.NORM" },
  WEIBULL: { as: "WEIBULL.DIST" },
};
/** How many arguments those last ones take: IronCalc's table (library-arity.ts) is of formula.js's functions. */
const LEGACY_ARITY: Record<string, readonly [number, number]> = { STDEV: [1, 255], VAR: [1, 255], RANK: [2, 3], CONFIDENCE: [3, 3], WEIBULL: [4, 4] };

/** Results that Excel gives as text (complex numbers), or as numbers (their parts). */
const TEXT_RESULT = new Set([...IM, "COMPLEX", "IMPOWER"].filter((n) => !["IMABS", "IMAGINARY", "IMARGUMENT", "IMREAL"].includes(n)));
const NUMBER_RESULT = new Set(["IMABS", "IMAGINARY", "IMARGUMENT", "IMREAL"]);
const UPPER_RESULT = new Set(["DEC2HEX", "BIN2HEX", "OCT2HEX", "BASE"]);

/** A value as formula.js takes it: ranges as rows of cells, errors as its own. */
function toFj(v: Value): unknown {
  if (isArray(v)) return v.rows.map((r) => r.map(toFjScalar));
  if (isEntity(v)) return ERRORS.value;
  return toFjScalar(v);
}
const toFjScalar = (s: Scalar): unknown => (isErr(s) ? (TO_FJ.get(s.code) ?? ERRORS.value) : s);

/**
 * Values for the "A" functions (STDEVA, MINA, ...): from a range, blanks are skipped, text
 * counts as 0 and TRUE/FALSE as 1/0; typed in, text must read as a number.
 */
function aList(e: Expr, v: Value, out: number[]): FError | null {
  const cell = (x: Scalar): FError | null => {
    if (isErr(x)) return x;
    if (x === null) return null;
    out.push(typeof x === "number" ? x : typeof x === "boolean" ? (x ? 1 : 0) : 0);
    return null;
  };
  if (isArray(v)) {
    for (const row of v.rows) for (const x of row) {
      const bad = cell(x);
      if (bad) return bad;
    }
    return null;
  }
  if (isEntity(v)) return err("#VALUE!");
  if (e.k === "ref") return cell(v);
  if (isErr(v)) return v;
  if (v === null) return null;
  if (typeof v === "string") {
    const n = v.trim() === "" ? NaN : Number(v);
    if (!Number.isFinite(n)) return err("#VALUE!");
    out.push(n);
    return null;
  }
  out.push(typeof v === "boolean" ? (v ? 1 : 0) : v);
  return null;
}
const A_LISTS = new Set(["AVERAGEA", "MAXA", "MINA", "STDEVA", "STDEVPA", "VARA", "VARPA"]);

/** formula.js's result as ours. */
function fromFj(r: unknown): Value {
  if (r instanceof Error) return err(FROM_FJ.get(r.message) ?? "#VALUE!");
  if (typeof r === "number") return Number.isFinite(r) ? r : err("#NUM!");
  if (typeof r === "string" || typeof r === "boolean") return r;
  if (r === null) return 0;
  if (Array.isArray(r)) {
    if (r.length === 0) return err("#VALUE!");
    const rows = (Array.isArray(r[0]) ? r : [r]) as unknown[][];
    return { kind: "array", rows: rows.map((row) => row.map((x) => scalarOf(fromFj(x)))) };
  }
  return err("#VALUE!"); // undefined, a Date, anything else
}
const scalarOf = (v: Value): Scalar => (isArray(v) ? (v.rows[0]?.[0] ?? null) : isEntity(v) ? err("#VALUE!") : v);

/** Numbers from a list argument, as Excel reads them (see NUMBER_LISTS); or the first error. */
export function numberList(e: Expr, v: Value): number[] | FError {
  const out: number[] = [];
  if (isArray(v)) {
    for (const row of v.rows) for (const x of row) {
      if (isErr(x)) return x;
      if (typeof x === "number") out.push(x);
    }
    return out;
  }
  if (isEntity(v)) return err("#VALUE!");
  if (isErr(v)) return v;
  if (e.k === "ref") return typeof v === "number" ? [v] : []; // a single cell is a range too
  if (v === null) return [];
  if (typeof v === "boolean") return [v ? 1 : 0];
  if (typeof v === "string") {
    const n = v.trim() === "" ? NaN : Number(v);
    return Number.isFinite(n) ? [n] : err("#VALUE!");
  }
  return [v];
}

/** The cells of a list argument in order, for pairing. */
function cells(v: Value): Scalar[] {
  if (isArray(v)) return v.rows.flat();
  return [scalarOf(v)];
}

/** Call formula.js, its exceptions as #VALUE!. */
function wrap(f: () => unknown): Value {
  try {
    return fromFj(f());
  } catch {
    return err("#VALUE!");
  }
}

function adapt(name: string, f: Raw, arity: readonly [number, number], extra?: unknown[]): Fn {
  const lists = NUMBER_LISTS[name];
  const paired = PAIRED[name];
  return (args, ctx) => {
    // formula.js doesn't count its arguments: a call with too few or too many is an error.
    if (args.length < arity[0] || args.length > arity[1]) return err("#VALUE!");
    const vals = args.map((a) => ctx.eval(a));
    // Our own errors that formula.js has no word for (#CYCLE!, #REACH!) go straight through.
    for (const v of vals) {
      const s = isArray(v) ? null : v;
      if (isErr(s) && !TO_FJ.has(s.code)) return s;
    }
    // TEXT of text or TRUE/FALSE is that, unformatted (formula.js makes TRUE a 1).
    if (name === "TEXT" && (typeof vals[0] === "boolean" || typeof vals[0] === "string")) {
      const v = vals[0];
      return typeof v === "boolean" ? (v ? "TRUE" : "FALSE") : v;
    }
    if (A_LISTS.has(name)) {
      const xs: number[] = [];
      for (let i = 0; i < args.length; i++) {
        const bad = aList(args[i]!, vals[i]!, xs);
        if (bad) return bad;
      }
      if (xs.length === 0 && (name === "MAXA" || name === "MINA")) return 0;
      return wrap(() => f(xs));
    }
    const call: unknown[] = vals.map(toFj);
    const text = TEXT_AT[name];
    const array = ARRAY_AT[name];
    const int = INT_AT[name];
    const bool = BOOL_AT[name];
    const type = TYPE_AT[name];
    for (let i = 0; i < vals.length; i++) {
      const v = call[i];
      if (has(text, i) && v === null) call[i] = "";
      if (has(text, i) && (typeof v === "number" || typeof v === "boolean")) call[i] = typeof v === "number" ? formatNumber(v) : v ? "TRUE" : "FALSE";
      if (has(int, i) && typeof v === "number") call[i] = Math.trunc(v);
      if (has(array, i) && !Array.isArray(call[i])) call[i] = [[call[i]]];
      if (has(bool, i) && typeof v === "number") call[i] = v !== 0;
      if (i === type && (typeof v === "number" || typeof v === "boolean")) call[i] = Number(v) !== 0 ? 1 : 0;
    }
    if (extra) call.push(...extra);
    if (lists) {
      const at = lists === true ? vals.map((_, i) => i) : lists;
      for (const i of at) {
        if (i >= vals.length) continue;
        const ns = numberList(args[i]!, vals[i]!);
        if (isErr(ns)) return ns;
        if (name === "SUMSQ" && vals.length === 1 && ns.length === 0) return 0;
        const xs = has(int, i) ? ns.map(Math.trunc) : ns;
        call[i] = lists === true ? xs : [xs]; // a lone list as one row
      }
    }
    if (paired && vals.length > Math.max(...paired)) {
      const [i, j] = paired;
      const xs = cells(vals[i]!);
      const ys = cells(vals[j]!);
      if (xs.length !== ys.length) return err("#N/A");
      const ox: number[] = [];
      const oy: number[] = [];
      for (let k = 0; k < xs.length; k++) {
        const x = xs[k]!;
        const y = ys[k]!;
        if (isErr(x)) return x;
        if (isErr(y)) return y;
        if (typeof x === "number" && typeof y === "number") (ox.push(x), oy.push(y));
      }
      call[i] = ox;
      call[j] = oy;
    }
    try {
      const r = fromFj(f(...call));
      if (TEXT_RESULT.has(name) && typeof r === "number") return formatNumber(r);
      if (NUMBER_RESULT.has(name) && typeof r === "string") return Number.isFinite(Number(r)) ? Number(r) : err("#NUM!");
      if (UPPER_RESULT.has(name) && typeof r === "string") return r.toUpperCase();
      return r;
    } catch {
      return err("#VALUE!");
    }
  };
}

/** formula.js's functions by Excel name, dotted names (STDEV.S) included. */
function collect(): Map<string, Raw> {
  const out = new Map<string, Raw>();
  const walk = (o: Record<string, unknown>, prefix: string) => {
    for (const [k, v] of Object.entries(o)) {
      if (!/^[A-Z][A-Z0-9]*$/.test(k)) continue;
      const name = prefix ? `${prefix}.${k}` : k;
      if (typeof v === "function") out.set(name, v as Raw);
      if (v && (typeof v === "function" || typeof v === "object")) walk(v as Record<string, unknown>, name);
    }
  };
  walk(F as unknown as Record<string, unknown>, "");
  return out;
}

/** The library's functions, adapted: every one formula.js has that isn't left out above. */
export function libraryFunctions(own: ReadonlySet<string>): Record<string, Fn> {
  const out: Record<string, Fn> = {};
  const all = collect();
  for (const [name, f] of all) {
    const arity = Object.hasOwn(LIBRARY_ARITY, name) ? LIBRARY_ARITY[name] : undefined;
    if (!arity || own.has(name) || DATES.has(name) || VOLATILE.has(name) || NOT_TAKEN.has(name) || NOT_YET.has(name)) continue;
    const legacy = LEGACY[name];
    // A legacy name reads its arguments as the function it stands for.
    out[name] = legacy ? adapt(legacy.as, all.get(legacy.as)!, arity, legacy.extra) : adapt(name, f, arity);
  }
  for (const [name, arity] of Object.entries(LEGACY_ARITY)) {
    const legacy = LEGACY[name]!;
    if (!own.has(name) && !out[name] && all.has(legacy.as)) out[name] = adapt(legacy.as, all.get(legacy.as)!, arity, legacy.extra);
  }
  return out;
}

