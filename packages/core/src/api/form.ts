// Forms (DESIGN §9.3), as the web app shows them: one entity's fields, each with its value as
// JSON, the formula computing it, its cell and its issues; and the IDs a ref may be, for the
// pickers in forms, the value panel and the cell editor. Here so either source answers them:
// the browser for a project held whole, the server for one read through it (DESIGN §12.4 step
// 5). An entity is read by its row (rowView), and IDs come from what validation holds, so
// neither reads every row.

import { display } from "../formula/values.ts";
import type { ColId, PackId, RowId, SheetId } from "../formula/model.ts";
import { valueJson, type JsonOut } from "../export/json.ts";
import type { Entity, Issue, Location, Project } from "../project/project.ts";
import { heldEntities, idCandidates } from "../project/validate.ts";
import { refAccepts } from "../schema/resolve.ts";
import { currentValidation, issuesByRow, sheetOrder } from "./view.ts";

/** A field's cell, by IDs and by position (0-based). */
export interface FormCellJson {
  sheet: SheetId;
  row: RowId;
  col: ColId;
  rowPos: number;
  colPos: number;
}

export interface FormFieldJson {
  name: string;
  /** As JSON, as the API shows it; absent when blank. */
  value?: JsonOut;
  /** The formula computing it (the first, for split columns), or null. */
  formula: string | null;
  /** The cell to show for it: where the formula is, or its first cell. Null: no column. */
  cell: FormCellJson | null;
  /** A cell doesn't read as the field's type: what's in it, as it shows. */
  invalid?: string;
  issues: Issue[];
}

export interface FormJson {
  type: string;
  id: string | null;
  active: boolean;
  pack: PackId;
  sheet: SheetId;
  row: RowId;
  /** Its row's position, 0-based. */
  rowPos: number;
  /** Marked not to be suggested moving to another pack. */
  keepHere: boolean;
  /** In the schema's order. */
  fields: FormFieldJson[];
  /** Issues on the row that no field's cell has: the ID, a missing required field. */
  rowIssues: Issue[];
  /** While a full validation is under way, no issues: how far it has got. */
  validating?: { done: number; total: number };
}

/** The form of the entity whose row this is, active or commented out; null for any other row. */
export function formAt(project: Project, sheet: SheetId, row: RowId): FormJson | null {
  const e = project.rowView(sheet, row)?.entity;
  return e ? formJson(project, e) : null;
}

/**
 * The form of the entity with an ID (any case): the first active one with it, in document
 * order, or the first commented-out one. Null if there's none; undefined while a full
 * validation is due (the rows come from it).
 */
export function formById(project: Project, id: string): FormJson | null | undefined {
  const c = idCandidates(project, id);
  if (!c) return undefined;
  const found = c.defining.map((at) => project.rowView(at.sheet, at.row)?.entity).filter((e): e is Entity => !!e);
  const e = found.find((x) => x.active) ?? found[0];
  return e ? formJson(project, e) : null;
}

function formJson(project: Project, e: Entity): FormJson {
  const schema = project.schema;
  const wb = project.wb;
  const sheet = wb.sheet(e.at.sheet);
  const v = currentValidation(project);
  const issues = v ? (issuesByRow(v, e.at.sheet).get(e.at.row) ?? []) : [];
  const cellOf = (c: Location): FormCellJson | null => {
    if (c.col === undefined) return null;
    const s = wb.sheet(c.sheet);
    const r = s.rows.posOf(c.row);
    const k = s.cols.posOf(c.col);
    return r === null || k === null ? null : { sheet: c.sheet, row: c.row, col: c.col, rowPos: r - 1, colPos: k - 1 };
  };
  const used = new Set<Issue>();
  const fields: FormFieldJson[] = [];
  for (const f of schema.types.get(e.type)?.fields ?? []) {
    const name = f.def.name;
    const entry = e.fields.get(name);
    const cols = new Set(entry?.cells.map((c) => c.col));
    const mine = issues.filter((i) => (i.at?.col !== undefined && cols.has(i.at.col)) || (i.at?.col === undefined && i.message.startsWith(`${name} `)));
    for (const i of mine) used.add(i);
    let formula: string | null = null;
    let cell = entry?.cells[0] ? cellOf(entry.cells[0]) : null;
    if (entry?.formula)
      for (const c of entry.cells) {
        const text = c.col === undefined ? null : project.engine.formulaById(c.sheet, c.row, c.col);
        if (text) {
          formula = text;
          cell = cellOf(c);
          break;
        }
      }
    const out: FormFieldJson = { name, formula, cell, issues: mine };
    const value = entry?.value === undefined ? null : valueJson(schema, f.def.type, entry.value, { ref: (id) => id, defaults: false });
    if (value !== null && value !== undefined) out.value = value;
    else if (entry?.invalid) {
      const raw = entry.cells.map((c) => (c.col === undefined ? null : project.engine.cellById(c.sheet, c.row, c.col).value)).find((x) => x !== null);
      if (raw !== undefined && raw !== null) out.invalid = display(raw);
    }
    fields.push(out);
  }
  const out: FormJson = {
    type: e.type, id: e.id, active: e.active, pack: e.pack, sheet: e.at.sheet, row: e.at.row, rowPos: (sheet.rows.posOf(e.at.row) ?? 1) - 1,
    keepHere: project.doc.sheets.get(e.at.sheet)?.rowFlags.get(e.at.row)?.has("keepHere") ?? false,
    fields, rowIssues: issues.filter((i) => !used.has(i)),
  };
  if (!v) out.validating = { done: 0, total: 0 };
  return out;
}

// ------------------------------------------------------------ the IDs a ref may be

/** What a place where an ID is typed accepts. */
export interface IdTarget {
  targets: string[] | "any";
  reach?: "descendants";
  /** The pack it's written in, for reach. */
  from: PackId;
}

export interface IdCandidateJson {
  id: string;
  type: string;
  /** Where it's defined, to tell IDs apart: "Weapons", "level1 / Enemies". */
  where: string;
}

export interface IdSuggestionsJson {
  /** Best first: those the text starts, then those with it after a word break, then any holding it; each in document order. */
  items: IdCandidateJson[];
  /** An ID it may be is the text exactly: typed in full. */
  exact: boolean;
}

export const ID_SUGGESTIONS = 8;
export const MAX_ID_SUGGESTIONS = 500;

/**
 * The IDs a ref may point at that hold `prefix` (any case; blank for all): active entities of
 * an accepted type or trait, in a pack it can reach; an ID defined twice is offered once. Null
 * while a full validation is due (the IDs come from it).
 */
export function idSuggestions(project: Project, t: IdTarget, prefix: string, limit = ID_SUGGESTIONS): IdSuggestionsJson | null {
  const entities = heldEntities(project);
  if (!entities) return null;
  const n = Math.max(0, Math.min(MAX_ID_SUGGESTIONS, Math.floor(limit) || 0));
  const wb = project.wb;
  const p = prefix.toLowerCase();
  const reach = new Map<PackId, boolean>();
  const reachable = (to: PackId) => {
    let ok = reach.get(to);
    if (ok === undefined) reach.set(to, (ok = to === t.from || wb.canReach(t.from, to) || (t.reach === "descendants" && wb.canReach(to, t.from))));
    return ok;
  };
  const accepts = new Map<string, boolean>();
  const order = sheetOrder(project.doc);
  type Found = { e: { at: Location; type: string; id: string; pack: PackId }; s: number; o: number; r: number };
  const by = (a: Found, b: Found) => a.s - b.s || a.o - b.o || a.r - b.r;
  let found: Found[] = [];
  let exact = false;
  const cut = Math.max(4 * n, 256);
  for (const e of entities) {
    if (!e.active || e.id === null) continue;
    let ok = accepts.get(e.type);
    if (ok === undefined) accepts.set(e.type, (ok = refAccepts(project.schema, t.targets, e.type)));
    if (!ok || !reachable(e.pack)) continue;
    if (e.id === prefix) {
      exact = true;
      continue; // the ID typed in full isn't offered again
    }
    const id = e.id.toLowerCase();
    const at = id.indexOf(p);
    if (at < 0) continue;
    // A word break: after _ or . or the like, or where camelCase starts a word (HeavyBolt).
    const word = at > 0 && (/[^A-Za-z0-9]/.test(e.id[at - 1]!) || (/[A-Z]/.test(e.id[at]!) && /[a-z0-9]/.test(e.id[at - 1]!)));
    found.push({ e: { at: e.at, type: e.type, id: e.id, pack: e.pack }, s: at === 0 ? 0 : word ? 1 : 2, o: order.get(e.at.sheet) ?? 0, r: wb.sheet(e.at.sheet).rows.posOf(e.at.row) ?? 0 });
    if (found.length > cut) found = found.sort(by).slice(0, cut / 2);
  }
  const seen = new Set<string>();
  const items: IdCandidateJson[] = [];
  for (const f of found.sort(by)) {
    if (items.length >= n) break;
    if (seen.has(f.e.id)) continue;
    seen.add(f.e.id);
    const sheet = wb.sheet(f.e.at.sheet);
    items.push({ id: f.e.id, type: f.e.type, where: f.e.pack === wb.root ? sheet.name : `${wb.packName(f.e.pack)} / ${sheet.name}` });
  }
  return { items, exact };
}
