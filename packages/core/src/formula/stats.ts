// Statistics written here on jStat (which formula.js uses too), because formula.js's are wrong
// for some valid inputs: the t, chi-squared and F distributions (T.DIST.RT of a negative x,
// TINV one-tailed, degrees of freedom not truncated), POISSON.DIST and NEGBINOM.DIST
// (overflowing), the percentiles and quartiles (QUARTILE.INC(x, 4) an error), TRIMMEAN,
// MODE.SNGL and ERF. Each follows Excel's documented ranges, #NUM! outside them.

/// <reference path="./jstat.d.ts" />
import jstat from "jstat";
import type { Expr } from "./bind.ts";
import { numberList } from "./library.ts";
import { besseli, besselj, besselk, bessely } from "./precise.ts"; // and jStat's gamma and beta, to full precision
import { type FError, type Value, err, isArray, isErr, toBool, toNumber } from "./values.ts";

const { jStat } = jstat;

type Ctx = { eval(e: Expr): Value };
type Fn = (args: Expr[], ctx: Ctx) => Value;

/** The arguments as numbers (min..max of them), or the first error. */
function nums(args: Expr[], ctx: Ctx, min: number, max = min): number[] | FError {
  if (args.length < min || args.length > max) return err("#VALUE!");
  const out: number[] = [];
  for (const a of args) {
    const x = toNumber(ctx.eval(a));
    if (isErr(x)) return x;
    out.push(x);
  }
  return out;
}

const result = (x: number): Value => (Number.isFinite(x) ? x : err("#NUM!"));
const NUM = err("#NUM!");
/** Degrees of freedom: whole, at least 1. */
const dof = (x: number): number | null => (x < 1 ? null : Math.trunc(x));

/** A function of numbers: `f` gets them, already checked for count and errors. */
const fn = (min: number, max: number, f: (xs: number[], args: Expr[], ctx: Ctx) => Value): Fn => (args, ctx) => {
  const xs = nums(args.slice(0, Math.min(args.length, max)), ctx, min, max);
  if (args.length > max) return err("#VALUE!");
  return isErr(xs) ? xs : f(xs, args, ctx);
};

/** A TRUE/FALSE argument (cumulative), as Excel reads one. */
function flag(e: Expr, ctx: Ctx): boolean | FError {
  return toBool(ctx.eval(e));
}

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
  "T.DIST": (args, ctx) => {
    if (args.length !== 3) return err("#VALUE!");
    const xs = nums(args.slice(0, 2), ctx, 2);
    const c = flag(args[2]!, ctx);
    if (isErr(xs)) return xs;
    if (isErr(c)) return c;
    const df = dof(xs[1]!);
    if (df === null) return NUM;
    return result(c ? t.cdf(xs[0]!, df) : jStat.studentt.pdf(xs[0]!, df));
  },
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

  "CHISQ.DIST": (args, ctx) => {
    if (args.length !== 3) return err("#VALUE!");
    const xs = nums(args.slice(0, 2), ctx, 2);
    const c = flag(args[2]!, ctx);
    if (isErr(xs)) return xs;
    if (isErr(c)) return c;
    const df = dof(xs[1]!);
    if (df === null || xs[0]! < 0) return NUM;
    return result(c ? jStat.chisquare.cdf(xs[0]!, df) : jStat.chisquare.pdf(xs[0]!, df));
  },
  "CHISQ.DIST.RT": fn(2, 2, ([x, d]) => {
    const df = dof(d!);
    return df === null || x! < 0 ? NUM : result(1 - jStat.chisquare.cdf(x!, df));
  }),
  "CHISQ.INV": fn(2, 2, ([p, d]) => {
    const df = dof(d!);
    return df === null || p! < 0 || p! >= 1 ? NUM : result(jStat.chisquare.inv(p!, df));
  }),
  "CHISQ.INV.RT": fn(2, 2, ([p, d]) => {
    const df = dof(d!);
    return df === null || p! <= 0 || p! > 1 ? NUM : result(jStat.chisquare.inv(1 - p!, df));
  }),

  "F.DIST": (args, ctx) => {
    if (args.length !== 4) return err("#VALUE!");
    const xs = nums(args.slice(0, 3), ctx, 3);
    const c = flag(args[3]!, ctx);
    if (isErr(xs)) return xs;
    if (isErr(c)) return c;
    const d1 = dof(xs[1]!);
    const d2 = dof(xs[2]!);
    if (d1 === null || d2 === null || xs[0]! < 0) return NUM;
    return result(c ? jStat.centralF.cdf(xs[0]!, d1, d2) : jStat.centralF.pdf(xs[0]!, d1, d2));
  },
  "F.DIST.RT": fn(3, 3, ([x, a, b]) => {
    const d1 = dof(a!);
    const d2 = dof(b!);
    return d1 === null || d2 === null || x! < 0 ? NUM : result(1 - jStat.centralF.cdf(x!, d1, d2));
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

  "POISSON.DIST": (args, ctx) => {
    if (args.length !== 3) return err("#VALUE!");
    const xs = nums(args.slice(0, 2), ctx, 2);
    const c = flag(args[2]!, ctx);
    if (isErr(xs)) return xs;
    if (isErr(c)) return c;
    const k = Math.trunc(xs[0]!);
    const mean = xs[1]!;
    if (k < 0 || mean < 0) return NUM;
    return result(c ? poissonCdf(k, mean) : poissonPdf(k, mean));
  },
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
STATS["MODE.SNGL"] = (args, ctx) => {
  if (args.length === 0) return err("#VALUE!");
  const all: number[] = [];
  for (const a of args) {
    const xs = numberList(a, ctx.eval(a));
    if (isErr(xs)) return xs;
    for (const x of xs) all.push(x); // one by one: a column can be past the stack's limit
  }
  const count = new Map<number, number>();
  for (const x of all) count.set(x, (count.get(x) ?? 0) + 1);
  let best: number | null = null;
  let most = 1;
  for (const x of all) {
    const c = count.get(x)!;
    if (c > most) (best = x), (most = c);
  }
  return best ?? err("#N/A");
};
STATS.MODE = STATS["MODE.SNGL"]!;

/** ERF(lower, [upper]): the error function, or its integral between two limits. */
STATS.ERF = fn(1, 2, ([a, b]) => result(b === undefined ? jStat.erf(a!) : jStat.erf(b) - jStat.erf(a!)));
STATS["ERF.PRECISE"] = fn(1, 1, ([a]) => result(jStat.erf(a!)));

/** Negative binomial: k failures before the r-th success, in log space so large counts don't overflow. */
function negbinom(k: number, r: number, p: number): number {
  return Math.exp(jStat.gammaln(k + r) - jStat.gammaln(k + 1) - jStat.gammaln(r) + r * Math.log(p) + k * Math.log1p(-p));
}
STATS["NEGBINOM.DIST"] = (args, ctx) => {
  if (args.length !== 4) return err("#VALUE!");
  const xs = nums(args.slice(0, 3), ctx, 3);
  const c = flag(args[3]!, ctx);
  if (isErr(xs)) return xs;
  if (isErr(c)) return c;
  const k = Math.trunc(xs[0]!);
  const r = Math.trunc(xs[1]!);
  const p = xs[2]!;
  if (k < 0 || r < 1 || p < 0 || p > 1) return NUM;
  if (!c) return result(negbinom(k, r, p));
  let sum = 0;
  for (let i = 0; i <= k; i++) sum += negbinom(i, r, p);
  return result(Math.min(1, sum));
};
STATS.NEGBINOMDIST = fn(3, 3, ([a, b, p]) => {
  const k = Math.trunc(a!);
  const r = Math.trunc(b!);
  return k < 0 || r < 1 || p! < 0 || p! > 1 ? NUM : result(negbinom(k, r, p!));
});

// ---------------------------------------------------------------- combinatorics and the rest

/** ln C(n, k), so large counts don't overflow. */
const lnComb = (n: number, k: number): number => jStat.gammaln(n + 1) - jStat.gammaln(k + 1) - jStat.gammaln(n - k + 1);

/** All the numbers of the arguments, as Excel reads number lists; or the first error. */
function allNumbers(args: Expr[], ctx: Ctx): number[] | FError {
  const out: number[] = [];
  for (const a of args) {
    const xs = numberList(a, ctx.eval(a));
    if (isErr(xs)) return xs;
    for (const x of xs) out.push(x);
  }
  return out;
}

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
    if (n < 0 || p! < 0 || p! > 1 || s < 0 || s > n || s2 < s || s2 > n) return NUM;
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
  "HYPGEOM.DIST": (args, ctx) => {
    if (args.length !== 5) return err("#VALUE!");
    const xs = nums(args.slice(0, 4), ctx, 4);
    const c = flag(args[4]!, ctx);
    if (isErr(xs)) return xs;
    if (isErr(c)) return c;
    return hypgeom(xs.map(Math.trunc) as [number, number, number, number], c);
  },
  HYPGEOMDIST: fn(4, 4, (xs) => hypgeom(xs.map(Math.trunc) as [number, number, number, number], false)),
  /** BESSELI(x, n): the modified Bessel function of the first kind, by its series. */
  BESSELI: fn(2, 2, ([x, order]) => {
    const n = Math.trunc(order!);
    if (n < 0) return NUM;
    const h = x! / 2;
    if (h === 0) return n === 0 ? 1 : 0;
    // The first term in log space: (x/2)^n / n! overflows for large n before it underflows to 0.
    let term = Math.sign(h) ** n * Math.exp(n * Math.log(Math.abs(h)) - jStat.gammaln(n + 1));
    if (term === 0) return 0;
    let sum = term;
    for (let k = 1; k < 500; k++) {
      term *= (h * h) / (k * (k + n));
      sum += term;
      if (Math.abs(term) < 1e-17 * Math.abs(sum)) break;
    }
    return result(sum);
  }),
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
    const p = jStat.centralF.cdf(va / vb, a.length - 1, b.length - 1);
    return result(2 * Math.min(p, 1 - p));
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
    const mean = xs.reduce((s, v) => s + v, 0) / xs.length;
    return result(1 - jStat.normal.cdf((mean - x) / (sigma / Math.sqrt(xs.length)), 0, 1));
  },
};
Object.assign(STATS, MORE);
STATS.FTEST = STATS["F.TEST"]!;
STATS.ZTEST = STATS["Z.TEST"]!;

/** The sample variance. */
function variance(xs: number[]): number {
  const m = xs.reduce((s, v) => s + v, 0) / xs.length;
  return xs.reduce((s, v) => s + (v - m) ** 2, 0) / (xs.length - 1);
}

function hypgeom([s, n, k, total]: [number, number, number, number], cumulative: boolean): Value {
  if (s < 0 || s > Math.min(n, k) || s < Math.max(0, n - total + k) || n <= 0 || n > total || k <= 0 || k > total || total <= 0) return NUM;
  const p = (i: number) => Math.exp(lnComb(k, i) + lnComb(total - k, n - i) - lnComb(total, n));
  if (!cumulative) return result(p(s));
  let sum = 0;
  for (let i = Math.max(0, n - total + k); i <= s; i++) sum += p(i);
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
  const rows = (v: Value) => (isArray(v) ? v.rows : [[v as Exclude<Value, { kind: string }>]]);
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
  return result(1 - jStat.chisquare.cdf(chi, df));
};
STATS.CHITEST = STATS["CHISQ.TEST"]!;

/** The Bessel functions, BESSELJ(x, n) and the rest: n truncated, and not negative; Y and K only for x > 0. */
const bessel = (f: (x: number, n: number) => number, positive: boolean): Fn =>
  fn(2, 2, ([x, n]) => {
    const k = Math.trunc(n!);
    if (k < 0 || (positive && x! <= 0)) return err("#NUM!");
    const r = f(x!, k);
    return Number.isFinite(r) ? r : err("#NUM!");
  });
STATS.BESSELJ = bessel(besselj, false);
STATS.BESSELI = bessel(besseli, false);
STATS.BESSELY = bessel(bessely, true);
STATS.BESSELK = bessel(besselk, true);
