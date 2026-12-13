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
import { FError, type Scalar, type Value, err, formatNumber, isArray, isEntity, isErr, isLambda, scalar, toNumber } from "./values.ts";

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
const VOLATILE = new Set(["NOW", "TODAY", "RAND", "RANDBETWEEN"]); // RAND and RANDBETWEEN are our own, seeded by the cell (functions.ts)
/**
 * formula.js's own that are wrong in ways not worth adapting, or that need references, or
 * lazy evaluation: functions.ts has (or will have) its own.
 */
const NOT_TAKEN = new Set([
  "ROW", "COLUMN", "ROWS", "COLUMNS", "INDEX", "MATCH", "VLOOKUP", "IF", "IFS", "IFERROR", "IFNA", "AND", "OR", "NOT",
  "CHOOSE", "SWITCH", // lazy in Excel: an error in a branch not taken isn't the result
  "ERROR", // a namespace in formula.js, not a function
]);


/**
 * Not offered: formula.js gives wrong answers for valid input, and nothing here replaces it yet.
 * Taking one off this list means fixing it first, until the oracle test passes with it.
 */
const NOT_YET = new Set<string>();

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
for (const n of ["SUMXMY2", "SUMX2MY2", "SUMX2PY2"]) PAIRED[n] = [0, 1];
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
/** Array arguments: a single value is a 1x1 array to Excel; formula.js wants rows. */
const ARRAY_AT: Record<string, At> = {
  HSTACK: "all", VSTACK: "all", TRANSPOSE: [0], MMULT: [0, 1], SORT: [0], TAKE: [0], DROP: [0], EXPAND: [0],
  CHOOSECOLS: [0], CHOOSEROWS: [0], SUMPRODUCT: "all",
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
  SORT: [1, 2], BITLSHIFT: [1], BITRSHIFT: [1],
  "T.DIST": [1], "T.DIST.2T": [1], "T.DIST.RT": [1], TDIST: [1, 2], "T.INV": [1], "T.INV.2T": [1], TINV: [1],
  "F.DIST": [1, 2], "F.DIST.RT": [1, 2], FDIST: [1, 2], "F.INV": [1, 2], "F.INV.RT": [1, 2], FINV: [1, 2],
  "CHISQ.INV": [1], "CHISQ.INV.RT": [1], CHIINV: [1], "CHISQ.DIST.RT": [1], CHIDIST: [1],
  "CONFIDENCE.T": [2], "CONFIDENCE.NORM": [2], CONFIDENCE: [2], DB: [3, 4], DDB: [], SYD: [], "T.TEST": [2, 3], TTEST: [2, 3],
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
  // Newer names formula.js doesn't have.
  "FORECAST.LINEAR": { as: "FORECAST" }, PERCENTRANK: { as: "PERCENTRANK.INC" }, "ERFC.PRECISE": { as: "ERFC" },
};
/** How many arguments those last ones take: IronCalc's table (library-arity.ts) is of formula.js's functions. */
const LEGACY_ARITY: Record<string, readonly [number, number]> = {
  STDEV: [1, 255], VAR: [1, 255], RANK: [2, 3], CONFIDENCE: [3, 3], WEIBULL: [4, 4], "FORECAST.LINEAR": [3, 3], PERCENTRANK: [2, 3], "ERFC.PRECISE": [1, 1],
};

const UPPER_RESULT = new Set(["DEC2HEX", "BIN2HEX", "OCT2HEX", "BASE"]);

/** A value as formula.js takes it: ranges as rows of cells, errors as its own. */
function toFj(v: Value): unknown {
  if (isArray(v)) return v.rows.map((r) => r.map(toFjScalar));
  if (isEntity(v)) return ERRORS.value;
  if (isLambda(v)) return toFjScalar(scalar(v));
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
  if (isLambda(v)) return scalar(v) as FError;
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
/** Functions whose left-out arguments take their defaults (SORT(r,, -1) sorts by the first column), not blanks. */
const LEFT_OUT_IS_DEFAULT = new Set(["SORT", "TAKE", "DROP", "EXPAND", "CEILING.MATH", "FLOOR.MATH", "CEILING.PRECISE", "FLOOR.PRECISE", "ISO.CEILING"]);

/** Functions that read a range whole wherever it goes. */
const RANGES_ANYWHERE = new Set(["CONCAT", "TEXTJOIN", "COUNTA", "COUNTBLANK", "AGGREGATE", "XOR"]);
/** Functions that join text, and give the first error among their arguments instead. */
const JOINS = new Set(["CONCAT", "TEXTJOIN"]);
/** Other places a range is read whole (as well as ARRAY_AT, NUMBER_LISTS and PAIRED). */
const RANGE_AT: Record<string, At> = {
  HLOOKUP: [1], GROWTH: [0, 1, 2], TREND: [0, 1, 2], PROB: [0, 1], "T.TEST": [0, 1], TTEST: [0, 1],
};
for (const d of ["DAVERAGE", "DCOUNT", "DCOUNTA", "DGET", "DMAX", "DMIN", "DPRODUCT", "DSTDEV", "DSTDEVP", "DSUM", "DVAR", "DVARP"]) RANGE_AT[d] = [0, 2];

/**
 * Inputs Excel rejects, as its documentation gives them, where formula.js computes something
 * anyway: NORM.INV of a probability of 3, BETA.DIST outside [A, B], a negative BITAND. Each
 * gets the converted arguments (numbers, or NaN for anything else, so a test on them passes)
 * and the arguments as formula.js would get them, and is true for a rejected input.
 */
type Reject = (n: number[], call: unknown[]) => boolean | ErrorCode; // true, or the error to give
const p01 = (p: number) => p <= 0 || p >= 1; // a probability strictly between 0 and 1
const notWhole = (x: number) => !Number.isNaN(x) && (!Number.isInteger(x) || x < 0 || x >= 2 ** 48); // BIT*'s numbers
const flat = (x: unknown): number[] => (Array.isArray(x) ? x.flat(Infinity).filter((v): v is number => typeof v === "number") : typeof x === "number" ? [x] : []);
const all = (call: unknown[]) => call.flatMap(flat);
const or = (n: number | undefined, d: number) => (n === undefined || Number.isNaN(n) ? d : n); // left out: the default
const inRange = (xs: number[], x: number) => xs.length > 0 && (x < Math.min(...xs) || x > Math.max(...xs));
const REJECT: Record<string, { bad: Reject; code?: ErrorCode }> = {};
const reject = (names: string[], bad: Reject, code?: ErrorCode) => {
  for (const n of names) REJECT[n] = code ? { bad, code } : { bad };
};
reject(["NORM.INV", "NORMINV", "LOGNORM.INV", "LOGINV"], ([p, , sd]) => p01(p!) || sd! <= 0);
reject(["NORM.S.INV", "NORMSINV"], ([p]) => p01(p!));
reject(["NORM.DIST", "NORMDIST", "STANDARDIZE"], ([, , sd]) => sd! <= 0);
reject(["LOGNORM.DIST", "LOGNORMDIST"], ([x, , sd]) => x! <= 0 || sd! <= 0);
reject(["EXPON.DIST", "EXPONDIST"], ([x, l]) => x! < 0 || l! <= 0);
reject(["WEIBULL.DIST", "WEIBULL", "GAMMA.DIST", "GAMMADIST"], ([x, a, b]) => x! < 0 || a! <= 0 || b! <= 0);
reject(["GAMMA.INV", "GAMMAINV"], ([p, a, b]) => p! < 0 || p! >= 1 || a! <= 0 || b! <= 0);
reject(["CONFIDENCE.NORM", "CONFIDENCE", "CONFIDENCE.T"], ([alpha, sd, n]) => p01(alpha!) || sd! <= 0 || Math.trunc(n!) < 1);
reject(["BINOM.DIST", "BINOMDIST"], ([s, n, p]) => Math.trunc(s!) < 0 || Math.trunc(s!) > Math.trunc(n!) || p! < 0 || p! > 1);
reject(["BINOM.INV", "CRITBINOM"], ([n, p, alpha]) => Math.trunc(n!) < 0 || p! < 0 || p! > 1 || alpha! < 0 || alpha! > 1);
reject(["BETA.DIST"], ([x, a, b, , lo, hi]) => a! <= 0 || b! <= 0 || x! < or(lo!, 0) || x! > or(hi!, 1) || or(lo!, 0) >= or(hi!, 1));
reject(["BETADIST"], ([x, a, b, lo, hi]) => a! <= 0 || b! <= 0 || x! < or(lo!, 0) || x! > or(hi!, 1) || or(lo!, 0) >= or(hi!, 1));
reject(["BETA.INV", "BETAINV"], ([p, a, b, lo, hi]) => p! <= 0 || p! > 1 || a! <= 0 || b! <= 0 || or(lo!, 0) >= or(hi!, 1));
reject(["PERMUTATIONA"], ([n, k]) => Math.trunc(n!) < 0 || Math.trunc(k!) < 0);
reject(["FACTDOUBLE"], ([n]) => n! < -1);
reject(["GCD", "LCM"], (_, call) => all(call).some((x) => x < 0));
reject(["HARMEAN", "GEOMEAN"], (_, call) => all(call).some((x) => x <= 0));
reject(["BITAND", "BITOR", "BITXOR"], ([a, b]) => notWhole(a!) || notWhole(b!));
reject(["BITLSHIFT", "BITRSHIFT"], ([a, s]) => notWhole(a!) || Math.abs(s!) > 53);
reject(["CHAR"], ([n]) => Math.trunc(n!) < 1 || Math.trunc(n!) > 255, "#VALUE!");
reject(["UNICHAR"], ([n]) => Math.trunc(n!) < 1 || Math.trunc(n!) > 0x10ffff, "#VALUE!");
reject(["ROMAN"], ([n, form]) => n! < 0 || n! > 3999 || Math.trunc(form!) < 0 || Math.trunc(form!) > 4, "#VALUE!");
reject(["REPT"], ([, n], [t]) => n! < 0 || String(t ?? "").length * Math.trunc(n!) > 32767, "#VALUE!"); // a cell holds 32,767 characters
// Arrays as big as a million cells (as SEQUENCE and MAKEARRAY): MUNIT(45000) would be two billion.
// Text that isn't a number where one goes (numeric text is a number by now): #VALUE!.
REJECT.MUNIT = { bad: (n, [x]) => (typeof x === "string" ? "#VALUE!" : Math.trunc(n[0]!) ** 2 > 1e6) };
reject(["FIND", "SEARCH"], (_, [, , start]) => typeof start === "string", "#VALUE!");
reject(["EXPAND"], ([, r, c], [a]) => {
  const h = Array.isArray(a) ? a.length : 1;
  const w = Array.isArray(a) && Array.isArray(a[0]) ? (a[0] as unknown[]).length : 1;
  // Excel: smaller than the array is #VALUE! (formula.js would loop forever on a negative count).
  if (or(r, h) < h || or(c, w) < w) return "#VALUE!";
  return or(r, h) * or(c, w) > 1e6;
});
reject(["REPLACE"], ([, start, n]) => Math.trunc(start!) < 1 || n! < 0, "#VALUE!");
reject(["BASE"], ([n, radix, len]) => n! < 0 || n! >= 2 ** 53 || radix! < 2 || radix! > 36 || len! < 0 || len! > 255);
reject(["DECIMAL"], ([, radix], [text]) => {
  if (radix! < 2 || radix! > 36) return true;
  const r = Math.trunc(radix!);
  return typeof text === "string" && [...text.trim().toUpperCase()].some((c) => !(parseInt(c, 36) < r));
});
reject(["PPMT", "IPMT"], ([, per, nper]) => per! < 1 || per! > nper!);
reject(["CUMIPMT", "CUMPRINC"], ([rate, nper, pv, start, end, type]) =>
  rate! <= 0 || nper! <= 0 || pv! <= 0 || start! < 1 || end! < start! || end! > nper! || (type !== 0 && type !== 1 && !Number.isNaN(type!)));
reject(["RRI"], ([n]) => n! <= 0);
reject(["PROB"], (_, call) => {
  const ps = flat(call[1]);
  return ps.some((p) => p < 0 || p > 1) || Math.abs(ps.reduce((s, p) => s + p, 0) - 1) > 1e-9;
});
reject(["MODE.MULT"], (_, call) => {
  const xs = all(call);
  return new Set(xs).size === xs.length; // nothing comes twice
}, "#N/A");
reject(["PERCENTRANK.INC", "PERCENTRANK.EXC", "PERCENTRANK"], ([, x], call) => inRange(flat(call[0]), x!), "#N/A");
reject(["BESSELJ", "BESSELI"], ([, n]) => n! < 0);
reject(["GAMMALN", "GAMMALN.PRECISE"], ([x]) => x! <= 0);
// The base conversions: places from 1 to 10.
reject(["BIN2HEX", "BIN2OCT", "DEC2BIN", "DEC2HEX", "DEC2OCT", "HEX2BIN", "HEX2OCT", "OCT2BIN", "OCT2HEX"], ([, places]) => Math.trunc(places!) < 1 || places! > 10);
reject(["T.TEST", "TTEST"], ([, , tails, type]) => (tails !== 1 && tails !== 2 && !Number.isNaN(tails!)) || (type !== 1 && type !== 2 && type !== 3 && !Number.isNaN(type!)));
// A database function's field: a column number within the database, or a heading in its first row.
reject(["DAVERAGE", "DCOUNT", "DCOUNTA", "DGET", "DMAX", "DMIN", "DPRODUCT", "DSTDEV", "DSTDEVP", "DSUM", "DVAR", "DVARP"], ([, field], [db, f]) => {
  const head = Array.isArray(db) && Array.isArray(db[0]) ? (db[0] as unknown[]) : null;
  if (!head) return false;
  if (!Number.isNaN(field!)) return Math.trunc(field!) < 1 || Math.trunc(field!) > head.length;
  return typeof f === "string" && !head.some((h) => typeof h === "string" && h.toLowerCase() === f.toLowerCase());
}, "#VALUE!");
/** How many values a variance or deviation needs: two for a sample, one for a population. */
const SPREAD: Record<string, number> = {
  VAR: 2, "VAR.S": 2, STDEV: 2, "STDEV.S": 2, VARA: 2, STDEVA: 2, VARP: 1, "VAR.P": 1, STDEVP: 1, "STDEV.P": 1, VARPA: 1, STDEVPA: 1,
};
for (const [n, k] of Object.entries(SPREAD)) reject([n], (_, call) => all(call).length < k, "#DIV/0!");
reject(["ISEVEN", "ISODD"], (_, [x]) => typeof x === "string" && (x.trim() === "" || !Number.isFinite(Number(x))), "#VALUE!");
reject(["RANK", "RANK.EQ", "RANK.AVG"], ([x], call) => !Number.isNaN(x!) && !flat(call[1]).includes(x!), "#N/A");
// VALUE takes numbers, dates, times and percentages written as text, as toNumber reads them; formula.js reads ">2" as 2.
reject(["VALUE"], (_, [t]) => typeof t === "boolean" || typeof t === "string" && isErr(toNumber(t)) && !/^\s*[-+]?[$€£]?\s*(?=[\d.,]*\d)[\d.,]+\s*%?\s*$/.test(t), "#VALUE!");
reject(["BESSELK", "BESSELY"], ([x, n]) => x! <= 0 || n! < 0);

/** Ranges and criteria in turn: COUNTIFS(range, criterion, ...), SUMIFS(values, range, criterion, ...). */
const IFS = new Set(["COUNTIFS", "SUMIFS", "AVERAGEIFS", "MAXIFS", "MINIFS"]);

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
const scalarOf = (v: Value): Scalar => (isArray(v) ? (v.rows[0]?.[0] ?? null) : scalar(v));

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
  if (isLambda(v)) return scalar(v) as FError;
  if (isErr(v)) return v;
  if (e.k === "omit") return [0]; // left out between commas: 0, counted (STDEV(1,,3))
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
    // A range where one value goes gives the cell in the formula's row or column (values.ts).
    if (!RANGES_ANYWHERE.has(name) && !A_LISTS.has(name)) {
      const arrays = ARRAY_AT[name];
      const listed = lists === true ? null : lists;
      for (let i = 0; i < vals.length; i++) {
        const v = vals[i]!;
        if (!isArray(v) || !v.single || has(arrays, i) || has(RANGE_AT[name], i) || lists === true || listed?.includes(i) || paired?.includes(i)) continue;
        if (IFS.has(name) && (name === "COUNTIFS" ? i % 2 === 0 : i === 0 || i % 2 === 1)) continue; // the ranges, not the criteria
        vals[i] = v.single();
      }
    }
    // A database function's database and criteria are ranges (or arrays): DSUM(">2", 2, ">2") is #VALUE!.
    if (/^D[A-Z]+$/.test(name) && RANGE_AT[name])
      for (const i of [0, 2]) {
        const a = args[i];
        if (a && a.k !== "ref" && a.k !== "range" && !isArray(vals[i]!)) return new FError("#VALUE!", "Expected a range");
      }
    // The ranges of COUNTIFS and the like must be ranges (or arrays), as Excel won't take COUNTIFS(3, 1).
    if (IFS.has(name))
      for (let i = 0; i < args.length; i++) {
        const range = name === "COUNTIFS" ? i % 2 === 0 : i === 0 || i % 2 === 1;
        const a = args[i]!;
        if (range && a.k !== "ref" && a.k !== "range" && !isArray(vals[i]!)) return new FError("#VALUE!", "Expected a range");
      }
    // Our own errors that formula.js has no word for (#CYCLE!, #REACH!) go straight through.
    for (const v of vals) {
      const s = isArray(v) ? null : v;
      if (isErr(s) && !TO_FJ.has(s.code)) return s;
    }
    // CONCAT and TEXTJOIN give the first error they're given, in an array or not, as Excel
    // does: formula.js writes it into the text ("Error: #CALC!"), which IFERROR can't catch.
    if (JOINS.has(name))
      for (const v of vals) {
        const e = isArray(v) ? v.rows.flat().find(isErr) : isErr(v) ? v : undefined;
        if (e) return e;
      }
    if (A_LISTS.has(name)) {
      const xs: number[] = [];
      for (let i = 0; i < args.length; i++) {
        const bad = aList(args[i]!, vals[i]!, xs);
        if (bad) return bad;
      }
      if (xs.length === 0 && (name === "MAXA" || name === "MINA")) return 0;
      if (xs.length < (SPREAD[name] ?? 0)) return err("#DIV/0!");
      return wrap(() => f(xs));
    }
    // A blank cell is 0 to a function that wants a number, "" to one that wants text (TEXT_AT, below).
    const call: unknown[] = vals.map((v) => (v === null ? 0 : toFj(v)));
    const text = TEXT_AT[name];
    const array = ARRAY_AT[name];
    const int = INT_AT[name];
    const bool = BOOL_AT[name];
    const type = TYPE_AT[name];
    for (let i = 0; i < vals.length; i++) {
      const v = vals[i] === null ? null : call[i];
      if (has(text, i) && v === null) call[i] = "";
      if (has(text, i) && (typeof v === "number" || typeof v === "boolean")) call[i] = typeof v === "number" ? formatNumber(v) : v ? "TRUE" : "FALSE";
      if (has(int, i) && (typeof v === "number" || (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)))))
        call[i] = Math.trunc(Number(v)); // numeric text too: REPT("ab", "2.5")
      if (has(array, i) && !Array.isArray(call[i])) call[i] = [[call[i]]];
      if (has(bool, i) && typeof v === "number") call[i] = v !== 0;
      if (has(bool, i) && typeof v === "string") {
        const t = v.trim().toUpperCase();
        if (t !== "TRUE" && t !== "FALSE") return new FError("#VALUE!", "Expected TRUE or FALSE");
        call[i] = t === "TRUE";
      }
      // TRUE/FALSE typed where a number goes is 1 or 0, as Excel's own functions read it (GAMMALN.PRECISE(TRUE)).
      if (typeof v === "boolean" && !has(bool, i) && !has(text, i) && !KEEPS_TEXT.has(name) && !/^IS/.test(name) && name !== "VALUE" && !lists && !has(array, i)) call[i] = Number(v);
      // A whole number from TRUE/FALSE is 1 or 0 (TAKE(r, TRUE)); from text that isn't a number, there's none.
      if (has(int, i) && typeof v === "boolean") call[i] = Number(v);
      if (has(int, i) && typeof v === "string" && (v.trim() === "" || !Number.isFinite(Number(v))) && !has(text, i)) return err("#VALUE!");
      if (i === type && (typeof v === "number" || typeof v === "boolean")) call[i] = Number(v) !== 0 ? 1 : 0;
    }
    if (/^(BIN|OCT|HEX)2/.test(name) && vals[0] === null) call[0] = "0"; // BIN2DEC(blank) is 0
    // Numeric text where a number goes reads as the number, as in Excel: GAMMALN("1.5").
    if (!KEEPS_TEXT.has(name))
      for (let i = 0; i < vals.length; i++) {
        const v = call[i];
        if (!has(text, i) && typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) call[i] = Number(v);
      }
    // A left-out argument: blank, as above, except where Excel gives the function's default.
    if (LEFT_OUT_IS_DEFAULT.has(name)) args.forEach((a, i) => a.k === "omit" && i > 0 && (call[i] = undefined)); // all but the array or value: TAKE(A2:C4,,2)
    if (extra) call.push(...extra);
    if (lists) {
      const at = lists === true ? vals.map((_, i) => i) : lists;
      for (const i of at) {
        if (i >= vals.length) continue;
        let ns = numberList(args[i]!, vals[i]!);
        // NPV ignores typed-in text that isn't a number, as its documentation says; the rest refuse it.
        if (name === "NPV" && isErr(ns) && typeof vals[i] === "string") ns = [];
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
    const rejected = REJECT[name];
    const no = rejected?.bad(call.map((v) => (typeof v === "number" ? v : typeof v === "boolean" ? Number(v) : NaN)), call);
    if (no) return err(typeof no === "string" ? no : (rejected!.code ?? "#NUM!"));
    try {
      const r = fromFj(f(...call));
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

/** Functions that look at text as text, so numeric text stays text for them. */
const KEEPS_TEXT = new Set(["T", "N", "ISNONTEXT", "ISLOGICAL", "ISERR", "ISNA", "ISEVEN", "ISODD", "EXACT", "TEXTJOIN", "CONCATENATE"]);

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

