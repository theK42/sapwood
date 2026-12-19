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

import type { ColId } from "../formula/model.ts";

import { type FieldDef } from "../schema/model.ts";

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
