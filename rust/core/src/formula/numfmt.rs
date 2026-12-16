//! Excel's number formats, as TEXT(value, format) applies them: "#,##0.00", "0%", "0.00E+00",
//! "# ?/?", "yyyy-mm-dd", "h:mm AM/PM", "[h]:mm", "0;(0);-", "[>=100]0;0.0", "@ units", and
//! "General" (core's formula/numfmt.ts). Dates are serial numbers from 1899-12-30.

use super::time::{EPOCH_DAYS, civil};
use super::{js, math};

/// A format applied to a number: its text, or None where Excel gives #VALUE! (a date before 1899-12-30).
pub fn apply(x: f64, format: &str) -> Option<String> {
    let sections = split(format);
    let Some((s, abs)) = pick(&sections, x) else { return Some(String::new()) };
    // A negative number in a section of its own shows without its minus sign; the section writes one if it wants.
    render(&s.tokens, if abs { x.abs() } else { x })
}

/// A format applied to text: the text section's (the fourth, or one with @), or the text as it is.
pub fn apply_text(t: &str, format: &str) -> String {
    let sections = split(format);
    let s = if sections.len() >= 4 { Some(&sections[3]) } else { sections.iter().find(|s| s.tokens.iter().any(|k| matches!(k, Token::Text))) };
    let Some(s) = s else { return t.into() };
    s.tokens
        .iter()
        .map(|k| match k {
            Token::Text => t,
            Token::Lit(s) => s,
            _ => "",
        })
        .collect()
}

// ---------------------------------------------------------------- sections

enum Token {
    Lit(String),
    /// 0, # or ?
    Digit(char),
    Point,
    Comma,
    Percent,
    /// E+ or E-, as written, and whether with a plus.
    Exp(char, bool),
    Slash,
    Text,
    General,
    /// Letters of one kind, in lower case, and how many.
    Date(char, usize),
    AmPm(String),
    Elapsed(char, usize),
    SubSec(usize),
}
use Token::*;

#[derive(Default)]
struct Section {
    tokens: Vec<Token>,
    cond: Option<(String, f64)>,
}

/// The format's sections, at semicolons outside quotes and brackets.
fn split(format: &str) -> Vec<Section> {
    let f: Vec<char> = format.chars().collect();
    let (mut out, mut from, mut i) = (Vec::new(), 0, 0);
    let close = |i: usize, c: char| f[i..].iter().position(|&x| x == c).map_or(f.len(), |n| i + n);
    while i < f.len() {
        match f[i] {
            '"' => i = close(i + 1, '"'),
            '\\' => i += 1,
            '[' => i = close(i, ']'),
            ';' => {
                out.push(tokenize(&f[from..i]));
                from = i + 1;
            }
            _ => {}
        }
        i += 1;
    }
    out.push(tokenize(&f[from.min(f.len())..]));
    out
}

/// Which section a number takes: by the sections' conditions, or positive; negative; zero. And
/// whether it shows without its minus sign there.
fn pick(sections: &[Section], x: f64) -> Option<(&Section, bool)> {
    if sections.iter().any(|s| s.cond.is_some()) {
        // [>100]a;[<0]b;c: the first condition met, else the next section without one.
        let first = &sections[..sections.len().min(3)];
        for s in first {
            if let Some((op, n)) = &s.cond
                && test(op, x, *n)
            {
                return Some((s, op.starts_with('<') && *n <= 0.0 && x < 0.0));
            }
        }
        return first.iter().find(|s| s.cond.is_none()).map(|s| (s, false));
    }
    Some(match sections.len() {
        n if n >= 2 && x < 0.0 => (&sections[1], true),
        n if n >= 3 && x == 0.0 => (&sections[2], false),
        _ => (&sections[0], false),
    })
}

fn test(op: &str, x: f64, n: f64) -> bool {
    match op {
        "<" => x < n,
        "<=" => x <= n,
        ">" => x > n,
        ">=" => x >= n,
        "=" => x == n,
        _ => x != n,
    }
}

/// `[>=100]`
fn condition(s: &str) -> Option<(String, f64)> {
    let op = ["<=", ">=", "<>", "<", ">", "="].into_iter().find(|o| s.starts_with(o))?;
    let n = s[op.len()..].trim_start_matches(crate::text::js_space);
    let d = n.strip_prefix('-').unwrap_or(n);
    (!d.is_empty() && d.bytes().all(|c| c.is_ascii_digit() || c == b'.')).then(|| (op.into(), js::number(n)))
}

fn tokenize(src: &[char]) -> Section {
    let mut out = Section::default();
    let mut i = 0;
    // How many characters from `i` on are this one, whatever their case.
    let run = |i: usize, c: char| src[i..].iter().take_while(|x| x.eq_ignore_ascii_case(&c)).count();
    let starts = |i: usize, w: &str| src.len() >= i + w.len() && src[i..].iter().zip(w.chars()).all(|(a, b)| a.eq_ignore_ascii_case(&b));
    fn lit(out: &mut Section, s: &[char]) {
        if let Some(Lit(last)) = out.tokens.last_mut() { last.extend(s) } else { out.tokens.push(Lit(s.iter().collect())) }
    }
    let until = |i: usize, c: char| src.get(i..).and_then(|s| s.iter().position(|&x| x == c)).map_or(src.len(), |n| i + n);
    while i < src.len() {
        let c = src[i];
        match c {
            '"' => {
                let j = until(i + 1, '"');
                lit(&mut out, &src[i + 1..j]);
                i = j + 1;
            }
            '\\' => {
                lit(&mut out, &src[src.len().min(i + 1)..src.len().min(i + 2)]);
                i += 2;
            }
            '_' => {
                lit(&mut out, &[' ']); // the width of the next character: a space
                i += 2;
            }
            '*' => i += 2, // repeat to fill the cell: nothing, in text
            '[' => {
                let j = until(i, ']');
                let inner: String = src[i + 1..j].iter().collect();
                i = j + 1;
                let first = inner.chars().next().unwrap_or(' ').to_ascii_lowercase();
                if let Some(c) = condition(&inner) {
                    out.cond = Some(c);
                } else if matches!(first, 'h' | 'm' | 's') && inner.chars().all(|c| c.eq_ignore_ascii_case(&first)) {
                    out.tokens.push(Elapsed(first, inner.len()));
                } else if let Some(s) = inner.strip_prefix('$') {
                    lit(&mut out, &s.split('-').next().unwrap_or("").chars().collect::<Vec<_>>()); // [$€-407]: the currency symbol
                }
                // colours ([Red]) and the rest: nothing to show
            }
            _ if starts(i, "general") => {
                out.tokens.push(General);
                i += 7;
            }
            _ if starts(i, "am/pm") || starts(i, "a/p") => {
                let n = if starts(i, "am/pm") { 5 } else { 3 };
                out.tokens.push(AmPm(src[i..i + n].iter().collect()));
                i += n;
            }
            '0' | '#' | '?' => {
                out.tokens.push(Digit(c));
                i += 1;
            }
            '.' => {
                // After seconds, .00 is fractions of a second.
                let zeros = run(i + 1, '0');
                let prev = out.tokens.iter().rev().find(|k| !matches!(k, Lit(_)));
                if zeros > 0 && matches!(prev, Some(Date('s', _) | Elapsed('s', _))) {
                    out.tokens.push(SubSec(zeros));
                    i += 1 + zeros;
                } else {
                    out.tokens.push(Point);
                    i += 1;
                }
            }
            ',' | '%' | '/' | '@' => {
                out.tokens.push(match c {
                    ',' => Comma,
                    '%' => Percent,
                    '/' => Slash,
                    _ => Text,
                });
                i += 1;
            }
            'E' | 'e' if matches!(src.get(i + 1), Some('+' | '-')) => {
                out.tokens.push(Exp(c, src[i + 1] == '+'));
                i += 2;
            }
            _ if matches!(c.to_ascii_lowercase(), 'y' | 'm' | 'd' | 'h' | 's' | 'e') => {
                let n = run(i, c);
                out.tokens.push(Date(c.to_ascii_lowercase(), n));
                i += n;
            }
            _ => {
                lit(&mut out, &[c]);
                i += 1;
            }
        }
    }
    out
}

// ---------------------------------------------------------------- rendering

fn render(tokens: &[Token], x: f64) -> Option<String> {
    let any = |f: fn(&Token) -> bool| tokens.iter().any(f);
    if any(|k| matches!(k, Date(..) | AmPm(_) | Elapsed(..))) {
        return date_time(tokens, x);
    }
    if let Some(e) = tokens.iter().position(|k| matches!(k, Exp(..))) {
        return Some(scientific(tokens, e, x));
    }
    if let Some(s) = fraction_at(tokens) {
        return Some(fraction(tokens, s, x));
    }
    if !any(|k| matches!(k, Digit(_))) {
        // No digits to show: General, or literal text alone ("-" for a zero section).
        return Some(
            tokens
                .iter()
                .map(|k| match k {
                    General | Text => general(x),
                    Lit(s) => s.clone(),
                    Percent => "%".into(),
                    Comma => ",".into(),
                    Point => ".".into(),
                    Slash => "/".into(),
                    _ => String::new(),
                })
                .collect(),
        );
    }
    Some(fixed(tokens, x))
}

/// Without zeros at its end, or then a point.
fn trim_zeros(s: &str) -> &str {
    let t = s.trim_end_matches('0');
    t.strip_suffix('.').unwrap_or(t)
}

/// Excel's General: up to 11 characters, an exponent past them (1.23457E+11).
pub fn general(x: f64) -> String {
    if x == 0.0 {
        return "0".into();
    }
    let ax = x.abs();
    if !(1e-9..1e11).contains(&ax) {
        let s = js::exponential(x, 5);
        let (m, e) = s.split_once('e').unwrap_or((&s, "0"));
        let e: i32 = e.parse().unwrap_or(0);
        return format!("{}E{}{:02}", trim_zeros(m), if e < 0 { '-' } else { '+' }, e.abs());
    }
    let int_digits = (math::log10(ax).floor() as i64 + 1).max(1);
    let places = (10 - int_digits).max(0) as usize; // 11 characters with the point
    let (int, frac) = round(ax, places);
    let mut s = if frac.is_empty() { int } else { trim_zeros(&format!("{int}.{frac}")).to_string() };
    if s.len() > 11 {
        s = round(ax, places.saturating_sub(s.len() - 11)).0;
    }
    if x < 0.0 { format!("-{s}") } else { s }
}

/// |x| rounded to `places` decimals, half away from zero, in decimal, as its whole part and its
/// fraction: Excel shows 1.005 as 1.01 at two places (15 significant digits first, as it stores
/// them), where toFixed gives 1.00.
fn round(ax: f64, places: usize) -> (String, String) {
    let zeros = |n: usize| "0".repeat(n);
    if !ax.is_finite() {
        return ("0".into(), zeros(places));
    }
    let (mut digits, e) = if ax == 0.0 { (vec![0; 15], 0) } else { js::digits(ax, 15) };
    let mut point = e as i64 + 1; // digits before the decimal point
    // Keep `point + places` digits, rounding on the next.
    let keep = point + places as i64;
    if keep < 0 {
        return ("0".into(), zeros(places));
    }
    let keep = keep as usize;
    if digits.len() < keep + 1 {
        digits.resize(keep + 1, 0);
    }
    let up = digits[keep] >= 5;
    digits.truncate(keep);
    if up {
        match digits.iter().rposition(|&d| d < 9) {
            Some(i) => {
                digits[i] += 1;
                digits[i + 1..].fill(0);
            }
            None => {
                digits.fill(0);
                digits.insert(0, 1);
                point += 1;
            }
        }
    }
    let kept: String = digits.iter().map(|d| (d + b'0') as char).collect();
    let fill = |s: &str| format!("{s:0<places$}");
    if point <= 0 {
        let all = zeros(-point as usize) + &kept;
        return ("0".into(), fill(&all[..all.len().min(places)]));
    }
    let point = point as usize;
    let (int, frac) = kept.split_at(point.min(kept.len()));
    let int = format!("{int:0<point$}");
    let int = int.trim_start_matches('0');
    (if int.is_empty() { "0" } else { int }.into(), fill(frac))
}

/// Digits with a comma after each three from the right.
pub fn commas(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 4 / 3 + 1);
    for (i, c) in s.chars().enumerate() {
        if i > 0 && (s.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    out
}

/// 0, #, ? placeholders with a decimal point, thousands, scaling and percent.
fn fixed(tokens: &[Token], x: f64) -> String {
    let point_at = tokens.iter().position(|k| matches!(k, Point));
    let int_end = point_at.unwrap_or(tokens.len());
    let digits: Vec<(usize, char)> = tokens.iter().enumerate().filter_map(|(i, k)| if let Digit(c) = k { Some((i, *c)) } else { None }).collect();
    let (ints, fracs) = digits.split_at(digits.partition_point(|d| d.0 < int_end));
    // Commas: between integer digits they group thousands; after the last digit, each divides by 1,000.
    let (mut scale, mut grouping) = (0.0, false);
    for (i, _) in tokens.iter().enumerate().filter(|(_, k)| matches!(k, Comma)) {
        if ints.first().is_some_and(|d| d.0 < i) && ints.last().is_some_and(|d| d.0 > i) {
            grouping = true; // #,##0
        } else if digits.last().is_some_and(|d| d.0 < i) {
            scale += 1.0; // 0,, is millions
        }
    }
    let percents = tokens.iter().filter(|k| matches!(k, Percent)).count() as f64;
    let (int, frac) = round(x.abs() * js::pow(100.0, percents) / js::pow(1000.0, scale), fracs.len());
    // The integer part: digits from the right into the placeholders; the leftmost takes any more.
    let int = if int == "0" { "" } else { &int };
    let mut out: Vec<String> = tokens
        .iter()
        .map(|k| match k {
            Lit(s) => s.clone(),
            Percent => "%".into(),
            Slash => "/".into(),
            _ => String::new(),
        })
        .collect();
    let empty = |c: char| match c {
        '0' => "0",
        '?' => " ",
        _ => "",
    };
    if grouping {
        let least = ints.iter().position(|d| d.1 == '0').map_or(0, |i| ints.len() - i);
        out[ints[0].0] = commas(&format!("{int:0>least$}"));
    } else {
        let mut rest = int;
        for (j, &(at, c)) in ints.iter().enumerate().rev() {
            out[at] = if rest.is_empty() {
                empty(c).into()
            } else if j == 0 {
                rest.into()
            } else {
                let (more, last) = rest.split_at(rest.len() - 1);
                rest = more;
                last.into()
            };
        }
    }
    if let Some(p) = point_at {
        out[p] = ".".into();
        // # after the point drops trailing zeros; ? shows them as spaces.
        let mut trailing = true;
        for (&(at, c), f) in fracs.iter().rev().zip(frac.chars().rev()) {
            trailing &= f == '0' && c != '0';
            out[at] = if trailing { empty(c).into() } else { f.into() };
        }
    }
    // (Excel shows -0.001 as -0 at no decimals.)
    format!("{}{}", if x < 0.0 { "-" } else { "" }, out.concat())
}

fn lits(tokens: &[Token]) -> String {
    tokens.iter().map(|k| if let Lit(s) = k { s } else { "" }).collect()
}

/// 0.00E+00: a mantissa with as many integer digits as placeholders, and an exponent.
fn scientific(tokens: &[Token], e: usize, x: f64) -> String {
    let (head, tail) = (&tokens[..e], &tokens[e + 1..]);
    let Exp(letter, plus) = tokens[e] else { unreachable!() };
    let digits = |t: &[Token]| t.iter().filter(|k| matches!(k, Digit(_))).count();
    let point = head.iter().position(|k| matches!(k, Point)).unwrap_or(head.len());
    let (int_count, frac_count) = (digits(&head[..point]).max(1), digits(&head[point..]));
    let ic = int_count as f64;
    let ax = x.abs() * js::pow(100.0, head.iter().filter(|k| matches!(k, Percent)).count() as f64);
    let mut n = if ax == 0.0 { 0.0 } else { math::log10(ax).floor() };
    // With more than one integer placeholder and a #, the exponent steps by that many (engineering: ##0.0E+0).
    let eng = int_count > 1 && head.iter().any(|k| matches!(k, Digit('#')));
    n = if eng { (n / ic).floor() * ic } else { n - (ic - 1.0) };
    let mut r = round(ax / js::pow(10.0, n), frac_count);
    if r.0.len() > int_count && !eng {
        n += 1.0;
        r = round(ax / js::pow(10.0, n), frac_count);
    }
    let mant = fixed(head, js::number(&format!("{}.{}", r.0, if r.1.is_empty() { "0" } else { &r.1 })));
    let width = digits(tail).max(1);
    let sign = if n < 0.0 {
        "-"
    } else if plus {
        "+"
    } else {
        ""
    };
    format!("{}{mant}{letter}{sign}{:0>width$}{}", if x < 0.0 { "-" } else { "" }, js::show(n.abs()), lits(tail))
}

/// Where a fraction's slash is, if this is one.
fn fraction_at(tokens: &[Token]) -> Option<usize> {
    let s = tokens.iter().position(|k| matches!(k, Slash))?;
    let digit = |k: &Token| matches!(k, Digit(_));
    let after = |k: &Token| digit(k) || matches!(k, Lit(s) if s.contains(|c: char| c.is_ascii_digit()));
    (tokens[..s].iter().any(digit) && tokens[s + 1..].iter().any(after)).then_some(s)
}

/// # ?/?: a whole number and a fraction, the closest with as many denominator digits, or over a fixed denominator (?/8).
fn fraction(tokens: &[Token], s: usize, x: f64) -> String {
    let (before, after) = (&tokens[..s], &tokens[s + 1..]);
    let places = |t: &[Token]| -> Vec<char> { t.iter().filter_map(|k| if let Digit(c) = k { Some(*c) } else { None }).collect() };
    // The numerator is the last run of digit placeholders before the slash; a run before that (after a space) is the whole number.
    let start = before.iter().rposition(|k| !matches!(k, Digit(_))).map_or(0, |i| i + 1);
    let (lead, num_tok) = before.split_at(start);
    let (whole_tok, num_tok, den_tok) = (places(lead), places(num_tok), places(after));
    let has_whole = !whole_tok.is_empty();
    let tail = lits(after);
    let rest = tail.trim_start_matches(|c: char| c.is_ascii_digit());
    let fixed_den = &tail[..tail.len() - rest.len()];
    let ax = x.abs();
    let mut whole = if has_whole { ax.floor() } else { 0.0 };
    let f = if has_whole { ax - whole } else { ax };
    let (mut num, den) = if fixed_den.is_empty() {
        closest(f, 10f64.powi(den_tok.len().clamp(1, 7) as i32) - 1.0)
    } else {
        let den = js::number(fixed_den);
        (js::round(f * den), den)
    };
    if has_whole && num == den {
        whole += 1.0;
        num = 0.0;
    }
    let pad = |n: f64, toks: &[char], left: bool| {
        let s = js::show(n);
        let fill: String = toks[..toks.len().saturating_sub(s.len())]
            .iter()
            .map(|c| match c {
                '0' => "0",
                '?' => " ",
                _ => "",
            })
            .collect();
        if left { fill + &s } else { s + &fill }
    };
    let whole_text = lits(lead);
    let w = if !has_whole {
        String::new()
    } else if whole == 0.0 {
        if whole_tok.contains(&'0') { "0" } else { "" }.into()
    } else {
        js::show(whole)
    };
    let sign = if x < 0.0 { "-" } else { "" };
    if has_whole && num == 0.0 {
        // No fraction: the whole number, and spaces where the fraction would be (for ?), so they line up.
        let width = whole_text.encode_utf16().count() + num_tok.len() + 1 + if fixed_den.is_empty() { den_tok.len() } else { fixed_den.len() };
        let q = num_tok.contains(&'?') || den_tok.contains(&'?');
        return format!("{sign}{}{}", if w.is_empty() { "0" } else { &w }, " ".repeat(if q { width } else { 0 }));
    }
    let den_text = if fixed_den.is_empty() { pad(den, &den_tok, false) } else { fixed_den.into() };
    format!("{sign}{w}{whole_text}{}/{den_text}{rest}", pad(num, &num_tok, true))
}

/// The fraction closest to f with a denominator up to `max` (Stern–Brocot).
fn closest(f: f64, max: f64) -> (f64, f64) {
    let [mut a, mut b, mut c, mut d] = [0.0, 1.0, 1.0, 1.0];
    let mut best = if f.abs() < (1.0 - f).abs() { (0.0, 1.0) } else { (1.0, 1.0) };
    while b + d <= max {
        let (mn, md): (f64, f64) = (a + c, b + d);
        let at = mn / md;
        if (at - f).abs() < (best.0 / best.1 - f).abs() {
            best = (mn, md);
        }
        if at == f {
            break;
        }
        if f > at { (a, b) = (mn, md) } else { (c, d) = (mn, md) }
    }
    best
}

const MONTHS: [&str; 12] = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS: [&str; 7] = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/// Dates and times: the serial rounded to the smallest unit shown, then each part.
fn date_time(tokens: &[Token], x: f64) -> Option<String> {
    if !(0.0..2_958_466.0).contains(&x) {
        return None; // before 1899-12-30, or after 9999-12-31
    }
    let sub = tokens.iter().map(|k| if let SubSec(n) = k { *n } else { 0 }).max().unwrap_or(0);
    // m means minutes right after hours or right before seconds; months otherwise.
    let timed = |k: &&Token| matches!(k, Date(..) | Elapsed(..));
    let is = |k: Option<&Token>, u: char| matches!(k, Some(Date(c, _) | Elapsed(c, _)) if *c == u);
    let minutes = |i: usize| is(tokens[..i].iter().rev().find(timed), 'h') || is(tokens[i + 1..].iter().find(timed), 's');
    let unit = js::pow(10.0, sub as f64); // parts of a second shown
    let total = js::round(x * 86400.0 * unit); // in those parts
    let day = (total / (86400.0 * unit)).floor();
    let secs = (total - day * 86400.0 * unit) / unit; // seconds into the day
    let at = day as i64 + EPOCH_DAYS;
    let (year, month, date) = civil(at);
    let (month, weekday) = (month as usize, DAYS[(at + 4).rem_euclid(7) as usize]);
    let (h, mi, s) = ((secs / 3600.0).floor(), (secs % 3600.0 / 60.0).floor(), (secs % 60.0).floor());
    let frac = js::round((secs - secs.floor()) * unit);
    let twelve = tokens.iter().any(|k| matches!(k, AmPm(_)));
    let short = |v: f64, n: usize| if n == 1 { format!("{v}") } else { format!("{v:0>2}") };
    let part = |(i, k): (usize, &Token)| -> String {
        match k {
            Lit(s) => s.clone(),
            AmPm(w) => {
                let pm = h >= 12.0;
                if w.len() > 3 {
                    return if pm { "PM" } else { "AM" }.into();
                }
                w[if pm { 2..3 } else { 0..1 }].into()
            }
            Elapsed(c, n) => {
                let per = match c {
                    'h' => 3600.0,
                    'm' => 60.0,
                    _ => 1.0,
                };
                format!("{:0>n$}", (total / (per * unit)).floor())
            }
            SubSec(n) => format!(".{}", &format!("{:0>sub$}", js::show(frac))[..*n]),
            Date('y' | 'e', n) => if *n <= 2 { format!("{:02}", year % 100) } else { year.to_string() },
            Date('d', n @ 1..=2) => short(date as f64, *n),
            Date('d', 3) => weekday[..3].into(),
            Date('d', _) => weekday.into(),
            Date('h', n) => short(if twelve && h % 12.0 == 0.0 { 12.0 } else if twelve { h % 12.0 } else { h }, *n),
            Date('s', n) => short(s, *n),
            Date('m', n @ 1..=2) if minutes(i) => short(mi, *n),
            Date('m', n @ 1..=2) => short(month as f64, *n),
            Date('m', 3) => MONTHS[month - 1][..3].into(),
            Date('m', 5) => MONTHS[month - 1][..1].into(),
            Date(..) => MONTHS[month - 1].into(),
            Digit('0') => "0".into(),
            Point => ".".into(),
            Comma => ",".into(),
            Slash => "/".into(),
            Percent => "%".into(),
            Text | General => general(x),
            _ => String::new(),
        }
    };
    Some(tokens.iter().enumerate().map(part).collect())
}
