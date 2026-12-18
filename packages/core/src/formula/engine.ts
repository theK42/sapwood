// Cells, the dependency graph and incremental recalculation.
//
// Dependencies are recorded dynamically while a formula evaluates, so ENTITY(),
// INDEX and anything else that decides at run time what it reads is tracked exactly.
//
// Recalc does not recurse. Stale cells are evaluated off a stack; when a formula
// reads precedents that are still stale, evaluation carries on with placeholders and
// collects them all; then its result is dropped, the precedents are pushed, and the
// formula is retried after them. Collecting them all keeps a wide reader
// (SUM(ENTITIES(...)) over 80k rows) linear rather than one retry per precedent.
// A read of a precedent that is itself waiting further down the stack means a cycle; every
// formula on it becomes #CYCLE! (see recalc). Long chains therefore cost no
// stack depth, and a good order is found without a separate topological sort: each formula is
// evaluated at most twice per recalc (once to find its stale precedents, once with them ready).
//
// ENTITIES(type, field) depends on the column, not on each cell in it: a reader of every
// weapon's dps records one dependency, and an edit to one weapon's dps finds it through the
// row's entity and the sheet's layout.

import { bind, BindError, render, shift, type BoundPoint, type Expr } from "./bind.ts";
import { CellStore, slotIn } from "../ops/cellstore.ts";
import type { Content } from "./content.ts";
import { callFunction, type Ctx } from "./functions.ts";
import type { ColId, PackId, RowId, SheetId, Workbook } from "./model.ts";
import type { ErrorCode } from "./parse.ts";
import { colToNumber, FormulaSyntaxError, numberToCol, parseFormula } from "./parse.ts";
import { DATE_RESULTS, DURATION_RESULTS } from "./dates.ts";
import { dateSerial, durationDays, type TimeKind } from "./time.ts";
import {
  type ArrayValue, type Binding, type EntityValue, type Env, type Scalar, type Value,
  compare, err, FError, isArray, isEntity, isErr, isLambda, scalar, toNumber, toText,
} from "./values.ts";

type Key = string;
const keyOf = (sheet: SheetId, row: RowId, col: ColId): Key => `${sheet}|${row}|${col}`;
/** A type's field, as one dependency: ENTITIES(type, field). */
const fieldKey = (type: string, field: string): string => `${type}\u0000${field}`;
// Formulas with no precedents share this rather than each holding an empty list.
const NONE: readonly never[] = [];
/** Readers of a cell kept in a list, past which a Set (see `dependents`). */
const SMALL_READERS = 16;
/**
 * A number in [0, 1) from a string, the same on every machine: cyrb53's hash, its 53 bits as a
 * fraction. RAND's numbers, fixed by their cell (Ctx.random).
 */
function seeded(s: string): number {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (2097152 * (h2 >>> 0) + (h1 >>> 11)) / 2 ** 53;
}

/** How deep LAMBDAs may call each other (one passed to itself recurses). */
const LAMBDA_DEPTH = 1000;
/** The most cells one formula's array may spill into. */
const SPILL_LIMIT = 100_000;
/** Past this many changed cells, readers of changes are told "all" instead. */
const CHANGE_LIMIT = 20_000;
/**
 * Past this many changed rows, their reader (validation, through Project) is told "all", and
 * reads every row again. Reading only those changed costs about as much a row, so this is well
 * past what a branch or task shown over a head changes; Project.READ_CHANGES_LIMIT is the same.
 */
const ROW_CHANGE_LIMIT = 500_000;
/**
 * Append to `out` one by one. `out.push(...items)` passes each item as an argument, and
 * past some tens of thousands (a 100k-row load) that overflows the call stack.
 */
function pushAll<T>(out: T[], items: Iterable<T>): void {
  for (const x of items) out.push(x);
}

interface RangeDep {
  owner: Key;
  sheet: SheetId;
  a: BoundPoint;
  b: BoundPoint;
}

type State = "fresh" | "stale" | "computing";

/**
 * A formula's value and what it read, saved with a snapshot so a project built from it needn't
 * work its formulas out again (savedValues, restoreValues): its row and column; its value (an
 * error as `{e, m}`); the cells it read (a key, a list, or 0 for none); flags (1: it used the
 * entity index); and, if any, the entity IDs, types and fields it watched.
 */
export type SavedValue = [
  row: RowId, col: ColId, value: SavedScalar, deps: string | readonly string[] | 0, flags: number,
  ents?: readonly string[], types?: readonly string[], fields?: readonly string[],
];
type SavedScalar = string | number | boolean | null | { e: ErrorCode; m?: string };
/**
 * Saved values are of this engine: bump it when what a formula gives, or what it's recorded as
 * reading, changes for the same document (a function's result, a dependency kept or dropped),
 * and values saved before are worked out again rather than trusted.
 */
export const VALUES_VERSION = 2;

/** What a formula reads besides cells. */
interface Watch {
  ranges: readonly RangeDep[];
  /** Entity IDs it looked up (lower case). */
  ents: readonly string[];
  /** Types it listed (ENTITIES(type)). */
  types: readonly string[];
  /** Columns read through ENTITIES(type, field), as fieldKey()s. */
  fields: readonly string[];
}
const NO_WATCH: Watch = { ranges: NONE, ents: NONE, types: NONE, fields: NONE };

/**
 * How a field's literal cells read in formulas (DESIGN §5.3): dates and durations as numbers;
 * text-like fields (string, enum, ref, JSON) as typed, so "2d" in a string field stays text;
 * anything else as an untyped cell would.
 */
export type FieldKind = "datetime" | "duration" | "text" | "other";

/** Functions whose result is like their first argument (or the first one that's a date or duration). */
const LIKE_ARGS = new Set([
  "SUM", "MIN", "MAX", "AVERAGE", "MEDIAN", "MODE.SNGL", "MODE", "ABS", "ROUND", "ROUNDUP", "ROUNDDOWN", "MROUND", "CEILING", "FLOOR",
  "CEILING.MATH", "FLOOR.MATH", "TRUNC", "INT", "LARGE", "SMALL", "PERCENTILE", "PERCENTILE.INC", "PERCENTILE.EXC", "QUARTILE",
  "QUARTILE.INC", "QUARTILE.EXC", "TRIMMEAN", "INDEX", "MINIFS", "MAXIFS", "MINA", "MAXA", "AVERAGEA", "SUMIFS", "AVERAGEIFS",
]);
/** Functions whose result is one of some of their arguments, by position (from 1, the rest of them). */
const PICKS: Record<string, number[] | { from: number; step: number }> = {
  IF: [1, 2], IFERROR: [0, 1], IFNA: [0, 1], IFS: { from: 1, step: 2 }, CHOOSE: { from: 1, step: 1 }, SWITCH: { from: 2, step: 2 },
  VLOOKUP: [1], HLOOKUP: [1], XLOOKUP: [2, 3], LOOKUP: [2, 1], SUMIF: [2, 0], AVERAGEIF: [2, 0],
};

/** Text that may be a date or a duration (they start with a digit, a sign, a point or P): the rest is skipped quickly. */
const MAY_BE_TIME = /^\s*[\d.+\-Pp]/;

const fieldNames = new WeakMap<Expr, ReadonlySet<string>>();
/**
 * The fields a formula reads of entities (`ENTITY("x").damage`): always written out, so a
 * change to some fields of a type wakes only the readers that name one of them.
 */
function fieldsRead(e: Expr): ReadonlySet<string> {
  let out = fieldNames.get(e);
  if (out) return out;
  const names = new Set<string>();
  const walk = (x: Expr): void => {
    switch (x.k) {
      case "field":
        names.add(x.field);
        return walk(x.e);
      case "call":
        for (const a of x.args) walk(a);
        return;
      case "bin":
        walk(x.l);
        return walk(x.r);
      case "neg":
      case "pct":
        return walk(x.e);
    }
  };
  walk(e);
  fieldNames.set(e, (out = names));
  return out;
}

/** What changed of a type's fields as formulas see them (Engine.schemaTypesChanged): every field, or these names; and whether literals may read as dates or durations differently. */
export interface FieldsChanged {
  fields: ReadonlySet<string> | "all";
  time: boolean;
}

/** A cell's rarer parts: kept apart, since most formulas have none of them. */
interface CellMore {
  invalidText: string | null;
  spillOf: Key | null;
  spill: Key[] | null;
  array: Scalar[][] | null;
}

const STATES: readonly State[] = ["fresh", "stale", "computing"];
const STATE_BITS = 3;
const WAITING = 4;
const USES_INDEX = 8;

/**
 * A formula, formula text that failed, or a cell a formula's array spilled into (constants have
 * none: see Lit). Kept small, since a large project has millions: its flags are one number, and
 * what most formulas lack is in `more`, made when first set.
 */
class Cell {
  readonly key: Key;
  readonly sheet: SheetId;
  readonly row: RowId;
  readonly col: ColId;
  private expr: Expr | null = null;
  value: Scalar = null;
  /**
   * The cells it reads, each once: the key itself when it reads one, else a list (most formulas
   * read one or two cells; a Set would cost about 100 bytes more, a list of one 56).
   */
  deps: Key | readonly Key[] = NONE;
  /** What else it reads, if anything (most formulas read only cells). */
  watch: Watch | null = null;
  private bits = 0;
  private more: CellMore | null = null;
  /**
   * Its formula's text, lower-cased, once a search has asked for it (Engine.formulaLower), and
   * what it was worked out at: the workbook's names and its sheet's shifts, added up (each only
   * goes up, so the sum is the same only while each is). Kept only for a formula that reads no
   * other sheet; dropped when the formula changes.
   */
  shown: string | null = null;
  shownAt = 0;

  constructor(key: Key, sheet: SheetId, row: RowId, col: ColId) {
    this.key = key;
    this.sheet = sheet;
    this.row = row;
    this.col = col;
  }

  get formula(): Expr | null {
    return this.expr;
  }
  set formula(e: Expr | null) {
    this.expr = e;
    this.shown = null;
  }

  get state(): State {
    return STATES[this.bits & STATE_BITS]!;
  }
  set state(s: State) {
    this.bits = (this.bits & ~STATE_BITS) | STATES.indexOf(s);
  }
  /** Waiting on a precedent further down the stack (see recalc). */
  get waiting(): boolean {
    return (this.bits & WAITING) !== 0;
  }
  set waiting(b: boolean) {
    this.bits = b ? this.bits | WAITING : this.bits & ~WAITING;
  }
  /** The value depends, directly or through other cells, on the entity index. */
  get usesIndex(): boolean {
    return (this.bits & USES_INDEX) !== 0;
  }
  set usesIndex(b: boolean) {
    this.bits = b ? this.bits | USES_INDEX : this.bits & ~USES_INDEX;
  }

  /** Formula text that failed to parse or bind. */
  get invalidText(): string | null {
    return this.more?.invalidText ?? null;
  }
  set invalidText(t: string | null) {
    this.setMore("invalidText", t);
  }
  /**
   * Spills, on scratch sheets: a formula whose result is an array shows it in the cells below
   * and to its right. Those cells hold no content of their own: `spillOf` is their formula's
   * key. The formula keeps the cells it spilled into (`spill`) and its whole array (`array`),
   * for `A1#`.
   */
  get spillOf(): Key | null {
    return this.more?.spillOf ?? null;
  }
  set spillOf(k: Key | null) {
    this.setMore("spillOf", k);
  }
  get spill(): Key[] | null {
    return this.more?.spill ?? null;
  }
  set spill(ks: Key[] | null) {
    this.setMore("spill", ks);
  }
  get array(): Scalar[][] | null {
    return this.more?.array ?? null;
  }
  set array(a: Scalar[][] | null) {
    this.setMore("array", a);
  }

  private setMore<K extends keyof CellMore>(k: K, v: CellMore[K]): void {
    if (this.more === null) {
      if (v === null) return;
      this.more = { invalidText: null, spillOf: null, spill: null, array: null };
    }
    this.more[k] = v;
    const m = this.more;
    if (m.invalidText === null && m.spillOf === null && m.spill === null && m.array === null) this.more = null;
  }
}

/**
 * A constant cell: the literal itself, with no Cell object (DESIGN §12.4: most cells of a large
 * project are constants, and a Cell costs a few hundred bytes). Constants are read from a
 * CellStore per sheet: a project's own document's, which the engine only reads, or the engine's
 * own when it has no document (see the constructor). A Cell is kept only for a formula, formula
 * text that failed, or a cell a formula's array spilled into.
 */
type Lit = string | number | boolean;
/** A cell, as the engine reads it. */
type Entry = Cell | Lit;
const isCell = (x: Entry | undefined): x is Cell => typeof x === "object";
/** An entry's value, as a formula sees it before dates are read (see seenAt). */
const entryValue = (x: Entry | undefined): Scalar => (x === undefined ? null : isCell(x) ? x.value : x);

interface EntityRec {
  id: string;
  /** The ID in lower case: IDs are unique regardless of case. */
  lower: string;
  type: string;
  sheet: SheetId;
  row: RowId;
}

/** A field's column on one sheet, as ENTITIES(type, field) reads it; null when listing IDs. */
type ColumnOf = null | { k: "value"; v: Value } | { k: "cells"; sheet: SheetId; col: ColId };

interface Collect {
  deps: Set<Key>;
  ranges: RangeDep[];
  ents: Set<string>;
  types: Set<string>;
  fields: Set<string>;
  usesIndex: boolean;
}

interface EvalScope {
  owner: Key | null;
  hostSheet: SheetId | null;
  /** Pack whose reach applies; null for rules, which may read anything. */
  reachFrom: PackId | null;
  ruleEntity: RuleEntity | null;
  collect: Collect | null;
}

/** The entity a rule is checked for: types may share an ID (§5.2: idScope). */
export interface RuleEntity {
  id: string;
  type: string;
}

/** A result as a cell holds it: half of a surrogate pair, as LEFT("😀", 1) makes, is U+FFFD (text.ts). */
const whole = (v: Scalar): Scalar => (typeof v === "string" ? v.toWellFormed() : v);

const NUMBER_RE = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

export function parseInput(text: string): Scalar {
  if (text === "") return null;
  if (text.startsWith("'")) return text.slice(1);
  if (NUMBER_RE.test(text.trim())) return Number(text);
  const u = text.toUpperCase();
  if (u === "TRUE" || u === "FALSE") return u === "TRUE";
  return text;
}

export class Engine {
  readonly wb: Workbook;
  /** Cells that need a Cell (see Lit), by key. */
  private cells = new Map<Key, Cell>();
  /** The same, column-major per sheet, for range reads. Constants are in the sheets' CellStores. */
  private grid = new Map<SheetId, Map<ColId, Map<RowId, Cell>>>();
  /** Each sheet's constants: the document's (null: the engine keeps its own, in `stores`). */
  private readonly docCells: ((sheet: SheetId) => CellStore | undefined) | null;
  /** The engine's own stores, or the document's as last seen (a removed sheet's, while it's emptied). */
  private stores = new Map<SheetId, CellStore>();
  /** Per sheet, a number that changes whenever a formula's value or what it reads may have (valuesEpoch). */
  private epochs = new Map<SheetId, number>();
  /** Values were restored in this batch (restoreValues): when it ends, they're trusted, not worked out again. */
  private restoring = false;
  private rangeCache = new Map<SheetId, Map<string, { v: ArrayValue; usesIndex: boolean }>>();
  private rangeUsesIndex = false;
  /**
   * The formulas reading each cell: one key, a list of a few (up to SMALL_READERS), or a Set
   * past that. Most cells read are read by one or a few, and a Set costs over 100 bytes.
   */
  private dependents = new Map<Key, Key | Key[] | Set<Key>>();
  /** Keys in `dependents`, by column, for removing columns (rows are looked up by the sheet's columns). */
  private depsByCol = new Map<ColId, Set<Key>>();
  // Range watchers: all of them per sheet, plus an index by column (or "*" for whole-row ranges).
  private sheetRanges = new Map<SheetId, Set<RangeDep>>();
  private rangeIndex = new Map<SheetId, Map<ColId | "*", Set<RangeDep>>>();
  private entWatch = new Map<string, Set<Key>>(); // lower-case entity ID -> formulas
  private typeWatch = new Map<string, Set<Key>>(); // type -> formulas using ENTITIES(type)
  private fieldWatch = new Map<string, Set<Key>>(); // fieldKey -> formulas using ENTITIES(type, field)
  private entities = new Map<string, EntityRec[]>(); // lower-case ID -> records
  private dupIds = new Set<string>(); // lower-case IDs with more than one record
  private byType = new Map<string, EntityRec[]>(); // cache of typeRecs()
  private typeRows = new Map<string, Set<RowId>>();
  private rowEnt = new Map<RowId, EntityRec>();
  /** How many rows of each type each sheet holds (what a layout's change on a sheet can touch). */
  private sheetTypes = new Map<SheetId, Map<string, number>>();
  /** sheet -> type -> field -> column; null for a field the sheet has no column for (reads as blank). */
  private layouts = new Map<SheetId, Map<string, Map<string, ColId | null>>>();
  /** The same, the other way: sheet -> type -> column -> fields held there. */
  private layoutCols = new Map<SheetId, Map<string, Map<ColId, string[]>>>();
  private entitiesDirty = true;
  /** Duplicate IDs -> the row that won at the last rebuild (see rebuildEntities). */
  private dupWinner = new Map<string, string>();
  private dirtyEntityRows = new Map<RowId, SheetId>();
  /** Each sheet's columns A and B as of the last rebuild of the entity index. */
  private systemCols = new Map<SheetId, [ColId | undefined, ColId | undefined]>();

  private batchDepth = 0;
  private pending: Key[] = [];
  /** Stale precedents met during the current cell evaluation; null outside recalc. */
  private missing: Key[] | null = null;
  /** Precedents met during the current cell evaluation that are waiting further down the stack. */
  private waitingOn: Key[] | null = null;
  /** Cells written or recalculated since the last takeChanged(); "all" past CHANGE_LIMIT. */
  private changed: Set<Key> | "all" = new Set();
  /** Their rows, since the last takeChangedRows(): a second reader of the same news; "all" past ROW_CHANGE_LIMIT. */
  private changedRows: Map<RowId, SheetId> | "all" = new Map();
  /**
   * Implicit intersection reads the formula's own row or column of a range; "first" reads its
   * first cell instead, for the oracle: IronCalc spills a range there, as Excel 365 does, and
   * a single test cell shows the spill's first value.
   */
  intersection: "row" | "first" = "row";
  /**
   * Arrays spill (below), or a cell shows just its top-left value: for tests and the oracle,
   * which look at one cell a formula.
   */
  spills = true;
  /** Formulas whose result is an array where it may spill: they spill, or would. */
  private anchors = new Set<Key>();
  /** How often each spilled in this recalc: a spill that keeps changing what it reads is a cycle. */
  private respills = new Map<Key, number>();
  /** Those that don't fit: the rows and columns they'd need added. */
  private spillRoom = new Map<Key, { rows: number; cols: number }>();
  /** Formulas that called ROW() or COLUMN(), or picked a range's cell by where they are. */
  private positional = new Set<Key>();
  /** Formulas with SHEET or SHEETS, or naming a sheet that's gone: they read again when sheets come, go or move (sheetsChanged). */
  private sheetReaders = new Set<Key>();
  /** Formulas with FORMULATEXT: a formula's text names sheets and positions, so it changes as those do. */
  private textReaders = new Set<Key>();
  private scope: EvalScope = { owner: null, hostSheet: null, reachFrom: null, ruleEntity: null, collect: null };

  /** Number of formula evaluations in the last recalc (retries included). */
  lastEvaluations = 0;

  /**
   * Which column-A names are entity types. With a schema, only known keyed types count,
   * so singleton headers, field rows and typos never enter the entity index. Without
   * one (the S1 tests), any name that isn't a comment or a field row counts.
   */
  private entityType: (name: string) => boolean = (name) => !name.startsWith("#") && !name.startsWith(".");

  /**
   * `cells`, given, is where each sheet's cells are: a project's document, written before the
   * engine is told of each change (setContent and the like). The engine reads constants from
   * it and never writes it. Without it, the engine keeps the constants it's given itself.
   */
  constructor(wb: Workbook, cells?: (sheet: SheetId) => CellStore | undefined) {
    this.wb = wb;
    this.docCells = cells ?? null;
  }

  private fieldKind: (type: string, field: string) => FieldKind = () => "other";
  /** The traits a type includes (ENTITY(id, "Trait")), and the types a ref field refers to (REFS). */
  private typeInfo: { traits: (type: string) => ReadonlySet<string> | undefined; refTargets: (type: string, field: string) => readonly string[] | "any" | undefined } = {
    traits: () => undefined,
    refTargets: () => undefined,
  };

  /** Set what typeInfo knows; read as formulas evaluate, so it may follow a schema that changes. */
  setTypeInfo(info: Engine["typeInfo"]): void {
    this.typeInfo = info;
  }

  /** Whether an entity of `type` is one of `names` (types or traits). */
  private isOf(type: string, names: string | readonly string[]): boolean {
    const want = typeof names === "string" ? [names] : names;
    return want.some((n) => n === type || this.typeInfo.traits(type)?.has(n) === true);
  }

  /** Set how each field's literal cells read in formulas (FieldKind); everything recalculates. */
  setFieldKinds(kind: (type: string, field: string) => FieldKind): void {
    this.fieldKind = kind;
    this.recalcAll();
  }

  /** Set which column-A names are entity types (see `entityType`), and re-read every row. */
  setEntityTypes(isType: (name: string) => boolean): void {
    this.entityType = (name) => name !== "" && isType(name);
    this.entitiesDirty = true;
    if (this.batchDepth === 0) this.flush();
  }

  // ------------------------------------------------------------ public API

  /** Run several edits and recalculate once at the end. */
  batch<T>(fn: () => T): T {
    this.batchDepth++;
    try {
      return fn();
    } finally {
      if (--this.batchDepth === 0) this.flush();
    }
  }

  /** Set a cell from user input ("=A1+1", "42", "TRUE", "text", "" to clear). */
  set(sheet: SheetId, a1: string, input: string): void {
    const { row, col } = this.locate(sheet, a1);
    this.setById(sheet, row, col, input);
  }

  setAt(sheet: SheetId, rowPos: number, colPos: number, input: string): void {
    const s = this.wb.sheet(sheet);
    this.setById(sheet, s.rows.idAt(rowPos), s.cols.idAt(colPos), input);
  }

  get(sheet: SheetId, a1: string): Scalar {
    const { row, col } = this.locate(sheet, a1);
    return entryValue(this.entryAt(sheet, row, col));
  }

  getAt(sheet: SheetId, rowPos: number, colPos: number): Scalar {
    const s = this.wb.sheet(sheet);
    return entryValue(this.entryAt(sheet, s.rows.idAt(rowPos), s.cols.idAt(colPos)));
  }

  /** A cell: its Cell, its literal, or nothing. */
  private entryAt(sheet: SheetId, row: RowId, col: ColId): Entry | undefined {
    return this.grid.get(sheet)?.get(col)?.get(row) ?? this.store(sheet)?.literalAt(row, col);
  }

  /** A sheet's constants. */
  private store(sheet: SheetId): CellStore | undefined {
    if (this.docCells === null) return this.stores.get(sheet);
    const s = this.docCells(sheet);
    if (s === undefined) return this.stores.get(sheet);
    if (this.stores.get(sheet) !== s) this.stores.set(sheet, s);
    return s;
  }

  /** Keep a constant (undefined: none), if the engine keeps its own; a document has it already. */
  private putLit(sheet: SheetId, row: RowId, col: ColId, v: Lit | undefined): void {
    if (this.docCells !== null) return;
    let st = this.stores.get(sheet);
    if (v === undefined) {
      st?.put(row, col, undefined);
      return;
    }
    if (!st) this.stores.set(sheet, (st = new CellStore()));
    st.put(row, col, { v });
  }

  /** Each cell of a sheet: its Cells, then its literals. */
  private eachCell(sheet: SheetId, fn: (row: RowId, col: ColId) => void): void {
    for (const [col, m] of this.grid.get(sheet) ?? []) for (const row of m.keys()) fn(row, col);
    this.store(sheet)?.forEachCell((row, col, c) => {
      if (c !== null && "v" in c) fn(row, col);
    });
  }

  /**
   * Each formula of a sheet (not the cells its array spills into), its value, and its text as
   * the formula bar shows it, given only when `text` says the value alone isn't enough: for a
   * search reading every cell, without a lookup by key for each.
   */
  forEachFormula(sheet: SheetId, fn: (row: RowId, col: ColId, value: Scalar, text: () => string, lower: () => string) => void): void {
    this.flush();
    for (const [col, m] of this.grid.get(sheet) ?? [])
      for (const [row, c] of m) {
        const f = c.formula;
        if (!f) continue;
        const bad = c.invalidText;
        if (bad != null) fn(row, col, c.value, () => bad, () => bad.toLowerCase());
        else fn(row, col, c.value, () => render(f, { wb: this.wb, sheet }), () => this.formulaLower(c, f, sheet));
      }
  }

  /**
   * A formula's text, lower-cased, kept on its cell once worked out (a search reads every
   * formula's, again and again): worked out again once the formula, the workbook's names, or
   * the positions on its sheet have changed. One that reads another sheet isn't kept.
   */
  private formulaLower(c: Cell, f: Expr, sheet: SheetId): string {
    const s = this.wb.sheet(sheet);
    const at = this.wb.names + s.rows.shifts + s.cols.shifts;
    if (c.shown !== null && c.shownAt === at) return c.shown;
    let elsewhere = false;
    const lower = render(f, { wb: this.wb, sheet, track: (a) => void (a !== s.rows && a !== s.cols && (elsewhere = true)) }).toLowerCase();
    if (!elsewhere) {
      c.shown = lower;
      c.shownAt = at;
    }
    return lower;
  }

  /** A cell by stable IDs, without materialising rows or columns. */
  cellById(sheet: SheetId, row: RowId, col: ColId): { value: Scalar; formula: boolean; spilled: boolean } {
    this.flush();
    const c = this.entryAt(sheet, row, col);
    if (!isCell(c)) return { value: c ?? null, formula: false, spilled: false };
    return { value: c.value, formula: c.formula != null || c.invalidText != null, spilled: c.spillOf != null };
  }

  /**
   * The spill a cell is part of, its formula's or a spilled cell: where its formula is and how
   * big the array is, for outlining it. Null for any other cell, or a formula that didn't spill.
   */
  spillArea(sheet: SheetId, row: RowId, col: ColId): { row: RowId; col: ColId; rows: number; cols: number } | null {
    this.flush();
    const c = this.cells.get(keyOf(sheet, row, col));
    const a = c?.spillOf != null ? this.cells.get(c.spillOf) : c;
    if (!a?.array || a.spill === null) return null;
    return { row: a.row, col: a.col, rows: a.array.length, cols: a.array[0]?.length ?? 0 };
  }

  /** The formulas that read an entity by its ID (ENTITY("x"), as last worked out), by their cells. */
  formulasReadingEntity(id: string): { sheet: SheetId; row: RowId; col: ColId }[] {
    this.flush();
    const out: { sheet: SheetId; row: RowId; col: ColId }[] = [];
    for (const k of this.entWatch.get(id.toLowerCase()) ?? []) {
      const [sheet, row, col] = k.split("|") as [SheetId, RowId, ColId];
      out.push({ sheet, row, col });
    }
    return out;
  }

  /**
   * The rows and columns a formula's array needs added below and to the right of the sheet's
   * to spill (it shows #SPILL! until then); null if it needs none.
   */
  spillNeeds(sheet: SheetId, row: RowId, col: ColId): { rows: number; cols: number } | null {
    this.flush();
    return this.spillRoom.get(keyOf(sheet, row, col)) ?? null;
  }

  /**
   * Cells written or recalculated since the last call, for grids to repaint just those.
   * A value may be unchanged; structure changes are not covered (repaint everything).
   * After a large change (a load, a paste of thousands of cells) this is "all": repaint
   * everything, as listing every cell would cost more than it saves.
   */
  takeChanged(): { sheet: SheetId; row: RowId; col: ColId }[] | "all" {
    this.flush();
    const was = this.changed;
    this.changed = new Set();
    if (was === "all") return "all";
    return [...was].map((k) => {
      const [sheet, row, col] = k.split("|") as [SheetId, RowId, ColId];
      return { sheet, row, col };
    });
  }

  /**
   * Rows with a cell written or recalculated since the last call, for a reader that keeps
   * something per row (the project's projection). Independent of takeChanged().
   */
  takeChangedRows(): Map<RowId, SheetId> | "all" {
    this.flush();
    const out = this.changedRows;
    this.changedRows = new Map();
    return out;
  }

  private bump(sheet: SheetId): void {
    this.epochs.set(sheet, (this.epochs.get(sheet) ?? 0) + 1);
  }

  /** A number that changes whenever a cell on the sheet is written or its value may have changed; without recalculating first. */
  cellsEpoch(sheet: SheetId): number {
    return this.epochs.get(sheet) ?? 0;
  }

  /**
   * A number for a sheet's formulas as saved (savedValues): the same number means the same
   * values and dependencies, so what was saved for it can be reused. Flushes first.
   */
  valuesEpoch(sheet: SheetId): number {
    this.flush();
    return this.epochs.get(sheet) ?? 0;
  }

  /**
   * A sheet's formulas, worked out, with what each read (SavedValue): to save with a snapshot
   * of the same document. Left out, and so worked out again when restored: formulas waiting
   * on a cycle, spills, ranges, and formulas that read where they are or the list of sheets
   * (they keep state of their own), and numbers JSON can't hold.
   */
  savedValues(sheet: SheetId): SavedValue[] {
    this.flush();
    const out: SavedValue[] = [];
    for (const m of this.grid.get(sheet)?.values() ?? [])
      for (const c of m.values()) {
        if (c.formula === null || c.state !== "fresh" || c.waiting || c.spillOf !== null || c.spill !== null || c.array !== null) continue;
        if (c.watch?.ranges.length || this.positional.has(c.key) || this.sheetReaders.has(c.key) || this.textReaders.has(c.key) || this.anchors.has(c.key) || this.spillRoom.has(c.key)) continue;
        const v = c.value;
        if (typeof v === "number" && !Number.isFinite(v)) continue;
        const value: SavedScalar = v instanceof FError ? (v.detail === undefined ? { e: v.code } : { e: v.code, m: v.detail }) : (v as SavedScalar);
        const rec: SavedValue = [c.row, c.col, value, c.deps === NONE ? 0 : c.deps, c.usesIndex ? 1 : 0];
        const w = c.watch;
        if (w) rec.push(w.ents, w.types, w.fields);
        out.push(rec);
      }
    return out;
  }

  /**
   * Formulas' values and what they read, as savedValues gave them for this same document,
   * after loadCells and in the same batch: when the batch ends, those formulas are taken as
   * worked out, and the rest (left out, or not matching a formula here) worked out as usual.
   */
  restoreValues(sheet: SheetId, saved: Iterable<SavedValue>): void {
    if (this.batchDepth === 0) throw new Error("restoreValues: in a batch, after loadCells");
    // Directly, not through commitDeps: each cell was just loaded, so it reads nothing yet, and
    // the saved lists are used as they are (savedValues gives each key once).
    const grid = this.grid.get(sheet);
    if (!grid) return;
    let colId: ColId | undefined;
    let column: Map<RowId, Cell> | undefined;
    for (const [row, col, value, deps, flags, ents, types, fields] of saved) {
      if (col !== colId) {
        colId = col;
        column = grid.get(col);
      }
      const c = column?.get(row);
      if (!c || c.formula === null || c.state !== "stale" || c.deps !== NONE || c.watch !== null) continue;
      c.value = value !== null && typeof value === "object" ? new FError(value.e, value.m) : value;
      c.state = "fresh";
      c.usesIndex = (flags & 1) !== 0;
      if (deps !== 0) {
        c.deps = deps;
        if (typeof deps === "string") this.addDependent(deps, c.key);
        else for (const d of deps) this.addDependent(d, c.key);
      }
      if (ents?.length || types?.length || fields?.length) {
        const w: Watch = { ranges: NONE, ents: ents?.length ? ents : NONE, types: types?.length ? types : NONE, fields: fields?.length ? fields : NONE };
        c.watch = w;
        for (const [list, watch] of [[w.ents, this.entWatch], [w.types, this.typeWatch], [w.fields, this.fieldWatch]] as const)
          for (const x of list) {
            let set = watch.get(x);
            if (!set) watch.set(x, (set = new Set()));
            set.add(c.key);
          }
      }
    }
    this.bump(sheet);
    this.restoring = true;
  }

  /** A cell written or recalculated; `row`, its row's reader hears of it too (a recalculation tells it only once the value differs: noteRow). */
  private noteChanged(k: Key, sheet: SheetId, row: RowId, rowToo = true): void {
    this.bump(sheet);
    if (this.changed !== "all") {
      this.changed.add(k);
      if (this.changed.size > CHANGE_LIMIT) this.changed = "all";
    }
    if (rowToo) this.noteRow(sheet, row);
  }

  private noteRow(sheet: SheetId, row: RowId): void {
    if (this.changedRows !== "all") {
      this.changedRows.set(row, sheet);
      if (this.changedRows.size > ROW_CHANGE_LIMIT) this.changedRows = "all";
    }
  }

  /** Formula text as the grid would show it now, or null for a constant. */
  formula(sheet: SheetId, a1: string): string | null {
    const { row, col } = this.locate(sheet, a1);
    const c = this.cells.get(keyOf(sheet, row, col));
    if (!c) return null;
    if (c.invalidText !== null) return c.invalidText;
    return c.formula ? render(c.formula, { wb: this.wb, sheet }) : null;
  }

  /** A cell's formula text, by its row and column IDs (as `formula`): for reading many without locating each. */
  formulaById(sheet: SheetId, row: RowId, col: ColId): string | null {
    const c = this.cells.get(keyOf(sheet, row, col));
    if (!c) return null;
    if (c.invalidText !== null) return c.invalidText;
    return c.formula ? render(c.formula, { wb: this.wb, sheet }) : null;
  }

  /** Copy a cell's formula, shifting relative references (copy-paste / fill). */
  copy(sheet: SheetId, fromA1: string, toSheet: SheetId, toA1: string): void {
    const text = this.formula(sheet, fromA1);
    if (text === null) {
      const v = this.get(sheet, fromA1);
      this.set(toSheet, toA1, v === null ? "" : typeof v === "string" ? `'${v}` : String(toText(v)));
      return;
    }
    const s = this.wb.sheet(sheet);
    const t = this.wb.sheet(toSheet);
    const from = this.locate(sheet, fromA1);
    const to = this.locate(toSheet, toA1);
    const dRow = t.rows.posOf(to.row)! - s.rows.posOf(from.row)!;
    const dCol = t.cols.posOf(to.col)! - s.cols.posOf(from.col)!;
    try {
      const shifted = shift(parseFormula(text), dRow, dCol);
      this.setFormula(toSheet, to.row, to.col, text, () => bind(shifted, { wb: this.wb, sheet: toSheet }));
    } catch (e) {
      if (!(e instanceof BindError)) throw e;
      this.setById(toSheet, to.row, to.col, "=#REF!");
    }
  }

  insertRows(sheet: SheetId, pos: number, count = 1): RowId[] {
    const ids = this.wb.sheet(sheet).rows.insert(pos, count);
    this.structureChanged(sheet, false, [], { ids, order: false });
    return ids;
  }

  deleteRows(sheet: SheetId, pos: number, count = 1): RowId[] {
    const ids = this.wb.sheet(sheet).rows.delete(pos, count);
    this.structureChanged(sheet, false, [...this.cellsOn(sheet, "row", ids), ...this.readersOf(sheet, "row", ids)], { ids, order: false });
    return ids;
  }

  /** Bring deleted rows back (the inverse op a revert would apply). */
  restoreRows(sheet: SheetId, ids: readonly RowId[]): void {
    this.wb.sheet(sheet).rows.restore(ids);
    this.structureChanged(sheet, false, [...this.cellsOn(sheet, "row", ids), ...this.readersOf(sheet, "row", ids)], { ids, order: false });
  }

  moveRows(sheet: SheetId, pos: number, count: number, to: number): void {
    const rows = this.wb.sheet(sheet).rows;
    const ids = rows.liveIds().slice(pos - 1, pos - 1 + count);
    rows.move(pos, count, to);
    this.structureChanged(sheet, false, [], { ids, order: true });
  }

  insertCols(sheet: SheetId, pos: number, count = 1): ColId[] {
    const ids = this.wb.sheet(sheet).cols.insert(pos, count);
    this.structureChanged(sheet, true, [], { ids, order: false });
    return ids;
  }

  deleteCols(sheet: SheetId, pos: number, count = 1): ColId[] {
    const ids = this.wb.sheet(sheet).cols.delete(pos, count);
    this.structureChanged(sheet, true, [...this.cellsOn(sheet, "col", ids), ...this.readersOf(sheet, "col", ids)], { ids, order: false });
    return ids;
  }

  // ------------------------------------------------------------ by stable ID (ops)

  /** Set a cell's stored content (see content.ts). */
  setContent(sheet: SheetId, row: RowId, col: ColId, content: Content): void {
    if (content === null || "v" in content) return this.setValue(sheet, row, col, content === null ? null : content.v);
    if ("f" in content) return this.setFormula(sheet, row, col, "", () => content.f);
    const k = keyOf(sheet, row, col);
    this.overwrite(k, false);
    this.noteChanged(k, sheet, row);
    const c = this.cells.get(k) ?? this.newCell(sheet, row, col);
    this.commitDeps(c, null);
    c.formula = null;
    c.invalidText = content.bad;
    c.value = new FError(content.code, content.message);
    c.state = "fresh";
    c.usesIndex = false;
    this.touchedCell(sheet, row, col);
    this.pending.push(k);
    if (this.batchDepth === 0) this.flush();
  }

  /**
   * Every cell of a sheet just made, at once (building a project from a document): no
   * dependents to tell and nothing stale yet, so none of setContent's bookkeeping. The
   * formulas, and the entity index, are worked out together when the batch ends.
   * `cells` gives each cell with its row and column IDs (a document's CellStore).
   */
  loadCells(sheet: SheetId, cells: { forEachCell(fn: (row: RowId, col: ColId, c: Content) => void): void }): void {
    const s = this.wb.sheet(sheet);
    if (this.grid.get(sheet)?.size) throw new Error(`loadCells: ${sheet} has cells already`);
    const data = s.kind === "data";
    const [a, b] = [s.cols.length >= 1 ? s.cols.idAt(1) : null, s.cols.length >= 2 ? s.cols.idAt(2) : null];
    cells.forEachCell((row, col, content) => {
      if (content === null) return;
      if (data && (col === a || col === b)) this.dirtyEntityRows.set(row, sheet);
      if ("v" in content) {
        this.putLit(sheet, row, col, content.v);
        return;
      }
      const c = this.newCell(sheet, row, col);
      if ("f" in content) {
        c.formula = content.f;
        this.noteFormula(c.formula);
        c.state = "stale";
        this.pending.push(c.key);
      } else {
        c.invalidText = content.bad;
        c.value = new FError(content.code, content.message);
      }
    });
    this.changed = "all";
    this.changedRows = "all";
    if (this.batchDepth === 0) this.flush();
  }

  /** A cell's stored content. */
  content(sheet: SheetId, row: RowId, col: ColId): Content {
    const c = this.entryAt(sheet, row, col);
    if (c === undefined) return null;
    if (!isCell(c)) return { v: c };
    if (c.spillOf !== null) return null;
    if (c.invalidText !== null) {
      const e = c.value as FError;
      return { bad: c.invalidText, code: e.code, message: e.detail ?? "" };
    }
    if (c.formula) return { f: c.formula };
    return c.value === null || isErr(c.value) ? null : { v: c.value };
  }

  insertIds(sheet: SheetId, axis: "row" | "col", after: string | null, ids: readonly string[]): void {
    this.axis(sheet, axis).insertIds(after, ids);
    this.structureChanged(sheet, axis === "col", [], { ids, order: false });
  }

  /**
   * Rows or columns the workbook made past a sheet's end (idAt): what reads whole columns, or
   * waited for room to spill, hears of them, as it would of inserted ones; at the next flush.
   */
  idsAppended(sheet: SheetId, axis: "row" | "col", ids: readonly string[]): void {
    this.batchDepth++;
    try {
      this.structureChanged(sheet, axis === "col", [], { ids, order: false });
    } finally {
      this.batchDepth--;
    }
  }

  /** Remove IDs entirely. Their cells must already be empty. */
  purgeIds(sheet: SheetId, axis: "row" | "col", ids: readonly string[]): void {
    this.axis(sheet, axis).purgeIds(ids);
    this.structureChanged(sheet, axis === "col", [], { ids, order: false });
  }

  killIds(sheet: SheetId, axis: "row" | "col", ids: readonly string[]): void {
    this.axis(sheet, axis).killIds(ids);
    this.structureChanged(sheet, axis === "col", [...this.cellsOn(sheet, axis, ids), ...this.readersOf(sheet, axis, ids)], { ids, order: false });
  }

  restoreIds(sheet: SheetId, axis: "row" | "col", ids: readonly string[]): void {
    this.axis(sheet, axis).restore(ids);
    this.structureChanged(sheet, axis === "col", [...this.cellsOn(sheet, axis, ids), ...this.readersOf(sheet, axis, ids)], { ids, order: false });
  }

  /**
   * Formulas that read a position in these rows or columns, even an empty one (it has
   * no cell, so nothing else would tell them): a delete turns the read into #REF!.
   */
  private readersOf(sheet: SheetId, axis: "row" | "col", ids: readonly string[]): Key[] {
    const out: Key[] = [];
    if (axis === "row") {
      const cols = this.wb.sheet(sheet).cols.order();
      for (const row of ids) for (const col of cols) this.eachDependent(keyOf(sheet, row, col), (r) => out.push(r));
    } else
      for (const id of ids)
        for (const k of this.depsByCol.get(id) ?? []) if (k.startsWith(`${sheet}|`)) this.eachDependent(k, (r) => out.push(r));
    return out;
  }

  moveIds(sheet: SheetId, axis: "row" | "col", after: string | null, ids: readonly string[]): void {
    this.axis(sheet, axis).moveIds(after, ids);
    this.structureChanged(sheet, axis === "col", [], { ids, order: true });
  }

  /**
   * Empty a sheet that's being removed, cell by cell, so formulas elsewhere that read it are
   * told (they read #REF! once it's gone).
   */
  clearSheet(sheet: SheetId): void {
    const all: [RowId, ColId][] = [];
    this.eachCell(sheet, (row, col) => all.push([row, col]));
    this.batch(() => {
      for (const [row, col] of all) this.setContent(sheet, row, col, null);
    });
  }

  private countType(sheet: SheetId, type: string, by: number): void {
    let m = this.sheetTypes.get(sheet);
    if (!m) this.sheetTypes.set(sheet, (m = new Map()));
    const n = (m.get(type) ?? 0) + by;
    if (n > 0) m.set(type, n);
    else m.delete(type);
  }

  /** Forget a sheet's layouts (the sheet is being removed; emptied first by clearSheet). */
  dropSheet(sheet: SheetId): void {
    // Its entity rows go from the type index now (left there, sorting a type's rows would look
    // the sheet up), and from the rest as rows that changed: so the index is patched, not built
    // again, and formulas looking those entities up are told.
    // And so are those that read its cells, empty ones too, or ranges of it.
    const s = this.wb.sheets.get(sheet);
    if (s) pushAll(this.pending, this.readersOf(sheet, "col", s.cols.order()));
    for (const rd of this.sheetRanges.get(sheet) ?? []) this.pending.push(rd.owner);
    for (const [row, rec] of this.rowEnt)
      if (rec.sheet === sheet) {
        this.typeRows.get(rec.type)?.delete(row);
        this.byType.delete(rec.type);
        this.dirtyEntityRows.set(row, sheet);
      }
    this.sheetTypes.delete(sheet);
    this.layouts.delete(sheet);
    this.layoutCols.delete(sheet);
    this.grid.delete(sheet);
    this.stores.delete(sheet);
    this.rangeCache.delete(sheet);
    if (this.batchDepth === 0) this.flush();
  }

  /** Forget a sheet's entity layouts for types not in `types` (no longer entity types). */
  keepLayouts(sheet: SheetId, types: ReadonlySet<string>): void {
    for (const m of [this.layouts.get(sheet), this.layoutCols.get(sheet)]) for (const t of [...(m?.keys() ?? [])]) if (!types.has(t)) m!.delete(t);
  }

  /**
   * The schema changed in what formulas see of these types: how their fields' literals read
   * (setFieldKinds' function now says otherwise), or, with `entityTypes`, which names in
   * column A are entity types (setEntityTypes' function). What reads them recalculates, not
   * every formula, and of a type's entities' readers only those naming a field that changed
   * (fieldsRead); a layout that changed wakes its readers itself (setLayoutColumns).
   */
  schemaTypesChanged(types: ReadonlyMap<string, FieldsChanged>, entityTypes: boolean): void {
    if (entityTypes) {
      this.entitiesDirty = true;
      // Whether column B is an ID (with the ID rules) depends on column A being a type.
      for (const s of this.wb.sheets.values()) if (s.kind === "data" && s.cols.length >= 2) this.pushColumn(s.id, s.cols.liveIds()[1]);
    }
    for (const [type, changed] of types) {
      const fields = this.fieldsMaybeRead(changed.fields);
      if (fields === "all" || fields.size > 0 || changed.time)
        for (const row of this.typeRows.get(type) ?? []) {
          const rec = this.rowEnt.get(row)!;
          this.wakeReaders(rec.lower, fields);
          if (changed.time) pushAll(this.pending, this.timeLiterals(rec.sheet, row));
        }
      pushAll(this.pending, this.typeWatch.get(type) ?? []);
    }
    if (this.batchDepth === 0) this.flush();
  }

  /**
   * Field names some formula reads of entities, or has (fieldsRead): made on first asking, then
   * added to as formulas are set, never taken from. A field no formula names has no readers to
   * wake, as a field just added mostly hasn't.
   */
  private namesRead: Set<string> | null = null;

  /** Of these fields, the ones some formula may read ("all" stays so). */
  private fieldsMaybeRead(fields: ReadonlySet<string> | "all"): ReadonlySet<string> | "all" {
    if (fields === "all") return fields;
    if (!this.namesRead) {
      this.namesRead = new Set();
      for (const c of this.cells.values()) if (c.formula) for (const n of fieldsRead(c.formula)) this.namesRead.add(n);
    }
    const out = new Set<string>();
    for (const f of fields) if (this.namesRead.has(f)) out.add(f);
    return out;
  }

  private noteFormula(e: Expr): void {
    if (this.namesRead) for (const n of fieldsRead(e)) this.namesRead.add(n);
  }

  /** Mark for recalculation the formulas reading an entity (by its ID in lower case) that name one of these fields. */
  private wakeReaders(lower: string, fields: ReadonlySet<string> | "all"): void {
    if (fields !== "all" && fields.size === 0) return;
    const readers = this.entWatch.get(lower);
    if (!readers) return;
    if (fields === "all") return pushAll(this.pending, readers);
    for (const k of readers) {
      const f = this.cells.get(k)?.formula;
      if (!f) continue;
      for (const name of fieldsRead(f))
        if (fields.has(name)) {
          this.pending.push(k);
          break;
        }
    }
  }

  /** Sheets or packs were added, removed, renamed or reordered: SHEET and SHEETS read again. */
  sheetsChanged(): void {
    for (const set of [this.sheetReaders, this.textReaders]) for (const k of set) if (this.cells.get(k)?.formula) this.pending.push(k);
    if (this.batchDepth === 0) this.flush();
  }

  /** Sheets or packs are in another order: so are types' entities, and which of two with one ID is first. */
  sheetsReordered(): void {
    this.entitiesDirty = true;
    this.byType.clear();
    for (const w of this.typeWatch.values()) pushAll(this.pending, w);
    this.sheetsChanged();
  }

  /** Everything recalculates: a sheet or pack was renamed or moved, so names and reach may differ. */
  recalcAll(): void {
    this.entitiesDirty = true;
    for (const c of this.cells.values()) if (c.formula) this.pending.push(c.key);
    if (this.batchDepth === 0) this.flush();
  }

  private axis(sheet: SheetId, axis: "row" | "col") {
    const s = this.wb.sheet(sheet);
    return axis === "row" ? s.rows : s.cols;
  }

  /** Move a sheet to another pack. Reach may change anywhere, so everything recalculates. */
  /** A pack moved: what every formula may reach changes (§7.2), so each is bound again. */
  setPackParent(pack: PackId, parent: PackId): void {
    this.wb.packs.get(pack)!.parent = parent;
    this.entitiesDirty = true;
    for (const c of this.cells.values()) if (c.formula) this.pending.push(c.key);
    if (this.batchDepth === 0) this.flush();
  }

  setSheetPack(sheet: SheetId, pack: PackId): void {
    this.wb.sheet(sheet).pack = pack;
    this.entitiesDirty = true;
    for (const c of this.cells.values()) if (c.formula) this.pending.push(c.key);
    if (this.batchDepth === 0) this.flush();
  }

  /**
   * Column layout for entity rows of `type` on a sheet: fields in order, starting at
   * column C (A is the type, B the ID). Stored against column IDs, so it survives
   * column moves.
   */
  setLayout(sheet: SheetId, type: string, fields: readonly string[], firstCol = 3): void {
    const cols = this.wb.sheet(sheet).cols;
    this.setLayoutColumns(sheet, type, new Map(fields.map((f, i) => [f, cols.idAt(firstCol + i)])));
  }

  /**
   * The same, with each field's column given directly. Only fields held in one cell are
   * listed: `ENTITY(id).field` reads exactly one cell.
   */
  setLayoutColumns(sheet: SheetId, type: string, fields: ReadonlyMap<string, ColId | null>): void {
    let bySheet = this.layouts.get(sheet);
    if (!bySheet) this.layouts.set(sheet, (bySheet = new Map()));
    const old = bySheet.get(type);
    if (old && old.size === fields.size && [...fields].every(([f, c]) => old.get(f) === c)) return;
    // The fields whose column changed, and the columns they leave or take.
    let changed: Set<string> | "all" = "all";
    let moved: Set<ColId> | null = null;
    if (old) {
      changed = new Set();
      moved = new Set();
      for (const f of new Set([...old.keys(), ...fields.keys()])) {
        const a = old.get(f), b = fields.get(f);
        if (a === b) continue;
        changed.add(f);
        if (a) moved.add(a);
        if (b) moved.add(b);
      }
    }
    bySheet.set(type, new Map(fields));
    let cols = this.layoutCols.get(sheet);
    if (!cols) this.layoutCols.set(sheet, (cols = new Map()));
    const byCol = new Map<ColId, string[]>();
    for (const [f, c] of fields) if (c !== null) byCol.set(c, [...(byCol.get(c) ?? []), f]);
    cols.set(type, byCol);
    // Formulas reading these entities' fields that moved must re-resolve their columns; and
    // literals may read differently in the columns they left or took (a date column moved).
    // The sheet's own rows, not every row of the type: a type across many sheets would be read
    // once for each.
    const wake = this.fieldsMaybeRead(changed);
    const rows = this.wb.sheet(sheet).rows;
    const ours = (row: RowId): boolean => {
      const rec = this.rowEnt.get(row);
      return rec?.type === type && rec.sheet === sheet;
    };
    // A sheet with no rows of the type (every type has a layout on every sheet) has none to tell.
    const here = (this.sheetTypes.get(sheet)?.get(type) ?? 0) > 0;
    if (here && (wake === "all" || wake.size > 0 || moved === null))
      for (const row of rows.liveIds()) {
        if (!ours(row)) continue;
        this.wakeReaders(this.rowEnt.get(row)!.id.toLowerCase(), wake);
        if (moved === null || moved.size) pushAll(this.pending, this.timeLiterals(sheet, row, moved));
      }
    else if (here && moved?.size) {
      // Only literals that may read as times, in the columns moved: those columns' cells, not
      // every row (a column a new field takes is empty), and few of them.
      const st = this.store(sheet);
      const mayBeTime = (s: unknown): boolean => typeof s === "string" && MAY_BE_TIME.test(s);
      for (const col of moved)
        st?.eachInColumn(col, (row) => {
          if (rows.posOf(row) !== null && ours(row)) this.pending.push(keyOf(sheet, row, col));
        }, mayBeTime);
    }
    pushAll(this.pending, this.typeWatch.get(type) ?? []);
    if (this.batchDepth === 0) this.flush();
  }

  /** Evaluate a validation rule (§5.7) for one entity, or globally when `entity` is null. */
  evalRule(text: string, entity: RuleEntity | string | null = null): Value {
    if (typeof entity === "string") {
      const rec = this.findEntity(entity);
      if (isErr(rec)) return rec;
      entity = { id: rec.id, type: rec.type };
    }
    return this.ruleEvaluator(text)(entity);
  }

  /**
   * A validation rule (§5.7), parsed once, to evaluate for entity after entity (or globally,
   * for null) while nothing is edited: parsing it for each is most of the time on a large project.
   */
  ruleEvaluator(text: string): (entity: RuleEntity | null) => Value {
    this.flush();
    const raw = parseFormula(text, { mode: "rule" });
    // Rules contain no cell references, so binding needs no real host.
    const expr = bind(raw, { wb: this.wb, sheet: "" });
    return (entity) => this.evalBound(expr, entity);
  }

  private evalBound(expr: Expr, entity: RuleEntity | null): Value {
    this.flush();
    const saved = this.scope;
    this.scope = { owner: null, hostSheet: null, reachFrom: null, ruleEntity: entity, collect: null };
    try {
      return this.eval(expr);
    } finally {
      this.scope = saved;
    }
  }

  // ------------------------------------------------------------ editing internals

  private locate(sheet: SheetId, a1: string): { row: RowId; col: ColId } {
    const m = /^([A-Za-z]{1,3})([0-9]+)$/.exec(a1);
    if (!m) throw new Error(`bad cell address ${a1}`);
    const s = this.wb.sheet(sheet);
    return { row: s.rows.idAt(Number(m[2])), col: s.cols.idAt(colToNumber(m[1]!)) };
  }

  private setById(sheet: SheetId, row: RowId, col: ColId, input: string): void {
    if (input.startsWith("=") && input.length > 1) {
      this.setFormula(sheet, row, col, input, () => bind(parseFormula(input), { wb: this.wb, sheet }));
      return;
    }
    this.setValue(sheet, row, col, parseInput(input));
  }

  /**
   * Before content is written to a cell: a spilled cell becomes the writer's (its formula
   * finds it in the way); a formula that spilled takes its spill back. False when there's
   * nothing to do: clearing a spilled cell, which has no content to clear.
   */
  private overwrite(k: Key, clearing: boolean): boolean {
    const c = this.cells.get(k);
    if (!c) return true;
    if (c.spillOf !== null) {
      if (clearing) return false;
      this.pending.push(c.spillOf);
      c.spillOf = null;
      c.value = null;
    }
    if (this.anchors.delete(k)) pushAll(this.pending, this.unspill(c));
    this.spillRoom.delete(k);
    return true;
  }

  private setValue(sheet: SheetId, row: RowId, col: ColId, value: Scalar): void {
    const k = keyOf(sheet, row, col);
    if (!this.overwrite(k, value === null)) return;
    this.noteChanged(k, sheet, row);
    const c = this.cells.get(k);
    if (c) {
      this.commitDeps(c, null);
      this.forget(c);
    }
    if (value === null || !isErr(value)) this.putLit(sheet, row, col, value ?? undefined);
    else this.newCell(sheet, row, col).value = value; // an error typed as a value (no input makes one)
    this.touchedCell(sheet, row, col);
    this.pending.push(k);
    if (this.batchDepth === 0) this.flush();
  }

  private setFormula(sheet: SheetId, row: RowId, col: ColId, text: string, make: () => Expr): void {
    const k = keyOf(sheet, row, col);
    this.overwrite(k, false);
    this.noteChanged(k, sheet, row);
    const c = this.cells.get(k) ?? this.newCell(sheet, row, col);
    try {
      c.formula = make();
      this.noteFormula(c.formula);
      c.invalidText = null;
      c.state = "stale";
    } catch (e) {
      if (!(e instanceof FormulaSyntaxError) && !(e instanceof BindError)) throw e;
      this.commitDeps(c, null);
      c.formula = null;
      c.invalidText = text;
      c.value = new FError(e instanceof BindError ? e.code : "#ERROR!", e.message);
      c.state = "fresh";
      c.usesIndex = false;
    }
    this.touchedCell(sheet, row, col);
    this.pending.push(k);
    if (this.batchDepth === 0) this.flush();
  }

  private newCell(sheet: SheetId, row: RowId, col: ColId): Cell {
    const k = keyOf(sheet, row, col);
    const c = new Cell(k, sheet, row, col);
    this.bump(sheet);
    this.cells.set(k, c);
    let g = this.grid.get(sheet);
    if (!g) this.grid.set(sheet, (g = new Map()));
    let gc = g.get(col);
    if (!gc) g.set(col, (gc = new Map()));
    gc.set(row, c);
    this.putLit(sheet, row, col, undefined); // it holds no constant now
    return c;
  }

  private forget(c: Cell): void {
    this.bump(c.sheet);
    this.cells.delete(c.key);
    const gc = this.grid.get(c.sheet)?.get(c.col);
    if (gc?.get(c.row) === c) gc.delete(c.row);
  }

  /** Edits in column A or B can change the entity index. */
  private touchedCell(sheet: SheetId, row: RowId, col: ColId): void {
    if (this.wb.sheet(sheet).kind !== "data") return;
    const pos = this.wb.sheet(sheet).cols.posOf(col);
    if (pos === 1 || pos === 2) this.dirtyEntityRows.set(row, sheet);
    const cols = this.wb.sheet(sheet).cols;
    if (pos === 1 && cols.length >= 2) {
      // Whether column B is an ID (with the ID rules) depends on column A. (A sheet with no
      // column B has nothing there: idAt would make one, past its end.)
      const b = this.entryAt(sheet, row, cols.idAt(2));
      if (isCell(b) && b.formula) this.pending.push(b.key);
    }
  }

  /** A column's formulas are to be worked out again. */
  private pushColumn(sheet: SheetId, col: ColId | undefined): void {
    if (col !== undefined) for (const c of this.grid.get(sheet)?.get(col)?.values() ?? []) if (c.formula) this.pending.push(c.key);
  }

  /** Keys of the cells in these rows or columns of a sheet. */
  private cellsOn(sheet: SheetId, axis: "row" | "col", ids: readonly string[]): Key[] {
    const out: Key[] = [];
    const g = this.grid.get(sheet);
    const st = this.store(sheet);
    if (axis === "col")
      for (const id of ids) {
        for (const row of g?.get(id)?.keys() ?? []) out.push(keyOf(sheet, row, id));
        st?.eachInColumn(id, (row) => out.push(keyOf(sheet, row, id)));
      }
    else {
      for (const [col, colMap] of g ?? []) for (const id of ids) if (colMap.has(id)) out.push(keyOf(sheet, id, col));
      if (st)
        for (const id of ids) {
          const n = st.rowNumber(id);
          if (n === undefined) continue;
          for (const col of st.columnIds()) if (slotIn(st.column(col)!, n) !== undefined) out.push(keyOf(sheet, id, col));
        }
    }
    return out;
  }

  /**
   * Rows or columns were inserted, removed, restored or moved. A row change touches only
   * its rows: their entities appear or go, or (for a move) their order changes. A column
   * change leaves the entity index alone unless columns A and B are no longer what they
   * were (ops never move them; the position-based S1 API can).
   */
  private structureChanged(sheet: SheetId, cols: boolean, changed: Key[], ids: { ids: readonly string[]; order: boolean }): void {
    pushAll(this.pending, changed);
    for (const k of changed) {
      const c = this.cells.get(k);
      if (c?.formula) this.pending.push(k); // a restored formula cell must re-evaluate
    }
    for (const rd of this.sheetRanges.get(sheet) ?? []) this.pending.push(rd.owner);
    for (const k of this.positional) if (this.cells.get(k)?.sheet === sheet) this.pending.push(k);
    for (const k of this.anchors) if (this.cells.get(k)?.sheet === sheet) this.pending.push(k); // spill again where they now are
    for (const k of this.textReaders) if (this.cells.get(k)?.formula) this.pending.push(k);
    if (cols) {
      this.reindexRanges(sheet);
      const live = this.wb.sheet(sheet).cols.liveIds();
      const sys = this.systemCols.get(sheet);
      // Only this sheet's entities can change: its rows are read again, not every sheet's (a
      // project of thousands of sheets, built one by one, would re-read them all for each).
      if (!sys || sys[0] !== live[0] || sys[1] !== live[1]) {
        this.systemCols.set(sheet, [live[0], live[1]]);
        for (const row of this.wb.sheet(sheet).rows.liveIds()) this.dirtyEntityRows.set(row, sheet);
        // Formulas in a type or ID column have rules of their own (classifyColumns).
        for (const col of new Set([...(sys ?? []), live[0], live[1]])) this.pushColumn(sheet, col);
      }
    } else if (ids.order) this.rowsReordered(ids.ids);
    else for (const row of ids.ids) this.dirtyEntityRows.set(row, sheet);
    if (this.batchDepth === 0) this.flush();
  }

  /**
   * Moved rows keep their entities, but the order of their types changes, and so may which
   * of a duplicate ID's rows comes first. Rows that didn't move keep their order among themselves.
   */
  private rowsReordered(rows: readonly RowId[]): void {
    for (const row of rows) {
      const rec = this.rowEnt.get(row);
      if (!rec) continue;
      this.byType.delete(rec.type);
      pushAll(this.pending, this.typeWatch.get(rec.type) ?? []);
      const lower = rec.id.toLowerCase();
      const same = this.entities.get(lower)!;
      if (same.length > 1) {
        pushAll(this.pending, this.entWatch.get(lower) ?? []);
        this.dupWinner.set(lower, this.winners(same));
      }
    }
  }

  // ------------------------------------------------------------ dependency bookkeeping

  /** A cell's readers, one by one. */
  private eachDependent(k: Key, fn: (d: Key) => void): void {
    const ds = this.dependents.get(k);
    if (ds === undefined) return;
    if (typeof ds === "string") fn(ds);
    else if (Array.isArray(ds)) for (let i = 0; i < ds.length; i++) fn(ds[i]!);
    else for (const d of ds) fn(d);
  }

  private addDependent(k: Key, d: Key): void {
    const ds = this.dependents.get(k);
    if (ds === undefined) {
      this.dependents.set(k, d);
      const col = k.slice(k.lastIndexOf("|") + 1);
      let ks = this.depsByCol.get(col);
      if (!ks) this.depsByCol.set(col, (ks = new Set()));
      ks.add(k);
    } else if (typeof ds === "string") {
      if (ds !== d) this.dependents.set(k, [ds, d]);
    } else if (Array.isArray(ds)) {
      if (ds.includes(d)) return;
      if (ds.length < SMALL_READERS) ds.push(d);
      else this.dependents.set(k, new Set([...ds, d]));
    } else ds.add(d);
  }

  private dropDependent(k: Key, d: Key): void {
    const ds = this.dependents.get(k);
    if (ds === undefined) return;
    if (typeof ds === "string") {
      if (ds === d) this.dependents.delete(k); // the column index keeps it: a stale key there reads nothing
    } else if (Array.isArray(ds)) {
      const i = ds.indexOf(d);
      if (i < 0) return;
      ds[i] = ds[ds.length - 1]!;
      ds.pop();
      if (ds.length === 1) this.dependents.set(k, ds[0]!);
    } else if (ds.delete(d) && ds.size === 1) this.dependents.set(k, ds.values().next().value!);
  }

  private sameDeps(c: Cell, next: Collect): boolean {
    const w = c.watch ?? NO_WATCH;
    const n = typeof c.deps === "string" ? 1 : c.deps.length;
    if (n !== next.deps.size || w.ranges.length !== next.ranges.length) return false;
    if (w.ents.length !== next.ents.size || w.types.length !== next.types.size || w.fields.length !== next.fields.size) return false;
    if (typeof c.deps === "string") {
      if (!next.deps.has(c.deps)) return false;
    } else for (const d of c.deps) if (!next.deps.has(d)) return false;
    for (let i = 0; i < w.ranges.length; i++) {
      const x = w.ranges[i]!;
      const y = next.ranges[i]!;
      if (x.sheet !== y.sheet || x.a !== y.a || x.b !== y.b) return false; // same bound points
    }
    for (const id of w.ents) if (!next.ents.has(id)) return false;
    for (const t of w.types) if (!next.types.has(t)) return false;
    for (const f of w.fields) if (!next.fields.has(f)) return false;
    return true;
  }

  private commitDeps(c: Cell, next: Collect | null): void {
    if (next && this.sameDeps(c, next)) return; // the common case: nothing to re-index
    this.bump(c.sheet);
    const old = c.watch ?? NO_WATCH;
    if (typeof c.deps === "string") this.dropDependent(c.deps, c.key);
    else for (const d of c.deps) this.dropDependent(d, c.key);
    for (const rd of old.ranges) {
      this.sheetRanges.get(rd.sheet)?.delete(rd);
      for (const set of this.rangeIndex.get(rd.sheet)?.values() ?? []) set.delete(rd);
    }
    for (const id of old.ents) this.entWatch.get(id)?.delete(c.key);
    for (const t of old.types) this.typeWatch.get(t)?.delete(c.key);
    for (const f of old.fields) this.fieldWatch.get(f)?.delete(c.key);
    c.deps = !next?.deps.size ? NONE : next.deps.size === 1 ? next.deps.values().next().value! : [...next.deps];
    c.watch =
      next && (next.ranges.length || next.ents.size || next.types.size || next.fields.size)
        ? {
            ranges: next.ranges.length ? next.ranges : NONE,
            ents: next.ents.size ? [...next.ents] : NONE,
            types: next.types.size ? [...next.types] : NONE,
            fields: next.fields.size ? [...next.fields] : NONE,
          }
        : null;
    if (typeof c.deps === "string") this.addDependent(c.deps, c.key);
    else for (const d of c.deps) this.addDependent(d, c.key);
    const w = c.watch ?? NO_WATCH;
    for (const rd of w.ranges) {
      let s = this.sheetRanges.get(rd.sheet);
      if (!s) this.sheetRanges.set(rd.sheet, (s = new Set()));
      s.add(rd);
      this.indexRange(rd);
    }
    for (const id of w.ents) {
      let s = this.entWatch.get(id);
      if (!s) this.entWatch.set(id, (s = new Set()));
      s.add(c.key);
    }
    for (const t of w.types) {
      let s = this.typeWatch.get(t);
      if (!s) this.typeWatch.set(t, (s = new Set()));
      s.add(c.key);
    }
    for (const f of w.fields) {
      let s = this.fieldWatch.get(f);
      if (!s) this.fieldWatch.set(f, (s = new Set()));
      s.add(c.key);
    }
  }

  private indexRange(rd: RangeDep): void {
    let idx = this.rangeIndex.get(rd.sheet);
    if (!idx) this.rangeIndex.set(rd.sheet, (idx = new Map()));
    const add = (k: ColId | "*"): void => {
      let s = idx.get(k);
      if (!s) idx.set(k, (s = new Set()));
      s.add(rd);
    };
    if (rd.a.col === null || rd.b.col === null) return add("*");
    const cols = this.wb.sheet(rd.sheet).cols;
    const span = cols.span(rd.a.col, rd.b.col);
    if (!span) return;
    const live = cols.liveIds();
    for (let p = span.from; p <= span.to; p++) add(live[p - 1]!);
  }

  private reindexRanges(sheet: SheetId): void {
    this.rangeIndex.delete(sheet);
    for (const rd of this.sheetRanges.get(sheet) ?? []) this.indexRange(rd);
  }

  private rangeCoversRow(rd: RangeDep, row: RowId): boolean {
    if (!this.wb.sheets.has(rd.sheet)) return true; // its sheet is being removed: it reads #REF! now
    if (rd.a.row === null || rd.b.row === null) return true;
    const rows = this.wb.sheet(rd.sheet).rows;
    const p = rows.posOf(row);
    if (p === null) return true; // deleted row: be conservative
    const span = rows.span(rd.a.row, rd.b.row);
    return span !== null && p >= span.from && p <= span.to;
  }

  // ------------------------------------------------------------ recalc

  private flush(): void {
    if (this.batchDepth > 0) return;
    if (this.pending.length === 0 && !this.entitiesDirty && this.dirtyEntityRows.size === 0) return; // reads call this often
    // After restoreValues, the restored formulas are as they were in the same document, and so
    // is the entity index about to be built: only formulas not restored are worked out (and
    // what reads them, as usual).
    const trusted = this.restoring;
    this.restoring = false;
    const seeds = trusted ? this.pending.filter((k) => this.cells.get(k)?.state !== "fresh") : this.pending;
    this.pending = [];
    if (this.entitiesDirty) {
      const affected = this.rebuildEntities();
      if (!trusted) pushAll(seeds, affected);
    } else if (this.dirtyEntityRows.size > 0) {
      const affected = this.updateEntityRows(this.dirtyEntityRows);
      if (!trusted) pushAll(seeds, affected);
      this.dirtyEntityRows = new Map();
    }
    if (seeds.length === 0) return;
    this.rangeCache.clear();
    this.recalc(this.markStale(seeds));
    this.rangeCache.clear();
  }

  /**
   * Breadth-first from the changed cells: every formula downstream becomes stale. With
   * `watch`, whether it reached that one (a formula being computed, which stays as it is).
   */
  private markStale(seeds: Key[], watch?: { key: Key; reached: boolean }): Key[] {
    const order: Key[] = [];
    const ordered = new Set<Key>();
    const queue: Key[] = [];
    const visit = (k: Key): void => {
      if (watch && k === watch.key) watch.reached = true;
      const c = this.cells.get(k);
      if (!c?.formula || c.state === "computing" || ordered.has(k)) return;
      c.state = "stale"; // fresh ones become stale; new formulas already are
      ordered.add(k);
      order.push(k);
    };
    for (const k of seeds) {
      visit(k);
      queue.push(k);
    }
    const seen = new Set<Key>(queue);
    for (let i = 0; i < queue.length; i++) {
      const k = queue[i]!;
      const cell = this.cells.get(k);
      const [sheet, row, col] = cell ? [cell.sheet, cell.row, cell.col] : (k.split("|") as [SheetId, RowId, ColId]);
      const next = (d: Key): void => {
        if (seen.has(d)) return;
        seen.add(d);
        visit(d);
        queue.push(d);
      };
      this.eachDependent(k, next);
      // A field of an entity: formulas reading the whole column (ENTITIES(type, field)).
      const rec = this.rowEnt.get(row);
      if (rec !== undefined && rec.sheet === sheet && this.fieldWatch.size > 0) {
        for (const f of this.layoutCols.get(sheet)?.get(rec.type)?.get(col) ?? [])
          for (const d of this.fieldWatch.get(fieldKey(rec.type, f)) ?? []) if (this.reaches(d, sheet)) next(d);
      }
      const idx = this.rangeIndex.get(sheet);
      if (idx) {
        for (const bucket of [idx.get(col), idx.get("*")]) {
          if (!bucket) continue;
          for (const rd of bucket) if (!seen.has(rd.owner) && this.rangeCoversRow(rd, row)) next(rd.owner);
        }
      }
    }
    return order;
  }

  /**
   * Whether a formula can read a sheet, by their packs. A column read over every sheet isn't fed by
   * one out of reach: taken as fed, a spill read there would be on a cycle that isn't one.
   */
  private reaches(k: Key, sheet: SheetId): boolean {
    const from = this.wb.sheets.get(this.cells.get(k)?.sheet ?? "")?.pack;
    const to = this.wb.sheets.get(sheet)?.pack;
    return from === undefined || to === undefined || from === to || this.wb.canReach(from, to);
  }

  private recalc(order: Key[]): void {
    let evaluations = 0;
    let stack = order.reverse();
    // Formulas re-dirtied by an ID change wait until the current work is done, so a
    // batch of ID changes (one prefix edit renaming 10k entities) recomputes each reader once.
    let deferred: Key[] = [];
    // Cycles, found as in Tarjan's algorithm: each waiting formula gets an index in the order
    // it started waiting, and a low mark, the lowest index it reaches through formulas that
    // still wait. A formula that can't finish only because of those waits, and reaches
    // nothing older than itself, closes a loop: it and everything that started waiting after it
    // are on cycles through it. All of them are #CYCLE!, so the result does not depend on
    // which formula of a cycle happened to be evaluated first.
    const index = new Map<Key, number>();
    const low = new Map<Key, number>();
    const waits: Key[] = [];
    let nextIndex = 0;
    const closeLoop = (root: Key | null): void => {
      const ids: [RowId, SheetId][] = [];
      const spilled: Key[] = [];
      for (;;) {
        const m = waits.pop();
        if (m === undefined) break;
        index.delete(m);
        low.delete(m);
        const mc = this.cells.get(m)!;
        if (mc.waiting) {
          mc.value = new FError("#CYCLE!", "Circular reference");
          this.noteRow(mc.sheet, mc.row);
          if (this.isIdColumn(mc)) ids.push([mc.row, mc.sheet]);
          if (this.anchors.delete(m)) pushAll(spilled, this.unspill(mc)); // what it had spilled goes
          this.spillRoom.delete(m);
          mc.state = "fresh";
          mc.waiting = false;
          mc.usesIndex = false;
          this.rangeCache.get(mc.sheet)?.clear();
        }
        if (m === root) break;
      }
      // An ID on a cycle is none: its row isn't an entity now.
      const affected = ids.length > 0 ? this.updateEntityRows(ids) : [];
      pushAll(affected, spilled);
      if (affected.length > 0) pushAll(deferred, this.markStale(affected));
    };
    while (stack.length > 0 || deferred.length > 0) {
      if (stack.length === 0) {
        closeLoop(null); // none should be left; any that are can't finish
        stack = deferred.reverse();
        deferred = [];
        continue;
      }
      const k = stack[stack.length - 1]!;
      const c = this.cells.get(k);
      if (!c || c.state !== "stale" || !c.formula) {
        stack.pop();
        continue;
      }
      const collect: Collect = { deps: new Set(), ranges: [], ents: new Set(), types: new Set(), fields: new Set(), usesIndex: false };
      const hostPack = this.wb.sheet(c.sheet).pack;
      this.scope = { owner: k, hostSheet: c.sheet, reachFrom: hostPack, ruleEntity: null, collect };
      this.randoms = 0;
      c.state = "computing";
      evaluations++;
      // Its row is read again only if its value changes: a schema change recalculates what reads
      // a type, mostly to the same values, and a large project may have most of its rows doing so.
      this.noteChanged(k, c.sheet, c.row, false);
      const was = c.value;
      const missing: Key[] = (this.missing = []);
      const waitingOn: Key[] = (this.waitingOn = []);
      try {
        const raw = this.eval(c.formula);
        if (missing.length === 0 && waitingOn.length === 0) {
          let spilled: Key[];
          if (isArray(raw) && this.spills && this.maySpill(c, collect)) ({ value: c.value, changed: spilled } = this.spillFrom(c, raw, collect));
          else {
            c.value = this.classifyColumns(c, this.toCellValue(raw), collect);
            spilled = this.anchors.delete(k) ? this.unspill(c) : [];
            this.spillRoom.delete(k);
          }
          // Cells it spilled into, or out of: their readers read again once this round is done.
          // If that comes back round to this formula (by what it reads now), its spill feeds
          // its own inputs: a cycle.
          this.commitDeps(c, collect);
          if (spilled.length > 0) {
            // (Only for a spill that landed: one in the way reads what blocks it, on purpose.)
            const watch = { key: c.spill !== null ? k : "", reached: false };
            pushAll(deferred, this.markStale(spilled, watch));
            if (watch.reached) {
              c.value = new FError("#CYCLE!", "Its result feeds back into what it reads");
              const back = this.unspill(c);
              if (back.length > 0) pushAll(deferred, this.markStale(back));
              for (const b of back) collect.deps.add(b); // something put there would be in its way, not on a cycle
            }
          }
          c.usesIndex = collect.usesIndex;
          this.rangeCache.get(c.sheet)?.clear(); // a value on this sheet changed
          if (!sameValue(was, c.value)) this.noteRow(c.sheet, c.row);
          c.state = "fresh";
          c.waiting = false;
          this.commitDeps(c, collect);
          stack.pop();
          if (index.has(k)) {
            waits.splice(waits.lastIndexOf(k), 1);
            index.delete(k);
            low.delete(k);
          }
          if (this.isIdColumn(c)) {
            // The ID is known only now: update this row of the index and re-dirty its readers.
            const affected = this.updateEntityRows([[c.row, c.sheet]]);
            if (affected.length > 0) pushAll(deferred, this.markStale(affected));
          }
        } else {
          c.state = "stale";
          c.waiting = true;
          this.commitDeps(c, collect); // keep what we learned, so later edits still reach us
          if (!index.has(k)) {
            index.set(k, nextIndex);
            low.set(k, nextIndex++);
            waits.push(k);
          }
          let l = low.get(k)!;
          for (const w of waitingOn) l = Math.min(l, low.get(w) ?? l);
          low.set(k, l);
          if (missing.length > 0) {
            for (let i = missing.length - 1; i >= 0; i--) stack.push(missing[i]!);
          } else {
            // Only waits are left: we are done here for now, and maybe a loop is too.
            stack.pop();
            if (l === index.get(k)) closeLoop(k);
          }
        }
      } finally {
        this.missing = null;
        this.waitingOn = null;
        this.scope = { owner: null, hostSheet: null, reachFrom: null, ruleEntity: null, collect: null };
      }
    }
    closeLoop(null);
    this.respills.clear();
    this.lastEvaluations = evaluations;
  }

  private isIdColumn(c: Cell): boolean {
    const s = this.wb.sheet(c.sheet);
    return s.kind === "data" && s.cols.posOf(c.col) === 2;
  }

  /** Is this row an entity row (active type in column A)? */
  private isEntityRow(sheet: SheetId, row: RowId): boolean {
    const s = this.wb.sheet(sheet);
    const type = entryValue(this.entryAt(sheet, row, s.cols.idAt(1)));
    return typeof type === "string" && type !== "" && this.entityType(type);
  }

  /**
   * Column rules for formulas: column A (the type) is never a formula; an entity's ID
   * (column B) may be, but must not depend on the entity index. That rules out every
   * cycle through the index (an ID that changes which entities exist, which changes the ID).
   */
  private classifyColumns(c: Cell, v: Scalar, collect: Collect): Scalar {
    const s = this.wb.sheet(c.sheet);
    if (s.kind !== "data") return v;
    const pos = s.cols.posOf(c.col);
    if (pos === 1) return new FError("#VALUE!", "Column A holds the row type and can't be a formula");
    if (pos === 2 && collect.usesIndex && this.isEntityRow(c.sheet, c.row)) {
      return new FError("#CYCLE!", "An ID can't depend on ENTITY() or ENTITIES(), directly or through other cells");
    }
    return v;
  }

  /**
   * Whether a cell's formula may spill: anywhere on a scratch sheet; on a data sheet, outside
   * columns A and B, in a row that holds no entity or singleton field (column A empty, or a
   * #comment). An entity's field holds one value, so there an array shows its top-left one.
   */
  private maySpill(c: Cell, collect: Collect): boolean {
    const s = this.wb.sheet(c.sheet);
    if (s.kind !== "data") return true;
    if ((s.cols.posOf(c.col) ?? 0) < 3) return false;
    return !this.rowHolds(c.sheet, c.row, collect);
  }

  /** A data sheet's row holds data (an entity, a singleton's field): column A has a name. Read, so a change there re-runs us. */
  private rowHolds(sheet: SheetId, row: RowId, collect: Collect): boolean {
    const a = this.wb.sheet(sheet).cols.idAt(1);
    collect.deps.add(keyOf(sheet, row, a));
    const e = this.entryAt(sheet, row, a);
    if (isCell(e) && e.formula) return true; // always an error there, perhaps not worked out yet
    const v = entryValue(e);
    return v !== null && !(typeof v === "string" && (v === "" || v.startsWith("#")));
  }

  /**
   * Spill a formula's array into the cells below and to its right, as Excel 365 and Sheets
   * do: its own cell shows the top-left value. On a data sheet, columns A and B and rows that
   * hold data are in the way too (maySpill). Cells in the way (with content, or another
   * formula's spill) make it #SPILL!, and it reads them, so it tries again once they're
   * cleared. So does one too big for the sheet's rows or columns (spillNeeds). The cells
   * spilled into, or out of, are returned: their readers must read again.
   */
  private spillFrom(c: Cell, arr: ArrayValue, collect: Collect): { value: Scalar; changed: Key[] } {
    this.anchors.add(c.key);
    this.spillRoom.delete(c.key);
    const s = this.wb.sheet(c.sheet);
    const r0 = s.rows.posOf(c.row);
    const c0 = s.cols.posOf(c.col);
    const h = arr.rows.length;
    const w = arr.rows.reduce((m, r) => Math.max(m, r.length), 0);
    const fail = (message: string) => ({ value: new FError("#SPILL!", message) as Scalar, changed: this.unspill(c) });
    if (r0 === null || c0 === null) return { value: arr.rows[0]?.[0] ?? null, changed: this.unspill(c) }; // deleted
    if (h === 0 || w === 0) return fail("The result is empty");
    if (h * w > SPILL_LIMIT) return fail(`The result is ${h} by ${w}, too big to spill`);
    const rows = Math.max(0, r0 + h - 1 - s.rows.length);
    const cols = Math.max(0, c0 + w - 1 - s.cols.length);
    if (rows > 0 || cols > 0) {
      this.spillRoom.set(c.key, { rows, cols });
      const need = [rows > 0 ? `${rows} more row${rows > 1 ? "s" : ""}` : "", cols > 0 ? `${cols} more column${cols > 1 ? "s" : ""}` : ""].filter(Boolean);
      return fail(`It needs ${need.join(" and ")} to spill into`);
    }
    // Its result can't land on what it reads, directly or (spilling again and again) through other formulas.
    // (Before what's in the way: this doesn't change as that does.)
    const inside = (row: number | null, col: number | null) => row !== null && col !== null && row >= r0 && row < r0 + h && col >= c0 && col < c0 + w && !(row === r0 && col === c0);
    for (const d of collect.deps) {
      const [sheet, row, col] = d.split("|") as [SheetId, RowId, ColId];
      if (sheet === c.sheet && inside(s.rows.posOf(row), s.cols.posOf(col))) return { value: new FError("#CYCLE!", "Its result would land on cells it reads"), changed: this.unspill(c) };
    }
    for (const rd of collect.ranges) {
      if (rd.sheet !== c.sheet) continue;
      const rs = rd.a.row === null || rd.b.row === null ? { from: 1, to: Infinity } : s.rows.span(rd.a.row, rd.b.row);
      const cs = rd.a.col === null || rd.b.col === null ? { from: 1, to: Infinity } : s.cols.span(rd.a.col, rd.b.col);
      if (rs && cs && rs.from < r0 + h && rs.to >= r0 && cs.from < c0 + w && cs.to >= c0 && !(rs.from === r0 && rs.to === r0 && cs.from === c0 && cs.to === c0))
        return { value: new FError("#CYCLE!", "Its result would land on cells it reads"), changed: this.unspill(c) };
    }
    const rowIds = s.rows.liveIds();
    const colIds = s.cols.liveIds();
    let blocker: string | null = null;
    if (s.kind === "data") {
      if (c0 < 3) return fail("Columns A and B hold types and IDs");
      for (let i = 1; i < h; i++)
        if (this.rowHolds(c.sheet, rowIds[r0 + i - 1]!, collect)) {
          blocker = `Row ${r0 + i}, which holds data,`;
          break;
        }
    }
    // (Only the first is read: while it's there, what others come or go makes no difference.)
    for (let i = 0; i < h && blocker === null; i++)
      for (let j = 0; j < w && blocker === null; j++) {
        if (i === 0 && j === 0) continue;
        const t = this.entryAt(c.sheet, rowIds[r0 + i - 1]!, colIds[c0 + j - 1]!);
        if (t !== undefined && (!isCell(t) || t.spillOf !== c.key)) {
          collect.deps.add(keyOf(c.sheet, rowIds[r0 + i - 1]!, colIds[c0 + j - 1]!)); // cleared, it lets us spill
          blocker = `${numberToCol(c0 + j)}${r0 + i}`;
        }
      }
    if (blocker !== null) return fail(`${blocker} is in the way of its result`);
    const n = (this.respills.get(c.key) ?? 0) + 1;
    this.respills.set(c.key, n);
    if (n > 4) return { value: new FError("#CYCLE!", "Its result feeds back into it"), changed: this.unspill(c) };
    const next = new Set<Key>();
    const changed: Key[] = [];
    const array: Scalar[][] = arr.rows.map((r) => (r.length === w ? r : [...r, ...new Array<Scalar>(w - r.length).fill(null)]));
    for (let i = 0; i < h; i++)
      for (let j = 0; j < w; j++) {
        if (i === 0 && j === 0) continue;
        const row = rowIds[r0 + i - 1]!;
        const col = colIds[c0 + j - 1]!;
        const k = keyOf(c.sheet, row, col);
        const v = whole(array[i]![j]!);
        next.add(k);
        let t = this.cells.get(k);
        if (!t) {
          t = this.newCell(c.sheet, row, col);
          t.spillOf = c.key;
        } else if (t.value === v) continue;
        t.value = v;
        changed.push(k);
        this.noteChanged(k, c.sheet, row);
      }
    for (const k of c.spill ?? []) {
      if (next.has(k)) continue;
      const t = this.cells.get(k);
      if (t?.spillOf === c.key) {
        this.forget(t);
        this.noteChanged(k, t.sheet, t.row);
      }
      changed.push(k);
    }
    c.spill = next.size > 0 ? [...next] : null;
    c.array = array;
    return { value: array[0]![0]!, changed };
  }

  /** A formula's spill taken back (it no longer makes an array, or can't spill it). The cells that were in it. */
  private unspill(c: Cell): Key[] {
    c.array = null;
    const out = c.spill ?? [];
    for (const k of out) {
      const t = this.cells.get(k);
      if (t?.spillOf !== c.key) continue;
      this.forget(t);
      this.noteChanged(k, t.sheet, t.row);
    }
    c.spill = null;
    return out;
  }

  /** `A1#`: the whole array the formula at A1 spills; #REF! if it spills none. */
  private readSpill(e: Extract<Expr, { k: "ref" }>): Value {
    const v = this.readCell(e.sheet, e.p.row!, e.p.col!); // the dependency, and waiting for it
    const c = this.cells.get(keyOf(e.sheet, e.p.row!, e.p.col!));
    if (!c || c.state !== "fresh" || (isErr(v) && (v.code === "#REF!" || v.code === "#CYCLE!"))) return v; // not ready, or gone
    return c.array ? { kind: "array", rows: c.array } : new FError("#REF!", "No array spills from that cell");
  }

  private toCellValue(v: Value): Scalar {
    return isEntity(v) ? err("#VALUE!") : whole(scalar(v));
  }

  // ------------------------------------------------------------ evaluation

  private readCell(sheet: SheetId, row: RowId, col: ColId): Scalar {
    const k = keyOf(sheet, row, col);
    this.scope.collect?.deps.add(k); // even when dead, so a restore reaches us
    if (!this.wb.sheets.has(sheet)) return err("#REF!"); // its sheet was removed
    const s = this.wb.sheet(sheet);
    if (s.rows.isDead(row) || s.cols.isDead(col)) return err("#REF!");
    const x = this.entryAt(sheet, row, col);
    return isCell(x) ? this.cellValue(x) : x === undefined ? null : this.seenAt(sheet, row, col, x);
  }

  /** A cell's value for a formula reading it; the caller records the dependency. */
  private cellValue(c: Cell | undefined): Scalar {
    if (!c) return null;
    if (c.spillOf !== null) {
      // A spilled cell is as ready as its formula.
      const a = this.cells.get(c.spillOf);
      if (a?.state === "computing") return new FError("#CYCLE!", "Circular reference");
      if (a?.state === "stale") return this.notReady(a);
      if (a?.usesIndex && this.scope.collect) this.scope.collect.usesIndex = true;
    }
    if (c.state === "computing") return new FError("#CYCLE!", "Circular reference");
    if (c.state === "stale") return this.notReady(c);
    if (c.usesIndex && this.scope.collect) this.scope.collect.usesIndex = true;
    return c.value; // a formula's value, an error, or a spilled one: no literal to read as a date
  }

  /** How a cell's column reads a literal (FieldKind); "infer" off any typed field. */
  private literalKind(sheet: SheetId, row: RowId, col: ColId): FieldKind | "infer" {
    const s = this.wb.sheet(sheet);
    if (s.kind !== "data") return "infer";
    const pos = s.cols.posOf(col);
    if (pos === 1) return "text"; // a type's name, or a comment
    const rec = this.rowEnt.get(row);
    if (!rec || rec.sheet !== sheet) return "infer";
    if (pos === 2) return "text"; // an ID
    const field = this.layoutCols.get(sheet)?.get(rec.type)?.get(col)?.[0];
    return field === undefined ? "infer" : this.fieldKind(rec.type, field);
  }

  /** What a formula reading a literal sees: a date or a duration as a number, else the value. */
  private seenAt(sheet: SheetId, row: RowId, col: ColId, v: Lit): Scalar {
    if (typeof v !== "string" || !MAY_BE_TIME.test(v)) return v;
    return this.timeOf(sheet, row, col, v)?.n ?? v;
  }

  /** A literal's date or duration, if its column reads it as one. */
  private timeOf(sheet: SheetId, row: RowId, col: ColId, v: string): { n: number; kind: TimeKind } | null {
    const k = this.literalKind(sheet, row, col);
    if (k === "text") return null;
    if (k !== "duration") {
      const d = dateSerial(v);
      if (d !== null) return { n: d, kind: "date" };
    }
    if (k !== "datetime") {
      const d = durationDays(v);
      if (d !== null) return { n: d, kind: "duration" };
    }
    return null;
  }

  // ------------------------------------------------------------ dates and durations, shown

  /**
   * Whether a cell's number is a date or a duration, to show it as one (time.ts): from its
   * field's type, the literal typed, or what its formula makes, as Excel infers a format:
   * `=DATE(...)` and `=start + 7` are dates, `=end - start` and `=cooldown * 2` durations.
   */
  timeKind(sheet: SheetId, row: RowId, col: ColId): TimeKind | null {
    return this.entryTimeKind(sheet, row, col, this.entryAt(sheet, row, col), new Set());
  }

  private entryTimeKind(sheet: SheetId, row: RowId, col: ColId, x: Entry | undefined, visiting: Set<Key>): TimeKind | null {
    if (x === undefined) return null;
    if (isCell(x)) return this.cellTimeKind(x, visiting);
    return typeof x === "string" && MAY_BE_TIME.test(x) ? (this.timeOf(sheet, row, col, x)?.kind ?? null) : null;
  }

  private cellTimeKind(c: Cell, visiting: Set<Key>): TimeKind | null {
    if (c.spillOf !== null) {
      // A spilled value is shown as its formula's are.
      const a = this.cells.get(c.spillOf);
      if (!a?.formula || typeof c.value !== "number" || visiting.has(a.key)) return null;
      visiting.add(a.key);
      return this.exprTimeKind(a.formula, visiting);
    }
    if (!c.formula || typeof c.value !== "number") return null;
    const k = this.literalKind(c.sheet, c.row, c.col);
    if (k === "datetime") return "date";
    if (k === "duration") return "duration";
    if (k === "text" || visiting.has(c.key)) return null;
    visiting.add(c.key);
    return this.exprTimeKind(c.formula, visiting);
  }

  private exprTimeKind(e: Expr, visiting: Set<Key>): TimeKind | null {
    const of = (x: Expr | undefined) => (x ? this.exprTimeKind(x, visiting) : null);
    switch (e.k) {
      case "dur":
        return "duration";
      case "ref": {
        return this.entryTimeKind(e.sheet, e.p.row!, e.p.col!, this.entryAt(e.sheet, e.p.row!, e.p.col!), visiting);
      }
      case "range":
        return this.rangeTimeKind(e, visiting);
      case "neg":
      case "pct":
        return of(e.e);
      case "field":
        return this.fieldTimeKind(e.field);
      case "bin": {
        const l = of(e.l);
        const r = of(e.r);
        switch (e.op) {
          case "+":
            if (l === "date" || r === "date") return l === r ? null : "date";
            return l ?? r;
          case "-":
            if (l === "date") return r === "date" ? "duration" : "date";
            if (r === "date") return null;
            return l ?? r;
          case "*":
            return (l === "duration") !== (r === "duration") && l !== "date" && r !== "date" ? "duration" : null;
          case "/":
            return l === "duration" && r === null ? "duration" : null;
          default:
            return null;
        }
      }
      case "call": {
        if (DATE_RESULTS.has(e.fn)) return "date";
        if (DURATION_RESULTS.has(e.fn)) return "duration";
        if (LIKE_ARGS.has(e.fn)) {
          for (const a of e.args) {
            const k = of(a);
            if (k) return k;
          }
          return null;
        }
        const pick = PICKS[e.fn];
        if (!pick) return null;
        const at = Array.isArray(pick) ? pick : e.args.map((_, i) => i).filter((i) => i >= pick.from && (i - pick.from) % pick.step === 0);
        for (const i of at) {
          const k = of(e.args[i]);
          if (k) return k;
        }
        return null;
      }
      default:
        return null;
    }
  }

  /** The first cells of a range that are dates or durations say what it holds. */
  private rangeTimeKind(e: Extract<Expr, { k: "range" }>, visiting: Set<Key>): TimeKind | null {
    if (!this.wb.sheets.has(e.sheet)) return null;
    const s = this.wb.sheet(e.sheet);
    const rows = e.a.row === null || e.b.row === null ? { from: 1, to: s.rows.length } : s.rows.span(e.a.row, e.b.row);
    const cols = e.a.col === null || e.b.col === null ? { from: 1, to: s.cols.length } : s.cols.span(e.a.col, e.b.col);
    if (!rows || !cols) return null;
    const g = this.grid.get(e.sheet);
    const st = this.store(e.sheet);
    let looked = 0;
    for (let c = cols.from; c <= cols.to && looked < 20; c++) {
      const col = s.cols.idAt(c);
      if (!g?.has(col) && !st?.column(col)) continue;
      for (let r = rows.from; r <= rows.to && looked < 20; r++) {
        const row = s.rows.idAt(r);
        const cell = this.entryAt(e.sheet, row, col);
        if (entryValue(cell) === null) continue;
        looked++;
        const k = this.entryTimeKind(e.sheet, row, col, cell, visiting);
        if (k) return k;
      }
    }
    return null;
  }

  /** A field read by name (`ENTITY(x).start`): a date or duration if it is one in the types that have it; a date if they differ. */
  private fieldTimeKind(field: string): TimeKind | null {
    let duration = false;
    for (const bySheet of this.layouts.values())
      for (const [type, fields] of bySheet) {
        if (!fields.has(field)) continue;
        const k = this.fieldKind(type, field);
        if (k === "datetime") return "date";
        if (k === "duration") duration = true;
      }
    return duration ? "duration" : null;
  }

  /** Keys of the literal cells in a row that may read as a date or duration: they change with the row's type. */
  private timeLiterals(sheet: SheetId, row: RowId, only: ReadonlySet<ColId> | null = null): Key[] {
    const out: Key[] = [];
    const st = this.store(sheet);
    const n = st?.rowNumber(row);
    if (n === undefined) return out;
    for (const col of only ?? st!.columnIds()) {
      const column = st!.column(col);
      if (!column) continue;
      const c = slotIn(column, n);
      if (typeof c === "string" && MAY_BE_TIME.test(c)) out.push(keyOf(sheet, row, col));
    }
    return out;
  }

  private checkReach(sheet: SheetId): FError | null {
    const from = this.scope.reachFrom;
    if (from === null) return null;
    if (!this.wb.sheets.has(sheet)) {
      if (this.scope.owner) this.sheetReaders.add(this.scope.owner); // it may come back (the removal undone)
      return new FError("#REF!", "Its sheet was deleted");
    }
    const to = this.wb.sheet(sheet).pack;
    return this.wb.canReach(from, to) ? null : new FError("#REACH!", `Pack '${this.wb.packName(from)}' cannot read pack '${this.wb.packName(to)}'`);
  }

  private readRange(e: Extract<Expr, { k: "range" }>): Value {
    if (this.wb.sheets.has(e.sheet)) this.scope.collect?.ranges.push({ owner: this.scope.owner!, sheet: e.sheet, a: e.a, b: e.b }); // even out of reach, so its sheet's removal reaches us
    const reach = this.checkReach(e.sheet);
    if (reach) return reach;
    // Many formulas often read the same range (a lookup table). Within one recalc the
    // array is shared until some cell on that sheet is recomputed. Functions never mutate it.
    const ck = `${e.a.row}|${e.a.col}|${e.b.row}|${e.b.col}`;
    let bySheet = this.rangeCache.get(e.sheet);
    let hit = bySheet?.get(ck);
    if (!hit) {
      this.rangeUsesIndex = false;
      this.rangeIncomplete = false;
      this.rangeOwn = false;
      const v = this.buildRange(e);
      if (isErr(v)) return v;
      if (this.rangeIncomplete) return v; // has placeholders: never cache it
      hit = { v, usesIndex: this.rangeUsesIndex };
      if (!this.rangeOwn) {
        if (!bySheet) this.rangeCache.set(e.sheet, (bySheet = new Map()));
        bySheet.set(ck, hit);
      }
    }
    if (hit.usesIndex && this.scope.collect) this.scope.collect.usesIndex = true;
    const owner = this.scope.owner;
    const rows = hit.v.rows;
    if (owner === null || (rows.length <= 1 && (rows[0]?.length ?? 0) <= 1)) return hit.v;
    return { kind: "array", rows, single: () => this.intersect(e, rows, owner) };
  }

  /**
   * Implicit intersection: the cell of a range in the formula's own row, for a range one
   * column wide; in its own column, for one a row high; in both, for a block. Excel matches
   * rows and columns by number, whatever the sheet. No such cell is #VALUE!.
   */
  private intersect(e: Extract<Expr, { k: "range" }>, cells: Scalar[][], owner: Key): Scalar {
    const c = this.cells.get(owner);
    if (!c || !this.wb.sheets.has(e.sheet) || this.intersection === "first") return cells[0]?.[0] ?? null;
    this.positional.add(owner); // which cell it reads depends on where the formula is
    const s = this.wb.sheet(e.sheet);
    const host = this.wb.sheet(c.sheet);
    const rows = e.a.row === null || e.b.row === null ? { from: 1, to: s.rows.length } : s.rows.span(e.a.row, e.b.row);
    const cols = e.a.col === null || e.b.col === null ? { from: 1, to: s.cols.length } : s.cols.span(e.a.col, e.b.col);
    const r = host.rows.posOf(c.row);
    const k = host.cols.posOf(c.col);
    if (!rows || !cols || r === null || k === null) return err("#VALUE!");
    const at = (span: { from: number; to: number }, p: number) => (span.from === span.to ? span.from : p >= span.from && p <= span.to ? p : null);
    const ri = at(rows, r);
    const ci = at(cols, k);
    if (ri === null || ci === null) return new FError("#VALUE!", "The range has no cell in this formula's row or column");
    return cells[ri - rows.from]?.[ci - cols.from] ?? null;
  }

  private buildRange(e: Extract<Expr, { k: "range" }>): ArrayValue | FError {
    if (!this.wb.sheets.has(e.sheet)) return err("#REF!"); // its sheet was removed
    const s = this.wb.sheet(e.sheet);
    const rows = e.a.row === null || e.b.row === null ? { from: 1, to: s.rows.length } : s.rows.span(e.a.row, e.b.row);
    const cols = e.a.col === null || e.b.col === null ? { from: 1, to: s.cols.length } : s.cols.span(e.a.col, e.b.col);
    if (!rows || !cols) return err("#REF!");
    const rowIds = s.rows.liveIds();
    const colIds = s.cols.liveIds();
    const width = cols.to - cols.from + 1;
    const out: Scalar[][] = [];
    for (let r = rows.from; r <= rows.to; r++) out.push(new Array<Scalar>(width).fill(null));
    // Column by column: Cells from the grid (few, as a rule, so by their rows), constants from
    // the store's column arrays by row number (worked out once for the range's rows).
    const sheetGrid = this.grid.get(e.sheet);
    const st = this.store(e.sheet);
    let nums: (number | undefined)[] | null = null;
    for (let c = cols.from; c <= cols.to; c++) {
      const col = colIds[c - 1]!;
      const ci = c - cols.from;
      const arr = st?.column(col);
      if (arr) {
        if (nums === null) {
          nums = new Array<number | undefined>(rows.to - rows.from + 1);
          for (let r = rows.from; r <= rows.to; r++) nums[r - rows.from] = st!.rowNumber(rowIds[r - 1]!);
        }
        for (let i = 0; i < nums.length; i++) {
          const n = nums[i];
          if (n === undefined) continue;
          const x = slotIn(arr, n);
          if (x !== undefined && x !== null && typeof x !== "object") out[i]![ci] = this.seenAt(e.sheet, rowIds[rows.from + i - 1]!, col, x);
        }
      }
      const colMap = sheetGrid?.get(col);
      if (!colMap) continue;
      if (colMap.size < (rows.to - rows.from + 1) / 4) {
        for (const [rid, cell] of colMap) {
          const r = s.rows.posOf(rid);
          if (r !== null && r >= rows.from && r <= rows.to) out[r - rows.from]![ci] = this.rangeCellValue(cell);
        }
      } else {
        for (let r = rows.from; r <= rows.to; r++) {
          const cell = colMap.get(rowIds[r - 1]!);
          if (cell !== undefined) out[r - rows.from]![ci] = this.rangeCellValue(cell);
        }
      }
    }
    return { kind: "array", rows: out };
  }

  /**
   * A stale precedent: remember it and carry on with a placeholder, so one pass finds
   * every precedent. A waiting one is on the stack below us: we are on a cycle with it.
   */
  private notReady(c: Cell): Scalar {
    if (this.missing === null || this.waitingOn === null) throw new Error(`Read of stale cell ${c.key} outside recalc`);
    (c.waiting ? this.waitingOn : this.missing).push(c.key);
    return null;
  }

  private rangeIncomplete = false;
  /** It holds the formula reading it, whose value there is only an error to itself: so it's not kept for others. */
  private rangeOwn = false;

  private rangeCellValue(cell: Cell): Scalar {
    if (cell.spillOf !== null) {
      const a = this.cells.get(cell.spillOf);
      if (a?.state === "computing") {
        this.rangeOwn = true;
        return new FError("#CYCLE!", "Circular reference");
      }
      if (a?.state === "stale") {
        this.rangeIncomplete = true;
        return this.notReady(a);
      }
      if (a?.usesIndex) this.rangeUsesIndex = true;
    }
    if (cell.state === "stale") {
      this.rangeIncomplete = true;
      return this.notReady(cell);
    }
    if (cell.state === "computing") {
      this.rangeOwn = true;
      return new FError("#CYCLE!", "Circular reference");
    }
    if (cell.usesIndex) this.rangeUsesIndex = true;
    return cell.value;
  }

  /** Array mode's depth (Ctx.evalArray): operators work cell by cell. */
  private lift = 0;
  /** LET and LAMBDA names in scope while evaluating; null outside any. */
  private env: Env | null = null;
  /** How deep LAMBDA calls are nested. */
  private depth = 0;
  /** How many numbers RAND and the like have asked for in the formula being evaluated (Ctx.random). */
  private randoms = 0;

  private readonly ctx: Ctx = {
    eval: (e) => this.eval(e),
    evalArray: (e) => {
      this.lift++;
      try {
        return this.eval(e);
      } finally {
        this.lift--;
      }
    },
    apply: (fn, args) => this.invoke(fn, args.map((value) => ({ value }))),
    entity: (id, types) => this.entity(id, types),
    entityField: (id, field, types) => this.entityField(id, field, types),
    refTargets: (field) => (this.scope.ruleEntity ? this.typeInfo.refTargets(this.scope.ruleEntity.type, field) : undefined),
    area: (e, rows, cols) => {
      if (e.k !== "ref" && e.k !== "range") return null;
      if (!this.wb.sheets.has(e.sheet)) return err("#REF!");
      const s = this.wb.sheet(e.sheet);
      const [a, b] = e.k === "ref" ? [e.p, e.p] : [e.a, e.b];
      if (a.row === null || a.col === null || b.row === null || b.col === null) return null; // whole rows or columns: as they are
      const r = s.rows.span(a.row, b.row);
      const c = s.cols.span(a.col, b.col);
      if (!r || !c) return err("#REF!");
      // As far as the sheet goes: what's past its edge is blank (and idAt would make it longer).
      const ids = (from: number, n: number, axis: typeof s.rows) => [axis.idAt(from), axis.idAt(Math.min(from + Math.max(n, 1) - 1, axis.liveIds().length))];
      const [r0, r1] = ids(r.from, rows, s.rows);
      const [c0, c1] = ids(c.from, cols, s.cols);
      return this.readRange({ k: "range", sheet: e.sheet, explicit: true, a: { row: r0!, col: c0!, rowAbs: false, colAbs: false }, b: { row: r1!, col: c1!, rowAbs: false, colAbs: false } });
    },
    random: () => {
      const k = this.scope.owner;
      if (k === null) return new FError("#VALUE!", "RAND needs a cell: its numbers are fixed by the cell they're in");
      return seeded(`${k}#${this.randoms++}`);
    },
    formulaText: (e) => {
      if (e.k !== "ref" && e.k !== "range") return new FError("#N/A", "FORMULATEXT takes a cell reference");
      const reach = this.checkReach(e.sheet);
      if (reach) return reach;
      if (!this.wb.sheets.has(e.sheet)) return err("#REF!");
      const s = this.wb.sheet(e.sheet);
      const p = e.k === "ref" ? e.p : e.a;
      const row = p.row ?? s.rows.liveIds()[0];
      const col = p.col ?? s.cols.liveIds()[0];
      if (row === undefined || col === undefined || s.rows.isDead(row) || s.cols.isDead(col)) return err("#REF!");
      const k = keyOf(e.sheet, row, col);
      if (this.scope.owner) this.textReaders.add(this.scope.owner);
      this.scope.collect?.deps.add(k); // its formula changing tells this one; its value isn't read
      const c = this.cells.get(k);
      if (!c) return null;
      return c.invalidText ?? (c.formula ? render(c.formula, { wb: this.wb, sheet: c.sheet }) : null);
    },
    sheetNumber: (e) => {
      if (this.scope.owner) this.sheetReaders.add(this.scope.owner);
      const from = this.scope.reachFrom;
      // The sheets it can reach, the root's first and on down its packs, each pack's in order.
      const depth = (s: { pack: PackId }) => this.wb.ancestors(s.pack).length;
      const sheets = [...this.wb.sheets.values()].filter((s) => from === null || this.wb.canReach(from, s.pack));
      sheets.sort((a, b) => depth(a) - depth(b));
      let target: SheetId | null = null;
      if (e === undefined) target = this.scope.hostSheet;
      else if (e.k === "ref" || e.k === "range") {
        const reach = this.checkReach(e.sheet);
        if (reach) return reach;
        target = e.sheet;
      } else {
        const t = toText(this.eval(e));
        if (isErr(t)) return t;
        const slash = t.lastIndexOf("/");
        const found = this.wb.resolveSheet(from ?? this.wb.root, slash < 0 ? null : t.slice(0, slash), slash < 0 ? t : t.slice(slash + 1));
        if (!found) return new FError("#N/A", `No sheet '${t}'`);
        const reach = this.checkReach(found.id);
        if (reach) return reach;
        target = found.id;
      }
      return { index: sheets.findIndex((s) => s.id === target) + 1, count: sheets.length };
    },
    position: (e) => {
      // Position functions must re-run after any row or column change on their sheet.
      if (this.scope.owner) this.positional.add(this.scope.owner);
      let sheet: SheetId, row: RowId | null, col: ColId | null;
      if (e === undefined) {
        const c = this.scope.owner ? this.cells.get(this.scope.owner) : undefined;
        if (!c) return new FError("#VALUE!", "ROW() and COLUMN() need a cell");
        ({ sheet, row, col } = c);
      } else if (e.k === "ref" || e.k === "range") {
        const p = e.k === "ref" ? e.p : e.a;
        sheet = e.sheet;
        ({ row, col } = p);
      } else return new FError("#VALUE!", "ROW() and COLUMN() take a reference");
      if (!this.wb.sheets.has(sheet)) return err("#REF!");
      const s = this.wb.sheet(sheet);
      const r = row === null ? 1 : s.rows.posOf(row);
      const cc = col === null ? 1 : s.cols.posOf(col);
      return r === null || cc === null ? err("#REF!") : { row: r, col: cc };
    },
    entitiesOfType: (type, field) => {
      const collect = this.scope.collect;
      if (collect) {
        collect.types.add(type);
        if (field !== null && field !== "id") collect.fields.add(fieldKey(type, field));
        collect.usesIndex = true;
      }
      // In a cell, only entities the formula's pack can reach are listed.
      const from = this.scope.reachFrom;
      const out: Scalar[] = [];
      // Per sheet: whether the formula can reach it, and the field's column there.
      let sheet: SheetId | null = null;
      let ok = true;
      let col: ColumnOf = null;
      for (const rec of this.typeRecs(type)) {
        if (rec.sheet !== sheet) {
          sheet = rec.sheet;
          ok = from === null || this.wb.canReach(from, this.wb.sheet(sheet).pack);
          col = field === null ? null : this.columnOf(sheet, type, field);
        }
        if (!ok) continue;
        out.push(field === null ? rec.id : scalar(this.columnValue(rec, field, col!)));
      }
      return out;
    },
  };

  private eval(e: Expr): Value {
    switch (e.k) {
      case "num":
      case "str":
      case "bool":
        return e.v;
      case "omit":
        return null; // an argument left out reads as a blank cell, as in Excel
      case "array":
        return { kind: "array", rows: e.rows.map((r) => r.map((x) => (x.k === "err" ? err(x.v) : x.v))) };
      case "dur":
        return durationDays(e.text) ?? err("#VALUE!");
      case "err":
        return err(e.v);
      case "ref":
        this.scope.collect?.deps.add(keyOf(e.sheet, e.p.row!, e.p.col!)); // even out of reach, so its sheet's removal reaches us
        return this.checkReach(e.sheet) ?? (e.spill ? this.readSpill(e) : this.readCell(e.sheet, e.p.row!, e.p.col!));
      case "range":
        return this.readRange(e);
      case "name": {
        const b = this.env ? this.lookup(e.name) : undefined;
        if (b) return this.read(b);
        return this.scope.ruleEntity !== null
          ? this.entityField(this.scope.ruleEntity.id, e.name, [this.scope.ruleEntity.type])
          : new FError("#NAME?", `Unknown name '${e.name}'`);
      }
      case "call":
        return this.call(e.fn, e.args);
      case "field": {
        const base = this.eval(e.e);
        if (isErr(base)) return base;
        return isEntity(base) ? this.entityField(base.id, e.field, [base.type]) : err("#VALUE!");
      }
      case "neg":
      case "pct": {
        const v = this.eval(e.e);
        const f = (x: Value): Scalar => {
          const n = toNumber(x);
          return isErr(n) ? n : e.k === "neg" ? -n : n / 100;
        };
        return this.lift > 0 && isArray(v) ? { kind: "array", rows: v.rows.map((r) => r.map(f)) } : f(v);
      }
      case "bin": {
        const l = this.eval(e.l);
        const r = this.eval(e.r);
        return this.lift > 0 && (isArray(l) || isArray(r)) ? this.lifted(e.op, l, r) : this.binary(e.op, l, r);
      }
    }
  }

  // ------------------------------------------------------------ LET and LAMBDA

  private call(fn: string, args: Expr[]): Value {
    switch (fn) {
      case "LET":
        return this.let(args);
      case "LAMBDA":
        return this.lambda(args);
      case "ISOMITTED": {
        if (args.length !== 1) return err("#VALUE!");
        const a = args[0]!;
        return a.k === "name" && this.env !== null && this.lookup(a.name)?.omitted === true;
      }
      case "": // a value called: LAMBDA(x, x+1)(5)
        return args.length === 0 ? err("#VALUE!") : this.invoke(this.eval(args[0]!), args.slice(1).map((a) => this.binding(a)));
    }
    if (this.env !== null) {
      // A name LET gave a LAMBDA, called; other names a function gets are what they stand for.
      const b = this.lookup(fn);
      if (b) {
        const f = this.read(b);
        if (isLambda(f)) return this.invoke(f, args.map((a) => this.binding(a)));
      }
      args = args.map((a) => (a.k === "name" ? (this.lookup(a.name)?.ref ?? a) : a));
    }
    return this.lift > 0 ? this.lifting(fn, args) : callFunction(fn, args, this.ctx);
  }

  /**
   * A function called in array mode. Where it reads one value of an array argument (a range or
   * array at ISNUMBER's value, VLOOKUP's lookup value: `scalar` and the adapter both go through
   * the array's `single`), it runs once for each cell instead, as in Excel 365:
   * `ISNUMBER(A2:A9)` is a column of TRUE/FALSE. The arrays it reads that way set the result's
   * size, a single row or column stretching as operators do (`lifted`), and #N/A past an edge.
   */
  private lifting(fn: string, args: Expr[]): Value {
    const read = new Map<Expr, Value>(); // each argument evaluated once, for every run
    const narrowed: ArrayValue[] = [];
    let at: [number, number] | null = null; // the cell this run is for; null for the first run
    const cell = (a: ArrayValue): Scalar => {
      if (at === null) {
        if (!narrowed.includes(a)) narrowed.push(a);
        return a.rows[0]?.[0] ?? null;
      }
      const r = a.rows.length === 1 ? a.rows[0]! : a.rows[at[0]];
      const j = r?.length === 1 ? 0 : at[1];
      return r && j < r.length ? r[j]! : err("#N/A"); // a blank stays blank
    };
    const ctx: Ctx = {
      ...this.ctx,
      eval: (e) => {
        if (!args.includes(e)) return this.eval(e);
        if (read.has(e)) return read.get(e)!;
        let v = this.eval(e);
        if (isArray(v)) {
          const a: ArrayValue = { kind: "array", rows: v.rows };
          a.single = () => cell(a);
          v = a;
        }
        read.set(e, v);
        return v;
      },
    };
    const first = callFunction(fn, args, ctx);
    if (narrowed.length === 0) return first;
    // An argument it gives back whole counts too: CHOOSE({1,2}, A1:A6, C1:C6) is 6 by 2.
    const sized = isArray(first) && [...read.values()].includes(first) ? [...narrowed, first] : narrowed;
    const h = Math.max(...sized.map((a) => a.rows.length));
    const w = Math.max(...sized.map((a) => a.rows[0]?.length ?? 0));
    if (h * w <= 1) return first;
    const rows: Scalar[][] = [];
    for (let i = 0; i < h; i++) {
      const row: Scalar[] = [];
      for (let j = 0; j < w; j++) {
        at = [i, j];
        row.push(scalar(callFunction(fn, args, ctx)));
      }
      rows.push(row);
    }
    return { kind: "array", rows };
  }

  private lookup(name: string): Binding | undefined {
    const n = name.toUpperCase();
    for (let e = this.env; e; e = e.up) {
      const b = e.names.get(n);
      if (b) return b;
    }
    return undefined;
  }

  /**
   * What an argument or LET value binds a name to: a reference stays one, so ROW(x) and
   * OFFSET(x, 1) see the cells; anything else is evaluated once, here.
   */
  private binding(e: Expr): Binding {
    if (e.k === "ref" || e.k === "range") return { ref: e };
    if (e.k === "omit") return { value: null, omitted: true };
    if (e.k === "name") {
      const b = this.lookup(e.name);
      if (b?.ref) return b;
    }
    return { value: this.eval(e) };
  }

  private read(b: Binding): Value {
    return b.ref ? this.eval(b.ref) : (b.value ?? null);
  }

  /** LET(name1, value1, [name2, value2, ...], calculation): each value can use the names before it. */
  private let(args: Expr[]): Value {
    if (args.length < 3 || args.length % 2 === 0) return new FError("#VALUE!", "LET takes names and values in pairs, then a calculation");
    const saved = this.env;
    const names = new Map<string, Binding>();
    this.env = { names, up: saved };
    try {
      for (let i = 0; i < args.length - 1; i += 2) {
        const n = args[i]!;
        if (n.k !== "name") return new FError("#NAME?", "LET's names must be names, not cell references or values");
        names.set(n.name.toUpperCase(), this.binding(args[i + 1]!));
      }
      return this.eval(args.at(-1)!);
    } finally {
      this.env = saved;
    }
  }

  /** LAMBDA([parameter1, ...], calculation): a function, called later with values for its parameters. */
  private lambda(args: Expr[]): Value {
    if (args.length === 0) return err("#VALUE!");
    const params: string[] = [];
    for (const p of args.slice(0, -1)) {
      if (p.k !== "name") return new FError("#VALUE!", "LAMBDA's parameters must be names, not cell references or values");
      const n = p.name.toUpperCase();
      if (params.includes(n)) return new FError("#VALUE!", `LAMBDA names '${p.name}' twice`);
      params.push(n);
    }
    return { kind: "lambda", params, body: args.at(-1)!, env: this.env };
  }

  /** A LAMBDA called, in the scope it was made in, in array mode. Parameters left out at the end are omitted (ISOMITTED). */
  private invoke(fn: Value, args: Binding[]): Value {
    if (isErr(fn)) return fn;
    if (!isLambda(fn)) return new FError("#VALUE!", "Only a LAMBDA can be called");
    if (args.length > fn.params.length) return new FError("#VALUE!", `The LAMBDA takes ${fn.params.length} argument${fn.params.length === 1 ? "" : "s"}`);
    if (this.depth >= LAMBDA_DEPTH) return new FError("#NUM!", "LAMBDAs call each other too deeply");
    const saved = this.env;
    this.env = { names: new Map(fn.params.map((p, i) => [p, args[i] ?? { value: null, omitted: true }])), up: fn.env };
    // In array mode, as Excel 365 has it: no LAMBDA predates dynamic arrays, so nothing in one
    // reads a range's single cell (x*2 of a row is a row).
    this.depth++;
    this.lift++;
    try {
      return this.eval(fn.body);
    } finally {
      this.env = saved;
      this.depth--;
      this.lift--;
    }
  }

  /**
   * An operator cell by cell, in array mode. A single value, row or column stretches to the
   * other side's size (A1:A3 * B1:D1 is 3 by 3), as in Excel; cells beyond a side's size are #N/A.
   */
  private lifted(op: string, l: Value, r: Value): Value {
    const grid = (v: Value): Scalar[][] => (isArray(v) ? v.rows : [[scalar(v)]]);
    const a = grid(l);
    const b = grid(r);
    const h = Math.max(a.length, b.length);
    const w = Math.max(a[0]?.length ?? 0, b[0]?.length ?? 0);
    const at = (g: Scalar[][], i: number, j: number): Scalar => {
      const row = g.length === 1 ? g[0] : g[i];
      if (!row) return err("#N/A");
      const x = row.length === 1 ? row[0] : row[j];
      return x === undefined ? err("#N/A") : x;
    };
    const rows: Scalar[][] = [];
    for (let i = 0; i < h; i++) {
      const out: Scalar[] = [];
      for (let j = 0; j < w; j++) {
        const x = at(a, i, j);
        const y = at(b, i, j);
        out.push(isErr(x) ? x : isErr(y) ? y : (this.binary(op, x, y) as Scalar));
      }
      rows.push(out);
    }
    return { kind: "array", rows };
  }

  private binary(op: string, l: Value, r: Value): Value {
    if (op === "&") {
      const a = toText(l);
      if (isErr(a)) return a;
      const b = toText(r);
      return isErr(b) ? b : a + b;
    }
    if (op === "=" || op === "<>" || op === "<" || op === ">" || op === "<=" || op === ">=") {
      const c = compare(scalar(l), scalar(r));
      if (isErr(c)) return c;
      switch (op) {
        case "=": return c === 0;
        case "<>": return c !== 0;
        case "<": return c < 0;
        case ">": return c > 0;
        case "<=": return c <= 0;
        default: return c >= 0;
      }
    }
    const a = toNumber(l);
    if (isErr(a)) return a;
    const b = toNumber(r);
    if (isErr(b)) return b;
    switch (op) {
      case "+": return a + b;
      case "-": return a - b;
      case "*": return a * b;
      case "/": return b === 0 ? err("#DIV/0!") : a / b;
      default: {
        const p = a ** b;
        return Number.isFinite(p) ? p : err("#NUM!");
      }
    }
  }

  // ------------------------------------------------------------ entities (simplified §6.2)

  /** The entity on a row, from columns A (type) and B (ID), or null. */
  private readEntityRow(sheet: SheetId, row: RowId): EntityRec | null {
    const s = this.wb.sheets.get(sheet);
    if (!s || s.kind !== "data" || s.cols.length < 2 || s.rows.isDead(row)) return null;
    const type = this.entryAt(sheet, row, s.cols.idAt(1)); // column A must be literal: a Cell there is no type
    const idCell = this.entryAt(sheet, row, s.cols.idAt(2));
    if (typeof type !== "string" || type === "" || !this.entityType(type)) return null;
    if (isCell(idCell) && idCell.formula && idCell.state !== "fresh") {
      // A formula ID not computed yet: keep what we had; recalc updates the row when it is.
      const old = this.rowEnt.get(row);
      return old ? { ...old, type } : null;
    }
    const id = entryValue(idCell);
    if (typeof id !== "string" || id === "") return null;
    return { id, lower: id.toLowerCase(), type, sheet, row };
  }

  /** Entities of a type in sheet and row order (cached until the type's membership or order changes). */
  private typeRecs(type: string): EntityRec[] {
    let recs = this.byType.get(type);
    if (recs) return recs;
    recs = [...(this.typeRows.get(type) ?? [])].map((r) => this.rowEnt.get(r)!);
    const tabs = new Map([...this.wb.sheets.keys()].map((s, i) => [s, i]));
    recs.sort((a, b) =>
      a.sheet === b.sheet
        ? this.wb.sheet(a.sheet).rows.posOf(a.row)! - this.wb.sheet(b.sheet).rows.posOf(b.row)!
        : tabs.get(a.sheet)! - tabs.get(b.sheet)!);
    this.byType.set(type, recs);
    return recs;
  }

  private typeIds(type: string): string[] {
    return this.typeRecs(type).map((r) => r.id);
  }

  /**
   * One field of an entity listed by ENTITIES(type, field). The reader depends on the whole
   * column, so the cell is read without a dependency of its own. A duplicate ID reads the
   * first in document order, as ENTITY(id) would, and depends on that ID.
   */
  private columnValue(rec: EntityRec, field: string, col: Exclude<ColumnOf, null>): Value {
    if (this.dupIds.size > 0 && this.dupIds.has(rec.lower) && this.entities.get(rec.lower)!.filter((r) => r.id === rec.id && r.type === rec.type).length > 1)
      return this.entityField(rec.id, field, [rec.type]);
    if (field === "id") return rec.id;
    if (col.k === "value") return col.v;
    const x = this.entryAt(col.sheet, rec.row, col.col);
    return isCell(x) ? this.cellValue(x) : x === undefined ? null : this.seenAt(col.sheet, rec.row, col.col, x);
  }

  /** Where a field of a type lives on a sheet, for reading it from every entity there. */
  private columnOf(sheet: SheetId, type: string, field: string): Exclude<ColumnOf, null> {
    if (field === "id") return { k: "value", v: null }; // columnValue gives each entity's own
    const col = this.layouts.get(sheet)?.get(type)?.get(field);
    if (col === undefined) return { k: "value", v: new FError("#NAME?", `${type} has no field '${field}'`) };
    if (col === null) return { k: "value", v: null };
    if (this.wb.sheet(sheet).cols.isDead(col)) return { k: "value", v: err("#REF!") };
    return { k: "cells", sheet, col };
  }

  /** Re-read the entity on each row; returns formulas affected by what changed. */
  private updateEntityRows(rows: Iterable<[RowId, SheetId]>): Key[] {
    const affected: Key[] = [];
    const touch = (rec: EntityRec): void => {
      pushAll(affected, this.entWatch.get(rec.id.toLowerCase()) ?? []);
      pushAll(affected, this.typeWatch.get(rec.type) ?? []);
    };
    // An ID that gains or loses a duplicate may change which row ENTITIES(type, field) reads
    // for it (columnValue), and those readers don't depend on the ID itself: wake each type's.
    const shared = (recs: readonly EntityRec[]): void => {
      for (const t of new Set(recs.map((r) => r.type))) pushAll(affected, this.typeWatch.get(t) ?? []);
    };
    for (const [row, sheet] of rows) {
      const old = this.rowEnt.get(row) ?? null;
      const now = this.readEntityRow(sheet, row);
      if (old?.id === now?.id && old?.type === now?.type) continue;
      // Its type decides how its literals read (literalKind).
      if (old?.type !== now?.type && !this.rebuilding) pushAll(affected, this.timeLiterals(sheet, row));
      // Only the ID changed: the type's order stands, so its cached list is patched in place.
      const cached = old && now && old.type === now.type ? this.byType.get(old.type) : undefined;
      const at = cached ? cached.indexOf(old!) : -1;
      if (old) this.byType.delete(old.type);
      if (now) this.byType.delete(now.type);
      if (cached && at >= 0) {
        cached[at] = now!;
        this.byType.set(now!.type, cached);
      }
      if (old) {
        const lower = old.id.toLowerCase();
        const list = (this.entities.get(lower) ?? []).filter((r) => r.row !== row);
        if (list.length) this.entities.set(lower, list);
        else this.entities.delete(lower);
        if (list.length < 2) this.dupIds.delete(lower);
        if (list.length > 0) shared(list);
        this.typeRows.get(old.type)?.delete(row);
        this.rowEnt.delete(row);
        this.countType(old.sheet, old.type, -1);
        touch(old);
      }
      if (now) {
        const lower = now.id.toLowerCase();
        const list = [...(this.entities.get(lower) ?? []), now];
        this.entities.set(lower, list);
        if (list.length > 1) {
          this.dupIds.add(lower);
          shared(list);
        }
        let t = this.typeRows.get(now.type);
        if (!t) this.typeRows.set(now.type, (t = new Set()));
        t.add(row);
        this.rowEnt.set(row, now);
        this.countType(now.sheet, now.type, 1);
        touch(now);
      }
    }
    return affected;
  }

  /**
   * Full rebuild, after structural changes. Returns formulas affected by changes,
   * including entities whose pack (and so reach) changed and types whose order changed.
   */
  private rebuildEntities(): Key[] {
    this.entitiesDirty = false;
    this.dirtyEntityRows.clear();
    // With a duplicate ID, which one wins depends on document order (firstInDocument), and a
    // move can change that without changing the records: so the winner, as recorded at the
    // last rebuild, is part of the signature.
    const before = new Map([...this.entities].map(([k, l]) => [k, this.entitySig(l) + (this.dupWinner.get(k) ?? "")]));
    const typesBefore = new Map([...this.typeRows.keys()].map((t) => [t, this.typeIds(t).join("\n")]));
    const typeBefore = new Map([...this.rowEnt].map(([r, rec]) => [r, rec.type]));
    const was = this.entities;
    this.entities = new Map();
    this.dupIds = new Set();
    this.rowEnt = new Map();
    this.typeRows = new Map();
    this.sheetTypes = new Map();
    this.byType = new Map();
    const all: [RowId, SheetId][] = [];
    this.systemCols = new Map();
    for (const s of this.wb.sheets.values()) {
      const live = s.cols.liveIds();
      this.systemCols.set(s.id, [live[0], live[1]]);
      for (const row of s.rows.liveIds()) all.push([row, s.id]);
    }
    this.rebuilding = true;
    try {
      this.updateEntityRows(all);
    } finally {
      this.rebuilding = false;
    }
    this.dupWinner = new Map();
    for (const [k, l] of this.entities) if (l.length > 1) this.dupWinner.set(k, this.winners(l));
    const affected: Key[] = [];
    for (const id of new Set([...before.keys(), ...this.entities.keys()])) {
      if (before.get(id) === this.entitySig(this.entities.get(id)) + (this.dupWinner.get(id) ?? "")) continue;
      pushAll(affected, this.entWatch.get(id) ?? []);
      // An ID that has or had a duplicate may change which row ENTITIES(type, field) reads for
      // it (columnValue), and those readers don't depend on the ID itself: wake each type's, as
      // updateEntityRows does.
      const old = was.get(id) ?? [], now = this.entities.get(id) ?? [];
      if (old.length > 1 || now.length > 1) for (const t of new Set([...old, ...now].map((r) => r.type))) pushAll(affected, this.typeWatch.get(t) ?? []);
    }
    for (const [row, sheet] of all) if (typeBefore.get(row) !== this.rowEnt.get(row)?.type) pushAll(affected, this.timeLiterals(sheet, row));
    for (const t of new Set([...typesBefore.keys(), ...this.typeRows.keys()])) {
      if (typesBefore.get(t) !== (this.typeRows.has(t) ? this.typeIds(t).join("\n") : undefined)) {
        pushAll(affected, this.typeWatch.get(t) ?? []);
      }
    }
    return affected;
  }

  private rebuilding = false;

  private entitySig(l: EntityRec[] | undefined): string {
    return (l ?? []).map((r) => `${r.id}|${r.type}|${r.sheet}|${r.row}|${this.wb.sheets.get(r.sheet)?.pack}`).join(";");
  }

  /**
   * The entity with an ID, of one of `types` (types or traits) if given. Types may share an ID
   * (§5.2): found in more than one, the ID alone doesn't say which, and that's an error.
   */
  private findEntity(id: string, types?: string | readonly string[] | "any"): EntityRec | FError {
    this.scope.collect?.ents.add(id.toLowerCase());
    if (this.scope.collect) this.scope.collect.usesIndex = true;
    const list = this.entities.get(id.toLowerCase()) ?? [];
    const exact = list.filter((r) => r.id === id);
    const of = types === undefined || types === "any" || exact.length === 0 ? exact : exact.filter((r) => this.isOf(r.type, types));
    if (of.length === 0) {
      // Of several, the least: which comes first in the index hangs on what was edited last.
      if (exact.length) return new FError("#REF!", `"${id}" is a ${exact.map((r) => r.type).sort()[0]}, not ${typeof types === "string" ? types : (types as string[]).join(" or ")}`);
      const hint = list.length ? ` (did you mean "${list.map((r) => r.id).sort()[0]}"?)` : "";
      return new FError("#REF!", `No entity "${id}"${hint}`);
    }
    let rec = of[0]!;
    if (of.length > 1) {
      const kinds = [...new Set(of.map((r) => r.type))].sort();
      if (kinds.length > 1) return new FError("#REF!", `"${id}" is the ID of a ${kinds.join(" and a ")}: say which, as ENTITY("${id}", "${kinds[0]}")`);
      // A duplicate ID is a validation error; until it's fixed, the first in document order
      // (sheet tabs, then rows) wins, however the index was built.
      rec = this.firstInDocument(of);
    }
    return this.checkReach(rec.sheet) ?? rec;
  }

  /** Which of an ID's records each type reads (the first of its type in document order), for noticing when that changes. */
  private winners(recs: EntityRec[]): string {
    const types = [...new Set(recs.map((r) => r.type))].sort();
    return types.map((t) => `>${t}:${this.firstInDocument(recs.filter((r) => r.type === t)).row}`).join("");
  }

  private firstInDocument(recs: EntityRec[]): EntityRec {
    const tabs = [...this.wb.sheets.keys()];
    const key = (r: EntityRec): [number, number] => [tabs.indexOf(r.sheet), this.wb.sheet(r.sheet).rows.posOf(r.row) ?? Infinity];
    return recs.reduce((best, r) => {
      const [a, b] = key(r), [c, d] = key(best);
      return a < c || (a === c && b < d) ? r : best;
    });
  }

  private entity(id: string, types?: string): EntityValue | FError {
    const rec = this.findEntity(id, types);
    return isErr(rec) ? rec : { kind: "entity", id: rec.id, type: rec.type };
  }

  private entityField(id: string, field: string, types?: readonly string[] | "any"): Value {
    const rec = this.findEntity(id, types);
    if (isErr(rec)) return rec;
    if (field === "id") return rec.id;
    const col = this.layouts.get(rec.sheet)?.get(rec.type)?.get(field);
    if (col === undefined) return new FError("#NAME?", `${rec.type} has no field '${field}'`);
    if (col === null) return null; // a field with no column on this sheet is blank
    return this.readCell(rec.sheet, rec.row, col);
  }

  // ------------------------------------------------------------ ID changes (formula IDs)

  /** Entity ID per row. An entity's identity is its row; the ID is a value on it. */
  entityIds(): Map<RowId, { type: string; id: string }> {
    this.flush();
    return new Map([...this.rowEnt].map(([row, r]) => [row, { type: r.type, id: r.id }]));
  }

  /**
   * Rows whose ID changed between two snapshots. When an ID is computed, editing an
   * input renames the entity as a side effect. Landing can detect that and offer to
   * update references.
   */
  static idChanges(
    before: Map<RowId, { type: string; id: string }>,
    after: Map<RowId, { type: string; id: string }>,
  ): { row: RowId; type: string; from: string; to: string }[] {
    const out: { row: RowId; type: string; from: string; to: string }[] = [];
    for (const [row, b] of before) {
      const a = after.get(row);
      if (a && a.type === b.type && a.id !== b.id) out.push({ row, type: a.type, from: b.id, to: a.id });
    }
    return out;
  }

  /**
   * Point `ENTITY("from")` literals at `to`. In Phase 1 this also covers ref fields
   * (known from the schema). Returns the number of formulas changed.
   */
  rewriteEntityRefs(from: string, to: string): number {
    const walk = (e: Expr): Expr => {
      switch (e.k) {
        case "call": {
          const args = e.args.map(walk);
          const a0 = args[0];
          if (e.fn === "ENTITY" && a0?.k === "str" && a0.v === from) args[0] = { k: "str", v: to };
          return { ...e, args };
        }
        case "bin":
          return { ...e, l: walk(e.l), r: walk(e.r) };
        case "neg":
        case "pct":
        case "field":
          return { ...e, e: walk(e.e) };
        default:
          return e;
      }
    };
    let n = 0;
    this.batch(() => {
      for (const c of [...this.cells.values()]) {
        if (!c.formula) continue;
        const next = walk(c.formula);
        if (render(next, { wb: this.wb, sheet: c.sheet }) === render(c.formula, { wb: this.wb, sheet: c.sheet })) continue;
        this.setFormula(c.sheet, c.row, c.col, "", () => next);
        n++;
      }
    });
    return n;
  }

  // ------------------------------------------------------------ debugging

  /** Every cell with its value, for tests. */
  dump(sheet: SheetId): Record<string, string> {
    const out: Record<string, string> = {};
    const s = this.wb.sheet(sheet);
    this.eachCell(sheet, (rowId, colId) => {
      const r = s.rows.posOf(rowId);
      const col = s.cols.posOf(colId);
      if (r === null || col === null) return;
      const v = entryValue(this.entryAt(sheet, rowId, colId));
      out[`${String.fromCharCode(64 + col)}${r}`] = isErr(v) ? v.code : String(v);
    });
    return out;
  }
}

/** Whether a formula's value is as it was (an error of the same code and detail too). */
function sameValue(a: unknown, b: unknown): boolean {
  return a === b || (a instanceof FError && b instanceof FError && a.code === b.code && a.detail === b.detail);
}
