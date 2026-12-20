// Raw (A1) AST <-> bound AST (stable IDs). The bound AST is what gets stored;
// formula text is only ever produced by `render`.

import type { BinOp, ErrorCode, Literal } from "./parse.ts";

import type { Axis, ColId, RowId, SheetId, Workbook } from "./model.ts";

export interface BoundPoint {
  row: RowId | null; // null = whole column
  col: ColId | null; // null = whole row
  rowAbs: boolean;
  colAbs: boolean;
}

export type Expr =
  | { k: "num"; v: number }
  | { k: "dur"; text: string }
  | { k: "str"; v: string }
  | { k: "bool"; v: boolean }
  | { k: "err"; v: ErrorCode }
  /** `spill`: `A1#`, the whole array the formula at A1 spills. */
  | { k: "ref"; sheet: SheetId; explicit: boolean; p: BoundPoint; spill?: true }
  | { k: "range"; sheet: SheetId; explicit: boolean; a: BoundPoint; b: BoundPoint }
  | { k: "name"; name: string }
  | { k: "omit" }
  | { k: "array"; rows: Literal[][] }
  /** With `fn` "", a value called (`LAMBDA(x, x+1)(5)`): the callee is `args[0]`. */
  | { k: "call"; fn: string; args: Expr[] }
  | { k: "bin"; op: BinOp; l: Expr; r: Expr }
  | { k: "neg"; e: Expr }
  | { k: "pct"; e: Expr }
  | { k: "field"; e: Expr; field: string };

export interface Host {
  wb: Workbook;
  sheet: SheetId;
  /** Told of each row or column axis rendering reads positions from (render). */
  track?: (axis: Axis) => void;
}
