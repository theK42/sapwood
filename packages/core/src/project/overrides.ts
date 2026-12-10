// Override columns (DESIGN §15.2): a field's value where a condition holds, each in a column of
// its own on the entity's sheet (`damage@ios`, `next@>=1.4`, layout.ts).
//
// A blank cell is no override: the base holds there. An override that takes the value away is
// written =BLANK(), a formula, so it's visible and deliberate. Where several overrides of a
// field hold, the most specific wins: `ios >=1.4` beats `ios`. Two that overlap with neither
// inside the other leave the overlap unsettled until an override for it is added; validation
// reports that (validate.ts), and `valueIn` says so rather than pick one.

import type { ColId, RowId, SheetId } from "../formula/model.ts";
import { contains, intersect, sameCondition, type Condition } from "../schema/condition.ts";
import type { FieldDef } from "../schema/model.ts";
import { overrideColumns } from "./layout.ts";
import type { Project } from "./project.ts";
import { parseCell, type FieldValue } from "./values.ts";

export interface Override {
  field: FieldDef;
  /** As written: `ios >=1.4`. */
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
    const o: Override = { field, text: c.text, condition: c.condition, col: c.col, clears: blank, formula: cell.formula };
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
 * in the ordered one's values. A dimension left out matches only overrides that don't name it.
 */
export interface Context {
  is: Record<string, string>;
  version?: number;
}

/** Whether a condition holds for a player in `ctx`. */
export function holds(c: Condition, ctx: Context): boolean {
  for (const [d, v] of Object.entries(c.is)) if (ctx.is[d] !== v) return false;
  if (c.from !== undefined && (ctx.version === undefined || ctx.version < c.from)) return false;
  if (c.until !== undefined && (ctx.version === undefined || ctx.version >= c.until)) return false;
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
