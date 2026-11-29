// Test support, not used by the engine: our formula functions against IronCalc's (the test
// oracle from spike S1, a dev dependency, which the caller loads and passes in: core stays
// free of Node). For every function both
// have, the same seeded random calls over the same small sheet, compared. Used by
// bench/library.oracle.ts (a report) and library.oracle.test.ts (a check).

import { Engine } from "./engine.ts";
import { functionNames } from "./functions.ts";
import { LIBRARY_ARITY } from "./library-arity.ts";
import { Workbook } from "./model.ts";
import { isErr, type Scalar } from "./values.ts";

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
};
const NUMS = ["0", "1", "2", "3", "4", "0.5", "-1", "-2.5", "10", "0.25", "100", "1000", "7", "1.5", "0.05", "12", "5"];
/** Dates (serials from 2023 to 2028, some with a time of day) and the counts date functions take. */
const DATES = [
  "45000", "45291.75", "46340", "45351", "46022.5", "45657", "46081.25", "45716", "46798", "45309",
  "1", "2", "3", "7", "12", "13", "-1", "0", "30", "31", "-14", "11", "16", "21",
  '"Y"', '"M"', '"D"', '"MD"', '"YM"', '"YD"', '"0000011"', '"1000001"',
];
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
  pool: "num" | "any" | "date";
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
  return a === b || (a === null && b === 0) || (a === null && b === "") ? "same" : "wrong";
}
const show = (v: Theirs) => (isErr(v) ? v.code : typeof v === "object" && v !== null ? v.code : JSON.stringify(v));

/** IronCalc doesn't have it, or the result is an array (which can't spill here). */
const SKIP = new Set(["#NAME?", "#N/IMPL!", "#SPILL!"]);

/** Every call, compared, by function. */
export function runOracle(o: Options): Map<string, Call[]> {
  const { Model } = o;
  const pool = o.pool === "num" ? NUMS : o.pool === "date" ? DATES : ANY;
  let seed = 42;
  const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
  const names = (o.only?.length ? o.only : functionNames()).filter((n) => !["ENTITY", "ENTITIES", "REFS"].includes(n));

  // Calls with as many arguments as the function takes (up to 5); one with one too many.
  const calls: { fn: string; f: string }[] = [];
  for (const fn of names) {
    const [lo, hi] = LIBRARY_ARITY[fn] ?? [0, 4];
    const top = Math.min(hi, Math.max(lo, 5));
    for (let i = 0; i < o.per; i++) {
      const n = i === 0 && hi < 255 ? hi + 1 : lo + rand(top - lo + 1);
      const args = Array.from({ length: n }, () => pool[rand(pool.length)]);
      calls.push({ fn, f: `=${fn}(${args.join(",")})` });
    }
  }

  const COL = 10; // formulas from column J down
  const wb = new Workbook();
  const s = wb.addSheet("Sheet1", "root", "scratch");
  const e = new Engine(wb);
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
    if (typeof b === "object" && b !== null && SKIP.has(b.code)) return;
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
  if (/^=(MAX|MIN|CONCAT)\(\)$/.test(c.f)) return "Excel needs at least one argument";
  if (/^=(CUMIPMT|CUMPRINC)\([^,]+,[^,]+,[^,]+,0\.\d+,/.test(c.f)) return "Excel: a start period below 1 is #NUM!";
  if (/^=RRI\([^,]+,0,/.test(c.f)) return "a present value of 0 has no rate (0/0)";
  // Known imprecision, not a wrong formula: both solve iteratively, or cancel catastrophically.
  if (/^=RATE\(/.test(c.f) && Math.abs(Number(c.ours) + 1) < 1e-4 && Math.abs(Number(c.theirs) + 1) < 1e-4) return "both converge near -1";
  if (/^=PPMT\(100,/.test(c.f)) return "a 10000% rate cancels to nothing";
  // Excel's serials count a 29 February 1900 that never was; ours match from 1 March 1900 (serial 61).
  const dateArgs = /^=(DAYS360|YEARFRAC|DATEDIF|DAYS|NETWORKDAYS|NETWORKDAYS\.INTL|WORKDAY|WORKDAY\.INTL|WEEKDAY|WEEKNUM|ISOWEEKNUM|YEAR|MONTH|DAY|EDATE|EOMONTH)\(([^,)]*)(?:,([^,)]*))?/.exec(c.f);
  if (dateArgs && [dateArgs[2], dateArgs[3]].some((x) => x !== undefined && Number(x) < 61)) return "before 1 March 1900, Excel's serials are off by Excel's own leap-day bug";
  if (/^=WORKDAY(\.INTL)?\([^,]+,-\d+\.\d/.test(c.f)) return "Excel truncates a fractional day count; IronCalc floors it";
  if (/^=TEXT\(-/.test(c.f)) return "IronCalc drops the sign, or rounds half to even";
  if (/^=F\.DIST\(0,1,/.test(c.f)) return "the density at 0 for 1 degree of freedom is infinite";
  return null;
}
