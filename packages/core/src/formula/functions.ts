// Function library. Every function receives unevaluated argument expressions and
// evaluates what it needs through ctx, so lazy functions (IF, IFERROR) and
// reference-sensitive ones (SUM ignores text in ranges but coerces literals) need no
// special casing in the evaluator.

import { type Expr } from "./bind.ts";

import { type EntityValue, FError, type Scalar, type Value } from "./values.ts";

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

export { isToolPak };
