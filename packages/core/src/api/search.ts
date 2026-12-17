// Search across the project, as the web app's top bar does it (DESIGN §9.1): entities by ID,
// types and sheets by name; and, asked for, the cells whose text or formula holds what's
// typed. Here so either source answers it: the browser for a project held whole, the server
// for one read through it (DESIGN §12.4 step 5).
//
// Names: each word typed must be in the name, ignoring case; the best matches come first: the
// whole name, then names starting with it, then one of its words starting with it (after _,
// -, a space, a change between letters and digits, or a lower-to-upper case change, so "star"
// finds spr_star1 and "bolt" finds IonBolt), then anywhere in it. Commented-out entities come
// after live ones that match as well. The entities come from what validation holds, so not
// by reading every row.
//
// Cells: what every cell shows, and its formula's text, so part of a string finds the row
// it's in (a localized line finds its token) and a token finds every cell using it. Read
// afresh each time, sheet by sheet, keeping only the first few found.

import { numberToCol } from "../formula/parse.ts";
import { display } from "../formula/values.ts";
import type { ColId, RowId, SheetId } from "../formula/model.ts";
import type { Scalar } from "../formula/values.ts";
import type { Slot } from "../ops/cellstore.ts";
import type { Project } from "../project/project.ts";
import { entityCounts, heldMain, heldNames } from "../project/validate.ts";
import { sheetOrder } from "./view.ts";

export type SearchHit =
  /** `rowPos`: 0-based, to go to its row. */
  | { kind: "entity"; id: string; type: string; where: string; active: boolean; at: { sheet: SheetId; row: RowId }; rowPos: number }
  | { kind: "type"; name: string; count: number }
  | { kind: "sheet"; id: SheetId; name: string; where: string; rows: number };

export interface SearchJson {
  /** In order: types, then sheets, then entities, each best first, cut to their limits. */
  hits: SearchHit[];
  /** How many entities matched past the limit. */
  moreEntities: number;
}

export interface SearchLimits {
  types: number;
  sheets: number;
  entities: number;
}
export const SEARCH_LIMITS: SearchLimits = { types: 5, sheets: 5, entities: 12 };
/** The most of each a search lists. */
export const MAX_SEARCH_LIMIT = 200;

/** Where a word starts in a name: after a separator, a case change or a letter/digit change. */
function wordStarts(name: string): number[] {
  const out = [0];
  for (let i = 1; i < name.length; i++) {
    const a = name[i - 1]!;
    const b = name[i]!;
    if (/[_\-\s./]/.test(a) || (/[a-z]/.test(a) && /[A-Z]/.test(b)) || (/[A-Za-z]/.test(a) && /\d/.test(b)) || (/\d/.test(a) && /[A-Za-z]/.test(b))) out.push(i);
  }
  return out;
}

/** How well one word matches a name: 0 the whole name, 1 its start, 2 a word's start, 3 anywhere; null not at all. */
export function rank(name: string, word: string): number | null {
  const n = name.toLowerCase();
  const w = word.toLowerCase();
  if (!w) return 0;
  if (n === w) return 0;
  if (n.startsWith(w)) return 1;
  if (!n.includes(w)) return null;
  for (const i of wordStarts(name)) if (n.startsWith(w, i)) return 2;
  return 3;
}

/** A query's score for a name (lower is better): every word must match; the worst word counts. */
export function score(name: string, query: string): number | null {
  const words = query.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  let worst = 0;
  for (const w of words) {
    const r = rank(name, w);
    if (r === null) return null;
    worst = Math.max(worst, r);
  }
  return worst;
}

/** Whether a word starts at `i` in a name, as wordStarts has it, looking at the two characters there. */
function startsWord(name: string, i: number): boolean {
  if (i === 0) return true;
  const a = name.charCodeAt(i - 1), b = name.charCodeAt(i);
  const lower = (x: number) => x >= 97 && x <= 122;
  const upper = (x: number) => x >= 65 && x <= 90;
  const digit = (x: number) => x >= 48 && x <= 57;
  const letter = (x: number) => lower(x) || upper(x);
  return /[_\-\s./]/.test(name[i - 1]!) || (lower(a) && upper(b)) || (letter(a) && digit(b)) || (digit(a) && letter(b));
}

/** `score`, for a name lowered already and a query's words, lowered: a word start is looked for only where the word is. */
function scoreLowered(name: string, low: string, words: readonly string[], query: string): number | null {
  if (low.length !== name.length) return score(name, query); // lowering moved its characters: the long way
  let worst = 0;
  for (const w of words) {
    let i = low.indexOf(w);
    if (i < 0) return null;
    let r: number;
    if (i === 0) r = low.length === w.length ? 0 : 1;
    else {
      r = 3;
      for (; i >= 0; i = low.indexOf(w, i + 1))
        if (startsWord(name, i)) {
          r = 2;
          break;
        }
    }
    if (r > worst) worst = r;
  }
  return worst;
}

/** Names in order whatever their case, the same on any machine. */
const byName = (a: string, b: string): number => {
  const x = a.toLowerCase(), y = b.toLowerCase();
  return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0;
};

const order = <T>(xs: { x: T; s: number; name: string }[]) =>
  xs.sort((a, b) => a.s - b.s || a.name.length - b.name.length || byName(a.name, b.name)).map((y) => y.x);

/** Types, sheets and entities by name. Null while a long validation is due: the entities come from it. */
export function searchNames(project: Project, query: string, limits: SearchLimits = SEARCH_LIMITS): SearchJson | null {
  if (!query.trim()) return { hits: [], moreEntities: 0 };
  const entities = heldNames(project);
  const counts = entityCounts(project);
  if (!entities || !counts) return null;
  const wb = project.wb;

  const types: { x: SearchHit; s: number; name: string }[] = [];
  for (const t of project.schema.types.values()) {
    if (t.def.singleton) continue;
    const s = score(t.def.name, query);
    if (s !== null) types.push({ x: { kind: "type", name: t.def.name, count: counts[t.def.name] ?? 0 }, s, name: t.def.name });
  }
  const sheets: { x: SearchHit; s: number; name: string }[] = [];
  for (const sh of wb.sheets.values()) {
    const s = score(sh.name, query);
    if (s === null) continue;
    const where = sh.pack === wb.root ? "root" : wb.packName(sh.pack);
    sheets.push({ x: { kind: "sheet", id: sh.id, name: sh.name, where, rows: sh.rows.length }, s, name: sh.name });
  }
  // Scored first, described only if listed; only the best few kept, as a short query matches
  // hundreds of thousands on a large project. Each word is looked for in the ID, lowered once
  // and kept (heldNames), before the ID is ranked.
  const n = Math.min(limits.entities, MAX_SEARCH_LIMIT);
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  type Found = { e: { at: { sheet: SheetId; row: RowId }; type: string; id: string; active: boolean; pack: string }; s: number; name: string };
  const better = (a: Found, b: Found) => a.s - b.s || a.name.length - b.name.length || byName(a.name, b.name) || entityOrder(project, a.e.at, b.e.at);
  const found: Found[] = []; // the best n (at least one), best first
  const keep = Math.max(1, n);
  let matched = 0;
  // The longest word is looked for in each sheet's IDs all at once; only the IDs holding it are looked at further.
  const first = words.reduce((a, b) => (b.length > a.length ? b : a), "");
  for (const { recs, text, starts, skip } of entities) {
    for (let p = text.indexOf(first); p >= 0; ) {
      // The ID holding it: the last to start at or before it.
      let lo = 0, hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid]! <= p) lo = mid;
        else hi = mid - 1;
      }
      const i = lo;
      const end = i + 1 < starts.length ? starts[i + 1]! - 1 : text.length;
      p = text.indexOf(first, end + 1);
      const e = recs[i]!;
      if (e.id === null || skip?.has(e.at.row)) continue;
      const s = scoreLowered(e.id, text.slice(starts[i]!, end), words, query);
      if (s === null) continue;
      if (!heldMain(project, e)) continue; // a layer of an entity listed by its main row
      matched++;
      // Commented-out ones after the live ones that match as well.
      const f: Found = { e: { at: e.at, type: e.type, id: e.id!, active: e.active, pack: e.pack }, s: s * 2 + (e.active ? 0 : 1), name: e.id! };
      if (found.length === keep && better(f, found[keep - 1]!) >= 0) continue;
      let at = found.length;
      while (at > 0 && better(f, found[at - 1]!) < 0) at--;
      found.splice(at, 0, f);
      if (found.length > keep) found.pop();
    }
  }
  const sorted = found;
  const hit = (f: (typeof found)[number]): SearchHit => {
    const s = wb.sheet(f.e.at.sheet);
    const where = f.e.pack === wb.root ? s.name : `${wb.packName(f.e.pack)} / ${s.name}`;
    return { kind: "entity", id: f.e.id, type: f.e.type, where, active: f.e.active, at: { sheet: f.e.at.sheet, row: f.e.at.row }, rowPos: (s.rows.posOf(f.e.at.row) ?? 1) - 1 };
  };
  // An entity whose ID is exactly what was typed comes first of all.
  const exact = sorted[0]?.s === 0 ? [hit(sorted[0])] : [];
  return {
    hits: [...exact, ...order(types).slice(0, Math.min(limits.types, MAX_SEARCH_LIMIT)), ...order(sheets).slice(0, Math.min(limits.sheets, MAX_SEARCH_LIMIT)), ...sorted.slice(exact.length, n).map(hit)],
    moreEntities: Math.max(0, matched - n),
  };
}

/** Entities with the same ID in document order: sheets in the pack tree's, rows down. */
function entityOrder(project: Project, a: { sheet: SheetId; row: RowId }, b: { sheet: SheetId; row: RowId }): number {
  if (a.sheet !== b.sheet) {
    const o = sheetOrder(project.doc);
    return (o.get(a.sheet) ?? 0) - (o.get(b.sheet) ?? 0);
  }
  const rows = project.wb.sheet(a.sheet).rows;
  return (rows.posOf(a.row) ?? 0) - (rows.posOf(b.row) ?? 0);
}

// ------------------------------------------------------------ inside cells

export interface CellHitJson {
  kind: "cell";
  sheet: SheetId;
  row: RowId;
  col: ColId;
  /** 0-based positions, to go to it. */
  rowPos: number;
  colPos: number;
  /** "Sprites!C4", or "level1 / Enemies!C4" outside the root pack. */
  address: string;
  text: string;
  formula: string | null;
  /** The entity and field the cell holds, when it holds one: field "$type" or "$id" for columns A and B. */
  entity: { id: string | null; type: string; field: string } | null;
}

export interface CellSearchJson {
  hits: CellHitJson[];
  /** How many more cells hold it. */
  more: number;
}

export const CELL_SEARCH_LIMIT = 50;
export const MAX_CELL_SEARCH_LIMIT = 500;

/** A value as a cell shows it: numbers to 12 significant digits (as the grid shows them). */
function shown(v: ReturnType<Project["engine"]["cellById"]>["value"]): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : String(Number(v.toPrecision(12)));
  return display(v);
}

/** A cell's text and formula, where it is. */
interface CellText {
  /** Sheet order, row and column positions. */
  s: number;
  r: number;
  c: number;
  sheet: SheetId;
  row: RowId;
  col: ColId;
  text: string;
  formula: string | null;
  /** Both, lower-cased, for matching. */
  lower: string;
}
const byPlace = (a: CellText, b: CellText) => a.s - b.s || a.r - b.r || a.c - b.c;

/** Cells examined between pauses, in a search run a slice at a time. */
const PAUSE_EVERY = 4096;

/**
 * Every non-empty cell's text and formula, in sheet order (but not row by row), or only those
 * holding every word of `words` (lower case): the rest aren't placed. Yields undefined now and
 * then, where it can pause. Constants are read from the document's cells as kept, formulas
 * from the engine with their values, and nothing is made for a cell that doesn't match: at
 * millions of cells, a key string, a content object or a formula's text each would cost
 * seconds a search.
 */
function* cellTexts(project: Project, words: readonly string[] | null): Generator<CellText | undefined> {
  const wb = project.wb;
  const engine = project.engine;
  const holds = (lower: string) => words === null || words.every((w) => lower.includes(w));
  // A number shows as digits, a point, a sign and an exponent's e: a word with anything else isn't in one.
  const numbers = words === null || words.every((w) => /^[0-9.e+-]+$/.test(w));
  let seen = 0;
  let out: CellText[] = [];
  for (const [sheet, s] of sheetOrder(project.doc)) {
    const sh = wb.sheets.get(sheet);
    const doc = project.doc.sheets.get(sheet);
    if (!sh || !doc) continue;
    const place = (row: RowId, col: ColId, text: string, formula: string | null, lower: string) => {
      const r = sh.rows.posOf(row);
      const c = sh.cols.posOf(col);
      if (r !== null && c !== null) out.push({ s, r, c, sheet, row, col, text, formula, lower });
    };
    const constants = (row: RowId, col: ColId, slot: Exclude<Slot, undefined>) => {
      if (slot === null || (typeof slot === "object" && "f" in slot)) return; // formulas: below
      let text: string, formula: string | null = null;
      if (typeof slot === "string") text = slot;
      else if (typeof slot === "object") (formula = slot.bad), (text = slot.code);
      else if (typeof slot === "number" && !numbers) return;
      else text = shown(slot);
      if (!text && !formula) return;
      const lower = formula === null ? text.toLowerCase() : `${text}\u0000${formula}`.toLowerCase();
      if (holds(lower)) place(row, col, text, formula, lower);
    };
    const formulas = (row: RowId, col: ColId, value: Scalar, formulaText: () => string, formulaLower: () => string) => {
      const text = shown(value);
      // Each word in the text shown or the formula (none can be in both at once: they're apart).
      if (words !== null) {
        const t = text.toLowerCase(), f = formulaLower();
        if (!words.every((w) => t.includes(w) || f.includes(w))) return;
      }
      const formula = formulaText();
      place(row, col, text, formula, `${text}\u0000${formula}`.toLowerCase());
    };
    // A slice at a time: each column's cells are read whole, then the pause.
    const cells = doc.cells as unknown as { forEachSlot?: (fn: (row: RowId, col: ColId, s: Exclude<Slot, undefined>) => void) => void };
    if (cells.forEachSlot) {
      cells.forEachSlot((row, col, slot) => {
        seen++;
        constants(row, col, slot);
      });
    } else
      for (const [key, content] of doc.cells) {
        seen++;
        if (content === null || "f" in content) continue;
        const bar = key.indexOf("|");
        constants(key.slice(0, bar) as RowId, key.slice(bar + 1) as ColId, "v" in content ? content.v : content);
      }
    yield* out;
    out = [];
    if (seen >= PAUSE_EVERY) (seen = 0), yield undefined;
    engine.forEachFormula(sheet, (row, col, value, text, lower) => {
      seen++;
      formulas(row, col, value, text, lower);
    });
    yield* out;
    out = [];
    if (seen >= PAUSE_EVERY) (seen = 0), yield undefined;
  }
}

/** The words of a query, lower case; none for a blank one. */
const wordsOf = (query: string) => query.trim().toLowerCase().split(/\s+/).filter(Boolean);

/**
 * Of the cells holding every word, the first `limit`: those whose whole text or formula is
 * what was typed (a token's own uses) first, then the rest, each in sheet order, row by row.
 */
function pick(project: Project, cells: Iterable<CellText>, query: string, limit: number): CellSearchJson {
  const n = Math.max(0, Math.min(MAX_CELL_SEARCH_LIMIT, Math.floor(limit) || 0));
  const whole = query.trim().toLowerCase();
  // The first `n` of each kind, kept by sorting and cutting now and then.
  const cut = Math.max(4 * n, 256);
  let exact: CellText[] = [];
  let other: CellText[] = [];
  let count = 0;
  for (const x of cells) {
    count++;
    const xs = x.text.toLowerCase() === whole || (x.formula ?? "").toLowerCase() === whole ? exact : other;
    xs.push(x);
    if (xs.length > cut) {
      const kept = xs.sort(byPlace).slice(0, n);
      if (xs === exact) exact = kept;
      else other = kept;
    }
  }
  const wb = project.wb;
  const hits = [...exact.sort(byPlace), ...other.sort(byPlace)].slice(0, n).map((x): CellHitJson => {
    const s = wb.sheet(x.sheet);
    const where = s.pack === wb.root ? s.name : `${wb.packName(s.pack)} / ${s.name}`;
    return { kind: "cell", sheet: x.sheet, row: x.row, col: x.col, rowPos: x.r - 1, colPos: x.c - 1, address: `${where}!${numberToCol(x.c)}${x.r}`, text: x.text, formula: x.formula, entity: holder(project, x) };
  });
  return { hits, more: count - hits.length };
}

/**
 * The cells whose text or formula holds every word typed (any case), read afresh: the whole
 * project's cells are read, a slice at a time. Yields where it can pause (a server answers
 * other requests meanwhile); returns what was found.
 */
export function* cellSearch(project: Project, query: string, limit = CELL_SEARCH_LIMIT): Generator<void, CellSearchJson> {
  const words = wordsOf(query);
  if (!words.length) return { hits: [], more: 0 };
  const found: CellText[] = [];
  for (const x of cellTexts(project, words)) {
    if (x === undefined) yield;
    else found.push(x);
  }
  return pick(project, found, query, limit);
}

/** `cellSearch` all at once. */
export function searchCells(project: Project, query: string, limit = CELL_SEARCH_LIMIT): CellSearchJson {
  const it = cellSearch(project, query, limit);
  for (;;) {
    const r = it.next();
    if (r.done) return r.value;
  }
}

/**
 * Every cell's text and formula, gathered once for a version of a project held whole, so
 * searching it again as the box changes only filters (`searchCellIndex`).
 */
export interface CellIndex {
  readonly cells: readonly CellText[];
}

export function cellIndex(project: Project): CellIndex {
  const cells: CellText[] = [];
  for (const x of cellTexts(project, null)) if (x !== undefined) cells.push(x);
  return { cells: cells.sort(byPlace) };
}

/** `searchCells`, from an index of the project as it is. */
export function searchCellIndex(project: Project, index: CellIndex, query: string, limit = CELL_SEARCH_LIMIT): CellSearchJson {
  const words = wordsOf(query);
  if (!words.length) return { hits: [], more: 0 };
  return pick(project, index.cells.filter((c) => words.every((w) => c.lower.includes(w))), query, limit);
}

/** The entity and field a cell holds, if it holds one: columns A and B its type and ID. */
function holder(project: Project, x: CellText): CellHitJson["entity"] {
  const e = project.rowView(x.sheet, x.row)?.entity;
  if (!e) return null;
  if (x.c === 1) return { id: e.id, type: e.type, field: "$type" };
  if (x.c === 2) return { id: e.id, type: e.type, field: "$id" };
  for (const [field, entry] of e.fields) if (entry.cells.some((c) => c.sheet === x.sheet && c.row === x.row && c.col === x.col)) return { id: e.id, type: e.type, field };
  return null;
}
