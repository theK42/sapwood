//! Excel's mathematical and engineering functions (core's formula/maths.ts): trigonometry,
//! rounding to multiples, whole numbers, sums of squares, bits, number bases and Roman numerals.

use super::convert::convert;
use super::functions::{Args, Cx, Funs, all_numbers, count, finite, given, num1, optional, two};
use super::parse::Code;
use super::precise::gammafn;
use super::value::*;
use super::{js, math};
use crate::text::{js_trim, units};
use Scalar::{Blank, Bool};
use std::f64::consts::PI;

/// One over a function that is 0 at 0.
fn over(args: Args, cx: &Cx, f: fn(f64) -> f64) -> R<Value> {
    count(args, 1, 1)?;
    let x = cx.number(args[0])?;
    if x == 0.0 { fail(Code::Div0) } else { finite(1.0 / f(x)) }
}
/// 15 digits, as Excel keeps: 7 * 0.2 is 1.4, not 1.4000000000000001.
fn tidy(x: f64) -> f64 {
    js::precise(x, 15)
}

/// CEILING.MATH, FLOOR.MATH and the rest(x, [step], [mode]): to a multiple of step, up or down; with a mode, below 0 the other way.
fn to_multiple(args: Args, cx: &Cx, up: bool, max: usize) -> R<Value> {
    count(args, 1, max)?;
    let (x, step, mode) = (cx.number(args[0]), optional(args, cx, 1, 1.0), optional(args, cx, 2, 0.0));
    let (x, step, mode) = (x?, step?, mode?);
    if x == 0.0 || step == 0.0 {
        return Ok(0.0.into());
    }
    let n = x / step.abs();
    finite(tidy(if up != (mode != 0.0 && x < 0.0) { n.ceil() } else { n.floor() } * step.abs()))
}

const WHOLE: f64 = 9007199254740992.0; // 2^53
/// Whole numbers from 0 up of a list, or #NUM!.
fn wholes(args: Args, cx: &Cx) -> R<Vec<f64>> {
    let ns: Vec<f64> = all_numbers(args, cx)?.into_iter().map(f64::trunc).collect();
    if ns.iter().any(|n| *n < 0.0 || *n >= WHOLE) { fail(Code::Num) } else { Ok(ns) }
}
fn gcd(mut a: f64, mut b: f64) -> f64 {
    while b != 0.0 {
        (a, b) = (b, a % b);
    }
    a
}

const BITS48: f64 = 281474976710656.0;
fn whole48(x: f64) -> R<u64> {
    if x.fract() == 0.0 && (0.0..BITS48).contains(&x) { Ok(x as u64) } else { fail(Code::Num) }
}
/// Two whole numbers below 2^48, as bits.
fn bits(args: Args, cx: &Cx, f: fn(u64, u64) -> u64) -> R<Value> {
    let (a, b) = two(args, cx)?;
    Ok((f(whole48(a)?, whole48(b)?) as f64).into())
}
/// A number's bits moved left (right, if negative).
fn shift(args: Args, cx: &Cx, way: f64) -> R<Value> {
    let (x, by) = two(args, cx)?;
    let n = by.trunc() * way;
    whole48(x)?;
    if n.abs() > 53.0 {
        return fail(Code::Num);
    }
    let r = if n < 0.0 { (x / js::pow(2.0, -n)).floor() } else { x * js::pow(2.0, n) };
    if r < BITS48 { Ok(r.into()) } else { fail(Code::Num) }
}

// ---------------------------------------------------------------- number bases

/// Half of what a base's 10 digits hold: from there up, they're negative (two's complement).
fn half(base: u32) -> f64 {
    match base {
        2 => 512.0,
        8 => 536870912.0,
        _ => 549755813888.0,
    }
}
/// The number some text is in a base up to 36; None if it isn't one.
fn digits(t: &str, base: u32) -> Option<f64> {
    let upper = t.to_uppercase();
    upper.chars().try_fold(0.0, |n, c| c.to_digit(36).filter(|d| *d < base).map(|d| n * base as f64 + d as f64))
}
/// The number a text of up to 10 digits in a base is: negative when its first bit is set.
fn from_base(args: Args, cx: &Cx, base: u32, max: usize) -> R<f64> {
    count(args, 1, max)?;
    let t = match cx.scalar(args[0]) {
        Blank => "0".into(),
        v => v.to_text()?,
    };
    if !(1..=10).contains(&units(&t)) {
        return fail(Code::Num);
    }
    let n = digits(&t, base).ok_or(Code::Num)?;
    Ok(if n >= half(base) { n - 2.0 * half(base) } else { n })
}
/// A number in a base, with zeros before it to fill `places`; a negative one in all 10 digits.
fn to_base(n: f64, base: u32, args: Args, cx: &Cx) -> R<Value> {
    let places = args.get(1).map(|a| cx.number(a)).transpose()?;
    if n < -half(base) || n >= half(base) || places.is_some_and(|p| !(1.0..=10.0).contains(&p)) {
        return fail(Code::Num);
    }
    let t = js::in_base(if n < 0.0 { n + 2.0 * half(base) } else { n }, base).to_uppercase();
    match places {
        Some(p) if n >= 0.0 => {
            let p = p.trunc() as usize;
            if t.len() > p { fail(Code::Num) } else { Ok(format!("{t:0>p$}").into()) }
        }
        _ => Ok(t.into()),
    }
}
fn rebase(args: Args, cx: &Cx, from: u32, to: u32) -> R<Value> {
    to_base(from_base(args, cx, from, 2)?, to, args, cx)
}
fn from_decimal(args: Args, cx: &Cx, to: u32) -> R<Value> {
    count(args, 1, 2)?;
    to_base(cx.number(args[0])?.trunc(), to, args, cx)
}

// ---------------------------------------------------------------- Roman numerals

const ROMAN: [(char, u32); 7] = [('M', 1000), ('D', 500), ('C', 100), ('L', 50), ('X', 10), ('V', 5), ('I', 1)];
/// A number from 0 to 3999 in Roman numerals: the classic form 0, to 4, which takes away as much as it can (499 is ID).
fn roman(mut n: u32, form: u32) -> String {
    let mut out = String::new();
    for at in (0..7).step_by(2) {
        let digit = n / ROMAN[at].1;
        if digit % 5 == 4 {
            let from = if digit == 4 { at - 1 } else { at - 2 };
            let mut less = at;
            for _ in 0..form {
                if less >= 6 || ROMAN[from].1 - ROMAN[less + 1].1 > n {
                    break;
                }
                less += 1;
            }
            out.extend([ROMAN[less].0, ROMAN[from].0]);
            n -= ROMAN[from].1 - ROMAN[less].1;
        } else {
            if digit > 4 {
                out.push(ROMAN[at - 1].0);
            }
            (0..digit % 5).for_each(|_| out.push(ROMAN[at].0));
            n %= ROMAN[at].1;
        }
    }
    out
}

pub const LIST: Funs = &[
    ("PI", |args, _| count(args, 0, 0).map(|_| PI.into())),
    ("SIN", |a, cx| num1(a, cx, math::sin)),
    ("COS", |a, cx| num1(a, cx, math::cos)),
    ("TAN", |a, cx| num1(a, cx, math::tan)),
    ("ASIN", |a, cx| num1(a, cx, math::asin)),
    ("ACOS", |a, cx| num1(a, cx, math::acos)),
    ("ATAN", |a, cx| num1(a, cx, math::atan)),
    ("SINH", |a, cx| num1(a, cx, math::sinh)),
    ("COSH", |a, cx| num1(a, cx, math::cosh)),
    ("ASINH", |a, cx| num1(a, cx, math::asinh)),
    ("ACOSH", |a, cx| num1(a, cx, math::acosh)),
    ("ATANH", |a, cx| num1(a, cx, math::atanh)),
    ("ACOTH", |a, cx| num1(a, cx, |x| math::atanh(1.0 / x))),
    ("FISHER", |a, cx| num1(a, cx, math::atanh)),
    ("SEC", |a, cx| num1(a, cx, |x| 1.0 / math::cos(x))),
    ("SECH", |a, cx| num1(a, cx, |x| 1.0 / math::cosh(x))),
    ("CSC", |a, cx| over(a, cx, math::sin)),
    ("CSCH", |a, cx| over(a, cx, math::sinh)),
    ("COT", |a, cx| over(a, cx, math::tan)),
    ("DEGREES", |a, cx| num1(a, cx, |x| x * 180.0 / PI)),
    ("RADIANS", |a, cx| num1(a, cx, |x| x * PI / 180.0)),
    ("SIGN", |a, cx| num1(a, cx, js::sign)),
    ("SQRTPI", |a, cx| num1(a, cx, |x| (x * PI).sqrt())),
    ("LOG10", |a, cx| num1(a, cx, |x| if x <= 0.0 { f64::NAN } else { math::log10(x) })),
    // LOG(x, [base]): exact for powers of 10 and 2, whose logarithms have their own functions.
    ("LOG", |args, cx| {
        count(args, 1, 2)?;
        let x = cx.number(args[0])?;
        let base = args.get(1).map_or(Ok(10.0), |a| cx.number(a))?;
        if x <= 0.0 || base <= 0.0 {
            return fail(Code::Num);
        }
        if base == 1.0 {
            return fail(Code::Div0);
        }
        finite(if base == 10.0 {
            math::log10(x)
        } else if base == 2.0 {
            math::log2(x)
        } else {
            math::log(x) / math::log(base)
        })
    }),
    // EVEN and ODD: away from 0.
    ("EVEN", |a, cx| num1(a, cx, |x| js::sign(x) * (x.abs() / 2.0).ceil() * 2.0)),
    ("ODD", |a, cx| num1(a, cx, |x| (if x < 0.0 { -1.0 } else { 1.0 }) * (js::max(0.0, ((x.abs() - 1.0) / 2.0).ceil()) * 2.0 + 1.0))),
    ("MROUND", |args, cx| {
        let (x, m) = two(args, cx)?;
        if x * m == 0.0 {
            return Ok(0.0.into());
        }
        if x * m < 0.0 { fail(Code::Num) } else { finite(tidy(js::round(x / m) * m)) }
    }),
    ("CEILING.MATH", |a, cx| to_multiple(a, cx, true, 3)),
    ("FLOOR.MATH", |a, cx| to_multiple(a, cx, false, 3)),
    ("CEILING.PRECISE", |a, cx| to_multiple(a, cx, true, 2)),
    ("ISO.CEILING", |a, cx| to_multiple(a, cx, true, 2)),
    ("FLOOR.PRECISE", |a, cx| to_multiple(a, cx, false, 2)),
    ("QUOTIENT", |args, cx| {
        let (a, b) = two(args, cx)?;
        if b == 0.0 { fail(Code::Div0) } else { finite((a / b).trunc()) }
    }),
    ("DELTA", |args, cx| {
        count(args, 1, 2)?;
        let a = cx.number(args[0])?;
        Ok(((a == args.get(1).map_or(Ok(0.0), |a| cx.number(a))?) as u8 as f64).into())
    }),
    ("GESTEP", |args, cx| {
        count(args, 1, 2)?;
        let a = cx.number(args[0])?;
        Ok(((a >= args.get(1).map_or(Ok(0.0), |a| cx.number(a))?) as u8 as f64).into())
    }),
    ("FACT", |a, cx| num1(a, cx, |x| if x.trunc() < 0.0 { f64::NAN } else { gammafn(x.trunc() + 1.0) })),
    // FACTDOUBLE(n): n (n - 2) (n - 4) ...
    ("FACTDOUBLE", |args, cx| {
        count(args, 1, 1)?;
        let n = cx.number(args[0])?.trunc();
        if !(-1.0..=300.0).contains(&n) {
            return fail(Code::Num); // 301!! is past the largest number
        }
        let (mut r, mut i) = (1.0, if n % 2.0 == 0.0 { 2.0 } else { 1.0 });
        while i <= n {
            r *= i;
            i += 2.0;
        }
        finite(r)
    }),
    ("PERMUTATIONA", |args, cx| {
        let (n, k) = two(args, cx)?;
        let (n, k) = (n.trunc(), k.trunc());
        if n < 0.0 || k < 0.0 { fail(Code::Num) } else { finite(js::pow(n, k)) }
    }),
    ("GCD", |a, cx| Ok(wholes(a, cx)?.into_iter().fold(0.0, gcd).into())),
    ("LCM", |a, cx| {
        let r = wholes(a, cx)?.into_iter().fold(1.0, |a, b| if a == 0.0 || b == 0.0 { 0.0 } else { a / gcd(a, b) * b });
        if r < WHOLE { Ok(r.into()) } else { fail(Code::Num) }
    }),
    ("SUMSQ", |a, cx| finite(all_numbers(a, cx)?.iter().fold(0.0, |s, x| s + x * x))),
    ("BITAND", |a, cx| bits(a, cx, |a, b| a & b)),
    ("BITOR", |a, cx| bits(a, cx, |a, b| a | b)),
    ("BITXOR", |a, cx| bits(a, cx, |a, b| a ^ b)),
    ("BITLSHIFT", |a, cx| shift(a, cx, 1.0)),
    ("BITRSHIFT", |a, cx| shift(a, cx, -1.0)),
    ("BIN2DEC", |a, cx| from_base(a, cx, 2, 1).map(Value::from)),
    ("OCT2DEC", |a, cx| from_base(a, cx, 8, 1).map(Value::from)),
    ("HEX2DEC", |a, cx| from_base(a, cx, 16, 1).map(Value::from)),
    ("DEC2BIN", |a, cx| from_decimal(a, cx, 2)),
    ("DEC2OCT", |a, cx| from_decimal(a, cx, 8)),
    ("DEC2HEX", |a, cx| from_decimal(a, cx, 16)),
    ("BIN2OCT", |a, cx| rebase(a, cx, 2, 8)),
    ("BIN2HEX", |a, cx| rebase(a, cx, 2, 16)),
    ("OCT2BIN", |a, cx| rebase(a, cx, 8, 2)),
    ("OCT2HEX", |a, cx| rebase(a, cx, 8, 16)),
    ("HEX2BIN", |a, cx| rebase(a, cx, 16, 2)),
    ("HEX2OCT", |a, cx| rebase(a, cx, 16, 8)),
    // BASE(number, radix, [length]): in a base up to 36, with zeros before it up to a length.
    ("BASE", |args, cx| {
        count(args, 2, 3)?;
        let (n, radix) = (cx.number(args[0])?.trunc(), cx.number(args[1])?.trunc());
        let length = args.get(2).map_or(Ok(0.0), |a| cx.number(a))?.trunc();
        if !(0.0..WHOLE).contains(&n) || !(2.0..=36.0).contains(&radix) || !(0.0..=255.0).contains(&length) {
            return fail(Code::Num);
        }
        Ok(format!("{:0>1$}", js::in_base(n, radix as u32).to_uppercase(), length as usize).into())
    }),
    // DECIMAL(text, radix): the number that text is in a base up to 36.
    ("DECIMAL", |args, cx| {
        count(args, 2, 2)?;
        let (t, r) = (cx.text(args[0]), cx.number(args[1]));
        let (t, radix) = (t?, r?.trunc());
        if units(&t) > 255 {
            return fail(Code::Value);
        }
        if !(2.0..=36.0).contains(&radix) {
            return fail(Code::Num);
        }
        finite(digits(js_trim(&t), radix as u32).ok_or(Code::Num)?)
    }),
    // ROMAN(number, [form]): form 0 (or TRUE) is the classic one, up to 4 (or FALSE), the shortest.
    ("ROMAN", |args, cx| {
        count(args, 1, 2)?;
        let n = cx.number(args[0]);
        let form = match given(args, 1).map(|a| cx.scalar(a)) {
            None => Ok(0.0),
            Some(Bool(b)) => Ok(if b { 0.0 } else { 4.0 }),
            Some(v) => v.to_number(),
        };
        let (n, form) = (n?, form?.trunc());
        if n < 0.0 || n.trunc() > 3999.0 || !(0.0..=4.0).contains(&form) { fail(Code::Value) } else { Ok(roman(n as u32, form as u32).into()) }
    }),
    // ARABIC(text): the number some Roman numerals are, each one before a larger taken away.
    ("ARABIC", |args, cx| {
        count(args, 1, 1)?;
        let t = js_trim(&cx.text(args[0])?).to_uppercase();
        if t == "-" || units(&t) > 255 {
            return fail(Code::Value);
        }
        let (mut total, mut last) = (0.0, 0);
        for c in t.strip_prefix('-').unwrap_or(&t).chars().rev() {
            let x = ROMAN.iter().find(|r| r.0 == c).ok_or(Code::Value)?.1;
            total += if x < last { -(x as f64) } else { x as f64 };
            last = last.max(x);
        }
        Ok(if t.starts_with('-') && total != 0.0 { -total } else { total }.into())
    }),
    // CONVERT(number, from_unit, to_unit).
    ("CONVERT", |args, cx| {
        count(args, 3, 3)?;
        let (x, from, to) = (cx.number(args[0]), cx.text(args[1]), cx.text(args[2]));
        finite(convert(x?, &from?, &to?).ok_or(Code::Na)?)
    }),
];
