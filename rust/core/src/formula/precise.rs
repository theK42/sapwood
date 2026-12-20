//! Special functions and distributions: core's formula/precise.ts, and what's used of jStat
//! (jstat.js), which it computes with, line for line so the digits are the same.

#![allow(clippy::approx_constant)] // as they're written there

use super::js::{self, int32, max, min, pow, round};
use super::math::{asinh, cos, exp, expm1, log, log1p, sin, sinh};
use std::f64::consts::PI;
use std::sync::LazyLock;

// ---------------------------------------------------------------- gamma

/// Lanczos, g = 7, 9 terms: about 15 significant digits.
#[allow(clippy::excessive_precision)]
const LANCZOS: [f64; 9] = [
    0.99999999999980993,
    676.5203681218851,
    -1259.1392167224028,
    771.32342877765313,
    -176.61502916214059,
    12.507343278686905,
    -0.13857109526572012,
    9.9843695780195716e-6,
    1.5056327351493116e-7,
];
fn lanczos(z: f64) -> f64 {
    (1..9).fold(LANCZOS[0], |a, i| a + LANCZOS[i] / (z + i as f64))
}

/// ln Γ(x), x > 0.
pub fn gammaln(x: f64) -> f64 {
    if x < 0.5 {
        return log(PI / sin(PI * x).abs()) - gammaln(1.0 - x);
    }
    let z = x - 1.0;
    let t = z + 7.5;
    0.5 * log(2.0 * PI) + (z + 0.5) * log(t) - t + log(lanczos(z))
}

static FACT: LazyLock<Vec<f64>> = LazyLock::new(|| {
    let mut v = vec![1.0];
    (1..=170).for_each(|i| v.push(v[i - 1] * i as f64));
    v
});

/// Γ(x): exact for whole numbers up to 171, by reflection below 1/2.
pub fn gammafn(x: f64) -> f64 {
    if x.fract() == 0.0 {
        return if x <= 0.0 {
            f64::NAN
        } else if x <= 171.0 {
            FACT[x as usize - 1]
        } else {
            f64::INFINITY
        };
    }
    if x < 0.5 {
        return PI / (sin(PI * x) * gammafn(1.0 - x));
    }
    if x > 171.62 {
        return f64::INFINITY;
    }
    let z = x - 1.0;
    let t = z + 7.5;
    // t^(z+½) in halves, to put off overflow
    (2.0 * PI).sqrt() * pow(t, z / 2.0 + 0.25) * exp(-t) * pow(t, z / 2.0 + 0.25) * lanczos(z)
}

// ---------------------------------------------------------------- the incomplete beta

/// The continued fraction for the incomplete beta (modified Lentz), to full precision.
fn betacf(x: f64, a: f64, b: f64) -> f64 {
    let keep = |v: f64| if v.abs() < 1e-300 { 1e-300 } else { v };
    let (qab, qap, qam) = (a + b, a + 1.0, a - 1.0);
    let mut c = 1.0;
    let mut d = 1.0 / keep(1.0 - qab * x / qap);
    let mut h = d;
    for m in 1..=10000 {
        let m = m as f64;
        let m2 = 2.0 * m;
        let aa = m * (b - m) * x / ((qam + m2) * (a + m2));
        d = keep(1.0 + aa * d);
        c = keep(1.0 + aa / c);
        d = 1.0 / d;
        h *= d * c;
        let aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2));
        d = keep(1.0 + aa * d);
        c = keep(1.0 + aa / c);
        d = 1.0 / d;
        let del = d * c;
        h *= del;
        if (del - 1.0).abs() < 1e-16 {
            break;
        }
    }
    h
}

/// The regularized incomplete beta I_x(a, b).
pub fn ibeta(x: f64, a: f64, b: f64) -> f64 {
    if !(0.0..=1.0).contains(&x) {
        return f64::NAN;
    }
    if x == 0.0 || x == 1.0 {
        return x;
    }
    let bt = exp(gammaln(a + b) - gammaln(a) - gammaln(b) + a * log(x) + b * log1p(-x));
    if x < (a + 1.0) / (a + b + 2.0) { bt * betacf(x, a, b) / a } else { 1.0 - bt * betacf(1.0 - x, b, a) / b }
}

/// Where the inverses start: a normal quantile's approximation.
fn first_guess(p: f64) -> f64 {
    let t = (-2.0 * log(if p < 0.5 { p } else { 1.0 - p })).sqrt();
    let y = (2.30753 + t * 0.27061) / (1.0 + t * (0.99229 + t * 0.04481)) - t;
    if p < 0.5 { -y } else { y }
}

/// The x where I_x(a, b) = p: jStat's first guess, then Halley's steps kept inside (0, 1) by bisection.
pub fn ibetainv(p: f64, a: f64, b: f64) -> f64 {
    if p <= 0.0 {
        return 0.0;
    }
    if p >= 1.0 {
        return 1.0;
    }
    let mut x = if a >= 1.0 && b >= 1.0 {
        let y = first_guess(p);
        let al = (y * y - 3.0) / 6.0;
        let (ia, ib) = (1.0 / (2.0 * a - 1.0), 1.0 / (2.0 * b - 1.0));
        let h = 2.0 / (ia + ib);
        let w = y * (al + h).sqrt() / h - (ib - ia) * (al + 5.0 / 6.0 - 2.0 / (3.0 * h));
        a / (a + b * exp(2.0 * w))
    } else {
        let t = exp(a * log(a / (a + b))) / a;
        let u = exp(b * log(b / (a + b))) / b;
        let w = t + u;
        if p < t / w { pow(a * w * p, 1.0 / a) } else { 1.0 - pow(b * w * (1.0 - p), 1.0 / b) }
    };
    let (mut lo, mut hi) = (0.0, 1.0);
    let afac = gammaln(a + b) - gammaln(a) - gammaln(b);
    for _ in 0..200 {
        // (jStat has false for an x outside, which counts as 0.)
        let f = if !(0.0..=1.0).contains(&x) && !x.is_nan() { 0.0 } else { ibeta(x, a, b) } - p;
        if f == 0.0 {
            return x;
        }
        if f < 0.0 { lo = x } else { hi = x }
        let pdf = exp((a - 1.0) * log(x) + (b - 1.0) * log1p(-x) + afac);
        let u = f / pdf;
        let mut next = x - u / (1.0 - 0.5 * min(1.0, u * ((a - 1.0) / x - (b - 1.0) / (1.0 - x))));
        if !(next > lo && next < hi) {
            next = (lo + hi) / 2.0;
        }
        if (next - x).abs() <= 1e-16 * max(x, 1e-300) {
            return next;
        }
        x = next;
        if hi - lo < 1e-300 {
            break;
        }
    }
    x
}

// ---------------------------------------------------------------- Bessel functions

/// 20-point Gauss–Legendre nodes and weights on [-1, 1], found by Newton's method.
static GL: LazyLock<Vec<(f64, f64)>> = LazyLock::new(|| {
    let n = 20.0;
    let mut out = Vec::new();
    for i in 1..=20 {
        let mut x = cos(PI * (i as f64 - 0.25) / (n + 0.5));
        for _ in 0..100 {
            let (mut p0, mut p1) = (1.0, x);
            for j in 2..=20 {
                let j = j as f64;
                (p0, p1) = (p1, ((2.0 * j - 1.0) * x * p1 - (j - 1.0) * p0) / j);
            }
            let dp = n * (x * p1 - p0) / (x * x - 1.0);
            let dx = p1 / dp;
            x -= dx;
            if dx.abs() < 1e-16 {
                out.push((x, 2.0 / ((1.0 - x * x) * dp * dp)));
                break;
            }
        }
    }
    out
});

/// ∫ f from 0 to b, by Gauss–Legendre on `pieces` equal parts.
fn integrate(f: impl Fn(f64) -> f64, b: f64, pieces: f64) -> f64 {
    let h = b / pieces;
    let mut s = 0.0;
    for p in 0..pieces as usize {
        let mid = 0.0 + (p as f64 + 0.5) * h;
        for (x, w) in GL.iter() {
            s += w * f(mid + x * h / 2.0);
        }
    }
    s * h / 2.0
}

/// A polynomial, its coefficients from the lowest.
fn poly(y: f64, c: &[f64]) -> f64 {
    c.iter().rev().copied().reduce(|s, c| c + y * s).unwrap_or(0.0)
}
fn square(x: f64) -> f64 {
    x * x
}

// I and K as Excel has them: Abramowitz and Stegun's polynomials (9.8.1 to 9.8.8) for orders 0
// and 1, about 8 digits, then the usual recurrences.

fn i0(x: f64) -> f64 {
    let ax = x.abs();
    if ax < 3.75 {
        return poly(square(x / 3.75), &[1.0, 3.5156229, 3.0899424, 1.2067492, 0.2659732, 0.0360768, 0.0045813]);
    }
    exp(ax) / ax.sqrt() * poly(3.75 / ax, &[0.39894228, 0.01328592, 0.00225319, -0.00157565, 0.00916281, -0.02057706, 0.02635537, -0.01647633, 0.00392377])
}
fn i1(x: f64) -> f64 {
    let ax = x.abs();
    let r = if ax < 3.75 {
        ax * poly(square(x / 3.75), &[0.5, 0.87890594, 0.51498869, 0.15084934, 0.02658733, 0.00301532, 0.00032411])
    } else {
        poly(3.75 / ax, &[0.39894228, -0.03988024, -0.00362018, 0.00163801, -0.01031555, 0.02282967, -0.02895312, 0.01787654, -0.00420059]) * (exp(ax) / ax.sqrt())
    };
    if x < 0.0 { -r } else { r }
}
fn k0(x: f64) -> f64 {
    if x <= 2.0 {
        return -log(x / 2.0) * i0(x) + poly(x * x / 4.0, &[-0.57721566, 0.4227842, 0.23069756, 0.0348859, 0.00262698, 0.0001075, 0.0000074]);
    }
    exp(-x) / x.sqrt() * poly(2.0 / x, &[1.25331414, -0.07832358, 0.02189568, -0.01062446, 0.00587872, -0.0025154, 0.00053208])
}
fn k1(x: f64) -> f64 {
    if x <= 2.0 {
        return log(x / 2.0) * i1(x) + 1.0 / x * poly(x * x / 4.0, &[1.0, 0.15443144, -0.67278579, -0.18156897, -0.01919402, -0.00110404, -0.00004686]);
    }
    exp(-x) / x.sqrt() * poly(2.0 / x, &[1.25331414, 0.23498619, -0.0365562, 0.01504268, -0.00780353, 0.00325614, -0.00068245])
}
/// The sign of a function of order n at x: odd orders are odd.
fn signed(x: f64, n: f64, r: f64) -> f64 {
    if x < 0.0 && n % 2.0 == 1.0 { -r } else { r }
}

/// I_n(x) as Excel has it: I_0 and I_1, or Miller's downward recurrence scaled by I_0.
pub fn besseli(x: f64, n: f64) -> f64 {
    if n == 0.0 {
        return i0(x);
    }
    if n == 1.0 {
        return i1(x);
    }
    if x == 0.0 {
        return 0.0;
    }
    let tox = 2.0 / x.abs();
    let (mut bip, mut bi, mut ans) = (0.0, 1.0, 0.0);
    let mut j = 2.0 * (n + (40.0 * n).sqrt().trunc());
    while j > 0.0 {
        (bip, bi) = (bi, bip + j * tox * bi);
        if f64::abs(bi) > 1e10 {
            ans *= 1e-10;
            bi *= 1e-10;
            bip *= 1e-10;
        }
        if j == n {
            ans = bip;
        }
        j -= 1.0;
    }
    signed(x, n, ans * (i0(x) / bi))
}

/// K_n(x), x > 0, as Excel has it: K_0 and K_1, then up the recurrence.
pub fn besselk(x: f64, n: f64) -> f64 {
    let mut a = k0(x);
    if n == 0.0 {
        return a;
    }
    let mut b = k1(x);
    for j in 1..n as u64 {
        (a, b) = (b, a + 2.0 * j as f64 / x * b);
    }
    b
}

/// J_n(x): the series where it doesn't cancel (small x, or n past x), else the integral
/// (1/2π)∫ cos(nθ - x sin θ) over a period, whose trapezoid rule converges exponentially.
pub fn besselj(x: f64, n: f64) -> f64 {
    let ax = x.abs();
    let mut r;
    if n > ax && ax > 8.0 {
        r = miller_j(ax, n);
    } else if ax <= 8.0 {
        let h = ax / 2.0;
        if h == 0.0 {
            return if n == 0.0 { 1.0 } else { 0.0 };
        }
        let mut term = if n == 0.0 { 1.0 } else { exp(n * log(h) - gammaln(n + 1.0)) };
        r = term;
        for k in 1..10000 {
            let k = k as f64;
            term *= -(h * h) / (k * (k + n));
            r += term;
            if term.abs() < r.abs() * 1e-17 {
                break;
            }
        }
    } else {
        let m = 2.0 * (ax + n).ceil() + 64.0;
        r = 0.0;
        for k in 0..m as u64 {
            let th = 2.0 * PI * k as f64 / m;
            r += cos(n * th - ax * sin(th));
        }
        r /= m;
    }
    signed(x, n, r)
}

/// J_n(x) for n > x: Miller's backward recurrence from far past n, scaled so that
/// J_0 + 2(J_2 + J_4 + ...) = 1. Stable here, where the series overflows and J_n is tiny.
fn miller_j(x: f64, n: f64) -> f64 {
    let tox = 2.0 / x;
    let m = max(2.0 * ((n + (160.0 * n).sqrt().floor()) / 2.0).floor(), 2.0 * x.ceil() + 40.0);
    let (mut bjp, mut bj, mut sum, mut ans, mut even) = (0.0, 1.0, 0.0, 0.0, false);
    let mut j = m;
    while j > 0.0 {
        (bjp, bj) = (bj, j * tox * bj - bjp);
        if f64::abs(bj) > 1e100 {
            bj *= 1e-100;
            bjp *= 1e-100;
            ans *= 1e-100;
            sum *= 1e-100;
        }
        if even {
            sum += bj;
        }
        even = !even;
        if j == n {
            ans = bjp;
        }
        j -= 1.0;
    }
    ans / (2.0 * sum - bj)
}

/// Y_0 or Y_1 at x > 0: (1/π)∫₀^π sin(x sin θ - νθ) dθ - (1/π)∫₀^∞ (e^{νt} + (-1)^ν e^{-νt}) e^{-x sinh t} dt.
fn y01(x: f64, v: f64) -> f64 {
    if x > 25.0 {
        return hankel_y(x, v);
    }
    let a = integrate(|th| sin(x * sin(th) - v * th), PI, (x / 2.0).ceil() + 8.0);
    let b = integrate(|t| (if v == 0.0 { 2.0 } else { 2.0 * sinh(t) }) * exp(-x * sinh(t)), asinh(60.0 / x), 64.0);
    (a - b) / PI
}

/// Y_ν(x) for large x, by Hankel's asymptotic expansion: √(2/πx) (P sin χ + Q cos χ), χ = x - (ν/2 + 1/4)π.
/// Past x = 25 its smallest term is below 1e-20.
fn hankel_y(x: f64, v: f64) -> f64 {
    let mu = 4.0 * v * v;
    let (mut p, mut q, mut term) = (0.0, 0.0, 1.0); // a_k(ν) / x^k
    for k in 0..60 {
        match k % 4 {
            0 => p += term,
            1 => q += term,
            2 => p -= term,
            _ => q -= term,
        }
        let k = k as f64;
        let next: f64 = term * (mu - square(2.0 * k + 1.0)) / ((k + 1.0) * 8.0 * x);
        if next.abs() >= term.abs() || next.abs() < 1e-17 {
            break;
        }
        term = next;
    }
    let chi = x - (v / 2.0 + 0.25) * PI;
    (2.0 / (PI * x)).sqrt() * (p * sin(chi) + q * cos(chi))
}

/// Y_n(x), x > 0: Y_0 and Y_1, then up the recurrence, which is stable for Y.
pub fn bessely(x: f64, n: f64) -> f64 {
    let mut y0 = y01(x, 0.0);
    if n == 0.0 {
        return y0;
    }
    let mut y1 = y01(x, 1.0);
    for k in 1..n as u64 {
        (y0, y1) = (y1, 2.0 * k as f64 / x * y1 - y0);
    }
    y1
}

// ---------------------------------------------------------------- jStat's lists of numbers

/// (From the end, as jStat adds.)
pub fn sum(xs: &[f64]) -> f64 {
    xs.iter().rev().fold(0.0, |s, x| s + x)
}
pub fn mean(xs: &[f64]) -> f64 {
    sum(xs) / xs.len() as f64
}
pub fn sumsqerr(xs: &[f64]) -> f64 {
    let m = mean(xs);
    xs.iter().rev().fold(0.0, |s, x| s + square(x - m))
}
/// Of a sample, or a whole population.
pub fn variance(xs: &[f64], sample: bool) -> f64 {
    sumsqerr(xs) / (xs.len() as f64 - sample as u8 as f64)
}
pub fn stdev(xs: &[f64], sample: bool) -> f64 {
    variance(xs, sample).sqrt()
}
pub fn covariance(a: &[f64], b: &[f64]) -> f64 {
    let (u, v) = (mean(a), mean(b));
    let sq: Vec<f64> = a.iter().zip(b).map(|(x, y)| (x - u) * (y - v)).collect();
    sum(&sq) / (a.len() as f64 - 1.0)
}

// ---------------------------------------------------------------- jStat's functions

#[allow(clippy::excessive_precision)]
/// The complement of the error function, its tail kept.
pub fn erfc(x: f64) -> f64 {
    const COF: [f64; 28] = [
        -1.3026537197817094, 6.4196979235649026e-1, 1.9476473204185836e-2, -9.561514786808631e-3, -9.46595344482036e-4, 3.66839497852761e-4, 4.2523324806907e-5, -2.0278578112534e-5, -1.624290004647e-6,
        1.303655835580e-6, 1.5626441722e-8, -8.5238095915e-8, 6.529054439e-9, 5.059343495e-9, -9.91364156e-10, -2.27365122e-10, 9.6467911e-11, 2.394038e-12, -6.886027e-12, 8.94487e-13, 3.13092e-13,
        -1.12708e-13, 3.81e-16, 7.106e-15, -1.523e-15, -9.4e-17, 1.21e-16, -2.8e-17,
    ];
    if x < 0.0 {
        return 2.0 - erfc(-x);
    }
    let t = 2.0 / (2.0 + x);
    let ty = 4.0 * t - 2.0;
    let (mut d, mut dd) = (0.0, 0.0);
    for c in COF[1..].iter().rev() {
        (d, dd) = (ty * d - dd + c, d);
    }
    t * exp(-x * x + 0.5 * (COF[0] + ty * d) - dd)
}
pub fn erf(x: f64) -> f64 {
    if x.abs() >= 0.5 {
        return if x < 0.0 { erfc(-x) - 1.0 } else { 1.0 - erfc(x) };
    }
    // Near 0, its series.
    let (mut term, mut sum) = (x, x);
    for n in 1..20 {
        term *= -x * x / n as f64;
        sum += term / (2 * n + 1) as f64;
    }
    2.0 / PI.sqrt() * sum
}

#[allow(clippy::excessive_precision)]
pub fn erfcinv(p: f64) -> f64 {
    if p >= 2.0 {
        return -100.0;
    }
    if p <= 0.0 {
        return 100.0;
    }
    let pp = if p < 1.0 { p } else { 2.0 - p };
    let t = (-2.0 * log(pp / 2.0)).sqrt();
    let mut x = -0.70711 * ((2.30753 + t * 0.27061) / (1.0 + t * (0.99229 + t * 0.04481)) - t);
    for _ in 0..2 {
        let err = erfc(x) - pp;
        x += err / (1.12837916709551257 * exp(-x * x) - x * err);
    }
    if p < 1.0 { x } else { -x }
}

/// (Not a number where jStat has none.)
pub fn betafn(x: f64, y: f64) -> f64 {
    if x <= 0.0 || y <= 0.0 {
        return f64::NAN;
    }
    if x + y > 170.0 { exp(betaln(x, y)) } else { gammafn(x) * gammafn(y) / gammafn(x + y) }
}
pub fn betaln(x: f64, y: f64) -> f64 {
    gammaln(x) + gammaln(y) - gammaln(x + y)
}

pub fn low_reg_gamma(a: f64, x: f64) -> f64 {
    let aln = gammaln(a);
    let itmax = int32(log(if a >= 1.0 { a } else { 1.0 / a }) * 8.5 + a * 0.4 + 17.0) as i64 + 1;
    if x < 0.0 || a <= 0.0 {
        return f64::NAN;
    }
    let scale = exp(-x + a * log(x) - aln);
    if x < a + 1.0 {
        let mut ap = a;
        let mut sum = 1.0 / a;
        let mut del = sum;
        for _ in 1..=itmax {
            ap += 1.0;
            del *= x / ap;
            sum += del;
        }
        return sum * scale;
    }
    let mut b = x + 1.0 - a;
    let mut c = 1.0 / 1.0e-30;
    let mut d = 1.0 / b;
    let mut h = d;
    for i in 1..=itmax {
        let i = i as f64;
        let an = -i * (i - a);
        b += 2.0;
        d = an * d + b;
        c = b + an / c;
        d = 1.0 / d;
        h *= d * c;
    }
    1.0 - h * scale
}

/// The upper regularized incomplete gamma Q(a, x), by the same steps as the lower one, without losing a small one's digits.
pub fn gammaq(a: f64, x: f64) -> f64 {
    if x < a + 1.0 {
        return 1.0 - low_reg_gamma(a, x);
    }
    let steps = (log(if a >= 1.0 { a } else { 1.0 / a }) * 8.5 + a * 0.4 + 17.0).trunc() as i64 + 1;
    let (mut b, mut c) = (x + 1.0 - a, 1e30);
    let mut d = 1.0 / b;
    let mut h = d;
    for i in 1..=steps {
        let i = i as f64;
        let an = -i * (i - a);
        b += 2.0;
        d = 1.0 / (an * d + b);
        c = b + an / c;
        h *= d * c;
    }
    h * exp(-x + a * log(x) - gammaln(a))
}

pub fn gammapinv(p: f64, a: f64) -> f64 {
    let a1 = a - 1.0;
    let gln = gammaln(a);
    if p >= 1.0 {
        return max(100.0, a + 100.0 * a.sqrt());
    }
    if p <= 0.0 {
        return 0.0;
    }
    let (mut lna1, mut afac) = (0.0, 0.0);
    let mut x;
    if a > 1.0 {
        lna1 = log(a1);
        afac = exp(a1 * (lna1 - 1.0) - gln);
        let g = first_guess(p);
        x = max(1e-3, a * pow(1.0 - 1.0 / (9.0 * a) - g / (3.0 * a.sqrt()), 3.0));
    } else {
        let t = 1.0 - a * (0.253 + a * 0.12);
        x = if p < t { pow(p / t, 1.0 / a) } else { 1.0 - log(1.0 - (p - t) / (1.0 - t)) };
    }
    for _ in 0..12 {
        if x <= 0.0 {
            return 0.0;
        }
        let err = low_reg_gamma(a, x) - p;
        let t = if a > 1.0 { afac * exp(-(x - a1) + a1 * (log(x) - lna1)) } else { exp(-x + a1 * log(x) - gln) };
        let u = err / t;
        let t = u / (1.0 - 0.5 * min(1.0, u * ((a - 1.0) / x - 1.0)));
        x -= t;
        if x <= 0.0 {
            x = 0.5 * (x + t);
        }
        if t.abs() < 1e-8 * x {
            break;
        }
    }
    x
}

fn factorial(n: f64) -> f64 {
    if n < 0.0 { f64::NAN } else { gammafn(n + 1.0) }
}
fn factorialln(n: f64) -> f64 {
    if n < 0.0 { f64::NAN } else { gammaln(n + 1.0) }
}
pub fn combination(n: f64, m: f64) -> f64 {
    if n > 170.0 || m > 170.0 { exp(factorialln(n) - factorialln(m) - factorialln(n - m)) } else { factorial(n) / factorial(m) / factorial(n - m) }
}

// ---------------------------------------------------------------- jStat's distributions

pub mod beta {
    use super::*;
    pub fn cdf(x: f64, a: f64, b: f64) -> f64 {
        if x > 1.0 || x < 0.0 { (x > 1.0) as u8 as f64 } else { ibeta(x, a, b) }
    }
    pub fn pdf(x: f64, a: f64, b: f64) -> f64 {
        if !(0.0..=1.0).contains(&x) {
            return 0.0;
        }
        if a == 1.0 && b == 1.0 {
            return 1.0;
        }
        if a < 512.0 && b < 512.0 { pow(x, a - 1.0) * pow(1.0 - x, b - 1.0) / betafn(a, b) } else { exp((a - 1.0) * log(x) + (b - 1.0) * log(1.0 - x) - betaln(a, b)) }
    }
}

pub mod binomial {
    use super::*;
    fn betinc(x: f64, a: f64, b: f64) -> f64 {
        let (mut a0, mut b0, mut a1, mut b1, mut m9, mut a2) = (0.0, 1.0, 1.0, 1.0, 0.0, 0.0);
        while f64::abs((a1 - a2) / a1) > 1e-10 {
            a2 = a1;
            let c9 = -(a + m9) * (a + b + m9) * x / (a + 2.0 * m9) / (a + 2.0 * m9 + 1.0);
            a0 = a1 + c9 * a0;
            b0 = b1 + c9 * b0;
            m9 += 1.0;
            let c9 = m9 * (b - m9) * x / (a + 2.0 * m9 - 1.0) / (a + 2.0 * m9);
            a1 = a0 + c9 * a1;
            b1 = b0 + c9 * b1;
            a0 /= b1;
            b0 /= b1;
            a1 /= b1;
            b1 = 1.0;
        }
        a1 / a
    }
    pub fn cdf(x: f64, n: f64, p: f64) -> f64 {
        if x < 0.0 {
            return 0.0;
        }
        if x >= n {
            return 1.0;
        }
        if !(0.0..=1.0).contains(&p) || n <= 0.0 {
            return f64::NAN;
        }
        let x = x.floor();
        let (a, b) = (x + 1.0, n - x);
        let s = a + b;
        let bt = exp(gammaln(s) - gammaln(b) - gammaln(a) + a * log(p) + b * log(1.0 - p));
        let cdf = if p < (a + 1.0) / (s + 2.0) { bt * betinc(p, a, b) } else { 1.0 - bt * betinc(1.0 - p, b, a) };
        round((1.0 - cdf) * (1.0 / 1e-10)) / (1.0 / 1e-10)
    }
    pub fn pdf(k: f64, n: f64, p: f64) -> f64 {
        if p == 0.0 || p == 1.0 { (n * p == k) as u8 as f64 } else { combination(n, k) * pow(p, k) * pow(1.0 - p, n - k) }
    }
}

pub mod chisquare {
    use super::*;
    pub fn cdf(x: f64, dof: f64) -> f64 {
        if x < 0.0 { 0.0 } else { low_reg_gamma(dof / 2.0, x / 2.0) }
    }
    pub fn pdf(x: f64, dof: f64) -> f64 {
        if x < 0.0 {
            return 0.0;
        }
        if x == 0.0 && dof == 2.0 { 0.5 } else { exp((dof / 2.0 - 1.0) * log(x) - x / 2.0 - dof / 2.0 * log(2.0) - gammaln(dof / 2.0)) }
    }
    pub fn inv(p: f64, dof: f64) -> f64 {
        2.0 * gammapinv(p, 0.5 * dof)
    }
}

pub mod central_f {
    use super::*;
    pub fn cdf(x: f64, d1: f64, d2: f64) -> f64 {
        if x < 0.0 { 0.0 } else { ibeta(d1 * x / (d1 * x + d2), d1 / 2.0, d2 / 2.0) }
    }
    pub fn pdf(x: f64, d1: f64, d2: f64) -> f64 {
        if x < 0.0 {
            return 0.0;
        }
        if d1 <= 2.0 {
            if x == 0.0 {
                return if d1 < 2.0 { f64::INFINITY } else { 1.0 };
            }
            return 1.0 / betafn(d1 / 2.0, d2 / 2.0) * pow(d1 / d2, d1 / 2.0) * pow(x, d1 / 2.0 - 1.0) * pow(1.0 + d1 / d2 * x, -(d1 + d2) / 2.0);
        }
        let p = d1 * x / (d2 + x * d1);
        let q = d2 / (d2 + x * d1);
        d1 * q / 2.0 * binomial::pdf((d1 - 2.0) / 2.0, (d1 + d2 - 2.0) / 2.0, p)
    }
    pub fn inv(p: f64, d1: f64, d2: f64) -> f64 {
        d2 / (d1 * (1.0 / ibetainv(p, d1 / 2.0, d2 / 2.0) - 1.0))
    }
}

pub mod gamma {
    use super::*;
    pub fn cdf(x: f64, shape: f64, scale: f64) -> f64 {
        if x < 0.0 { 0.0 } else { low_reg_gamma(shape, x / scale) }
    }
    pub fn pdf(x: f64, shape: f64, scale: f64) -> f64 {
        if x < 0.0 {
            return 0.0;
        }
        if x == 0.0 && shape == 1.0 { 1.0 / scale } else { exp((shape - 1.0) * log(x) - x / scale - gammaln(shape) - shape * log(scale)) }
    }
    pub fn inv(p: f64, shape: f64, scale: f64) -> f64 {
        gammapinv(p, shape) * scale
    }
}

#[allow(clippy::excessive_precision)]
const ROOT2: f64 = 1.41421356237309505;
pub mod lognormal {
    use super::*;
    pub fn cdf(x: f64, mu: f64, sigma: f64) -> f64 {
        if x <= 0.0 { 0.0 } else { normal::cdf(log(x), mu, sigma) }
    }
    pub fn pdf(x: f64, mu: f64, sigma: f64) -> f64 {
        if x <= 0.0 { 0.0 } else { exp(-log(x) - 0.5 * log(2.0 * PI) - log(sigma) - pow(log(x) - mu, 2.0) / (2.0 * sigma * sigma)) }
    }
}

pub mod normal {
    use super::*;
    pub fn cdf(x: f64, mean: f64, std: f64) -> f64 {
        0.5 * erfc((mean - x) / (std * std::f64::consts::SQRT_2))
    }
    pub fn pdf(x: f64, mean: f64, std: f64) -> f64 {
        exp(-0.5 * log(2.0 * PI) - log(std) - pow(x - mean, 2.0) / (2.0 * std * std))
    }
    pub fn inv(p: f64, mean: f64, std: f64) -> f64 {
        -ROOT2 * std * erfcinv(2.0 * p) + mean
    }
}

pub mod studentt {
    use super::*;
    pub fn cdf(x: f64, dof: f64) -> f64 {
        let s = (x * x + dof).sqrt();
        ibeta((x + s) / (2.0 * s), dof / 2.0, dof / 2.0)
    }
    pub fn pdf(x: f64, dof: f64) -> f64 {
        let dof = if dof > 1e100 { 1e100 } else { dof };
        1.0 / (dof.sqrt() * betafn(0.5, dof / 2.0)) * pow(1.0 + x * x / dof, -((dof + 1.0) / 2.0))
    }
    pub fn inv(p: f64, dof: f64) -> f64 {
        let x = ibetainv(2.0 * js::min(p, 1.0 - p), 0.5 * dof, 0.5);
        let x = (dof * (1.0 - x) / x).sqrt();
        if p > 0.5 { x } else { -x }
    }
}

/// (1 + r)^n - 1, without losing digits when it's near 0.
pub fn growth(r: f64, n: f64) -> f64 {
    let g = pow(1.0 + r, n) - 1.0;
    if g.abs() < 0.5 && r > -1.0 { expm1(n * log1p(r)) } else { g }
}
