//! Excel's newer text functions: TEXTBEFORE, TEXTAFTER, TEXTSPLIT, the REGEX ones, ARRAYTOTEXT,
//! VALUETOTEXT, ENCODEURL and HYPERLINK (core's formula/text.ts).

use super::functions::{Args, Cx, Funs, count, given, text1};
use super::parse::Code;
use super::value::*;
use Scalar::{Bad, Blank, Text};
use std::cmp::Reverse;

type Units = Vec<u16>;
fn units(s: &str) -> Units {
    s.encode_utf16().collect()
}
fn string(u: &[u16]) -> String {
    String::from_utf16_lossy(u)
}

/// A whole number from an optional argument, or its default when it's left out.
fn int(args: Args, cx: &Cx, i: usize, d: f64) -> R<f64> {
    given(args, i).map_or(Ok(d), |a| cx.number(a).map(f64::trunc))
}

/// Delimiters: one text, or each cell of an array (any of them splits).
pub fn delimiters(v: Value) -> R<Vec<Str>> {
    v.table().cells.iter().map(Scalar::to_text).collect()
}
use crate::json::Str;

/// Where the delimiters occur in text, left to right without overlapping, and how long they are;
/// the longest one wins at a place. With `empty`, "" is found everywhere if it's one.
fn find(text: &str, ds: &[Str], ignore_case: bool, empty: bool) -> Vec<(usize, usize)> {
    let fold = |s: &str| if ignore_case { units(&lower(s)) } else { units(s) };
    let t = fold(text);
    let mut keys: Vec<Units> = ds.iter().filter(|d| !d.is_empty()).map(|d| fold(d)).collect();
    keys.sort_by_key(|k| Reverse(k.len()));
    let empty = empty && ds.iter().any(|d| d.is_empty());
    let (mut out, mut i) = (Vec::new(), 0);
    while i <= t.len() {
        if let Some(k) = keys.iter().find(|k| t[i..].starts_with(k)) {
            out.push((i, k.len()));
            i += k.len();
        } else {
            if empty {
                out.push((i, 0));
            }
            i += 1;
        }
    }
    out
}

/// TEXTBEFORE and TEXTAFTER(text, delimiter, [instance_num], [match_mode], [match_end], [if_not_found]).
fn around(args: Args, cx: &Cx, after: bool) -> R<Value> {
    count(args, 2, 6)?;
    let text = cx.text(args[0])?;
    let ds = delimiters(cx.eval(args[1]))?;
    let (n, mode, end) = (int(args, cx, 2, 1.0), int(args, cx, 3, 0.0), int(args, cx, 4, 0.0));
    let (n, mode, end) = (n?, mode?, end?);
    let u = units(&text);
    let flag = |x: f64| x == 0.0 || x == 1.0;
    if n == 0.0 || n.abs() > u.len() as f64 + 1.0 || !flag(mode) || !flag(end) {
        return fail(Code::Value);
    }
    let mut at = find(&text, &ds, mode == 1.0, true);
    if end == 1.0 {
        // match_end: the end of the text (or its start, counting back) is a delimiter too.
        if n > 0.0 { at.push((u.len(), 0)) } else { at.insert(0, (0, 0)) }
    }
    let k = if n > 0.0 { n - 1.0 } else { at.len() as f64 + n };
    let Some(&(i, len)) = (k >= 0.0).then(|| at.get(k as usize)).flatten() else {
        return given(args, 5).map_or(fail(Code::Na), |a| Ok(cx.eval(a)));
    };
    Ok(string(if after { &u[(i + len).min(u.len())..] } else { &u[..i.min(u.len())] }).into())
}

/// Text split at delimiters.
fn split(text: &str, ds: &[Str], ignore_case: bool) -> Vec<String> {
    let u = units(text);
    let (mut out, mut from) = (Vec::new(), 0);
    for (at, len) in find(text, ds, ignore_case, false) {
        out.push(string(u.get(from..at.min(u.len())).unwrap_or(&[])));
        from = at + len;
    }
    out.push(string(u.get(from..).unwrap_or(&[])));
    out
}

fn text_split(args: Args, cx: &Cx) -> R<Value> {
    count(args, 2, 6)?;
    let text = cx.text(args[0])?;
    let (cols, rows) = (given(args, 1).map_or(Ok(vec![]), |a| delimiters(cx.eval(a))), given(args, 2).map_or(Ok(vec![]), |a| delimiters(cx.eval(a))));
    let (cols, rows) = (cols?, rows?);
    let none = |ds: &[Str]| ds.iter().all(|d| d.is_empty());
    if none(&cols) && none(&rows) {
        return fail(Code::Value);
    }
    let (ignore, mode) = (int(args, cx, 3, 0.0), int(args, cx, 4, 0.0));
    let (ignore, mode) = (ignore? != 0.0, mode?);
    if mode != 0.0 && mode != 1.0 {
        return fail(Code::Value);
    }
    let pad = given(args, 5).map_or(Code::Na.into(), |a| cx.scalar(a));
    let keep = |mut xs: Vec<String>| {
        if ignore {
            xs.retain(|x| !x.is_empty());
        }
        xs
    };
    let lines = keep(if none(&rows) { vec![text.to_string()] } else { split(&text, &rows, mode == 1.0) });
    let lines: Vec<Vec<String>> = lines.iter().map(|l| keep(split(l, &cols, mode == 1.0))).collect();
    if lines.is_empty() {
        return fail(Code::Value);
    }
    let w = lines.iter().map(Vec::len).max().unwrap_or(0).max(1);
    Ok(Table::make(lines.len(), w, |i, j| lines[i].get(j).map_or_else(|| pad.clone(), |s| s.as_str().into())).into())
}

/// A pattern as JavaScript reads it, with Excel's case_sensitivity: 0 matches case, 1 ignores it.
fn regex(pattern: R<Str>, cs: R<f64>) -> R<regress::Regex> {
    let (p, cs) = (pattern?, cs?);
    if cs != 0.0 && cs != 1.0 {
        return fail(Code::Value);
    }
    // Half a pair at a time, as a pattern without the u flag has it.
    regress::Regex::from_unicode(p.encode_utf16().map(u32::from), if cs == 1.0 { "i" } else { "" }).map_err(|_| error(Code::Value, "The pattern isn't a valid regular expression"))
}
/// Every match, each with its groups.
fn matches(re: &regress::Regex, t: &[u16]) -> Vec<Vec<Option<std::ops::Range<usize>>>> {
    re.find_from_ucs2(t, 0).map(|m| m.groups().collect()).collect()
}

/// REGEXEXTRACT(text, pattern, [return_mode], [case_sensitivity]): 0 the first match, 1 every
/// match, 2 the first match's groups (both as a row). #N/A if none.
fn extract(args: Args, cx: &Cx) -> R<Value> {
    count(args, 2, 4)?;
    let t = units(&cx.text(args[0])?);
    let mode = int(args, cx, 2, 0.0)?;
    if !(0.0..=2.0).contains(&mode) {
        return fail(Code::Value);
    }
    let re = regex(cx.text(args[1]), int(args, cx, 3, 0.0))?;
    let all = matches(&re, &t);
    let Some(first) = all.first() else { return fail(Code::Na) };
    let part = |g: &Option<std::ops::Range<usize>>| Scalar::from(g.clone().map_or(String::new(), |g| string(&t[g])));
    Ok(match mode {
        0.0 => part(&first[0]).into(),
        1.0 => Table::line(all.iter().map(|m| part(&m[0])).collect()).into(),
        _ => Table::line(first[(first.len() > 1) as usize..].iter().map(part).collect()).into(),
    })
}

/// REGEXREPLACE(text, pattern, replacement, [occurrence], [case_sensitivity]): every match
/// replaced (occurrence 0), or the nth (from the end, if negative). $1 in the replacement is
/// the first group.
fn replace(args: Args, cx: &Cx) -> R<Value> {
    count(args, 3, 5)?;
    let (text, by) = (cx.text(args[0]), cx.text(args[2]));
    let (t, by) = (units(&text?), by?);
    let n = int(args, cx, 3, 0.0)?;
    let re = regex(cx.text(args[1]), int(args, cx, 4, 0.0))?;
    let all = matches(&re, &t);
    let target = if n > 0.0 { n - 1.0 } else { all.len() as f64 + n };
    let (mut out, mut from) = (Units::new(), 0);
    for (i, m) in all.iter().enumerate() {
        let whole = m[0].clone().expect("a match");
        out.extend(&t[from..whole.start]);
        from = whole.end;
        if n != 0.0 && i as f64 != target {
            out.extend(&t[whole]);
            continue;
        }
        let mut rest = &*by;
        while let Some(at) = rest.find('$') {
            out.extend(rest[..at].encode_utf16());
            rest = &rest[at + 1..];
            let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
            let group = if rest.starts_with('&') {
                0
            } else if digits > 0 {
                rest[..digits].parse().unwrap_or(usize::MAX)
            } else {
                out.push('$' as u16);
                continue;
            };
            rest = &rest[digits.max(1)..];
            if let Some(Some(g)) = m.get(group) {
                out.extend(&t[g.clone()]);
            }
        }
        out.extend(rest.encode_utf16());
    }
    out.extend(&t[from..]);
    Ok(string(&out).into())
}

/// A value written strictly, as in a formula: text in quotes ("a""b"), others as shown.
fn strict(v: &Scalar) -> String {
    if let Text(s) = v { format!("\"{}\"", s.replace('"', "\"\"")) } else { concise(v) }
}
fn concise(v: &Scalar) -> String {
    match v {
        Blank => String::new(),
        Bad(e) => e.code.text().into(),
        v => v.to_text().map_or(String::new(), |t| t.to_string()),
    }
}
/// ARRAYTOTEXT's and VALUETOTEXT's format: whether it's strict.
fn format(args: Args, cx: &Cx) -> R<bool> {
    match int(args, cx, 1, 0.0)? {
        0.0 => Ok(false),
        1.0 => Ok(true),
        _ => fail(Code::Value),
    }
}

pub const LIST: Funs = &[
    ("TEXTBEFORE", |a, cx| around(a, cx, false)),
    ("TEXTAFTER", |a, cx| around(a, cx, true)),
    // TEXTSPLIT(text, col_delimiter, [row_delimiter], [ignore_empty], [match_mode], [pad_with]):
    // text into rows, and rows into columns; short rows padded with pad_with (#N/A).
    ("TEXTSPLIT", text_split),
    // REGEXTEST(text, pattern, [case_sensitivity]): whether the pattern matches somewhere in the text.
    ("REGEXTEST", |args, cx| {
        count(args, 2, 3)?;
        let t = units(&cx.text(args[0])?);
        let re = regex(cx.text(args[1]), int(args, cx, 2, 0.0))?;
        Ok(re.find_from_ucs2(&t, 0).next().is_some().into())
    }),
    ("REGEXEXTRACT", extract),
    ("REGEXREPLACE", replace),
    // ARRAYTOTEXT(array, [format]): "1, 2, a" (0), or as written in a formula, {1,2;"a",TRUE} (1).
    ("ARRAYTOTEXT", |args, cx| {
        count(args, 1, 2)?;
        let v = cx.eval(args[0]);
        let strictly = format(args, cx)?;
        let t = v.table();
        let join = |xs: &[Scalar], f: fn(&Scalar) -> String, by: &str| xs.iter().map(f).collect::<Vec<_>>().join(by);
        if !strictly {
            return Ok(join(&t.cells, concise, ", ").into());
        }
        Ok(format!("{{{}}}", t.rows().map(|r| join(r, strict, ",")).collect::<Vec<_>>().join(";")).into())
    }),
    // VALUETOTEXT(value, [format]): a value as text; text in quotes with format 1.
    ("VALUETOTEXT", |args, cx| {
        count(args, 1, 2)?;
        let v = cx.scalar(args[0]);
        Ok(if format(args, cx)? { strict(&v) } else { concise(&v) }.into())
    }),
    // ENCODEURL(text): every character but letters, digits and - _ . ~ written as %XX of its UTF-8.
    ("ENCODEURL", |args, cx| {
        text1(args, cx, |t| {
            let mut out = String::new();
            for b in t.bytes() {
                if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) { out.push(b as char) } else { out.push_str(&format!("%{b:02X}")) }
            }
            out.into()
        })
    }),
    // HYPERLINK(link, [friendly_name]): a cell can't link anywhere, so the name it would show (or the link).
    ("HYPERLINK", |args, cx| {
        count(args, 1, 2)?;
        Ok(cx.scalar(given(args, 1).unwrap_or(args[0])).into())
    }),
];
