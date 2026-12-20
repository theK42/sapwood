import type { Expr } from "./bind.ts";
import type { ErrorCode } from "./parse.ts";

export class FError {
  readonly code: ErrorCode;
  readonly detail: string | undefined;
  constructor(code: ErrorCode, detail?: string) {
    this.code = code;
    this.detail = detail;
  }
  toString(): string {
    return this.code;
  }
}

/** null is a blank cell. */
export type Scalar = number | string | boolean | null | FError;

export interface ArrayValue {
  kind: "array";
  rows: Scalar[][];
  /**
   * For a range read by a formula in a cell: the one cell it gives where a single value goes,
   * the one in the formula's own row (or column) as Excel picks it (implicit intersection).
   * Computed arrays have none, and give their top-left value.
   */
  single?: () => Scalar;
}

export interface EntityValue {
  kind: "entity";
  id: string;
  /** Its type: types may share an ID (§5.2: idScope). */
  type: string;
}

/**
 * A LAMBDA: its parameters (upper case), its body, and the names in scope where it was made.
 * A cell can't hold one: a LAMBDA left uncalled is #CALC!.
 */
export interface LambdaValue {
  kind: "lambda";
  params: string[];
  body: Expr;
  env: Env | null;
}

/** What a LET or LAMBDA name stands for: a reference (read when used), or a value. */
export interface Binding {
  value?: Value;
  ref?: Expr;
  /** A LAMBDA's parameter its call left out (ISOMITTED). */
  omitted?: boolean;
}

/** LET and LAMBDA names in scope, by upper-case name; `up` is the scope around this one. */
export interface Env {
  names: Map<string, Binding>;
  up: Env | null;
}

export type Value = Scalar | ArrayValue | EntityValue | LambdaValue;

export function formatNumber(n: number): string {
  if (Number.isInteger(n)) return String(n);
  // Excel shows up to 15 significant digits.
  return String(Number(n.toPrecision(15)));
}
