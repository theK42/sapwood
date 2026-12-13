// Override columns (DESIGN §15.2): a field's value where a condition holds, each in a column of
// its own on the entity's sheet (`damage@ios`, `next@clientVersion>=1.4`, layout.ts).
//
// A blank cell is no override: the base holds there. An override that takes the value away is
// written =BLANK(), a formula, so it's visible and deliberate. Where several overrides of a
// field hold, the most specific wins: `ios clientVersion>=1.4` beats `ios`. Two that overlap with neither
// inside the other leave the overlap unsettled until an override for it is added; validation
// reports that (validate.ts), and `valueIn` says so rather than pick one.

import type { ColId, RowId, SheetId } from "../formula/model.ts";
import { contains, formatCondition, intersect, parseCondition, rangesOf, sameCondition, type Condition } from "../schema/condition.ts";
import type { FieldDef } from "../schema/model.ts";
import type { ResolvedSchema } from "../schema/resolve.ts";
import { overrideColumns } from "./layout.ts";
import type { Entity, Location, Project } from "./project.ts";
import { parseCell, type FieldValue } from "./values.ts";
import { cellKey } from "../ops/doc.ts";
import { basisOf, BASIS } from "./translations.ts";

export interface Override {
  field: FieldDef;
  /** As written: `ios clientVersion>=1.4`. */
  text: string;
  condition: Condition;
  col: ColId;
  /** The value, or undefined where it's taken away (=BLANK()) or can't be read (`error`). */
  value?: FieldValue;
  /** Written =BLANK(): the field has no value where it holds. */
  clears: boolean;
  /** Why the cell can't be read as the field's value. */
  error?: string;
  formula: boolean;
  /** On an override row (§15.3): the cell it's in, on that row rather than the entity's. */
  at?: Location;
  /** A hash of the value it replaced when it was written or last confirmed (§15.4); null if not known. */
  basis: string | null;
}

/**
 * The value an override replaces where it holds (§15.4): that of the most specific of the
 * field's other overrides holding wherever it does, or else the field's own value. Undefined
 * where that's no value (taken away, or not set).
 */
export function overridden(all: readonly Override[], base: FieldValue | undefined, o: Override): FieldValue | undefined {
  const best = replaces(all, o);
  return best ? best.value : base;
}

/** The override another replaces (`ios` for `ios clientVersion>=1.4`), or null: the field's own value. */
export function replaces(all: readonly Override[], o: Override): Override | null {
  const wider = all.filter((x) => x !== o && x.field.id === o.field.id && x.error === undefined && contains(x.condition, o.condition) && !sameCondition(x.condition, o.condition));
  return wider.find((x) => wider.every((y) => y === x || contains(y.condition, x.condition))) ?? null;
}

/** Every override an entity's rows make (§15.3): its main row's columns, then each override row's cells and columns. */
export function entityOverrides(project: Project, main: Entity, layers: readonly Entity[]): Override[] {
  const own = rowOverrides(project, main.at.sheet, main.at.row, main.type).map((o) => ({ ...o, at: { ...main.at, col: o.col } }));
  return [...own, ...layers.flatMap((r) => overrideRowLayers(project, r))];
}

/** A stale override's warning text (§15.4). */
export function staleMessage(all: readonly Override[], o: Override): string {
  const r = replaces(all, o);
  const what = r ? `${r.field.name}@${r.text}` : o.field.name;
  return `${o.field.name}@${o.text} was set over another value of ${what} than it has now: check it, then edit it or confirm it still stands`;
}

/** What an override remembers of the value it replaced: a hash of its JSON. */
export const valueBasis = (v: FieldValue | undefined): string => basisOf(v === undefined ? "" : JSON.stringify(v));

/** Whether an override was made over another value than the one it replaces now (§15.4). One with no basis never is. */
export const isStaleOverride = (all: readonly Override[], base: FieldValue | undefined, o: Override): boolean =>
  o.basis !== null && o.error === undefined && o.basis !== valueBasis(overridden(all, base, o));

/** A cell's recorded basis, from its format. */
export function basisAt(project: Project, sheet: SheetId, row: RowId, col: ColId): string | null {
  const b = project.doc.sheets.get(sheet)?.formats.get(cellKey(row, col))?.[BASIS];
  return typeof b === "string" ? b : null;
}

/** An entity's overrides on its row, in its sheet's column order: blank cells, which are none, left out. */
export function rowOverrides(project: Project, sheet: SheetId, row: RowId, type: string): Override[] {
  const doc = project.doc.sheets.get(sheet);
  const t = project.schema.types.get(type);
  if (!doc || !t) return [];
  const cols = overrideColumns(project.schema, doc, type);
  if (!cols.length) return [];
  const out: Override[] = [];
  for (const c of cols) {
    const cell = project.engine.cellById(sheet, row, c.col);
    const blank = cell.value === null || cell.value === "";
    if (blank && !cell.formula) continue;
    const field = t.fields.find((f) => f.def.id === c.field)?.def;
    if (!field) continue;
    const o: Override = { field, text: c.text, condition: c.condition, col: c.col, clears: blank, formula: cell.formula, basis: basisAt(project, sheet, row, c.col) };
    if (!blank) {
      const r = parseCell(project.schema, field.type, cell.value, cell.formula);
      if (r?.ok) o.value = r.value;
      else if (r) o.error = r.message;
    }
    out.push(o);
  }
  return out;
}

/**
 * Where a player is: a value of each unordered dimension (`{ platform: "ios" }`), and a place
 * in each ordered one's values (`{ clientVersion: 1 }`). A dimension left out matches only
 * overrides that don't name it.
 */
export interface Context {
  is: Record<string, string>;
  at?: Record<string, number>;
}

/** Whether a condition holds for a player in `ctx`. */
export function holds(c: Condition, ctx: Context): boolean {
  for (const [d, v] of Object.entries(c.is)) if (ctx.is[d] !== v) return false;
  for (const [d, r] of Object.entries(rangesOf(c))) {
    const at = ctx.at?.[d];
    if (r.from !== undefined && (at === undefined || at < r.from)) return false;
    if (r.until !== undefined && (at === undefined || at >= r.until)) return false;
  }
  return true;
}

/**
 * The override of one field that applies in `ctx`: the most specific of those that hold, null
 * where none does (the base holds), or "unsettled" where two hold and neither is inside the other.
 */
export function overrideIn(overrides: readonly Override[], ctx: Context): Override | null | "unsettled" {
  const holding = overrides.filter((o) => holds(o.condition, ctx));
  if (!holding.length) return null;
  // The winner is inside every other that holds.
  const best = holding.find((o) => holding.every((x) => contains(x.condition, o.condition)));
  return best ?? "unsettled";
}

/**
 * Where one field's overrides overlap, with neither inside the other and no override for where
 * both hold: each such place once, with the first pair found to hold there.
 */
export function unsettled(overrides: readonly Override[]): { a: Override; b: Override; both: Condition }[] {
  const out: { a: Override; b: Override; both: Condition }[] = [];
  for (let i = 0; i < overrides.length; i++)
    for (let j = i + 1; j < overrides.length; j++) {
      const a = overrides[i]!;
      const b = overrides[j]!;
      if (contains(a.condition, b.condition) || contains(b.condition, a.condition)) continue;
      const both = intersect(a.condition, b.condition);
      if (both && !overrides.some((o) => sameCondition(o.condition, both)) && !out.some((x) => sameCondition(x.both, both))) out.push({ a, b, both });
    }
  return out;
}

// ------------------------------------------------------------ override rows (§15.3)

const rowConditions = new WeakMap<ResolvedSchema, Map<string, { condition: Condition } | { error: string }>>();

/** An override row's condition (`s3@clientVersion>=1.4`'s `clientVersion>=1.4`), read, or what's wrong with it. */
export function rowCondition(schema: ResolvedSchema, text: string): { condition: Condition } | { error: string } {
  let m = rowConditions.get(schema);
  if (!m) rowConditions.set(schema, (m = new Map()));
  let r = m.get(text);
  if (!r) {
    if (text === "") r = { error: "write where the row holds after the @, as in s3@clientVersion>=1.4" };
    else if (!schema.dimensions.length) r = { error: "the schema has no dimensions, so an ID can't have an @ condition" };
    else r = parseCondition(schema, text);
    m.set(text, r);
  }
  return r;
}

/** Whether two of an entity's rows hold in the same place: both plain, or conditions the same. */
export function sameRowCondition(schema: ResolvedSchema, a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (a === b) return true;
  const x = rowCondition(schema, a);
  const y = rowCondition(schema, b);
  return "condition" in x && "condition" in y && sameCondition(x.condition, y.condition);
}

/**
 * An entity's main row among its rows (§15.3), active ones first: its plain row, else the one
 * whose condition holds wherever the others' do, else the first in document order.
 */
export function mainRow<T extends { cond?: string; active: boolean }>(schema: ResolvedSchema, rows: readonly T[]): T | undefined {
  const live = rows.some((r) => r.active) ? rows.filter((r) => r.active) : rows;
  const plain = live.find((r) => r.cond === undefined);
  if (plain) return plain;
  const conds = live.map((r) => rowCondition(schema, r.cond!));
  const widest = live.find((_, i) => {
    const c = conds[i]!;
    return "condition" in c && conds.every((o) => "condition" in o && contains(c.condition, o.condition));
  });
  return widest ?? live[0];
}

/**
 * The overrides an override row makes (§15.3): each field it fills in, where its condition
 * holds; and each of its override columns, where both hold. Empty if its condition is wrong.
 */
export function overrideRowLayers(project: Project, e: Entity): Override[] {
  if (e.cond === undefined) return [];
  const c = rowCondition(project.schema, e.cond);
  if (!("condition" in c)) return [];
  const out: Override[] = [];
  for (const entry of e.fields.values()) {
    const at = entry.cells[0];
    if (!at?.col) continue;
    const clears = entry.value === undefined && entry.formula && !entry.invalid;
    if (entry.value === undefined && !clears && !entry.invalid) continue;
    const o: Override = { field: entry.field, text: e.cond, condition: c.condition, col: at.col, clears, formula: entry.formula, at, basis: basisAt(project, at.sheet, at.row, at.col) };
    if (entry.value !== undefined) o.value = entry.value;
    if (entry.invalid) o.error = "it can't be read";
    out.push(o);
  }
  for (const o of rowOverrides(project, e.at.sheet, e.at.row, e.type)) {
    const both = intersect(c.condition, o.condition);
    if (both) out.push({ ...o, text: formatCondition(project.schema, both), condition: both, at: { ...e.at, col: o.col } });
  }
  return out;
}

/**
 * Of these entities, the override rows that aren't their entity's main row (§15.3): layers, to
 * pass over where each entity is wanted once (export, suggestions).
 */
export function layerRows(schema: ResolvedSchema, all: Iterable<Entity>): Set<Entity> {
  const out = new Set<Entity>();
  const layered = new Map<string, Entity[]>();
  for (const e of all) if (e.cond !== undefined && e.id !== null) layered.set(`${e.type}|${e.id}`, []);
  if (!layered.size) return out;
  for (const e of all) if (e.id !== null) layered.get(`${e.type}|${e.id}`)?.push(e);
  for (const rows of layered.values()) {
    const main = mainRow(schema, rows);
    for (const r of rows) if (r !== main && r.cond !== undefined) out.add(r);
  }
  return out;
}

/**
 * Where an entity exists (§15.3), from its rows: null where one is plain (everywhere), else the
 * conditions of the rows no other row's holds around, as written. A wrong condition counts as
 * its own place.
 */
export function rowsWhere(schema: ResolvedSchema, rows: readonly { cond?: string }[]): string[] | null {
  if (!rows.length || rows.some((r) => r.cond === undefined)) return null;
  const read = rows.map((r) => ({ text: r.cond!, c: rowCondition(schema, r.cond!) }));
  const out: string[] = [];
  read.forEach((x, i) => {
    if (!("condition" in x.c)) return void out.push(x.text);
    const c = x.c.condition;
    // Inside another (the same: only the first of them counts).
    const inside = read.some((y, j) => j !== i && "condition" in y.c && contains(y.c.condition, c) && (!contains(c, y.c.condition) || j < i));
    if (!inside) out.push(formatCondition(schema, c));
  });
  return out;
}
