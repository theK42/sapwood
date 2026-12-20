//! The normal and other distributions of numbers (a part of core's formula/stats.ts).

use super::bind::Bound;
use super::functions::{Args, Cx, Funs, count, finite};
use super::parse::Code;
use super::precise::{beta, binomial, erf, erfc, gamma, gammafn, gammaln, ibeta, ibetainv, lognormal, normal, studentt};
use super::stats::{MAX_TERMS, check, flagged, ln_comb, nums, take, within};
use super::value::*;
use super::{js, math};

/// A probability strictly between 0 and 1.
fn inside(p: f64) -> bool {
    p > 0.0 && p < 1.0
}
/// The probability of at most s successes of n: an incomplete beta.
fn at_most(s: f64, n: f64, p: f64) -> f64 {
    if s >= n { 1.0 } else { ibeta(1.0 - p, n - s, s + 1.0) }
}
/// Of exactly s: in log space past 170 trials, whose factorials overflow.
fn exactly(s: f64, n: f64, p: f64) -> f64 {
    if n <= 170.0 || p == 0.0 || p == 1.0 {
        return binomial::pdf(s, n, p);
    }
    math::exp(ln_comb(n, s) + s * math::log(p) + (n - s) * math::log1p(-p))
}
/// BETA.INV and BETA.DIST's numbers: x, alpha and beta, then where the distribution starts and ends (0 and 1).
fn on_span(args: Args, cx: &Cx) -> R<[f64; 5]> {
    let xs = nums(args, cx, 3, 5)?;
    Ok([xs[0], xs[1], xs[2], xs.get(3).copied().unwrap_or(0.0), xs.get(4).copied().unwrap_or(1.0)])
}
/// CONFIDENCE's: an alpha, a deviation, and the square root of a whole sample size.
fn interval(args: Args, cx: &Cx) -> R<[f64; 3]> {
    let [alpha, sd, n] = take(args, cx)?;
    let n = n.trunc();
    check(inside(alpha) && sd > 0.0 && n >= 1.0)?;
    Ok([alpha, sd, n])
}

pub const LIST: Funs = &[
    ("NORM.DIST", |args, cx| {
        let ([x, m, sd], c) = flagged(args, cx)?;
        check(sd > 0.0)?;
        finite(if c { normal::cdf(x, m, sd) } else { normal::pdf(x, m, sd) })
    }),
    ("NORM.INV", |args, cx| {
        let [p, m, sd] = take(args, cx)?;
        check(inside(p) && sd > 0.0)?;
        finite(normal::inv(p, m, sd))
    }),
    ("NORM.S.DIST", |args, cx| {
        let ([z], c) = flagged(args, cx)?;
        finite(if c { normal::cdf(z, 0.0, 1.0) } else { normal::pdf(z, 0.0, 1.0) })
    }),
    ("NORMSDIST", |args, cx| finite(normal::cdf(take::<1>(args, cx)?[0], 0.0, 1.0))),
    ("NORM.S.INV", |args, cx| {
        let [p] = take(args, cx)?;
        check(inside(p))?;
        finite(normal::inv(p, 0.0, 1.0))
    }),
    // GAUSS(z): the probability of a normal value between the mean and z deviations from it.
    ("GAUSS", |args, cx| finite(erf(take::<1>(args, cx)?[0] / std::f64::consts::SQRT_2) / 2.0)),
    ("PHI", |args, cx| finite(normal::pdf(take::<1>(args, cx)?[0], 0.0, 1.0))),
    ("ERFC", |args, cx| finite(erfc(take::<1>(args, cx)?[0]))),
    ("STANDARDIZE", |args, cx| {
        let [x, m, sd] = take(args, cx)?;
        check(sd > 0.0)?;
        finite((x - m) / sd)
    }),
    ("LOGNORM.DIST", |args, cx| {
        let ([x, m, sd], c) = flagged(args, cx)?;
        check(x > 0.0 && sd > 0.0)?;
        finite(if c { lognormal::cdf(x, m, sd) } else { lognormal::pdf(x, m, sd) })
    }),
    ("LOGNORMDIST", |args, cx| {
        let [x, m, sd] = take(args, cx)?;
        check(x > 0.0 && sd > 0.0)?;
        finite(lognormal::cdf(x, m, sd))
    }),
    ("LOGNORM.INV", |args, cx| {
        let [p, m, sd] = take(args, cx)?;
        check(inside(p) && sd > 0.0)?;
        finite(math::exp(normal::inv(p, m, sd)))
    }),
    ("EXPON.DIST", |args, cx| {
        let ([x, l], c) = flagged(args, cx)?;
        check(x >= 0.0 && l > 0.0)?;
        finite(if c { -math::expm1(-l * x) } else { l * math::exp(-l * x) })
    }),
    ("WEIBULL.DIST", |args, cx| {
        let ([x, a, b], c) = flagged(args, cx)?;
        check(x >= 0.0 && a > 0.0 && b > 0.0)?;
        let r = js::pow(x / b, a);
        finite(if c { -math::expm1(-r) } else { a / b * js::pow(x / b, a - 1.0) * math::exp(-r) })
    }),
    ("GAMMA", |args, cx| finite(gammafn(take::<1>(args, cx)?[0]))),
    ("GAMMALN", |args, cx| {
        let [x] = take(args, cx)?;
        check(x > 0.0)?;
        finite(gammaln(x))
    }),
    ("GAMMA.DIST", |args, cx| {
        let ([x, a, b], c) = flagged(args, cx)?;
        check(x >= 0.0 && a > 0.0 && a <= MAX_TERMS && b > 0.0)?;
        if x == 0.0 && c {
            return Ok(0.0.into());
        }
        finite(if c { gamma::cdf(x, a, b) } else { gamma::pdf(x, a, b) })
    }),
    ("GAMMA.INV", |args, cx| {
        let [p, a, b] = take(args, cx)?;
        check((0.0..1.0).contains(&p) && a > 0.0 && a <= MAX_TERMS && b > 0.0)?;
        finite(gamma::inv(p, a, b))
    }),
    // BETA.DIST(x, alpha, beta, cumulative, [A], [B]): the beta distribution on [A, B] (0 to 1).
    ("BETA.DIST", |args, cx| {
        count(args, 4, 6)?;
        let numbers: Vec<&Bound> = args[..3].iter().chain(&args[4..]).copied().collect();
        let (xs, c) = (on_span(&numbers, cx), cx.bool(args[3]));
        let ([x, a, b, lo, hi], c) = (xs?, c?);
        check(!(a <= 0.0 || b <= 0.0 || x < lo || x > hi || lo >= hi))?;
        let y = (x - lo) / (hi - lo);
        finite(if c { beta::cdf(y, a, b) } else { beta::pdf(y, a, b) / (hi - lo) })
    }),
    ("BETA.INV", |args, cx| {
        let [p, a, b, lo, hi] = on_span(args, cx)?;
        check(!(p <= 0.0 || p > 1.0 || a <= 0.0 || b <= 0.0 || lo >= hi))?;
        finite(lo + ibetainv(p, a, b) * (hi - lo))
    }),
    ("BINOM.DIST", |args, cx| {
        let ([s, n, p], c) = flagged(args, cx)?;
        let (s, n) = (s.trunc(), n.trunc());
        check(s >= 0.0 && s <= n && within(p))?;
        finite(if c { at_most(s, n, p) } else { exactly(s, n, p) })
    }),
    // BINOM.INV(trials, p, alpha): the fewest successes whose cumulative probability is at least alpha.
    ("BINOM.INV", |args, cx| {
        let [n, p, alpha] = take(args, cx)?;
        let n = n.trunc();
        check(n >= 0.0 && within(p) && within(alpha))?;
        let (mut lo, mut hi) = (0.0, n);
        while lo < hi {
            let mid = f64::floor((lo + hi) / 2.0);
            if at_most(mid, n, p) >= alpha { hi = mid } else { lo = mid + 1.0 }
        }
        Ok(lo.into())
    }),
    // CONFIDENCE.NORM(alpha, deviation, size): how far either side of a mean its interval reaches.
    ("CONFIDENCE.NORM", |args, cx| {
        let [alpha, sd, n] = interval(args, cx)?;
        finite(-normal::inv(alpha / 2.0, 0.0, 1.0) * sd / n.sqrt())
    }),
    ("CONFIDENCE.T", |args, cx| {
        let [alpha, sd, n] = interval(args, cx)?;
        if n == 1.0 { fail(Code::Div0) } else { finite(-studentt::inv(alpha / 2.0, n - 1.0) * sd / n.sqrt()) }
    }),
];
