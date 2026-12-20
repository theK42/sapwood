// A project held here (DESIGN §12.4 step 5; docs/rust-core.md, step 6): the Rust core's, run as
// WebAssembly, read as the server reads it, by the same reads, so a local source shows what a
// server source would. Held here, it's validated in full at once (it's small), and each read
// is answered at once.

import type { RowsJson, SheetId } from "@thek42/sapwood-core";
import type { RustSapwood } from "@thek42/sapwood-core/wasm";
import { knownShape, serverOutline, type OutlineFrom } from "./serverSource.ts";
import { ROWS_CHUNK, type Outline, type Reads, type SheetRows } from "./view.ts";

/** An answer here, as a source gives it: a promise, refused if the core refused. */
function now<T>(f: () => T): Promise<T> {
  try {
    return Promise.resolve(f());
  } catch (e) {
    return Promise.reject(e as Error);
  }
}

type Answer<K extends keyof Reads> = Awaited<ReturnType<Reads[K]>>;

/** The reads, of the project held here as it is when asked: what the server's routes ask of theirs (packages/server/src/http.ts). */
export function heldReads(held: () => RustSapwood): Reads {
  const read = <K extends keyof Reads>(_: K, name: string, args: Record<string, unknown> = {}) => now(() => held().read<Answer<K>>(name, args));
  return {
    issues: (q) => read("issues", "issueRows", { ...q }),
    refs: (id, type) => read("refs", "refs", { id, type }),
    idsAt: (sheet, row, col) => read("idsAt", "idsAt", { sheet, row, col }),
    search: (query) => read("search", "search", { query }),
    searchCells: (query) => read("searchCells", "searchCells", { query }),
    form: (sheet, row) => read("form", "formAt", { sheet, row }),
    formById: (id) => read("formById", "form", { id }),
    idSuggestions: (t, prefix, limit) =>
      read("idSuggestions", "idSuggestions", { targets: t.targets === "any" ? undefined : t.targets, from: t.from, reach: t.reach, prefix, limit }),
    forms: (rows) => read("forms", "formsAt", { rows: rows.map(({ sheet, row }) => ({ sheet, row })) }),
    entityList: (type, q) => read("entityList", "entityList", { type, search: q.search ?? "", offset: q.offset ?? 0, limit: q.limit }),
    typeView: (type) => read("typeView", "typeView", { type }),
    typeRows: (type, from, count) => read("typeRows", "typeRows", { type, from, count }),
    placing: (type, pack) => read("placing", "placing", { type, pack }),
    wizardPreview: (name, params, cursor) => now(() => held().previewWizard(name, params, cursor ? { cursor } : {})),
    moveReview: (ids, pack, opts) => now(() => held().reviewMove(ids, pack, opts)),
    moveSuggestions: (pack) => now(() => held().suggestMoves(pack === null ? {} : { pack })),
    schemaPreview: (yaml, issues) => now(() => held().previewSchema(yaml, { issues })),
    ruleCheck: (rule, yaml) => now(() => held().checkRule(rule, yaml)),
    variants: () => now(() => held().variants()),
    retirePreview: (dimension, value) => now(() => held().previewRetire(dimension, value)),
    experiments: () => now(() => held().experiments()),
    archivePreview: (experiment, winner) => now(() => held().previewArchive(experiment, winner)),
    armMarks: (sheet) => now(() => held().armMarks(sheet)),
    rowPos: (sheet, row) => now(() => held().rowPos(sheet, row)),
    translations: (locale, format, todo) => now(() => held().translations(locale, { format, todo })),
    translationsPreview: (locale, text, format) => now(() => held().previewTranslations(locale, text, format === undefined ? {} : { format })),
  };
}

/** The outline of the project held here: its shape built once while it stays the same, as a server source's is. */
export function heldOutline(s: RustSapwood): Outline {
  const json = s.read<OutlineFrom>("outline", { shape: knownShape() ?? "" });
  return serverOutline(json) ?? serverOutline(s.read<OutlineFrom>("outline", { shape: "" }))!;
}

/** A sheet's rows, read from the project held here a chunk at a time as they're asked for. */
class HeldRows implements SheetRows {
  private readonly chunks = new Map<number, RowsJson["rows"]>();
  private readonly s: RustSapwood;
  private readonly sheet: SheetId;
  readonly total: number;
  constructor(s: RustSapwood, sheet: SheetId, total: number) {
    this.s = s;
    this.sheet = sheet;
    this.total = total;
  }

  row(i: number): RowsJson["rows"][number] | null {
    if (i < 0 || i >= this.total) return null;
    const c = Math.floor(i / ROWS_CHUNK);
    let rows = this.chunks.get(c);
    if (!rows) this.chunks.set(c, (rows = this.s.read<RowsJson>("rows", { sheet: this.sheet, from: c * ROWS_CHUNK, count: ROWS_CHUNK }).rows));
    return rows[i - c * ROWS_CHUNK] ?? null;
  }

  *loaded(): Iterable<[number, RowsJson["rows"][number]]> {
    for (const [c, rows] of this.chunks) for (let j = 0; j < rows.length; j++) yield [c * ROWS_CHUNK + j, rows[j]!];
  }
}

/**
 * The outline and rows of the project held here, worked out again only when it changes: `at`
 * goes up with each change (the source counts them).
 */
export class HeldView {
  private at = -1;
  private held: RustSapwood | null = null;
  private o: Outline | null = null;
  private readonly sheets = new Map<SheetId, HeldRows>();
  private readonly project: () => { s: RustSapwood; at: number };
  readonly reads: Reads;
  constructor(project: () => { s: RustSapwood; at: number }) {
    this.project = project;
    this.reads = heldReads(() => project().s);
  }

  private fresh(): RustSapwood {
    const { s, at } = this.project();
    if (at !== this.at || s !== this.held) {
      this.at = at;
      this.held = s;
      this.o = null;
      this.sheets.clear();
    }
    return s;
  }

  get outline(): Outline {
    const s = this.fresh();
    return (this.o ??= heldOutline(s));
  }

  sheetRows(sheet: SheetId): SheetRows {
    const s = this.fresh();
    let r = this.sheets.get(sheet);
    if (!r) this.sheets.set(sheet, (r = new HeldRows(s, sheet, this.outline.rows(sheet))));
    return r;
  }
}
