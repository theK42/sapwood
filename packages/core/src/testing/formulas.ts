// Random formula text, for comparing the Rust core with this one (rust.formulas.test.ts): whole
// formulas, and ones with something wrong in them.

import { int, pick, type Gen } from "./edits.ts";

const NUMBERS = ["0", "1", "2", "3.5", ".5", "10", "1e3", "2.5E-3", "0.1", "1e21", "123456789012345678", "5."];
const DURATIONS = ["30s", "1h 5m", "1.5h", "250ms", "2d", "1w2d"];
const STRINGS = ['"a"', '""', '"a ""b"""', '"é😀"', '"2026-11-14"', '"1h 5m"', '"12"', '"TRUE"', '"x*"'];
const NAMES = ["x", "hp", "cost", "total", "_n"];
const ERRORS = ["#REF!", "#N/A", "#DIV/0!", "#VALUE!", "#NAME?", "#NUM!", "#NULL!", "#CYCLE!", "#SPILL!"];
const OPS = ["+", "-", "*", "/", "^", "&", "=", "<>", "<", ">", "<=", ">="];
const FUNCTIONS = ["SUM", "IF", "LEN", "INDEX", "sum", "NORM.S.DIST", "CONCAT", "ENTITY", "LET", "LAMBDA"];
/** Broken in a place or two, or odd. */
const NOISE = ["(", ")", ",", "!", ":", "#", ".", "%", "{", "}", ";", "'", '"', " ", "$", "\t", "@", "é", "😀", "1e999", "99999999999999", "A0", "ABCD1", "XFE1", "A1#", "true", "3:5", "A:", "::", "1h5", "#OOPS", " "];

export interface FormulaWords {
  /** Sheets as a formula names them: `T`, `'root/My sheet'`. */
  sheets: readonly string[];
  functions?: readonly string[];
  rows: number;
  cols: number;
}

const COLS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const abs = (g: Gen): string => (int(g, 4) === 0 ? "$" : "");
const cell = (g: Gen, w: FormulaWords): string => `${abs(g)}${COLS[int(g, w.cols - 1)]}${abs(g)}${1 + int(g, w.rows - 1)}`;

export function genRef(g: Gen, w: FormulaWords): string {
  const on = int(g, 2) === 0 ? `${pick(g, w.sheets)}!` : "";
  switch (int(g, 6)) {
    case 0:
    case 1:
      return `${on}${cell(g, w)}:${cell(g, w)}`;
    case 2:
      return `${on}${COLS[int(g, w.cols - 1)]}:${abs(g)}${COLS[int(g, w.cols - 1)]}`;
    case 3:
      return int(g, 3) === 0 ? `${on}${1 + int(g, w.rows - 1)}:${1 + int(g, w.rows - 1)}` : `${on}${cell(g, w)}#`;
    default:
      return `${on}${cell(g, w)}`;
  }
}

export function genExpr(g: Gen, w: FormulaWords, depth: number): string {
  const sub = () => genExpr(g, w, depth - 1);
  if (depth <= 0 || int(g, 3) === 0) {
    switch (int(g, 8)) {
      case 0:
        return pick(g, STRINGS);
      case 1:
        return pick(g, ["TRUE", "false", "True"]);
      case 2:
        return pick(g, DURATIONS);
      case 3:
        return pick(g, [...NAMES, ...ERRORS]);
      case 4:
        return pick(g, NUMBERS);
      default:
        return genRef(g, w);
    }
  }
  switch (int(g, 8)) {
    case 0:
      return `(${sub()})`;
    case 1:
      return `${pick(g, ["-", "+", "-"])}${sub()}`;
    case 2:
      return `${sub()}%`;
    case 3: {
      const args = Array.from({ length: int(g, 4) }, () => (int(g, 8) === 0 ? "" : sub()));
      return `${pick(g, w.functions ?? FUNCTIONS)}(${args.join(pick(g, [",", ", "]))})`;
    }
    case 4: {
      const [h, n] = [1 + int(g, 2), 1 + int(g, 2)];
      const one = () => pick(g, [...NUMBERS, ...STRINGS, "TRUE", "-1", "+2", "#N/A"]);
      return `{${Array.from({ length: h }, () => Array.from({ length: n }, one).join(",")).join(";")}}`;
    }
    case 5:
      return `ENTITY(${pick(g, STRINGS)}).${pick(g, NAMES)}`;
    default:
      return `${sub()}${pick(g, ["", "", " "])}${pick(g, OPS)}${sub()}`;
  }
}

/** A formula, now and then with something put in it, taken out or cut off. */
export function genFormula(g: Gen, w: FormulaWords): string {
  let s = genExpr(g, w, 1 + int(g, 3));
  if (int(g, 3) === 0)
    for (let n = int(g, 2); n >= 0; n--) {
      const at = int(g, s.length);
      s = int(g, 3) === 0 ? s.slice(0, at) : s.slice(0, at) + pick(g, NOISE) + s.slice(at + int(g, 2));
    }
  return `=${s}`.toWellFormed();
}
