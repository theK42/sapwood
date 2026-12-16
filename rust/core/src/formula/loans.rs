//! Loans and savings (the last part of core's formula/finance.ts).

use super::finance::{MAX_PERIODS, check, read};
use super::functions::{Args, Cx, Funs, count, finite, number_list};
use super::js::pow;
use super::math;
use super::parse::Code;
use super::precise::growth;
use super::value::*;

/// Money in each period (pmt, at its start if `early`) and at the first (pv): what there is after n. Excel's signs: paid out is negative.
fn future_value(rate: f64, n: f64, pmt: f64, pv: f64, early: bool) -> f64 {
    if rate == 0.0 {
        return -(pv + pmt * n);
    }
    -(pv * pow(1.0 + rate, n) + pmt * (if early { 1.0 + rate } else { 1.0 }) * growth(rate, n) / rate)
}
/// What to pay each period for pv to become -fv after n.
fn payment(rate: f64, n: f64, pv: f64, fv: f64, early: bool) -> f64 {
    if rate == 0.0 {
        return -(pv + fv) / n;
    }
    -(fv * rate / growth(rate, n) - pv * rate / growth(rate, -n)) / if early { 1.0 + rate } else { 1.0 }
}
/// A payment (`payment`'s), and the part of it that's interest. The rest, the principal, grows by the
/// rate each period: worked out so, not from what's left to pay, which loses every digit at high rates.
fn interest(rate: f64, per: f64, n: f64, pv: f64, fv: f64, early: bool) -> (f64, f64) {
    let pmt = payment(rate, n, pv, fv, early);
    if per == 1.0 {
        return (pmt, if early { 0.0 } else { -pv * rate });
    }
    if rate == 0.0 {
        return (pmt, 0.0);
    }
    let grown = if rate > 0.0 { pow(1.0 + rate, per - 1.0 - n) / growth(rate, -n) } else { -pow(1.0 + rate, per - 1.0) / growth(rate, n) };
    (pmt, pmt - (pv + fv) * rate * grown / if early { 1.0 + rate } else { 1.0 })
}
/// CUMIPMT and CUMPRINC: the interest (or the principal) paid from one period to another of a loan.
fn paid(args: Args, cx: &Cx, principal: bool) -> R<Value> {
    let [rate, n, pv, a, b, t] = read(args, cx, 6, [0.0; 6])?;
    let (a, b) = (a.trunc(), b.trunc());
    check(!(rate <= 0.0 || n <= 0.0 || pv <= 0.0 || a < 1.0 || b < a || b > n || (t != 0.0 && t != 1.0) || b - a > MAX_PERIODS))?;
    let (mut sum, mut i) = (0.0, a);
    while i <= b {
        let (pmt, x) = interest(rate, i, n, pv, 0.0, t == 1.0);
        sum += if principal { pmt - x } else { x };
        i += 1.0;
    }
    finite(sum)
}
/// IPMT and PPMT(rate, per, nper, pv, [fv], [type]): a payment's interest, and the rest of it.
fn split(args: Args, cx: &Cx, principal: bool) -> R<Value> {
    let [rate, per, n, pv, fv, kind] = read(args, cx, 4, [0.0; 6])?;
    check(per >= 1.0 && per <= n)?;
    let (pmt, x) = interest(rate, per, n, pv, fv, kind != 0.0);
    finite(if principal { pmt - x } else { x })
}

pub const LIST: Funs = &[
    ("FV", |args, cx| {
        let [rate, n, pmt, pv, kind] = read(args, cx, 3, [0.0; 5])?;
        finite(future_value(rate, n, pmt, pv, kind != 0.0))
    }),
    ("PV", |args, cx| {
        let [rate, n, pmt, fv, kind] = read(args, cx, 3, [0.0; 5])?;
        if rate == 0.0 {
            return finite(-pmt * n - fv);
        }
        finite(pmt * (if kind != 0.0 { 1.0 + rate } else { 1.0 }) * growth(rate, -n) / rate - fv * pow(1.0 + rate, -n))
    }),
    ("PMT", |args, cx| {
        let [rate, n, pv, fv, kind] = read(args, cx, 3, [0.0; 5])?;
        finite(payment(rate, n, pv, fv, kind != 0.0))
    }),
    ("IPMT", |a, cx| split(a, cx, false)),
    ("PPMT", |a, cx| split(a, cx, true)),
    ("CUMIPMT", |a, cx| paid(a, cx, false)),
    ("CUMPRINC", |a, cx| paid(a, cx, true)),
    ("NPER", |args, cx| {
        let [rate, pmt, pv, fv, kind] = read(args, cx, 3, [0.0; 5])?;
        if rate == 0.0 {
            return if pmt == 0.0 { fail(Code::Num) } else { finite(-(pv + fv) / pmt) };
        }
        let each = pmt * if kind != 0.0 { 1.0 + rate } else { 1.0 };
        finite(math::log((each - fv * rate) / (pv * rate + each)) / math::log1p(rate))
    }),
    // NPV(rate, value1, ...): later values discounted by as many periods. Typed-in text that isn't a number is skipped.
    ("NPV", |args, cx| {
        count(args, 2, usize::MAX)?;
        let rate = cx.number(args[0])?;
        let (mut sum, mut t) = (0.0, 0.0);
        for a in &args[1..] {
            let v = cx.eval(a);
            match number_list(a, &v) {
                Ok(xs) => {
                    for x in xs {
                        t += 1.0;
                        sum += x / pow(1.0 + rate, t);
                    }
                }
                Err(_) if matches!(v, Value::One(Scalar::Text(_))) => {}
                Err(e) => return Err(e),
            }
        }
        if rate == -1.0 { fail(Code::Div0) } else { finite(sum) }
    }),
    // ISPMT(rate, per, nper, pv): the interest in a period of a loan paid back in equal parts.
    ("ISPMT", |args, cx| {
        let [rate, per, n, pv] = read(args, cx, 4, [0.0; 4])?;
        if n == 0.0 { fail(Code::Div0) } else { finite(pv * rate * (per / n - 1.0)) }
    }),
    ("SLN", |args, cx| {
        let [cost, salvage, life] = read(args, cx, 3, [0.0; 3])?;
        if life == 0.0 { fail(Code::Div0) } else { finite((cost - salvage) / life) }
    }),
    ("EFFECT", |args, cx| {
        let [rate, n] = read(args, cx, 2, [0.0; 2])?;
        check(rate > 0.0 && n >= 1.0)?;
        finite(growth(rate / n.trunc(), n.trunc()))
    }),
    ("NOMINAL", |args, cx| {
        let [rate, n] = read(args, cx, 2, [0.0; 2])?;
        check(rate > 0.0 && n >= 1.0)?;
        finite(growth(rate, 1.0 / n.trunc()) * n.trunc())
    }),
    ("RRI", |args, cx| {
        let [n, pv, fv] = read(args, cx, 3, [0.0; 3])?;
        check(n > 0.0 && pv != 0.0)?;
        finite(pow(fv / pv, 1.0 / n) - 1.0)
    }),
    ("PDURATION", |args, cx| {
        let [rate, pv, fv] = read(args, cx, 3, [0.0; 3])?;
        check(rate > 0.0 && pv > 0.0 && fv > 0.0)?;
        finite((math::log(fv) - math::log(pv)) / math::log1p(rate))
    }),
    // DOLLARFR(price, fraction): 1.125 in sixteenths is 1.02, one and 2/16.
    ("DOLLARFR", |args, cx| {
        let [x, fraction] = read(args, cx, 2, [0.0; 2])?;
        let f = fraction.trunc();
        check(f >= 0.0)?;
        if f == 0.0 {
            return fail(Code::Div0);
        }
        let whole = x.trunc();
        finite(whole + (x - whole) * f / pow(10.0, math::log10(f).ceil()))
    }),
];
