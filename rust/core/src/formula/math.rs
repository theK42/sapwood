//! JavaScript's `Math` functions, to the last digit as V8 gives them: it has the original fdlibm's
//! (ported here where the libm crate, which has FreeBSD's, differs). `pow` there is the platform's
//! C library's, which nearly always rounds correctly, as this one does.

// The constants and tests are as fdlibm writes them.
#![allow(clippy::excessive_precision, clippy::approx_constant, clippy::manual_range_contains)]

pub use libm::{acos, asin, atan, atan2, expm1, log2, tan};
use std::f64::consts::LN_2;

fn hi(x: f64) -> i32 {
    (x.to_bits() >> 32) as i32
}
fn with_hi(x: f64, h: i32) -> f64 {
    f64::from_bits((h as u32 as u64) << 32 | x.to_bits() & 0xffff_ffff)
}
const LN2_HI: f64 = 6.93147180369123816490e-01;
const LN2_LO: f64 = 1.90821492927058770002e-10;
const L: [f64; 7] = [
    6.666666666666735130e-01,
    3.999999999940941908e-01,
    2.857142874366239149e-01,
    2.222219843214978396e-01,
    1.818357216161805012e-01,
    1.531383769920937332e-01,
    1.479819860511658591e-01,
];

pub fn exp(x: f64) -> f64 {
    if x == 1.0 { std::f64::consts::E } else { libm::exp(x) } // V8 has this one right
}

pub fn log(x: f64) -> f64 {
    if x.is_nan() || x < 0.0 {
        return f64::NAN;
    }
    if x == 0.0 || x.is_infinite() {
        return if x == 0.0 { f64::NEG_INFINITY } else { x };
    }
    let (mut x, mut k) = (x, 0);
    if hi(x) < 0x0010_0000 {
        k -= 54;
        x *= 18014398509481984.0;
    }
    let mut hx = hi(x);
    k += (hx >> 20) - 1023;
    hx &= 0x000f_ffff;
    let i = (hx + 0x95f64) & 0x0010_0000;
    x = with_hi(x, hx | (i ^ 0x3ff0_0000));
    k += i >> 20;
    let f = x - 1.0;
    let dk = k as f64;
    if (0x000f_ffff & (2 + hx)) < 3 {
        if f == 0.0 {
            return if k == 0 { 0.0 } else { dk * LN2_HI + dk * LN2_LO };
        }
        let r = f * f * (0.5 - 0.33333333333333333 * f);
        return if k == 0 { f - r } else { dk * LN2_HI - ((r - dk * LN2_LO) - f) };
    }
    let s = f / (2.0 + f);
    let z = s * s;
    let w = z * z;
    let t1 = w * (L[1] + w * (L[3] + w * L[5]));
    let t2 = z * (L[0] + w * (L[2] + w * (L[4] + w * L[6])));
    let r = t2 + t1;
    if (hx - 0x6147a) | (0x6b851 - hx) > 0 {
        let hfsq = 0.5 * f * f;
        if k == 0 { f - (hfsq - s * (hfsq + r)) } else { dk * LN2_HI - ((hfsq - (s * (hfsq + r) + dk * LN2_LO)) - f) }
    } else if k == 0 {
        f - s * (f - r)
    } else {
        dk * LN2_HI - ((s * (f - r) - dk * LN2_LO) - f)
    }
}

pub fn log1p(x: f64) -> f64 {
    if x.is_nan() || x < -1.0 {
        return f64::NAN;
    }
    if x == -1.0 || x.is_infinite() {
        return if x == -1.0 { f64::NEG_INFINITY } else { x };
    }
    let hx = hi(x);
    let (mut k, mut f, mut hu, mut c) = (1, 0.0, 1, 0.0);
    if hx < 0x3fda_827a {
        let ax = hx & 0x7fff_ffff;
        if ax < 0x3e20_0000 {
            return if ax < 0x3c90_0000 { x } else { x - x * x * 0.5 };
        }
        if hx > 0 || hx <= 0xbfd2_bec3u32 as i32 {
            (k, f) = (0, x);
        }
    }
    if k != 0 {
        let mut u = if hx < 0x4340_0000 { 1.0 + x } else { x };
        hu = hi(u);
        k = (hu >> 20) - 1023;
        if hx < 0x4340_0000 {
            c = if k > 0 { 1.0 - (u - x) } else { x - (u - 1.0) } / u;
        }
        hu &= 0x000f_ffff;
        if hu < 0x6a09e {
            u = with_hi(u, hu | 0x3ff0_0000);
        } else {
            k += 1;
            u = with_hi(u, hu | 0x3fe0_0000);
            hu = (0x0010_0000 - hu) >> 2;
        }
        f = u - 1.0;
    }
    let dk = k as f64;
    let hfsq = 0.5 * f * f;
    if hu == 0 {
        if f == 0.0 {
            return if k == 0 { 0.0 } else { dk * LN2_HI + (c + dk * LN2_LO) };
        }
        let r = hfsq * (1.0 - 0.66666666666666666 * f);
        return if k == 0 { f - r } else { dk * LN2_HI - ((r - (dk * LN2_LO + c)) - f) };
    }
    let s = f / (2.0 + f);
    let z = s * s;
    let r = z * (L[0] + z * (L[1] + z * (L[2] + z * (L[3] + z * (L[4] + z * (L[5] + z * L[6]))))));
    if k == 0 { f - (hfsq - s * (hfsq + r)) } else { dk * LN2_HI - ((hfsq - (s * (hfsq + r) + (dk * LN2_LO + c))) - f) }
}

pub fn log10(x: f64) -> f64 {
    if x.is_nan() || x < 0.0 {
        return f64::NAN;
    }
    if x == 0.0 || x.is_infinite() {
        return if x == 0.0 { f64::NEG_INFINITY } else { x };
    }
    let (mut x, mut k) = (x, 0);
    if hi(x) < 0x0010_0000 {
        k -= 54;
        x *= 18014398509481984.0;
    }
    let hx = hi(x);
    k += (hx >> 20) - 1023;
    let i = (k < 0) as i32;
    x = with_hi(x, (hx & 0x000f_ffff) | ((0x3ff - i) << 20));
    let y = (k + i) as f64;
    y * 3.69423907715893078616e-13 + 4.34294481903251816668e-01 * log(x) + y * 3.01029995663611771306e-01
}

const BIG: f64 = 709.7822265625;
const BIGGEST: f64 = 710.4758600739439;
pub fn sinh(x: f64) -> f64 {
    let (a, h) = (x.abs(), if x < 0.0 { -0.5 } else { 0.5 });
    if a < 22.0 {
        if a < 3.725290298461914e-9 {
            return x;
        }
        let t = expm1(a);
        return if a < 1.0 { h * (2.0 * t - t * t / (t + 1.0)) } else { h * (t + t / (t + 1.0)) };
    }
    if a < BIG {
        return h * exp(a);
    }
    if a <= BIGGEST {
        let w = exp(0.5 * a);
        return h * w * w;
    }
    x * f64::INFINITY
}
pub fn cosh(x: f64) -> f64 {
    let (a, ix) = (x.abs(), hi(x) & 0x7fff_ffff);
    if ix < 0x3fd6_2e43 {
        let t = expm1(a);
        let w = 1.0 + t;
        return if ix < 0x3c80_0000 { w } else { 1.0 + t * t / (w + w) };
    }
    if ix < 0x4036_0000 {
        let t = exp(a);
        return 0.5 * t + 0.5 / t;
    }
    if a < BIG {
        return 0.5 * exp(a);
    }
    if a <= BIGGEST {
        let w = exp(0.5 * a);
        return 0.5 * w * w;
    }
    if x.is_nan() { x } else { f64::INFINITY }
}
pub fn tanh(x: f64) -> f64 {
    let a = x.abs();
    let z = if a < 22.0 {
        if a < 3.725290298461914e-9 {
            return x;
        }
        if a >= 1.0 {
            1.0 - 2.0 / (expm1(2.0 * a) + 2.0)
        } else {
            let t = expm1(-2.0 * a);
            -t / (t + 2.0)
        }
    } else if x.is_nan() {
        return x;
    } else {
        1.0
    };
    if x < 0.0 { -z } else { z }
}
pub fn asinh(x: f64) -> f64 {
    let (a, ix) = (x.abs(), hi(x) & 0x7fff_ffff);
    if ix >= 0x7ff0_0000 || ix < 0x3e30_0000 {
        return x;
    }
    let w = if ix > 0x41b0_0000 {
        log(a) + LN_2
    } else if ix > 0x4000_0000 {
        log(2.0 * a + 1.0 / ((x * x + 1.0).sqrt() + a))
    } else {
        let t = x * x;
        log1p(a + t / (1.0 + (1.0 + t).sqrt()))
    };
    w.copysign(x)
}
pub fn acosh(x: f64) -> f64 {
    if x.is_nan() || x < 1.0 {
        return f64::NAN;
    }
    if hi(x) >= 0x41b0_0000 {
        return log(x) + LN_2;
    }
    if x > 2.0 {
        return log(2.0 * x - 1.0 / (x + (x * x - 1.0).sqrt()));
    }
    let t = x - 1.0;
    log1p(t + (2.0 * t + t * t).sqrt())
}
pub fn atanh(x: f64) -> f64 {
    let a = x.abs();
    if a.is_nan() || a > 1.0 {
        return f64::NAN;
    }
    if a == 1.0 {
        return f64::INFINITY.copysign(x);
    }
    if hi(a) < 0x3e30_0000 {
        return x;
    }
    let t = if hi(a) < 0x3fe0_0000 {
        let t = a + a;
        0.5 * log1p(t + t * a / (1.0 - a))
    } else {
        0.5 * log1p((a + a) / (1.0 - a))
    };
    t.copysign(x)
}
pub fn hypot(a: f64, b: f64) -> f64 {
    let (a, b) = (a.abs(), b.abs());
    if a.is_infinite() || b.is_infinite() {
        return f64::INFINITY;
    }
    if a.is_nan() || b.is_nan() {
        return f64::NAN;
    }
    let max = a.max(b);
    if max == 0.0 {
        return 0.0;
    }
    let (mut sum, mut lost) = (0.0, 0.0);
    for n in [a / max, b / max] {
        let add = n * n - lost;
        let next = sum + add;
        lost = (next - sum) - add;
        sum = next;
    }
    f64::sqrt(sum) * max
}

// ------------------------------------------------------------ in twice a double's precision

/// A number as the sum of two, the second far smaller.
type D = (f64, f64);
fn quick(a: f64, b: f64) -> D {
    let s = a + b;
    (s, b - (s - a))
}
fn two_sum(a: f64, b: f64) -> D {
    let s = a + b;
    let t = s - a;
    (s, (a - (s - t)) + (b - t))
}
fn two_mul(a: f64, b: f64) -> D {
    let split = |x: f64| {
        let t = 134217729.0 * x;
        let h = t - (t - x);
        (h, x - h)
    };
    let (p, (ah, al), (bh, bl)) = (a * b, split(a), split(b));
    (p, ((ah * bh - p) + ah * bl + al * bh) + al * bl)
}
fn add(a: D, b: D) -> D {
    let (s, t) = (two_sum(a.0, b.0), two_sum(a.1, b.1));
    let u = quick(s.0, s.1 + t.0);
    quick(u.0, u.1 + t.1)
}
fn mul(a: D, b: D) -> D {
    let p = two_mul(a.0, b.0);
    quick(p.0, p.1 + (a.0 * b.1 + a.1 * b.0))
}
fn neg(a: D) -> D {
    (-a.0, -a.1)
}
fn div(a: D, b: D) -> D {
    let q = a.0 / b.0;
    let r = add(a, neg(mul(b, (q, 0.0))));
    let q2 = r.0 / b.0;
    let r = add(r, neg(mul(b, (q2, 0.0))));
    add(quick(q, q2), (r.0 / b.0, 0.0))
}
const LN2: D = (0.6931471805599453, 2.3190468138462996e-17);

/// `x ** y` as C has it, rounded right but for a hair.
pub fn pow(x: f64, y: f64) -> f64 {
    let near = libm::pow(x, y); // right for every special case, and nearly so for the rest
    if !(1e-280..1e280).contains(&near.abs()) || !(1e-280..1e280).contains(&x.abs()) || x.abs() == 1.0 || y == 1.0 || y.abs() < 1e-17 {
        return near;
    }
    let a = x.abs();
    if y.fract() == 0.0 && y.abs() <= 64.0 {
        let (mut n, mut b, mut r) = (y.abs() as u32, (a, 0.0), (1.0, 0.0));
        while n > 0 {
            if n & 1 == 1 {
                r = mul(r, b);
            }
            n >>= 1;
            if n > 0 {
                b = mul(b, b);
            }
        }
        if y < 0.0 {
            r = div((1.0, 0.0), r);
        }
        return (r.0 + r.1).copysign(near);
    }
    // ln a = k ln 2 + 2 atanh((m - 1) / (m + 1)), m from √½ to √2
    let (mut m, mut k) = libm::frexp(a);
    if m < std::f64::consts::FRAC_1_SQRT_2 {
        (m, k) = (m * 2.0, k - 1);
    }
    let f = div(two_sum(m, -1.0), two_sum(m, 1.0));
    let z = mul(f, f);
    let mut s = (0.0, 0.0);
    for i in (1..=17).rev() {
        s = mul(z, add(s, div((1.0, 0.0), ((2 * i + 1) as f64, 0.0))));
    }
    let ln = add(mul(LN2, (k as f64, 0.0)), mul((2.0 * f.0, 2.0 * f.1), add((1.0, 0.0), s)));
    // e^t = 2^n (e^(r/256))^256
    let t = mul(ln, (y, 0.0));
    let n = (t.0 / LN2.0).round();
    let r = add(t, neg(mul(LN2, (n, 0.0))));
    let r = (r.0 / 256.0, r.1 / 256.0);
    let mut e = (0.0, 0.0);
    for i in (1..=8).rev() {
        e = mul(r, div(add((1.0, 0.0), e), (i as f64, 0.0)));
    }
    // (1 + e)² - 1 = 2e + e²
    for _ in 0..8 {
        e = add((2.0 * e.0, 2.0 * e.1), mul(e, e));
    }
    let v = add((1.0, 0.0), e);
    libm::scalbn(v.0 + v.1, n as i32).copysign(near)
}

// ------------------------------------------------------------ sines

const P1: [f64; 3] = [1.57079632673412561417e+00, 6.07710050630396597660e-11, 2.02226624871116645580e-21];
const P1T: [f64; 3] = [6.07710050650619224932e-11, 2.02226624879595063154e-21, 8.47842766036889956997e-32];
/// An angle less whole quarter turns, and how many. Angles past 2^19 of them are libm's to do.
fn quarter(x: f64) -> (D, i32) {
    let ix = hi(x) & 0x7fff_ffff;
    let a = x.abs();
    let sign = |y: D, n: i32| if x < 0.0 { (neg(y), -n) } else { (y, n) };
    if ix <= 0x3fe9_21fb {
        return ((x, 0.0), 0);
    }
    if ix < 0x4002_d97c {
        let z = a - P1[0];
        let (z, t) = if ix != 0x3ff9_21fb { (z, P1T[0]) } else { (z - P1[1], P1T[1]) };
        let y = z - t;
        return sign((y, (z - y) - t), 1);
    }
    let n = (a * 6.36619772367581382433e-01 + 0.5).trunc();
    let (mut r, mut w) = (a - n * P1[0], n * P1T[0]);
    let mut y = r - w;
    if n >= 32.0 || ix == hi(n * std::f64::consts::FRAC_PI_2) {
        for (k, lost) in [(1, 16), (2, 49)] {
            if (ix >> 20) - ((hi(y) >> 20) & 0x7ff) <= lost {
                break;
            }
            let t = r;
            w = n * P1[k];
            r = t - w;
            w = n * P1T[k] - ((t - r) - w);
            y = r - w;
        }
    }
    sign((y, (r - y) - w), n as i32)
}
fn sine((x, y): D) -> f64 {
    if x.abs() < 7.450580596923828e-9 {
        return x;
    }
    let z = x * x;
    let v = z * x;
    let r = 8.33333333332248946124e-03 + z * (-1.98412698298579493134e-04 + z * (2.75573137070700676789e-06 + z * (-2.50507602534068634195e-08 + z * 1.58969099521155010221e-10)));
    if y == 0.0 { x + v * (-1.66666666666666324348e-01 + z * r) } else { x - ((z * (0.5 * y - v * r) - y) - v * -1.66666666666666324348e-01) }
}
fn cosine((x, y): D) -> f64 {
    let ix = hi(x) & 0x7fff_ffff;
    if ix < 0x3e40_0000 {
        return 1.0;
    }
    let z = x * x;
    let r = z * (4.16666666666666019037e-02 + z * (-1.38888888888741095749e-03 + z * (2.48015872894767294178e-05 + z * (-2.75573143513906633035e-07 + z * (2.08757232129817482790e-09 + z * -1.13596475577881948265e-11)))));
    if ix < 0x3fd3_3333 {
        return 1.0 - (0.5 * z - (z * r - x * y));
    }
    let q = if ix > 0x3fe9_0000 { 0.28125 } else { with_hi(0.0, ix - 0x0020_0000) };
    (1.0 - q) - ((0.5 * z - q) - (z * r - x * y))
}
const FAR: f64 = 823549.0;
pub fn sin(x: f64) -> f64 {
    if x.is_nan() || x.abs() > FAR {
        return libm::sin(x);
    }
    let (r, n) = quarter(x);
    let v = if n & 1 == 0 { sine(r) } else { cosine(r) };
    if n & 2 == 0 { v } else { -v }
}
pub fn cos(x: f64) -> f64 {
    if x.is_nan() || x.abs() > FAR {
        return libm::cos(x);
    }
    let (r, n) = quarter(x);
    let v = if n & 1 == 0 { cosine(r) } else { sine(r) };
    if (n + 1) & 2 == 0 { v } else { -v }
}
