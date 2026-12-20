// Forms (DESIGN §9.3), as the web app shows them: one entity's fields, each with its value as
// JSON, the formula computing it, its cell and its issues; and the IDs a ref may be, for the
// pickers in forms, the value panel and the cell editor. Here so either source answers them:
// the browser for a project held whole, the server for one read through it (DESIGN §12.4 step
// 5). An entity is read by its row (rowView), and IDs come from what validation holds, so
// neither reads every row.

import type { ExperimentState } from "../ops/doc.ts";

import type { ColId, PackId, RowId, SheetId } from "../formula/model.ts";
import { type JsonOut } from "../export/json.ts";
import type { Issue } from "../project/project.ts";

/** A field's cell, by IDs and by position (0-based). */
export interface FormCellJson {
  sheet: SheetId;
  row: RowId;
  col: ColId;
  rowPos: number;
  colPos: number;
}

export interface FormFieldJson {
  name: string;
  /** As JSON, as the API shows it; absent when blank. */
  value?: JsonOut;
  /** The formula computing it (the first, for split columns), or null. */
  formula: string | null;
  /** The cell to show for it: where the formula is, or its first cell. Null: no column. */
  cell: FormCellJson | null;
  /** A cell doesn't read as the field's type: what's in it, as it shows. */
  invalid?: string;
  issues: Issue[];
  /** A localized field (§15.5, declared or with a translation column): its translation into each locale other than the base, in the schema's order. */
  translations?: FormTranslationJson[];
  /** A field declared to vary by platform, version or audience, or with an override column on its sheet (§15.2): its overrides, in column order. */
  overrides?: FormOverrideJson[];
  /** Its values in experiment arms (§15.6). */
  arms?: FormArmJson[];
}

/** A field's value in an experiment arm (§15.6): on the arm's row for the entity, or its @condition row. */
export interface FormArmJson {
  experiment: string;
  arm: string;
  state: ExperimentState;
  /** The arm row's condition (`ios`), for a change that holds only there. */
  condition?: string;
  value?: JsonOut;
  invalid?: string;
  formula: string | null;
  cell: FormCellJson | null;
  issues: Issue[];
}

export interface FormOverrideJson {
  /** Where it holds, as written: `ios clientVersion>=1.4`. */
  condition: string;
  /** Its value; none where it's taken away (=BLANK()) or can't be read. */
  value?: JsonOut;
  /** What the cell holds where it can't be read as the field's value. */
  invalid?: string;
  formula: string | null;
  cell: FormCellJson | null;
  issues: Issue[];
  /** Made by an override row (§15.3), not a column on the entity's row: that row's position, 0-based. */
  rowPos?: number;
}

export interface FormTranslationJson {
  locale: string;
  /** Null: none (the fallback shows). */
  text: string | null;
  formula: string | null;
  /** Made from other text than the field's now (§15.4). */
  stale: boolean;
  /** Its cell; null where the sheet has no column for the locale yet (writing one adds it). */
  cell: FormCellJson | null;
  issues: Issue[];
}

export interface FormJson {
  type: string;
  id: string | null;
  active: boolean;
  pack: PackId;
  sheet: SheetId;
  row: RowId;
  /** Its row's position, 0-based. */
  rowPos: number;
  /** Marked not to be suggested moving to another pack. */
  keepHere: boolean;
  /** Where it exists (§15.3), from its rows' conditions: none, everywhere. */
  where?: string[];
  /** In the schema's order. */
  fields: FormFieldJson[];
  /** The experiment arms with a row for it (§15.6): changing it, or removing it. */
  experiments?: { experiment: string; arm: string; state: ExperimentState; removed?: true; condition?: string; sheet: SheetId; row: RowId; rowPos: number }[];
  /** Issues on the row that no field's cell has: the ID, a missing required field. */
  rowIssues: Issue[];
  /** While a long validation is under way, no issues: how far it has got. */
  validating?: { done: number; total: number };
}

// ------------------------------------------------------------ the IDs a ref may be

/** What a place where an ID is typed accepts. */
export interface IdTarget {
  targets: string[] | "any";
  reach?: "descendants";
  /** The pack it's written in, for reach. */
  from: PackId;
}

export interface IdCandidateJson {
  id: string;
  type: string;
  /** Where it's defined, to tell IDs apart: "Weapons", "level1 / Enemies". */
  where: string;
}

export interface IdSuggestionsJson {
  /** Best first: those the text starts, then those with it after a word break, then any holding it; each in document order. */
  items: IdCandidateJson[];
  /** An ID it may be is the text exactly: typed in full. */
  exact: boolean;
}
