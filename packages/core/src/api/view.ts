// What the web app reads, as JSON (DESIGN §12.4 step 5): a project's outline (its schema,
// packs and sheets without their rows, with counts) and a sheet's rows a window at a time, as
// the grid shows them. The web app reads through these from either source: worked out in the
// browser from the whole project (a small one), or by the server and sent (a large one). Both
// run this code, so the two show the same.

import { classify } from "../project/rows.ts";
import type { Issue, Project } from "../project/project.ts";
import { entityCounts, fullValidationDue, validate, validationProgress, type Validation, type ValidationProgress } from "../project/validate.ts";
import { display, isErr } from "../formula/values.ts";
import { showDate, showDuration } from "../formula/time.ts";
import type { ColId, RowId, SheetId } from "../formula/model.ts";
import { docToJson, rootPack, type DocJson, type Format } from "../ops/doc.ts";

/** One cell as the grid shows it. Absent flags are false. */
export interface CellJson {
  /** As typed: what the formula bar shows. */
  input: string;
  /** As shown. */
  text: string;
  /** A formula, or part of one's spilled array. */
  formula?: true;
  number?: true;
  error?: true;
  format?: Format;
  /** Part of a formula's spilled array: shown, holding nothing typed. */
  spilled?: true;
  /** Why a formula's error is one ("D4 is in the way of its result"), when it says. */
  why?: string;
  /** The spill this cell is part of (its formula's, or the one it's in), as 0-based positions. */
  spill?: { x: number; y: number; width: number; height: number };
}

/** An issue on a row: on one of its cells (by 0-based column), or on the row (col null). */
export interface RowIssue {
  col: number | null;
  level: Issue["level"];
  code: string;
  message: string;
}

/** One row as the grid shows it: its cells by 0-based column, 0 for an empty one. */
export interface RowJson {
  id: RowId;
  cells: (CellJson | 0)[];
  issues?: RowIssue[];
  /** Marked "don't suggest moving" (DESIGN §7.4). */
  keepHere?: true;
}

export interface RowsJson {
  sheet: SheetId;
  from: number;
  /** Rows the sheet has. */
  total: number;
  rows: RowJson[];
  /** No issues are given: a full validation is under way. */
  validating?: ValidationProgress;
}

/** Validation's counts: overall, per sheet, and those on no sheet. */
export interface OutlineCounts {
  errors: number;
  warnings: number;
  /** [errors, warnings] by sheet ID; sheets with none are left out. */
  sheets: Record<SheetId, [number, number]>;
  /** On no sheet, such as a missing required singleton field. */
  project: [number, number];
}

export interface OutlineJson {
  /** The document without its rows: schema, packs, and each sheet's columns, layouts and formats of none. */
  doc: DocJson;
  /** Rows each sheet has. */
  rows: Record<SheetId, number>;
  /** Entities of each type (commented-out ones too). */
  types: Record<string, number>;
  /** Validation's counts, or how far a full validation has got. */
  validation: OutlineCounts | { validating: ValidationProgress };
}

/** The document's shape without its rows: what the web app needs to name and lay out everything. */
export function outlineDoc(project: Project): DocJson {
  const json = docToJson({ ...project.doc, sheets: new Map() });
  json.sheets = [...project.doc.sheets.values()].map((s) => ({
    id: s.id,
    name: s.name,
    pack: s.pack,
    kind: s.kind,
    rows: { order: [], dead: [] },
    cols: { order: [...s.cols.order], dead: [...s.cols.dead] },
    cells: [],
    formats: [],
    layouts: [...s.layouts],
  }));
  return json;
}

/**
 * Rows per sheet, and entities per type: as validation holds them (kept per sheet, so an
 * edit doesn't have every row counted again), or, while a full validation is due, counted
 * from column A as the project reads it.
 */
export function outlineCounts(project: Project): { rows: Record<SheetId, number>; types: Record<string, number> } {
  const rows: Record<SheetId, number> = {};
  for (const s of project.wb.sheets.values()) rows[s.id] = s.rows.length;
  return { rows, types: entityCounts(project) ?? countedTypes(project) };
}

/** Entities per type, from every data sheet's column A; kept until the project changes. */
function countedTypes(project: Project): Record<string, number> {
  const had = counted.get(project);
  if (had?.changes === project.changes) return had.types;
  const types: Record<string, number> = {};
  const schema = project.schema;
  for (const s of project.wb.sheets.values()) {
    if (s.kind !== "data" || s.cols.length < 1) continue;
    const a = s.cols.idAt(1);
    for (const r of s.rows.liveIds()) {
      const k = classify(schema, project.inputAt(s.id, r, a));
      if (k.kind === "entity" && schema.types.has(k.type)) types[k.type] = (types[k.type] ?? 0) + 1;
    }
  }
  counted.set(project, { changes: project.changes, types });
  return types;
}
const counted = new WeakMap<Project, { changes: number; types: Record<string, number> }>();

/** Validation's counts, overall and by sheet. */
export function validationCounts(project: Project, v: Validation): OutlineCounts {
  const out: OutlineCounts = { errors: v.errors, warnings: v.warnings, sheets: {}, project: [0, 0] };
  for (const i of v.issues) {
    const at = i.at && project.wb.sheets.has(i.at.sheet) ? (out.sheets[i.at.sheet] ??= [0, 0]) : out.project;
    at[i.level === "error" ? 0 : 1]++;
  }
  return out;
}

/**
 * Validation as it stands, if it's up to date or a little reading brings it up to date; null
 * while a full one is due (it reads every row: see Sapwood.tryValidate). The same result is
 * given until the project changes.
 */
export function currentValidation(project: Project): Validation | null {
  if (fullValidationDue(project)) return null;
  const had = latest.get(project);
  if (had && had.changes === project.changes) return had.v;
  const v = validate(project);
  latest.set(project, { changes: project.changes, v });
  return v;
}
const latest = new WeakMap<Project, { changes: number; v: Validation }>();

/** The outline. Validation's counts only if it's up to date or nearly so: never a full validation's wait. */
export function outlineJson(project: Project): OutlineJson {
  const v = currentValidation(project);
  return {
    doc: outlineDoc(project),
    ...outlineCounts(project),
    validation: v ? validationCounts(project, v) : { validating: validationProgress(project) ?? { done: 0, total: 0 } },
  };
}

/**
 * Rows `from` to `from + count` (0-based) of a sheet, as the grid shows them, with their
 * issues unless a full validation is due (then, how far it has got).
 */
export function sheetRows(project: Project, sheet: SheetId, from: number, count: number): RowsJson {
  const v = currentValidation(project);
  const s = project.wb.sheet(sheet);
  const doc = project.doc.sheets.get(sheet)!;
  const cols = s.cols.liveIds();
  const colPos = new Map(cols.map((c, i) => [c, i]));
  const total = s.rows.length;
  const start = Math.max(0, Math.min(from, total));
  const end = Math.max(start, Math.min(total, from + count));
  const byRow = v ? issuesByRow(v, sheet) : null;
  const rows: RowJson[] = [];
  for (let i = start; i < end; i++) {
    const r = s.rows.idAt(i + 1);
    const cells: (CellJson | 0)[] = [];
    for (let j = 0; j < cols.length; j++) cells.push(cellJson(project, sheet, r, cols[j]!) ?? 0);
    while (cells.length && cells.at(-1) === 0) cells.pop();
    const row: RowJson = { id: r, cells };
    const issues = byRow?.get(r);
    if (issues?.length)
      row.issues = issues.flatMap((x) => {
        const col = x.at?.col === undefined ? null : colPos.get(x.at.col);
        return col === undefined ? [] : [{ col, level: x.level, code: x.code, message: x.message }];
      });
    if (doc.rowFlags.get(r)?.has("keepHere")) row.keepHere = true;
    rows.push(row);
  }
  const out: RowsJson = { sheet, from: start, total, rows };
  if (!v) out.validating = validationProgress(project) ?? { done: 0, total: 0 };
  return out;
}

/** A cell as the grid shows it; null when it shows nothing. */
function cellJson(project: Project, sheet: SheetId, r: RowId, c: ColId): CellJson | null {
  const input = project.inputAt(sheet, r, c);
  const format = project.format(sheet, r, c);
  const { value, formula, spilled } = project.engine.cellById(sheet, r, c);
  if (input === "" && !format && !spilled) return null;
  // A formula's date or duration shows as one (2026-11-14, 1h 5m 30s), not as its serial number.
  const time = (formula || spilled) && typeof value === "number" ? project.engine.timeKind(sheet, r, c) : null;
  const text = time === "date" ? showDate(value as number) : time === "duration" ? showDuration(value as number) : shown(value);
  const out: CellJson = { input, text };
  if (formula || spilled) out.formula = true;
  if (typeof value === "number") out.number = true;
  if (isErr(value)) {
    out.error = true;
    if (value.detail) out.why = `${value.code} ${value.detail}`;
  }
  if (format) out.format = format;
  if (spilled) out.spilled = true;
  if (formula || spilled) {
    const a = project.engine.spillArea(sheet, r, c);
    if (a) {
      const s = project.wb.sheet(sheet);
      const y = s.rows.posOf(a.row);
      const x = s.cols.posOf(a.col);
      if (x !== null && y !== null) out.spill = { x: x - 1, y: y - 1, width: a.cols, height: a.rows };
    }
  }
  return out;
}

/** A value as a cell shows it: numbers to 12 significant digits, so 50/3 doesn't run on. */
function shown(v: ReturnType<Project["engine"]["cellById"]>["value"]): string {
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : String(Number(v.toPrecision(12)));
  return display(v);
}

/** A validation's issues on a sheet, by row: made once per validation and sheet. */
const indexes = new WeakMap<Validation, Map<SheetId, Map<RowId, Issue[]>>>();
function issuesByRow(v: Validation, sheet: SheetId): Map<RowId, Issue[]> {
  let bySheet = indexes.get(v);
  if (!bySheet) {
    bySheet = new Map();
    for (const i of v.issues) {
      if (!i.at) continue;
      let m = bySheet.get(i.at.sheet);
      if (!m) bySheet.set(i.at.sheet, (m = new Map()));
      const list = m.get(i.at.row);
      if (list) list.push(i);
      else m.set(i.at.row, [i]);
    }
    indexes.set(v, bySheet);
  }
  return bySheet.get(sheet) ?? new Map();
}

// ------------------------------------------------------------ the issues panel

/** An issue as the issues panel lists it: where it is as the grid counts, and the entity its row makes. */
export interface IssueRowJson {
  level: Issue["level"];
  code: string;
  message: string;
  /** The sheet, or null for an issue on no sheet. */
  sheet: SheetId | null;
  /** 0-based, as the grid counts; col is null for an issue about the whole row. */
  row: number | null;
  col: number | null;
  /** "Weapon blaster", when the row is an entity's. */
  entity: string | null;
}

/** Which issues, and which page of them: from `offset` (0), at most `limit` (ISSUES_PAGE). */
export interface IssueRowsQuery {
  offset?: number;
  limit?: number;
  level?: Issue["level"];
  sheet?: SheetId;
}

export interface IssueRowsJson {
  /** Validation's counts, over every issue. */
  errors: number;
  warnings: number;
  /** How many the query matches. */
  total: number;
  offset: number;
  items: IssueRowJson[];
}

/**
 * A page of the issues, in the pack tree's order of sheets (issues on no sheet first), then
 * down each sheet, as the issues panel lists them (DESIGN §9.2, §12.4 step 5). Null while a
 * full validation is due. The order is worked out once for each validation.
 */
export function issueRows(project: Project, q: IssueRowsQuery = {}): IssueRowsJson | null {
  const v = currentValidation(project);
  if (!v) return null;
  let sorted = ordered.get(v);
  if (!sorted) ordered.set(v, (sorted = orderIssues(project, v)));
  const offset = Math.max(0, Math.floor(q.offset ?? 0));
  const limit = Math.max(0, Math.floor(q.limit ?? 500));
  const items: IssueRowJson[] = [];
  let total = 0;
  for (const x of sorted) {
    if (q.level && x.issue.level !== q.level) continue;
    if (q.sheet !== undefined && x.sheet !== q.sheet) continue;
    if (total >= offset && items.length < limit) items.push(issueRow(project, x));
    total++;
  }
  return { errors: v.errors, warnings: v.warnings, total, offset, items };
}

interface Placed {
  issue: Issue;
  sheet: SheetId | null;
  row: number | null;
  col: number | null;
}
const ordered = new WeakMap<Validation, Placed[]>();

/** Sheets in the pack tree's order: a pack's sheets, then its packs', from the root. */
export function sheetOrder(doc: Project["doc"]): Map<SheetId, number> {
  const sheets = new Map<string, SheetId[]>();
  for (const s of doc.sheets.values()) (sheets.get(s.pack) ?? sheets.set(s.pack, []).get(s.pack)!).push(s.id);
  const packs = new Map<string, string[]>();
  for (const p of doc.packs.values()) if (p.parent !== null) (packs.get(p.parent) ?? packs.set(p.parent, []).get(p.parent)!).push(p.id);
  const out = new Map<SheetId, number>();
  const walk = (id: string) => {
    for (const s of sheets.get(id) ?? []) out.set(s, out.size);
    for (const p of packs.get(id) ?? []) walk(p);
  };
  walk(rootPack(doc));
  return out;
}

function orderIssues(project: Project, v: Validation): Placed[] {
  const order = sheetOrder(project.doc);
  const placed: Placed[] = v.issues.map((issue) => {
    const a = issue.at;
    if (!a || !project.doc.sheets.has(a.sheet)) return { issue, sheet: null, row: null, col: null };
    const s = project.wb.sheet(a.sheet);
    const r = s.rows.posOf(a.row);
    const c = a.col === undefined ? null : s.cols.posOf(a.col);
    return { issue, sheet: a.sheet, row: r === null ? null : r - 1, col: c === null ? null : c - 1 };
  });
  const rank = (x: Placed) => (x.sheet === null ? -1 : (order.get(x.sheet) ?? order.size));
  return placed
    .map((x, i) => ({ x, i }))
    .sort((a, b) => rank(a.x) - rank(b.x) || (a.x.row ?? -1) - (b.x.row ?? -1) || (a.x.col ?? -1) - (b.x.col ?? -1) || a.i - b.i)
    .map(({ x }) => x);
}

function issueRow(project: Project, x: Placed): IssueRowJson {
  const { level, code, message } = x.issue;
  let entity: string | null = null;
  const a = x.issue.at;
  if (x.sheet !== null && x.row !== null && a) {
    const s = project.wb.sheet(x.sheet);
    if (s.kind === "data" && s.cols.length > 0) {
      const k = classify(project.schema, project.inputAt(x.sheet, a.row, s.cols.idAt(1)));
      if (k.kind === "entity") {
        const id = s.cols.length > 1 ? project.inputAt(x.sheet, a.row, s.cols.idAt(2)) : "";
        entity = id ? `${k.type} ${id}` : k.type;
      }
    }
  }
  return { level, code, message, sheet: x.sheet, row: x.row, col: x.col, entity };
}
