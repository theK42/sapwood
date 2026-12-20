// History of one entity or one cell (DESIGN §8.7): which of a run of commits changed it.
// The commits' ops are replayed once over the document they start from. An entity is
// followed by its ID (renames followed back from the ID it has at the end) wherever its row
// is, so a move to another sheet or pack is a change, not an end; a cell by its stable sheet,
// row and column IDs. What it was before and after each change is for the caller to read.
//
// Comparing an entity's rows means finding them, a scan of every data sheet; so it's done
// only after a commit that could have changed them (`mayTouch`): one that mentions one of its
// rows, writes an ID cell, renames its ID, or changes a sheet's columns or the schema.

import type { ColId, RowId, SheetId } from "../formula/model.ts";

import { type Op } from "./ops.ts";

export interface HistoryStep {
  /** The commit's ID, passed through. */
  commit: string;
  ops: readonly Op[];
}

/** A step that changed it, with the entity's ID before and after (they differ across a rename). */
export interface Touch {
  index: number;
  commit: string;
  idBefore: string;
  idAfter: string;
}

// ---------------------------------------------------------------- the index
//
// What each commit touched, as keys a server keeps (DESIGN §8.7), so an entity's or a cell's
// history is the commits under its keys, not a replay of every commit. A key may name more
// than changed (the reader compares before and after); it never names less. Ops on rows and
// cells name them; anything else (columns, sheets, packs, the schema, renames) is HISTORY_ALL:
// it may have changed anything, so every history looks at it.

/** Any entity or cell: a commit with ops other than on rows and cells. */
export const HISTORY_ALL = "*";
/** The commits that touched an entity, by its ID (before or after the commit). */
export const entityHistoryKey = (id: string): string => `e:${id}`;
/** A cell's own keys: its contents or format, its row coming or going, its column's. */
export function cellHistoryKeys(sheet: SheetId, row: RowId, col: ColId): string[] {
  return [`c:${sheet}|${row}|${col}`, `r:${sheet}|${row}`, `k:${sheet}|${col}`, HISTORY_ALL];
}
