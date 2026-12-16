// Statistics: the distributions (on jStat's, with precise.ts's functions under them), samples,
// ranks and lines through points. Each follows Excel's documented ranges, #NUM! outside them.

/// <reference path="./jstat.d.ts" />
import jstat from "jstat";
import { type Ctx, type Fn, allNumbers, fn, flagged, numberList, nums, ofList, ofValues, optional, pairs, result } from "./args.ts";
import type { Expr } from "./bind.ts";
import { besseli, besselj, besselk, bessely, erf, erfc, gammaq, ibeta } from "./precise.ts"; // and jStat's gamma and beta, to full precision
import { type FError, type Value, column, err, isArray, isErr, scalar, toBool, toNumber } from "./values.ts";

const { jStat } = jstat;

const NUM = err("#NUM!");
/** The most terms a sum here takes, so no formula runs for minutes; past it, #NUM!. */
const MAX_TERMS = 1_000_000;
/** Degrees of freedom: whole, from 1 to 10^10, as Excel has them. */
const dof = (x: number, max = 1e10): number | null => (x < 1 || x > max ? null : Math.trunc(x));
/** Those of a chi-squared, which are summed over. */
const chiDof = (x: number): number | null => dof(x, 2 * MAX_TERMS);
/** A chi-squared's and an F's right tails, without losing a small one's digits. */
const chiTail = (x: number, df: number): number => gammaq(df / 2, x / 2);
const fTail = (x: number, a: number, b: number): number => ibeta(b / (a * x + b), b / 2, a / 2) as number;
/** A probability strictly between 0 and 1. */
const inside = (p: number): boolean => p > 0 && p < 1;

const t = {
  cdf: (x: number, df: number): number => jStat.studentt.cdf(x, df),
  /** The right tail, without losing digits for large x. */
  rt: (x: number, df: number): number => jStat.studentt.cdf(-x, df),
  inv: (p: number, df: number): number => jStat.studentt.inv(p, df),
};

function poissonPdf(k: number, mean: number): number {
  if (mean === 0) return k === 0 ? 1 : 0;
  return Math.exp(k * Math.log(mean) - mean - jStat.gammaln(k + 1));
}
function poissonCdf(k: number, mean: number): number {
  let sum = 0;
  for (let i = 0; i <= k; i++) {
    const p = poissonPdf(i, mean);
    sum += p;
    if (i > mean && p < 1e-17 * sum) break; // the rest adds nothing a double can hold
  }
  return Math.min(1, sum);
}

export const STATS: Record<string, Fn> = {
  "T.DIST": flagged(2, (xs, c) => {
    const df = dof(xs[1]!);
    if (df === null) return NUM;
    return result(c ? t.cdf(xs[0]!, df) : jStat.studentt.pdf(xs[0]!, df));
  }),
  "T.DIST.RT": fn(2, 2, ([x, d]) => {
    const df = dof(d!);
    return df === null ? NUM : result(t.rt(x!, df));
  }),
  "T.DIST.2T": fn(2, 2, ([x, d]) => {
    const df = dof(d!);
    return df === null || x! < 0 ? NUM : result(2 * t.rt(x!, df));
  }),
  TDIST: fn(3, 3, ([x, d, tails]) => {
    const df = dof(d!);
    const k = Math.trunc(tails!);
    return df === null || x! < 0 || (k !== 1 && k !== 2) ? NUM : result(k * t.rt(x!, df));
  }),
  "T.INV": fn(2, 2, ([p, d]) => {
    const df = dof(d!);
    return df === null || p! <= 0 || p! >= 1 ? NUM : result(t.inv(p!, df));
  }),
  "T.INV.2T": fn(2, 2, ([p, d]) => {
    const df = dof(d!);
    return df === null || p! <= 0 || p! > 1 ? NUM : result(Math.abs(t.inv(p! / 2, df)));
  }),

  "CHISQ.DIST": flagged(2, (xs, c) => {
    const df = chiDof(xs[1]!);
    if (df === null || xs[0]! < 0) return NUM;
    return result(c ? jStat.chisquare.cdf(xs[0]!, df) : jStat.chisquare.pdf(xs[0]!, df));
  }),
  "CHISQ.DIST.RT": fn(2, 2, ([x, d]) => {
    const df = chiDof(d!);
    return df === null || x! < 0 ? NUM : result(chiTail(x!, df));
  }),
  "CHISQ.INV": fn(2, 2, ([p, d]) => {
    const df = chiDof(d!);
    return df === null || p! < 0 || p! >= 1 ? NUM : result(jStat.chisquare.inv(p!, df));
  }),
  "CHISQ.INV.RT": fn(2, 2, ([p, d]) => {
    const df = chiDof(d!);
    return df === null || p! <= 0 || p! > 1 ? NUM : result(jStat.chisquare.inv(1 - p!, df));
  }),

  "F.DIST": flagged(3, (xs, c) => {
    const d1 = dof(xs[1]!);
    const d2 = dof(xs[2]!);
    if (d1 === null || d2 === null || xs[0]! < 0) return NUM;
    return result(c ? jStat.centralF.cdf(xs[0]!, d1, d2) : jStat.centralF.pdf(xs[0]!, d1, d2));
  }),
  "F.DIST.RT": fn(3, 3, ([x, a, b]) => {
    const d1 = dof(a!);
    const d2 = dof(b!);
    return d1 === null || d2 === null || x! < 0 ? NUM : result(fTail(x!, d1, d2));
  }),
  "F.INV": fn(3, 3, ([p, a, b]) => {
    const d1 = dof(a!);
    const d2 = dof(b!);
    return d1 === null || d2 === null || p! < 0 || p! > 1 ? NUM : result(jStat.centralF.inv(p!, d1, d2));
  }),
  "F.INV.RT": fn(3, 3, ([p, a, b]) => {
    const d1 = dof(a!);
    const d2 = dof(b!);
    return d1 === null || d2 === null || p! < 0 || p! > 1 ? NUM : result(jStat.centralF.inv(1 - p!, d1, d2));
  }),

  "POISSON.DIST": flagged(2, (xs, c) => {
    const k = Math.trunc(xs[0]!);
    const mean = xs[1]!;
    if (k < 0 || mean < 0 || (c && Math.min(k, mean) > MAX_TERMS)) return NUM;
    return result(c ? poissonCdf(k, mean) : poissonPdf(k, mean));
  }),
};

// Excel's older names for the same.
STATS.TINV = STATS["T.INV.2T"]!;
STATS.CHIDIST = STATS["CHISQ.DIST.RT"]!;
STATS.CHIINV = STATS["CHISQ.INV.RT"]!;
STATS.FDIST = STATS["F.DIST.RT"]!;
STATS.FINV = STATS["F.INV.RT"]!;
STATS.POISSON = STATS["POISSON.DIST"]!;

/** The numbers of a list argument, sorted; or the first error. */
function sorted(e: Expr, ctx: Ctx): number[] | FError {
  const xs = numberList(e, ctx.eval(e));
  return isErr(xs) ? xs : xs.sort((a, b) => a - b);
}

/** Percentile k of sorted numbers, interpolating at 0-based rank h. */
function at(xs: number[], h: number): number {
  const lo = Math.floor(h);
  return lo + 1 < xs.length ? xs[lo]! + (h - lo) * (xs[lo + 1]! - xs[lo]!) : xs[lo]!;
}

function percentile(inclusive: boolean, scale: number, whole: boolean): Fn {
  return (args, ctx) => {
    if (args.length !== 2) return err("#VALUE!");
    const xs = sorted(args[0]!, ctx);
    let k = toNumber(ctx.eval(args[1]!));
    if (isErr(xs)) return xs;
    if (isErr(k)) return k;
    if (whole) k = Math.trunc(k);
    k /= scale;
    const n = xs.length;
    if (n === 0) return NUM;
    if (inclusive) return k < 0 || k > 1 ? NUM : at(xs, (n - 1) * k);
    const h = (n + 1) * k - 1;
    return k <= 0 || k >= 1 || h < 0 || h > n - 1 ? NUM : at(xs, h);
  };
}

Object.assign(STATS, {
  "PERCENTILE.INC": percentile(true, 1, false),
  "PERCENTILE.EXC": percentile(false, 1, false),
  "QUARTILE.INC": percentile(true, 4, true),
  "QUARTILE.EXC": percentile(false, 4, true),
});
STATS.PERCENTILE = STATS["PERCENTILE.INC"]!;
STATS.QUARTILE = STATS["QUARTILE.INC"]!;

/** TRIMMEAN(list, fraction): the mean without the lowest and highest fraction/2 of the points. */
STATS.TRIMMEAN = (args, ctx) => {
  if (args.length !== 2) return err("#VALUE!");
  const xs = sorted(args[0]!, ctx);
  const p = toNumber(ctx.eval(args[1]!));
  if (isErr(xs)) return xs;
  if (isErr(p)) return p;
  if (p < 0 || p >= 1 || xs.length === 0) return NUM;
  const cut = Math.floor((xs.length * p) / 2);
  const kept = xs.slice(cut, xs.length - cut);
  return kept.reduce((a, b) => a + b, 0) / kept.length;
};

/** The most frequent number; of several as frequent, the first. #N/A when none repeats. */
STATS["MODE.SNGL"] = ofList((xs) => modes(xs)[0] ?? err("#N/A"));
/** The numbers that come most often, in order of first appearance; none if nothing comes twice. */
function modes(xs: number[]): number[] {
  const count = new Map<number, number>();
  for (const x of xs) count.set(x, (count.get(x) ?? 0) + 1);
  let most = 2;
  for (const c of count.values()) most = Math.max(most, c);
  return [...count].filter(([, c]) => c === most).map(([x]) => x);
}
STATS.MODE = STATS["MODE.SNGL"]!;

/** ERF(lower, [upper]): the error function, or its integral between two limits. */
STATS.ERF = fn(1, 2, ([a, b]) => result(b === undefined ? erf(a!) : erf(b) - erf(a!)));
STATS["ERF.PRECISE"] = fn(1, 1, ([a]) => result(erf(a!)));

/** Negative binomial: k failures before the r-th success, in log space so large counts don't overflow. */
function negbinom(k: number, r: number, p: number): number {
  return Math.exp(jStat.gammaln(k + r) - jStat.gammaln(k + 1) - jStat.gammaln(r) + r * Math.log(p) + k * Math.log1p(-p));
}
STATS["NEGBINOM.DIST"] = flagged(3, (xs, c) => {
  const k = Math.trunc(xs[0]!);
  const r = Math.trunc(xs[1]!);
  const p = xs[2]!;
  if (k < 0 || r < 1 || p < 0 || p > 1) return NUM;
  if (!c) return result(negbinom(k, r, p));
  if (k > MAX_TERMS) return NUM;
  let sum = 0;
  for (let i = 0; i <= k; i++) sum += negbinom(i, r, p);
  return result(Math.min(1, sum));
});
STATS.NEGBINOMDIST = fn(3, 3, ([a, b, p]) => {
  const k = Math.trunc(a!);
  const r = Math.trunc(b!);
  return k < 0 || r < 1 || p! < 0 || p! > 1 ? NUM : result(negbinom(k, r, p!));
});

// ---------------------------------------------------------------- combinatorics and the rest

/** ln C(n, k), so large counts don't overflow. */
const lnComb = (n: number, k: number): number => jStat.gammaln(n + 1) - jStat.gammaln(k + 1) - jStat.gammaln(n - k + 1);

const MORE: Record<string, Fn> = {
  /** COMBINA(n, k): combinations with repetition, C(n + k - 1, k). */
  COMBINA: fn(2, 2, ([a, b]) => {
    const n = Math.trunc(a!);
    const k = Math.trunc(b!);
    if (n < 0 || k < 0 || (n === 0 && k > 0)) return NUM;
    if (k === 0) return 1;
    return result(Math.round(Math.exp(lnComb(n + k - 1, k))));
  }),
  /** MULTINOMIAL(a, b, ...): (a + b + ...)! / (a! b! ...). */
  MULTINOMIAL: (args, ctx) => {
    if (args.length === 0) return err("#VALUE!");
    const xs = allNumbers(args, ctx);
    if (isErr(xs)) return xs;
    const ns = xs.map(Math.trunc);
    if (ns.some((n) => n < 0)) return NUM;
    let r = 0;
    let sum = 0;
    for (const n of ns) {
      sum += n;
      r += lnComb(sum, n);
    }
    const v = Math.exp(r);
    return result(v < 2 ** 53 ? Math.round(v) : v);
  },
  /** SERIESSUM(x, n, m, coefficients): a1 x^n + a2 x^(n+m) + ... */
  SERIESSUM: (args, ctx) => {
    if (args.length !== 4) return err("#VALUE!");
    const xs = nums(args.slice(0, 3), ctx, 3);
    if (isErr(xs)) return xs;
    const v = ctx.eval(args[3]!);
    const cells = isArray(v) ? v.rows.flat() : [v];
    let s = 0;
    for (const [i, c] of cells.entries()) {
      const a = toNumber(c as Value);
      if (isErr(a)) return a;
      s += a * xs[0]! ** (xs[1]! + i * xs[2]!);
    }
    return result(s);
  },
  /** BINOM.DIST.RANGE(trials, p, s, [s2]): the probability of s to s2 successes. */
  "BINOM.DIST.RANGE": fn(3, 4, ([t, p, a, b]) => {
    const n = Math.trunc(t!);
    const s = Math.trunc(a!);
    const s2 = b === undefined ? s : Math.trunc(b);
    if (n < 0 || p! < 0 || p! > 1 || s < 0 || s > n || s2 < s || s2 > n || s2 - s > MAX_TERMS) return NUM;
    let sum = 0;
    for (let k = s; k <= s2; k++) {
      const lp = (k === 0 ? 0 : k * Math.log(p!)) + (n - k === 0 ? 0 : (n - k) * Math.log1p(-p!));
      sum += Math.exp(lnComb(n, k) + lp);
    }
    return result(sum);
  }),
  /** BETADIST(x, alpha, beta, [A], [B]): the cumulative beta distribution, on [A, B]. */
  BETADIST: fn(3, 5, ([x, a, b, lo = 0, hi = 1]) => {
    if (a! <= 0 || b! <= 0 || x! < lo || x! > hi || lo === hi) return NUM;
    return result(jStat.beta.cdf((x! - lo) / (hi - lo), a!, b!));
  }),
  /** HYPGEOM.DIST(s, n, K, N, cumulative): s successes in a sample of n, from N with K successes. */
  "HYPGEOM.DIST": flagged(4, (xs, c) => {
    return hypgeom(xs.map(Math.trunc) as [number, number, number, number], c);
  }),
  HYPGEOMDIST: fn(4, 4, (xs) => hypgeom(xs.map(Math.trunc) as [number, number, number, number], false)),
  /** F.TEST(a, b): the two-tailed probability that a's and b's variances aren't different. */
  "F.TEST": (args, ctx) => {
    if (args.length !== 2) return err("#VALUE!");
    const a = numberList(args[0]!, ctx.eval(args[0]!));
    const b = numberList(args[1]!, ctx.eval(args[1]!));
    if (isErr(a)) return a;
    if (isErr(b)) return b;
    if (a.length < 2 || b.length < 2) return err("#DIV/0!");
    const va = variance(a);
    const vb = variance(b);
    if (va === 0 || vb === 0) return err("#DIV/0!");
    const [d1, d2] = [a.length - 1, b.length - 1];
    return result(2 * Math.min(jStat.centralF.cdf(va / vb, d1, d2), fTail(va / vb, d1, d2)));
  },
  /** Z.TEST(data, x, [sigma]): the one-tailed probability of a mean as large as data's, if it were x. */
  "Z.TEST": (args, ctx) => {
    if (args.length < 2 || args.length > 3) return err("#VALUE!");
    const xs = numberList(args[0]!, ctx.eval(args[0]!));
    const x = toNumber(ctx.eval(args[1]!));
    if (isErr(xs)) return xs;
    if (isErr(x)) return x;
    if (xs.length === 0) return err("#N/A");
    let sigma: number;
    if (args[2]) {
      const s = toNumber(ctx.eval(args[2]));
      if (isErr(s)) return s;
      sigma = s;
    } else {
      if (xs.length < 2) return err("#DIV/0!");
      sigma = Math.sqrt(variance(xs));
    }
    if (sigma === 0) return err("#DIV/0!"); // a negative one, Excel takes as it is
    return result(jStat.normal.cdf((x - mean(xs)) / (sigma / Math.sqrt(xs.length)), 0, 1));
  },
};
Object.assign(STATS, MORE);
STATS.FTEST = STATS["F.TEST"]!;
STATS.ZTEST = STATS["Z.TEST"]!;

/** The mean: exactly the value, when they're all the same. */
const mean = (xs: number[]): number => (xs.every((x) => x === xs[0]) ? (xs[0] ?? NaN) : xs.reduce((s, v) => s + v, 0) / xs.length);
/** The sample variance. */
function variance(xs: number[]): number {
  const m = mean(xs);
  return xs.reduce((s, v) => s + (v - m) ** 2, 0) / (xs.length - 1);
}

function hypgeom([s, n, k, total]: [number, number, number, number], cumulative: boolean): Value {
  if (s < 0 || s > Math.min(n, k) || s < Math.max(0, n - total + k) || n <= 0 || n > total || k <= 0 || k > total || total <= 0) return NUM;
  const p = (i: number) => Math.exp(lnComb(k, i) + lnComb(total - k, n - i) - lnComb(total, n));
  if (!cumulative) return result(p(s));
  const first = Math.max(0, n - total + k);
  if (s - first > MAX_TERMS) return NUM;
  let sum = 0;
  for (let i = first; i <= s; i++) sum += p(i);
  return result(Math.min(1, sum));
}

/**
 * CHISQ.TEST(observed, expected): the probability of a chi-squared as large, with (rows - 1) *
 * (columns - 1) degrees of freedom, or n - 1 for a single row or column.
 */
STATS["CHISQ.TEST"] = (args, ctx) => {
  if (args.length !== 2) return err("#VALUE!");
  const o = ctx.eval(args[0]!);
  const e = ctx.eval(args[1]!);
  const rows = (v: Value) => (isArray(v) ? v.rows : [[scalar(v)]]);
  const a = rows(o);
  const b = rows(e);
  if (a.length !== b.length || a.some((r, i) => r.length !== b[i]!.length)) return err("#N/A");
  let chi = 0;
  for (let i = 0; i < a.length; i++)
    for (let j = 0; j < a[i]!.length; j++) {
      const x = a[i]![j]!;
      const y = b[i]![j]!;
      if (isErr(x)) return x;
      if (isErr(y)) return y;
      if (typeof x !== "number" || typeof y !== "number") continue;
      if (y === 0) return err("#DIV/0!");
      if (y < 0 || x < 0) return err("#NUM!"); // counts and expected counts aren't negative
      chi += (x - y) ** 2 / y;
    }
  const r = a.length;
  const c = a[0]?.length ?? 0;
  const df = r > 1 && c > 1 ? (r - 1) * (c - 1) : r * c - 1;
  if (df < 1) return err("#N/A");
  return result(chiTail(chi, df));
};
STATS.CHITEST = STATS["CHISQ.TEST"]!;

/** The Bessel functions, BESSELJ(x, n) and the rest: n truncated, and not negative; Y and K only for x > 0. */
const bessel = (f: (x: number, n: number) => number, positive: boolean): Fn =>
  fn(2, 2, ([x, n]) => {
    const k = Math.trunc(n!);
    if (k < 0 || k > MAX_TERMS || Math.abs(x!) > 1e8 || (positive && x! <= 0)) return err("#NUM!");
    const r = f(x!, k);
    return Number.isFinite(r) ? r : err("#NUM!");
  });
STATS.BESSELJ = bessel(besselj, false);
STATS.BESSELI = bessel(besseli, false);
STATS.BESSELY = bessel(bessely, true);
STATS.BESSELK = bessel(besselk, true);

// ---------------------------------------------------------------- the normal and other continuous ones

const DISTRIBUTIONS: Record<string, Fn> = {
  "NORM.DIST": flagged(3, ([x, m, sd], c) => (sd! <= 0 ? NUM : result(c ? jStat.normal.cdf(x!, m!, sd!) : jStat.normal.pdf(x!, m!, sd!)))),
  "NORM.INV": fn(3, 3, ([p, m, sd]) => (!inside(p!) || sd! <= 0 ? NUM : result(jStat.normal.inv(p!, m!, sd!)))),
  "NORM.S.DIST": flagged(1, ([z], c) => result(c ? jStat.normal.cdf(z!, 0, 1) : jStat.normal.pdf(z!, 0, 1))),
  NORMSDIST: fn(1, 1, ([z]) => result(jStat.normal.cdf(z!, 0, 1))),
  "NORM.S.INV": fn(1, 1, ([p]) => (inside(p!) ? result(jStat.normal.inv(p!, 0, 1)) : NUM)),
  /** GAUSS(z): the probability of a normal value between the mean and z deviations from it. */
  GAUSS: fn(1, 1, ([z]) => result(erf(z! / Math.SQRT2) / 2)),
  PHI: fn(1, 1, ([z]) => result(jStat.normal.pdf(z!, 0, 1))),
  ERFC: fn(1, 1, ([x]) => result(erfc(x!))),
  STANDARDIZE: fn(3, 3, ([x, m, sd]) => (sd! <= 0 ? NUM : result((x! - m!) / sd!))),
  "LOGNORM.DIST": flagged(3, ([x, m, sd], c) => (x! <= 0 || sd! <= 0 ? NUM : result(c ? jStat.lognormal.cdf(x!, m!, sd!) : jStat.lognormal.pdf(x!, m!, sd!)))),
  LOGNORMDIST: fn(3, 3, ([x, m, sd]) => (x! <= 0 || sd! <= 0 ? NUM : result(jStat.lognormal.cdf(x!, m!, sd!)))),
  "LOGNORM.INV": fn(3, 3, ([p, m, sd]) => (!inside(p!) || sd! <= 0 ? NUM : result(Math.exp(jStat.normal.inv(p!, m!, sd!))))),
  "EXPON.DIST": flagged(2, ([x, l], c) => (x! < 0 || l! <= 0 ? NUM : result(c ? -Math.expm1(-l! * x!) : l! * Math.exp(-l! * x!)))),
  "WEIBULL.DIST": flagged(3, ([x, a, b], c) => {
    if (x! < 0 || a! <= 0 || b! <= 0) return NUM;
    const r = (x! / b!) ** a!;
    return result(c ? -Math.expm1(-r) : (a! / b!) * (x! / b!) ** (a! - 1) * Math.exp(-r));
  }),
  GAMMA: fn(1, 1, ([x]) => result(jStat.gammafn(x!))),
  GAMMALN: fn(1, 1, ([x]) => (x! <= 0 ? NUM : result(jStat.gammaln(x!)))),
  "GAMMA.DIST": flagged(3, ([x, a, b], c) => (x! < 0 || a! <= 0 || a! > MAX_TERMS || b! <= 0 ? NUM : result(x === 0 && c ? 0 : c ? jStat.gamma.cdf(x!, a!, b!) : jStat.gamma.pdf(x!, a!, b!)))),
  "GAMMA.INV": fn(3, 3, ([p, a, b]) => (p! < 0 || p! >= 1 || a! <= 0 || a! > MAX_TERMS || b! <= 0 ? NUM : result(jStat.gamma.inv(p!, a!, b!)))),
  /** BETA.DIST(x, alpha, beta, cumulative, [A], [B]): the beta distribution on [A, B] (0 to 1). */
  "BETA.DIST": (args, ctx) => {
    if (args.length < 4 || args.length > 6) return err("#VALUE!");
    const xs = nums([...args.slice(0, 3), ...args.slice(4)], ctx, 3, 5);
    const c = toBool(ctx.eval(args[3]!));
    if (isErr(xs)) return xs;
    if (isErr(c)) return c;
    const [x, a, b, lo = 0, hi = 1] = xs;
    if (a! <= 0 || b! <= 0 || x! < lo || x! > hi || lo >= hi) return NUM;
    const y = (x! - lo) / (hi - lo);
    return result(c ? jStat.beta.cdf(y, a!, b!) : jStat.beta.pdf(y, a!, b!) / (hi - lo));
  },
  "BETA.INV": fn(3, 5, ([p, a, b, lo = 0, hi = 1]) => (p! <= 0 || p! > 1 || a! <= 0 || b! <= 0 || lo >= hi ? NUM : result(lo + jStat.beta.inv(p!, a!, b!) * (hi - lo)))),
  "BINOM.DIST": flagged(3, ([a, b, p], c) => {
    const [s, n] = [Math.trunc(a!), Math.trunc(b!)];
    if (s < 0 || s > n || p! < 0 || p! > 1) return NUM;
    return result(c ? binomial(s, n, p!) : binomialPdf(s, n, p!));
  }),
  /** BINOM.INV(trials, p, alpha): the fewest successes whose cumulative probability is at least alpha. */
  "BINOM.INV": fn(3, 3, ([t, p, alpha]) => {
    const n = Math.trunc(t!);
    if (n < 0 || p! < 0 || p! > 1 || alpha! < 0 || alpha! > 1) return NUM;
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (binomial(mid, n, p!) >= alpha!) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }),
  /** CONFIDENCE.NORM(alpha, deviation, size): how far either side of a mean its interval reaches. */
  "CONFIDENCE.NORM": fn(3, 3, ([alpha, sd, size]) => {
    const n = Math.trunc(size!);
    return !inside(alpha!) || sd! <= 0 || n < 1 ? NUM : result((-jStat.normal.inv(alpha! / 2, 0, 1) * sd!) / Math.sqrt(n));
  }),
  "CONFIDENCE.T": fn(3, 3, ([alpha, sd, size]) => {
    const n = Math.trunc(size!);
    if (!inside(alpha!) || sd! <= 0 || n < 1) return NUM;
    return n === 1 ? err("#DIV/0!") : result((-t.inv(alpha! / 2, n - 1) * sd!) / Math.sqrt(n));
  }),
};
Object.assign(STATS, DISTRIBUTIONS);
STATS.NORMDIST = STATS["NORM.DIST"]!;
STATS.NORMINV = STATS["NORM.INV"]!;
STATS.NORMSINV = STATS["NORM.S.INV"]!;
STATS["ERFC.PRECISE"] = STATS.ERFC!;
STATS.LOGINV = STATS["LOGNORM.INV"]!;
STATS.EXPONDIST = STATS["EXPON.DIST"]!;
STATS.WEIBULL = STATS["WEIBULL.DIST"]!;
STATS["GAMMALN.PRECISE"] = STATS.GAMMALN!;
STATS.GAMMADIST = STATS["GAMMA.DIST"]!;
STATS.GAMMAINV = STATS["GAMMA.INV"]!;
STATS.BETAINV = STATS["BETA.INV"]!;
STATS.BINOMDIST = STATS["BINOM.DIST"]!;
STATS.CRITBINOM = STATS["BINOM.INV"]!;
STATS.CONFIDENCE = STATS["CONFIDENCE.NORM"]!;

/** The probability of at most s successes of n: an incomplete beta. */
const binomial = (s: number, n: number, p: number): number => (s >= n ? 1 : (ibeta(1 - p, n - s, s + 1) as number));
/** Of exactly s: in log space past 170 trials, whose factorials overflow. */
function binomialPdf(s: number, n: number, p: number): number {
  if (n <= 170 || p === 0 || p === 1) return jStat.binomial.pdf(s, n, p);
  return Math.exp(lnComb(n, s) + s * Math.log(p) + (n - s) * Math.log1p(-p));
}

// ---------------------------------------------------------------- samples: one list, two in pairs, ranks

const DIV0 = err("#DIV/0!");
const total = (xs: number[], f: (x: number) => number): number => xs.reduce((s, x) => s + f(x), 0);
/** The sum of the squares of the distances from the mean. */
function squares(xs: number[]): number {
  const m = mean(xs);
  return total(xs, (x) => (x - m) ** 2);
}
const varS = (xs: number[]): Value => (xs.length < 2 ? DIV0 : result(squares(xs) / (xs.length - 1)));
const varP = (xs: number[]): Value => (xs.length < 1 ? DIV0 : result(squares(xs) / xs.length));
const root = (f: (xs: number[]) => Value) => (xs: number[]): Value => {
  const v = f(xs);
  return typeof v === "number" ? Math.sqrt(v) : v;
};

/** A function of two lists in pairs, f(arg0, arg1). */
const ofPairs = (f: (a: number[], b: number[]) => Value): Fn => (args, ctx) => {
  if (args.length !== 2) return err("#VALUE!");
  const p = pairs(ctx.eval(args[0]!), ctx.eval(args[1]!));
  return isErr(p) ? p : f(p[0], p[1]);
};
/** Sums over pairs of the distances from their means: x by x, y by y, and x by y. */
function spread(x: number[], y: number[]): { mx: number; my: number; xx: number; yy: number; xy: number } {
  const [mx, my] = [mean(x), mean(y)];
  let [xx, yy, xy] = [0, 0, 0];
  for (let i = 0; i < x.length; i++) {
    const [a, b] = [x[i]! - mx, y[i]! - my];
    (xx += a * a), (yy += b * b), (xy += a * b);
  }
  return { mx, my, xx, yy, xy };
}
/** The correlation; not a number when either list is all one value. */
function correlation(a: number[], b: number[]): number {
  const s = spread(a, b);
  return s.xy / Math.sqrt(s.xx * s.yy);
}
const orDiv0 = (x: number): Value => (Number.isFinite(x) ? x : DIV0);
const line = (f: (s: ReturnType<typeof spread>, n: number) => number): Fn => ofPairs((y, x) => orDiv0(f(spread(x, y), x.length)));
const ofPair = (f: (x: number, y: number) => number): Fn => ofPairs((x, y) => result(x.reduce((s, v, i) => s + f(v, y[i]!), 0)));

/** LARGE and SMALL: the k-th from the top or the bottom. */
const kth = (largest: boolean): Fn => (args, ctx) => {
  if (args.length !== 2) return err("#VALUE!");
  const xs = sorted(args[0]!, ctx);
  const k = toNumber(ctx.eval(args[1]!));
  if (isErr(xs)) return xs;
  if (isErr(k)) return k;
  const i = Math.trunc(k);
  return i < 1 || i > xs.length ? NUM : xs[largest ? xs.length - i : i - 1]!;
};

/** RANK.EQ and RANK.AVG(number, list, [order]): its place from the top, or with an order from the bottom. */
const rank = (average: boolean): Fn => (args, ctx) => {
  if (args.length < 2 || args.length > 3) return err("#VALUE!");
  const x = toNumber(ctx.eval(args[0]!));
  const xs = numberList(args[1]!, ctx.eval(args[1]!));
  const order = optional(args, ctx, 2, 0);
  if (isErr(x)) return x;
  if (isErr(xs)) return xs;
  if (isErr(order)) return order;
  const same = total(xs, (v) => Number(v === x));
  if (same === 0) return err("#N/A");
  const before = total(xs, (v) => Number(order === 0 ? v > x : v < x));
  return before + 1 + (average ? (same - 1) / 2 : 0);
};

/** PERCENTRANK.INC and .EXC(list, x, [digits]): how far up the list x is, cut to 3 digits or as many as given. */
const percentRank = (inclusive: boolean): Fn => (args, ctx) => {
  if (args.length < 2 || args.length > 3) return err("#VALUE!");
  const xs = sorted(args[0]!, ctx);
  const x = toNumber(ctx.eval(args[1]!));
  const digits = optional(args, ctx, 2, 3);
  if (isErr(xs)) return xs;
  if (isErr(x)) return x;
  if (isErr(digits)) return digits;
  const n = xs.length;
  if (n === 0 || digits < 1) return NUM;
  if (x < xs[0]! || x > xs[n - 1]!) return err("#N/A");
  const i = xs.findIndex((v) => v >= x); // the first as large
  const place = xs[i] === x ? i : xs.indexOf(xs[i - 1]!) + (x - xs[i - 1]!) / (xs[i]! - xs[i - 1]!);
  const r = inclusive ? (n === 1 ? 1 : place / (n - 1)) : (place + 1) / (n + 1);
  const p = 10 ** Math.min(Math.trunc(digits), 15);
  return Math.floor(r * p) / p;
};

const SAMPLES: Record<string, Fn> = {
  AVEDEV: ofList((xs) => {
    const m = mean(xs);
    return result(total(xs, (x) => Math.abs(x - m)) / xs.length);
  }),
  DEVSQ: ofList((xs) => result(xs.length ? squares(xs) : NaN)),
  /** The n-th root of the product: by logarithms when the product is too large or small to hold. */
  GEOMEAN: ofList((xs) => {
    if (xs.length === 0 || xs.some((x) => x <= 0)) return NUM;
    const p = xs.reduce((a, b) => a * b, 1);
    return result(p > 1e-300 && p < 1e300 ? p ** (1 / xs.length) : Math.exp(total(xs, Math.log) / xs.length));
  }),
  HARMEAN: ofList((xs) => (xs.length === 0 || xs.some((x) => x <= 0) ? NUM : result(xs.length / total(xs, (x) => 1 / x)))),
  MEDIAN: ofList((xs) => {
    if (xs.length === 0) return NUM;
    xs.sort((a, b) => a - b);
    return at(xs, (xs.length - 1) / 2);
  }),
  KURT: ofList((xs) => {
    const n = xs.length;
    const m = mean(xs);
    const s2 = squares(xs) / (n - 1);
    if (n < 4 || s2 === 0) return DIV0;
    return result(((n * (n + 1)) / ((n - 1) * (n - 2) * (n - 3))) * (total(xs, (x) => (x - m) ** 4) / s2 ** 2) - (3 * (n - 1) ** 2) / ((n - 2) * (n - 3)));
  }),
  SKEW: ofList((xs) => {
    const n = xs.length;
    const m = mean(xs);
    const s2 = squares(xs) / (n - 1);
    return n < 3 || s2 === 0 ? DIV0 : result((n * total(xs, (x) => (x - m) ** 3)) / ((n - 1) * (n - 2) * s2 ** 1.5));
  }),
  "SKEW.P": ofList((xs) => {
    const n = xs.length;
    const m = mean(xs);
    const s2 = squares(xs) / n;
    return n < 3 || s2 === 0 ? DIV0 : result(total(xs, (x) => (x - m) ** 3) / n / s2 ** 1.5);
  }),
  /** MODE.MULT: every number that comes most often, down a column. */
  "MODE.MULT": ofList((xs) => {
    const ms = modes(xs);
    return ms.length ? column(ms) : err("#N/A");
  }),
  "VAR.S": ofList(varS),
  "VAR.P": ofList(varP),
  "STDEV.S": ofList(root(varS)),
  "STDEV.P": ofList(root(varP)),
  AVERAGEA: ofValues((xs) => (xs.length ? result(mean(xs)) : DIV0)),
  MAXA: ofValues((xs) => (xs.length ? xs.reduce((a, b) => Math.max(a, b)) : 0)),
  MINA: ofValues((xs) => (xs.length ? xs.reduce((a, b) => Math.min(a, b)) : 0)),
  VARA: ofValues(varS),
  VARPA: ofValues(varP),
  STDEVA: ofValues(root(varS)),
  STDEVPA: ofValues(root(varP)),
  LARGE: kth(true),
  SMALL: kth(false),
  "RANK.EQ": rank(false),
  "RANK.AVG": rank(true),
  "PERCENTRANK.INC": percentRank(true),
  "PERCENTRANK.EXC": percentRank(false),

  CORREL: ofPairs((a, b) => orDiv0(correlation(a, b))),
  RSQ: ofPairs((a, b) => orDiv0(correlation(a, b) ** 2)),
  "COVARIANCE.P": ofPairs((a, b) => orDiv0(spread(a, b).xy / a.length)),
  "COVARIANCE.S": ofPairs((a, b) => orDiv0(spread(a, b).xy / (a.length - 1))),
  // Of the line through the points (known y's first): its slope, where it crosses x = 0, and the error in y.
  SLOPE: line((s) => s.xy / s.xx),
  INTERCEPT: line((s) => s.my - (s.xy / s.xx) * s.mx),
  STEYX: line((s, n) => (n < 3 ? NaN : Math.sqrt(Math.max(0, s.yy - (s.xy * s.xy) / s.xx) / (n - 2)))),
  /** FORECAST(x, known_ys, known_xs): the line's y at x. */
  FORECAST: (args, ctx) => {
    if (args.length !== 3) return err("#VALUE!");
    const x = toNumber(ctx.eval(args[0]!));
    const p = pairs(ctx.eval(args[2]!), ctx.eval(args[1]!));
    if (isErr(x)) return x;
    if (isErr(p)) return p;
    const s = spread(p[0], p[1]);
    return orDiv0(s.my + (s.xy / s.xx) * (x - s.mx));
  },
  SUMXMY2: ofPair((x, y) => (x - y) ** 2),
  SUMX2MY2: ofPair((x, y) => x * x - y * y),
  SUMX2PY2: ofPair((x, y) => x * x + y * y),

  /** PROB(values, probabilities, lower, [upper]): the probability of a value from lower to upper. */
  PROB: (args, ctx) => {
    if (args.length < 3 || args.length > 4) return err("#VALUE!");
    const p = pairs(ctx.eval(args[0]!), ctx.eval(args[1]!));
    const lo = toNumber(ctx.eval(args[2]!));
    const hi = args[3] ? toNumber(ctx.eval(args[3])) : lo;
    if (isErr(p)) return p;
    if (isErr(lo)) return lo;
    if (isErr(hi)) return hi;
    const [xs, ps] = p;
    if (ps.some((q) => q < 0 || q > 1) || Math.abs(total(ps, (q) => q) - 1) > 1e-9) return NUM;
    return xs.reduce((s, x, i) => (x >= lo && x <= hi ? s + ps[i]! : s), 0);
  },
  /**
   * T.TEST(a, b, tails, type): the probability that two samples as far apart have the same mean.
   * Type 1 compares them in pairs, 2 takes their variances to be equal, 3 doesn't.
   */
  "T.TEST": (args, ctx) => {
    if (args.length !== 4) return err("#VALUE!");
    const [va, vb] = [ctx.eval(args[0]!), ctx.eval(args[1]!)];
    const tails = toNumber(ctx.eval(args[2]!));
    const type = toNumber(ctx.eval(args[3]!));
    if (isErr(tails)) return tails;
    if (isErr(type)) return type;
    const [k, how] = [Math.trunc(tails), Math.trunc(type)];
    if (k !== 1 && k !== 2) return NUM;
    if (how === 1) {
      const p = pairs(va, vb);
      if (isErr(p)) return p;
      const ds = p[0].map((x, i) => x - p[1][i]!);
      const n = ds.length;
      return n < 2 ? DIV0 : tailed(k, mean(ds), squares(ds) / (n - 1) / n, n - 1);
    }
    if (how !== 2 && how !== 3) return NUM;
    const a = numberList(args[0]!, va);
    const b = numberList(args[1]!, vb);
    if (isErr(a)) return a;
    if (isErr(b)) return b;
    const [n, m] = [a.length, b.length];
    if (n < 2 || m < 2) return DIV0;
    const apart = mean(a) - mean(b);
    if (how === 2) return tailed(k, apart, ((squares(a) + squares(b)) / (n + m - 2)) * (1 / n + 1 / m), n + m - 2);
    const [p, q] = [squares(a) / (n - 1) / n, squares(b) / (m - 1) / m];
    return tailed(k, apart, p + q, (p + q) ** 2 / (p ** 2 / (n - 1) + q ** 2 / (m - 1)));
  },
};
/** The probability, in one tail or two, of a t as large as a difference over its own deviation. */
const tailed = (tails: number, apart: number, variance: number, df: number): Value =>
  variance === 0 ? DIV0 : result(tails * t.rt(Math.abs(apart) / Math.sqrt(variance), df));

Object.assign(STATS, SAMPLES);
for (const [old, now] of [
  ["VAR", "VAR.S"], ["VARP", "VAR.P"], ["STDEV", "STDEV.S"], ["STDEVP", "STDEV.P"], ["RANK", "RANK.EQ"], ["PERCENTRANK", "PERCENTRANK.INC"],
  ["PEARSON", "CORREL"], ["COVAR", "COVARIANCE.P"], ["FORECAST.LINEAR", "FORECAST"], ["TTEST", "T.TEST"],
] as const) STATS[old] = STATS[now]!;
