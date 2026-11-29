// Pointing at cells while a formula is typed, as in Sheets and Excel: where the caret could
// take a reference, a click on the grid puts that cell's address in, and a drag makes it a
// range. Clicking again, before anything else is typed, replaces the reference just put in.
// The references a formula has are outlined on the grid, each in its own color.
//
// The text side of it, here; the grid side is in Pointing.tsx.

import { colToNumber, numberToCol } from "@thek42/sapwood-core";

/** Cells by 0-based position, as the grid counts them. */
export interface CellRect {
  row: number;
  col: number;
  rows: number;
  cols: number;
}

/** Where in the text a reference sits: [start, end). */
export interface Span {
  start: number;
  end: number;
}

/** After these, a reference can follow: `=`, `(`, `,`, an operator, or `:` for a range's end. */
const BEFORE = new Set(["=", "(", ",", "+", "-", "*", "/", "^", "&", "<", ">", ":", ";"]);
/** And it needs one of these, or the end, after it, so it doesn't run into what's there. */
const AFTER = new Set([")", ",", "+", "-", "*", "/", "^", "&", "<", ">", "=", ";", " ", "%"]);

/** Strings and quoted sheet names blanked out, so what's in them isn't read as references. */
function blankQuoted(text: string): string {
  let out = "";
  let quote: string | null = null;
  for (const c of text) {
    if (quote) {
      out += c === quote ? c : " ";
      if (c === quote) quote = null;
    } else {
      if (c === '"' || c === "'") quote = c;
      out += c;
    }
  }
  return out;
}

/** Whether the caret is inside a string or a quoted sheet name. */
function inQuotes(text: string, caret: number): boolean {
  let quote: string | null = null;
  for (let i = 0; i < caret && i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
  }
  return quote !== null;
}

/**
 * Whether a click on the grid would put a reference into this text at the caret: the text is
 * a formula, and the caret is where a reference can go, or on the one just put in (`pointed`).
 */
export function canPoint(text: string, caret: number, pointed: Span | null): boolean {
  if (!text.startsWith("=")) return false;
  if (pointed && caret >= pointed.start && caret <= pointed.end && pointed.end <= text.length) return true;
  if (caret < 1 || caret > text.length || inQuotes(text, caret)) return false;
  let i = caret - 1;
  while (i > 0 && text[i] === " ") i--;
  if (!BEFORE.has(text[i]!)) return false;
  const next = text[caret];
  return next === undefined || AFTER.has(next);
}

/** The address of a cell, or of a range of them: `B2`, `B2:D9`. */
export function address(r: CellRect): string {
  const a = `${numberToCol(r.col + 1)}${r.row + 1}`;
  return r.rows === 1 && r.cols === 1 ? a : `${a}:${numberToCol(r.col + r.cols)}${r.row + r.rows}`;
}

/** The cells from one corner to the other, either way round. Corners are [col, row]. */
export function between(a: readonly [number, number], b: readonly [number, number]): CellRect {
  const col = Math.min(a[0], b[0]);
  const row = Math.min(a[1], b[1]);
  return { col, row, cols: Math.abs(a[0] - b[0]) + 1, rows: Math.abs(a[1] - b[1]) + 1 };
}

/** Put a reference in at the caret, or in place of the one just put in. */
export function point(text: string, caret: number, pointed: Span | null, ref: string): { text: string; caret: number; pointed: Span } {
  const at = pointed && caret >= pointed.start && caret <= pointed.end && pointed.end <= text.length ? pointed : { start: caret, end: caret };
  const out = text.slice(0, at.start) + ref + text.slice(at.end);
  const end = at.start + ref.length;
  return { text: out, caret: end, pointed: { start: at.start, end } };
}

/** A reference written in a formula, to this sheet (`B2`, `$B$2:D9`; not `Other!B2`). */
export interface RefIn extends Span {
  rect: CellRect;
}

const A1 = /\$?([A-Za-z]{1,3})\$?(\d+)/y;

function cellAt(s: string, i: number): { col: number; row: number; end: number } | null {
  A1.lastIndex = i;
  const m = A1.exec(s);
  if (!m) return null;
  const row = Number(m[2]) - 1;
  const col = colToNumber(m[1]!.toUpperCase()) - 1;
  return row < 0 || col < 0 ? null : { col, row, end: A1.lastIndex };
}

const WORD = /[A-Za-z0-9_.$!]/;

/** The references to this sheet's cells that a formula has, in order. */
export function refsIn(text: string): RefIn[] {
  if (!text.startsWith("=")) return [];
  const s = blankQuoted(text);
  const out: RefIn[] = [];
  for (let i = 1; i < s.length; i++) {
    if (WORD.test(s[i - 1]!)) continue; // inside a name, or after a sheet's `!`
    const a = cellAt(s, i);
    if (!a) continue;
    let end = a.end;
    let rect: CellRect = { col: a.col, row: a.row, cols: 1, rows: 1 };
    if (s[end] === ":") {
      const b = cellAt(s, end + 1);
      if (b) {
        rect = between([a.col, a.row], [b.col, b.row]);
        end = b.end;
      }
    }
    // A function's name (LOG10(), or a name that goes on (A1B), isn't a reference.
    if (end < s.length && /[A-Za-z0-9_(.!]/.test(s[end]!)) {
      i = end - 1;
      continue;
    }
    out.push({ start: i, end, rect });
    i = end - 1;
  }
  return out;
}

/** The colors references are outlined in, in turn, as in Sheets. */
export const REF_COLORS = ["#4285f4", "#ea4335", "#a142f4", "#34a853", "#fa7b17", "#e52592", "#12b5cb", "#c58af9"];

/** A color for each reference: the same range always takes the same one. */
export function colorRefs(refs: readonly RefIn[]): { ref: RefIn; color: string }[] {
  const seen = new Map<string, string>();
  return refs.map((ref) => {
    const k = address(ref.rect);
    let c = seen.get(k);
    if (!c) seen.set(k, (c = REF_COLORS[seen.size % REF_COLORS.length]!));
    return { ref, color: c };
  });
}
