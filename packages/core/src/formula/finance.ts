// Excel's financial functions: loans and savings (PMT, FV, NPER), depreciation (DB, DDB, SYD),
// cash flows (IRR, MIRR, NPV, XNPV, XIRR), fractional prices (DOLLARDE), and securities on dates (ACCRINT, DISC, PRICEDISC, TBILL*,
// COUPDAYS). Dates are serial numbers, in UTC (time.ts). Each follows Excel's documentation.

import { type Expr, given } from "./bind.ts";
import { numberList } from "./args.ts";
import { growth } from "./precise.ts";
import { dateSerial, serialMs } from "./time.ts";
import { type FError, type Value, err, isArray, isErr, scalar, toBool, toNumber } from "./values.ts";

type Ctx = { eval(e: Expr): Value };
type Fn = (args: Expr[], ctx: Ctx) => Value;

const NUM = err("#NUM!");
const VALUE = err("#VALUE!");
const result = (x: number): Value => (Number.isFinite(x) ? x : NUM);

/** The last day Excel has, 9999-12-31. */
const LAST = 2_958_465;
/** The most periods a sum here takes; past it, #NUM!. */
const MAX_PERIODS = 1_000_000;

/** The arguments as numbers, between min and max of them; or the first error. A left-out optional one is undefined, so it takes its default; a required one is blank (0). */
function nums(args: Expr[], ctx: Ctx, min: number, max: number): number[] | FError {
  if (args.length < min || args.length > max) return VALUE;
  const out: number[] = [];
  for (const [i, a] of args.entries()) {
    if (!given(a) && i >= min) {
      out.push(undefined as unknown as number);
      continue;
    }
    const v = scalar(ctx.eval(a));
    const n = typeof v === "string" ? (dateSerial(v) ?? toNumber(v)) : toNumber(v);
    if (isErr(n)) return n;
    out.push(n);
  }
  return out;
}

const fn = (min: number, max: number, f: (xs: number[]) => Value): Fn => (args, ctx) => {
  const xs = nums(args, ctx, min, max);
  return isErr(xs) ? xs : f(xs);
};

/** Solve f(x) = 0 by Newton's method from a guess, as Excel's IRR and XIRR do (20 steps of 1e-10, then bisection). */
function solve(f: (x: number) => number, df: (x: number) => number, guess: number): number | null {
  let x = guess;
  for (let i = 0; i < 100; i++) {
    const y = f(x);
    const d = df(x);
    if (!Number.isFinite(y) || !Number.isFinite(d) || d === 0) break;
    const next = x - y / d;
    if (Math.abs(next - x) < 1e-12 * Math.max(1, Math.abs(x))) return next > -1 ? next : null;
    x = next;
    if (x <= -1) x = (x - y / d + -0.999999) / 2;
  }
  // Newton wandered off: bisect between just above -1 and somewhere f changes sign.
  let lo = -0.999999999;
  let hi = 1;
  while (f(lo) * f(hi) > 0 && hi < 1e6) hi *= 2;
  if (f(lo) * f(hi) > 0) return null;
  for (let i = 0; i < 300; i++) {
    const mid = (lo + hi) / 2;
    if (f(lo) * f(mid) <= 0) hi = mid;
    else lo = mid;
  }
  return (lo + hi) / 2;
}

// ---------------------------------------------------------------- day counts for securities

const DAY_MS = 86_400_000;
function ymd(serial: number): [number, number, number] {
  const t = new Date(serialMs(Math.floor(serial)));
  return [t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()];
}
const serialOf = (y: number, m: number, d: number): number => Math.round((Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / DAY_MS);
const daysIn = (y: number, m: number): number => new Date(Date.UTC(y, m, 0)).getUTCDate();
const isLeap = (y: number): boolean => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

/** Days between two dates by a day-count basis (0 US 30/360, 1 actual, 2 actual, 3 actual, 4 European 30/360). */
function daysBetween(a: number, b: number, basis: number, both = false): number {
  if (basis === 0 || basis === 4) {
    let [y1, m1, d1] = ymd(a);
    let [y2, m2, d2] = ymd(b);
    if (basis === 0) {
      const lastFeb = (y: number, m: number, d: number) => m === 2 && d === daysIn(y, 2);
      // `both`: the end date's month end counts as the 30th too, as between two coupon dates.
      if (lastFeb(y2, m2, d2) && (both || lastFeb(y1, m1, d1))) d2 = 30;
      if (lastFeb(y1, m1, d1)) d1 = 30;
      if (d2 === 31 && (both || d1 >= 30)) d2 = 30;
      if (d1 === 31) d1 = 30;
    } else {
      if (d1 === 31) d1 = 30;
      if (d2 === 31) d2 = 30;
    }
    return (y2 - y1) * 360 + (m2 - m1) * 30 + (d2 - d1);
  }
  return Math.floor(b) - Math.floor(a);
}

/** Days in a year by basis, for a span starting at `a` (actual/actual: that year's). */
function yearDays(a: number, b: number, basis: number): number {
  if (basis === 1) {
    const [y1] = ymd(a);
    const [y2] = ymd(b);
    if (y1 === y2) return isLeap(y1) ? 366 : 365;
    let total = 0;
    for (let y = y1; y <= y2; y++) total += isLeap(y) ? 366 : 365;
    return total / (y2 - y1 + 1);
  }
  return basis === 3 ? 365 : 360;
}

const validBasis = (b: number): boolean => Number.isInteger(b) && b >= 0 && b <= 4;

/** A coupon date `k` periods (of 12/frequency months) from maturity; month ends stay month ends, as Excel's do. */
function couponDate(maturity: number, frequency: number, k: number): number {
  const [y, m, d] = ymd(maturity);
  const months = m - 1 - (k * 12) / frequency;
  const ty = y + Math.floor(months / 12);
  const tm = (((months % 12) + 12) % 12) + 1;
  const end = d === daysIn(y, m);
  return serialOf(ty, tm, end ? daysIn(ty, tm) : Math.min(d, daysIn(ty, tm)));
}

/** How many coupons are paid after settlement, up to and including maturity's. */
function couponCount(settlement: number, maturity: number, frequency: number): number {
  let n = 0;
  while (couponDate(maturity, frequency, n) > settlement) n++;
  return n;
}

/**
 * A coupon bond's period at settlement, by basis: A (days from the last coupon), E (days in the
 * period), DSC (days to the next coupon, as COUPDAYSNC gives it: E - A for US 30/360), `rest`
 * (what PRICE, YIELD and DURATION take for it: E - A for the bases with a fixed year, as Excel has it) and
 * N (coupons left).
 */
function period(st: number, mt: number, f: number, b: number): { a: number; e: number; dsc: number; rest: number; n: number } {
  const [prev, next] = coupons(st, mt, f);
  const e = b === 1 ? next - prev : (b === 3 ? 365 : 360) / f;
  const a = b === 0 || b === 4 ? daysBetween(prev, st, b) : st - prev;
  const dsc = b === 0 ? e - a : b === 4 ? daysBetween(st, next, 4) : next - st;
  return { a, e, dsc, rest: b === 0 || b === 3 || b === 4 ? e - a : dsc, n: couponCount(st, mt, f) };
}

/** settlement, maturity, frequency and basis as Excel checks them: whole days and numbers, settlement first. */
function bondDates(s: number, m: number, frequency: number, basis: number): [number, number, number, number] | null {
  const [st, mt, f, b] = [Math.floor(s), Math.floor(m), Math.trunc(frequency), Math.trunc(basis)];
  if (st < 0 || st >= mt || mt > LAST || ![1, 2, 4].includes(f) || !validBasis(b)) return null;
  return coupons(st, mt, f)[0] < 0 ? null : [st, mt, f, b]; // the coupon before settlement is a date too
}

/** PRICE's formula: per 100 of face value, at a yield, less the interest accrued. */
function bondPrice(p: ReturnType<typeof period>, rate: number, yld: number, redemption: number, f: number): number {
  const c = (100 * rate) / f;
  const accrued = (p.a / p.e) * c;
  if (p.n === 1) return (redemption + c) / (1 + (p.rest / p.e) * (yld / f)) - accrued;
  const x = 1 + yld / f;
  const t = p.rest / p.e;
  let sum = redemption / x ** (p.n - 1 + t);
  for (let k = 1; k <= p.n; k++) sum += c / x ** (k - 1 + t);
  return sum - accrued;
}

/** The coupon dates around settlement: the one before (or on) it, and the one after. */
function coupons(settlement: number, maturity: number, frequency: number): [number, number] {
  let k = 0;
  while (couponDate(maturity, frequency, k + 1) > settlement) k++;
  return [couponDate(maturity, frequency, k + 1), couponDate(maturity, frequency, k)];
}

// ---------------------------------------------------------------- the functions

/** The values of a cash-flow list: numbers only from ranges. */
function flows(e: Expr, ctx: Ctx): number[] | FError {
  return numberList(e, ctx.eval(e));
}

export const FINANCE: Record<string, Fn> = {
  DB: fn(4, 5, ([cost, salvage, life, period, month = 12]) => {
    month = Math.trunc(month);
    if (cost! < 0 || salvage! < 0 || life! <= 0 || period! <= 0 || month < 1 || month > 12) return NUM;
    if (period! > life! + (month < 12 ? 1 : 0) || period! > MAX_PERIODS) return NUM;
    if (cost === 0) return 0;
    const rate = Math.round((1 - (salvage! / cost!) ** (1 / life!)) * 1000) / 1000;
    let total = 0;
    let dep = 0;
    const last = Math.max(1, Math.trunc(period!)); // a part period is truncated, and under 1 is the first, as IronCalc has it
    for (let p = 1; p <= last; p++) {
      if (p === 1) dep = (cost! * rate * month) / 12;
      else if (month < 12 && p === Math.trunc(life!) + 1) dep = ((cost! - total) * rate * (12 - month)) / 12;
      else dep = (cost! - total) * rate;
      total += dep;
    }
    return result(dep);
  }),
  DDB: fn(4, 5, ([cost, salvage, life, period, factor = 2]) => {
    if (cost! < 0 || salvage! < 0 || life! <= 0 || period! <= 0 || period! > life! || factor <= 0) return NUM;
    let rate = factor / life!;
    const per = Math.max(1, period!); // a period under 1 is the first, as IronCalc has it
    let old: number;
    if (rate >= 1) {
      rate = 1;
      old = per === 1 ? cost! : 0;
    } else old = cost! * (1 - rate) ** (per - 1);
    const now = cost! * (1 - rate) ** per;
    const dep = now < salvage! ? old - salvage! : old - now;
    return result(Math.max(0, dep));
  }),
  SYD: fn(4, 4, ([cost, salvage, life, per]) => {
    if (life! <= 0 || per! <= 0 || per! > life!) return NUM;
    return result(((cost! - salvage!) * (life! - per! + 1) * 2) / (life! * (life! + 1)));
  }),
  IRR: (args, ctx) => {
    if (args.length < 1 || args.length > 2) return VALUE;
    const vs = flows(args[0]!, ctx);
    if (isErr(vs)) return vs;
    const g = given(args[1]) ? toNumber(ctx.eval(args[1])) : 0.1;
    if (isErr(g)) return g;
    if (!vs.some((v) => v > 0) || !vs.some((v) => v < 0)) return NUM;
    const f = (r: number) => vs.reduce((s, v, i) => s + v / (1 + r) ** i, 0);
    const df = (r: number) => vs.reduce((s, v, i) => s - (i * v) / (1 + r) ** (i + 1), 0);
    const r = solve(f, df, g);
    return r === null ? NUM : r;
  },
  /** RATE(nper, pmt, pv, [fv], [type], [guess]): the rate per period, solved as IRR is. */
  RATE: fn(3, 6, ([n, pmt, pv, fv = 0, type = 0, guess = 0.1]) => {
    if (n === 0) return NUM;
    const t = type !== 0 ? 1 : 0;
    const f = (r: number) => {
      if (Math.abs(r) < 1e-12) return pv! + pmt! * n! + fv;
      const g1 = growth(r, n!);
      return pv! * (g1 + 1) + (pmt! * (1 + r * t) * g1) / r + fv;
    };
    const df = (r: number) => {
      const h = 1e-7 * Math.max(1, Math.abs(r));
      return (f(r + h) - f(r - h)) / (2 * h);
    };
    const r = solve(f, df, guess);
    // A "root" squeezed against -1 is where the formula is undefined, not a rate.
    return r === null || r < -1 + 1e-6 || Math.abs(f(r)) > 1e-6 * Math.max(1, Math.abs(pv!), Math.abs(fv), Math.abs(pmt! * n!)) ? NUM : r;
  }),
  MIRR: (args, ctx) => {
    if (args.length !== 3) return VALUE;
    const vs = flows(args[0]!, ctx);
    const fr = toNumber(ctx.eval(args[1]!));
    const rr = toNumber(ctx.eval(args[2]!));
    if (isErr(vs)) return vs;
    if (isErr(fr)) return fr;
    if (isErr(rr)) return rr;
    const n = vs.length;
    let pos = 0;
    let neg = 0;
    vs.forEach((v, i) => {
      if (v > 0) pos += v * (1 + rr) ** (n - 1 - i);
      else neg += v / (1 + fr) ** i;
    });
    if (pos === 0 || neg === 0 || n < 2) return err("#DIV/0!");
    return result((-pos / neg) ** (1 / (n - 1)) - 1);
  },
  FVSCHEDULE: (args, ctx) => {
    if (args.length !== 2) return VALUE;
    const p = toNumber(ctx.eval(args[0]!));
    if (isErr(p)) return p;
    const v = ctx.eval(args[1]!);
    let total = p;
    for (const x of isArray(v) ? v.rows.flat() : [scalar(v)]) {
      if (x === null) continue; // a blank is a rate of 0
      if (typeof x !== "number") return VALUE; // Excel: "numbers or blank cells; any other value produces #VALUE!"
      const r = toNumber(x);
      if (isErr(r)) return r;
      total *= 1 + r;
    }
    return result(total);
  },
  DOLLARDE: fn(2, 2, ([x, fraction]) => {
    const f = Math.trunc(fraction!);
    if (f < 0) return NUM;
    if (f === 0) return err("#DIV/0!");
    const whole = Math.trunc(x!);
    return result(whole + ((x! - whole) * 10 ** Math.ceil(Math.log10(f))) / f);
  }),
  XNPV: (args, ctx) => {
    if (args.length !== 3) return VALUE;
    const rate = toNumber(ctx.eval(args[0]!));
    if (isErr(rate)) return rate;
    const vs = cells(ctx.eval(args[1]!));
    const ds = cells(ctx.eval(args[2]!));
    if (isErr(vs)) return vs;
    if (isErr(ds)) return ds;
    if (vs.length !== ds.length || vs.length === 0) return NUM;
    if (rate <= -1) return NUM;
    const d0 = Math.floor(ds[0]!);
    if (d0 < 0 || ds.some((d) => Math.floor(d) < d0)) return NUM;
    return result(vs.reduce((s, v, i) => s + v / (1 + rate) ** ((Math.floor(ds[i]!) - d0) / 365), 0));
  },
  XIRR: (args, ctx) => {
    if (args.length < 2 || args.length > 3) return VALUE;
    const vs = cells(ctx.eval(args[0]!));
    const ds = cells(ctx.eval(args[1]!));
    if (isErr(vs)) return vs;
    if (isErr(ds)) return ds;
    const g = given(args[2]) ? toNumber(ctx.eval(args[2])) : 0.1;
    if (isErr(g)) return g;
    if (vs.length !== ds.length || !vs.some((v) => v > 0) || !vs.some((v) => v < 0)) return NUM;
    const d0 = Math.floor(ds[0]!);
    if (ds.some((d) => Math.floor(d) < d0)) return NUM;
    const t = ds.map((d) => (Math.floor(d) - d0) / 365);
    const f = (r: number) => vs.reduce((s, v, i) => s + v / (1 + r) ** t[i]!, 0);
    const df = (r: number) => vs.reduce((s, v, i) => s - (t[i]! * v) / (1 + r) ** (t[i]! + 1), 0);
    const r = solve(f, df, g);
    return r === null ? NUM : r;
  },

  // Securities. Settlement and maturity are dates, truncated to whole days.
  DISC: fn(4, 5, ([s, m, pr, redemption, basis = 0]) => {
    const [st, mt, b] = [Math.floor(s!), Math.floor(m!), Math.trunc(basis)];
    if (pr! <= 0 || redemption! <= 0 || st < 0 || st >= mt || mt > LAST || !validBasis(b)) return NUM;
    return result(((redemption! - pr!) / redemption!) * (yearDays(st, mt, b) / daysBetween(st, mt, b)));
  }),
  PRICEDISC: fn(4, 5, ([s, m, discount, redemption, basis = 0]) => {
    const [st, mt, b] = [Math.floor(s!), Math.floor(m!), Math.trunc(basis)];
    if (discount! <= 0 || redemption! <= 0 || st < 0 || st >= mt || mt > LAST || !validBasis(b)) return NUM;
    return result(redemption! - discount! * redemption! * (daysBetween(st, mt, b) / yearDays(st, mt, b)));
  }),
  TBILLPRICE: fn(3, 3, ([s, m, discount]) => {
    const dsm = Math.floor(m!) - Math.floor(s!);
    if (s! < 0 || discount! <= 0 || dsm <= 0 || dsm > 365) return NUM;
    const p = 100 * (1 - (discount! * dsm) / 360);
    return p <= 0 ? NUM : p;
  }),
  TBILLYIELD: fn(3, 3, ([s, m, pr]) => {
    const dsm = Math.floor(m!) - Math.floor(s!);
    if (s! < 0 || pr! <= 0 || dsm <= 0 || dsm > 365) return NUM;
    return result(((100 - pr!) / pr!) * (360 / dsm));
  }),
  TBILLEQ: fn(3, 3, ([s, m, discount]) => {
    const dsm = Math.floor(m!) - Math.floor(s!);
    if (s! < 0 || discount! <= 0 || dsm <= 0 || dsm > 365) return NUM;
    if (dsm <= 182) return result((365 * discount!) / (360 - discount! * dsm));
    // Over half a year: the bond-equivalent yield, from the quadratic Excel documents.
    const price = 100 * (1 - (discount! * dsm) / 360);
    const a = dsm / 365 / 2 - 0.25;
    const b = dsm / 365;
    const c = (price - 100) / price;
    return result((-b + Math.sqrt(b * b - 4 * a * c)) / (2 * a));
  }),
  /**
   * ACCRINT(issue, first_interest, settlement, rate, par, frequency, [basis], [calc_method]):
   * par * rate / frequency * the coupon periods accrued, on the schedule first_interest sets.
   * Excel counts the period settlement falls in by its days so far, the period issue falls in
   * by its days from issue, and each whole period between as one, or none for calc_method
   * FALSE. With FALSE, or settlement before first_interest, "the period settlement falls in"
   * is the one before first_interest, however long after it settlement is.
   */
  ACCRINT: (args, ctx) => {
    if (args.length < 6 || args.length > 8) return VALUE;
    const xs = nums(args.slice(0, 7), ctx, 6, 7);
    if (isErr(xs)) return xs;
    let calc = true;
    if (args[7]) {
      const v = scalar(ctx.eval(args[7]));
      if (v !== null) {
        const t = toBool(v);
        if (isErr(t)) return t;
        calc = t;
      }
    }
    const [issue, first, settlement] = xs.slice(0, 3).map(Math.floor) as [number, number, number];
    const [rate, par] = [xs[3]!, xs[4]!];
    const f = Math.trunc(xs[5]!);
    const b = Math.trunc(xs[6] ?? 0);
    if (rate <= 0 || par <= 0 || ![1, 2, 4].includes(f) || !validBasis(b) || issue < 0 || first < 0 || first > LAST || settlement > LAST || issue >= settlement) return NUM;
    // Coupon dates step a period at a time from first_interest, as Excel's do here: a 30th
    // that February makes the 28th stays the 28th. Month ends stay month ends.
    const end = ymd(first)[2] === daysIn(ymd(first)[0], ymd(first)[1]);
    const step = (date: number, months: number): number => {
      const [y, m, d] = ymd(date);
      const t = m - 1 + months;
      const ty = y + Math.floor(t / 12);
      const tm = (((t % 12) + 12) % 12) + 1;
      return serialOf(ty, tm, end ? daysIn(ty, tm) : Math.min(d, daysIn(ty, tm)));
    };
    const months = 12 / f;
    /** A coupon period's length in days, by the basis. */
    const length = (start: number, end: number): number =>
      b === 1 ? end - start : b === 3 ? 365 / f : b === 2 ? daysBetween(start, end, 0) : daysBetween(start, end, b, b === 0);
    // The period settlement falls in: [pcd, ncd).
    let pcd = step(first, -months);
    let ncd = first;
    if (settlement > first && calc) for (pcd = first, ncd = step(first, months); ncd < settlement; ) [pcd, ncd] = [ncd, step(ncd, months)];
    const whole = b === 1 ? ncd - pcd : (b === 3 ? 365 : 360) / f;
    let total = daysBetween(Math.max(issue, pcd), settlement, b) / whole;
    // The periods before it, back to the one issue falls in.
    for (let hi = pcd, lo = step(pcd, -months); hi > issue; hi = lo, lo = step(lo, -months))
      total += issue <= lo ? (calc ? 1 : 0) : daysBetween(issue, hi, b) / length(lo, hi);
    return result((par * rate * total) / f);
  },
  /** COUPPCD(settlement, maturity, frequency, [basis]): the coupon date before settlement (or on it). */
  COUPPCD: fn(3, 4, ([s, m, frequency, basis = 0]) => {
    const d = bondDates(s!, m!, frequency!, basis);
    return d ? coupons(d[0], d[1], d[2])[0] : NUM;
  }),
  /** COUPNCD(settlement, maturity, frequency, [basis]): the coupon date after settlement. */
  COUPNCD: fn(3, 4, ([s, m, frequency, basis = 0]) => {
    const d = bondDates(s!, m!, frequency!, basis);
    return d ? coupons(d[0], d[1], d[2])[1] : NUM;
  }),
  /** COUPNUM(settlement, maturity, frequency, [basis]): the coupons paid after settlement. */
  COUPNUM: fn(3, 4, ([s, m, frequency, basis = 0]) => {
    const d = bondDates(s!, m!, frequency!, basis);
    return d ? couponCount(d[0], d[1], d[2]) : NUM;
  }),
  /** COUPDAYBS(settlement, maturity, frequency, [basis]): days from the last coupon to settlement. */
  COUPDAYBS: fn(3, 4, ([s, m, frequency, basis = 0]) => {
    const d = bondDates(s!, m!, frequency!, basis);
    return d ? period(...d).a : NUM;
  }),
  /** COUPDAYSNC(settlement, maturity, frequency, [basis]): days from settlement to the next coupon. */
  COUPDAYSNC: fn(3, 4, ([s, m, frequency, basis = 0]) => {
    const d = bondDates(s!, m!, frequency!, basis);
    return d ? period(...d).dsc : NUM;
  }),
  /**
   * PRICE(settlement, maturity, rate, yld, redemption, frequency, [basis]): the price per 100 of
   * a bond paying a coupon, at a yield, without the interest accrued.
   */
  PRICE: fn(6, 7, ([s, m, rate, yld, redemption, frequency, basis = 0]) => {
    const d = bondDates(s!, m!, frequency!, basis);
    if (!d || rate! < 0 || yld! < 0 || redemption! <= 0) return NUM;
    return result(bondPrice(period(...d), rate!, yld!, redemption!, d[2]));
  }),
  /** YIELD(settlement, maturity, rate, pr, redemption, frequency, [basis]): the yield that gives the price. */
  YIELD: fn(6, 7, ([s, m, rate, pr, redemption, frequency, basis = 0]) => {
    const d = bondDates(s!, m!, frequency!, basis);
    if (!d || rate! < 0 || pr! <= 0 || redemption! <= 0) return NUM;
    const p = period(...d);
    const f = d[2];
    if (p.n === 1) {
      // One coupon left: Excel's closed form.
      const paid = pr! / 100 + (p.a / p.e) * (rate! / f);
      return result(((redemption! / 100 + rate! / f - paid) / paid) * ((f * p.e) / p.rest));
    }
    // Price falls as yield rises: bisect, then polish with Newton's steps.
    const g = (y: number) => bondPrice(p, rate!, y, redemption!, f) - pr!;
    let lo = 0;
    let hi = 1;
    if (g(lo) < 0) return NUM; // no yield of 0 or more gives so high a price
    while (g(hi) > 0 && hi < 1e6) hi *= 2;
    for (let i = 0; i < 200 && hi - lo > 1e-15 * Math.max(1, hi); i++) {
      const mid = (lo + hi) / 2;
      if (g(mid) > 0) lo = mid;
      else hi = mid;
    }
    return result((lo + hi) / 2);
  }),
  /** DURATION(settlement, maturity, coupon, yld, frequency, [basis]): the Macaulay duration in years, per 100 of face value. */
  DURATION: fn(5, 6, ([s, m, coupon, yld, frequency, basis = 0]) => {
    const d = bondDates(s!, m!, frequency!, basis);
    if (!d || coupon! < 0 || yld! < 0) return NUM;
    return result(duration(period(...d), coupon!, yld!, d[2]));
  }),
  /** MDURATION(settlement, maturity, coupon, yld, frequency, [basis]): the modified duration, DURATION / (1 + yld / frequency). */
  MDURATION: fn(5, 6, ([s, m, coupon, yld, frequency, basis = 0]) => {
    const d = bondDates(s!, m!, frequency!, basis);
    if (!d || coupon! < 0 || yld! < 0) return NUM;
    return result(duration(period(...d), coupon!, yld!, d[2]) / (1 + yld! / d[2]));
  }),
  /** ACCRINTM(issue, settlement, rate, [par], [basis]): the interest of a security that pays at maturity, issue to settlement. */
  ACCRINTM: fn(3, 5, ([i, s, rate, par = 1000, basis = 0]) => {
    const [is, st, b] = [Math.floor(i!), Math.floor(s!), Math.trunc(basis)];
    if (is < 0 || is >= st || st > LAST || rate! <= 0 || par <= 0 || !validBasis(b)) return NUM;
    return result((par * rate! * daysBetween(is, st, b)) / yearDays(is, st, b));
  }),
  /** INTRATE(settlement, maturity, investment, redemption, [basis]): the interest rate of a fully invested security. */
  INTRATE: fn(4, 5, ([s, m, investment, redemption, basis = 0]) => {
    const [st, mt, b] = [Math.floor(s!), Math.floor(m!), Math.trunc(basis)];
    if (st < 0 || st >= mt || mt > LAST || investment! <= 0 || redemption! <= 0 || !validBasis(b)) return NUM;
    return result(((redemption! - investment!) / investment!) * (yearDays(st, mt, b) / daysBetween(st, mt, b)));
  }),
  /** RECEIVED(settlement, maturity, investment, discount, [basis]): what a fully invested security pays at maturity. */
  RECEIVED: fn(4, 5, ([s, m, investment, discount, basis = 0]) => {
    const [st, mt, b] = [Math.floor(s!), Math.floor(m!), Math.trunc(basis)];
    if (st < 0 || st >= mt || mt > LAST || investment! <= 0 || discount! <= 0 || !validBasis(b)) return NUM;
    const left = 1 - (discount! * daysBetween(st, mt, b)) / yearDays(st, mt, b);
    return left <= 0 ? NUM : result(investment! / left);
  }),
  /** YIELDDISC(settlement, maturity, pr, redemption, [basis]): the yield of a discounted security. */
  YIELDDISC: fn(4, 5, ([s, m, pr, redemption, basis = 0]) => {
    const [st, mt, b] = [Math.floor(s!), Math.floor(m!), Math.trunc(basis)];
    if (st < 0 || st >= mt || mt > LAST || pr! <= 0 || redemption! <= 0 || !validBasis(b)) return NUM;
    return result(((redemption! - pr!) / pr!) * (yearDays(st, mt, b) / daysBetween(st, mt, b)));
  }),
  /** PRICEMAT(settlement, maturity, issue, rate, yld, [basis]): the price per 100 of a security that pays its interest at maturity. */
  PRICEMAT: fn(5, 6, ([s, m, i, rate, yld, basis = 0]) => {
    const [st, mt, is, b] = [Math.floor(s!), Math.floor(m!), Math.floor(i!), Math.trunc(basis)];
    if (st < 0 || is < 0 || is >= st || st >= mt || mt > LAST || rate! < 0 || yld! < 0 || !validBasis(b)) return NUM; // issued before settlement
    const B = yearDays(st, mt, b);
    const [dim, a, dsm] = [daysBetween(is, mt, b), daysBetween(is, st, b), daysBetween(st, mt, b)];
    return result((100 + (dim / B) * rate! * 100) / (1 + (dsm / B) * yld!) - (a / B) * rate! * 100);
  }),
  /** YIELDMAT(settlement, maturity, issue, rate, pr, [basis]): the yield of a security that pays its interest at maturity. */
  YIELDMAT: fn(5, 6, ([s, m, i, rate, pr, basis = 0]) => {
    const [st, mt, is, b] = [Math.floor(s!), Math.floor(m!), Math.floor(i!), Math.trunc(basis)];
    if (st < 0 || is < 0 || is >= st || st >= mt || mt > LAST || rate! < 0 || pr! <= 0 || !validBasis(b)) return NUM;
    const B = yearDays(st, mt, b);
    const [dim, a, dsm] = [daysBetween(is, mt, b), daysBetween(is, st, b), daysBetween(st, mt, b)];
    const paid = pr! / 100 + (a / B) * rate!;
    return result(((1 + (dim / B) * rate! - paid) / paid) * (B / dsm));
  }),
  /**
   * VDB(cost, salvage, life, start_period, end_period, [factor], [no_switch]): depreciation
   * between two periods, by declining balance at `factor` (2), switching to straight line
   * once that's more (unless no_switch). Fractional periods take their part.
   */
  VDB: fn(5, 7, ([cost, salvage, life, start, end, factor = 2, noSwitch = 0]) => {
    if (cost! < 0 || salvage! < 0 || life! <= 0 || start! < 0 || end! < start! || end! > life! || end! > MAX_PERIODS || factor <= 0) return NUM;
    if (noSwitch) {
      // Each period's declining balance, the first and last in part.
      const i0 = Math.floor(start!);
      const i1 = Math.ceil(end!);
      let total = 0;
      for (let i = i0 + 1; i <= i1; i++) {
        let term = decline(cost!, salvage!, life!, i, factor);
        if (i === i0 + 1) term *= Math.min(end!, i0 + 1) - start!;
        else if (i === i1) term *= end! + 1 - i1;
        total += term;
      }
      return result(total);
    }
    return result(depreciated(cost!, salvage!, life!, end!, factor) - depreciated(cost!, salvage!, life!, start!, factor));
  }),
  COUPDAYS: fn(3, 4, ([s, m, frequency, basis = 0]) => {
    const [st, mt, f, b] = [Math.floor(s!), Math.floor(m!), Math.trunc(frequency!), Math.trunc(basis)];
    if (st < 0 || st >= mt || mt > LAST || ![1, 2, 4].includes(f) || !validBasis(b)) return NUM;
    if (b === 1) {
      const [prev, next] = coupons(st, mt, f);
      return next - prev;
    }
    return (b === 3 ? 365 : 360) / f;
  }),

};

/** DURATION: the coupons' and redemption's times, weighted by their present values, in years. */
function duration(p: ReturnType<typeof period>, coupon: number, yld: number, f: number): number {
  const c = (100 * coupon) / f;
  const x = 1 + yld / f;
  const t0 = p.rest / p.e;
  let pv = 0;
  let weighted = 0;
  for (let k = 1; k <= p.n; k++) {
    const t = k - 1 + t0;
    const cf = c + (k === p.n ? 100 : 0);
    const v = cf / x ** t;
    pv += v;
    weighted += t * v;
  }
  return weighted / pv / f;
}

/** Declining balance in period i (1-based), never taking the value below salvage: DDB's. */
function decline(cost: number, salvage: number, life: number, i: number, factor: number): number {
  let rate = factor / life;
  let before: number;
  if (rate >= 1) {
    rate = 1;
    before = i === 1 ? cost : 0;
  } else before = cost * (1 - rate) ** (i - 1);
  const after = cost * (1 - rate) ** i;
  return Math.max(0, after < salvage ? before - salvage : before - after);
}

/**
 * Depreciation from the start to time t (periods, maybe fractional): declining balance each
 * period until straight line over what's left would be more, then straight line; the last period
 * in part.
 */
function depreciated(cost: number, salvage: number, life: number, t: number, factor: number): number {
  const n = Math.ceil(t);
  let total = 0;
  let left = cost - salvage;
  let straight = 0;
  let switched = false;
  for (let i = 1; i <= n; i++) {
    let term: number;
    if (!switched) {
      const ddb = decline(cost, salvage, life, i, factor);
      straight = left / (life - (i - 1));
      if (straight > ddb) {
        term = straight;
        switched = true;
      } else {
        term = ddb;
        left -= ddb;
      }
    } else term = straight;
    if (i === n) term *= t + 1 - n;
    total += term;
  }
  return total;
}

/** The cells of a list argument as numbers (XNPV and XIRR take ranges of numbers and dates). */
function cells(v: Value): number[] | FError {
  const xs = isArray(v) ? v.rows.flat() : [scalar(v)];
  const out: number[] = [];
  for (const x of xs) {
    if (isErr(x)) return x;
    if (x === null) return VALUE;
    const n = typeof x === "string" ? (dateSerial(x) ?? toNumber(x)) : toNumber(x);
    if (isErr(n)) return n;
    out.push(n);
  }
  return out;
}

// ---------------------------------------------------------------- loans and savings

/** Money in each period (pmt, at its start if `early`) and at the first (pv): what there is after n. Excel's signs: paid out is negative. */
const futureValue = (rate: number, n: number, pmt: number, pv: number, early: boolean): number =>
  rate === 0 ? -(pv + pmt * n) : -(pv * (1 + rate) ** n + (pmt * (early ? 1 + rate : 1) * growth(rate, n)) / rate);
/** What to pay each period for pv to become -fv after n. */
const payment = (rate: number, n: number, pv: number, fv: number, early: boolean): number =>
  rate === 0 ? -(pv + fv) / n : -((fv * rate) / growth(rate, n) - (pv * rate) / growth(rate, -n)) / (early ? 1 + rate : 1);
/**
 * A payment (`payment`'s), and the part of it that's interest. The rest, the principal, grows by the
 * rate each period: worked out so, not from what's left to pay, which loses every digit at high rates.
 */
function interest(rate: number, per: number, n: number, pv: number, fv: number, early: boolean): [pmt: number, interest: number] {
  const pmt = payment(rate, n, pv, fv, early);
  if (per === 1) return [pmt, early ? 0 : -pv * rate];
  if (rate === 0) return [pmt, 0];
  const grown = rate > 0 ? (1 + rate) ** (per - 1 - n) / growth(rate, -n) : -((1 + rate) ** (per - 1)) / growth(rate, n);
  return [pmt, pmt - ((pv + fv) * rate * grown) / (early ? 1 + rate : 1)];
}
/** The interest (or the principal) paid from one period to another of a loan. */
const paid = (principal: boolean): Fn => fn(6, 6, ([rate, n, pv, first, last, type]) => {
  const [a, b, t] = [Math.trunc(first!), Math.trunc(last!), type!];
  if (rate! <= 0 || n! <= 0 || pv! <= 0 || a < 1 || b < a || b > n! || (t !== 0 && t !== 1) || b - a > MAX_PERIODS) return NUM;
  let sum = 0;
  for (let i = a; i <= b; i++) {
    const [pmt, x] = interest(rate!, i, n!, pv!, 0, t === 1);
    sum += principal ? pmt - x : x;
  }
  return result(sum);
});

Object.assign(FINANCE, {
  FV: fn(3, 5, ([rate, n, pmt, pv = 0, type = 0]) => result(futureValue(rate!, n!, pmt!, pv, type !== 0))),
  PV: fn(3, 5, ([rate, n, pmt, fv = 0, type = 0]) => {
    if (rate === 0) return result(-pmt! * n! - fv);
    return result((pmt! * (type !== 0 ? 1 + rate! : 1) * growth(rate!, -n!)) / rate! - fv * (1 + rate!) ** -n!);
  }),
  PMT: fn(3, 5, ([rate, n, pv, fv = 0, type = 0]) => result(payment(rate!, n!, pv!, fv, type !== 0))),
  IPMT: fn(4, 6, ([rate, per, n, pv, fv = 0, type = 0]) =>
    per! < 1 || per! > n! ? NUM : result(interest(rate!, per!, n!, pv!, fv, type !== 0)[1])),
  PPMT: fn(4, 6, ([rate, per, n, pv, fv = 0, type = 0]) => {
    if (per! < 1 || per! > n!) return NUM;
    const [pmt, x] = interest(rate!, per!, n!, pv!, fv, type !== 0);
    return result(pmt - x);
  }),
  CUMIPMT: paid(false),
  CUMPRINC: paid(true),
  NPER: fn(3, 5, ([rate, pmt, pv, fv = 0, type = 0]) => {
    if (rate === 0) return pmt === 0 ? NUM : result(-(pv! + fv) / pmt!);
    const each = pmt! * (type !== 0 ? 1 + rate! : 1);
    return result(Math.log((each - fv * rate!) / (pv! * rate! + each)) / Math.log1p(rate!));
  }),
  /** NPV(rate, value1, ...): later values discounted by as many periods. Typed-in text that isn't a number is skipped. */
  NPV: (args: Expr[], ctx: Ctx): Value => {
    if (args.length < 2) return VALUE;
    const rate = toNumber(ctx.eval(args[0]!));
    if (isErr(rate)) return rate;
    let sum = 0;
    let t = 0;
    for (const a of args.slice(1)) {
      const v = ctx.eval(a);
      const xs = numberList(a, v);
      if (isErr(xs)) {
        if (typeof v === "string") continue;
        return xs;
      }
      for (const x of xs) sum += x / (1 + rate) ** ++t;
    }
    return rate === -1 ? err("#DIV/0!") : result(sum);
  },
  /** ISPMT(rate, per, nper, pv): the interest in a period of a loan paid back in equal parts. */
  ISPMT: fn(4, 4, ([rate, per, n, pv]) => (n === 0 ? err("#DIV/0!") : result(pv! * rate! * (per! / n! - 1)))),
  SLN: fn(3, 3, ([cost, salvage, life]) => (life === 0 ? err("#DIV/0!") : result((cost! - salvage!) / life!))),
  EFFECT: fn(2, 2, ([rate, n]) => (rate! <= 0 || n! < 1 ? NUM : result(growth(rate! / Math.trunc(n!), Math.trunc(n!))))),
  NOMINAL: fn(2, 2, ([rate, n]) => (rate! <= 0 || n! < 1 ? NUM : result(growth(rate!, 1 / Math.trunc(n!)) * Math.trunc(n!)))),
  RRI: fn(3, 3, ([n, pv, fv]) => (n! <= 0 || pv === 0 ? NUM : result((fv! / pv!) ** (1 / n!) - 1))),
  PDURATION: fn(3, 3, ([rate, pv, fv]) => (rate! <= 0 || pv! <= 0 || fv! <= 0 ? NUM : result((Math.log(fv!) - Math.log(pv!)) / Math.log1p(rate!)))),
  /** DOLLARFR(price, fraction): 1.125 in sixteenths is 1.02, one and 2/16. */
  DOLLARFR: fn(2, 2, ([x, fraction]) => {
    const f = Math.trunc(fraction!);
    if (f < 0) return NUM;
    if (f === 0) return err("#DIV/0!");
    const whole = Math.trunc(x!);
    return result(whole + ((x! - whole) * f) / 10 ** Math.ceil(Math.log10(f)));
  }),
});
