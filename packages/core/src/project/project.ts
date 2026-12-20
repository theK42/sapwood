// A project: schema + workbook (packs, sheets, cells) + formula engine, and the
// entities derived from them (DESIGN §4.1). Sheets are the truth; entities and
// singletons are a projection, recomputed from the sheets.
//
// The document (ops/doc.ts) is the truth. Every edit is an op (DESIGN §8.1), applied to
// the document and mirrored into the workbook and formula engine, which validation and
// export read. Edits written against positions (`set`, `insert`, …) return the ops
// they made and their inverse, for a task to record and undo.

import { type ColId, type PackId, type RowId, type SheetId } from "../formula/model.ts";

import { type Doc } from "../ops/doc.ts";
import { type Op } from "../ops/ops.ts";

import { type FieldDef, type FieldType, type Id } from "../schema/model.ts";

import { type FieldValue } from "./values.ts";

/** Where something is: a sheet, a row, and optionally a column, all by stable ID. */
export interface Location {
  sheet: SheetId;
  row: RowId;
  col?: ColId;
}

export interface Issue {
  level: "error" | "warning";
  /** Stable kind, for tests and filtering: "row.unknown-type", "cell.parse", … */
  code: string;
  message: string;
  /** Absent for issues that aren't about one place, such as a missing required singleton field. */
  at?: Location;
  /** Other cells of the same row it's about, marked as `at` is (two overrides that clash). */
  also?: ColId[];
}

/** One field of one entity or singleton, as read from its cells. */
export interface FieldEntry {
  field: FieldDef;
  /** Absent when the cells are blank or don't parse. */
  value?: FieldValue;
  /** The cells it came from (several for split columns). */
  readonly cells: readonly Location[];
  /** Any of its cells holds a formula. */
  formula: boolean;
  /** A cell failed to parse (already reported), so a missing value isn't "blank". */
  invalid?: boolean;
}

export interface Entity {
  type: string;
  /** null when column B is blank or isn't text. On an override row (`s3@clientVersion>=1.4`, §15.3), the part before the @. */
  id: string | null;
  /** On an override row, its condition as written after the @ (`clientVersion>=1.4`): the row is a layer of its entity, not one of its own. */
  cond?: string;
  /** An experiment arm's `-Weapon` row (§15.6): the entity is removed in that arm. */
  removed?: true;
  pack: PackId;
  at: Location;
  active: boolean;
  /** By field name. */
  fields: ReadonlyMap<string, FieldEntry>;
}

export interface SingletonEntry {
  type: string;
  /** Field name, then struct sub-fields. */
  path: string[];
  field: FieldDef;
  at: Location;
  active: boolean;
  qualified: boolean;
  value?: FieldValue;
  formula: boolean;
  invalid?: boolean;
}

/**
 * Rows whose reading may have changed since validation last asked (Project.takeReadChanges):
 * everything, whole sheets, or rows (with their sheets).
 */
/** What a trial leaves to be put back (Project.trialMark). */
export interface TrialMark {
  readonly schema: Doc["schema"];
  readonly log: ReadChanges;
}

export interface ReadChanges {
  all: boolean;
  sheets: Set<SheetId>;
  rows: Map<RowId, SheetId>;
  /**
   * Rows moved (with their sheets): read as they were, but in another place in document
   * order, which decides the order of entities sharing an ID (and so a reference's target).
   */
  moved: Map<RowId, SheetId>;
}

/** A row as validation sees it (Project.rowView): its entity, if it holds one, the issues found reading it, and whether it's part of a singleton block. */
export interface RowView {
  entity: Entity | null;
  issues: readonly Issue[];
  singleton: boolean;
}

export interface Projection {
  entities: Entity[];
  singletons: SingletonEntry[];
  /** Problems found while reading: row classification and cell parsing. */
  issues: Issue[];
}

/** What an edit did: the ops it applied, and the ops that undo it. */
export interface Edit {
  ops: Op[];
  inverse: Op[];
}

/** A field as given to the schema edits: the type may be written as text (`list<ref<Projectile>>`). */
export type FieldInput = Omit<FieldDef, "id" | "type"> & { id?: Id; type: string | FieldType };
