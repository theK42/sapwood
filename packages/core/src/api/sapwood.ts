// The project API (DESIGN §9.4): what the CLI, the HTTP API and the MCP server offer,
// over one in-memory project.
//
// Reads give entities as JSON. Writes are entity-level patches: a field is written to
// the cells the sheet's layout gives it (one cell, a struct's sub-columns, or a list's
// repeated columns), and every write is ops applied to the project, so it can be undone,
// recorded in a task, and rebased. A write that would replace a formula fails unless
// forced. Tasks, branches and landing are the server's (Phase 2); this is the layer under them.

import type { Content, Literal } from "../formula/content.ts";
import type { ColId, PackId, RowId, SheetId, SheetKind } from "../formula/model.ts";
import { numberToCol } from "../formula/parse.ts";
import { display } from "../formula/values.ts";
import { exportJson, exportJsonWith, valueJson, type ExportFile, type ExportOptions, type JsonOut } from "../export/json.ts";
import { existsIn, layered, layerIn, parseVariant, type Variant } from "../export/variants.ts";
import { variantsJson, type VariantsJson } from "./variants.ts";
import { retireOps, RetireError, type RetirePlan } from "./retire.ts";
import type { TransformLoader } from "../export/plugins.ts";
import type { Doc } from "../ops/doc.ts";
import { cellKey, cloneDoc, isLive, liveIds, OpError, siblingBefore, splitCellKey, type ArmDoc, type ExperimentDoc, type ExperimentState } from "../ops/doc.ts";
import type { Expr } from "../formula/bind.ts";
import type { SavedValue } from "../formula/engine.ts";
import { entitiesWithId, followMove, moveReach, readsMoved, type Moved, type ReachBreak } from "./move.ts";
import { suggestMoves, type MoveSuggestion } from "./suggest.ts";
import { planWizard } from "./wizard.ts";
import { describeSchemaOps, issuesMinus, NO_PREVIEW, PREVIEW_ISSUES, ruleCheckJson, type RuleCheckJson, type SchemaPreview } from "./schemaPreview.ts";
import { applyOp, undoAll, type Op } from "../ops/ops.ts";
import { renameFieldMentions, renameIdFormulas, renameMemberMentions, renameTypeMentions, type Mention } from "../ops/rename.ts";
import { isSection, schemaNodes } from "../ops/schema.ts";
import { schemaChanges, schemaRemovals, schemaRenames } from "../ops/schemaDiff.ts";
import { formatSchema, parseSchema } from "../schema/yaml.ts";
import { autoId, type DimensionDef, type FieldDef, type FieldType, type RuleDef, type Schema } from "../schema/model.ts";
import type { SchemaIssue } from "../schema/yaml.ts";
import { idClash, ofTypes, resolveSchema, type ResolvedSchema, type ResolvedType } from "../schema/resolve.ts";
import { canSplit, canSpread, fieldColumns, isLocaleSpec, keptOverlays, overrideColumns, readOverride, sheetLayout, translationColumns, translationProblem, type FieldColumns, type Layout, type LayoutColumn } from "../project/layout.ts";
import { docFromRowLines, loadProject, type ProjectDef } from "../project/load.ts";
import { Project, type Edit, type Entity, type Issue, type SingletonEntry } from "../project/project.ts";
import { classify, type RowClass } from "../project/rows.ts";
import { checkRuleSteps as checkRuleOn, drain, heldAnyCase, heldTypeRows, heldWithId, longValidationDue, keepValidation, putBackValidation, releaseValidation, validate, validationProgress, validationSlice, type HeldRow, type ValidationProgress } from "../project/validate.ts";
import { parseCell, parseJson } from "../project/values.ts";
import { basisOf, isStale, localizedFields, resolveText, rowTranslations, sourceText, translationValue, withBasis } from "../project/translations.ts";
import { entityOverrides, isStaleOverride, mainRow, overridden, overrideRowLayers, rowCondition, rowOverrides, rowsWhere, sameRowCondition, staleMessage, valueBasis, type Override } from "../project/overrides.ts";
import { contains, formatCondition, intersect, isEverywhere, parseCondition, sameCondition, type Condition } from "../schema/condition.ts";
import { linesToCsv, linesToXliff, returnedLines, translationLines, type TranslationLine, type TranslationLinesOptions, type TranslatorFormat } from "./translators.ts";
import { SheetEditor, type SheetEdit } from "./sheetedit.ts";
import { entityList, formsAt, placing, typeRows, typeView, type EntityListJson, type EntityListQuery, type PlacingJson, type TypeRowsJson, type TypeViewJson } from "./entities.ts";
import { formAt, formById, idSuggestions, type FormJson, type IdSuggestionsJson, type IdTarget } from "./form.ts";
import { cellSearch, searchCells, searchNames, SEARCH_LIMITS, type CellSearchJson, type SearchJson, type SearchLimits } from "./search.ts";
import { idsAt, refItems, type IdsAtJson, type RefItemJson, issueRows, type IssueRowsJson, type IssueRowsQuery, outlineJson, sheetRows, type OutlineJson, type RowsJson } from "./view.ts";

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

/** No other rows: an entity read alone. */
const NO_ROWS: ReadonlyMap<string, Entity[]> = new Map();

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

/** Issues listed at once unless more or fewer are asked for. */
export const ISSUES_PAGE = 500;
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

const META = new Set(["$type", "$id", "$pack", "$sheet", "$active", "$keepHere", "$stale", "$confirmed", "$where"]);
/** How long each step of a long validation runs in previewSchemaSteps and checkRuleSteps. */
const VALIDATION_STEP_MS = 20;

/** Schema text, and its problems: what doesn't read, or, when it all reads, what doesn't hold together. */
function checkSchemaText(yaml: string, existing?: Schema): { schema: Schema; bad: SchemaIssue[] } {
  const { schema, issues } = parseSchema(yaml, existing ? { existing } : {});
  return { schema, bad: issues.length ? issues : resolveSchema(schema).issues };
}

const badSchema = (bad: SchemaIssue[]): ApiError =>
  new ApiError("bad-schema", `The schema has problems:\n${bad.map((i) => `- ${i.path ? `${i.path}: ` : ""}${i.message}`).join("\n")}`);

/** The most rows one read of a sheet gives (Sapwood.rows). */
export const ROWS_PAGE = 1000;

/** A schema text refused, as the preview says it: "The schema has problems:\n- a\n- b", or one message. */
function problemsOf(e: ApiError): SchemaPreview {
  const lines = e.message.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2));
  return { ...NO_PREVIEW, problems: lines.length ? lines : [e.message] };
}

export class Sapwood {
  readonly project: Project;
  private done: Change[] = [];
  private undone: Change[] = [];
  /** Columns a write being planned had to add first (see growColumns). */
  private grown: { ops: Op[]; inverses: Op[][] } | null = null;
  /**
   * Where the last entity created went (by where it was asked to go: its type, sheet and pack),
   * while nothing has changed since (`changes`, the project's count): the next made the same way
   * goes right after it, as placement would put it. Entities made one after another, as a long
   * patch makes them, aren't each placed by reading the rows of the type again.
   */
  private lastMade: { key: string; sheet: SheetId; row: RowId; changes: number } | null = null;
  private made: { key: string; sheet: SheetId; row: RowId } | null = null;

  constructor(project: Project) {
    this.project = project;
  }

  /** A project from schema YAML and a project definition (see loadProject). A schema with problems loads as far as it can. */
  static load(schemaYaml: string, def: ProjectDef | string): Sapwood {
    return new Sapwood(loadProject(schemaYaml, def).project);
  }

  /**
   * A new project, as `load`, but refusing a schema with problems (`bad-schema`), as
   * `applySchema` does: for `init`, where a problem let through would be saved, and then no
   * longer said.
   */
  static loadChecked(schemaYaml: string, def: ProjectDef | string): Sapwood {
    const { bad } = checkSchemaText(schemaYaml);
    if (bad.length) throw badSchema(bad);
    return Sapwood.load(schemaYaml, def);
  }

  /** A new project from the rows form (docFromRowLines), refusing a schema with problems as `loadChecked` does. */
  static loadRowsChecked(schemaYaml: string, lines: Iterable<string>): Sapwood {
    return Sapwood.fromDoc(Sapwood.rowsDocChecked(schemaYaml, lines));
  }

  /** The document of the rows form (docFromRowLines), refusing a schema with problems, without building its project. */
  static rowsDocChecked(schemaYaml: string, lines: Iterable<string>): Doc {
    const { bad } = checkSchemaText(schemaYaml);
    if (bad.length) throw badSchema(bad);
    return docFromRowLines(schemaYaml, lines).doc;
  }

  /** A project from a document; `saved` as Project.fromDoc takes it. */
  static fromDoc(doc: Doc, saved?: (sheet: SheetId) => Iterable<SavedValue> | undefined): Sapwood {
    return new Sapwood(Project.fromDoc(doc, saved));
  }

  /** The document: the project's truth, for storing or for rebasing ops against. */
  get doc(): Doc {
    return this.project.doc;
  }

  /** The schema as resolved: what the project is read by. */
  get resolved(): ResolvedSchema {
    return this.project.schema;
  }

  /** What goes into the IDs of rows, columns and sheets it makes, so that two tasks making them at once don't make the same. */
  get idSalt(): string {
    return this.project.wb.idSalt;
  }
  set idSalt(salt: string) {
    this.project.wb.idSalt = salt;
  }

  /** Ops applied as they are, all or none, not as a change to undo: what undoes them. */
  advance(ops: readonly Op[]): Op[] {
    return this.project.apply(ops);
  }

  /** The schema as YAML text. */
  schemaYaml(): string {
    return formatSchema(this.project.doc.schema);
  }

  // ------------------------------------------------------------ reads

  /**
   * One entity by ID (exact, as refs match). Commented-out entities are found too. With a
   * `locale` (§15.5), as that locale sees it: each localized field's text resolved through the
   * locale's fallbacks, and no `field@locale` translations or `$stale`. With a `variant` (§15.7,
   * `ios,1.4`, which may name a locale too), as that variant's export has it: each field's
   * value where its overrides are applied, no `field@condition` overrides or `$where`, and
   * `$variant` saying which; not-found where the entity doesn't exist.
   */
  get(id: string, opts: { locale?: string; type?: string; variant?: string } = {}): EntityJson {
    const { variant, locale } = this.readAs(opts);
    const e = this.find(id, opts.type);
    let j = this.entityJson(e);
    if (variant) {
      const r = this.inVariant(e, j, variant);
      if (!r) throw new ApiError("not-found", `${id} doesn't exist in ${variant.name}: it exists ${(j.$where as string[] | undefined)?.join(" or ") ?? "nowhere"}`);
      j = r;
    }
    return locale === undefined ? j : this.inLocale(j, locale);
  }

  /** The variant and locale a read asks for, checked: a variant may name the locale too. */
  private readAs(opts: { locale?: string; variant?: string }): { variant?: Variant; locale?: string } {
    let locale = opts.locale;
    let variant: Variant | undefined;
    if (opts.variant !== undefined) {
      const r = parseVariant(this.schema, opts.variant);
      if ("error" in r) throw new ApiError("bad-value", r.error);
      variant = r.variant;
      if (r.locale !== undefined) {
        if (locale !== undefined && locale !== r.locale) throw new ApiError("bad-value", `The variant names ${r.locale}, and the locale is ${locale}: say one`);
        locale = r.locale;
      }
    }
    if (locale !== undefined) this.checkLocale(locale);
    return { ...(variant ? { variant } : {}), ...(locale !== undefined ? { locale } : {}) };
  }

  /**
   * An entity's JSON as a variant sees it (§15.7), or null where it doesn't exist. A field the
   * main row's own cell gives stays as stored (a formula's `$formula` too); one an override
   * gives is its value; one nothing gives there is left out.
   */
  private inVariant(e: Entity, j: EntityJson, x: Variant, index?: ReadonlyMap<string, Entity[]>): EntityJson | null {
    const l = layered(this.project, [e, ...this.overrideRows(e, index)]);
    if (!l) return null;
    if (!existsIn(l, x.ctx)) return null;
    const schema = this.schema;
    const out = {} as EntityJson;
    const locales = new Set(schema.locale?.values ?? []);
    for (const [k, v] of Object.entries(j)) {
      const at = k.indexOf("@");
      if (k === "$where" || (at > 0 && !locales.has(k.slice(at + 1)))) continue; // overrides, applied below
      out[k] = v;
    }
    const ref = (id: string): JsonOut => id;
    for (const f of schema.types.get(e.type)!.fields) {
      if (!l.layers.has(f.def.id)) continue;
      const w = layerIn(l, f.def, x.ctx);
      if (w?.base) continue; // as stored
      delete out[f.def.name];
      if (w?.value !== undefined) out[f.def.name] = valueJson(schema, f.def.type, w.value, { ref, defaults: false });
    }
    out.$variant = x.values;
    return out;
  }

  private checkLocale(locale: string): void {
    const loc = this.schema.locale;
    if (!loc) throw new ApiError("bad-value", "The schema declares no locales");
    if (!loc.values.includes(locale)) throw new ApiError("bad-value", `"${locale}" isn't one of the schema's locales (${loc.values.join(", ")})`);
  }

  /** An entity's JSON as a locale sees it. */
  private inLocale(j: EntityJson, locale: string): EntityJson {
    const t = this.schema.types.get(j.$type as string);
    // Text, or a list of text (§15.5).
    const text = (v: JsonValue | undefined): JsonValue | null => {
      const x = isObject(v) && "$value" in v ? v.$value : v;
      return typeof x === "string" || Array.isArray(x) ? (x as JsonValue) : null;
    };
    const out: EntityJson = { ...j };
    for (const f of t?.fields ?? []) {
      if (!f.def.varies?.includes("locale") && !this.schema.locale!.others.some((l) => `${f.def.name}@${l}` in j)) continue;
      const texts = new Map<string, JsonValue>();
      for (const l of this.schema.locale!.others) {
        const x = text(j[`${f.def.name}@${l}`]);
        if (x !== null) texts.set(l, x);
        delete out[`${f.def.name}@${l}`];
      }
      const r = resolveText(this.schema, locale, text(j[f.def.name]), texts);
      if (r === null) delete out[f.def.name];
      else out[f.def.name] = r;
    }
    delete out.$stale;
    out.$locale = locale;
    return out;
  }

  /** Entities of a type, or of every type with a trait, in document order. Active ones unless `inactive`. */
  query(typeOrTrait: string, opts: QueryOptions = {}): EntityJson[] {
    const schema = this.schema;
    if (!schema.types.has(typeOrTrait) && !schema.traits.has(typeOrTrait)) throw new ApiError("unknown-type", `No type or trait called ${typeOrTrait}`);
    const pack = opts.pack === undefined ? undefined : this.packId(opts.pack);
    const { variant, locale } = this.readAs(opts);
    let rows: Map<string, Entity[]> | undefined;
    // Null where the variant asked for doesn't have it.
    const json = (e: Entity): EntityJson | null => {
      let j: EntityJson | null = this.entityJson(e, rows);
      if (variant) j = this.inVariant(e, j, variant, rows);
      return j === null || locale === undefined ? j : this.inLocale(j, locale);
    };
    const out: EntityJson[] = [];
    const held = this.heldRowsOf(typeOrTrait);
    if (held) {
      // An entity's rows are all of its type, so all here: those of IDs with override rows, read once (§15.3).
      const layered = new Set<string>();
      for (const r of held) if (r.cond !== undefined && r.id !== null) layered.add(r.id);
      rows = new Map();
      if (layered.size)
        for (const r of held)
          if (r.id !== null && layered.has(r.id)) {
            const e = this.project.rowView(r.sheet, r.row)?.entity;
            if (e) (rows.get(r.id) ?? rows.set(r.id, []).get(r.id)!).push(e);
          }
      for (const { sheet, row } of held) {
        const e = this.project.rowView(sheet, row)?.entity;
        if (!e || e.id === null || (!e.active && !opts.inactive) || (pack !== undefined && e.pack !== pack)) continue;
        if (e.cond !== undefined && !this.isMainRow(e, rows)) continue; // an override row: part of its entity (§15.3)
        const j = json(e);
        if (j && (!opts.where || opts.where(j))) out.push(j);
      }
      return out;
    }
    const all = this.project.project().entities;
    rows = layeredRows(all);
    for (const e of all) {
      if (e.id === null || (!e.active && !opts.inactive) || (pack !== undefined && e.pack !== pack)) continue;
      if (e.cond !== undefined && !this.isMainRow(e, rows)) continue;
      if (e.type !== typeOrTrait && !schema.types.get(e.type)!.traits.has(typeOrTrait)) continue;
      const j = json(e);
      if (j && (!opts.where || opts.where(j))) out.push(j);
    }
    return out;
  }

  /**
   * The rows of a type's entities, or those of every type with a trait, sheet by sheet in tab
   * order, rows down: from what validation holds, so a query reads only their rows, not every
   * row of the project. Null while a long validation is due.
   */
  private heldRowsOf(typeOrTrait: string): { sheet: SheetId; row: RowId; id: string | null; cond?: string }[] | null {
    const types = this.schema.types.has(typeOrTrait) ? [typeOrTrait] : [...this.schema.types.values()].filter((t) => t.traits.has(typeOrTrait)).map((t) => t.def.name);
    const out: { sheet: SheetId; row: RowId; id: string | null; cond?: string }[] = [];
    for (const s of this.project.wb.sheets.values()) {
      if (s.kind !== "data") continue;
      const on: HeldRow[] = [];
      for (const t of types) {
        const rows = heldTypeRows(this.project, s.id, t);
        if (!rows) return null;
        for (const r of rows) on.push(r); // not push(...rows): a sheet can hold 800k of a type, past the stack's limit
      }
      if (types.length > 1) on.sort((a, b) => a.pos - b.pos);
      for (const r of on) out.push(r.cond === undefined ? { sheet: s.id, row: r.row, id: r.id } : { sheet: s.id, row: r.row, id: r.id, cond: r.cond });
    }
    return out;
  }

  /**
   * A singleton's fields, read from its active field rows. With two active rows for a field
   * (a validation error), the first is shown.
   */
  singleton(type: string): SingletonJson {
    const t = this.singletonType(type);
    const out: SingletonJson = { $type: type, $pack: this.project.wb.packs.get(t.def.pack ?? this.project.wb.root)!.name };
    const entries = this.singletonEntries(type);
    for (const f of t.fields) {
      const name = f.def.name;
      const mine = entries.filter((e) => e.path[0] === name);
      const whole = mine.find((e) => e.path.length === 1);
      if (whole) {
        const v = this.singletonValue(whole);
        if (v !== undefined) out[name] = v;
        continue;
      }
      // Split into rows: rebuild the struct from its sub-field rows.
      const obj: { [k: string]: JsonValue } = {};
      for (const e of mine) {
        const v = this.singletonValue(e);
        if (v === undefined) continue;
        let o = obj;
        for (const k of e.path.slice(1, -1)) {
          const next = o[k];
          o = isObject(next) && !isFormula(next) ? next : (o[k] = {});
        }
        o[e.path.at(-1)!] ??= v;
      }
      if (Object.keys(obj).length) out[name] = obj;
    }
    return out;
  }

  /** Validation's counts, and a page of its issues (IssuesQuery): only the page is described. */
  validate(q: IssuesQuery = {}): ValidationJson {
    const v = validate(this.project);
    let list: readonly Issue[] = v.issues;
    if (q.level) list = list.filter((i) => i.level === q.level);
    if (q.sheet !== undefined) {
      const ids = new Set([...this.project.wb.sheets.values()].filter((x) => x.name === q.sheet).map((x) => x.id));
      if (!ids.size) throw new ApiError("not-found", `No sheet called ${q.sheet}`);
      list = list.filter((i) => i.at !== undefined && ids.has(i.at.sheet));
    }
    const offset = Math.max(0, Math.floor(q.offset ?? 0));
    const limit = Math.max(0, Math.floor(q.limit ?? ISSUES_PAGE));
    const issues = list.slice(offset, offset + limit).map((i) => this.issueJson(i));
    const out: ValidationJson = { errors: v.errors, warnings: v.warnings, total: list.length, offset, issues };
    if (offset + issues.length < list.length && limit > 0) out.next = offset + issues.length;
    return out;
  }

  /**
   * Validation without waiting on a long one (one that reads many rows: the first, or after a
   * schema change touching a type with many): as validate gives it if it's up to date or a
   * little reading brings it up to date; else the long validation is run for about `ms` (enough
   * for a small project to finish), and how far it has got is given, unless that finished it. A
   * server runs the rest between requests (validateSlice).
   */
  tryValidate(q: IssuesQuery = {}, ms = 50): ValidationJson | ValidatingJson {
    if (longValidationDue(this.project)) {
      const at = validationSlice(this.project, ms);
      if (at) return { validating: at };
    }
    return this.validate(q);
  }

  /** Whether validating now would read many rows (see tryValidate). */
  validationDue(): boolean {
    return longValidationDue(this.project);
  }

  /** While a long validation is due, how far it has got; else null. For reads that would wait on it (previews: their issues). */
  waitingOnValidation(): { validating: ValidationProgress } | null {
    return longValidationDue(this.project) ? this.validating() : null;
  }

  /** Run a long validation that's due for about `ms`: how far it has got, or null once it's done (or none was due). */
  validateSlice(ms: number): ValidationProgress | null {
    return validationSlice(this.project, ms);
  }

  /**
   * What the web app reads (DESIGN §12.4 step 5): the project without its rows, with counts.
   * Validation's counts only if it's up to date: while a long one is due, how far it has got.
   */
  outline(): OutlineJson {
    return outlineJson(this.project);
  }

  /** Rows `from` to `from + count` (0-based, at most ROWS_PAGE) of a sheet, by its ID, as the grid shows them. */
  rows(sheet: SheetId, from: number, count: number): RowsJson {
    if (!this.project.wb.sheets.has(sheet)) throw new ApiError("not-found", `No sheet ${sheet}`);
    const at = Math.max(0, Math.floor(from) || 0);
    const n = Math.max(0, Math.min(ROWS_PAGE, Math.floor(count) || 0));
    return sheetRows(this.project, sheet, at, n);
  }

  /**
   * A page of the issues as the issues panel lists them (`issueRows`): in the pack tree's
   * order, where each is as the grid counts, `sheet` by its ID. While a long validation is
   * due, how far it has got instead.
   */
  issueRows(q: IssueRowsQuery = {}): IssueRowsJson | { validating: ValidationProgress } {
    if (q.sheet !== undefined && !this.project.wb.sheets.has(q.sheet)) throw new ApiError("not-found", `No sheet ${q.sheet}`);
    return issueRows(this.project, { ...q, limit: Math.min(q.limit ?? ISSUES_PAGE, MAX_ISSUES_PAGE) }) ?? { validating: validationProgress(this.project) ?? { done: 0, total: 0 } };
  }

  /**
   * Where an ID is defined and used, as the references panel lists them (`refItems`). While a
   * long validation is due, how far it has got instead: the rows to read come from it; with
   * `wait`, the validation is run through first (the CLI and MCP, which can't come back for it).
   */
  refs(id: string, type?: string, opts: { wait?: boolean } = {}): RefItemJson[] | { validating: ValidationProgress } {
    if (opts.wait) while (validationSlice(this.project, 1000) !== null);
    if (longValidationDue(this.project)) return { validating: validationProgress(this.project) ?? { done: 0, total: 0 } };
    return refItems(this.project, id, type);
  }

  /** What a cell, by position (0-based), defines and names (`idsAt`). */
  idsAt(sheet: SheetId, row: number, col: number): IdsAtJson {
    if (!this.project.wb.sheets.has(sheet)) throw new ApiError("not-found", `No sheet ${sheet}`);
    return idsAt(this.project, sheet, row, col);
  }

  /**
   * Types, sheets and entities by name, best first (`searchNames`). While a long validation is
   * due, how far it has got instead: the entities come from it.
   */
  search(query: string, limits: Partial<SearchLimits> = {}): SearchJson | { validating: ValidationProgress } {
    return searchNames(this.project, query, { ...SEARCH_LIMITS, ...limits }) ?? { validating: validationProgress(this.project) ?? { done: 0, total: 0 } };
  }

  /** The cells whose text or formula holds every word of `query` (`searchCells`). */
  searchCells(query: string, limit?: number): CellSearchJson {
    return searchCells(this.project, query, limit);
  }

  /** `searchCells` a slice at a time: it yields where it can pause (`cellSearch`). */
  cellSearch(query: string, limit?: number): Generator<void, CellSearchJson> {
    return cellSearch(this.project, query, limit);
  }

  /** Where a row is now, 0-based, by its ID; null once it's gone. */
  rowPos(sheet: SheetId, row: RowId): number | null {
    const s = this.project.wb.sheets.get(sheet);
    if (!s) throw new ApiError("not-found", `No sheet ${sheet}`);
    const at = s.rows.posOf(row);
    return at === null ? null : at - 1;
  }

  /** The form of the entity on a row, by the row's ID (`formAt`); null when the row isn't an entity's. */
  formAt(sheet: SheetId, row: RowId): FormJson | null {
    if (!this.project.wb.sheets.has(sheet)) throw new ApiError("not-found", `No sheet ${sheet}`);
    return formAt(this.project, sheet, row);
  }

  /**
   * The form of the entity with an ID (`formById`). While a long validation is due, how far it
   * has got instead: where the ID is comes from it.
   */
  form(id: string, type?: string): FormJson | { validating: ValidationProgress } {
    const f = formById(this.project, id, type);
    if (f === undefined) return { validating: validationProgress(this.project) ?? { done: 0, total: 0 } };
    if (f === null) throw new ApiError("not-found", `No entity ${id}`);
    return f;
  }

  /** The IDs a ref may point at holding `prefix`, best first (`idSuggestions`); while a long validation is due, how far it has got. */
  idSuggestions(target: IdTarget, prefix: string, limit?: number): IdSuggestionsJson | { validating: ValidationProgress } {
    return idSuggestions(this.project, target, prefix, limit) ?? { validating: validationProgress(this.project) ?? { done: 0, total: 0 } };
  }

  /** An entity type (not a singleton), or not-found. */
  private entityType(type: string): void {
    const t = this.project.schema.types.get(type);
    if (!t || t.def.singleton) throw new ApiError("not-found", `No entity type ${type}`);
  }

  private validating(): { validating: ValidationProgress } {
    return { validating: validationProgress(this.project) ?? { done: 0, total: 0 } };
  }

  /** A page of a type's entities as the entity page lists them (`entityList`); while a long validation is due, how far it has got. */
  entityList(type: string, q: EntityListQuery = {}): EntityListJson | { validating: ValidationProgress } {
    this.entityType(type);
    return entityList(this.project, type, q) ?? this.validating();
  }

  /** A type view's columns and sheets (`typeView`); while a long validation is due, how far it has got. */
  typeView(type: string): TypeViewJson | { validating: ValidationProgress } {
    this.entityType(type);
    return typeView(this.project, type) ?? this.validating();
  }

  /** Rows `from` to `from + count` (at most ROWS_PAGE) of a type view (`typeRows`); while a long validation is due, how far it has got. */
  typeRows(type: string, from: number, count: number): TypeRowsJson | { validating: ValidationProgress } {
    this.entityType(type);
    return typeRows(this.project, type, from, Math.min(ROWS_PAGE, count)) ?? this.validating();
  }

  /** Where a new entity of a type goes in a pack, by its ID (`placing`). */
  placing(type: string, pack: PackId): PlacingJson | { validating: ValidationProgress } {
    this.entityType(type);
    if (!this.project.wb.packs.has(pack)) throw new ApiError("not-found", `No pack ${pack}`);
    return placing(this.project, type, pack) ?? this.validating();
  }

  /** Several rows' forms (`formsAt`), at most ROWS_PAGE. */
  formsAt(rows: readonly { sheet: SheetId; row: RowId }[]): (FormJson | null)[] {
    if (rows.length > ROWS_PAGE) throw new ApiError("bad-value", `At most ${ROWS_PAGE} rows at once`);
    return formsAt(this.project, rows);
  }

  /** Every issue, described: to tell what a change added (newIssues). */
  private everyIssue(): IssueJson[] {
    return validate(this.project).issues.map((i) => this.issueJson(i));
  }

  /** JSON export (§10). Refuses with validation errors unless `allowInvalid`. */
  export(opts: ExportOptions = {}): ExportFile[] {
    return exportJson(this.project, opts);
  }

  /** JSON export (§10) with the schema's export plugins run (§10.4), their code found by `load` (node.ts transformLoader). */
  exportWith(load: TransformLoader, opts: ExportOptions = {}): Promise<ExportFile[]> {
    return exportJsonWith(this.project, opts, load);
  }

  /** A locale's text for translators (§15.5), as lines: every localized field with source text. */
  translationLines(locale: string, opts: TranslationLinesOptions = {}): TranslationLine[] {
    try {
      return translationLines(this.project, locale, opts);
    } catch (e) {
      throw new ApiError("bad-value", (e as Error).message);
    }
  }

  /** A locale's text for translators (§15.5), as a file: CSV, or XLIFF 2.0. */
  translations(locale: string, opts: TranslationLinesOptions & { format?: TranslatorFormat } = {}): string {
    const lines = this.translationLines(locale, opts);
    return opts.format === "xliff" ? linesToXliff(lines, this.schema.locale!.base, locale) : linesToCsv(lines);
  }

  /**
   * A translator's file back in (§15.5), as one change: each translation whose source is still
   * the base text's is written, with that text as its basis. One made from text that has
   * changed since is listed, not applied; so are lines naming no entity or field.
   */
  importTranslations(locale: string, text: string, opts: { format?: TranslatorFormat } = {}): Change & { report: TranslationImport } {
    let report!: TranslationImport;
    const change = this.write(() => {
      const r = this.importOps(locale, text, opts.format);
      report = r.report;
      return { ops: r.ops };
    });
    return { ...change, report };
  }

  /** What importTranslations would do with a file, changing nothing. */
  previewTranslations(locale: string, text: string, opts: { format?: TranslatorFormat } = {}): TranslationImport {
    return this.trial(() => this.importTranslations(locale, text, opts)); // it may have columns to make
  }

  private importOps(locale: string, text: string, format: TranslatorFormat | undefined): { ops: Op[]; report: TranslationImport } {
    const loc = this.schema.locale;
    if (!loc) throw new ApiError("bad-value", "The schema declares no locales");
    if (!loc.others.includes(locale)) throw new ApiError("bad-value", locale === loc.base ? `${locale} is the base locale: it's the source text` : `"${locale}" isn't one of the schema's locales (${loc.values.join(", ")})`);
    let lines;
    try {
      lines = returnedLines(text, format);
    } catch (e) {
      throw new ApiError("bad-value", `The file doesn't read: ${(e as Error).message}`);
    }
    const LIST = 200;
    const report: TranslationImport = { locale, applied: 0, unchanged: 0, empty: 0, sourceChanged: [], sourceChangedCount: 0, skipped: [], skippedCount: 0 };
    const skip = (l: { id: string; field: string; where: string }, why: string) => {
      if (report.skippedCount++ < LIST) report.skipped.push({ id: l.id, field: l.field, where: l.where, why });
    };
    const byEntity = new Map<string, { e: Entity; fields: Record<string, JsonValue> }>();
    const localized = new Map<string, ReadonlySet<string>>();
    for (const l of lines) {
      if (l.target === "") {
        report.empty++;
        continue;
      }
      let e: Entity;
      try {
        e = this.find(l.id, l.type !== undefined && this.schema.types.has(l.type) ? l.type : undefined);
      } catch (x) {
        skip(l, x instanceof ApiError && x.code === "ambiguous" ? `${l.id} is the ID of entities of several types, and the line doesn't say which` : `no entity ${l.id}`);
        continue;
      }
      const def = this.schema.types.get(e.type)!.fieldByName.get(l.field)?.def;
      if (!def || !(localized.get(e.type) ?? localized.set(e.type, localizedFields(this.project, e.type)).get(e.type)!).has(def.id)) {
        skip(l, def ? `${e.type}.${l.field} isn't localized` : `${e.type} has no field ${l.field}`);
        continue;
      }
      const value = e.fields.get(def.name)?.value;
      if (l.hash !== basisOf(sourceText(value))) {
        if (report.sourceChangedCount++ < LIST) report.sourceChanged.push({ id: l.id, field: l.field, where: l.where });
        continue;
      }
      const tr = rowTranslations(this.project, e.at.sheet, e.at.row, e.type).find((x) => x.field.id === def.id && x.locale === locale);
      // The same text: already so, or stale and left as it was, unless the translator marked it done.
      if (tr && tr.text === l.target && !tr.formula && (tr.basis === l.hash || tr.basis === null || !l.done)) {
        report.unchanged++;
        continue;
      }
      const entry = byEntity.get(`${e.type}|${e.id!}`) ?? byEntity.set(`${e.type}|${e.id!}`, { e, fields: {} }).get(`${e.type}|${e.id!}`)!;
      entry.fields[`${def.name}@${locale}`] = l.target;
      report.applied++;
    }
    const ops: Op[] = [];
    for (const { e, fields } of byEntity.values()) for (const [spec, v] of Object.entries(fields)) ops.push(...this.translationOps(e, spec, v, fields, true));
    return { ops, report };
  }

  // ------------------------------------------------------------ writes

  /**
   * Set fields of an entity: `{ cooldown: 0.4, projectiles: ["BlasterBolt"] }`. Null clears
   * a field. `{ "$formula": "=…" }` writes a formula. `$id` renames the entity, rewriting
   * refs to it (formulas that mention it are listed, not rewritten); `$active` comments it
   * out or back in. Replacing a formula needs `force`.
   */
  set(id: string, fields: Record<string, JsonValue>, opts: { force?: boolean; type?: string } = {}): Change {
    return this.write(() => this.setOps(id, fields, opts.force ?? false, opts.type), false, true);
  }

  /** Overrides a set confirms (`$confirmed`, §15.4): marked again once it's made. */
  private confirming: { sheet: SheetId; row: RowId; col: ColId }[] | null = null;

  /**
   * The override cells these ops wrote (§15.4), each marked with what it replaces as the
   * project is now: the value of its field's next wider override, or the field's own. One
   * cleared loses its mark. Moves and other copies keep the marks they copy.
   */
  /**
   * Commenting out an entity's main row comments out its override rows too, and bringing it
   * back brings them back when they were all commented out with it (§15.3). Rows the change
   * itself comments out or in are left as it has them, and so is a lone override row.
   */
  private alongOps(toggled: readonly { sheet: SheetId; row: RowId }[]): Op[] {
    this.project.readsAllPending();
    const key = (at: { sheet: SheetId; row: RowId }) => `${at.sheet}|${at.row}`;
    const written = new Set(toggled.map(key));
    const out: Op[] = [];
    const seen = new Set<string>();
    for (const t of toggled) {
      const e = this.project.rowView(t.sheet, t.row)?.entity;
      if (!e || e.id === null || seen.has(`${e.type}|${e.id}`)) continue;
      seen.add(`${e.type}|${e.id}`);
      const rows = entitiesWithId(this.project, e.id).filter((r) => r.type === e.type);
      const others = rows.filter((r) => !written.has(key(r.at)));
      if (!others.length) continue;
      // Whether this row stands for the entity: its main row, were the rows it's weighed against live.
      const weighed = e.active ? rows : [e, ...others.filter((r) => r.active)];
      const main = mainRow(this.schema, weighed.map((r) => ({ ...r, active: true })));
      if (!main || key(main.at) !== key(e.at)) continue;
      if (e.active && others.some((r) => r.active)) continue; // it wasn't commented out whole
      for (const r of others)
        if (r.active !== e.active) out.push(this.cellOp(r.at.sheet, r.at.row, this.colAt(r.at.sheet, 1), { v: e.active ? r.type : `#${r.type}` }));
    }
    return out;
  }

  private stampOps(ops: readonly Op[]): Op[] {
    const cells = new Map<string, { sheet: SheetId; row: RowId; col: ColId }>();
    for (const op of ops) if (op.kind === "setCell" && !op.hidden) cells.set(`${op.sheet}|${op.row}|${op.col}`, op);
    for (const c of this.confirming ?? []) cells.set(`${c.sheet}|${c.row}|${c.col}`, c);
    this.confirming = null;
    if (!cells.size) return [];
    this.project.readsAllPending(); // rows as read brought up to date with what was just written
    const out: Op[] = [];
    // An arm's changes (§15.6) remember the base value they replace.
    const arms = new Set<string>();
    for (const c of cells.values()) {
      const d = this.project.doc.sheets.get(c.sheet);
      if (d?.kind === "arm") arms.add(d.pack);
    }
    for (const arm of arms)
      for (const { entity: e } of this.project.armRows(arm)) {
        if (!e?.active || e.removed || e.id === null) continue;
        const base = this.baseRows(e.id, e.type);
        if (!base.length) continue;
        const main = mainRow(this.schema, base)!;
        for (const entry of e.fields.values()) {
          const at = entry.cells[0];
          if (!at?.col || !cells.has(`${at.sheet}|${at.row}|${at.col}`)) continue;
          const blank = entry.value === undefined && !entry.formula;
          const basis = blank ? null : valueBasis(main.fields.get(entry.field.name)?.value);
          const format = this.project.doc.sheets.get(at.sheet)!.formats.get(cellKey(at.row, at.col)) ?? null;
          const next = withBasis(format, basis);
          if (JSON.stringify(next) !== JSON.stringify(format)) out.push({ kind: "setFormat", sheet: at.sheet, row: at.row, col: at.col, format: next });
        }
      }
    if (!this.schema.dimensions.length) return out; // overrides need dimensions
    const seen = new Set<string>(); // entities done
    for (const { sheet, row } of cells.values()) {
      const e = this.project.rowView(sheet, row)?.entity;
      if (!e || e.id === null || seen.has(`${e.type}|${e.id}`)) continue;
      seen.add(`${e.type}|${e.id}`);
      // Its rows, as validation reads them: the main row's columns replace its values; an override row's cells what the others give.
      let main = e, layers: Entity[] = [];
      const held = heldWithId(this.project, e.id);
      if (e.cond !== undefined || !held || held.length > 1) {
        const rows = entitiesWithId(this.project, e.id).filter((r) => r.type === e.type && r.active);
        main = mainRow(this.schema, rows) ?? e;
        layers = rows.filter((r) => r !== main);
      }
      const own = rowOverrides(this.project, main.at.sheet, main.at.row, main.type).map((o) => ({ ...o, at: { ...main.at, col: o.col } }));
      const all = layers.length ? entityOverrides(this.project, main, layers) : own;
      const mark = (o: Override, list: readonly Override[]) => {
        const at = o.at!, col = at.col!;
        if (!cells.has(`${at.sheet}|${at.row}|${col}`)) return;
        const blank = o.value === undefined && !o.clears && o.error === undefined;
        const basis = blank ? null : valueBasis(overridden(list, main.fields.get(o.field.name)?.value, o));
        const format = this.project.doc.sheets.get(at.sheet)!.formats.get(cellKey(at.row, col)) ?? null;
        const next = withBasis(format, basis);
        if (JSON.stringify(next) !== JSON.stringify(format)) out.push({ kind: "setFormat", sheet: at.sheet, row: at.row, col, format: next });
      };
      for (const o of own) mark(o, rowOverrides(this.project, main.at.sheet, main.at.row, main.type));
      for (const o of all) if (o.at!.row !== main.at.row || o.at!.sheet !== main.at.sheet) mark(o, all);
    }
    return out;
  }

  /**
   * How a field of a type sits in a sheet's columns (§6.3, §6.4): one whole cell, a struct
   * split into a column per sub-field, or a list spread over N columns. Every row of the type
   * on the sheet, commented out or not, keeps its value, moved to the new columns. Columns
   * are added after the field's last one as needed; ones it no longer uses are deleted when
   * nothing else is in them, and left as they are otherwise. Refused when a row's value is a
   * formula or doesn't read (fix those first), or a list is longer than the columns asked for.
   */
  setColumns(sheet: string, type: string, field: string, to: FieldColumns, where: { pack?: string } = {}): Change {
    return this.write(() => this.columnsOps(sheet, type, field, to, where.pack));
  }

  /**
   * Add a translation or override column for a field of a type on a sheet (§15.2, §15.5):
   * `displayName@fr`, `price@ios`, `price@clientVersion>=1.4`, placed just after the field's columns. Its
   * cells start blank, which is no translation and no override. Refused if the sheet has it.
   */
  addVariantColumn(sheet: string, type: string, spec: string, where: { pack?: string } = {}): Change {
    return this.write(() => {
      const id = this.anySheet(sheet, where.pack);
      const t = this.schema.types.get(type);
      if (!t || t.def.singleton) throw new ApiError("unknown-type", `No entity type called ${type}`);
      const at = spec.indexOf("@");
      if (at < 0 || !spec.slice(at + 1).trim()) throw new ApiError("bad-value", `${spec}: write field@locale or field@condition, as in price@ios`);
      const def = t.fieldByName.get(spec.slice(0, at).trim())?.def;
      if (!def) throw new ApiError("unknown-field", `${type} has no field ${spec.slice(0, at).trim()}`);
      const x = spec.slice(at + 1).trim();
      let key: { locale: string } | { condition: string };
      if (isLocaleSpec(this.schema, def, x)) {
        const why = translationProblem(this.schema, def, x);
        if (why) throw new ApiError("bad-value", `${def.name}@${x}: ${why}`);
        key = { locale: x };
      } else {
        const o = readOverride(this.schema, def, x);
        if ("error" in o) throw new ApiError("bad-value", `${def.name}@${x}: ${o.error}`);
        key = { condition: o.text };
      }
      const label = `${def.name}@${"locale" in key ? key.locale : key.condition}`;
      if (this.overlayColumn(id, type, def, key, false) !== null) throw new ApiError("bad-value", `${label}: the sheet has that column already`);
      this.overlayColumn(id, type, def, key, true);
      return { ops: [] };
    });
  }

  /**
   * One of the grid's edits, by 0-based position on a sheet as it is now (typing, pasting,
   * filling, formats, inserting, deleting and moving rows and columns, how a field sits in the
   * columns), as the web app makes it, here or on the server (DESIGN §12.4 step 5).
   */
  editSheet(sheet: string, edit: SheetEdit, where: { pack?: string } = {}): Change {
    if (edit.kind === "columns") return this.setColumns(sheet, edit.type, edit.field, edit.to, where);
    if (edit.kind === "addColumn") return this.addVariantColumn(sheet, edit.type, edit.spec, where);
    return this.write(() => {
      const id = this.anySheet(sheet, where.pack);
      let edits: Edit[];
      try {
        edits = new SheetEditor(this.project, id).apply(edit);
      } catch (e) {
        if (e instanceof OpError) throw new ApiError("bad-value", e.message);
        throw e;
      }
      for (const x of edits) this.grown!.ops.push(...x.ops), this.grown!.inverses.push(x.inverse);
      return { ops: this.basisOps(id, edits) };
    }, false, true);
  }

  /**
   * Translations an edit wrote (§15.4): each takes the base text its row has now as its basis,
   * so it goes stale when that changes; one cleared loses its basis.
   */
  private basisOps(sheet: SheetId, edits: readonly Edit[]): Op[] {
    const doc = this.project.doc.sheets.get(sheet)!;
    if (!this.schema.locale || ![...doc.layouts.values()].some((l) => l.some((c) => c.locale !== undefined))) return [];
    const written = new Map<string, { row: RowId; col: ColId }>();
    for (const x of edits) for (const op of x.ops) if (op.kind === "setCell" && op.sheet === sheet && !op.hidden) written.set(cellKey(op.row, op.col), op);
    const ops: Op[] = [];
    const engine = this.project.engine;
    const colA = this.project.wb.sheet(sheet).cols.idAt(1);
    for (const { row, col } of written.values()) {
      if (!isLive(doc.rows, row)) continue;
      // Read from the cells as the edit left them (rows as read are brought up to date later).
      const rc = classify(this.schema, String(engine.cellById(sheet, row, colA).value ?? ""));
      if (rc.kind !== "entity") continue;
      const tr = translationColumns(this.schema, doc, rc.type).find((c) => c.col === col);
      if (!tr) continue;
      const baseCol = sheetLayout(this.schema, doc, rc.type).find((c) => c.field === tr.field && !c.path.length && c.index === undefined);
      const cell = baseCol ? engine.cellById(sheet, row, baseCol.col) : null;
      const read = cell && parseCell(this.schema, { kind: "string" }, cell.value, cell.formula);
      const base = read?.ok ? read.value : null;
      const value = engine.cellById(sheet, row, col).value;
      const format = doc.formats.get(cellKey(row, col)) ?? null;
      const next = withBasis(format, value === null || value === "" ? null : basisOf(sourceText(base)));
      if (JSON.stringify(next) !== JSON.stringify(format)) ops.push({ kind: "setFormat", sheet, row, col, format: next });
    }
    return ops;
  }

  /** Add an entity: `fields` must include `$id`. See Placement for where it goes. */
  create(type: string, fields: Record<string, JsonValue>, where: Placement = {}): Change {
    const change = this.write(() => this.createOps(type, fields, where), false, true);
    if (this.made) this.lastMade = { ...this.made, changes: this.project.changes }; // set by createOps, in write
    return change;
  }

  /**
   * Set fields of a singleton, as `set` does for an entity. A field with a row is written in
   * column B; a struct split into rows is written row by row. A field with no row yet gets one,
   * appended to the singleton's block; with no block, a block is added on the pack's only data
   * sheet (unless it's named after another type), or else on the sheet named after the
   * singleton, created if need be. Null clears a field's value.
   */
  setSingleton(type: string, fields: Record<string, JsonValue>, opts: { force?: boolean } = {}): Change {
    return this.write(() => this.singletonOps(type, fields, opts.force ?? false));
  }

  /**
   * Apply an edited schema file (`sapwood schema apply`, §5.8): the differences from the
   * current schema become schema ops, in one change. Items are matched by ID; one written
   * without an ID matches the item of the same name in the same place. A name changed under
   * the same ID is a rename that rewrites cells (§8.2), as is an enum member renamed in
   * place. Removing fields whose cells hold data needs `force`.
   */
  applySchema(yaml: string, opts: { force?: boolean } = {}): SchemaChange {
    const extra = { rules: [] as string[], scratch: [] as CellAddress[], notes: [] as string[] };
    const change = this.write(() => {
      try {
        return this.schemaPlan(yaml, opts.force ?? false, extra);
      } catch (e) {
        if (e instanceof OpError) throw new ApiError("bad-schema", e.message);
        throw e;
      }
    });
    return { ...change, ...extra };
  }

  /** The variants page (§15.8): each dimension's values, their states, and what depends on each. */
  variants(opts: { today?: string } = {}): VariantsJson {
    return variantsJson(this.project, opts);
  }

  /**
   * Add a value to a dimension (§15.8). A client version goes last: overrides "from" earlier
   * ones already cover it. A new platform or locale sees the base values, or its fallbacks.
   * A retired value may come back this way, with none of what retiring removed.
   */
  addVariantValue(dimension: string, value: string): Change {
    return this.write(() =>
      this.dimensionPlan(dimension, (d) => {
        if (d.values.includes(value)) throw new ApiError("exists", `${dimension} has ${value} already`);
        d.values.push(value);
        if (d.retired?.includes(value)) {
          d.retired = d.retired.filter((x) => x !== value);
          if (!d.retired.length) delete d.retired;
        }
      }),
    );
  }

  /** Deprecate a value (§15.8), with a date after which it may be retired, or make it active again. */
  setVariantState(dimension: string, value: string, state: "active" | "deprecated", opts: { retireAfter?: string | null } = {}): Change {
    return this.write(() =>
      this.dimensionPlan(dimension, (d) => {
        if (!d.values.includes(value)) throw new ApiError("not-found", `${dimension} has no value ${value}${d.retired?.includes(value) ? ": it's retired" : ""}`);
        if (state !== "active" && state !== "deprecated") throw new ApiError("bad-value", 'state is "active" or "deprecated"; retiring is its own op, retireVariantValue');
        if (state === "active") {
          if (opts.retireAfter) throw new ApiError("bad-value", "Only a deprecated value has a retire-after date");
          if (d.deprecated) delete d.deprecated[value];
          if (d.deprecated && !Object.keys(d.deprecated).length) delete d.deprecated;
          return;
        }
        const prev = d.deprecated?.[value];
        const at = opts.retireAfter === undefined ? prev?.retireAfter : (opts.retireAfter ?? undefined);
        d.deprecated = { ...(d.deprecated ?? {}), [value]: at === undefined ? {} : { retireAfter: at } };
      }),
    );
  }

  /**
   * Retire a value (§15.8), in one change: overrides and rows that hold only there go, and the
   * entities that existed only there; for the oldest client version, bounds from the next one
   * on are dropped, and overrides that then hold everywhere become the base values; for a
   * locale, its translations go. The value is listed as retired in the schema. A dimension
   * keeps two values at least: past that, remove it from the schema instead.
   */
  retireVariantValue(dimension: string, value: string): Change & { report: RetireReport } {
    const before = this.everyIssue();
    const def = this.project.doc.schema.dimensions.find((x) => x.name === dimension);
    if (!def) throw new ApiError("not-found", `The schema has no ${dimension} dimension`);
    if (!def.values.includes(value)) throw new ApiError("not-found", def.retired?.includes(value) ? `${dimension} ${value} is retired already` : `${dimension} has no value ${value}`);
    if (dimension === "locale" && def.base === value) throw new ApiError("bad-value", `${value} is the base locale: its text is the source, so it can't be retired`);
    if (def.ordered && def.values[0] !== value) throw new ApiError("bad-value", `Retire ${dimension}'s oldest value first, ${def.values[0]}: a version is retired with every one before it`);
    if (dimension !== "locale" && def.values.length <= 2)
      throw new ApiError("bad-value", `Retiring ${value} would leave ${dimension} with one value, ${def.values.find((v) => v !== value)}, which every player has: remove the dimension from the schema instead`);
    let plan!: RetirePlan;
    const change = this.together([
      () =>
        this.write(() => {
          try {
            plan = retireOps(this.project, dimension, value);
          } catch (e) {
            if (e instanceof RetireError) throw new ApiError("bad-value", e.message);
            throw e;
          }
          return { ops: plan.ops };
        }),
      () =>
        this.write(() =>
          this.dimensionPlan(dimension, (d) => {
            d.values = d.values.filter((v) => v !== value);
            d.retired = [...(d.retired ?? []), value];
            if (d.deprecated) {
              delete d.deprecated[value];
              if (!Object.keys(d.deprecated).length) delete d.deprecated;
            }
            if (d.fallback) {
              // What fell back to it falls back to what it fell back to.
              const to = d.fallback[value];
              delete d.fallback[value];
              for (const [k, v] of Object.entries(d.fallback)) if (v === value) to === undefined ? delete d.fallback[k] : (d.fallback[k] = to);
              if (!Object.keys(d.fallback).length) delete d.fallback;
            }
          }),
        ),
    ]);
    const issues = newIssues(before, this.everyIssue());
    const { ops: _, ...rest } = plan;
    return { ...change, report: { dimension, value, ...rest, formulas: issues.filter((i) => i.message.includes("#REF!")), issues } };
  }

  /** What retireVariantValue would do, without doing it: the retire dialog's preview. */
  previewRetire(dimension: string, value: string): RetireReport {
    return this.trial(() => this.retireVariantValue(dimension, value));
  }

  /** A schema change to one dimension, planned as applySchema plans one. */
  private dimensionPlan(dimension: string, edit: (d: DimensionDef) => void): Planned {
    const next = structuredClone(this.project.doc.schema);
    const d = next.dimensions.find((x) => x.name === dimension);
    if (!d) throw new ApiError("not-found", `The schema has no ${dimension} dimension${next.dimensions.length ? `: it has ${next.dimensions.map((x) => x.name).join(", ")}` : ""}`);
    edit(d);
    const extra = { rules: [] as string[], scratch: [] as CellAddress[], notes: [] as string[] };
    try {
      return this.schemaPlan(formatSchema(next), false, extra);
    } catch (e) {
      if (e instanceof OpError) throw new ApiError("bad-schema", e.message);
      throw e;
    }
  }

  // ------------------------------------------------------------ experiments (§15.6)

  /** The experiments, each with its state and arms, and what each arm changes. */
  experiments(): ExperimentsJson {
    const issues = this.project.doc.experiments.size ? validate(this.project).issues : [];
    return {
      experiments: [...this.project.doc.experiments.values()].map((x) => {
        const sheets = new Set<SheetId>();
        const arms = x.arms.map((a) => {
          const kinds = { changed: new Set<string>(), added: new Set<string>(), removed: new Set<string>() };
          for (const { entity: e } of this.project.armRows(a.id)) {
            if (!e?.active || e.id === null) continue;
            const k = `${e.type}|${e.id}`;
            if (e.removed) kinds.removed.add(k);
            else if (this.baseRows(e.id, e.type).length) kinds.changed.add(k);
            else kinds.added.add(k);
          }
          const counts = { changed: kinds.changed.size, added: kinds.added.size, removed: kinds.removed.size };
          const mine = [...this.project.doc.sheets.values()].filter((s) => s.kind === "arm" && s.pack === a.id);
          for (const s of mine) sheets.add(s.id);
          return { name: a.name, ...counts, sheets: mine.map((s) => ({ id: s.id, name: s.name })) };
        });
        const own = issues.filter((i) => i.at && sheets.has(i.at.sheet));
        const errors = own.filter((i) => i.level === "error").length;
        return { name: x.name, state: x.state, arms, errors, warnings: own.length - errors };
      }),
    };
  }

  /** A new experiment, a draft, with these arms besides control. */
  createExperiment(name: string, arms: string[]): Change {
    return this.write(() => {
      if (!Array.isArray(arms) || !arms.every((a) => typeof a === "string")) throw new ApiError("bad-value", "arms is a list of names");
      const ids = this.freshArmIds(arms.length);
      let id = "x1";
      for (let i = 1; this.project.doc.experiments.has(id); i++) id = `x${this.project.wb.idSalt}${i}`;
      return { ops: [{ kind: "createExperiment", experiment: id, name: String(name).trim(), state: "draft", arms: arms.map((a, i) => ({ id: ids[i]!, name: a.trim() })) }] };
    });
  }

  /**
   * Change an experiment: its state (draft or live), name, or arms. `arms` is the whole list:
   * a name it doesn't have yet adds an arm; one it leaves out is taken away with its changes.
   */
  setExperiment(name: string, opts: { state?: "draft" | "live"; name?: string; arms?: string[] }): Change {
    return this.write(() => {
      const x = this.experimentNamed(name);
      if (opts.state !== undefined && opts.state !== "draft" && opts.state !== "live") throw new ApiError("bad-value", 'state is "draft" or "live"; ending one is promoteArm or discardExperiment, and archiving one is archiveExperiment');
      if (opts.state !== undefined && x.state === "archived") throw new ApiError("bad-value", `${x.name} is archived: it stays so until it's ended with promoteArm or discardExperiment`);
      const op: Op = { kind: "setExperiment", experiment: x.id };
      if (opts.state !== undefined) op.state = opts.state;
      if (opts.name !== undefined) op.name = String(opts.name).trim();
      const ops: Op[] = [];
      if (opts.arms !== undefined) {
        if (!Array.isArray(opts.arms) || !opts.arms.every((a) => typeof a === "string")) throw new ApiError("bad-value", "arms is a list of names");
        const fresh = this.freshArmIds(opts.arms.length);
        op.arms = opts.arms.map((n, i) => x.arms.find((a) => a.name.toLowerCase() === n.trim().toLowerCase()) ?? { id: fresh[i]!, name: n.trim() });
        for (const a of x.arms) if (!op.arms.some((b) => b.id === a.id)) ops.push(...this.armSheetsGone(a.id));
      }
      return { ops: [...ops, op] };
    });
  }

  /** Discard an experiment (§15.6): its arms and their changes go; history keeps them. */
  discardExperiment(name: string): Change {
    return this.write(() => {
      const x = this.experimentNamed(name);
      return { ops: [...x.arms.flatMap((a) => this.armSheetsGone(a.id)), { kind: "removeExperiment", experiment: x.id }] };
    });
  }

  /**
   * Promote an arm (§15.6): its changes written into the base, its removals deleted, its new
   * entities made in the root pack, then the experiment ended, all as one change. Refused while
   * validation finds errors in the arm, so what lands is what was checked.
   */
  promoteArm(experiment: string, arm: string): Change & { moved: PromotedMove[] } {
    const { x, arm: a } = this.armNamed(`${experiment}/${arm}`);
    const rows = this.promotable(x, a);
    const moved: PromotedMove[] = [];
    const change = this.write(() => {
      this.stagePromotion(rows, moved);
      return { ops: [...x.arms.flatMap((b) => this.armSheetsGone(b.id)), { kind: "removeExperiment", experiment: x.id }] };
    }, false, true); // stamped, as a set is: an override written with its field isn't stale
    return { ...change, moved };
  }

  /**
   * Promote and archive (§15.6): remediation for an experiment that has to keep running after its
   * good side is known. The good side (an arm, or control) becomes the base; every other side is
   * frozen against the base as it was, so its players see what they saw; the experiment is
   * archived, exported and checked as a live one. Control, when another side wins, becomes an arm
   * named control. Promote and discard stay the normal endings.
   */
  archiveExperiment(experiment: string, winner: string): Change & { moved: PromotedMove[] } {
    const x = this.experimentNamed(experiment);
    if (x.state === "archived") throw new ApiError("bad-value", `${x.name} is archived already: end it with promoteArm or discardExperiment`);
    if (String(winner).trim().toLowerCase() === "control") return { ...this.write(() => ({ ops: [{ kind: "setExperiment", experiment: x.id, state: "archived" }] })), moved: [] };
    const { arm: w } = this.armNamed(`${x.name}/${winner}`);
    const rows = this.promotable(x, w);
    const schema = this.schema;
    // What promoting the winner changes, read off the base as it is now.
    interface Touched { id: string; type: string; sheetName: string; old: Record<string, JsonValue>; keys: Set<string> }
    const changed = new Map<string, Touched>(), removed = new Map<string, Touched>(), added: { id: string; type: string; sheetName: string }[] = [];
    const oldOf = (id: string, type: string): Touched | null => {
      const main = mainRow(schema, this.baseRows(id, type));
      return main ? { id, type, sheetName: this.project.wb.sheet(main.at.sheet).name, old: this.entityJson(main) as Record<string, JsonValue>, keys: new Set() } : null;
    };
    for (const { entity: e } of rows) {
      if (!e?.active || e.id === null) continue;
      const k = `${e.type}|${e.id}`;
      const t = changed.get(k) ?? removed.get(k) ?? oldOf(e.id, e.type);
      if (!t) {
        if (e.cond === undefined) added.push({ id: e.id, type: e.type, sheetName: this.project.wb.sheet(e.at.sheet).name });
        continue;
      }
      if (e.removed) removed.set(k, t);
      else {
        for (const f of Object.keys(this.armFields(e))) t.keys.add(e.cond === undefined ? f : `${f}@${e.cond}`);
        changed.set(k, t);
      }
    }
    const moved: PromotedMove[] = [];
    const change = this.write(() => {
      // Control, a side of its own now; the experiment archived.
      const control: ArmDoc = { id: this.freshArmIds(1)[0]!, name: "control" };
      const others = x.arms.filter((a) => a.id !== w.id);
      this.stage({ kind: "setExperiment", experiment: x.id, state: "archived", arms: [...x.arms.map((a) => ({ ...a })), control] });
      for (const side of [...others, control]) {
        for (const t of changed.values()) {
          if (removed.has(`${t.type}|${t.id}`)) continue;
          const mine = this.armRows(side, t.id, t.type).filter((r) => r.active);
          if (mine.some((r) => r.removed)) continue; // it has none of it: the promotion doesn't reach it
          for (const key of t.keys) {
            const covering = this.coveringCell(mine, t.type, key);
            if (!covering) this.freezeKey(side, t, key);
            else if (covering.cell) (this.confirming ??= []).push(covering.cell); // its own change stands, over the new base
          }
        }
        for (const t of removed.values()) {
          const mine = this.armRows(side, t.id, t.type).filter((r) => r.active);
          const gone = mine.filter((r) => r.removed);
          if (gone.length) {
            // It removed it too: with the base's gone, there's nothing left to remove.
            const bySheet = new Map<SheetId, RowId[]>();
            for (const r of gone) (bySheet.get(r.at.sheet) ?? bySheet.set(r.at.sheet, []).get(r.at.sheet)!).push(r.at.row);
            for (const [sheet, ids] of bySheet) this.stage({ kind: "delete", sheet, axis: "row", ids });
            continue;
          }
          // It keeps it: in full, as a new entity of its own, its own changes kept.
          const have = new Set<string>();
          for (const r of mine) for (const f of Object.keys(this.armFields(r))) have.add(r.cond === undefined ? f : `${f}@${r.cond}`);
          for (const key of Object.keys(t.old)) if (!key.startsWith("$") && !have.has(key)) this.freezeKey(side, t, key);
          if (!mine.some((r) => r.cond === undefined)) this.armRowFor(side, t.id, t.type, undefined, t.sheetName);
        }
        for (const n of added) if (!this.armRows(side, n.id, n.type).some((r) => r.removed)) this.armRowFor(side, n.id, n.type, undefined, n.sheetName, true);
      }
      this.stagePromotion(rows, moved);
      return { ops: [...this.armSheetsGone(w.id), { kind: "setExperiment", experiment: x.id, arms: [...others.map((a) => ({ ...a })), control] }] };
    }, false, true); // stamped: the base's new values are what the kept sides' changes now stand over
    return { ...change, moved };
  }

  /**
   * What archiveExperiment would do, without doing it: the confirmation's list. `blocks` is each
   * field the archived experiment will change, which no other experiment can change while it stands.
   */
  previewArchive(experiment: string, winner: string): ArchiveReport {
    return this.trial(() => {
      const c = this.archiveExperiment(experiment, winner);
      const x = this.experimentNamed(experiment);
      const blocks = new Set<string>();
      const sides: ArchiveReport["sides"] = [];
      for (const a of x.arms) {
        let changed = 0, added = 0, removed = 0;
        for (const { entity: e } of this.project.armRows(a.id)) {
          if (!e?.active || e.id === null) continue;
          if (e.removed) removed++;
          else if (this.baseRows(e.id, e.type).length) {
            changed++;
            for (const f of Object.keys(this.armFields(e))) blocks.add(`${e.type} ${e.id}.${f.split("@")[0]}`);
          } else if (e.cond === undefined) added++;
        }
        sides.push({ name: a.name, changed, added, removed });
      }
      return { ...c, report: { experiment: x.name, winner: String(winner).trim(), sides, blocks: [...blocks].sort(), moved: c.moved } };
    });
  }

  /** An arm's rows, once validation finds no errors on its sheets: what promoting it writes. */
  private promotable(x: ExperimentDoc, a: ArmDoc): { entity: Entity | null }[] {
    const bad = validate(this.project).issues.filter((i) => i.level === "error" && i.at && this.project.doc.sheets.get(i.at.sheet)?.pack === a.id);
    if (bad.length) throw new ApiError("bad-value", `${x.name}/${a.name} has ${bad.length} error${bad.length === 1 ? "" : "s"} (${bad[0]!.message}): fix ${bad.length === 1 ? "it" : "them"} before promoting it`);
    return this.project.armRows(a.id);
  }

  /** Write an arm's rows into the base (§15.6), then move its new entities down where one pack uses them. */
  private stagePromotion(rows: readonly { entity: Entity | null }[], moved: PromotedMove[]): void {
    // What the base has before: the arm's other entities are new.
    const armBase = new Set<string>();
    for (const { entity: e } of rows) if (e?.id && this.baseRows(e.id, e.type).length) armBase.add(`${e.type}|${e.id}`);
    const plans: (() => Planned)[] = [];
    for (const { entity: e } of rows) {
      if (!e?.active || e.id === null) continue;
      const id = e.id, type = e.type;
      if (e.removed) {
        plans.push(() => this.deleteOpsOf(id, type));
        continue;
      }
      const fields = this.armFields(e);
      if (armBase.has(`${type}|${id}`)) {
        const spec = e.cond === undefined ? fields : Object.fromEntries(Object.entries(fields).map(([k, v]) => [`${k}@${e.cond}`, v]));
        plans.push(() => this.setOps(id, spec, true, type));
      } else plans.push(() => this.createOps(type, { $id: id, ...(e.cond === undefined ? {} : { $where: e.cond }), ...fields }, {}));
    }
    for (const plan of plans) for (const op of plan().ops) this.stage(op);
    // The new entities came in at root: each used only from below goes down to the pack its users share (§7.4).
    const fresh = new Set<string>();
    for (const { entity: e } of rows) if (e?.active && e.id !== null && !e.removed && e.cond === undefined && !armBase.has(`${e.type}|${e.id}`)) fresh.add(`${e.type}|${e.id}`);
    if (!fresh.size) return;
    const byPack = new Map<string, EntityName[]>();
    for (const s of suggestMoves(this.project, this.project.wb.root))
      if (fresh.has(`${s.type}|${s.id}`)) {
        (byPack.get(s.to) ?? byPack.set(s.to, []).get(s.to)!).push({ id: s.id, type: s.type });
        moved.push({ id: s.id, type: s.type, pack: s.to });
      }
    for (const [pack, ids] of byPack) for (const op of this.moveOps(ids, pack, {}).ops) this.stage(op);
  }

  /** A field key (`damage`, `damage@ios`, `name@fr`) split into its field and the row condition it's set on. */
  private keyParts(type: string, key: string): { field: string; spec: string; cond: string | undefined } {
    const at = key.indexOf("@");
    const field = at < 0 ? key : key.slice(0, at);
    const def = this.schema.types.get(type)?.fieldByName.get(field)?.def;
    const locale = at >= 0 && !!def && isLocaleSpec(this.schema, def, key.slice(at + 1));
    return { field, spec: at < 0 || locale ? key : field, cond: at < 0 || locale ? undefined : key.slice(at + 1).trim() };
  }

  /**
   * A side's own change to a key, if it has one, and its cell (null for a translation: what it
   * stands over is its row's text, not the base's value): a row with the key's condition exactly, changing
   * the field. A less specific one doesn't cover it, since the base's override for the key won
   * over it where it holds; a more specific one still wins over what freezing writes.
   */
  private coveringCell(mine: readonly Entity[], type: string, key: string): { cell: { sheet: SheetId; row: RowId; col: ColId } | null } | null {
    const { spec, cond } = this.keyParts(type, key);
    for (const r of mine) {
      if (r.removed || !(spec in this.armFields(r))) continue;
      if (cond === undefined ? r.cond !== undefined : r.cond === undefined || !sameRowCondition(this.schema, r.cond, cond)) continue;
      const at = (spec.includes("@") ? null : r.fields.get(spec)?.cells[0]) ?? null;
      return { cell: at?.col ? { sheet: at.sheet, row: at.row, col: at.col } : null };
    }
    return null;
  }

  /** Copy a key's value as the base had it before the promotion into a side's rows. */
  private freezeKey(side: ArmDoc, t: { id: string; type: string; sheetName: string; old: Record<string, JsonValue> }, key: string): void {
    const { field, spec, cond } = this.keyParts(t.type, key);
    let v = t.old[key];
    if (v === undefined && cond !== undefined) {
      // No override of its own there: the most specific one of the base's that held there, else the field.
      const want = rowCondition(this.schema, cond);
      let best: { n: number; v: JsonValue } | null = null;
      if (!("error" in want))
        for (const [k, x] of Object.entries(t.old)) {
          if (!k.startsWith(`${field}@`)) continue;
          const c = rowCondition(this.schema, k.slice(field.length + 1));
          if ("error" in c || !contains(c.condition, want.condition)) continue;
          const n = Object.keys(c.condition.is).length + Object.keys(c.condition.ranges ?? {}).length;
          if (!best || n > best.n) best = { n, v: x };
        }
      v = best ? best.v : t.old[field];
    }
    // What players got: a formula's value, not the formula, which may read differently from the arm.
    if (v !== null && typeof v === "object" && !Array.isArray(v) && "$invalid" in v) return;
    const got = v !== null && typeof v === "object" && !Array.isArray(v) && "$value" in v ? (v as { $value: JsonValue }).$value : v;
    const value: JsonValue = got === undefined || got === null ? { $formula: "=BLANK()" } : got;
    const e = this.armRowFor(side, t.id, t.type, cond, t.sheetName);
    for (const op of spec.includes("@") ? this.overlayOps(e, spec, value, { [spec]: value }, true) : this.fieldOps(e, spec, value, true)) this.stage(op);
  }

  /** Set fields of an entity in an arm (§15.6): `field@ios` in its `@ios` row; null takes a change back. */
  setInArm(spec: string, id: string, fields: Record<string, JsonValue>, opts: { force?: boolean; type?: string } = {}): Change {
    return this.write(() => {
      const { arm } = this.armNamed(spec);
      for (const k of Object.keys(fields)) if (k.startsWith("$") && k !== "$confirmed") throw new ApiError("bad-value", `${k} can't be set in an arm: an arm changes fields, adds entities (create) and removes them (delete)`);
      const known = this.armEntity(arm, id, opts.type);
      const ops: Op[] = [];
      if ("$confirmed" in fields) {
        // Changes that still stand over the base as it is now (§15.4): their record made again.
        const list = fields.$confirmed;
        if (!Array.isArray(list) || !list.every((x) => typeof x === "string")) throw new ApiError("bad-value", '$confirmed is a list of the fields whose changes still stand: ["damage", "damage@ios"]');
        fields = Object.fromEntries(Object.entries(fields).filter(([k]) => k !== "$confirmed"));
        for (const spec2 of list as string[]) {
          const cut = spec2.indexOf("@");
          const field = cut < 0 ? spec2 : spec2.slice(0, cut);
          const cond = cut < 0 ? undefined : spec2.slice(cut + 1).trim();
          const row = this.armRows(arm, id, known.type).find((r) => !r.removed && (cond === undefined ? r.cond === undefined : r.cond !== undefined && sameRowCondition(this.schema, r.cond, cond)));
          const at = row?.fields.get(field)?.cells[0];
          if (!at?.col || (row!.fields.get(field)!.value === undefined && !row!.fields.get(field)!.formula)) throw new ApiError("not-found", `${spec} doesn't change ${spec2} of ${id}`);
          (this.confirming ??= []).push({ sheet: at.sheet, row: at.row, col: at.col });
        }
      }
      const byCond = new Map<string | undefined, Record<string, JsonValue>>();
      for (const [name, value] of Object.entries(fields)) {
        const at = name.indexOf("@");
        const field = at < 0 ? name : name.slice(0, at);
        const def = this.schema.types.get(known.type)?.fieldByName.get(field)?.def;
        const cond = at < 0 || (def && isLocaleSpec(this.schema, def, name.slice(at + 1))) ? undefined : name.slice(at + 1).trim();
        const k = cond === undefined ? name : field;
        (byCond.get(cond) ?? byCond.set(cond, {}).get(cond)!)[k] = value;
      }
      for (const [cond, f] of byCond) {
        const e = this.armRowFor(arm, known.id!, known.type, cond, known.sheetName);
        for (const [name, value] of Object.entries(f)) ops.push(...(name.includes("@") ? this.overlayOps(e, name, value, f, opts.force ?? false) : this.fieldOps(e, name, value, opts.force ?? false)));
      }
      return { ops };
    }, false, true);
  }

  /**
   * Start changing a base field in an arm (§15.6): the entity's row there, with the field as the
   * base has it, to edit in the arm's sheet. A blank field gives the row alone.
   */
  copyToArm(spec: string, id: string, field: string, opts: { type?: string } = {}): Change {
    const { arm } = this.armNamed(spec);
    const known = this.armEntity(arm, id, opts.type);
    const main = mainRow(this.schema, this.baseRows(known.id, known.type));
    if (!main) throw new ApiError("not-found", `${known.id} is new in ${spec}: change it on the arm's sheet`);
    const v = (this.entityJson(main) as Record<string, JsonValue>)[field];
    const value = v !== null && typeof v === "object" && !Array.isArray(v) && "$formula" in v ? { $formula: v.$formula } : v;
    if (value !== undefined && value !== null) return this.setInArm(spec, known.id, { [field]: value }, { type: known.type });
    const at = field.indexOf("@");
    const def = this.schema.types.get(known.type)?.fieldByName.get(at < 0 ? field : field.slice(0, at))?.def;
    if (!def) throw new ApiError("not-found", `${known.type} has no field ${field}`);
    const cond = at < 0 || isLocaleSpec(this.schema, def, field.slice(at + 1)) ? undefined : field.slice(at + 1).trim();
    return this.write(() => {
      this.armRowFor(arm, known.id, known.type, cond, known.sheetName);
      return { ops: [] };
    }, false, true);
  }

  /** A new entity in an arm (§15.6): it exists only there, in the root pack. */
  createInArm(spec: string, type: string, fields: Record<string, JsonValue>): Change {
    return this.write(() => {
      const { arm } = this.armNamed(spec);
      const t = this.schema.types.get(type);
      if (!t) throw new ApiError("unknown-type", `No type called ${type}`);
      if (t.def.singleton || t.def.ids === "auto") throw new ApiError("bad-value", `An arm adds entities with IDs; ${type} ${t.def.singleton ? "is a singleton" : "has automatic IDs"}`);
      for (const k of Object.keys(fields)) if (k.startsWith("$") && k !== "$id") throw new ApiError("bad-value", `${k} can't be given in an arm`);
      const id = this.newId(fields.$id, type);
      if (this.armRows(arm, id, type).length) throw new ApiError("exists", `${spec} already has ${type} "${id}"`);
      // On the arm's sheet that has the type already, else one named after it.
      const has = this.project.armRows(arm.id).find((r) => r.entity?.type === type)?.entity;
      const e = this.armRowFor(arm, id, type, undefined, has ? this.project.wb.sheet(has.at.sheet).name : type);
      const ops: Op[] = [];
      for (const [name, value] of Object.entries(fields)) if (name !== "$id" && value !== null) ops.push(...(name.includes("@") ? this.overlayOps(e, name, value, fields, false) : this.fieldOps(e, name, value, false)));
      return { ops };
    }, false, true);
  }

  /** Remove an entity in an arm (§15.6): its `-Weapon` row. Its changes there go; an entity new in the arm just goes. */
  removeInArm(spec: string, id: string, opts: { type?: string } = {}): Change {
    return this.write(() => {
      const { arm } = this.armNamed(spec);
      const mine = this.armRows(arm, id, opts.type);
      const base = this.baseRows(id, opts.type);
      const ops: Op[] = [];
      const bySheet = new Map<SheetId, RowId[]>();
      for (const r of mine) (bySheet.get(r.at.sheet) ?? bySheet.set(r.at.sheet, []).get(r.at.sheet)!).push(r.at.row);
      for (const [sheet, ids] of bySheet) ops.push({ kind: "delete", sheet, axis: "row", ids });
      if (!base.length) {
        if (!mine.length) throw new ApiError("not-found", `No entity "${id}" in the base or in ${spec}`);
        return { ops };
      }
      for (const op of ops) this.stage(op);
      const e = mainRow(this.schema, base)!;
      this.armRowFor(arm, id, e.type, undefined, this.project.wb.sheet(e.at.sheet).name, true);
      return { ops: [] };
    });
  }

  /** Take back an arm's removal of an entity (§15.6): its `-Weapon` rows go, and the arm has it as the base does. */
  restoreInArm(spec: string, id: string, opts: { type?: string } = {}): Change {
    return this.write(() => {
      const { arm } = this.armNamed(spec);
      const gone = this.armRows(arm, id, opts.type).filter((r) => r.removed);
      if (!gone.length) throw new ApiError("not-found", `${spec} doesn't remove "${id}"`);
      const bySheet = new Map<SheetId, RowId[]>();
      for (const r of gone) (bySheet.get(r.at.sheet) ?? bySheet.set(r.at.sheet, []).get(r.at.sheet)!).push(r.at.row);
      return { ops: [...bySheet].map(([sheet, ids]): Op => ({ kind: "delete", sheet, axis: "row", ids })) };
    });
  }

  /** An entity as an arm has it (§15.6): the base's, with the arm's changes; `$arm` says which, `$changed` what. */
  getInArm(spec: string, id: string, opts: { type?: string } = {}): EntityJson {
    const { x, arm } = this.armNamed(spec);
    const mine = this.armRows(arm, id, opts.type).filter((r) => r.active);
    const base = this.baseRows(id, opts.type);
    const label = `${x.name}/${arm.name}`;
    if (mine.some((r) => r.removed)) throw new ApiError("not-found", `${label} removes "${id}"`);
    const plain = mine.find((r) => r.cond === undefined);
    if (!base.length) {
      if (!plain) throw new ApiError("not-found", `No entity "${id}" in the base or in ${label}`);
      const j = this.entityJson(plain);
      return { ...j, $pack: this.project.wb.packName(this.project.wb.root), $arm: label, $new: true };
    }
    const j: EntityJson = { ...this.get(id, opts.type === undefined ? {} : { type: opts.type }) };
    const changed: string[] = [];
    for (const r of mine) {
      const f = this.armFields(r);
      for (const [k, v] of Object.entries(f)) {
        const key = r.cond === undefined ? k : `${k}@${r.cond}`;
        (j as Record<string, JsonValue>)[key] = v;
        changed.push(key);
      }
    }
    return { ...j, $arm: label, $changed: changed };
  }

  /** The base's rows of an ID (and type), active. */
  private baseRows(id: string, type?: string): Entity[] {
    return [...ofTypes(this.schema, entitiesWithId(this.project, id), type)].filter((e) => e.active);
  }

  /** What experiment arms change on a base sheet (§15.6), cell by cell. */
  armMarks(sheet: SheetId): ArmMarkJson[] {
    const marks = new Map<string, ArmMarkJson>();
    if (!this.project.doc.experiments.size) return [];
    const s = this.project.wb.sheet(sheet);
    const d = this.project.doc.sheets.get(sheet);
    if (d?.kind === "arm") {
      const x = [...this.project.doc.experiments.values()].find((y) => y.arms.some((a) => a.id === d.pack));
      const a = x?.arms.find((b) => b.id === d.pack);
      if (!x || !a || s.cols.length < 2) return [];
      const col = s.cols.idAt(2);
      const out: ArmMarkJson[] = [];
      for (const { entity: e } of this.project.armRows(a.id)) {
        if (!e || e.id === null || e.at.sheet !== sheet) continue;
        const main = mainRow(this.schema, this.baseRows(e.id, e.type));
        const at = main ? { sheet: main.at.sheet, row: main.at.row } : { sheet, row: e.at.row, new: true as const };
        out.push({ row: e.at.row, col, arms: [{ experiment: x.name, arm: a.name, state: x.state, ...(e.removed ? { removed: true as const } : {}), ...at }] });
      }
      return out;
    }
    for (const x of this.project.doc.experiments.values())
      for (const a of x.arms)
        for (const { entity: e } of this.project.armRows(a.id)) {
          if (!e?.active || e.id === null) continue;
          const main = mainRow(this.schema, this.baseRows(e.id, e.type));
          if (!main || main.at.sheet !== sheet) continue;
          const add = (col: ColId, removed: boolean) => {
            const k = `${main.at.row}|${col}`;
            const m = marks.get(k) ?? marks.set(k, { row: main.at.row, col, arms: [] }).get(k)!;
            if (m.arms.some((y) => y.experiment === x.name && y.arm === a.name)) return;
            m.arms.push({ experiment: x.name, arm: a.name, state: x.state, ...(removed ? { removed: true as const } : {}), sheet: e.at.sheet, row: e.at.row });
          };
          if (e.removed) {
            if (s.cols.length > 1) add(s.cols.idAt(2), true); // its ID cell
            continue;
          }
          for (const [name, entry] of e.fields) {
            if (entry.value === undefined && !entry.formula) continue;
            const c = main.fields.get(name)?.cells[0];
            if (c?.col) add(c.col, false);
          }
        }
    return [...marks.values()];
  }

  /** An arm's rows of an ID (and type). */
  private armRows(arm: ArmDoc, id: string, type?: string): Entity[] {
    const out: Entity[] = [];
    for (const { entity: e } of this.project.armRows(arm.id)) if (e && e.id === id && (type === undefined || e.type === type)) out.push(e);
    return out;
  }

  /** What an arm's row fills in, as `set` takes it: values, or `{ $formula }` for a formula. */
  private armFields(e: Entity): Record<string, JsonValue> {
    // Its own cells only: with no index, the base's override rows for the ID would be read as its own.
    const j = this.entityJson(e, NO_ROWS) as Record<string, JsonValue>;
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(j)) if (!k.startsWith("$") && v !== null && v !== undefined) out[k] = v;
    return out;
  }

  /** The entity a set in an arm changes: the base's, or one new in the arm. */
  private armEntity(arm: ArmDoc, id: string, type?: string): { id: string; type: string; sheetName: string } {
    const base = this.baseRows(id, type);
    if (base.length) {
      const kinds = new Set(base.map((e) => e.type));
      if (kinds.size > 1) throw new ApiError("ambiguous", `"${id}" is the ID of a ${[...kinds].sort().join(" and a ")}: say which type`);
      const e = mainRow(this.schema, base)!;
      return { id, type: e.type, sheetName: this.project.wb.sheet(e.at.sheet).name };
    }
    const mine = this.armRows(arm, id, type).find((r) => !r.removed);
    if (mine) return { id, type: mine.type, sheetName: this.project.wb.sheet(mine.at.sheet).name };
    throw new ApiError("not-found", `No entity "${id}" in the base or in the arm: add one to the arm with create`);
  }

  /**
   * An arm's row for an entity, where it holds (`cond`): the one it has, or a new one at the end
   * of the arm's sheet named `sheetName` (made if it isn't there). `removed`: a `-Weapon` row.
   */
  private armRowFor(arm: ArmDoc, id: string, type: string, cond: string | undefined, sheetName: string, removed = false): Entity {
    if (!removed) {
      const has = this.armRows(arm, id, type).find((r) => !r.removed && (cond === undefined ? r.cond === undefined : r.cond !== undefined && sameRowCondition(this.schema, r.cond, cond)));
      if (has) return has;
    }
    let sheet = [...this.project.doc.sheets.values()].find((s) => s.kind === "arm" && s.pack === arm.id && s.name.toLowerCase() === sheetName.toLowerCase())?.id;
    if (sheet === undefined) {
      sheet = this.project.wb.freshSheetId();
      this.stage({ kind: "createSheet", sheet, name: sheetName, pack: arm.id, sheetKind: "arm" });
    }
    // Room for the type's fields as its default layout has them, so a new entity's missing ones show as blank cells.
    if (!this.project.doc.sheets.get(sheet)!.layouts.has(type)) this.growColumns(sheet, 2 + (this.schema.types.get(type)?.fields.length ?? 0));
    const row = this.project.wb.sheet(sheet).rows.freshIds(1)[0]!;
    this.stage({ kind: "insert", sheet, axis: "row", after: this.lastUsedRow(sheet), ids: [row] });
    this.stage(this.cellOp(sheet, row, this.colAt(sheet, 1), { v: removed ? `-${type}` : type }));
    this.stage(this.cellOp(sheet, row, this.colAt(sheet, 2), { v: cond === undefined ? id : `${id}@${cond}` }));
    const e: Entity = { type, id, pack: arm.id, at: { sheet, row }, active: true, fields: new Map() };
    if (cond !== undefined) e.cond = cond;
    return e;
  }

  /** Ops removing an arm's sheets, for an arm going away. */
  private armSheetsGone(arm: string): Op[] {
    return [...this.project.doc.sheets.values()].filter((s) => s.kind === "arm" && s.pack === arm).map((s): Op => ({ kind: "removeSheet", sheet: s.id }));
  }

  private experimentNamed(name: string): ExperimentDoc {
    const n = String(name).trim().toLowerCase();
    const x = [...this.project.doc.experiments.values()].find((e) => e.name.toLowerCase() === n);
    if (!x) {
      const all = [...this.project.doc.experiments.values()].map((e) => e.name);
      throw new ApiError("not-found", `No experiment called ${name}${all.length ? `: there's ${all.join(", ")}` : ""}`);
    }
    return x;
  }

  /** An experiment's arm, named `priceTest/cheap`. */
  private armNamed(spec: string): { x: ExperimentDoc; arm: ArmDoc } {
    const cut = typeof spec === "string" ? spec.indexOf("/") : -1;
    if (cut < 0) throw new ApiError("bad-value", `An arm is named with its experiment, as priceTest/cheap: not ${JSON.stringify(spec)}`);
    const x = this.experimentNamed(spec.slice(0, cut));
    const n = spec.slice(cut + 1).trim();
    const arm = x.arms.find((a) => a.name.toLowerCase() === n.toLowerCase());
    if (!arm) throw new ApiError("not-found", n.toLowerCase() === "control" ? `control is the base: edit the base itself` : `${x.name} has no arm ${n}: it has ${x.arms.map((a) => a.name).join(", ")}`);
    return { x, arm };
  }

  /** Arm IDs no pack or arm has. */
  private freshArmIds(n: number): string[] {
    const taken = new Set<string>([...this.project.doc.packs.keys()]);
    for (const x of this.project.doc.experiments.values()) for (const a of x.arms) taken.add(a.id);
    const out: string[] = [];
    for (let i = 1; out.length < n; i++) {
      const id = `arm${this.project.wb.idSalt}${i}`;
      if (!taken.has(id)) out.push(id), taken.add(id);
    }
    return out;
  }

  /** The ops deleting an entity and its override rows (delete's). */
  private deleteOpsOf(id: string, type: string): Planned {
    const e = this.find(id, type);
    const bySheet = new Map<SheetId, RowId[]>();
    for (const r of [e, ...this.overrideRows(e)]) (bySheet.get(r.at.sheet) ?? bySheet.set(r.at.sheet, []).get(r.at.sheet)!).push(r.at.row);
    return { ops: [...bySheet].map(([sheet, ids]): Op => ({ kind: "delete", sheet, axis: "row", ids })) };
  }

  commentOut(id: string, opts: { type?: string } = {}): Change {
    return this.set(id, { $active: false }, opts);
  }

  uncomment(id: string, opts: { type?: string } = {}): Change {
    return this.set(id, { $active: true }, opts);
  }

  /** Delete an entity's row. Refs to it break, and validation says where. */
  delete(id: string, opts: { type?: string } = {}): Change {
    return this.write(() => {
      const e = this.find(id, opts.type);
      // Its override rows (§15.3) are part of it.
      const bySheet = new Map<SheetId, RowId[]>();
      for (const r of [e, ...this.overrideRows(e)]) (bySheet.get(r.at.sheet) ?? bySheet.set(r.at.sheet, []).get(r.at.sheet)!).push(r.at.row);
      return { ops: [...bySheet].map(([sheet, ids]): Op => ({ kind: "delete", sheet, axis: "row", ids })) };
    });
  }

  /**
   * Make a pack (DESIGN §7.1) under root, or under the pack `parent` names. Pack names are
   * unique. Its sheets' entities may refer to its own and its ancestors' (§7.2).
   */
  createPack(name: string, parent?: string): Change {
    return this.write(() => {
      const n = typeof name === "string" ? name.trim() : "";
      if (n === "" || n.includes("/")) throw new ApiError("bad-value", "A pack's name is non-empty text without a /");
      if ([...this.project.wb.packs.values()].some((p) => p.name === n)) throw new ApiError("exists", `There's a pack called ${n} already`);
      const under = parent === undefined ? this.project.wb.root : this.packId(parent);
      let id = n;
      for (let i = 1; this.project.doc.packs.has(id); i++) id = `p${this.project.wb.idSalt}${i}`;
      return { ops: [{ kind: "createPack", pack: id, name: n, parent: under }] };
    });
  }

  /** Rename a pack. Formulas name packs by stable ID, so they keep working, shown with the new name. */
  renamePack(name: string, to: string): Change {
    return this.write(() => {
      const id = this.packId(name);
      const n = this.packName(to);
      if (n === name) return { ops: [] };
      if ([...this.project.wb.packs.values()].some((p) => p.name === n && p.id !== id)) throw new ApiError("exists", `There's a pack called ${n} already`);
      return { ops: [{ kind: "renamePack", pack: id, name: n }] };
    });
  }

  /**
   * Move a pack, with its sheets and sub-packs, under another pack (§7.1). What its entities
   * and formulas may refer to changes with it (§7.2): refs or formulas that no longer reach
   * show as issues.
   */
  movePack(name: string, parent: string): Change {
    return this.write(() => {
      const id = this.packId(name);
      if (id === this.project.wb.root) throw new ApiError("bad-value", "The root pack stays where it is");
      const to = this.packId(parent);
      if (this.project.wb.packs.get(id)!.parent === to) return { ops: [] };
      if (this.project.wb.canReach(to, id)) throw new ApiError("bad-value", `${parent} is ${to === id ? "" : "inside "}${name}: a pack can't go inside itself`);
      return { ops: [{ kind: "setPackParent", pack: id, parent: to }] };
    });
  }

  /** Rename a sheet. Formulas refer to it by stable ID, so they keep working, shown with the new name. */
  renameSheet(name: string, to: string, where: { pack?: string } = {}): Change {
    return this.write(() => {
      const sheet = this.anySheet(name, where.pack);
      const s = this.project.wb.sheet(sheet);
      const n = this.sheetName(to);
      if (n === s.name) return { ops: [] };
      const other = this.project.wb.findSheet(s.pack, n);
      if (other && other.id !== sheet) throw new ApiError("exists", `Pack ${this.project.wb.packName(s.pack)} has a sheet called ${n} already`);
      return { ops: [{ kind: "renameSheet", sheet, name: n }] };
    });
  }

  /**
   * Move a sheet to another pack. Its entities are then that pack's (§7.2): refs to them, and
   * formulas reading the sheet, that no longer reach show as issues.
   */
  moveSheet(name: string, to: string, where: { pack?: string } = {}): Change {
    return this.write(() => {
      const sheet = this.anySheet(name, where.pack);
      const s = this.project.wb.sheet(sheet);
      const pack = this.packId(to);
      if (s.pack === pack) return { ops: [] };
      if (this.project.wb.findSheet(pack, s.name)) throw new ApiError("exists", `Pack ${to} has a sheet called ${s.name} already: rename one first`);
      return { ops: [{ kind: "setSheetPack", sheet, pack }] };
    });
  }

  /**
   * Delete a sheet and everything on it, as one change (undo brings it all back). Refused while
   * formulas on other sheets read it: those would have nothing to read, so change them first.
   * Refs to its entities from elsewhere show as issues.
   */
  deleteSheet(name: string, where: { pack?: string } = {}): Change {
    return this.write(() => {
      const sheet = this.anySheet(name, where.pack);
      this.refuseReaders(new Set([sheet]), `${name} is read by formulas elsewhere`);
      return { ops: [{ kind: "removeSheet", sheet }] };
    });
  }

  /**
   * Delete a pack with its sheets and its packs, as one change (undo brings them back). Not
   * the root. Refused while formulas outside it read its sheets.
   */
  deletePack(name: string): Change {
    return this.write(() => {
      const wb = this.project.wb;
      const id = this.packId(name);
      if (id === wb.root) throw new ApiError("bad-value", "The root pack can't be deleted");
      // The pack and those inside it, deepest last, so they're removed deepest first.
      const packs: PackId[] = [id];
      for (let i = 0; i < packs.length; i++) for (const p of wb.projectPacks()) if (p.parent === packs[i]) packs.push(p.id);
      const inside = new Set(packs);
      const sheets = [...wb.sheets.values()].filter((s) => inside.has(s.pack)).map((s) => s.id);
      this.refuseReaders(new Set(sheets), `Sheets in ${name} are read by formulas outside it`);
      return { ops: [...sheets.map((sheet): Op => ({ kind: "removeSheet", sheet })), ...packs.reverse().map((pack): Op => ({ kind: "removePack", pack }))] };
    });
  }

  /** Formulas on other sheets that read these: a refusal naming them, if there are any. */
  private refuseReaders(sheets: Set<SheetId>, what: string): void {
    const readers = this.formulasReading(sheets);
    if (!readers.length) return;
    const shown = readers.slice(0, 5).map((a) => `${a.sheet}!${a.cell}`);
    throw new ApiError("in-use", `${what}: ${shown.join(", ")}${readers.length > 5 ? ` and ${readers.length - 5} more` : ""}. Change those formulas first.`);
  }

  /** Cells outside `sheets` whose formulas read a cell or range on one of them. */
  formulasReading(sheets: Set<SheetId>): CellAddress[] {
    const out: CellAddress[] = [];
    const reads = (e: Expr): boolean => {
      switch (e.k) {
        case "ref":
        case "range":
          return sheets.has(e.sheet);
        case "call":
          return e.args.some(reads);
        case "bin":
          return reads(e.l) || reads(e.r);
        case "neg":
        case "pct":
        case "field":
          return reads(e.e);
        default:
          return false;
      }
    };
    for (const s of this.project.doc.sheets.values()) {
      if (sheets.has(s.id)) continue;
      for (const [k, c] of s.cells) {
        if (c === null || !("f" in c) || !reads(c.f)) continue;
        const [row, col] = splitCellKey(k);
        if (isLive(s.rows, row) && isLive(s.cols, col)) out.push(this.address(s.id, row, col));
      }
    }
    return out;
  }

  /** Put a sheet right after another of its pack (by name), or first with `after: null`. */
  orderSheet(name: string, after: string | null, where: { pack?: string } = {}): Change {
    return this.write(() => {
      const sheet = this.anySheet(name, where.pack);
      const pack = this.project.wb.sheet(sheet).pack;
      let a: SheetId | null = null;
      if (after !== null) {
        const found = this.project.wb.findSheet(pack, after);
        if (!found) throw new ApiError("not-found", `Pack ${this.project.wb.packName(pack)} has no sheet called ${after}`);
        if (found.id === sheet) return { ops: [] };
        a = found.id;
      }
      if (siblingBefore(this.project.doc.sheets, sheet, (x) => x.pack === pack) === a) return { ops: [] };
      return { ops: [{ kind: "orderSheet", sheet, after: a }] };
    });
  }

  /** Put a pack right after another with the same parent (by name), or first with `after: null`. */
  orderPack(name: string, after: string | null): Change {
    return this.write(() => {
      const id = this.packId(name);
      const p = this.project.wb.packs.get(id)!;
      if (p.parent === null) throw new ApiError("bad-value", "The root pack has no place to change");
      let a: PackId | null = null;
      if (after !== null) {
        a = this.packId(after);
        if (a === id) return { ops: [] };
        if (this.project.wb.packs.get(a)!.parent !== p.parent) throw new ApiError("bad-value", `${after} isn't in the same pack as ${name}`);
      }
      if (siblingBefore(this.project.doc.packs, id, (x) => x.parent === p.parent) === a) return { ops: [] };
      return { ops: [{ kind: "orderPack", pack: id, after: a }] };
    });
  }

  private packName(to: string): string {
    const n = typeof to === "string" ? to.trim() : "";
    if (n === "" || n.includes("/")) throw new ApiError("bad-value", "A pack's name is non-empty text without a /");
    return n;
  }

  private sheetName(to: string): string {
    const n = typeof to === "string" ? to.trim() : "";
    if (n === "" || n.includes("!") || n.includes("/")) throw new ApiError("bad-value", "A sheet's name is non-empty text without ! or /");
    return n;
  }

  /** A sheet by name, data or scratch: in the pack given, or the only one of that name. */
  private anySheet(name: string, pack: string | undefined): SheetId {
    const p = pack === undefined ? undefined : this.packId(pack);
    const found = [...this.project.wb.sheets.values()].filter((s) => s.name === name && (p === undefined || s.pack === p));
    if (found.length === 0) throw new ApiError("not-found", `No sheet called ${name}${pack ? ` in pack ${pack}` : ""}`);
    if (found.length > 1) throw new ApiError("ambiguous", `Several packs have a sheet called ${name}: say which pack`);
    return found[0]!.id;
  }

  /**
   * Move entities to another pack (DESIGN §7.4), each onto the sheet there that a new entity
   * of its type would go on (§9.3), or the sheet named, after the last of its type. One change.
   * Every cell of a field goes with it, formats too; formulas pointing at those cells, here or
   * anywhere, are pointed at the new ones, and formulas in the moved rows likewise. The report
   * says what didn't follow, and what the move puts out of reach. An entity already on the
   * sheet it would go to is left as it is.
   */
  moveEntities(ids: readonly EntityName[], pack: string, opts: { sheet?: string } = {}): Change & { report: MoveReport } {
    const before = this.everyIssue();
    let report!: Omit<MoveReport, "issues" | "formulas">;
    let formulas: { sheet: SheetId; row: RowId; col: ColId; why: string }[] = [];
    const change = this.write(() => {
      const r = this.moveOps(ids, pack, opts);
      report = r.report;
      formulas = r.formulas;
      return { ops: r.ops, formulas: [] };
    });
    // Formula cells as they are now the old rows are gone.
    const where = formulas.map((f) => ({ cell: this.address(f.sheet, f.row, f.col), why: f.why }));
    return { ...change, report: { ...report, formulas: where, issues: newIssues(before, this.everyIssue()) } };
  }

  /**
   * Entities that could move down the pack tree (DESIGN §7.4): everything using them is in
   * one branch below them. Each with the lowest pack all its users reach. Ones marked
   * `$keepHere` aren't suggested. `pack` limits it to that pack and its sub-packs.
   */
  suggestMoves(opts: { pack?: string } = {}): MoveSuggestion[] {
    return suggestMoves(this.project, opts.pack === undefined ? undefined : this.packId(opts.pack));
  }

  /**
   * Run a wizard (DESIGN §9.3) with these parameters: the packs and sheets its steps make (if
   * they aren't there), then its rows, contiguous, on its sheet (made if it says `create`): at
   * the end, after its last run there (`afterLastGroup`), or at the selected row (`cursor`, with
   * `opts.cursor`), with `spacing` blank rows before them. One change. Refused, saying why, when
   * a parameter doesn't do, or an ID it would make exists.
   */
  runWizard(name: string, params: Record<string, unknown>, opts: { cursor?: WizardCursor } = {}): Change & { report: WizardReport } {
    const before = this.everyIssue();
    let made: { sheet: SheetId; row: RowId; id: string; type: string }[] = [];
    let sheets: string[] = [];
    let packs: string[] = [];
    const change = this.write(() => {
      const r = this.wizardOps(name, params, opts.cursor);
      ({ made, sheets, packs } = r);
      return { ops: r.ops, formulas: [] };
    });
    const report: WizardReport = {
      made: made.map((m) => ({ id: m.id, type: m.type, sheet: this.project.wb.sheet(m.sheet).name, cell: this.address(m.sheet, m.row, this.colAt(m.sheet, 1)).cell })),
      sheets,
      packs,
      issues: newIssues(before, this.everyIssue()),
    };
    return { ...change, report };
  }

  /** What runWizard would make, without making it. */
  previewWizard(name: string, params: Record<string, unknown>, opts: { cursor?: WizardCursor } = {}): WizardReport {
    return this.trial(() => this.runWizard(name, params, opts));
  }

  /**
   * What applying an edited schema would do (the schema page's preview, DESIGN §5.8), changing
   * nothing: applied (with force) as a trial, and its issues compared with validation's now.
   */
  previewSchema(yaml: string, opts: { issues?: boolean } = {}): SchemaPreview {
    return drain(this.previewSchemaSteps(yaml, opts));
  }

  /**
   * previewSchema a step at a time (DESIGN §12.4 step 5): each step is short but for applying
   * the schema and taking it back, so a server can answer other requests between them, but
   * not with this project, which is mid-trial between steps. Returned early (`return()`), it
   * takes the trial back.
   */
  *previewSchemaSteps(yaml: string, opts: { issues?: boolean } = {}): Generator<void, SchemaPreview, void> {
    const old = this.project.doc.schema;
    if (opts.issues === false)
      try {
        // The plan alone: nothing applied, so no formula recalculated nor row read again.
        const extra = { rules: [] as string[], scratch: [] as CellAddress[], notes: [] as string[] };
        const planned = this.schemaPlan(yaml, true, extra);
        if (planned.ops.length === 0) return { ...NO_PREVIEW, same: true, notes: extra.notes };
        const next = checkSchemaText(yaml, old).schema;
        return { ...NO_PREVIEW, changes: describeSchemaOps(old, next, planned.ops), scratch: extra.scratch, formulas: planned.formulas ?? [], rules: extra.rules, notes: extra.notes, checked: false };
      } catch (e) {
        if (e instanceof OpError) return problemsOf(new ApiError("bad-schema", e.message));
        if (!(e instanceof ApiError)) throw e;
        return problemsOf(e);
      }
    yield* this.validationSteps();
    const before = [...validate(this.project).issues];
    const self = this;
    try {
      return yield* this.trialSteps(() => this.applySchema(yaml, { force: true }), function* (c) {
        if (c.ops.length === 0) return { ...NO_PREVIEW, same: true, notes: c.notes };
        yield* self.validationSteps();
        // Comparing the issues is a step or two of its own: there may be hundreds of thousands.
        const after = validate(self.project).issues;
        yield;
        const added = issuesMinus(after, before);
        yield;
        const fixed = issuesMinus(before, after).length;
        const report: SchemaPreview = {
          ...NO_PREVIEW,
          changes: describeSchemaOps(old, self.project.doc.schema, c.ops),
          scratch: c.scratch,
          formulas: c.formulas,
          rules: c.rules,
          notes: c.notes,
          issues: added.slice(0, PREVIEW_ISSUES).map((i) => self.issueJson(i)),
          added: added.length,
          fixed,
        };
        return report;
      });
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      return problemsOf(e);
    }
  }

  /**
   * A rule checked (the rule form, DESIGN §5.7): on the project as an edited schema would leave
   * it, as a trial, when `yaml` changes more than rules and wizards (which change no data);
   * else, or if the text doesn't apply, on the project as it is.
   */
  checkRule(rule: RuleDef, yaml?: string): RuleCheckJson {
    return drain(this.checkRuleSteps(rule, yaml));
  }

  /** checkRule a step at a time, as previewSchemaSteps: nothing else may use the project until it's done. */
  *checkRuleSteps(rule: RuleDef, yaml?: string): Generator<void, RuleCheckJson, void> {
    const self = this;
    // On entities as validation holds them: validated first, a slice at a time.
    const run = function* () {
      yield* self.validationSteps();
      return ruleCheckJson(yield* checkRuleOn(self.project, rule));
    };
    if (yaml === undefined || !this.changesData(yaml)) return yield* run();
    try {
      return yield* this.trialSteps(() => this.applySchema(yaml, { force: true }), run);
    } catch (e) {
      if (e instanceof ApiError) return yield* run();
      throw e;
    }
  }

  /** A long validation that's due, a slice at a time (validationSlice). */
  private *validationSteps(): Generator<void, void, void> {
    while (validationSlice(this.project, VALIDATION_STEP_MS) !== null) yield;
  }

  /** Whether an edited schema changes more than rules and wizards; false if it doesn't read. */
  private changesData(yaml: string): boolean {
    const now = this.project.doc.schema;
    const { schema, issues } = parseSchema(yaml, { existing: now });
    if (issues.length > 0) return false;
    const data = (s: Schema) => JSON.stringify({ ...s, rules: [], wizards: [] });
    return data(schema) !== data(now);
  }

  /**
   * A change's report, the change taken back at once: made on the project itself and undone
   * before anything else runs, rather than on a copy, which a large project would take
   * seconds to build (DESIGN §12.4 step 5). The undo history is left as it was.
   */
  /**
   * trial a step at a time: `apply` makes the change, `then` works out the report from it,
   * pausing as it goes; however it ends (returned early too), the change is taken back.
   */
  private *trialSteps<C extends Change, R>(apply: () => C, then: (c: C) => Generator<void, R, void>): Generator<void, R, void> {
    const done = this.done.length;
    const undone = this.undone;
    const mark = this.project.trialMark();
    // Validation by what the schema change touched works on a copy of what's held, put back after.
    const kept = keepValidation(this.project, true);
    const c = apply();
    try {
      const report = yield* then(c);
      yield; // taking it back is a step of its own
      return report;
    } finally {
      this.project.apply(c.inverse);
      if (this.project.trialTakenBack(mark)) putBackValidation(this.project, kept);
      else releaseValidation(kept);
      this.done.length = done;
      this.undone = undone;
    }
  }

  private trial<R>(run: () => Change & { report: R }): R {
    const done = this.done.length;
    const undone = this.undone;
    const mark = this.project.trialMark();
    const kept = keepValidation(this.project);
    const r = run();
    this.project.apply(r.inverse);
    if (this.project.trialTakenBack(mark)) putBackValidation(this.project, kept);
    this.done.length = done;
    this.undone = undone;
    return r.report;
  }

  private wizardOps(name: string, params: Record<string, unknown>, cursor: WizardCursor | undefined) {
    const wb = this.project.wb;
    const w = this.schema.schema.wizards.find((x) => x.name === name);
    if (!w) throw new ApiError("not-found", `No wizard called ${name}`);
    const { plan, problems } = planWizard(w, params);
    if (!plan) throw new ApiError("bad-value", `${w.title ?? name} can't run: ${problems.join("; ")}`);
    const packs: string[] = [];
    const sheets: string[] = [];
    // The steps: packs, then sheets, each only if it isn't there.
    for (const p of plan.packs) {
      if (wb.projectPacks().some((x) => x.name === p.name)) continue;
      if (p.name === "" || p.name.includes("/")) throw new ApiError("bad-value", `A pack's name is non-empty text without a / (got "${p.name}")`);
      let id = p.name;
      for (let i = 1; this.project.doc.packs.has(id); i++) id = `p${wb.idSalt}${i}`;
      this.stage({ kind: "createPack", pack: id, name: p.name, parent: this.packId(p.parent) });
      packs.push(p.name);
    }
    for (const s of plan.sheets) {
      const pack = this.packId(s.pack);
      if (wb.findSheet(pack, s.name)) continue;
      this.stage({ kind: "createSheet", sheet: wb.freshSheetId(), name: s.name, pack, sheetKind: "data" });
      sheets.push(s.name);
    }
    // Where the rows go: each sheet's rows together, in template order. The wizard's own sheet
    // takes the cursor; other sheets (and it, with no cursor) the wizard's position.
    const groups = new Map<string, { at: { name: string; pack: string }; rows: typeof plan.rows }>();
    for (const pr of plan.rows) {
      const key = `${pr.sheet.pack}\u0000${pr.sheet.name}`;
      if (!groups.has(key)) groups.set(key, { at: pr.sheet, rows: [] });
      groups.get(key)!.rows.push(pr);
    }
    const ops: Op[] = [];
    const made: { sheet: SheetId; row: RowId; id: string; type: string }[] = [];
    for (const g of groups.values()) {
      let sheet: SheetId;
      let after: RowId | null;
      let spacing = w.spacing ?? 0;
      const own = g.at.name === plan.sheet.name && g.at.pack === plan.sheet.pack;
      if (w.position === "cursor" && cursor && own) {
        sheet = this.dataSheet(cursor.sheet, cursor.pack);
        const live = wb.sheet(sheet).rows.liveIds();
        if (!Number.isInteger(cursor.row) || cursor.row < 1) throw new ApiError("bad-value", "The cursor is a row number, from 1");
        after = cursor.row > 1 ? (live[Math.min(cursor.row, live.length + 1) - 2] ?? null) : null;
        if (cursor.row > live.length + 1) this.growRows(sheet, cursor.row - 1);
        spacing = 0;
      } else {
        const pack = this.packId(g.at.pack);
        const found = wb.findSheet(pack, g.at.name);
        if (!found) {
          if (!plan.sheet.create) throw new ApiError("not-found", `No sheet called ${g.at.name} in pack ${g.at.pack}: the wizard doesn't make it`);
          sheet = this.newSheet(g.at.name, pack);
          sheets.push(g.at.name);
        } else {
          if (found.kind !== "data") throw new ApiError("bad-value", `${g.at.name} is a scratch sheet: entities live on data sheets`);
          sheet = found.id;
        }
        after = this.lastUsedRow(sheet);
        if (w.position === "afterLastGroup") {
          const flags = this.project.doc.sheets.get(sheet)!.rowFlags;
          const last = [...wb.sheet(sheet).rows.liveIds()].reverse().find((r) => flags.get(r)?.has(`wizard:${name}`));
          if (last !== undefined) after = last;
        }
      }
      if (after === null) spacing = 0;
      this.growColumns(sheet, 2);
      const ids = wb.sheet(sheet).rows.freshIds(spacing + g.rows.length);
      if (ids.length) this.stage({ kind: "insert", sheet, axis: "row", after, ids });
      g.rows.forEach((pr, i) => {
        const row = ids[spacing + i]!;
        const t = this.schema.types.get(pr.type);
        if (!t || t.def.singleton) throw new ApiError("unknown-type", `No entity type called ${pr.type}`);
        const id = this.newId(pr.id, pr.type);
        ops.push(
          this.cellOp(sheet, row, this.colAt(sheet, 1), { v: pr.type }),
          this.cellOp(sheet, row, this.colAt(sheet, 2), { v: id }),
          { kind: "setRowFlag", sheet, row, flag: `wizard:${name}`, on: true },
        );
        const e: Entity = { type: pr.type, id, pack: wb.sheet(sheet).pack, at: { sheet, row }, active: true, fields: new Map() };
        for (const [k, v] of Object.entries(pr.fields)) {
          // Text for a field that isn't text is read as it would be typed: JSON, a number, TRUE.
          const kind = t.fieldByName.get(k)?.def.type.kind;
          let value: JsonValue = v;
          if (typeof v === "string" && kind && ["list", "struct", "union", "json", "int", "float", "bool"].includes(kind))
            try {
              value = JSON.parse(kind === "bool" ? v.toLowerCase() : v) as JsonValue;
            } catch {
              // left as text: the field says what's wrong
            }
          ops.push(...this.fieldOps(e, k, value, false));
        }
        made.push({ sheet, row, id, type: pr.type });
      });
    }
    return { ops, made, sheets, packs };
  }

  /** Rows up to `count`, made now if the sheet is shorter, as growColumns does columns. */
  private growRows(sheet: SheetId, count: number): void {
    const rows = this.project.wb.sheet(sheet).rows;
    if (rows.length >= count) return;
    this.stage({ kind: "insert", sheet, axis: "row", after: this.project.doc.sheets.get(sheet)!.rows.order.at(-1) ?? null, ids: rows.freshIds(count - rows.length) });
  }

  /** What moveEntities would do, without doing it. */
  previewMove(ids: readonly EntityName[], pack: string, opts: { sheet?: string } = {}): MoveReport {
    return this.trial(() => this.moveEntities(ids, pack, opts));
  }

  /**
   * A move reviewed, as the move panel shows it: what the entities refer to that the pack
   * can't reach is offered to move along, ticked; what refers to them and would lose them is
   * offered, not ticked; `choices` ticks or unticks offers by their `key`. The preview moves
   * the ticked ones too, and what they refer to is offered in turn.
   */
  reviewMove(ids: readonly EntityName[], pack: string | null, opts: { sheet?: string; choices?: Record<string, boolean> } = {}): MoveReview {
    const wb = this.project.wb;
    const key = (n: { id: string; type: string }) => `${n.type}:${n.id}`;
    // Each by its type, so those sharing an ID with another type are told apart (§5.2).
    const all = new Map<string, { id: string; type: string }>();
    const here = new Set<PackId>();
    let first: ApiError | null = null;
    for (const n of ids)
      try {
        const e = this.findName(n);
        all.set(key({ id: e.id!, type: e.type }), { id: e.id!, type: e.type });
        here.add(e.pack);
      } catch (x) {
        if (!(x instanceof ApiError)) throw x;
        first ??= x;
      }
    pack ??= (wb.projectPacks().find((x) => !here.has(x.id)) ?? wb.projectPacks()[0]!).name;
    const to = pack;
    const offers = new Map<string, MoveOffer>();
    if (first) return { pack: to, all: [...all.values()], offers: [], report: null, error: first.message };
    const choice = (o: MoveOffer) => opts.choices?.[o.key] ?? o.start;
    const offer = (id: string, type: string, why: string, start: boolean) => {
      const k = key({ id, type });
      if (!offers.has(k) && !all.has(k)) offers.set(k, { id, type, key: k, why, start });
    };
    let report: MoveReport | null = null;
    try {
      for (let i = 0; i < 20; i++) {
        report = this.previewMove([...all.values()], to, opts.sheet ? { sheet: opts.sheet } : {});
        for (const n of report.needs) offer(n.to, n.toType, `${n.from}.${n.field} refers to it, and ${to} can't reach where it is`, true);
        for (const n of report.breaks) offer(n.from, n.fromType, `its ${n.field} refers to ${n.to}, and won't reach it in ${to}`, false);
        let more = false;
        for (const o of offers.values())
          if (choice(o) && !all.has(o.key)) {
            all.set(o.key, { id: o.id, type: o.type });
            more = true;
          }
        if (!more) break;
      }
      return { pack: to, all: [...all.values()], offers: [...offers.values()], report, error: null };
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      return { pack: to, all: [...all.values()], offers: [...offers.values()], report: null, error: e.message };
    }
  }

  /** The entity a patch names: by ID, of the type if it says (§5.2). */
  private findName(n: EntityName): Entity {
    if (typeof n === "string") return this.find(n);
    if (n === null || typeof n !== "object" || typeof n.id !== "string" || typeof n.type !== "string") throw new ApiError("bad-value", 'Name an entity by its ID, or as { "id": …, "type": … }');
    return this.find(n.id, n.type);
  }

  private moveOps(ids: readonly EntityName[], packName: string, opts: { sheet?: string }): { ops: Op[]; report: Omit<MoveReport, "issues" | "formulas">; formulas: { sheet: SheetId; row: RowId; col: ColId; why: string }[] } {
    if (!Array.isArray(ids) || ids.length === 0) throw new ApiError("bad-value", "Say which entities to move");
    const pack = this.packId(packName);
    const wb = this.project.wb;
    const doc = this.project.doc;
    const seen = new Set<string>();
    const withRows = (e: Entity) => [e, ...this.overrideRows(e)]; // its override rows go with it (§15.3)
    const ents = ids.flatMap((n) => withRows(this.findName(n))).filter((e) => !seen.has(`${e.at.sheet}|${e.at.row}`) && seen.add(`${e.at.sheet}|${e.at.row}`));
    const { needs, breaks } = moveReach(this.project, ents, pack);
    const moved = new Map<string, Moved>();
    const rows = new Set<string>();
    const lk = (c: LayoutColumn) => `${c.field}|${c.path.join(".")}|${c.index ?? ""}`;
    const plans: { e: Entity; to: SheetId; row: RowId; whole: Set<string>; layout: Layout }[] = [];
    const report: Omit<MoveReport, "issues" | "formulas"> = { moved: [], needs, breaks, lost: [] };
    const formulas: { sheet: SheetId; row: RowId; col: ColId; why: string }[] = [];

    // Each entity's new row, made now (with its type and ID), so the next of its type goes after it.
    for (const e of ents) {
      const where: Placement = { pack: packName };
      if (opts.sheet !== undefined) where.sheet = opts.sheet;
      const { sheet: to, after } = this.placement(e.type, where);
      if (to === e.at.sheet) continue;
      const from = wb.sheet(e.at.sheet);
      const row = wb.sheet(to).rows.freshIds(1)[0]!;
      this.stage({ kind: "insert", sheet: to, axis: "row", after, ids: [row] });
      this.growColumns(to, 2);
      rows.add(`${e.at.sheet}|${e.at.row}`);
      // Its row's flags go with it.
      for (const flag of doc.sheets.get(e.at.sheet)!.rowFlags.get(e.at.row) ?? []) this.stage({ kind: "setRowFlag", sheet: to, row, flag, on: true });
      for (const pos of [1, 2]) {
        const col = from.cols.idAt(pos);
        const dest = wb.sheet(to).cols.idAt(pos);
        moved.set(`${e.at.sheet}|${e.at.row}|${col}`, { sheet: to, row, col: dest });
        this.stage(this.cellOp(to, row, dest, doc.sheets.get(e.at.sheet)!.cells.get(cellKey(e.at.row, col)) ?? null));
      }
      // Each field's column there: the same one (by field, sub-field and index), added if the
      // sheet's default layout runs short. One it lacks (split there, say) is written as a value.
      const t = this.schema.types.get(e.type)!;
      const old = this.project.layout(e.at.sheet, e.type);
      let there = this.project.layout(to, e.type);
      const whole = new Set<string>();
      for (const c of old) {
        let dest = there.find((x) => lk(x) === lk(c));
        if (!dest && !doc.sheets.get(to)!.layouts.has(e.type) && !c.path.length && c.index === undefined) {
          this.growColumns(to, 3 + t.fields.findIndex((f) => f.def.id === c.field));
          there = this.project.layout(to, e.type);
          dest = there.find((x) => lk(x) === lk(c));
        }
        if (dest) moved.set(`${e.at.sheet}|${e.at.row}|${c.col}`, { sheet: to, row, col: dest.col });
        else whole.add(c.field);
      }
      // Its translations and overrides (§15.2, §15.5): each to the same column there, made if need be.
      const fromDoc = doc.sheets.get(e.at.sheet)!;
      const overlays: { col: ColId; field: string; key: { locale: string } | { condition: string } }[] = [
        ...translationColumns(this.schema, fromDoc, e.type).map((c) => ({ col: c.col, field: c.field, key: { locale: c.locale! } })),
        ...overrideColumns(this.schema, fromDoc, e.type).map((c) => ({ col: c.col, field: c.field, key: { condition: c.text } })),
      ];
      for (const o of overlays) {
        const content = fromDoc.cells.get(cellKey(e.at.row, o.col));
        const def = t.fields.find((f) => f.def.id === o.field)?.def;
        if (content === undefined || content === null || !def) continue;
        const dest = this.overlayColumn(to, e.type, def, o.key, true);
        if (dest !== null) moved.set(`${e.at.sheet}|${e.at.row}|${o.col}`, { sheet: to, row, col: dest });
      }
      plans.push({ e, to, row, whole, layout: old });
      if (e.cond === undefined) report.moved.push({ id: e.id!, type: e.type, sheet: wb.sheet(to).name, pack: packName });
    }

    // The cells, each to its new place; formulas in them follow too.
    const ops: Op[] = [];
    for (const { e, to, row, whole, layout } of plans) {
      const s = doc.sheets.get(e.at.sheet)!;
      const fieldCols = new Map(layout.map((c) => [c.col, c.field]));
      for (const [k, content] of s.cells) {
        const [r, col] = splitCellKey(k);
        if (r !== e.at.row) continue;
        const dest = moved.get(`${e.at.sheet}|${r}|${col}`);
        const format = s.formats.get(k);
        if (dest && format) ops.push({ kind: "setFormat", sheet: to, row, col: dest.col, format });
        if (content === null) continue;
        if (!dest) {
          if (!whole.has(fieldCols.get(col) ?? "")) report.lost.push(this.address(e.at.sheet, r, col));
          continue;
        }
        if (dest.col === wb.sheet(to).cols.idAt(1) || dest.col === wb.sheet(to).cols.idAt(2)) continue; // made already
        let c = content;
        if ("f" in c) {
          const f = followMove(c.f, to, moved, rows, wb, pack, true);
          c = { f: f.expr };
          for (const why of f.problems) formulas.push({ sheet: to, row, col: dest.col, why });
        }
        ops.push(this.cellOp(to, row, dest.col, c));
      }
      // Fields the sheet there holds differently: written as values.
      const here: Entity = { ...e, at: { sheet: to, row } };
      for (const id of whole) {
        const entry = [...e.fields.values()].find((x) => x.field.id === id);
        if (!entry || entry.value === undefined) continue;
        const first = this.project.layout(to, e.type).find((c) => c.field === id);
        if (entry.formula && first) formulas.push({ sheet: to, row, col: first.col, why: `${entry.field.name} is laid out differently on ${wb.sheet(to).name}, so it's written there as its value` });
        ops.push(...this.fieldOps(here, entry.field.name, valueJson(this.schema, entry.field.type, entry.value, { ref: (id) => id, defaults: false }) as JsonValue, true));
      }
    }

    // Formulas anywhere else that read the moved cells (looked over quickly first: few do).
    for (const s of doc.sheets.values())
      for (const [k, content] of s.cells) {
        if (content === null || !("f" in content)) continue;
        const [r, col] = splitCellKey(k);
        if (rows.has(`${s.id}|${r}`) || !readsMoved(content.f, s.id, rows)) continue;
        const f = followMove(content.f, s.id, moved, rows, wb, s.pack, false);
        if (f.changed) ops.push(this.cellOp(s.id, r, col, { f: f.expr }));
        for (const why of f.problems) formulas.push({ sheet: s.id, row: r, col, why });
      }

    // Then the old rows go.
    const gone = new Map<SheetId, RowId[]>();
    for (const { e } of plans) gone.set(e.at.sheet, [...(gone.get(e.at.sheet) ?? []), e.at.row]);
    for (const [sheet, ids2] of gone) ops.push({ kind: "delete", sheet, axis: "row", ids: ids2 });
    return { ops, report, formulas };
  }

  /** Make an empty sheet in a pack (root unless named): a data sheet, or a scratch one. Names are unique in a pack. */
  createSheet(name: string, opts: { pack?: string; kind?: SheetKind } = {}): Change {
    return this.write(() => {
      const n = typeof name === "string" ? name.trim() : "";
      if (n === "" || n.includes("!") || n.includes("/")) throw new ApiError("bad-value", "A sheet's name is non-empty text without ! or /");
      if (opts.kind !== undefined && opts.kind !== "data" && opts.kind !== "scratch") throw new ApiError("bad-value", "A sheet's kind is data or scratch");
      const pack = opts.pack === undefined ? this.project.wb.root : this.packId(opts.pack);
      if (this.project.wb.findSheet(pack, n)) throw new ApiError("exists", `Pack ${this.project.wb.packName(pack)} has a sheet called ${n} already`);
      return { ops: [{ kind: "createSheet", sheet: this.project.wb.freshSheetId(), name: n, pack, sheetKind: opts.kind ?? "data" }] };
    });
  }

  /** Apply patches in order, all or nothing, as one change (one undo step). */
  /** Patches, as one change: one alone gives what its method does, report and all. */
  apply(patches: readonly Patch[]): Change {
    return this.together(patches.map((p) => () => this.applyOne(p)));
  }

  /** Several changes made as one: all or none, undone together. */
  private together(steps: readonly (() => Change)[]): Change {
    const changes: Change[] = [];
    try {
      for (const step of steps) changes.push(step());
    } catch (e) {
      this.project.apply(undoAll(changes.map((c) => c.inverse)));
      this.done.length -= changes.length;
      throw e;
    }
    this.done.length -= changes.length; // recorded below as one step
    const all: Change = {
      // A lone change keeps what it reports (a move's report, an archive's moves).
      ...(changes.length === 1 ? changes[0] : {}),
      ops: changes.flatMap((c) => c.ops),
      inverse: undoAll(changes.map((c) => c.inverse)),
      formulas: changes.flatMap((c) => c.formulas),
    };
    this.done.push(all);
    return all;
  }

  /** Apply ops directly (DESIGN §8.1), as one change. */
  applyOps(ops: readonly Op[]): Change {
    return this.write(() => ({ ops: [...ops] }), true);
  }

  /** Undo the last change. False when there is nothing to undo. */
  undo(): boolean {
    const c = this.done.pop();
    if (!c) return false;
    this.project.apply(c.inverse);
    this.undone.push(c);
    return true;
  }

  redo(): boolean {
    const c = this.undone.pop();
    if (!c) return false;
    this.done.push({ ...c, inverse: this.project.apply(c.ops) });
    return true;
  }

  private applyOne(p: Patch): Change {
    switch (p.op) {
      case "set":
        if (p.arm !== undefined) return this.setInArm(p.arm, p.id, p.fields, { force: p.force ?? false, ...(p.type === undefined ? {} : { type: p.type }) });
        return this.set(p.id, p.fields, { force: p.force ?? false, ...(p.type === undefined ? {} : { type: p.type }) });
      case "createExperiment":
        return this.createExperiment(p.name, p.arms);
      case "setExperiment": {
        const o: { state?: "draft" | "live"; name?: string; arms?: string[] } = {};
        if (p.state !== undefined) o.state = p.state;
        if (p.name !== undefined) o.name = p.name;
        if (p.arms !== undefined) o.arms = p.arms;
        return this.setExperiment(p.experiment, o);
      }
      case "promoteArm":
        return this.promoteArm(p.experiment, p.arm);
      case "discardExperiment":
        return this.discardExperiment(p.experiment);
      case "archiveExperiment":
        return this.archiveExperiment(p.experiment, p.winner);
      case "restoreInArm":
        return this.restoreInArm(p.arm, p.id, p.type === undefined ? {} : { type: p.type });
      case "copyToArm":
        return this.copyToArm(p.arm, p.id, p.field, p.type === undefined ? {} : { type: p.type });
      case "create": {
        if (p.arm !== undefined) return this.createInArm(p.arm, p.type, p.fields);
        const where: Placement = {};
        if (p.sheet !== undefined) where.sheet = p.sheet;
        if (p.pack !== undefined) where.pack = p.pack;
        if (p.after !== undefined) where.after = p.after;
        return this.create(p.type, p.fields, where);
      }
      case "commentOut":
        return this.commentOut(p.id, p.type === undefined ? {} : { type: p.type });
      case "uncomment":
        return this.uncomment(p.id, p.type === undefined ? {} : { type: p.type });
      case "delete":
        if (p.arm !== undefined) return this.removeInArm(p.arm, p.id, p.type === undefined ? {} : { type: p.type });
        return this.delete(p.id, p.type === undefined ? {} : { type: p.type });
      case "setSingleton":
        return this.setSingleton(p.type, p.fields, { force: p.force ?? false });
      case "createPack":
        return this.createPack(p.name, p.parent);
      case "renamePack":
        return this.renamePack(p.name, p.to);
      case "runWizard":
        return this.runWizard(p.wizard, p.params ?? {}, p.cursor === undefined ? {} : { cursor: p.cursor });
      case "moveEntities":
        return this.moveEntities(p.ids, p.pack, p.sheet === undefined ? {} : { sheet: p.sheet });
      case "movePack":
        return this.movePack(p.name, p.parent);
      case "renameSheet":
        return this.renameSheet(p.name, p.to, p.pack === undefined ? {} : { pack: p.pack });
      case "moveSheet":
        return this.moveSheet(p.name, p.to, p.pack === undefined ? {} : { pack: p.pack });
      case "deleteSheet":
        return this.deleteSheet(p.name, p.pack === undefined ? {} : { pack: p.pack });
      case "deletePack":
        return this.deletePack(p.name);
      case "orderSheet":
        return this.orderSheet(p.name, p.after ?? null, p.pack === undefined ? {} : { pack: p.pack });
      case "orderPack":
        return this.orderPack(p.name, p.after ?? null);
      case "sheet":
        return this.editSheet(p.sheet, p.edit, p.pack === undefined ? {} : { pack: p.pack });
      case "importTranslations":
        return this.importTranslations(p.locale, p.text, p.format === undefined ? {} : { format: p.format });
      case "addVariantValue":
        return this.addVariantValue(p.dimension, p.value);
      case "setVariantState":
        return this.setVariantState(p.dimension, p.value, p.state, p.retireAfter === undefined ? {} : { retireAfter: p.retireAfter });
      case "retireVariantValue":
        return this.retireVariantValue(p.dimension, p.value);
      case "createSheet": {
        const opts: { pack?: string; kind?: SheetKind } = {};
        if (p.pack !== undefined) opts.pack = p.pack;
        if (p.kind !== undefined) opts.kind = p.kind;
        return this.createSheet(p.name, opts);
      }
      default:
        throw new ApiError("bad-value", `Unknown patch op ${JSON.stringify((p as { op: unknown }).op)}`);
    }
  }

  /** Build ops against the current state, apply them atomically, and record the change. */
  /**
   * Make a change: `plan` may stage ops as it goes (stage), and gives the rest. Unless `raw`,
   * a type whose first rows it brings onto a sheet gets the columns its fields declare (§15.2).
   */
  private write(plan: () => Planned, raw = false, stamp = false): Change {
    this.confirming = null;
    const grown: { ops: Op[]; inverses: Op[][] } = { ops: [], inverses: [] };
    this.grown = grown;
    let planned: Planned;
    let inverse: Op[];
    try {
      planned = plan();
      inverse = this.project.apply(planned.ops);
      if (!raw) {
        // Entity rows it commented out or back in (§15.3): column A losing or gaining its `#`, and
        // nothing else. What a cell held before is in the ops that undo the change.
        const toggled: { sheet: SheetId; row: RowId }[] = [];
        if (this.schema.dimensions.length)
          for (const op of [...grown.inverses.flat(), ...inverse]) {
            if (op.kind !== "setCell" || !this.project.wb.sheets.has(op.sheet) || op.col !== this.project.wb.sheet(op.sheet).cols.idAt(1)) continue;
            const was = op.content && "v" in op.content ? op.content.v : undefined;
            const now = this.project.doc.sheets.get(op.sheet)?.cells.literalAt(op.row, op.col);
            if (typeof was === "string" && typeof now === "string" && was !== now && was.replace(/^#/, "") === now.replace(/^#/, "")) toggled.push({ sheet: op.sheet, row: op.row });
          }
        // The rows whose column A it wrote: a cell written there, a sheet made, rows restored.
        const wb = this.project.wb;
        const written = new Map<SheetId, Set<RowId> | "all">();
        const add = (sheet: SheetId, rows: readonly RowId[] | "all") => {
          const had = written.get(sheet);
          if (had === "all") return;
          if (rows === "all") return void written.set(sheet, "all");
          const set = had ?? written.set(sheet, new Set()).get(sheet)! as Set<RowId>;
          for (const r of rows) set.add(r);
        };
        for (const op of [...grown.ops, ...planned.ops]) {
          if (op.kind === "setCell" && wb.sheets.has(op.sheet) && op.col === wb.sheet(op.sheet).cols.idAt(1)) add(op.sheet, [op.row]);
          else if (op.kind === "createSheet") add(op.sheet, "all");
          else if (op.kind === "restore" && op.axis === "row") add(op.sheet, op.ids);
        }
        let more: Op[] = [];
        try {
          more = written.size ? this.project.arrivedColumnOps(written) : [];
          if (more.length) inverse = [...this.project.apply(more), ...inverse];
        } catch (e) {
          this.project.apply(inverse);
          throw e;
        }
        if (more.length) planned = { ...planned, ops: [...planned.ops, ...more] };
        if (toggled.length) {
          let along: Op[] = [];
          try {
            along = this.alongOps(toggled);
            if (along.length) inverse = [...this.project.apply(along), ...inverse];
          } catch (e) {
            this.project.apply(inverse);
            throw e;
          }
          if (along.length) planned = { ...planned, ops: [...planned.ops, ...along] };
        }
        if (stamp && (this.schema.dimensions.length || this.project.doc.experiments.size)) {
          // Overrides written remember what they replace, to go stale when it changes (§15.4).
          let marks: Op[] = [];
          try {
            marks = this.stampOps([...grown.ops, ...planned.ops]);
            if (marks.length) inverse = [...this.project.apply(marks), ...inverse];
          } catch (e) {
            this.project.apply(inverse);
            throw e;
          }
          if (marks.length) planned = { ...planned, ops: [...planned.ops, ...marks] };
        }
      }
    } catch (e) {
      this.project.apply(undoAll(grown.inverses));
      throw e;
    } finally {
      this.grown = null;
    }
    const { renamed } = planned;
    const formulas = planned.formulas ?? (renamed === undefined ? [] : renameIdFormulas(this.project.doc, renamed).map((l) => this.address(l.sheet, l.row, l.col)));
    const change: Change = { ops: [...grown.ops, ...planned.ops], inverse: [...inverse, ...undoAll(grown.inverses)], formulas };
    this.done.push(change);
    this.undone = [];
    return change;
  }

  private schemaPlan(yaml: string, force: boolean, extra: { rules: string[]; scratch: CellAddress[]; notes: string[] }): Planned {
    const doc = this.project.doc;
    const cur = doc.schema;
    const { schema: next, bad } = checkSchemaText(yaml, cur);
    if (bad.length) throw badSchema(bad);

    // Removals, then renames, then the rest, each against what the ones before leave.
    const work = cloneDoc(doc);
    const removals = schemaRemovals(cur, next);
    for (const op of removals) applyOp(work, op);
    const renames = schemaRenames(work.schema, next);
    const mentions = new Map<string, Mention>();
    const rules = new Set<string>();
    for (const op of renames) {
      const r =
        op.kind === "renameType" ? renameTypeMentions(work, op.id)
        : op.kind === "renameField" ? renameFieldMentions(work, op.id)
        : renameMemberMentions(work, (op as { from: string }).from);
      for (const m of r.formulas) mentions.set(`${m.sheet}|${m.row}|${m.col}`, m);
      for (const id of r.rules) rules.add(id);
      applyOp(work, op);
    }
    const rest = schemaChanges(work.schema, next);

    // Removed fields' cells become scratch: with data in them, that needs confirming.
    const nodes = schemaNodes(cur);
    const gone = new Set(removals.map((op) => (op as { id: string }).id).filter((id) => !isSection(nodes.get(id)!.parent)));
    const cells = gone.size ? this.goneCells(gone) : [];
    extra.scratch = cells.map((c) => this.address(c.sheet, c.row, c.col));
    if (cells.length && !force) {
      const names = [...gone].map((id) => `${nodes.get(nodes.get(id)!.parent)!.def.name as string}.${nodes.get(id)!.def.name as string}`);
      const list = extra.scratch.slice(0, 5).map((a) => `${a.sheet}!${a.cell}`).join(", ");
      throw new ApiError("confirm", `Removing ${names.join(", ")} turns ${cells.length} cell${cells.length === 1 ? "" : "s"} holding data into scratch (${list}${cells.length > 5 ? ", …" : ""}); pass force to go ahead`);
    }
    extra.rules = [...rules];
    extra.notes = rest.notes;
    return {
      ops: this.project.withPinnedLayouts([...removals, ...renames, ...rest.ops]),
      formulas: [...mentions.values()].map((m) => this.address(m.sheet, m.row, m.col)),
    };
  }

  /**
   * The cells holding data of fields a schema edit removes (`gone`, field IDs): each entity's
   * cells for such a field, if any holds something. Found through the sheets' layouts and
   * column A, rather than by reading every entity (seconds on the largest projects).
   */
  private goneCells(gone: ReadonlySet<string>): { sheet: SheetId; row: RowId; col: ColId }[] {
    const doc = this.project.doc;
    const schema = this.project.schema;
    const out: { sheet: SheetId; row: RowId; col: ColId }[] = [];
    const hasData = (c: Content | undefined) => c !== undefined && c !== null && !("v" in c && (c.v === null || c.v === ""));
    for (const s of doc.sheets.values()) {
      if (s.kind !== "data") continue;
      const cols = liveIds(s.cols);
      if (cols.length < 2) continue;
      // Each type's gone fields here: each one's columns (several for a split field), in the type's field order.
      const byType = new Map<string, ColId[][]>();
      const goneOf = (type: string) => {
        let l = byType.get(type);
        if (!l) {
          const layout = sheetLayout(schema, s, type);
          l = (schema.types.get(type)?.fields ?? []).filter((f) => gone.has(f.def.id)).map((f) => layout.filter((c) => c.field === f.def.id).map((c) => c.col));
          byType.set(type, l.filter((x) => x.length > 0));
        }
        return byType.get(type)!;
      };
      const classes = new Map<string, RowClass>();
      for (const row of liveIds(s.rows)) {
        const a = s.cells.literalAt(row, cols[0]!);
        const text = a === undefined || a === null ? "" : String(a);
        let rc = classes.get(text);
        if (!rc) classes.set(text, (rc = classify(schema, text)));
        if (rc.kind !== "entity") continue;
        for (const fieldCols of goneOf(rc.type)) if (fieldCols.some((col) => hasData(s.cells.at(row, col)))) for (const col of fieldCols) out.push({ sheet: s.id, row, col });
      }
    }
    // Singletons' field rows (few): read as the project reads them, if a singleton loses a field.
    if ([...schema.types.values()].some((t) => t.def.singleton && t.fields.some((f) => gone.has(f.def.id))))
      for (const sg of this.project.project().singletons)
        if (gone.has(sg.field.id)) {
          const sh = this.project.wb.sheet(sg.at.sheet);
          if (sh.cols.length >= 2) out.push({ sheet: sg.at.sheet, row: sg.at.row, col: sh.cols.idAt(2) });
        }
    return out;
  }

  private setOps(id: string, fields: Record<string, JsonValue>, force: boolean, type?: string): { ops: Op[]; renamed?: string } {
    const e = this.find(id, type);
    const ops: Op[] = [];
    for (const [name, value] of Object.entries(fields)) {
      if (META.has(name)) continue;
      ops.push(...(name.includes("@") ? this.overlayOps(e, name, value, fields, force) : this.fieldOps(e, name, value, force)));
    }
    if ("$confirmed" in fields) ops.push(...this.confirmOps(e, fields.$confirmed, fields));
    if ("$active" in fields) {
      const active = fields.$active;
      if (typeof active !== "boolean") throw new ApiError("bad-value", "$active is true or false");
      if (active !== e.active) ops.push(this.cellOp(e.at.sheet, e.at.row, this.colAt(e.at.sheet, 1), { v: active ? e.type : `#${e.type}` }));
    }
    if ("$keepHere" in fields) {
      const keep = fields.$keepHere;
      if (typeof keep !== "boolean") throw new ApiError("bad-value", "$keepHere is true or false");
      const now = this.project.doc.sheets.get(e.at.sheet)!.rowFlags.get(e.at.row)?.has("keepHere") ?? false;
      if (keep !== now) ops.push({ kind: "setRowFlag", sheet: e.at.sheet, row: e.at.row, flag: "keepHere", on: keep });
    }
    for (const k of ["$type", "$pack", "$sheet"]) if (k in fields) throw new ApiError("bad-value", `${k} can't be set: create the entity anew where it should be, and delete this one`);
    if (this.schema.types.get(e.type)?.def.ids === "auto" && (("$id" in fields && fields.$id !== e.id) || "$where" in fields))
      throw new ApiError("bad-value", `${e.type} IDs are automatic: they can't be ${"$where" in fields ? "given a $where" : "renamed"}`);
    if ("$where" in fields) ops.push(...this.whereOps(e, fields.$where!));
    if ("$id" in fields && fields.$id !== e.id) {
      const to = this.newId(fields.$id, e.type, e);
      ops.push({ kind: "renameId", from: e.id!, to, type: e.type });
      return { ops, renamed: e.id! };
    }
    return { ops };
  }

  private createOps(type: string, fields: Record<string, JsonValue>, where: Placement): { ops: Op[] } {
    const t = this.schema.types.get(type);
    if (!t) throw new ApiError("unknown-type", `No type called ${type}`);
    if (t.def.singleton) throw new ApiError("singleton", `${type} is a singleton: it has no ID, and is edited as field rows`);
    const auto = t.def.ids === "auto";
    if (auto && ("$id" in fields || "$where" in fields))
      throw new ApiError("bad-value", `${type} IDs are automatic: create it without ${"$id" in fields ? "$id" : "$where"}`);
    const given = auto ? "" : this.newId(fields.$id, type);
    const active = fields.$active ?? true;
    if (typeof active !== "boolean") throw new ApiError("bad-value", "$active is true or false");
    for (const k of ["$type", "$pack", "$sheet"]) if (k in fields) throw new ApiError("bad-value", `${k} is set by where the entity goes: use the type, and sheet or pack`);
    this.made = null;
    const key = where.after === undefined ? `${type}|${where.sheet ?? ""}|${where.pack ?? ""}` : null;
    const m = this.lastMade;
    const { sheet, after } = key !== null && m?.key === key && m.changes === this.project.changes ? { sheet: m.sheet, after: m.row } : this.placement(type, where);
    const row = this.project.wb.sheet(sheet).rows.freshIds(1)[0]!;
    if (key !== null) this.made = { key, sheet, row };
    const id = auto ? autoId(sheet, row) : given;
    const ops: Op[] = [
      { kind: "insert", sheet, axis: "row", after, ids: [row] },
      this.cellOp(sheet, row, this.colAt(sheet, 1), { v: active ? type : `#${type}` }),
    ];
    // An automatic ID (§5.2) isn't written: column B stays blank.
    if (!auto) ops.push(this.cellOp(sheet, row, this.colAt(sheet, 2), { v: this.idText(id, "$where" in fields ? this.whereOf(fields.$where!) : null) }));
    const e: Entity = { type, id, pack: this.project.wb.sheet(sheet).pack, at: { sheet, row }, active, fields: new Map() };
    for (const [name, value] of Object.entries(fields))
      if (!META.has(name) && value !== null) ops.push(...(name.includes("@") ? this.overlayOps(e, name, value, fields, false) : this.fieldOps(e, name, value, false)));
    return { ops };
  }

  /** Which sheet a new entity goes on, and the row it goes after (null: first). */
  private placement(type: string, where: Placement): { sheet: SheetId; after: RowId | null } {
    const wb = this.project.wb;
    const pack = where.pack === undefined ? undefined : this.packId(where.pack);
    if (where.after !== undefined) {
      const e = this.findName(where.after);
      if (where.sheet !== undefined && wb.sheet(e.at.sheet).name !== where.sheet) throw new ApiError("bad-value", `${e.id} isn't on sheet ${where.sheet}`);
      if (pack !== undefined && e.pack !== pack) throw new ApiError("bad-value", `${e.id} isn't in pack ${where.pack}`);
      return { sheet: e.at.sheet, after: e.at.row };
    }
    let sheet: SheetId | undefined;
    if (where.sheet !== undefined) {
      const found = [...wb.sheets.values()].filter((s) => s.name === where.sheet && (pack === undefined || s.pack === pack));
      if (found.length === 0) throw new ApiError("not-found", `No sheet called ${where.sheet}${where.pack ? ` in pack ${where.pack}` : ""}`);
      if (found.length > 1) throw new ApiError("ambiguous", `Several packs have a sheet called ${where.sheet}: say which pack`);
      if (found[0]!.kind !== "data") throw new ApiError("bad-value", `${where.sheet} is a scratch sheet: entities live on data sheets`);
      sheet = found[0]!.id;
    }
    // DESIGN §9.3. The pack is the one given, or the root.
    const home = pack ?? wb.root;
    if (sheet === undefined) {
      // Data sheets in the pack with a row of the type, active or commented out.
      const found = [...wb.sheets.values()].filter((s) => s.pack === home && s.kind === "data" && this.lastTypeRow(s.id, type) !== undefined);
      if (found.length === 1) sheet = found[0]!.id;
      else {
        // None, or several: the sheet named after the type (made if it isn't there). Never a guess between sheets.
        const named = wb.findSheet(home, type);
        if (named === undefined) return { sheet: this.newSheet(type, home), after: null };
        if (named.kind !== "data") throw new ApiError("no-sheet", `${type} would go on the sheet named after it, but ${type} is a scratch sheet: say which sheet`);
        sheet = named.id;
      }
    }
    // After the last row of the type on the sheet, active or commented out; else at the end.
    const last = this.lastTypeRow(sheet, type);
    if (last) return { sheet, after: last };
    return { sheet, after: this.lastUsedRow(sheet) };
  }

  /** The last row of a type on a sheet, active or commented out (undefined: none). */
  private lastTypeRow(sheet: SheetId, type: string): RowId | undefined {
    const held = heldTypeRows(this.project, sheet, type);
    if (held) return held.at(-1)?.row;
    return this.typeRowsOn(sheet, type).at(-1);
  }

  /** The rows of a type on a sheet, active or commented out, in order: from what validation holds when it can, so a large project's rows aren't all read. */
  private typeRowsOn(sheet: SheetId, type: string): RowId[] {
    const held = heldTypeRows(this.project, sheet, type);
    if (held) return held.map((r) => r.row);
    return this.project.project().entities.filter((e) => e.type === type && e.at.sheet === sheet).map((e) => e.at.row);
  }

  private singletonOps(type: string, fields: Record<string, JsonValue>, force: boolean): { ops: Op[] } {
    const t = this.singletonType(type);
    const entries = this.singletonEntries(type);
    const ops: Op[] = [];
    const missing: NewFieldRow[] = [];
    for (const [name, value] of Object.entries(fields)) {
      if (name.startsWith("$")) throw new ApiError("bad-value", `${name} can't be set on a singleton: it has no ID, and its rows are commented out on the sheet`);
      const f = t.fieldByName.get(name);
      if (!f) throw new ApiError("unknown-field", `${type} has no field ${name}`);
      this.singletonFieldOps(type, f.def, [name], value, force, entries, ops, missing);
    }
    if (missing.length) {
      const order = (r: NewFieldRow) => t.fields.findIndex((f) => f.def.name === r.path[0]);
      missing.sort((a, b) => order(a) - order(b));
      ops.push(...this.appendFieldRows(type, missing));
    }
    return { ops };
  }

  private singletonFieldOps(type: string, def: FieldDef, path: string[], value: JsonValue, force: boolean, entries: SingletonEntry[], ops: Op[], missing: NewFieldRow[]): void {
    const key = path.join(".");
    const label = `${type}.${key}`;
    const exact = entries.filter((e) => e.path.join(".") === key);
    if (exact.length > 1) throw new ApiError("ambiguous", `${label} has ${exact.length} active rows (${exact.map((e) => this.rowName(e.at.sheet, e.at.row)).join(", ")}); fix the duplicate first`);
    const e = exact[0];
    if (e) {
      const colB = this.colAt(e.at.sheet, 2);
      if (e.formula && !force && !isFormula(value)) throw new ApiError("formula", `${label} is computed by a formula (${this.formulaAt(e.at.sheet, e.at.row, colB)}); pass force to replace it`);
      ops.push(this.cellOp(e.at.sheet, e.at.row, colB, this.content(e.at.sheet, def.type, value, label)));
      return;
    }
    const below = entries.filter((x) => x.path.length > path.length && x.path.slice(0, path.length).join(".") === key);
    const s = def.type.kind === "struct" ? this.schema.structs.get(def.type.name) : undefined;
    if (below.length && s) {
      // Split into rows (§6.8): each sub-field goes to its own row, as with struct sub-columns.
      if (value !== null && (!isObject(value) || isFormula(value))) throw new ApiError("bad-value", `${label} is split into rows (.${key}.…): write an object`);
      if (value !== null) for (const k of Object.keys(value)) if (!s.fields.some((f) => f.name === k)) throw new ApiError("bad-value", `${label}: ${s.name} has no field ${k}`);
      for (const sub of s.fields) {
        const v = value === null ? null : (value[sub.name] ?? null);
        if (v !== null || below.some((x) => x.path[path.length] === sub.name)) this.singletonFieldOps(type, sub, [...path, sub.name], v, force, entries, ops, missing);
      }
      return;
    }
    if (value === null) return; // no row, so nothing to clear
    missing.push({ path, type: def.type, value, label });
  }

  /** New field rows: after the last row of the singleton's block, or in a new block. */
  private appendFieldRows(type: string, rows: NewFieldRow[]): Op[] {
    const block = this.singletonBlock(type);
    const sheet = block?.sheet ?? this.singletonSheet(type);
    const after = block ? block.after : this.lastUsedRow(sheet);
    const ids = this.project.wb.sheet(sheet).rows.freshIds(rows.length + (block ? 0 : 1));
    const colA = this.colAt(sheet, 1);
    const colB = this.colAt(sheet, 2);
    const ops: Op[] = [{ kind: "insert", sheet, axis: "row", after, ids }];
    if (!block) ops.push(this.cellOp(sheet, ids[0]!, colA, { v: type }));
    rows.forEach((r, i) => {
      const row = ids[i + (block ? 0 : 1)]!;
      ops.push(this.cellOp(sheet, row, colA, { v: `.${r.path.join(".")}` }));
      ops.push(this.cellOp(sheet, row, colB, this.content(sheet, r.type, r.value, r.label)));
    });
    return ops;
  }

  /** The singleton's first active block in its pack, and its last header or field row. */
  private singletonBlock(type: string): { sheet: SheetId; after: RowId } | null {
    const wb = this.project.wb;
    const pack = this.schema.types.get(type)!.def.pack ?? wb.root;
    for (const s of wb.sheets.values()) {
      if (s.kind !== "data" || s.pack !== pack || s.cols.length < 1) continue;
      const colA = s.cols.idAt(1);
      let last: RowId | null = null;
      for (const row of s.rows.liveIds()) {
        const a = this.project.engine.cellById(s.id, row, colA);
        const rc = classify(this.schema, a.value === null || a.formula ? "" : String(a.value));
        if (rc.kind === "entity" || rc.kind === "header") {
          if (last !== null) break;
          if (rc.kind === "header" && rc.type === type && rc.active) last = row;
        } else if (rc.kind === "field" && last !== null) last = row;
      }
      if (last !== null) return { sheet: s.id, after: last };
    }
    return null;
  }

  /** Where a singleton's first block goes (see setSingleton). */
  private singletonSheet(type: string): SheetId {
    const wb = this.project.wb;
    const pack = this.schema.types.get(type)!.def.pack ?? wb.root;
    const data = [...wb.sheets.values()].filter((s) => s.kind === "data" && s.pack === pack);
    const only = data.length === 1 ? data[0]! : undefined;
    if (only && (only.name === type || !this.schema.types.has(only.name))) return only.id;
    const named = data.find((s) => s.name === type);
    return named ? named.id : this.newSheet(type, pack);
  }

  /** The last row of a sheet with anything in it, so a new row doesn't go below blank ones. */
  private lastUsedRow(sheet: SheetId): RowId | null {
    const d = this.project.doc.sheets.get(sheet)!;
    const used = new Set<string>();
    for (const k of d.cells.keys()) used.add(k.slice(0, k.indexOf("|")));
    const live = this.project.wb.sheet(sheet).rows.liveIds();
    for (let i = live.length - 1; i >= 0; i--) if (used.has(live[i]!)) return live[i]!;
    return null;
  }

  /** Ops writing one field of an entity into the cells its layout gives it. */
  private fieldOps(e: Entity, name: string, value: JsonValue, force: boolean): Op[] {
    const t = this.schema.types.get(e.type)!;
    const f = t.fieldByName.get(name);
    if (!f) throw new ApiError("unknown-field", `${e.type} has no field ${name}`);
    const def = f.def;
    const { sheet, row } = e.at;
    let cols = this.project.layout(sheet, e.type).filter((c) => c.field === def.id);
    if (!cols.length && !this.project.doc.sheets.get(sheet)!.layouts.has(e.type)) {
      // The default layout runs past the sheet's last column: add columns up to this field's.
      this.growColumns(sheet, 3 + t.fields.indexOf(f));
      cols = this.project.layout(sheet, e.type).filter((c) => c.field === def.id);
    }
    if (!cols.length) throw new ApiError("no-column", `${this.project.wb.sheet(sheet).name}'s ${e.type} layout has no column for ${name}`);
    if (!force && !isFormula(value))
      for (const c of cols)
        if (this.project.engine.cellById(sheet, row, c.col).formula)
          throw new ApiError("formula", `${e.id}.${name} is computed by a formula (${this.formulaAt(sheet, row, c.col)}); pass force to replace it`);
    const write = (c: LayoutColumn, type: FieldType, v: JsonValue | undefined, label: string): Op =>
      this.cellOp(sheet, row, c.col, this.content(sheet, type, v ?? null, label));

    const whole = cols.find((c) => !c.path.length && c.index === undefined);
    if (whole) return [write(whole, def.type, value, name)];

    if (cols[0]!.index !== undefined) {
      // Repeated columns (§6.4): one item per column.
      if (def.type.kind !== "list") return [];
      const of = def.type.of;
      if (value !== null && !Array.isArray(value)) throw new ApiError("bad-value", `${name} is a list`);
      const items = value ?? [];
      if (items.length > cols.length) throw new ApiError("bad-value", `${name} has ${items.length} items, but the layout has ${cols.length} columns for it`);
      return cols.map((c) => write(c, of, items[c.index!], `${name}[${c.index}]`));
    }

    // Struct sub-columns (§5.6): each column holds one sub-field.
    if (value !== null && !isObject(value)) throw new ApiError("bad-value", `${name} is a struct: write an object`);
    const ops: Op[] = [];
    const covered = new Set<string>();
    for (const c of cols) {
      const defs = this.subFields(def, c.path);
      if (!defs) continue;
      const names = defs.map((d) => d.name);
      covered.add(names.join("."));
      let v: JsonValue | undefined = value ?? undefined;
      for (const n of names) v = isObject(v) ? v[n] : undefined;
      ops.push(write(c, defs.at(-1)!.type, v, `${name}.${names.join(".")}`));
    }
    if (value !== null) this.checkCovered(def, value, [], covered, name);
    return ops;
  }

  /** `field@x`: a translation (`displayName@fr`) or an override (`damage@ios clientVersion>=1.4`). */
  private overlayOps(e: Entity, spec: string, value: JsonValue, fields: Record<string, JsonValue>, force: boolean): Op[] {
    const at = spec.indexOf("@");
    const def = this.schema.types.get(e.type)!.fieldByName.get(spec.slice(0, at))?.def;
    if (def && !isLocaleSpec(this.schema, def, spec.slice(at + 1))) return this.overrideOps(e, def, spec, value, force);
    return this.translationOps(e, spec, value, fields, force);
  }

  /** An override (§15.2): `field@condition` written, its column added if the sheet has none. Null takes it out. */
  private overrideOps(e: Entity, def: FieldDef, spec: string, value: JsonValue, force: boolean): Op[] {
    const o = readOverride(this.schema, def, spec.slice(spec.indexOf("@") + 1));
    if ("error" in o) throw new ApiError("bad-value", `${spec}: ${o.error}`);
    const label = `${def.name}@${o.text}`;
    // An override row for the same place (§15.3) holds it, if the entity has one.
    const layer = this.overrideRows(e).find((r) => {
      const c = rowCondition(this.schema, r.cond!);
      return "condition" in c && sameCondition(c.condition, o.condition);
    });
    if (layer) return this.fieldOps(layer, def.name, value, force);
    const { sheet, row } = e.at;
    const col = this.overlayColumn(sheet, e.type, def, { condition: o.text }, value !== null);
    if (col === null) return [];
    if (!force && !isFormula(value) && this.project.engine.cellById(sheet, row, col).formula)
      throw new ApiError("formula", `${e.id}.${label} is computed by a formula (${this.formulaAt(sheet, row, col)}); pass force to replace it`);
    return [this.cellOp(sheet, row, col, this.content(sheet, def.type, value, label))];
  }

  /** A translation (§15.5): `field@locale` written, its column added if the sheet has none. */
  private translationOps(e: Entity, spec: string, value: JsonValue, fields: Record<string, JsonValue>, force: boolean): Op[] {
    const { def, locale } = this.translationField(e.type, spec);
    if (def.type.kind === "list") {
      // A list of text, or its JSON as a cell holds it (as a translator's file gives it back).
      const list = typeof value === "string" ? translationValue(def, value) : value;
      if (list !== null && !Array.isArray(list) && !isFormula(list)) throw new ApiError("bad-value", `${spec} is a list of text, such as ["a", "b"]`);
      value = list as JsonValue;
    } else if (value !== null && typeof value !== "string" && !isFormula(value)) throw new ApiError("bad-value", `${spec} is text`);
    const { sheet, row } = e.at;
    const col = this.overlayColumn(sheet, e.type, def, { locale }, value !== null);
    if (col === null) return [];
    if (!force && !isFormula(value) && this.project.engine.cellById(sheet, row, col).formula)
      throw new ApiError("formula", `${e.id}.${spec} is computed by a formula (${this.formulaAt(sheet, row, col)}); pass force to replace it`);
    const content = this.content(sheet, def.type, value, spec);
    const format = this.project.doc.sheets.get(sheet)!.formats.get(cellKey(row, col)) ?? null;
    const basis = content === null ? null : basisOf(this.baseText(e, def, fields));
    const ops: Op[] = [this.cellOp(sheet, row, col, content)];
    const next = withBasis(format, basis);
    if (JSON.stringify(next) !== JSON.stringify(format)) ops.push({ kind: "setFormat", sheet, row, col, format: next });
    return ops;
  }

  /** Confirm translations still stand (§15.4): each takes the base text as it is now (or as this set makes it) as its basis. */
  private confirmOps(e: Entity, list: JsonValue | undefined, fields: Record<string, JsonValue>): Op[] {
    if (!Array.isArray(list) || list.some((x) => typeof x !== "string")) throw new ApiError("bad-value", '$confirmed is a list of translations or overrides, such as ["displayName@fr", "damage@ios"]');
    const ops: Op[] = [];
    for (const spec of list as string[]) {
      const at = spec.indexOf("@");
      const od = at > 0 ? this.schema.types.get(e.type)!.fieldByName.get(spec.slice(0, at))?.def : undefined;
      if (od && !isLocaleSpec(this.schema, od, spec.slice(at + 1))) {
        // An override (§15.4): marked once the set is made, with what it replaces then.
        if (spec in fields) continue;
        const o = readOverride(this.schema, od, spec.slice(at + 1));
        if ("error" in o) throw new ApiError("bad-value", `${spec}: ${o.error}`);
        const found = entityOverrides(this.project, e, this.overrideRows(e)).find((x) => x.field.id === od.id && sameCondition(x.condition, o.condition) && (x.value !== undefined || x.clears));
        if (!found) throw new ApiError("bad-value", `${e.id} has no ${spec} to confirm`);
        (this.confirming ??= []).push({ sheet: found.at!.sheet, row: found.at!.row, col: found.at!.col! });
        continue;
      }
      const { def, locale } = this.translationField(e.type, spec);
      const col = this.overlayColumn(e.at.sheet, e.type, def, { locale }, false);
      if (col === null || !(spec in fields || this.project.engine.cellById(e.at.sheet, e.at.row, col).value !== null))
        throw new ApiError("bad-value", `${e.id} has no ${spec} to confirm`);
      if (spec in fields) continue; // written in this set: it takes the basis already
      const format = this.project.doc.sheets.get(e.at.sheet)!.formats.get(cellKey(e.at.row, col)) ?? null;
      ops.push({ kind: "setFormat", sheet: e.at.sheet, row: e.at.row, col, format: withBasis(format, basisOf(this.baseText(e, def, fields))) });
    }
    return ops;
  }

  /** A field's base text as a set leaves it: the value it writes, or the value now. */
  private baseText(e: Entity, def: FieldDef, fields: Record<string, JsonValue>): string {
    const v = fields[def.name];
    if (def.name in fields && !isFormula(v)) return sourceText(v);
    return sourceText(e.fields.get(def.name)?.value);
  }

  private translationField(type: string, spec: string): { def: FieldDef; locale: string } {
    const at = spec.indexOf("@");
    const name = spec.slice(0, at);
    const locale = spec.slice(at + 1);
    const def = this.schema.types.get(type)!.fieldByName.get(name)?.def;
    if (!def) throw new ApiError("unknown-field", `${type} has no field ${name}`);
    const why = translationProblem(this.schema, def, locale);
    if (why) throw new ApiError("bad-value", `${spec}: ${why}`);
    return { def, locale };
  }

  /**
   * The column holding a field's translation into a locale, or its override for a condition, on a
   * sheet; with none, one made just after the field's columns (or the sheet's last) if `add`, else null. Making one pins
   * the layouts of the sheet's types that have none (as columnsOps does), so the new column
   * shifts no other type's fields.
   */
  private overlayColumn(sheet: SheetId, type: string, def: FieldDef, key: { locale: string } | { condition: string }, add: boolean): ColId | null {
    const doc = () => this.project.doc.sheets.get(sheet)!;
    const same = (c: LayoutColumn) => c.field === def.id && ("locale" in key ? c.locale === key.locale : c.condition === key.condition);
    const have = "locale" in key
      ? translationColumns(this.schema, doc(), type).find(same)
      : overrideColumns(this.schema, doc(), type).find((c) => c.field === def.id && c.text === key.condition);
    if (have) return have.col;
    if (!add) return null;
    // A default layout reaches as far as its type's fields: columns the sheet hasn't yet are made first, so pinning keeps them.
    const unpinned = [...new Set([...this.project.entityTypesOn(sheet), type])].filter((name) => !doc().layouts.has(name) && this.schema.types.has(name));
    const short = Math.max(0, ...unpinned.map((name) => this.schema.types.get(name)!.fields.length + 2)) - liveIds(doc().cols).length;
    if (short > 0) this.stage({ kind: "insert", sheet, axis: "col", after: doc().cols.order.at(-1) ?? null, ids: this.project.wb.sheet(sheet).cols.freshIds(short) });
    for (const name of this.project.entityTypesOn(sheet))
      if (!doc().layouts.has(name)) this.stage({ kind: "setLayout", sheet, type: name, layout: this.project.layout(sheet, name) });
    if (!doc().layouts.has(type)) this.stage({ kind: "setLayout", sheet, type, layout: this.project.layout(sheet, type) });
    const [col] = this.project.wb.sheet(sheet).cols.freshIds(1);
    // Just after the field's own columns and its other translations and overrides, if it has any here.
    const mine = [...this.project.layout(sheet, type), ...keptOverlays(doc(), type)].filter((c) => c.field === def.id).map((c) => c.col);
    const live = liveIds(doc().cols);
    const after = mine.length ? live.filter((c) => mine.includes(c)).at(-1) : undefined;
    this.stage({ kind: "insert", sheet, axis: "col", after: after ?? doc().cols.order.at(-1) ?? null, ids: [col!] });
    const layout = [...this.project.layout(sheet, type), ...keptOverlays(doc(), type).filter((c) => !same(c)), { col: col!, field: def.id, path: [], ...key }];
    this.stage({ kind: "setLayout", sheet, type, layout });
    return col!;
  }

  /** Every sub-field given in a struct value must have a column. */
  private checkCovered(def: FieldDef, v: JsonValue, path: string[], covered: Set<string>, top: string): void {
    if (path.length && covered.has(path.join("."))) return;
    const s = def.type.kind === "struct" ? this.schema.structs.get(def.type.name) : undefined;
    if (!s || !isObject(v) || isFormula(v)) {
      if (path.length) throw new ApiError("no-column", `The layout has no column for ${top}.${path.join(".")}`);
      return;
    }
    for (const [k, x] of Object.entries(v)) {
      const f = s.fields.find((y) => y.name === k);
      if (!f) throw new ApiError("bad-value", `${top}${path.length ? "." + path.join(".") : ""}: ${s.name} has no field ${k}`);
      if (x !== null) this.checkCovered(f, x, [...path, k], covered, top);
    }
  }

  /** What a cell holds for a JSON value of a field type: checked as a cell would be read. */
  private content(sheet: SheetId, type: FieldType, v: JsonValue, label: string): Content {
    if (v === null) return null;
    if (isFormula(v)) {
      const text = v.$formula;
      if (typeof text !== "string" || !text.startsWith("=")) throw new ApiError("bad-value", `${label}: $formula is text starting with =`);
      const content = this.project.parseInput(sheet, text);
      // Cells it names past a sheet's end are made in the same change, as typing it does.
      const grown = this.project.takeAppends();
      if (grown) this.grown!.ops.push(...grown.ops), this.grown!.inverses.push(grown.inverse);
      return content;
    }
    const r = parseJson(this.schema, type, v);
    if (!r.ok) throw new ApiError("bad-value", `${label}: ${r.message}`);
    switch (type.kind) {
      case "list":
      case "struct":
      case "union":
      case "json":
        return { v: JSON.stringify(v) }; // one cell holds JSON (§6.4)
      case "datetime":
        return { v: r.value as string }; // normalised to UTC
      case "duration":
        return { v: typeof v === "number" ? `${v}s` : (v as string) }; // a bare number in a cell has no unit
      default:
        return { v: v as Literal };
    }
  }

  private cellOp(sheet: SheetId, row: RowId, col: ColId, content: Content): Op {
    return { kind: "setCell", sheet, row, col, content };
  }

  /** A live column by position, added if the sheet doesn't have it yet. */
  private colAt(sheet: SheetId, pos: number): ColId {
    this.growColumns(sheet, pos);
    return this.project.wb.sheet(sheet).cols.idAt(pos);
  }

  /**
   * Give a sheet at least `count` columns, as insert ops applied now (later ops in the
   * write are built against them) and recorded in the change being written.
   */
  private growColumns(sheet: SheetId, count: number): void {
    const cols = this.project.wb.sheet(sheet).cols;
    if (cols.length >= count) return;
    const op: Op = { kind: "insert", sheet, axis: "col", after: this.project.doc.sheets.get(sheet)!.cols.order.at(-1) ?? null, ids: cols.freshIds(count - cols.length) };
    const inverse = this.project.apply([op]);
    this.grown!.ops.push(op);
    this.grown!.inverses.push(inverse);
  }

  /** An op applied now and recorded in the change being written, like growColumns. */
  private stage(op: Op): void {
    const inverse = this.project.apply([op]);
    this.grown!.ops.push(op);
    this.grown!.inverses.push(inverse);
  }

  private dataSheet(name: string, pack: string | undefined): SheetId {
    const p = pack === undefined ? undefined : this.packId(pack);
    const found = [...this.project.wb.sheets.values()].filter((s) => s.name === name && (p === undefined || s.pack === p));
    if (found.length === 0) throw new ApiError("not-found", `No sheet called ${name}${pack ? ` in pack ${pack}` : ""}`);
    if (found.length > 1) throw new ApiError("ambiguous", `Several packs have a sheet called ${name}: say which pack`);
    if (found[0]!.kind !== "data") throw new ApiError("bad-value", `${name} is a scratch sheet: it has no layouts`);
    return found[0]!.id;
  }

  private columnsOps(sheetName: string, type: string, field: string, to: FieldColumns, pack: string | undefined): { ops: Op[] } {
    const sheet = this.dataSheet(sheetName, pack);
    const t = this.schema.types.get(type);
    if (!t) throw new ApiError("unknown-type", `No type called ${type}`);
    if (t.def.singleton) throw new ApiError("singleton", `${type} is a singleton: its fields are rows, not columns`);
    const def = t.fieldByName.get(field)?.def;
    if (!def) throw new ApiError("unknown-field", `${type} has no field ${field}`);
    const label = `${type}.${field}`;
    if (to.kind === "none") throw new ApiError("bad-value", "A field's columns can be whole, split or spread");
    if (to.kind === "split" && !canSplit(this.schema, def)) throw new ApiError("bad-value", `${label} isn't a struct, so it can't be split into columns`);
    if (to.kind === "spread") {
      if (!canSpread(def)) throw new ApiError("bad-value", `${label} isn't a list of simple values, so it can't be spread over columns`);
      if (!Number.isInteger(to.columns) || to.columns < 1 || to.columns > 100) throw new ApiError("bad-value", "A list is spread over 1 to 100 columns");
    }
    const layout = this.project.layout(sheet, type);
    const now = fieldColumns(layout, def.id);
    if (now.kind === to.kind && (to.kind !== "spread" || (now as { columns: number }).columns === to.columns)) return { ops: [] };

    // Every row's value, read before anything moves.
    const rows = this.project.project().entities.filter((e) => e.type === type && e.at.sheet === sheet);
    const values: [Entity, JsonValue][] = [];
    const bad: string[] = [];
    for (const e of rows) {
      const entry = e.fields.get(def.name);
      const where = `${e.id ?? "(no ID)"} (${this.rowName(sheet, e.at.row)})`;
      if (entry?.formula) bad.push(`${where} is a formula`);
      else if (entry?.invalid) bad.push(`${where} doesn't read`);
      else if (entry?.value !== undefined) {
        const v = valueJson(this.schema, def.type, entry.value, { ref: (id) => id, defaults: false }) as JsonValue;
        if (to.kind === "spread" && Array.isArray(v) && v.length > to.columns) bad.push(`${where} has ${v.length} items`);
        if (v !== null) values.push([e, v]);
      }
    }
    if (bad.length) throw new ApiError("bad-value", `${label} on ${sheetName} can't change columns: ${bad.slice(0, 5).join("; ")}${bad.length > 5 ? "; …" : ""}`);

    // The field's new columns, in place of its old ones.
    const s = to.kind === "split" ? this.schema.structs.get((def.type as { name: string }).name)! : null;
    const made: Omit<LayoutColumn, "col">[] =
      to.kind === "whole" ? [{ field: def.id, path: [] }]
      : s ? s.fields.map((f) => ({ field: def.id, path: [f.id] }))
      : Array.from({ length: (to as { columns: number }).columns }, (_, i) => ({ field: def.id, path: [], index: i }));
    const old = layout.filter((c) => c.field === def.id).map((c) => c.col);
    const sh = this.project.wb.sheet(sheet);
    const more = Math.max(0, made.length - old.length);
    const leftover = old.slice(made.length);
    if (more || leftover.length) {
      // Columns come and go: every other type's layout here is pinned first, so none shifts.
      const types = new Set(this.project.project().entities.filter((e) => e.at.sheet === sheet).map((e) => e.type));
      for (const name of types)
        if (name !== type && !this.project.doc.sheets.get(sheet)!.layouts.has(name)) this.stage({ kind: "setLayout", sheet, type: name, layout: this.project.layout(sheet, name) });
    }
    let fresh: ColId[] = [];
    if (more) {
      // After the field's last column; with none, after the sheet's last column.
      if (sh.cols.length < 2) this.growColumns(sheet, 2);
      const pos = (c: ColId) => sh.cols.posOf(c) ?? 0;
      const after = old.length ? old.reduce((a, b) => (pos(a) > pos(b) ? a : b)) : (this.project.doc.sheets.get(sheet)!.cols.order.at(-1) ?? null);
      fresh = sh.cols.freshIds(more);
      this.stage({ kind: "insert", sheet, axis: "col", after, ids: fresh });
    }
    const cols = [...old.slice(0, made.length), ...fresh];
    const placed: LayoutColumn[] = made.map((m, i) => ({ ...m, col: cols[i]! }));
    const at = layout.findIndex((c) => c.field === def.id);
    const rest = layout.filter((c) => c.field !== def.id);
    const next: Layout = [...(at < 0 ? [...rest, ...placed] : [...rest.slice(0, at), ...placed, ...rest.slice(at)]), ...keptOverlays(this.project.doc.sheets.get(sheet)!, type)];
    this.stage({ kind: "setLayout", sheet, type, layout: next });

    // Clear the old cells, then write each value to the new ones.
    const ops: Op[] = [];
    for (const e of rows)
      for (const c of old) {
        const cell = this.project.engine.cellById(sheet, e.at.row, c);
        if (cell.value !== null || cell.formula) ops.push(this.cellOp(sheet, e.at.row, c, null));
      }
    for (const [e, v] of values) ops.push(...this.fieldOps(e, def.name, v, true));
    // Columns no longer used: deleted when no other layout here uses them and no other row has anything in them.
    const mine = new Set(rows.map((e) => e.at.row));
    const usedElsewhere = new Set<ColId>();
    for (const [name, l] of this.project.doc.sheets.get(sheet)!.layouts) if (name !== type) for (const c of l) usedElsewhere.add(c.col);
    const empty = (r: RowId, c: ColId) => {
      const cell = this.project.engine.cellById(sheet, r, c);
      return cell.value === null && !cell.formula;
    };
    const gone = leftover.filter((c) => !usedElsewhere.has(c) && sh.rows.liveIds().every((r) => mine.has(r) || empty(r, c)));
    if (gone.length) ops.push({ kind: "delete", sheet, axis: "col", ids: gone });
    return { ops };
  }

  /** A new data sheet, applied now and recorded in the change being written, like growColumns. */
  private newSheet(name: string, pack: PackId): SheetId {
    const wb = this.project.wb;
    if (wb.findSheet(pack, name)) throw new ApiError("no-sheet", `No data sheet has a ${name} yet, and a sheet called ${name} already exists: say which sheet`);
    const op: Op = { kind: "createSheet", sheet: wb.freshSheetId(), name, pack, sheetKind: "data" };
    const inverse = this.project.apply([op]);
    this.grown!.ops.push(op);
    this.grown!.inverses.push(inverse);
    return op.sheet;
  }

  /**
   * `$where` (§15.3) read: one condition, or null for everywhere (null, "", or none in a list).
   * Several places are several rows; this sets one.
   */
  private whereOf(v: JsonValue): Condition | null {
    const list = v === null ? [] : typeof v === "string" ? [v] : Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : null;
    if (list === null) throw new ApiError("bad-value", '$where is where the entity exists: a condition, such as "clientVersion>=1.4" or "ios", or null for everywhere');
    const texts = list.map((x) => x.trim()).filter((x) => x !== "");
    if (texts.length > 1) throw new ApiError("bad-value", `$where is one condition: an entity in several places (${texts.join(", ")}) is a row for each, written in the sheet`);
    if (!texts.length) return null;
    if (!this.schema.dimensions.length) throw new ApiError("bad-value", "$where: the schema has no dimensions (platform, clientVersion, …) for an entity to exist in some of");
    const r = parseCondition(this.schema, texts[0]!);
    if ("error" in r) throw new ApiError("bad-value", `$where: ${r.error}`);
    return isEverywhere(r.condition) ? null : r.condition;
  }

  /** An entity row's ID cell: its ID, and `@` its condition if it has one. */
  private idText(id: string, c: Condition | null): string {
    return c === null ? id : `${id}@${formatCondition(this.schema, c)}`;
  }

  /**
   * Setting `$where` (§15.3): the main row holds there, and each other row where it held and
   * there. Unchanged where the rows already say so (a get's JSON set back as it is).
   */
  private whereOps(e: Entity, v: JsonValue): Op[] {
    const others = this.overrideRows(e);
    const rows = [e, ...others];
    const now = rowsWhere(this.schema, rows);
    // As read: several places, given back unchanged.
    if (Array.isArray(v) && v.length > 1 && now && v.length === now.length) {
      const read = (t: string) => rowCondition(this.schema, t);
      const same = (a: string, b: string) => {
        const x = read(a), y = read(b);
        return "condition" in x && "condition" in y ? sameCondition(x.condition, y.condition) : a.trim() === b.trim();
      };
      if (v.every((x) => typeof x === "string" && now.some((n) => same(x, n)))) return [];
    }
    const to = this.whereOf(v);
    const label = to === null ? "everywhere" : formatCondition(this.schema, to);
    const plans: { r: Entity; c: Condition | null }[] = [{ r: e, c: to }];
    for (const r of others) {
      const c = rowCondition(this.schema, r.cond!);
      const name = `${r.id}@${r.cond}`;
      if (!("condition" in c)) throw new ApiError("bad-value", `$where: the row ${name}'s condition is wrong (${c.error}): fix it first`);
      if (to === null || contains(to, c.condition)) {
        plans.push({ r, c: c.condition });
        continue;
      }
      const both = intersect(c.condition, to);
      if (both === null) throw new ApiError("bad-value", `$where: the row ${name} would never hold, as ${e.id} would exist only ${label}: delete the row first`);
      if (contains(both, to)) throw new ApiError("bad-value", `$where: the row ${name} would hold wherever ${e.id} exists (${label}): move its values to ${e.id}'s main row first`);
      plans.push({ r, c: both });
    }
    // Two rows for one place: a duplicate.
    for (let i = 0; i < plans.length; i++)
      for (let j = i + 1; j < plans.length; j++) {
        const a = plans[i]!.c, b = plans[j]!.c;
        if (a === null ? b === null : b !== null && sameCondition(a, b))
          throw new ApiError("bad-value", `$where: two of ${e.id}'s rows would both hold ${a === null ? "everywhere" : formatCondition(this.schema, a)}: delete or change one first`);
      }
    const ops: Op[] = [];
    for (const { r, c } of plans) {
      const text = this.idText(r.id!, c);
      const col = this.colAt(r.at.sheet, 2);
      const cell = this.project.engine.cellById(r.at.sheet, r.at.row, col);
      if (cell.formula) throw new ApiError("formula", `$where: ${e.id}'s ID on ${this.project.wb.sheet(r.at.sheet).name} is computed by a formula (${this.formulaAt(r.at.sheet, r.at.row, col)})`);
      if (cell.value !== text) ops.push(this.cellOp(r.at.sheet, r.at.row, col, { v: text }));
    }
    return ops;
  }

  /**
   * A new ID for an entity of `type` (`self`, when it's renamed): taken if an entity it can't
   * share an ID with has it (§5.2), regardless of case.
   */
  private newId(v: JsonValue | undefined, type: string, self?: Entity): string {
    if (typeof v !== "string" || v.trim() === "") throw new ApiError("bad-value", "$id is non-empty text");
    if (v.includes("@")) throw new ApiError("bad-value", `$id "${v}": an ID has no @; say where the entity exists with $where`);
    const lower = v.toLowerCase();
    // From what validation holds, so a large project's rows aren't all read for each new entity.
    const held = heldWithId(this.project, v);
    const found = held
      ? held.map((at) => this.project.rowView(at.sheet, at.row)?.entity).filter((e): e is Entity => e?.id?.toLowerCase() === lower)
      : this.project.project().entities.filter((e) => e.id?.toLowerCase() === lower);
    for (const taken of found) {
      if (self && taken.type === self.type && taken.id === self.id) continue; // its own rows
      const why = idClash(this.schema, type, taken.type);
      if (why === null) continue;
      const notes = [...(why ? [why] : []), ...(taken.id !== v ? [`"${taken.id}": IDs are unique regardless of case`] : [])];
      throw new ApiError("exists", `ID "${v}" is taken by a ${taken.type} on ${this.project.wb.sheet(taken.at.sheet).name}${notes.length ? ` (${notes.join("; ")})` : ""}`);
    }
    return v;
  }

  // ------------------------------------------------------------ helpers

  private get schema(): ResolvedSchema {
    return this.project.schema;
  }

  /**
   * The entity with this ID. With duplicates (a validation error), the active one; more than
   * one active, or several commented out, is ambiguous.
   */
  private find(id: string, type?: string): Entity {
    const found = entitiesWithId(this.project, id);
    if (type !== undefined && !this.schema.types.has(type) && !this.schema.traits.has(type)) throw new ApiError("unknown-type", `No type or trait called ${type}`);
    const all = ofTypes(this.schema, found, type);
    if (found.length && !all.length) throw new ApiError("not-found", `No ${type} "${id}": it's the ID of a ${[...new Set(found.map((e) => e.type))].sort().join(" and a ")}`);
    // Types may share an ID (§5.2): the ID alone doesn't say which.
    const kinds = [...new Set(all.map((e) => e.type))].sort();
    if (kinds.length > 1) throw new ApiError("ambiguous", `"${id}" is the ID of a ${kinds.join(" and a ")}: say which type`);
    const active = all.filter((e) => e.active);
    if (active.length === 1) return active[0]!;
    if (active.length === 0 && all.length === 1) return all[0]!;
    // Override rows (§15.3) are layers of one entity: its main row stands for it.
    const live = active.length ? active : all;
    if (live.length && live.filter((e) => e.cond === undefined).length < 2 && new Set(live.map((e) => e.type)).size === 1) return mainRow(this.schema, live)!;
    if (all.length === 0) {
      const near = nearId(this.project, id);
      if (this.schema.types.get(id)?.def.singleton) throw new ApiError("singleton", `${id} is a singleton, not an entity: read it with singleton("${id}")`);
      throw new ApiError("not-found", `No entity "${id}"${near ? ` (IDs are case-sensitive: did you mean "${near}"?)` : ""}`);
    }
    const where = (active.length ? active : all).map((e) => `${this.project.wb.sheet(e.at.sheet).name} row ${this.project.wb.sheet(e.at.sheet).rows.posOf(e.at.row)}`);
    throw new ApiError("ambiguous", `Several entities have the ID "${id}" (${where.join(", ")}); fix the duplicate first`);
  }

  private singletonType(type: string): ResolvedType {
    const t = this.schema.types.get(type);
    if (!t) throw new ApiError("unknown-type", `No type called ${type}`);
    if (!t.def.singleton) throw new ApiError("unknown-type", `${type} isn't a singleton: use get or query`);
    return t;
  }

  /** A singleton's active field rows, in document order. */
  private singletonEntries(type: string): SingletonEntry[] {
    return this.project.project().singletons.filter((s) => s.active && s.type === type);
  }

  /** A field row's value as JSON, as entityJson shows a field; undefined when blank. */
  private singletonValue(e: SingletonEntry): JsonValue | undefined {
    const v = e.value === undefined ? null : valueJson(this.schema, e.field.type, e.value, { ref: (id) => id, defaults: false });
    const s = this.project.wb.sheet(e.at.sheet);
    const colB = s.cols.length >= 2 ? s.cols.idAt(2) : null;
    if (e.formula && colB) return { $value: v, $formula: this.formulaAt(e.at.sheet, e.at.row, colB) };
    if (e.invalid && v === null && colB) {
      const raw = this.project.engine.cellById(e.at.sheet, e.at.row, colB).value;
      return { $invalid: raw === null || typeof raw === "object" ? null : raw };
    }
    return v === null ? undefined : v;
  }

  private rowName(sheet: SheetId, row: RowId): string {
    const s = this.project.wb.sheet(sheet);
    return `${s.name} row ${s.rows.posOf(row)}`;
  }

  private packId(name: string): PackId {
    const found = [...this.project.wb.packs.entries()].filter(([, p]) => p.name === name);
    if (!found.length) throw new ApiError("not-found", `No pack called ${name}`);
    return found[0]![0];
  }

  /**
   * An entity's other rows (§15.3): its override rows, active and of its type, but for `e`'s
   * own. From `index` (layeredRows) when given, else looked up by its ID.
   */
  private overrideRows(e: Entity, index?: ReadonlyMap<string, Entity[]>): Entity[] {
    if (e.id === null || !this.schema.dimensions.length) return [];
    let rows: readonly Entity[];
    if (index) rows = index.get(e.id) ?? [];
    else {
      const at = heldWithId(this.project, e.id);
      if (at && at.length < 2) return [];
      rows = entitiesWithId(this.project, e.id);
    }
    return rows.filter((r) => r.cond !== undefined && r.active && r.type === e.type && !(r.at.sheet === e.at.sheet && r.at.row === e.at.row));
  }

  /** Whether an override row is its entity's main row: the entity has no plain row, and it holds wherever the others do (§15.3). */
  private isMainRow(e: Entity, index?: ReadonlyMap<string, Entity[]>): boolean {
    if (e.cond === undefined || e.id === null) return true;
    const rows = (index ? index.get(e.id) : entitiesWithId(this.project, e.id))?.filter((r) => r.type === e.type) ?? [e];
    const main = mainRow(this.schema, rows);
    return main?.at.sheet === e.at.sheet && main.at.row === e.at.row;
  }

  private entityJson(e: Entity, index?: ReadonlyMap<string, Entity[]>): EntityJson {
    const wb = this.project.wb;
    const out: EntityJson = { $type: e.type, $id: e.id!, $pack: wb.packs.get(e.pack)!.name, $sheet: wb.sheet(e.at.sheet).name, $active: e.active };
    if (this.project.doc.sheets.get(e.at.sheet)?.rowFlags.get(e.at.row)?.has("keepHere")) out.$keepHere = true;
    const schema = this.schema;
    const ref = (id: string): JsonOut => id;
    for (const f of schema.types.get(e.type)!.fields) {
      const entry = e.fields.get(f.def.name);
      if (!entry) continue;
      const v = entry.value === undefined ? null : valueJson(schema, f.def.type, entry.value, { ref, defaults: false });
      if (entry.formula && entry.cells.length === 1) {
        const c = entry.cells[0]!;
        out[f.def.name] = { $value: v, $formula: this.formulaAt(c.sheet, c.row, c.col!) };
      } else if (entry.invalid && v === null) {
        const raw = entry.cells.map((c) => this.project.engine.cellById(c.sheet, c.row, c.col!).value).find((x) => x !== null);
        out[f.def.name] = { $invalid: raw === undefined || typeof raw === "object" ? null : raw };
      } else if (v !== null) out[f.def.name] = v;
    }
    // Translations (§15.5): `field@locale`, and which are stale.
    const stale: string[] = [];
    for (const tr of rowTranslations(this.project, e.at.sheet, e.at.row, e.type)) {
      const key = `${tr.field.name}@${tr.locale}`;
      if (tr.error !== undefined) out[key] = { $invalid: null };
      else if (tr.text === null) continue;
      else {
        const v = translationValue(tr.field, tr.text);
        if (v === undefined) out[key] = { $invalid: tr.text };
        else out[key] = tr.formula ? { $value: v, $formula: this.formulaAt(e.at.sheet, e.at.row, tr.col) } : v;
      }
      if (isStale(tr, e.fields.get(tr.field.name)?.value)) stale.push(key);
    }
    if (stale.length) out.$stale = stale;
    // Overrides (§15.2): `field@condition`; one taking the value away is =BLANK().
    const own = rowOverrides(this.project, e.at.sheet, e.at.row, e.type);
    const staleOverrides: string[] = []; // §15.4, as validation finds them
    for (const o of own) {
      const key = `${o.field.name}@${o.text}`;
      if (isStaleOverride(own, e.fields.get(o.field.name)?.value, o)) staleOverrides.push(key);
      const v = o.value === undefined ? null : valueJson(schema, o.field.type, o.value, { ref, defaults: false });
      if (o.error !== undefined) {
        const raw = this.project.engine.cellById(e.at.sheet, e.at.row, o.col).value;
        out[key] = { $invalid: raw === null || typeof raw === "object" ? null : raw };
      } else if (o.formula) out[key] = { $value: v, $formula: this.formulaAt(e.at.sheet, e.at.row, o.col) };
      else out[key] = v;
    }
    // Override rows (§15.3): the same, from the entity's other rows. One with no plain row
    // exists only where its rows hold: `$where`.
    const others = this.overrideRows(e, index);
    const all = others.length ? entityOverrides(this.project, e, others) : [];
    for (const o of all) {
        if (o.at!.row === e.at.row && o.at!.sheet === e.at.sheet) continue; // its own, above
        const key = `${o.field.name}@${o.text}`;
        if (key in out) continue; // set twice: validation says so
        if (isStaleOverride(all, e.fields.get(o.field.name)?.value, o)) staleOverrides.push(key);
        const at = o.at!;
        const v = o.value === undefined ? null : valueJson(schema, o.field.type, o.value, { ref, defaults: false });
        if (o.error !== undefined) {
          const raw = this.project.engine.cellById(at.sheet, at.row, o.col).value;
          out[key] = { $invalid: raw === null || typeof raw === "object" ? null : raw };
        } else if (o.formula) out[key] = { $value: v, $formula: this.formulaAt(at.sheet, at.row, o.col) };
        else out[key] = v;
      }
    if (staleOverrides.length) out.$stale = [...((out.$stale as string[] | undefined) ?? []), ...staleOverrides];
    const where = rowsWhere(schema, [e, ...others]);
    if (where) out.$where = where;
    return out;
  }

  private formulaAt(sheet: SheetId, row: RowId, col: ColId): string {
    return this.project.engine.formula(sheet, this.address(sheet, row, col).cell) ?? "";
  }

  /** A cell by stable IDs: where it is, by its sheet's name and A1 address, and what it holds as typed (a formula's text) and as shown. Null where it isn't. */
  cell(sheet: SheetId, row: RowId, col: ColId): CellState | null {
    const s = this.project.wb.sheets.get(sheet);
    const r = s?.rows.posOf(row);
    const c = s?.cols.posOf(col);
    if (!s || r == null || c == null) return null;
    const a1 = `${numberToCol(c)}${r}`;
    const v = this.project.engine.cellById(sheet, row, col).value;
    const shown = v === null ? "" : display(v);
    return { sheet: s.name, cell: a1, input: this.project.engine.formula(sheet, a1) ?? shown, shown };
  }

  /** A cell by its sheet's name and A1 address, from stable IDs. */
  address(sheet: SheetId, row: RowId, col: ColId): CellAddress {
    const s = this.project.wb.sheet(sheet);
    return { sheet: s.name, cell: `${numberToCol(s.cols.posOf(col) ?? 0)}${s.rows.posOf(row) ?? 0}` };
  }

  private issueJson(i: Issue): IssueJson {
    const out: IssueJson = { level: i.level, code: i.code, message: i.message };
    if (!i.at) return out;
    const s = this.project.wb.sheet(i.at.sheet);
    out.sheet = s.name;
    const r = s.rows.posOf(i.at.row);
    if (r !== null) out.row = r;
    const c = i.at.col ? s.cols.posOf(i.at.col) : null;
    if (c !== null && r !== null) out.cell = `${numberToCol(c)}${r}`;
    const e = this.project.rowView(i.at.sheet, i.at.row)?.entity; // the issue's row's entity, if it holds one
    if (e) out.entity = { type: e.type, id: e.id };
    return out;
  }

  /** The field definitions along a struct path of field IDs. */
  private subFields(top: FieldDef, path: string[]): FieldDef[] | null {
    const out: FieldDef[] = [];
    let def = top;
    for (const id of path) {
      if (def.type.kind !== "struct") return null;
      const f = this.schema.structs.get(def.type.name)?.fields.find((x) => x.id === id);
      if (!f) return null;
      out.push(f);
      def = f;
    }
    return out;
  }
}

/** Issues in `after` that `before` hasn't (as many times), by code, message and entity. */
function newIssues(before: readonly IssueJson[], after: readonly IssueJson[]): IssueJson[] {
  const key = (i: IssueJson) => `${i.code}|${i.message}|${i.entity?.type ?? ""}|${i.entity?.id ?? ""}`;
  const count = new Map<string, number>();
  for (const i of before) count.set(key(i), (count.get(key(i)) ?? 0) + 1);
  return after.filter((i) => {
    const n = count.get(key(i)) ?? 0;
    if (n > 0) count.set(key(i), n - 1);
    return n === 0;
  });
}

interface Planned {
  ops: Op[];
  /** An entity ID the change renames: the formulas mentioning it are reported. */
  renamed?: string;
  /** Or the formulas to report, worked out by the plan. */
  formulas?: CellAddress[];
}

interface NewFieldRow {
  path: string[];
  type: FieldType;
  value: JsonValue;
  label: string;
}

function isObject(v: JsonValue | undefined): v is { [k: string]: JsonValue } {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isFormula(v: JsonValue | undefined): v is { $formula: JsonValue } {
  return isObject(v) && "$formula" in v;
}

/**
 * An entity's ID that's `id` but for case, for a "did you mean": from the IDs validation holds
 * by lower case (heldAnyCase), not every row read, which at 2M rows took seconds; read afresh
 * only while a full validation is due.
 */
function nearId(project: Project, id: string): string | undefined {
  const held = heldAnyCase(project, id);
  if (held) return held[0]?.id ?? undefined;
  return project.project().entities.find((e) => e.id?.toLowerCase() === id.toLowerCase())?.id ?? undefined;
}

/** The rows of every ID that has override rows (§15.3), by ID, from a projection's entities: looked up without reading them again. */
function layeredRows(all: readonly Entity[]): Map<string, Entity[]> {
  const out = new Map<string, Entity[]>();
  for (const e of all) if (e.cond !== undefined && e.id !== null) out.set(e.id, []);
  if (out.size) for (const e of all) if (e.id !== null) out.get(e.id)?.push(e);
  return out;
}
