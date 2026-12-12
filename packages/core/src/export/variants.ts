// Export per variant (DESIGN §15.7): a variant is one value of each dimension other than
// locale, such as `ios 1.4`. Each pack's file for a variant holds what a client of it sees:
// fields with their overrides applied, and only the entities that exist there.
//
// A dimension's values are exhaustive (decided 2026-12-12): a player has one of each. A yes/no
// audience lists both sides (tutorial: [tutorialPending, tutorialDone]).

import { contains, EVERYWHERE, intersect, type Condition } from "../schema/condition.ts";
import type { FieldDef } from "../schema/model.ts";
import type { ResolvedSchema } from "../schema/resolve.ts";
import { holds, mainRow, rowCondition, rowOverrides, type Context } from "../project/overrides.ts";
import type { Entity, Project } from "../project/project.ts";
import type { FieldValue } from "../project/values.ts";

export interface Variant {
  /** `ios+1.4`: the values in the schema's order of dimensions. */
  name: string;
  /** Each dimension's value. */
  values: Record<string, string>;
  ctx: Context;
}

/** Every variant: each combination of the dimensions' values (null without dimensions other than locale). */
export function variantsOf(schema: ResolvedSchema): Variant[] | null {
  if (!schema.dimensions.length) return null;
  let out: Variant[] = [{ name: "", values: {}, ctx: { is: {}, at: {} } }];
  for (const d of schema.dimensions) {
    const next: Variant[] = [];
    for (const v of out)
      for (const c of d.values) {
        const ctx: Context = { is: { ...v.ctx.is }, at: { ...v.ctx.at } };
        if (d.ordered) ctx.at![d.name] = d.index.get(c)!;
        else ctx.is[d.name] = c;
        next.push({ name: v.name ? `${v.name}+${c}` : c, values: { ...v.values, [d.name]: c }, ctx });
      }
    out = next;
  }
  return out;
}

/** One value of a field where a condition holds: from a row's cell, or an override column. */
interface Layer {
  condition: Condition;
  /** Undefined where it's taken away (=BLANK()) or can't be read. */
  value?: FieldValue;
}

/**
 * An entity as its rows make it (§15.3): its main row, where it exists, and each field's
 * layers. Varies when it has override rows or override columns; else it's its main row
 * everywhere and `layers` is empty.
 */
export interface Layered {
  main: Entity;
  /** Where any of its rows holds; [EVERYWHERE] with a plain row. */
  where: Condition[];
  /** By field ID, its layers; only fields that some row or column fills in. */
  layers: Map<string, Layer[]>;
  varies: boolean;
}

/** An entity's rows (active, same type and ID), layered: null if none can be read. */
export function layered(project: Project, rows: readonly Entity[]): Layered | null {
  const schema = project.schema;
  const main = mainRow(schema, rows);
  if (!main) return null;
  const where: Condition[] = [];
  const layers = new Map<string, Layer[]>();
  const add = (f: FieldDef, l: Layer) => (layers.get(f.id) ?? layers.set(f.id, []).get(f.id)!).push(l);
  let varies = false;
  for (const r of rows) {
    let c: Condition = EVERYWHERE;
    if (r.cond !== undefined) {
      const read = rowCondition(schema, r.cond);
      if (!("condition" in read)) continue; // validation says so
      c = read.condition;
      varies = true;
    }
    where.push(c);
    for (const entry of r.fields.values()) {
      const clears = entry.value === undefined && entry.formula && !entry.invalid;
      if (entry.value === undefined && !clears) continue;
      add(entry.field, entry.value === undefined ? { condition: c } : { condition: c, value: entry.value });
    }
    for (const o of rowOverrides(project, r.at.sheet, r.at.row, r.type)) {
      if (o.error !== undefined) continue;
      const both = intersect(c, o.condition);
      if (!both) continue;
      varies = true;
      add(o.field, o.value === undefined ? { condition: both } : { condition: both, value: o.value });
    }
  }
  return { main, where, layers, varies };
}

/** Whether it exists in `ctx`. */
export const existsIn = (l: Layered, ctx: Context): boolean => l.where.some((c) => holds(c, ctx));

/**
 * A field's value in `ctx`: the most specific layer that holds (§15.2, Q17), undefined where
 * none does or the winner takes it away. Where two hold with neither inside the other
 * (an error validation reports), the first.
 */
export function valueIn(l: Layered, f: FieldDef, ctx: Context): FieldValue | undefined {
  const holding = (l.layers.get(f.id) ?? []).filter((x) => holds(x.condition, ctx));
  if (!holding.length) return undefined;
  const best = holding.find((o) => holding.every((x) => contains(x.condition, o.condition))) ?? holding[0]!;
  return best.value;
}
