// Branches, commits and tasks (DESIGN §8.3–8.7), stored in the database (db.ts) and
// kept in memory as `Sapwood` projects: one for the root branch's head, shared by its open
// tasks and the branches forked from it, each shown on it by ops (DESIGN §12.4); and one of
// its own for a branch or task too far from it to show that way.
//
// A commit's ops apply to its first parent's state. A task holds the changes its owner
// made on top of its base commit, one row per change so undo and redo survive a restart.
// Landing rebases the task onto the branch head, validates the result and commits it.
// Everything is synchronous, so lands happen one at a time: the land queue is the event loop.

import { randomBytes } from "node:crypto";
import {
  applyIndexed, applyOps, ApiError, cellHistoryKeys, cellTouches, cloneDoc, conflictId, diffProjects, display, docsEqual, emptyDoc, entityHistoryKey, entityTouches, HISTORY_ALL, numberToCol, Project, rebase, reconcile, restoreChecks, Sapwood, sheetsTouched,
  type CellAddress, type Change, type Conflict, type Doc, type DocDiff, type EntityJson, type ExportFile, type ExportOptions, type HistoryStep, type TransformLoader, type Op, type Side, type ValidatingJson, type ValidationJson,
} from "@thek42/sapwood-core";
import { now, type Db } from "./db.ts";
import { Background } from "./background.ts";
import { writeHistoryKeys } from "./historyIndex.ts";
import { hasChecks, hasSnapshot, readSnapshot, readValues, writeSnapshot, writeValues } from "./snapshots.ts";

export type RepoErrorCode = "not-found" | "exists" | "conflict" | "invalid" | "state" | "bad-request" | "forbidden" | "upstream" | "stale";

export class RepoError extends Error {
  override name = "RepoError";
  readonly code: RepoErrorCode;
  readonly detail: unknown;
  constructor(code: RepoErrorCode, message: string, detail?: unknown) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

export interface BranchInfo {
  name: string;
  parent: string | null;
  forkCommit: string | null;
  head: string;
  archived: boolean;
  createdBy: string;
  createdAt: string;
}

export interface CommitInfo {
  id: string;
  branch: string;
  parents: string[];
  task: number | null;
  author: string;
  message: string;
  at: string;
}

/** `landing` from DESIGN §8.3 never shows: a land runs start to finish in one call. */
export type TaskState = "open" | "landed" | "abandoned";

export interface TaskInfo {
  id: number;
  branch: string;
  owner: string;
  name: string | null;
  base: string;
  state: TaskState;
  landedCommit: string | null;
  /** Changes in effect (undone ones not counted). */
  changes: number;
  canUndo: boolean;
  canRedo: boolean;
  /**
   * Goes up whenever the task's document or state changes: an edit, undo or redo, a rebase,
   * a land, abandon or reopen. A client holding a copy of the task writes "after rev N",
   * and is refused if the task moved on, so it reloads instead of diverging.
   */
  rev: number;
  createdAt: string;
  updatedAt: string;
}

/** A conflict, with the ID to resolve it by (`resolutions: { [id]: "mine" | "theirs" }`). */
export interface ConflictJson {
  id: string;
  /** Where it is on the head, by sheet name and A1 address. */
  where?: CellAddress;
  conflict: Conflict;
}

export interface TaskStatus {
  task: TaskInfo;
  /** Commits landed on the branch since the task's base. */
  behind: number;
  /** What blocks landing until resolved. */
  conflicts: ConflictJson[];
  /** The counts; or, while a long validation runs in the background, how far it has got. */
  validation: { errors: number; warnings: number } | ValidatingJson;
}

export interface Landed {
  commit: CommitInfo;
  /** Ops of the task that no longer applied on the head, dropped (DESIGN §8.5). */
  dropped: ConflictJson[];
  /** When the task had undone changes: the new task they went into, still undone, so redo goes on there. */
  carried?: Carried;
}

/** A task's undone changes, carried onto a new head. */
export interface Carried {
  /** The task holding them: a new one after a land, the same one after a rebase. Null when none still applied. */
  task: TaskInfo | null;
  /** How many undone changes are there to redo. */
  redo: number;
  /** Undone changes, or parts of them, that no longer apply on the head, dropped. */
  dropped: ConflictJson[];
}

export type Resolutions = Record<string, Side>;
/** How a sync commit was made: the parent's changes alone, plus a few reconciling ops, or undo and redo. */
export type SyncRoute = "clean" | "reconciled" | "long";

/** How a branch stands against its parent. */
export interface BranchStatus {
  branch: BranchInfo;
  /** Commits on the parent the branch hasn't synced. */
  behind: number;
  /** The branch's own commits since it forked or last merged (its syncs aren't counted). */
  ahead: number;
  /** What a sync would need settled (mine is the branch, theirs the parent). */
  conflicts: ConflictJson[];
}

export interface Synced {
  /** The sync commit on the branch, or null when it was up to date. */
  commit: CommitInfo | null;
  /** Ops of the branch that no longer applied on the parent's head, dropped. */
  dropped: ConflictJson[];
}

export interface Merged {
  /** The sync the merge needed first, if the parent had moved on. */
  sync: CommitInfo | null;
  merge: CommitInfo;
  dropped: ConflictJson[];
}

interface CommitRow {
  id: string;
  branch: string;
  depth: number;
  parent: string | null;
  parent2: string | null;
  task: number | null;
  author: string;
  message: string;
  at: string;
}

interface TaskRow {
  id: number;
  branch: string;
  owner: string;
  name: string | null;
  base: string;
  state: TaskState;
  landed_commit: string | null;
  created_at: string;
  updated_at: string;
  rev: number;
}

interface ChangeRow {
  seq: number;
  ops: string;
  inverse: string;
  undone: number;
}

interface Rebased {
  ops: Op[];
  /** The rebased ops, grouped as the task's changes were, in order (see regroup). */
  changes: Op[][];
  /** The task's changes in effect, before the rebase. */
  live: Op[][];
  /** What landed on the branch since the task's base. */
  theirs: Op[];
  state: Doc;
  behind: number;
  /** Unresolved conflicts: they block a land. */
  blocking: Conflict[];
  dropped: Conflict[];
}

export interface RepoOptions {
  /** Store the full state every this many commits along a branch, for loading (default 50). */
  snapshotEvery?: number;
  /** A task with more ops than this gets a project of its own (default OVERLAY_OPS; for tests). */
  overlayOps?: number;
  /** At most this many documents kept, bases included (default DOC_KEPT_MAX; for tests). */
  docsKept?: number;
  /** At most this many of them read from a snapshot (default WHOLE_KEPT_MAX; for tests). */
  wholeKept?: number;
  /** How far back a history is read on the branch's project, in ops (default HISTORY_OPS; for tests). */
  historyOps?: number;
  /** Long validations in the background (default: a new one of its own). */
  background?: Background;
  /** Export plugins' code (§10.4), from the plugins folder an Admin set up; without it, a project naming plugins can only export with them skipped. */
  plugins?: TransformLoader;
}

/** What a task event says happened to it. */
export type TaskChange = "created" | "changed" | "named" | "switched" | "rebased" | "landed" | "abandoned" | "reopened";

/**
 * Something that changed, once it's committed (DESIGN §9.4: what the WebSocket pushes).
 * `by` is who did it; null when the server did it on its own (a task rebased as it was read).
 */
export type RepoEvent =
  | { type: "head"; branch: string; commit: CommitInfo; by: string }
  | { type: "branch"; branch: BranchInfo; change: "created" | "discarded"; by: string | null }
  | { type: "task"; task: TaskInfo; change: TaskChange; by: string | null };

const BRANCH_NAME = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,99}$/;
/**
 * Documents kept by commit, the last used first to go; past these, only those still a base (an
 * open task's, or a branch's) or a branch's head, up to DOC_KEPT_MAX. Bases are what rebasing
 * and showing a branch on its parent's read again and again: read from a snapshot, a large
 * project's takes seconds (15 s at 2M rows). Copies
 * share the sheets neither has changed, so one kept costs about the sheets changed since.
 */
const DOC_CACHE = 16;
/**
 * At most this many kept in all, bases included: past it, the least recently used go even if
 * still a base, to be taken back from a later one when next needed (backFrom: about 0.1 s at
 * 2M rows). One taken back costs about the sheets changed since (15-26 MB at 2M rows, one commit apart).
 */
const DOC_KEPT_MAX = 48;
/**
 * At most this many kept that were read from a snapshot, bases included: one shares nothing
 * with the rest (1.65 GB at 2M rows), so past it, the least recently used goes.
 */
const WHOLE_KEPT_MAX = 2;
/**
 * A task with more ops than this gets a project of its own; others are shown on their branch's
 * (an overlay: their ops applied over the head, and undone to leave), as switching costs about
 * the size of the tasks switched between (DESIGN §12.4).
 */
const OVERLAY_OPS = 100_000;
/** Past this many ops landed since, a branch's project is built again rather than moved forward. */
const MOVE_OPS = 200_000;
/**
 * A history read on the branch's project goes back by at most this many ops of inverses (about
 * a second at 2M rows); past it, the rest is read on request, the slow way (Repo.recent).
 */
const HISTORY_OPS = 100_000;
/** A document is taken back from a later one by at most this many ops of inverses; past it, it's read from a snapshot. */
const BACK_OPS = 200_000;
/** How long a project built for a past commit is kept after its last read. */
const AT_KEPT_MS = 5 * 60_000;
/**
 * How long a project of a branch's or a task's own is kept after its last read: a minute for
 * each second it took to build, from IDLE_MIN to IDLE_MAX. They're copies of what's stored,
 * built again when next read, so one quick to build again is let go sooner than one that takes
 * tens of seconds. The root branch's head, which the rest are shown on, is always kept.
 */
const IDLE_PER_MS = 60;
const IDLE_MIN = 2 * 60_000;
const IDLE_MAX = 60 * 60_000;
/** How often projects are checked for being idle, while some could be let go. */
export const SWEEP_MS = 30_000;
export const keptFor = (cost: number): number => Math.min(IDLE_MAX, Math.max(IDLE_MIN, cost * IDLE_PER_MS));
/** How far back a landed task's commit is looked for in its branch's history. */
const HISTORY_LOOK = 1000;

/** How many routes between commits (Route) are kept. */
const ROUTES_KEPT = 32;

/**
 * A branch's project: at its head, or moved by ops to show something near it (`at`). One per
 * branch that has one, shared by the head, its tasks, and branches shown on it (a branch forked
 * from it, with little changed since), so each of those costs its ops, not a project.
 */
interface HeadEntry {
  commit: string;
  s: Sapwood;
  /** When it was last read or written (Date.now()), and how long it took to build (ms): to let it go once idle (keptFor). */
  read: number;
  cost: number;
  /** Exports, by what was shown ("" the head) and whether invalid was allowed; kept until the head moves. */
  exports: Map<string, Promise<ExportFile[]>>;
  /** What it shows over its head, in steps (a branch, then a task on it), each with the ops that leave it in the order they were made; empty at its head. */
  at: Step[];
}

/** One step of what a branch's project shows over its head. */
interface Step {
  key: string;
  leave: Op[][];
}

/** A step to take: its key, the ops to apply in order (worked out when taken), and the ID salt that goes with it. */
interface Go {
  key: string;
  ops: () => Op[][];
  salt: string;
}

/** Where a branch's head is shown: on a held project's head, by steps over it. */
interface Place {
  h: HeadEntry;
  steps: Go[];
}

/** A task's project as read and written: its branch's, at the task, or its own. */
interface View {
  base: string;
  s: Sapwood;
  /** A change was made to it: the ops that undo it. */
  record(inverse: Op[]): void;
  /** Its changes may not match the task's (a write failed to be stored): start again next time. */
  drop(): void;
}

const newId = (): string => randomBytes(8).toString("hex");

/** One commit in an entity's history: it as it was before and after (null: not there). */
export interface EntityChange {
  commit: CommitInfo;
  before: EntityJson | null;
  after: EntityJson | null;
}

/** What a cell held: as typed (a formula's text), and as shown; and where it was. */
export interface CellState {
  input: string;
  shown: string;
  /** `Sheet!A1` at that commit. */
  cell: string;
}

export interface CellChange {
  commit: CommitInfo;
  before: CellState | null;
  after: CellState | null;
}

/**
 * A history, newest first: the changes read, and how many commits further back may have changed
 * it but weren't read, being past what's quick to read (HISTORY_OPS): read on from `next`.
 */
export interface History<T> {
  changes: T[];
  older: number;
  /** The commit to read on from (it and those before it) when `older` isn't 0; else null. */
  next: string | null;
}

/** An entity's ID before a run of steps, from its ID after them: renames followed back. */
function idAtStart(steps: readonly HistoryStep[], id: string): string {
  let cur = id;
  for (let i = steps.length - 1; i >= 0; i--) for (const op of [...steps[i]!.ops].reverse()) if (op.kind === "renameId" && op.to === cur) cur = op.from;
  return cur;
}

/** Entities and cells a diff gives per sheet; past that it says how many more. */
export const DIFF_LIMIT = 200;

export class Repo {
  private readonly snapshotEvery: number;
  private readonly overlayLimit: number;
  private readonly docsKept: number;
  private readonly wholeKept: number;
  private readonly historyOps: number;
  private readonly plugins: TransformLoader | undefined;
  /** How long the last project built took (ms): the cost of one built otherwise, as for a land. */
  private lastCost = 0;
  private sweepTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly heads = new Map<string, HeadEntry>();
  private readonly views = new Map<number, { base: string; s: Sapwood; read: number; cost: number }>();
  private readonly docs = new Map<string, Doc>();
  /** The kept documents read from a snapshot, sharing nothing with the rest (WHOLE_KEPT_MAX). */
  private readonly whole = new Set<string>();
  /** Ops between commits, worked out once (route): the most recent ROUTES_KEPT. */
  private readonly routes = new Map<string, { ops: Op[][]; size: number } | null>();
  /** Open tasks found not to rebase on their own, and at what (the head and the task's rev): not tried again until either changes. */
  private readonly stuck = new Map<number, string>();
  /** How this process's syncs were made, for tests and diagnostics. */
  readonly syncRoutes: Record<SyncRoute, number> = { clean: 0, reconciled: 0, long: 0 };

  readonly db: Db;

  constructor(db: Db, opts: RepoOptions = {}) {
    this.db = db;
    this.snapshotEvery = opts.snapshotEvery ?? 50;
    this.overlayLimit = opts.overlayOps ?? OVERLAY_OPS;
    this.docsKept = opts.docsKept ?? DOC_KEPT_MAX;
    this.wholeKept = opts.wholeKept ?? WHOLE_KEPT_MAX;
    this.historyOps = opts.historyOps ?? HISTORY_OPS;
    this.plugins = opts.plugins;
    this.background = opts.background ?? new Background();
  }

  /** Long validations, run a slice at a time between requests (background.ts). */
  readonly background: Background;

  get initialized(): boolean {
    return this.db.meta("initialized") !== undefined;
  }

  // ------------------------------------------------------------ events

  private readonly listeners = new Set<(e: RepoEvent) => void>();

  /** Hear of every change, once it's committed. Returns a function that stops it. */
  on(fn: (e: RepoEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Tell listeners once the change being written is committed; never if it's rolled back. */
  private emit(make: () => RepoEvent): void {
    if (!this.listeners.size) return;
    this.db.afterCommit(() => {
      const e = make();
      for (const fn of this.listeners)
        try {
          fn(e);
        } catch (err) {
          console.error(err); // a listener's failure isn't the change's
        }
    });
  }

  private taskEvent(id: number, change: TaskChange, by: string | null): void {
    this.emit(() => ({ type: "task", task: this.task(id), change, by }));
  }

  /** Start the project: its first commit, on `main`. */
  init(doc: Doc, author: string, message = "Start the project"): CommitInfo {
    if (this.initialized) throw new RepoError("exists", "The project is already started");
    return this.db.tx(() => {
      const id = newId();
      const at = now();
      this.db.run("INSERT INTO commits (id, branch, depth, parent, parent2, task, author, message, at) VALUES (?, 'main', 0, NULL, NULL, NULL, ?, ?, ?)", id, author, message, at);
      writeSnapshot(this.db, id, doc);
      this.db.run("INSERT INTO branches (name, parent, fork_commit, head, archived, created_by, created_at) VALUES ('main', NULL, NULL, ?, 0, ?, ?)", id, author, at);
      this.db.setMeta("initialized", at);
      return this.commit(id);
    });
  }

  // ------------------------------------------------------------ branches

  branches(includeArchived = false): BranchInfo[] {
    const rows = this.db.all<Record<string, string | number | null>>(`SELECT * FROM branches ${includeArchived ? "" : "WHERE archived = 0"} ORDER BY name = 'main' DESC, name`);
    return rows.map(branchInfo);
  }

  branch(name: string): BranchInfo {
    const r = this.db.one("SELECT * FROM branches WHERE name = ?", name);
    if (!r) throw new RepoError("not-found", `No branch ${name}`);
    return branchInfo(r);
  }

  /** A branch forked from another's head (DESIGN §8.6). */
  createBranch(name: string, from: string, actor: string): BranchInfo {
    if (!BRANCH_NAME.test(name)) throw new RepoError("bad-request", `Branch names are letters, digits and . _ / -, starting with a letter or digit: got ${JSON.stringify(name)}`);
    const parent = this.liveBranch(from);
    if (this.db.one("SELECT 1 FROM branches WHERE name = ?", name)) throw new RepoError("exists", `There is already a branch ${name}`);
    this.db.run(
      "INSERT INTO branches (name, parent, fork_commit, head, archived, created_by, created_at, base_commit, base_point, net) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, '[]')",
      name, parent.name, parent.head, parent.head, actor, now(), parent.head, parent.head,
    );
    this.emit(() => ({ type: "branch", branch: this.branch(name), change: "created", by: actor }));
    return this.branch(name);
  }

  // ------------------------------------------------------------ merge and sync
  //
  // A branch keeps its net change: ops that take its base (a commit on its parent: where
  // it forked, or last synced or merged) to its head. Lands on the branch add to it. A
  // sync rebases it onto the parent's head; a merge, once synced, is that net change.

  compare(name: string): BranchStatus {
    const b = this.branch(name);
    if (b.parent === null) return { branch: b, behind: 0, ahead: 0, conflicts: [] };
    const base = this.base(name);
    let ahead = 0; // the branch's own commits since it forked or last merged, not its syncs
    for (let id: string | null = b.head; id !== null && id !== base.point; ) {
      const c = this.commitRow(id);
      if (c.parent2 === null || this.commitRow(c.parent2).branch !== b.parent) ahead++;
      id = c.parent;
    }
    const behind = this.since(b.parent, base.commit).commits;
    let conflicts: ConflictJson[] = [];
    if (behind) {
      const blocking: Conflict[] = [];
      rebase(this.stateAt(base.commit), this.since(b.parent, base.commit).ops, base.net, (c) => (blocking.push(c), "theirs"));
      const h = this.head(name);
      conflicts = blocking.map((c) => conflictJson(c, h));
    }
    return { branch: b, behind, ahead, conflicts };
  }

  /**
   * Bring the parent's changes into a branch (DESIGN §8.6): the branch's net change is
   * rebased onto the parent's head and validated, and committed on the branch with the
   * parent's head as second parent. Conflicts are settled by `resolutions`, with mine
   * the branch's side.
   */
  sync(name: string, actor: string, opts: { resolutions?: Resolutions } = {}): Synced {
    const b = this.liveBranch(name);
    if (b.parent === null) throw new RepoError("bad-request", `${name} has no parent to sync from`);
    const out = this.db.tx(() => this.syncInTx(b, actor, opts.resolutions ?? {}));
    return { commit: out?.commit ?? null, dropped: out?.dropped ?? [] };
  }

  /**
   * Merge a branch into its parent (DESIGN §8.6). If the parent has moved on, the branch
   * is synced first (in the same step, with the same resolutions). The merge commit, on
   * the parent with the branch's head as second parent, is then the branch's net change,
   * and leaves the parent as the branch is. Refused with nothing to merge, unsettled
   * conflicts or validation errors.
   */
  merge(name: string, actor: string, opts: { message?: string; resolutions?: Resolutions } = {}): Merged {
    const b = this.liveBranch(name);
    if (b.parent === null) throw new RepoError("bad-request", `${name} has no parent to merge into`);
    const p = this.liveBranch(b.parent);
    if (this.base(name).net.length === 0) throw new RepoError("state", `${name} has no changes to merge into ${p.name}`);
    const out = this.db.tx(() => {
      const synced = this.syncInTx(b, actor, opts.resolutions ?? {});
      const head = this.branch(name).head;
      const { net } = this.base(name);
      const s = this.head(name);
      const v = s.validate();
      if (v.errors) throw new RepoError("invalid", `Merging ${name} would leave ${v.errors} validation error${v.errors === 1 ? "" : "s"} on ${p.name}`, { validation: v });
      const parentHead = this.branch(p.name).head;
      const merge = this.addCommit(p.name, parentHead, head, null, actor, opts.message ?? `Merge ${name} into ${p.name}`, net, s.doc);
      this.setBase(name, merge.id, head, []);
      this.emit(() => ({ type: "head", branch: p.name, commit: merge, by: actor }));
      return { synced, merge, doc: s.doc };
    });
    this.remember(out.merge.id, cloneDoc(out.doc)); // the parent's project moves on to it when next read (headEntry)
    return { sync: out.synced?.commit ?? null, merge: out.merge, dropped: out.synced?.dropped ?? [] };
  }

  /** Sync inside a transaction. Null when the branch is up to date with its parent. */
  private syncInTx(b: BranchInfo, actor: string, resolutions: Resolutions): Synced | null {
    const parent = this.liveBranch(b.parent!);
    const base = this.base(b.name);
    if (base.commit === parent.head) return null;
    const theirs = this.since(parent.name, base.commit).ops;
    const blocking: Conflict[] = [];
    // The branch's net change onto the parent's head: what the branch then holds.
    const r = rebase(this.stateAt(base.commit), theirs, base.net, (c) => {
      const side = resolutions[conflictId(c)];
      if (side === "mine" || side === "theirs") return side;
      blocking.push(c);
      return "theirs";
    });
    if (blocking.length) throw conflictError(blocking, this.head(b.name));
    // The sync commit applies to the branch's head: the parent's changes rebased over the
    // branch's, as if they were a task landing on it, with the parent counted as landed
    // first, so ties go as they did above. Moves and renames can still come out a little
    // different that way round; reconcile adds the few ops that say what's left. Only if
    // it can't (the schema differs) does the commit take the long way: undo the branch's
    // net change, apply the parent's, then the branch's rebased.
    const flip = (s: Side | undefined): Side => (s === "theirs" ? "mine" : s === "mine" ? "theirs" : "mine");
    const { ops, route } = this.across(() => this.stateAt(base.commit), base.net, theirs, (c) => flip(resolutions[conflictId(c, true)]), r.state, r.ops);
    // Validated on the branch's project, moved on by the commit's ops (and back, if refused).
    const s = this.head(b.name);
    const back = s.project.apply(ops);
    let commit: CommitInfo;
    try {
      const v = s.validate();
      if (v.errors) throw new RepoError("invalid", `Syncing ${b.name} from ${parent.name} would leave ${v.errors} validation error${v.errors === 1 ? "" : "s"}`, { validation: v });
      this.syncRoutes[route]++;
      commit = this.addCommit(b.name, b.head, parent.head, null, actor, `Sync ${b.name} from ${parent.name}`, ops, r.state, false);
    } catch (e) {
      s.project.apply(back);
      throw e;
    }
    this.emit(() => ({ type: "head", branch: b.name, commit, by: actor }));
    this.setBase(b.name, parent.head, base.point, r.ops);
    // Its project is at the new head now: if the transaction is rolled back after all, it's
    // built again (its own) or shown again (shown on its parent's), as it isn't at the head.
    this.atNewHead(b.name, s, [back]);
    this.remember(commit.id, cloneDoc(r.state));
    return { commit, dropped: r.conflicts.filter((c) => c.kind === "op").map((c) => conflictJson(c)) };
  }

  private base(name: string): { commit: string; point: string; net: Op[] } {
    const r = this.db.one<{ base_commit: string | null; base_point: string | null; net: string }>("SELECT base_commit, base_point, net FROM branches WHERE name = ?", name)!;
    return { commit: r.base_commit!, point: r.base_point!, net: JSON.parse(r.net) as Op[] };
  }

  private setBase(name: string, commit: string, point: string, net: Op[]): void {
    this.db.run("UPDATE branches SET base_commit = ?, base_point = ?, net = ? WHERE name = ?", commit, point, JSON.stringify(net), name);
  }

  /** Archive a branch: it is kept, but can't be changed. */
  /** Bring a discarded branch back: it can be read and changed again. */
  restoreBranch(name: string, actor: string | null = null): BranchInfo {
    const b = this.branch(name);
    if (!b.archived) throw new RepoError("state", `Branch ${name} isn't discarded`);
    this.db.tx(() => {
      this.db.run("UPDATE branches SET archived = 0 WHERE name = ?", name);
      if (actor) this.db.audit(actor, "branch.restore", { name });
    });
    // To those watching branches, it's as if made again.
    this.emit(() => ({ type: "branch", branch: this.branch(name), change: "created", by: actor }));
    return this.branch(name);
  }

  discardBranch(name: string, actor: string | null = null): BranchInfo {
    if (name === "main") throw new RepoError("bad-request", "main can't be discarded");
    this.liveBranch(name);
    this.db.tx(() => {
      this.db.run("UPDATE branches SET archived = 1 WHERE name = ?", name);
      if (actor) this.db.audit(actor, "branch.discard", { name });
    });
    this.heads.delete(name);
    this.emit(() => ({ type: "branch", branch: this.branch(name), change: "discarded", by: actor }));
    return this.branch(name);
  }

  // ------------------------------------------------------------ commits

  commit(id: string): CommitInfo {
    return commitInfo(this.commitRow(this.resolveCommit(id)));
  }

  /** A commit's full ID from its ID or a unique start of it (4 characters or more), as a log shows it. */
  resolveCommit(id: string): string {
    if (this.db.one("SELECT 1 FROM commits WHERE id = ?", id)) return id;
    if (!/^[0-9a-f]{4,}$/.test(id)) throw new RepoError("not-found", `No commit ${id}`);
    const rows = this.db.all<{ id: string }>("SELECT id FROM commits WHERE id LIKE ? LIMIT 2", `${id}%`);
    if (!rows.length) throw new RepoError("not-found", `No commit ${id}`);
    if (rows.length > 1) throw new RepoError("bad-request", `Commit ${id} is ambiguous: give more of its ID`);
    return rows[0]!.id;
  }

  /** A branch's commits, newest first, following first parents. */
  log(branch: string, limit = 50): CommitInfo[] {
    const out: CommitInfo[] = [];
    for (let id: string | null = this.branch(branch).head; id !== null && out.length < limit; ) {
      const r = this.commitRow(id);
      out.push(commitInfo(r));
      id = r.parent;
    }
    return out;
  }

  /** The ops a commit applied to its first parent. */
  commitOps(id: string): Op[] {
    this.commitRow(id);
    return this.db.all<{ op: string }>("SELECT op FROM commit_ops WHERE commit_id = ? ORDER BY seq", id).map((r) => JSON.parse(r.op) as Op);
  }

  /**
   * The document at a commit. A fresh copy, from the first of: one kept at it or before it, and
   * the ops since; one kept after it, taken back by the inverses of the commits between
   * (backFrom); its nearest snapshot before it, and the ops since. A snapshot of a large
   * project takes seconds to read (15 s at 2M rows), so it's the last resort.
   */
  stateAt(id: string): Doc {
    const chain: string[] = [];
    let doc: Doc | undefined;
    let snapAt: string | null = null;
    for (let c: string | null = id; c !== null; ) {
      const cached = this.docs.get(c);
      if (cached) {
        doc = cloneDoc(cached);
        break;
      }
      if (hasSnapshot(this.db, c)) {
        snapAt = c;
        break;
      }
      chain.push(c);
      c = this.commitRow(c).parent;
    }
    if (!doc) {
      const back = this.backFrom(id);
      if (back) {
        this.remember(id, cloneDoc(back));
        return back;
      }
      if (snapAt === null) throw new Error(`Commit ${id} has no snapshot to start from`);
      doc = readSnapshot(this.db, snapAt)!;
    }
    for (const c of chain.reverse()) applyOps(doc, this.commitOps(c));
    this.remember(id, cloneDoc(doc), snapAt !== null);
    return doc;
  }

  /**
   * The document at a commit from one kept at a later commit on its line (first parents),
   * taken back by the commits' inverses, last first; null if none is, within BACK_OPS ops, with
   * every inverse between stored.
   */
  private backFrom(id: string): Doc | null {
    const depth = this.commitRow(id).depth;
    for (const k of [...this.docs.keys()].reverse()) {
      const inverses: Op[][] = [];
      let n = 0;
      let c: string | null = k;
      while (c !== null && c !== id) {
        const row = this.commitRow(c);
        if (row.depth <= depth) break;
        const inv = this.db.one<{ ops: string }>("SELECT ops FROM commit_inverses WHERE commit_id = ?", c);
        if (!inv) break;
        const ops = JSON.parse(inv.ops) as Op[];
        if ((n += ops.length) > BACK_OPS) break;
        inverses.push(ops);
        c = row.parent;
      }
      if (c !== id) continue;
      const doc = cloneDoc(this.docs.get(k)!);
      for (const ops of inverses) applyOps(doc, ops);
      return doc;
    }
    return null;
  }

  /** The project at a branch's head, for reading. Don't write to it. */
  head(branch: string): Sapwood {
    const p = this.place(branch);
    this.go(p.h, p.steps);
    return p.h.s;
  }

  /** A branch head's export, kept until the head moves. */
  headExport(branch: string, allowInvalid: boolean, skipPlugins = false): Promise<ExportFile[]> {
    const p = this.place(branch);
    this.go(p.h, p.steps);
    const key = `${p.steps.map((g) => g.key).join("|")}|${allowInvalid ? "any" : "valid"}|${skipPlugins ? "plain" : ""}`;
    let files = p.h.exports.get(key);
    if (!files) {
      const exports = p.h.exports;
      files = this.exportOf(p.h.s, { branch, commit: this.branch(branch).head, allowInvalid, skipPlugins });
      exports.set(key, files);
      files.catch(() => exports.get(key) === files && exports.delete(key)); // a failure isn't kept
    }
    return files;
  }

  /**
   * A project's export, its export plugins run from the server's plugins folder (§10.4). The
   * project's files are made at once; only the plugins run later.
   */
  exportOf(s: Sapwood, opts: ExportOptions): Promise<ExportFile[]> {
    try {
      return this.plugins ? s.exportWith(this.plugins, opts) : Promise.resolve(s.export(opts));
    } catch (e) {
      return Promise.reject(e);
    }
  }

  /**
   * An entity's history on a branch (DESIGN §8.7), newest first: each commit that changed it,
   * with the entity as it was before and after (null where it wasn't there). Followed by ID
   * through renames and moves; the first commit, if it's there from the start.
   */
  entityHistory(branch: string, id: string, limit = 50, from?: string): History<EntityChange> {
    const get = (s: Sapwood, eid: string): EntityJson | null => {
      try {
        return s.get(eid);
      } catch (e) {
        if (e instanceof ApiError) return null;
        throw e;
      }
    };
    if (from !== undefined) return this.olderEntityHistory(branch, id, limit, from, get);
    let cur = id; // its ID where the project is: followed back through renames
    return this.recent(branch, limit, {
      keys: () => [entityHistoryKey(cur), HISTORY_ALL],
      read: (s) => get(s, cur),
      back: (ops) => {
        for (let i = ops.length - 1; i >= 0; i--) {
          const op = ops[i]!;
          if (op.kind === "renameId" && op.to === cur) cur = op.from;
        }
      },
      same: (a, b) => JSON.stringify(a) === JSON.stringify(b),
    });
  }

  /** entityHistory from `from` back, read the slow way: a project built at the first commit and walked forward. */
  private olderEntityHistory(branch: string, id: string, limit: number, from: string, get: (s: Sapwood, id: string) => EntityJson | null): History<EntityChange> {
    const { root, steps } = this.history(branch);
    const upTo = this.upTo(steps, root, from);
    const all = entityTouches(this.stateAt(root), steps, id).filter((t) => t.index <= upTo).reverse();
    const touches = all.slice(0, limit);
    const ids = new Map(touches.map((t) => [t.index, t]));
    const { first, at } = this.walk(root, steps, new Set(ids.keys()), (s, i, when) => (i < 0 ? get(s, idAtStart(steps, id)) : get(s, when === "before" ? ids.get(i)!.idBefore : ids.get(i)!.idAfter)));
    const out: EntityChange[] = touches.map((t) => ({ commit: this.commit(t.commit), ...at.get(t.index)! }));
    // There from the start: the first commit made it.
    const made = first !== null;
    if (out.length < limit && made) out.push({ commit: this.commit(root), before: null, after: first });
    return this.rest(out, all.length - touches.length + (made && out.length === touches.length ? 1 : 0), steps, root, touches);
  }

  /** The index in `steps` of `from` (−1: the first commit itself); a bad-request if it isn't on the branch. */
  private upTo(steps: readonly HistoryStep[], root: string, from: string): number {
    const id = this.resolveCommit(from);
    if (id === root) return -1;
    const i = steps.findIndex((s) => s.commit === id);
    if (i < 0) throw new RepoError("bad-request", `Commit ${short(id)} isn't in the branch's history`);
    return i;
  }

  /** An older history read: what's left past `limit`, and where to go on from (the commit before the oldest shown). */
  private rest<T>(changes: T[], older: number, steps: readonly HistoryStep[], root: string, shown: readonly { index: number }[]): History<T> {
    if (older <= 0) return { changes, older: 0, next: null };
    const i = shown[shown.length - 1]!.index - 1;
    return { changes, older, next: i < 0 ? root : steps[i]!.commit };
  }

  /**
   * The newest changes to something (DESIGN §8.7), read on the branch's own project: taken back
   * commit by commit by their inverses from its head, reading before and after each commit the
   * history index (commit_keys) says may have changed it, then brought forward again. Costs
   * about the ops of the commits gone back over, not a project built; past HISTORY_OPS of them
   * (or at a commit without an inverse), it stops, and says how many commits further back may
   * have changed it (`older`) and where to go on from (`next`: read the slow way).
   */
  private recent<T>(
    branch: string,
    limit: number,
    f: { keys(): string[]; read(s: Sapwood): T | null; back?(ops: readonly Op[]): void; same(a: T | null, b: T | null): boolean; atStart?(first: T): boolean },
  ): History<{ commit: CommitInfo; before: T | null; after: T | null }> {
    // The branch's line, head first, by first parents.
    const line = this.db
      .all<{ id: string }>(
        "WITH RECURSIVE line(id, parent, depth) AS (SELECT id, parent, depth FROM commits WHERE id = ? UNION ALL SELECT c.id, c.parent, c.depth FROM commits c JOIN line ON c.id = line.parent) SELECT id FROM line ORDER BY depth DESC",
        this.branch(branch).head,
      )
      .map((r) => r.id);
    const place = new Map(line.map((c, i) => [c, i]));
    const root = line.length - 1;
    /** The places on the line, from `from` back (the first commit's not among them), of the commits under its keys now. */
    const candidates = (from: number): number[] => {
      const out = new Set<number>();
      for (const k of f.keys())
        for (const r of this.db.all<{ commit_id: string }>("SELECT commit_id FROM commit_keys WHERE key = ?", k)) {
          const i = place.get(r.commit_id);
          if (i !== undefined && i >= from && i < root) out.add(i);
        }
      return [...out].sort((a, b) => a - b);
    };
    const p = this.place(branch);
    this.go(p.h, p.steps);
    const s = p.h.s;
    const step: Step = { key: `history#${++this.historySeq}`, leave: [] };
    p.h.at.push(step);
    const changes: { commit: CommitInfo; before: T | null; after: T | null }[] = [];
    let pending = candidates(0);
    let i = 0; // the project is at line[i]
    let spent = 0;
    let stopped = false;
    try {
      while (pending.length && changes.length < limit) {
        const looking = pending[0] === i;
        const after = looking ? f.read(s) : null;
        const inv = this.db.one<{ ops: string }>("SELECT ops FROM commit_inverses WHERE commit_id = ?", line[i]!);
        const ops = inv ? (JSON.parse(inv.ops) as Op[]) : null;
        if (!ops || spent + ops.length > this.historyOps) {
          stopped = true;
          break;
        }
        if (ops.length) step.leave.push(s.project.apply(ops));
        spent += ops.length;
        const keys = f.keys().join("\n");
        // Its own ops, to follow it back (a commit that renames it is always under its key).
        if (looking && f.back) f.back(this.commitOps(line[i]!));
        if (looking) {
          pending.shift();
          const before = f.read(s);
          if (!f.same(before, after)) changes.push({ commit: this.commit(line[i]!), before, after });
        }
        i++;
        if (f.keys().join("\n") !== keys) pending = candidates(i);
      }
      // Nothing left to look at: on to the first commit (what it holds is as here, but not
      // what other cells hold, so neither its values), and as it is there, it was made then.
      while (!pending.length && !stopped && changes.length < limit && i < root) {
        const inv = this.db.one<{ ops: string }>("SELECT ops FROM commit_inverses WHERE commit_id = ?", line[i]!);
        const ops = inv ? (JSON.parse(inv.ops) as Op[]) : null;
        if (!ops || spent + ops.length > this.historyOps) {
          stopped = true;
          break;
        }
        if (ops.length) step.leave.push(s.project.apply(ops));
        spent += ops.length;
        i++;
      }
      if (!pending.length && !stopped && changes.length < limit) {
        const first = f.read(s);
        if (first !== null && (f.atStart?.(first) ?? true)) changes.push({ commit: this.commit(line[root]!), before: null, after: first });
      }
    } finally {
      this.go(p.h, p.steps);
    }
    // Past what was read: the commits that may have changed it, and the first, if it wasn't reached.
    const older = pending.length + (stopped && !pending.length ? 1 : 0);
    return older ? { changes, older, next: line[i]! } : { changes, older: 0, next: null };
  }
  private historySeq = 0;

  /**
   * A cell's history on a branch (DESIGN §8.7), newest first: each commit that changed what's
   * in it (or its format), or took its row or column away, with what it held before and after
   * (null: not there). By stable IDs, so it follows the cell as rows and columns move.
   */
  cellHistory(branch: string, sheet: string, row: string, col: string, limit = 50, from?: string): History<CellChange> {
    const read = (s: Sapwood): CellState | null => {
      const sh = s.project.wb.sheets.get(sheet);
      const r = sh?.rows.posOf(row);
      const c = sh?.cols.posOf(col);
      if (!sh || r == null || c == null) return null;
      const a1 = `${numberToCol(c)}${r}`;
      const formula = s.project.engine.formula(sheet, a1);
      const v = s.project.engine.cellById(sheet, row, col).value;
      const shown = v === null ? "" : display(v);
      return { input: formula ?? shown, shown, cell: `${sh.name}!${a1}` };
    };
    if (from === undefined)
      return this.recent(branch, limit, {
        keys: () => cellHistoryKeys(sheet, row, col),
        read,
        // What's in it, not where it is: a row moved isn't a change to the cell.
        same: (a, b) => (a === null ? b === null : b !== null && a.input === b.input && a.shown === b.shown),
        atStart: (first) => first.input !== "",
      });
    // Older: the slow way, a project built at the first commit and walked forward.
    const { root, steps } = this.history(branch);
    const upTo = this.upTo(steps, root, from);
    const all = cellTouches(this.stateAt(root), steps, sheet, row, col).filter((t) => t.index <= upTo).reverse();
    const touches = all.slice(0, limit);
    const { first, at } = this.walk(root, steps, new Set(touches.map((t) => t.index)), (s) => read(s));
    const out: CellChange[] = touches.map((t) => ({ commit: this.commit(t.commit), ...at.get(t.index)! }));
    const made = first !== null && first.input !== "";
    if (out.length < limit && made) out.push({ commit: this.commit(root), before: null, after: first });
    return this.rest(out, all.length - touches.length + (made && out.length === touches.length ? 1 : 0), steps, root, touches);
  }

  /**
   * Values read along a branch's history: at its first commit, and just before and after each
   * of the steps named. One project, built at the first commit and walked forward commit by
   * commit (each an ordinary apply), rather than built anew at each.
   */
  private walk<T>(root: string, steps: readonly HistoryStep[], at: ReadonlySet<number>, read: (s: Sapwood, step: number, when: "before" | "after") => T): { first: T; at: Map<number, { before: T; after: T }> } {
    const s = built("history", () => Sapwood.fromDoc(this.stateAt(root)));
    const first = read(s, -1, "after");
    const out = new Map<number, { before: T; after: T }>();
    const last = Math.max(-1, ...at);
    for (let i = 0; i <= last; i++) {
      const before = at.has(i) ? read(s, i, "before") : undefined;
      s.project.apply(steps[i]!.ops);
      if (at.has(i)) out.set(i, { before: before as T, after: read(s, i, "after") });
    }
    return { first, at: out };
  }

  /** A branch's commits after its first, oldest first, following first parents, with their ops. */
  private history(branch: string): { root: string; steps: HistoryStep[] } {
    const ids: string[] = [];
    for (let id: string | null = this.branch(branch).head; id !== null; id = this.commitRow(id).parent) ids.push(id);
    ids.reverse();
    return { root: ids[0]!, steps: ids.slice(1).map((c) => ({ commit: c, ops: this.commitOps(c) })) };
  }

  /**
   * The project at any commit, for reading: a branch's head's own at a held head; else built, and
   * the last one built kept for a while, as a history page reads it again and again.
   */
  at(commit: string): Sapwood {
    const id = this.resolveCommit(commit);
    // At a head whose project is held already, or that's shown on a held one (one not held isn't
    // loaded for this: it would stay).
    const b = this.branch(this.commitRow(id).branch);
    if (b.head === id && (this.heads.has(b.name) || (b.parent !== null && this.heads.has(b.parent) && this.shownOn(b)))) return this.head(b.name);
    if (this.lastAt?.id !== id) {
      this.lastAt = null; // let the last go before building the next
      this.lastAt = { id, s: built(`commit ${id}`, () => Sapwood.fromDoc(this.stateAt(id))), timer: null };
    }
    const last = this.lastAt;
    if (last.timer) clearTimeout(last.timer);
    last.timer = setTimeout(() => this.lastAt === last && (this.lastAt = null), AT_KEPT_MS);
    last.timer.unref?.();
    return last.s;
  }
  private lastAt: { id: string; s: Sapwood; timer: ReturnType<typeof setTimeout> | null } | null = null;

  /** Whether a commit is in a branch's history (its first parents back from its head), looking back at most HISTORY_LOOK commits. */
  private inHistory(branch: string, commit: string): boolean {
    let id: string | null = this.branch(branch).head;
    for (let n = 0; id !== null && n < HISTORY_LOOK; n++) {
      if (id === commit) return true;
      id = this.commitRow(id).parent;
    }
    return false;
  }

  /**
   * What a commit changed against its first parent (DESIGN §8.7), for its page: only the
   * sheets its ops touch are read, each state's shape without computing it, and at most
   * `limit` entities and cells per sheet are given (DESIGN §12.4 step 5).
   */
  commitDiff(commit: string, limit = DIFF_LIMIT): DocDiff {
    const id = this.resolveCommit(commit);
    const parent = this.commitRow(id).parent;
    const after = Project.shapeOf(this.stateAt(id));
    if (parent === null) return diffProjects(Project.shapeOf(emptyDoc(after.doc.schema)), after, { limit });
    return diffProjects(Project.shapeOf(this.stateAt(parent)), after, { sheets: sheetsTouched(this.commitOps(id)), limit });
  }

  /** What a task changes against the commit it's based on, as commitDiff gives it. A landed task's is its commit's. */
  taskDiff(id: number, limit = DIFF_LIMIT): DocDiff {
    const t = this.task(id);
    if (t.state === "landed") return this.commitDiff(t.landedCommit!, limit);
    const after = this.view(id).project;
    const base = this.task(id).base; // brought up to the head, if it could be
    return diffProjects(Project.shapeOf(this.stateAt(base)), after, { sheets: sheetsTouched(this.taskOps(id)), limit });
  }

  // ------------------------------------------------------------ tasks

  task(id: number): TaskInfo {
    const r = this.db.one<TaskRow>("SELECT * FROM tasks WHERE id = ?", id);
    if (!r) throw new RepoError("not-found", `No task ${id}`);
    const counts = this.db.one<{ live: number; undone: number }>("SELECT COALESCE(SUM(undone = 0), 0) AS live, COALESCE(SUM(undone = 1), 0) AS undone FROM task_changes WHERE task = ?", id)!;
    return {
      id: r.id,
      branch: r.branch,
      owner: r.owner,
      name: r.name,
      base: r.base,
      state: r.state,
      landedCommit: r.landed_commit,
      changes: Number(counts.live),
      canUndo: r.state === "open" && Number(counts.live) > 0,
      canRedo: r.state === "open" && Number(counts.undone) > 0,
      rev: Number(r.rev),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  tasks(filter: { branch?: string; state?: TaskState; owner?: string } = {}): TaskInfo[] {
    const where: string[] = [];
    const params: string[] = [];
    for (const [k, v] of Object.entries(filter)) {
      if (v === undefined) continue;
      where.push(`${k} = ?`);
      params.push(v);
    }
    const ids = this.db.all<{ id: number }>(`SELECT id FROM tasks ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id`, ...params);
    return ids.map((r) => this.task(r.id));
  }

  /** A new task on a branch, based on its head. It becomes the owner's current task there. */
  createTask(branch: string, owner: string, name: string | null = null): TaskInfo {
    const b = this.liveBranch(branch);
    const at = now();
    const { lastInsertRowid: id } = this.db.run("INSERT INTO tasks (branch, owner, name, base, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'open', ?, ?)", b.name, owner, name, b.head, at, at);
    this.setCurrent(owner, b.name, id);
    this.taskEvent(id, "created", owner);
    return this.task(id);
  }

  /** The user's current task on a branch: the implicit working task, made on first use. */
  currentTask(branch: string, user: string, create = true): TaskInfo | null {
    const r = this.db.one<{ task: number }>("SELECT c.task FROM current_tasks c JOIN tasks t ON t.id = c.task WHERE c.user = ? AND c.branch = ? AND t.state = 'open'", user, branch);
    if (r) return this.task(r.task);
    return create ? this.createTask(branch, user) : null;
  }

  /** Make an open task its owner's current one on its branch. */
  switchTask(id: number, actor: string): TaskInfo {
    const t = this.openTask(id, actor);
    this.setCurrent(actor, t.branch, id);
    this.taskEvent(id, "switched", actor);
    return this.task(id);
  }

  renameTask(id: number, actor: string, name: string | null): TaskInfo {
    this.ownTask(id, actor);
    this.db.run("UPDATE tasks SET name = ?, updated_at = ? WHERE id = ?", name, now(), id);
    this.taskEvent(id, "named", actor);
    return this.task(id);
  }

  /** The project as the task has it, for reading. Brings an open task up to the head first, when that has no conflicts. */
  view(id: number): Sapwood {
    const t = this.task(id);
    // Landed: read by a client yet to move on to its next task. The branch's head, which holds
    // its work, while its commit is still in the head's history, rather than a project built
    // for the commit (tens of seconds, and gigabytes, on a large project).
    if (t.state === "landed") return this.inHistory(t.branch, t.landedCommit!) ? this.head(t.branch) : this.at(t.landedCommit!);
    if (t.state === "open" && t.base !== this.branch(t.branch).head) this.tryAutoRebase(t);
    return this.viewOf(this.task(id)).s;
  }

  /**
   * Make a change in a task: `fn` writes to the task's project (any `Sapwood` write) and
   * its change is recorded. A refused write changes nothing.
   */
  write<C extends Change>(id: number, actor: string, fn: (s: Sapwood) => C, opts: { rev?: number } = {}): C {
    const t = this.openTask(id, actor);
    if (t.base !== this.branch(t.branch).head) this.tryAutoRebase(t);
    const cur = this.task(id);
    this.checkRev(cur, opts.rev);
    const v = this.viewOf(cur);
    const change = fn(v.s);
    if (change.ops.length === 0) return change;
    v.record(change.inverse);
    try {
      this.db.tx(() => {
        this.db.run("DELETE FROM task_changes WHERE task = ? AND undone = 1", id);
        this.db.run("INSERT INTO task_changes (task, seq, ops, inverse, undone) VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM task_changes WHERE task = ?), ?, ?, 0)", id, id, JSON.stringify(change.ops), JSON.stringify(change.inverse));
        this.touch(id);
        this.taskEvent(id, "changed", actor);
      });
    } catch (e) {
      v.drop();
      throw e;
    }
    return change;
  }

  undo(id: number, actor: string): boolean {
    return this.undoChange(id, actor) !== null;
  }

  redo(id: number, actor: string): boolean {
    return this.redoChange(id, actor) !== null;
  }

  /** Undo the task's last change: the ops that undid it, or null when there was nothing to undo. `rev` as for write. */
  undoChange(id: number, actor: string, opts: { rev?: number } = {}): Op[] | null {
    this.checkRev(this.openTask(id, actor), opts.rev);
    const r = this.db.one<ChangeRow>("SELECT * FROM task_changes WHERE task = ? AND undone = 0 ORDER BY seq DESC LIMIT 1", id);
    if (!r) return null;
    const v = this.viewOf(this.task(id));
    const ops = JSON.parse(r.inverse) as Op[];
    v.record(v.s.project.apply(ops));
    this.db.tx(() => {
      this.db.run("UPDATE task_changes SET undone = 1 WHERE task = ? AND seq = ?", id, r.seq);
      this.touch(id);
      this.taskEvent(id, "changed", actor);
    });
    return ops;
  }

  /** Redo the task's next undone change: its ops, or null when there was nothing to redo. */
  redoChange(id: number, actor: string, opts: { rev?: number } = {}): Op[] | null {
    this.checkRev(this.openTask(id, actor), opts.rev);
    const r = this.db.one<ChangeRow>("SELECT * FROM task_changes WHERE task = ? AND undone = 1 ORDER BY seq LIMIT 1", id);
    if (!r) return null;
    const v = this.viewOf(this.task(id));
    const ops = JSON.parse(r.ops) as Op[];
    const inverse = v.s.project.apply(ops);
    v.record(inverse);
    this.db.tx(() => {
      this.db.run("UPDATE task_changes SET undone = 0, inverse = ? WHERE task = ? AND seq = ?", JSON.stringify(inverse), id, r.seq);
      this.touch(id);
      this.taskEvent(id, "changed", actor);
    });
    return ops;
  }

  private checkRev(t: TaskInfo, rev: number | undefined): void {
    if (rev !== undefined && t.rev !== rev) throw new RepoError("stale", `Task ${t.id} changed since revision ${rev} (it's at ${t.rev}): read it again`, { rev: t.rev });
  }

  taskOps(id: number): Op[] {
    this.task(id);
    return this.db.all<{ ops: string }>("SELECT ops FROM task_changes WHERE task = ? AND undone = 0 ORDER BY seq", id).flatMap((r) => JSON.parse(r.ops) as Op[]);
  }

  status(id: number): TaskStatus {
    const s = this.view(id);
    const t = this.task(id);
    let behind = 0;
    let conflicts: ConflictJson[] = [];
    if (t.state === "open" && t.base !== this.branch(t.branch).head) {
      const r = this.rebased(t, {});
      behind = r.behind;
      const h = this.head(t.branch);
      conflicts = r.blocking.map((c) => conflictJson(c, h));
    }
    // Read the task again: the head and the task may share a project (an overlay), and reading the head moved it there.
    const now = conflicts.length || behind ? this.view(id) : s;
    const v = now.tryValidate({ limit: 0 });
    if ("validating" in v) this.background.want(now);
    return { task: t, behind, conflicts, validation: "validating" in v ? v : { errors: v.errors, warnings: v.warnings } };
  }

  /**
   * Rebase a task onto its branch's head, settling conflicts by `resolutions`. Refused
   * while any conflict is unresolved. Each change stays its own undo step, and what was
   * undone is carried over, still undone, so redo goes on (`carried`, when there was any).
   */
  rebaseTask(id: number, actor: string, resolutions: Resolutions = {}): { task: TaskInfo; dropped: ConflictJson[]; carried?: Carried } {
    const t = this.openTask(id, actor);
    const head = this.branch(t.branch).head;
    if (t.base === head) return { task: t, dropped: [] };
    const r = this.rebased(t, resolutions);
    if (r.blocking.length) throw conflictError(r.blocking, this.head(t.branch));
    const undone = this.undoneOf(id);
    const path = this.pathOf(t, r, resolutions);
    const redo = this.carryRedo(t, r, path, undone);
    this.adopt(t, head, r.changes, redo.changes, path);
    this.taskEvent(id, "rebased", actor);
    const out: { task: TaskInfo; dropped: ConflictJson[]; carried?: Carried } = { task: this.task(id), dropped: r.dropped.map((c) => conflictJson(c)) };
    if (undone.length) out.carried = { task: out.task, redo: redo.changes.length, dropped: redo.dropped.map((c) => conflictJson(c, this.head(t.branch))) };
    return out;
  }

  /**
   * Land a task (DESIGN §8.4): rebase it onto the head, validate the result, and commit.
   * Refused with unresolved conflicts or validation errors, leaving the task as it was.
   */
  land(id: number, actor: string, opts: { message?: string; resolutions?: Resolutions } = {}): Landed {
    const t = this.task(id);
    if (t.state !== "open") throw new RepoError("state", `Task ${id} is ${t.state}`);
    const b = this.liveBranch(t.branch);
    let ops: Op[];
    let s: Sapwood;
    let dropped: Conflict[] = [];
    const undone = this.undoneOf(id);
    let redo: { changes: Op[][]; dropped: Conflict[] } = { changes: undone, dropped: [] };
    if (t.base === b.head) {
      ops = this.taskOps(id);
      s = this.viewOf(t).s;
    } else {
      const r = this.rebased(t, opts.resolutions ?? {});
      if (r.blocking.length) throw conflictError(r.blocking, this.head(t.branch));
      ops = r.ops;
      dropped = r.dropped;
      const path = this.pathOf(t, r, opts.resolutions ?? {});
      // The task's own project, moved onto the head, becomes the head's (it's dropped as a view
      // below); without one, the branch's, with the rebased ops applied over the head.
      s = this.moveView(t, b.head, path) ?? this.overlayOps(t, r.ops) ?? built(`landing task ${id}`, () => Sapwood.fromDoc(r.state));
      redo = this.carryRedo(t, r, path, undone);
    }
    if (ops.length === 0) throw new RepoError("state", `Task ${id} has no changes to land`);
    const v = s.validate();
    if (v.errors) throw new RepoError("invalid", `Landing task ${id} would leave ${v.errors} validation error${v.errors === 1 ? "" : "s"}`, { validation: v });
    const { commit, next } = this.db.tx(() => {
      const c = this.addCommit(b.name, b.head, null, id, actor, opts.message ?? t.name ?? `Task ${id}`, ops, s.doc);
      this.db.run("UPDATE tasks SET state = 'landed', landed_commit = ?, updated_at = ?, rev = rev + 1 WHERE id = ?", c.id, now(), id);
      const wasCurrent = this.db.one("SELECT 1 FROM current_tasks WHERE task = ? AND user = ?", id, t.owner) !== undefined;
      this.db.run("DELETE FROM current_tasks WHERE task = ?", id);
      // What was undone goes on in a new task on the landed commit, still undone.
      let next: number | null = null;
      if (redo.changes.length) {
        const at = now();
        next = Number(this.db.run("INSERT INTO tasks (branch, owner, name, base, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'open', ?, ?)", b.name, t.owner, t.name, c.id, at, at).lastInsertRowid);
        this.addUndone(next, 0, redo.changes);
        if (wasCurrent) this.setCurrent(t.owner, b.name, next);
      }
      this.emit(() => ({ type: "head", branch: b.name, commit: c, by: actor }));
      this.taskEvent(id, "landed", actor);
      if (next !== null) this.taskEvent(next, "created", actor);
      return { commit: c, next };
    });
    const was = this.views.get(id);
    this.views.delete(id);
    this.stuck.delete(id);
    if (!this.atNewHead(b.name, s, [])) this.keep(b.name, { commit: commit.id, s, read: Date.now(), cost: was?.s === s ? was.cost : this.lastCost, exports: new Map(), at: [] });
    this.remember(commit.id, cloneDoc(s.doc)); // a copy: the project's own goes on changing
    if (hasSnapshot(this.db, commit.id)) writeValues(this.db, commit.id, s.project); // the head's project is at it: save its values with it
    const out: Landed = { commit, dropped: dropped.map((c) => conflictJson(c)) };
    if (undone.length) out.carried = { task: next === null ? null : this.task(next), redo: redo.changes.length, dropped: redo.dropped.map((c) => conflictJson(c, s)) };
    return out;
  }

  /** Add undone changes after a task's `after` changes. Their inverses are worked out on redo. */
  private addUndone(task: number, after: number, changes: Op[][]): void {
    changes.forEach((ops, i) => this.db.run("INSERT INTO task_changes (task, seq, ops, inverse, undone) VALUES (?, ?, ?, '[]', 1)", task, after + i + 1, JSON.stringify(ops)));
  }

  abandon(id: number, actor: string): TaskInfo {
    this.openTask(id, actor);
    this.stuck.delete(id);
    this.db.run("UPDATE tasks SET state = 'abandoned', updated_at = ?, rev = rev + 1 WHERE id = ?", now(), id);
    this.db.run("DELETE FROM current_tasks WHERE task = ?", id);
    this.views.delete(id);
    this.taskEvent(id, "abandoned", actor);
    return this.task(id);
  }

  /** Reopen an abandoned task, as its owner's current one. */
  reopen(id: number, actor: string): TaskInfo {
    const t = this.ownTask(id, actor);
    if (t.state !== "abandoned") throw new RepoError("state", `Task ${id} is ${t.state}, not abandoned`);
    this.liveBranch(t.branch);
    this.db.run("UPDATE tasks SET state = 'open', updated_at = ?, rev = rev + 1 WHERE id = ?", now(), id);
    this.setCurrent(actor, t.branch, id);
    this.taskEvent(id, "reopened", actor);
    return this.task(id);
  }

  // ------------------------------------------------------------ revert and restore

  /**
   * Revert a commit (DESIGN §8.7): a new task, the actor's current one on the branch, whose
   * one change is the commit's inverse. It is based on the commit itself and rebased onto
   * the head like any task, so later changes to the same cells come up as conflicts to
   * settle before it lands. The commit must be on the branch (its first parents).
   */
  revert(commitId: string, actor: string, opts: { branch?: string } = {}): TaskStatus {
    const c = this.commitRow(this.resolveCommit(commitId));
    const branch = opts.branch ?? c.branch;
    this.liveBranch(branch);
    if (c.parent === null) throw new RepoError("bad-request", "The first commit can't be reverted");
    this.onBranch(branch, c.id);
    const inverse = applyOps(this.stateAt(c.parent), this.commitOps(c.id));
    if (!inverse.length) throw new RepoError("state", `Commit ${short(c.id)} changed nothing`);
    const t = this.taskWith(branch, actor, `Revert "${c.message}"`, c.id, inverse);
    return this.status(t.id);
  }

  /**
   * Restore a branch to an earlier commit on it (DESIGN §8.7): a new task, the actor's
   * current one there, whose one change takes the head back to that commit's state
   * exactly. The change says the difference plainly (rows removed, cells set back) rather
   * than undoing every commit since, one by one, when it can.
   */
  restore(branch: string, commitId: string, actor: string): TaskStatus {
    const b = this.liveBranch(branch);
    const c = this.commitRow(this.resolveCommit(commitId));
    this.onBranch(branch, c.id);
    if (c.id === b.head) throw new RepoError("state", `${branch} is already at ${short(c.id)}`);
    const target = this.stateAt(c.id);
    const ops = reconcile(this.stateAt(b.head), target) ?? applyOps(this.stateAt(c.id), this.since(branch, c.id).ops);
    if (!ops.length) throw new RepoError("state", `${branch} is already as it was at ${short(c.id)}`);
    const t = this.taskWith(branch, actor, `Restore to ${short(c.id)} "${c.message}"`, b.head, ops);
    return this.status(t.id);
  }

  /** A new open task on a branch, based on `base`, with one change. The owner's current task there. */
  private taskWith(branch: string, owner: string, name: string, base: string, ops: Op[]): TaskInfo {
    const inverse = applyOps(this.stateAt(base), ops);
    const id = this.db.tx(() => {
      const at = now();
      const { lastInsertRowid: id } = this.db.run("INSERT INTO tasks (branch, owner, name, base, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'open', ?, ?)", branch, owner, name, base, at, at);
      this.db.run("INSERT INTO task_changes (task, seq, ops, inverse, undone) VALUES (?, 1, ?, ?, 0)", id, JSON.stringify(ops), JSON.stringify(inverse));
      this.setCurrent(owner, branch, id);
      this.taskEvent(id, "created", owner);
      return id;
    });
    return this.task(id);
  }

  /** Refuse a commit that isn't on the branch's line of first parents. */
  private onBranch(branch: string, id: string): void {
    for (let c: string | null = this.branch(branch).head; c !== null; c = this.commitRow(c).parent) if (c === id) return;
    throw new RepoError("bad-request", `Commit ${short(id)} isn't on ${branch}`);
  }

  // ------------------------------------------------------------ inside

  private commitRow(id: string): CommitRow {
    const r = this.db.one<CommitRow>("SELECT * FROM commits WHERE id = ?", id);
    if (!r) throw new RepoError("not-found", `No commit ${id}`);
    return r;
  }

  private liveBranch(name: string): BranchInfo {
    const b = this.branch(name);
    if (b.archived) throw new RepoError("state", `Branch ${name} is discarded`);
    return b;
  }

  private ownTask(id: number, actor: string): TaskInfo {
    const t = this.task(id);
    if (t.owner !== actor) throw new RepoError("forbidden", `Task ${id} is ${t.owner}'s`);
    return t;
  }

  private openTask(id: number, actor: string): TaskInfo {
    const t = this.ownTask(id, actor);
    if (t.state !== "open") throw new RepoError("state", `Task ${id} is ${t.state}`);
    return t;
  }

  private setCurrent(user: string, branch: string, task: number): void {
    this.db.run("INSERT INTO current_tasks (user, branch, task) VALUES (?, ?, ?) ON CONFLICT (user, branch) DO UPDATE SET task = excluded.task", user, branch, task);
  }

  private touch(id: number): void {
    this.db.run("UPDATE tasks SET updated_at = ?, rev = rev + 1 WHERE id = ?", now(), id);
  }

  /**
   * A branch's own project at its head, held or built. A head that has moved is caught up
   * with by the ops landed since (or, past MOVE_OPS or off its history, built again), after
   * leaving what it showed over the old one; at a head that hasn't, what it shows is kept.
   */
  private headEntry(branch: string): HeadEntry {
    const head = this.branch(branch).head;
    let h = this.heads.get(branch);
    if (h && h.commit !== head) {
      this.go(h, []);
      let ops: Op[] | null;
      try {
        ops = this.since(branch, h.commit).ops;
      } catch {
        ops = null; // not on the branch's history (a transaction rolled back)
      }
      if (ops && ops.length <= MOVE_OPS) {
        h.s.project.apply(ops);
        h.commit = head;
        h.exports = new Map();
      } else h = undefined;
    }
    if (!h) {
      const from = performance.now();
      const s = built(`branch ${branch}'s head`, () => this.build(head));
      const entry: HeadEntry = { commit: head, s, read: Date.now(), cost: (this.lastCost = performance.now() - from), exports: new Map(), at: [] };
      this.keep(branch, entry);
      if (!this.docs.has(head)) this.remember(head, cloneDoc(s.doc)); // so the next commit's inverse can be stored
      // Built with no checks saved: validated in the background, and its checks saved with the
      // snapshot it's at, if it's still there (and showing its head) by then.
      this.background.want(entry.s, {
        done: () => {
          if (this.db.open && this.heads.get(branch) === entry && entry.at.length === 0 && hasSnapshot(this.db, entry.commit) && !hasChecks(this.db, entry.commit)) writeValues(this.db, entry.commit, entry.s.project);
        },
      });
      h = entry;
    }
    return h;
  }

  /**
   * Where a branch's head is shown: on its own project; or, for a branch with none, forked
   * from one that has one (or the root) and changed little since, on that one's (shownOn).
   */
  private place(branch: string): Place {
    if (!this.heads.has(branch)) {
      const b = this.branch(branch);
      const on = b.parent === null ? null : this.shownOn(b);
      if (on) return on;
    }
    return { h: this.headEntry(branch), steps: [] };
  }

  /**
   * A branch shown on its parent's project, rather than one of its own (tens of seconds and
   * gigabytes on a large project): the parent's head taken back to the branch's base (where
   * it forked, or last synced or merged), then forward by the branch's net change. Null when
   * that's past OVERLAY_OPS, or the parent has no project of its own and isn't the root.
   */
  private shownOn(b: BranchInfo): Place | null {
    const p = this.branch(b.parent!);
    if (p.parent !== null && !this.heads.has(p.name)) return null;
    const key = this.branchKey(b, p);
    const r = this.route(key, () => {
      const base = this.base(b.name);
      const back = this.backTo(p.name, base.commit);
      return back && [back, base.net];
    });
    return r && { h: this.headEntry(p.name), steps: [{ key, ops: () => r.ops, salt: "" }] };
  }

  /** What a branch shown on its parent's project is called there: its head, at its parent's head (both are needed to say where it is). */
  private branchKey(b: BranchInfo, p = this.branch(b.parent!)): string {
    return `b${b.name}@${b.head}@${p.head}`;
  }

  /** The ops that take a branch's head back to an earlier commit in its history; null if it isn't in it, or is past OVERLAY_OPS back. */
  private backTo(branch: string, commit: string): Op[] | null {
    if (this.branch(branch).head === commit) return [];
    let ops: Op[];
    try {
      ops = this.since(branch, commit).ops;
    } catch {
      return null;
    }
    if (ops.length > this.overlayLimit) return null;
    return applyOps(this.stateAt(commit), ops);
  }

  /** Ops between two commits, by `key`, worked out by `make` once (and kept, the last ROUTES_KEPT); null if there's no way, or it's past OVERLAY_OPS. */
  private route(key: string, make: () => Op[][] | null): { ops: Op[][]; size: number } | null {
    let r = this.routes.get(key);
    if (r === undefined) {
      const ops = make();
      const size = ops ? ops.reduce((n, o) => n + o.length, 0) : 0;
      r = ops && size <= this.overlayLimit ? { ops, size } : null;
    } else this.routes.delete(key);
    this.routes.set(key, r);
    while (this.routes.size > ROUTES_KEPT) this.routes.delete(this.routes.keys().next().value!);
    return r;
  }

  /**
   * A project at a commit, built at its nearest snapshot from the values and checks saved with
   * it (saving the values, if it has none, for next time), then brought forward by the commits
   * since: the values spare working out every formula, the checks reading every row to
   * validate (DESIGN §12.4 steps 3 and 4). Past MOVE_OPS since, built from the commit's
   * document.
   */
  private build(id: string): Sapwood {
    const chain: string[] = [];
    let c: string | null = id;
    while (c !== null && !hasSnapshot(this.db, c)) {
      chain.push(c);
      c = this.commitRow(c).parent;
    }
    if (c === null) return Sapwood.fromDoc(this.stateAt(id)); // (which says what's wrong)
    const ops: Op[] = [];
    for (const x of chain.reverse()) {
      for (const op of this.commitOps(x)) ops.push(op);
      if (ops.length > MOVE_OPS) return Sapwood.fromDoc(this.stateAt(id));
    }
    const saved = readValues(this.db, c);
    const s = Sapwood.fromDoc(this.stateAt(c), saved?.values);
    if (saved?.checks) restoreChecks(s.project, saved.checks);
    if (!saved) writeValues(this.db, c, s.project, { checks: false }); // the checks once validated (headEntry)
    if (ops.length) s.project.apply(ops);
    return s;
  }

  /**
   * Put a branch's project, at its head, at `steps` over it: the steps it's at already are
   * kept, the rest left (last first), and the new ones taken. Switching costs about the ops
   * of the steps left and taken.
   */
  private go(h: HeadEntry, steps: Go[]): void {
    h.read = Date.now();
    let keep = 0;
    while (keep < h.at.length && keep < steps.length && h.at[keep]!.key === steps[keep]!.key) keep++;
    while (h.at.length > keep) {
      const step = h.at[h.at.length - 1]!;
      for (let i = step.leave.length - 1; i >= 0; i--) h.s.project.apply(step.leave[i]!);
      h.at.pop();
    }
    for (let i = keep; i < steps.length; i++) {
      const g = steps[i]!;
      h.s.project.wb.idSalt = g.salt;
      const step: Step = { key: g.key, leave: [] };
      h.at.push(step);
      try {
        for (const ops of g.ops()) if (ops.length) step.leave.push(h.s.project.apply(ops));
      } catch (e) {
        this.go(h, []);
        throw e;
      }
    }
    h.s.project.wb.idSalt = steps.length ? steps[steps.length - 1]!.salt : "";
  }

  /**
   * A task's project: its own, if it has one on its base; else its branch's, at the task
   * (overlay), unless that's past OVERLAY_OPS; else a new one of its own.
   */
  private viewOf(t: TaskInfo): View {
    let own = this.views.get(t.id);
    if (!own || own.base !== t.base) {
      const h = this.overlay(t);
      if (h) return { base: t.base, s: h.s, record: (inv) => h.at[h.at.length - 1]!.leave.push(inv), drop: () => this.go(h, []) };
      const from = performance.now();
      const s = built(`task ${t.id}`, () => {
        const s = taskProject(this.stateAt(t.base), t.id);
        const ops = this.taskOps(t.id);
        if (ops.length) s.project.apply(ops);
        return s;
      });
      own = { base: t.base, s, read: 0, cost: (this.lastCost = performance.now() - from) };
      this.views.set(t.id, own);
      this.armSweep();
    }
    own.read = Date.now();
    return { base: own.base, s: own.s, record: () => {}, drop: () => this.views.delete(t.id) };
  }

  /**
   * The branch's project at a task: the task's ops over the branch's head; or, for a task
   * behind it that couldn't be brought up to it (a conflict), over the head taken back to the
   * task's base. Null past OVERLAY_OPS (the task's ops and those back, together).
   */
  private overlay(t: TaskInfo): HeadEntry | null {
    const p = this.place(t.branch);
    const key = `t${t.id}@${t.base}`;
    const at = p.h.at;
    if (at.length === p.steps.length + 1 && at[at.length - 1]!.key === key && p.steps.every((g, i) => at[i]!.key === g.key)) return p.h;
    const ops = this.taskOps(t.id);
    if (ops.length > this.overlayLimit) return null;
    const head = this.branch(t.branch).head;
    let back: Op[] = [];
    if (t.base !== head) {
      const r = this.route(`${t.branch}@${head}<${t.base}`, () => {
        const b = this.backTo(t.branch, t.base);
        return b && [b];
      });
      if (!r || r.size + ops.length > this.overlayLimit) return null;
      back = r.ops[0]!;
    }
    this.views.delete(t.id);
    this.go(p.h, [...p.steps, { key, ops: () => [back, ops], salt: `${t.id}_` }]);
    return p.h;
  }

  /**
   * The branch's project with ops over its head, for a task being landed after a rebase (it's at
   * the task, but not as the task is stored, so no later read takes it for the task). Null past
   * OVERLAY_OPS.
   */
  private overlayOps(t: TaskInfo, ops: Op[]): Sapwood | null {
    if (ops.length > this.overlayLimit) return null;
    const p = this.place(t.branch);
    this.go(p.h, [...p.steps, { key: `t${t.id}@(rebased)#${++this.rebasedSeq}`, ops: () => [ops], salt: `${t.id}_` }]);
    return p.h.s;
  }
  private rebasedSeq = 0;

  /** Hold a branch's own project, to be let go once idle (unless it's the root's). */
  private keep(branch: string, h: HeadEntry): void {
    this.heads.set(branch, h);
    this.armSweep();
  }

  /**
   * Let go of projects of branches' and tasks' own unread for long enough (keptFor: longer the
   * longer they take to build; not the root branch's,
   * nor one being validated in the background): they're built again from what's stored when
   * next read. How many were let go.
   */
  evictIdle(at = Date.now()): number {
    let n = 0;
    for (const [name, h] of this.heads) {
      if (at - h.read < keptFor(h.cost) || this.background.has(h.s)) continue;
      const b = this.db.one<{ parent: string | null }>("SELECT parent FROM branches WHERE name = ?", name);
      if (b && b.parent === null) continue;
      this.heads.delete(name);
      n++;
    }
    for (const [id, v] of this.views) {
      if (at - v.read < keptFor(v.cost) || this.background.has(v.s)) continue;
      this.views.delete(id);
      n++;
    }
    return n;
  }

  /** Check for idle projects now and then while there are any that could be let go. */
  private armSweep(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setTimeout(() => {
      this.sweepTimer = null;
      if (!this.db.open) return;
      this.evictIdle();
      if (this.views.size || this.heads.size > 1) this.armSweep(); // the root's aside, some may yet go
    }, SWEEP_MS);
    this.sweepTimer.unref?.();
  }

  /**
   * A branch's project `s` was moved to the branch's new head (a land or a sync), with
   * `leave` as well as what it was at to take it back: it now shows that head. Its own project,
   * at its head; or its parent's, at the branch. False if `s` is neither (a task's own
   * project, or one built for the land).
   */
  private atNewHead(branch: string, s: Sapwood, leave: Op[][]): boolean {
    const own = this.heads.get(branch);
    if (own && own.s === s) {
      own.commit = this.branch(branch).head;
      own.at = [];
      own.exports = new Map();
      s.project.wb.idSalt = "";
      return true;
    }
    const b = this.branch(branch);
    const p = b.parent === null ? undefined : this.heads.get(b.parent);
    if (!p || p.s !== s || !p.at.length) return false;
    p.at = [{ key: this.branchKey(b), leave: [...p.at.flatMap((st) => st.leave), ...leave] }];
    s.project.wb.idSalt = "";
    return true;
  }

  /**
   * Keep a commit's document, the last used first to go: past DOC_CACHE, only bases (and branch
   * heads, which the next commit's inverse is worked out from); past WHOLE_KEPT_MAX read from a
   * snapshot, or DOC_KEPT_MAX in all, the least recently used, bases or not.
   */
  private remember(commit: string, doc: Doc, whole = false): void {
    this.docs.delete(commit);
    this.docs.set(commit, doc);
    if (whole) this.whole.add(commit);
    else this.whole.delete(commit);
    const drop = (k: string) => (this.docs.delete(k), this.whole.delete(k));
    for (const k of [...this.whole]) {
      if (this.whole.size <= this.wholeKept) break;
      if (k !== commit) drop(k);
    }
    if (this.docs.size <= DOC_CACHE) return;
    const keep = this.basesInUse();
    for (const r of this.db.all<{ head: string }>("SELECT head FROM branches WHERE archived = 0")) keep.add(r.head);
    for (const k of [...this.docs.keys()]) {
      if (this.docs.size <= DOC_CACHE) break;
      if (k !== commit && !keep.has(k)) drop(k);
    }
    for (const k of [...this.docs.keys()]) {
      if (this.docs.size <= this.docsKept) break;
      if (k !== commit) drop(k);
    }
  }

  /** The commits open tasks and branches are based on. */
  private basesInUse(): Set<string> {
    const out = new Set<string>();
    for (const r of this.db.all<{ base: string }>("SELECT DISTINCT base FROM tasks WHERE state = 'open'")) out.add(r.base);
    for (const r of this.db.all<{ base_commit: string }>("SELECT base_commit FROM branches WHERE archived = 0 AND base_commit IS NOT NULL")) out.add(r.base_commit);
    return out;
  }

  /** The ops landed on the branch since `base`, in order, and how many commits that is. */
  private since(branch: string, base: string): { ops: Op[]; commits: number } {
    const ids: string[] = [];
    for (let id: string | null = this.branch(branch).head; id !== base; ) {
      if (id === null) throw new Error(`Commit ${base} isn't on branch ${branch}`);
      ids.push(id);
      id = this.commitRow(id).parent;
    }
    return { ops: ids.reverse().flatMap((id) => this.commitOps(id)), commits: ids.length };
  }

  /** The branch's head, and the ops of each commit landed on it since `base`, oldest first, as JSON; null if `base` isn't on it (any more). */
  opsSince(branch: string, base: string): { head: string; ops: string[] } | null {
    const head = this.branch(branch).head;
    const ops: string[] = [];
    for (let id: string | null = head; id !== base; id = this.commitRow(id).parent) {
      if (id === null) return null;
      ops.push(`[${this.db.all<{ op: string }>("SELECT op FROM commit_ops WHERE commit_id = ? ORDER BY seq", id).map((r) => r.op).join(",")}]`);
    }
    return { head, ops: ops.reverse() };
  }

  /** The last commit of a branch stored whole. */
  lastSnapshot(branch: string): string {
    for (let id: string | null = this.branch(branch).head; id !== null; id = this.commitRow(id).parent) if (hasSnapshot(this.db, id)) return id;
    throw new Error(`Branch ${branch} has no snapshot`);
  }

  private rebased(t: TaskInfo, resolutions: Resolutions): Rebased {
    const theirs = this.since(t.branch, t.base);
    const blocking: Conflict[] = [];
    const changes = this.db.all<{ ops: string }>("SELECT ops FROM task_changes WHERE task = ? AND undone = 0 ORDER BY seq", t.id).map((r) => JSON.parse(r.ops) as Op[]);
    const r = rebase(this.stateAt(t.base), theirs.ops, changes.flat(), (c) => {
      const side = resolutions[conflictId(c)];
      if (side === "mine" || side === "theirs") return side;
      blocking.push(c);
      return "theirs";
    });
    return { ops: r.ops, changes: regroup(changes, r.ops, r.origins), live: changes, theirs: theirs.ops, state: r.state, behind: theirs.commits, blocking, dropped: r.conflicts.filter((c) => c.kind === "op") };
  }

  /** The task's undone changes, in redo order. */
  private undoneOf(id: number): Op[][] {
    return this.db.all<{ ops: string }>("SELECT ops FROM task_changes WHERE task = ? AND undone = 1 ORDER BY seq", id).map((r) => JSON.parse(r.ops) as Op[]);
  }

  /**
   * Carry a task's undone changes onto the state it was rebased to, still undone. They were
   * made on top of its changes in effect, so they're rebased over the ops that take the
   * task's own state to the rebased one: what landed since, brought across its changes as a
   * sync commit brings the parent's across a branch. Where an undone change meets the
   * head's changes, the head's stand, and the rest of it no longer applies: dropped, and
   * reported. With nothing landed since, they're carried exactly.
   */
  private carryRedo(t: TaskInfo, r: Rebased, path: () => Op[], undone: Op[][]): { changes: Op[][]; dropped: Conflict[] } {
    if (!undone.length || !r.theirs.length) return { changes: undone, dropped: [] };
    const mine = this.stateAt(t.base);
    applyOps(mine, r.live.flat());
    const c = rebase(mine, path(), undone.flat());
    return { changes: regroupRedo(undone, c.ops, c.origins), dropped: c.conflicts };
  }

  /**
   * The ops that take a task's own state (its base plus its changes) to its rebase onto
   * the head, `r.state`: what landed since, brought across its changes. Worked out once,
   * when first asked for.
   */
  private pathOf(t: TaskInfo, r: Rebased, resolutions: Resolutions): () => Op[] {
    let ops: Op[] | undefined;
    const flip = (s: Side | undefined): Side => (s === "theirs" ? "mine" : s === "mine" ? "theirs" : "mine");
    return () => (ops ??= r.theirs.length ? this.across(() => this.stateAt(t.base), r.live.flat(), r.theirs, (c) => flip(resolutions[conflictId(c, true)]), r.state, r.ops).ops : []);
  }

  /**
   * The task's project moved onto its rebase: the one it has, with `path` applied, which
   * recalculates only what that touches, rather than a new one built from the document.
   * Null when it has none to move (none built yet, or on another base).
   */
  private moveView(t: TaskInfo, head: string, path: () => Op[]): Sapwood | null {
    const v = this.views.get(t.id);
    if (!v || v.base !== t.base) return null;
    v.s.project.apply(path());
    v.base = head;
    return v.s;
  }

  /**
   * Ops that take `base` plus `first` to `target`, which is `base` plus `second` plus
   * `firstOver` (`first` rebased over `second`): `second` rebased over `first`, counted as
   * landed first so ties go as they did, plus what `reconcile` says is left. Only if it
   * can't (the schema differs) the long way: undo `first`, apply `second`, then `firstOver`.
   */
  private across(base: () => Doc, first: Op[], second: Op[], resolve: (c: Conflict) => Side, target: Doc, firstOver: Op[]): { ops: Op[]; route: SyncRoute } {
    const a = rebase(base(), first, second, resolve, { mineFirst: true });
    if (docsEqual(a.state, target)) return { ops: a.ops, route: "clean" };
    const rest = reconcile(a.state, target);
    if (rest) return { ops: [...a.ops, ...rest], route: "reconciled" };
    const b = base();
    return { ops: [...applyOps(b, first), ...second, ...firstOver], route: "long" };
  }

  /**
   * Bring a task up to the head when nothing is in the way: no conflicts, and nothing to
   * redo that would be lost (the user didn't ask for a rebase, so it mustn't drop any).
   */
  private tryAutoRebase(t: TaskInfo): void {
    const head = this.branch(t.branch).head;
    const tried = `${head}#${t.rev}`; // tried at this head, as the task is now: it won't go this time either
    if (this.stuck.get(t.id) === tried) return;
    const r = this.rebased(t, {});
    if (r.blocking.length) return void this.stuck.set(t.id, tried);
    const path = this.pathOf(t, r, {});
    const redo = this.carryRedo(t, r, path, t.canRedo ? this.undoneOf(t.id) : []);
    if (redo.dropped.length) return void this.stuck.set(t.id, tried);
    this.stuck.delete(t.id);
    this.adopt(t, head, r.changes, redo.changes, path);
    this.taskEvent(t.id, "rebased", null);
  }

  /**
   * Move a task onto `head` with its rebased changes, each still its own undo step, with
   * its inverse worked out again on the head, then `undone`, still undone.
   */
  private adopt(t: TaskInfo, head: string, changes: Op[][], undone: Op[][], path: () => Op[]): void {
    const doc = this.stateAt(head);
    const rows = changes.map((ops) => ({ ops, inverse: applyOps(doc, ops) }));
    this.db.tx(() => {
      this.db.run("DELETE FROM task_changes WHERE task = ?", t.id);
      rows.forEach((c, i) => this.db.run("INSERT INTO task_changes (task, seq, ops, inverse, undone) VALUES (?, ?, ?, ?, 0)", t.id, i + 1, JSON.stringify(c.ops), JSON.stringify(c.inverse)));
      this.addUndone(t.id, rows.length, undone);
      this.db.run("UPDATE tasks SET base = ?, updated_at = ?, rev = rev + 1 WHERE id = ?", head, now(), t.id);
    });
    this.moveView(t, head, path); // a task without its own project is shown over the head when next read
  }

  /** Add a commit on a branch, and (unless `addToNet` is false) to the branch's net change. */
  private addCommit(branch: string, parent: string, parent2: string | null, task: number | null, author: string, message: string, ops: Op[], state: Doc, addToNet = true): CommitInfo {
    const id = newId();
    const depth = this.commitRow(parent).depth + 1;
    this.db.run("INSERT INTO commits (id, branch, depth, parent, parent2, task, author, message, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", id, branch, depth, parent, parent2, task, author, message, now());
    ops.forEach((op, i) => this.db.run("INSERT INTO commit_ops (commit_id, seq, op) VALUES (?, ?, ?)", id, i, JSON.stringify(op)));
    // Its inverse and its history keys, from the parent's document: nearly always at hand (the
    // head's is kept); worked out if not, as the index must have every commit.
    let done: { inverse: Op[]; keys: Set<string> } | null = null;
    try {
      done = applyIndexed(cloneDoc(this.docs.get(parent) ?? this.stateAt(parent)), ops);
    } catch {
      done = null; // without an inverse, a snapshot is read; without keys, every history looks at it
    }
    if (done) this.db.run("INSERT INTO commit_inverses (commit_id, ops) VALUES (?, ?)", id, JSON.stringify(done.inverse));
    writeHistoryKeys(this.db, id, done ? done.keys : [HISTORY_ALL]);
    if (depth % this.snapshotEvery === 0) writeSnapshot(this.db, id, state);
    this.db.run("UPDATE branches SET head = ? WHERE name = ?", id, branch);
    if (addToNet && this.branch(branch).parent !== null) {
      const b = this.base(branch);
      this.setBase(branch, b.commit, b.point, [...b.net, ...ops]);
    }
    return this.commit(id);
  }
}

function branchInfo(r: Record<string, string | number | null>): BranchInfo {
  return {
    name: r.name as string,
    parent: r.parent as string | null,
    forkCommit: r.fork_commit as string | null,
    head: r.head as string,
    archived: r.archived === 1,
    createdBy: r.created_by as string,
    createdAt: r.created_at as string,
  };
}

function commitInfo(r: CommitRow): CommitInfo {
  return {
    id: r.id,
    branch: r.branch,
    parents: [r.parent, r.parent2].filter((p): p is string => p !== null),
    task: r.task,
    author: r.author,
    message: r.message,
    at: r.at,
  };
}

/**
 * Group rebased ops into the changes they came from. A change keeps its ops in order; one
 * left with nothing (theirs won all of it) goes. Ops that settle conflicts (no origin) make
 * a step of their own where they fall: restores before the changes, fix-ups after them.
 */
export function regroup(changes: readonly (readonly Op[])[], ops: readonly Op[], origins: readonly (number | null)[]): Op[][] {
  const changeOf: number[] = [];
  changes.forEach((c, i) => c.forEach(() => changeOf.push(i)));
  const out: Op[][] = [];
  let last: number | null | undefined;
  ops.forEach((op, i) => {
    const o = origins[i]!;
    const key = o === null ? null : changeOf[o]!;
    if (key !== last || out.length === 0) out.push([]);
    out.at(-1)!.push(op);
    last = key;
  });
  return out;
}

/**
 * Group carried undone changes as they were, like regroup. Ops the rebase added (no
 * origin) go with the change before them, or the first, so each redo step is one of the
 * user's changes; a change that no longer applies at all is gone.
 */
export function regroupRedo(changes: readonly (readonly Op[])[], ops: readonly Op[], origins: readonly (number | null)[]): Op[][] {
  const changeOf: number[] = [];
  changes.forEach((c, i) => c.forEach(() => changeOf.push(i)));
  const out: Op[][] = [];
  let pending: Op[] = [];
  let last: number | undefined;
  ops.forEach((op, i) => {
    const o = origins[i]!;
    if (o === null) {
      if (out.length) out.at(-1)!.push(op);
      else pending.push(op);
      return;
    }
    const key = changeOf[o]!;
    if (key !== last) {
      out.push(pending);
      pending = [];
    }
    out.at(-1)!.push(op);
    last = key;
  });
  if (pending.length) out.push(pending);
  return out;
}

/**
 * Build a project, saying so in the server's log if it took a while: a build holds every
 * request up, so the log says which (a branch's own head, a task's own, a commit read).
 */
function built<T>(what: string, build: () => T): T {
  const from = performance.now();
  const out = build();
  const ms = performance.now() - from;
  if (ms >= BUILD_LOGGED_MS) console.log(`Built a project for ${what} in ${(ms / 1000).toFixed(1)} s`);
  return out;
}
const BUILD_LOGGED_MS = 1000;

/**
 * A task's project. Its new rows, columns, sheets and schema IDs carry the task's salt,
 * so two tasks writing at once never make the same ID (DESIGN §8.1: ops are against
 * stable IDs, and a rebase keeps them).
 */
function taskProject(doc: Doc, task: number): Sapwood {
  const s = Sapwood.fromDoc(doc);
  s.project.wb.idSalt = `${task}_`;
  return s;
}

function conflictJson(c: Conflict, head?: Sapwood): ConflictJson {
  const out: ConflictJson = { id: conflictId(c), conflict: c };
  if (head && c.kind === "cell" && head.doc.sheets.has(c.sheet)) out.where = head.address(c.sheet, c.row, c.col);
  return out;
}

function conflictError(cs: Conflict[], head: Sapwood): RepoError {
  return new RepoError("conflict", `${cs.length} conflict${cs.length === 1 ? "" : "s"} with the branch head: resolve each as mine or theirs`, { conflicts: cs.map((c) => conflictJson(c, head)) });
}

export type { ValidationJson };

/** A commit ID, shortened for messages. */
const short = (id: string): string => id.slice(0, 8);
