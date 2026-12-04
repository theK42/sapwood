// A server source (DESIGN §12.4 step 5): a head or a task read through the server, for a
// project too large to hold here. The outline (schema, packs, sheets without their rows, with
// counts) comes first; a sheet's rows come a chunk at a time as the grid asks for them, worked
// out by the server with the same core code a local source runs. When the head or the task
// moves on, the outline is read again and the rows on show are read again, those held shown
// meanwhile.
//
// Read only, for now: edits go through the whole project (DESIGN §12.4 step 5, a later piece).

import { docFromJson, Project, type OutlineJson, type RowJson, type SheetId } from "@thek42/sapwood-core";
import type { Api, Place } from "./api.ts";
import type { Source } from "./head.ts";
import { ROWS_CHUNK, type Outline, type SheetRows } from "./view.ts";

type ApiFor = Pick<Api, "outline" | "rows">;

export function serverOutline(json: OutlineJson): Outline {
  const counts = "validating" in json.validation ? null : json.validation;
  return {
    project: Project.fromDoc(docFromJson(json.doc)),
    rows: (sheet) => json.rows[sheet] ?? 0,
    types: json.types,
    counts,
    validating: "validating" in json.validation ? json.validation.validating : null,
  };
}

/** Every sheet's rows, added up: whether a project is too large to hold here. */
export const totalRows = (json: OutlineJson): number => Object.values(json.rows).reduce((n, x) => n + x, 0);

export class ServerSource implements Source {
  readonly project = null;
  outline: Outline;
  /** Goes up each time the outline is read again: rows read before are shown until read again. */
  gen = 0;
  private readonly sheets = new Map<SheetId, ServerRows>();
  private readonly listeners = new Set<() => void>();
  private loading: Promise<void> | null = null;
  private again = false;
  private closed = false;

  readonly api: ApiFor;
  readonly at: Place;

  private constructor(api: ApiFor, at: Place, json: OutlineJson) {
    this.api = api;
    this.at = at;
    this.outline = serverOutline(json);
  }

  static async open(api: ApiFor, at: Place, json?: OutlineJson): Promise<ServerSource> {
    return new ServerSource(api, at, json ?? (await api.outline(at)));
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  sheetRows(sheet: SheetId): SheetRows {
    let r = this.sheets.get(sheet);
    if (!r) this.sheets.set(sheet, (r = new ServerRows(this, sheet)));
    return r;
  }

  close(): void {
    this.closed = true;
    this.listeners.clear();
  }

  /** The head or task moved on, or validation finished: read the outline again, then the rows on show (once more after, if it moves while reading). */
  reload(): Promise<void> {
    if (this.loading) {
      this.again = true;
      return this.loading;
    }
    this.loading = (async () => {
      do {
        this.again = false;
        const json = await this.api.outline(this.at);
        if (this.closed) return;
        this.outline = serverOutline(json);
        this.gen++;
        this.changed();
      } while (this.again);
    })().finally(() => (this.loading = null));
    return this.loading;
  }

  /** @internal Rows came, or the outline changed. */
  changed(): void {
    if (!this.closed) for (const fn of this.listeners) fn();
  }
}

class ServerRows implements SheetRows {
  private readonly chunks = new Map<number, { gen: number; rows: RowJson[] }>();
  /** Chunks asked for, and for which outline. */
  private readonly asked = new Map<number, number>();
  private readonly src: ServerSource;
  private readonly sheet: SheetId;
  constructor(src: ServerSource, sheet: SheetId) {
    this.src = src;
    this.sheet = sheet;
  }

  get total(): number {
    return this.src.outline.rows(this.sheet);
  }

  row(i: number): RowJson | null {
    if (i < 0 || i >= this.total) return null;
    const c = Math.floor(i / ROWS_CHUNK);
    const had = this.chunks.get(c);
    if (!had || had.gen !== this.src.gen) this.ask(c);
    return had?.rows[i - c * ROWS_CHUNK] ?? null;
  }

  *loaded(): Iterable<[number, RowJson]> {
    for (const [c, { rows }] of this.chunks) for (let j = 0; j < rows.length; j++) if (c * ROWS_CHUNK + j < this.total) yield [c * ROWS_CHUNK + j, rows[j]!];
  }

  private ask(c: number): void {
    const gen = this.src.gen;
    if (this.asked.get(c) === gen) return;
    this.asked.set(c, gen);
    this.src.api.rows(this.src.at, this.sheet, c * ROWS_CHUNK, ROWS_CHUNK).then(
      (r) => {
        if (this.asked.get(c) === gen) this.asked.delete(c);
        const had = this.chunks.get(c);
        if (had && had.gen > gen) return; // a newer read got here first
        this.chunks.set(c, { gen, rows: r.rows });
        this.src.changed();
      },
      () => {
        if (this.asked.get(c) === gen) this.asked.delete(c); // asked again when next shown
      },
    );
  }
}
