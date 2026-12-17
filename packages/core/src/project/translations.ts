// Translations (DESIGN §15.4, §15.5): a localized field's text in each locale other than the
// base, each in a column of its own on the entity's sheet (`displayName@fr`, layout.ts).
//
// Each translation remembers what it was translated from: its cell's format holds `$basis`,
// a hash of the base text when the translation was written or last confirmed. If the base
// text changes, the hashes differ and the translation is stale until it's edited or
// confirmed. Kept with the format, the basis is copied, undone, rebased and kept in history
// along with the cell. A translation with no basis (pasted in from elsewhere) is never stale.
//
// A list of text (`list<string>`) is translated whole: each locale's list is JSON in its cell,
// as the field's own cell holds it, and is its text here (`["alpha","beta"]`).

import type { ColId, RowId, SheetId } from "../formula/model.ts";
import { isErr } from "../formula/values.ts";
import { errorText } from "./values.ts";
import { readJson } from "../text.ts";
import { cellKey, type Format } from "../ops/doc.ts";
import { isTranslatable, type FieldDef } from "../schema/model.ts";
import type { ResolvedSchema } from "../schema/resolve.ts";
import { translationColumns } from "./layout.ts";
import type { Project } from "./project.ts";

/** The format key that holds a translation's basis. */
export const BASIS = "$basis";

/**
 * What a base text is remembered as: a 64-bit hash of its UTF-16 code units, as 16 hex digits.
 * It only tells whether the text changed, so it needn't be cryptographic; it's read for every
 * row a check or a query passes, so it must be fast (SHA-256 in JS took 5 µs a text). Two
 * 32-bit multiply-xor lanes mixed at the end (as cyrb53 is).
 */
export function basisOf(text: string): string {
  // A row's translations are checked one after another against the same base: hash it once.
  if (text !== lastText) {
    lastText = text;
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 2654435761);
      h2 = Math.imul(h2 ^ c, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    lastBasis = (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
  }
  return lastBasis;
}
let lastText: string | undefined;
let lastBasis = "";

/** A field's base value as the text a translator works from: a list as JSON. */
export function sourceText(value: unknown): string {
  return value === undefined || value === null ? "" : typeof value === "string" ? value : Array.isArray(value) ? JSON.stringify(value) : String(value);
}

/**
 * A translation's text as the field's value: the text itself, or for a list of text its
 * list. Undefined where a list's text isn't a JSON list of text (validation says so).
 */
export function translationValue(def: FieldDef, text: string): string | string[] | undefined {
  if (def.type.kind === "string") return text;
  let j: unknown;
  try {
    j = readJson(text);
  } catch {
    return undefined;
  }
  return Array.isArray(j) && j.every((x) => typeof x === "string") ? j : undefined;
}

export interface Translation {
  field: FieldDef;
  locale: string;
  col: ColId;
  /** The text, or null where the cell is blank (no translation: the fallback shows). */
  text: string | null;
  /** The cell's value is an error (a formula's): its message. */
  error?: string;
  formula: boolean;
  /** The hash of the base text it was made from, or null if not known. */
  basis: string | null;
}

/** A format with its basis set to `basis` (null: taken out), other keys as they were. */
export function withBasis(format: Format | null | undefined, basis: string | null): Format | null {
  const out: Format = { ...(format ?? {}) };
  if (basis === null) delete out[BASIS];
  else out[BASIS] = basis;
  return Object.keys(out).length ? out : null;
}

/**
 * A type's localized fields, by field ID (§15.5): those declared to vary by locale, and any
 * other text with a translation column on some sheet. Translator files and exports cover them.
 */
export function localizedFields(project: Project, type: string): ReadonlySet<string> {
  const schema = project.schema;
  const t = schema.types.get(type);
  const out = new Set<string>();
  if (!t || !schema.locale) return out;
  for (const f of t.fields) if (f.def.varies?.includes("locale") && isTranslatable(f.def.type)) out.add(f.def.id);
  for (const doc of project.doc.sheets.values()) if (doc.layouts.has(type)) for (const c of translationColumns(schema, doc, type)) out.add(c.field);
  return out;
}

/** An entity's translations on its row, in its sheet's column order. */
export function rowTranslations(project: Project, sheet: SheetId, row: RowId, type: string): Translation[] {
  const doc = project.doc.sheets.get(sheet);
  const t = project.schema.types.get(type);
  if (!doc || !t) return [];
  const out: Translation[] = [];
  const cols = translationColumns(project.schema, doc, type);
  if (!cols.length) return out;
  let byId = fieldsById.get(t);
  if (!byId) fieldsById.set(t, (byId = new Map(t.fields.map((f) => [f.def.id, f.def]))));
  for (const c of cols) {
    const field = byId.get(c.field)!;
    const cell = project.engine.cellById(sheet, row, c.col);
    const basis = doc.formats.get(cellKey(row, c.col))?.[BASIS];
    const tr: Translation = { field, locale: c.locale!, col: c.col, text: null, formula: cell.formula, basis: typeof basis === "string" ? basis : null };
    if (isErr(cell.value)) tr.error = errorText(cell.value);
    else if (cell.value !== null && cell.value !== "") tr.text = sourceText(cell.value);
    out.push(tr);
  }
  return out;
}

const fieldsById = new WeakMap<object, Map<string, FieldDef>>();

/** Whether a translation was made from other text than the base's now. */
export const isStale = (tr: Translation, base: unknown): boolean => tr.text !== null && tr.basis !== null && tr.basis !== basisOf(sourceText(base));

/**
 * A field's text in a locale, through its fallbacks (§15.5): the first of the locale's chain
 * with a translation, else the base. `texts` holds the entity's translations by locale.
 */
export function resolveText<T>(schema: ResolvedSchema, locale: string, base: T | null, texts: ReadonlyMap<string, T>): T | null {
  for (const l of schema.locale?.chain.get(locale) ?? [locale]) {
    if (l === schema.locale?.base) return base;
    const t = texts.get(l);
    if (t !== undefined) return t;
  }
  return base;
}
