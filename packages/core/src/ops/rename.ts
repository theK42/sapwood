// Renames that rewrite cells (DESIGN §8.2). Each is an intent op: it expands into the
// writes it makes on the document as it is, so a rebase re-runs it against the new
// head and it also reaches rows other tasks added.
//
//  - renameId: column B, and every literal reference to the ID.
//  - renameType: a definition's name (type, trait, struct, union or enum), everywhere
//    the schema mentions it, column A for a type, layouts keyed by it, and a struct's
//    name where JSON cells use it as a union variant's tag.
//  - renameField: a field's name, singleton field rows in column A, and a struct
//    field's key in JSON cells. Entity rows need nothing: layouts hold field IDs.
//  - renameEnumMember: the member, field defaults, and every enum cell holding it.
//
// Places are found through the schema, not by matching text: a cell is rewritten only
// where its field's type says the thing goes. So a description that happens to equal an
// ID is left alone. Matching is exact (case-sensitive).
//
// JSON cells are rewritten in place, string token by string token, so the rest of the
// text (spacing, key order) stays exactly as the user wrote it.
//
// Formulas and rule expressions are never rewritten. The `…Mentions` functions list the
// ones that mention the old name, for the user to look at.

import type { Content } from "../formula/content.ts";
import type { ColId, RowId, SheetId } from "../formula/model.ts";
import { type FieldType, type Id } from "../schema/model.ts";

export interface CellWrite {
  sheet: SheetId;
  row: RowId;
  col: ColId;
  content: Content;
}

// ------------------------------------------------------------ rewriting JSON in place

/** Where a string in a JSON cell sits, as the schema sees it. */
export type JsonHit =
  /** A value of this type. */
  | { at: "value"; type: FieldType }
  /** The tag naming a union's variant. */
  | { at: "tag"; union: string }
  /** A key of this struct. */
  | { at: "key"; struct: string };

// ------------------------------------------------------------ what a rename leaves alone

export interface Mention {
  sheet: SheetId;
  row: RowId;
  col: ColId;
}

/** Formulas and rules a schema rename can't rewrite, for the user to check (§8.2). */
export interface RenameReport {
  formulas: Mention[];
  rules: Id[];
}
