// Broken text (docs/rust-core.md): JavaScript's strings can hold half of a surrogate pair, which
// isn't a character, and which UTF-8 (files, the database, other programs) can't hold. Each
// becomes U+FFFD, "�", as text comes in: in documents, ops, what's typed, schemas and JSON.

/** A JSON value with no broken text in it: the same one, if it has none. */
export function wellFormed<T>(x: T): T {
  if (typeof x === "string") return (x.isWellFormed() ? x : x.toWellFormed()) as T;
  if (x === null || typeof x !== "object") return x;
  if (Array.isArray(x)) {
    let out: unknown[] | null = null;
    for (let i = 0; i < x.length; i++) {
      const v: unknown = wellFormed(x[i]);
      if (v !== x[i]) (out ??= [...x])[i] = v;
    }
    return (out ?? x) as T;
  }
  const proto: unknown = Object.getPrototypeOf(x);
  if (proto !== Object.prototype && proto !== null) return x;
  let same = true;
  for (const k in x) if (!k.isWellFormed() || wellFormed(x[k]) !== x[k]) same = false;
  return same ? x : (Object.fromEntries(Object.entries(x).map(([k, v]) => [k.toWellFormed(), wellFormed(v as unknown)])) as T);
}

/** An escaped half of a surrogate pair, or of a whole one: rare enough to look through what it's in. */
const HALF = /\\u[dD][89a-fA-F]/;

/** JSON.parse, giving no broken text. */
export function readJson(text: string): unknown {
  const v: unknown = JSON.parse(text.toWellFormed());
  return HALF.test(text) ? wellFormed(v) : v;
}
