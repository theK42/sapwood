// Layouts (DESIGN §6.3, §6.4, §5.6): for one sheet and one type, which column holds
// which field. Column A is the type and column B the ID; layouts cover column C onward.
//
// A column holds one of:
//  - a whole field (`cooldown`), including lists, structs and unions as JSON;
//  - one sub-field of a flattened struct (`price.amount`);
//  - one element of a list spread over repeated columns (`projectiles[0]`);
//  - a localized field's text in one locale other than the base (`displayName@fr`, §15.5).
//
// Translation columns are read apart: `sheetLayout` leaves them out, so everything that
// reads a field's value (entities, formulas, validation) reads the base locale's column.
//
// Layouts are stored against stable IDs: columns by column ID and fields by field ID,
// so moving columns or renaming fields never breaks them.

import type { ColId } from "../formula/model.ts";
import { liveIds, type SheetDoc } from "../ops/doc.ts";
import type { FieldDef } from "../schema/model.ts";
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
}

export const isTranslation = (c: LayoutColumn): boolean => c.locale !== undefined;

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
    const m = /^([A-Za-z_]\w*)((?:\.[A-Za-z_]\w*)*)(?:\[(\d+)\])?(?:@([A-Za-z0-9][A-Za-z0-9_-]*))?$/.exec(spec.trim());
    if (!m) return errors.push({ spec, message: `"${spec}" isn't a column: write field, field.sub, field[0] or field@locale` });
    const [, name, rest, idx, locale] = m;
    const top = type.fieldByName.get(name!);
    if (!top) return errors.push({ spec, message: `${type.def.name} has no field "${name}"` });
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
  const whole = new Set(layout.filter((c) => !c.path.length && c.index === undefined && !isTranslation(c)).map((c) => c.field));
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
    out.set(c.col, c.locale !== undefined ? `${spec}@${c.locale}` : c.index === undefined ? spec : `${spec}[${c.index}]`);
  }
  return out;
}

/** Why a field can't have a column for `locale`, or null if it can. */
export function translationProblem(schema: ResolvedSchema, def: FieldDef, locale: string): string | null {
  if (!def.varies?.includes("locale")) return `"${def.name}" isn't localized: add varies: [locale] to it in the schema`;
  const loc = schema.locale;
  if (!loc) return "The schema declares no locales";
  if (locale === loc.base) return `${locale} is the base locale: its text is in ${def.name}'s own column`;
  if (!loc.others.includes(locale)) return `"${locale}" isn't one of the schema's locales (${loc.values.join(", ")})`;
  return null;
}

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
    return custom.filter((c) => !isTranslation(c) && !sheet.cols.dead.has(c.col) && fields.has(c.field));
  }
  return buildLayout(schema, t, defaultSpecs(t), liveIds(sheet.cols).slice(2)).layout;
}

/**
 * The translation columns in force for `type` on a sheet (§15.5): those of its custom layout
 * whose field is still localized and whose locale is still one of the schema's, other than
 * the base. The rest hold nothing: their cells are scratch until the locale comes back.
 */
export function translationColumns(schema: ResolvedSchema, sheet: Pick<SheetDoc, "layouts" | "cols">, type: string): Layout {
  const custom = sheet.layouts.get(type);
  const t = schema.types.get(type);
  if (!custom || !t || !schema.locale) return [];
  // Read for every row: worked out once per layout and schema (a layout is replaced, never changed).
  let known = validTranslations.get(custom);
  if (known?.schema !== schema) {
    known = {
      schema,
      cols: Object.freeze(custom.filter((c) => {
        if (!isTranslation(c)) return false;
        const f = t.fields.find((x) => x.def.id === c.field);
        return !!f && translationProblem(schema, f.def, c.locale!) === null;
      })) as Layout,
    };
    validTranslations.set(custom, known);
  }
  const dead = sheet.cols.dead;
  return dead.size === 0 ? known.cols : known.cols.filter((c) => !dead.has(c.col));
}
const validTranslations = new WeakMap<Layout, { schema: ResolvedSchema; cols: Layout }>();

/** The layout and its translation columns: what a sheet's header names. */
export const fullLayout = (schema: ResolvedSchema, sheet: Pick<SheetDoc, "layouts" | "cols">, type: string): Layout => [
  ...sheetLayout(schema, sheet, type),
  ...translationColumns(schema, sheet, type),
];

/**
 * A custom layout's translation columns as they are, valid now or not: kept when the rest of
 * the layout is written again (a field added, a field's columns changed), so a locale taken
 * out of the schema and put back finds its columns where they were.
 */
export function keptTranslations(sheet: Pick<SheetDoc, "layouts" | "cols">, type: string): Layout {
  return (sheet.layouts.get(type) ?? []).filter((c) => isTranslation(c) && !sheet.cols.dead.has(c.col));
}
