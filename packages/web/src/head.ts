// A branch head, read only: what the home page shows when you have no task on the branch.
// Read again when the head moves.

import type { DocJson, SheetId } from "@thek42/sapwood-core";
import { RustSapwood } from "@thek42/sapwood-core/wasm";
import type { Api } from "./api.ts";
import { loadCore } from "./core.ts";
import { HeldView } from "./local.ts";
import type { Outline, Reads, SheetRows } from "./view.ts";

/**
 * What the features read from (DESIGN §12.4 step 5): a task's session or a head, held here
 * whole (a local source), or read through the server a window at a time (a server source).
 */
export interface Source {
  /** The whole project, when it's held here (the Rust core's, as WebAssembly); null when it's read through the server. */
  readonly held: RustSapwood | null;
  readonly outline: Outline;
  sheetRows(sheet: SheetId): SheetRows;
  /** Everything else the features read. */
  readonly reads: Reads;
  subscribe(fn: () => void): () => void;
}

/** A source holding the whole project. */
export type LocalSource = Source & { readonly held: RustSapwood };

export const isLocal = (s: Source | null): s is LocalSource => s !== null && s.held !== null;

/** A project held here, from its document as the server sends it; `salt` goes into the IDs it makes. */
export async function holdDoc(doc: DocJson, salt = ""): Promise<RustSapwood> {
  const c = await loadCore();
  return new RustSapwood(c, c.Doc.fromJson(JSON.stringify(doc)), salt);
}

export class HeadView implements LocalSource {
  held: RustSapwood;
  /** Goes up each time the head is read again. */
  private at = 0;
  private readonly view = new HeldView(() => ({ s: this.held, at: this.at }));
  readonly branch: string;
  private readonly api: Pick<Api, "headDoc">;
  private readonly listeners = new Set<() => void>();
  private loading: Promise<void> | null = null;
  private again = false;

  private constructor(api: Pick<Api, "headDoc">, branch: string, held: RustSapwood) {
    this.api = api;
    this.branch = branch;
    this.held = held;
  }

  static async open(api: Pick<Api, "headDoc">, branch: string): Promise<HeadView> {
    return new HeadView(api, branch, await holdDoc((await api.headDoc(branch)).doc));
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

  /** The head moved: read it again (once more after, if it moves while reading). */
  reload(): Promise<void> {
    if (this.loading) {
      this.again = true;
      return this.loading;
    }
    this.loading = (async () => {
      do {
        this.again = false;
        this.held = await holdDoc((await this.api.headDoc(this.branch)).doc);
        this.at++;
        for (const fn of this.listeners) fn();
      } while (this.again);
    })().finally(() => (this.loading = null));
    return this.loading;
  }
}
