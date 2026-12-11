// Conditions (DESIGN §15.2): where an override holds, or where an entity exists.
//
// Written as dimension values and version bounds, separated by spaces: `ios`, `>=1.4`,
// `<2.0`, `ios >=1.4`, `>=1.4 <2.0`. A value names its dimension by itself (`ios` is a
// platform), and the bounds are on the schema's one ordered dimension. Every part must
// hold: `ios >=1.4` is iOS from 1.4 on. No part at all is everywhere.

import type { ResolvedSchema } from "./resolve.ts";

export interface Condition {
  /** For each unordered dimension it names, the value: `{ platform: "ios" }`. */
  is: Record<string, string>;
  /** The ordered dimension's range, as places in its values: from `from` on, before `until`. */
  from?: number;
  until?: number;
}

export const EVERYWHERE: Condition = Object.freeze({ is: Object.freeze({}) as Record<string, string> });

/** Read a condition, or say what's wrong with it. */
export function parseCondition(schema: ResolvedSchema, text: string): { condition: Condition } | { error: string } {
  const out: Condition = { is: {} };
  const parts = text.trim().split(/\s+/).filter((p) => p !== "");
  for (const part of parts) {
    const bound = /^(>=|≥|<)(.*)$/.exec(part);
    if (bound) {
      const [, op, value] = bound;
      const dim = schema.ordered;
      if (!dim) return { error: `${part}: the schema has no ordered dimension, such as clientVersion, for it to bound` };
      if (value === "") return { error: `${part}: name a ${dim.name}, as in ${op}${dim.values[dim.values.length - 1]}` };
      const at = dim.index.get(value!);
      if (at === undefined) return { error: `"${value}" isn't a ${dim.name}: it's one of ${dim.values.join(", ")}` };
      const key = op === "<" ? "until" : "from";
      if (out[key] !== undefined) return { error: `${part}: there's already a ${op === "<" ? "<" : ">="} bound` };
      out[key] = at;
      continue;
    }
    if (/^[<>=≤]/.test(part)) return { error: `${part}: a bound is >= (from a version on) or < (before it)` };
    const dim = schema.dimensionOf.get(part);
    if (!dim) {
      if (schema.ordered?.index.has(part)) return { error: `${part}: say >=${part} for from ${part} on, or <${part} for before it` };
      if (schema.locale?.values.includes(part)) return { error: `${part} is a locale: a translation is a column, as in displayName@${part}` };
      const known = schema.dimensions.filter((d) => !d.ordered).flatMap((d) => d.values);
      const locales = schema.locale?.others ?? [];
      return { error: `"${part}" isn't a value of any dimension${known.length ? `: try ${known.join(", ")}` : ""}${locales.length ? `${known.length ? ", or" : ":"} a locale, such as ${locales[0]}` : ""}` };
    }
    if (out.is[dim.name] !== undefined) return { error: `${out.is[dim.name]} and ${part} are both ${dim.name}s: a condition holds for one of each` };
    out.is[dim.name] = part;
  }
  if (out.from !== undefined && out.until !== undefined && out.from >= out.until)
    return { error: `>=${schema.ordered!.values[out.from]} <${schema.ordered!.values[out.until]} is never: the range is empty` };
  return { condition: out };
}

/** A condition as it's written: dimensions in the schema's order, then the bounds. */
export function formatCondition(schema: ResolvedSchema, c: Condition): string {
  const parts: string[] = [];
  for (const d of schema.dimensions) if (c.is[d.name] !== undefined) parts.push(c.is[d.name]!);
  if (schema.ordered) {
    if (c.from !== undefined) parts.push(`>=${schema.ordered.values[c.from]}`);
    if (c.until !== undefined) parts.push(`<${schema.ordered.values[c.until]}`);
  }
  return parts.join(" ");
}

export const isEverywhere = (c: Condition): boolean => c.from === undefined && c.until === undefined && Object.keys(c.is).length === 0;

/** Whether every context where `inner` holds, `outer` holds too. */
export function contains(outer: Condition, inner: Condition): boolean {
  for (const [d, v] of Object.entries(outer.is)) if (inner.is[d] !== v) return false;
  if (outer.from !== undefined && (inner.from === undefined || inner.from < outer.from)) return false;
  if (outer.until !== undefined && (inner.until === undefined || inner.until > outer.until)) return false;
  return true;
}

/** Where both hold, or null where they never do together. */
export function intersect(a: Condition, b: Condition): Condition | null {
  const is = { ...a.is };
  for (const [d, v] of Object.entries(b.is)) {
    if (is[d] !== undefined && is[d] !== v) return null;
    is[d] = v;
  }
  const out: Condition = { is };
  const from = a.from === undefined ? b.from : b.from === undefined ? a.from : Math.max(a.from, b.from);
  const until = a.until === undefined ? b.until : b.until === undefined ? a.until : Math.min(a.until, b.until);
  if (from !== undefined) out.from = from;
  if (until !== undefined) out.until = until;
  if (from !== undefined && until !== undefined && from >= until) return null;
  return out;
}

export const sameCondition = (a: Condition, b: Condition): boolean => contains(a, b) && contains(b, a);
