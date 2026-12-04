// ID suggestions as you type (DESIGN §5.3 "ID string, with autocomplete", §9.3 ref pickers):
// which IDs a ref accepts (its types or traits, active, and reachable from the pack it's
// written in, §7.2), which part of the text is the ID being typed, and the text once one is
// picked. Which IDs those are, best first, core works out (api/form.ts), through the source.
// Apart from React, so it's tested in Node.

import type { FieldDef, FieldType, IdCandidateJson, IdTarget, PackId } from "@thek42/sapwood-core";

/** What a place where an ID is typed accepts: the IDs (`IdTarget`), and whether a whole list of refs is in one cell, as a plain or JSON list. */
export interface RefTarget extends IdTarget {
  list: boolean;
}

export type Candidate = IdCandidateJson;

/** The ref a field holds, if it's one, or a list of them; null for anything else. */
export function refTarget(def: FieldDef | null, type: FieldType, from: PackId): RefTarget | null {
  const reach = def?.reach ? { reach: def.reach } : {};
  if (type.kind === "ref") return { targets: type.targets, from, list: false, ...reach };
  if (type.kind === "list" && type.of.kind === "ref") return { targets: type.of.targets, from, list: true, ...reach };
  return null;
}

/** The part of the text that's the ID being typed: [start, end), and whether it goes in quotes. */
export interface Token {
  start: number;
  end: number;
  prefix: string;
  /** Inside a JSON list, outside quotes: the ID goes in with its quotes. */
  quote: boolean;
  /** Inside quotes not yet closed: the closing one goes in after the ID. */
  close?: boolean;
}

/**
 * The ID being typed at `caret`. One ref: the whole text. A list: the item the caret is in,
 * between commas in a plain list (`a, b`), or inside quotes in a JSON one (`["a", "b`).
 * A formula has none.
 */
export function tokenAt(text: string, caret: number, list: boolean): Token | null {
  if (text.trimStart().startsWith("=")) return null;
  if (!list) {
    const lead = text.length - text.trimStart().length;
    return { start: lead, end: text.length, prefix: text.slice(lead, caret).trim(), quote: false };
  }
  if (text.trimStart().startsWith("[")) {
    // Inside quotes: from the opening quote to the closing one (or the end).
    let open = -1;
    for (let i = 0; i < caret; i++) {
      if (text[i] === "\\") i++;
      else if (text[i] === '"') open = open < 0 ? i : -1;
    }
    if (open >= 0) {
      const close = text.indexOf('"', caret);
      if (close >= 0) return { start: open + 1, end: close, prefix: text.slice(open + 1, caret), quote: false };
      // Not closed yet: the ID runs to the next comma or ], which stay.
      const stop = text.slice(caret).search(/[,\]]/);
      return { start: open + 1, end: stop < 0 ? text.length : caret + stop, prefix: text.slice(open + 1, caret), quote: false, close: true };
    }
    // Just after [ or a comma: a new item.
    const before = text.slice(0, caret).trimEnd();
    if (before.endsWith("[") || before.endsWith(",")) return { start: caret, end: caret, prefix: "", quote: true };
    return null;
  }
  const start = text.lastIndexOf(",", caret - 1) + 1;
  const next = text.indexOf(",", caret);
  const end = next < 0 ? text.length : next;
  const lead = text.slice(start, end).length - text.slice(start, end).trimStart().length;
  return { start: start + lead, end, prefix: text.slice(start + lead, caret).trim(), quote: false };
}

/** The text with the token replaced by an ID, and where the caret goes after it. */
export function complete(text: string, t: Token, id: string): { text: string; caret: number } {
  const ins = t.quote ? JSON.stringify(id) : t.close ? id + '"' : id;
  // Inside quotes, the caret goes past the closing one.
  return { text: text.slice(0, t.start) + ins + text.slice(t.end), caret: t.start + ins.length + (!t.quote && text[t.end] === '"' ? 1 : 0) };
}
