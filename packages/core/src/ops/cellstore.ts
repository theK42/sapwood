// A sheet's cells, compactly (DESIGN §12.4): a Map from `row|col` keys to contents, as the
// rest of the document code sees it, kept as an array per column indexed by a number for
// each row. A constant is kept as its value, not a `{v}` object, and no key string is kept
// for any cell, so a cell costs little more than its value (a Map of key strings and `{v}`
// objects cost about 110 bytes a cell besides the value).
//
// Row numbers come from a registry each sheet's copies share: a row ID gets the next number
// the first time a cell of it is written, in whichever copy, and keeps it. Copies only ever
// add to it, and row IDs are never reused, so a number means the same row in every copy.
//
// A column is kept in chunks of CHUNK rows, and copies are copy-on-write by chunk: a copy
// (`fork`) shares the columns, and either side copies a column's list of chunks, and the chunk,
// before its first write there. So a write after a copy costs a chunk, not a column (at 800k
// rows, a column is about 6 MB). Like CowMap, a store remembers which
// keys it has written since it and its copies parted (`touched`), so two of them can say
// where they may differ (differingKeys) without comparing every cell.

import type { Expr } from "../formula/bind.ts";
import type { Content, Literal } from "../formula/content.ts";
import type { ColId, RowId } from "../formula/model.ts";

/** What a column keeps for a cell: undefined for none, a literal for `{v}`, else the content as it is. */
export type Slot = undefined | null | Literal | Exclude<Content, null | { v: Literal }>;

/** Rows to a chunk (a power of two). */
const SHIFT = 12;
const CHUNK = 1 << SHIFT;
const MASK = CHUNK - 1;

/** A column: its chunks of rows, by row number (`n >>> SHIFT`, then `n & MASK`). */
export type Column = readonly (readonly Slot[] | undefined)[];

/** The slot for row number `n` in a column. */
export const slotIn = (col: Column, n: number): Slot => col[n >>> SHIFT]?.[n & MASK];

/** Row IDs and their numbers, shared by a sheet's copies (only ever added to). */
class RowNumbers {
  readonly of = new Map<RowId, number>();
  readonly ids: RowId[] = [];
  number(row: RowId): number {
    let n = this.of.get(row);
    if (n === undefined) {
      n = this.ids.length;
      this.ids.push(row);
      this.of.set(row, n);
    }
    return n;
  }
}

const toSlot = (c: Content): Slot => (c !== null && "v" in c ? c.v : c);
const fromSlot = (s: Exclude<Slot, undefined>): Content => (s === null || typeof s === "object" ? s : { v: s });

/** Past this many keys written, and half the cells, a store stops tracking them (see differingKeys). */
const TOUCHED_LIMIT = 1024;

export class CellStore implements Map<string, Content> {
  private rows: RowNumbers;
  private cols: Map<ColId, (Slot[] | undefined)[]>;
  /** The columns' lists of chunks, and chunks, this store may write in place: not shared with a copy. */
  private owned: Set<object>;
  private count: number;
  /** Where this store and its copies parted; with `touched`, for differingKeys. */
  private origin: object;
  /** Keys written since `origin`. */
  private touched: Set<string>;
  /** Whether a copy shares `origin`: until then there's nothing to list writes against. */
  private tracking: boolean;

  constructor(entries?: Iterable<readonly [string, Content]>) {
    this.rows = new RowNumbers();
    this.cols = new Map();
    this.owned = new Set();
    this.count = 0;
    this.origin = {};
    this.touched = new Set();
    this.tracking = false;
    if (entries) for (const [k, v] of entries) this.set(k, v);
  }

  /** A copy to write to: it shares the columns, and neither side writes them in place again. */
  fork(): CellStore {
    const c = Object.create(CellStore.prototype) as CellStore;
    c.rows = this.rows;
    c.cols = new Map(this.cols);
    c.owned = new Set();
    c.count = this.count;
    c.origin = this.origin;
    c.touched = new Set(this.touched);
    c.tracking = true;
    this.tracking = true;
    this.owned = new Set();
    return c;
  }

  get size(): number {
    return this.count;
  }

  // ---- by row and column

  /** A cell's content; undefined for an empty one. */
  at(row: RowId, col: ColId): Content | undefined {
    const n = this.rows.of.get(row);
    if (n === undefined) return undefined;
    const c = this.cols.get(col);
    const s = c && slotIn(c, n);
    return s === undefined ? undefined : fromSlot(s);
  }

  /** A cell's literal, without a `{v}` made for it; undefined for anything else. */
  literalAt(row: RowId, col: ColId): Literal | undefined {
    const n = this.rows.of.get(row);
    if (n === undefined) return undefined;
    const c = this.cols.get(col);
    const s = c && slotIn(c, n);
    return s === null || typeof s === "object" ? undefined : s;
  }

  /** A row's number, for reading columns (`column`); undefined for a row no cell has been written in. */
  rowNumber(row: RowId): number | undefined {
    return this.rows.of.get(row);
  }

  /** The row with a number. */
  rowAt(n: number): RowId {
    return this.rows.ids[n]!;
  }

  /** A column's cells by row number (`slotIn`; not to be written): a literal, a formula's content, or undefined for none. */
  column(col: ColId): Column | undefined {
    return this.cols.get(col);
  }

  /** The rows with a cell in a column (with `which`, those whose slot it takes). */
  eachInColumn(col: ColId, fn: (row: RowId) => void, which?: (s: Exclude<Slot, undefined>) => boolean): void {
    const chunks = this.cols.get(col);
    if (!chunks) return;
    const ids = this.rows.ids;
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      if (chunk)
        for (let j = 0; j < chunk.length; j++) {
          const s = chunk[j];
          if (s !== undefined && (!which || which(s))) fn(ids[(i << SHIFT) + j]!);
        }
    }
  }

  /**
   * A cell on any of these rows (side 0) or columns (side 1), as its `row|col` key, or undefined
   * if they're all empty: by the columns and row numbers, not every cell's key.
   */
  cellOn(side: 0 | 1, ids: ReadonlySet<string>): string | undefined {
    if (side === 1) {
      for (const col of ids) {
        const chunks = this.cols.get(col);
        if (!chunks) continue;
        for (let i = 0; i < chunks.length; i++) {
          const chunk = chunks[i];
          if (chunk) for (let j = 0; j < chunk.length; j++) if (chunk[j] !== undefined) return `${this.rows.ids[(i << SHIFT) + j]}|${col}`;
        }
      }
      return undefined;
    }
    for (const row of ids) {
      const n = this.rows.of.get(row);
      if (n === undefined) continue;
      for (const [col, c] of this.cols) if (slotIn(c, n) !== undefined) return `${row}|${col}`;
    }
    return undefined;
  }

  /** The columns with cells, or that had some. */
  columnIds(): Iterable<ColId> {
    return this.cols.keys();
  }

  /** Set a cell (undefined: empty it). Whether it held anything before. */
  put(row: RowId, col: ColId, c: Content | undefined): boolean {
    const column = this.cols.get(col);
    if (c === undefined) {
      const n = this.rows.of.get(row);
      if (n === undefined || column === undefined || slotIn(column, n) === undefined) return false;
      this.chunkFor(col, n)[n & MASK] = undefined;
      this.count--;
      this.touch(row, col);
      return true;
    }
    const n = this.rows.number(row);
    const had = column !== undefined && slotIn(column, n) !== undefined;
    this.chunkFor(col, n)[n & MASK] = toSlot(c);
    if (!had) this.count++;
    this.touch(row, col);
    return had;
  }

  /** Every cell, by column then row, without a key string made for it. */
  forEachCell(fn: (row: RowId, col: ColId, c: Content) => void): void {
    const ids = this.rows.ids;
    for (const [col, chunks] of this.cols)
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        if (!chunk) continue;
        for (let j = 0; j < chunk.length; j++) {
          const s = chunk[j];
          if (s !== undefined) fn(ids[(i << SHIFT) + j]!, col, fromSlot(s));
        }
      }
  }

  /** Every cell's slot as kept (a constant bare, not in a `{v}`), by column then row: for a scan of every cell, making nothing for each. */
  forEachSlot(fn: (row: RowId, col: ColId, s: Exclude<Slot, undefined>) => void): void {
    const ids = this.rows.ids;
    for (const [col, chunks] of this.cols)
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        if (!chunk) continue;
        for (let j = 0; j < chunk.length; j++) {
          const s = chunk[j];
          if (s !== undefined) fn(ids[(i << SHIFT) + j]!, col, s);
        }
      }
  }

  /** Every formula cell (`{f}`), skipping constants without looking at them further: a large sheet's cells are mostly constants. */
  forEachFormula(fn: (row: RowId, col: ColId, f: Expr) => void): void {
    const ids = this.rows.ids;
    for (const [col, chunks] of this.cols)
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        if (!chunk) continue;
        for (let j = 0; j < chunk.length; j++) {
          const s = chunk[j];
          if (typeof s === "object" && s !== null && "f" in s) fn(ids[(i << SHIFT) + j]!, col, s.f);
        }
      }
  }

  /** The chunk holding row number `n` of a column, to write: copied first if shared, and long enough to hold it. */
  private chunkFor(col: ColId, n: number): Slot[] {
    let chunks = this.cols.get(col);
    if (!chunks || !this.owned.has(chunks)) {
      chunks = chunks ? chunks.slice() : [];
      this.cols.set(col, chunks);
      this.owned.add(chunks);
    }
    const i = n >>> SHIFT;
    while (chunks.length <= i) chunks.push(undefined);
    let chunk = chunks[i];
    if (!chunk || !this.owned.has(chunk)) {
      chunk = chunk ? chunk.slice() : [];
      chunks[i] = chunk;
      this.owned.add(chunk);
    }
    // Grown a slot at a time: a far write to an empty array would make V8 keep it as a dictionary.
    while (chunk.length <= (n & MASK)) chunk.push(undefined);
    return chunk;
  }

  private touch(row: RowId, col: ColId): void {
    if (!this.tracking) return;
    if (this.touched.size >= TOUCHED_LIMIT && this.touched.size * 2 >= this.count) {
      // Too many to be worth listing: copies from here on part here.
      this.origin = {};
      this.touched = new Set();
      this.tracking = false;
      return;
    }
    this.touched.add(`${row}|${col}`);
  }

  // ---- as a Map of `row|col` keys

  get(k: string): Content | undefined {
    const i = k.indexOf("|");
    return this.at(k.slice(0, i), k.slice(i + 1));
  }

  has(k: string): boolean {
    return this.get(k) !== undefined;
  }

  set(k: string, v: Content): this {
    const i = k.indexOf("|");
    this.put(k.slice(0, i), k.slice(i + 1), v);
    return this;
  }

  delete(k: string): boolean {
    const i = k.indexOf("|");
    return this.put(k.slice(0, i), k.slice(i + 1), undefined);
  }

  clear(): void {
    this.cols = new Map();
    this.owned = new Set();
    this.count = 0;
    this.origin = {};
    this.touched = new Set();
    this.tracking = false;
  }

  *entries(): MapIterator<[string, Content]> {
    const ids = this.rows.ids;
    for (const [col, chunks] of this.cols)
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        if (!chunk) continue;
        for (let j = 0; j < chunk.length; j++) {
          const s = chunk[j];
          if (s !== undefined) yield [`${ids[(i << SHIFT) + j]}|${col}`, fromSlot(s)];
        }
      }
  }

  *keys(): MapIterator<string> {
    for (const [k] of this.entries()) yield k;
  }

  *values(): MapIterator<Content> {
    for (const [, v] of this.entries()) yield v;
  }

  [Symbol.iterator](): MapIterator<[string, Content]> {
    return this.entries();
  }

  forEach(fn: (v: Content, k: string, m: Map<string, Content>) => void, self?: unknown): void {
    for (const [k, v] of this.entries()) fn.call(self, v, k, this);
  }

  get [Symbol.toStringTag](): string {
    return "CellStore";
  }

  /** The keys where two stores may differ, if one is a copy of the other (or both of a third) since either stopped tracking; else null. */
  static differingKeys(a: CellStore, b: CellStore): Iterable<string> | null {
    if (a === b) return [];
    if (a.origin !== b.origin) return null;
    return new Set([...a.touched, ...b.touched]);
  }
}
