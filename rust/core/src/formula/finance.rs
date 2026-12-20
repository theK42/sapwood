//! Excel's financial functions (core's formula/finance.ts): depreciation, cash flows, fractional
//! prices, and securities on dates, which are serial numbers in UTC.

use super::dates::{Ymd, days_in, is_leap, serial_of, ymd};
use super::functions::{Args, Cx, Funs, count, finite, given, number_list};
use super::parse::{Code, Expr};
use super::precise::growth;
use super::time::date_serial;
use super::value::*;
use super::{js, math};
use Scalar::{Blank, Num, Text};
use js::pow;

/// The last day Excel has, 9999-12-31.
const LAST: f64 = 2_958_465.0;
/// The most periods a sum here takes; past it, #NUM!.
pub const MAX_PERIODS: f64 = 1e6;

/// Date text is its serial.
fn number(v: &Scalar) -> R<f64> {
    if let Text(t) = v
        && let Some(d) = date_serial(t)
    {
        return Ok(d);
    }
    v.to_number()
}
/// The arguments as numbers, at least `min` of them. An optional one left out takes its default;
/// a required one is blank (0).
pub fn read<const N: usize>(args: Args, cx: &Cx, min: usize, mut xs: [f64; N]) -> R<[f64; N]> {
    count(args, min, N)?;
    for (i, (x, a)) in xs.iter_mut().zip(args).enumerate() {
        if i < min || !matches!(a, Expr::Omit) {
            *x = number(&cx.scalar(a))?;
        }
    }
    Ok(xs)
}
pub fn check(ok: bool) -> R<()> {
    if ok { Ok(()) } else { fail(Code::Num) }
}

/// Solve f(x) = 0 by Newton's method from a guess, as Excel's IRR and XIRR do (20 steps of 1e-10, then bisection).
fn solve(f: impl Fn(f64) -> f64, df: impl Fn(f64) -> f64, guess: f64) -> R<f64> {
    let mut x = guess;
    for _ in 0..100 {
        let (y, d) = (f(x), df(x));
        if !y.is_finite() || !d.is_finite() || d == 0.0 {
            break;
        }
        let next = x - y / d;
        if (next - x).abs() < 1e-12 * js::max(1.0, x.abs()) {
            return if next > -1.0 { Ok(next) } else { fail(Code::Num) };
        }
        x = next;
        if x <= -1.0 {
            x = (x - y / d + -0.999999) / 2.0;
        }
    }
    // Newton wandered off: bisect between just above -1 and somewhere f changes sign.
    let (mut lo, mut hi) = (-0.999999999, 1.0);
    while f(lo) * f(hi) > 0.0 && hi < 1e6 {
        hi *= 2.0;
    }
    if f(lo) * f(hi) > 0.0 {
        return fail(Code::Num);
    }
    for _ in 0..300 {
        let mid = (lo + hi) / 2.0;
        if f(lo) * f(mid) <= 0.0 { hi = mid } else { lo = mid }
    }
    Ok((lo + hi) / 2.0)
}

/// Cash flows `vs` at times `t`: the rate that makes them worth nothing, from a guess.
fn internal_rate(vs: &[f64], t: impl Fn(usize) -> f64, guess: f64) -> R<Value> {
    let f = |r: f64| vs.iter().enumerate().fold(0.0, |s, (i, v)| s + v / pow(1.0 + r, t(i)));
    let df = |r: f64| vs.iter().enumerate().fold(0.0, |s, (i, v)| s - t(i) * v / pow(1.0 + r, t(i) + 1.0));
    Ok(solve(f, df, guess)?.into())
}
/// Whether money goes both ways.
fn both_ways(vs: &[f64]) -> bool {
    vs.iter().any(|v| *v > 0.0) && vs.iter().any(|v| *v < 0.0)
}

// ---------------------------------------------------------------- day counts for securities

fn last_of_feb(x: Ymd) -> bool {
    x.m == 2 && x.d == days_in(x.y, 2)
}
/// Days between two dates by a day-count basis (0 US 30/360, 1 actual, 2 actual, 3 actual, 4 European 30/360).
/// `both`: the end date's month end counts as the 30th too, as between two coupon dates.
fn days_between(a: f64, b: f64, basis: f64, both: bool) -> f64 {
    if basis != 0.0 && basis != 4.0 {
        return b.floor() - a.floor();
    }
    let (mut x, mut y) = (ymd(a), ymd(b));
    if basis == 0.0 {
        if last_of_feb(y) && (both || last_of_feb(x)) {
            y.d = 30;
        }
        if last_of_feb(x) {
            x.d = 30;
        }
        if y.d == 31 && (both || x.d >= 30) {
            y.d = 30;
        }
        x.d = x.d.min(30);
    } else {
        (x.d, y.d) = (x.d.min(30), y.d.min(30));
    }
    ((y.y - x.y) * 360 + (y.m - x.m) * 30 + (y.d - x.d)) as f64
}

/// Days in a year by basis, for a span (actual/actual: the years it's in).
fn year_days(a: f64, b: f64, basis: f64) -> f64 {
    if basis == 1.0 {
        let (y1, y2) = (ymd(a).y, ymd(b).y);
        let len = |y| if is_leap(y) { 366.0 } else { 365.0 };
        return if y1 == y2 { len(y1) } else { (y1..=y2).fold(0.0, |s, y| s + len(y)) / (y2 - y1 + 1) as f64 };
    }
    if basis == 3.0 { 365.0 } else { 360.0 }
}
fn valid_basis(b: f64) -> bool {
    [0.0, 1.0, 2.0, 3.0, 4.0].contains(&b)
}

/// A date some months on; the last of its month if `end`.
fn step(date: f64, months: i64, end: bool) -> f64 {
    let Ymd { y, m, d } = ymd(date);
    let t = m - 1 + months;
    let (y, m) = (y + t.div_euclid(12), t.rem_euclid(12) + 1);
    serial_of(y, m, if end { days_in(y, m) } else { d.min(days_in(y, m)) })
}
fn month_end(date: f64) -> bool {
    let x = ymd(date);
    x.d == days_in(x.y, x.m)
}

/// A coupon bond at settlement.
struct Bond {
    st: f64,
    mt: f64,
    /// Coupons a year: 1, 2 or 4.
    f: f64,
    basis: f64,
}
/// Its period: days from the last coupon, days in the period, days to the next coupon (E - A for
/// US 30/360), `rest` (what PRICE, YIELD and DURATION take for it: E - A for the bases with a
/// fixed year, as Excel has it) and coupons left.
struct Period {
    a: f64,
    e: f64,
    dsc: f64,
    rest: f64,
    n: f64,
}
impl Bond {
    /// As Excel checks them: whole days and numbers, settlement first.
    fn new(s: f64, m: f64, f: f64, basis: f64) -> R<Bond> {
        let b = Bond { st: s.floor(), mt: m.floor(), f: f.trunc(), basis: basis.trunc() };
        check(b.st >= 0.0 && b.st < b.mt && b.mt <= LAST && [1.0, 2.0, 4.0].contains(&b.f) && valid_basis(b.basis))?;
        Ok(b)
    }
    /// With the coupon before settlement a date too.
    fn dated(s: f64, m: f64, f: f64, basis: f64) -> R<Bond> {
        let b = Bond::new(s, m, f, basis)?;
        check(b.coupons().0 >= 0.0)?;
        Ok(b)
    }
    /// A coupon date `k` periods from maturity; month ends stay month ends, as Excel's do.
    fn coupon(&self, k: i64) -> f64 {
        step(self.mt, -k * 12 / self.f as i64, month_end(self.mt))
    }
    /// How many coupons are paid after settlement, up to and including maturity's.
    fn left(&self) -> i64 {
        (0..).find(|&n| self.coupon(n) <= self.st).expect("a date before")
    }
    /// The coupon dates around settlement: the one before (or on) it, and the one after.
    fn coupons(&self) -> (f64, f64) {
        let n = self.left();
        (self.coupon(n), self.coupon(n - 1))
    }
    /// A period's length, for the bases with a fixed year.
    fn fixed(&self) -> f64 {
        (if self.basis == 3.0 { 365.0 } else { 360.0 }) / self.f
    }
    fn period(&self) -> Period {
        let (prev, next) = self.coupons();
        let (st, b) = (self.st, self.basis);
        let e = if b == 1.0 { next - prev } else { self.fixed() };
        let a = days_between(prev, st, b, false);
        let dsc = match b {
            0.0 => e - a,
            4.0 => days_between(st, next, 4.0, false),
            _ => next - st,
        };
        Period { a, e, dsc, rest: if b == 0.0 || b == 3.0 || b == 4.0 { e - a } else { dsc }, n: self.left() as f64 }
    }
}

/// PRICE's formula: per 100 of face value, at a yield, less the interest accrued.
fn bond_price(p: &Period, rate: f64, yld: f64, redemption: f64, f: f64) -> f64 {
    let c = 100.0 * rate / f;
    let accrued = p.a / p.e * c;
    let t = p.rest / p.e;
    if p.n == 1.0 {
        return (redemption + c) / (1.0 + t * (yld / f)) - accrued;
    }
    let x = 1.0 + yld / f;
    let mut sum = redemption / pow(x, p.n - 1.0 + t);
    for k in 1..=p.n as i64 {
        sum += c / pow(x, (k - 1) as f64 + t);
    }
    sum - accrued
}

/// DURATION: the coupons' and redemption's times, weighted by their present values, in years.
fn duration(args: Args, cx: &Cx, modified: bool) -> R<Value> {
    let [s, m, coupon, yld, frequency, basis] = read(args, cx, 5, [0.0; 6])?;
    let b = Bond::dated(s, m, frequency, basis)?;
    check(coupon >= 0.0 && yld >= 0.0)?;
    let (p, c, x) = (b.period(), 100.0 * coupon / b.f, 1.0 + yld / b.f);
    let (t0, mut pv, mut weighted) = (p.rest / p.e, 0.0, 0.0);
    for k in 1..=p.n as i64 {
        let t = (k - 1) as f64 + t0;
        let v = (c + if k as f64 == p.n { 100.0 } else { 0.0 }) / pow(x, t);
        pv += v;
        weighted += t * v;
    }
    let d = weighted / pv / b.f;
    finite(if modified { d / x } else { d })
}

// ---------------------------------------------------------------- depreciation

/// Declining balance in period i (from 1), never taking the value below salvage: DDB's.
fn decline(cost: f64, salvage: f64, life: f64, i: f64, factor: f64) -> f64 {
    let rate = js::min(factor / life, 1.0);
    let before = if rate < 1.0 {
        cost * pow(1.0 - rate, i - 1.0)
    } else if i == 1.0 {
        cost
    } else {
        0.0
    };
    let after = cost * pow(1.0 - rate, i);
    js::max(0.0, if after < salvage { before - salvage } else { before - after })
}

/// Depreciation from the start to time t (periods, maybe fractional): declining balance each
/// period until straight line over what's left would be more, then straight line; the last period
/// in part.
fn depreciated(cost: f64, salvage: f64, life: f64, t: f64, factor: f64) -> f64 {
    let n = t.ceil();
    let (mut total, mut left, mut straight, mut switched) = (0.0, cost - salvage, 0.0, false);
    for i in 1..=n as i64 {
        let i = i as f64;
        let mut term = straight;
        if !switched {
            let ddb = decline(cost, salvage, life, i, factor);
            straight = left / (life - (i - 1.0));
            if straight > ddb {
                term = straight;
                switched = true;
            } else {
                term = ddb;
                left -= ddb;
            }
        }
        if i == n {
            term *= t + 1.0 - n;
        }
        total += term;
    }
    total
}

/// VDB(cost, salvage, life, start_period, end_period, [factor], [no_switch]): depreciation
/// between two periods, by declining balance at `factor` (2), switching to straight line
/// once that's more (unless no_switch). Fractional periods take their part.
fn vdb(args: Args, cx: &Cx) -> R<Value> {
    let [cost, salvage, life, start, end, factor, no_switch] = read(args, cx, 5, [0.0, 0.0, 0.0, 0.0, 0.0, 2.0, 0.0])?;
    check(!(cost < 0.0 || salvage < 0.0 || life <= 0.0 || start < 0.0 || end < start || end > life || end > MAX_PERIODS || factor <= 0.0))?;
    if no_switch == 0.0 {
        return finite(depreciated(cost, salvage, life, end, factor) - depreciated(cost, salvage, life, start, factor));
    }
    // Each period's declining balance, the first and last in part.
    let (i0, i1, mut total) = (start.floor(), end.ceil(), 0.0);
    let mut i = i0 + 1.0;
    while i <= i1 {
        let mut term = decline(cost, salvage, life, i, factor);
        if i == i0 + 1.0 {
            term *= js::min(end, i0 + 1.0) - start;
        } else if i == i1 {
            term *= end + 1.0 - i1;
        }
        total += term;
        i += 1.0;
    }
    finite(total)
}

// ---------------------------------------------------------------- the functions

/// ACCRINT(issue, first_interest, settlement, rate, par, frequency, [basis], [calc_method]):
/// par * rate / frequency * the coupon periods accrued, on the schedule first_interest sets.
/// Excel counts the period settlement falls in by its days so far, the period issue falls in
/// by its days from issue, and each whole period between as one, or none for calc_method
/// FALSE. With FALSE, or settlement before first_interest, "the period settlement falls in"
/// is the one before first_interest, however long after it settlement is.
fn accrint(args: Args, cx: &Cx) -> R<Value> {
    count(args, 6, 8)?;
    let [issue, first, settlement, rate, par, f, b] = read(&args[..args.len().min(7)], cx, 6, [0.0; 7])?;
    let calc = match args.get(7).map(|a| cx.scalar(a)) {
        None | Some(Blank) => true,
        Some(v) => v.to_bool()?,
    };
    let (issue, first, settlement, f, b) = (issue.floor(), first.floor(), settlement.floor(), f.trunc(), b.trunc());
    check(
        rate > 0.0 && par > 0.0 && [1.0, 2.0, 4.0].contains(&f) && valid_basis(b) && issue >= 0.0 && (0.0..=LAST).contains(&first) && settlement <= LAST && issue < settlement,
    )?;
    // Coupon dates step a period at a time from first_interest, as Excel's do here: a 30th
    // that February makes the 28th stays the 28th. Month ends stay month ends.
    let end = month_end(first);
    let months = 12 / f as i64;
    let (back, on) = (|d: f64| step(d, -months, end), |d: f64| step(d, months, end));
    // A coupon period's length in days, by the basis.
    let length = |from: f64, to: f64| match b {
        1.0 => to - from,
        3.0 => 365.0 / f,
        2.0 => days_between(from, to, 0.0, false),
        _ => days_between(from, to, b, b == 0.0),
    };
    // The period settlement falls in: from pcd up to ncd.
    let (mut pcd, mut ncd) = (back(first), first);
    if settlement > first && calc {
        (pcd, ncd) = (first, on(first));
        while ncd < settlement {
            (pcd, ncd) = (ncd, on(ncd));
        }
    }
    let whole = if b == 1.0 { ncd - pcd } else { (if b == 3.0 { 365.0 } else { 360.0 }) / f };
    let mut total = days_between(js::max(issue, pcd), settlement, b, false) / whole;
    // The periods before it, back to the one issue falls in.
    let mut hi = pcd;
    while hi > issue {
        let lo = back(hi);
        total += if issue <= lo { calc as u8 as f64 } else { days_between(issue, hi, b, false) / length(lo, hi) };
        hi = lo;
    }
    finite(par * rate * total / f)
}

/// YIELD(settlement, maturity, rate, pr, redemption, frequency, [basis]): the yield that gives the price.
fn yield_(args: Args, cx: &Cx) -> R<Value> {
    let [s, m, rate, pr, redemption, frequency, basis] = read(args, cx, 6, [0.0; 7])?;
    let b = Bond::dated(s, m, frequency, basis)?;
    check(rate >= 0.0 && pr > 0.0 && redemption > 0.0)?;
    let (p, f) = (b.period(), b.f);
    if p.n == 1.0 {
        // One coupon left: Excel's closed form.
        let paid = pr / 100.0 + p.a / p.e * (rate / f);
        return finite((redemption / 100.0 + rate / f - paid) / paid * (f * p.e / p.rest));
    }
    // Price falls as yield rises: bisect.
    let g = |y: f64| bond_price(&p, rate, y, redemption, f) - pr;
    let (mut lo, mut hi) = (0.0, 1.0);
    if g(lo) < 0.0 {
        return fail(Code::Num); // no yield of 0 or more gives so high a price
    }
    while g(hi) > 0.0 && hi < 1e6 {
        hi *= 2.0;
    }
    for _ in 0..200 {
        if hi - lo <= 1e-15 * js::max(1.0, hi) {
            break;
        }
        let mid = (lo + hi) / 2.0;
        if g(mid) > 0.0 { lo = mid } else { hi = mid }
    }
    finite((lo + hi) / 2.0)
}

/// RATE(nper, pmt, pv, [fv], [type], [guess]): the rate per period, solved as IRR is.
fn rate(args: Args, cx: &Cx) -> R<Value> {
    let [n, pmt, pv, fv, kind, guess] = read(args, cx, 3, [0.0, 0.0, 0.0, 0.0, 0.0, 0.1])?;
    check(n != 0.0)?;
    let t = (kind != 0.0) as u8 as f64;
    let f = |r: f64| {
        if r.abs() < 1e-12 {
            return pv + pmt * n + fv;
        }
        let g1 = growth(r, n);
        pv * (g1 + 1.0) + pmt * (1.0 + r * t) * g1 / r + fv
    };
    let df = |r: f64| {
        let h = 1e-7 * js::max(1.0, r.abs());
        (f(r + h) - f(r - h)) / (2.0 * h)
    };
    let r = solve(f, df, guess)?;
    // A "root" squeezed against -1 is where the formula is undefined, not a rate.
    let size = [pv, fv, pmt * n].iter().fold(1.0, |m, x| js::max(m, x.abs()));
    check(!(r < -1.0 + 1e-6 || f(r).abs() > 1e-6 * size))?;
    Ok(r.into())
}

fn mirr(args: Args, cx: &Cx) -> R<Value> {
    count(args, 3, 3)?;
    let (vs, fr, rr) = (number_list(args[0], &cx.eval(args[0])), cx.number(args[1]), cx.number(args[2]));
    let (vs, fr, rr) = (vs?, fr?, rr?);
    let n = vs.len() as f64;
    let (mut pos, mut neg) = (0.0, 0.0);
    for (i, v) in vs.iter().enumerate() {
        let i = i as f64;
        if *v > 0.0 { pos += v * pow(1.0 + rr, n - 1.0 - i) } else { neg += v / pow(1.0 + fr, i) }
    }
    if pos == 0.0 || neg == 0.0 || n < 2.0 {
        return fail(Code::Div0);
    }
    finite(pow(-pos / neg, 1.0 / (n - 1.0)) - 1.0)
}

/// The cells of a list argument as numbers (XNPV and XIRR take ranges of numbers and dates).
fn cells(v: Value) -> R<Vec<f64>> {
    v.table().cells.iter().map(|x| if matches!(x, Blank) { fail(Code::Value) } else { number(x) }).collect()
}

/// A discounted security's settlement, maturity and basis, checked: its days, and its year's.
fn spans(s: f64, m: f64, basis: f64) -> R<(f64, f64)> {
    let (s, m, b) = (s.floor(), m.floor(), basis.trunc());
    check(s >= 0.0 && s < m && m <= LAST && valid_basis(b))?;
    Ok((days_between(s, m, b, false), year_days(s, m, b)))
}
/// A security that pays its interest at maturity: the days from issue to maturity, from issue to
/// settlement, and from settlement to maturity, each as a part of the year.
fn at_maturity(s: f64, m: f64, i: f64, basis: f64) -> R<[f64; 4]> {
    let (dsm, b) = spans(s, m, basis)?;
    let i = i.floor();
    check(i >= 0.0 && i < s.floor())?;
    let days = |to: f64| days_between(i, to.floor(), basis.trunc(), false);
    Ok([days(m) / b, days(s) / b, dsm, b])
}
/// A treasury bill's days from settlement to maturity.
fn tbill(s: f64, m: f64, x: f64) -> R<f64> {
    let dsm = m.floor() - s.floor();
    check(!(s < 0.0 || x <= 0.0 || dsm <= 0.0 || dsm > 365.0))?;
    Ok(dsm)
}
fn bond(args: Args, cx: &Cx, f: impl Fn(Bond) -> f64) -> R<Value> {
    let [s, m, frequency, basis] = read(args, cx, 3, [0.0; 4])?;
    Ok(f(Bond::dated(s, m, frequency, basis)?).into())
}

pub const LIST: Funs = &[
    ("DB", |args, cx| {
        let [cost, salvage, life, period, month] = read(args, cx, 4, [0.0, 0.0, 0.0, 0.0, 12.0])?;
        let month = month.trunc();
        check(cost >= 0.0 && salvage >= 0.0 && life > 0.0 && period > 0.0 && (1.0..=12.0).contains(&month))?;
        check(period <= life + (month < 12.0) as u8 as f64 && period <= MAX_PERIODS)?;
        if cost == 0.0 {
            return Ok(0.0.into());
        }
        let rate = js::round((1.0 - pow(salvage / cost, 1.0 / life)) * 1000.0) / 1000.0;
        let (mut total, mut dep) = (0.0, 0.0);
        let last = period.trunc().max(1.0); // a part period is truncated, and under 1 is the first, as IronCalc has it
        for p in 1..=last as i64 {
            dep = if p == 1 {
                cost * rate * month / 12.0
            } else if month < 12.0 && p as f64 == life.trunc() + 1.0 {
                (cost - total) * rate * (12.0 - month) / 12.0
            } else {
                (cost - total) * rate
            };
            total += dep;
        }
        finite(dep)
    }),
    ("DDB", |args, cx| {
        let [cost, salvage, life, period, factor] = read(args, cx, 4, [0.0, 0.0, 0.0, 0.0, 2.0])?;
        check(!(cost < 0.0 || salvage < 0.0 || life <= 0.0 || period <= 0.0 || period > life || factor <= 0.0))?;
        finite(decline(cost, salvage, life, js::max(1.0, period), factor)) // a period under 1 is the first, as IronCalc has it
    }),
    ("SYD", |args, cx| {
        let [cost, salvage, life, per] = read(args, cx, 4, [0.0; 4])?;
        check(!(life <= 0.0 || per <= 0.0 || per > life))?;
        finite((cost - salvage) * (life - per + 1.0) * 2.0 / (life * (life + 1.0)))
    }),
    ("VDB", vdb),
    ("IRR", |args, cx| {
        count(args, 1, 2)?;
        let vs = number_list(args[0], &cx.eval(args[0]))?;
        let g = given(args, 1).map_or(Ok(0.1), |a| cx.number(a))?;
        check(both_ways(&vs))?;
        internal_rate(&vs, |i| i as f64, g)
    }),
    ("RATE", rate),
    ("MIRR", mirr),
    ("FVSCHEDULE", |args, cx| {
        count(args, 2, 2)?;
        let mut total = cx.number(args[0])?;
        for x in &cx.table(args[1]).cells {
            match x {
                Blank => {} // a rate of 0
                Num(r) => total *= 1.0 + r,
                _ => return fail(Code::Value), // Excel: "numbers or blank cells; any other value produces #VALUE!"
            }
        }
        finite(total)
    }),
    ("DOLLARDE", |args, cx| {
        let [x, fraction] = read(args, cx, 2, [0.0; 2])?;
        let f = fraction.trunc();
        check(f >= 0.0)?;
        if f == 0.0 {
            return fail(Code::Div0);
        }
        let whole = x.trunc();
        finite(whole + (x - whole) * pow(10.0, math::log10(f).ceil()) / f)
    }),
    ("XNPV", |args, cx| {
        count(args, 3, 3)?;
        let rate = cx.number(args[0])?;
        let (vs, ds) = (cells(cx.eval(args[1])), cells(cx.eval(args[2])));
        let (vs, ds) = (vs?, ds?);
        check(vs.len() == ds.len() && !vs.is_empty() && rate > -1.0)?;
        let d0 = ds[0].floor();
        check(d0 >= 0.0 && ds.iter().all(|d| d.floor() >= d0))?;
        finite(vs.iter().zip(&ds).fold(0.0, |s, (v, d)| s + v / pow(1.0 + rate, (d.floor() - d0) / 365.0)))
    }),
    ("XIRR", |args, cx| {
        count(args, 2, 3)?;
        let (vs, ds) = (cells(cx.eval(args[0])), cells(cx.eval(args[1])));
        let (vs, ds) = (vs?, ds?);
        let g = given(args, 2).map_or(Ok(0.1), |a| cx.number(a))?;
        check(vs.len() == ds.len() && both_ways(&vs))?;
        let d0 = ds[0].floor();
        check(ds.iter().all(|d| d.floor() >= d0))?;
        internal_rate(&vs, |i| (ds[i].floor() - d0) / 365.0, g)
    }),
    // Securities. Settlement and maturity are dates, truncated to whole days.
    ("DISC", |args, cx| {
        let [s, m, pr, redemption, basis] = read(args, cx, 4, [0.0; 5])?;
        check(pr > 0.0 && redemption > 0.0)?;
        let (days, year) = spans(s, m, basis)?;
        finite((redemption - pr) / redemption * (year / days))
    }),
    ("PRICEDISC", |args, cx| {
        let [s, m, discount, redemption, basis] = read(args, cx, 4, [0.0; 5])?;
        check(discount > 0.0 && redemption > 0.0)?;
        let (days, year) = spans(s, m, basis)?;
        finite(redemption - discount * redemption * (days / year))
    }),
    ("TBILLPRICE", |args, cx| {
        let [s, m, discount] = read(args, cx, 3, [0.0; 3])?;
        let p = 100.0 * (1.0 - discount * tbill(s, m, discount)? / 360.0);
        check(p > 0.0)?;
        Ok(p.into())
    }),
    ("TBILLYIELD", |args, cx| {
        let [s, m, pr] = read(args, cx, 3, [0.0; 3])?;
        finite((100.0 - pr) / pr * (360.0 / tbill(s, m, pr)?))
    }),
    ("TBILLEQ", |args, cx| {
        let [s, m, discount] = read(args, cx, 3, [0.0; 3])?;
        let dsm = tbill(s, m, discount)?;
        if dsm <= 182.0 {
            return finite(365.0 * discount / (360.0 - discount * dsm));
        }
        // Over half a year: the bond-equivalent yield, from the quadratic Excel documents.
        let price = 100.0 * (1.0 - discount * dsm / 360.0);
        let (a, b, c) = (dsm / 365.0 / 2.0 - 0.25, dsm / 365.0, (price - 100.0) / price);
        finite((-b + (b * b - 4.0 * a * c).sqrt()) / (2.0 * a))
    }),
    ("ACCRINT", accrint),
    // COUPPCD(settlement, maturity, frequency, [basis]): the coupon date before settlement (or on
    // it); COUPNCD, after it; COUPNUM, how many are paid after it; COUPDAYBS, days since the
    // last; COUPDAYSNC, to the next; COUPDAYS, in the period.
    ("COUPPCD", |a, cx| bond(a, cx, |b| b.coupons().0)),
    ("COUPNCD", |a, cx| bond(a, cx, |b| b.coupons().1)),
    ("COUPNUM", |a, cx| bond(a, cx, |b| b.left() as f64)),
    ("COUPDAYBS", |a, cx| bond(a, cx, |b| b.period().a)),
    ("COUPDAYSNC", |a, cx| bond(a, cx, |b| b.period().dsc)),
    ("COUPDAYS", |args, cx| {
        let [s, m, frequency, basis] = read(args, cx, 3, [0.0; 4])?;
        let b = Bond::new(s, m, frequency, basis)?;
        if b.basis != 1.0 {
            return Ok(b.fixed().into());
        }
        let (prev, next) = b.coupons();
        Ok((next - prev).into())
    }),
    // PRICE(settlement, maturity, rate, yld, redemption, frequency, [basis]): the price per 100 of
    // a bond paying a coupon, at a yield, without the interest accrued.
    ("PRICE", |args, cx| {
        let [s, m, rate, yld, redemption, frequency, basis] = read(args, cx, 6, [0.0; 7])?;
        let b = Bond::dated(s, m, frequency, basis)?;
        check(rate >= 0.0 && yld >= 0.0 && redemption > 0.0)?;
        finite(bond_price(&b.period(), rate, yld, redemption, b.f))
    }),
    ("YIELD", yield_),
    ("DURATION", |a, cx| duration(a, cx, false)),
    ("MDURATION", |a, cx| duration(a, cx, true)),
    // ACCRINTM(issue, settlement, rate, [par], [basis]): the interest of a security that pays at maturity, issue to settlement.
    ("ACCRINTM", |args, cx| {
        let [i, s, rate, par, basis] = read(args, cx, 3, [0.0, 0.0, 0.0, 1000.0, 0.0])?;
        check(rate > 0.0 && par > 0.0)?;
        let (days, year) = spans(i, s, basis)?;
        finite(par * rate * days / year)
    }),
    // INTRATE(settlement, maturity, investment, redemption, [basis]): the interest rate of a fully invested security.
    ("INTRATE", |args, cx| {
        let [s, m, investment, redemption, basis] = read(args, cx, 4, [0.0; 5])?;
        check(investment > 0.0 && redemption > 0.0)?;
        let (days, year) = spans(s, m, basis)?;
        finite((redemption - investment) / investment * (year / days))
    }),
    // RECEIVED(settlement, maturity, investment, discount, [basis]): what a fully invested security pays at maturity.
    ("RECEIVED", |args, cx| {
        let [s, m, investment, discount, basis] = read(args, cx, 4, [0.0; 5])?;
        check(investment > 0.0 && discount > 0.0)?;
        let (days, year) = spans(s, m, basis)?;
        let left = 1.0 - discount * days / year;
        check(left > 0.0)?;
        finite(investment / left)
    }),
    // YIELDDISC(settlement, maturity, pr, redemption, [basis]): the yield of a discounted security.
    ("YIELDDISC", |args, cx| {
        let [s, m, pr, redemption, basis] = read(args, cx, 4, [0.0; 5])?;
        check(pr > 0.0 && redemption > 0.0)?;
        let (days, year) = spans(s, m, basis)?;
        finite((redemption - pr) / pr * (year / days))
    }),
    // PRICEMAT(settlement, maturity, issue, rate, yld, [basis]): the price per 100 of a security that pays its interest at maturity.
    ("PRICEMAT", |args, cx| {
        let [s, m, i, rate, yld, basis] = read(args, cx, 5, [0.0; 6])?;
        check(rate >= 0.0 && yld >= 0.0)?;
        let [dim, a, dsm, year] = at_maturity(s, m, i, basis)?;
        finite((100.0 + dim * rate * 100.0) / (1.0 + dsm / year * yld) - a * rate * 100.0)
    }),
    // YIELDMAT(settlement, maturity, issue, rate, pr, [basis]): the yield of a security that pays its interest at maturity.
    ("YIELDMAT", |args, cx| {
        let [s, m, i, rate, pr, basis] = read(args, cx, 5, [0.0; 6])?;
        check(rate >= 0.0 && pr > 0.0)?;
        let [dim, a, dsm, year] = at_maturity(s, m, i, basis)?;
        let paid = pr / 100.0 + a * rate;
        finite((1.0 + dim * rate - paid) / paid * (year / dsm))
    }),
];
