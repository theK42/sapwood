// For forms (DESIGN §9.3), what a project held here gives: the entity on a row, where a new
// entity goes (the placement rules of §9.3), and the entity page's list. The form itself core
// works out (api/form.ts), through the source. Apart from React, so it's tested in Node.

import {
  ApiError, numberToCol, validate, valueJson,
  type Entity, type FieldDef, type Issue, type Location, type PackId, type Project, type SheetId, type RowId,
} from "@thek42/sapwood-core";

/** The entity whose row this is, active or commented out; null for any other row. */
export function entityAt(project: Project, sheet: SheetId, row: RowId): Entity | null {
  return project.rowView(sheet, row)?.entity ?? null;
}

/** Where a new entity of a type may go in a pack (§9.3): the sheet to use, or the ones to pick from. */
export interface Placing {
  /** Data sheets in the pack with a row of the type, active or commented out. */
  sheets: { id: SheetId; name: string }[];
  /** The data sheet named after the type, and whether it's there yet (if not, it's made). */
  typeNamed: { name: string; exists: boolean; id?: SheetId };
  /** The sheet used when nobody picks: the only one with the type, or the type-named one. */
  default: string;
  /** Several sheets have the type, so the user picks. */
  pick: boolean;
}

export function placing(project: Project, type: string, pack: PackId): Placing {
  const wb = project.wb;
  const ids = new Set<SheetId>();
  for (const e of project.project().entities) if (e.type === type && e.pack === pack) ids.add(e.at.sheet);
  const sheets = [...wb.sheets.values()].filter((s) => s.pack === pack && s.kind === "data" && ids.has(s.id)).map((s) => ({ id: s.id, name: s.name }));
  const named = [...wb.sheets.values()].find((s) => s.pack === pack && s.name === type);
  const typeNamed = named ? { name: type, exists: true, id: named.id } : { name: type, exists: false };
  return { sheets, typeNamed, default: sheets.length === 1 ? sheets[0]!.name : type, pick: sheets.length > 1 };
}

/** A message for a write the API refused, or null when it isn't one of those. */
export function refusal(e: unknown): string | null {
  return e instanceof ApiError ? e.message : null;
}

/** One entity in the entity page's list. */
export interface ListedEntity {
  id: string | null;
  at: { sheet: SheetId; row: RowId };
  /** "Enemies", or "level1 / Enemies" outside the root pack. */
  where: string;
  active: boolean;
  errors: number;
  warnings: number;
}

/**
 * The entities of a type, in pack-tree order, with their issue counts; those whose ID or
 * sheet holds the search text (any case), when there is one.
 */
export function entityList(project: Project, type: string, search = "", issues: readonly Issue[] = validate(project).issues): ListedEntity[] {
  const count = new Map<string, { errors: number; warnings: number }>();
  for (const i of issues) {
    if (!i.at) continue;
    const k = `${i.at.sheet}|${i.at.row}`;
    const c = count.get(k) ?? { errors: 0, warnings: 0 };
    if (i.level === "error") c.errors++;
    else c.warnings++;
    count.set(k, c);
  }
  const q = search.trim().toLowerCase();
  const wb = project.wb;
  const out: ListedEntity[] = [];
  for (const e of project.project().entities) {
    if (e.type !== type) continue;
    const sheet = wb.sheet(e.at.sheet).name;
    const where = e.pack === wb.root ? sheet : `${wb.packName(e.pack)} / ${sheet}`;
    if (q && !(e.id ?? "").toLowerCase().includes(q) && !where.toLowerCase().includes(q)) continue;
    const c = count.get(`${e.at.sheet}|${e.at.row}`);
    out.push({ id: e.id, at: { sheet: e.at.sheet, row: e.at.row }, where, active: e.active, errors: c?.errors ?? 0, warnings: c?.warnings ?? 0 });
  }
  return out;
}

/** "a Weapon", "an Enemy": by the first letter, which is right for type names nearly always. */
export const aOrAn = (word: string): string => `${/^[aeiou]/i.test(word) ? "an" : "a"} ${word}`;
