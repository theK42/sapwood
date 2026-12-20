//! Statistics on jStat's distributions (core's formula/stats.ts). Each follows Excel's documented
//! ranges, #NUM! outside them.

use super::arrays::mean;
use super::functions::{Args, Cx, Funs, all_numbers, count, finite, number_list, two};
use super::parse::Code;
use super::precise::{besseli, besselj, besselk, bessely, beta, central_f, chisquare, erf, gammaln, gammaq, ibeta, normal, studentt};
use super::samples::squares;
use super::value::*;
use super::{js, math};
use Scalar::{Bad, Num};
use std::collections::HashMap;

/// The arguments as numbers (min to max of them), or the first error.
pub fn nums(args: Args, cx: &Cx, min: usize, max: usize) -> R<Vec<f64>> {
    count(args, min, max)?;
    args.iter().map(|a| cx.number(a)).collect()
}
pub fn take<const N: usize>(args: Args, cx: &Cx) -> R<[f64; N]> {
    Ok(nums(args, cx, N, N)?.try_into().expect("as many"))
}
/// Numbers, then TRUE or FALSE (whether it's cumulative).
pub fn flagged<const N: usize>(args: Args, cx: &Cx) -> R<([f64; N], bool)> {
    count(args, N + 1, N + 1)?;
    let (xs, c) = (take(&args[..N], cx), cx.bool(args[N]));
    Ok((xs?, c?))
}

/// Degrees of freedom: whole, from 1 to 10^10, as Excel has them.
fn dof(x: f64) -> R<f64> {
    if (1.0..=1e10).contains(&x) { Ok(x.trunc()) } else { fail(Code::Num) }
}
/// The most terms a sum here takes, so no formula runs for minutes; past it, #NUM!.
pub const MAX_TERMS: f64 = 1e6;

/// Those of a chi-squared, which are summed over.
fn chi_dof(x: f64) -> R<f64> {
    if x > 2.0 * MAX_TERMS { fail(Code::Num) } else { dof(x) }
}
/// A chi-squared's and an F's right tails, without losing a small one's digits.
fn chi_tail(x: f64, df: f64) -> f64 {
    gammaq(df / 2.0, x / 2.0)
}
fn f_tail(x: f64, a: f64, b: f64) -> f64 {
    ibeta(b / (a * x + b), b / 2.0, a / 2.0)
}

pub fn check(ok: bool) -> R<()> {
    if ok { Ok(()) } else { fail(Code::Num) }
}
pub fn within(p: f64) -> bool {
    (0.0..=1.0).contains(&p)
}

fn poisson_pdf(k: f64, mean: f64) -> f64 {
    if mean == 0.0 { (k == 0.0) as u8 as f64 } else { math::exp(k * math::log(mean) - mean - gammaln(k + 1.0)) }
}
fn poisson_cdf(k: f64, mean: f64) -> f64 {
    let (mut sum, mut i) = (0.0, 0.0);
    while i <= k {
        let p = poisson_pdf(i, mean);
        sum += p;
        if i > mean && p < 1e-17 * sum {
            break; // the rest adds nothing a double can hold
        }
        i += 1.0;
    }
    js::min(1.0, sum)
}

/// Percentile k of sorted numbers, interpolating at rank h from 0.
pub fn at(xs: &[f64], h: f64) -> f64 {
    let lo = h.floor() as usize;
    if lo + 1 < xs.len() { xs[lo] + (h - lo as f64) * (xs[lo + 1] - xs[lo]) } else { xs[lo] }
}
/// A list's numbers, sorted, and the second argument: both read before either's error is given.
pub fn sorted_and(args: Args, cx: &Cx) -> R<(Vec<f64>, f64)> {
    count(args, 2, 2)?;
    let (xs, k) = (number_list(args[0], &cx.eval(args[0])), cx.number(args[1]));
    let (mut xs, k) = (xs?, k?);
    xs.sort_by(f64::total_cmp);
    Ok((xs, k))
}
fn percentile(args: Args, cx: &Cx, inclusive: bool, quarters: bool) -> R<Value> {
    let (xs, k) = sorted_and(args, cx)?;
    let k = if quarters { k.trunc() / 4.0 } else { k };
    let n = xs.len() as f64;
    check(n > 0.0)?;
    if inclusive {
        check(within(k))?;
        return Ok(at(&xs, (n - 1.0) * k).into());
    }
    let h = (n + 1.0) * k - 1.0;
    check(k > 0.0 && k < 1.0 && h >= 0.0 && h <= n - 1.0)?;
    Ok(at(&xs, h).into())
}

/// The numbers that come most often, in order of first appearance; none if nothing comes twice.
pub fn modes(xs: &[f64]) -> Vec<f64> {
    let key = |x: f64| (x + 0.0).to_bits();
    let mut counts: HashMap<u64, usize> = HashMap::new();
    xs.iter().for_each(|x| *counts.entry(key(*x)).or_default() += 1);
    let most = counts.values().copied().max().unwrap_or(0).max(2);
    // Each taken out as it's met, so it comes once.
    xs.iter().copied().filter(|x| counts.get(&key(*x)) == Some(&most) && counts.remove(&key(*x)).is_some()).collect()
}
/// The most frequent number; of several as frequent, the first. #N/A when none repeats.
pub fn mode(args: Args, cx: &Cx) -> R<Value> {
    modes(&all_numbers(args, cx)?).first().map(|x| (*x).into()).ok_or(Code::Na.into())
}

/// Negative binomial: k failures before the r-th success, in log space so large counts don't overflow.
fn negbinom(k: f64, r: f64, p: f64) -> f64 {
    math::exp(gammaln(k + r) - gammaln(k + 1.0) - gammaln(r) + r * math::log(p) + k * math::log1p(-p))
}
/// ln C(n, k), so large counts don't overflow.
pub fn ln_comb(n: f64, k: f64) -> f64 {
    gammaln(n + 1.0) - gammaln(k + 1.0) - gammaln(n - k + 1.0)
}

/// A sum over whole numbers.
fn sum(from: f64, to: f64, f: impl Fn(f64) -> f64) -> f64 {
    let (mut s, mut i) = (0.0, from);
    while i <= to {
        s += f(i);
        i += 1.0;
    }
    s
}

/// The sample variance.
pub fn variance(xs: &[f64]) -> f64 {
    squares(xs) / (xs.len() as f64 - 1.0)
}

/// `s` successes in a sample of `n`, from `total` with `k` successes.
fn hypgeom(xs: [f64; 4], cumulative: bool) -> R<Value> {
    let [s, n, k, total] = xs.map(f64::trunc);
    let first = js::max(0.0, n - total + k);
    check(!(s < 0.0 || s > js::min(n, k) || s < first || n <= 0.0 || n > total || k <= 0.0 || k > total))?;
    let p = |i: f64| math::exp(ln_comb(k, i) + ln_comb(total - k, n - i) - ln_comb(total, n));
    if !cumulative {
        return finite(p(s));
    }
    check(s - first <= MAX_TERMS)?;
    finite(js::min(1.0, sum(first, s, p)))
}

/// CHISQ.TEST(observed, expected): the probability of a chi-squared as large, with (rows - 1) *
/// (columns - 1) degrees of freedom, or n - 1 for a single row or column.
fn chisq_test(args: Args, cx: &Cx) -> R<Value> {
    count(args, 2, 2)?;
    let (a, b) = (cx.table(args[0]), cx.table(args[1]));
    if !a.same_shape(&b) {
        return fail(Code::Na);
    }
    let mut chi = 0.0;
    for p in a.cells.iter().zip(&b.cells) {
        let (x, y) = match p {
            (Bad(e), _) | (_, Bad(e)) => return Err(e.clone()),
            (Num(x), Num(y)) => (x, y),
            _ => continue,
        };
        if *y == 0.0 {
            return fail(Code::Div0);
        }
        check(*x >= 0.0 && *y >= 0.0)?; // counts and expected counts aren't negative
        chi += (x - y) * (x - y) / y;
    }
    let (r, c) = (a.h, a.w);
    let df = if r > 1 && c > 1 { (r - 1) * (c - 1) } else { (r * c).saturating_sub(1) };
    if df < 1 {
        return fail(Code::Na);
    }
    finite(chi_tail(chi, df as f64))
}

/// F.TEST(a, b): the two-tailed probability that a's and b's variances aren't different.
fn f_test(args: Args, cx: &Cx) -> R<Value> {
    count(args, 2, 2)?;
    let (a, b) = (number_list(args[0], &cx.eval(args[0])), number_list(args[1], &cx.eval(args[1])));
    let (a, b) = (a?, b?);
    if a.len() < 2 || b.len() < 2 {
        return fail(Code::Div0);
    }
    let (va, vb) = (variance(&a), variance(&b));
    if va == 0.0 || vb == 0.0 {
        return fail(Code::Div0);
    }
    let (d1, d2) = (a.len() as f64 - 1.0, b.len() as f64 - 1.0);
    finite(2.0 * js::min(central_f::cdf(va / vb, d1, d2), f_tail(va / vb, d1, d2)))
}

/// Z.TEST(data, x, [sigma]): the one-tailed probability of a mean as large as data's, if it were x.
fn z_test(args: Args, cx: &Cx) -> R<Value> {
    count(args, 2, 3)?;
    let (xs, x) = (number_list(args[0], &cx.eval(args[0])), cx.number(args[1]));
    let (xs, x) = (xs?, x?);
    let n = xs.len() as f64;
    if xs.is_empty() {
        return fail(Code::Na);
    }
    let sigma = match args.get(2) {
        Some(a) => cx.number(a)?,
        None if xs.len() < 2 => return fail(Code::Div0),
        None => variance(&xs).sqrt(),
    };
    if sigma == 0.0 {
        return fail(Code::Div0); // a negative one, Excel takes as it is
    }
    finite(normal::cdf((x - mean(&xs)) / (sigma / n.sqrt()), 0.0, 1.0))
}

/// The Bessel functions: the order truncated, and not negative; Y and K only for x > 0.
fn bessel(args: Args, cx: &Cx, f: fn(f64, f64) -> f64, positive: bool) -> R<Value> {
    let [x, n] = take(args, cx)?;
    let n = n.trunc();
    check((0.0..=MAX_TERMS).contains(&n) && x.abs() <= 1e8 && (!positive || x > 0.0))?;
    finite(f(x, n))
}

fn t_rt(args: Args, cx: &Cx) -> R<Value> {
    let [x, d] = take(args, cx)?;
    finite(studentt::cdf(-x, dof(d)?)) // the right tail, without losing digits for large x
}
fn t_inv_2t(args: Args, cx: &Cx) -> R<Value> {
    let [p, d] = take(args, cx)?;
    let df = dof(d)?;
    check(p > 0.0 && p <= 1.0)?;
    finite(studentt::inv(p / 2.0, df).abs())
}
fn chisq_rt(args: Args, cx: &Cx) -> R<Value> {
    let [x, d] = take(args, cx)?;
    let df = chi_dof(d)?;
    check(x >= 0.0)?;
    finite(chi_tail(x, df))
}
fn chisq_inv_rt(args: Args, cx: &Cx) -> R<Value> {
    let [p, d] = take(args, cx)?;
    let df = chi_dof(d)?;
    check(p > 0.0 && p <= 1.0)?;
    finite(chisquare::inv(1.0 - p, df))
}
fn f_rt(args: Args, cx: &Cx) -> R<Value> {
    let [x, a, b] = take(args, cx)?;
    let (a, b) = (dof(a)?, dof(b)?);
    check(x >= 0.0)?;
    finite(f_tail(x, a, b))
}
fn f_inv(args: Args, cx: &Cx, right: bool) -> R<Value> {
    let [p, a, b] = take(args, cx)?;
    let (a, b) = (dof(a)?, dof(b)?);
    check(within(p))?;
    finite(central_f::inv(if right { 1.0 - p } else { p }, a, b))
}
fn poisson(args: Args, cx: &Cx) -> R<Value> {
    let ([k, mean], c) = flagged(args, cx)?;
    let k = k.trunc();
    check(k >= 0.0 && mean >= 0.0 && !(c && js::min(k, mean) > MAX_TERMS))?;
    finite(if c { poisson_cdf(k, mean) } else { poisson_pdf(k, mean) })
}

pub const LIST: Funs = &[
    ("T.DIST", |args, cx| {
        let ([x, d], c) = flagged(args, cx)?;
        let df = dof(d)?;
        finite(if c { studentt::cdf(x, df) } else { studentt::pdf(x, df) })
    }),
    ("T.DIST.RT", t_rt),
    ("T.DIST.2T", |args, cx| {
        let [x, d] = take(args, cx)?;
        let df = dof(d)?;
        check(x >= 0.0)?;
        finite(2.0 * studentt::cdf(-x, df))
    }),
    ("TDIST", |args, cx| {
        let [x, d, tails] = take(args, cx)?;
        let (df, k) = (dof(d)?, tails.trunc());
        check(x >= 0.0 && (k == 1.0 || k == 2.0))?;
        finite(k * studentt::cdf(-x, df))
    }),
    ("T.INV", |args, cx| {
        let [p, d] = take(args, cx)?;
        let df = dof(d)?;
        check(p > 0.0 && p < 1.0)?;
        finite(studentt::inv(p, df))
    }),
    ("T.INV.2T", t_inv_2t),
    ("CHISQ.DIST", |args, cx| {
        let ([x, d], c) = flagged(args, cx)?;
        let df = chi_dof(d)?;
        check(x >= 0.0)?;
        finite(if c { chisquare::cdf(x, df) } else { chisquare::pdf(x, df) })
    }),
    ("CHISQ.DIST.RT", chisq_rt),
    ("CHISQ.INV", |args, cx| {
        let [p, d] = take(args, cx)?;
        let df = chi_dof(d)?;
        check((0.0..1.0).contains(&p))?;
        finite(chisquare::inv(p, df))
    }),
    ("CHISQ.INV.RT", chisq_inv_rt),
    ("F.DIST", |args, cx| {
        let ([x, a, b], c) = flagged(args, cx)?;
        let (a, b) = (dof(a)?, dof(b)?);
        check(x >= 0.0)?;
        finite(if c { central_f::cdf(x, a, b) } else { central_f::pdf(x, a, b) })
    }),
    ("F.DIST.RT", f_rt),
    ("F.INV", |a, cx| f_inv(a, cx, false)),
    ("F.INV.RT", |a, cx| f_inv(a, cx, true)),
    ("POISSON.DIST", poisson),
    ("PERCENTILE.INC", |a, cx| percentile(a, cx, true, false)),
    ("PERCENTILE.EXC", |a, cx| percentile(a, cx, false, false)),
    ("QUARTILE.INC", |a, cx| percentile(a, cx, true, true)),
    ("QUARTILE.EXC", |a, cx| percentile(a, cx, false, true)),
    // TRIMMEAN(list, fraction): the mean without the lowest and highest fraction/2 of the points.
    ("TRIMMEAN", |args, cx| {
        let (xs, p) = sorted_and(args, cx)?;
        check((0.0..1.0).contains(&p) && !xs.is_empty())?;
        let cut = (xs.len() as f64 * p / 2.0).floor() as usize;
        let kept = &xs[cut..xs.len() - cut];
        Ok((kept.iter().fold(0.0, |s, x| s + x) / kept.len() as f64).into())
    }),
    // ERF(lower, [upper]): the error function, or its integral between two limits.
    ("ERF", |args, cx| {
        let xs = nums(args, cx, 1, 2)?;
        finite(if xs.len() > 1 { erf(xs[1]) - erf(xs[0]) } else { erf(xs[0]) })
    }),
    ("ERF.PRECISE", |args, cx| finite(erf(take::<1>(args, cx)?[0]))),
    ("NEGBINOM.DIST", |args, cx| {
        let ([k, r, p], c) = flagged(args, cx)?;
        let (k, r) = (k.trunc(), r.trunc());
        check(k >= 0.0 && r >= 1.0 && within(p) && !(c && k > MAX_TERMS))?;
        finite(if c { js::min(1.0, sum(0.0, k, |i| negbinom(i, r, p))) } else { negbinom(k, r, p) })
    }),
    ("NEGBINOMDIST", |args, cx| {
        let [k, r, p] = take(args, cx)?;
        let (k, r) = (k.trunc(), r.trunc());
        check(k >= 0.0 && r >= 1.0 && within(p))?;
        finite(negbinom(k, r, p))
    }),
    // COMBINA(n, k): combinations with repetition, C(n + k - 1, k).
    ("COMBINA", |args, cx| {
        let (n, k) = match two(args, cx) {
            Ok((n, k)) => (n.trunc(), k.trunc()),
            Err(e) => return Err(e),
        };
        check(n >= 0.0 && k >= 0.0 && (n > 0.0 || k == 0.0))?;
        if k == 0.0 { Ok(1.0.into()) } else { finite(js::round(math::exp(ln_comb(n + k - 1.0, k)))) }
    }),
    // MULTINOMIAL(a, b, ...): (a + b + ...)! / (a! b! ...).
    ("MULTINOMIAL", |args, cx| {
        let ns: Vec<f64> = all_numbers(args, cx)?.into_iter().map(f64::trunc).collect();
        check(ns.iter().all(|n| *n >= 0.0))?;
        let (mut r, mut total) = (0.0, 0.0);
        for n in ns {
            total += n;
            r += ln_comb(total, n);
        }
        let v = math::exp(r);
        finite(if v < 9007199254740992.0 { js::round(v) } else { v })
    }),
    // SERIESSUM(x, n, m, coefficients): a1 x^n + a2 x^(n+m) + ...
    ("SERIESSUM", |args, cx| {
        count(args, 4, 4)?;
        let [x, n, m] = take(&args[..3], cx)?;
        let mut s = 0.0;
        for (i, c) in cx.table(args[3]).cells.iter().enumerate() {
            s += c.to_number()? * js::pow(x, n + i as f64 * m);
        }
        finite(s)
    }),
    // BINOM.DIST.RANGE(trials, p, s, [s2]): the probability of s to s2 successes.
    ("BINOM.DIST.RANGE", |args, cx| {
        let xs = nums(args, cx, 3, 4)?;
        let (n, p, s) = (xs[0].trunc(), xs[1], xs[2].trunc());
        let s2 = xs.get(3).map_or(s, |s| s.trunc());
        check(n >= 0.0 && within(p) && s >= 0.0 && s <= n && s2 >= s && s2 <= n && s2 - s <= MAX_TERMS)?;
        finite(sum(s, s2, |k| {
            let lp = (if k == 0.0 { 0.0 } else { k * math::log(p) }) + (if n - k == 0.0 { 0.0 } else { (n - k) * math::log1p(-p) });
            math::exp(ln_comb(n, k) + lp)
        }))
    }),
    // BETADIST(x, alpha, beta, [A], [B]): the cumulative beta distribution, on [A, B].
    ("BETADIST", |args, cx| {
        let xs = nums(args, cx, 3, 5)?;
        let (x, a, b) = (xs[0], xs[1], xs[2]);
        let (lo, hi) = (xs.get(3).copied().unwrap_or(0.0), xs.get(4).copied().unwrap_or(1.0));
        check(!(a <= 0.0 || b <= 0.0 || x < lo || x > hi || lo == hi))?;
        finite(beta::cdf((x - lo) / (hi - lo), a, b))
    }),
    // HYPGEOM.DIST(s, n, K, N, cumulative): s successes in a sample of n, from N with K successes.
    ("HYPGEOM.DIST", |args, cx| flagged(args, cx).and_then(|(xs, c)| hypgeom(xs, c))),
    ("HYPGEOMDIST", |args, cx| hypgeom(take(args, cx)?, false)),
    ("F.TEST", f_test),
    ("Z.TEST", z_test),
    ("CHISQ.TEST", chisq_test),
    ("BESSELJ", |a, cx| bessel(a, cx, besselj, false)),
    ("BESSELI", |a, cx| bessel(a, cx, besseli, false)),
    ("BESSELY", |a, cx| bessel(a, cx, bessely, true)),
    ("BESSELK", |a, cx| bessel(a, cx, besselk, true)),
];

/// Excel's older names, and the functions they are.
#[rustfmt::skip]
pub const OLD_NAMES: &[(&str, &str)] = &[
    ("TINV", "T.INV.2T"), ("CHIDIST", "CHISQ.DIST.RT"), ("CHIINV", "CHISQ.INV.RT"), ("FDIST", "F.DIST.RT"), ("FINV", "F.INV.RT"), ("POISSON", "POISSON.DIST"),
    ("PERCENTILE", "PERCENTILE.INC"), ("QUARTILE", "QUARTILE.INC"), ("MODE", "MODE.SNGL"), ("FTEST", "F.TEST"), ("ZTEST", "Z.TEST"), ("CHITEST", "CHISQ.TEST"),
    ("NORMDIST", "NORM.DIST"), ("NORMINV", "NORM.INV"), ("NORMSINV", "NORM.S.INV"), ("ERFC.PRECISE", "ERFC"), ("LOGINV", "LOGNORM.INV"), ("EXPONDIST", "EXPON.DIST"),
    ("WEIBULL", "WEIBULL.DIST"), ("GAMMALN.PRECISE", "GAMMALN"), ("GAMMADIST", "GAMMA.DIST"), ("GAMMAINV", "GAMMA.INV"), ("BETAINV", "BETA.INV"), ("BINOMDIST", "BINOM.DIST"),
    ("CRITBINOM", "BINOM.INV"), ("CONFIDENCE", "CONFIDENCE.NORM"), ("VAR", "VAR.S"), ("VARP", "VAR.P"), ("STDEV", "STDEV.S"), ("STDEVP", "STDEV.P"), ("RANK", "RANK.EQ"),
    ("PERCENTRANK", "PERCENTRANK.INC"), ("PEARSON", "CORREL"), ("COVAR", "COVARIANCE.P"), ("FORECAST.LINEAR", "FORECAST"), ("TTEST", "T.TEST"),
];
