// The validation pipeline (DESIGN §8.4 step 3, §5.7):
//   parse → presence and constraints → ID uniqueness (within each ID's scope) → refs → pack reach → custom rules.
//
// Inactive (commented-out) rows are skipped by every step except one: a ref that points
// at an inactive entity is an error (§6.2).

import { idPatternFor, isValidId } from "../schema/model.ts";
import type { PackId, RowId, SheetId } from "../formula/model.ts";
import { numberToCol } from "../formula/parse.ts";
import { display, isErr, scalar, toBool, type Value } from "../formula/values.ts";
import type { RuleEntity } from "../formula/engine.ts";
import { readPattern, type FieldDef, type FieldType, type RuleDef } from "../schema/model.ts";
import { idClash, refAccepts, sharingOf } from "../schema/resolve.ts";
import type { ResolvedSchema } from "../schema/resolve.ts";
import type { Entity, FieldEntry, Issue, Location, Project, Projection, ReadChanges, RowView, SingletonEntry } from "./project.ts";
import { checkJsonSchema } from "./jsonSchema.ts";
import { datetime, duration, Ref, type FieldValue, type Json } from "./values.ts";
import { isStale, rowTranslations, translationValue } from "./translations.ts";
import { basisAt, entityOverrides, isStaleOverride, mainRow, valueBasis, overrideRowLayers, staleMessage, rowCondition, rowOverrides, rowsWhere, sameRowCondition, unsettled, type Override } from "./overrides.ts";
import { contains, EVERYWHERE, formatCondition, intersect, onlyDeprecated, sameCondition, uncovered, type Condition } from "../schema/condition.ts";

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

/** Empty, shared by the many entities with no issues or no references. */
const NONE: never[] = [];
Object.freeze(NONE);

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

/** An entity's record, its values checked. */
function recOf(project: Project, e: Entity): Rec {
  const issues: Issue[] = [];
  const refs: RefUse[] = [];
  let layers: Layer[] | null = null;
  const b = colB(project, e.at);
  if (e.active) {
    const t = project.schema.types.get(e.type)!;
    for (const f of t.fields) {
      const entry = e.fields.get(f.def.name);
      if (e.cond !== undefined && entry?.value === undefined) {
        // An override row fills in only what changes (§15.3); =BLANK() takes a value away.
        if (entry?.formula && !entry.invalid && f.def.required) issues.push({ level: "error", code: "field.required", message: `${f.def.name} is required, but this row takes it away where ${e.cond} holds`, at: entry.cells[0] ?? e.at });
        continue;
      }
      const at = entry?.cells[0] ?? e.at;
      const from = refs.length;
      checkField(project, f.def, entry, at, e.pack, e.type, issues, refs);
      if (e.cond !== undefined) for (let i = from; i < refs.length; i++) refs[i] = { ...refs[i]!, where: e.cond };
    }
    checkTranslations(project, e, issues, refs);
    const cols = checkOverrides(project, e, issues, refs);
    if (e.cond !== undefined) {
      const c = rowCondition(project.schema, e.cond);
      if ("error" in c) issues.push({ level: "error", code: "id.condition", message: `${e.id}@${e.cond}: ${c.error}`, at: b ? { ...e.at, ...b } : e.at });
      else {
        layers = overrideRowLayers(project, e).map((o) => [o.field.name, o.text]);
        const dep = onlyDeprecated(project.schema, c.condition);
        if (dep) issues.push({ level: "warning", code: "variant.deprecated", message: `${e.id}@${e.cond} holds only for ${dep}, which ${dep.includes(" and ") || dep.includes(",") ? "are" : "is"} deprecated: it goes when that's retired`, at: b ? { ...e.at, ...b } : e.at });
      }
    } else if (cols.length) layers = cols.map((o) => [o.field.name, o.text]);
  }
  // Rendering a formula's text costs; most IDs aren't formulas, which the stored cell says.
  const stored = b === null ? undefined : project.doc.sheets.get(e.at.sheet)?.cells.get(`${e.at.row}|${b.col}`);
  const f = stored && "f" in stored ? formulaText(project, { ...e.at, ...b }) : null;
  const rec: Rec = {
    at: e.at, type: e.type, id: e.id, active: e.active, pack: e.pack,
    own: issues.length ? issues : NONE, refs: refs.length ? refs : NONE, positional: f !== null && /\b(ROW|COLUMN)\s*\(/i.test(f),
  };
  if (e.cond !== undefined) rec.cond = e.cond;
  if (layers?.length) rec.layers = layers;
  return rec;
}

const sameLayers = (a: readonly Layer[] | undefined, b: readonly Layer[] | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && a.length === b.length && a.every((x, i) => x[0] === b[i]![0] && x[1] === b[i]![1]));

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
const LOG_MAX = 50_000;
const held = new WeakMap<Project, Held>();
/** Epochs come from one clock, so a sheet's (project, epoch) is never reused by a rebuild. */
let clock = 0;

/** The entities with an ID (lower case), in document order. */
const idList = (h: Held, lower: string): readonly Rec[] => {
  const x = h.byId.get(lower);
  return x === undefined ? NONE : Array.isArray(x) ? x : [x];
};

function addTo<K>(m: Map<K, Set<RowId>>, k: K, row: RowId): void {
  let s = m.get(k);
  if (!s) m.set(k, (s = new Set()));
  s.add(row);
}

/** What validation keeps, brought up to date with what's been read again since: a validation under way is finished first. */
function current(project: Project): Held {
  const job = jobs.get(project);
  if (job) {
    if (stale(project, job)) dropJob(project, job); // done afresh below
    else advance(project, job, Infinity);
  }
  advance(project, startJob(project), Infinity);
  return held.get(project)!;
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
const jobs = new WeakMap<Project, Job>();
/** Rows read, and entities indexed or checked, between looks at the clock. */
const READ_SLICE = 2000;
const CHECK_SLICE = 5000;
/**
 * Rows to read again past which validation is brought up to date a slice at a time, as a full
 * one is, rather than at once (DESIGN §12.4 step 5): a schema change has every row of the types
 * it touches read again, which may be most of the rows of a large project.
 */
export const validationTuning = { slicedFrom: 20_000, copySlice: 50_000 }; // tests lower them

/** A validation of what's changed since the last: in full if nothing is kept or everything is to be read again. */
function startJob(project: Project): Job {
  const was = held.get(project);
  const changes = project.takeReadChanges();
  let job: Job;
  if (!was || changes.all) {
    const h = emptyHeld(project.schema);
    const sheets = [...project.wb.sheets.values()].filter((s) => s.kind === "data").map((s) => s.id);
    let rows = 0;
    for (const id of sheets) rows += project.wb.sheet(id).rows.length;
    const progress = { done: 0, total: rows * 3 };
    job = { schema: project.schema, partial: false, progress, steps: fullSteps(project, h, sheets, progress) };
  } else {
    let rows = changes.rows.size;
    for (const sheet of changes.sheets) rows += project.wb.sheets.get(sheet)?.rows.length ?? 0;
    const progress = { done: 0, total: rows * 3 };
    job = { schema: project.schema, partial: true, progress, steps: updateSteps(project, was, changes, progress) };
  }
  jobs.set(project, job);
  return job;
}

/** Stop a job the project has outrun (stale). One by what changed took those changes with it: what's kept is no longer to be trusted. */
function dropJob(project: Project, job: Job): void {
  jobs.delete(project);
  if (job.partial) held.delete(project);
}

function* fullSteps(project: Project, h: Held, sheets: readonly SheetId[], progress: ValidationProgress): Generator<void, Held, void> {
  const added: Rec[] = [];
  for (const sheet of sheets) {
    h.epochs.set(sheet, ++clock);
    h.logs.delete(sheet);
    // Its rows as they are now: one gone by its turn reads as nothing, and one come since is in the read changes.
    const ids = project.wb.sheet(sheet).rows.liveIds();
    for (let i = 0; i < ids.length; i += READ_SLICE) {
      const end = Math.min(ids.length, i + READ_SLICE);
      for (let j = i; j < end; j++) readRow(project, h, sheet, ids[j]!, added);
      progress.done += end - i;
      yield;
    }
    if (h.singletonRows.get(sheet)?.size) readSingletons(project, h, sheet);
  }
  progress.total = progress.done + 2 * added.length;
  for (let i = 0; i < added.length; i += CHECK_SLICE) {
    index(project, h, added.slice(i, i + CHECK_SLICE), null);
    progress.done += Math.min(CHECK_SLICE, added.length - i);
    yield;
  }
  const reach = new Map<string, boolean>();
  for (let i = 0; i < added.length; i += CHECK_SLICE) {
    const part = added.slice(i, i + CHECK_SLICE);
    checkIds(project, h, part);
    checkRefs(project, h, part, reach);
    progress.done += part.length;
    yield;
  }
  return h;
}

/**
 * A job that the project has outrun: everything is to be read again, or the schema changed
 * (a schema's trial must find the job as it was once the trial is taken back).
 */
const stale = (project: Project, job: Job): boolean => job.schema !== project.schema || project.readsAllPending();

/** Run a job until it's done (true: what it found is now what validation keeps) or the clock passes `until`. */
function advance(project: Project, job: Job, until: number): boolean {
  for (;;) {
    const r = job.steps.next();
    if (r.done) {
      jobs.delete(project);
      held.set(project, r.value);
      return true;
    }
    if (performance.now() >= until) return false;
  }
}

/** What validation holds for a project, kept across a trial that changes the schema and changes it back (Project.trialTakenBack). */
export interface KeptValidation {
  readonly held: Held | undefined;
  readonly job: Job | undefined;
}

/**
 * What's held is kept as it is while these are (keepValidation's `frozen`): validation by what
 * changed works on a copy of it instead, which a trial taken back throws away.
 */
const frozen = new WeakSet<Held>();

/**
 * Keep what validation holds, to put back after a trial (putBackValidation). `frozen`, for a
 * schema's trial, during which validation by what changed would otherwise change it in place:
 * release it after (releaseValidation) if it isn't put back.
 */
export function keepValidation(project: Project, freeze = false): KeptValidation {
  const k = { held: held.get(project), job: jobs.get(project) };
  if (freeze && k.held) frozen.add(k.held);
  return k;
}

/** Put back what validation held before such a trial: the project's content, and its schema object, are as they were. */
export function putBackValidation(project: Project, k: KeptValidation): void {
  releaseValidation(k);
  if (k.held) held.set(project, k.held);
  else held.delete(project);
  if (k.job) jobs.set(project, k.job);
  else jobs.delete(project);
}

/** What was kept may be changed in place again. */
export function releaseValidation(k: KeptValidation): void {
  if (k.held) frozen.delete(k.held);
}

/**
 * Whether a long validation is due: bringing validation up to date would read many rows (it
 * hasn't been validated, a change had everything read again, or more than
 * validationTuning.slicedFrom rows are to be read again, as after a schema change touching a
 * type with many, or a schema's trial would copy what's held of a large project first), so
 * validationSlice should do it a slice at a time; or one is under way.
 */
export function longValidationDue(project: Project): boolean {
  if (jobs.has(project) || !held.has(project)) return true;
  const n = project.pendingReads();
  // During a schema's trial, what's held is copied first (copyHeld): on the largest projects
  // that alone is about a second, so it's done a slice at a time too.
  const h = held.get(project)!;
  if (n > 0 && frozen.has(h) && h.byId.size > validationTuning.copySlice) return true;
  return n > validationTuning.slicedFrom;
}

/**
 * Bring validation up to date, if that's to be done a slice at a time (longValidationDue),
 * for about `ms` (starting it if need be): how far it has got, or null once validation is up
 * to date (and validate is quick again).
 */
export function validationSlice(project: Project, ms: number): ValidationProgress | null {
  const until = performance.now() + ms;
  let job = jobs.get(project);
  if (job && stale(project, job)) {
    dropJob(project, job);
    job = undefined;
  }
  if (!job) {
    if (!longValidationDue(project)) return null;
    job = startJob(project);
  }
  return advance(project, job, until) ? null : { ...job.progress };
}

/** How far the project's validation under way has got, or null if there's none. */
export function validationProgress(project: Project): ValidationProgress | null {
  const job = jobs.get(project);
  return job ? { ...job.progress } : null;
}

/**
 * Validate the project. Each entity's own values are checked when its row is read; IDs and
 * references are checked again only where what changed reaches (see Held). Singletons and
 * custom rules are checked in full each time (there are few singletons; a rule may read
 * anything).
 */
export function validate(project: Project): Validation {
  const h = current(project);
  const pos = positions(project);
  const byPos = <T>(items: Iterable<T>, at: (x: T) => Location | undefined): T[] =>
    [...items].map((x) => [pos(at(x)), x] as const).sort((a, b) => a[0] - b[0]).map(([, x]) => x);

  const issues: Issue[] = [];
  for (const i of project.schema.issues) issues.push({ level: "error", code: "schema", message: `${i.path}: ${i.message}` });

  // ---- what reading found: rows, entities' cells, singleton placement (in row order)
  const found: Issue[] = [];
  for (const rows of h.rowIssues.values()) for (const l of rows.values()) for (const i of l) found.push(i);
  for (const x of h.singletons.values()) for (const i of x.issues) found.push(i);
  for (const i of byPos(found, (i) => i.at)) issues.push(i);

  // ---- presence and constraints
  for (const e of byPos(h.own, (e) => e.at)) for (const i of e.own) issues.push(i);

  // ---- singletons: one active entry per field, in the singleton's pack, required fields present
  const singletons: SingletonEntry[] = [];
  for (const id of project.wb.sheets.keys()) for (const x of h.singletons.get(id)?.singletons ?? []) singletons.push(x);
  const singletonRefs: RefUse[] = [];
  checkSingletons(project, singletons, issues, singletonRefs);

  // ---- IDs: present, unique within their scope (§5.2: a type, a trait, or every entity), case-insensitive (Q3)
  for (const e of byPos(h.idIssues.keys(), (e) => e.at)) for (const i of h.idIssues.get(e)!) issues.push(i);

  // ---- refs and pack reach (§5.3, §7.2)
  for (const e of byPos(h.refIssues.keys(), (e) => e.at)) for (const i of h.refIssues.get(e)!) issues.push(i);
  const reach = new Map<string, boolean>();
  for (const u of singletonRefs) {
    const i = checkRef(project, h, u, reach);
    if (i) issues.push(i);
  }

  // ---- arrays (§5.2): an ids: auto type's rows on one sheet, unless it says they may be split
  for (const i of splitArrays(project)) issues.push(i);

  // ---- experiments (§15.6): each arm over the base, and live ones apart from each other
  for (const i of experimentIssues(project, h)) issues.push(i);

  // ---- custom rules (§5.7)
  const rules = project.schema.schema.rules;
  if (rules.length) {
    const active = heldActive(project, h);
    for (const r of rules) for (const i of runRule(project, r, active, uniqueIn(h)).issues) issues.push(i); // one by one: a rule can find 800k
  }

  let errors = 0;
  for (const i of issues) if (i.level === "error") errors++;
  let projection: Projection | undefined;
  return {
    get projection() {
      return (projection ??= project.project());
    },
    issues,
    errors,
    warnings: issues.length - errors,
  };
}

/** One arm's change to a field, for finding live experiments that change the same thing. */
interface ArmChange {
  experiment: string;
  archived: boolean;
  arm: string;
  where: Condition;
  at: Location;
}

/**
 * Experiments' arms over the base (§15.6). Each arm's rows: a change to a base entity is
 * checked as that entity's fields are, in its pack; a new entity as any entity is, in the root
 * pack, required fields and all; a removal must remove something, and nothing in the base may
 * refer to what it removes. Refs from an arm reach the base and the arm's own new entities, not
 * what it removes. New IDs are unique across the base and every arm. Two live experiments
 * (or archived ones, which run on for good) changing one field of one entity where both can hold
 * are an error (`experiment.overlap`).
 */
function experimentIssues(project: Project, h: Held): Issue[] {
  const out: Issue[] = [];
  const doc = project.doc;
  if (!doc.experiments.size) return out;
  const schema = project.schema;
  const reach = new Map<string, boolean>();
  const root = project.wb.root;
  const pos = positions(project);
  const live = new Map<string, { what: string; field: string; changes: ArmChange[] }>(); // `${type}|${id}|${field}` -> live arms' changes
  const made = new Map<string, { name: string; experiment: string; at: Location }[]>(); // new IDs (lower) -> where
  const idAt = (e: Entity): Location => {
    const b = colB(project, e.at);
    return b ? { ...e.at, ...b } : e.at;
  };
  for (const x of doc.experiments.values())
    for (const arm of x.arms) {
      const label = `${x.name}/${arm.name}`;
      const rows = project.armRows(arm.id);
      const mine = new Map<string, Entity>(); // its new entities, by ID (lower)
      const gone = new Set<string>(); // what it removes, by ID (lower)
      const baseOf = (e: Entity) => (e.id === null ? [] : idList(h, e.id.toLowerCase()).filter((r) => r.active && r.id === e.id && r.type === e.type));
      for (const { entity: e } of rows) {
        if (!e?.active || e.id === null) continue;
        if (e.removed) gone.add(e.id.toLowerCase());
        else if (!baseOf(e).length) mine.set(e.id.toLowerCase(), e);
      }
      for (const { entity: e, issues } of rows) {
        for (const i of issues) out.push(i);
        if (!e?.active) continue;
        if (e.id === null) {
          out.push({ level: "error", code: "id.missing", message: `An arm's row needs the ID of the ${e.type} it changes, removes or adds`, at: idAt(e) });
          continue;
        }
        let where: Condition = EVERYWHERE;
        if (e.cond !== undefined) {
          const c = rowCondition(schema, e.cond);
          if ("error" in c) {
            out.push({ level: "error", code: "id.condition", message: `${e.id}@${e.cond}: ${c.error}`, at: idAt(e) });
            continue;
          }
          where = c.condition;
        }
        const base = baseOf(e);
        if (e.removed) {
          if (!base.length) {
            out.push({ level: "error", code: "arm.removed-missing", message: `${label} removes ${e.type} "${e.id}", which the base doesn't have`, at: idAt(e) });
            continue;
          }
          if (e.cond !== undefined) out.push({ level: "error", code: "arm.removed-where", message: `-${e.type} ${e.id}@${e.cond}: an arm removes an entity everywhere, not only where a condition holds`, at: idAt(e) });
          const users = h.refsTo.get(e.id.toLowerCase());
          const list = users === undefined ? [] : users instanceof Set ? [...users].map((r) => [pos(r.at), r] as const).sort((a, b) => a[0] - b[0]).map(([, r]) => r) : [users];
          const by = list.filter((r) => r.active && r.refs.some((u) => u.id === e.id)).map((r) => r.id ?? "?");
          if (by.length)
            out.push({ level: "error", code: "arm.removed-referred", message: `${label} removes ${e.id}, but ${by.slice(0, 3).join(", ")}${by.length > 3 ? ` and ${by.length - 3} more` : ""} refer${by.length === 1 ? "s" : ""} to it in the base`, at: idAt(e) });
          continue;
        }
        const fresh = !base.length;
        const pack = fresh ? root : mainRow(schema, base)!.pack;
        const baseValue = (_: Entity, name: string) => {
          const m = mainRow(schema, base)!;
          return project.rowView(m.at.sheet, m.at.row)?.entity?.fields.get(name)?.value;
        };
        if (fresh) {
          const lower = e.id.toLowerCase();
          const clash = idList(h, lower).find((r) => idClash(schema, r.type, e.type) !== null);
          if (clash) out.push({ level: "error", code: "id.duplicate", message: `${label} adds ${e.type} "${e.id}", but the base has a ${clash.type} "${clash.id}"`, at: idAt(e) });
          const l = made.get(lower) ?? made.set(lower, []).get(lower)!;
          if (l.some((m) => m.name === label) && e.cond === undefined) out.push({ level: "error", code: "id.duplicate", message: `${label} adds "${e.id}" twice`, at: idAt(e) });
          l.push({ name: label, experiment: x.name, at: idAt(e) });
        }
        const refs: RefUse[] = [];
        const t = schema.types.get(e.type)!;
        for (const f of t.fields) {
          const entry = e.fields.get(f.def.name);
          if (!fresh || e.cond !== undefined) {
            // A change fills in only what it changes; =BLANK() takes a value away.
            if (entry?.value === undefined) {
              if (entry?.formula && !entry.invalid && f.def.required) out.push({ level: "error", code: "field.required", message: `${f.def.name} is required, but ${label} takes it away`, at: entry.cells[0] ?? e.at });
              if (!entry?.formula || entry.invalid) continue;
            } else checkField(project, f.def, entry, entry.cells[0] ?? e.at, pack, e.type, out, refs);
          } else checkField(project, f.def, entry, entry?.cells[0] ?? e.at, pack, e.type, out, refs);
          // Stale (§15.4): changed over a base value that has moved since.
          const cell = entry?.cells[0];
          if (!fresh && cell?.col && (entry!.value !== undefined || entry!.formula)) {
            const basis = basisAt(project, cell.sheet, cell.row, cell.col);
            if (basis !== null && basis !== valueBasis(baseValue(e, f.def.name)))
              out.push({ level: "warning", code: "arm.stale", message: `${f.def.name} of ${e.id} was changed in ${label} over another value than the base has now: check it, then edit it or confirm it still stands`, at: cell });
          }
          if (x.state !== "draft" && !fresh && (entry?.value !== undefined || entry?.formula)) {
            const k = `${e.type}|${e.id}|${f.def.name}`;
            (live.get(k) ?? live.set(k, { what: `${e.type} ${e.id}`, field: f.def.name, changes: [] }).get(k)!).changes.push({ experiment: x.name, archived: x.state === "archived", arm: arm.name, where, at: entry!.cells[0] ?? e.at });
          }
        }
        for (const u of refs) {
          const lower = u.id.toLowerCase();
          if (gone.has(lower)) out.push({ level: "error", code: "ref.removed", message: `${u.field}: ${label} removes "${u.id}"`, at: u.at });
          else if (mine.has(lower)) {
            const target = mine.get(lower)!;
            if (!refAccepts(schema, u.targets, target.type)) out.push({ level: "error", code: "ref.type", message: `${u.field}: "${u.id}" is a ${target.type}, not ${u.targets === "any" ? "an entity" : u.targets.join(" or ")}`, at: u.at });
          } else {
            const i = checkRef(project, h, u, reach);
            if (i) out.push(i);
          }
        }
      }
    }
  for (const [lower, l] of made) {
    // Arms of one experiment may share one: no player gets two of them, and promoting one ends the rest.
    if (new Set(l.map((m) => m.experiment)).size < 2) continue;
    const arms = new Set(l.map((m) => m.name));
    for (const m of l) out.push({ level: "error", code: "id.duplicate", message: `"${lower}" is added by ${[...arms].join(" and ")}: an ID new in an arm is unique across experiments, so promoting either never collides`, at: m.at });
  }
  for (const { what, field, changes: l } of live.values()) {
    for (const c of l) {
      const other = l.find((o) => o.experiment !== c.experiment && intersect(o.where, c.where) !== null);
      if (other)
        out.push({
          level: "error",
          code: "experiment.overlap",
          message: other.archived
            ? `${field} of ${what} is changed by ${other.experiment}, archived to run on for good: no other experiment can change it while it stands. End ${other.experiment} (promote or discard), or leave ${field} out of ${c.experiment}`
            : c.archived
              ? `${field} of ${what} is changed by ${c.experiment}, archived, and by ${other.experiment}: leave ${field} out of ${other.experiment}, or end ${c.experiment}`
              : `${field} of ${what} is changed by two live experiments, ${c.experiment} and ${other.experiment}: a player in both would get either. Change it in one of them only`,
          at: c.at,
        });
    }
  }
  return out;
}

/**
 * Each `ids: auto` type whose active rows are on more sheets than it allows (§5.2): one sheet
 * unless it says `split: sheets` (one pack's) or `split: packs`. An array split up is hard to
 * read and to keep in order, so it's allowed only where a type says so. The issue is on the
 * first row of each sheet past the first (in the first's pack, for `split: sheets`).
 */
function splitArrays(project: Project): Issue[] {
  const out: Issue[] = [];
  let counts: ReturnType<typeof sheetEntityCounts> | undefined;
  for (const [name, t] of project.schema.types) {
    if (t.def.ids !== "auto" || t.def.split === "packs") continue;
    counts ??= sheetEntityCounts(project);
    if (!counts) return out;
    const sheets: { sheet: SheetId; row: RowId }[] = [];
    for (const sheet of project.wb.sheets.keys()) {
      if (!counts.get(sheet)?.[name]) continue;
      const first = heldTypeRows(project, sheet, name)?.find((r) => r.active);
      if (first) sheets.push({ sheet, row: first.row });
    }
    if (sheets.length < 2) continue;
    const wb = project.wb;
    const named = (s: SheetId) => wb.sheet(s).name;
    const home = sheets[0]!;
    for (const s of sheets.slice(1)) {
      if (t.def.split === "sheets") {
        if (wb.sheet(s.sheet).pack === wb.sheet(home.sheet).pack) continue;
        out.push({ level: "error", code: "array.split", message: `${name}'s rows are in packs ${wb.packs.get(wb.sheet(home.sheet).pack)!.name} and ${wb.packs.get(wb.sheet(s.sheet).pack)!.name}: keep them in one pack, or say split: packs`, at: { sheet: s.sheet, row: s.row } });
      } else
        out.push({ level: "error", code: "array.split", message: `${name}'s rows are on sheets ${named(home.sheet)} and ${named(s.sheet)}: keep them on one sheet, or say split: sheets (or packs) if they must be`, at: { sheet: s.sheet, row: s.row } });
    }
  }
  return out;
}

/** Where a location is in the document, as a number to sort by (Infinity for none). */
function positions(project: Project): (at: Location | undefined) => number {
  const order = new Map([...project.wb.sheets.keys()].map((id, i) => [id, i]));
  return (at) => {
    const s = at && project.wb.sheets.get(at.sheet);
    return s ? order.get(at.sheet)! * 2 ** 32 + (s.rows.posOf(at.row) ?? 0) : Infinity;
  };
}

function emptyHeld(schema: ResolvedSchema): Held {
  return {
    schema, recs: new Map(), rowIssues: new Map(), singletonRows: new Map(), byId: new Map(), refsTo: new Map(),
    own: new Set(), idIssues: new Map(), refIssues: new Map(), singletons: new Map(), epochs: new Map(), logs: new Map(),
  };
}

/** Note a row as read now (null: not a live row of a data sheet); its record, if it holds an entity. */
function hold(h: Held, sheet: SheetId, row: RowId, rec: Rec | null, issues: readonly Issue[], singleton: boolean): void {
  h.epochs.set(sheet, ++clock);
  const log = h.logs.get(sheet);
  if (log) {
    if (log.changes.length >= LOG_MAX) h.logs.delete(sheet);
    else log.changes.push({ row, old: h.recs.get(sheet)?.get(row), rec });
  }
  if (rec) {
    let m = h.recs.get(sheet);
    if (!m) h.recs.set(sheet, (m = new Map()));
    m.set(row, rec);
  } else h.recs.get(sheet)?.delete(row);
  if (issues.length) {
    let m = h.rowIssues.get(sheet);
    if (!m) h.rowIssues.set(sheet, (m = new Map()));
    m.set(row, issues);
  } else h.rowIssues.get(sheet)?.delete(row);
  if (singleton) addTo(h.singletonRows, sheet, row);
  else h.singletonRows.get(sheet)?.delete(row);
}

/** A sheet's rows, read into `h`: their records onto `added`. Whether it has singleton rows. */
function readSheet(project: Project, h: Held, sheet: SheetId, added: Rec[]): boolean {
  h.epochs.set(sheet, ++clock);
  h.logs.delete(sheet);
  for (const row of project.wb.sheet(sheet).rows.liveIds()) readRow(project, h, sheet, row, added);
  return (h.singletonRows.get(sheet)?.size ?? 0) > 0;
}

/** A row, newly read into `h` (it holds nothing of it yet): its record onto `added`. */
function readRow(project: Project, h: Held, sheet: SheetId, row: RowId, added: Rec[]): void {
  const v = project.rowView(sheet, row);
  if (!v || (!v.entity && !v.issues.length && !v.singleton)) return;
  const rec = v.entity && recOf(project, v.entity);
  hold(h, sheet, row, rec, v.issues, v.singleton);
  if (rec) added.push(rec);
}

function readSingletons(project: Project, h: Held, sheet: SheetId): void {
  const x = project.sheetSingletons(sheet);
  if (x.singletons.length || x.issues.length) h.singletons.set(sheet, x);
  else h.singletons.delete(sheet);
}

/**
 * Copy what's held, for validation by what changed to work on (a schema's trial: see frozen).
 * What it changes in place is copied: the indexes, and the rows' maps of the sheets whose rows
 * (rather than all of them) it reads again; a sheet read again in full gets new maps anyway.
 */
function* copyHeld(h: Held, changes: ReadChanges): Generator<void, Held, void> {
  const rowSheets = new Set(changes.rows.values());
  const bySheet = function* <V>(m: Map<SheetId, V>, copy: (v: V) => Generator<void, V, void>): Generator<void, Map<SheetId, V>, void> {
    const out = new Map(m);
    for (const s of rowSheets) {
      const v = m.get(s);
      if (v !== undefined) out.set(s, yield* copy(v));
    }
    return out;
  };
  // A slice at a time: on the largest projects there are millions of IDs, about a second to copy.
  const recs = yield* bySheet(h.recs, (m) => copyMap(m));
  const rowIssues = yield* bySheet(h.rowIssues, (m) => copyMap(m));
  const singletonRows = yield* bySheet(h.singletonRows, (s) => copySet(s));
  const byId = yield* copyMap(h.byId, (v) => (Array.isArray(v) ? [...v] : v));
  const refsTo = yield* copyMap(h.refsTo, (v) => (v instanceof Set ? new Set(v) : v));
  const own = yield* copySet(h.own);
  const idIssues = yield* copyMap(h.idIssues);
  const refIssues = yield* copyMap(h.refIssues);
  return { schema: h.schema, recs, rowIssues, singletonRows, byId, refsTo, own, idIssues, refIssues, singletons: new Map(h.singletons), epochs: new Map(h.epochs), logs: new Map() };
}

/** A copy of a map (its values copied with `copy`), validationTuning.copySlice entries between pauses. */
function* copyMap<K, V>(m: ReadonlyMap<K, V>, copy?: (v: V) => V): Generator<void, Map<K, V>, void> {
  if (m.size <= validationTuning.copySlice && !copy) return new Map(m);
  const out = new Map<K, V>();
  let n = 0;
  for (const [k, v] of m) {
    out.set(k, copy ? copy(v) : v);
    if (++n % validationTuning.copySlice === 0) yield;
  }
  return out;
}

/** A copy of a set, as copyMap. */
function* copySet<T>(s: ReadonlySet<T>): Generator<void, Set<T>, void> {
  if (s.size <= validationTuning.copySlice) return new Set(s);
  const out = new Set<T>();
  let n = 0;
  for (const x of s) {
    out.add(x);
    if (++n % validationTuning.copySlice === 0) yield;
  }
  return out;
}

/**
 * Bring what's held up to date with the rows read again since, a slice at a time: in place, or
 * on a copy while it's frozen. Ends with it.
 */
function* updateSteps(project: Project, was: Held, changes: ReadChanges, progress: ValidationProgress): Generator<void, Held, void> {
  if (!changes.sheets.size && !changes.rows.size && !changes.moved.size) return was;
  const h = frozen.has(was) ? yield* copyHeld(was, changes) : was;
  const removed: Rec[] = [];
  const added: Rec[] = [];
  // An entity read again as what others see of it (its ID, type, pack and whether it's active)
  // leaves their checks as they were: a schema change reads every row of a type again, and
  // most of a large project may refer to it.
  const same = new Set<Rec>();
  const before = h.schema;
  h.schema = project.schema;
  const others = new Map<string, boolean>(); // whether others' checks read the type as they did
  const sharesAsBefore = (type: string): boolean => {
    if (before === h.schema) return true;
    let s = others.get(type);
    if (s === undefined) others.set(type, (s = sharingOf(before, type) === sharingOf(h.schema, type)));
    return s;
  };
  const compare = (o: Rec | undefined, e: Rec): void => {
    if (o && o.id === e.id && o.cond === e.cond && o.type === e.type && o.active === e.active && o.pack === e.pack && sameLayers(o.layers, e.layers) && sharesAsBefore(e.type) && !manyRows(o)) same.add(o).add(e);
  };
  // An entity of several rows (§15.3): one's values decide whether another's overrides are stale (§15.4), so all are checked again.
  const manyRows = (o: Rec): boolean => o.id !== null && Array.isArray(h.byId.get(o.id.toLowerCase()));
  const singletonSheets = new Set<SheetId>();
  for (const sheet of changes.sheets) {
    const old = h.recs.get(sheet);
    for (const e of old?.values() ?? []) removed.push(e);
    h.recs.delete(sheet);
    h.rowIssues.delete(sheet);
    h.singletonRows.delete(sheet);
    h.singletons.delete(sheet);
    h.epochs.delete(sheet);
    h.logs.delete(sheet);
    if (project.wb.sheets.get(sheet)?.kind !== "data") continue;
    h.epochs.set(sheet, ++clock);
    // Its rows as they are now: one gone by its turn reads as nothing, and one come since is in the read changes.
    const ids = project.wb.sheet(sheet).rows.liveIds();
    for (let i = 0; i < ids.length; i += READ_SLICE) {
      const end = Math.min(ids.length, i + READ_SLICE);
      const from = added.length;
      for (let j = i; j < end; j++) readRow(project, h, sheet, ids[j]!, added);
      if (old) for (let j = from; j < added.length; j++) compare(old.get(added[j]!.at.row), added[j]!);
      progress.done += end - i;
      if (end < ids.length) yield;
    }
    if (h.singletonRows.get(sheet)?.size) singletonSheets.add(sheet);
  }
  let n = 0;
  for (const [row, sheet] of changes.rows) {
    if (changes.sheets.has(sheet)) continue;
    const old = h.recs.get(sheet)?.get(row);
    const wasSingleton = h.singletonRows.get(sheet)?.has(row) ?? false;
    const v = project.rowView(sheet, row);
    const rec = v?.entity ? recOf(project, v.entity) : null;
    if (old) removed.push(old);
    if (rec) {
      added.push(rec);
      compare(old, rec);
    }
    hold(h, sheet, row, rec, v?.issues ?? NONE, v?.singleton ?? false);
    if (wasSingleton || v?.singleton || h.singletons.has(sheet)) singletonSheets.add(sheet);
    progress.done++;
    if (++n % READ_SLICE === 0) yield;
  }
  for (const [row, sheet] of changes.moved) if (!changes.sheets.has(sheet) && h.singletonRows.get(sheet)?.has(row)) singletonSheets.add(sheet);
  for (const sheet of singletonSheets) readSingletons(project, h, sheet);
  progress.total = progress.done + removed.length + 2 * added.length;
  const dirty = new Set<string>();
  n = 0;
  for (const e of removed) {
    if (e.id !== null) {
      const lower = e.id.toLowerCase();
      const x = h.byId.get(lower);
      if (x === e) h.byId.delete(lower);
      else if (Array.isArray(x)) {
        const i = x.indexOf(e);
        if (i >= 0) x.splice(i, 1);
        if (x.length === 1) h.byId.set(lower, x[0]!);
      }
      if (!same.has(e)) dirty.add(lower);
    }
    for (const u of e.refs) {
      const x = h.refsTo.get(u.lower);
      if (x === e) h.refsTo.delete(u.lower);
      else if (x instanceof Set) {
        x.delete(e);
        if (x.size === 1) h.refsTo.set(u.lower, x.values().next().value!);
      }
    }
    h.own.delete(e);
    h.idIssues.delete(e);
    h.refIssues.delete(e);
    progress.done++;
    if (++n % CHECK_SLICE === 0) yield;
  }
  // Indexed, then their IDs and references checked, and those of the entities sharing or
  // referring to the IDs that changed (checking one twice gives the same), a slice at a time.
  for (let i = 0; i < added.length; i += CHECK_SLICE) {
    index(project, h, added.slice(i, i + CHECK_SLICE), dirty, same);
    progress.done += Math.min(CHECK_SLICE, added.length - i);
    if (i + CHECK_SLICE < added.length) yield;
  }
  // Rows moved: an ID they share with other entities has them in another order now, which
  // decides the first (a reference's target) and the order of the others in its messages.
  let pos: ((at: Location) => number) | undefined;
  const sorted = new Set<string>();
  for (const [row, sheet] of changes.moved) {
    const e = h.recs.get(sheet)?.get(row);
    if (e?.id == null) continue;
    const lower = e.id.toLowerCase();
    const x = h.byId.get(lower);
    if (!Array.isArray(x) || sorted.has(lower)) continue;
    sorted.add(lower);
    pos ??= positions(project);
    const at = new Map(x.map((r) => [r, pos!(r.at)]));
    x.sort((a, b) => at.get(a)! - at.get(b)!);
    dirty.add(lower);
  }
  const reach = new Map<string, boolean>();
  for (let i = 0; i < added.length; i += CHECK_SLICE) {
    const part = added.slice(i, i + CHECK_SLICE);
    checkIds(project, h, part);
    checkRefs(project, h, part, reach);
    progress.done += part.length;
    if (i + CHECK_SLICE < added.length) yield;
  }
  let ids: Rec[] = [];
  let refs: Rec[] = [];
  const check = (): void => {
    checkIds(project, h, ids);
    checkRefs(project, h, refs, reach);
    progress.done += ids.length + refs.length;
    ids = [];
    refs = [];
  };
  // With dimensions, an entity's refs hang on its other rows too (its overrides, §15.3).
  const rows = project.schema.dimensions.length > 0;
  for (const lower of dirty) {
    for (const e of idList(h, lower)) {
      ids.push(e);
      if (rows) refs.push(e);
    }
    const x = h.refsTo.get(lower);
    if (x instanceof Set) for (const e of x) refs.push(e);
    else if (x) refs.push(x);
    if (ids.length + refs.length >= CHECK_SLICE) {
      progress.total += ids.length + refs.length;
      check();
      yield;
    }
  }
  progress.total += ids.length + refs.length;
  check();
  return h;
}

/** Index every entity, all of them in `added`, then check their IDs and references. */
function checkAll(project: Project, h: Held, added: readonly Rec[]): void {
  index(project, h, added, null);
  checkIds(project, h, added);
  checkRefs(project, h, added, new Map());
}

/** Index records newly read: by ID, by the IDs they refer to, and with their own issues. Their IDs onto `dirty`, but for those `quiet`. */
function index(project: Project, h: Held, added: readonly Rec[], dirty: Set<string> | null, quiet?: ReadonlySet<Rec>): void {
  let pos: ((at: Location) => number) | undefined;
  for (const e of added) {
    if (e.id !== null) {
      const lower = e.id.toLowerCase();
      const x = h.byId.get(lower);
      if (x === undefined) h.byId.set(lower, e);
      else {
        // In document order (lists of more than one are IDs used twice: few, and short).
        const list = Array.isArray(x) ? x : [x];
        if (list !== x) h.byId.set(lower, list);
        pos ??= positions(project);
        const p = pos(e.at);
        let i = list.length;
        while (i > 0 && pos(list[i - 1]!.at) > p) i--;
        list.splice(i, 0, e);
      }
      if (!quiet?.has(e)) dirty?.add(lower);
    }
    if (!e.active) continue;
    if (e.own.length) h.own.add(e);
    for (const u of e.refs) {
      const x = h.refsTo.get(u.lower);
      if (x === undefined) h.refsTo.set(u.lower, e);
      else if (x instanceof Set) x.add(e);
      else if (x !== e) h.refsTo.set(u.lower, new Set([x, e]));
    }
  }
}

/** Check these entities' IDs again. */
function checkIds(project: Project, h: Held, recs: Iterable<Rec>): void {
  for (const e of recs) if (e.active) setIssues(h.idIssues, e, idIssues(project, h, e));
}

/** Check these entities' references again (`reach`: which packs reach which, as found). */
function checkRefs(project: Project, h: Held, recs: Iterable<Rec>, reach: Map<string, boolean>): void {
  for (const e of recs) {
    if (!e.active) continue;
    if (!e.refs.length) {
      h.refIssues.delete(e);
      continue;
    }
    const out: Issue[] = [];
    for (const u of e.refs) {
      const i = checkRef(project, h, u, reach, e);
      if (i) out.push(i);
    }
    setIssues(h.refIssues, e, out);
  }
}

function setIssues(m: Map<Rec, Issue[]>, e: Rec, issues: Issue[]): void {
  if (issues.length) m.set(e, issues);
  else m.delete(e);
}

const patterns = new WeakMap<object, Map<string, { re: RegExp; says: string } | null>>();

const compiled = new Map<string, { re: RegExp; says: string } | null>();
/** A pattern, compiled once; null for one that isn't valid (an issue of the schema's, which checks nothing). */
function patternOf(text: string): { re: RegExp; says: string } | null {
  let p = compiled.get(text);
  if (p === undefined) {
    try {
      p = readPattern(text);
    } catch {
      p = null;
    }
    if (compiled.size > 1000) compiled.clear();
    compiled.set(text, p);
  }
  return p;
}

/** The pattern a type's IDs must match (its own `idPattern`, else the project's), compiled once per schema; null for none (or one the schema check refuses). */
function idPatternOf(project: Project, type: string): { re: RegExp; says: string } | null {
  const schema = project.schema;
  let m = patterns.get(schema);
  if (!m) patterns.set(schema, (m = new Map()));
  let p = m.get(type);
  if (p === undefined) {
    const def = schema.types.get(type)?.def;
    const text = def ? idPatternFor(schema.schema, def) : undefined;
    p = text === undefined ? null : patternOf(text);
    m.set(type, p);
  }
  return p;
}

/** An active entity's issues about its ID: missing, breaking the ID rule, used twice, or worked out from where it is. */
function idIssues(project: Project, h: Held, e: Rec): Issue[] {
  const out: Issue[] = [];
  const at = () => ({ ...e.at, ...(colB(project, e.at) ?? {}) });
  if (e.id === null) {
    const read = h.rowIssues.get(e.at.sheet)?.get(e.at.row) ?? NONE;
    if (!read.some((i) => i.code.startsWith("id."))) out.push({ level: "error", code: "id.missing", message: `This ${e.type} has no ID`, at: at() });
    return out;
  }
  // Every ID follows one rule (§5.2), so `@` can only ever start a condition (§15.3); a type may ask for more.
  if (!isValidId(e.id))
    out.push({ level: "error", code: "id.invalid", message: `"${e.id}" isn't a valid ID: ${e.id.trim() !== e.id ? "take the spaces off its ends" : "an ID has no @"}`, at: at() });
  else {
    const p = idPatternOf(project, e.type);
    if (p && !p.re.test(e.id))
      out.push({ level: "error", code: "id.invalid", message: `"${e.id}" isn't a valid ${e.type} ID: ${e.type} IDs must ${p.says}${/^\d+$/.test(e.id) ? ` (say ${e.type.toLowerCase()}_${e.id})` : ""}`, at: at() });
  }
  const list = idList(h, e.id.toLowerCase());
  const same = list.length === 1 ? list : list.filter((x) => x.active);
  // An entity's rows (§15.3) are one each for where they hold, and of one type. Other types may
  // share its ID, unless one of them, or a trait of both, says IDs are unique more widely (§5.2).
  const why = new Set<string>();
  const clash = same.filter((x) => {
    if (x === e) return false;
    if (x.type === e.type) return x.id !== e.id || sameRowCondition(project.schema, x.cond, e.cond);
    const w = idClash(project.schema, e.type, x.type);
    if (w) why.add(w);
    return w !== null;
  });
  if (clash.length) {
    const others = clash.map((x) => `${x.type} on ${project.wb.sheet(x.at.sheet).name}`);
    if (!clash.every((x) => x.id === e.id)) why.add("IDs are unique regardless of case");
    const named = e.cond === undefined ? e.id : `${e.id}@${e.cond}`;
    out.push({ level: "error", code: "id.duplicate", message: `ID "${named}" is also used by ${others.join(", ")}${why.size ? ` (${[...why].join("; ")})` : ""}`, at: at() });
  }
  if (e.active && e.layers && same.length > 1) out.push(...rowClashes(project, e, same, at));
  if (e.active && e.cond !== undefined) out.push(...staleLayers(project, e, same));
  if (e.positional) out.push({ level: "warning", code: "id.positional", message: "This ID uses ROW() or COLUMN(): moving the row renames the entity", at: at() });
  return out;
}

/**
 * An entity's row with a condition (§15.3): its overrides made over another value than the
 * one each replaces now (§15.4). The main row's are its own: what its other values and columns
 * replace. An override row's: what the entity's other rows give where it holds.
 */
function staleLayers(project: Project, e: Rec, same: readonly Rec[]): Issue[] {
  const rows = same.filter((x) => x.type === e.type && x.id === e.id && x.active);
  const read = (r: Rec) => project.rowView(r.at.sheet, r.at.row)?.entity ?? null;
  const main = mainRow(project.schema, rows);
  const me = read(e);
  if (!main || !me) return NONE as Issue[];
  const out: Issue[] = [];
  if (main === e) {
    const all = rowOverrides(project, me.at.sheet, me.at.row, me.type);
    for (const o of all)
      if (isStaleOverride(all, me.fields.get(o.field.name)?.value, o)) out.push({ level: "warning", code: "override.stale", message: staleMessage(all, o), at: { ...me.at, col: o.col } });
    return out;
  }
  const m = read(main);
  if (!m) return out;
  const layers = rows.filter((x) => x !== main).map(read).filter((x): x is Entity => x !== null);
  const all = entityOverrides(project, m, layers);
  for (const o of all)
    if (o.at?.row === e.at.row && o.at.sheet === e.at.sheet && isStaleOverride(all, m.fields.get(o.field.name)?.value, o))
      out.push({ level: "warning", code: "override.stale", message: staleMessage(all, o), at: o.at });
  return out;
}

/**
 * Where an entity's row makes an override another of its rows makes too (§15.3): the same
 * field, for the same place, or for places that overlap with neither inside the other and no
 * override for where both hold.
 */
function rowClashes(project: Project, e: Rec, rows: readonly Rec[], at: () => Location): Issue[] {
  const schema = project.schema;
  const parse = (t: string): Condition | null => {
    const r = rowCondition(schema, t);
    return "condition" in r ? r.condition : null;
  };
  const all: { r: Rec; field: string; text: string; c: Condition }[] = [];
  for (const r of rows)
    if (r.active && r.type === e.type && r.layers)
      for (const [field, text] of r.layers) {
        const c = parse(text);
        if (c) all.push({ r, field, text, c });
      }
  const out: Issue[] = [];
  const told = new Set<string>();
  // By its ID, not by its place: rows coming and going above don't have it checked again.
  const where = (r: Rec) => `${r.cond === undefined ? r.id : `${r.id}@${r.cond}`} (${project.wb.sheet(r.at.sheet).name})`;
  for (const a of all) {
    if (a.r !== e) continue;
    for (const b of all) {
      if (b.r === e || b.field !== a.field || sameRowCondition(schema, b.r.cond, e.cond)) continue; // a duplicate row is reported as one
      if (sameCondition(a.c, b.c)) {
        if (told.has(`=${a.field}|${a.text}`)) continue;
        told.add(`=${a.field}|${a.text}`);
        out.push({ level: "error", code: "override.twice", message: `${a.field}@${a.text} is also set on ${where(b.r)}: keep one`, at: at() });
        continue;
      }
      if (contains(a.c, b.c) || contains(b.c, a.c)) continue;
      const both = intersect(a.c, b.c);
      if (!both || all.some((x) => x.field === a.field && sameCondition(x.c, both))) continue;
      const k = `${a.field}|${formatCondition(schema, both)}`;
      if (told.has(k)) continue;
      told.add(k);
      out.push({
        level: "error",
        code: "override.overlap",
        message: `${a.field}@${a.text} here and ${a.field}@${b.text} on ${where(b.r)} both hold for ${formatCondition(schema, both)}: add ${a.field}@${formatCondition(schema, both)} to say which value it has there`,
        at: at(),
      });
    }
  }
  return out;
}

/** A reference's issue, if it has one: its entity missing, commented out, of another type, or out of reach. */
function checkRef(project: Project, h: Held, u: RefUse, canReach: Map<string, boolean>, owner?: Rec): Issue | null {
  if (u.id.includes("@")) return { level: "error", code: "ref.condition", message: `${u.field}: refer to an entity by its plain ID, ${u.id.slice(0, u.id.indexOf("@"))}, not one of its override rows`, at: u.at };
  const list = idList(h, u.lower);
  let exact = list.length === 1 ? (list[0]!.id === u.id ? list : []) : list.filter((x) => x.id === u.id);
  // Types may share an ID (§5.2): the ref means the one of a type it may point at, if any is.
  if (exact.length > 1 && new Set(exact.map((x) => x.type)).size > 1) {
    const ok = exact.filter((x) => refAccepts(project.schema, u.targets, x.type));
    const kinds = [...new Set(ok.map((x) => x.type))].sort();
    if (kinds.length > 1)
      return { level: "error", code: "ref.ambiguous", message: `${u.field}: "${u.id}" is the ID of a ${kinds.join(" and a ")}, and the field may refer to either: narrow the ref's type, or give one of them another ID`, at: u.at };
    if (ok.length) exact = ok;
  }
  const target = exact.length > 1 ? mainRow(project.schema, exact) : exact[0];
  if (!target) {
    const near = list[0];
    return { level: "error", code: "ref.missing", message: `${u.field}: no entity "${u.id}"${near ? ` (IDs are case-sensitive: did you mean "${near.id}"?)` : ""}`, at: u.at };
  }
  if (!target.active) return { level: "error", code: "ref.inactive", message: `${u.field}: "${u.id}" is commented out`, at: u.at };
  if (project.schema.types.get(target.type)?.def.ids === "auto")
    return { level: "error", code: "ref.auto", message: `${u.field}: "${u.id}" is a ${target.type}, whose IDs are automatic: nothing can refer to it`, at: u.at };
  if (!refAccepts(project.schema, u.targets, target.type)) {
    const want = u.targets === "any" ? "an entity" : u.targets.join(" or ");
    return { level: "error", code: "ref.type", message: `${u.field}: "${u.id}" is a ${target.type}, not ${want}`, at: u.at };
  }
  let ok = u.from === target.pack;
  if (!ok) {
    const rk = `${u.from}|${target.pack}|${u.reach ?? ""}`;
    const known = canReach.get(rk);
    if (known === undefined) canReach.set(rk, (ok = reachable(project, u.from, target.pack, u.reach)));
    else ok = known;
  }
  if (!ok)
    return {
      level: "error",
      code: "ref.reach",
      message: `${u.field}: "${u.id}" is in pack ${target.pack}, which ${u.from} can't reach. Refs may point at their own pack or its ancestors${u.reach ? " and descendants" : ""}`,
      at: u.at,
    };
  // Where it exists (§15.3): wherever the ref holds this value. Most have a plain row: everywhere.
  if (!project.schema.dimensions.length || (exact.length === 1 && target.cond === undefined)) return null;
  return checkRefWhere(project, h, u, exact.filter((r) => r.active && r.type === target.type), owner);
}

/**
 * A ref's target exists wherever the ref holds its value (§15.3): where its row's (or
 * column's) condition holds, but for where the referrer's own more specific overrides of
 * the field give it another.
 */
function checkRefWhere(project: Project, h: Held, u: RefUse, rows: readonly Rec[], owner: Rec | undefined): Issue | null {
  const schema = project.schema;
  if (rows.some((r) => r.cond === undefined)) return null;
  const exists: Condition[] = [];
  for (const r of rows) {
    const c = rowCondition(schema, r.cond!);
    if ("condition" in c) exists.push(c.condition);
    else return null; // id.condition says so
  }
  let region = EVERYWHERE;
  if (u.where !== undefined) {
    const c = rowCondition(schema, u.where);
    if (!("condition" in c)) return null;
    region = c.condition;
  }
  const by = [...exists];
  const field = /^[^@.[]+/.exec(u.field)?.[0];
  if (owner?.id != null && field)
    for (const o of idList(h, owner.id.toLowerCase()))
      if (o.active && o.type === owner.type)
        for (const [f, text] of o.layers ?? NONE)
          if (f === field) {
            const c = rowCondition(schema, text);
            if ("condition" in c && contains(region, c.condition) && !contains(c.condition, region)) by.push(c.condition);
          }
  const gap = uncovered(schema, region, by);
  if (!gap) return null;
  const fmt = (c: Condition) => formatCondition(schema, c) || "everywhere";
  return {
    level: "error",
    code: "ref.where",
    message: `${u.field}: "${u.id}" exists only for ${exists.filter((c, i) => !exists.some((o, j) => j !== i && contains(o, c) && (!contains(c, o) || j < i))).map(fmt).join(" or ")}, so it's missing for ${fmt(gap)}: override ${field ?? u.field} there, or make ${u.id} exist there too`,
    at: u.at,
  };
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
/**
 * Saved checks are of this validation: bump it when what a row's record holds, or how it's
 * checked, changes, and checks saved before are made again rather than trusted.
 */
export const CHECKS_VERSION = 13; // 2: translations are checked (§15.5); 3: IDs must be identifiers (§5.2); 5: clashing overrides mark both cells; 6: override rows (§15.3); 7: refs by where they hold; 8: IDs relaxed, idPattern; 9: lists of text translated; 10: ids: auto; 11: IDs unique within a type (idScope); 12: overrides only for deprecated values warned of; 13: stale overrides (§15.4)

/**
 * For the grid's "new in ≥1.4" mark (§15.3): a sheet's rows that are the main row of an entity
 * with no plain row, to where it exists; null for the rest. From what validation holds; null
 * with no dimensions, or while a long validation is due.
 */
export function heldNewIn(project: Project, sheet: SheetId): ((row: RowId) => string[] | null) | null {
  if (!project.schema.dimensions.length || longValidationDue(project)) return null;
  const h = current(project);
  const recs = h.recs.get(sheet);
  return (row) => {
    const e = recs?.get(row);
    if (e?.cond === undefined || !e.active || e.id === null) return null;
    const rows = idList(h, e.id.toLowerCase()).filter((r) => r.active && r.type === e.type);
    return mainRow(project.schema, rows) === e ? rowsWhere(project.schema, rows) : null;
  };
}

/**
 * Where the entities with an ID are, ignoring case, in document order, from what validation
 * holds: an ID looked up without reading every row. Null while a long validation is due.
 */
export function heldWithId(project: Project, id: string): readonly Location[] | null {
  if (longValidationDue(project)) return null;
  return idList(current(project), id.toLowerCase()).map((r) => r.at);
}

/**
 * The rows that may hold an ID's definitions and references, from what validation holds
 * (DESIGN §12.4 step 5: found without reading every row): the entities with the ID, the active
 * entities referring to it, every commented-out entity (validation doesn't follow their
 * references; they're few), and the sheets with singleton rows. Null while a long validation is
 * due.
 */
export function idCandidates(project: Project, id: string): { defining: Location[]; referring: Location[]; singletonSheets: SheetId[] } | null {
  if (longValidationDue(project)) return null;
  const h = current(project);
  const lower = id.toLowerCase();
  const defining = idList(h, lower).map((r) => r.at);
  const users = h.refsTo.get(lower);
  const referring = users === undefined ? [] : users instanceof Set ? [...users].map((r) => r.at) : [users.at];
  for (const recs of h.recs.values()) for (const r of recs.values()) if (!r.active) referring.push(r.at);
  const singletonSheets = [...h.singletonRows].filter(([, rows]) => rows.size > 0).map(([s]) => s);
  return { defining, referring, singletonSheets };
}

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

/**
 * A sheet's entities of each type, commented-out ones too, rows down, as validation holds
 * them (DESIGN §12.4 step 5: the type view and the entity page without reading every row).
 * Kept until what validation holds of the sheet, or its rows' order, changes. Null while a
 * long validation is due.
 */
export function heldTypeRows(project: Project, sheet: SheetId, type: string): readonly HeldRow[] | null {
  if (longValidationDue(project)) return null;
  const h = current(project);
  const recs = h.recs.get(sheet);
  if (!recs) return NONE;
  let epoch = h.epochs.get(sheet);
  if (epoch === undefined) h.epochs.set(sheet, (epoch = ++clock));
  const rows = project.wb.sheet(sheet).rows;
  const order = rows.liveIds();
  let bySheet = typeRows.get(h);
  if (!bySheet) typeRows.set(h, (bySheet = new Map()));
  let had = bySheet.get(sheet);
  if (had?.epoch !== epoch || had.order !== order) {
    const types = new Map<string, HeldRow[]>();
    for (const r of recs.values()) {
      const pos = rows.posOf(r.at.row);
      if (pos === null) continue;
      let list = types.get(r.type);
      if (!list) types.set(r.type, (list = []));
      list.push(r.cond === undefined ? { row: r.at.row, pos: pos - 1, id: r.id, active: r.active } : { row: r.at.row, pos: pos - 1, id: r.id, active: r.active, cond: r.cond });
    }
    for (const list of types.values()) list.sort((a, b) => a.pos - b.pos);
    bySheet.set(sheet, (had = { epoch, order, types }));
  }
  return had.types.get(type) ?? NONE;
}
const typeRows = new WeakMap<Held, Map<SheetId, { epoch: number; order: readonly string[]; types: Map<string, HeldRow[]> }>>();

/**
 * A sheet's entities as validation holds them, rows down from the top, read as they're taken: a
 * reader wanting the first few stops there, rather than every row read (or sorted). Null while
 * a long validation is due.
 */
export function heldDown(project: Project, sheet: SheetId): Iterable<HeldEntity> | null {
  if (longValidationDue(project)) return null;
  const recs = current(project).recs.get(sheet);
  if (!recs) return [];
  const order = project.wb.sheet(sheet).rows.liveIds();
  return (function* () {
    for (const row of order) {
      const r = recs.get(row);
      if (r) yield r;
    }
  })();
}

/** The entities with an ID, case ignored, in document order, as validation holds them; null while a long validation is due. */
export function heldAnyCase(project: Project, id: string): readonly HeldEntity[] | null {
  if (longValidationDue(project)) return null;
  return idList(current(project), id.toLowerCase());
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

/**
 * Whether a held row stands for its entity, where each is listed once: any but an override row
 * that isn't its entity's main row (§15.3). An entity with no plain row has an override row for one.
 */
export function heldMain(project: Project, e: HeldEntity): boolean {
  if (e.cond === undefined || e.id === null) return true;
  return mainRow(project.schema, (heldAnyCase(project, e.id) ?? []).filter((r) => r.type === e.type && r.id === e.id)) === e;
}

/** A sheet's log of changed entities, made if it has none, so a reader can follow it from now. */
function logOf(h: Held, sheet: SheetId): RecLog {
  let log = h.logs.get(sheet);
  if (!log) h.logs.set(sheet, (log = { changes: [] }));
  return log;
}

/**
 * Every sheet's entities as validation holds them, with their IDs in lower case, for search
 * by name. A sheet's are kept, and followed as its rows change: those changed since are
 * skipped in what's kept and given again apart, as they are now, until there are many (then
 * the sheet's are made again). So a search reads no rows and lowers no IDs but those changed.
 * Null while a long validation is due.
 */
export function heldNames(project: Project): readonly HeldNames[] | null {
  if (longValidationDue(project)) return null;
  const h = current(project);
  let bySheet = names.get(project);
  if (!bySheet) names.set(project, (bySheet = new Map()));
  const out: HeldNames[] = [];
  for (const [sheet, recs] of h.recs) {
    const log = logOf(h, sheet);
    let had = bySheet.get(sheet);
    if (had && had.log === log && had.len !== log.changes.length) {
      for (let i = had.len; i < log.changes.length; i++) had.changed.add(log.changes[i]!.row);
      had.len = log.changes.length;
      if (had.changed.size > Math.max(NAMES_REDO_MIN, had.base.recs.length / 8)) had = undefined;
      else {
        const now: Rec[] = [];
        for (const row of had.changed) {
          const r = recs.get(row);
          if (r) now.push(r);
        }
        had.extra = namesOf(now);
      }
    }
    if (!had || had.log !== log) bySheet.set(sheet, (had = { log, len: log.changes.length, base: namesOf([...recs.values()]), changed: new Set(), extra: null }));
    out.push(had.changed.size ? { ...had.base, skip: had.changed } : had.base);
    if (had.extra?.recs.length) out.push(had.extra);
  }
  if (bySheet.size > h.recs.size) for (const sheet of bySheet.keys()) if (!h.recs.has(sheet)) bySheet.delete(sheet);
  return out;
}
/** Changed rows past which a sheet's names are made again rather than followed (or an eighth of its entities, if more). */
const NAMES_REDO_MIN = 4096;
function namesOf(list: readonly Rec[]): HeldNames {
  const starts = new Int32Array(list.length);
  const parts: string[] = [];
  let at = 0;
  for (let i = 0; i < list.length; i++) {
    const low = list[i]!.id?.toLowerCase() ?? "";
    starts[i] = at;
    parts.push(low);
    at += low.length + 1;
  }
  return { recs: list, text: parts.join("\n"), starts };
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
const names = new WeakMap<Project, Map<SheetId, { log: RecLog; len: number; base: HeldNames; changed: Set<RowId>; extra: HeldNames | null }>>();

/**
 * Entities of each type, commented-out ones too, as validation holds them (DESIGN §12.4 step
 * 5: the outline after every edit, so not by reading every row); null while a long validation
 * is due. A sheet's counts are kept, and followed as its rows change.
 */
export function entityCounts(project: Project): Record<string, number> | null {
  const bySheet = sheetEntityCounts(project);
  if (!bySheet) return null;
  const out: Record<string, number> = {};
  for (const types of bySheet.values()) for (const t in types) out[t] = (out[t] ?? 0) + types[t]!;
  return out;
}

/** How many entities of each type each sheet has, as validation holds them, followed as rows change (entityCounts). Null while a long validation is due. */
export function sheetEntityCounts(project: Project): ReadonlyMap<SheetId, Readonly<Record<string, number>>> | null {
  const held = countsOf(project);
  return held && new Map([...held].map(([sheet, c]) => [sheet, c.types]));
}
/** The same, with override rows (§15.3) counted too: which types each sheet has rows of at all. */
export function sheetRowCounts(project: Project): ReadonlyMap<SheetId, Readonly<Record<string, number>>> | null {
  const held = countsOf(project);
  return held && new Map([...held].map(([sheet, c]) => [sheet, c.rows]));
}
interface Counts {
  log: RecLog;
  len: number;
  types: Record<string, number>;
  rows: Record<string, number>;
}
function countsOf(project: Project): Map<SheetId, Counts> | null {
  if (longValidationDue(project)) return null;
  const h = current(project);
  let bySheet = typeCounts.get(h);
  if (!bySheet) typeCounts.set(h, (bySheet = new Map()));
  const add = (m: Record<string, number>, type: string, by: number) => {
    if ((m[type] = (m[type] ?? 0) + by) === 0) delete m[type];
  };
  const count = (c: Counts, r: { type: string; cond?: string }, by: number) => {
    add(c.rows, r.type, by);
    if (r.cond === undefined) add(c.types, r.type, by);
  };
  for (const [sheet, recs] of h.recs) {
    const log = logOf(h, sheet);
    let had = bySheet.get(sheet);
    if (had?.log === log) {
      for (let i = had.len; i < log.changes.length; i++) {
        const c = log.changes[i]!;
        if (c.old) count(had, c.old, -1);
        if (c.rec) count(had, c.rec, 1);
      }
      had.len = log.changes.length;
    } else {
      bySheet.set(sheet, (had = { log, len: log.changes.length, types: {}, rows: {} }));
      for (const r of recs.values()) count(had, r, 1);
    }
  }
  for (const sheet of bySheet.keys()) if (!h.recs.has(sheet)) bySheet.delete(sheet);
  return bySheet;
}
const typeCounts = new WeakMap<Held, Map<SheetId, Counts>>();

/** A number for a sheet's checks as saved: the same number means the same savedChecks. Brings validation up to date first. */
export function checksEpoch(project: Project, sheet: SheetId): number {
  const h = current(project);
  let e = h.epochs.get(sheet);
  if (e === undefined) h.epochs.set(sheet, (e = ++clock));
  return e;
}

/** A sheet's checks, to save with a snapshot of the same document (see SavedChecks). */
export function savedChecks(project: Project, sheet: SheetId): SavedChecks {
  const h = current(project);
  const out: SavedChecks = [];
  const issue = (i: Issue): SavedIssue => {
    const x: SavedIssue = [i.level === "warning" ? 1 : 0, i.code, i.message, i.at?.row ?? null, i.at?.col ?? null];
    if (i.also?.length) x.push(i.also);
    return x;
  };
  const rows = new Set<RowId>([...(h.recs.get(sheet)?.keys() ?? []), ...(h.rowIssues.get(sheet)?.keys() ?? []), ...(h.singletonRows.get(sheet) ?? [])]);
  for (const row of rows) {
    const e = h.recs.get(sheet)?.get(row);
    const read = h.rowIssues.get(sheet)?.get(row) ?? NONE;
    const flags = (e ? 1 : 0) | (e?.active ? 2 : 0) | (e?.positional ? 4 : 0) | (h.singletonRows.get(sheet)?.has(row) ? 8 : 0);
    const line: SavedCheckRow = [
      row, e?.type ?? "", e?.id == null ? null : e.cond === undefined ? e.id : `${e.id}@${e.cond}`, flags,
      e?.refs.length ? e.refs.map((u): SavedRef => (u.where !== undefined ? [u.id, u.field, u.at.col ?? null, u.targets, u.reach ?? 0, u.where] : u.reach ? [u.id, u.field, u.at.col ?? null, u.targets, u.reach] : [u.id, u.field, u.at.col ?? null, u.targets])) : 0,
      e?.own.length ? e.own.map(issue) : 0,
      read.length ? read.map(issue) : 0,
    ];
    if (e?.layers) line.push([...e.layers]);
    out.push(line);
  }
  return out;
}

/**
 * Take what validation keeps from checks savedChecks gave for this same document (with
 * CHECKS_VERSION), just after the project is built from it: rows aren't read for them. A data
 * sheet with none saved is read; IDs and references are checked again from the records.
 */
export function restoreChecks(project: Project, saved: (sheet: SheetId) => SavedChecks | undefined): void {
  project.takeReadChanges(); // everything, as just built: what's saved stands for it
  const h = emptyHeld(project.schema);
  const added: Rec[] = [];
  const targets = new Map<string, string[] | "any">(); // one array for each set of targets
  for (const s of project.wb.sheets.values()) {
    if (s.kind !== "data") continue;
    const rows = saved(s.id);
    if (!rows) {
      if (readSheet(project, h, s.id, added)) readSingletons(project, h, s.id);
      continue;
    }
    const sheet = s.id;
    const issue = ([w, code, message, row, col, also]: SavedIssue): Issue => ({
      level: w ? "warning" : "error",
      code,
      message,
      ...(row === null ? {} : { at: col === null ? { sheet, row } : { sheet, row, col } }),
      ...(also ? { also } : {}),
    });
    for (const [row, type, written, flags, refs, own, read, layers] of rows) {
      let rec: Rec | null = null;
      if (flags & 1) {
        const at: Location = { sheet, row };
        const cut = written === null ? -1 : written.indexOf("@");
        const id = cut < 0 ? written : written!.slice(0, cut);
        rec = {
          at, type, id, active: (flags & 2) !== 0, pack: s.pack, positional: (flags & 4) !== 0,
          own: own ? own.map(issue) : NONE,
          refs: refs
            ? refs.map(([rid, field, col, t, reach, where]): RefUse => {
                const k = JSON.stringify(t);
                let ts = targets.get(k);
                if (!ts) targets.set(k, (ts = t));
                return { id: rid, lower: rid.toLowerCase(), targets: ts, ...(reach ? { reach } : {}), from: s.pack, field, at: col === null ? at : { sheet, row, col }, ...(where !== undefined ? { where } : {}) };
              })
            : NONE,
        };
        if (cut >= 0) rec.cond = written!.slice(cut + 1);
        if (layers) rec.layers = layers;
        added.push(rec);
      }
      hold(h, sheet, row, rec, read ? read.map(issue) : NONE, (flags & 8) !== 0);
    }
    if (h.singletonRows.get(sheet)?.size) readSingletons(project, h, sheet);
  }
  checkAll(project, h, added);
  held.set(project, h);
  jobs.delete(project); // what's restored stands for it
}

/** Singletons: one active entry per field, in the singleton's pack, required fields present; their references onto `refs`. */
function checkSingletons(project: Project, all: readonly SingletonEntry[], issues: Issue[], refs: RefUse[]): void {
  const byField = new Map<string, SingletonEntry[]>();
  for (const s of all) {
    if (!s.active) continue;
    const k = `${s.type}.${s.path.join(".")}`;
    byField.set(k, [...(byField.get(k) ?? []), s]);
  }
  for (const [k, entries] of byField)
    if (entries.length > 1)
      for (const s of entries) issues.push({ level: "error", code: "singleton.duplicate", message: `${k} has ${entries.length} active entries; keep one, or comment the others out`, at: colA(project, s.at) });
  for (const [name, t] of project.schema.types) {
    if (!t.def.singleton) continue;
    const pack = t.def.pack ?? project.wb.root;
    const mine = all.filter((s) => s.active && s.type === name);
    for (const s of mine) {
      const sheetPack = project.wb.sheet(s.at.sheet).pack;
      if (sheetPack !== pack)
        issues.push({ level: "error", code: "singleton.pack", message: `${name} lives in pack ${pack}; this entry is on a sheet in ${sheetPack}`, at: colA(project, s.at) });
      if ((byField.get(`${name}.${s.path.join(".")}`)?.length ?? 0) > 1) continue;
      const entry: FieldEntry = { field: s.field, cells: [], formula: s.formula };
      if (s.value !== undefined) entry.value = s.value;
      if (s.invalid) entry.invalid = true;
      checkField(project, s.field, entry, { ...s.at, ...(colB(project, s.at) ?? {}) }, pack, name, issues, refs, s.path.join("."));
    }
    // Required top-level fields with no entry at all (sub-fields of split structs count as an entry).
    for (const f of t.fields)
      if (f.def.required && !mine.some((s) => s.path[0] === f.def.name))
        issues.push({ level: "error", code: "field.required", message: `${name}.${f.def.name} is required, but has no entry` });
  }
}

/** Own pack or an ancestor; descendants too when the field allows it. */
function reachable(project: Project, from: PackId, to: PackId, reach?: "descendants"): boolean {
  if (project.wb.canReach(from, to)) return true;
  return reach === "descendants" && project.wb.canReach(to, from);
}

/**
 * An entity's translations (§15.5): each checked as its field's text would be, bar presence (a
 * blank translation is none: the fallback shows), and a warning where it was made from other
 * text than the base's now (§15.4).
 */
function checkTranslations(project: Project, e: Entity, issues: Issue[], refs: RefUse[]): void {
  if (!project.schema.locale) return;
  for (const tr of rowTranslations(project, e.at.sheet, e.at.row, e.type)) {
    const at: Location = { sheet: e.at.sheet, row: e.at.row, col: tr.col };
    const label = `${tr.field.name}@${tr.locale}`;
    if (tr.error !== undefined) {
      issues.push({ level: "error", code: "field.parse", message: `${label}: ${tr.error}`, at });
      continue;
    }
    if (tr.text === null) continue;
    const value = translationValue(tr.field, tr.text);
    if (value === undefined) {
      issues.push({ level: "error", code: "field.parse", message: `${label}: ${tr.field.name} is a list of text, so its translation is too, such as ["a", "b"]`, at });
      continue;
    }
    checkValue(project, tr.field, tr.field.type, value, label, at, e.pack, issues, refs);
    if (isStale(tr, e.fields.get(tr.field.name)?.value))
      issues.push({ level: "warning", code: "translation.stale", message: `${label} was translated from other text than ${tr.field.name} has now: check it, then edit or confirm it`, at });
  }
}

/**
 * An entity's overrides (§15.2): each checked as its field's value would be; one taking away a
 * required field's value is an error; and two that overlap, neither inside the other, with no
 * override for where both hold, are an error until one is added (Q17).
 */
function checkOverrides(project: Project, e: Entity, issues: Issue[], refs: RefUse[]): readonly Override[] {
  if (!project.schema.dimensions.length) return NONE;
  const all = rowOverrides(project, e.at.sheet, e.at.row, e.type);
  if (!all.length) return all;
  const byField = new Map<FieldDef, Override[]>();
  for (const o of all) {
    const at: Location = { sheet: e.at.sheet, row: e.at.row, col: o.col };
    const label = `${o.field.name}@${o.text}`;
    (byField.get(o.field) ?? byField.set(o.field, []).get(o.field)!).push(o);
    const dep = onlyDeprecated(project.schema, o.condition);
    if (dep) issues.push({ level: "warning", code: "variant.deprecated", message: `${label} holds only for ${dep}, which ${dep.includes(" and ") || dep.includes(",") ? "are" : "is"} deprecated: it goes when that's retired`, at });
    if (o.error !== undefined) issues.push({ level: "error", code: "field.parse", message: `${label}: ${o.error}`, at });
    else if (o.clears) {
      if (o.field.required) issues.push({ level: "error", code: "field.required", message: `${o.field.name} is required, but ${label} takes it away`, at });
    } else {
      const from = refs.length;
      checkValue(project, o.field, o.field.type, o.value!, label, at, e.pack, issues, refs);
      if (refs.length > from) {
        // Where it holds: the column's condition, on this row's.
        const row = e.cond === undefined ? null : rowCondition(project.schema, e.cond);
        const both = row && "condition" in row ? intersect(row.condition, o.condition) : o.condition;
        const where = both ? formatCondition(project.schema, both) : o.text;
        for (let i = from; i < refs.length; i++) refs[i] = { ...refs[i]!, where };
      }
    }
  }
  // Stale (§15.4): set over another value than the one it replaces now. An override row's are its entity's to check (idIssues).
  if (e.cond === undefined)
    for (const o of all) {
      if (isStaleOverride(all, e.fields.get(o.field.name)?.value, o))
        issues.push({ level: "warning", code: "override.stale", message: staleMessage(all, o), at: { sheet: e.at.sheet, row: e.at.row, col: o.col } });
    }
  for (const [def, list] of byField)
    for (const { a, b, both } of unsettled(list))
      issues.push({
        level: "error",
        code: "override.overlap",
        message: `${def.name}@${a.text} and ${def.name}@${b.text} both hold for ${formatCondition(project.schema, both)}: add ${def.name}@${formatCondition(project.schema, both)} to say which value it has there`,
        at: { sheet: e.at.sheet, row: e.at.row, col: b.col },
        also: [a.col],
      });
  return all;
}

function checkField(
  project: Project,
  def: FieldDef,
  entry: FieldEntry | undefined,
  at: Location,
  pack: PackId,
  owner: string,
  issues: Issue[],
  refs: RefUse[],
  label = def.name,
): void {
  if (entry?.invalid) return; // the parse error is already reported
  if (entry?.value === undefined) {
    if (def.required)
      issues.push({
        level: "error",
        code: "field.required",
        message: entry ? `${label} is required` : `${label} is required, but this sheet's ${owner} layout has no column for it`,
        at,
      });
    return;
  }
  checkValue(project, def, def.type, entry.value, label, at, pack, issues, refs);
}

function checkValue(
  project: Project,
  def: FieldDef,
  type: FieldType,
  v: FieldValue,
  label: string,
  at: Location,
  pack: PackId,
  issues: Issue[],
  refs: RefUse[],
): void {
  const bad = (message: string) => issues.push({ level: "error", code: "field.constraint", message: `${label}: ${message}`, at });
  switch (type.kind) {
    case "string": {
      const s = v as string;
      if (def.nonEmpty && s.trim() === "") bad("must not be empty");
      if (def.minLength !== undefined && [...s].length < def.minLength) bad(`must be at least ${def.minLength} characters`);
      if (def.maxLength !== undefined && [...s].length > def.maxLength) bad(`must be at most ${def.maxLength} characters`);
      if (def.pattern !== undefined) {
        const p = patternOf(def.pattern);
        if (p && !p.re.test(s)) bad(`must ${p.says}`);
      }
      return;
    }
    case "int":
    case "float": {
      const n = v as number;
      if (!Number.isFinite(n)) {
        if (type.kind === "int" || def.finite !== false) bad("must be a finite number");
        return;
      }
      if (typeof def.min === "number" && n < def.min) bad(`must be at least ${def.min}`);
      if (typeof def.max === "number" && n > def.max) bad(`must be at most ${def.max}`);
      return;
    }
    case "datetime":
    case "duration": {
      const parse = type.kind === "datetime" ? datetime : duration;
      const asNum = (x: FieldValue) => (type.kind === "datetime" ? Date.parse(x as string) : (x as number));
      for (const [key, cmp] of [["min", -1], ["max", 1]] as const) {
        const raw = def[key];
        if (raw === undefined) continue;
        // A number is a duration's, in seconds. One that isn't a date or a duration limits nothing.
        const lim = typeof raw === "string" ? parse(raw) : { ok: type.kind === "duration", value: raw };
        if (!lim.ok) continue;
        const limit = asNum(lim.value);
        if (Math.sign(asNum(v) - limit) === cmp) bad(`must be ${key === "min" ? "at or after" : "at or before"} ${raw}`);
      }
      return;
    }
    case "ref":
      refs.push({ id: (v as Ref).id, lower: (v as Ref).id.toLowerCase(), targets: type.targets, ...(def.reach ? { reach: def.reach } : {}), from: pack, field: label, at });
      return;
    case "list": {
      const items = v as FieldValue[];
      if (def.minItems !== undefined && items.length < def.minItems) bad(`needs at least ${def.minItems} item${def.minItems === 1 ? "" : "s"}`);
      if (def.maxItems !== undefined && items.length > def.maxItems) bad(`allows at most ${def.maxItems} item${def.maxItems === 1 ? "" : "s"}`);
      if (def.unique) {
        const seen = new Set<string>();
        for (const x of items) {
          const k = JSON.stringify(x instanceof Ref ? { $ref: x.id } : x);
          if (seen.has(k)) bad(`has ${x instanceof Ref ? `"${x.id}"` : k} twice, but must be unique`);
          seen.add(k);
        }
      }
      items.forEach((x, i) => checkValue(project, def, type.of, x, `${label}[${i}]`, at, pack, issues, refs));
      return;
    }
    case "struct":
    case "union": {
      const obj = v as { [k: string]: FieldValue };
      let fields: FieldDef[];
      if (type.kind === "struct") fields = project.schema.structs.get(type.name)?.fields ?? [];
      else {
        const u = project.schema.unions.get(type.name);
        fields = project.schema.structs.get(obj[u?.discriminator ?? "kind"] as string)?.fields ?? [];
      }
      for (const f of fields) {
        const sub = obj[f.name];
        const p = `${label}.${f.name}`;
        if (sub === undefined) {
          if (f.required) issues.push({ level: "error", code: "field.required", message: `${p} is required`, at });
          continue;
        }
        checkValue(project, f, f.type, sub, p, at, pack, issues, refs);
      }
      return;
    }
    case "json":
      // Its JSON Schema, if it has one; any JSON otherwise.
      if (def.jsonSchema !== undefined)
        for (const i of checkJsonSchema(def.jsonSchema, (v as Json).value))
          issues.push({ level: "error", code: "field.schema", message: `${label}${i.path}${/^is(n't)? /.test(i.message) ? " " : ": "}${i.message}`, at });
      return;
    default:
      return; // bool and enum are fully checked by parsing
  }
}

const colA = (project: Project, at: Location): Location => ({ ...at, col: project.wb.sheet(at.sheet).cols.idAt(1) });

/** The column-B cell of a row, as a location. */
function colB(project: Project, at: Location): { col: string } | null {
  const cols = project.wb.sheet(at.sheet).cols;
  return cols.length >= 2 ? { col: cols.idAt(2) } : null;
}

function formulaText(project: Project, at: Location): string | null {
  if (!at.col) return null;
  const s = project.wb.sheet(at.sheet);
  const r = s.rows.posOf(at.row);
  const c = s.cols.posOf(at.col);
  if (r === null || c === null) return null;
  return project.engine.formula(at.sheet, `${numberToCol(c)}${r}`);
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

/** The active entities, sheets and rows in order, as validation holds them: not read again. */
function heldActive(project: Project, h: Held): Rec[] {
  const out: Rec[] = [];
  for (const [sheet, s] of project.wb.sheets) {
    const recs = h.recs.get(sheet);
    if (!recs?.size) continue;
    for (const row of s.rows.liveIds()) {
      const e = recs.get(row);
      if (e?.active && e.cond === undefined) out.push(e);
    }
  }
  return out;
}

/** Whether an entity's ID is the only active one: a rule checks only those. */
const uniqueIn = (h: Held) => (e: RuleTarget) => e.id !== null && idList(h, e.id.toLowerCase()).filter((x) => x.active && x.cond === undefined && x.type === e.type).length === 1;

function runRule(project: Project, r: RuleDef, active: readonly RuleTarget[], unique: (e: RuleTarget) => boolean): { issues: Issue[]; checked: number; entities: (RuleTarget | null)[] } {
  return drain(ruleSteps(project, r, active, unique));
}

/** Run steps to the end. */
export function drain<R>(steps: Generator<void, R, void>): R {
  for (;;) {
    const r = steps.next();
    if (r.done) return r.value;
  }
}

/** Entities a rule checks between pauses (ruleSteps). */
const RULE_STEP = 2000;

/** runRule, pausing (yielding) every RULE_STEP entities: on the largest projects, a rule over every entity takes seconds. */
function* ruleSteps(project: Project, r: RuleDef, active: readonly RuleTarget[], unique: (e: RuleTarget) => boolean): Generator<void, { issues: Issue[]; checked: number; entities: (RuleTarget | null)[] }, void> {
  const issues: Issue[] = [];
  /** The entity each issue is about (null for a global rule's). */
  const entities: (RuleTarget | null)[] = [];
  const say = (i: Issue, entity: RuleTarget | null) => (issues.push(i), entities.push(entity));
  let checked = 0;
  let evaluate: ((entity: RuleEntity | null) => Value) | null = null;
  const run = (entity: RuleTarget | null) => {
    checked++;
    let v: Value;
    try {
      evaluate ??= project.engine.ruleEvaluator(r.expr);
      v = evaluate(entity?.id == null ? null : { id: entity.id, type: entity.type });
    } catch (err) {
      say({ level: "error", code: "rule.invalid", message: `Rule ${r.id}: ${(err as Error).message}`, ...(entity ? { at: entity.at } : {}) }, entity);
      return;
    }
    const b = toBool(scalar(v));
    if (isErr(b)) {
      const why = isErr(v) ? `${v.code}${v.detail ? " " + v.detail : ""}` : `got ${display(v)}`;
      say({ level: "error", code: "rule.error", message: `Rule ${r.id} couldn't be checked: ${why}`, ...(entity ? { at: entity.at } : {}) }, entity);
    } else if (!b) say({ level: r.severity, code: "rule", message: r.message, ...(entity ? { at: entity.at } : {}) }, entity);
  };
  if (r.type === undefined) run(null);
  else
    for (let i = 0; i < active.length; i++) {
      const e = active[i]!;
      if ((e.type === r.type || project.schema.types.get(e.type)?.traits.has(r.type)) && unique(e)) run(e);
      if (i % RULE_STEP === RULE_STEP - 1) yield;
    }
  return { issues, checked, entities };
}

/**
 * What a rule finds in a project as it is (§5.7), as validation would report it: for the
 * rule editor, to show a rule's effect before it's saved. The rule needn't be in the schema.
 * `entities` are the entities each issue is about (null for a global rule's).
 */
export function checkRule(project: Project, r: RuleDef): { issues: Issue[]; checked: number; entities: (RuleTarget | null)[] } {
  return drain(checkRuleSteps(project, r));
}

/**
 * checkRule, pausing (yielding) as it goes. Nothing may change the project until it's done:
 * what it checks is listed at the start.
 */
export function* checkRuleSteps(project: Project, r: RuleDef): Generator<void, { issues: Issue[]; checked: number; entities: (RuleTarget | null)[] }, void> {
  // As validation holds them, if it's up to date (rather than every entity's fields read).
  let active: readonly RuleTarget[], unique: (e: RuleTarget) => boolean;
  if (!longValidationDue(project)) {
    const h = current(project);
    active = heldActive(project, h);
    unique = uniqueIn(h);
  } else {
    active = project.project().entities.filter((e) => e.active && e.cond === undefined);
    const count = new Map<string, number>();
    const key = (e: RuleTarget) => `${e.type}|${e.id!.toLowerCase()}`;
    for (const e of active) if (e.id !== null) count.set(key(e), (count.get(key(e)) ?? 0) + 1);
    unique = (e) => e.id !== null && count.get(key(e)) === 1;
  }
  return yield* ruleSteps(project, r, active, unique);
}
