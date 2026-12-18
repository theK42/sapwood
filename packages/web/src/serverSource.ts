// A server source (DESIGN §12.4 step 5): a head or a task read through the server, for a
// project too large to hold here. The outline (schema, packs, sheets without their rows, with
// counts) comes first, its shape sent only when it isn't one held here already (most edits
// leave it as it was); a sheet's rows come a chunk at a time as the grid asks for them, worked
// out by the server with the same core code a local source runs. When the head or the task
// moves on, the outline is read again and the rows on show are read again, those held shown
// meanwhile.
//
// Edits are patches the server applies (the grid's as `sheet` patches, by position), sent one
// at a time and in order; an edit shows once the server has it and the rows are read again.
// Edits by position are made on what's shown: each says the task's revision it was made on
// (what was read, and our own writes since), and is refused if the task moved on meanwhile.

import { docFromJson, Project, type OutlineSentJson, type Patch, type RowJson, type SheetId } from "@thek42/sapwood-core";
import { ApiError, type Api, type Place, type TaskInfo } from "./api.ts";
import type { Source } from "./head.ts";
import { ROWS_CHUNK, type Outline, type Reads, type SheetRows, type Validating } from "./view.ts";

type ApiFor = Pick<Api, "outline" | "rows" | "patches" | "applySchema" | "undo" | "redo" | "issueRows" | "refs" | "idsAt" | "search" | "searchCells" | "form" | "formById" | "idSuggestions" | "forms" | "entityList" | "typeView" | "typeRows" | "placing" | "wizardPreview" | "moveReview" | "moveSuggestions" | "schemaPreview" | "ruleCheck" | "rowPos" | "translations" | "translationsPreview" | "variants" | "retirePreview" | "archivePreview" | "experiments" | "armMarks">;
export type OutlineFrom = OutlineSentJson & { task?: TaskInfo };

/** An edit refused because the task moved on since what was shown. */
export const STALE = "The sheet changed while you were editing (someone else, or the CLI): your edit wasn't made. Have a look and make it again.";

/**
 * Shapes built lately (the outline's project, without rows), by their hash: a head and its
 * tasks, and the outline read again after most edits, share one, so it's neither sent nor
 * built again; a project held here shares them too. They're only read.
 */
const shapes = new Map<string, Project>();
const SHAPES_KEPT = 4;

/** How long a source waits, while validation is under way, before reading the outline again. */
export const VALIDATING_RECHECK_MS = 3000;

/** The shape to say we have when asking for an outline: the last built. */
export const knownShape = (): string | undefined => [...shapes.keys()].at(-1);

/** An outline as the server sent it, its shape built or one held; null if it left out a shape no longer held (ask again without one). */
export function serverOutline(json: OutlineFrom): Outline | null {
  // A server that names no shape (an older one) sends it every time: built each time, not kept.
  let project = json.shape ? shapes.get(json.shape) : undefined;
  if (json.doc && !project) project = Project.fromDoc(docFromJson(json.doc));
  if (!project) return null;
  if (json.shape) {
    shapes.delete(json.shape);
    shapes.set(json.shape, project);
    while (shapes.size > SHAPES_KEPT) shapes.delete(shapes.keys().next().value!);
  }
  const counts = "validating" in json.validation ? null : json.validation;
  return {
    project,
    rows: (sheet) => json.rows[sheet] ?? 0,
    types: json.types,
    counts,
    validating: "validating" in json.validation ? json.validation.validating : null,
  };
}

/** A head's or task's outline: asked for saying the shape held, and again in full if that went meanwhile. */
async function readOutline(api: ApiFor, at: Place): Promise<{ json: OutlineFrom; outline: Outline }> {
  let json = await api.outline(at, knownShape());
  let outline = serverOutline(json);
  if (!outline) outline = serverOutline((json = await api.outline(at)))!;
  return { json, outline };
}

/** Every sheet's rows, added up: whether a project is too large to hold here. */
export const totalRows = (json: OutlineFrom): number => Object.values(json.rows).reduce((n, x) => n + x, 0);

export class ServerSource implements Source {
  readonly held = null;
  outline: Outline;
  /** Goes up each time the outline is read again: rows read before are shown until read again. */
  gen = 0;
  private readonly sheets = new Map<SheetId, ServerRows>();
  private readonly listeners = new Set<() => void>();
  private loading: Promise<void> | null = null;
  /** The task's revision as shown, with our own writes since: what edits by position are made on. Null at a head. */
  rev: number | null;
  /** The task read here, as last heard (its name, changes, undo and redo); null at a head. */
  taskInfo: TaskInfo | null;
  /** Writes sent and not yet answered. */
  unsent = 0;
  private writing: Promise<unknown> = Promise.resolve();
  private again = false;
  private closed = false;
  private recheck: ReturnType<typeof setTimeout> | null = null;

  readonly api: ApiFor;
  readonly at: Place;
  readonly reads: Reads;

  private constructor(api: ApiFor, at: Place, json: OutlineFrom, outline: Outline) {
    this.api = api;
    this.at = at;
    this.reads = {
      issues: (q) => api.issueRows(at, q),
      refs: (id, type) => api.refs(at, id, type),
      idsAt: (sheet, row, col) => api.idsAt(at, sheet, row, col),
      search: (q) => api.search(at, q),
      searchCells: (q) => api.searchCells(at, q),
      form: (sheet, row) => api.form(at, sheet, row),
      formById: (id) => api.formById(at, id),
      idSuggestions: (t, q, limit) => api.idSuggestions(at, t, q, limit),
      forms: (rows) => api.forms(at, rows),
      entityList: (type, q) => api.entityList(at, type, q),
      typeView: (type) => api.typeView(at, type),
      typeRows: (type, from, count) => api.typeRows(at, type, from, count),
      placing: (type, pack) => api.placing(at, type, pack),
      wizardPreview: (name, params, cursor) => api.wizardPreview(at, name, params, cursor),
      moveReview: (ids, pack, opts) => api.moveReview(at, ids, pack, opts),
      moveSuggestions: (pack) => api.moveSuggestions(at, pack),
      schemaPreview: (yaml, issues) => api.schemaPreview(at, yaml, issues),
      variants: () => api.variants(at),
      retirePreview: (dimension, value) => api.retirePreview(at, dimension, value),
      archivePreview: (experiment, winner) => api.archivePreview(at, experiment, winner),
      experiments: () => api.experiments(at),
      armMarks: (sheet) => api.armMarks(at, sheet),
      ruleCheck: (rule, yaml) => api.ruleCheck(at, rule, yaml),
      rowPos: (sheet, row) => api.rowPos(at, sheet, row),
      translations: (locale, format, todo) => api.translations(at, locale, format, todo),
      translationsPreview: (locale, text, format) => api.translationsPreview(at, locale, text, format),
    };
    this.outline = outline;
    this.rev = json.task?.rev ?? null;
    this.taskInfo = json.task ?? null;
    this.recheckLater();
  }

  /**
   * While the outline says validation is under way, it's read again now and then: the event
   * saying it's done may have come before this source was listening (or not at all, the
   * connection down), and the progress shown would stay as first read.
   */
  private recheckLater(): void {
    if (this.closed || this.outline.counts !== null || this.recheck) return;
    this.recheck = setTimeout(() => {
      this.recheck = null;
      void this.reload().catch(() => this.recheckLater());
    }, VALIDATING_RECHECK_MS);
    (this.recheck as { unref?: () => void }).unref?.(); // in Node (tests), not kept alive by it
  }

  /** A validation event for the place read here: its progress shown, or, done, the outline read again. */
  validationHeard(m: { errors: number } | { validating: { done: number; total: number } }): void {
    if (this.outline.counts !== null) return;
    if ("errors" in m) return void this.reload();
    this.outline = { ...this.outline, validating: m.validating };
    this.changed();
  }

  /** A source at a head or task; `json`, its outline if read already. */
  static async open(api: ApiFor, at: Place, json?: OutlineFrom): Promise<ServerSource> {
    const given = json && serverOutline(json);
    if (json && given) return new ServerSource(api, at, json, given);
    const read = await readOutline(api, at);
    return new ServerSource(api, at, read.json, read.outline);
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  sheetRows(sheet: SheetId): SheetRows {
    let r = this.sheets.get(sheet);
    if (!r) this.sheets.set(sheet, (r = new ServerRows(this, sheet)));
    return r;
  }

  close(): void {
    this.closed = true;
    this.listeners.clear();
    if (this.recheck) clearTimeout(this.recheck);
    this.recheck = null;
  }

  /** The head or task moved on, or validation finished: read the outline again, then the rows on show (once more after, if it moves while reading). */
  reload(): Promise<void> {
    if (this.loading) {
      this.again = true;
      return this.loading;
    }
    this.loading = (async () => {
      do {
        this.again = false;
        const { json, outline } = await readOutline(this.api, this.at);
        if (this.closed) return;
        this.outline = outline;
        if (json.task) this.heard(json.task, true);
        this.gen++;
        this.changed();
      } while (this.again);
    })().finally(() => {
      this.loading = null;
      this.recheckLater();
    });
    return this.loading;
  }

  /** The task read here, or null at a head. */
  get task(): number | null {
    return "task" in this.at ? this.at.task : null;
  }

  /**
   * Patches into the task read here, after any still on their way; then what's shown is read
   * again. Refused (an ApiError) if the server won't apply them; with `stale`, the task had
   * moved on since what's shown, and it's read again.
   */
  write(patches: Patch[]): Promise<TaskInfo> {
    return this.queue(async (task) => {
      try {
        const r = await this.api.patches(task, patches, this.rev ?? undefined);
        return r.task;
      } catch (e) {
        if (e instanceof ApiError && e.code === "stale") throw new ApiError(409, "stale", STALE);
        throw e;
      }
    });
  }

  /** A schema change, as YAML (DESIGN §5.8), applied by the server in the task. */
  applySchema(yaml: string, force: boolean): Promise<TaskInfo> {
    return this.queue(async (task) => (await this.api.applySchema(task, yaml, force)).task);
  }

  /** Undo (redo) the task's last change, yours or anyone's, as the server has it. */
  step(which: "undo" | "redo"): Promise<TaskInfo> {
    return this.queue(async (task) => (await this.api[which](task)).task);
  }

  /**
   * The task as the server says it is now. `seen`: what's shown is at this revision (the
   * outline read, or our own write's answer), so edits by position are made on it; an event
   * of someone else's write isn't, until it's read.
   */
  heard(t: TaskInfo, seen = false): void {
    if (t.id !== this.task) return;
    if (seen) this.rev = Math.max(this.rev ?? 0, t.rev);
    if (this.taskInfo && t.rev < this.taskInfo.rev) return;
    this.taskInfo = t;
    this.changed();
  }

  /** Every write answered. */
  settled(): Promise<void> {
    return this.writing.then(() => {});
  }

  private queue(job: (task: number) => Promise<TaskInfo>): Promise<TaskInfo> {
    const task = this.task;
    if (task === null) return Promise.reject(new Error("Not in a task: nothing to write to"));
    this.unsent++;
    this.changed();
    const run = this.writing.then(async () => {
      try {
        const t = await job(task);
        this.heard(t, true);
        return t;
      } finally {
        this.unsent--;
        void this.reload();
      }
    });
    this.writing = run.catch(() => {});
    return run;
  }

  /** @internal Rows came, or the outline changed. */
  changed(): void {
    if (!this.closed) for (const fn of this.listeners) fn();
  }
}

class ServerRows implements SheetRows {
  private readonly chunks = new Map<number, { gen: number; rows: RowJson[] }>();
  /** Chunks asked for, and for which outline. */
  private readonly asked = new Map<number, number>();
  private readonly src: ServerSource;
  private readonly sheet: SheetId;
  constructor(src: ServerSource, sheet: SheetId) {
    this.src = src;
    this.sheet = sheet;
  }

  get total(): number {
    return this.src.outline.rows(this.sheet);
  }

  row(i: number): RowJson | null {
    if (i < 0 || i >= this.total) return null;
    const c = Math.floor(i / ROWS_CHUNK);
    const had = this.chunks.get(c);
    if (!had || had.gen !== this.src.gen) this.ask(c);
    return had?.rows[i - c * ROWS_CHUNK] ?? null;
  }

  *loaded(): Iterable<[number, RowJson]> {
    for (const [c, { rows }] of this.chunks) for (let j = 0; j < rows.length; j++) if (c * ROWS_CHUNK + j < this.total) yield [c * ROWS_CHUNK + j, rows[j]!];
  }

  private ask(c: number): void {
    const gen = this.src.gen;
    if (this.asked.get(c) === gen) return;
    this.asked.set(c, gen);
    this.src.api.rows(this.src.at, this.sheet, c * ROWS_CHUNK, ROWS_CHUNK).then(
      (r) => {
        if (this.asked.get(c) === gen) this.asked.delete(c);
        const had = this.chunks.get(c);
        if (had && had.gen > gen) return; // a newer read got here first
        this.chunks.set(c, { gen, rows: r.rows });
        this.src.changed();
      },
      () => {
        if (this.asked.get(c) === gen) this.asked.delete(c); // asked again when next shown
      },
    );
  }
}
