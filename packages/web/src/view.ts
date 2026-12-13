// What the features read (DESIGN §12.4 step 5), from either source: the project's outline
// (schema, packs, sheets, counts) and each sheet's rows, a window at a time. A local source
// works them out from the whole project, held here; a server source asks the server, which
// works them out with the same core code (core's api/view.ts).

import type { ArchiveReport, ArmMarkJson, EntityName, ExperimentsJson, RetireReport, TranslationImport, TranslatorFormat, VariantsJson } from "@thek42/sapwood-core";
import { cellIndex, outlineCounts, Sapwood, searchCellIndex, type CellIndex, sheetRows, validate, validationCounts, type CellSearchJson, type EntityListJson, type EntityListQuery, type FormJson, type PackId, type MoveReview, type MoveSuggestion, type RuleCheckJson, type RuleDef, type SchemaPreview, type PlacingJson, type TypeRowsJson, type WizardCursor, type WizardReport, type TypeViewJson, type IdSuggestionsJson, type IdTarget, type IdsAtJson, type RowId, type IssueRowsJson, type SearchJson, type IssueRowsQuery, type RefItemJson, type OutlineCounts, type Project, type RowJson, type SheetId, type ValidationProgress } from "@thek42/sapwood-core";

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

/** Reads answered from a project held here (validated in full at once: it's small). */
export class LocalReads implements Reads {
  private readonly project: () => Project;
  constructor(project: () => Project) {
    this.project = project;
  }
  private api(): Sapwood {
    const p = this.project();
    validate(p);
    return new Sapwood(p);
  }
  issues(q: IssueRowsQuery): Promise<IssueRowsJson | Validating> {
    return Promise.resolve(this.api().issueRows(q));
  }
  refs(id: string, type?: string): Promise<RefItemJson[] | Validating> {
    return Promise.resolve(this.api().refs(id, type));
  }
  idsAt(sheet: SheetId, row: number, col: number): Promise<IdsAtJson> {
    return Promise.resolve(new Sapwood(this.project()).idsAt(sheet, row, col));
  }
  search(query: string): Promise<SearchJson | Validating> {
    return Promise.resolve(this.api().search(query));
  }
  /** Every cell's text, gathered once per version of the project, so typing only filters it. */
  private cells: { of: Project; at: number; index: CellIndex } | null = null;
  searchCells(query: string): Promise<CellSearchJson> {
    const p = this.project();
    if (this.cells?.of !== p || this.cells.at !== p.changes) this.cells = { of: p, at: p.changes, index: cellIndex(p) };
    return Promise.resolve(searchCellIndex(p, this.cells.index, query));
  }
  form(sheet: SheetId, row: RowId): Promise<FormJson | null> {
    return Promise.resolve(this.api().formAt(sheet, row));
  }
  formById(id: string): Promise<FormJson | Validating> {
    return Promise.resolve(this.api().form(id));
  }
  idSuggestions(target: IdTarget, prefix: string, limit?: number): Promise<IdSuggestionsJson | Validating> {
    return Promise.resolve(this.api().idSuggestions(target, prefix, limit));
  }
  forms(rows: readonly { sheet: SheetId; row: RowId }[]): Promise<(FormJson | null)[]> {
    return Promise.resolve(this.api().formsAt(rows));
  }
  entityList(type: string, q: EntityListQuery): Promise<EntityListJson | Validating> {
    return Promise.resolve(this.api().entityList(type, q));
  }
  typeView(type: string): Promise<TypeViewJson | Validating> {
    return Promise.resolve(this.api().typeView(type));
  }
  typeRows(type: string, from: number, count: number): Promise<TypeRowsJson | Validating> {
    return Promise.resolve(this.api().typeRows(type, from, count));
  }
  placing(type: string, pack: PackId): Promise<PlacingJson | Validating> {
    return Promise.resolve(this.api().placing(type, pack));
  }
  wizardPreview(name: string, params: Record<string, unknown>, cursor?: WizardCursor): Promise<WizardReport | Validating> {
    return Promise.resolve().then(() => this.api().previewWizard(name, params, cursor ? { cursor } : {}));
  }
  moveReview(ids: readonly EntityName[], pack: string | null, opts: { sheet?: string; choices?: Record<string, boolean> }): Promise<MoveReview | Validating> {
    return Promise.resolve(this.api().reviewMove(ids, pack, opts));
  }
  moveSuggestions(pack: string | null): Promise<MoveSuggestion[] | Validating> {
    return Promise.resolve(this.api().suggestMoves(pack === null ? {} : { pack }));
  }
  schemaPreview(yaml: string, issues: boolean): Promise<SchemaPreview | Validating> {
    return Promise.resolve().then(() => (issues ? this.api().previewSchema(yaml) : new Sapwood(this.project()).previewSchema(yaml, { issues })));
  }
  ruleCheck(rule: RuleDef, yaml?: string): Promise<RuleCheckJson> {
    return Promise.resolve().then(() => new Sapwood(this.project()).checkRule(rule, yaml));
  }
  variants(): Promise<VariantsJson | Validating> {
    return Promise.resolve().then(() => this.api().variants());
  }
  retirePreview(dimension: string, value: string): Promise<RetireReport | Validating> {
    return Promise.resolve().then(() => this.api().previewRetire(dimension, value));
  }
  archivePreview(experiment: string, winner: string): Promise<ArchiveReport | Validating> {
    return Promise.resolve().then(() => this.api().previewArchive(experiment, winner));
  }
  experiments(): Promise<ExperimentsJson | Validating> {
    return Promise.resolve().then(() => this.api().experiments());
  }
  armMarks(sheet: SheetId): Promise<ArmMarkJson[]> {
    return Promise.resolve().then(() => new Sapwood(this.project()).armMarks(sheet));
  }
  rowPos(sheet: SheetId, row: RowId): Promise<number | null> {
    return Promise.resolve(new Sapwood(this.project()).rowPos(sheet, row));
  }
  translations(locale: string, format: TranslatorFormat, todo: boolean): Promise<string> {
    return Promise.resolve().then(() => new Sapwood(this.project()).translations(locale, { format, todo }));
  }
  translationsPreview(locale: string, text: string, format?: TranslatorFormat): Promise<TranslationImport> {
    return Promise.resolve().then(() => new Sapwood(this.project()).previewTranslations(locale, text, format === undefined ? {} : { format }));
  }
}

/** The outline of a project held here. */
export function localOutline(project: Project): Outline {
  const counted = outlineCounts(project);
  let counts: OutlineCounts | null = null;
  return {
    project,
    rows: (sheet) => counted.rows[sheet] ?? 0,
    types: counted.types,
    get counts() {
      return (counts ??= validationCounts(project, validate(project)));
    },
    validating: null,
  };
}

/** A sheet's rows worked out from a project held here, a chunk at a time as they're asked for. */
export class LocalRows implements SheetRows {
  private readonly chunks = new Map<number, RowJson[]>();
  private readonly project: Project;
  private readonly sheet: SheetId;
  readonly total: number;
  constructor(project: Project, sheet: SheetId) {
    this.project = project;
    this.sheet = sheet;
    this.total = project.wb.sheet(sheet).rows.length;
  }

  row(i: number): RowJson | null {
    if (i < 0 || i >= this.total) return null;
    const c = Math.floor(i / ROWS_CHUNK);
    let rows = this.chunks.get(c);
    if (!rows) {
      validate(this.project); // a project held here is validated in full at once: it's small
      rows = sheetRows(this.project, this.sheet, c * ROWS_CHUNK, ROWS_CHUNK).rows;
      this.chunks.set(c, rows);
    }
    return rows[i - c * ROWS_CHUNK] ?? null;
  }

  *loaded(): Iterable<[number, RowJson]> {
    for (const [c, rows] of this.chunks) for (let j = 0; j < rows.length; j++) yield [c * ROWS_CHUNK + j, rows[j]!];
  }
}

/** A project's outline and rows, worked out here, made again only when the project changes. */
export class LocalView {
  private at = -1;
  private held: Project | null = null;
  private o: Outline | null = null;
  private sheets = new Map<SheetId, LocalRows>();
  private readonly project: () => Project;
  readonly reads: Reads;
  constructor(project: () => Project) {
    this.project = project;
    this.reads = new LocalReads(project);
  }

  private fresh(): Project {
    const p = this.project();
    if (p.changes !== this.at || this.held !== p) {
      this.at = p.changes;
      this.held = p;
      this.o = null;
      this.sheets.clear();
    }
    return p;
  }

  get outline(): Outline {
    const p = this.fresh();
    return (this.o ??= localOutline(p));
  }

  sheetRows(sheet: SheetId): SheetRows {
    const p = this.fresh();
    let r = this.sheets.get(sheet);
    if (!r) this.sheets.set(sheet, (r = new LocalRows(p, sheet)));
    return r;
  }
}
