// The core a server runs on: the Rust core, through its Node binding (docs/rust-core.md). The
// repo holds documents (State) and projects (Served) through this. A document shares what two
// versions of it haven't changed; a project's reads are of a version of it, on any thread.

import { OpError, conflictId, docFromLines, docLines, type Conflict, type Doc, type DocDiff, type HistoryStep, type Op, type Side, type Touch } from "@thek42/sapwood-core";
import { loadRustCore, RustSapwood, type RustCore, type RustDoc, type Served } from "@thek42/sapwood-core/node";

/** Conflicts settled by their IDs (core's conflictId). */
export type Resolutions = Record<string, Side>;

export interface Rebased {
  ops: Op[];
  origins: (number | null)[];
  conflicts: Conflict[];
  /** Those that were asked about and had no resolution: kept theirs, they block a land. */
  blocking: Conflict[];
  state: State;
}

export interface RebaseHow {
  /**
   * The sides named the other way round: resolutions are by the mirrored conflict IDs, each
   * settled for the other side (theirs for "mine"), and those with none go to mine.
   */
  mirrored?: boolean;
  mineFirst?: boolean;
}

/** A document, at some commit or in some state: a server's copy, changed only by `apply`. */
export interface State {
  /** A copy of its own: changes to either don't reach the other. */
  fork(): State;
  /** Apply ops, all or none: what undoes them. */
  apply(ops: readonly Op[]): Op[];
  /** `apply`, with the history keys of what it touched (core's applyIndexed). */
  applyIndexed(ops: readonly Op[]): { inverse: Op[]; keys: Set<string> };
  /** Rebase `mine` over `theirs`, both written on this (unchanged). */
  rebase(theirs: readonly Op[], mine: readonly Op[], resolutions?: Resolutions, how?: RebaseHow): Rebased;
  same(other: State): boolean;
  /** Ops from this to another, or null if they can't say it (the schema differs). */
  reconcile(to: State): Op[] | null;
  entityTouches(steps: readonly HistoryStep[], id: string): Touch[];
  cellTouches(steps: readonly HistoryStep[], sheet: string, row: string, col: string): { index: number; commit: string }[];
  /** What changed from this to another, as a commit's page shows it: on the sheets `ops` touch (all without them). */
  diff(to: State, opts: { ops?: readonly Op[]; limit?: number }): DocDiff;
  /** What changed from nothing (its schema alone) to this. */
  diffFromEmpty(limit: number): DocDiff;
  /** Each experiment's state, by its name in lower case. */
  experiments(): Map<string, string>;
  /** Its JSON (DocJson), for a client that keeps its own copy. */
  json(): unknown;
  /** Its lines, for a snapshot: the first, then each sheet's. */
  header(): string;
  sheetIds(): string[];
  sheetLines(sheet: string): string[];
  /** Whether a sheet is the very one another state has: nothing on it written since. */
  shares(other: State, sheet: string): boolean;
  /** Read into a document of core's types (for a comparison, and tests). */
  doc(): Doc;
}

/** The core: what makes documents and projects. */
export interface Core {
  /** A document from its lines (core's docLines). */
  open(lines: Iterable<string>): State;
  /** A document from one of core's types. */
  of(doc: Doc): State;
  /** A document from one of the Rust core's own. */
  fromRust(doc: RustDoc): State;
  /** A project of a document (which goes on as it was), its new IDs salted. */
  project(state: State, salt?: string): Served;
  /** A project's document as it is now: a copy, which the project's changes don't reach. */
  stateOf(s: Served): State;
}

const blocked = (resolutions: Resolutions) => (c: Conflict) => c.kind !== "op" && resolutions[conflictId(c)] === undefined;

// ------------------------------------------------------------ the Rust core

/** A Rust call that throws an op's error, as this core's OpError. */
function ops<T>(f: () => T): T {
  try {
    return f();
  } catch (e) {
    throw (e as { code?: string }).code === "OpError" ? new OpError((e as Error).message) : e;
  }
}

class RustState implements State {
  readonly core: RustCore;
  readonly r: RustDoc;
  constructor(core: RustCore, r: RustDoc) {
    this.core = core;
    this.r = r;
  }
  fork(): State {
    return new RustState(this.core, this.r.fork());
  }
  apply(list: readonly Op[]): Op[] {
    return JSON.parse(ops(() => this.r.apply(JSON.stringify(list)))) as Op[];
  }
  applyIndexed(list: readonly Op[]) {
    const r = JSON.parse(ops(() => this.r.applyIndexed(JSON.stringify(list)))) as { inverse: Op[]; keys: string[] };
    return { inverse: r.inverse, keys: new Set(r.keys) };
  }
  rebase(theirs: readonly Op[], mine: readonly Op[], resolutions: Resolutions = {}, how: RebaseHow = {}): Rebased {
    const named = Object.entries(resolutions).filter(([, s]) => s === "mine").map(([id]) => id);
    const r = ops(() => this.r.rebase(JSON.stringify(theirs), JSON.stringify(mine), named, how.mineFirst ?? false, how.mirrored ?? false));
    const out = JSON.parse(r.result) as { ops: Op[]; origins: (number | null)[]; conflicts: Conflict[] };
    return { ...out, blocking: how.mirrored ? [] : out.conflicts.filter(blocked(resolutions)), state: new RustState(this.core, r.state) };
  }
  same(other: State): boolean {
    return this.r.same(rs(other));
  }
  reconcile(to: State): Op[] | null {
    const r = this.r.reconcile(rs(to));
    return r === null ? null : (JSON.parse(r) as Op[]);
  }
  entityTouches(steps: readonly HistoryStep[], id: string): Touch[] {
    const got = JSON.parse(ops(() => this.r.entityTouches(steps.map((s) => JSON.stringify(s.ops)), id))) as Omit<Touch, "commit">[];
    return got.map((t) => ({ ...t, commit: steps[t.index]!.commit }));
  }
  cellTouches(steps: readonly HistoryStep[], sheet: string, row: string, col: string) {
    return ops(() => this.r.cellTouches(steps.map((s) => JSON.stringify(s.ops)), sheet, row, col)).map((index) => ({ index, commit: steps[index]!.commit }));
  }
  diff(to: State, opts: { ops?: readonly Op[]; limit?: number }): DocDiff {
    return JSON.parse(this.r.diff(rs(to), opts.ops ? JSON.stringify(opts.ops) : null, opts.limit)) as DocDiff;
  }
  diffFromEmpty(limit: number): DocDiff {
    const empty = this.core.Doc.fromLines([this.r.header()]);
    return JSON.parse(empty.diff(this.r, null, limit)) as DocDiff;
  }
  experiments(): Map<string, string> {
    return new Map(this.r.experiments().map(([name, state]) => [name.toLowerCase(), state]));
  }
  json(): unknown {
    return JSON.parse(this.r.json());
  }
  header(): string {
    return this.r.header();
  }
  sheetIds(): string[] {
    return this.r.sheets();
  }
  sheetLines(sheet: string): string[] {
    return this.r.sheetLines(sheet);
  }
  shares(other: State, sheet: string): boolean {
    return other instanceof RustState && this.r.shares(other.r, sheet);
  }
  doc(): Doc {
    return docFromLines(this.r.lines());
  }
}
const rs = (s: State): RustDoc => {
  if (!(s instanceof RustState)) throw new Error("Not a document of this core");
  return s.r;
};

/** The Rust core, as a server's. */
export function rustCore(core: RustCore): Core {
  return {
    open: (lines) => new RustState(core, core.Doc.fromLines(Array.isArray(lines) ? lines : [...lines])),
    of: (doc) => new RustState(core, core.Doc.fromLines([...docLines(doc)])),
    fromRust: (doc) => new RustState(core, doc),
    project: (state, salt = "") => new RustSapwood(core, rs(state), salt),
    stateOf: (s) => new RustState(core, (s as RustSapwood).state),
  };
}

let loaded: Core | undefined;
/** The Rust core, as built in the Sapwood folder or installed with the server: what a Repo is of when not told. */
export function defaultCore(): Core {
  if (loaded) return loaded;
  const core = loadRustCore();
  if (!core) throw new Error("The Rust core isn't built: npm run rust in the Sapwood folder");
  return (loaded = rustCore(core));
}
