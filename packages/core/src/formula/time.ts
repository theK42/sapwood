// Dates and durations (DESIGN §5.3). Formulas see a date as a spreadsheet serial number (days
// since 1899-12-30, UTC) and a duration as days, as Excel does, so arithmetic and Excel's date
// functions work: `=start + 7`, `=end - start`, `=EDATE(start, 1)`. Durations are written
// as Sapwood writes them anywhere: `1h 5m 30s`, `90s`, `1.5d`, `PT1H30M`. In a formula that's
// a literal of its own (`=cooldown > 30s`), Sapwood's addition to Excel's syntax.
//
// Stored and exported, a date stays ISO 8601 text and a duration seconds; this is the
// conversion between those and what formulas see, and back for showing a result.

const DAY = 86_400;
/** Spreadsheet serial day 0. Serials match Excel's from 1900-03-01 (Excel counts a 29 February 1900). */
const EPOCH = Date.UTC(1899, 11, 30);

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i;

/** An ISO 8601 date or date-time as UTC milliseconds; no offset means UTC. Null if it isn't one. */
export function isoMs(text: string): number | null {
  const m = DATE_RE.exec(text.trim());
  if (!m) return null;
  const [, y, mo, d, h = "0", mi = "0", s = "0", frac, off] = m;
  const n = Number;
  let ms = Date.UTC(n(y!), n(mo!) - 1, n(d!), n(h), n(mi), n(s), frac ? Math.round(Number(frac) * 1000) : 0);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== n(y!) || check.getUTCMonth() !== n(mo!) - 1 || check.getUTCDate() !== n(d!) || n(h) > 23 || n(mi) > 59 || n(s) > 59) return null;
  if (off && off.toUpperCase() !== "Z") {
    const sign = off[0] === "-" ? -1 : 1;
    const digits = off.slice(1).replace(":", "");
    ms -= sign * (n(digits.slice(0, 2)) * 60 + n(digits.slice(2))) * 60_000;
  }
  return ms;
}

/** UTC milliseconds as the ISO text Sapwood stores: `2026-11-14T18:00:00Z`. */
export function isoText(ms: number): string {
  const iso = new Date(ms).toISOString();
  return iso.endsWith(".000Z") ? iso.slice(0, -5) + "Z" : iso;
}

/** An ISO date's serial number, or null if the text isn't a date. */
export function dateSerial(text: string): number | null {
  const ms = isoMs(text);
  return ms === null ? null : (ms - EPOCH) / (DAY * 1000);
}

/** A serial number as UTC milliseconds, to the millisecond. */
export const serialMs = (serial: number): number => EPOCH + Math.round(serial * DAY * 1000);

const UNIT_SECONDS: Record<string, number> = { w: 604800, d: 86400, h: 3600, m: 60, s: 1, ms: 0.001 };
const ISO_DURATION = /^P(?:(\d+(?:\.\d+)?)W)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i;
/** One piece of a duration: a number and its unit. */
export const DURATION_PIECE = /([+-]?\d+(?:\.\d+)?|[+-]?\.\d+)\s*(ms|w|d|h|m|s)(?![a-z])/iy;

/** `1h 5m 30s`, `90s`, `1.5h`, `250ms` or ISO 8601 `PT1H30M` in seconds (to the microsecond); null if it isn't one. */
export function durationSeconds(text: string): number | null {
  const t = text.trim();
  if (t === "") return null;
  const iso = ISO_DURATION.exec(t);
  if (iso && t.length > 1 && !/T$/i.test(t)) {
    const [, w = "0", d = "0", h = "0", m = "0", s = "0"] = iso;
    return micro(Number(w) * 604800 + Number(d) * 86400 + Number(h) * 3600 + Number(m) * 60 + Number(s));
  }
  let total = 0;
  let i = 0;
  while (i < t.length) {
    DURATION_PIECE.lastIndex = i;
    const m = DURATION_PIECE.exec(t);
    if (!m) return null;
    total += Number(m[1]) * UNIT_SECONDS[m[2]!.toLowerCase()]!;
    i = DURATION_PIECE.lastIndex;
    while (t[i] === " ") i++;
  }
  return micro(total);
}

/** A duration's value in formulas: days. */
export function durationDays(text: string): number | null {
  const s = durationSeconds(text);
  return s === null ? null : s / DAY;
}

const micro = (x: number) => Math.round(x * 1e6) / 1e6;

/** What a cell's number stands for, to show it: a date, a duration, or a plain number. */
export type TimeKind = "date" | "duration";

/** A serial number as a date: `2026-11-14`, or `2026-11-14 18:00` (with seconds if any). */
export function showDate(serial: number): string {
  if (!(Math.abs(serial) < 1e8)) return String(serial); // past any date JavaScript has
  const iso = isoText(serialMs(serial)); // 2026-11-14T18:00:00Z
  const [day, rest] = iso.slice(0, -1).split("T") as [string, string];
  if (rest === "00:00:00") return day;
  return `${day} ${rest.endsWith(":00") ? rest.slice(0, 5) : rest}`;
}

/** Days as a duration: `1d 2h 30m`, `1h 5m 30s`, `250ms`, `-5m`, `0s`. */
export function showDuration(days: number): string {
  let ms = Math.round(days * DAY * 1000);
  if (ms === 0) return "0s";
  const sign = ms < 0 ? "-" : "";
  ms = Math.abs(ms);
  const parts: string[] = [];
  for (const [unit, size] of [["d", 86_400_000], ["h", 3_600_000], ["m", 60_000], ["s", 1000], ["ms", 1]] as const) {
    const n = Math.floor(ms / size);
    if (n > 0) parts.push(`${n}${unit}`);
    ms -= n * size;
  }
  return sign + parts.join(" ");
}
