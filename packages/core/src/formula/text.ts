// Excel's text functions, but the simplest (functions.ts): TEXTBEFORE, TEXTSPLIT, the REGEX
// ones, ARRAYTOTEXT, HYPERLINK, and the older FIND, SEARCH, SUBSTITUTE, TEXTJOIN and VALUE.

import { wildSource } from "./criteria.ts";
import { type Expr, given } from "./bind.ts";
import { type ArrayValue, FError, type Scalar, type Value, err, formatNumber, isArray, isErr, scalar, toBool, toNumber, toText } from "./values.ts";

type Ctx = { eval(e: Expr): Value };
type Fn = (args: Expr[], ctx: Ctx) => Value;

const VALUE = err("#VALUE!");
const NA = err("#N/A");
const array = (rows: Scalar[][]): ArrayValue => ({ kind: "array", rows });

/** A whole number from an optional argument, or its default when it's left out. */
function int(args: Expr[], ctx: Ctx, i: number, d: number): number | FError {
  if (!given(args[i])) return d;
  const n = toNumber(ctx.eval(args[i]));
  return isErr(n) ? n : Math.trunc(n);
}

/** Delimiters: one text, or each cell of an array (any of them splits). */
function delimiters(v: Value): string[] | FError {
  const cells = isArray(v) ? v.rows.flat() : [scalar(v)];
  const out: string[] = [];
  for (const c of cells) {
    const t = toText(c);
    if (isErr(t)) return t;
    out.push(t);
  }
  return out;
}

/** Where the delimiters occur in text, left to right without overlapping; the longest one wins at a place. */
function find(text: string, ds: string[], ignoreCase: boolean): { at: number; len: number }[] {
  const t = ignoreCase ? text.toLowerCase() : text;
  const keys = ds.map((d) => (ignoreCase ? d.toLowerCase() : d)).filter((d) => d !== "").sort((a, b) => b.length - a.length);
  const empty = ds.includes("");
  const out: { at: number; len: number }[] = [];
  for (let i = 0; i <= t.length; ) {
    const d = keys.find((k) => t.startsWith(k, i));
    if (d !== undefined) {
      out.push({ at: i, len: d.length });
      i += d.length;
    } else {
      if (empty) out.push({ at: i, len: 0 }); // "" is found everywhere
      i++;
    }
  }
  return out;
}

/** TEXTBEFORE and TEXTAFTER(text, delimiter, [instance_num], [match_mode], [match_end], [if_not_found]). */
function around(after: boolean): Fn {
  return (args, ctx) => {
    if (args.length < 2 || args.length > 6) return VALUE;
    const text = toText(ctx.eval(args[0]!));
    if (isErr(text)) return text;
    const ds = delimiters(ctx.eval(args[1]!));
    if (isErr(ds)) return ds;
    const n = int(args, ctx, 2, 1);
    const mode = int(args, ctx, 3, 0);
    const end = int(args, ctx, 4, 0);
    for (const x of [n, mode, end]) if (isErr(x)) return x;
    const [inst, m, e] = [n, mode, end] as number[];
    if (inst === 0 || Math.abs(inst!) > text.length + 1 || (m !== 0 && m !== 1) || (e !== 0 && e !== 1)) return VALUE;
    const at = find(text, ds, m === 1);
    // match_end: the end of the text (or its start, counting back) is a delimiter too.
    if (e === 1) inst! > 0 ? at.push({ at: text.length, len: 0 }) : at.unshift({ at: 0, len: 0 });
    const k = inst! > 0 ? inst! - 1 : at.length + inst!;
    const hit = at[k];
    if (!hit) return given(args[5]) ? ctx.eval(args[5]) : NA;
    return after ? text.slice(hit.at + hit.len) : text.slice(0, hit.at);
  };
}

/** Text split at delimiters. */
function split(text: string, ds: string[], ignoreCase: boolean): string[] {
  const out: string[] = [];
  let from = 0;
  for (const d of find(text, ds.filter((x) => x !== ""), ignoreCase)) {
    out.push(text.slice(from, d.at));
    from = d.at + d.len;
  }
  out.push(text.slice(from));
  return out;
}

/** A pattern from text, Excel's case_sensitivity (0 matches case, 1 ignores it), and flags. */
function regex(pattern: Value, cs: number | FError, global: boolean): RegExp | FError {
  const p = toText(pattern);
  if (isErr(p)) return p;
  if (isErr(cs)) return cs;
  if (cs !== 0 && cs !== 1) return VALUE;
  try {
    return new RegExp(p, (cs === 1 ? "i" : "") + (global ? "g" : ""));
  } catch {
    return new FError("#VALUE!", "The pattern isn't a valid regular expression");
  }
}

/** A value written strictly, as in a formula: text in quotes ("a""b"), others as shown. */
function strict(v: Scalar): string {
  if (typeof v === "string") return `"${v.replaceAll('"', '""')}"`;
  return concise(v);
}
function concise(v: Scalar): string {
  if (v === null) return "";
  if (isErr(v)) return v.code;
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (typeof v === "number") return formatNumber(v);
  return v;
}

export const TEXT: Record<string, Fn> = {
  TEXTBEFORE: around(false),
  TEXTAFTER: around(true),
  /**
   * TEXTSPLIT(text, col_delimiter, [row_delimiter], [ignore_empty], [match_mode], [pad_with]):
   * text into rows, and rows into columns; short rows padded with pad_with (#N/A).
   */
  TEXTSPLIT: (args, ctx) => {
    if (args.length < 2 || args.length > 6) return VALUE;
    const text = toText(ctx.eval(args[0]!));
    if (isErr(text)) return text;
    const cols = given(args[1]) ? delimiters(ctx.eval(args[1])) : [];
    const rows = given(args[2]) ? delimiters(ctx.eval(args[2])) : [];
    if (isErr(cols)) return cols;
    if (isErr(rows)) return rows;
    if (cols.every((d) => d === "") && rows.every((d) => d === "")) return VALUE;
    const ignore = int(args, ctx, 3, 0);
    const mode = int(args, ctx, 4, 0);
    if (isErr(ignore)) return ignore;
    if (isErr(mode)) return mode;
    if (mode !== 0 && mode !== 1) return VALUE;
    const pad: Scalar = given(args[5]) ? scalar(ctx.eval(args[5])) : NA;
    const keep = (xs: string[]) => (ignore ? xs.filter((x) => x !== "") : xs);
    const lines = keep(rows.some((d) => d !== "") ? split(text, rows, mode === 1) : [text]).map((line) => keep(split(line, cols, mode === 1)));
    if (lines.length === 0) return VALUE;
    const w = lines.reduce((n, l) => Math.max(n, l.length), 1);
    return array(lines.map((l) => [...l, ...new Array<Scalar>(w - l.length).fill(pad)]));
  },
  /** REGEXTEST(text, pattern, [case_sensitivity]): whether the pattern matches somewhere in the text. */
  REGEXTEST: (args, ctx) => {
    if (args.length < 2 || args.length > 3) return VALUE;
    const text = toText(ctx.eval(args[0]!));
    if (isErr(text)) return text;
    const re = regex(ctx.eval(args[1]!), int(args, ctx, 2, 0), false);
    return isErr(re) ? re : re.test(text);
  },
  /**
   * REGEXEXTRACT(text, pattern, [return_mode], [case_sensitivity]): 0 the first match, 1 every
   * match, 2 the first match's groups (both as a row). #N/A if none.
   */
  REGEXEXTRACT: (args, ctx) => {
    if (args.length < 2 || args.length > 4) return VALUE;
    const text = toText(ctx.eval(args[0]!));
    if (isErr(text)) return text;
    const mode = int(args, ctx, 2, 0);
    if (isErr(mode)) return mode;
    if (mode < 0 || mode > 2) return VALUE;
    const re = regex(ctx.eval(args[1]!), int(args, ctx, 3, 0), true);
    if (isErr(re)) return re;
    const all = [...text.matchAll(re)];
    if (all.length === 0) return NA;
    if (mode === 0) return all[0]![0];
    if (mode === 1) return array([all.map((m) => m[0])]);
    const groups = all[0]!.slice(1);
    return groups.length === 0 ? array([[all[0]![0]]]) : array([groups.map((g) => g ?? "")]);
  },
  /**
   * REGEXREPLACE(text, pattern, replacement, [occurrence], [case_sensitivity]): every match
   * replaced (occurrence 0), or the nth (from the end, if negative). $1 in the replacement is
   * the first group.
   */
  REGEXREPLACE: (args, ctx) => {
    if (args.length < 3 || args.length > 5) return VALUE;
    const text = toText(ctx.eval(args[0]!));
    const by = toText(ctx.eval(args[2]!));
    if (isErr(text)) return text;
    if (isErr(by)) return by;
    const n = int(args, ctx, 3, 0);
    if (isErr(n)) return n;
    const re = regex(ctx.eval(args[1]!), int(args, ctx, 4, 0), true);
    if (isErr(re)) return re;
    const count = n === 0 ? 0 : [...text.matchAll(re)].length;
    const target = n > 0 ? n - 1 : count + n;
    let i = -1;
    return text.replace(re, (...m) => {
      i++;
      const groups = m.slice(0, -2).filter((x) => typeof x === "string" || x === undefined) as (string | undefined)[];
      if (n !== 0 && i !== target) return groups[0]!;
      return by.replace(/\$(\d+|&)/g, (whole, g: string) => (g === "&" ? groups[0]! : (groups[Number(g)] ?? "")));
    });
  },
  /** ARRAYTOTEXT(array, [format]): "1, 2, a" (0), or as written in a formula, {1,2;"a",TRUE} (1). */
  ARRAYTOTEXT: (args, ctx) => {
    if (args.length < 1 || args.length > 2) return VALUE;
    const v = ctx.eval(args[0]!);
    const f = int(args, ctx, 1, 0);
    if (isErr(f)) return f;
    if (f !== 0 && f !== 1) return VALUE;
    const rows = isArray(v) ? v.rows : [[scalar(v)]];
    if (f === 0) return rows.flat().map(concise).join(", ");
    return `{${rows.map((r) => r.map(strict).join(",")).join(";")}}`;
  },
  /** VALUETOTEXT(value, [format]): a value as text; text in quotes with format 1. */
  VALUETOTEXT: (args, ctx) => {
    if (args.length < 1 || args.length > 2) return VALUE;
    const v = scalar(ctx.eval(args[0]!));
    const f = int(args, ctx, 1, 0);
    if (isErr(f)) return f;
    if (f !== 0 && f !== 1) return VALUE;
    return f === 1 ? strict(v) : concise(v);
  },
  /** ENCODEURL(text): every character but letters, digits and - _ . ~ written as %XX of its UTF-8. */
  ENCODEURL: (args, ctx) => {
    if (args.length !== 1) return VALUE;
    const t = toText(ctx.eval(args[0]!));
    if (isErr(t)) return t;
    return encodeURIComponent(t).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  },
  /** HYPERLINK(link, [friendly_name]): a cell can't link anywhere, so the name it would show (or the link). */
  HYPERLINK: (args, ctx) => {
    if (args.length < 1 || args.length > 2) return VALUE;
    return scalar(ctx.eval(given(args[1]) ? args[1] : args[0]!));
  },
};

// ---------------------------------------------------------------- the older ones

/** A function of text arguments and then whole numbers; a left-out one at the end is undefined. `kinds`: "t" or "n" for each. */
const of = (kinds: string, min: number, f: (ts: string[], ns: (number | undefined)[]) => Value): Fn => (args, ctx) => {
  if (args.length < min || args.length > kinds.length) return VALUE;
  const ts: string[] = [];
  const ns: number[] = [];
  let first: FError | null = null;
  args.forEach((a, i) => {
    const v = kinds[i] === "t" ? toText(ctx.eval(a)) : toNumber(ctx.eval(a));
    if (isErr(v)) first ??= v;
    else if (typeof v === "string") ts.push(v);
    else ns.push(Math.trunc(v));
  });
  return first ?? f(ts, ns);
};
/** What Windows' character set, which CHAR and CODE go by, has at 128 to 159; the rest are Unicode's. */
const CP1252 = "\u20ac\x81\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\x8d\u017d\x8f\x90\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\x9d\u017e\u0178";
/** The most characters a cell holds. */
const MAX_TEXT = 32_767;

/** FIND and SEARCH(find, within, [start]): where it is, from 1. SEARCH ignores case and takes wildcards. */
const position = (wild: boolean): Fn => of("ttn", 2, ([what, within], [start = 1]) => {
  if (start < 1 || start > within!.length + 1) return VALUE;
  if (what === "") return start;
  if (!wild) return within!.indexOf(what!, start - 1) + 1 || VALUE;
  const re = new RegExp(wildSource(what!), "gi");
  re.lastIndex = start - 1;
  const m = re.exec(within!);
  return m ? m.index + 1 : VALUE;
});

Object.assign(TEXT, {
  CHAR: of("n", 1, (_, [n]) => (n! < 1 || n! > 255 ? VALUE : n! >= 128 && n! < 160 ? CP1252[n! - 128]! : String.fromCharCode(n!))),
  CODE: of("t", 1, ([t]) => (t === "" ? VALUE : CP1252.includes(t![0]!) ? CP1252.indexOf(t![0]!) + 128 : t!.codePointAt(0)!)),
  UNICHAR: of("n", 1, (_, [n]) => (n! < 1 || n! > 0x10ffff || (n! >= 0xd800 && n! < 0xe000) ? VALUE : String.fromCodePoint(n!))),
  UNICODE: of("t", 1, ([t]) => t!.codePointAt(0) ?? VALUE),
  /** CLEAN(text): without its control characters. */
  // eslint-disable-next-line no-control-regex
  CLEAN: of("t", 1, ([t]) => t!.replace(/[\x00-\x1f]/g, "")),
  EXACT: of("tt", 2, ([a, b]) => a === b),
  FIND: position(false),
  SEARCH: position(true),
  REPT: of("tn", 2, ([t], [n]) => (n! < 0 || t!.length * n! > MAX_TEXT ? VALUE : t!.repeat(n!))),
  /** REPLACE(text, start, count, new): some characters by place. */
  REPLACE: of("tnnt", 4, ([t, by], [start, n]) => (start! < 1 || n! < 0 ? VALUE : t!.slice(0, start! - 1) + by! + t!.slice(start! - 1 + n!))),
  /** SUBSTITUTE(text, old, new, [instance]): every one, or only the instance-th. */
  SUBSTITUTE: of("tttn", 3, ([t, old, by], [k]) => {
    if (k !== undefined && k < 1) return VALUE;
    if (old === "") return t!;
    const parts = t!.split(old!);
    if (k === undefined) return parts.join(by);
    return k >= parts.length ? t! : parts.slice(0, k).join(old) + by! + parts.slice(k).join(old);
  }),
  /** TEXTJOIN(delimiter, ignore_empty, ...): an array of delimiters is used in turn. */
  TEXTJOIN: (args: Expr[], ctx: Ctx): Value => {
    if (args.length < 3) return VALUE;
    const ds = delimiters(ctx.eval(args[0]!));
    const skip = toBool(ctx.eval(args[1]!));
    if (isErr(ds)) return ds;
    if (isErr(skip)) return skip;
    let out = "";
    let n = 0;
    for (const a of args.slice(2)) {
      const v = ctx.eval(a);
      for (const row of isArray(v) ? v.rows : [[scalar(v)]]) for (const x of row) {
        const t = toText(x);
        if (isErr(t)) return t;
        if (skip && t === "") continue;
        out += (n ? ds[(n - 1) % ds.length]! : "") + t;
        n++;
      }
    }
    return out;
  },
  /** T(value): text as it is, "" for anything else but an error. */
  T: (args: Expr[], ctx: Ctx): Value => {
    if (args.length !== 1) return VALUE;
    const v = scalar(ctx.eval(args[0]!));
    return typeof v === "string" || isErr(v) ? v : "";
  },
  /** VALUE(text): the number, date or time it reads as; with a currency sign, thousands or a % too. */
  VALUE: (args: Expr[], ctx: Ctx): Value => {
    if (args.length !== 1) return VALUE;
    const v = scalar(ctx.eval(args[0]!));
    if (typeof v === "boolean") return VALUE;
    const n = toNumber(v);
    if (typeof v !== "string" || !isErr(n)) return n;
    const m = /^\s*([-+]?)[$\u20ac\u00a3]?\s*((?:\d[\d,]*)?(?:\.\d*)?)\s*(%?)\s*$/.exec(v);
    if (!m || !/\d/.test(m[2]!)) return VALUE;
    const x = Number(m[2]!.replaceAll(",", "")) / (m[3] ? 100 : 1);
    return m[1] === "-" ? -x : x;
  },
});
