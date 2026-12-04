// A type view (DESIGN §9.2): every entity of one type, from every sheet, as one grid. Each
// row is an entity's home row; each cell is a window on the home cell, so what it shows, its
// issue and its format are the home sheet's, and an edit is written there (as typed on that
// sheet, so a formula's references are the home sheet's).
//
// Columns: the home sheet, the ID, then the type's fields as the default layout names them,
// with any other columns a sheet's layout gives the type (a split list, a struct's parts)
// after them. A field a sheet has no column for shows blank there and can't be typed in.
//
// Read through the source (DESIGN §12.4 step 5): the columns and sheets (TypeViewJson) at
// once, the rows a window at a time as they're shown (core's api/entities.ts works both out,
// here or on the server). Edits go as `sheet` patches, one per home sheet, as one change.

import { numberToCol, type Patch, type Project, type RowId, type RowJson, type SheetId, type TypeRowJson, type TypeViewJson } from "@thek42/sapwood-core";
import { SheetGrid, type CellView } from "./grid.ts";
import type { RefTarget } from "./suggest.ts";
import { ROWS_CHUNK, type Reads, type SheetRows } from "./view.ts";

/** Where a type view's cell lives: 0-based, as the home sheet's grid counts. */
export interface Home {
  sheet: SheetId;
  row: number;
  col: number;
}

/** A row of the type view: its home row, by ID and by position. */
export interface TypeRow {
  sheet: SheetId;
  sheetName: string;
  rowId: RowId;
  row: number;
  active: boolean;
}

const BLANK: CellView = { text: "", input: "", formula: false, number: false, error: false, format: null, issue: null };

/** A home sheet's rows, as far as the type view has read them: just its entities' rows. */
class HomeRows implements SheetRows {
  readonly byPos = new Map<number, RowJson>();
  get total(): number {
    return Infinity; // positions are the sheet's; only those read are here
  }
  row(i: number): RowJson | null {
    return this.byPos.get(i) ?? null;
  }
  loaded(): Iterable<[number, RowJson]> {
    return this.byPos.entries();
  }
}

export class TypeGrid {
  /** The project's outline: schema, packs, sheets, layouts. */
  readonly project: Project;
  readonly type: string;
  private view: TypeViewJson;
  private readonly reads: Reads;
  private readonly changed: () => void;
  /** Rows read, by window; each with the view it was read for. */
  private readonly chunks = new Map<number, { gen: number; rows: TypeRowJson[] }>();
  private readonly asked = new Map<number, number>();
  private gen = 0;
  private grids = new Map<SheetId, { grid: SheetGrid; rows: HomeRows }>();
  private colsBySheet = new Map<SheetId, Record<string, number>>();

  constructor(project: Project, view: TypeViewJson, reads: Reads, changed: () => void) {
    this.project = project;
    this.type = view.type;
    this.view = view;
    this.reads = reads;
    this.changed = changed;
    this.index();
  }

  /** The view read again (the project changed): rows are read again as they're shown, the old ones showing meanwhile. */
  refresh(project: Project, view: TypeViewJson): void {
    (this as { project: Project }).project = project;
    this.view = view;
    this.gen++;
    this.grids.clear();
    this.index();
  }

  private index(): void {
    this.colsBySheet = new Map(this.view.sheets.map((s) => [s.sheet, s.cols]));
    for (const [c, { rows }] of this.chunks) this.place(c, rows);
  }

  get specs(): string[] {
    return this.view.specs;
  }
  get total(): number {
    return this.view.total;
  }
  get sheetCount(): number {
    return this.view.sheets.length;
  }
  get counts(): { errors: number; warnings: number } {
    return { errors: this.view.errors, warnings: this.view.warnings };
  }
  get cols(): number {
    return 2 + this.specs.length;
  }

  columnName(col: number): string {
    return col === 0 ? "Sheet" : col === 1 ? "id" : (this.specs[col - 2] ?? "");
  }

  /** A row, or null while it's on its way. */
  private at(row: number): TypeRowJson | null {
    if (row < 0 || row >= this.view.total) return null;
    const c = Math.floor(row / ROWS_CHUNK);
    const had = this.chunks.get(c);
    if (!had || had.gen !== this.gen) this.ask(c);
    return had?.rows[row - c * ROWS_CHUNK] ?? null;
  }

  private ask(c: number): void {
    const gen = this.gen;
    if (this.asked.get(c) === gen) return;
    this.asked.set(c, gen);
    this.reads.typeRows(this.type, c * ROWS_CHUNK, ROWS_CHUNK).then(
      (r) => {
        if (this.asked.get(c) === gen) this.asked.delete(c);
        if ("validating" in r && !("rows" in r)) return;
        const had = this.chunks.get(c);
        if (had && had.gen > gen) return; // a newer read got here first
        this.chunks.set(c, { gen, rows: r.rows });
        this.place(c, r.rows);
        this.changed();
      },
      () => {
        if (this.asked.get(c) === gen) this.asked.delete(c); // asked again when next shown
      },
    );
  }

  /** Put a window's rows where their home sheets' grids find them. */
  private place(_c: number, rows: readonly TypeRowJson[]): void {
    for (const r of rows) this.homeGrid(r.sheet).rows.byPos.set(r.rowPos, r.row);
  }

  private homeGrid(sheet: SheetId): { grid: SheetGrid; rows: HomeRows } {
    let g = this.grids.get(sheet);
    if (!g) {
      const rows = new HomeRows();
      g = { grid: new SheetGrid(this.project, sheet, { rows, counts: null, whole: null }), rows };
      this.grids.set(sheet, g);
    }
    return g;
  }

  /** A row's home, or undefined while it's on its way. */
  rowAt(row: number): TypeRow | undefined {
    const r = this.at(row);
    if (!r || !this.project.wb.sheets.has(r.sheet)) return undefined;
    return { sheet: r.sheet, sheetName: this.project.wb.sheet(r.sheet).name, rowId: r.row.id, row: r.rowPos, active: r.active };
  }

  /** Whether a row is still on its way. */
  pending(row: number): boolean {
    return row < this.view.total && this.at(row) === null;
  }

  /** The home cell, or null: the Sheet column, not read yet, or a field the sheet has no column for. */
  home(row: number, col: number): Home | null {
    const r = this.at(row);
    if (!r || col < 1) return null;
    const c = col === 1 ? 1 : this.colsBySheet.get(r.sheet)?.[this.specs[col - 2] ?? ""];
    return c === undefined ? null : { sheet: r.sheet, row: r.rowPos, col: c };
  }

  /** What the home cell accepts if IDs are typed in it (SheetGrid.refAt). */
  refAt(row: number, col: number): RefTarget | null {
    const h = this.home(row, col);
    return h ? this.homeGrid(h.sheet).grid.refAt(h.row, h.col) : null;
  }

  cell(row: number, col: number): CellView {
    const r = this.rowAt(row);
    if (!r) return BLANK;
    if (col === 0) return { ...BLANK, text: r.sheetName, input: r.sheetName };
    const h = this.home(row, col);
    return h ? this.homeGrid(h.sheet).grid.cell(h.row, h.col) : BLANK;
  }

  /** "Weapons!F2". */
  address(row: number, col: number): string {
    const h = this.home(row, col);
    if (!h) return "";
    return `${this.project.wb.sheet(h.sheet).name}!${numberToCol(h.col + 1)}${h.row + 1}`;
  }

  /** The worst issue on a row, for its marker. */
  rowLevel(row: number): "error" | "warning" | null {
    const r = this.at(row);
    return r ? this.homeGrid(r.sheet).grid.rowLevel(r.rowPos) : null;
  }

  /** The patches that type these inputs into their home cells: one per home sheet, all or nothing. Cells with no home are skipped. */
  patches(cells: readonly { row: number; col: number; input: string }[]): Patch[] {
    const bySheet = new Map<SheetId, { row: number; col: number; input: string }[]>();
    for (const c of cells) {
      const h = this.home(c.row, c.col);
      if (!h) continue;
      let list = bySheet.get(h.sheet);
      if (!list) bySheet.set(h.sheet, (list = []));
      list.push({ row: h.row, col: h.col, input: c.input });
    }
    const wb = this.project.wb;
    return [...bySheet].map(([sheet, list]) => {
      const s = wb.sheet(sheet);
      return { op: "sheet", sheet: s.name, pack: wb.packName(s.pack), edit: { kind: "cells", cells: list } } as Patch;
    });
  }
}
