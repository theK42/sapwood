//! Excel's complex-number functions (IMSUM, IMSIN, COMPLEX, ...): core's formula/complex.ts. A
//! complex number is text, "3-4i" or "2.5j"; a plain number is a real one.

use super::functions::{Args, Cx, Funs, count, finite};
use super::parse::Code;
use super::value::*;
use super::{js, math};
use crate::text::js_trim;
use Scalar::{Bad, Blank, Bool, Num, Text};

/// A real part and an imaginary one.
type Z = (f64, f64);
/// "i" or "j", as written; None for a number with no imaginary part written.
type Unit = Option<char>;

/// A number at the start of text, without a sign: what's read, and what's after it.
fn number(s: &str) -> Option<(f64, &str)> {
    let n = s.bytes().take_while(|c| c.is_ascii_digit() || b".eE+-".contains(c)).count();
    (1..=n).rev().find(|&i| !s.starts_with(['+', '-']) && js::is_decimal(&s[..i])).map(|i| (js::number(&s[..i]), &s[i..]))
}
/// A sign at the start of text, if there is one.
fn sign(s: &str) -> (Option<f64>, &str) {
    match s.as_bytes().first() {
        Some(b'-') => (Some(-1.0), &s[1..]),
        Some(b'+') => (Some(1.0), &s[1..]),
        _ => (None, s),
    }
}
/// The rest of a number's text, its `i` or `j`.
fn unit(s: &str) -> Option<char> {
    match s {
        "i" => Some('i'),
        "j" => Some('j'),
        _ => None,
    }
}
/// a, a+bi, a-i, bi, -i
fn read(t: &str) -> Option<(Z, Unit)> {
    let (s, rest) = sign(t);
    let s = s.unwrap_or(1.0);
    let Some((a, rest)) = number(rest) else { return unit(rest).map(|u| ((0.0, s), Some(u))) };
    if rest.is_empty() {
        return Some(((s * a, 0.0), None));
    }
    if let Some(u) = unit(rest) {
        return Some(((0.0, s * a), Some(u)));
    }
    let (Some(s2), rest) = sign(rest) else { return None };
    let (b, rest) = number(rest).unwrap_or((1.0, rest));
    unit(rest).map(|u| ((s * a, s2 * b), Some(u)))
}

/// A complex number from a value: text as Excel writes them, or a number.
fn parse(v: &Scalar) -> R<(Z, Unit)> {
    match v {
        Bad(e) => Err(e.clone()),
        Blank => Ok(((0.0, 0.0), None)),
        Num(n) => Ok(((*n, 0.0), None)),
        Bool(_) => fail(Code::Value),
        Text(t) if js_trim(t).is_empty() => Ok(((0.0, 0.0), None)),
        Text(t) => read(js_trim(t)).ok_or(Code::Num.into()),
    }
}

/// Each argument as a complex number, and the unit they use; ranges give every cell that isn't
/// blank. Mixed i and j is #VALUE!.
fn many(args: Args, cx: &Cx, ranges: bool) -> R<(Vec<Z>, char)> {
    let (mut out, mut unit, mut mixed) = (Vec::new(), None, false);
    let mut add = |v: &Scalar| -> R<()> {
        let (z, u) = parse(v)?;
        out.push(z);
        mixed |= u.is_some() && unit.is_some() && u != unit;
        unit = unit.or(u);
        Ok(())
    };
    for a in args {
        match cx.eval(a) {
            Value::Array(a) if ranges => a.rows.cells.iter().filter(|x| !matches!(x, Blank)).try_for_each(&mut add)?,
            v => add(&v.scalar())?,
        }
    }
    if mixed { fail(Code::Value) } else { Ok((out, unit.unwrap_or('i'))) }
}

/// A number as Excel writes it inside a complex number: 15 significant digits, as it turns numbers into text (1E-44).
fn fmt(x: f64) -> String {
    js::show(js::precise(x, 15)).to_uppercase()
}

/// A complex result as Excel writes it: "3-4i", "i", "-2.5i", "7", "0".
fn text((re, im): Z, unit: char) -> R<Value> {
    if !re.is_finite() || !im.is_finite() {
        return fail(Code::Num);
    }
    let (r, i) = (js::precise(re, 15), js::precise(im, 15));
    if i == 0.0 {
        return Ok(fmt(r).into());
    }
    let mag = if i.abs() == 1.0 { String::new() } else { fmt(i.abs()) };
    Ok(match (r == 0.0, i < 0.0) {
        (true, false) => format!("{mag}{unit}"),
        (true, true) => format!("-{mag}{unit}"),
        (false, neg) => format!("{}{}{mag}{unit}", fmt(r), if neg { '-' } else { '+' }),
    }
    .into())
}

fn mul((a, b): Z, (c, d): Z) -> Z {
    (a * c - b * d, a * d + b * c)
}
fn div((a, b): Z, (c, d): Z) -> Option<Z> {
    let den = c * c + d * d;
    if den == 0.0 { None } else { Some(((a * c + b * d) / den, (b * c - a * d) / den)) }
}
fn sin((a, b): Z) -> Z {
    (math::sin(a) * math::cosh(b), math::cos(a) * math::sinh(b))
}
fn cos((a, b): Z) -> Z {
    (math::cos(a) * math::cosh(b), -math::sin(a) * math::sinh(b))
}
fn sinh((a, b): Z) -> Z {
    (math::sinh(a) * math::cos(b), math::cosh(a) * math::sin(b))
}
fn cosh((a, b): Z) -> Z {
    (math::cosh(a) * math::cos(b), math::sinh(a) * math::sin(b))
}
/// A logarithm: its real part, `log` of the modulus, and the angle over `ln`.
fn ln(z: Z, log: fn(f64) -> f64, ln: f64) -> Option<Z> {
    if z == (0.0, 0.0) { None } else { Some((log(math::hypot(z.0, z.1)), math::atan2(z.1, z.0) / ln)) }
}
fn pow((a, b): Z, n: f64) -> Option<Z> {
    if a == 0.0 && b == 0.0 {
        return if n > 0.0 { Some((0.0, 0.0)) } else { None };
    }
    let (r, t) = (js::pow(math::hypot(a, b), n), math::atan2(b, a) * n);
    Some((r * math::cos(t), r * math::sin(t)))
}

/// A function of one complex number, giving one.
fn unary(args: Args, cx: &Cx, f: impl Fn(Z) -> Option<Z>) -> R<Value> {
    count(args, 1, 1)?;
    let (zs, unit) = many(args, cx, false)?;
    text(f(zs[0]).ok_or(Code::Num)?, unit)
}
/// A function of one complex number, giving a real one.
fn real(args: Args, cx: &Cx, f: impl Fn(Z) -> R<f64>) -> R<Value> {
    count(args, 1, 1)?;
    finite(f(many(args, cx, false)?.0[0])?)
}
fn recip(z: Z) -> Option<Z> {
    div((1.0, 0.0), z)
}

pub const LIST: Funs = &[
    ("COMPLEX", |args, cx| {
        count(args, 2, 3)?;
        let (re, im) = (cx.number(args[0]), cx.number(args[1]));
        let (re, im) = (re?, im?);
        let unit = match &*args.get(2).map_or(Ok("i".into()), |a| cx.text(a))? {
            "i" | "" => 'i',
            "j" => 'j',
            _ => return fail(Code::Value),
        };
        text((re, im), unit)
    }),
    ("IMREAL", |a, cx| real(a, cx, |z| Ok(z.0))),
    ("IMAGINARY", |a, cx| real(a, cx, |z| Ok(z.1))),
    ("IMABS", |a, cx| real(a, cx, |z| Ok(math::hypot(z.0, z.1)))),
    ("IMARGUMENT", |a, cx| real(a, cx, |z| if z == (0.0, 0.0) { fail(Code::Div0) } else { Ok(math::atan2(z.1, z.0)) })),
    ("IMCONJUGATE", |a, cx| unary(a, cx, |z| Some((z.0, -z.1)))),
    ("IMEXP", |a, cx| unary(a, cx, |(a, b)| Some((math::exp(a) * math::cos(b), math::exp(a) * math::sin(b))))),
    ("IMLN", |a, cx| unary(a, cx, |z| ln(z, math::log, 1.0))),
    // The real part straight from log10 and log2 of the modulus: ln(100) / ln(2) is a unit off in the 15th digit.
    ("IMLOG10", |a, cx| unary(a, cx, |z| ln(z, math::log10, std::f64::consts::LN_10))),
    ("IMLOG2", |a, cx| unary(a, cx, |z| ln(z, math::log2, std::f64::consts::LN_2))),
    ("IMSQRT", |a, cx| unary(a, cx, |z| pow(z, 0.5))),
    ("IMSIN", |a, cx| unary(a, cx, |z| Some(sin(z)))),
    ("IMCOS", |a, cx| unary(a, cx, |z| Some(cos(z)))),
    ("IMTAN", |a, cx| unary(a, cx, |z| div(sin(z), cos(z)))),
    ("IMCOT", |a, cx| unary(a, cx, |z| div(cos(z), sin(z)))),
    ("IMSEC", |a, cx| unary(a, cx, |z| recip(cos(z)))),
    ("IMCSC", |a, cx| unary(a, cx, |z| recip(sin(z)))),
    ("IMSINH", |a, cx| unary(a, cx, |z| Some(sinh(z)))),
    ("IMCOSH", |a, cx| unary(a, cx, |z| Some(cosh(z)))),
    ("IMSECH", |a, cx| unary(a, cx, |z| recip(cosh(z)))),
    ("IMCSCH", |a, cx| unary(a, cx, |z| recip(sinh(z)))),
    ("IMPOWER", |args, cx| {
        count(args, 2, 2)?;
        let (zs, n) = (many(&args[..1], cx, false), cx.number(args[1]));
        let ((zs, unit), n) = (zs?, n?);
        text(pow(zs[0], n).ok_or(Code::Num)?, unit)
    }),
    ("IMDIV", |args, cx| {
        count(args, 2, 2)?;
        let (zs, unit) = many(args, cx, false)?;
        text(div(zs[0], zs[1]).ok_or(Code::Num)?, unit)
    }),
    ("IMSUB", |args, cx| {
        count(args, 2, 2)?;
        let (zs, unit) = many(args, cx, false)?;
        text((zs[0].0 - zs[1].0, zs[0].1 - zs[1].1), unit)
    }),
    ("IMSUM", |args, cx| {
        count(args, 1, usize::MAX)?;
        let (zs, unit) = many(args, cx, true)?;
        text(zs.iter().fold((0.0, 0.0), |s, z| (s.0 + z.0, s.1 + z.1)), unit)
    }),
    ("IMPRODUCT", |args, cx| {
        count(args, 1, usize::MAX)?;
        let (zs, unit) = many(args, cx, true)?;
        text(zs.into_iter().fold((1.0, 0.0), mul), unit)
    }),
];
