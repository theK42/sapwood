// Search across the project, as the web app's top bar does it (DESIGN §9.1): entities by ID,
// types and sheets by name; and, asked for, the cells whose text or formula holds what's
// typed. Here so either source answers it: the browser for a project held whole, the server
// for one read through it (DESIGN §12.4 step 5).
//
// Names: each word typed must be in the name, ignoring case; the best matches come first: the
// whole name, then names starting with it, then one of its words starting with it (after _,
// -, a space, a change between letters and digits, or a lower-to-upper case change, so "star"
// finds spr_star1 and "bolt" finds IonBolt), then anywhere in it. Commented-out entities come
// after live ones that match as well. The entities come from what validation holds, so not
// by reading every row.
//
// Cells: what every cell shows, and its formula's text, so part of a string finds the row
// it's in (a localized line finds its token) and a token finds every cell using it. Read
// afresh each time, sheet by sheet, keeping only the first few found.

import type { ColId, RowId, SheetId } from "../formula/model.ts";

export type SearchHit =
  /** `rowPos`: 0-based, to go to its row. */
  | { kind: "entity"; id: string; type: string; where: string; active: boolean; at: { sheet: SheetId; row: RowId }; rowPos: number }
  | { kind: "type"; name: string; count: number }
  | { kind: "sheet"; id: SheetId; name: string; where: string; rows: number };

export interface SearchJson {
  /** In order: types, then sheets, then entities, each best first, cut to their limits. */
  hits: SearchHit[];
  /** How many entities matched past the limit. */
  moreEntities: number;
}

export interface SearchLimits {
  types: number;
  sheets: number;
  entities: number;
}

// ------------------------------------------------------------ inside cells

export interface CellHitJson {
  kind: "cell";
  sheet: SheetId;
  row: RowId;
  col: ColId;
  /** 0-based positions, to go to it. */
  rowPos: number;
  colPos: number;
  /** "Sprites!C4", or "level1 / Enemies!C4" outside the root pack. */
  address: string;
  text: string;
  formula: string | null;
  /** The entity and field the cell holds, when it holds one: field "$type" or "$id" for columns A and B. */
  entity: { id: string | null; type: string; field: string } | null;
}

export interface CellSearchJson {
  hits: CellHitJson[];
  /** How many more cells hold it. */
  more: number;
}

/** A cell's text and formula, where it is. */
interface CellText {
  /** Sheet order, row and column positions. */
  s: number;
  r: number;
  c: number;
  sheet: SheetId;
  row: RowId;
  col: ColId;
  text: string;
  formula: string | null;
  /** Both, lower-cased, for matching. */
  lower: string;
}

/**
 * Every cell's text and formula, gathered once for a version of a project held whole, so
 * searching it again as the box changes only filters (`searchCellIndex`).
 */
export interface CellIndex {
  readonly cells: readonly CellText[];
}
