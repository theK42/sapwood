// A branch head, read only: what the home page shows when you have no task on the branch.
// Read again when the head moves.

import { docFromJson, Project, type SheetId } from "@thek42/sapwood-core";
import type { Api } from "./api.ts";
import { LocalView, type Outline, type Reads, type SheetRows } from "./view.ts";

/**
 * What the features read from (DESIGN §12.4 step 5): a task's session or a head, held here
 * whole (a local source), or read through the server a window at a time (a server source).
 */
export interface Source {
  /** The whole project, when it's held here; null when it's read through the server. */
  readonly project: Project | null;
  readonly outline: Outline;
  sheetRows(sheet: SheetId): SheetRows;
  /** Everything else the features read. */
  readonly reads: Reads;
  subscribe(fn: () => void): () => void;
}

/** A source holding the whole project: what the features not yet read through the outline and rows need. */
export type LocalSource = Source & { readonly project: Project };

export const isLocal = (s: Source | null): s is LocalSource => s !== null && s.project !== null;

export class HeadView implements LocalSource {
  project: Project;
  private readonly view = new LocalView(() => this.project);
  readonly branch: string;
  private readonly api: Pick<Api, "headDoc">;
  private readonly listeners = new Set<() => void>();
  private loading: Promise<void> | null = null;
  private again = false;

  private constructor(api: Pick<Api, "headDoc">, branch: string, project: Project) {
    this.api = api;
    this.branch = branch;
    this.project = project;
  }

  static async open(api: Pick<Api, "headDoc">, branch: string): Promise<HeadView> {
    return new HeadView(api, branch, Project.fromDoc(docFromJson((await api.headDoc(branch)).doc)));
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
        this.project = Project.fromDoc(docFromJson((await this.api.headDoc(this.branch)).doc));
        for (const fn of this.listeners) fn();
      } while (this.again);
    })().finally(() => (this.loading = null));
    return this.loading;
  }
}
