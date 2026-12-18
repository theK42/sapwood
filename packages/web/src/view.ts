// What the features read (DESIGN §12.4 step 5), from either source: the project's outline
// (schema, packs, sheets, counts) and each sheet's rows, a window at a time. A local source
// asks the project held here (local.ts), a server source asks the server: the same reads of
// the same core, the Rust core's.

import type { ArchiveReport, ArmMarkJson, EntityName, ExperimentsJson, RetireReport, TranslationImport, TranslatorFormat, VariantsJson } from "@thek42/sapwood-core";
import type { CellSearchJson, EntityListJson, EntityListQuery, FormJson, PackId, MoveReview, MoveSuggestion, RuleCheckJson, RuleDef, SchemaPreview, PlacingJson, TypeRowsJson, WizardCursor, WizardReport, TypeViewJson, IdSuggestionsJson, IdTarget, IdsAtJson, RowId, IssueRowsJson, SearchJson, IssueRowsQuery, RefItemJson, OutlineCounts, Project, RowJson, SheetId, ValidationProgress } from "@thek42/sapwood-core";

/** Projects with more rows than this are read through the server. Measured (DESIGN §12.4 step 5): the local source pays for itself only to about 25k rows. */
export const LOCAL_MAX_ROWS = 25_000;

/** Rows read at a time. */
export const ROWS_CHUNK = 200;

export interface Outline {
  /** The whole project (a local source), or the project without its rows (a server source): schema, packs, sheets, layouts. */
  readonly project: Project;
  /** Rows a sheet has. */
  rows(sheet: SheetId): number;
  /** Entities of each type (commented-out ones too). */
  readonly types: Readonly<Record<string, number>>;
  /** Validation's counts; null while a long validation is under way. */
  readonly counts: OutlineCounts | null;
  readonly validating: ValidationProgress | null;
}

/** A sheet's rows, as the grid shows them. */
export interface SheetRows {
  /** Rows the sheet has. */
  readonly total: number;
  /** A row, or null while it's on its way (the source says when it comes). */
  row(i: number): RowJson | null;
  /** The rows here now, by position. */
  loaded(): Iterable<[number, RowJson]>;
}

/** While a long validation is under way: how far it has got. */
export type Validating = { validating: ValidationProgress };

/**
 * What the features ask a source for, beyond the outline and rows (DESIGN §12.4 step 5): a
 * local source answers from the project it holds, a server source asks the server, which
 * answers with the same core code.
 */
export interface Reads {
  /** A page of the issues, as the issues panel lists them. */
  issues(q: IssueRowsQuery): Promise<IssueRowsJson | Validating>;
  /** Where an ID is defined and used, as the references panel lists them; of one type's entity if given (types may share an ID). */
  refs(id: string, type?: string): Promise<RefItemJson[] | Validating>;
  /** What a cell, by position, defines and names: for go to definition and find references. */
  idsAt(sheet: SheetId, row: number, col: number): Promise<IdsAtJson>;
  /** Types, sheets and entities by name, best first, as the top bar's search lists them. */
  search(query: string): Promise<SearchJson | Validating>;
  /** The cells whose text or formula holds what's typed. */
  searchCells(query: string): Promise<CellSearchJson>;
  /** The form of the entity on a row; null when the row isn't an entity's. */
  form(sheet: SheetId, row: RowId): Promise<FormJson | null>;
  /** The form of the entity with an ID. */
  formById(id: string): Promise<FormJson | Validating>;
  /** The IDs a ref may be that hold what's typed, best first: for pickers. */
  idSuggestions(target: IdTarget, prefix: string, limit?: number): Promise<IdSuggestionsJson | Validating>;
  /** Several rows' forms, to edit them together: null for a row that isn't an entity's. */
  forms(rows: readonly { sheet: SheetId; row: RowId }[]): Promise<(FormJson | null)[]>;
  /** A page of a type's entities, as the entity page lists them. */
  entityList(type: string, q: EntityListQuery): Promise<EntityListJson | Validating>;
  /** A type view's columns and sheets. */
  typeView(type: string): Promise<TypeViewJson | Validating>;
  /** A page of a type view's rows. */
  typeRows(type: string, from: number, count: number): Promise<TypeRowsJson | Validating>;
  /** Where a new entity of a type goes in a pack. */
  placing(type: string, pack: PackId): Promise<PlacingJson | Validating>;
  /** What running a wizard would make, changing nothing; refused (an error) if it can't run. */
  wizardPreview(name: string, params: Record<string, unknown>, cursor?: WizardCursor): Promise<WizardReport | Validating>;
  /** A move reviewed: what's offered to move along, and the preview (MoveReview). No pack: the first the entities aren't all in. */
  moveReview(ids: readonly EntityName[], pack: string | null, opts: { sheet?: string; choices?: Record<string, boolean> }): Promise<MoveReview | Validating>;
  /** Entities that could move down the pack tree: in a pack and below, or anywhere. */
  moveSuggestions(pack: string | null): Promise<MoveSuggestion[] | Validating>;
  /** What applying an edited schema would do, changing nothing (the schema page); `issues`: the issues it adds and clears too, seconds on a large project. */
  schemaPreview(yaml: string, issues: boolean): Promise<SchemaPreview | Validating>;
  /** A rule checked on the project as an edited schema (`yaml`) would leave it (the rule form). */
  ruleCheck(rule: RuleDef, yaml?: string): Promise<RuleCheckJson>;
  /** The variants page (DESIGN §15.8): each dimension's values, their states and what depends on each. */
  variants(): Promise<VariantsJson | Validating>;
  /** What retiring a value would do, changing nothing; refused (an error) if it can't be retired. */
  retirePreview(dimension: string, value: string): Promise<RetireReport | Validating>;
  /** The experiments page (DESIGN §15.6): each experiment, its arms and what they change. */
  experiments(): Promise<ExperimentsJson | Validating>;
  /** What archiving an experiment would do, changing nothing: what it keeps and the fields it blocks. */
  archivePreview(experiment: string, winner: string): Promise<ArchiveReport | Validating>;
  /** The base cells experiment arms change on a sheet, and the rows they remove: outlined in the grid. */
  armMarks(sheet: SheetId): Promise<ArmMarkJson[]>;
  /** Where a row is now, 0-based, by its ID; null once it's gone. */
  rowPos(sheet: SheetId, row: RowId): Promise<number | null>;
  /** A locale's text for translators, as a file (DESIGN §15.5); `todo`: only what's missing or stale. */
  translations(locale: string, format: TranslatorFormat, todo: boolean): Promise<string>;
  /** What importing a translator's file would write and leave, changing nothing. */
  translationsPreview(locale: string, text: string, format?: TranslatorFormat): Promise<TranslationImport>;
}
