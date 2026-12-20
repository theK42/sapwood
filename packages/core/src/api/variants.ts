// The variants page (DESIGN §15.8): each dimension's values, their states, and what depends
// on each; and the edits it makes (adding a value, deprecating one), as schema changes.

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
