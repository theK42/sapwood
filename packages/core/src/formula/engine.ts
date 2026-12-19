// Cells, the dependency graph and incremental recalculation.
//
// Dependencies are recorded dynamically while a formula evaluates, so ENTITY(),
// INDEX and anything else that decides at run time what it reads is tracked exactly.
//
// Recalc does not recurse. Stale cells are evaluated off a stack; when a formula
// reads precedents that are still stale, evaluation carries on with placeholders and
// collects them all; then its result is dropped, the precedents are pushed, and the
// formula is retried after them. Collecting them all keeps a wide reader
// (SUM(ENTITIES(...)) over 80k rows) linear rather than one retry per precedent.
// A read of a precedent that is itself waiting further down the stack means a cycle; every
// formula on it becomes #CYCLE! (see recalc). Long chains therefore cost no
// stack depth, and a good order is found without a separate topological sort: each formula is
// evaluated at most twice per recalc (once to find its stale precedents, once with them ready).
//
// ENTITIES(type, field) depends on the column, not on each cell in it: a reader of every
// weapon's dps records one dependency, and an edit to one weapon's dps finds it through the
// row's entity and the sheet's layout.

import type { ColId, RowId } from "./model.ts";
import type { ErrorCode } from "./parse.ts";

/**
 * A formula's value and what it read, saved with a snapshot so a project built from it needn't
 * work its formulas out again (savedValues, restoreValues): its row and column; its value (an
 * error as `{e, m}`); the cells it read (a key, a list, or 0 for none); flags (1: it used the
 * entity index); and, if any, the entity IDs, types and fields it watched.
 */
export type SavedValue = [
  row: RowId, col: ColId, value: SavedScalar, deps: string | readonly string[] | 0, flags: number,
  ents?: readonly string[], types?: readonly string[], fields?: readonly string[],
];
type SavedScalar = string | number | boolean | null | { e: ErrorCode; m?: string };

/**
 * How a field's literal cells read in formulas (DESIGN §5.3): dates and durations as numbers;
 * text-like fields (string, enum, ref, JSON) as typed, so "2d" in a string field stays text;
 * anything else as an untyped cell would.
 */
export type FieldKind = "datetime" | "duration" | "text" | "other";

/** What changed of a type's fields as formulas see them (Engine.schemaTypesChanged): every field, or these names; and whether literals may read as dates or durations differently. */
export interface FieldsChanged {
  fields: ReadonlySet<string> | "all";
  time: boolean;
}

/** The entity a rule is checked for: types may share an ID (§5.2: idScope). */
export interface RuleEntity {
  id: string;
  type: string;
}
