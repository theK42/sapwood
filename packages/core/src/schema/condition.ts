// Conditions (DESIGN §15.2): where an override holds, or where an entity exists.
//
// Written as dimension values and bounds, separated by spaces: `ios`, `clientVersion>=1.4`,
// `clientVersion<2.0`, `ios clientVersion>=1.4`, `clientVersion>=1.4 clientVersion<2.0`. A
// value of an unordered dimension names its dimension by itself (`ios` is a platform); a bound
// names the ordered dimension it bounds, as a schema may have several. Every part must hold:
// `ios clientVersion>=1.4` is iOS from 1.4 on. No part at all is everywhere.

import type { ResolvedDimension, ResolvedSchema } from "./resolve.ts";

/** A range of an ordered dimension, as places in its values: from `from` on, before `until`. */
export interface Range {
  from?: number;
  until?: number;
}

export interface Condition {
  /** For each unordered dimension it names, the value: `{ platform: "ios" }`. */
  is: Record<string, string>;
  /** For each ordered dimension it bounds, the range: `{ clientVersion: { from: 1 } }`. */
  ranges?: Record<string, Range>;
}

export const EVERYWHERE: Condition = Object.freeze({ is: Object.freeze({}) as Record<string, string> });

const NO_RANGES: Record<string, Range> = Object.freeze({}) as Record<string, Range>;
/** A condition's ranges, none if it has none. */
export const rangesOf = (c: Condition): Record<string, Range> => c.ranges ?? NO_RANGES;

const ordered = (schema: ResolvedSchema): ResolvedDimension[] => schema.dimensions.filter((d) => d.ordered);

/** `clientVersion>=1.4`, for a message: the schema's first ordered dimension, with its newest value. */
export function boundExample(schema: ResolvedSchema, op = ">="): string {
  const d = ordered(schema)[0];
  return d ? `${d.name}${op}${d.values.at(-1) ?? "1.4"}` : `clientVersion${op}1.4`;
}

/** Read a condition, or say what's wrong with it. */
export function parseCondition(schema: ResolvedSchema, text: string): { condition: Condition } | { error: string } {
  const out: Condition = { is: {} };
  const ranges: Record<string, Range> = {};
  const parts = text.trim().split(/\s+/).filter((p) => p !== "");
  for (const part of parts) {
    const bound = /^([A-Za-z_][A-Za-z0-9_]*)?(>=|≥|<)(.*)$/.exec(part);
    if (bound) {
      const [, name, op, value] = bound;
      const less = op === "<";
      if (name === undefined) {
        const dims = ordered(schema);
        if (!dims.length) return { error: `${part}: the schema has no ordered dimension, such as clientVersion, for it to bound` };
        const which = dims.filter((d) => value === "" || d.index.has(value!));
        const d = which[0] ?? dims[0]!;
        return { error: `${part}: name the dimension it bounds, as in ${d.name}${op}${value || d.values.at(-1)}` };
      }
      const dim = schema.dimensions.find((d) => d.name === name);
      if (!dim) {
        if (name === "locale" && schema.locale) return { error: `${part}: locales aren't ordered` };
        const dims = ordered(schema);
        return { error: `${part}: the schema has no ${name} dimension${dims.length ? `: its ordered ${dims.length === 1 ? "one is" : "ones are"} ${dims.map((d) => d.name).join(", ")}` : ""}` };
      }
      if (!dim.ordered) return { error: `${part}: ${name} isn't ordered, so it has no ranges: name one of its values, as in ${dim.values[0]}` };
      if (value === "") return { error: `${part}: name a ${name}, as in ${name}${op}${dim.values.at(-1)}` };
      const at = dim.index.get(value!);
      if (at === undefined) return { error: dim.retired.includes(value!) ? `${name} ${value} is retired: it's no longer shipped` : `"${value}" isn't a ${name}: it's one of ${dim.values.join(", ")}` };
      const r = (ranges[name!] ??= {});
      const key = less ? "until" : "from";
      if (r[key] !== undefined) return { error: `${part}: there's already a ${name}${less ? "<" : ">="} bound` };
      r[key] = at;
      continue;
    }
    if (/^[<>=≤]/.test(part) || /[<>=≤≥]/.test(part)) return { error: `${part}: a bound is >= (from a value on) or < (before it), after the dimension's name, with no spaces: ${boundExample(schema)}` };
    const dim = schema.dimensionOf.get(part);
    if (!dim) {
      const named = schema.dimensions.find((d) => d.name === part);
      if (named?.ordered) return { error: `${part}: give it a bound, with no spaces, as in ${part}>=${named.values.at(-1)}` };
      if (named) return { error: `${part} is a dimension: name one of its values, as in ${named.values[0]}` };
      const gone = schema.dimensions.find((d) => d.retired.includes(part));
      if (gone) return { error: `${part} is retired from ${gone.name}: it's no longer shipped` };
      const versionOf = ordered(schema).find((d) => d.index.has(part));
      if (versionOf) return { error: `${part}: say ${versionOf.name}>=${part} for from ${part} on, or ${versionOf.name}<${part} for before it` };
      if (schema.locale?.values.includes(part)) return { error: `${part} is a locale: a translation is a column, as in displayName@${part}` };
      const known = schema.dimensions.filter((d) => !d.ordered).flatMap((d) => d.values);
      const locales = schema.locale?.others ?? [];
      return { error: `"${part}" isn't a value of any dimension${known.length ? `: try ${known.join(", ")}` : ""}${locales.length ? `${known.length ? ", or" : ":"} a locale, such as ${locales[0]}` : ""}` };
    }
    if (out.is[dim.name] !== undefined) return { error: `${out.is[dim.name]} and ${part} are both ${dim.name}s: a condition holds for one of each` };
    out.is[dim.name] = part;
  }
  for (const [name, r] of Object.entries(ranges))
    if (r.from !== undefined && r.until !== undefined && r.from >= r.until) {
      const d = schema.dimensions.find((x) => x.name === name)!;
      return { error: `${name}>=${d.values[r.from]} ${name}<${d.values[r.until]} is never: the range is empty` };
    }
  if (Object.keys(ranges).length) out.ranges = ranges;
  return { condition: out };
}

/** A condition as it's written: values in the schema's order of dimensions, then the bounds, each lower one first. */
export function formatCondition(schema: ResolvedSchema, c: Condition): string {
  const parts: string[] = [];
  for (const d of schema.dimensions) if (c.is[d.name] !== undefined) parts.push(c.is[d.name]!);
  const ranges = rangesOf(c);
  for (const d of schema.dimensions) {
    const r = ranges[d.name];
    if (r?.from !== undefined) parts.push(`${d.name}>=${d.values[r.from]}`);
    if (r?.until !== undefined) parts.push(`${d.name}<${d.values[r.until]}`);
  }
  return parts.join(" ");
}

const bounded = (r: Range | undefined): boolean => r !== undefined && (r.from !== undefined || r.until !== undefined);

export const isEverywhere = (c: Condition): boolean => Object.keys(c.is).length === 0 && !Object.values(rangesOf(c)).some(bounded);

/** Whether every context where `inner` holds, `outer` holds too. */
export function contains(outer: Condition, inner: Condition): boolean {
  for (const [d, v] of Object.entries(outer.is)) if (inner.is[d] !== v) return false;
  const ir = rangesOf(inner);
  for (const [d, o] of Object.entries(rangesOf(outer))) {
    const i = ir[d];
    if (o.from !== undefined && (i?.from === undefined || i.from < o.from)) return false;
    if (o.until !== undefined && (i?.until === undefined || i.until > o.until)) return false;
  }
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
  const ar = rangesOf(a), br = rangesOf(b);
  const ranges: Record<string, Range> = {};
  for (const d of new Set([...Object.keys(ar), ...Object.keys(br)])) {
    const x = ar[d] ?? {}, y = br[d] ?? {};
    const from = x.from === undefined ? y.from : y.from === undefined ? x.from : Math.max(x.from, y.from);
    const until = x.until === undefined ? y.until : y.until === undefined ? x.until : Math.min(x.until, y.until);
    if (from !== undefined && until !== undefined && from >= until) return null;
    const r: Range = {};
    if (from !== undefined) r.from = from;
    if (until !== undefined) r.until = until;
    if (bounded(r)) ranges[d] = r;
  }
  if (Object.keys(ranges).length) out.ranges = ranges;
  return out;
}

export const sameCondition = (a: Condition, b: Condition): boolean => contains(a, b) && contains(b, a);

/**
 * Where a condition holds only for deprecated values of a dimension (§15.8), those values, as
 * in "android" or "clientVersion 1.0 and 1.4"; else null.
 */
export function onlyDeprecated(schema: ResolvedSchema, c: Condition): string | null {
  for (const d of schema.dimensions) {
    if (!d.deprecated.size) continue;
    const v = c.is[d.name];
    if (v !== undefined && d.deprecated.has(v)) return v;
    const r = rangesOf(c)[d.name];
    if (!r) continue;
    const held = d.values.slice(r.from ?? 0, r.until ?? d.values.length);
    if (held.length && held.every((x) => d.deprecated.has(x))) return `${d.name} ${held.join(held.length === 2 ? " and " : ", ")}`;
  }
  return null;
}

/** `c` with dimension `d`'s range replaced (dropped when unbounded). */
function withRange(c: Condition, d: string, r: Range): Condition {
  const ranges = { ...rangesOf(c) };
  if (bounded(r)) ranges[d] = r;
  else delete ranges[d];
  const out: Condition = { is: c.is };
  if (Object.keys(ranges).length) out.ranges = ranges;
  return out;
}

/**
 * Where `region` holds but none of `by` does, as one condition (the first found), or null
 * where they cover it all. Split by the dimensions' values and the bounds the others name, so
 * a region covered by several together (ios, android and switch) is covered.
 */
export function uncovered(schema: ResolvedSchema, region: Condition, by: readonly Condition[]): Condition | null {
  const live: Condition[] = [];
  for (const b of by) {
    const x = intersect(region, b);
    if (x === null) continue;
    if (contains(x, region)) return null;
    live.push(x);
  }
  if (!live.length) return region;
  // Each one left is narrower than the region somewhere: split it there.
  const b = live[0]!;
  for (const [d, v] of Object.entries(b.is))
    if (region.is[d] === undefined) {
      const dim = schema.dimensions.find((x) => x.name === d);
      if (!dim) continue;
      for (const x of [v, ...dim.values.filter((y) => y !== v)]) {
        const w = uncovered(schema, { ...region, is: { ...region.is, [d]: x } }, live);
        if (w) return w;
      }
      return null;
    }
  const rr = rangesOf(region);
  for (const [d, br] of Object.entries(rangesOf(b))) {
    const r = rr[d] ?? {};
    const cut = br.from !== undefined && (r.from === undefined || br.from > r.from) ? br.from : br.until !== undefined && (r.until === undefined || br.until < r.until) ? br.until : undefined;
    if (cut === undefined) continue;
    const below: Range = { ...r, until: cut };
    const above: Range = { ...r, from: cut };
    return uncovered(schema, withRange(region, d, below), live) ?? uncovered(schema, withRange(region, d, above), live);
  }
  return region; // can't be: b is inside the region and narrower
}
