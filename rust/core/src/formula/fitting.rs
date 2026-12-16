//! Lines and curves fitted to points: LINEST, LOGEST, TREND and GROWTH (a part of core's
//! formula/arrays.ts).

use super::arrays::{Matrix, inverse, matrix, mean};
use super::functions::{Args, Cx, Funs, count, given};
use super::math;
use super::parse::Code;
use super::value::*;
use Scalar::Num;

fn total(xs: impl Iterator<Item = f64>) -> f64 {
    xs.fold(0.0, |s, x| s + x)
}

struct Fit {
    beta: Vec<f64>,
    b: f64,
    inv: Matrix,
    mx: Vec<f64>,
    my: f64,
}
/// Least squares of y on the x columns, with a constant or through 0: measured from the means, so
/// large x's (dates) lose no digits. #NUM! if the columns depend on each other.
fn fit(y: &[f64], xs: &Matrix, with_const: bool) -> R<Fit> {
    let k = xs.first().map_or(0, Vec::len);
    let mx: Vec<f64> = (0..k).map(|j| if with_const { mean(&xs.iter().map(|r| r[j]).collect::<Vec<_>>()) } else { 0.0 }).collect();
    let my = if with_const { mean(y) } else { 0.0 };
    let x: Matrix = xs.iter().map(|r| r.iter().zip(&mx).map(|(x, m)| x - m).collect()).collect();
    let xtx: Matrix = (0..k).map(|i| (0..k).map(|j| total(x.iter().map(|r| r[i] * r[j]))).collect()).collect();
    let xty: Vec<f64> = (0..k).map(|i| total(x.iter().zip(y).map(|(r, y)| r[i] * (y - my)))).collect();
    let inv = inverse(&xtx).ok_or(Code::Num)?;
    let beta: Vec<f64> = inv.iter().map(|r| total(r.iter().zip(&xty).map(|(a, b)| a * b))).collect();
    let b = my - total(beta.iter().zip(&mx).map(|(a, b)| a * b));
    Ok(Fit { beta, b, inv, mx, my })
}
impl Fit {
    /// The fitted y at some x's.
    fn at(&self, xs: &[f64]) -> f64 {
        xs.iter().enumerate().fold(self.my, |s, (j, x)| s + (x - self.mx[j]) * self.beta[j])
    }
}

/// The known y's of a regression, and its x columns: one row per observation.
struct Known {
    y: Vec<f64>,
    xs: Matrix,
    /// Observations across a row, so that variables go down.
    by_row: bool,
    /// How wide its x's are laid out, if there's one variable, laid out as the y's.
    alike: Option<usize>,
}
fn known(args: Args, cx: &Cx) -> R<Known> {
    let ym = matrix(cx.eval(args[0]))?;
    let by_row = ym.len() == 1 && ym[0].len() > 1;
    let (y, yw) = (ym.concat(), ym.first().map_or(0, Vec::len));
    let one = |v: Vec<f64>| v.into_iter().map(|x| vec![x]).collect();
    let Some(a) = given(args, 1) else {
        let xs = one((1..=y.len()).map(|t| t as f64).collect());
        return Ok(Known { y, xs, by_row, alike: Some(yw) });
    };
    let xm = matrix(cx.eval(a))?;
    let (h, w) = (xm.len(), xm.first().map_or(0, Vec::len));
    if h == ym.len() && w == yw {
        return Ok(Known { y, xs: one(xm.concat()), by_row, alike: Some(w) });
    }
    if by_row && w == y.len() {
        return Ok(Known { y, xs: (0..w).map(|t| xm.iter().map(|r| r[t]).collect()).collect(), by_row, alike: None });
    }
    if !by_row && h == y.len() {
        return Ok(Known { y, xs: xm, by_row, alike: None });
    }
    if !by_row && h == 1 && w == y.len() {
        return Ok(Known { y, xs: one(xm.concat()), by_row, alike: Some(w) });
    }
    fail(Code::Ref)
}

/// LINEST and LOGEST(known_ys, [known_xs], [const], [stats]): the coefficients, the last variable
/// first, then the constant; and with `stats`, Excel's four rows more. LOGEST: y = b * m1^x1 * m2^x2
/// ..., fitted as LINEST on ln(y).
fn linest(args: Args, cx: &Cx, curve: bool) -> R<Value> {
    count(args, 1, 4)?;
    let g = known(args, cx);
    let (with_const, stats) = (given(args, 2).map_or(Ok(true), |a| cx.bool(a)), given(args, 3).map_or(Ok(false), |a| cx.bool(a)));
    let (mut g, with_const, stats) = (g?, with_const?, stats?);
    if curve {
        logs(&mut g.y)?;
    }
    let (y, n, k) = (&g.y, g.y.len() as f64, g.xs.first().map_or(0, Vec::len));
    let f = fit(y, &g.xs, with_const)?;
    let first: Vec<Scalar> = f.beta.iter().rev().chain([&f.b]).map(|b| Num(if curve { math::exp(*b) } else { *b })).collect();
    if !stats {
        return Ok(Table::line(first).into());
    }
    let fitted: Vec<f64> = g.xs.iter().map(|r| f.at(r)).collect();
    let square = |x: f64| x * x;
    let ssresid = total(y.iter().zip(&fitted).map(|(a, b)| square(a - b)));
    let ssreg = total(fitted.iter().map(|v| square(v - f.my)));
    let df = n - k as f64 - with_const as u8 as f64;
    let sey = if df > 0.0 { (ssresid / df).sqrt() } else { f64::NAN };
    let num = |x: f64| if x.is_finite() { Num(x) } else { Code::Num.into() };
    let na = || Scalar::from(Code::Na);
    let mut second: Vec<Scalar> = (0..k).rev().map(|j| num(f.inv[j][j].sqrt() * sey)).collect();
    let spread = total((0..k).map(|i| total((0..k).map(|j| f.mx[i] * f.mx[j] * f.inv[i][j]))));
    second.push(if with_const { num((1.0 / n + spread).sqrt() * sey) } else { na() });
    let pad = |a: Scalar, b: Scalar| {
        let mut r = vec![a, b];
        r.resize_with(k + 1, na);
        r
    };
    let rows = vec![
        first,
        second,
        pad(num(ssreg / (ssreg + ssresid)), num(sey)),
        pad(num(ssreg / k as f64 / (ssresid / df)), Num(df)),
        pad(Num(ssreg), Num(ssresid)),
    ];
    Ok(Table::from_rows(rows).into())
}
/// The y's of a curve, as a line's.
fn logs(y: &mut [f64]) -> R<()> {
    if y.iter().any(|v| *v <= 0.0) {
        return fail(Code::Num);
    }
    y.iter_mut().for_each(|v| *v = math::log(*v));
    Ok(())
}

/// TREND and GROWTH(known_ys, [known_xs], [new_xs], [const]): the fitted line's (or curve's) y at
/// each new x. One variable's are laid out as its x's; several variables', a column (or a row, if
/// the observations go across).
fn trend(args: Args, cx: &Cx, curve: bool) -> R<Value> {
    count(args, 1, 4)?;
    let (k, at) = (known(args, cx), given(args, 2).map(|a| matrix(cx.eval(a))).transpose());
    let with_const = given(args, 3).map_or(Ok(true), |a| cx.bool(a));
    let (mut k, at, with_const) = (k?, at?, with_const?);
    if curve {
        logs(&mut k.y)?;
    }
    let f = fit(&k.y, &k.xs, with_const)?;
    let value = |xs: &[f64]| {
        let v = f.at(xs);
        let r = if curve { math::exp(v) } else { v };
        if r.is_finite() { Num(r) } else { Code::Num.into() }
    };
    let n = f.beta.len();
    let Some(at) = at else {
        let out: Vec<Scalar> = k.xs.iter().map(|x| value(x)).collect();
        let t = match k.alike {
            Some(w) => Table::new(out.len() / w, w, out),
            None if k.by_row => Table::line(out),
            None => Table::column(out),
        };
        return Ok(t.into());
    };
    if n == 1 {
        return Ok(Table::from_rows(at.iter().map(|r| r.iter().map(|x| value(&[*x])).collect()).collect()).into());
    }
    if (if k.by_row { at.len() } else { at[0].len() }) != n {
        return fail(Code::Ref);
    }
    let t = if k.by_row {
        Table::line((0..at[0].len()).map(|t| value(&at.iter().map(|r| r[t]).collect::<Vec<_>>())).collect())
    } else {
        Table::column(at.iter().map(|r| value(r)).collect())
    };
    Ok(t.into())
}

pub const LIST: Funs = &[
    ("LINEST", |a, cx| linest(a, cx, false)),
    ("LOGEST", |a, cx| linest(a, cx, true)),
    ("TREND", |a, cx| trend(a, cx, false)),
    ("GROWTH", |a, cx| trend(a, cx, true)),
];
