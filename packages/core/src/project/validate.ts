// The validation pipeline (DESIGN §8.4 step 3, §5.7):
//   parse → presence and constraints → ID uniqueness (within each ID's scope) → refs → pack reach → custom rules.
//
// Inactive (commented-out) rows are skipped by every step except one: a ref that points
// at an inactive entity is an error (§6.2).

import type { PackId, RowId, SheetId } from "../formula/model.ts";

import type { ResolvedSchema } from "../schema/resolve.ts";
import type { Issue, Location, Projection, SingletonEntry } from "./project.ts";

export interface Validation {
  projection: Projection;
  issues: Issue[];
  errors: number;
  warnings: number;
}

interface RefUse {
  /** The ID referred to, as written. */
  id: string;
  /** The ID in lower case, as IDs are looked up. */
  lower: string;
  targets: string[] | "any";
  reach?: "descendants";
  /** The pack the reference lives in: the entity's, or the singleton's. */
  from: PackId;
  field: string;
  at: Location;
  /**
   * Where the value holds (§15.3), as written: its override row's condition, or its override
   * column's (with the row's). None: wherever its entity exists, unless overridden.
   */
  where?: string;
}

/**
 * What validation keeps of an entity: what its row says, as checked when it was read (its own
 * values' issues and its references), without the entity itself, so that what validation
 * keeps can be saved and restored without reading rows (savedChecks, restoreChecks).
 */
interface Rec {
  at: Location;
  type: string;
  id: string | null;
  active: boolean;
  pack: PackId;
  /** Its own values' issues: presence and constraints. */
  own: readonly Issue[];
  refs: readonly RefUse[];
  /** The ID's formula uses ROW() or COLUMN(). */
  positional: boolean;
  /** An override row's condition as written (§15.3): `id` is its entity's. */
  cond?: string;
  /** The overrides it makes, where others' rows may clash with them: field and condition. */
  layers?: readonly Layer[];
}
type Layer = readonly [field: string, cond: string];

/**
 * What validation keeps between runs, per project (DESIGN §12.4 step 4): every row that holds
 * an entity, issues, or part of a singleton block, as last read; IDs to their entities, and to
 * the entities referring to them; and each entity's issues about IDs and references. A run
 * takes the rows read again since the last (Project.takeReadChanges) and checks again only
 * their entities, and the entities sharing or referring to their IDs.
 */
interface Held {
  /** The schema it was last brought up to date under. */
  schema: ResolvedSchema;
  /** Each row's entity. */
  recs: Map<SheetId, Map<RowId, Rec>>;
  /** Rows with issues found reading them. */
  rowIssues: Map<SheetId, Map<RowId, readonly Issue[]>>;
  /** Rows in singleton blocks. */
  singletonRows: Map<SheetId, Set<RowId>>;
  /**
   * Every entity with an ID, active or not, by the ID in lower case: the entity, or a list of
   * them in document order when the ID is used more than once (a reference to it goes to the
   * first active one). One kept bare, as most IDs are used once (a list costs about 60 bytes).
   */
  byId: Map<string, Rec | Rec[]>;
  /** Active entities referring to an ID (lower case): one bare, or a Set. */
  refsTo: Map<string, Rec | Set<Rec>>;
  /** Active entities whose own values have issues. */
  own: Set<Rec>;
  idIssues: Map<Rec, Issue[]>;
  refIssues: Map<Rec, Issue[]>;
  /** Sheets with singleton rows: their entries and the issues placing them. */
  singletons: Map<SheetId, { singletons: SingletonEntry[]; issues: Issue[] }>;
  /** Per sheet, a number that changes whenever what savedChecks gives for it may have. */
  epochs: Map<SheetId, number>;
  /**
   * Per sheet, its rows' entities as changed one by one since a reader asked (entityCounts,
   * heldNames), so it can follow them rather than read the whole sheet again. Gone when the
   * sheet is read again in full, or past LOG_MAX changes: the reader then reads it all.
   */
  logs: Map<SheetId, RecLog>;
}
interface RecLog {
  changes: { row: RowId; old: Rec | undefined; rec: Rec | null }[];
}

// ------------------------------------------------------------ a long validation, a slice at a time

/**
 * How far a long validation has got (DESIGN §12.4 step 4): rows read, then entities indexed and
 * checked. `total` is an estimate until the rows are read.
 */
export interface ValidationProgress {
  done: number;
  total: number;
}

/**
 * A validation under way: a full one reads every row, then indexes and checks what it read; one
 * by what changed (update) reads again what changed, and checks again where that reaches. Either
 * runs a slice at a time (validationSlice), so a server can go on answering between slices. Edits
 * may come between: a row read and then changed is in the project's read changes, read again
 * once the validation is done, as after any edit. A change that has everything read again, or
 * a new schema, starts it over: a validation by what changed has taken the changes it was
 * reading, so a full one follows.
 */
interface Job {
  /** The schema it began under. */
  schema: ResolvedSchema;
  /** Whether it's a validation by what changed. */
  partial: boolean;
  progress: ValidationProgress;
  /** Steps that end with what validation keeps from then on. */
  steps: Generator<void, Held, void>;
}

/** What validation holds for a project, kept across a trial that changes the schema and changes it back (Project.trialTakenBack). */
export interface KeptValidation {
  readonly held: Held | undefined;
  readonly job: Job | undefined;
}

// ------------------------------------------------------------ saved with snapshots

/**
 * What validation keeps of a sheet, saved with a snapshot so that a project built from it
 * needn't read every row to validate (savedChecks, restoreChecks): a line per row that holds
 * an entity, issues found reading it, or part of a singleton block —
 * `[row, type, id, flags, refs, own issues, issues reading it]`, flags 1: an entity, 2: active,
 * 4: its ID is positional, 8: a singleton row; refs `[id, field, column, targets, reach?]`;
 * issues `[warning?, code, message, row, column]`, on the same sheet.
 */
export type SavedChecks = SavedCheckRow[];
type SavedCheckRow = [row: RowId, type: string, id: string | null, flags: number, refs: SavedRef[] | 0, own: SavedIssue[] | 0, read: SavedIssue[] | 0, layers?: Layer[]];
type SavedRef = [id: string, field: string, col: string | null, targets: string[] | "any", reach?: "descendants" | 0, where?: string];
type SavedIssue = [warning: 0 | 1, code: string, message: string, row: RowId | null, col: string | null, also?: string[]];

/** An entity's row on its sheet, as validation holds it. */
export interface HeldRow {
  row: RowId;
  /** 0-based. */
  pos: number;
  id: string | null;
  active: boolean;
  /** An override row's condition (§15.3). */
  cond?: string;
}

/** An entity's row as validation holds it. `cond`: an override row's condition (§15.3). */
export interface HeldEntity {
  at: Location;
  type: string;
  id: string | null;
  active: boolean;
  pack: PackId;
  cond?: string;
}
export interface HeldNames {
  readonly recs: readonly HeldEntity[];
  /**
   * Their IDs in lower case, one after another, each after a newline (none for the first; an
   * entity without an ID has an empty one): a word, which has no newline, is looked for in
   * them all at once.
   */
  readonly text: string;
  /** Where each one's ID starts in `text`. */
  readonly starts: Int32Array;
  /** Rows to pass over here: they've changed, and are given as they are now in another. */
  readonly skip?: ReadonlySet<RowId>;
}

/**
 * One rule's results (§5.7): an issue for each entity it flags or can't check (or one, for a
 * global rule). `active` are the active entities; a per-entity rule runs on those of its type
 * or trait with a unique ID. `checked` is how many times it ran.
 */
/** An entity as a rule reads it. */
export interface RuleTarget {
  at: Location;
  type: string;
  id: string | null;
}
