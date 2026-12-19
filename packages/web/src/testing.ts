// For the web app's tests: a project held here, in the Rust core as WebAssembly (testCore.ts),
// as a local source holds it; with grids of its sheets, and edits made as the app makes them,
// by patches.

import { docFromLines, docLines, type Doc, type Op, type Patch, type ProjectDef, type SheetEdit, type SheetId } from "@thek42/sapwood-core";
import { RustSapwood, rustProjectDoc, type RustDoc } from "@thek42/sapwood-core/wasm";
import "./testCore.ts";
import { core } from "./core.ts";
import { SheetGrid } from "./grid.ts";
import type { LocalSource } from "./head.ts";
import { HeldView } from "./local.ts";
import type { Outline, Reads, SheetRows } from "./view.ts";

export class Held implements LocalSource {
  held: RustSapwood;
  private at = 0;
  private readonly view = new HeldView(() => ({ s: this.held, at: this.at }));
  private readonly listeners = new Set<() => void>();

  /** A project held here, from another's state (one loaded, say) or a document; `salt` as the project's. */
  constructor(p: RustSapwood | RustDoc | Doc, salt?: string) {
    const doc = p instanceof RustSapwood ? p.state : "lines" in p ? p : core().Doc.fromLines([...docLines(p)]);
    this.held = new RustSapwood(core(), doc, salt ?? (p instanceof RustSapwood ? p.idSalt : ""));
  }

  get outline(): Outline {
    return this.view.outline;
  }
  get reads(): Reads {
    return this.view.reads;
  }
  sheetRows(sheet: SheetId): SheetRows {
    return this.view.sheetRows(sheet);
  }
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Its document, read into this core's. */
  get doc(): Doc {
    return docFromLines(this.held.state.lines());
  }
  /** A sheet's ID by its name. */
  sheetId(name: string): SheetId {
    return this.outline.project.sheetId(name);
  }
  /** A sheet as the grid shows it now, by its name. */
  grid(name: string): SheetGrid {
    const id = this.sheetId(name);
    return new SheetGrid(this.outline.project, id, { rows: this.sheetRows(id), counts: this.outline.counts?.sheets[id] ?? [0, 0], whole: this.held });
  }

  /** Patches, as the app applies them: the ops. */
  apply(patches: Patch[]): { ops: Op[] } {
    try {
      return { ops: this.held.apply(patches).ops };
    } finally {
      this.at++;
      for (const fn of this.listeners) fn();
    }
  }
  /** A grid edit on a sheet, by its name, as the app sends it: a `sheet` patch. */
  edit(name: string, edit: SheetEdit): { ops: Op[] } {
    const wb = this.outline.project.wb;
    return this.apply([{ op: "sheet", sheet: name, pack: wb.packName(wb.sheet(this.sheetId(name)).pack), edit }]);
  }
}

/** A project held here. */
export const held = (p: RustSapwood | RustDoc | Doc, salt?: string): Held => new Held(p, salt);

/** A new project, as `init` makes one, in the Rust core as WebAssembly: what a server holds, for a test's stand-in. */
export const load = (schemaYaml: string, def: ProjectDef | string, salt = ""): RustSapwood => new RustSapwood(core(), rustProjectDoc(core(), schemaYaml, def), salt);
