// The document in lines (DESIGN §12.4): its stored form for project files and the server's
// snapshots, read and written a line at a time, so no form of a whole project is ever one
// string (V8 caps strings at about 512 MB; a 2M-row project is about 1 GB of JSON).
//
// Each line is one JSON value:
//
//   {"format":"sapwood-doc","version":3,"lines":true,"schema":…,"packs":[…],"experiments":[…]}   the header
//   {"sheet":{"id","name","pack","kind","cols":{order,dead},"layouts":[…]}}     each sheet, then
//   {"piece":<sheet id>,"rows":[…],"dead":[…],"cells":[[row,[[col,content],…]],…],
//    "formats":[[row,[[col,format],…]],…],"rowFlags":[[row,[flag,…]],…]}        its rows, in pieces
//
// A sheet's rows are cut into pieces where a row's ID hashes to a mark (about one row in
// PIECE_ROWS), not every so many rows: row IDs are stable, so inserting or deleting a row
// changes only the piece it's in, and the server's snapshots (stored by each piece's hash)
// share every piece no commit has touched. Pieces are kept between MIN_ROWS and MAX_ROWS.
// The same document always gives the same lines.

import type { Content } from "../formula/content.ts";
import type { RowId, SheetId, SheetKind } from "../formula/model.ts";
import type { Layout } from "../project/layout.ts";
import { emptySchema, type Schema } from "../schema/model.ts";
import { readJson } from "../text.ts";
import { CellStore } from "./cellstore.ts";
import { type AxisDoc, copyExperiment, type Doc, DOC_VERSION, docFromJson, type ExperimentDoc, type Format, formatInterner, type PackDoc, type RowFlag, type SheetDoc, splitCellKey, upgradeDocJson } from "./doc.ts";

/** About how many rows a piece holds. */
export const PIECE_ROWS = 2048;
const MIN_ROWS = 256;
const MAX_ROWS = 4 * PIECE_ROWS;

export interface DocHeaderLine {
  format: "sapwood-doc";
  version: number;
  lines: true;
  schema: Schema;
  packs: PackDoc[];
  experiments?: ExperimentDoc[];
}

export interface SheetLine {
  sheet: { id: SheetId; name: string; pack: string; kind: SheetKind; cols: { order: string[]; dead: string[] }; layouts: [string, Layout][] };
}

export interface PieceLine {
  piece: SheetId;
  rows: RowId[];
  dead: RowId[];
  cells: [RowId, [string, Content][]][];
  formats: [RowId, [string, Format][]][];
  rowFlags: [RowId, RowFlag[]][];
}

/** FNV-1a, 32 bits: where a piece ends. */
function fnv(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

/** Whether a piece of `n` rows ends after the row `id`. */
const endsAfter = (id: string, n: number): boolean => n >= MAX_ROWS || (n >= MIN_ROWS && fnv(id) % PIECE_ROWS === 0);

/** The rows of a piece, in order, each cut where it ends. */
function cut(order: readonly string[]): string[][] {
  const out: string[][] = [];
  let cur: string[] = [];
  for (const id of order) {
    cur.push(id);
    if (endsAfter(id, cur.length)) {
      out.push(cur);
      cur = [];
    }
  }
  if (cur.length || !out.length) out.push(cur);
  return out;
}

/** A map keyed by `row|col`, grouped by row, each row's entries in column order. */
function byRow<V>(m: Map<string, V>, colIndex: Map<string, number>): Map<string, [string, V][]> {
  const out = new Map<string, [string, V][]>();
  const add = (row: string, col: string, v: V) => {
    if (v === null) return;
    let r = out.get(row);
    if (!r) out.set(row, (r = []));
    r.push([col, v]);
  };
  if (m instanceof CellStore) m.forEachCell((row, col, v) => add(row, col, v as V)); // no key strings made and split
  else for (const [k, v] of m) add(...splitCellKey(k), v);
  const at = (c: string) => colIndex.get(c) ?? Infinity;
  for (const r of out.values()) r.sort(([x], [y]) => at(x) - at(y) || (x < y ? -1 : x > y ? 1 : 0));
  return out;
}

/** The header line's value. */
export function docHeader(doc: Doc): DocHeaderLine {
  return { format: "sapwood-doc", version: DOC_VERSION, lines: true, schema: doc.schema, packs: [...doc.packs.values()].map((p) => ({ ...p })), experiments: [...doc.experiments.values()].map(copyExperiment) };
}

/** The document's lines, each a JSON string without its newline, made one at a time. */
export function* docLines(doc: Doc): Generator<string> {
  yield JSON.stringify(docHeader(doc));
  for (const s of doc.sheets.values()) yield* sheetLines(s);
}

/** A sheet's lines: the sheet, then its rows in pieces. */
export function* sheetLines(s: SheetDoc): Generator<string> {
  const sortedPairs = <V>(m: Map<string, V>): [string, V][] => [...m].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
  const deadOf = (a: AxisDoc, ids: readonly string[]) => ids.filter((id) => a.dead.has(id));
  const line: SheetLine = {
    sheet: { id: s.id, name: s.name, pack: s.pack, kind: s.kind, cols: { order: [...s.cols.order], dead: deadOf(s.cols, s.cols.order) }, layouts: sortedPairs(s.layouts) },
  };
  yield JSON.stringify(line);
  const colIndex = new Map(s.cols.order.map((c, i) => [c, i]));
  const cells = byRow(s.cells, colIndex);
  const formats = byRow(s.formats, colIndex);
  const pieces = cut(s.rows.order);
  // Cells on rows that aren't in the order (there shouldn't be any) go with the last piece, so nothing is lost.
  const inOrder = new Set(s.rows.order);
  const strays = (m: Map<string, unknown>) => [...m.keys()].filter((r) => !inOrder.has(r));
  const extra = [...new Set([...strays(cells), ...strays(formats), ...strays(s.rowFlags)])];
  for (const [i, rows] of pieces.entries()) {
    const all = i === pieces.length - 1 ? [...rows, ...extra] : rows;
    const piece: PieceLine = { piece: s.id, rows, dead: deadOf(s.rows, rows), cells: [], formats: [], rowFlags: [] };
    for (const r of all) {
      const c = cells.get(r);
      if (c) piece.cells.push([r, c]);
      const f = formats.get(r);
      if (f) piece.formats.push([r, f]);
      const fl = s.rowFlags.get(r);
      if (fl?.size) piece.rowFlags.push([r, [...fl].sort()]);
    }
    yield JSON.stringify(piece);
  }
}

/** Whether a first line is the header of a document in lines (else it's a whole-JSON document, or not one). */
export function isDocHeaderLine(line: string): boolean {
  if (!line.startsWith("{")) return false;
  try {
    const j = JSON.parse(line) as Record<string, unknown>;
    return j.format === "sapwood-doc" && j.lines === true;
  } catch {
    return false; // the first line of a JSON document written across lines
  }
}

/**
 * A document from its lines. The header's version is checked as docFromJson checks it: an older
 * one is upgraded (version 1 had no lines form, so there's nothing to do yet), a newer one refused.
 */
export function docFromLines(lines: Iterable<string>): Doc {
  let doc: Doc | undefined;
  let sheet: SheetDoc | undefined;
  const intern = formatInterner(); // a row's translations share their stale mark
  let n = 0;
  for (const raw of lines) {
    n++;
    const text = raw.trim();
    if (!text) continue;
    let j: Record<string, unknown>;
    try {
      j = readJson(text) as Record<string, unknown>;
    } catch (e) {
      throw new Error(`Line ${n}: ${(e as Error).message}`);
    }
    if (!doc) {
      if (j.lines !== true) throw new Error("Not a Sapwood document in lines");
      const h = upgradeDocJson({ ...j, sheets: [] }) as unknown as DocHeaderLine;
      doc = { schema: { ...emptySchema(), ...h.schema }, packs: new Map(h.packs.map((p) => [p.id, { ...p }])), sheets: new Map(), experiments: new Map((h.experiments ?? []).map((x) => [x.id, copyExperiment(x)])) };
      continue;
    }
    if ("sheet" in j) {
      const s = (j as unknown as SheetLine).sheet;
      sheet = {
        id: s.id, name: s.name, pack: s.pack, kind: s.kind,
        rows: { order: [], dead: new Set() },
        cols: { order: [...s.cols.order], dead: new Set(s.cols.dead) },
        cells: new CellStore(), formats: new Map(), layouts: new Map(s.layouts), rowFlags: new Map(),
      };
      doc.sheets.set(s.id, sheet);
    } else if ("piece" in j) {
      const p = j as unknown as PieceLine;
      if (!sheet || sheet.id !== p.piece) throw new Error(`Line ${n}: rows of sheet ${String(p.piece)} where its sheet isn't`);
      for (const r of p.rows) sheet.rows.order.push(r);
      for (const r of p.dead) sheet.rows.dead.add(r);
      for (const [r, cs] of p.cells) for (const [c, v] of cs) sheet.cells.set(`${r}|${c}`, v);
      for (const [r, fs] of p.formats) for (const [c, v] of fs) sheet.formats.set(`${r}|${c}`, intern(v));
      for (const [r, fl] of p.rowFlags) sheet.rowFlags.set(r, new Set(fl));
    } else throw new Error(`Line ${n}: not a part of a Sapwood document`);
  }
  if (!doc) throw new Error("Not a Sapwood document: it's empty");
  return doc;
}

/**
 * A document from a file's lines, in either form: in lines (read one at a time), or a whole
 * JSON document (version 1's project files, which are small: they're joined and parsed).
 */
export function docFromAnyLines(lines: Iterable<string>): Doc {
  const it = lines[Symbol.iterator]();
  const first = it.next();
  if (first.done) throw new Error("Not a Sapwood document: it's empty");
  const rest: Iterable<string> = { [Symbol.iterator]: () => it };
  if (isDocHeaderLine(first.value)) return docFromLines(chain(first.value, rest));
  const parts = [first.value];
  for (const l of rest) parts.push(l);
  return docFromJson(readJson(parts.join("\n")));
}

function* chain(first: string, rest: Iterable<string>): Generator<string> {
  yield first;
  yield* rest;
}
