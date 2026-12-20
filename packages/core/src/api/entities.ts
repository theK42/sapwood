// A type's entities, as the web app's entity page and type view show them (DESIGN §9.2, §9.3):
// the page's list, a page at a time, searched by ID or sheet; the type view's columns and its
// rows, each an entity's home row; where a new entity of the type goes in a pack; and several
// entities' forms at once. Here so either source answers them: the browser for a project held
// whole, the server for one read through it (DESIGN §12.4 step 5). The entities come from
// what validation holds (heldTypeRows), sheet by sheet in the pack tree's order, rows down,
// so none of this reads every row.

import type { RowId, SheetId } from "../formula/model.ts";

import { type ValidationProgress } from "../project/validate.ts";

import { type RowJson } from "./view.ts";

/** One entity in the entity page's list. */
export interface ListedEntityJson {
  id: string | null;
  at: { sheet: SheetId; row: RowId };
  /** Its row's position, 0-based. */
  rowPos: number;
  /** "Enemies", or "level1 / Enemies" outside the root pack. */
  where: string;
  active: boolean;
  errors: number;
  warnings: number;
}

export interface EntityListQuery {
  /** Those whose ID or sheet holds this (any case). */
  search?: string;
  offset?: number;
  limit?: number;
}

export interface EntityListJson {
  /** How many match. */
  total: number;
  offset: number;
  items: ListedEntityJson[];
}

export const ENTITY_LIST_PAGE = 500;

// ------------------------------------------------------------ the type view

/** A type view's columns: the sheet, the ID, then these; and where each sheet has them. */
export interface TypeViewJson {
  type: string;
  /** Column names after Sheet and id: the type's fields as the default layout names them, then any other a sheet's layout gives it. */
  specs: string[];
  /** Entities of the type, commented-out ones too. */
  total: number;
  /** Issues on their rows (none while a validation is under way). */
  errors: number;
  warnings: number;
  /** The sheets with the type, in order: each spec's column there (0-based). */
  sheets: { sheet: SheetId; count: number; cols: Record<string, number> }[];
}

/** One row of a type view: the entity's home row as its sheet shows it. */
export interface TypeRowJson {
  sheet: SheetId;
  /** The home row's position, 0-based. */
  rowPos: number;
  active: boolean;
  row: RowJson;
}

export interface TypeRowsJson {
  from: number;
  total: number;
  rows: TypeRowJson[];
  /** No issues are given: a long validation is under way. */
  validating?: ValidationProgress;
}

// ------------------------------------------------------------ a new entity

/** Where a new entity of a type may go in a pack (§9.3): the sheet to use, or the ones to pick from. */
export interface PlacingJson {
  /** Data sheets in the pack with a row of the type, active or commented out. */
  sheets: { id: SheetId; name: string }[];
  /** The data sheet named after the type, and whether it's there yet (if not, it's made). */
  typeNamed: { name: string; exists: boolean; id?: SheetId };
  /** The sheet used when nobody picks: the only one with the type, or the type-named one. */
  default: string;
  /** Several sheets have the type, so the user picks. */
  pick: boolean;
}
