// Retiring a dimension's value (DESIGN §15.8): what goes from the data with it, as ops.
//
// - An unordered value (a platform): overrides naming it go, as do the rows of entities that
//   existed there, and so the entities that existed only there.
// - The oldest client version: what held only for it goes; a bound from the next version on
//   now holds for every version still shipped, so it's dropped (`ios clientVersion>=1.4` is now
//   `ios`), and an override that then holds everywhere becomes the base value.
// - A locale: its translation columns go.
//
// Where a condition, rewritten, is the same as another's, the rewritten one wins where it has
// something: it was the more specific of the two. The schema change is the caller's.

import type { ColId, RowId, SheetId } from "../formula/model.ts";
import type { Content } from "../formula/content.ts";
import type { Op } from "../ops/ops.ts";
import { formatCondition, isEverywhere, rangesOf, sameCondition, type Condition, type Range } from "../schema/condition.ts";
import type { ResolvedSchema } from "../schema/resolve.ts";
import type { LayoutColumn } from "../project/layout.ts";
import type { Entity, Project } from "../project/project.ts";
import { rowCondition } from "../project/overrides.ts";
import { validate } from "../project/validate.ts";

/** What a condition comes to once the value is retired. */
type Fate = { kind: "same" } | { kind: "gone" } | { kind: "becomes"; condition: Condition; text: string } | { kind: "everywhere" };

export interface RetirePlan {
  ops: Op[];
  /** Override columns removed, as `field@condition` on a sheet; with `into`, folded into that one first. */
  columns: { sheet: string; type: string; column: string; into?: string }[];
  /** Override columns whose condition is rewritten, `from` → `to`. */
  rewritten: { sheet: string; type: string; from: string; to: string }[];
  /** Entities deleted: they existed only where the value held. */
  deleted: { type: string; id: string }[];
  /** Entities' rows removed or rewritten, by the ID as written: `s3@switch`; with `to`, rewritten. */
  rows: { type: string; id: string; from: string; to?: string }[];
}

export class RetireError extends Error {}

/** What retiring `value` of `dim` does to a condition (read under the schema as it is). */
function fateOf(schema: ResolvedSchema, dim: string, value: string, c: Condition): Fate {
  const d = schema.dimensions.find((x) => x.name === dim);
  if (!d) return { kind: "same" };
  if (c.is[dim] === value) return { kind: "gone" };
  if (!d.ordered) return { kind: "same" };
  // The oldest version goes (retireValue checks): index 0. The next, index 1, is the oldest left.
  const r = rangesOf(c)[dim];
  if (!r) return { kind: "same" };
  if (r.until !== undefined && r.until <= 1) return { kind: "gone" };
  if (r.from === undefined || r.from > 1) return { kind: "same" };
  const ranges: Record<string, Range> = { ...rangesOf(c) };
  if (r.until === undefined) delete ranges[dim];
  else ranges[dim] = { until: r.until };
  const next: Condition = Object.keys(ranges).length ? { is: c.is, ranges } : { is: c.is };
  if (isEverywhere(next)) return { kind: "everywhere" };
  return { kind: "becomes", condition: next, text: formatCondition(schema, next) };
}

const key = (row: RowId, col: ColId) => `${row}|${col}`;
const sameSpot = (a: LayoutColumn, b: LayoutColumn) => a.field === b.field && a.index === b.index && a.path.join(".") === b.path.join(".");

/**
 * The ops retiring `value` of dimension `dim` (or of the locales, `locale`) makes to the data,
 * and what they do. Refused, saying why, when the value can't be retired.
 */
export function retireOps(project: Project, dim: string, value: string): RetirePlan {
  const schema = project.schema;
  const doc = project.doc;
  const wb = project.wb;
  const plan: RetirePlan = { ops: [], columns: [], rewritten: [], deleted: [], rows: [] };
  const isLocale = dim === "locale" && schema.locale !== undefined;
  const fieldName = (type: string, id: string) => schema.types.get(type)?.fields.find((f) => f.def.id === id)?.def.name ?? id;
  const colName = (type: string, c: LayoutColumn) =>
    `${fieldName(type, c.field)}${c.path.length ? "." + c.path.join(".") : ""}${c.index !== undefined ? `[${c.index}]` : ""}${c.locale !== undefined ? `@${c.locale}` : c.condition !== undefined ? `@${c.condition}` : ""}`;

  // Entities' rows, by sheet: whose cells the columns' changes touch.
  const entities = validate(project).projection.entities;
  const rowsOf = new Map<string, Entity[]>(); // `${sheet}|${type}`
  for (const e of entities) {
    const k = `${e.at.sheet}|${e.type}`;
    (rowsOf.get(k) ?? rowsOf.set(k, []).get(k)!).push(e);
  }

  // ---- Columns: override columns, and for a locale its translation columns.
  for (const [sheet, s] of doc.sheets) {
    if (s.kind !== "data" || !wb.sheets.has(sheet)) continue;
    const dead = s.cols.dead;
    const cells = s.cells;
    const used = new Map<ColId, number>(); // how many layouts on the sheet use each column
    for (const l of s.layouts.values()) for (const c of l) used.set(c.col, (used.get(c.col) ?? 0) + 1);
    const deleteCols: ColId[] = [];
    for (const [type, layout] of s.layouts) {
      const rows = rowsOf.get(`${sheet}|${type}`) ?? [];
      const next: LayoutColumn[] = layout.map((c) => ({ ...c }));
      const drop = new Set<number>();
      const sheetName = wb.sheet(sheet).name;
      // Clear this type's cells in a column, or delete the column if nothing else uses it.
      const remove = (i: number) => {
        drop.add(i);
        const col = layout[i]!.col;
        if ((used.get(col) ?? 0) <= 1) deleteCols.push(col);
        else for (const e of rows) if (cells.has(key(e.at.row, col))) plan.ops.push({ kind: "setCell", sheet, row: e.at.row, col, content: null });
      };
      // Where `from` has something, write it to `to`, for this type's rows.
      const fold = (from: ColId, to: ColId) => {
        for (const e of rows) {
          const c = cells.get(key(e.at.row, from));
          if (c === undefined || c === null) continue;
          plan.ops.push({ kind: "setCell", sheet, row: e.at.row, col: to, content: c as Content });
        }
      };
      layout.forEach((c, i) => {
        if (dead.has(c.col)) return;
        if (isLocale) {
          if (c.locale === value) {
            remove(i);
            plan.columns.push({ sheet: sheetName, type, column: colName(type, c) });
          }
          return;
        }
        if (c.condition === undefined) return;
        const read = rowCondition(schema, c.condition);
        if (!("condition" in read)) return;
        const fate = fateOf(schema, dim, value, read.condition);
        if (fate.kind === "same") return;
        if (fate.kind === "gone") {
          remove(i);
          plan.columns.push({ sheet: sheetName, type, column: colName(type, c) });
          return;
        }
        // Where it's to be, if a column holds that already: the base, or the same condition.
        const target = layout.findIndex((o, j) => {
          if (j === i || dead.has(o.col) || !sameSpot(o, c) || o.locale !== undefined) return false;
          if (fate.kind === "everywhere") return o.condition === undefined;
          if (o.condition === undefined) return false;
          const oc = rowCondition(schema, o.condition);
          return "condition" in oc && sameCondition(oc.condition, fate.condition);
        });
        if (target >= 0) {
          fold(c.col, layout[target]!.col);
          remove(i);
          plan.columns.push({ sheet: sheetName, type, column: colName(type, c), into: colName(type, layout[target]!) });
        } else if (fate.kind === "everywhere") {
          throw new RetireError(`${colName(type, c)} on ${sheetName} would become ${fieldName(type, c.field)}'s value, which has no column there: add one first`);
        } else {
          next[i] = { ...c, condition: fate.text };
          plan.rewritten.push({ sheet: sheetName, type, from: colName(type, c), to: colName(type, next[i]!) });
        }
      });
      const changed = drop.size || next.some((c, i) => c.condition !== layout[i]!.condition);
      if (changed) plan.ops.push({ kind: "setLayout", sheet, type, layout: next.filter((_, i) => !drop.has(i)) });
    }
    if (deleteCols.length) plan.ops.push({ kind: "delete", sheet, axis: "col", ids: [...new Set(deleteCols)] });
  }
  if (isLocale) return plan;

  // ---- Rows with a condition on their ID (§15.3): where an entity exists, and its layers.
  const byEntity = new Map<string, Entity[]>();
  for (const e of entities) if (e.id !== null) (byEntity.get(`${e.type}|${e.id}`) ?? byEntity.set(`${e.type}|${e.id}`, []).get(`${e.type}|${e.id}`)!).push(e);
  const deleteRows = new Map<SheetId, Set<RowId>>();
  const del = (e: Entity) => (deleteRows.get(e.at.sheet) ?? deleteRows.set(e.at.sheet, new Set()).get(e.at.sheet)!).add(e.at.row);
  for (const rows of byEntity.values()) {
    if (!rows.some((r) => r.cond !== undefined)) continue;
    const fates = rows.map((r): Fate => {
      if (r.cond === undefined) return { kind: "same" };
      const c = rowCondition(schema, r.cond);
      return "condition" in c ? fateOf(schema, dim, value, c.condition) : { kind: "same" };
    });
    const live = rows.filter((_, i) => fates[i]!.kind !== "gone");
    const e0 = rows[0]!;
    if (!live.length) {
      for (const r of rows) del(r);
      plan.deleted.push({ type: e0.type, id: e0.id! });
      continue;
    }
    rows.forEach((r, i) => {
      const fate = fates[i]!;
      const written = `${r.id}@${r.cond}`;
      if (fate.kind === "same") return;
      if (fate.kind === "gone") {
        del(r);
        plan.rows.push({ type: r.type, id: r.id!, from: written });
        return;
      }
      // Another row the same, once rewritten: the plain row for "everywhere".
      const same = rows.find((o, j) => {
        if (j === i || fates[j]!.kind === "gone") return false;
        if (fate.kind === "everywhere") return o.cond === undefined;
        if (o.cond === undefined) return false;
        const oc = rowCondition(schema, o.cond);
        return "condition" in oc && sameCondition(oc.condition, fate.condition);
      });
      if (same) {
        // Its cells win where it has something: fold them into the other row, then drop it.
        const s = doc.sheets.get(r.at.sheet)!;
        const layout = s.layouts.get(r.type) ?? [];
        const dest = doc.sheets.get(same.at.sheet)!;
        const destLayout = dest.layouts.get(r.type) ?? [];
        for (const c of layout) {
          if (c.locale !== undefined || c.condition !== undefined) continue;
          const content = s.cells.get(key(r.at.row, c.col));
          if (content === undefined || content === null) continue;
          const to = destLayout.find((o) => sameSpot(o, c) && o.locale === undefined && o.condition === undefined);
          if (to) plan.ops.push({ kind: "setCell", sheet: same.at.sheet, row: same.at.row, col: to.col, content: content as Content });
        }
        del(r);
        plan.rows.push({ type: r.type, id: r.id!, from: written, to: same.cond === undefined ? r.id! : `${r.id}@${same.cond}` });
        return;
      }
      const text = fate.kind === "everywhere" ? r.id! : `${r.id}@${fate.text}`;
      plan.ops.push({ kind: "setCell", sheet: r.at.sheet, row: r.at.row, col: wb.sheet(r.at.sheet).cols.idAt(2), content: { v: text } });
      plan.rows.push({ type: r.type, id: r.id!, from: written, to: text });
    });
  }
  for (const [sheet, rows] of deleteRows) plan.ops.push({ kind: "delete", sheet, axis: "row", ids: [...rows] });
  return plan;
}
