// What the web app reads, as JSON (DESIGN §12.4 step 5): a project's outline (its schema,
// packs and sheets without their rows, with counts) and a sheet's rows a window at a time, as
// the grid shows them. The web app reads through these from either source: worked out in the
// browser from the whole project (a small one), or by the server and sent (a large one). Both
// run this code, so the two show the same.

import type { Issue } from "../project/project.ts";

import { type ValidationProgress } from "../project/validate.ts";

import type { RowId, SheetId } from "../formula/model.ts";
import { type DocJson, type Format } from "../ops/doc.ts";

/** One cell as the grid shows it. Absent flags are false. */
export interface CellJson {
  /** As typed: what the formula bar shows. */
  input: string;
  /** As shown. */
  text: string;
  /** A formula, or part of one's spilled array. */
  formula?: true;
  number?: true;
  error?: true;
  format?: Format;
  /** Part of a formula's spilled array: shown, holding nothing typed. */
  spilled?: true;
  /** Why a formula's error is one ("D4 is in the way of its result"), when it says. */
  why?: string;
  /** The spill this cell is part of (its formula's, or the one it's in), as 0-based positions. */
  spill?: { x: number; y: number; width: number; height: number };
}

/** An issue on a row: on one of its cells (by 0-based column), or on the row (col null). */
export interface RowIssue {
  col: number | null;
  level: Issue["level"];
  code: string;
  message: string;
}

/** One row as the grid shows it: its cells by 0-based column, 0 for an empty one. */
export interface RowJson {
  id: RowId;
  cells: (CellJson | 0)[];
  issues?: RowIssue[];
  /** Marked "don't suggest moving" (DESIGN §7.4). */
  keepHere?: true;
  /** The main row of an entity with no plain row: where it exists (§15.3), for the "new in ≥1.4" mark. */
  newIn?: string[];
}

export interface RowsJson {
  sheet: SheetId;
  from: number;
  /** Rows the sheet has. */
  total: number;
  rows: RowJson[];
  /** No issues are given: a long validation is under way. */
  validating?: ValidationProgress;
}

/** Validation's counts: overall, per sheet, and those on no sheet. */
export interface OutlineCounts {
  errors: number;
  warnings: number;
  /** [errors, warnings] by sheet ID; sheets with none are left out. */
  sheets: Record<SheetId, [number, number]>;
  /** On no sheet, such as a missing required singleton field. */
  project: [number, number];
}

export interface OutlineJson {
  /** The document without its rows: schema, packs, and each sheet's columns, layouts and formats of none. */
  doc: DocJson;
  /** Rows each sheet has. */
  rows: Record<SheetId, number>;
  /** Entities of each type (commented-out ones too). */
  types: Record<string, number>;
  /** Validation's counts, or how far a long validation has got. */
  validation: OutlineCounts | { validating: ValidationProgress };
}

/**
 * An outline as the server sends it: its shape (`doc`) named by `shape`, a hash of it, and left
 * out when the client says it holds that shape already. The shape changes only with the
 * structure (sheets, columns, layouts, the schema), so after most edits only the counts come.
 */
export type OutlineSentJson = Omit<OutlineJson, "doc"> & { doc?: DocJson; shape: string };

// ------------------------------------------------------------ the issues panel

/** An issue as the issues panel lists it: where it is as the grid counts, and the entity its row makes. */
export interface IssueRowJson {
  level: Issue["level"];
  code: string;
  message: string;
  /** The sheet, or null for an issue on no sheet. */
  sheet: SheetId | null;
  /** 0-based, as the grid counts; col is null for an issue about the whole row. */
  row: number | null;
  col: number | null;
  /** "Weapon blaster", when the row is an entity's. */
  entity: string | null;
}

/** Which issues, and which page of them: from `offset` (0), at most `limit` (ISSUES_PAGE). */
export interface IssueRowsQuery {
  offset?: number;
  limit?: number;
  level?: Issue["level"];
  sheet?: SheetId;
}

export interface IssueRowsJson {
  /** Validation's counts, over every issue. */
  errors: number;
  warnings: number;
  /** How many the query matches. */
  total: number;
  offset: number;
  items: IssueRowJson[];
}

// ------------------------------------------------------------ references, by position

/** A place by position, 0-based as the grid counts; col null for a whole row. */
export interface PlaceJson {
  sheet: SheetId;
  sheetName: string;
  row: number;
  col: number | null;
  /** "C2", or "Row 3". */
  where: string;
}

/** One line of the references panel: where an ID is defined, or used. */
export interface RefItemJson extends PlaceJson {
  kind: "definition" | "field" | "formula";
  /** "Enemy grunt", "Config". */
  owner: string | null;
  field: string | null;
  active: boolean;
}

/** The IDs a cell is about: the one it defines (an entity's ID cell), and those it names. */
export interface IdsAtJson {
  defines: string | null;
  names: string[];
  /** The type of each ID's entity where the cell says it (its row's, a ref's target, ENTITY(id, type)): types may share an ID (§5.2). */
  types: Record<string, string>;
}
