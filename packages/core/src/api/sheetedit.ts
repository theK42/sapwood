// The grid's edits (DESIGN §6, §12.4 step 5), by position on a sheet: typing, pasting and
// clearing cells, filling, formats, and inserting, deleting and moving rows and columns. The
// web app makes them as a `sheet` patch, run by this code: in the browser, on a project held
// there (a small one), or by the server (a large one, read through it). Either way the same
// edit does the same.
//
// Typing into a row or column past the sheet's end makes the rows or columns up to it first,
// in the same change.

import { type Axis, type Format } from "../ops/doc.ts";

import type { ColId, RowId } from "../formula/model.ts";
import { type FieldColumns } from "../project/layout.ts";

import type { FieldType } from "../schema/model.ts";

export interface CellEdit {
  /** 0-based row and column, as the grid counts. */
  row: number;
  col: number;
  input: string;
  /** A format to set too (null clears it); left alone when absent. */
  format?: Format | null;
}

/** A block of cells, 0-based, as the grid counts. */
export interface Rect {
  row: number;
  col: number;
  rows: number;
  cols: number;
}

/** One of the grid's edits, by 0-based position on the sheet as it is when it's applied. */
export type SheetEdit =
  /** Type these inputs (pasting, clearing): the rows and columns they need first, then the cells. */
  | { kind: "cells"; cells: CellEdit[] }
  /** Type into one cell by its row's and column's IDs, wherever it is now (history's restore); refused if either is gone. */
  | { kind: "cell"; row: RowId; col: ColId; input: string }
  /** Insert rows or columns before `at` (at the end is fine). */
  | { kind: "insert"; axis: Axis; at: number; count: number }
  | { kind: "remove"; axis: Axis; from: number; count: number }
  /** Move `count` at `from` so the first ends up at `to`, as a drag of a block reports it. */
  | { kind: "move"; axis: Axis; from: number; count: number; to: number }
  /** Move these (any, not only side by side) so they land together just before `before`. */
  | { kind: "moveTo"; axis: Axis; indices: number[]; before: number }
  /** Fill `to` from `from`, as the fill handle does. */
  | { kind: "fill"; from: Rect; to: Rect }
  /** Set (or, with null, clear) format keys over a range; a key set to false or "" is cleared. */
  | { kind: "format"; range: Rect; change: Format | null }
  /** How a field sits in the columns (Sapwood.setColumns). */
  | { kind: "columns"; type: string; field: string; to: FieldColumns }
  /** Add a translation or override column for a type's field: `displayName@fr`, `price@ios` (Sapwood.addVariantColumn). */
  | { kind: "addColumn"; type: string; spec: string };

/** A series a fill carries on: the value at index `i` along it (0 is the source's first). */
export interface Series {
  at(i: number): string;
}

const PLAIN = new Set<FieldType["kind"]>(["string", "ref", "enum", "int", "float", "duration", "bool", "datetime"]);

/** A plain list typed for a list of plain values or IDs, as its JSON (`a, b` is `["a","b"]`); anything else as it is. */
export function listText(type: FieldType, input: string): string {
  if (type.kind !== "list" || !PLAIN.has(type.of.kind)) return input;
  const t = input.trim();
  if (t === "" || /^[[=']/.test(t)) return input;
  const number = type.of.kind === "int" || type.of.kind === "float" || type.of.kind === "duration";
  const items = t.split(",").map((x) => x.trim()).filter((x) => x !== "");
  return JSON.stringify(
    items.map((x) => {
      if (number && x !== "" && Number.isFinite(Number(x))) return Number(x);
      if (type.of.kind === "bool" && /^(true|false)$/i.test(x)) return x.toLowerCase() === "true";
      return x;
    }),
  );
}
