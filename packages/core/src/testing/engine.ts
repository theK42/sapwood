// The formula engine's tests' workbook and engine, on the Rust core's: what they ask (a cell by
// its address, rows inserted and moved, a rule worked out) made into ops on a Rust document and
// engine, and values read back. Grids are unbounded, as they were: a position past a sheet's end
// makes the rows or columns up to it.

import { rustProjectDoc } from "../api/served.ts";
import type { Schema } from "../schema/model.ts";
import { rust } from "./sapwood.ts";
import type { RustDoc, RustEngine } from "../rust.ts";

/** An error value: its code (`#DIV/0!`) and, where it says one, why. */
export class FErr {
  readonly code: string;
  readonly detail: string | undefined;
  constructor(code: string, detail?: string) {
    this.code = code;
    this.detail = detail;
  }
  /** As a cell shows it. */
  toString(): string {
    return this.code;
  }
}
export type Scalar = number | string | boolean | null | FErr;
export type Value = Scalar | Scalar[][];
export const isErr = (v: unknown): v is FErr => v instanceof FErr;
export const isArray = (v: unknown): v is Scalar[][] => Array.isArray(v);

/** A value as the Rust core gives it as JSON: an error as `{e, m}`, a number JSON can't hold as `{n}`. */
export function fromJson(v: unknown): Value {
  if (Array.isArray(v)) return v.map((r: unknown[]) => r.map((x) => fromJson(x) as Scalar));
  if (v !== null && typeof v === "object") {
    const o = v as { e?: string; m?: string; n?: string };
    if (o.e !== undefined) return new FErr(o.e, o.m);
    if (o.n !== undefined) return Number(o.n);
  }
  return v as Scalar;
}

type Op = Record<string, unknown> & { kind: string };
type AxisName = "row" | "col";

/** A sheet's rows or columns, every ID in order, the deleted ones kept to restore. */
class Axis {
  ids: string[] = [];
  dead = new Set<string>();
  private readonly book: Workbook;
  readonly sheet: string;
  readonly axis: AxisName;
  constructor(book: Workbook, sheet: string, axis: AxisName) {
    this.book = book;
    this.sheet = sheet;
    this.axis = axis;
  }
  private live: string[] | null = null;
  private pos: Map<string, number> | null = null;
  liveIds(): string[] {
    return (this.live ??= this.ids.filter((id) => !this.dead.has(id)));
  }
  get length(): number {
    return this.liveIds().length;
  }
  /** The ID at a 1-based position, made (with those before it) if it's past the end. */
  idAt(pos: number): string {
    const live = this.liveIds();
    if (pos > live.length) this.book.append(this.sheet, this.axis, pos - live.length);
    return this.liveIds()[pos - 1]!;
  }
  posOf(id: string): number | null {
    this.pos ??= new Map(this.liveIds().map((x, i) => [x, i + 1]));
    return this.pos.get(id) ?? null;
  }
  /** What a new ID at a position goes after: the ID before the live one there, deleted or not, or the last. */
  afterFor(pos: number): string | null {
    const live = this.liveIds();
    if (pos > live.length) return this.ids.at(-1) ?? null;
    const i = this.ids.indexOf(live[pos - 1]!);
    return i > 0 ? this.ids[i - 1]! : null;
  }
  /** Mirror an op on this axis. */
  mirror(op: Op): void {
    const ids = op.ids as string[];
    if (op.kind === "insert" && op.after === (this.ids.at(-1) ?? null)) {
      // At the end, as rows made past it are: the live list grows in place.
      this.ids.push(...ids);
      this.live?.push(...ids);
      this.pos = null;
      return;
    }
    this.live = null;
    this.pos = null;
    const at = (after: string | null) => (after === null ? 0 : this.ids.indexOf(after) + 1);
    switch (op.kind) {
      case "insert":
        this.ids.splice(at(op.after as string | null), 0, ...ids);
        break;
      case "delete":
        for (const id of ids) this.dead.add(id);
        break;
      case "restore":
        for (const id of ids) this.dead.delete(id);
        break;
      case "move": {
        const moving = new Set(ids);
        this.ids = this.ids.filter((id) => !moving.has(id));
        this.ids.splice(at(op.after as string | null), 0, ...ids);
        break;
      }
    }
  }
}

export interface SheetView {
  id: string;
  name: string;
  pack: string;
  kind: string;
  rows: Axis;
  cols: Axis;
}

/** A project's sheets and packs, with no entities unless a schema says what their types are. */
export class Workbook {
  readonly doc: RustDoc;
  readonly root: string;
  readonly sheets = new Map<string, SheetView>();
  readonly packs = new Map<string, { id: string; name: string; parent: string | null }>();
  core: RustEngine | null = null;
  private held: Op[] | null = null;
  private n = 0;

  constructor(schemaYaml = "") {
    this.doc = rustProjectDoc(rust(), schemaYaml, { sheets: [] });
    const header = JSON.parse(this.doc.header()) as { packs?: { id: string; name: string; parent: string | null }[] };
    for (const p of header.packs ?? []) this.packs.set(p.id, p);
    this.root = [...this.packs.values()].find((p) => p.parent === null)!.id;
  }
  get schema(): Schema {
    return JSON.parse(this.doc.schema()) as Schema;
  }
  private fresh(prefix: string): string {
    return `${prefix}${++this.n}`;
  }
  sheet(id: string): SheetView {
    const s = this.sheets.get(id);
    if (!s) throw new Error(`no sheet ${id}`);
    return s;
  }
  /** A pack's ID, by its ID or name. */
  pack(of: string): string {
    if (this.packs.has(of)) return of;
    const p = [...this.packs.values()].find((x) => x.name === of);
    if (!p) throw new Error(`no pack ${of}`);
    return p.id;
  }
  addPack(name: string, parent: string, id: string = name): string {
    this.apply([{ kind: "createPack", pack: id, name, parent: this.pack(parent) }]);
    this.packs.set(id, { id, name, parent: this.pack(parent) });
    return id;
  }
  addSheet(name: string, pack: string = this.root, kind: "data" | "scratch" = "data"): string {
    const id = this.fresh("s");
    const p = this.pack(pack);
    this.apply([{ kind: "createSheet", sheet: id, name, pack: p, sheetKind: kind }]);
    this.sheets.set(id, { id, name, pack: p, kind, rows: new Axis(this, id, "row"), cols: new Axis(this, id, "col") });
    return id;
  }
  /** Rows or columns added at a sheet's end. */
  append(sheet: string, axis: AxisName, count: number): string[] {
    const a = this.axis(sheet, axis);
    const ids = Array.from({ length: count }, () => this.fresh(axis === "row" ? "r" : "c"));
    this.apply([{ kind: "insert", sheet, axis, after: a.ids.at(-1) ?? null, ids }]);
    return ids;
  }
  axis(sheet: string, axis: AxisName): Axis {
    const s = this.sheet(sheet);
    return axis === "row" ? s.rows : s.cols;
  }
  /** Cells written, not yet in the document: nothing reading what's typed needs them until a cell's formula is read. */
  private cellsDue: Op[] = [];
  /** The document with every op in it. */
  get full(): RustDoc {
    if (this.cellsDue.length) {
      const ops = this.cellsDue;
      this.cellsDue = [];
      this.doc.apply(JSON.stringify(ops));
    }
    return this.doc;
  }
  /** Ops applied to the document (cells when next it's read) and to the engine, at once or at the batch's end. */
  apply(ops: Op[]): void {
    if (ops.length === 0) return;
    if (ops.every((o) => o.kind === "setCell")) this.cellsDue.push(...ops);
    else this.full.apply(JSON.stringify(ops));
    for (const op of ops) if (op.axis) this.axis(op.sheet as string, op.axis as AxisName).mirror(op);
    if (op0(ops, "setSheetPack")) for (const op of ops) if (op.kind === "setSheetPack") this.sheet(op.sheet as string).pack = op.pack as string;
    if (this.held) this.held.push(...ops);
    else this.core?.apply(JSON.stringify(ops));
  }
  /** Ops held from the engine until `fn` is done, then applied together. */
  batch(fn: () => void): void {
    if (this.held) return fn();
    this.held = [];
    try {
      fn();
    } finally {
      const ops = this.held;
      this.held = null;
      if (ops.length) this.core?.apply(JSON.stringify(ops));
    }
  }
  newId(prefix: string): string {
    return this.fresh(prefix);
  }
}
const op0 = (ops: Op[], kind: string) => ops.some((o) => o.kind === kind);

const A1 = /^\$?([A-Z]+)\$?(\d+)$/;
const colNumber = (letters: string) => [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
type RuleEntity = { id: string; type: string };

/** The engine over a workbook, cells by address or position, 1-based. */
export class Engine {
  private readonly core: RustEngine;
  private plain = false;
  readonly wb: Workbook;
  constructor(wb: Workbook) {
    this.wb = wb;
    this.core = new (rust().Engine)(wb.full.fork());
    wb.core = this.core;
  }
  /** An array shows its top-left value, rather than spill. */
  set spills(on: boolean) {
    if (!on && !this.plain) (this.core.plainArrays(), (this.plain = true));
  }
  get lastEvaluations(): number {
    return this.core.evaluations;
  }
  locate(sheet: string, a1: string): { row: string; col: string } {
    const m = A1.exec(a1);
    if (!m) throw new Error(`not an address: ${a1}`);
    const s = this.wb.sheet(sheet);
    return { row: s.rows.idAt(Number(m[2])), col: s.cols.idAt(colNumber(m[1]!)) };
  }
  ids(sheet: string, a1: string): [string, string] {
    const { row, col } = this.locate(sheet, a1);
    return [row, col];
  }
  batch(fn: () => void): void {
    this.wb.batch(fn);
  }
  setById(sheet: string, row: string, col: string, input: string): void {
    const got = JSON.parse(this.wb.doc.parseInput(sheet, input, "p")) as { content: unknown; appends: [string, AxisName, string[]][] };
    const ops: Op[] = got.appends.map(([s, axis, ids]) => ({ kind: "insert", sheet: s, axis, after: this.wb.axis(s, axis).ids.at(-1) ?? null, ids }));
    ops.push({ kind: "setCell", sheet, row, col, content: got.content ?? null });
    this.wb.apply(ops);
  }
  set(sheet: string, a1: string, input: string): void {
    const { row, col } = this.locate(sheet, a1);
    this.setById(sheet, row, col, input);
  }
  setAt(sheet: string, row: number, col: number, input: string): void {
    const s = this.wb.sheet(sheet);
    this.setById(sheet, s.rows.idAt(row), s.cols.idAt(col), input);
  }
  getById(sheet: string, row: string, col: string): Scalar {
    return fromJson(JSON.parse(this.core.value(sheet, row, col))) as Scalar;
  }
  get(sheet: string, a1: string): Scalar {
    const { row, col } = this.locate(sheet, a1);
    return this.getById(sheet, row, col);
  }
  getAt(sheet: string, row: number, col: number): Scalar {
    const s = this.wb.sheet(sheet);
    return this.getById(sheet, s.rows.idAt(row), s.cols.idAt(col));
  }
  /** A cell's formula as it shows now, or null. */
  formula(sheet: string, a1: string): string | null {
    const { row, col } = this.locate(sheet, a1);
    return this.wb.full.formulaText(sheet, row, col);
  }
  formulaById(sheet: string, row: string, col: string): string | null {
    return this.wb.full.formulaText(sheet, row, col);
  }
  /** Each cell with something in it or shown in it: its value, how it got there (0 typed, 1 a formula, 2 spilled) and its time kind. */
  private cells(sheet: string): Map<string, [Scalar, number, string | null]> {
    const all = JSON.parse(this.core.cells(sheet)) as [string, string, unknown, number, string | null][];
    return new Map(all.map(([r, c, v, how, time]) => [`${r}|${c}`, [fromJson(v) as Scalar, how, time]]));
  }
  cellById(sheet: string, row: string, col: string): { value: Scalar; formula: boolean; spilled: boolean } {
    const c = this.cells(sheet).get(`${row}|${col}`);
    return { value: c?.[0] ?? null, formula: c?.[1] === 1, spilled: c?.[1] === 2 };
  }
  /** What's stored in a cell, as typed: null for nothing, as in a spilled one. */
  content(sheet: string, row: string, col: string): string | null {
    const c = this.cells(sheet).get(`${row}|${col}`);
    if (!c || c[1] === 2) return null;
    return this.formulaById(sheet, row, col) ?? String(c[0]);
  }
  timeKind(sheet: string, row: string, col: string): string | null {
    return this.cells(sheet).get(`${row}|${col}`)?.[2] ?? null;
  }
  spillArea(sheet: string, row: string, col: string): { row: string; col: string; rows: number; cols: number } | null {
    const a = this.core.spillArea(sheet, row, col);
    if (a === null) return null;
    const [r, c, rows, cols] = JSON.parse(a) as [string, string, number, number];
    return { row: r, col: c, rows, cols };
  }
  spillNeeds(sheet: string, row: string, col: string): { rows: number; cols: number } | null {
    const n = this.core.spillNeeds(sheet, row, col);
    return n ? { rows: n[0]!, cols: n[1]! } : null;
  }
  /** A cell's content copied to another, its relative references moved as far. */
  copy(sheet: string, fromA1: string, toSheet: string, toA1: string): void {
    const text = this.formula(sheet, fromA1);
    const from = A1.exec(fromA1)!;
    const to = A1.exec(toA1)!;
    if (text === null) {
      const v = this.get(sheet, fromA1);
      return this.set(toSheet, toA1, v === null ? "" : String(v));
    }
    this.set(toSheet, toA1, rust().moveFormula(text, Number(to[2]) - Number(from[2]), colNumber(to[1]!) - colNumber(from[1]!)));
  }

  private structure(sheet: string, axis: AxisName, kind: string, ids: string[], after?: string | null): string[] {
    this.wb.apply([{ kind, sheet, axis, ids, ...(after !== undefined ? { after } : {}) }]);
    return ids;
  }
  private insert(sheet: string, axis: AxisName, pos: number, count: number): string[] {
    const a = this.wb.axis(sheet, axis);
    if (pos - 1 > a.length) a.idAt(pos - 1);
    const ids = Array.from({ length: count }, () => this.wb.newId(axis === "row" ? "r" : "c"));
    return this.structure(sheet, axis, "insert", ids, a.afterFor(pos));
  }
  private remove(sheet: string, axis: AxisName, pos: number, count: number): string[] {
    return this.structure(sheet, axis, "delete", this.wb.axis(sheet, axis).liveIds().slice(pos - 1, pos - 1 + count));
  }
  insertRows(sheet: string, pos: number, count = 1): string[] {
    return this.insert(sheet, "row", pos, count);
  }
  insertCols(sheet: string, pos: number, count = 1): string[] {
    return this.insert(sheet, "col", pos, count);
  }
  deleteRows(sheet: string, pos: number, count = 1): string[] {
    return this.remove(sheet, "row", pos, count);
  }
  deleteCols(sheet: string, pos: number, count = 1): string[] {
    return this.remove(sheet, "col", pos, count);
  }
  restoreRows(sheet: string, ids: readonly string[]): void {
    this.structure(sheet, "row", "restore", [...ids]);
  }
  /** `count` rows from `pos` moved to go before what's at `to` once they're out of the way (past the end: last). */
  moveRows(sheet: string, pos: number, count: number, to: number): void {
    const a = this.wb.axis(sheet, "row");
    const live = a.liveIds();
    const moving = live.slice(pos - 1, pos - 1 + count);
    const rest = live.filter((id) => !moving.includes(id));
    const others = a.ids.filter((id) => !moving.includes(id));
    let after: string | null;
    if (to > rest.length) after = others.at(-1) ?? null;
    else {
      const i = others.indexOf(rest[to - 1]!);
      after = i > 0 ? others[i - 1]! : null;
    }
    this.structure(sheet, "row", "move", moving, after);
  }
  setSheetPack(sheet: string, pack: string): void {
    this.wb.apply([{ kind: "setSheetPack", sheet, pack: this.wb.pack(pack) }]);
  }
  /** A type's columns on a data sheet, by field name (`price.amount` for a struct's field), from column C on. */
  setLayout(sheet: string, type: string, fields: readonly string[], firstCol = 3): void {
    const schema = this.wb.schema;
    const t = schema.types.find((x) => x.name === type);
    if (!t) throw new Error(`the schema has no type ${type}`);
    const cols = this.wb.sheet(sheet).cols;
    const layout = fields.map((name, i) => {
      const [top, ...path] = name.split(".");
      const f = t.fields.find((x) => x.name === top);
      if (!f) throw new Error(`${type} has no field ${top}`);
      let struct = f.type.kind === "struct" ? schema.structs.find((s) => s.name === (f.type as { name: string }).name) : undefined;
      const ids: string[] = [];
      for (const p of path) {
        const sub = struct?.fields.find((x) => x.name === p);
        if (!sub) throw new Error(`${name}: no field ${p}`);
        ids.push(sub.id);
        struct = sub.type.kind === "struct" ? schema.structs.find((s) => s.name === (sub.type as { name: string }).name) : undefined;
      }
      return { col: cols.idAt(firstCol + i), field: f.id, path: ids };
    });
    this.wb.apply([{ kind: "setLayout", sheet, type, layout }]);
  }
  /** A rule's value: for an entity (by ID, its type found from its row) or for the whole project. */
  evalRule(text: string, entity: RuleEntity | string | null = null): Value {
    let e: RuleEntity | null = typeof entity === "string" ? this.findEntity(entity) : entity;
    if (typeof entity === "string" && e === null) return new FErr("#REF!", `No entity "${entity}"`);
    const r = this.core.rule(text, e?.id, e?.type);
    return fromJson(JSON.parse(r));
  }
  /** An entity's type, from its row: column A a type the schema has, column B its ID. */
  findEntity(id: string): RuleEntity | null {
    const types = new Set(this.wb.schema.types.map((t) => t.name));
    for (const s of this.wb.sheets.values()) {
      if (s.kind !== "data" || s.cols.length < 2) continue;
      const [a, b] = s.cols.liveIds();
      for (const row of s.rows.liveIds()) {
        const type = this.getById(s.id, row, a!);
        if (typeof type === "string" && types.has(type) && this.getById(s.id, row, b!) === id) return { id, type };
      }
    }
    return null;
  }
  /** Nothing to do: the engine follows sheets as they're made. */
  sheetsChanged(): void {}
}
