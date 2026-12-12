// The variants page (DESIGN §15.8): each dimension's values, their states, and what depends
// on each; and the edits it makes (adding a value, deprecating one), as schema changes.

import { rangesOf, type Condition } from "../schema/condition.ts";
import type { ResolvedSchema } from "../schema/resolve.ts";
import type { Entity, Project } from "../project/project.ts";
import { layerRows, rowCondition, rowOverrides } from "../project/overrides.ts";
import { isStale, localizedFields, rowTranslations, sourceText } from "../project/translations.ts";
import { validate } from "../project/validate.ts";
import { variantFileCounts } from "../export/json.ts";
import { variantsOf } from "../export/variants.ts";

export interface VariantValueJson {
  value: string;
  state: "active" | "deprecated";
  /** A deprecated value's retire-after date (YYYY-MM-DD). */
  retireAfter?: string;
  /** Past its retire-after date: a reminder, as Sapwood never retires anything by itself. */
  due?: true;
  /** Overrides that name it: override columns' cells and override rows. */
  overrides: number;
  /** Entities that exist only there. */
  onlyHere: number;
  /** For a locale other than the base: its translations, as the translator files count them. */
  translations?: { done: number; stale: number; missing: number };
}

export interface DimensionJson {
  name: string;
  ordered: boolean;
  /** The locale dimension: its base, whose text is the source. */
  base?: string;
  values: VariantValueJson[];
  /** Values retired, oldest first: gone from the data. */
  retired: string[];
}

export interface VariantsJson {
  dimensions: DimensionJson[];
  /** How many variants the export writes (§15.7): one per combination of the values, locale aside. 0 without such dimensions. */
  variants: number;
  /** For each pack, how many distinct files its data resolves to across them; [] without variants. */
  files: { pack: string; files: number }[];
}

/** Which of a dimension's values a condition names: the value it's limited to, or a bound's. */
function named(schema: ResolvedSchema, c: Condition): { dim: string; value: string }[] {
  const out: { dim: string; value: string }[] = [];
  for (const [dim, value] of Object.entries(c.is)) out.push({ dim, value });
  for (const [dim, r] of Object.entries(rangesOf(c))) {
    const d = schema.dimensions.find((x) => x.name === dim);
    if (!d) continue;
    if (r.from !== undefined) out.push({ dim, value: d.values[r.from]! });
    if (r.until !== undefined) out.push({ dim, value: d.values[r.until]! });
  }
  return out;
}

/** The one value of a dimension a condition holds for, if it's limited to one. */
function onlyValue(schema: ResolvedSchema, c: Condition, dim: string): string | null {
  const v = c.is[dim];
  if (v !== undefined) return v;
  const r = rangesOf(c)[dim];
  const d = schema.dimensions.find((x) => x.name === dim);
  if (!r || !d) return null;
  const held = d.values.slice(r.from ?? 0, r.until ?? d.values.length);
  return held.length === 1 ? held[0]! : null;
}

/** The variants page's read: `today` (YYYY-MM-DD) says which retire-after dates have passed. */
export function variantsJson(project: Project, opts: { today?: string } = {}): VariantsJson {
  const schema = project.schema;
  const today = opts.today ?? new Date().toISOString().slice(0, 10);
  const entities = validate(project).projection.entities;

  // Overrides naming each value, and each entity's rows' conditions.
  const overrides = new Map<string, number>(); // `${dim}|${value}`
  const count = (c: Condition) => {
    for (const n of named(schema, c)) overrides.set(`${n.dim}|${n.value}`, (overrides.get(`${n.dim}|${n.value}`) ?? 0) + 1);
  };
  const where = new Map<string, (Condition | null)[]>(); // type|id → each row's condition, null: plain
  for (const e of entities) {
    if (!e.active || e.id === null) continue;
    let c: Condition | null = null;
    if (e.cond !== undefined) {
      const r = rowCondition(schema, e.cond);
      if ("condition" in r) (c = r.condition), count(c);
    }
    (where.get(`${e.type}|${e.id}`) ?? where.set(`${e.type}|${e.id}`, []).get(`${e.type}|${e.id}`)!).push(c);
    if (schema.dimensions.length) for (const o of rowOverrides(project, e.at.sheet, e.at.row, e.type)) count(o.condition);
  }
  const onlyHere = new Map<string, number>();
  for (const conds of where.values()) {
    if (conds.some((c) => c === null)) continue;
    for (const d of schema.dimensions) {
      const vs = new Set(conds.map((c) => onlyValue(schema, c!, d.name)));
      if (vs.size === 1 && !vs.has(null)) {
        const k = `${d.name}|${[...vs][0]}`;
        onlyHere.set(k, (onlyHere.get(k) ?? 0) + 1);
      }
    }
  }

  const value = (dim: string, v: string, dep: Map<string, { retireAfter?: string }>): VariantValueJson => {
    const out: VariantValueJson = { value: v, state: dep.has(v) ? "deprecated" : "active", overrides: overrides.get(`${dim}|${v}`) ?? 0, onlyHere: onlyHere.get(`${dim}|${v}`) ?? 0 };
    const at = dep.get(v)?.retireAfter;
    if (at !== undefined) {
      out.retireAfter = at;
      if (at < today) out.due = true;
    }
    return out;
  };
  const dimensions: DimensionJson[] = [];
  const loc = schema.locale;
  if (loc) {
    const counts = translationCounts(project, entities);
    dimensions.push({
      name: "locale",
      ordered: false,
      base: loc.base,
      values: loc.values.map((v) => ({ ...value("locale", v, loc.deprecated), ...(v === loc.base ? {} : { translations: counts.get(v)! }) })),
      retired: loc.retired,
    });
  }
  for (const d of schema.dimensions) dimensions.push({ name: d.name, ordered: d.ordered, values: d.values.map((v) => value(d.name, v, d.deprecated)), retired: d.retired });
  // Locale first, as the schema usually has it; then the others in the schema's order.
  const order = new Map(schema.schema.dimensions.map((d, i) => [d.name, i]));
  dimensions.sort((a, b) => (order.get(a.name) ?? 0) - (order.get(b.name) ?? 0));
  return { dimensions, variants: variantsOf(schema)?.length ?? 0, files: variantFileCounts(project) ?? [] };
}

/** Each locale other than the base: its translations done, stale and missing, over every active entity's localized text. */
function translationCounts(project: Project, entities: readonly Entity[]): Map<string, { done: number; stale: number; missing: number }> {
  const loc = project.schema.locale!;
  const out = new Map(loc.others.map((l) => [l, { done: 0, stale: 0, missing: 0 }]));
  const localized = new Map<string, ReadonlySet<string>>();
  const layers = layerRows(project.schema, entities); // override rows' text isn't translated apart, yet
  for (const e of entities) {
    if (!e.active || e.id === null || layers.has(e)) continue;
    const mine = localized.get(e.type) ?? localized.set(e.type, localizedFields(project, e.type)).get(e.type)!;
    if (!mine.size) continue;
    const trs = rowTranslations(project, e.at.sheet, e.at.row, e.type);
    for (const f of project.schema.types.get(e.type)!.fields) {
      if (!mine.has(f.def.id)) continue;
      const value = e.fields.get(f.def.name)?.value;
      if (sourceText(value) === "") continue;
      for (const l of loc.others) {
        const tr = trs.find((x) => x.field.id === f.def.id && x.locale === l);
        const c = out.get(l)!;
        if (!tr || tr.text === null || tr.text === "") c.missing++;
        else if (isStale(tr, value)) c.stale++;
        else c.done++;
      }
    }
  }
  return out;
}
