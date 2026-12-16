// Excel's number formats, as TEXT(value, format) applies them: "#,##0.00", "0%", "0.00E+00",
// "# ?/?", "yyyy-mm-dd", "h:mm AM/PM", "[h]:mm", "0;(0);-", "[>=100]0;0.0", "@ units", and
// "General". Dates are serial numbers from 1899-12-30, as everywhere here (time.ts).

import { serialMs } from "./time.ts";

/** A format applied to a number: its text, or null where Excel gives #VALUE! (a date before 1899-12-30). */
export function applyFormat(x: number, format: string): string | null {
  const sections = split(format);
  const s = pick(sections, x);
  if (!s) return "";
  // A negative number in a section of its own shows without its minus sign; the section writes one if it wants.
  const v = s.abs ? Math.abs(x) : x;
  return render(s.tokens, v);
}

/** A format applied to text: the text section's (the fourth, or one with @), or the text as it is. */
export function applyTextFormat(t: string, format: string): string {
  const sections = split(format);
  const s = sections.length >= 4 ? sections[3] : sections.find((x) => x.tokens.some((k) => k.t === "text"));
  if (!s) return t;
  return s.tokens.map((k) => (k.t === "text" ? t : k.t === "lit" ? k.s : "")).join("");
}

// ---------------------------------------------------------------- sections

type Token =
  | { t: "lit"; s: string }
  | { t: "digit"; c: "0" | "#" | "?" }
  | { t: "point" }
  | { t: "comma" }
  | { t: "percent" }
  | { t: "exp"; plus: boolean; s: string }
  | { t: "slash" }
  | { t: "text" }
  | { t: "general" }
  | { t: "date"; s: string }
  | { t: "ampm"; s: string }
  | { t: "elapsed"; c: "h" | "m" | "s"; n: number }
  | { t: "subsec"; n: number };

interface Section {
  tokens: Token[];
  cond: { op: string; n: number } | null;
  abs: boolean;
}

/** The format's sections, at semicolons outside quotes and brackets. */
function split(format: string): Section[] {
  const parts: string[] = [];
  let cur = "";
  for (let i = 0; i < format.length; i++) {
    const c = format[i]!;
    if (c === '"') {
      const j = format.indexOf('"', i + 1);
      const end = j < 0 ? format.length : j;
      cur += format.slice(i, end + 1);
      i = end;
    } else if (c === "\\" && i + 1 < format.length) {
      cur += c + format[++i];
    } else if (c === "[") {
      const j = format.indexOf("]", i);
      const end = j < 0 ? format.length : j;
      cur += format.slice(i, end + 1);
      i = end;
    } else if (c === ";") {
      parts.push(cur);
      cur = "";
    } else cur += c;
  }
  parts.push(cur);
  return parts.map(tokenize);
}

/** Which section a number takes: by the sections' conditions, or positive; negative; zero. */
function pick(sections: Section[], x: number): Section | null {
  if (sections.some((s) => s.cond)) {
    // [>100]a;[<0]b;c: the first condition met, else the next section without one.
    for (const s of sections.slice(0, 3)) if (s.cond && test(s.cond, x)) return { ...s, abs: s.cond.op.startsWith("<") && s.cond.n <= 0 && x < 0 };
    const rest = sections.slice(0, 3).filter((s) => !s.cond);
    return rest[0] ? { ...rest[0], abs: false } : null;
  }
  const n = sections.length;
  if (x < 0 && n >= 2) return { ...sections[1]!, abs: true };
  if (x === 0 && n >= 3) return { ...sections[2]!, abs: false };
  return { ...sections[0]!, abs: false };
}

function test(c: { op: string; n: number }, x: number): boolean {
  switch (c.op) {
    case "<": return x < c.n;
    case "<=": return x <= c.n;
    case ">": return x > c.n;
    case ">=": return x >= c.n;
    case "=": return x === c.n;
    case "<>": return x !== c.n;
  }
  return false;
}

const DATE_CODE = /^(y+|m+|d+|h+|s+|e+)/i;

function tokenize(src: string): Section {
  const tokens: Token[] = [];
  let cond: Section["cond"] = null;
  const lit = (s: string) => {
    const last = tokens.at(-1);
    if (last?.t === "lit") last.s += s;
    else tokens.push({ t: "lit", s });
  };
  for (let i = 0; i < src.length; ) {
    const c = src[i]!;
    const rest = src.slice(i);
    if (c === '"') {
      const j = src.indexOf('"', i + 1);
      lit(src.slice(i + 1, j < 0 ? src.length : j));
      i = j < 0 ? src.length : j + 1;
    } else if (c === "\\") {
      lit(src[i + 1] ?? "");
      i += 2;
    } else if (c === "_") {
      lit(" "); // the width of the next character: a space
      i += 2;
    } else if (c === "*") {
      i += 2; // repeat to fill the cell: nothing, in text
    } else if (c === "[") {
      const j = src.indexOf("]", i);
      const inner = src.slice(i + 1, j < 0 ? src.length : j);
      i = j < 0 ? src.length : j + 1;
      const m = /^(<=|>=|<>|<|>|=)\s*(-?[\d.]+)$/.exec(inner);
      const e = /^(h+|m+|s+)$/i.exec(inner);
      if (m) cond = { op: m[1]!, n: Number(m[2]) };
      else if (e) tokens.push({ t: "elapsed", c: e[1]![0]!.toLowerCase() as "h" | "m" | "s", n: e[1]!.length });
      else if (inner.startsWith("$")) lit(inner.slice(1).split("-")[0]!); // [$€-407]: the currency symbol
      // colours ([Red]) and the rest: nothing to show
    } else if (/^general/i.test(rest)) {
      tokens.push({ t: "general" });
      i += 7;
    } else if (/^(am\/pm|a\/p)/i.test(rest)) {
      const m = /^(am\/pm|a\/p)/i.exec(rest)![0];
      tokens.push({ t: "ampm", s: m });
      i += m.length;
    } else if (c === "0" || c === "#" || c === "?") {
      tokens.push({ t: "digit", c });
      i++;
    } else if (c === "." ) {
      // After seconds, .00 is fractions of a second.
      const m = /^\.(0+)/.exec(rest);
      const prev = [...tokens].reverse().find((k) => k.t !== "lit");
      if (m && ((prev?.t === "date" && /^s/i.test(prev.s)) || (prev?.t === "elapsed" && prev.c === "s"))) {
        tokens.push({ t: "subsec", n: m[1]!.length });
        i += m[0].length;
      } else {
        tokens.push({ t: "point" });
        i++;
      }
    } else if (c === ",") {
      tokens.push({ t: "comma" });
      i++;
    } else if (c === "%") {
      tokens.push({ t: "percent" });
      i++;
    } else if ((c === "E" || c === "e") && (src[i + 1] === "+" || src[i + 1] === "-")) {
      tokens.push({ t: "exp", plus: src[i + 1] === "+", s: c });
      i += 2;
    } else if (c === "/") {
      tokens.push({ t: "slash" });
      i++;
    } else if (c === "@") {
      tokens.push({ t: "text" });
      i++;
    } else if (DATE_CODE.test(rest)) {
      const m = DATE_CODE.exec(rest)![0];
      tokens.push({ t: "date", s: m.toLowerCase() });
      i += m.length;
    } else {
      lit(c);
      i++;
    }
  }
  return { tokens, cond, abs: false };
}

// ---------------------------------------------------------------- rendering

function render(tokens: Token[], x: number): string | null {
  if (tokens.some((k) => k.t === "date" || k.t === "ampm" || k.t === "elapsed")) return dateTime(tokens, x);
  if (tokens.some((k) => k.t === "exp")) return scientific(tokens, x);
  if (isFraction(tokens)) return fraction(tokens, x);
  if (!tokens.some((k) => k.t === "digit")) {
    // No digits to show: General, or literal text alone ("-" for a zero section).
    const shown: Partial<Record<Token["t"], string>> = { percent: "%", comma: ",", point: ".", slash: "/" };
    return tokens.map((k) => (k.t === "general" || k.t === "text" ? general(x) : k.t === "lit" ? k.s : (shown[k.t] ?? ""))).join("");
  }
  return fixed(tokens, x);
}

/** Excel's General: up to 11 characters, an exponent past them (1.23457E+11). */
export function general(x: number): string {
  if (x === 0) return "0";
  const ax = Math.abs(x);
  if (ax >= 1e11 || ax < 1e-9) {
    const [m, e] = x.toExponential(5).split("e") as [string, string];
    const mant = m.includes(".") ? m.replace(/0+$/, "").replace(/\.$/, "") : m;
    const ev = Number(e);
    return `${mant}E${ev < 0 ? "-" : "+"}${String(Math.abs(ev)).padStart(2, "0")}`;
  }
  const intDigits = Math.max(1, Math.floor(Math.log10(ax)) + 1);
  const places = Math.max(0, 10 - intDigits); // 11 characters with the point
  const r = round(ax, places);
  let s = r.frac ? `${r.int}.${r.frac}`.replace(/0+$/, "").replace(/\.$/, "") : r.int;
  if (s.length > 11) s = round(ax, Math.max(0, places - (s.length - 11))).int;
  return (x < 0 ? "-" : "") + s;
}

/**
 * |x| rounded to `places` decimals, half away from zero, in decimal: Excel shows 1.005 as 1.01
 * at two places (15 significant digits first, as it stores them), where toFixed gives 1.00.
 */
function round(ax: number, places: number): { int: string; frac: string } {
  const [m, e] = ax.toExponential(14).split("e") as [string, string];
  let digits = m.replace(".", "");
  let point = Number(e) + 1; // digits before the decimal point
  // Keep `point + places` digits, rounding on the next.
  const keep = point + places;
  if (keep < 0) return { int: "0", frac: "0".repeat(places) };
  if (digits.length < keep + 1) digits = digits.padEnd(keep + 1, "0");
  const next = Number(digits[keep] ?? "0");
  let kept = digits.slice(0, keep);
  if (next >= 5) {
    // add one to the kept digits
    const arr = kept.split("").map(Number);
    let i = arr.length - 1;
    for (; i >= 0; i--) {
      if (arr[i]! < 9) {
        arr[i]!++;
        break;
      }
      arr[i] = 0;
    }
    kept = arr.join("");
    if (i < 0) {
      kept = "1" + kept;
      point++;
    }
  }
  if (point <= 0) {
    const frac = ("0".repeat(-point) + kept).slice(0, places).padEnd(places, "0");
    return { int: "0", frac };
  }
  const int = kept.slice(0, point).padEnd(point, "0").replace(/^0+(?=\d)/, "") || "0";
  return { int, frac: kept.slice(point).padEnd(places, "0") };
}

/** 0, #, ? placeholders with a decimal point, thousands, scaling and percent. */
function fixed(tokens: Token[], x: number): string {
  const pointAt = tokens.findIndex((k) => k.t === "point");
  const intEnd = pointAt < 0 ? tokens.length : pointAt;
  const digitIdx = tokens.map((k, i) => (k.t === "digit" ? i : -1)).filter((i) => i >= 0);
  const intDigits = digitIdx.filter((i) => i < intEnd);
  const fracDigits = digitIdx.filter((i) => i > intEnd);
  // Commas: between integer digits they group thousands; after the last digit, each divides by 1,000.
  let scale = 0;
  let grouping = false;
  tokens.forEach((k, i) => {
    if (k.t !== "comma") return;
    if (intDigits.some((d) => d < i) && intDigits.some((d) => d > i)) grouping = true; // #,##0
    else if (digitIdx.some((d) => d < i) && !digitIdx.some((d) => d > i)) scale++; // 0,, is millions
  });

  const percents = tokens.filter((k) => k.t === "percent").length;
  const r = round((Math.abs(x) * 100 ** percents) / 1000 ** scale, fracDigits.length);
  const neg = x < 0; // Excel shows -0.001 as -0 at no decimals
  // The integer part: digits from the right into the placeholders; the leftmost takes any more.
  let intStr = r.int === "0" ? "" : r.int;
  const zeros = intDigits.length - intDigits.findIndex((i) => (tokens[i] as { c: string }).c === "0");
  const minLen = intDigits.some((i) => (tokens[i] as { c: string }).c === "0") ? zeros : 0;
  const out: string[] = tokens.map((k) => (k.t === "lit" ? k.s : k.t === "percent" ? "%" : k.t === "slash" ? "/" : ""));
  if (grouping) {
    let s = intStr.padStart(minLen, "0");
    s = s.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    // Placeholders to the left of the zeros that show as spaces (?) keep their width.
    if (intDigits.length) out[intDigits[0]!] = s;
  } else {
    let rest = intStr;
    for (let j = intDigits.length - 1; j >= 0; j--) {
      const at = intDigits[j]!;
      const c = (tokens[at] as { c: string }).c;
      if (j === 0) out[at] = rest.length ? rest : c === "0" ? "0" : c === "?" ? " " : "";
      else if (rest.length) {
        out[at] = rest.at(-1)!;
        rest = rest.slice(0, -1);
      } else out[at] = c === "0" ? "0" : c === "?" ? " " : "";
    }
  }
  if (pointAt >= 0) {
    out[pointAt] = ".";
    // # after the point drops trailing zeros; ? shows them as spaces.
    let frac = r.frac;
    const cs = fracDigits.map((i) => (tokens[i] as { c: string }).c);
    for (let j = cs.length - 1; j >= 0 && frac[j] === "0" && cs[j] !== "0"; j--) frac = frac.slice(0, j) + (cs[j] === "?" ? " " : "\u0000") + frac.slice(j + 1);
    fracDigits.forEach((at, j) => (out[at] = frac[j] === "\u0000" ? "" : frac[j]!));
  }
  const s = out.join("");
  return (neg ? "-" : "") + s;
}

/** 0.00E+00: a mantissa with as many integer digits as placeholders, and an exponent. */
function scientific(tokens: Token[], x: number): string {
  const e = tokens.findIndex((k) => k.t === "exp");
  const head = tokens.slice(0, e);
  const tail = tokens.slice(e + 1);
  const exp = tokens[e] as { plus: boolean; s: string };
  const intCount = head.filter((k, i) => k.t === "digit" && !head.slice(0, i).some((p) => p.t === "point")).length || 1;
  const fracCount = head.filter((k, i) => k.t === "digit" && head.slice(0, i).some((p) => p.t === "point")).length;
  const ax = Math.abs(x) * 100 ** head.filter((k) => k.t === "percent").length;
  let n = ax === 0 ? 0 : Math.floor(Math.log10(ax));
  // With more than one integer placeholder and a #, the exponent steps by that many (engineering: ##0.0E+0).
  const eng = intCount > 1 && head.some((k) => k.t === "digit" && k.c === "#");
  n = eng ? Math.floor(n / intCount) * intCount : n - (intCount - 1);
  let m = ax / 10 ** n;
  let r = round(m, fracCount);
  if (r.int.length > intCount && !eng) {
    n++;
    m = ax / 10 ** n;
    r = round(m, fracCount);
  }
  const mant = fixed(head, Number(`${r.int}.${r.frac || "0"}`));
  const expDigits = tail.filter((k) => k.t === "digit").length || 1;
  const sign = n < 0 ? "-" : exp.plus ? "+" : "";
  const after = tail.filter((k) => k.t === "lit").map((k) => (k as { s: string }).s).join("");
  return (x < 0 ? "-" : "") + mant + exp.s + sign + String(Math.abs(n)).padStart(expDigits, "0") + after;
}

function isFraction(tokens: Token[]): boolean {
  const s = tokens.findIndex((k) => k.t === "slash");
  return s > 0 && tokens.slice(0, s).some((k) => k.t === "digit") && tokens.slice(s + 1).some((k) => k.t === "digit" || (k.t === "lit" && /\d/.test(k.s)));
}

/** # ?/?: a whole number and a fraction, the closest with as many denominator digits, or over a fixed denominator (?/8). */
function fraction(tokens: Token[], x: number): string {
  const s = tokens.findIndex((k) => k.t === "slash");
  const before = tokens.slice(0, s);
  const after = tokens.slice(s + 1);
  // The numerator is the last run of digit placeholders before the slash; a run before that (after a space) is the whole number.
  let numStart = before.length;
  while (numStart > 0 && before[numStart - 1]!.t === "digit") numStart--;
  const numTok = before.slice(numStart);
  const lead = before.slice(0, numStart);
  const hasWhole = lead.some((k) => k.t === "digit");
  const denTok = after.filter((k) => k.t === "digit");
  const fixedDen = after.map((k) => (k.t === "lit" ? k.s : "")).join("").match(/^\d+/)?.[0];
  const ax = Math.abs(x);
  let whole = hasWhole ? Math.floor(ax) : 0;
  const f = hasWhole ? ax - whole : ax;
  let num: number;
  let den: number;
  if (fixedDen) {
    den = Number(fixedDen);
    num = Math.round(f * den);
  } else {
    [num, den] = closest(f, 10 ** Math.min(7, Math.max(1, denTok.length)) - 1); // past 7 digits, the search could take minutes
  }
  if (hasWhole && num === den) {
    whole++;
    num = 0;
  }
  const pad = (n: number, toks: Token[], left: boolean) => {
    const str = String(n);
    const width = toks.length;
    if (str.length >= width) return str;
    const fill = toks.slice(0, width - str.length).map((k) => ((k as { c: string }).c === "0" ? "0" : (k as { c: string }).c === "?" ? " " : "")).join("");
    return left ? fill + str : str + fill;
  };
  const wholeText = lead.map((k) => (k.t === "lit" ? k.s : "")).join("");
  const wholeDigits = lead.filter((k) => k.t === "digit");
  let w = "";
  if (hasWhole) w = whole === 0 ? (wholeDigits.some((k) => (k as { c: string }).c === "0") ? "0" : "") : String(whole);
  const sign = x < 0 ? "-" : "";
  if (hasWhole && num === 0) {
    // No fraction: the whole number, and spaces where the fraction would be (for ?), so they line up.
    const width = wholeText.length + numTok.length + 1 + (fixedDen ? fixedDen.length : denTok.length);
    const q = [...numTok, ...denTok].some((k) => (k as { c: string }).c === "?");
    return sign + (w || "0") + (q ? " ".repeat(width) : "");
  }
  const denText = fixedDen ? fixedDen : pad(den, denTok, false);
  const tailText = after.map((k) => (k.t === "lit" ? k.s : "")).join("").replace(/^\d+/, "");
  return sign + w + wholeText + pad(num, numTok, true) + "/" + denText + tailText;
}

/** The fraction closest to f with a denominator up to `max` (Stern–Brocot). */
function closest(f: number, max: number): [number, number] {
  let [a, b, c, d] = [0, 1, 1, 1];
  let best: [number, number] = Math.abs(f) < Math.abs(1 - f) ? [0, 1] : [1, 1];
  while (b + d <= max) {
    const mn = a + c;
    const md = b + d;
    if (Math.abs(mn / md - f) < Math.abs(best[0] / best[1] - f)) best = [mn, md];
    if (mn / md === f) break;
    if (f > mn / md) [a, b] = [mn, md];
    else [c, d] = [mn, md];
  }
  return best;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** Dates and times: the serial rounded to the smallest unit shown, then each part. */
function dateTime(tokens: Token[], x: number): string | null {
  if (x < 0 || x >= 2958466) return null; // before 1899-12-30, or after 9999-12-31
  const sub = Math.max(0, ...tokens.map((k) => (k.t === "subsec" ? k.n : 0)));
  // m means minutes right after hours or right before seconds; months otherwise.
  const kinds = tokens.map((k, i) => {
    if (k.t !== "date" || k.s[0] !== "m" || k.s.length > 2) return null;
    const prev = tokens.slice(0, i).reverse().find((p) => p.t === "date" || p.t === "elapsed");
    const next = tokens.slice(i + 1).find((p) => p.t === "date" || p.t === "elapsed");
    const isHour = (p: Token | undefined) => (p?.t === "date" && p.s[0] === "h") || (p?.t === "elapsed" && p.c === "h");
    const isSec = (p: Token | undefined) => (p?.t === "date" && p.s[0] === "s") || (p?.t === "elapsed" && p.c === "s");
    return isHour(prev) || isSec(next) ? "minute" : null;
  });
  const unit = 10 ** sub; // parts of a second shown
  const total = Math.round(x * 86400 * unit); // in those parts
  const day = Math.floor(total / (86400 * unit));
  const secs = (total - day * 86400 * unit) / unit; // seconds into the day
  const t = new Date(serialMs(day));
  const [Y, M, D, W] = [t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate(), t.getUTCDay()];
  const h = Math.floor(secs / 3600);
  const mi = Math.floor((secs % 3600) / 60);
  const s = Math.floor(secs % 60);
  const frac = Math.round((secs - Math.floor(secs)) * unit);
  const twelve = tokens.some((k) => k.t === "ampm");
  const two = (n: number) => String(n).padStart(2, "0");
  return tokens
    .map((k, i) => {
      switch (k.t) {
        case "lit":
          return k.s;
        case "ampm": {
          const pm = h >= 12;
          if (/^a\/p$/i.test(k.s)) return pm ? (k.s[2] === "P" ? "P" : "p") : k.s[0] === "A" ? "A" : "a";
          return pm ? "PM" : "AM";
        }
        case "elapsed": {
          const whole = k.c === "h" ? Math.floor(total / (3600 * unit)) : k.c === "m" ? Math.floor(total / (60 * unit)) : Math.floor(total / unit);
          return String(whole).padStart(k.n, "0");
        }
        case "subsec":
          return "." + String(frac).padStart(sub, "0").slice(0, k.n);
        case "date": {
          const c = k.s[0]!;
          const n = k.s.length;
          if (c === "y" || c === "e") return n <= 2 ? two(Y % 100) : String(Y);
          if (c === "d") return n === 1 ? String(D) : n === 2 ? two(D) : n === 3 ? DAYS[W]!.slice(0, 3) : DAYS[W]!;
          if (c === "h") {
            const hh = twelve ? h % 12 || 12 : h;
            return n === 1 ? String(hh) : two(hh);
          }
          if (c === "s") return n === 1 ? String(s) : two(s);
          if (c === "m") {
            if (kinds[i] === "minute") return n === 1 ? String(mi) : two(mi);
            return n === 1 ? String(M + 1) : n === 2 ? two(M + 1) : n === 3 ? MONTHS[M]!.slice(0, 3) : n === 5 ? MONTHS[M]![0]! : MONTHS[M]!;
          }
          return "";
        }
        case "digit":
          return (k as { c: string }).c === "0" ? "0" : "";
        case "point":
          return ".";
        case "comma":
          return ",";
        case "slash":
          return "/";
        case "percent":
          return "%";
        case "text":
        case "general":
          return general(x);
        default:
          return "";
      }
    })
    .join("");
}
