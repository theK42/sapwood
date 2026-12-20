// A project's packs and sheets, read from its document: what tests look at of a project's shape,
// whichever core holds it.

import type { Doc, PackDoc, SheetDoc } from "../ops/doc.ts";

/** An axis's IDs, in order, without those deleted. */
export const live = (axis: SheetDoc["rows"]): string[] => axis.order.filter((id) => !axis.dead.has(id));

export interface Book {
  doc: Doc;
  /** In tab order. */
  sheets: SheetDoc[];
  packs: PackDoc[];
  root: string;
  sheet(id: string): SheetDoc;
  /** A sheet's ID by name, in a pack (by name or ID) or anywhere. */
  sheetId(name: string, pack?: string): string;
  /** A pack's ID by name. */
  packId(name: string): string;
  packName(id: string): string;
  /** Each sheet's place in the pack tree's order: the root's sheets, then each pack's, depth first. */
  order(): Map<string, number>;
  /** Whether a pack's entities can refer to another's: it's the pack itself or above it. */
  canReach(from: string, to: string): boolean;
  /** A sheet's live row and column IDs. */
  rows(sheet: string): string[];
  cols(sheet: string): string[];
}

export function book(of: Doc | { doc: Doc }): Book {
  const doc = "packs" in of ? of : of.doc;
  const packs = [...doc.packs.values()];
  const sheets = [...doc.sheets.values()];
  const pack = (name: string) => packs.find((p) => p.id === name || p.name === name);
  const b: Book = {
    doc,
    sheets,
    packs,
    root: packs.find((p) => p.parent === null)!.id,
    sheet: (id) => {
      const s = doc.sheets.get(id);
      if (!s) throw new Error(`No sheet ${id}`);
      return s;
    },
    sheetId: (name, p) => {
      const at = p === undefined ? undefined : pack(p)?.id;
      const s = sheets.find((s) => s.name === name && (at === undefined || s.pack === at));
      if (!s) throw new Error(`No sheet ${name}`);
      return s.id;
    },
    packId: (name) => pack(name)!.id,
    packName: (id) => doc.packs.get(id)!.name,
    order: () => {
      const out = new Map<string, number>();
      const walk = (id: string) => {
        for (const s of sheets) if (s.pack === id) out.set(s.id, out.size);
        for (const p of packs) if (p.parent === id) walk(p.id);
      };
      walk(b.root);
      return out;
    },
    canReach: (from, to) => {
      for (let at: string | null = from; at !== null; at = doc.packs.get(at)?.parent ?? null) if (at === to) return true;
      return false;
    },
    rows: (s) => live(b.sheet(s).rows),
    cols: (s) => live(b.sheet(s).cols),
  };
  return b;
}
