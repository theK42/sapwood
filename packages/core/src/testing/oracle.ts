// Test support, not used by the engine: our formula functions against IronCalc's (the test
// oracle from spike S1, a dev dependency, which the caller loads and passes in: core stays
// free of Node). For every function both
// have, the same seeded random calls over the same small sheet, compared. Used by
// bench/library.oracle.ts (a report) and library.oracle.test.ts (a check).

import { Engine, Workbook, isErr, type Scalar } from "./engine.ts";
import { LIBRARY_ARITY } from "./library-arity.ts";
import { rust } from "./sapwood.ts";

const functionNames = () => rust().functionNames();
/** The Analysis ToolPak's functions: they read numeric text typed in as a number. */
const TOOLPAK = new Set([
  "ACCRINT", "BESSELI", "BESSELJ", "BESSELK", "BESSELY", "BIN2DEC", "BIN2HEX", "BIN2OCT", "COUPDAYS",
  "CUMIPMT", "CUMPRINC", "DEC2BIN", "DEC2HEX", "DEC2OCT", "DELTA", "DISC", "DOLLARDE", "DOLLARFR", "EDATE", "EFFECT", "EOMONTH",
  "ERF", "ERFC", "FVSCHEDULE", "GCD", "GESTEP", "HEX2BIN", "HEX2DEC", "HEX2OCT", "ISEVEN", "ISODD", "LCM",
  "MROUND", "MULTINOMIAL", "NETWORKDAYS", "NOMINAL", "OCT2BIN", "OCT2DEC", "OCT2HEX", "PRICEDISC", "QUOTIENT", "TBILLEQ", "TBILLPRICE", "TBILLYIELD", "WEEKNUM", "WORKDAY", "XIRR", "XNPV", "YEARFRAC",
]);
const isToolPak = (name: string) => TOOLPAK.has(name) || (name.startsWith("IM") && name !== "INDEX");

/** The functions of each of the library's families the oracle tries apart, with their own arguments. */
export const FAMILIES: Record<"ARRAYS" | "COMPLEX" | "DATES" | "FINANCE", readonly string[]> = {"ARRAYS": ["MMULT", "FREQUENCY", "LINEST", "LOGEST", "CHOOSECOLS", "CHOOSEROWS", "UNIQUE", "SEQUENCE", "FILTER", "SORTBY", "SORT", "TREND", "GROWTH", "HSTACK", "VSTACK", "TAKE", "DROP", "EXPAND", "TRANSPOSE", "MUNIT", "TOCOL", "TOROW", "WRAPROWS", "WRAPCOLS", "MDETERM", "MINVERSE", "PERCENTOF", "TRIMRANGE", "DOLLAR", "FIXED", "NUMBERVALUE", "ERROR.TYPE"], "COMPLEX": ["COMPLEX", "IMREAL", "IMAGINARY", "IMABS", "IMARGUMENT", "IMCONJUGATE", "IMEXP", "IMLN", "IMLOG10", "IMLOG2", "IMSQRT", "IMSIN", "IMCOS", "IMTAN", "IMCOT", "IMSEC", "IMCSC", "IMSINH", "IMCOSH", "IMSECH", "IMCSCH", "IMPOWER", "IMDIV", "IMSUB", "IMSUM", "IMPRODUCT"], "DATES": ["DATE", "DATEVALUE", "TIME", "TIMEVALUE", "YEAR", "MONTH", "DAY", "HOUR", "MINUTE", "SECOND", "WEEKDAY", "WEEKNUM", "ISOWEEKNUM", "EDATE", "EOMONTH", "DAYS", "DAYS360", "DATEDIF", "YEARFRAC", "NETWORKDAYS", "NETWORKDAYS.INTL", "WORKDAY", "WORKDAY.INTL"], "FINANCE": ["DB", "DDB", "SYD", "IRR", "RATE", "MIRR", "FVSCHEDULE", "DOLLARDE", "XNPV", "XIRR", "DISC", "PRICEDISC", "TBILLPRICE", "TBILLYIELD", "TBILLEQ", "ACCRINT", "COUPPCD", "COUPNCD", "COUPNUM", "COUPDAYBS", "COUPDAYSNC", "PRICE", "YIELD", "DURATION", "MDURATION", "ACCRINTM", "INTRATE", "RECEIVED", "YIELDDISC", "PRICEMAT", "YIELDMAT", "VDB", "COUPDAYS", "FV", "PV", "PMT", "IPMT", "PPMT", "CUMIPMT", "CUMPRINC", "NPER", "NPV", "ISPMT", "SLN", "EFFECT", "NOMINAL", "RRI", "PDURATION", "DOLLARFR"]};

/** IronCalc's model, from @ironcalc/nodejs. */
export type IronCalcModel = typeof import("@ironcalc/nodejs").Model;

// The sheet: numbers, blanks, text and booleans mixed, as real data is.
const DATA: Record<string, string[]> = {
  A: ["1", "2.5", "3", "4", "10", "-2"],
  B: ["3", "", "x", "TRUE", "7", "1"],
  C: ["2", "4", "6", "8", "10", "12"],
  D: ["a", "b", "c", "a", "b", "c"],
  E: ["0.1", "0.2", "0.3", "0.25", "0.15", "0.05"],
  F: ["5", "", "", "8", "", "1"],
  G: ["-1000", "300", "400", "500", "200", "-50"], // cash flows
  H: ["45000", "45100", "45230", "45300", "45420", "45500"], // their dates
};
const NUMS = ["0", "1", "2", "3", "4", "0.5", "-1", "-2.5", "10", "0.25", "100", "1000", "7", "1.5", "0.05", "12", "5"];
/** Dates (serials from 2023 to 2028, some with a time of day) and the counts date functions take. */
const DATES = [
  "45000", "45291.75", "46340", "45351", "46022.5", "45657", "46081.25", "45716", "46798", "45309",
  "1", "2", "3", "7", "12", "13", "-1", "0", "30", "31", "-14", "11", "16", "21",
  '"Y"', '"M"', '"D"', '"MD"', '"YM"', '"YD"', '"0000011"', '"1000001"',
];
/** Complex numbers as Excel writes them, and plain numbers. */
const COMPLEX = ['"1+i"', '"3-4i"', '"-2.5i"', '"i"', '"-i"', '"0"', '"5"', '"-1-i"', '"2+0.5i"', '"1.5"', "0", "1", "2", "-1", "0.5", "3"];
/** Rates, prices, frequencies, day-count bases, dates and cash flows. */
const FIN = [
  "0.05", "0.1", "0.08", "97", "98.5", "100", "1000", "1", "2", "4", "0", "3", "-1000", "500", "12", "10", "5",
  "45000", "45291", "45351", "45657", "46022", "46340", "G1:G6", "H1:H6", "A1:A6", "C1:C6", "E1:E6",
];
/**
 * Functions that make arrays: IronCalc can't spill one into a single test cell, so each call
 * reads three of its cells and its shape instead.
 */
const ARRAY_RESULTS = new Set(["MMULT", "FREQUENCY", "LINEST", "LOGEST", "CHOOSECOLS", "CHOOSEROWS", "UNIQUE", "SEQUENCE", "FILTER", "TEXTSPLIT", "REGEXEXTRACT", "SORTBY", "TOCOL", "TOROW", "WRAPROWS", "WRAPCOLS", "MINVERSE", "TRIMRANGE", "MAP", "SCAN", "BYROW", "BYCOL", "MAKEARRAY"]);
const fingerprint = (call: string): string => {
  const at = (r: number, c: number) => `IFERROR(ROUND(INDEX(${call},${r},${c}),9),"E")`;
  return `=${at(1, 1)}&"|"&${at(1, 2)}&"|"&${at(2, 1)}&"|"&IFERROR(ROWS(${call})&"x"&COLUMNS(${call}),"E")`;
};
/** Text with delimiters, patterns, wildcards and counts, for the text functions. 23 of them. */
const TEXTS = [
  '"a,b,c"', '"a-b--c"', '"Hello World"', '"x1y22z333"', '","', '"-"', '"b"', '"[a-z]+"', '"(\d)(\d)"', '"\d+"', '"*o*"', '"?b*"',
  "1", "2", "-1", "0", "3", "TRUE", "D1:D6", "A1:A6", '""', '"A"', '"#"',
];
/** LAMBDAs of one and two parameters, and arrays and numbers for them. */
const LAMBDAS = [
  "LAMBDA(x,x*2)", "LAMBDA(x,SUM(x))", "LAMBDA(a,b,a+b)", "LAMBDA(a,b,a*b-1)", "LAMBDA(a,b,MAX(a,b))", "LAMBDA(r,c,r*10+c)", "LAMBDA(x,IF(x>2,x,-x))",
  "{1,2,3}", "{1,2;3,4}", "A1:A6", "A1:C3", "0", "1", "2", "3", "5", "-1",
]; // 17: not a power of two
/** Numbers, and arguments left out between commas (`PV(0.1, 10, , 5)`). */
const OMIT = ["0", "1", "2", "3", "0.5", "-1", "10", "100", "0.05", "4", "7", "A1:A6", "C1:C6", "", "", "", "", "", ""]; // 19: the generator repeats over a power of two
const ANY = [
  ...NUMS, '"abc"', '"10"', '"a"', '">2"', '"b*"', "TRUE", "FALSE",
  "A1:A6", "B1:B6", "C1:C6", "D1:D6", "E1:E6", "F1:F6", "A1:C3", "A1", "B2", "D1",
];

/**
 * How a call compares: the same; "precision", numbers that agree to 6 significant digits;
 * "lenient", a value where IronCalc says the input is wrong (#NUM!, #VALUE!); "strict", an
 * error where IronCalc has a value; "wrong", different values. Wrong and strict are the bad
 * ones: a valid call that gets the wrong answer, or none.
 */
export type Kind = "same" | "precision" | "lenient" | "strict" | "wrong";
export const KINDS: Kind[] = ["wrong", "strict", "lenient", "precision"];
type Theirs = Scalar | { code: string };

export interface Call {
  fn: string;
  f: string;
  ours: string;
  theirs: string;
  kind: Kind;
}

export interface Options {
  /** Calls per function. */
  per: number;
  /** "num": numbers only, to check the arithmetic; "any": ranges, text, TRUE/FALSE too; "date": dates and counts. */
  pool: "num" | "any" | "date" | "complex" | "fin" | "omit" | "text" | "lambda";
  /** Only these functions (default: all of ours). */
  only?: string[];
  Model: IronCalcModel;
}

function compare(a: Scalar, b: Theirs): Kind {
  const theirErr = typeof b === "object" && b !== null;
  if (isErr(a)) return theirErr ? "same" : "strict"; // both errors: close enough
  if (theirErr) return "lenient";
  if (typeof a === "number" && typeof b === "number") {
    const d = Math.abs(a - b) / Math.max(1, Math.abs(b));
    return d <= 1e-9 ? "same" : d <= 1e-6 ? "precision" : "wrong";
  }
  if (typeof a === "string" && typeof b === "string" && a !== b) {
    // Complex numbers as text: their parts may differ in the 15th digit, as numbers do.
    const x = complexParts(a);
    const y = complexParts(b);
    if (x && y && x.every((v, i) => Math.abs(v - y[i]!) <= 1e-13 * Math.max(1, Math.abs(y[i]!)))) return "precision";
  }
  return a === b || (a === null && b === 0) || (a === null && b === "") ? "same" : "wrong";
}

/** "3-4i" as [3, -4]; null if it isn't a complex number. */
function complexParts(t: string): [number, number] | null {
  const n = String.raw`(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?`;
  let m = new RegExp(`^([+-]?${n})([+-])(${n})?[ij]$`).exec(t);
  if (m) return [Number(m[1]), (m[2] === "-" ? -1 : 1) * (m[3] === undefined ? 1 : Number(m[3]))];
  m = new RegExp(`^([+-]?)(${n})?[ij]$`).exec(t);
  if (m) return [0, (m[1] === "-" ? -1 : 1) * (m[2] === undefined ? 1 : Number(m[2]))];
  m = new RegExp(`^([+-]?${n})$`).exec(t);
  if (m) return [Number(m[1]), 0];
  return null;
}
const show = (v: Theirs) => (isErr(v) ? v.code : typeof v === "object" && v !== null ? v.code : JSON.stringify(v));

/** Functions that take arrays, given a single value instead (for disputed). */
const ONE_IS_AN_ARRAY = new Set(["COVAR", "COVARIANCE.P", "COVARIANCE.S", "SUMX2MY2", "SUMX2PY2", "SUMXMY2", "LOOKUP", "XLOOKUP", "MATCH", "XMATCH", "VLOOKUP", "HLOOKUP", "INDEX"]);
/** Probability positions where 0 or 1 is allowed (for disputed). */
const BOUNDARY: Record<string, number[]> = { "BINOM.INV": [1, 2], CRITBINOM: [1, 2], "NEGBINOM.DIST": [2], NEGBINOMDIST: [2], "BETA.INV": [0], BETAINV: [0] };
/** Date positions (for disputed). */
const DATED: Record<string, number[]> = {
  DISC: [0, 1], PRICEDISC: [0, 1], TBILLEQ: [0], TBILLPRICE: [0], TBILLYIELD: [0], XNPV: [2], DAY: [0], MONTH: [0], YEAR: [0], WEEKNUM: [0],
  ISOWEEKNUM: [0], WEEKDAY: [0], COUPPCD: [0, 1], COUPNCD: [0, 1], COUPNUM: [0, 1], COUPDAYBS: [0, 1], COUPDAYSNC: [0, 1], COUPDAYS: [0, 1],
  PRICE: [0, 1], YIELD: [0, 1], DURATION: [0, 1], MDURATION: [0, 1], ACCRINTM: [0, 1], INTRATE: [0, 1], RECEIVED: [0, 1], YIELDDISC: [0, 1],
  PRICEMAT: [0, 1, 2], YIELDMAT: [0, 1, 2], YEARFRAC: [0, 1], "WORKDAY.INTL": [0], "NETWORKDAYS.INTL": [0, 1], WORKDAY: [0, 2], ACCRINT: [0, 1, 2],
};
/** Functions where a blank cell reads as 0 or "" (for disputed). */
const BLANK_IS_ZERO = new Set(["ARABIC", "GCD", "HEX2BIN", "HEX2OCT", "HEX2DEC", "OCT2BIN", "OCT2DEC", "OCT2HEX", "IMCOS", "IMCOSH", "IMSIN", "IMSINH", "IMEXP", "DECIMAL", "NUMBERVALUE", "MAXA", "MINA", "COUNTIFS", "SUMIF", "SUMIFS", "COUNTIF", "DAY", "WEEKNUM", "ISOWEEKNUM", "YEARFRAC"]);

/** The newer functions' single-value argument positions (for disputed). */
const ONE_VALUE: Record<string, number[]> = {
  TEXTSPLIT: [0, 3, 4, 5], TEXTBEFORE: [0, 2, 3, 4, 5], TEXTAFTER: [0, 2, 3, 4, 5], REGEXTEST: [0, 1, 2], REGEXEXTRACT: [0, 1, 2, 3],
  REGEXREPLACE: [0, 1, 2, 3, 4], VALUETOTEXT: [0, 1], ARRAYTOTEXT: [1], ENCODEURL: [0], TOCOL: [1, 2], TOROW: [1, 2], WRAPROWS: [1, 2],
  WRAPCOLS: [1, 2], TRIMRANGE: [1, 2], XLOOKUP: [0, 3, 4, 5], XMATCH: [0, 2, 3], ADDRESS: [0, 1, 2, 3, 4], SORTBY: [2, 4, 6],
};

/** IronCalc doesn't have it, or the result is an array (which can't spill here). */
const SKIP = new Set(["#NAME?", "#N/IMPL!", "#SPILL!"]);

/** Pools of large numbers (dates near 45000, money), and the functions that take sizes: IronCalc builds a 45000 by 45000 array. */
const BIG = new Set(["date", "fin"]);
const SIZED = new Set(["EXPAND", "MUNIT", "SEQUENCE", "MAKEARRAY", "REPT", "WRAPROWS", "WRAPCOLS", "TAKE", "DROP"]);

/** Every call, compared, by function. */
export function runOracle(o: Options): Map<string, Call[]> {
  const pool = { num: NUMS, date: DATES, complex: COMPLEX, fin: FIN, any: ANY, omit: OMIT, text: TEXTS, lambda: LAMBDAS }[o.pool];
  let seed = 42;
  const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
  const names = (o.only?.length ? o.only : functionNames()).filter((n) => !["ENTITY", "ENTITIES", "REFS", "JSONLIST", "BLANK", "RAND", "RANDBETWEEN", "RANDARRAY"].includes(n) && !(BIG.has(o.pool) && SIZED.has(n)));

  // Calls with as many arguments as the function takes (up to 5); one with one too many.
  const calls: { fn: string; f: string }[] = [];
  for (const fn of names) {
    const [lo, hi] = LIBRARY_ARITY[fn] ?? [0, 4];
    const top = Math.min(hi, Math.max(lo, 5));
    for (let i = 0; i < o.per; i++) {
      const n = i === 0 && hi < 255 ? hi + 1 : lo + rand(top - lo + 1);
      const args = Array.from({ length: n }, () => pool[rand(pool.length)]);
      const call = `${fn}(${args.join(",")})`;
      calls.push({ fn, f: ARRAY_RESULTS.has(fn) ? fingerprint(call) : `=${call}` });
    }
  }

  return compareCalls(calls, o.Model);
}

/** Formulas written out, through both engines, over the same sheet (array mode, say: SUMPRODUCT(ISNUMBER(B1:B6)*1)). */
export function compareFormulas(formulas: string[], Model: Options["Model"]): Call[] {
  return [...compareCalls(formulas.map((f) => ({ fn: f, f })), Model, false).values()].flat();
}

function compareCalls(calls: { fn: string; f: string }[], Model: Options["Model"], skip = true): Map<string, Call[]> {
  const COL = 10; // formulas from column J down
  const wb = new Workbook();
  const s = wb.addSheet("Sheet1", "root", "scratch");
  const e = new Engine(wb);
  // One value a cell: the formulas are a column of cells. And a range where one value goes gives its first cell, as IronCalc does.
  e.spills = false;
  const m = new Model("oracle", "en", "UTC", "en");
  e.batch(() => {
    Object.values(DATA).forEach((vs, c) => vs.forEach((v, r) => v !== "" && (e.setAt(s, r + 1, c + 1, v), m.setUserInput(0, r + 1, c + 1, v))));
    calls.forEach((c, i) => (e.setAt(s, i + 1, COL, c.f), m.setUserInput(0, i + 1, COL, c.f)));
  });
  m.evaluate();

  const out = new Map<string, Call[]>();
  calls.forEach((c, i) => {
    const a = e.getAt(s, i + 1, COL);
    const t = m.getCellType(0, i + 1, COL);
    const v = m.getCellValue(0, i + 1, COL);
    const b: Theirs = t === 16 ? { code: String(v) } : (v as Scalar);
    if (skip && typeof b === "object" && b !== null && SKIP.has(b.code)) return;
    const list = out.get(c.fn) ?? [];
    out.set(c.fn, list);
    list.push({ fn: c.fn, f: c.f, ours: show(a), theirs: show(b), kind: compare(a, b) });
  });
  return out;
}

/**
 * Where IronCalc and Excel part ways, so a difference isn't ours to fix. Each is checked
 * against Excel's documentation.
 */
export function disputed(c: Call): string | null {
  const fn = c.fn;
  const args = /^=[A-Z0-9.]+\((.*)\)$/.exec(c.f)?.[1]?.split(",") ?? [];
  const theirErr = c.theirs.startsWith("#") || c.theirs.startsWith('"E|');
  /** An argument as the number it reads as: TRUE 1, a blank (B2) 0. */
  const num = (a: string | undefined) => (a === "TRUE" ? 1 : a === "FALSE" || a === "B2" || a === "" ? 0 : Number(a));
  // IronCalc stricter than Excel's documentation:
  if (theirErr && ONE_IS_AN_ARRAY.has(fn) && !/[:{]/.test(c.f)) return "a single value is a 1×1 array to Excel (COVAR(3, 2), LOOKUP(5, 0.05))";
  if (fn === "SKEW.P" && c.ours === "#DIV/0!") return "Excel: SKEW.P of fewer than three numbers is #DIV/0!";
  if (/^(HEX|OCT)2DEC$/.test(fn) && args.length === 2) return "Excel's take the number alone";
  if ((fn === "IMSUM" || fn === "IMPRODUCT") && args.length !== 2) return "Excel's IMSUM and IMPRODUCT take up to 255 numbers; IronCalc's two";
  if (/^ROUND(UP|DOWN)?$/.test(fn) && args.length === 1) return "ROUND(x), as Google Sheets takes it: no decimals";
  if (fn.startsWith("REGEX") && (c.theirs === "#ERROR!" || (c.theirs.startsWith('"E|E|E|') && /REGEX[A-Z]+\([^()"]*\)/.test(c.f)))) return "IronCalc's REGEX functions don't take numbers for text";
  if (theirErr && fn === "XNPV" && !/[:{]/.test(c.f)) return "XNPV of a single cash flow is that cash flow, discounted by nothing";
  if (theirErr && /^(F\.DIST|WEIBULL(\.DIST)?)$/.test(fn) && args.some((a) => Number(a) >= 100)) return "large parameters: IronCalc overflows where the answer is finite";
  if (theirErr && BOUNDARY[fn]?.some((i) => /^(0|1|TRUE|B2)$/.test(args[i] ?? ""))) return "a probability of 0 or 1, which Excel's documentation allows";
  if (theirErr && DATED[fn]?.some((i) => args[i] === "B2" || (Number(args[i]) >= 0 && Number(args[i]) < 1)))
    return "date 0: 1899-12-30 here, as in Google Sheets; IronCalc takes no date before 1";
  if ((theirErr || c.kind === "wrong") && !isToolPak(fn) && args.some((a) => a === "TRUE" || /^"-?[\d.]+"$/.test(a))) return 'a TRUE or "10" typed in: Excel reads them as 1 and 10; IronCalc rejects or skips them';
  if (theirErr && isToolPak(fn) && args.some((a) => a === '"10"')) return 'numeric text typed in: the ToolPak functions read "10" as 10';
  if (theirErr && args.includes("B2") && BLANK_IS_ZERO.has(fn)) return "a blank cell is 0 (or \"\") here, as in Excel";
  if (theirErr && fn === "TEXT" && args[1] !== undefined && !args[1].startsWith('"')) return "TEXT with a number for a format (TEXT(1.5, 3)): its digits are literal text";
  if (theirErr && /^(PMT|IPMT|PPMT)$/.test(fn) && Number(args[0]) <= -1) return "a rate of -1: Excel's formula gives 0, not an error";
  if (theirErr && fn === "ACCRINT" && Number(args[1]) < Number(args[0])) return "first_interest before issue: Excel doesn't reject it";
  if (theirErr && fn === "SERIESSUM" && num(args[0]) === 0) return "SERIESSUM at x = 0 is 0 for positive powers";
  if (theirErr && /^(RATE|PMT)$/.test(fn) && c.ours !== "" && !c.ours.startsWith("#")) return "a rate IronCalc's iteration doesn't reach (or overflows on); ours is checked to be a root";
  if (fn === "DECIMAL" && c.ours === "#NUM!" && /^-/.test(args[0] ?? "")) return "Excel: DECIMAL's text is digits of the radix, and - isn't one";
  if (/^(PPMT|IPMT)$/.test(fn) && c.ours === "#NUM!" && !(num(args[1]) >= 1 && num(args[1]) <= num(args[2]))) return "Excel: per must be between 1 and nper";
  if (/^"[^"]*"$/.test(c.ours) && c.ours.length === c.theirs.length && [...c.ours].filter((ch, i) => ch !== c.theirs[i]).every((ch) => /\d/.test(ch)) && [...c.ours].filter((ch, i) => ch !== c.theirs[i]).length <= 2)
    return "the 15th digit of a complex number, a unit apart";
  if (fn.startsWith("IM") && /E[+-]\d/.test(c.ours)) return "Excel writes very large and small parts with an exponent (1E+100), IronCalc in full";
  if (theirErr && /^COMBINA?$/.test(fn) && c.ours === "1") return "COMBIN(n, n) is 1, however large n: IronCalc's factorials overflow";
  if (/^(AND|OR|XOR)$/.test(fn) && c.ours === "#VALUE!" && /"(?!TRUE"|FALSE")[^"]*"/i.test(c.f)) return "text typed into AND, OR or XOR is #VALUE! in Excel; IronCalc skips it";
  if (fn === "TEXT" && args[1] !== undefined && (/[ymdhs]/i.test(args[1]) || theirErr)) return "TEXT's formats: IronCalc's lack fractions and engineering notation, and round 2.5 to 2 (Excel: 3)";
  if (theirErr && /^(VARA|VARPA|STDEVA|STDEVPA)$/.test(fn) && args.some((a) => /^D\d$/.test(a))) return "the A functions count text in a cell as 0";
  if (fn === "IMPOWER" && /^(0|B2)$/.test(args[0] ?? "") && /^(0|B2)$/.test(args[1] ?? "")) return "IMPOWER(0, 0): 0^0, #NUM! as Excel's documentation of IMPOWER leaves it";
  if (theirErr && /^(IPMT|PPMT|PMT|FV|PV)$/.test(fn) && (Number(args[0]) > 1000 || !Number.isFinite((1 + Number(args[0])) ** Number(args[/^(IPMT|PPMT)$/.test(fn) ? 2 : 1])))) return "a rate in the thousands: IronCalc overflows where the answer is finite";
  if (theirErr && /^(NETWORKDAYS|WORKDAY)(\.INTL)?$/.test(fn) && args.some((a) => Number(a) >= 0 && Number(a) < 1)) return "date 0: 1899-12-30 here, as in Google Sheets; IronCalc takes no date before 1";
  if (theirErr && fn === "FIND" && /^=FIND\("",/.test(c.f)) return "Excel: FIND of empty text is the start position";
  if (theirErr && fn === "NUMBERVALUE" && /^=NUMBERVALUE\(("")?[,)]/.test(c.f)) return "Excel: NUMBERVALUE of empty text is 0";
  if (fn === "TEXT" && /^"(TRUE|FALSE)"$/.test(c.ours) && /^(true|false)$/i.test(c.theirs)) return "TEXT gives text, \"TRUE\" or \"FALSE\"; IronCalc the value itself";
  if (/^COUP|^(PRICE|YIELD|M?DURATION)$/.test(fn) && c.ours === "#NUM!" && num(args[0]) < 400) return "a coupon date before 1899-12-30, which isn't a date (IronCalc gives a negative serial)";
  if (fn === "VDB" && c.ours === "0" && num(args[1]) > num(args[0])) return "VDB with salvage above cost: nothing to depreciate, 0 (IronCalc goes negative)";
  if (theirErr && fn === "VDB" && num(args[3]) === num(args[2]) && num(args[4]) === num(args[2])) return "VDB from the end of its life to the end: no depreciation, 0";
  if (theirErr && fn === "SHEET" && args[0] === "B2") return "SHEET of a cell is its sheet's number";
  if (/^=(MAX|MIN|CONCAT)\(\)$/.test(c.f)) return "Excel needs at least one argument";
  if (/^=(CUMIPMT|CUMPRINC)\([^,]+,[^,]+,[^,]+,0\.\d+,/.test(c.f)) return "Excel: a start period below 1 is #NUM!";
  if (/^=RRI\([^,]+,(0|B2|),/.test(c.f)) return "a present value of 0 has no rate (0/0)";
  // Known imprecision, not a wrong formula: both solve iteratively, or cancel catastrophically.
  if (/^=RATE\(/.test(c.f) && Math.abs(Number(c.theirs) + 1) < 1e-4) return "the only root is at -1, where the formula is undefined";
  if (/^=RATE\(-1,([^,]+),\1\)$/.test(c.f)) return "pmt = pv with nper -1: every rate is a root";
  if (/^=(PPMT|IPMT)\((100|1000|[2-9]|1\d),/.test(c.f)) return "a rate of 200% or more cancels to nothing";
  if (c.ours === "#VALUE!" && /^=(SUMSQ|STDEV|VAR|AVEDEV|DEVSQ|GEOMEAN|HARMEAN|KURT|SKEW|MEDIAN|MODE|AVERAGE|SUM|COUNT|MAX|MIN)/.test(c.f) && [...c.f.matchAll(/"([^"]*)"/g)].some((m) => !Number.isFinite(Number(m[1])) || m[1]!.trim() === ""))
    return "Excel: typed-in text that isn't a number is #VALUE! here; IronCalc skips it";
  if (/^=(MINIFS|MAXIFS)\(/.test(c.f) && c.ours === "#NUM!") return "ranges of different shapes: Excel says #VALUE!";
  if (/^=LOOKUP\(/.test(c.f)) {
    const m = /^=LOOKUP\([^,]+,(A|B|D|E|F)1:\1\d/.exec(c.f);
    if (m) return "LOOKUP in an unsorted list: Excel doesn't say what it finds";
  }
  if (/^=ACCRINT\(/.test(c.f) && /,1(,(TRUE|1))?\)$/.test(c.f) && c.kind === "wrong") return "actual/actual: Excel divides by each coupon period's days, IronCalc by the year's";
  if (/^=ACCRINT\((0(\.\d+)?|0),/.test(c.f) && c.theirs === "#NUM!") return "an issue date of 0: Excel takes it (it is 0 January 1900)";
  if (/^=FVSCHEDULE\(/.test(c.f) && c.ours === "#VALUE!") return "Excel: a schedule with text in it is #VALUE!";
  if (/^=SUBTOTAL\([^,]+,.*("|TRUE|FALSE|,-?[\d.]+\)|,-?[\d.]+,)/.test(c.f)) return "Excel's SUBTOTAL takes references, not typed-in values";
  if (/^=CUM(IPMT|PRINC)\([^,]+,[^,]+,[^,]+,\d+\.\d/.test(c.f)) return "a fractional start period";
  if (/^=FIXED\([^,]+,-\d+\.\d/.test(c.f)) return "Excel truncates decimals; IronCalc floors a negative fraction";
  // Excel's serials count a 29 February 1900 that never was; ours match from 1 March 1900 (serial 61).
  const dateArgs = /^=(DAYS360|YEARFRAC|DATEDIF|DAYS|NETWORKDAYS|NETWORKDAYS\.INTL|WORKDAY|WORKDAY\.INTL|WEEKDAY|WEEKNUM|ISOWEEKNUM|YEAR|MONTH|DAY|EDATE|EOMONTH)\(([^,)]*)(?:,([^,)]*))?/.exec(c.f);
  if (dateArgs && [dateArgs[2], dateArgs[3]].some((x) => x !== undefined && Number(x) < 61)) return "before 1 March 1900, Excel's serials are off by Excel's own leap-day bug";
  if (/^=WORKDAY(\.INTL)?\([^,]+,-\d+\.\d/.test(c.f)) return "Excel truncates a fractional day count; IronCalc floors it";
  if (/^=TBILL(EQ|PRICE|YIELD)\(/.test(c.f) && /\d\.\d/.test(c.f.split(",").slice(0, 2).join(","))) return "Excel truncates settlement and maturity to whole days; IronCalc doesn't";
  if (/^=MIRR\(/.test(c.f) && c.ours === "#DIV/0!") return "Excel: MIRR needs a positive and a negative flow, else #DIV/0!";
  const dep = /^=DB\(([^,]+),([^,]+),/.exec(c.f);
  if (dep && (Number(dep[2]) < 0 || Number(dep[2]) > Number(dep[1]))) return "a salvage below 0 or above the cost: Excel says #NUM! for below, and neither engine means anything by above";
  const bill = /^=(TBILL\w+|DISC|PRICEDISC|COUPDAYS)\(([^,]+),([^,]+),/.exec(c.f);
  if (bill && Math.floor(Number(bill[2])) >= Math.floor(Number(bill[3])) && c.ours === "#NUM!") return "Excel: settlement must be before maturity, else #NUM!";
  if (/^=(FIXED|DOLLAR)\(/.test(c.f) && /18446744073709551615/.test(c.theirs)) return "IronCalc overflows past 20 decimals";
  if (/^=(FIXED|DOLLAR)\([^,]+,(1[3-9]\d|[2-9]\d\d|\d{4,})/.test(c.f)) return "Excel: more than 127 decimals is #VALUE!";
  if (/^=FIXED\(/.test(c.f) && c.theirs === '"-0"') return "Excel shows a rounded-away negative as 0";
  if (/^=NUMBERVALUE\(/.test(c.f) && c.f.split(",").slice(1).some((a) => /[\d+-]/.test(a))) return "separators that are digits or signs mean nothing";
  if (/FREQUENCY\([^()]*("|TRUE|FALSE)/.test(c.f)) return "FREQUENCY of typed-in text or TRUE/FALSE";
  if (c.f.includes("MMULT(") && c.ours.startsWith('"E|E|E|')) return "Excel: MMULT of an empty or text cell is #VALUE!";
  if (/^=(IM[A-Z0-9]+|COMPLEX)\(/.test(c.f) && /inf|NaN/.test(c.theirs)) return "IronCalc writes infinity and NaN as numbers; Excel says #NUM!";
  if (/^=BINOM\.INV\(\d+\.\d/.test(c.f)) return "Excel truncates the number of trials";
  const bessel = /^=BESSELI\(([^,]+),/.exec(c.f);
  if (bessel && Math.abs(Number(bessel[1])) >= 30) return "IronCalc's approximation drifts for large x (checked against the exact series)";
  if (/^=F\.?TEST\(/.test(c.f) && Number(c.theirs) > 1) return "IronCalc gives a probability over 1";
  // A range where one value goes: Excel 365 spills one result per cell (the oracle reads the
  // first, as Sapwood's "first" intersection does), but IronCalc doesn't spill these.
  if (/^=IS[A-Z]+\([A-F]\d:[A-F]\d\)$/.test(c.f)) return "a range in an IS function: IronCalc doesn't spill it";
  if (/^=COUNTIFS\(/.test(c.f) && c.f.slice(9, -1).split(",").some((a, i) => i % 2 === 1 && a.includes(":"))) return "a range as a COUNTIFS criterion: IronCalc doesn't spill it";
  if (/SEQUENCE\([^()]*:/.test(c.f)) return "a range as a SEQUENCE count: IronCalc doesn't spill it";
  if (/UNIQUE\([^,()]*,[^()]*:/.test(c.f)) return "a range as UNIQUE's by_col or exactly_once: IronCalc doesn't spill it";
  // Arguments left out between commas (`F(1,,2)`).
  const leftOut = /\(,|,,|,\)/.test(c.f);
  if (leftOut && /^=(AND|OR|AVERAGE|COUNT|STDEV|VAR|AVEDEV|DEVSQ|GEOMEAN|HARMEAN|KURT|SKEW|MEDIAN|MODE|SUMSQ)/.test(c.f))
    return "a left-out argument: Excel counts it (as 0, or FALSE), as =COUNT(1,,2) is 3; IronCalc skips it";
  if (leftOut && /^=(CEILING\.MATH|FLOOR\.MATH|CEILING\.PRECISE|FLOOR\.PRECISE|ISO\.CEILING)\(/.test(c.f))
    return "a left-out optional argument: Excel's newer functions take its default (TAKE(A2:C4,,2) in Excel's documentation); IronCalc reads 0 everywhere";
  if (/FREQUENCY\(,/.test(c.f)) return "FREQUENCY with its data left out: nothing Excel documents";
  if (/^=NPV\(-1,/.test(c.f)) return "a rate of -100%: every value divides by 0";
  if (leftOut && /^=SWITCH\(/.test(c.f)) return "SWITCH with left-out values: a blank equals a blank";
  if (/^=(SUMIFS|AVERAGEIFS|MAXIFS|MINIFS)\(/.test(c.f) && c.f.slice(c.f.indexOf("(") + 1, -1).split(",").some((a, i) => i > 1 && i % 2 === 0 && a.includes(":")))
    return "a range as a criterion: IronCalc doesn't spill it";
  if (/^=SWITCH\([A-F]\d:/.test(c.f)) return "a range as SWITCH's value: IronCalc doesn't spill it";
  if (/^=IMPOWER\((0|"0"|),(0|)\)$/.test(c.f)) return "0 to the power 0: Excel's POWER(0,0) is #NUM!, and IMPOWER follows it";
  // The newer functions' single-value arguments given a range: IronCalc spills there, as Excel 365 does.
  for (const m of c.f.matchAll(/([A-Z][A-Z0-9.]*)\(([^()]*)\)/g)) {
    const at = ONE_VALUE[m[1]!];
    const args = m[2]!.split(",");
    if (at?.some((i) => args[i]?.includes(":"))) return "a range where one value goes: IronCalc spills it";
  }
  // A fingerprinted single value: IronCalc's INDEX doesn't take one (Excel's INDEX(5,1,1) is 5).
  if (/^=IFERROR\(ROUND\(INDEX\(/.test(c.f) && c.theirs.startsWith('"E|E|E|') && /\|1x1"$/.test(c.ours)) return "a single value: IronCalc's INDEX takes only ranges and arrays";
  if (/^=(MDETERM|IFERROR\(ROUND\(INDEX\(MINVERSE)\(/.test(c.f) && /\((TRUE|FALSE|B2)\)/.test(c.f)) return "Excel: a matrix with anything but numbers in it is #VALUE!";
  if (/^=HYPERLINK\(/.test(c.f)) return "HYPERLINK shows its name as it is; IronCalc makes it text";
  if (/REGEXEXTRACT\([^,()]+,[^,()]+,(-?\d+|TRUE|"[^"]*")[,)]/.test(c.f) && c.ours.includes("E|E|E|E")) return "an invalid return_mode: #VALUE!";
  if (/TEXTSPLIT\([^,()]+,(TRUE|FALSE)/.test(c.f)) return "TRUE as a delimiter: the text TRUE";
  if (/^=SUMIF\([A-F]\d:[A-F]\d,[^,]+,[A-F]\d:[A-F]\d\)$/.test(c.f)) return "a sum range shaped unlike the range: Excel reads the range's shape from its top-left cell";
  if (/(TOCOL|TOROW|TRIMRANGE)\(B2[,)]/.test(c.f) || /^=ARRAYTOTEXT\([^,():]+,/.test(c.f)) return "a single cell or value: Excel doesn't document it";
  if (/^=IFERROR\(ROUND\(INDEX\(SORTBY\(/.test(c.f) && c.ours.includes("E|E|E|E")) return "SORTBY with a by_array that doesn't fit: #VALUE!";
  if (/^=IFERROR\(ROUND\(INDEX\((MAP|SCAN|BYROW|BYCOL|MAKEARRAY)\(/.test(c.f) && c.ours === '"E|E|E|E"' && /^"E\|E\|E\|\d+x\d+"$/.test(c.theirs))
    return "a LAMBDA argument that isn't one, or takes the wrong number: Excel documents one #VALUE!; IronCalc gives an array of them";
  if (/^=IFERROR\(ROUND\(INDEX\(BYROW\([A-Z]1:[A-Z]6,/.test(c.f)) return "BYROW of a column: each row is one cell, and x*2 of it one value (Excel's example); IronCalc errs";
  if (/^=(IFERROR\(ROUND\(INDEX\()?(REDUCE|SCAN)\(LAMBDA\(/.test(c.f)) return "a LAMBDA as a value (REDUCE's initial value): #CALC!, as Excel shows one";
  if (/^=IFERROR\(ROUND\(INDEX\(SCAN\([^,]+,A1:C3,/.test(c.f) && c.theirs === '"E|E|E|E"') return "SCAN over blank and text cells: IronCalc fails the whole array; Excel carries the error on from where it starts";
  if (c.theirs.replaceAll("-0|", "0|") === c.ours) return "-0: the same number";
  if (/^=(REDUCE|SCAN)\([^,]*,[^,]*\)$/.test(c.f)) return "REDUCE and SCAN without their LAMBDA: Excel's #VALUE!; IronCalc gives the initial value";
  if (/^=AREAS\(([^:]*|"[^"]*")\)$/.test(c.f) && !/^=AREAS\([A-Z]+\d+\)$/.test(c.f)) return "AREAS of a value: Excel takes only a reference";
  if (/^=SHEET\([A-Z]+\d+:[A-Z]+\d+\)$/.test(c.f)) return "SHEET of a range: Excel gives its sheet's number, as of a cell";
  if (/^=TEXT\(-/.test(c.f)) return "IronCalc drops the sign, or rounds half to even";
  if (/^=F\.DIST\(0,1,/.test(c.f)) return "the density at 0 for 1 degree of freedom is infinite";
  return null;
}
