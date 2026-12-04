// What the features read (DESIGN §12.4 step 5), from either source: the project's outline
// (schema, packs, sheets, counts) and each sheet's rows, a window at a time. A local source
// works them out from the whole project, held here; a server source asks the server, which
// works them out with the same core code (core's api/view.ts).

import { outlineCounts, sheetRows, validate, validationCounts, type OutlineCounts, type Project, type RowJson, type SheetId, type ValidationProgress } from "@thek42/sapwood-core";

/** Projects with more rows than this are read through the server (to be measured). */
export const LOCAL_MAX_ROWS = 200_000;

/** Rows read at a time. */
export const ROWS_CHUNK = 200;

export interface Outline {
  /** The whole project (a local source), or the project without its rows (a server source): schema, packs, sheets, layouts. */
  readonly project: Project;
  /** Rows a sheet has. */
  rows(sheet: SheetId): number;
  /** Entities of each type (commented-out ones too). */
  readonly types: Readonly<Record<string, number>>;
  /** Validation's counts; null while a full validation is under way. */
  readonly counts: OutlineCounts | null;
  readonly validating: ValidationProgress | null;
}

/** A sheet's rows, as the grid shows them. */
export interface SheetRows {
  /** Rows the sheet has. */
  readonly total: number;
  /** A row, or null while it's on its way (the source says when it comes). */
  row(i: number): RowJson | null;
  /** The rows here now, by position. */
  loaded(): Iterable<[number, RowJson]>;
}

/** The outline of a project held here. */
export function localOutline(project: Project): Outline {
  const counted = outlineCounts(project);
  let counts: OutlineCounts | null = null;
  return {
    project,
    rows: (sheet) => counted.rows[sheet] ?? 0,
    types: counted.types,
    get counts() {
      return (counts ??= validationCounts(project, validate(project)));
    },
    validating: null,
  };
}

/** A sheet's rows worked out from a project held here, a chunk at a time as they're asked for. */
export class LocalRows implements SheetRows {
  private readonly chunks = new Map<number, RowJson[]>();
  private readonly project: Project;
  private readonly sheet: SheetId;
  readonly total: number;
  constructor(project: Project, sheet: SheetId) {
    this.project = project;
    this.sheet = sheet;
    this.total = project.wb.sheet(sheet).rows.length;
  }

  row(i: number): RowJson | null {
    if (i < 0 || i >= this.total) return null;
    const c = Math.floor(i / ROWS_CHUNK);
    let rows = this.chunks.get(c);
    if (!rows) {
      validate(this.project); // a project held here is validated in full at once: it's small
      rows = sheetRows(this.project, this.sheet, c * ROWS_CHUNK, ROWS_CHUNK).rows;
      this.chunks.set(c, rows);
    }
    return rows[i - c * ROWS_CHUNK] ?? null;
  }

  *loaded(): Iterable<[number, RowJson]> {
    for (const [c, rows] of this.chunks) for (let j = 0; j < rows.length; j++) yield [c * ROWS_CHUNK + j, rows[j]!];
  }
}

/** A project's outline and rows, worked out here, made again only when the project changes. */
export class LocalView {
  private at = -1;
  private held: Project | null = null;
  private o: Outline | null = null;
  private sheets = new Map<SheetId, LocalRows>();
  private readonly project: () => Project;
  constructor(project: () => Project) {
    this.project = project;
  }

  private fresh(): Project {
    const p = this.project();
    if (p.changes !== this.at || this.held !== p) {
      this.at = p.changes;
      this.held = p;
      this.o = null;
      this.sheets.clear();
    }
    return p;
  }

  get outline(): Outline {
    const p = this.fresh();
    return (this.o ??= localOutline(p));
  }

  sheetRows(sheet: SheetId): SheetRows {
    const p = this.fresh();
    let r = this.sheets.get(sheet);
    if (!r) this.sheets.set(sheet, (r = new LocalRows(p, sheet)));
    return r;
  }
}
