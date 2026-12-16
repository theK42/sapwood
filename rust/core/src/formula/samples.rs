//! Statistics of samples: one list, two in pairs, ranks, and lines through points (the last part
//! of core's formula/stats.ts).

use super::arrays::mean;
use super::functions::{Args, Cx, Funs, all_numbers, count, finite, is_ref, number_list, numeric, optional};
use super::parse::Code;
use super::precise::studentt;
use super::stats::{at, check, mode, modes, sorted_and, variance, within};
use super::value::*;
use super::{js, math};
use Scalar::{Bad, Blank, Bool, Num, Text};

fn total(xs: &[f64], f: impl Fn(f64) -> f64) -> f64 {
    xs.iter().fold(0.0, |s, x| s + f(*x))
}
/// The sum of the squares of the distances from the mean.
pub fn squares(xs: &[f64]) -> f64 {
    let m = mean(xs);
    total(xs, |x| (x - m) * (x - m))
}
fn num(x: f64) -> R<f64> {
    if x.is_finite() { Ok(x) } else { fail(Code::Num) }
}
fn div0(x: f64) -> R<Value> {
    if x.is_finite() { Ok(x.into()) } else { fail(Code::Div0) }
}
pub fn var_s(xs: &[f64]) -> R<f64> {
    if xs.len() < 2 { fail(Code::Div0) } else { num(variance(xs)) }
}
pub fn var_p(xs: &[f64]) -> R<f64> {
    if xs.is_empty() { fail(Code::Div0) } else { num(squares(xs) / xs.len() as f64) }
}

/// Values for the "A" functions (STDEVA, MINA, ...): from a range, blanks are skipped, text
/// counts as 0 and TRUE and FALSE as 1 and 0; typed in, text must read as a number.
fn values(args: Args, cx: &Cx) -> R<Vec<f64>> {
    count(args, 1, usize::MAX)?;
    let mut out = Vec::new();
    for a in args {
        let v = cx.eval(a);
        if v.is_array() || is_ref(a) {
            for x in &v.table().cells {
                match x {
                    Bad(e) => return Err(e.clone()),
                    Blank => {}
                    Num(n) => out.push(*n),
                    Bool(b) => out.push(*b as u8 as f64),
                    Text(_) => out.push(0.0),
                }
            }
            continue;
        }
        match v.scalar() {
            Blank => {}
            Text(t) => out.push(numeric(&t).ok_or(Code::Value)?),
            v => out.push(v.to_number()?),
        }
    }
    Ok(out)
}

/// Two lists read in pairs, each cell with the one at its place in the other: a pair where either
/// isn't a number is skipped. #N/A if one is longer.
fn pairs(a: Value, b: Value) -> R<(Vec<f64>, Vec<f64>)> {
    let (a, b) = (a.table(), b.table());
    if a.cells.len() != b.cells.len() {
        return fail(Code::Na);
    }
    let mut out = (Vec::new(), Vec::new());
    for p in a.cells.iter().zip(&b.cells) {
        match p {
            (Bad(e), _) | (_, Bad(e)) => return Err(e.clone()),
            (Num(x), Num(y)) => {
                out.0.push(*x);
                out.1.push(*y);
            }
            _ => {}
        }
    }
    Ok(out)
}
fn two_lists(args: Args, cx: &Cx) -> R<(Vec<f64>, Vec<f64>)> {
    count(args, 2, 2)?;
    pairs(cx.eval(args[0]), cx.eval(args[1]))
}
/// Sums over pairs of the distances from their means: x by x, y by y, and x by y.
struct Spread {
    mx: f64,
    my: f64,
    xx: f64,
    yy: f64,
    xy: f64,
}
fn spread(x: &[f64], y: &[f64]) -> Spread {
    let mut s = Spread { mx: mean(x), my: mean(y), xx: 0.0, yy: 0.0, xy: 0.0 };
    for (x, y) in x.iter().zip(y) {
        let (a, b) = (x - s.mx, y - s.my);
        s.xx += a * a;
        s.yy += b * b;
        s.xy += a * b;
    }
    s
}
/// The correlation; not a number when either list is all one value.
fn correlation(args: Args, cx: &Cx) -> R<f64> {
    let (a, b) = two_lists(args, cx)?;
    let s = spread(&a, &b);
    Ok(s.xy / (s.xx * s.yy).sqrt())
}
/// Of the line through the points (known y's first).
fn on_line(args: Args, cx: &Cx, f: fn(&Spread, f64) -> f64) -> R<Value> {
    let (y, x) = two_lists(args, cx)?;
    div0(f(&spread(&x, &y), x.len() as f64))
}
fn over_pairs(args: Args, cx: &Cx, f: fn(f64, f64) -> f64) -> R<Value> {
    let (x, y) = two_lists(args, cx)?;
    finite(x.iter().zip(&y).fold(0.0, |s, (x, y)| s + f(*x, *y)))
}

/// LARGE and SMALL: the k-th from the top or the bottom.
fn kth(args: Args, cx: &Cx, largest: bool) -> R<Value> {
    let (xs, k) = sorted_and(args, cx)?;
    let i = k.trunc();
    check(i >= 1.0 && i <= xs.len() as f64)?;
    let i = i as usize;
    Ok(xs[if largest { xs.len() - i } else { i - 1 }].into())
}
/// RANK.EQ and RANK.AVG(number, list, [order]): its place from the top, or with an order from the bottom.
fn rank(args: Args, cx: &Cx, average: bool) -> R<Value> {
    count(args, 2, 3)?;
    let (x, xs, order) = (cx.number(args[0]), number_list(args[1], &cx.eval(args[1])), optional(args, cx, 2, 0.0));
    let (x, xs, order) = (x?, xs?, order?);
    let same = xs.iter().filter(|v| **v == x).count() as f64;
    if same == 0.0 {
        return fail(Code::Na);
    }
    let before = xs.iter().filter(|v| if order == 0.0 { **v > x } else { **v < x }).count() as f64;
    Ok((before + 1.0 + if average { (same - 1.0) / 2.0 } else { 0.0 }).into())
}
/// PERCENTRANK.INC and .EXC(list, x, [digits]): how far up the list x is, cut to 3 digits or as many as given.
fn percent_rank(args: Args, cx: &Cx, inclusive: bool) -> R<Value> {
    count(args, 2, 3)?;
    let (xs, x, digits) = (number_list(args[0], &cx.eval(args[0])), cx.number(args[1]), optional(args, cx, 2, 3.0));
    let (mut xs, x, digits) = (xs?, x?, digits?);
    xs.sort_by(f64::total_cmp);
    let n = xs.len() as f64;
    check(!xs.is_empty() && digits >= 1.0)?;
    if x < xs[0] || x > xs[xs.len() - 1] {
        return fail(Code::Na);
    }
    let i = xs.iter().position(|v| *v >= x).unwrap_or(0); // the first as large
    let place = if xs[i] == x {
        i as f64
    } else {
        let below = xs[i - 1];
        xs.iter().position(|v| *v == below).unwrap_or(0) as f64 + (x - below) / (xs[i] - below)
    };
    let r = if !inclusive {
        (place + 1.0) / (n + 1.0)
    } else if n == 1.0 {
        1.0
    } else {
        place / (n - 1.0)
    };
    let p = js::pow(10.0, js::min(digits.trunc(), 15.0));
    Ok(((r * p).floor() / p).into())
}
fn cubes(xs: &[f64]) -> f64 {
    let m = mean(xs);
    total(xs, |x| js::pow(x - m, 3.0))
}

/// The probability, in one tail or two, of a t as large as a difference over its own deviation.
fn tailed(tails: f64, apart: f64, variance: f64, df: f64) -> R<Value> {
    if variance == 0.0 { fail(Code::Div0) } else { finite(tails * studentt::cdf(-(apart.abs() / variance.sqrt()), df)) }
}
/// T.TEST(a, b, tails, type): the probability that two samples as far apart have the same mean.
/// Type 1 compares them in pairs, 2 takes their variances to be equal, 3 doesn't.
fn t_test(args: Args, cx: &Cx) -> R<Value> {
    count(args, 4, 4)?;
    let (va, vb) = (cx.eval(args[0]), cx.eval(args[1]));
    let (tails, kind) = (cx.number(args[2]), cx.number(args[3]));
    let (k, how) = (tails?.trunc(), kind?.trunc());
    check(k == 1.0 || k == 2.0)?;
    if how == 1.0 {
        let (a, b) = pairs(va, vb)?;
        let ds: Vec<f64> = a.iter().zip(&b).map(|(x, y)| x - y).collect();
        let n = ds.len() as f64;
        return if n < 2.0 { fail(Code::Div0) } else { tailed(k, mean(&ds), squares(&ds) / (n - 1.0) / n, n - 1.0) };
    }
    check(how == 2.0 || how == 3.0)?;
    let (a, b) = (number_list(args[0], &va)?, number_list(args[1], &vb)?);
    let (n, m) = (a.len() as f64, b.len() as f64);
    if n < 2.0 || m < 2.0 {
        return fail(Code::Div0);
    }
    let apart = mean(&a) - mean(&b);
    if how == 2.0 {
        return tailed(k, apart, (squares(&a) + squares(&b)) / (n + m - 2.0) * (1.0 / n + 1.0 / m), n + m - 2.0);
    }
    let (p, q) = (squares(&a) / (n - 1.0) / n, squares(&b) / (m - 1.0) / m);
    tailed(k, apart, p + q, (p + q) * (p + q) / (p * p / (n - 1.0) + q * q / (m - 1.0)))
}

pub const LIST: Funs = &[
    ("AVEDEV", |a, cx| {
        let xs = all_numbers(a, cx)?;
        let m = mean(&xs);
        finite(total(&xs, |x| (x - m).abs()) / xs.len() as f64)
    }),
    ("DEVSQ", |a, cx| {
        let xs = all_numbers(a, cx)?;
        check(!xs.is_empty())?;
        finite(squares(&xs))
    }),
    // The n-th root of the product: by logarithms when the product is too large or small to hold.
    ("GEOMEAN", |a, cx| {
        let xs = all_numbers(a, cx)?;
        check(!xs.is_empty() && xs.iter().all(|x| *x > 0.0))?;
        let (p, n) = (xs.iter().fold(1.0, |a, b| a * b), xs.len() as f64);
        finite(if p > 1e-300 && p < 1e300 { js::pow(p, 1.0 / n) } else { math::exp(total(&xs, math::log) / n) })
    }),
    ("HARMEAN", |a, cx| {
        let xs = all_numbers(a, cx)?;
        check(!xs.is_empty() && xs.iter().all(|x| *x > 0.0))?;
        finite(xs.len() as f64 / total(&xs, |x| 1.0 / x))
    }),
    ("MEDIAN", |a, cx| {
        let mut xs = all_numbers(a, cx)?;
        check(!xs.is_empty())?;
        xs.sort_by(f64::total_cmp);
        Ok(at(&xs, (xs.len() as f64 - 1.0) / 2.0).into())
    }),
    ("KURT", |a, cx| {
        let xs = all_numbers(a, cx)?;
        let (n, m) = (xs.len() as f64, mean(&xs));
        let s2 = squares(&xs) / (n - 1.0);
        if n < 4.0 || s2 == 0.0 {
            return fail(Code::Div0);
        }
        let fourths = total(&xs, |x| js::pow(x - m, 4.0)) / (s2 * s2);
        finite(n * (n + 1.0) / ((n - 1.0) * (n - 2.0) * (n - 3.0)) * fourths - 3.0 * ((n - 1.0) * (n - 1.0)) / ((n - 2.0) * (n - 3.0)))
    }),
    ("SKEW", |a, cx| {
        let xs = all_numbers(a, cx)?;
        let n = xs.len() as f64;
        let s2 = squares(&xs) / (n - 1.0);
        if n < 3.0 || s2 == 0.0 { fail(Code::Div0) } else { finite(n * cubes(&xs) / ((n - 1.0) * (n - 2.0) * js::pow(s2, 1.5))) }
    }),
    ("SKEW.P", |a, cx| {
        let xs = all_numbers(a, cx)?;
        let n = xs.len() as f64;
        let s2 = squares(&xs) / n;
        if n < 3.0 || s2 == 0.0 { fail(Code::Div0) } else { finite(cubes(&xs) / n / js::pow(s2, 1.5)) }
    }),
    ("MODE.SNGL", mode),
    // MODE.MULT: every number that comes most often, down a column.
    ("MODE.MULT", |a, cx| {
        let ms = modes(&all_numbers(a, cx)?);
        if ms.is_empty() { fail(Code::Na) } else { Ok(column(ms.into_iter().map(Num))) }
    }),
    ("VAR.S", |a, cx| Ok(var_s(&all_numbers(a, cx)?)?.into())),
    ("VAR.P", |a, cx| Ok(var_p(&all_numbers(a, cx)?)?.into())),
    ("STDEV.S", |a, cx| Ok(var_s(&all_numbers(a, cx)?)?.sqrt().into())),
    ("STDEV.P", |a, cx| Ok(var_p(&all_numbers(a, cx)?)?.sqrt().into())),
    ("AVERAGEA", |a, cx| {
        let xs = values(a, cx)?;
        if xs.is_empty() { fail(Code::Div0) } else { finite(mean(&xs)) }
    }),
    ("MAXA", |a, cx| Ok(values(a, cx)?.into_iter().reduce(js::max).unwrap_or(0.0).into())),
    ("MINA", |a, cx| Ok(values(a, cx)?.into_iter().reduce(js::min).unwrap_or(0.0).into())),
    ("VARA", |a, cx| Ok(var_s(&values(a, cx)?)?.into())),
    ("VARPA", |a, cx| Ok(var_p(&values(a, cx)?)?.into())),
    ("STDEVA", |a, cx| Ok(var_s(&values(a, cx)?)?.sqrt().into())),
    ("STDEVPA", |a, cx| Ok(var_p(&values(a, cx)?)?.sqrt().into())),
    ("LARGE", |a, cx| kth(a, cx, true)),
    ("SMALL", |a, cx| kth(a, cx, false)),
    ("RANK.EQ", |a, cx| rank(a, cx, false)),
    ("RANK.AVG", |a, cx| rank(a, cx, true)),
    ("PERCENTRANK.INC", |a, cx| percent_rank(a, cx, true)),
    ("PERCENTRANK.EXC", |a, cx| percent_rank(a, cx, false)),
    ("CORREL", |a, cx| div0(correlation(a, cx)?)),
    ("RSQ", |a, cx| {
        let r = correlation(a, cx)?;
        div0(r * r)
    }),
    ("COVARIANCE.P", |args, cx| {
        let (a, b) = two_lists(args, cx)?;
        div0(spread(&a, &b).xy / a.len() as f64)
    }),
    ("COVARIANCE.S", |args, cx| {
        let (a, b) = two_lists(args, cx)?;
        div0(spread(&a, &b).xy / (a.len() as f64 - 1.0))
    }),
    // Of the line through the points (known y's first): its slope, where it crosses x = 0, and the error in y.
    ("SLOPE", |a, cx| on_line(a, cx, |s, _| s.xy / s.xx)),
    ("INTERCEPT", |a, cx| on_line(a, cx, |s, _| s.my - s.xy / s.xx * s.mx)),
    ("STEYX", |a, cx| on_line(a, cx, |s, n| if n < 3.0 { f64::NAN } else { (js::max(0.0, s.yy - s.xy * s.xy / s.xx) / (n - 2.0)).sqrt() })),
    // FORECAST(x, known_ys, known_xs): the line's y at x.
    ("FORECAST", |args, cx| {
        count(args, 3, 3)?;
        let x = cx.number(args[0]);
        let p = pairs(cx.eval(args[2]), cx.eval(args[1]));
        let (x, (xs, ys)) = (x?, p?);
        let s = spread(&xs, &ys);
        div0(s.my + s.xy / s.xx * (x - s.mx))
    }),
    ("SUMXMY2", |a, cx| over_pairs(a, cx, |x, y| (x - y) * (x - y))),
    ("SUMX2MY2", |a, cx| over_pairs(a, cx, |x, y| x * x - y * y)),
    ("SUMX2PY2", |a, cx| over_pairs(a, cx, |x, y| x * x + y * y)),
    // PROB(values, probabilities, lower, [upper]): the probability of a value from lower to upper.
    ("PROB", |args, cx| {
        count(args, 3, 4)?;
        let p = pairs(cx.eval(args[0]), cx.eval(args[1]));
        let lo = cx.number(args[2]);
        let hi = args.get(3).map_or_else(|| lo.clone(), |a| cx.number(a));
        let ((xs, ps), lo, hi) = (p?, lo?, hi?);
        check(ps.iter().all(|q| within(*q)) && (total(&ps, |q| q) - 1.0).abs() <= 1e-9)?;
        Ok(xs.iter().zip(&ps).fold(0.0, |s, (x, p)| if *x >= lo && *x <= hi { s + p } else { s }).into())
    }),
    ("T.TEST", t_test),
];
