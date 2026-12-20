// The ops, project and schema tests' project, on the Rust core: a cell by its address, rows by
// their positions, and schema edits one at a time, each made into ops applied by the Rust
// writer, as this core's Project made them. Values are read from a Rust engine over the
// document as it is. Grids are unbounded: a position past a sheet's end makes the rows or
// columns up to it, in the same edit.

import type { Doc } from "../ops/doc.ts";
import type { Op } from "../ops/ops.ts";
import type { ProjectDef } from "../project/load.ts";
import type { Schema } from "../schema/model.ts";
import type { RustDoc, RustEngine } from "../rust.ts";
import { fromJson, type Scalar } from "./engine.ts";
import { rust, Sapwood } from "./sapwood.ts";
import { editSchema, schemaEdits } from "./schemaText.ts";

export interface Edit {
  ops: Op[];
  inverse: Op[];
}
type AxisName = "row" | "col";
type Format = Record<string, unknown>;

const A1 = /^\$?([A-Za-z]{1,3})\$?([0-9]+)$/;
const colNumber = (letters: string) => [...letters.toUpperCase()].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);

/** A sheet's live rows or columns, by position: what the TypeScript core's Axis answered. */
export interface AxisView {
  readonly length: number;
  liveIds(): string[];
  idAt(pos: number): string;
  posOf(id: string): number | null;
}

export class Project {
  readonly s: Sapwood;
  private made = 0;
  /** Put before the IDs this project makes, so that concurrent writers never make the same. */
  salt = "";
  /** An engine kept up to date op by op, as a server's is: made when first asked for. */
  private live: RustEngine | null = null;

  constructor(s: Sapwood) {
    this.s = s;
  }
  /** loadProject's project. */
  static load(schemaYaml: string, def: ProjectDef | string): Project {
    return new Project(Sapwood.load(schemaYaml, def));
  }
  /** A project with no sheets. */
  static empty(schemaYaml = ""): Project {
    return Project.load(schemaYaml, { sheets: [] });
  }
  /** `saved`: its engine starts from these values (the engine's `savedValues()`), as a server's does. */
  static fromDoc(doc: Doc | RustDoc, saved?: string): Project {
    const p = new Project(Sapwood.fromDoc(doc));
    if (saved !== undefined) p.live = new (rust().Engine)(p.state, saved);
    return p;
  }

  get doc(): Doc {
    return this.s.doc;
  }
  get state(): RustDoc {
    return this.s.state;
  }
  get schema(): Schema {
    return this.s.schema;
  }
  sheetId(name: string, pack?: string): string {
    return this.s.sheetId(name, pack);
  }

  /** The workbook's sheets and packs, as this core's Workbook showed them. */
  get wb() {
    const b = this.s.book;
    const view = (sheet: string, axis: AxisName): AxisView => {
      // The book as it is now: a view taken before an edit still sees it.
      const live = () => (axis === "row" ? this.s.book.rows(sheet) : this.s.book.cols(sheet));
      return {
        get length() {
          return live().length;
        },
        liveIds: live,
        idAt: (pos) => live()[pos - 1] ?? this.append(sheet, axis, pos - live().length).at(-1)!,
        posOf: (id) => {
          const i = live().indexOf(id);
          return i < 0 ? null : i + 1;
        },
      };
    };
    const sheet = (id: string) => {
      const s = b.sheet(id);
      return { id, name: s.name, pack: s.pack, kind: s.kind, rows: view(id, "row"), cols: view(id, "col") };
    };
    const project = this;
    return {
      root: b.root,
      packs: new Map(b.packs.map((p) => [p.id, p])),
      sheets: new Map(b.sheets.map((s) => [s.id, sheet(s.id)])),
      sheet,
      findSheet: (pack: string, name: string) => b.sheets.find((s) => s.pack === pack && s.name === name),
      packName: (id: string) => b.packName(id),
      set idSalt(salt: string) {
        project.s.idSalt = salt;
        project.salt = salt;
      },
    };
  }

  /** Ops applied as they are, not a change to undo: their inverse. */
  apply(ops: readonly Op[]): Op[] {
    const inverse = this.s.advance(ops);
    this.live?.apply(JSON.stringify(ops));
    return inverse;
  }
  private edit(ops: Op[]): Edit {
    return { ops, inverse: this.apply(ops) };
  }
  private fresh(axis: AxisName): string {
    return `${this.salt}${axis === "row" ? "r" : "c"}~${++this.made}`;
  }
  /** Rows or columns made at a sheet's end, in an edit of their own. */
  private append(sheet: string, axis: AxisName, count: number): string[] {
    const ids = Array.from({ length: count }, () => this.fresh(axis));
    const live = axis === "row" ? this.s.book.sheet(sheet).rows : this.s.book.sheet(sheet).cols;
    this.apply([{ kind: "insert", sheet, axis, after: live.order.at(-1) ?? null, ids }]);
    return ids;
  }

  /**
   * Where cells go, making what's past the end: an insert per sheet and axis for the rows and
   * columns, first in the edit, as this core's edits put them.
   */
  private places(sheet: string, at: [row: number, col: number][]) {
    const b = this.s.book;
    const made = new Map<string, Op & { kind: "insert" }>();
    const id = (s: string, axis: AxisName, pos: number) => {
      const live = axis === "row" ? b.rows(s) : b.cols(s);
      if (pos <= live.length) return live[pos - 1]!;
      const key = `${s} ${axis}`;
      let op = made.get(key);
      if (!op) {
        const all = axis === "row" ? b.sheet(s).rows.order : b.sheet(s).cols.order;
        op = { kind: "insert", sheet: s, axis, after: all.at(-1) ?? null, ids: [] };
        made.set(key, op);
      }
      while (live.length + op.ids.length < pos) op.ids.push(this.fresh(axis));
      return op.ids[pos - live.length - 1]!;
    };
    const cells = at.map(([r, c]) => ({ row: id(sheet, "row", r), col: id(sheet, "col", c) }));
    const inserts = [...made.values()].sort((x, y) => (x.axis === y.axis ? 0 : x.axis === "row" ? -1 : 1));
    return { cells, inserts };
  }
  private pos(a1: string): [number, number] {
    const m = A1.exec(a1);
    if (!m) throw new Error(`not an address: ${a1}`);
    return [Number(m[2]), colNumber(m[1]!)];
  }
  /** A sheet's rows or columns once these ops are in. */
  private orderAfter(ops: Op[], sheet: string, axis: AxisName): string[] {
    const s = this.s.book.sheet(sheet);
    const order = [...(axis === "row" ? s.rows.order : s.cols.order)];
    for (const op of ops) if (op.kind === "insert" && op.sheet === sheet && op.axis === axis) order.splice(op.after === null ? 0 : order.indexOf(op.after) + 1, 0, ...op.ids);
    return order;
  }

  /** A cell set from what's typed, by its address. */
  set(sheet: string, a1: string, input: string): Edit {
    return this.setCells(sheet, [[...this.pos(a1), input]]);
  }
  /** Rows of inputs from row 1 (or `fromRow`), typed as in a cell; empty ones left alone. */
  setRows(sheet: string, rows: readonly (readonly string[])[], fromRow = 1): Edit {
    const cells: [number, number, string][] = [];
    rows.forEach((r, i) => r.forEach((v, j) => v !== "" && cells.push([fromRow + i, j + 1, v])));
    return this.setCells(sheet, cells);
  }
  private setCells(sheet: string, at: [number, number, string][]): Edit {
    const { cells, inserts } = this.places(sheet, at.map(([r, c]) => [r, c]));
    const ops: Op[] = [...inserts];
    const sets: Op[] = [];
    // Formulas bind against the document as it will be: with the rows made, and those each names past the end.
    const doc = this.state.fork();
    if (inserts.length) doc.apply(JSON.stringify(inserts));
    at.forEach(([, , input], i) => {
      const got = JSON.parse(doc.parseInput(sheet, input, `${this.salt}~`)) as { content: unknown; appends: [string, AxisName, string[]][] };
      if (got.appends.length) {
        const appends: Op[] = got.appends.map(([s, axis, ids]) => ({ kind: "insert", sheet: s, axis, after: this.orderAfter(ops, s, axis).at(-1) ?? null, ids }));
        doc.apply(JSON.stringify(appends));
        ops.push(...appends);
      }
      sets.push({ kind: "setCell", sheet, row: cells[i]!.row, col: cells[i]!.col, content: got.content ?? null } as Op);
    });
    return this.edit([...ops, ...sets]);
  }
  setFormat(sheet: string, a1: string, format: Format | null): Edit {
    const { cells, inserts } = this.places(sheet, [this.pos(a1)]);
    return this.edit([...inserts, { kind: "setFormat", sheet, row: cells[0]!.row, col: cells[0]!.col, format } as Op]);
  }
  format(sheet: string, row: string, col: string): Format | null {
    return (this.doc.sheets.get(sheet)?.formats.get(`${row}|${col}`) as Format | undefined) ?? null;
  }
  /** What a formula bar shows for a cell. */
  inputAt(sheet: string, row: string, col: string): string {
    const r = this.wb.sheet(sheet).rows.posOf(row);
    const c = this.wb.sheet(sheet).cols.posOf(col);
    if (r === null || c === null) return "";
    const got = this.s.rows(sheet, r - 1, 1).rows[0]?.cells[c - 1];
    return got ? got.input : "";
  }

  /** `count` rows or columns put before position `pos`. */
  insert(sheet: string, axis: AxisName, pos: number, count = 1): Edit {
    const v = this.wb.sheet(sheet)[axis === "row" ? "rows" : "cols"];
    const after = pos > 1 ? v.idAt(pos - 1) : null;
    return this.edit([{ kind: "insert", sheet, axis, after, ids: Array.from({ length: count }, () => this.fresh(axis)) }]);
  }
  remove(sheet: string, axis: AxisName, pos: number, count = 1): Edit {
    const live = this.wb.sheet(sheet)[axis === "row" ? "rows" : "cols"].liveIds();
    return this.edit([{ kind: "delete", sheet, axis, ids: live.slice(pos - 1, pos - 1 + count) }]);
  }
  /** `count` at `pos` moved so they start at `to`, counted once they're taken out. */
  move(sheet: string, axis: AxisName, pos: number, count: number, to: number): Edit {
    const live = this.wb.sheet(sheet)[axis === "row" ? "rows" : "cols"].liveIds();
    const ids = live.slice(pos - 1, pos - 1 + count);
    const rest = live.filter((id) => !ids.includes(id));
    const at = Math.min(to - 1, rest.length);
    return this.edit([{ kind: "move", sheet, axis, after: at > 0 ? rest[at - 1]! : null, ids }]);
  }
  addSheet(name: string, pack: string = this.s.book.root, kind: "data" | "scratch" = "data"): string {
    const id = `sheet~${++this.made}`;
    this.apply([{ kind: "createSheet", sheet: id, name, pack, sheetKind: kind }]);
    return id;
  }
  /** A type's columns on a data sheet, by field name, from column C on. */
  setLayout(sheet: string, type: string, fields: readonly string[], firstCol = 3): Edit {
    const t = this.schema.types.find((x) => x.name === type)!;
    const { cells, inserts } = this.places(
      sheet,
      fields.map((_, i) => [1, firstCol + i]),
    );
    // "" leaves a column out.
    const layout = fields.flatMap((name, i) => {
      if (name === "") return [];
      const f = t.fields.find((x) => x.name === name);
      if (!f) throw new Error(`${type} has no field ${name}`);
      return [{ col: cells[i]!.col, field: f.id, path: [] }];
    });
    return this.edit([...inserts.filter((o) => o.axis === "col"), { kind: "setLayout", sheet, type, layout } as Op]);
  }
  /** An ID renamed, and every literal ref to it; the formulas that mention it are left alone, and listed. */
  renameId(from: string, to: string): Edit & { formulas: { sheet: string; row: string; col: string }[] } {
    const formulas = this.mentions(from);
    return { ...this.edit([{ kind: "renameId", from, to }]), formulas };
  }
  /** Cells whose formulas name a text, as a string literal. */
  private mentions(text: string): { sheet: string; row: string; col: string }[] {
    const out: { sheet: string; row: string; col: string }[] = [];
    const doc = this.state;
    for (const s of this.s.book.sheets)
      for (const row of this.s.book.rows(s.id))
        for (const col of this.s.book.cols(s.id)) {
          const f = doc.formulaText(s.id, row, col);
          if (f !== null && f.includes(JSON.stringify(text))) out.push({ sheet: s.id, row, col });
        }
    return out;
  }

  // ---- schema edits, each applied as an edited schema's text
  private schemaEdit(edit: (s: Schema) => void): Edit {
    const c = editSchema(this.s, edit);
    this.live?.apply(JSON.stringify(c.ops));
    return { ops: c.ops, inverse: c.inverse };
  }
  addField(type: string, field: { name: string; type: string; [k: string]: unknown }, after?: string): Edit {
    return this.schemaEdit((s) => schemaEdits.addField(s, type, field, after));
  }
  removeField(type: string, name: string): Edit {
    return this.schemaEdit((s) => schemaEdits.removeField(s, type, name));
  }
  /** A definition's ID, or a field's, by name. */
  private schemaId(name: string, field?: string): string {
    const sch = this.schema;
    const all = [...sch.types, ...sch.structs, ...sch.traits, ...sch.unions, ...sch.enums] as { id: string; name: string; fields?: { id: string; name: string }[] }[];
    const d = all.find((x) => x.name === name);
    if (!d) throw new Error(`No ${name}`);
    if (field === undefined) return d.id;
    const f = d.fields?.find((x) => x.name === field);
    if (!f) throw new Error(`${name} has no field ${field}`);
    return f.id;
  }
  /** The schema's renames as ops, as this core's Project made them: each rewrites the cells that name what it renames. */
  renameField(type: string, name: string, to: string): Edit {
    return this.edit([{ kind: "renameField", id: this.schemaId(type, name), name: to }]);
  }
  renameType(name: string, to: string): Edit {
    return this.edit([{ kind: "renameType", id: this.schemaId(name), name: to }]);
  }
  setField(type: string, name: string, props: Record<string, unknown>): Edit {
    return this.schemaEdit((s) => schemaEdits.setField(s, type, name, props));
  }
  renameEnumMember(e: string, from: string, to: string): Edit {
    return this.edit([{ kind: "renameEnumMember", enum: this.schemaId(e), from, to }]);
  }
  addDef(section: "types" | "structs" | "traits" | "unions" | "enums", d: { name: string; fields?: { name: string; type: string; [k: string]: unknown }[]; [k: string]: unknown }, after?: string): Edit {
    return this.schemaEdit((s) => schemaEdits.addDef(s, section, d, after));
  }
  setDef(name: string, props: Record<string, unknown>): Edit {
    return this.schemaEdit((s) => schemaEdits.setDef(s, name, props));
  }
  /** A type's layout on a data sheet, as the document holds it. */
  layout(sheet: string, type: string): { col: string; field: string; path: string[] }[] {
    return (this.doc.sheets.get(sheet)?.layouts.get(type) ?? []) as { col: string; field: string; path: string[] }[];
  }
  /** A definition taken out, as a schema op: what refers to it is left to validation. */
  removeDef(name: string): Edit {
    return this.edit([{ kind: "removeSchema", id: this.schemaId(name) }]);
  }

  /** The values formulas give, from a Rust engine over the document as it is now. */
  get engine() {
    // Changes made through the Sapwood, not here, aren't the engine's: it's made again for them.
    if (!this.live || !this.live.doc().same(this.state)) this.live = new (rust().Engine)(this.state);
    const e = this.live;
    const at = (sheet: string, a1: string) => {
      const [r, c] = this.pos(a1);
      return { row: this.s.book.rows(sheet)[r - 1], col: this.s.book.cols(sheet)[c - 1] };
    };
    const value = (sheet: string, row: string | undefined, col: string | undefined): Scalar => (row && col ? (fromJson(JSON.parse(e.value(sheet, row, col))) as Scalar) : null);
    return {
      get: (sheet: string, a1: string): Scalar => {
        const { row, col } = at(sheet, a1);
        return value(sheet, row, col);
      },
      formula: (sheet: string, a1: string): string | null => {
        const { row, col } = at(sheet, a1);
        return row && col ? this.state.formulaText(sheet, row, col) : null;
      },
      cellById: (sheet: string, row: string, col: string) => ({ value: value(sheet, row, col) }),
      /** A sheet's cells as the engine has them: `[row, col, value, how, time]`. */
      dump: (sheet: string): unknown => JSON.parse(e.cells(sheet)),
      /** Formulas worked out since it was made. */
      get evaluations() {
        return e.evaluations;
      },
      /** Cells written or worked out since last asked, `sheet|row|col`; null for too many. */
      takeChanged: (): string[] | null => e.takeChanged(),
      /** Every sheet's values as saved, for fromDoc. */
      savedValues: (): string => JSON.stringify(this.s.book.sheets.map((x) => [x.id, JSON.parse(e.saved(x.id))])),
    };
  }
}
