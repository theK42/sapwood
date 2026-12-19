// Formula text -> raw AST. References here are still positional (A1);
// bind.ts turns them into stable row/column IDs.

export type ErrorCode =
  | "#NULL!"
  | "#DIV/0!"
  | "#VALUE!"
  | "#REF!"
  | "#NAME?"
  | "#NUM!"
  | "#N/A"
  | "#CYCLE!"
  | "#REACH!"
  | "#SPILL!"
  | "#CALC!"
  | "#ERROR!";

export const ERROR_CODES: readonly ErrorCode[] = [
  "#NULL!", "#DIV/0!", "#VALUE!", "#REF!", "#NAME?", "#NUM!", "#N/A", "#CYCLE!", "#REACH!", "#SPILL!", "#CALC!", "#ERROR!",
];

/** A sheet as written in the formula: bare `Weapon` or qualified `root/Weapon`. */
export interface SheetText {
  pack: string | null;
  sheet: string;
}

/** One end of a reference. `row`/`col` are 1-based positions; null means "whole column/row". */
export interface A1Point {
  row: number | null;
  col: number | null;
  rowAbs: boolean;
  colAbs: boolean;
}

export type BinOp = "+" | "-" | "*" | "/" | "^" | "&" | "=" | "<>" | "<" | ">" | "<=" | ">=";

export type RawExpr =
  | { k: "num"; v: number }
  /** A duration literal (`30s`, `1h 5m`), as written: Sapwood's own (time.ts). */
  | { k: "dur"; text: string }
  | { k: "str"; v: string }
  | { k: "bool"; v: boolean }
  | { k: "err"; v: ErrorCode }
  /** `spill`: `A1#`, the whole array a formula at A1 spills (engine.ts). */
  | { k: "ref"; sheet: SheetText | null; a: A1Point; spill?: true }
  | { k: "range"; sheet: SheetText | null; a: A1Point; b: A1Point }
  | { k: "name"; name: string }
  /** An array constant, `{1,2;3,4}`: rows of literal values (numbers, text, TRUE/FALSE, errors). */
  | { k: "array"; rows: Literal[][] }
  /** An argument left out between commas, `PV(r, n, p, , 1)`: blank, or the default for some functions. */
  | { k: "omit" }
  /** A function call; with `fn` "", a value called (`LAMBDA(x, x+1)(5)`), the callee first in `args`. */
  | { k: "call"; fn: string; args: RawExpr[] }
  | { k: "bin"; op: BinOp; l: RawExpr; r: RawExpr }
  | { k: "neg"; e: RawExpr }
  | { k: "pct"; e: RawExpr }
  | { k: "field"; e: RawExpr; field: string };

/** A value written in an array constant. */
export type Literal = { k: "num"; v: number } | { k: "str"; v: string } | { k: "bool"; v: boolean } | { k: "err"; v: ErrorCode };

// ---------------------------------------------------------------- A1 helpers

export function colToNumber(letters: string): number {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}

export function numberToCol(n: number): string {
  let s = "";
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

// ---------------------------------------------------------------- parser

export interface ParseOptions {
  /**
   * "cell": A1 references are recognised (normal sheet formulas).
   * "rule": no grid context, so every identifier is a name (`cooldown`, `hp1`).
   */
  mode?: "cell" | "rule";
}
