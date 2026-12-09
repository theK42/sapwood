// Translations (DESIGN §15.4, §15.5): a localized field's text in each locale other than the
// base, each in a column of its own on the entity's sheet (`displayName@fr`, layout.ts).
//
// Each translation remembers what it was translated from: its cell's format holds `$basis`,
// a hash of the base text when the translation was written or last confirmed. If the base
// text changes, the hashes differ and the translation is stale until it's edited or
// confirmed. Kept with the format, the basis is copied, undone, rebased and kept in history
// along with the cell. A translation with no basis (pasted in from elsewhere) is never stale.

import type { ColId, RowId, SheetId } from "../formula/model.ts";
import { isErr } from "../formula/values.ts";
import { errorText } from "./values.ts";
import { sha256 } from "../export/sha256.ts";
import { cellKey, type Format } from "../ops/doc.ts";
import type { FieldDef } from "../schema/model.ts";
import type { ResolvedSchema } from "../schema/resolve.ts";
import { translationColumns } from "./layout.ts";
import type { Project } from "./project.ts";

/** The format key that holds a translation's basis. */
export const BASIS = "$basis";

/** What a base text is remembered as: a short hash of it. */
export function basisOf(text: string): string {
  return sha256(text).slice(0, 16);
}

/** A field's base value as the text a translator works from. */
export function sourceText(value: unknown): string {
  return value === undefined || value === null ? "" : typeof value === "string" ? value : String(value);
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

/** An entity's translations on its row, in its sheet's column order. */
export function rowTranslations(project: Project, sheet: SheetId, row: RowId, type: string): Translation[] {
  const doc = project.doc.sheets.get(sheet);
  const t = project.schema.types.get(type);
  if (!doc || !t) return [];
  const out: Translation[] = [];
  for (const c of translationColumns(project.schema, doc, type)) {
    const field = t.fields.find((f) => f.def.id === c.field)!.def;
    const cell = project.engine.cellById(sheet, row, c.col);
    const basis = doc.formats.get(cellKey(row, c.col))?.[BASIS];
    const tr: Translation = { field, locale: c.locale!, col: c.col, text: null, formula: cell.formula, basis: typeof basis === "string" ? basis : null };
    if (isErr(cell.value)) tr.error = errorText(cell.value);
    else if (cell.value !== null && cell.value !== "") tr.text = sourceText(cell.value);
    out.push(tr);
  }
  return out;
}

/** Whether a translation was made from other text than the base's now. */
export const isStale = (tr: Translation, base: unknown): boolean => tr.text !== null && tr.basis !== null && tr.basis !== basisOf(sourceText(base));

/**
 * A field's text in a locale, through its fallbacks (§15.5): the first of the locale's chain
 * with a translation, else the base. `texts` holds the entity's translations by locale.
 */
export function resolveText(schema: ResolvedSchema, locale: string, base: string | null, texts: ReadonlyMap<string, string>): string | null {
  for (const l of schema.locale?.chain.get(locale) ?? [locale]) {
    if (l === schema.locale?.base) return base;
    const t = texts.get(l);
    if (t !== undefined) return t;
  }
  return base;
}
