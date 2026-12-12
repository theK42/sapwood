// The grid's edits (DESIGN §6, §12.4 step 5), by position on a sheet: typing, pasting and
// clearing cells, filling, formats, and inserting, deleting and moving rows and columns. The
// web app makes them as a `sheet` patch, run by this code: in the browser, on a project held
// there (a small one), or by the server (a large one, read through it). Either way the same
// edit does the same.
//
// Typing into a row or column past the sheet's end makes the rows or columns up to it first,
// in the same change.

import { OpError, type Axis, type Format } from "../ops/doc.ts";
import { numberToCol } from "../formula/parse.ts";
import { moveFormula } from "../formula/bind.ts";
import type { ColId, RowId, SheetId } from "../formula/model.ts";
import { columnSpecs, defaultSpecs, fullLayout, sheetLayout, type FieldColumns } from "../project/layout.ts";
import { BASIS } from "../project/translations.ts";
import type { Edit, Project } from "../project/project.ts";
import { classify, type RowClass } from "../project/rows.ts";
import type { FieldType } from "../schema/model.ts";

/** The most rows (columns) a typed formula's spill adds to the sheet; past that it shows #SPILL!. */
const MAX_SPILL_ROWS = 10_000;
const MAX_SPILL_COLS = 200;
/** How far past the sheet's end a move may land (the grid shows some blank rows and columns there). */
const MAX_LANDING_PAST = { row: 10_000, col: 200 };

export interface CellEdit {
  /** 0-based row and column, as the grid counts. */
  row: number;
  col: number;
  input: string;
  /** A format to set too (null clears it); left alone when absent. */
  format?: Format | null;
}

/** A block of cells, 0-based, as the grid counts. */
export interface Rect {
  row: number;
  col: number;
  rows: number;
  cols: number;
}

/** One of the grid's edits, by 0-based position on the sheet as it is when it's applied. */
export type SheetEdit =
  /** Type these inputs (pasting, clearing): the rows and columns they need first, then the cells. */
  | { kind: "cells"; cells: CellEdit[] }
  /** Type into one cell by its row's and column's IDs, wherever it is now (history's restore); refused if either is gone. */
  | { kind: "cell"; row: RowId; col: ColId; input: string }
  /** Insert rows or columns before `at` (at the end is fine). */
  | { kind: "insert"; axis: Axis; at: number; count: number }
  | { kind: "remove"; axis: Axis; from: number; count: number }
  /** Move `count` at `from` so the first ends up at `to`, as a drag of a block reports it. */
  | { kind: "move"; axis: Axis; from: number; count: number; to: number }
  /** Move these (any, not only side by side) so they land together just before `before`. */
  | { kind: "moveTo"; axis: Axis; indices: number[]; before: number }
  /** Fill `to` from `from`, as the fill handle does. */
  | { kind: "fill"; from: Rect; to: Rect }
  /** Set (or, with null, clear) format keys over a range; a key set to false or "" is cleared. */
  | { kind: "format"; range: Rect; change: Format | null }
  /** How a field sits in the columns (Sapwood.setColumns). */
  | { kind: "columns"; type: string; field: string; to: FieldColumns }
  /** Add a translation or override column for a type's field: `displayName@fr`, `price@ios` (Sapwood.addVariantColumn). */
  | { kind: "addColumn"; type: string; spec: string };

/** A sheet of a whole project, edited by position. Each edit is applied all or nothing; it gives the edits it applied. */
export class SheetEditor {
  readonly project: Project;
  readonly sheet: SheetId;
  private readonly specs = new Map<string, Map<ColId, string>>();

  constructor(project: Project, sheet: SheetId) {
    this.project = project;
    this.sheet = sheet;
  }

  private get rowIds(): readonly RowId[] {
    return this.project.wb.sheet(this.sheet).rows.liveIds();
  }
  private get colIds(): readonly ColId[] {
    return this.project.wb.sheet(this.sheet).cols.liveIds();
  }
  /** An arm's sheet (§15.6) has bound rows, as a data sheet does. */
  private get kind(): "data" | "scratch" {
    return this.project.doc.sheets.get(this.sheet)!.kind === "scratch" ? "scratch" : "data";
  }
  private len(axis: Axis): number {
    const s = this.project.wb.sheet(this.sheet);
    return axis === "row" ? s.rows.length : s.cols.length;
  }

  /** Apply one edit (all but `columns`, which is Sapwood's). */
  apply(e: Exclude<SheetEdit, { kind: "columns" | "addColumn" }>): Edit[] {
    switch (e.kind) {
      case "cells":
        return this.edit(e.cells);
      case "cell": {
        const s = this.project.wb.sheet(this.sheet);
        const r = s.rows.posOf(e.row);
        const c = s.cols.posOf(e.col);
        if (r === null || c === null) throw new OpError("The cell isn't there now: its row or column was deleted");
        return this.edit([{ row: r - 1, col: c - 1, input: e.input }]);
      }
      case "insert":
        return this.insert(e.axis, e.at, e.count);
      case "remove":
        return this.remove(e.axis, e.from, e.count);
      case "move":
        return this.move(e.axis, e.from, e.count, e.to);
      case "moveTo":
        return this.moveTo(e.axis, e.indices, e.before);
      case "fill":
        return this.fill(e.from, e.to);
      case "format":
        return this.format(e.range, e.change);
    }
  }

  /** The A1 address of a cell, as the grid counts it. */
  address(row: number, col: number): string {
    return `${numberToCol(col + 1)}${row + 1}`;
  }

  /** As typed, and its format, at a position; nothing past the sheet's end. */
  private at(row: number, col: number): { input: string; format: Format | null } {
    const r = this.rowIds[row];
    const c = this.colIds[col];
    if (r === undefined || c === undefined) return { input: "", format: null };
    return { input: this.project.inputAt(this.sheet, r, c), format: this.project.format(this.sheet, r, c) };
  }

  /** What column A makes the row (§6.2). */
  rowClass(row: number): RowClass {
    if (this.kind !== "data" || row >= this.rowIds.length) return { kind: "scratch" };
    const a = this.at(row, 0).input;
    return a.startsWith("=") ? { kind: "error", message: "Column A can't be a formula" } : classify(this.project.schema, a);
  }

  /** The column's name for rows of `type`: `type`, `id`, then its fields. */
  columnName(type: string | null, col: number): string {
    if (this.kind !== "data") return "";
    if (col === 0) return "type";
    const t = type === null ? undefined : this.project.schema.types.get(type);
    if (t?.def.singleton) return col === 1 ? "value" : "";
    if (col === 1) return "id";
    if (!t) return "";
    const c = this.colIds[col];
    if (c !== undefined) {
      let m = this.specs.get(type!);
      if (!m) this.specs.set(type!, (m = columnSpecs(this.project.schema, t, fullLayout(this.project.schema, this.project.doc.sheets.get(this.sheet)!, type!))));
      return m.get(c) ?? "";
    }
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
    const field = this.project.schema.types.get(k.type)?.fieldByName.get(this.columnName(k.type, col))?.def;
    return field ? listText(field.type, input) : input;
  }

  /** Type these inputs: the rows and columns they need first, then the cells, all or nothing. */
  edit(cells: readonly CellEdit[]): Edit[] {
    if (cells.length === 0) return [];
    const p = this.project;
    for (const c of cells) if (!(c.row >= 0 && c.col >= 0 && Number.isInteger(c.row) && Number.isInteger(c.col))) throw new OpError(`No cell at row ${c.row}, column ${c.col}`);
    return this.all(
      () => {
        const edits: Edit[] = [];
        const rows = this.rowIds.length;
        const cols = this.colIds.length;
        const maxRow = Math.max(...cells.map((c) => c.row));
        const maxCol = Math.max(...cells.map((c) => c.col));
        if (maxRow >= rows) edits.push(p.insert(this.sheet, "row", rows + 1, maxRow + 1 - rows));
        if (maxCol >= cols) edits.push(p.insert(this.sheet, "col", cols + 1, maxCol + 1 - cols));
        return edits;
      },
      (edits) => {
        for (const c of cells) {
          const a1 = this.address(c.row, c.col);
          edits.push(p.set(this.sheet, a1, this.typed(c.row, c.col, c.input)));
          if (c.format !== undefined) edits.push(p.setFormat(this.sheet, a1, c.format));
        }
        // A formula typed whose array needs more rows or columns than the sheet has: add them, so it spills.
        const s = p.wb.sheet(this.sheet);
        let rows = 0;
        let cols = 0;
        for (const c of cells) {
          const need = p.engine.spillNeeds(this.sheet, s.rows.idAt(c.row + 1), s.cols.idAt(c.col + 1));
          if (need) (rows = Math.max(rows, need.rows)), (cols = Math.max(cols, need.cols));
        }
        if (rows > 0 && rows <= MAX_SPILL_ROWS) edits.push(p.insert(this.sheet, "row", s.rows.length + 1, rows));
        if (cols > 0 && cols <= MAX_SPILL_COLS) edits.push(p.insert(this.sheet, "col", s.cols.length + 1, cols));
      },
    );
  }

  /** On a data sheet, columns A and B are the type and ID: they stay first (§6.2). */
  fixedCols(): number {
    return this.kind === "data" ? Math.min(2, this.colIds.length) : 0;
  }

  /** Whether rows or columns at [from, from+count) may be deleted or moved. */
  canChange(axis: Axis, from: number, count: number): boolean {
    if (count < 1 || from < 0 || from >= this.len(axis)) return false;
    return axis === "row" || from >= this.fixedCols();
  }

  /** Insert `count` rows or columns before `at` (0-based; at the end is fine). Not before A or B on a data sheet. */
  insert(axis: Axis, at: number, count: number): Edit[] {
    const len = this.len(axis);
    if (count < 1 || at < 0 || at > len || (axis === "col" && at < this.fixedCols())) return [];
    return this.all(() => [...this.pins(axis, at < len), this.project.insert(this.sheet, axis, at + 1, count)]);
  }

  /** Delete rows or columns. Formulas that pointed into them show #REF!. */
  remove(axis: Axis, from: number, count: number): Edit[] {
    if (!this.canChange(axis, from, count)) return [];
    const n = Math.min(count, this.len(axis) - from);
    return this.all(() => [...this.pins(axis, true), this.project.remove(this.sheet, axis, from + 1, n)]);
  }

  /** Move `count` rows or columns at `from` so the first ends up at `to` (0-based), as Glide reports a drag. */
  move(axis: Axis, from: number, count: number, to: number): Edit[] {
    const len = this.len(axis);
    if (!this.canChange(axis, from, count) || to < 0 || to >= len || (axis === "col" && to < this.fixedCols()) || to === from) return [];
    const n = Math.min(count, len - from);
    // Where they end up is where they go once taken out: Project.move counts the same way, 1-based.
    return this.all(() => [...this.pins(axis, true), this.project.move(this.sheet, axis, from + 1, n, to + 1)]);
  }

  /** What a drag of these moves: the ones the sheet has, less A and B on a data sheet, in order. */
  movable(axis: Axis, indices: Iterable<number>): number[] {
    const from = axis === "col" ? this.fixedCols() : 0;
    const len = this.len(axis);
    return [...new Set(indices)].filter((i) => i >= from && i < len).sort((a, b) => a - b);
  }

  /**
   * Move these rows or columns (0-based; any, not only side by side) so they land together
   * just before `before`, as the sheet is now. Landing past the sheet's end, the blank rows
   * or columns up to there are made first, in the same change.
   */
  moveTo(axis: Axis, indices: Iterable<number>, before: number): Edit[] {
    const set = this.movable(axis, indices);
    const len = this.len(axis);
    const min = axis === "col" ? this.fixedCols() : 0;
    if (set.length === 0 || before < min || before > len + MAX_LANDING_PAST[axis]) return [];
    // The fields are pinned to their columns first; if nothing then moves, that's undone.
    return this.all(() => {
      const pins = this.pins(axis, true);
      const room = before > len ? [this.project.insert(this.sheet, axis, len + 1, before - len)] : [];
      const e = this.project.moveSet(this.sheet, axis, set.map((i) => i + 1), before + 1);
      if (e.ops.length) return [...pins, ...room, e];
      for (const x of [...pins, ...room].reverse()) this.project.apply(x.inverse);
      return [];
    });
  }

  /** Before columns change on a data sheet, each type's fields are fixed to their columns. */
  private pins(axis: Axis, shifts: boolean): Edit[] {
    if (axis !== "col" || !shifts || this.kind !== "data") return [];
    const e = this.project.pinColumns(this.sheet);
    return e.ops.length ? [e] : [];
  }

  /**
   * Fill `to` from `from` (the fill handle, Ctrl+D, Ctrl+R), as Excel and Sheets do. Along
   * the fill, each line of the source (a column when filling down or up, a row when filling
   * across) carries on as a series when it is two or more numbers with a steady step (1, 2
   * gives 3, 4…), or text ending in such numbers ("Wave 1", "Wave 2" gives "Wave 3"). Anything
   * else repeats, formulas moving with each copy. A single cell is never taken for a series.
   * Formats repeat.
   */
  fill(from: Rect, to: Rect): Edit[] {
    if (from.rows < 1 || from.cols < 1) return [];
    const down = to.col === from.col && to.cols === from.cols && (to.row < from.row || to.row + to.rows > from.row + from.rows);
    const across = to.row === from.row && to.rows === from.rows && (to.col < from.col || to.col + to.cols > from.col + from.cols);
    // Each line along the fill: its series, if it is one.
    const series = new Map<number, Series | null>();
    const seriesOf = (line: number): Series | null => {
      if (!down && !across) return null;
      if (!series.has(line)) {
        const n = down ? from.rows : from.cols;
        const inputs = Array.from({ length: n }, (_, i) => (down ? this.at(from.row + i, line) : this.at(line, from.col + i)).input);
        series.set(line, seriesIn(inputs));
      }
      return series.get(line)!;
    };
    const cells: CellEdit[] = [];
    for (let r = to.row; r < to.row + to.rows; r++)
      for (let c = to.col; c < to.col + to.cols; c++) {
        if (r >= from.row && r < from.row + from.rows && c >= from.col && c < from.col + from.cols) continue;
        const sr = from.row + mod(r - from.row, from.rows);
        const sc = from.col + mod(c - from.col, from.cols);
        const src = this.at(sr, sc);
        const s = seriesOf(down ? c : r);
        const input = s ? s.at(down ? r - from.row : c - from.col) : moveFormula(src.input, r - sr, c - sc);
        cells.push({ row: r, col: c, input, format: src.format });
      }
    return this.edit(cells);
  }

  /** Set (or, with null, clear) format keys over a range; only cells the sheet has. */
  format(range: Rect, change: Format | null): Edit[] {
    return this.all(() => {
      const edits: Edit[] = [];
      const rowIds = this.rowIds;
      const colIds = this.colIds;
      for (let r = Math.max(0, range.row); r < Math.min(range.row + range.rows, rowIds.length); r++)
        for (let c = Math.max(0, range.col); c < Math.min(range.col + range.cols, colIds.length); c++) {
          const had = this.project.format(this.sheet, rowIds[r]!, colIds[c]!);
          // A translation's basis (§15.4) is kept with its format but isn't one: clearing formats leaves it.
          let next: Format | null = had?.[BASIS] === undefined ? null : { [BASIS]: had[BASIS] };
          if (change !== null) {
            next = { ...had };
            for (const [k, v] of Object.entries(change)) if (k === BASIS) continue;
            else if (v === false || v === "") delete next[k];
            else next[k] = v;
            if (Object.keys(next).length === 0) next = null;
          }
          if (JSON.stringify(next) !== JSON.stringify(had)) edits.push(this.project.setFormat(this.sheet, this.address(r, c), next));
        }
      return edits;
    });
  }

  /** Edits made one after another, as one: if one fails, those before it are taken back. */
  private all(first: () => Edit[], rest: (edits: Edit[]) => void = () => {}): Edit[] {
    const edits: Edit[] = [];
    try {
      edits.push(...first());
      rest(edits);
    } catch (e) {
      for (const x of edits.reverse()) this.project.apply(x.inverse);
      throw e;
    }
    return edits;
  }
}

const mod = (a: number, n: number): number => ((a % n) + n) % n;

/** A series a fill carries on: the value at index `i` along it (0 is the source's first). */
export interface Series {
  at(i: number): string;
}

const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;
/** Text around its last number: "star1.png" is "star", "1", ".png". */
const NUMBERED = /^(.*\D|)(\d+)(\D*)$/;

/**
 * The series in a line of typed inputs, or null: two or more plain numbers with a steady step,
 * or text that's the same around its last number, with a steady step in that number.
 * Formulas, blanks and anything uneven are no series.
 */
export function seriesIn(inputs: readonly string[]): Series | null {
  if (inputs.length < 2) return null;
  if (inputs.every((x) => NUMBER.test(x.trim()))) {
    const ns = inputs.map(Number);
    const step = steady(ns);
    if (step === null) return null;
    return { at: (i) => tidy(ns[0]! + i * step) };
  }
  const parts = inputs.map((x) => NUMBERED.exec(x));
  if (parts.every((m) => m !== null) && !inputs.some((x) => x.startsWith("=") || x.startsWith("'"))) {
    const stem = parts[0]![1]!;
    const tail = parts[0]![3]!;
    if (!parts.every((m) => m![1] === stem && m![3] === tail)) return null;
    const ns = parts.map((m) => Number(m![2]));
    const step = steady(ns);
    if (step === null) return null;
    const width = parts[0]![2]!.startsWith("0") ? parts[0]![2]!.length : 0; // "Wave 01" stays two digits
    return {
      at: (i) => {
        const n = ns[0]! + i * step;
        return n < 0 ? inputs[mod(i, inputs.length)]! : stem + String(n).padStart(width, "0") + tail;
      },
    };
  }
  return null;
}

/** The step between successive numbers, if it never changes. */
function steady(ns: readonly number[]): number | null {
  const step = ns[1]! - ns[0]!;
  for (let i = 2; i < ns.length; i++) if (Math.abs(ns[i]! - ns[i - 1]! - step) > 1e-9 * Math.max(1, Math.abs(step))) return null;
  return step;
}

/** 0.1 + 0.2 shows as 0.3. */
const tidy = (n: number): string => String(Number(n.toPrecision(15)));

const PLAIN = new Set<FieldType["kind"]>(["string", "ref", "enum", "int", "float", "duration", "bool", "datetime"]);

/** A plain list typed for a list of plain values or IDs, as its JSON (`a, b` is `["a","b"]`); anything else as it is. */
export function listText(type: FieldType, input: string): string {
  if (type.kind !== "list" || !PLAIN.has(type.of.kind)) return input;
  const t = input.trim();
  if (t === "" || /^[[=']/.test(t)) return input;
  const number = type.of.kind === "int" || type.of.kind === "float" || type.of.kind === "duration";
  const items = t.split(",").map((x) => x.trim()).filter((x) => x !== "");
  return JSON.stringify(
    items.map((x) => {
      if (number && x !== "" && Number.isFinite(Number(x))) return Number(x);
      if (type.of.kind === "bool" && /^(true|false)$/i.test(x)) return x.toLowerCase() === "true";
      return x;
    }),
  );
}
