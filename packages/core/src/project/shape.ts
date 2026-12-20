// A document's shape (DESIGN §12.4 step 5): its packs, sheets, rows and columns, layouts and
// schema, to read what it holds without working anything out. What the web shows a project's
// outline from: the Rust core does the rest.

import type { ResolvedSchema } from "../schema/resolve.ts";
import { resolvedSchema, rootPack, type Doc } from "../ops/doc.ts";
import { Workbook, type PackId, type SheetId } from "../formula/model.ts";

export class Shape {
  readonly doc: Doc;
  /** Its packs (experiments' arms among them, under root, as `arm`) and sheets, with their rows and columns by position. */
  readonly wb: Workbook;

  private constructor(doc: Doc, wb: Workbook) {
    this.doc = doc;
    this.wb = wb;
  }

  static of(doc: Doc): Shape {
    const root = rootPack(doc);
    const wb = new Workbook(root);
    wb.packs.clear();
    for (const p of doc.packs.values()) wb.packs.set(p.id, { id: p.id, name: p.name, parent: p.parent });
    for (const x of doc.experiments.values()) for (const a of x.arms) wb.packs.set(a.id, { id: a.id, name: a.id, parent: root, arm: true });
    for (const s of doc.sheets.values()) {
      const w = wb.sheet(wb.addSheet(s.name, s.pack, s.kind, s.id));
      for (const [axis, a] of [[w.rows, s.rows], [w.cols, s.cols]] as const) {
        axis.insertIds(null, a.order);
        if (a.dead.size) axis.killIds([...a.dead]);
      }
    }
    return new Shape(doc, wb);
  }

  get schema(): ResolvedSchema {
    return resolvedSchema(this.doc);
  }

  /** A sheet's ID by its name, in a pack (root if none given). */
  sheetId(name: string, pack: PackId = this.wb.root): SheetId {
    const s = this.wb.findSheet(pack, name);
    if (!s) throw new Error(`No sheet "${name}" in pack ${pack}`);
    return s.id;
  }
}
