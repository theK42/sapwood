// Special functions to full double precision. jStat's (which stats.ts uses)
// stop at 7 to 10 digits: its log-gamma has 6 Lanczos terms, its incomplete beta stops at a
// tolerance of 3e-7, its inverse after 10 steps. So GAMMA(1.5) was 0.88622692794, not
// 0.88622692545 (√π/2), and T.DIST(0, 5, TRUE) was 0.5000000028. Importing this module puts
// these in jStat's place, and every distribution built on them follows. BESSELJ and BESSELY
// are written here: the bessel package's stop at about 8 digits; BESSELI and BESSELK
// follow Excel's own approximations (below).

/// <reference path="./jstat.d.ts" />
import jstat from "jstat";

// ---------------------------------------------------------------- gamma

/** Lanczos, g = 7, 9 terms: about 15 significant digits. */
const LANCZOS = [
  0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905,
  -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
];

/** ln Γ(x), x > 0. */
export function gammaln(x: number): number {
  if (x < 0.5) return Math.log(Math.PI / Math.abs(Math.sin(Math.PI * x))) - gammaln(1 - x);
  const z = x - 1;
  let a = LANCZOS[0]!;
  const t = z + 7.5;
  for (let i = 1; i < 9; i++) a += LANCZOS[i]! / (z + i);
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(a);
}

const FACT: number[] = [1];
for (let i = 1; i <= 170; i++) FACT.push(FACT[i - 1]! * i);

/** Γ(x): exact for whole numbers up to 171, by reflection below 1/2. */
export function gammafn(x: number): number {
  if (Number.isInteger(x)) return x <= 0 ? NaN : x <= 171 ? FACT[x - 1]! : Infinity;
  if (x < 0.5) return Math.PI / (Math.sin(Math.PI * x) * gammafn(1 - x));
  if (x > 171.62) return Infinity;
  const z = x - 1;
  let a = LANCZOS[0]!;
  const t = z + 7.5;
  for (let i = 1; i < 9; i++) a += LANCZOS[i]! / (z + i);
  return Math.sqrt(2 * Math.PI) * t ** (z / 2 + 0.25) * Math.exp(-t) * t ** (z / 2 + 0.25) * a; // t^(z+½) in halves, to put off overflow
}

// ---------------------------------------------------------------- the incomplete beta

/** The continued fraction for the incomplete beta (modified Lentz), to full precision. */
export function betacf(x: number, a: number, b: number): number {
  const tiny = 1e-300;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < tiny) d = tiny;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 10000; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = 1 + aa / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = 1 + aa / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-16) break;
  }
  return h;
}

/** The regularized incomplete beta I_x(a, b). */
export function ibeta(x: number, a: number, b: number): number | false {
  if (x < 0 || x > 1) return false;
  if (x === 0 || x === 1) return x;
  const bt = Math.exp(gammaln(a + b) - gammaln(a) - gammaln(b) + a * Math.log(x) + b * Math.log1p(-x));
  return x < (a + 1) / (a + b + 2) ? (bt * betacf(x, a, b)) / a : 1 - (bt * betacf(1 - x, b, a)) / b;
}

/** The x where I_x(a, b) = p: jStat's first guess, then Halley's steps kept inside (0, 1) by bisection. */
export function ibetainv(p: number, a: number, b: number): number {
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  let x: number;
  if (a >= 1 && b >= 1) {
    const pp = p < 0.5 ? p : 1 - p;
    const t = Math.sqrt(-2 * Math.log(pp));
    let y = (2.30753 + t * 0.27061) / (1 + t * (0.99229 + t * 0.04481)) - t;
    if (p < 0.5) y = -y;
    const al = (y * y - 3) / 6;
    const h = 2 / (1 / (2 * a - 1) + 1 / (2 * b - 1));
    const w = (y * Math.sqrt(al + h)) / h - (1 / (2 * b - 1) - 1 / (2 * a - 1)) * (al + 5 / 6 - 2 / (3 * h));
    x = a / (a + b * Math.exp(2 * w));
  } else {
    const t = Math.exp(a * Math.log(a / (a + b))) / a;
    const u = Math.exp(b * Math.log(b / (a + b))) / b;
    const w = t + u;
    x = p < t / w ? (a * w * p) ** (1 / a) : 1 - (b * w * (1 - p)) ** (1 / b);
  }
  let lo = 0;
  let hi = 1;
  const afac = gammaln(a + b) - gammaln(a) - gammaln(b);
  for (let i = 0; i < 200; i++) {
    const f = (ibeta(x, a, b) as number) - p;
    if (f === 0) return x;
    if (f < 0) lo = x;
    else hi = x;
    const pdf = Math.exp((a - 1) * Math.log(x) + (b - 1) * Math.log1p(-x) + afac);
    const u = f / pdf;
    let next = x - u / (1 - 0.5 * Math.min(1, u * ((a - 1) / x - (b - 1) / (1 - x))));
    if (!(next > lo && next < hi) || !Number.isFinite(next)) next = (lo + hi) / 2;
    if (Math.abs(next - x) <= 1e-16 * Math.max(x, 1e-300)) return next;
    x = next;
    if (hi - lo < 1e-300) break;
  }
  return x;
}

// ---------------------------------------------------------------- the error function and gamma's tail

const ERFC = [
  -1.3026537197817094, 6.4196979235649026e-1, 1.9476473204185836e-2, -9.561514786808631e-3, -9.46595344482036e-4, 3.66839497852761e-4,
  4.2523324806907e-5, -2.0278578112534e-5, -1.624290004647e-6, 1.303655835580e-6, 1.5626441722e-8, -8.5238095915e-8, 6.529054439e-9,
  5.059343495e-9, -9.91364156e-10, -2.27365122e-10, 9.6467911e-11, 2.394038e-12, -6.886027e-12, 8.94487e-13, 3.13092e-13, -1.12708e-13,
  3.81e-16, 7.106e-15, -1.523e-15, -9.4e-17, 1.21e-16, -2.8e-17,
];
/**
 * The complement of the error function, its tail kept: jStat's, 1 - erf(x), is 0 past x = 6, so
 * NORM.S.DIST(-9, TRUE) was 0 and not 1.1E-19.
 */
export function erfc(x: number): number {
  if (x < 0) return 2 - erfc(-x);
  const t = 2 / (2 + x);
  const ty = 4 * t - 2;
  let d = 0;
  let dd = 0;
  for (let j = ERFC.length - 1; j > 0; j--) [d, dd] = [ty * d - dd + ERFC[j]!, d];
  return t * Math.exp(-x * x + 0.5 * (ERFC[0]! + ty * d) - dd);
}
export function erf(x: number): number {
  if (Math.abs(x) >= 0.5) return x < 0 ? erfc(-x) - 1 : 1 - erfc(x);
  // Near 0, its series.
  let term = x;
  let sum = x;
  for (let n = 1; n < 20; n++) {
    term *= (-x * x) / n;
    sum += term / (2 * n + 1);
  }
  return (2 / Math.sqrt(Math.PI)) * sum;
}

/** The upper regularized incomplete gamma Q(a, x), by the same steps as jStat's lower one, without losing a small one's digits. */
export function gammaq(a: number, x: number): number {
  if (x < a + 1) return 1 - jstat.jStat.lowRegGamma(a, x);
  const steps = Math.trunc(Math.log(a >= 1 ? a : 1 / a) * 8.5 + a * 0.4 + 17) + 1;
  let b = x + 1 - a;
  let c = 1e30;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i <= steps; i++) {
    const an = -i * (i - a);
    b += 2;
    d = 1 / (an * d + b);
    c = b + an / c;
    h *= d * c;
  }
  return h * Math.exp(-x + a * Math.log(x) - gammaln(a));
}

const normalCdf = (x: number, mean: number, sd: number): number => 0.5 * erfc((mean - x) / (sd * Math.SQRT2));
Object.assign(jstat, { gammaln, gammafn, betacf, ibeta, ibetainv, erf, erfc });
Object.assign(jstat.jStat.normal, { cdf: normalCdf });
Object.assign(jstat.jStat.lognormal, { cdf: (x: number, mean: number, sd: number) => (x <= 0 ? 0 : normalCdf(Math.log(x), mean, sd)) });

// ---------------------------------------------------------------- Bessel functions

/** 20-point Gauss–Legendre nodes and weights on [-1, 1], found by Newton's method. */
const GL = (() => {
  const n = 20;
  const xs: number[] = [];
  const ws: number[] = [];
  for (let i = 1; i <= n; i++) {
    let x = Math.cos((Math.PI * (i - 0.25)) / (n + 0.5));
    for (let k = 0; k < 100; k++) {
      let p0 = 1;
      let p1 = x;
      for (let j = 2; j <= n; j++) [p0, p1] = [p1, ((2 * j - 1) * x * p1 - (j - 1) * p0) / j];
      const dp = (n * (x * p1 - p0)) / (x * x - 1);
      const dx = p1 / dp;
      x -= dx;
      if (Math.abs(dx) < 1e-16) {
        xs.push(x);
        ws.push(2 / ((1 - x * x) * dp * dp));
        break;
      }
    }
  }
  return { xs, ws };
})();

/** ∫ f over [a, b], by Gauss–Legendre on `pieces` equal parts. */
function integrate(f: (t: number) => number, a: number, b: number, pieces: number): number {
  const h = (b - a) / pieces;
  let s = 0;
  for (let p = 0; p < pieces; p++) {
    const mid = a + (p + 0.5) * h;
    for (let i = 0; i < GL.xs.length; i++) s += GL.ws[i]! * f(mid + (GL.xs[i]! * h) / 2);
  }
  return (s * h) / 2;
}

// I and K as Excel has them: Abramowitz and Stegun's polynomials (9.8.1 to 9.8.8) for orders 0
// and 1, about 8 digits, then the usual recurrences. Excel's documented BESSELK(1.5, 1) is
// 0.277387804, where the true value is 0.2773878005; these give its digits.

function i0(x: number): number {
  const ax = Math.abs(x);
  if (ax < 3.75) {
    const y = (x / 3.75) ** 2;
    return 1 + y * (3.5156229 + y * (3.0899424 + y * (1.2067492 + y * (0.2659732 + y * (0.0360768 + y * 0.0045813)))));
  }
  const y = 3.75 / ax;
  return (Math.exp(ax) / Math.sqrt(ax)) *
    (0.39894228 + y * (0.01328592 + y * (0.00225319 + y * (-0.00157565 + y * (0.00916281 + y * (-0.02057706 + y * (0.02635537 + y * (-0.01647633 + y * 0.00392377))))))));
}

function i1(x: number): number {
  const ax = Math.abs(x);
  let r: number;
  if (ax < 3.75) {
    const y = (x / 3.75) ** 2;
    r = ax * (0.5 + y * (0.87890594 + y * (0.51498869 + y * (0.15084934 + y * (0.02658733 + y * (0.00301532 + y * 0.00032411))))));
  } else {
    const y = 3.75 / ax;
    const t = 0.02282967 + y * (-0.02895312 + y * (0.01787654 - y * 0.00420059));
    r = (0.39894228 + y * (-0.03988024 + y * (-0.00362018 + y * (0.00163801 + y * (-0.01031555 + y * t))))) * (Math.exp(ax) / Math.sqrt(ax));
  }
  return x < 0 ? -r : r;
}

function k0(x: number): number {
  if (x <= 2) {
    const y = (x * x) / 4;
    return -Math.log(x / 2) * i0(x) + (-0.57721566 + y * (0.4227842 + y * (0.23069756 + y * (0.0348859 + y * (0.00262698 + y * (0.0001075 + y * 0.0000074))))));
  }
  const y = 2 / x;
  return (Math.exp(-x) / Math.sqrt(x)) * (1.25331414 + y * (-0.07832358 + y * (0.02189568 + y * (-0.01062446 + y * (0.00587872 + y * (-0.0025154 + y * 0.00053208))))));
}

function k1(x: number): number {
  if (x <= 2) {
    const y = (x * x) / 4;
    return Math.log(x / 2) * i1(x) + (1 / x) * (1 + y * (0.15443144 + y * (-0.67278579 + y * (-0.18156897 + y * (-0.01919402 + y * (-0.00110404 + y * -0.00004686))))));
  }
  const y = 2 / x;
  return (Math.exp(-x) / Math.sqrt(x)) * (1.25331414 + y * (0.23498619 + y * (-0.0365562 + y * (0.01504268 + y * (-0.00780353 + y * (0.00325614 + y * -0.00068245))))));
}

/** I_n(x) as Excel has it: I_0 and I_1, or Miller's downward recurrence scaled by I_0. */
export function besseli(x: number, n: number): number {
  if (n === 0) return i0(x);
  if (n === 1) return i1(x);
  if (x === 0) return 0;
  const tox = 2 / Math.abs(x);
  let bip = 0;
  let bi = 1;
  let ans = 0;
  for (let j = 2 * (n + Math.trunc(Math.sqrt(40 * n))); j > 0; j--) {
    const bim = bip + j * tox * bi;
    bip = bi;
    bi = bim;
    if (Math.abs(bi) > 1e10) {
      ans *= 1e-10;
      bi *= 1e-10;
      bip *= 1e-10;
    }
    if (j === n) ans = bip;
  }
  ans *= i0(x) / bi;
  return x < 0 && n % 2 === 1 ? -ans : ans;
}

/** K_n(x), x > 0, as Excel has it: K_0 and K_1, then up the recurrence. */
export function besselk(x: number, n: number): number {
  let a = k0(x);
  if (n === 0) return a;
  let b = k1(x);
  for (let j = 1; j < n; j++) [a, b] = [b, a + ((2 * j) / x) * b];
  return b;
}

/** I_n(x) to full precision: the power series, every term positive, so nothing cancels. (Not Excel's.) */
export function besseliExact(x: number, n: number): number {
  const h = Math.abs(x) / 2;
  let term = n === 0 ? 1 : Math.exp(n * Math.log(h) - gammaln(n + 1));
  if (h === 0) return n === 0 ? 1 : 0;
  let sum = term;
  for (let k = 1; k < 100000; k++) {
    term *= (h * h) / (k * (k + n));
    sum += term;
    if (term < sum * 1e-17) break;
  }
  return x < 0 && n % 2 === 1 ? -sum : sum;
}

/**
 * J_n(x): the series where it doesn't cancel (small x, or n past x), else the integral
 * (1/2π)∫ cos(nθ - x sin θ) over a period, whose trapezoid rule converges exponentially.
 */
export function besselj(x: number, n: number): number {
  const ax = Math.abs(x);
  let r: number;
  if (n > ax && ax > 8) r = millerJ(ax, n);
  else if (ax <= 8) {
    const h = ax / 2;
    let term = n === 0 ? 1 : Math.exp(n * Math.log(h) - gammaln(n + 1));
    if (h === 0) return n === 0 ? 1 : 0;
    r = term;
    for (let k = 1; k < 10000; k++) {
      term *= -(h * h) / (k * (k + n));
      r += term;
      if (Math.abs(term) < Math.abs(r) * 1e-17) break;
    }
  } else {
    const m = 2 * Math.ceil(ax + n) + 64;
    r = 0;
    for (let k = 0; k < m; k++) {
      const th = (2 * Math.PI * k) / m;
      r += Math.cos(n * th - ax * Math.sin(th));
    }
    r /= m;
  }
  return x < 0 && n % 2 === 1 ? -r : r;
}

/**
 * J_n(x) for n > x: Miller's backward recurrence from far past n, scaled so that
 * J_0 + 2(J_2 + J_4 + ...) = 1. Stable here, where the series overflows and J_n is tiny.
 */
function millerJ(x: number, n: number): number {
  const tox = 2 / x;
  let m = 2 * Math.floor((n + Math.floor(Math.sqrt(160 * n))) / 2);
  m = Math.max(m, 2 * Math.ceil(x) + 40);
  let bjp = 0;
  let bj = 1;
  let sum = 0;
  let ans = 0;
  let even = false;
  for (let j = m; j > 0; j--) {
    const bjm = j * tox * bj - bjp;
    bjp = bj;
    bj = bjm;
    if (Math.abs(bj) > 1e100) {
      bj *= 1e-100;
      bjp *= 1e-100;
      ans *= 1e-100;
      sum *= 1e-100;
    }
    if (even) sum += bj;
    even = !even;
    if (j === n) ans = bjp;
  }
  sum = 2 * sum - bj;
  return ans / sum;
}

/** Y_0 or Y_1 at x > 0: (1/π)∫₀^π sin(x sin θ - νθ) dθ - (1/π)∫₀^∞ (e^{νt} + (-1)^ν e^{-νt}) e^{-x sinh t} dt. */
function y01(x: number, v: 0 | 1): number {
  if (x > 25) return hankelY(x, v);
  const a = integrate((th) => Math.sin(x * Math.sin(th) - v * th), 0, Math.PI, Math.ceil(x / 2) + 8);
  const T = Math.asinh(60 / x);
  const b = integrate((t) => (v === 0 ? 2 : 2 * Math.sinh(t)) * Math.exp(-x * Math.sinh(t)), 0, T, 64);
  return (a - b) / Math.PI;
}

/**
 * Y_ν(x) for large x, by Hankel's asymptotic expansion: √(2/πx) (P sin χ + Q cos χ), χ = x - (ν/2 + 1/4)π.
 * Past x = 25 its smallest term is below 1e-20.
 */
function hankelY(x: number, v: 0 | 1): number {
  const mu = 4 * v * v;
  let p = 0;
  let q = 0;
  let term = 1; // a_k(ν) / x^k
  for (let k = 0; k < 60; k++) {
    if (k % 4 === 0) p += term;
    else if (k % 4 === 1) q += term;
    else if (k % 4 === 2) p -= term;
    else q -= term;
    const next = (term * (mu - (2 * k + 1) ** 2)) / ((k + 1) * 8 * x);
    if (Math.abs(next) >= Math.abs(term) || Math.abs(next) < 1e-17) break;
    term = next;
  }
  const chi = x - (v / 2 + 0.25) * Math.PI;
  return Math.sqrt(2 / (Math.PI * x)) * (p * Math.sin(chi) + q * Math.cos(chi));
}

/** Y_n(x), x > 0: Y_0 and Y_1, then up the recurrence, which is stable for Y. */
export function bessely(x: number, n: number): number {
  let y0 = y01(x, 0);
  if (n === 0) return y0;
  let y1 = y01(x, 1);
  for (let k = 1; k < n; k++) [y0, y1] = [y1, ((2 * k) / x) * y1 - y0];
  return y1;
}

/** K_0 or K_1 at x > 0: ∫₀^∞ e^{-x cosh t} cosh(νt) dt, its e^{-x} taken out to put off underflow. */
function k01(x: number, v: 0 | 1): number {
  const T = Math.acosh(1 + 60 / x) + 1;
  return Math.exp(-x) * integrate((t) => Math.exp(-x * (Math.cosh(t) - 1)) * (v === 0 ? 1 : Math.cosh(t)), 0, T, 64);
}

/** K_n(x), x > 0, to full precision: K_0 and K_1, then up the recurrence. (Not Excel's.) */
export function besselkExact(x: number, n: number): number {
  let k0 = k01(x, 0);
  if (n === 0) return k0;
  let k1 = k01(x, 1);
  for (let k = 1; k < n; k++) [k0, k1] = [k1, k0 + ((2 * k) / x) * k1];
  return k1;
}

/** (1 + r)^n - 1, without losing digits when it's near 0. */
export function growth(r: number, n: number): number {
  const g = (1 + r) ** n - 1;
  return Math.abs(g) < 0.5 && r > -1 ? Math.expm1(n * Math.log1p(r)) : g;
}
