// Packs, sheets and row/column axes with stable IDs.
//
// An Axis is the ordered list of row (or column) IDs of a sheet. Deleted IDs stay in
// the list as tombstones: a single-cell reference to one renders and evaluates as
// #REF!, a range whose corner was deleted still spans the same stretch of rows, and
// a revert that restores the row brings every formula back without rewriting text.

export type PackId = string;
export type SheetId = string;
export type RowId = string;
export type ColId = string;

export class Axis {
  private ids: string[] = [];
  private dead = new Set<string>();
  private counter = 0;
  private readonly prefix: string;
  private readonly salt: () => string;
  // Caches. `fullIdx` always holds every ID; the rest, and fullIdx's indexes, are right for
  // the IDs before `dirtyFrom` and worked out again from there when next needed, so a change
  // near the end (an entity created after the last) costs the rows after it, not all of them.
  private dirtyFrom = 0;
  private live: string[] = [];
  /** `live` has been handed out (liveIds): it's copied before it changes, so what callers hold stays as it was. */
  private liveOut = false;
  private livePos = new Map<string, number>(); // id -> 1-based live position
  private fullIdx = new Map<string, number>(); // id -> index in `ids`
  private liveBefore: number[] = [0]; // liveBefore[i] = live ids at full index < i
  /**
   * Goes up whenever an ID already here may have moved (its live position, or what a span
   * covers): anything but IDs added at the end. What's worked out from positions (a formula's
   * text) holds while it stays the same.
   */
  shifts = 0;

  /**
   * `salt` goes into every new ID. Writers that may run concurrently (two tasks on one
   * branch) must use different salts, so the rows they insert never share an ID.
   */
  constructor(prefix: string, salt: () => string = () => "") {
    this.prefix = prefix;
    this.salt = salt;
  }

  private fresh(): string {
    for (;;) {
      const id = `${this.prefix}${this.salt()}${++this.counter}`;
      if (!this.fullIdx.has(id)) return id;
    }
  }

  /** New IDs that aren't on this axis yet, without placing them. */
  freshIds(count: number): string[] {
    return Array.from({ length: count }, () => this.fresh());
  }

  /** Every ID in order, tombstones included. */
  order(): readonly string[] {
    return this.ids;
  }

  has(id: string): boolean {
    return this.fullIdx.has(id);
  }

  /** An ID's index in `ids` (-1: not there), worked out again from `dirtyFrom` if it's out of date. */
  private indexOf(id: string): number {
    const i = this.fullIdx.get(id);
    if (i === undefined) return -1;
    if (this.ids[i] === id) return i;
    this.rebuild();
    return this.fullIdx.get(id)!;
  }

  /** The caches are out of date from index `i` on. */
  private changedFrom(i: number): void {
    if (i < this.dirtyFrom) this.dirtyFrom = i;
  }

  // ---- by ID, for ops (see insertAfter / moveAfter below for the order rules)

  insertIds(after: string | null, ids: readonly string[]): void {
    const at = after === null ? 0 : this.indexOf(after) + 1;
    if (at === 0 && after !== null) throw new Error(`no anchor ${after}`);
    if (at < this.ids.length) this.shifts++;
    spliceIn(this.ids, at, ids);
    ids.forEach((id, k) => this.fullIdx.set(id, at + k));
    this.changedFrom(at);
  }

  /** Remove IDs entirely (undoing an insert). */
  purgeIds(ids: readonly string[]): void {
    this.shifts++;
    if (ids.length <= 16) {
      for (const id of new Set(ids)) {
        const i = this.indexOf(id);
        if (i < 0) continue;
        this.ids.splice(i, 1);
        this.changedFrom(i);
      }
    } else {
      const gone = new Set(ids);
      this.ids = this.ids.filter((id) => !gone.has(id));
      this.changedFrom(0);
    }
    for (const id of ids) {
      this.fullIdx.delete(id);
      this.livePos.delete(id);
      this.dead.delete(id);
    }
  }

  /** Tombstone IDs. */
  killIds(ids: readonly string[]): void {
    this.shifts++;
    for (const id of ids) {
      this.dead.add(id);
      const i = this.indexOf(id);
      if (i >= 0) this.changedFrom(i);
    }
  }

  moveIds(after: string | null, ids: readonly string[]): void {
    this.shifts++;
    moveAfter(this.ids, after, ids);
    this.changedFrom(0);
  }

  private rebuild(): void {
    if (this.dirtyFrom > this.ids.length) return;
    const from = this.dirtyFrom;
    let n = this.liveBefore[from]!; // the IDs before `from` are as they were
    if (this.liveOut) {
      this.live = this.live.slice(0, n);
      this.liveOut = false;
    } else this.live.length = n;
    this.liveBefore.length = this.ids.length + 1;
    for (let i = from; i < this.ids.length; i++) {
      const id = this.ids[i]!;
      this.liveBefore[i] = n;
      this.fullIdx.set(id, i);
      if (!this.dead.has(id)) {
        this.live.push(id);
        this.livePos.set(id, ++n);
      } else this.livePos.delete(id);
    }
    this.liveBefore[this.ids.length] = n;
    this.dirtyFrom = Infinity;
  }

  get length(): number {
    this.rebuild();
    return this.live.length;
  }

  /** Live IDs in order. */
  liveIds(): readonly string[] {
    this.rebuild();
    this.liveOut = true;
    return this.live;
  }

  /** ID at a 1-based live position. Grids are unbounded, so positions past the end are materialised. */
  idAt(pos: number): string {
    this.rebuild();
    // Appending is the common case (loading, typing below the data): extend the caches in place.
    if (this.live.length < pos && this.liveOut) {
      this.live = [...this.live];
      this.liveOut = false;
    }
    for (let n = this.live.length; n < pos; n++) {
      const id = this.fresh();
      this.fullIdx.set(id, this.ids.length);
      this.ids.push(id);
      this.live.push(id);
      this.livePos.set(id, this.live.length);
      this.liveBefore.push(this.live.length);
    }
    return this.live[pos - 1]!;
  }

  /** 1-based live position, or null for a tombstone / unknown ID. */
  posOf(id: string): number | null {
    this.rebuild();
    return this.livePos.get(id) ?? null;
  }

  isDead(id: string): boolean {
    return this.dead.has(id);
  }

  /** Insert `count` new IDs before live position `pos`. Returns the new IDs. */
  insert(pos: number, count: number): string[] {
    this.rebuild();
    if (pos - 1 > this.live.length) this.idAt(pos - 1);
    this.rebuild();
    const at = pos > this.live.length ? this.ids.length : this.fullIdx.get(this.live[pos - 1]!)!;
    const fresh = Array.from({ length: count }, () => this.fresh());
    if (at < this.ids.length) this.shifts++;
    spliceIn(this.ids, at, fresh);
    fresh.forEach((id, k) => this.fullIdx.set(id, at + k));
    this.changedFrom(at);
    return fresh;
  }

  /** Tombstone `count` live IDs starting at live position `pos`. Returns the deleted IDs. */
  delete(pos: number, count: number): string[] {
    this.rebuild();
    const gone = this.live.slice(pos - 1, pos - 1 + count);
    this.shifts++;
    for (const id of gone) this.dead.add(id);
    if (gone.length) this.changedFrom(this.fullIdx.get(gone[0]!)!);
    return gone;
  }

  /** Undo a delete (what a revert task does). */
  restore(ids: readonly string[]): void {
    this.shifts++;
    for (const id of ids) {
      this.dead.delete(id);
      const i = this.indexOf(id);
      if (i >= 0) this.changedFrom(i);
    }
  }

  /** Move `count` live IDs at `pos` so they start at live position `to` (positions after removal). */
  move(pos: number, count: number, to: number): void {
    this.shifts++;
    this.rebuild();
    const moving = this.live.slice(pos - 1, pos - 1 + count);
    const set = new Set(moving);
    this.ids = this.ids.filter((id) => !set.has(id));
    for (const id of moving) this.livePos.delete(id);
    this.changedFrom(0);
    this.rebuild();
    const at = to > this.live.length ? this.ids.length : this.fullIdx.get(this.live[to - 1]!)!;
    spliceIn(this.ids, at, moving);
    moving.forEach((id, k) => this.fullIdx.set(id, at + k));
    this.changedFrom(at);
  }

  /**
   * Live positions covered by the span between two corner IDs (either may be a
   * tombstone). Returns null if the span holds no live IDs.
   */
  span(a: string, b: string): { from: number; to: number } | null {
    this.rebuild();
    const ia = this.fullIdx.get(a);
    const ib = this.fullIdx.get(b);
    if (ia === undefined || ib === undefined) return null;
    const lo = Math.min(ia, ib);
    const hi = Math.max(ia, ib);
    const from = this.liveBefore[lo]! + 1;
    const to = this.liveBefore[hi + 1]!;
    return to >= from ? { from, to } : null;
  }
}

/** Index of `after` in a full order; -1 means "at the start". */
export function anchorIndex(ord: readonly string[], after: string | null): number {
  if (after === null) return -1;
  const i = ord.indexOf(after);
  if (i < 0) throw new Error(`no anchor ${after}`);
  return i;
}

/** Insert `ids` right after `after` (null: at the start), in order. */
export function insertAfter(ord: string[], after: string | null, ids: readonly string[]): void {
  spliceIn(ord, anchorIndex(ord, after) + 1, ids);
}

/**
 * Put `ids` into `ord` at index `at`. Not `ord.splice(at, 0, ...ids)`: that passes each ID
 * as an argument, and a sheet's worth of rows (100k) overflows the call stack.
 */
export function spliceIn(ord: string[], at: number, ids: readonly string[]): void {
  const n = ord.length;
  for (const id of ids) ord.push(id); // grown in place (then shifted up, as memmove would)
  if (at === n || !ids.length) return;
  ord.copyWithin(at + ids.length, at, n);
  for (let k = 0; k < ids.length; k++) ord[at + k] = ids[k]!;
}

/** Take `ids` out and put them right after `after`, in the order given. */
export function moveAfter(ord: string[], after: string | null, ids: readonly string[]): void {
  ids.forEach((id, j) => {
    ord.splice(ord.indexOf(id), 1);
    ord.splice(anchorIndex(ord, after) + 1 + j, 0, id);
  });
}

export interface Pack {
  id: PackId;
  name: string;
  parent: PackId | null;
  /**
   * An experiment's arm (§15.6), here so its sheets' formulas find sheets as a pack under root
   * does: their own arm's, then the base's root. Not a pack of the project: the pack tree, export
   * and moves leave it out.
   */
  arm?: true;
}

/** DESIGN §6.1: data sheets have bound rows (column A type, column B ID); scratch sheets don't. */
export type SheetKind = "data" | "scratch" | "arm";

export interface Sheet {
  id: SheetId;
  name: string;
  pack: PackId;
  kind: SheetKind;
  rows: Axis;
  cols: Axis;
}

export class Workbook {
  readonly packs = new Map<PackId, Pack>();
  readonly sheets = new Map<SheetId, Sheet>();
  private sheetCounter = 0;
  /** Goes into new row, column and sheet IDs; see Axis. */
  idSalt = "";
  /**
   * Goes up whenever sheets or packs come, go, move or are renamed, or the schema changes (Project.mirror):
   * what's worked out from their names (a formula's text) holds while it stays the same.
   */
  names = 0;

  constructor(rootName = "root") {
    this.packs.set(rootName, { id: rootName, name: rootName, parent: null });
  }

  get root(): PackId {
    for (const p of this.packs.values()) if (p.parent === null) return p.id;
    throw new Error("no root pack");
  }

  /** A pack's ID is stable; renaming it changes only its name. The ID defaults to the name. */
  addPack(name: string, parent: PackId, id: PackId = name): PackId {
    if (this.packs.has(id)) throw new Error(`pack ${id} exists`);
    if (this.packByName(name)) throw new Error(`a pack is already called ${name}`);
    if (!this.packs.has(parent)) throw new Error(`no pack ${parent}`);
    this.packs.set(id, { id, name, parent });
    return id;
  }

  /** The project's packs, without experiments' arms (§15.6). */
  projectPacks(): Pack[] {
    return [...this.packs.values()].filter((p) => !p.arm);
  }

  packByName(name: string): Pack | undefined {
    for (const p of this.packs.values()) if (p.name === name) return p;
    return undefined;
  }

  packName(id: PackId): string {
    return this.packs.get(id)?.name ?? id;
  }

  /** A sheet ID that isn't taken. */
  freshSheetId(): SheetId {
    for (;;) {
      const id = `s${this.idSalt}${++this.sheetCounter}`;
      if (!this.sheets.has(id)) return id;
    }
  }

  addSheet(name: string, pack: PackId = this.root, kind: SheetKind = "data", id: SheetId = this.freshSheetId()): SheetId {
    if (this.findSheet(pack, name)) throw new Error(`sheet ${name} exists in ${pack}`);
    if (this.sheets.has(id)) throw new Error(`sheet ${id} exists`);
    const salt = () => this.idSalt;
    this.sheets.set(id, { id, name, pack, kind, rows: new Axis(`${id}r`, salt), cols: new Axis(`${id}c`, salt) });
    return id;
  }

  sheet(id: SheetId): Sheet {
    const s = this.sheets.get(id);
    if (!s) throw new Error(`no sheet ${id}`);
    return s;
  }

  findSheet(pack: PackId, name: string): Sheet | undefined {
    const lower = name.toLowerCase();
    for (const s of this.sheets.values()) if (s.pack === pack && s.name.toLowerCase() === lower) return s;
    return undefined;
  }

  /** The pack itself, then its parent, up to root. */
  ancestors(pack: PackId): PackId[] {
    const out: PackId[] = [];
    for (let p: PackId | null = pack; p !== null; p = this.packs.get(p)?.parent ?? null) out.push(p);
    return out;
  }

  /** The formula/ref reach rule: own pack or an ancestor. */
  canReach(from: PackId, to: PackId): boolean {
    return this.ancestors(from).includes(to);
  }

  /** Resolve a sheet name as written in a formula hosted in `hostPack`. `pack` is a pack name. */
  resolveSheet(hostPack: PackId, pack: string | null, name: string): Sheet | undefined {
    if (pack !== null) {
      const p = this.packByName(pack);
      return p && this.findSheet(p.id, name);
    }
    for (const p of this.ancestors(hostPack)) {
      const s = this.findSheet(p, name);
      if (s) return s;
    }
    return undefined;
  }
}
