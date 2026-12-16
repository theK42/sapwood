// Excel's date and time functions, on serial numbers in UTC (time.ts). Never in
// the machine's own time zone: the same formula would give a different day on another machine.
// Each follows Excel's documentation; the oracle test checks them against IronCalc.

import { type Expr, given } from "./bind.ts";
import { dateSerial, serialMs } from "./time.ts";
import { type FError, type Value, err, isArray, isErr, scalar, toNumber, toText } from "./values.ts";

type Ctx = { eval(e: Expr): Value };
type Fn = (args: Expr[], ctx: Ctx) => Value;

const DAY_MS = 86_400_000;
const EPOCH = Date.UTC(1899, 11, 30);
const NUM = err("#NUM!");
const VALUE = err("#VALUE!");
/** The last day Excel has, 9999-12-31. */
const LAST = 2_958_465;
/** A date's serial, or #NUM! for one before 1899-12-30 or after 9999-12-31. */
const inRange = (s: number): number | FError => (s >= 0 && s <= LAST ? s : NUM);

/** A serial's calendar date (UTC). */
function ymd(serial: number): { y: number; m: number; d: number; dow: number } {
  const t = new Date(serialMs(Math.floor(serial)));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate(), dow: t.getUTCDay() };
}
/** The serial of a calendar date; months and days past their ends roll over, as in Excel. */
function serialOf(y: number, m: number, d: number): number {
  // (Date.UTC reads the years 0 to 99 as 1900 to 1999: EDATE back to the year 59 was a day in 1959.)
  return Math.round((new Date(0).setUTCFullYear(y, m - 1, d) - EPOCH) / DAY_MS);
}
const daysIn = (y: number, m: number): number => new Date(Date.UTC(y, m, 0)).getUTCDate();
const isLeap = (y: number): boolean => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

/** An argument as a serial: a number, or text that reads as an ISO date (Excel converts date text). */
function serialArg(e: Expr, ctx: Ctx): number | FError {
  const v = scalar(ctx.eval(e));
  if (typeof v === "string") {
    const d = dateSerial(v);
    if (d !== null) return d;
  }
  const n = toNumber(v);
  if (isErr(n)) return n;
  return n < 0 || n >= LAST + 1 ? NUM : n;
}

function nums(args: Expr[], ctx: Ctx): number[] | FError {
  const out: number[] = [];
  for (const a of args) {
    const n = toNumber(ctx.eval(a));
    if (isErr(n)) return n;
    out.push(n);
  }
  return out;
}

const count = (args: Expr[], min: number, max: number): FError | null => (args.length < min || args.length > max ? VALUE : null);

/** A function of serial dates (the first `dates` arguments) and numbers (the rest). */
function dated(min: number, max: number, dates: number, f: (xs: number[]) => Value): Fn {
  return (args, ctx) => {
    const bad = count(args, min, max);
    if (bad) return bad;
    const xs: number[] = [];
    for (let i = 0; i < args.length; i++) {
      const x = i < dates ? serialArg(args[i]!, ctx) : toNumber(ctx.eval(args[i]!));
      if (isErr(x)) return x;
      xs.push(x);
    }
    return f(xs);
  };
}

/** Time of day in whole seconds, from a serial's fraction (rounded as Excel shows it). */
const secondsOfDay = (serial: number): number => Math.round((serial - Math.floor(serial)) * 86_400) % 86_400;

// ---------------------------------------------------------------- weekends and holidays

/** Which days of the week (0 Sunday .. 6 Saturday) are weekend, from WORKDAY.INTL's `weekend`. */
function weekend(v: Value | undefined): boolean[] | FError {
  const off = (...days: number[]) => [0, 1, 2, 3, 4, 5, 6].map((d) => days.includes(d));
  if (v === undefined || v === null) return off(0, 6);
  const s = scalar(v);
  if (typeof s === "string") {
    if (!/^[01]{7}$/.test(s) || s === "1111111") return VALUE;
    // Monday first.
    return [0, 1, 2, 3, 4, 5, 6].map((d) => s[(d + 6) % 7] === "1");
  }
  const n = toNumber(s);
  if (isErr(n)) return n;
  const pairs: Record<number, number[]> = { 1: [6, 0], 2: [0, 1], 3: [1, 2], 4: [2, 3], 5: [3, 4], 6: [4, 5], 7: [5, 6] };
  if (pairs[n]) return off(...pairs[n]);
  if (n >= 11 && n <= 17) return off(n - 11); // 11 Sunday only, 12 Monday only, ...
  return NUM;
}

/** Holiday serials (whole days), from a range or a single value. */
function holidays(e: Expr | undefined, ctx: Ctx): Set<number> | FError {
  const out = new Set<number>();
  if (!e) return out;
  const v = ctx.eval(e);
  const cells = isArray(v) ? v.rows.flat() : [scalar(v)];
  for (const c of cells) {
    if (c === null) continue;
    if (isErr(c)) return c;
    const n = typeof c === "string" ? dateSerial(c) : toNumber(c);
    if (n === null) return VALUE;
    if (isErr(n)) return n;
    if (n < 0) return err("#NUM!"); // not a date
    out.add(Math.floor(n));
  }
  return out;
}

function networkdays(args: Expr[], ctx: Ctx, intl: boolean): Value {
  const bad = count(args, 2, intl ? 4 : 3);
  if (bad) return bad;
  const a = serialArg(args[0]!, ctx);
  const b = serialArg(args[1]!, ctx);
  if (isErr(a)) return a;
  if (isErr(b)) return b;
  const we = weekend(intl && given(args[2]) ? ctx.eval(args[2]) : undefined);
  if (isErr(we)) return we;
  const hol = holidays(args[intl ? 3 : 2], ctx);
  if (isErr(hol)) return hol;
  const [from, to, sign] = a <= b ? [Math.floor(a), Math.floor(b), 1] : [Math.floor(b), Math.floor(a), -1];
  let n = 0;
  for (let s = from; s <= to; s++) if (!we[ymd(s).dow] && !hol.has(s)) n++;
  return sign * n;
}

function workday(args: Expr[], ctx: Ctx, intl: boolean): Value {
  const bad = count(args, 2, intl ? 4 : 3);
  if (bad) return bad;
  const start = serialArg(args[0]!, ctx);
  const days = toNumber(ctx.eval(args[1]!));
  if (isErr(start)) return start;
  if (isErr(days)) return days;
  const we = weekend(intl && given(args[2]) ? ctx.eval(args[2]) : undefined);
  if (isErr(we)) return we;
  const hol = holidays(args[intl ? 3 : 2], ctx);
  if (isErr(hol)) return hol;
  let s = Math.floor(start);
  let left = Math.trunc(days);
  const step = left < 0 ? -1 : 1;
  while (left !== 0) {
    s += step;
    if (s < 0 || s > LAST) return NUM;
    if (!we[ymd(s).dow] && !hol.has(s)) left -= step;
  }
  return inRange(s);
}

// ---------------------------------------------------------------- weeks

function weeknum(serial: number, type: number): number | FError {
  if (type === 21) return isoWeek(serial);
  const starts: Record<number, number> = { 1: 0, 17: 0, 2: 1, 11: 1, 12: 2, 13: 3, 14: 4, 15: 5, 16: 6 };
  const first = starts[type];
  if (first === undefined) return NUM;
  const { y } = ymd(serial);
  const jan1 = serialOf(y, 1, 1);
  const offset = (ymd(jan1).dow - first + 7) % 7; // days of week 1 before Jan 1
  return Math.floor((Math.floor(serial) - jan1 + offset) / 7) + 1;
}

function isoWeek(serial: number): number {
  const s = Math.floor(serial);
  const dow = (ymd(s).dow + 6) % 7; // Monday 0
  const thursday = s - dow + 3;
  const { y } = ymd(thursday);
  return Math.floor((thursday - serialOf(y, 1, 1)) / 7) + 1;
}

// ---------------------------------------------------------------- day counts

function days360(a: number, b: number, european: boolean): number {
  let { y: y1, m: m1, d: d1 } = ymd(a);
  let { y: y2, m: m2, d: d2 } = ymd(b);
  if (european) {
    if (d1 === 31) d1 = 30;
    if (d2 === 31) d2 = 30;
  } else {
    const lastFeb1 = m1 === 2 && d1 === daysIn(y1, 2);
    if (d1 === 31 || lastFeb1) d1 = 30;
    if (d2 === 31) {
      if (d1 < 30) {
        d2 = 1;
        m2 += 1;
        if (m2 > 12) (m2 = 1), (y2 += 1);
      } else d2 = 30;
    }
  }
  return (y2 - y1) * 360 + (m2 - m1) * 30 + (d2 - d1);
}

function yearfrac(a: number, b: number, basis: number): number | FError {
  if (a > b) [a, b] = [b, a];
  a = Math.floor(a);
  b = Math.floor(b);
  switch (basis) {
    case 0: {
      // US 30/360, as Excel does it: both ends on the last of February count as the 30th.
      let { y: y1, m: m1, d: d1 } = ymd(a);
      let { y: y2, m: m2, d: d2 } = ymd(b);
      const lastFeb = (y: number, m: number, d: number) => m === 2 && d === daysIn(y, 2);
      if (lastFeb(y1, m1, d1) && lastFeb(y2, m2, d2)) d2 = 30;
      if (lastFeb(y1, m1, d1)) d1 = 30;
      if (d2 === 31 && d1 >= 30) d2 = 30;
      if (d1 === 31) d1 = 30;
      return ((y2 - y1) * 360 + (m2 - m1) * 30 + (d2 - d1)) / 360;
    }
    case 1: {
      const { y: y1, m: m1, d: d1 } = ymd(a);
      const { y: y2, m: m2, d: d2 } = ymd(b);
      if (y1 === y2) return (b - a) / (isLeap(y1) ? 366 : 365);
      const withinYear = y2 === y1 + 1 && (m1 > m2 || (m1 === m2 && d1 >= d2));
      if (withinYear) {
        // A 29 February between them (inclusive) makes it a leap year.
        const feb29 = (y: number) => (isLeap(y) ? serialOf(y, 2, 29) : null);
        const leap = [feb29(y1), feb29(y2)].some((f) => f !== null && f >= a && f <= b);
        return (b - a) / (leap ? 366 : 365);
      }
      let total = 0;
      for (let y = y1; y <= y2; y++) total += isLeap(y) ? 366 : 365;
      return (b - a) / (total / (y2 - y1 + 1));
    }
    case 2:
      return (b - a) / 360;
    case 3:
      return (b - a) / 365;
    case 4:
      return days360(a, b, true) / 360;
    default:
      return NUM;
  }
}

function datedif(a: number, b: number, unit: string): number | FError {
  if (a > b) return NUM;
  const s = ymd(a);
  const e = ymd(b);
  let months = (e.y - s.y) * 12 + (e.m - s.m);
  if (e.d < s.d) months--;
  switch (unit.toUpperCase()) {
    case "Y":
      return Math.floor(months / 12);
    case "M":
      return months;
    case "D":
      return Math.floor(b) - Math.floor(a);
    case "MD": {
      // Days, ignoring months and years.
      if (e.d >= s.d) return e.d - s.d;
      const prev = e.m === 1 ? daysIn(e.y - 1, 12) : daysIn(e.y, e.m - 1);
      return prev - s.d + e.d < 0 ? e.d : prev - s.d + e.d;
    }
    case "YM":
      return ((months % 12) + 12) % 12;
    case "YD": {
      // Days, ignoring years: the start moved to the year before the end, if need be.
      let y = e.y;
      if (e.m < s.m || (e.m === s.m && e.d < s.d)) y--;
      const moved = serialOf(y, s.m, Math.min(s.d, daysIn(y, s.m)));
      return Math.floor(b) - moved;
    }
    default:
      return NUM;
  }
}

/** "18:00", "6:30:15", or a date-time: its time of day as a fraction. */
function timeValue(text: string): number | null {
  const m = /^\s*(\d{1,2}):(\d{2})(?::(\d{2}(?:\.\d+)?))?\s*$/.exec(text);
  if (m) {
    const h = Number(m[1]);
    const mi = Number(m[2]);
    const s = Number(m[3] ?? 0);
    return h > 23 || mi > 59 || s >= 60 ? null : (h * 3600 + mi * 60 + s) / 86_400;
  }
  const d = dateSerial(text);
  return d === null ? null : d - Math.floor(d);
}

// ---------------------------------------------------------------- the functions

const part = (f: (serial: number) => number): Fn => dated(1, 1, 1, ([s]) => f(s!));

export const DATES: Record<string, Fn> = {
  DATE: (args, ctx) => {
    const bad = count(args, 3, 3);
    if (bad) return bad;
    const xs = nums(args, ctx);
    if (isErr(xs)) return xs;
    let [y, m, d] = xs.map(Math.floor) as [number, number, number]; // as IronCalc: Excel doesn't say
    if (y >= 0 && y < 1900) y += 1900; // Excel's two-digit years
    if (y < 0 || y > 9999) return NUM;
    return inRange(serialOf(y, m, d));
  },
  DATEVALUE: (args, ctx) => {
    const bad = count(args, 1, 1);
    if (bad) return bad;
    const t = toText(ctx.eval(args[0]!));
    if (isErr(t)) return t;
    const d = dateSerial(t);
    return d === null ? VALUE : Math.floor(d);
  },
  TIME: (args, ctx) => {
    const bad = count(args, 3, 3);
    if (bad) return bad;
    const xs = nums(args, ctx);
    if (isErr(xs)) return xs;
    const [h, m, s] = xs.map(Math.floor) as [number, number, number];
    const total = h * 3600 + m * 60 + s;
    if (total < 0) return NUM;
    return (total % 86_400) / 86_400; // a time of day, as in Excel: TIME(25, 0, 0) is 1:00
  },
  TIMEVALUE: (args, ctx) => {
    const bad = count(args, 1, 1);
    if (bad) return bad;
    const t = toText(ctx.eval(args[0]!));
    if (isErr(t)) return t;
    return timeValue(t) ?? VALUE;
  },
  YEAR: part((s) => ymd(s).y),
  MONTH: part((s) => ymd(s).m),
  DAY: part((s) => ymd(s).d),
  HOUR: part((s) => Math.floor(secondsOfDay(s) / 3600)),
  MINUTE: part((s) => Math.floor((secondsOfDay(s) % 3600) / 60)),
  SECOND: part((s) => secondsOfDay(s) % 60),
  WEEKDAY: dated(1, 2, 1, ([s, type = 1]) => {
    const dow = ymd(s!).dow; // 0 Sunday
    const t = Math.trunc(type);
    if (t === 1) return dow + 1;
    if (t === 2) return ((dow + 6) % 7) + 1;
    if (t === 3) return (dow + 6) % 7;
    if (t >= 11 && t <= 17) return ((dow - (t - 10) + 7) % 7) + 1;
    return NUM;
  }),
  WEEKNUM: dated(1, 2, 1, ([s, type = 1]) => weeknum(s!, Math.trunc(type))),
  ISOWEEKNUM: part(isoWeek),
  EDATE: dated(2, 2, 1, ([s, months]) => {
    const { y, m, d } = ymd(s!);
    const k = Math.trunc(months!);
    const ty = y + Math.floor((m - 1 + k) / 12);
    const tm = ((((m - 1 + k) % 12) + 12) % 12) + 1;
    return inRange(serialOf(ty, tm, Math.min(d, daysIn(ty, tm))));
  }),
  EOMONTH: dated(2, 2, 1, ([s, months]) => {
    const { y, m } = ymd(s!);
    const k = Math.trunc(months!);
    const ty = y + Math.floor((m - 1 + k) / 12);
    const tm = ((((m - 1 + k) % 12) + 12) % 12) + 1;
    return inRange(serialOf(ty, tm, daysIn(ty, tm)));
  }),
  DAYS: dated(2, 2, 2, ([end, start]) => Math.floor(end!) - Math.floor(start!)),
  DAYS360: (args, ctx) => {
    const bad = count(args, 2, 3);
    if (bad) return bad;
    const a = serialArg(args[0]!, ctx);
    const b = serialArg(args[1]!, ctx);
    if (isErr(a)) return a;
    if (isErr(b)) return b;
    const eu = args[2] ? toNumber(ctx.eval(args[2])) : 0;
    if (isErr(eu)) return eu;
    return days360(a, b, eu !== 0);
  },
  DATEDIF: (args, ctx) => {
    const bad = count(args, 3, 3);
    if (bad) return bad;
    const a = serialArg(args[0]!, ctx);
    const b = serialArg(args[1]!, ctx);
    const unit = toText(ctx.eval(args[2]!));
    if (isErr(a)) return a;
    if (isErr(b)) return b;
    if (isErr(unit)) return unit;
    return datedif(a, b, unit);
  },
  YEARFRAC: dated(2, 3, 2, ([a, b, basis = 0]) => yearfrac(a!, b!, Math.trunc(basis))),
  NETWORKDAYS: (args, ctx) => networkdays(args, ctx, false),
  "NETWORKDAYS.INTL": (args, ctx) => networkdays(args, ctx, true),
  WORKDAY: (args, ctx) => workday(args, ctx, false),
  "WORKDAY.INTL": (args, ctx) => workday(args, ctx, true),
};

/** Functions whose result is a date (shown as one), and a time of day or duration. */
export const DATE_RESULTS = new Set(["DATE", "DATEVALUE", "EDATE", "EOMONTH", "WORKDAY", "WORKDAY.INTL"]);
export const DURATION_RESULTS = new Set(["TIME", "TIMEVALUE"]);
