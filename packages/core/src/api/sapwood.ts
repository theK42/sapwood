// The project API (DESIGN §9.4): what the CLI, the HTTP API and the MCP server offer,
// over one in-memory project.
//
// Reads give entities as JSON. Writes are entity-level patches: a field is written to
// the cells the sheet's layout gives it (one cell, a struct's sub-columns, or a list's
// repeated columns), and every write is ops applied to the project, so it can be undone,
// recorded in a task, and rebased. A write that would replace a formula fails unless
// forced. Tasks, branches and landing are the server's (Phase 2); this is the layer under them.

import type { ColId, PackId, RowId, SheetId, SheetKind } from "../formula/model.ts";

import { type ExportFile, type ExportOptions, type JsonOut } from "../export/json.ts";

import { type VariantsJson } from "./variants.ts";
import { type RetirePlan } from "./retire.ts";
import type { TransformLoader } from "../export/plugins.ts";
import type { Doc } from "../ops/doc.ts";
import { type ExperimentState } from "../ops/doc.ts";

import { type ReachBreak } from "./move.ts";
import { type MoveSuggestion } from "./suggest.ts";

import { type RuleCheckJson, type SchemaPreview } from "./schemaPreview.ts";
import { type Op } from "../ops/ops.ts";

import { type RuleDef } from "../schema/model.ts";

import { type ResolvedSchema } from "../schema/resolve.ts";
import { type FieldColumns } from "../project/layout.ts";

import { type ValidationProgress } from "../project/validate.ts";

import { type TranslationLine, type TranslationLinesOptions, type TranslatorFormat } from "./translators.ts";
import { type SheetEdit } from "./sheetedit.ts";
import { type EntityListJson, type EntityListQuery, type PlacingJson, type TypeRowsJson, type TypeViewJson } from "./entities.ts";
import { type FormJson, type IdSuggestionsJson, type IdTarget } from "./form.ts";
import { type CellSearchJson, type SearchJson, type SearchLimits } from "./search.ts";
import { type IdsAtJson, type RefItemJson, type IssueRowsJson, type IssueRowsQuery, type OutlineJson, type RowsJson } from "./view.ts";

export type JsonValue = JsonOut;

/**
 * An entity as JSON (§9.4). Fields follow the schema's order; blank fields are left out.
 * A field computed by a formula is `{ "$value": …, "$formula": "=…" }`; one whose cell
 * doesn't parse is `{ "$invalid": <what the cell holds> }`. Refs are IDs.
 */
export interface EntityJson {
  $type: string;
  $id: string;
  /** Pack and sheet names. */
  $pack: string;
  $sheet: string;
  $active: boolean;
  /** Marked "don't suggest moving" (§7.4); absent when not. */
  $keepHere?: true;
  /** For an entity with no plain row (§15.3): where it exists, its rows' conditions. */
  $where?: string[];
  [field: string]: JsonValue;
}

/**
 * A singleton as JSON: its fields, from their field rows (§6.8), shaped like an entity's.
 * A struct split into rows (`.cost.amount`) reads as one object.
 */
export interface SingletonJson {
  $type: string;
  /** The pack it lives in. */
  $pack: string;
  [field: string]: JsonValue;
}

export type ApiErrorCode =
  | "not-found" // no entity with that ID, or no such sheet or pack
  | "ambiguous" // more than one entity (or sheet) matches
  | "exists" // the ID is taken (IDs are unique regardless of case)
  | "unknown-type"
  | "singleton" // singletons aren't entities: they have no ID
  | "unknown-field"
  | "no-column" // the sheet's layout for the type has no column for the field
  | "formula" // the field is computed by a formula; pass force to replace it
  | "bad-value"
  | "no-sheet" // a new entity's sheet can't be decided: say which
  | "bad-schema" // schema text that doesn't parse or resolve
  | "confirm" // the change turns cells holding data into scratch; pass force
  | "in-use"; // formulas elsewhere read what would be deleted: change them first

export class ApiError extends Error {
  readonly code: ApiErrorCode;
  constructor(code: ApiErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** The experiments (§15.6), as `experiments` reads them. */
export interface ExperimentsJson {
  experiments: {
    name: string;
    state: ExperimentState;
    /** Each arm besides control: how many entities it changes, adds and removes, and its sheets. */
    arms: { name: string; changed: number; added: number; removed: number; sheets: { id: SheetId; name: string }[] }[];
    /** Issues on its arms' sheets, overlaps with other live experiments among them. */
    errors: number;
    warnings: number;
    /**
     * Its state as landed on the branch, which players may have: null when it isn't on the
     * branch yet. Given by a server; absent where there are no branches.
     */
    landed?: ExperimentState | null;
  }[];
}

/**
 * A base cell an experiment arm changes, or the ID cell of an entity an arm removes (§15.6): the
 * grid outlines it, and its menu opens the arm's row.
 */
export interface ArmMarkJson {
  row: RowId;
  col: ColId;
  /**
   * On a base sheet: the arms changing the cell (or removing the row's entity), and the arm's row.
   * On an arm's sheet, marking each row's ID cell: its arm, `new` for an entity the base doesn't
   * have (with the row itself), else the base's row of the entity.
   */
  arms: { experiment: string; arm: string; state: ExperimentState; removed?: true; new?: true; sheet: SheetId; row: RowId }[];
}

/** What archiving an experiment would do (§15.6): each kept side, and the fields it will block. */
export interface ArchiveReport {
  experiment: string;
  /** The good side, landed in the base: an arm's name, or control. */
  winner: string;
  /** The sides kept as permanent overrides, control among them when an arm won. */
  sides: { name: string; changed: number; added: number; removed: number }[];
  /** `Type id.field`: each field no other experiment can change while it stands. */
  blocks: string[];
  moved: PromotedMove[];
}

/** An entity a promotion moved down to a pack (§7.4). */
export interface PromotedMove {
  id: string;
  type: string;
  pack: string;
}

/** One line of a patch file (`sapwood apply patch.jsonl`). */
/**
 * An entity named in a patch's list, or as where another goes: its ID, or its ID and type when
 * types may share the ID (§5.2: idScope).
 */
export type EntityName = string | { id: string; type: string };

export type Patch =
  /** `type`, on those naming an entity by ID: which type's, when types share the ID (§5.2). */
  /** `arm` (`priceTest/cheap`, §15.6): into that experiment arm rather than the base. */
  | { op: "set"; id: string; type?: string; fields: Record<string, JsonValue>; force?: boolean; arm?: string }
  | { op: "create"; type: string; fields: Record<string, JsonValue>; sheet?: string; pack?: string; after?: EntityName; arm?: string }
  | { op: "commentOut" | "uncomment"; id: string; type?: string }
  | { op: "delete"; id: string; type?: string; arm?: string }
  | { op: "setSingleton"; type: string; fields: Record<string, JsonValue>; force?: boolean }
  | { op: "createPack"; name: string; parent?: string }
  | { op: "createSheet"; name: string; pack?: string; kind?: SheetKind }
  | { op: "renamePack"; name: string; to: string }
  | { op: "movePack"; name: string; parent: string }
  | { op: "renameSheet"; name: string; to: string; pack?: string }
  | { op: "moveSheet"; name: string; to: string; pack?: string }
  | { op: "deleteSheet"; name: string; pack?: string }
  | { op: "deletePack"; name: string }
  | { op: "orderSheet"; name: string; after: string | null; pack?: string }
  | { op: "orderPack"; name: string; after: string | null }
  | { op: "moveEntities"; ids: EntityName[]; pack: string; sheet?: string }
  | { op: "runWizard"; wizard: string; params: Record<string, JsonValue>; cursor?: WizardCursor }
  /** One of the grid's edits, by position on the sheet (DESIGN §12.4 step 5). */
  | { op: "sheet"; sheet: string; pack?: string; edit: SheetEdit }
  /** A translator's file back in (§15.5): CSV or XLIFF 2.0, as `translations` gave it out. */
  | { op: "importTranslations"; locale: string; text: string; format?: TranslatorFormat }
  /** A new value of a dimension (§15.8): a new client version goes last. A Developer's. */
  | { op: "addVariantValue"; dimension: string; value: string }
  /** Deprecate a value, with an optional retire-after date (YYYY-MM-DD), or make it active again (§15.8). A Developer's. */
  | { op: "setVariantState"; dimension: string; value: string; state: "active" | "deprecated"; retireAfter?: string | null }
  /** Retire a value (§15.8): what holds only there goes; a client version must be the oldest. A Developer's. */
  | { op: "retireVariantValue"; dimension: string; value: string }
  /** A new experiment (§15.6), a draft, with its arms besides control. */
  | { op: "createExperiment"; name: string; arms: string[] }
  /** Change an experiment: its state, name, or arms (the whole list: a new name adds an arm, one left out goes with its changes). */
  | { op: "setExperiment"; experiment: string; state?: "draft" | "live"; name?: string; arms?: string[] }
  /** Write an arm into the base and end its experiment (§15.6). */
  | { op: "promoteArm"; experiment: string; arm: string }
  /** End an experiment, dropping its arms. */
  | { op: "discardExperiment"; experiment: string }
  /** Remediation (§15.6): the good side (an arm, or control) into the base, the others kept as permanent overrides. */
  | { op: "archiveExperiment"; experiment: string; winner: string }
  /** Start changing a base field in an arm: its row there, with the field as the base has it (`damage`, or an override, `damage@ios`). */
  | { op: "copyToArm"; arm: string; id: string; type?: string; field: string }
  /** Take back an arm's removal of an entity. */
  | { op: "restoreInArm"; arm: string; id: string; type?: string };

/** What importing a translator's file did (§15.5). Lists are of the first 200. */
export interface TranslationImport {
  locale: string;
  /** Translations written (new, changed, or confirmed: the same text for the source as it is now). */
  applied: number;
  /** The same text as now: up to date, or stale and not marked done by the translator. */
  unchanged: number;
  /** Lines with no translation in them. */
  empty: number;
  /** Translated from source text that has changed since: not applied. */
  sourceChanged: { id: string; field: string; where: string }[];
  sourceChangedCount: number;
  /** Lines naming no entity, or a field that isn't localized. */
  skipped: { id: string; field: string; where: string; why: string }[];
  skippedCount: number;
}

/** Where a wizard launched from a sheet inserts (`position: cursor`): the selected row, 1-based. */
export interface WizardCursor {
  sheet: string;
  pack?: string;
  row: number;
}

/** What a wizard's run made (DESIGN §9.3). */
export interface WizardReport {
  made: { id: string; type: string; sheet: string; cell: string }[];
  /** Sheets and packs it made first. */
  sheets: string[];
  packs: string[];
  /** Issues the run adds. */
  issues: IssueJson[];
}

/**
 * Where a new entity goes (DESIGN §9.3). The pack is the root unless given. With no sheet:
 * the only data sheet in the pack with a row of the type; with none or several, the sheet
 * named after the type, made if need be. It goes after the last row of its type there.
 */
export interface Placement {
  /** Sheet name. */
  sheet?: string;
  /** Pack name: the sheet is looked for there. */
  pack?: string;
  /** Put the row right after this entity's. */
  after?: EntityName;
}

export interface Change {
  ops: Op[];
  /** Applying these undoes the change. */
  inverse: Op[];
  /** Formulas that mention an ID the change renamed: left as they are, for the caller to review. */
  formulas: CellAddress[];
}

/** What `applySchema` did, beyond the change itself. `formulas` are those a rename left alone. */
export interface SchemaChange extends Change {
  /** Rules (by ID) whose expressions mention a renamed name: left as they are, for review. */
  rules: string[];
  /** Cells of removed fields that held data, scratch now (§5.9). */
  scratch: CellAddress[];
  /** What the text asked for that isn't applied, such as reordering. */
  notes: string[];
}

/** What moving entities to another pack does, or would do (DESIGN §7.4). */
export interface MoveReport {
  /** Each entity moved, and where it went. Ones already there are left out. */
  moved: { id: string; type: string; sheet: string; pack: string }[];
  /** Refs in the moved entities to entities the new pack can't reach: moving those along mends them. */
  needs: ReachBreak[];
  /** Refs to the moved entities from entities that won't reach them there: moving those along mends them. */
  breaks: ReachBreak[];
  /** Formulas that couldn't follow the move, and why. The rest were pointed at the new cells. */
  formulas: { cell: CellAddress; why: string }[];
  /** Cells of the moved rows outside any field, such as notes: they go with the old rows. */
  lost: CellAddress[];
  /** Issues the move adds. */
  issues: IssueJson[];
}

/** What retiring a value did, or would (§15.8): the retire dialog's preview. */
export interface RetireReport extends Omit<RetirePlan, "ops"> {
  dimension: string;
  value: string;
  /** Issues it adds whose formulas now read #REF!: what read something removed. */
  formulas: IssueJson[];
  /** Every issue it adds. */
  issues: IssueJson[];
}

/** Something offered to move along with the entities asked for (MoveReview). */
export interface MoveOffer {
  id: string;
  type: string;
  /** What `choices` names it by: `Type:id`. */
  key: string;
  why: string;
  /** Ticked unless untouched: what the moved ones refer to is; what refers to them isn't. */
  start: boolean;
}

/** A move reviewed (the move panel, DESIGN §7.4): what's offered to move along, and the preview with the ticked ones moving too. */
export interface MoveReview {
  /** The pack it goes to: the one asked for, or (none asked) the first the entities aren't all in. */
  pack: string;
  /** Every entity that would move: those asked for and the ticked offers. */
  all: { id: string; type: string }[];
  offers: MoveOffer[];
  report: MoveReport | null;
  /** Why it can't be done, if it can't. */
  error: string | null;
}

export interface CellAddress {
  sheet: string;
  /** A1 address, such as "C2". */
  cell: string;
}

/** What a cell holds, and where it is. */
export interface CellState extends CellAddress {
  /** As typed: a formula's text, else as shown. */
  input: string;
  shown: string;
}

/** A validation issue, located by names and an A1 address rather than stable IDs. */
export interface IssueJson {
  level: "error" | "warning";
  code: string;
  message: string;
  sheet?: string;
  /** The cell, or just the row number when the issue is about a whole row. */
  cell?: string;
  row?: number;
  entity?: { type: string; id: string | null };
}

/**
 * A page of validation's issues (DESIGN §12.4 step 4: an import with errors can have hundreds
 * of thousands): from `offset` (0), at most `limit` (ISSUES_PAGE), of one level or on sheets of
 * one name if asked.
 */
export interface IssuesQuery {
  offset?: number;
  limit?: number;
  level?: "error" | "warning";
  /** A sheet's name: issues on any sheet of that name. */
  sheet?: string;
}
/** The most issues a request over the wire may ask for at once (issuesQuery). */
export const MAX_ISSUES_PAGE = 5000;

/**
 * An IssuesQuery from a URL's query parameters (`offset`, `limit`, `level`, `sheet`), as the
 * server reads them: refused with a bad value, and `limit` at most MAX_ISSUES_PAGE.
 */
export function issuesQuery(params: Record<string, string | undefined>): IssuesQuery {
  const q: IssuesQuery = {};
  const count = (name: "offset" | "limit", max: number): void => {
    const v = params[name];
    if (v === undefined || v === "") return;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0) throw new ApiError("bad-value", `${name} must be a whole number of 0 or more: got ${JSON.stringify(v)}`);
    q[name] = Math.min(n, max);
  };
  count("offset", Number.MAX_SAFE_INTEGER);
  count("limit", MAX_ISSUES_PAGE);
  const level = params.level;
  if (level !== undefined && level !== "") {
    if (level !== "error" && level !== "warning") throw new ApiError("bad-value", `level must be error or warning: got ${JSON.stringify(level)}`);
    q.level = level;
  }
  if (params.sheet !== undefined && params.sheet !== "") q.sheet = params.sheet;
  return q;
}

/** The query parameters issuesQuery reads, for a URL: "" or "?…". */
export function issuesSearch(q: IssuesQuery): string {
  const p = new URLSearchParams();
  if (q.offset !== undefined) p.set("offset", String(q.offset));
  if (q.limit !== undefined) p.set("limit", String(q.limit));
  if (q.level !== undefined) p.set("level", q.level);
  if (q.sheet !== undefined) p.set("sheet", q.sheet);
  const s = p.toString();
  return s ? `?${s}` : "";
}

/** A long validation under way (DESIGN §12.4 step 4), instead of its result: how far it has got. */
export interface ValidatingJson {
  validating: ValidationProgress;
}

export interface ValidationJson {
  /** Errors and warnings in all, whatever the page. */
  errors: number;
  warnings: number;
  /** Issues the query matches, in all. */
  total: number;
  /** Where this page starts among them. */
  offset: number;
  issues: IssueJson[];
  /** Where the next page starts, if there's more. */
  next?: number;
}

export interface QueryOptions {
  /** Keep the entities this returns true for. */
  where?: (e: EntityJson) => boolean;
  /** Pack name. */
  pack?: string;
  /** Include commented-out entities too. */
  inactive?: boolean;
  /** As this locale sees them (§15.5): see Sapwood.get. */
  locale?: string;
  /** As this variant sees them (§15.7), those that exist there: see Sapwood.get. */
  variant?: string;
}

/** The most rows one read of a sheet gives (Sapwood.rows). */
export const ROWS_PAGE = 1000;

/**
 * A project's methods, as a server, the CLI and the web app call them: the Rust core's project
 * (RustSapwood) has them, its answers in these types.
 */
export interface Sapwood {
    /** The document: the project's truth, for storing or for rebasing ops against. */
    get doc(): Doc;
    /** The schema as resolved: what the project is read by. */
    get resolved(): ResolvedSchema;
    /** What goes into the IDs of rows, columns and sheets it makes, so that two tasks making them at once don't make the same. */
    get idSalt(): string;
    set idSalt(salt: string);
    /** Ops applied as they are, all or none, not as a change to undo: what undoes them. */
    advance(ops: readonly Op[]): Op[];
    /** The schema as YAML text. */
    schemaYaml(): string;
    /**
     * One entity by ID (exact, as refs match). Commented-out entities are found too. With a
     * `locale` (§15.5), as that locale sees it: each localized field's text resolved through the
     * locale's fallbacks, and no `field@locale` translations or `$stale`. With a `variant` (§15.7,
     * `ios,1.4`, which may name a locale too), as that variant's export has it: each field's
     * value where its overrides are applied, no `field@condition` overrides or `$where`, and
     * `$variant` saying which; not-found where the entity doesn't exist.
     */
    get(id: string, opts?: {
        locale?: string;
        type?: string;
        variant?: string;
    }): EntityJson;
    /** Entities of a type, or of every type with a trait, in document order. Active ones unless `inactive`. */
    query(typeOrTrait: string, opts?: QueryOptions): EntityJson[];
    /**
     * A singleton's fields, read from its active field rows. With two active rows for a field
     * (a validation error), the first is shown.
     */
    singleton(type: string): SingletonJson;
    /** Validation's counts, and a page of its issues (IssuesQuery): only the page is described. */
    validate(q?: IssuesQuery): ValidationJson;
    /**
     * Validation without waiting on a long one (one that reads many rows: the first, or after a
     * schema change touching a type with many): as validate gives it if it's up to date or a
     * little reading brings it up to date; else the long validation is run for about `ms` (enough
     * for a small project to finish), and how far it has got is given, unless that finished it. A
     * server runs the rest between requests (validateSlice).
     */
    tryValidate(q?: IssuesQuery, ms?: number): ValidationJson | ValidatingJson;
    /** Whether validating now would read many rows (see tryValidate). */
    validationDue(): boolean;
    /** While a long validation is due, how far it has got; else null. For reads that would wait on it (previews: their issues). */
    waitingOnValidation(): {
        validating: ValidationProgress;
    } | null;
    /** Run a long validation that's due for about `ms`: how far it has got, or null once it's done (or none was due). */
    validateSlice(ms: number): ValidationProgress | null;
    /**
     * What the web app reads (DESIGN §12.4 step 5): the project without its rows, with counts.
     * Validation's counts only if it's up to date: while a long one is due, how far it has got.
     */
    outline(): OutlineJson;
    /** Rows `from` to `from + count` (0-based, at most ROWS_PAGE) of a sheet, by its ID, as the grid shows them. */
    rows(sheet: SheetId, from: number, count: number): RowsJson;
    /**
     * A page of the issues as the issues panel lists them (`issueRows`): in the pack tree's
     * order, where each is as the grid counts, `sheet` by its ID. While a long validation is
     * due, how far it has got instead.
     */
    issueRows(q?: IssueRowsQuery): IssueRowsJson | {
        validating: ValidationProgress;
    };
    /**
     * Where an ID is defined and used, as the references panel lists them (`refItems`). While a
     * long validation is due, how far it has got instead: the rows to read come from it; with
     * `wait`, the validation is run through first (the CLI and MCP, which can't come back for it).
     */
    refs(id: string, type?: string, opts?: {
        wait?: boolean;
    }): RefItemJson[] | {
        validating: ValidationProgress;
    };
    /** What a cell, by position (0-based), defines and names (`idsAt`). */
    idsAt(sheet: SheetId, row: number, col: number): IdsAtJson;
    /**
     * Types, sheets and entities by name, best first (`searchNames`). While a long validation is
     * due, how far it has got instead: the entities come from it.
     */
    search(query: string, limits?: Partial<SearchLimits>): SearchJson | {
        validating: ValidationProgress;
    };
    /** The cells whose text or formula holds every word of `query` (`searchCells`). */
    searchCells(query: string, limit?: number): CellSearchJson;
    /** `searchCells` a slice at a time: it yields where it can pause (`cellSearch`). */
    cellSearch(query: string, limit?: number): Generator<void, CellSearchJson>;
    /** Where a row is now, 0-based, by its ID; null once it's gone. */
    rowPos(sheet: SheetId, row: RowId): number | null;
    /** The form of the entity on a row, by the row's ID (`formAt`); null when the row isn't an entity's. */
    formAt(sheet: SheetId, row: RowId): FormJson | null;
    /**
     * The form of the entity with an ID (`formById`). While a long validation is due, how far it
     * has got instead: where the ID is comes from it.
     */
    form(id: string, type?: string): FormJson | {
        validating: ValidationProgress;
    };
    /** The IDs a ref may point at holding `prefix`, best first (`idSuggestions`); while a long validation is due, how far it has got. */
    idSuggestions(target: IdTarget, prefix: string, limit?: number): IdSuggestionsJson | {
        validating: ValidationProgress;
    };
    /** A page of a type's entities as the entity page lists them (`entityList`); while a long validation is due, how far it has got. */
    entityList(type: string, q?: EntityListQuery): EntityListJson | {
        validating: ValidationProgress;
    };
    /** A type view's columns and sheets (`typeView`); while a long validation is due, how far it has got. */
    typeView(type: string): TypeViewJson | {
        validating: ValidationProgress;
    };
    /** Rows `from` to `from + count` (at most ROWS_PAGE) of a type view (`typeRows`); while a long validation is due, how far it has got. */
    typeRows(type: string, from: number, count: number): TypeRowsJson | {
        validating: ValidationProgress;
    };
    /** Where a new entity of a type goes in a pack, by its ID (`placing`). */
    placing(type: string, pack: PackId): PlacingJson | {
        validating: ValidationProgress;
    };
    /** Several rows' forms (`formsAt`), at most ROWS_PAGE. */
    formsAt(rows: readonly {
        sheet: SheetId;
        row: RowId;
    }[]): (FormJson | null)[];
    /** JSON export (§10). Refuses with validation errors unless `allowInvalid`. */
    export(opts?: ExportOptions): ExportFile[];
    /** JSON export (§10) with the schema's export plugins run (§10.4), their code found by `load` (node.ts transformLoader). */
    exportWith(load: TransformLoader, opts?: ExportOptions): Promise<ExportFile[]>;
    /** A locale's text for translators (§15.5), as lines: every localized field with source text. */
    translationLines(locale: string, opts?: TranslationLinesOptions): TranslationLine[];
    /** A locale's text for translators (§15.5), as a file: CSV, or XLIFF 2.0. */
    translations(locale: string, opts?: TranslationLinesOptions & {
        format?: TranslatorFormat;
    }): string;
    /**
     * A translator's file back in (§15.5), as one change: each translation whose source is still
     * the base text's is written, with that text as its basis. One made from text that has
     * changed since is listed, not applied; so are lines naming no entity or field.
     */
    importTranslations(locale: string, text: string, opts?: {
        format?: TranslatorFormat;
    }): Change & {
        report: TranslationImport;
    };
    /** What importTranslations would do with a file, changing nothing. */
    previewTranslations(locale: string, text: string, opts?: {
        format?: TranslatorFormat;
    }): TranslationImport;
    /**
     * Set fields of an entity: `{ cooldown: 0.4, projectiles: ["BlasterBolt"] }`. Null clears
     * a field. `{ "$formula": "=…" }` writes a formula. `$id` renames the entity, rewriting
     * refs to it (formulas that mention it are listed, not rewritten); `$active` comments it
     * out or back in. Replacing a formula needs `force`.
     */
    set(id: string, fields: Record<string, JsonValue>, opts?: {
        force?: boolean;
        type?: string;
    }): Change;
    /**
     * How a field of a type sits in a sheet's columns (§6.3, §6.4): one whole cell, a struct
     * split into a column per sub-field, or a list spread over N columns. Every row of the type
     * on the sheet, commented out or not, keeps its value, moved to the new columns. Columns
     * are added after the field's last one as needed; ones it no longer uses are deleted when
     * nothing else is in them, and left as they are otherwise. Refused when a row's value is a
     * formula or doesn't read (fix those first), or a list is longer than the columns asked for.
     */
    setColumns(sheet: string, type: string, field: string, to: FieldColumns, where?: {
        pack?: string;
    }): Change;
    /**
     * Add a translation or override column for a field of a type on a sheet (§15.2, §15.5):
     * `displayName@fr`, `price@ios`, `price@clientVersion>=1.4`, placed just after the field's columns. Its
     * cells start blank, which is no translation and no override. Refused if the sheet has it.
     */
    addVariantColumn(sheet: string, type: string, spec: string, where?: {
        pack?: string;
    }): Change;
    /**
     * One of the grid's edits, by 0-based position on a sheet as it is now (typing, pasting,
     * filling, formats, inserting, deleting and moving rows and columns, how a field sits in the
     * columns), as the web app makes it, here or on the server (DESIGN §12.4 step 5).
     */
    editSheet(sheet: string, edit: SheetEdit, where?: {
        pack?: string;
    }): Change;
    /** Add an entity: `fields` must include `$id`. See Placement for where it goes. */
    create(type: string, fields: Record<string, JsonValue>, where?: Placement): Change;
    /**
     * Set fields of a singleton, as `set` does for an entity. A field with a row is written in
     * column B; a struct split into rows is written row by row. A field with no row yet gets one,
     * appended to the singleton's block; with no block, a block is added on the pack's only data
     * sheet (unless it's named after another type), or else on the sheet named after the
     * singleton, created if need be. Null clears a field's value.
     */
    setSingleton(type: string, fields: Record<string, JsonValue>, opts?: {
        force?: boolean;
    }): Change;
    /**
     * Apply an edited schema file (`sapwood schema apply`, §5.8): the differences from the
     * current schema become schema ops, in one change. Items are matched by ID; one written
     * without an ID matches the item of the same name in the same place. A name changed under
     * the same ID is a rename that rewrites cells (§8.2), as is an enum member renamed in
     * place. Removing fields whose cells hold data needs `force`.
     */
    applySchema(yaml: string, opts?: {
        force?: boolean;
    }): SchemaChange;
    /** The variants page (§15.8): each dimension's values, their states, and what depends on each. */
    variants(opts?: {
        today?: string;
    }): VariantsJson;
    /**
     * Add a value to a dimension (§15.8). A client version goes last: overrides "from" earlier
     * ones already cover it. A new platform or locale sees the base values, or its fallbacks.
     * A retired value may come back this way, with none of what retiring removed.
     */
    addVariantValue(dimension: string, value: string): Change;
    /** Deprecate a value (§15.8), with a date after which it may be retired, or make it active again. */
    setVariantState(dimension: string, value: string, state: "active" | "deprecated", opts?: {
        retireAfter?: string | null;
    }): Change;
    /**
     * Retire a value (§15.8), in one change: overrides and rows that hold only there go, and the
     * entities that existed only there; for the oldest client version, bounds from the next one
     * on are dropped, and overrides that then hold everywhere become the base values; for a
     * locale, its translations go. The value is listed as retired in the schema. A dimension
     * keeps two values at least: past that, remove it from the schema instead.
     */
    retireVariantValue(dimension: string, value: string): Change & {
        report: RetireReport;
    };
    /** What retireVariantValue would do, without doing it: the retire dialog's preview. */
    previewRetire(dimension: string, value: string): RetireReport;
    /** The experiments, each with its state and arms, and what each arm changes. */
    experiments(): ExperimentsJson;
    /** A new experiment, a draft, with these arms besides control. */
    createExperiment(name: string, arms: string[]): Change;
    /**
     * Change an experiment: its state (draft or live), name, or arms. `arms` is the whole list:
     * a name it doesn't have yet adds an arm; one it leaves out is taken away with its changes.
     */
    setExperiment(name: string, opts: {
        state?: "draft" | "live";
        name?: string;
        arms?: string[];
    }): Change;
    /** Discard an experiment (§15.6): its arms and their changes go; history keeps them. */
    discardExperiment(name: string): Change;
    /**
     * Promote an arm (§15.6): its changes written into the base, its removals deleted, its new
     * entities made in the root pack, then the experiment ended, all as one change. Refused while
     * validation finds errors in the arm, so what lands is what was checked.
     */
    promoteArm(experiment: string, arm: string): Change & {
        moved: PromotedMove[];
    };
    /**
     * Promote and archive (§15.6): remediation for an experiment that has to keep running after its
     * good side is known. The good side (an arm, or control) becomes the base; every other side is
     * frozen against the base as it was, so its players see what they saw; the experiment is
     * archived, exported and checked as a live one. Control, when another side wins, becomes an arm
     * named control. Promote and discard stay the normal endings.
     */
    archiveExperiment(experiment: string, winner: string): Change & {
        moved: PromotedMove[];
    };
    /**
     * What archiveExperiment would do, without doing it: the confirmation's list. `blocks` is each
     * field the archived experiment will change, which no other experiment can change while it stands.
     */
    previewArchive(experiment: string, winner: string): ArchiveReport;
    /** Set fields of an entity in an arm (§15.6): `field@ios` in its `@ios` row; null takes a change back. */
    setInArm(spec: string, id: string, fields: Record<string, JsonValue>, opts?: {
        force?: boolean;
        type?: string;
    }): Change;
    /**
     * Start changing a base field in an arm (§15.6): the entity's row there, with the field as the
     * base has it, to edit in the arm's sheet. A blank field gives the row alone.
     */
    copyToArm(spec: string, id: string, field: string, opts?: {
        type?: string;
    }): Change;
    /** A new entity in an arm (§15.6): it exists only there, in the root pack. */
    createInArm(spec: string, type: string, fields: Record<string, JsonValue>): Change;
    /** Remove an entity in an arm (§15.6): its `-Weapon` row. Its changes there go; an entity new in the arm just goes. */
    removeInArm(spec: string, id: string, opts?: {
        type?: string;
    }): Change;
    /** Take back an arm's removal of an entity (§15.6): its `-Weapon` rows go, and the arm has it as the base does. */
    restoreInArm(spec: string, id: string, opts?: {
        type?: string;
    }): Change;
    /** An entity as an arm has it (§15.6): the base's, with the arm's changes; `$arm` says which, `$changed` what. */
    getInArm(spec: string, id: string, opts?: {
        type?: string;
    }): EntityJson;
    /** What experiment arms change on a base sheet (§15.6), cell by cell. */
    armMarks(sheet: SheetId): ArmMarkJson[];
    commentOut(id: string, opts?: {
        type?: string;
    }): Change;
    uncomment(id: string, opts?: {
        type?: string;
    }): Change;
    /** Delete an entity's row. Refs to it break, and validation says where. */
    delete(id: string, opts?: {
        type?: string;
    }): Change;
    /**
     * Make a pack (DESIGN §7.1) under root, or under the pack `parent` names. Pack names are
     * unique. Its sheets' entities may refer to its own and its ancestors' (§7.2).
     */
    createPack(name: string, parent?: string): Change;
    /** Rename a pack. Formulas name packs by stable ID, so they keep working, shown with the new name. */
    renamePack(name: string, to: string): Change;
    /**
     * Move a pack, with its sheets and sub-packs, under another pack (§7.1). What its entities
     * and formulas may refer to changes with it (§7.2): refs or formulas that no longer reach
     * show as issues.
     */
    movePack(name: string, parent: string): Change;
    /** Rename a sheet. Formulas refer to it by stable ID, so they keep working, shown with the new name. */
    renameSheet(name: string, to: string, where?: {
        pack?: string;
    }): Change;
    /**
     * Move a sheet to another pack. Its entities are then that pack's (§7.2): refs to them, and
     * formulas reading the sheet, that no longer reach show as issues.
     */
    moveSheet(name: string, to: string, where?: {
        pack?: string;
    }): Change;
    /**
     * Delete a sheet and everything on it, as one change (undo brings it all back). Refused while
     * formulas on other sheets read it: those would have nothing to read, so change them first.
     * Refs to its entities from elsewhere show as issues.
     */
    deleteSheet(name: string, where?: {
        pack?: string;
    }): Change;
    /**
     * Delete a pack with its sheets and its packs, as one change (undo brings them back). Not
     * the root. Refused while formulas outside it read its sheets.
     */
    deletePack(name: string): Change;
    /** Cells outside `sheets` whose formulas read a cell or range on one of them. */
    formulasReading(sheets: Set<SheetId>): CellAddress[];
    /** Put a sheet right after another of its pack (by name), or first with `after: null`. */
    orderSheet(name: string, after: string | null, where?: {
        pack?: string;
    }): Change;
    /** Put a pack right after another with the same parent (by name), or first with `after: null`. */
    orderPack(name: string, after: string | null): Change;
    /**
     * Move entities to another pack (DESIGN §7.4), each onto the sheet there that a new entity
     * of its type would go on (§9.3), or the sheet named, after the last of its type. One change.
     * Every cell of a field goes with it, formats too; formulas pointing at those cells, here or
     * anywhere, are pointed at the new ones, and formulas in the moved rows likewise. The report
     * says what didn't follow, and what the move puts out of reach. An entity already on the
     * sheet it would go to is left as it is.
     */
    moveEntities(ids: readonly EntityName[], pack: string, opts?: {
        sheet?: string;
    }): Change & {
        report: MoveReport;
    };
    /**
     * Entities that could move down the pack tree (DESIGN §7.4): everything using them is in
     * one branch below them. Each with the lowest pack all its users reach. Ones marked
     * `$keepHere` aren't suggested. `pack` limits it to that pack and its sub-packs.
     */
    suggestMoves(opts?: {
        pack?: string;
    }): MoveSuggestion[];
    /**
     * Run a wizard (DESIGN §9.3) with these parameters: the packs and sheets its steps make (if
     * they aren't there), then its rows, contiguous, on its sheet (made if it says `create`): at
     * the end, after its last run there (`afterLastGroup`), or at the selected row (`cursor`, with
     * `opts.cursor`), with `spacing` blank rows before them. One change. Refused, saying why, when
     * a parameter doesn't do, or an ID it would make exists.
     */
    runWizard(name: string, params: Record<string, unknown>, opts?: {
        cursor?: WizardCursor;
    }): Change & {
        report: WizardReport;
    };
    /** What runWizard would make, without making it. */
    previewWizard(name: string, params: Record<string, unknown>, opts?: {
        cursor?: WizardCursor;
    }): WizardReport;
    /**
     * What applying an edited schema would do (the schema page's preview, DESIGN §5.8), changing
     * nothing: applied (with force) as a trial, and its issues compared with validation's now.
     */
    previewSchema(yaml: string, opts?: {
        issues?: boolean;
    }): SchemaPreview;
    /**
     * previewSchema a step at a time (DESIGN §12.4 step 5): each step is short but for applying
     * the schema and taking it back, so a server can answer other requests between them, but
     * not with this project, which is mid-trial between steps. Returned early (`return()`), it
     * takes the trial back.
     */
    previewSchemaSteps(yaml: string, opts?: {
        issues?: boolean;
    }): Generator<void, SchemaPreview, void>;
    /**
     * A rule checked (the rule form, DESIGN §5.7): on the project as an edited schema would leave
     * it, as a trial, when `yaml` changes more than rules and wizards (which change no data);
     * else, or if the text doesn't apply, on the project as it is.
     */
    checkRule(rule: RuleDef, yaml?: string): RuleCheckJson;
    /** checkRule a step at a time, as previewSchemaSteps: nothing else may use the project until it's done. */
    checkRuleSteps(rule: RuleDef, yaml?: string): Generator<void, RuleCheckJson, void>;
    /** What moveEntities would do, without doing it. */
    previewMove(ids: readonly EntityName[], pack: string, opts?: {
        sheet?: string;
    }): MoveReport;
    /**
     * A move reviewed, as the move panel shows it: what the entities refer to that the pack
     * can't reach is offered to move along, ticked; what refers to them and would lose them is
     * offered, not ticked; `choices` ticks or unticks offers by their `key`. The preview moves
     * the ticked ones too, and what they refer to is offered in turn.
     */
    reviewMove(ids: readonly EntityName[], pack: string | null, opts?: {
        sheet?: string;
        choices?: Record<string, boolean>;
    }): MoveReview;
    /** Make an empty sheet in a pack (root unless named): a data sheet, or a scratch one. Names are unique in a pack. */
    createSheet(name: string, opts?: {
        pack?: string;
        kind?: SheetKind;
    }): Change;
    /** Apply patches in order, all or nothing, as one change (one undo step). */
    /** Patches, as one change: one alone gives what its method does, report and all. */
    apply(patches: readonly Patch[]): Change;
    /** Apply ops directly (DESIGN §8.1), as one change. */
    applyOps(ops: readonly Op[]): Change;
    /** Undo the last change. False when there is nothing to undo. */
    undo(): boolean;
    redo(): boolean;
    /** A cell by stable IDs: where it is, by its sheet's name and A1 address, and what it holds as typed (a formula's text) and as shown. Null where it isn't. */
    cell(sheet: SheetId, row: RowId, col: ColId): CellState | null;
    /** A cell by its sheet's name and A1 address, from stable IDs. */
    address(sheet: SheetId, row: RowId, col: ColId): CellAddress;
}
