// One sheet of a project as the grid shows it (DESIGN §6, §9.2), apart from any grid
// component: what each cell shows and holds, what each row is, the column names for a row's
// type (the sticky header), the validation issues by cell, and edits by position.
//
// The grid shows some empty rows and columns past the sheet's end. Typing into one makes the
// rows or columns up to it first, in the same change.

import {
  ApiError, canSplit, canSpread, classify, columnSpecs, defaultSpecs, fieldColumns, fullLayout, listText, numberToCol, OpError, Sapwood, sheetLayout, validate,
  type CellEdit, type ColId, type FieldColumns, type FieldDef, type Format, type Issue, type Op, type Project, type Rect, type RowClass, type RowId, type RowIssue, type SheetEdit, type SheetId,
} from "@thek42/sapwood-core";
import { inPanel, summary, type CellField } from "./panel.ts";
import { LocalRows, type SheetRows } from "./view.ts";
import { refTarget, type RefTarget } from "./suggest.ts";

/** Empty rows and columns shown past the sheet's end. */
export const SPARE_ROWS = 100;
export const SPARE_COLS = 6;

export interface CellView {
  /** As shown. */
  text: string;
  /** As typed: what the formula bar shows. */
  input: string;
  formula: boolean;
  number: boolean;
  error: boolean;
  format: Format | null;
  issue: Issue | null;
  /** A struct, union, list of them or json value: shown as its summary, edited in the panel. */
  panel?: boolean;
  /** Part of a formula's spilled array: shown, but holding nothing typed. */
  spilled?: boolean;
  /** Why a formula's error is one ("D4 is in the way of its result"), when it says. */
  why?: string;
  /** The blank ID cell of an `ids: auto` type's row (§5.2): shown as "auto", and not typed in. */
  auto?: boolean;
}

export type { CellEdit, Rect } from "@thek42/sapwood-core";
export { listText, seriesIn } from "@thek42/sapwood-core";

export type Axis = "row" | "col";

const EMPTY: CellView = { text: "", input: "", formula: false, number: false, error: false, format: null, issue: null };

/** Where a grid reads its rows from, when not from the whole project (DESIGN §12.4 step 5). */
export interface GridFrom {
  rows: SheetRows;
  /** The sheet's [errors, warnings]; null while a long validation is under way. */
  counts: readonly [number, number] | null;
  /** The whole project, when it's held here: edits, and what reads across rows. */
  whole: Project | null;
}

/** A shown issue, as a row read gives it. */
const issueOf = (i: RowIssue): Issue => ({ level: i.level, code: i.code, message: i.message });

export class SheetGrid {
  /** The whole project, or (a server source) the project without its rows: schema, packs, sheets, layouts. */
  readonly project: Project;
  readonly sheet: SheetId;
  /** The whole project, when it's held here; null when rows are read through the server. */
  readonly whole: Project | null;
  private readonly data: SheetRows;
  private readonly given: readonly [number, number] | null | undefined;
  private colIds: readonly ColId[];
  private specs = new Map<string, Map<ColId, string>>();
  private classes = new Map<number, RowClass>();

  constructor(project: Project, sheet: SheetId, from?: GridFrom) {
    this.project = project;
    this.sheet = sheet;
    this.whole = from ? from.whole : project;
    this.data = from?.rows ?? new LocalRows(project, sheet);
    this.given = from?.counts;
    this.colIds = project.wb.sheet(sheet).cols.liveIds();
  }

  /** The rows, from the whole project: for edits, which need it. */
  private get rowIds(): readonly RowId[] {
    return this.editable().wb.sheet(this.sheet).rows.liveIds();
  }

  /** The whole project, to edit; refused when rows are read through the server. */
  private editable(): Project {
    if (!this.whole) throw new OpError("This project is read through the server: it can't be edited here yet");
    return this.whole;
  }

  /** How many issues on this sheet; null while a long validation is under way. */
  get counts(): readonly [number, number] | null {
    if (this.given !== undefined) return this.given;
    const v = validate(this.project);
    let e = 0;
    let w = 0;
    for (const i of v.issues) if (i.at?.sheet === this.sheet) i.level === "error" ? e++ : w++;
    return [e, w];
  }
  get errors(): number {
    return this.counts?.[0] ?? 0;
  }
  get warnings(): number {
    return this.counts?.[1] ?? 0;
  }

  /** A row's issues, the worst per cell; a row's own issue shows on column A. */
  private rowIssues(row: number): Map<number, Issue> {
    const out = new Map<number, Issue>();
    for (const i of this.data.row(row)?.issues ?? []) {
      const col = i.col ?? 0;
      const had = out.get(col);
      if (!had || (had.level === "warning" && i.level === "error")) out.set(col, issueOf(i));
    }
    return out;
  }

  /** A cell's issues, all of them (the value panel lists them). */
  cellIssues(row: number, col: number): Issue[] {
    return (this.data.row(row)?.issues ?? []).filter((i) => i.col === col).map(issueOf);
  }

  /**
   * Each cell that shows an issue, the worst one, among the rows read so far; a row's own
   * issue shows on column A. The key names the cell by ID, so it holds as rows move.
   */
  issueCells(): { row: number; col: number; key: string; issue: Issue }[] {
    const out: { row: number; col: number; key: string; issue: Issue }[] = [];
    for (const [row, r] of this.data.loaded()) {
      if (!r.issues?.length) continue;
      for (const [col, issue] of this.rowIssues(row)) out.push({ row, col, key: `${r.id}|${this.colIds[col] ?? col}`, issue });
    }
    return out;
  }

  /** The rows read so far, by ID: to tell an error that's new from one scrolled into view. */
  loadedRows(): Set<RowId> {
    const out = new Set<RowId>();
    for (const [, r] of this.data.loaded()) out.add(r.id);
    return out;
  }

  /** The worst issue anywhere on a row, for its row number. */
  rowLevel(row: number): "error" | "warning" | null {
    let worst: "error" | "warning" | null = null;
    for (const i of this.data.row(row)?.issues ?? []) if (i.level === "error") return "error";
    else worst = "warning";
    return worst;
  }

  get name(): string {
    return this.project.wb.sheet(this.sheet).name;
  }

  /** An arm's sheet (§15.6) has bound rows, as a data sheet does. */
  get kind(): "data" | "scratch" {
    return this.project.wb.sheet(this.sheet).kind === "scratch" ? "scratch" : "data";
  }

  /** Rows and columns the sheet has. */
  get liveRows(): number {
    return this.data.total;
  }
  get liveCols(): number {
    return this.colIds.length;
  }

  /** Rows and columns to show: the sheet's, then empty ones; at least as many columns as the widest type needs. */
  get rows(): number {
    return this.data.total + SPARE_ROWS;
  }
  get cols(): number {
    let widest = 0;
    if (this.kind === "data") for (const t of this.project.schema.types.values()) if (!t.def.singleton) widest = Math.max(widest, 2 + t.fields.length);
    return Math.max(this.colIds.length + SPARE_COLS, widest + 1, 8);
  }

  /** Whether a row is still on its way from the server. */
  pending(row: number): boolean {
    return row < this.data.total && this.data.row(row) === null;
  }

  cell(row: number, col: number): CellView {
    const r = this.data.row(row);
    if (!r || col >= this.colIds.length) return EMPTY;
    const c = r.cells[col];
    const issue = r.issues?.length ? (this.rowIssues(row).get(col) ?? null) : null;
    if (col === 1 && (!c || c.input === "") && this.isAutoRow(row)) return { ...EMPTY, text: "auto", issue, auto: true };
    if (!c) return issue ? { ...EMPTY, issue } : EMPTY;
    const view: CellView = { text: c.text, input: c.input, formula: !!c.formula, number: !!c.number, error: !!c.error, format: c.format ?? null, issue };
    if (c.spilled) view.spilled = true;
    if (c.why) view.why = c.why;
    const f = this.fieldAt(row, col);
    if (f && inPanel(f.type)) {
      view.panel = true;
      // JSON that reads shows as its summary; anything else as it is, so the problem shows.
      if (!c.formula) {
        try {
          view.text = summary(this.project.schema, f.type, JSON.parse(c.input));
        } catch {
          // not JSON: shown as typed
        }
      }
    }
    return view;
  }

  /** The spill a cell is part of (its formula's or a spilled cell), as grid indexes; null if none. */
  spillAt(row: number, col: number): { x: number; y: number; width: number; height: number } | null {
    const c = this.data.row(row)?.cells[col];
    return c ? (c.spill ?? null) : null;
  }

  /**
   * The field a cell holds whole: on an entity row, a column holding a whole field; on a
   * singleton's field row, column B. Null for anything else (split columns among them).
   */
  /**
   * The field a column holds for rows of `type`, whole or in part, with how it sits in the
   * sheet's columns and what it may become (DESIGN §6.3, §6.4); null for anything else.
   */
  fieldColumnsAt(type: string | null, col: number): { type: string; field: string; form: FieldColumns; split: boolean; spread: boolean; longest: number } | null {
    if (this.kind !== "data" || type === null || col < 2 || !this.whole) return null;
    const t = this.project.schema.types.get(type);
    if (!t || t.def.singleton) return null;
    const spec = this.columnName(type, col);
    if (spec.includes("@")) return null; // a translation (§15.5): text, not a field's columns
    const name = /^[A-Za-z_]\w*/.exec(spec)?.[0];
    const def = name === undefined ? undefined : t.fieldByName.get(name)?.def;
    if (!def) return null;
    let longest = 0;
    for (const e of this.project.project().entities)
      if (e.type === type && e.at.sheet === this.sheet) {
        const v = e.fields.get(def.name)?.value;
        if (Array.isArray(v)) longest = Math.max(longest, v.length);
      }
    const form = fieldColumns(sheetLayout(this.project.schema, this.project.doc.sheets.get(this.sheet)!, type), def.id);
    return { type, field: def.name, form, split: canSplit(this.project.schema, def), spread: canSpread(def), longest };
  }

  /** Change how a field sits in the columns, moving every row's value (Sapwood.setColumns). */
  setColumns(type: string, field: string, to: FieldColumns): { ops: Op[] } {
    this.editable();
    const s = this.project.wb.sheet(this.sheet);
    try {
      return new Sapwood(this.project).setColumns(s.name, type, field, to, { pack: this.project.wb.packName(s.pack) });
    } catch (e) {
      if (e instanceof ApiError) throw new OpError(e.message); // the session says why
      throw e;
    }
  }

  /** The row is marked "don't suggest moving" (DESIGN §7.4). */
  keptHere(row: number): boolean {
    return this.data.row(row)?.keepHere === true;
  }

  /** The row is the main row of an entity with no plain row (§15.3): its mark, "new in ≥1.4", and what it means. */
  newIn(row: number): { mark: string; tip: string } | null {
    const r = this.data.row(row);
    if (!r?.newIn) return null;
    const where = r.newIn.map((c) => c.replace(/>=/g, "≥")).join(" or ");
    const id = this.cell(row, 1).text;
    const base = id.slice(0, id.indexOf("@"));
    return {
      mark: `new in ${where}`,
      tip: `${base} is an entity of its own that exists only for ${where}. To override another entity there instead, use its ID before the @.`,
    };
  }

  /** Mark entities "don't suggest moving", or clear the mark. */
  keepHere(ids: readonly string[], on: boolean): { ops: Op[] } {
    this.editable();
    const s = new Sapwood(this.project);
    try {
      return { ops: ids.flatMap((id) => s.set(id, { $keepHere: on }).ops) };
    } catch (e) {
      if (e instanceof ApiError) throw new OpError(e.message);
      throw e;
    }
  }

  /** A column's stable ID, or undefined past the sheet's last column. */
  colId(col: number): ColId | undefined {
    return this.colIds[col];
  }

  /** A row's stable ID; undefined past the sheet's end, or while it's on its way. */
  rowId(row: number): RowId | undefined {
    return this.data.row(row)?.id;
  }

  /** Whether a row is an entity of an `ids: auto` type, whose ID is hidden (§5.2). */
  isAutoRow(row: number): boolean {
    if (this.kind !== "data") return false;
    const k = this.rowClass(row);
    return k.kind === "entity" && this.project.schema.types.get(k.type)?.def.ids === "auto";
  }

  fieldAt(row: number, col: number): CellField | null {
    if (this.kind !== "data") return null;
    const k = this.rowClass(row);
    const schema = this.project.schema;
    if (k.kind === "entity" && col >= 2) {
      const def = schema.types.get(k.type)?.fieldByName.get(this.columnName(k.type, col))?.def;
      return def ? { def, type: def.type, label: def.name } : null;
    }
    if (k.kind === "field" && col === 1) {
      const type = k.type ?? this.blockType(row);
      let def: FieldDef | undefined = type === null ? undefined : schema.types.get(type)?.fieldByName.get(k.path[0]!)?.def;
      for (const name of k.path.slice(1)) def = def?.type.kind === "struct" ? schema.structs.get(def.type.name)?.fields.find((x) => x.name === name) : undefined;
      return def ? { def, type: def.type, label: k.path.join(".") } : null;
    }
    return null;
  }

  /**
   * What a cell accepts if IDs are typed in it: a ref or list-of-refs field held whole, one
   * element of a list spread over columns (`projectiles[0]`), or a ref in a struct's split
   * columns (`price.currency`). Null for anything else.
   */
  refAt(row: number, col: number): RefTarget | null {
    if (this.kind !== "data") return null;
    const from = this.project.wb.sheet(this.sheet).pack;
    const whole = this.fieldAt(row, col);
    if (whole) return refTarget(whole.def, whole.type, from);
    const k = this.rowClass(row);
    if (k.kind !== "entity" || col < 2) return null;
    const m = /^([A-Za-z_]\w*)((?:\.[A-Za-z_]\w*)*)(?:\[(\d+)\])?$/.exec(this.columnName(k.type, col));
    if (!m) return null;
    let def: FieldDef | undefined = this.project.schema.types.get(k.type)?.fieldByName.get(m[1]!)?.def;
    for (const sub of (m[2] ?? "").split(".").filter(Boolean))
      def = def?.type.kind === "struct" ? this.project.schema.structs.get(def.type.name)?.fields.find((f) => f.name === sub) : undefined;
    if (!def) return null;
    const type = m[3] !== undefined && def.type.kind === "list" ? def.type.of : def.type;
    return refTarget(def, type, from);
  }

  /** The singleton a `.field` row belongs to: the nearest header above it, as long as no entity row comes between. */
  private blockType(row: number): string | null {
    for (let r = row - 1; r >= 0; r--) {
      const k = this.rowClass(r);
      if (k.kind === "header") return k.type;
      if (k.kind === "entity") return null;
    }
    return null;
  }

  /** What column A makes the row (§6.2). */
  rowClass(row: number): RowClass {
    const r = this.data.row(row);
    if (!r || this.kind !== "data") return { kind: "scratch" };
    let k = this.classes.get(row);
    if (!k) {
      const c = r.cells[0];
      const a = c ? c.input : "";
      k = a.startsWith("=") ? { kind: "error", message: "Column A can't be a formula" } : classify(this.project.schema, a);
      this.classes.set(row, k);
    }
    return k;
  }

  /** The entity or singleton type a row belongs to, or null. */
  rowType(row: number): string | null {
    const k = this.rowClass(row);
    return k.kind === "entity" || k.kind === "header" ? k.type : k.kind === "field" ? k.type : null;
  }

  /** The column's name for rows of `type` (the sticky header): `type`, `id`, then its fields. */
  columnName(type: string | null, col: number): string {
    if (this.kind !== "data") return "";
    if (col === 0) return "type";
    const t = type === null ? undefined : this.project.schema.types.get(type);
    if (t?.def.singleton) return col === 1 ? "value" : "";
    if (col === 1) return "id";
    if (!t) return "";
    const c = this.colIds[col];
    if (c !== undefined) return this.specsFor(type!).get(c) ?? "";
    // A column the sheet doesn't have yet: the default layout's, by position.
    if (this.project.doc.sheets.get(this.sheet)!.layouts.has(type!)) return "";
    return defaultSpecs(t)[col - 2] ?? "";
  }

  /**
   * What typing `input` in a cell writes. In a cell holding a whole list of plain values or
   * IDs, a plain list is written as the JSON the cell holds, as the CLI reads it:
   * `HeavyBolt` is `["HeavyBolt"]`, `a, b` is `["a","b"]`, `1, 2` is `[1,2]`. Anything else
   * is written as typed.
   */
  typed(row: number, col: number, input: string): string {
    const k = this.kind === "data" && col >= 2 ? this.rowClass(row) : null;
    if (k?.kind !== "entity") return input;
    const spec = this.columnName(k.type, col);
    const field = this.project.schema.types.get(k.type)?.fieldByName.get(spec)?.def;
    return field ? listText(field.type, input) : input;
  }

  private specsFor(type: string): Map<ColId, string> {
    let m = this.specs.get(type);
    if (!m) {
      const t = this.project.schema.types.get(type)!;
      // Translations too (§15.5), as `name@fr`.
      m = columnSpecs(this.project.schema, t, fullLayout(this.project.schema, this.project.doc.sheets.get(this.sheet)!, type));
      this.specs.set(type, m);
    }
    return m;
  }

  /** The A1 address of a cell, as the grid counts it. */
  address(row: number, col: number): string {
    return `${numberToCol(col + 1)}${row + 1}`;
  }

  /**
   * A grid edit, on the whole project, as the server runs a `sheet` patch: core's editor, then
   * what a change brings along (a translation's basis, an override's, a type's columns, an
   * entity's override rows commented out with it). The ops, for the task.
   */
  private run(edit: SheetEdit): { ops: Op[] } {
    const p = this.editable();
    const s = p.wb.sheet(this.sheet);
    try {
      return { ops: new Sapwood(p).editSheet(s.name, edit, { pack: p.wb.packName(s.pack) }).ops };
    } catch (e) {
      if (e instanceof ApiError) throw new OpError(e.message); // the session says why
      throw e;
    }
  }

  /** Type these inputs, applying them to the project: the rows and columns they need first, then the cells, all or nothing. The ops, for the task. */
  edit(cells: readonly CellEdit[]): { ops: Op[] } {
    return this.run({ kind: "cells", cells: [...cells] });
  }

  /** On a data sheet, columns A and B are the type and ID: they stay first (§6.2). */
  private fixedCols(): number {
    return this.kind === "data" ? Math.min(2, this.colIds.length) : 0;
  }

  /** Whether rows or columns at [from, from+count) may be deleted or moved. */
  canChange(axis: Axis, from: number, count: number): boolean {
    const len = axis === "row" ? this.data.total : this.colIds.length;
    if (count < 1 || from < 0 || from >= len) return false;
    return axis === "row" || from >= this.fixedCols();
  }

  /** Insert `count` rows or columns before `at` (0-based; at the end is fine). Not before A or B on a data sheet. */
  insert(axis: Axis, at: number, count: number): { ops: Op[] } {
    return this.run({ kind: "insert", axis, at, count });
  }

  /** Delete rows or columns. Formulas that pointed into them show #REF!. */
  remove(axis: Axis, from: number, count: number): { ops: Op[] } {
    return this.run({ kind: "remove", axis, from, count });
  }

  /** Move `count` rows or columns at `from` so the first ends up at `to` (0-based), as Glide reports a drag. */
  move(axis: Axis, from: number, count: number, to: number): { ops: Op[] } {
    return this.run({ kind: "move", axis, from, count, to });
  }

  /**
   * What a drag of these rows or columns moves: the ones the sheet has, less A and B on a
   * data sheet, in order. Empty if nothing can go.
   */
  movable(axis: Axis, indices: Iterable<number>): number[] {
    const len = axis === "row" ? this.data.total : this.colIds.length;
    const from = axis === "col" ? this.fixedCols() : 0;
    return [...new Set(indices)].filter((i) => i >= from && i < len).sort((a, b) => a - b);
  }

  /**
   * Where a dragged set may land: a boundary between `min` and `max` (before that index).
   * Past the sheet's last row or column is fine, out among the blank ones the grid shows.
   */
  landing(axis: Axis): { min: number; max: number } {
    return { min: axis === "col" ? this.fixedCols() : 0, max: axis === "row" ? this.rows : this.cols };
  }

  /** Where the first of these ends up when moved to land just before `before`; null when they can't land there. */
  movedTo(axis: Axis, indices: Iterable<number>, before: number): number | null {
    const set = this.movable(axis, indices);
    const { min, max } = this.landing(axis);
    if (set.length === 0 || before < min || before > max) return null;
    return before - set.filter((i) => i < before).length;
  }

  /**
   * Move these rows or columns (0-based; any, not only side by side) so they land together
   * just before `before`, as the sheet is now (a drag's landing line). Landing past the
   * sheet's end, the blank rows or columns up to there are made first, in the same change.
   * Where the first of them ends up, or null when nothing moves.
   */
  moveTo(axis: Axis, indices: Iterable<number>, before: number): { ops: Op[]; at: number | null } {
    const list = [...indices];
    const at = this.movedTo(axis, list, before);
    if (at === null) return { ops: [], at: null };
    const res = this.run({ kind: "moveTo", axis, indices: list, before });
    return { ...res, at: res.ops.length ? at : null };
  }

  /** Fill `to` from `from` (the fill handle, Ctrl+D, Ctrl+R): series carry on, the rest repeats (SheetEditor.fill). */
  fill(from: Rect, to: Rect): { ops: Op[] } {
    return this.run({ kind: "fill", from, to });
  }

  /** Set (or, with null, clear) format keys over a range; only cells the sheet has. */
  format(range: Rect, change: Format | null): { ops: Op[] } {
    return this.run({ kind: "format", range, change });
  }
}

/** A steady color per type, for the type gutter and the header tint. */
export function typeColor(type: string): string {
  let h = 0;
  for (const ch of type) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return `hsl(${h % 360} 55% 50%)`;
}

