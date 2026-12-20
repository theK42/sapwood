// Sapwood, for tests: the Rust core's project (RustSapwood), made as Sapwood's are. The API's tests
// run on it (docs/rust-core.md, step 6).

import { RustSapwood, rustProjectDoc } from "../api/served.ts";
import type { ProjectDef } from "../project/load.ts";
import type { Doc } from "../ops/doc.ts";
import { colToNumber } from "../formula/parse.ts";
import { book, type Book } from "./book.ts";
import { loadRust, toRust } from "./rust.ts";
import type { RustCore, RustDoc } from "../rust.ts";
import type { Op } from "../ops/ops.ts";
import { conflictId, type Conflict, type RebaseResult } from "../ops/rebase.ts";

export * from "../api/sapwood.ts";
import type { QueryOptions } from "../api/sapwood.ts";

/** A rebase by the Rust core, settling each conflict as `pick` says, as this core's rebase asked. */
export function rebase(base: RustDoc | Doc, theirs: readonly Op[], mine: readonly Op[], pick: (c: Conflict) => "mine" | "theirs" = () => "theirs", opts: { mineFirst?: boolean } = {}) {
  const from = isRust(base) ? base : toRust(rust(), base);
  const decided = new Map<string, "mine" | "theirs">();
  for (;;) {
    const r = from.rebase(JSON.stringify(theirs), JSON.stringify(mine), [...decided].filter(([, v]) => v === "mine").map(([k]) => k), opts.mineFirst ?? false);
    const result = JSON.parse(r.result) as Pick<RebaseResult, "ops" | "origins" | "conflicts">;
    const fresh = result.conflicts.filter((c) => !decided.has(conflictId(c)));
    if (!fresh.length) return { ...result, state: r.state };
    for (const c of fresh) decided.set(conflictId(c), pick(c));
  }
}
/** The ops that put `a`'s sheets, packs and schema in `b`'s order: null where they're the same. */
export const reconcile = (a: Sapwood, b: Sapwood): Op[] | null => {
  const r = a.state.reconcile(b.state);
  return r === null ? null : (JSON.parse(r) as Op[]);
};

let held: RustCore | null = null;
/** The Rust core: tests need it built (npm run rust). */
export function rust(): RustCore {
  held ??= loadRust();
  if (!held) throw new Error("The Rust core isn't built: npm run rust");
  return held;
}

const isRust = (d: Doc | RustDoc): d is RustDoc => typeof (d as RustDoc).lines === "function";

export class Sapwood extends RustSapwood {
  constructor(doc: RustDoc | Doc, salt = "") {
    super(rust(), isRust(doc) ? doc : toRust(rust(), doc), salt);
  }
  static load(schemaYaml: string, def: ProjectDef | string): Sapwood {
    return new Sapwood(rustProjectDoc(rust(), schemaYaml, def));
  }
  /** As `load`, refusing a schema with problems. */
  static loadChecked(schemaYaml: string, def: ProjectDef | string): Sapwood {
    return new Sapwood(rustProjectDoc(rust(), schemaYaml, def, { checked: true }));
  }
  /** As Sapwood's: `where` a function, filtering what's read. */
  override query(type: string, opts: Omit<QueryOptions, "where"> & { where?: QueryOptions["where"] | string[] } = {}) {
    const { where, ...rest } = opts;
    if (typeof where !== "function") return super.query(type, opts as Parameters<RustSapwood["query"]>[1]);
    return super.query(type, rest).filter(where);
  }
  /** Every op its changes made (not undo's or redo's), in order. */
  readonly log: Op[] = [];
  override call<T>(name: string, args: Record<string, unknown> = {}): T {
    const r = super.call<T>(name, args);
    const ops = (r as { ops?: Op[] } | null)?.ops;
    if (Array.isArray(ops) && ["patch", "ops", "applySchema", "importTranslations"].includes(name)) for (const op of ops) this.log.push(op);
    return r;
  }
  override advance(ops: readonly Op[]): Op[] {
    const inverse = super.advance(ops);
    for (const op of ops) this.log.push(op);
    return inverse;
  }
  /** Its packs and sheets, as its document has them now. */
  get book(): Book {
    return book(this.doc);
  }
  sheetId(name: string, pack?: string): string {
    return this.book.sheetId(name, pack);
  }
  /** A cell by its address on a sheet named (`B3`), as the grid shows it: what's typed, and shown; null past the sheet's end. */
  at(sheet: string, a1: string, pack?: string): { input: string; shown: string } | null {
    const b = this.book;
    const id = b.sheetId(sheet, pack);
    const m = /^([A-Z]+)(\d+)$/.exec(a1)!;
    const row = b.rows(id)[Number(m[2]) - 1];
    const col = b.cols(id)[colToNumber(m[1]!) - 1];
    if (row === undefined || col === undefined) return null;
    const c = this.cell(id, row, col);
    return c && { input: c.input, shown: c.shown };
  }
  /** A sheet's every row as the grid reads it (`rows`), by name: each cell's input, or its text as shown with `shown`; "" for an empty one. */
  sheetCells(sheet: string, opts: { pack?: string; shown?: boolean } = {}): string[][] {
    const id = this.sheetId(sheet, opts.pack);
    const width = this.book.cols(id).length;
    const out: string[][] = [];
    for (let from = 0; ; ) {
      const r = this.rows(id, from, 500);
      for (const row of r.rows) out.push(Array.from({ length: width }, (_, c) => (row.cells[c] ? (opts.shown ? row.cells[c].text : row.cells[c].input) : "")));
      from += r.rows.length;
      if (from >= r.total || r.rows.length === 0) return out;
    }
  }
  /** A sheet's every row as values: null for an empty cell, a number for one shown as one, else its text as shown. */
  sheetValues(sheet: string, opts: { pack?: string } = {}): unknown[][] {
    const id = this.sheetId(sheet, opts.pack);
    const width = this.book.cols(id).length;
    const out: unknown[][] = [];
    for (let from = 0; ; ) {
      const r = this.rows(id, from, 500);
      for (const row of r.rows)
        out.push(
          Array.from({ length: width }, (_, c) => {
            const x = row.cells[c];
            if (!x) return null;
            if (x.number && !Number.isNaN(Number(x.text))) return Number(x.text);
            return x.text;
          }),
        );
      from += r.rows.length;
      if (from >= r.total || r.rows.length === 0) return out;
    }
  }
  /** Its issues as text, sorted: to compare with another project's. */
  said(): string[] {
    return this.validate().issues.map(({ code, message, ...at }) => `${code} ${message} ${JSON.stringify(at)}`).sort();
  }
  /** A project from a document, this core's or the Rust core's. */
  static fromDoc(doc: Doc | RustDoc): Sapwood {
    return new Sapwood(doc);
  }
}
