//! The older text functions: FIND, SEARCH, SUBSTITUTE, TEXTJOIN, VALUE and the rest (the last
//! part of core's formula/text.ts).

use super::bind::Bound;
use super::functions::{Args, Cx, Funs, Wild, count, text1};
use super::js;
use super::parse::Code;
use super::textfns::delimiters;
use super::value::*;
use crate::text::{self, js_space};
use Scalar::{Bad, Bool, Text};

/// What Windows' character set, which CHAR and CODE go by, has at 128 to 159; the rest are Unicode's.
const CP1252: &str = "\u{20ac}\u{81}\u{201a}\u{192}\u{201e}\u{2026}\u{2020}\u{2021}\u{2c6}\u{2030}\u{160}\u{2039}\u{152}\u{8d}\u{17d}\u{8f}\u{90}\u{2018}\u{2019}\u{201c}\u{201d}\u{2022}\u{2013}\u{2014}\u{2dc}\u{2122}\u{161}\u{203a}\u{153}\u{9d}\u{17e}\u{178}";
/// The most characters a cell holds.
const MAX_TEXT: f64 = 32767.0;

/// A whole number from an argument.
fn whole(cx: &Cx, a: &Bound) -> R<f64> {
    cx.number(a).map(f64::trunc)
}
/// FIND and SEARCH(find, within, [start]): where it is, from 1. SEARCH ignores case and takes wildcards.
fn position(args: Args, cx: &Cx, wild: bool) -> R<Value> {
    count(args, 2, 3)?;
    let (what, within, start) = (cx.text(args[0]), cx.text(args[1]), args.get(2).map_or(Ok(1.0), |a| whole(cx, a)));
    let (what, within, start) = (what?, within?, start?);
    if start < 1.0 || start > text::units(&within) as f64 + 1.0 {
        return fail(Code::Value);
    }
    if what.is_empty() {
        return Ok(start.into());
    }
    let from = start as usize - 1;
    let at = if wild { Wild::find(&what, &within, from) } else { text::index_of(&within, &what, from) };
    Ok(((at.ok_or(Code::Value)? + 1) as f64).into())
}
/// TEXTJOIN(delimiter, ignore_empty, ...): an array of delimiters is used in turn.
fn text_join(args: Args, cx: &Cx) -> R<Value> {
    count(args, 3, usize::MAX)?;
    let (ds, skip) = (delimiters(cx.eval(args[0])), cx.bool(args[1]));
    let (ds, skip) = (ds?, skip?);
    let (mut out, mut n) = (String::new(), 0);
    for a in &args[2..] {
        for x in &cx.table(a).cells {
            let t = x.to_text()?;
            if skip && t.is_empty() {
                continue;
            }
            if n > 0 {
                out.push_str(&ds[(n - 1) % ds.len()]);
            }
            out.push_str(&t);
            n += 1;
        }
    }
    Ok(out.into())
}
/// Text with a currency sign, thousands or a % as a number: "$1,234.5", "-12%".
fn written(s: &str) -> Option<f64> {
    let s = text::js_trim(s);
    let (minus, s) = (s.starts_with('-'), s.strip_prefix(['-', '+']).unwrap_or(s));
    let s = s.strip_prefix(['$', '\u{20ac}', '\u{a3}']).unwrap_or(s).trim_start_matches(js_space);
    let (parts, s) = s.strip_suffix('%').map_or((1.0, s), |s| (100.0, s.trim_end_matches(js_space)));
    let (units, rest) = s.split_once('.').unwrap_or((s, ""));
    let digit = |c: char| c.is_ascii_digit();
    if units.starts_with(',') || !units.chars().all(|c| c == ',' || digit(c)) || !rest.chars().all(digit) || !s.contains(digit) {
        return None;
    }
    let x = js::number(&s.replace(',', "")) / parts;
    Some(if minus { -x } else { x })
}

pub const LIST: Funs = &[
    ("CHAR", |args, cx| {
        count(args, 1, 1)?;
        let n = whole(cx, args[0])?;
        if !(1.0..=255.0).contains(&n) {
            return fail(Code::Value);
        }
        let windows = if n < 160.0 { CP1252.chars().nth((n as usize).wrapping_sub(128)) } else { None };
        Ok(windows.unwrap_or(n as u8 as char).to_string().into())
    }),
    ("CODE", |args, cx| {
        count(args, 1, 1)?;
        let c = cx.text(args[0])?.chars().next().ok_or(Code::Value)?;
        Ok(CP1252.chars().position(|x| x == c).map_or(c as u32 as f64, |i| i as f64 + 128.0).into())
    }),
    ("UNICHAR", |args, cx| {
        count(args, 1, 1)?;
        let n = whole(cx, args[0])?;
        let c = if (1.0..=1114111.0).contains(&n) { char::from_u32(n as u32) } else { None };
        Ok(c.ok_or(Code::Value)?.to_string().into())
    }),
    ("UNICODE", |args, cx| {
        count(args, 1, 1)?;
        Ok((cx.text(args[0])?.chars().next().ok_or(Code::Value)? as u32 as f64).into())
    }),
    // CLEAN(text): without its control characters.
    ("CLEAN", |a, cx| text1(a, cx, |s| s.replace(|c| c < ' ', "").into())),
    ("EXACT", |args, cx| {
        count(args, 2, 2)?;
        let (a, b) = (cx.text(args[0]), cx.text(args[1]));
        Ok((a? == b?).into())
    }),
    ("FIND", |a, cx| position(a, cx, false)),
    ("SEARCH", |a, cx| position(a, cx, true)),
    ("REPT", |args, cx| {
        count(args, 2, 2)?;
        let (t, n) = (cx.text(args[0]), whole(cx, args[1]));
        let (t, n) = (t?, n?);
        if n < 0.0 || text::units(&t) as f64 * n > MAX_TEXT {
            return fail(Code::Value);
        }
        Ok(if t.is_empty() { String::new() } else { t.repeat(n as usize) }.into())
    }),
    // REPLACE(text, start, count, new): some characters by place.
    ("REPLACE", |args, cx| {
        count(args, 4, 4)?;
        let (t, start, n, by) = (cx.text(args[0]), whole(cx, args[1]), whole(cx, args[2]), cx.text(args[3]));
        let (t, start, n, by) = (t?, start?, n?, by?);
        if start < 1.0 || n < 0.0 {
            return fail(Code::Value);
        }
        if n == 0.0 && by.is_empty() {
            return Ok(t.into()); // even in the middle of a character of two units
        }
        let (before, after) = (text::slice(&t, 0, start as usize - 1), text::slice(&t, (start - 1.0 + n) as usize, usize::MAX));
        Ok(format!("{before}{by}{after}").into())
    }),
    // SUBSTITUTE(text, old, new, [instance]): every one, or only the instance-th.
    ("SUBSTITUTE", |args, cx| {
        count(args, 3, 4)?;
        let (t, old, by, k) = (cx.text(args[0]), cx.text(args[1]), cx.text(args[2]), args.get(3).map(|a| whole(cx, a)).transpose());
        let (t, old, by, k) = (t?, old?, by?, k?);
        if k.is_some_and(|k| k < 1.0) {
            return fail(Code::Value);
        }
        if old.is_empty() {
            return Ok(t.into());
        }
        let Some(k) = k else { return Ok(t.replace(&*old, &by).into()) };
        let hit = t.match_indices(&*old).nth(k as usize - 1);
        Ok(hit.map_or(t.clone().into(), |(i, _)| format!("{}{by}{}", &t[..i], &t[i + old.len()..]).into()))
    }),
    ("TEXTJOIN", text_join),
    // T(value): text as it is, "" for anything else but an error.
    ("T", |args, cx| {
        count(args, 1, 1)?;
        Ok(match cx.scalar(args[0]) {
            Bad(e) => return Err(e),
            v @ Text(_) => v.into(),
            _ => "".into(),
        })
    }),
    // VALUE(text): the number, date or time it reads as; with a currency sign, thousands or a % too.
    ("VALUE", |args, cx| {
        count(args, 1, 1)?;
        match cx.scalar(args[0]) {
            Bool(_) => fail(Code::Value),
            v => match (v.to_number(), &v) {
                (Err(_), Text(t)) => Ok(written(t).ok_or(Code::Value)?.into()),
                (n, _) => Ok(n?.into()),
            },
        }
    }),
];
