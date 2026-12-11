// A type's entities, as the web app's entity page and type view show them (DESIGN §9.2, §9.3):
// the page's list, a page at a time, searched by ID or sheet; the type view's columns and its
// rows, each an entity's home row; where a new entity of the type goes in a pack; and several
// entities' forms at once. Here so either source answers them: the browser for a project held
// whole, the server for one read through it (DESIGN §12.4 step 5). The entities come from
// what validation holds (heldTypeRows), sheet by sheet in the pack tree's order, rows down,
// so none of this reads every row.

import type { PackId, RowId, SheetId } from "../formula/model.ts";
import { columnSpecs, defaultSpecs, fullLayout, sheetLayout } from "../project/layout.ts";
import { mainRow } from "../project/overrides.ts";
import type { Project } from "../project/project.ts";
import { heldTypeRows, validationProgress, type HeldRow, type ValidationProgress } from "../project/validate.ts";
import { formAt, type FormJson } from "./form.ts";
import { currentValidation, issuesByRow, sheetOrder, sheetRows, type RowJson } from "./view.ts";

/** One entity in the entity page's list. */
export interface ListedEntityJson {
  id: string | null;
  at: { sheet: SheetId; row: RowId };
  /** Its row's position, 0-based. */
  rowPos: number;
  /** "Enemies", or "level1 / Enemies" outside the root pack. */
  where: string;
  active: boolean;
  errors: number;
  warnings: number;
}

export interface EntityListQuery {
  /** Those whose ID or sheet holds this (any case). */
  search?: string;
  offset?: number;
  limit?: number;
}

export interface EntityListJson {
  /** How many match. */
  total: number;
  offset: number;
  items: ListedEntityJson[];
}

export const ENTITY_LIST_PAGE = 500;
export const MAX_ENTITY_LIST_PAGE = 5000;

/** The sheets with entities of a type, in the pack tree's order, with their rows; null while a long validation is due. */
function typeSheets(project: Project, type: string): { sheet: SheetId; rows: readonly HeldRow[] }[] | null {
  const out: { sheet: SheetId; rows: readonly HeldRow[] }[] = [];
  for (const sheet of sheetOrder(project.doc).keys()) {
    const rows = heldTypeRows(project, sheet, type);
    if (!rows) return null;
    if (rows.length) out.push({ sheet, rows });
  }
  return out;
}

const whereOf = (project: Project, sheet: SheetId): string => {
  const wb = project.wb;
  const s = wb.sheet(sheet);
  return s.pack === wb.root ? s.name : `${wb.packName(s.pack)} / ${s.name}`;
};

/**
 * A type's entities, commented-out ones too, in the pack tree's order, with their issue
 * counts; those whose ID or sheet holds the search text, when there is one. Null while a
 * long validation is due.
 */
export function entityList(project: Project, type: string, q: EntityListQuery = {}): EntityListJson | null {
  const sheets = typeSheets(project, type);
  if (!sheets) return null;
  const search = (q.search ?? "").trim().toLowerCase();
  const offset = Math.max(0, Math.floor(q.offset ?? 0) || 0);
  const limit = Math.max(0, Math.min(MAX_ENTITY_LIST_PAGE, Math.floor(q.limit ?? ENTITY_LIST_PAGE) || 0));
  const v = currentValidation(project);
  // Override rows (§15.3): each entity once, by its main row, with its other rows' issues.
  const key = (sheet: SheetId, row: RowId) => `${sheet}|${row}`;
  const layers = new Map<string, string>(); // an override row's key → its main row's
  if (project.schema.dimensions.length) {
    const byId = new Map<string, (HeldRow & { sheet: SheetId })[]>();
    for (const { rows } of sheets) for (const r of rows) if (r.cond !== undefined && r.id !== null) byId.set(r.id.toLowerCase(), []);
    if (byId.size) {
      for (const { sheet, rows } of sheets) for (const r of rows) if (r.id !== null) byId.get(r.id.toLowerCase())?.push({ ...r, sheet });
      for (const all of byId.values()) {
        const main = mainRow(project.schema, all)!;
        for (const x of all) if (x !== main && x.cond !== undefined) layers.set(key(x.sheet, x.row), key(main.sheet, main.row));
      }
    }
  }
  // Issue counts, from the issues (few) rather than the rows (many).
  const counts = new Map<string, { errors: number; warnings: number }>();
  if (v)
    for (const { sheet } of sheets)
      for (const [row, list] of issuesByRow(v, sheet)) {
        const k = layers.get(key(sheet, row)) ?? key(sheet, row);
        const c = counts.get(k) ?? counts.set(k, { errors: 0, warnings: 0 }).get(k)!;
        for (const i of list) i.level === "error" ? c.errors++ : c.warnings++;
      }
  const items: ListedEntityJson[] = [];
  let total = 0;
  for (const { sheet, rows } of sheets) {
    const where = whereOf(project, sheet);
    const sheetMatches = search !== "" && where.toLowerCase().includes(search);
    for (const r of rows) {
      if (layers.size && layers.has(key(sheet, r.row))) continue;
      if (search && !sheetMatches && !(r.id ?? "").toLowerCase().includes(search)) continue;
      if (total++ < offset || items.length >= limit) continue;
      const { errors, warnings } = counts.get(key(sheet, r.row)) ?? { errors: 0, warnings: 0 };
      items.push({ id: r.id, at: { sheet, row: r.row }, rowPos: r.pos, where, active: r.active, errors, warnings });
    }
  }
  return { total, offset, items };
}

// ------------------------------------------------------------ the type view

/** A type view's columns: the sheet, the ID, then these; and where each sheet has them. */
export interface TypeViewJson {
  type: string;
  /** Column names after Sheet and id: the type's fields as the default layout names them, then any other a sheet's layout gives it. */
  specs: string[];
  /** Entities of the type, commented-out ones too. */
  total: number;
  /** Issues on their rows (none while a validation is under way). */
  errors: number;
  warnings: number;
  /** The sheets with the type, in order: each spec's column there (0-based). */
  sheets: { sheet: SheetId; count: number; cols: Record<string, number> }[];
}

/** The type view's columns and sheets; null while a long validation is due. */
export function typeView(project: Project, type: string): TypeViewJson | null {
  const t = project.schema.types.get(type)!;
  const sheets = typeSheets(project, type);
  if (!sheets) return null;
  const specs = defaultSpecs(t);
  const out: TypeViewJson["sheets"] = [];
  const v = currentValidation(project);
  let total = 0;
  let errors = 0;
  let warnings = 0;
  for (const { sheet, rows } of sheets) {
    const issues = v ? issuesByRow(v, sheet) : null;
    if (issues?.size) for (const r of rows) for (const i of issues.get(r.row) ?? []) i.level === "error" ? errors++ : warnings++;
    const colIndex = new Map(project.wb.sheet(sheet).cols.liveIds().map((id, i) => [id, i]));
    const cols: Record<string, number> = {};
    for (const [col, spec] of columnSpecs(project.schema, t, fullLayout(project.schema, project.doc.sheets.get(sheet)!, type))) {
      const i = colIndex.get(col);
      if (i === undefined) continue;
      cols[spec] = i;
      if (!specs.includes(spec)) specs.push(spec);
    }
    out.push({ sheet, count: rows.length, cols });
    total += rows.length;
  }
  return { type, specs, total, errors, warnings, sheets: out };
}

/** One row of a type view: the entity's home row as its sheet shows it. */
export interface TypeRowJson {
  sheet: SheetId;
  /** The home row's position, 0-based. */
  rowPos: number;
  active: boolean;
  row: RowJson;
}

export interface TypeRowsJson {
  from: number;
  total: number;
  rows: TypeRowJson[];
  /** No issues are given: a long validation is under way. */
  validating?: ValidationProgress;
}

/** Rows `from` to `from + count` of a type view (0-based); null while a long validation is due. */
export function typeRows(project: Project, type: string, from: number, count: number): TypeRowsJson | null {
  const sheets = typeSheets(project, type);
  if (!sheets) return null;
  const total = sheets.reduce((n, s) => n + s.rows.length, 0);
  const start = Math.max(0, Math.min(total, Math.floor(from) || 0));
  const end = Math.min(total, start + Math.max(0, Math.floor(count) || 0));
  const rows: TypeRowJson[] = [];
  let before = 0;
  for (const { sheet, rows: held } of sheets) {
    if (before + held.length <= start) {
      before += held.length;
      continue;
    }
    for (let i = Math.max(0, start - before); i < held.length && before + i < end; i++) {
      const h = held[i]!;
      const row = sheetRows(project, sheet, h.pos, 1).rows[0];
      if (row) rows.push({ sheet, rowPos: h.pos, active: h.active, row });
    }
    before += held.length;
    if (before >= end) break;
  }
  const out: TypeRowsJson = { from: start, total, rows };
  if (!currentValidation(project)) out.validating = validationProgress(project) ?? { done: 0, total: 0 };
  return out;
}

// ------------------------------------------------------------ a new entity

/** Where a new entity of a type may go in a pack (§9.3): the sheet to use, or the ones to pick from. */
export interface PlacingJson {
  /** Data sheets in the pack with a row of the type, active or commented out. */
  sheets: { id: SheetId; name: string }[];
  /** The data sheet named after the type, and whether it's there yet (if not, it's made). */
  typeNamed: { name: string; exists: boolean; id?: SheetId };
  /** The sheet used when nobody picks: the only one with the type, or the type-named one. */
  default: string;
  /** Several sheets have the type, so the user picks. */
  pick: boolean;
}

/** Where a new entity goes; null while a long validation is due. */
export function placing(project: Project, type: string, pack: PackId): PlacingJson | null {
  const wb = project.wb;
  const sheets: PlacingJson["sheets"] = [];
  for (const s of wb.sheets.values()) {
    if (s.pack !== pack || s.kind !== "data") continue;
    const rows = heldTypeRows(project, s.id, type);
    if (!rows) return null;
    if (rows.length) sheets.push({ id: s.id, name: s.name });
  }
  const named = [...wb.sheets.values()].find((s) => s.pack === pack && s.name === type);
  const typeNamed = named ? { name: type, exists: true, id: named.id } : { name: type, exists: false };
  return { sheets, typeNamed, default: sheets.length === 1 ? sheets[0]!.name : type, pick: sheets.length > 1 };
}

/** Several rows' forms, for editing them together: null for a row that isn't an entity's. */
export function formsAt(project: Project, rows: readonly { sheet: SheetId; row: RowId }[]): (FormJson | null)[] {
  return rows.map((r) => (project.wb.sheets.has(r.sheet) ? formAt(project, r.sheet, r.row) : null));
}
