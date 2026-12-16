// Criteria, as COUNTIF and the database functions have them (">5", "<>x", "b*"), and Excel's wildcards.

import { type Scalar, compare, isErr } from "./values.ts";

/**
 * Text with Excel's wildcards as a regular expression's source: `*` any run, `?` any one
 * character, `~` before either (or itself) a literal one.
 */
export function wildSource(p: string): string {
  const wild = /[*?]/.test(p);
  let re = "";
  for (let i = 0; i < p.length; i++) {
    const ch = p[i]!;
    if (wild && ch === "~" && i + 1 < p.length && "*?~".includes(p[i + 1]!)) re += "\\" + p[++i];
    else re += ch === "*" ? "[\\s\\S]*" : ch === "?" ? "[\\s\\S]" : ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return re;
}
/** Text with wildcards as a pattern for a whole text, whatever its case. Null if it has none. */
export function wildcard(p: string): RegExp | null {
  return /[*?]/.test(p) ? new RegExp(`^${wildSource(p)}$`, "i") : null;
}

/**
 * Criteria as used by COUNTIF/SUMIF: ">5", "<>x", "=x", "x", with wildcards in text ("b*",
 * "<>?x"). With `starts`, as the database functions read them: plain text ("App") is what a
 * text starts with, and "=App" the whole of it.
 */
export function criterion(c: Scalar, starts = false): (v: Scalar) => boolean {
  if (typeof c === "string") {
    const m = /^(<=|>=|<>|<|>|=)?([\s\S]*)$/.exec(c)!;
    const op = m[1] ?? "=";
    const rhsText = m[2]!;
    const n = rhsText.trim() === "" ? NaN : Number(rhsText);
    const rhs: Scalar = Number.isFinite(n) ? n : rhsText;
    const wild = typeof rhs !== "string" ? null : starts && m[1] === undefined ? wildcard(`${rhs}*`) : op === "=" || op === "<>" ? wildcard(rhs) : null;
    if (wild) return (v) => (typeof v === "string" && wild.test(v)) === (op === "=");
    return (v) => {
      if (rhs === "" && op === "=") return v === null || v === "";
      if (typeof rhs === "number" && typeof v !== "number") return op === "<>";
      const r = compare(v, rhs);
      if (isErr(r)) return false;
      switch (op) {
        case "=": return r === 0;
        case "<>": return r !== 0;
        case "<": return r < 0;
        case ">": return r > 0;
        case "<=": return r <= 0;
        default: return r >= 0;
      }
    };
  }
  return (v) => compare(v, c) === 0 && typeof v === typeof c;
}
