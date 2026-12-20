// Files for translators (DESIGN §15.5): a locale's text to translate, out as CSV or XLIFF 2.0,
// and the translations back in.
//
// Each line is one localized field of one entity: its source text (the base locale's), the
// hash of that text, the translation as it stands, and the field's description for context.
// On the way back in, a translation is applied only if its source hash is still the base
// text's: one made from text that has since changed is listed, not applied (§15.4).

export type TranslatorFormat = "csv" | "xliff";

/** One line of a translator's file. */
export interface TranslationLine {
  type: string;
  id: string;
  field: string;
  source: string;
  /** The hash of the source text (translations.ts basisOf). */
  hash: string;
  /** The translation as it stands; "" for none. */
  target: string;
  /** new: no translation yet; stale: made from other text (§15.4); done: up to date. */
  state: "new" | "stale" | "done";
  note?: string;
}

export interface TranslationLinesOptions {
  /** Only lines with no translation, or a stale one. */
  todo?: boolean;
}

// ------------------------------------------------------------ CSV

const CSV_HEAD = ["type", "id", "field", "source", "translation", "state", "source_hash", "note"];

const csvCell = (s: string): string => (/[",\r\n]/.test(s) || /^\s|\s$/.test(s) ? `"${s.replaceAll('"', '""')}"` : s);

export function linesToCsv(lines: readonly TranslationLine[]): string {
  const rows = [CSV_HEAD, ...lines.map((l) => [l.type, l.id, l.field, l.source, l.target, l.state, l.hash, l.note ?? ""])];
  return rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

/** Rows of a CSV text (RFC 4180: quoted cells may hold commas, quotes doubled and line breaks). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let quoted = false;
  let any = false;
  for (; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') (cell += '"'), i++;
        else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"' && cell === "") (quoted = true), (any = true);
    else if (ch === ",") row.push(cell), (cell = ""), (any = true);
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      if (any || row.some((c) => c !== "")) rows.push(row);
      (row = []), (cell = ""), (any = false);
    } else (cell += ch), (any = true);
  }
  if (quoted) throw new Error("The CSV ends inside a quoted cell");
  if (any || cell !== "") row.push(cell), rows.push(row);
  return rows;
}

/** What a translator's file brings back: per line, the entity, field, source hash and translation. */
export interface ReturnedLine {
  id: string;
  /** The entity's type, if the file says: types may share an ID (§5.2). */
  type?: string;
  field: string;
  hash: string;
  target: string;
  /** The translator marked it done (CSV state `done`; XLIFF translated, reviewed or final): an unchanged stale one is confirmed. */
  done: boolean;
  /** Where in the file, for messages: "line 12", "unit sword/displayName". */
  where: string;
}

function csvLines(text: string): ReturnedLine[] {
  const [head, ...rows] = parseCsv(text);
  if (!head) return [];
  const col = (name: string, ...also: string[]) => {
    const i = head.findIndex((h) => [name, ...also].includes(h.trim().toLowerCase()));
    if (i < 0) throw new Error(`The CSV has no "${name}" column`);
    return i;
  };
  const id = col("id"), field = col("field"), hash = col("source_hash", "source hash"), target = col("translation", "target");
  const state = head.findIndex((h) => h.trim().toLowerCase() === "state");
  const type = head.findIndex((h) => h.trim().toLowerCase() === "type");
  return rows.map((r, n) => ({
    id: r[id] ?? "",
    ...(type >= 0 && r[type]?.trim() ? { type: r[type]!.trim() } : {}),
    field: r[field] ?? "", hash: r[hash] ?? "", target: r[target] ?? "", done: state >= 0 && r[state]?.trim().toLowerCase() === "done", where: `row ${n + 2}`,
  }));
}

// ------------------------------------------------------------ XLIFF 2.0

const xml = (s: string): string => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

export function linesToXliff(lines: readonly TranslationLine[], source: string, target: string): string {
  const out = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<xliff xmlns="urn:oasis:names:tc:xliff:document:2.0" version="2.0" srcLang="${xml(source)}" trgLang="${xml(target)}">`,
    '  <file id="sapwood">',
  ];
  // A unit's ID is unique in the file: where types share an entity ID (§5.2), it says the type too.
  const shared = new Set<string>();
  const seen = new Map<string, string>();
  for (const l of lines) if ((seen.get(l.id) ?? l.type) !== l.type) shared.add(l.id);
  else seen.set(l.id, l.type);
  for (const l of lines) {
    out.push(`    <unit id="${xml(`${shared.has(l.id) ? `${l.type}:` : ""}${l.id}/${l.field}`)}">`, "      <notes>");
    out.push(`        <note category="sapwood-id">${xml(l.id)}</note>`, `        <note category="sapwood-field">${xml(l.field)}</note>`, `        <note category="sapwood-type">${xml(l.type)}</note>`);
    out.push(`        <note category="sapwood-source-hash">${xml(l.hash)}</note>`);
    if (l.state === "stale") out.push('        <note category="sapwood-state">The source text changed since this was translated</note>');
    if (l.note !== undefined) out.push(`        <note category="description">${xml(l.note)}</note>`);
    out.push("      </notes>");
    out.push(`      <segment state="${l.state === "done" ? "translated" : "initial"}">`, `        <source>${xml(l.source)}</source>`);
    if (l.target !== "") out.push(`        <target>${xml(l.target)}</target>`);
    out.push("      </segment>", "    </unit>");
  }
  out.push("  </file>", "</xliff>");
  return out.join("\n") + "\n";
}

function unxml(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, t: string) => t.replaceAll("&", "&amp;").replaceAll("<", "&lt;"))
    .replace(/<[^>]*>/g, "") // inline markup a tool may add: its text is kept
    .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) => {
      const k = e.toLowerCase();
      if (k.startsWith("#x")) return String.fromCodePoint(parseInt(k.slice(2), 16));
      if (k.startsWith("#")) return String.fromCodePoint(parseInt(k.slice(1), 10));
      return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[k]!;
    });
}

function xliffLines(text: string): ReturnedLine[] {
  if (!/<xliff\b/.test(text)) throw new Error("Not an XLIFF file");
  const out: ReturnedLine[] = [];
  for (const m of text.matchAll(/<unit\b([^>]*)>([\s\S]*?)<\/unit>/g)) {
    const body = m[2]!;
    const note = (cat: string) => {
      const n = new RegExp(`<note\\b[^>]*category="${cat}"[^>]*>([\\s\\S]*?)</note>`).exec(body);
      return n ? unxml(n[1]!) : null;
    };
    const unit = unxml(/\bid="([^"]*)"/.exec(m[1]!)?.[1] ?? "");
    const target = /<target\b[^>]*>([\s\S]*?)<\/target>/.exec(body);
    const state = /<segment\b[^>]*\bstate="([^"]*)"/.exec(body)?.[1];
    let id = note("sapwood-id"), field = note("sapwood-field");
    const type = note("sapwood-type");
    if (id === null || field === null) {
      const at = unit.lastIndexOf("/");
      (id = unit.slice(0, at)), (field = unit.slice(at + 1));
    }
    out.push({ id, ...(type ? { type } : {}), field, hash: note("sapwood-source-hash") ?? "", target: target ? unxml(target[1]!) : "", done: state === "translated" || state === "reviewed" || state === "final", where: `unit ${unit}` });
  }
  return out;
}

/** A translator's file read back: CSV, or XLIFF (told apart by its first characters if not said). */
export function returnedLines(text: string, format?: TranslatorFormat): ReturnedLine[] {
  const f = format ?? (/^\s*(<\?xml|<xliff)/.test(text.replace(/^﻿/, "")) ? "xliff" : "csv");
  return f === "xliff" ? xliffLines(text) : csvLines(text);
}
