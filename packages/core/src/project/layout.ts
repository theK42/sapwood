// Layouts (DESIGN §6.3, §6.4, §5.6): for one sheet and one type, which column holds
// which field. Column A is the type and column B the ID; layouts cover column C onward.
//
// A column holds one of:
//  - a whole field (`cooldown`), including lists, structs and unions as JSON;
//  - one sub-field of a flattened struct (`price.amount`);
//  - one element of a list spread over repeated columns (`projectiles[0]`);
//  - a localized field's text in one locale other than the base (`displayName@fr`, §15.5);
//  - a field's override where a condition holds (`damage@ios`, `next@clientVersion>=1.4`, §15.2).
//
// Translation and override columns are read apart: `sheetLayout` leaves them out, so
// everything that reads a field's value (entities, formulas, validation) reads its base.
//
// Layouts are stored against stable IDs: columns by column ID and fields by field ID,
// so moving columns or renaming fields never breaks them.

import type { ColId } from "../formula/model.ts";
import { liveIds, type SheetDoc } from "../ops/doc.ts";
import { parseCondition, formatCondition, isEverywhere, type Condition } from "../schema/condition.ts";
import { isTranslatable, type FieldDef } from "../schema/model.ts";
import type { ResolvedSchema, ResolvedType } from "../schema/resolve.ts";

export interface LayoutColumn {
  col: ColId;
  /** Top-level field, by stable ID. */
  field: string;
  /** Struct sub-fields, by stable ID, outermost first. Empty for a whole field. */
  path: string[];
  /** Element of a repeated-column list. */
  index?: number;
  /** A translation: the field's text in this locale (never the base). */
  locale?: string;
  /** An override: the field's value where this condition holds, as written (`ios clientVersion>=1.4`). */
  condition?: string;
}

export const isTranslation = (c: LayoutColumn): boolean => c.locale !== undefined;
export const isOverride = (c: LayoutColumn): boolean => c.condition !== undefined;
/** A translation or an override: a column read apart from the field's own. */
export const isOverlay = (c: LayoutColumn): boolean => c.locale !== undefined || c.condition !== undefined;

export type Layout = LayoutColumn[];

/** One column of a layout as written: `cooldown`, `price.amount`, `projectiles[2]`. */
export interface ColumnSpecError {
  spec: string;
  message: string;
}

/**
 * Turn column specs (field names as people write them) into layout entries against
 * field IDs. `cols` are the column IDs for C, D, E… in order.
 */
export function buildLayout(
  schema: ResolvedSchema,
  type: ResolvedType,
  specs: readonly string[],
  cols: readonly ColId[],
): { layout: Layout; errors: ColumnSpecError[] } {
  const layout: Layout = [];
  const errors: ColumnSpecError[] = [];
  const seen = new Set<string>();
  specs.forEach((spec, i) => {
    if (spec === "") return; // a deliberately unmapped (scratch) column
    if (cols[i] === undefined) return; // the sheet doesn't have this column yet
    const m = /^([A-Za-z_]\w*)((?:\.[A-Za-z_]\w*)*)(?:\[(\d+)\])?(?:@(.*))?$/.exec(spec.trim());
    if (!m) return errors.push({ spec, message: `"${spec}" isn't a column: write field, field.sub, field[0], field@locale or field@condition` });
    const [, name, rest, idx, after] = m;
    const top = type.fieldByName.get(name!);
    if (!top) return errors.push({ spec, message: `${type.def.name} has no field "${name}"` });
    if (after !== undefined && !isLocaleSpec(schema, top.def, after)) {
      if (rest || idx !== undefined) return errors.push({ spec, message: `"${spec}": an override is of a whole field, such as ${name}@${after}` });
      const o = readOverride(schema, top.def, after);
      if ("error" in o) return errors.push({ spec, message: `${name}@${after.trim()}: ${o.error}` });
      const key = `${top.def.id}@${o.text}`;
      if (seen.has(key)) return errors.push({ spec, message: `"${spec}" appears twice` });
      seen.add(key);
      return layout.push({ col: cols[i]!, field: top.def.id, path: [], condition: o.text });
    }
    const locale = after;
    if (locale !== undefined) {
      if (rest || idx !== undefined) return errors.push({ spec, message: `"${spec}": a translation is of a whole field, such as ${name}@${locale}` });
      const why = translationProblem(schema, top.def, locale);
      if (why) return errors.push({ spec, message: why });
      const key = `${top.def.id}@${locale}`;
      if (seen.has(key)) return errors.push({ spec, message: `"${spec}" appears twice` });
      seen.add(key);
      return layout.push({ col: cols[i]!, field: top.def.id, path: [], locale });
    }
    let def: FieldDef = top.def;
    const path: string[] = [];
    for (const sub of (rest ?? "").split(".").filter(Boolean)) {
      if (def.type.kind !== "struct") return errors.push({ spec, message: `"${def.name}" isn't a struct, so it has no "${sub}"` });
      const s = schema.structs.get(def.type.name);
      const f = s?.fields.find((x) => x.name === sub);
      if (!f) return errors.push({ spec, message: `${def.type.name} has no field "${sub}"` });
      path.push(f.id);
      def = f;
    }
    if (idx !== undefined && def.type.kind !== "list") return errors.push({ spec, message: `"${def.name}" isn't a list, so it can't be spread over columns` });
    if (idx !== undefined && path.length) return errors.push({ spec, message: "Lists inside flattened structs can't be spread over columns" });
    const key = `${top.def.id}/${path.join("/")}/${idx ?? ""}`;
    if (seen.has(key)) return errors.push({ spec, message: `"${spec}" appears twice` });
    seen.add(key);
    const col: LayoutColumn = { col: cols[i]!, field: top.def.id, path };
    if (idx !== undefined) col.index = Number(idx);
    layout.push(col);
  });
  // A field can be one whole column, or split, but not both.
  const whole = new Set(layout.filter((c) => !c.path.length && c.index === undefined && !isOverlay(c)).map((c) => c.field));
  for (const c of layout)
    if ((c.path.length || c.index !== undefined) && whole.has(c.field)) {
      const name = type.fields.find((f) => f.def.id === c.field)!.def.name;
      errors.push({ spec: name, message: `"${name}" has a whole column and split columns` });
      whole.delete(c.field);
    }
  return { layout, errors };
}

/** Each column of a layout, as written: `cooldown`, `price.amount`, `projectiles[0]`. */
export function columnSpecs(schema: ResolvedSchema, type: ResolvedType, layout: Layout): Map<ColId, string> {
  const out = new Map<ColId, string>();
  for (const c of layout) {
    let def = type.fields.find((f) => f.def.id === c.field)?.def;
    if (!def) continue;
    let spec = def.name;
    for (const id of c.path) {
      const f: FieldDef | undefined = def!.type.kind === "struct" ? schema.structs.get(def!.type.name)?.fields.find((x) => x.id === id) : undefined;
      if (!f) break;
      spec += `.${f.name}`;
      def = f;
    }
    out.set(c.col, c.locale !== undefined ? `${spec}@${c.locale}` : c.condition !== undefined ? `${spec}@${c.condition}` : c.index === undefined ? spec : `${spec}[${c.index}]`);
  }
  return out;
}

/** Why a field can't have a column for `locale`, or null if it can. */
export function translationProblem(schema: ResolvedSchema, def: FieldDef, locale: string): string | null {
  const loc = schema.locale;
  if (!loc) return "The schema declares no locales";
  if (!isTranslatable(def.type)) return `Only text and lists of text are translated: ${def.name} is ${/^[aeiou]/.test(def.type.kind) ? "an" : "a"} ${def.type.kind}`;
  if (locale === loc.base) return `${locale} is the base locale: its text is in ${def.name}'s own column`;
  if (!loc.others.includes(locale)) return `"${locale}" isn't one of the schema's locales (${loc.values.join(", ")})`;
  return null;
}

/**
 * Whether `field@x` is a translation rather than an override: x is a locale, or looks like
 * one (a bare word that's no dimension's value) and the field is text that can be translated.
 */
export function isLocaleSpec(schema: ResolvedSchema, def: FieldDef, x: string): boolean {
  if (schema.locale?.values.includes(x)) return true;
  if (schema.dimensionOf.has(x.trim()) || /[\s<>=≥]/.test(x)) return false;
  return isTranslatable(def.type) && schema.locale !== null && schema.dimensions.length === 0 && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(x);
}

/** An override's condition for a field, as it's written (`ios clientVersion>=1.4`), or why it's no condition. */
export function readOverride(schema: ResolvedSchema, def: FieldDef, text: string): { text: string; condition: Condition } | { error: string } {
  const r = parseCondition(schema, text);
  if ("error" in r) return r;
  if (isEverywhere(r.condition)) {
    const d = schema.dimensions[0];
    return { error: `name where it holds, as in ${def.name}@${d ? (d.ordered ? `${d.name}>=${d.values.at(-1)}` : d.values[0]) : "ios"}` };
  }
  return { text: formatCondition(schema, r.condition), condition: r.condition };
}

/** A column a field's declared dimensions call for (§15.2): a translation, or an override for one value. */
export interface DeclaredColumn {
  field: string;
  locale?: string;
  condition?: string;
}

/** The columns a type's declarations (`varies`) call for on each of its sheets, field by field. */
export function declaredColumns(schema: ResolvedSchema, type: ResolvedType): DeclaredColumn[] {
  const out: DeclaredColumn[] = [];
  for (const f of type.fields)
    for (const d of f.def.varies ?? []) {
      if (d === "locale") {
        if (schema.locale && isTranslatable(f.def.type)) for (const l of schema.locale.others) out.push({ field: f.def.id, locale: l });
        continue;
      }
      const dim = schema.dimensions.find((x) => x.name === d);
      if (dim && !dim.ordered) for (const v of dim.values) out.push({ field: f.def.id, condition: formatCondition(schema, { is: { [d]: v } }) });
    }
  return out;
}

/** Whether a layout column is the one a declared column calls for. */
export const isDeclared = (c: LayoutColumn, d: DeclaredColumn): boolean =>
  c.field === d.field && (d.locale !== undefined ? c.locale === d.locale : c.condition === d.condition);

/**
 * How a field sits in a sheet's columns (§6.3, §6.4, §5.6): one whole cell, a struct split
 * into a column per sub-field, or a list spread over `columns` columns. None: no column.
 */
export type FieldColumns = { kind: "whole" } | { kind: "split" } | { kind: "spread"; columns: number } | { kind: "none" };

export function fieldColumns(layout: Layout, field: string): FieldColumns {
  const mine = layout.filter((c) => c.field === field);
  if (!mine.length) return { kind: "none" };
  if (mine.some((c) => c.index !== undefined)) return { kind: "spread", columns: mine.length };
  if (mine.some((c) => c.path.length)) return { kind: "split" };
  return { kind: "whole" };
}

/**
 * The ways a field may sit in columns besides one whole cell: a struct split (each of its
 * fields in a column of its own; one holding a struct, union, list or JSON is a whole cell
 * there), and a list of simple values (not structs, unions, lists or JSON) spread over columns.
 */
export function canSplit(schema: ResolvedSchema, def: FieldDef): boolean {
  return def.type.kind === "struct" && schema.structs.has(def.type.name);
}

export function canSpread(def: FieldDef): boolean {
  const t = def.type;
  return t.kind === "list" && !["struct", "union", "list", "json"].includes(t.of.kind);
}

/** The default layout: every field in schema order, one whole column each (§6.3). */
export const defaultSpecs = (type: ResolvedType): string[] => type.fields.map((f) => f.def.name);

/**
 * The layout in force for `type` on a sheet: its custom layout, or else the default
 * over the sheet's columns from C. Columns that are deleted, or that the sheet doesn't
 * have yet, hold no field; nor do custom columns for fields the type no longer has.
 */
export function sheetLayout(schema: ResolvedSchema, sheet: Pick<SheetDoc, "layouts" | "cols">, type: string): Layout {
  const custom = sheet.layouts.get(type);
  const t = schema.types.get(type);
  if (!t) return [];
  if (custom) {
    // A field the type no longer has (removed, §5.9) holds nothing: its column is scratch.
    const fields = new Set(t.fields.map((f) => f.def.id));
    return custom.filter((c) => !isOverlay(c) && !sheet.cols.dead.has(c.col) && fields.has(c.field));
  }
  return buildLayout(schema, t, defaultSpecs(t), liveIds(sheet.cols).slice(2)).layout;
}

/**
 * The translation columns in force for `type` on a sheet (§15.5): those of its custom layout
 * whose field is still text and whose locale is still one of the schema's, other than the
 * base. The rest hold nothing: their cells are scratch until the locale comes back.
 */
export function translationColumns(schema: ResolvedSchema, sheet: Pick<SheetDoc, "layouts" | "cols">, type: string): Layout {
  const known = overlays(schema, sheet, type);
  if (!known) return [];
  const dead = sheet.cols.dead;
  return dead.size === 0 ? known.translations : known.translations.filter((c) => !dead.has(c.col));
}

/** An override column in force, with its condition read. */
export interface OverrideColumn {
  col: ColId;
  field: string;
  /** As written: `ios clientVersion>=1.4`. */
  text: string;
  condition: Condition;
}

/**
 * The override columns in force for `type` on a sheet (§15.2): those of its custom layout whose
 * condition names values the schema still has. The rest hold nothing: their cells are scratch
 * until the schema has those values again.
 */
export function overrideColumns(schema: ResolvedSchema, sheet: Pick<SheetDoc, "layouts" | "cols">, type: string): readonly OverrideColumn[] {
  const known = overlays(schema, sheet, type);
  if (!known) return [];
  const dead = sheet.cols.dead;
  return dead.size === 0 ? known.overrides : known.overrides.filter((c) => !dead.has(c.col));
}

/** Read for every row: worked out once per layout and schema (a layout is replaced, never changed). */
function overlays(schema: ResolvedSchema, sheet: Pick<SheetDoc, "layouts">, type: string): Overlays | null {
  const custom = sheet.layouts.get(type);
  const t = schema.types.get(type);
  if (!custom || !t) return null;
  let known = validOverlays.get(custom);
  if (known?.schema === schema) return known;
  const def = (id: string) => t.fields.find((x) => x.def.id === id)?.def;
  const translations: LayoutColumn[] = [];
  const overrides: OverrideColumn[] = [];
  for (const c of custom) {
    const f = def(c.field);
    if (!f) continue;
    if (isTranslation(c) && schema.locale && translationProblem(schema, f, c.locale!) === null) translations.push(c);
    if (isOverride(c)) {
      const o = readOverride(schema, f, c.condition!);
      if (!("error" in o)) overrides.push(Object.freeze({ col: c.col, field: c.field, text: o.text, condition: o.condition }));
    }
  }
  known = { schema, translations: Object.freeze(translations) as Layout, overrides: Object.freeze(overrides) };
  validOverlays.set(custom, known);
  return known;
}
interface Overlays {
  schema: ResolvedSchema;
  translations: Layout;
  overrides: readonly OverrideColumn[];
}
const validOverlays = new WeakMap<Layout, Overlays>();

/** The layout, its translation columns and its override columns: what a sheet's header names. */
export const fullLayout = (schema: ResolvedSchema, sheet: Pick<SheetDoc, "layouts" | "cols">, type: string): Layout => [
  ...sheetLayout(schema, sheet, type),
  ...translationColumns(schema, sheet, type),
  ...overrideColumns(schema, sheet, type).map((o): LayoutColumn => ({ col: o.col, field: o.field, path: [], condition: o.text })),
];

/**
 * A custom layout's translation and override columns as they are, valid now or not: kept when
 * the rest of the layout is written again (a field added, a field's columns changed), so a
 * locale or platform taken out of the schema and put back finds its columns where they were.
 */
export function keptOverlays(sheet: Pick<SheetDoc, "layouts" | "cols">, type: string): Layout {
  return (sheet.layouts.get(type) ?? []).filter((c) => isOverlay(c) && !sheet.cols.dead.has(c.col));
}
