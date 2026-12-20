//! The function library (core's formula/functions.ts). A function gets its arguments as they're
//! written and evaluates what it needs, so IF and IFERROR are lazy, and SUM can tell a range
//! (whose text it skips) from a value typed in.

use super::bind::Bound;
pub use super::cx::{Args, Cx, is_ref};
use super::parse::{Code, Expr, number_to_col};
use super::value::*;
use super::{arrays, complex, database, dates, distributions, finance, fitting, js, lambda, loans, lookups, math, maths, numfmt, samples, shapes, stats, textfns, words};
use crate::json::Json;
use crate::text::{js_trim, slice, units};
use Scalar::{Bad, Blank, Bool, Num, Text};
use std::cmp::Ordering;
use std::collections::HashMap;
use std::sync::{Arc, LazyLock};

pub type Fun = fn(Args, &Cx) -> R<Value>;
/// Functions by name.
pub type Funs = &'static [(&'static str, Fun)];

/// An argument that's there, and not left out between commas.
pub fn given<'a>(args: Args<'a>, i: usize) -> Option<&'a Bound> {
    args.get(i).copied().filter(|a| !matches!(a, Expr::Omit))
}
pub fn count(args: Args, min: usize, max: usize) -> R<()> {
    if (min..=max).contains(&args.len()) { Ok(()) } else { fail(Code::Value) }
}
/// An optional argument as a number: its default when there is none, or it's left out between commas.
pub fn optional(args: Args, cx: &Cx, i: usize, d: f64) -> R<f64> {
    given(args, i).map_or(Ok(d), |a| cx.number(a))
}
/// A number, or #NUM! for one that isn't finite.
pub fn finite(x: f64) -> R<Value> {
    if x.is_finite() { Ok(x.into()) } else { fail(Code::Num) }
}

/// Numbers from aggregate arguments: literals are converted, references keep numbers only.
fn numbers(args: Args, cx: &Cx, mut f: impl FnMut(f64)) -> R<()> {
    for a in args {
        match cx.eval(a) {
            Value::Array(v) => {
                for x in &v.rows.cells {
                    match x {
                        Num(n) => f(*n),
                        Bad(e) => return Err(e.clone()),
                        _ => {}
                    }
                }
            }
            v if is_ref(a) => match v {
                Value::One(Num(n)) => f(n),
                Value::One(Bad(e)) => return Err(e),
                _ => {}
            },
            v => f(v.number()?),
        }
    }
    Ok(())
}

/// Every value of the arguments, ranges row by row.
fn all(args: Args, cx: &Cx, mut f: impl FnMut(&Scalar)) {
    for a in args {
        match cx.eval(a) {
            Value::Array(v) => v.rows.cells.iter().for_each(&mut f),
            v => f(&v.scalar()),
        }
    }
}

/// AND and OR's values: in ranges, blanks and text are skipped; typed in, text is TRUE or FALSE
/// or #VALUE!. #VALUE! if nothing's left to test, as in Excel (AND of text alone).
fn logicals(args: Args, cx: &Cx) -> R<Vec<bool>> {
    let mut out = Vec::new();
    let mut omitted = false;
    for a in args {
        if matches!(a, Expr::Omit) {
            omitted = true;
            continue;
        }
        let v = cx.eval(a);
        let typed = !v.is_array() && !is_ref(a);
        for x in &v.table().cells {
            match x {
                Text(s) if typed => match &*js_trim(s).to_uppercase() {
                    "TRUE" => out.push(true),
                    "FALSE" => out.push(false),
                    _ => return fails(Code::Value, "Expected TRUE or FALSE"),
                },
                Blank | Text(_) => {}
                x => out.push(x.to_bool()?),
            }
        }
    }
    if out.is_empty() && !omitted { fails(Code::Value, "Nothing to test") } else { Ok(out) }
}

/// Functions that came from Excel's Analysis ToolPak. Unlike the rest, they don't take
/// TRUE or FALSE for a number: QUOTIENT(TRUE, 1) is #VALUE!.
const TOOLPAK: &[&str] = &[
    "ACCRINT", "BESSELI", "BESSELJ", "BESSELK", "BESSELY", "BIN2DEC", "BIN2HEX", "BIN2OCT", "COUPDAYS", "CUMIPMT", "CUMPRINC", "DEC2BIN", "DEC2HEX", "DEC2OCT", "DELTA", "DISC", "DOLLARDE", "DOLLARFR", "EDATE",
    "EFFECT", "EOMONTH", "ERF", "ERFC", "FVSCHEDULE", "GCD", "GESTEP", "HEX2BIN", "HEX2DEC", "HEX2OCT", "ISEVEN", "ISODD", "LCM", "MROUND", "MULTINOMIAL", "NETWORKDAYS", "NOMINAL", "OCT2BIN", "OCT2DEC",
    "OCT2HEX", "PRICEDISC", "QUOTIENT", "TBILLEQ", "TBILLPRICE", "TBILLYIELD", "WEEKNUM", "WORKDAY", "XIRR", "XNPV", "YEARFRAC",
];

fn round_to_step(args: Args, cx: &Cx, up: bool) -> R<Value> {
    let (x, step) = two(args, cx)?;
    let f = |x: f64| if up { x.ceil() } else { x.floor() };
    if x == 0.0 {
        return Ok(0.0.into());
    }
    if step == 0.0 {
        return if up { Ok(0.0.into()) } else { fail(Code::Div0) }; // as Excel
    }
    if x > 0.0 && step < 0.0 {
        return fail(Code::Num);
    }
    // A negative x with a negative step rounds away from zero as a positive one would.
    let r = if x < 0.0 && step < 0.0 { -f(-x / -step) * -step } else { f(x / step) * step };
    Ok(js::precise(r, 15).into())
}

/// An argument that must be a range: a reference, or an array (as Google Sheets takes). Excel
/// won't take COUNTIF(3, 1).
fn range_arg(e: &Bound, cx: &Cx) -> R<Arc<Table>> {
    let v = cx.eval(e);
    if is_ref(e) || v.is_array() { Ok(v.table()) } else { fails(Code::Value, "Expected a range") }
}

/// SUMIF and AVERAGEIF: the cells of a range that meet a criterion, and the cells of the values
/// range in the same places (it takes the criteria range's shape, from its own top-left cell).
fn ifs(args: Args, cx: &Cx) -> R<(f64, usize)> {
    count(args, 2, 3)?;
    let range = range_arg(args[0], cx)?;
    let test = Criterion::new(cx.scalar(args[1]), false);
    let mut values = range.clone();
    if let Some(a) = given(args, 2) {
        values = cx.table(a);
        if !values.same_shape(&range)
            && let Some(v) = cx.area(a, range.h, range.w)
        {
            values = Value::from(v).table();
        }
    }
    let (mut total, mut n) = (0.0, 0);
    for i in 0..range.h {
        for (j, x) in range.row(i).iter().enumerate() {
            if test.meets(x)
                && let Some(Num(v)) = values.get(i, j)
            {
                (total, n) = (total + v, n + 1);
            }
        }
    }
    Ok((total, n))
}

/// What COUNTIFS and the like found: how many, their sum, and their least or most.
struct Found {
    n: usize,
    total: f64,
    best: Option<f64>,
}
/// COUNTIFS(range1, criterion1, ...), and SUMIFS, AVERAGEIFS, MAXIFS and MINIFS(values, range1,
/// criterion1, ...): the cells where every range meets its criterion, as COUNTIF tests them.
/// Every range is the same shape as the first (or the values), or it's #VALUE!.
fn multi(args: Args, cx: &Cx, values: bool, best: fn(f64, f64) -> f64) -> R<Found> {
    let from = values as usize;
    if args.len() < from + 2 || !(args.len() - from).is_multiple_of(2) {
        return fail(Code::Value);
    }
    let values = if values { Some(range_arg(args[0], cx)?) } else { None };
    let mut first = values.clone();
    let mut tests = Vec::new();
    for p in args[from..].chunks(2) {
        let range = range_arg(p[0], cx)?;
        if !range.same_shape(first.get_or_insert_with(|| range.clone())) {
            return fails(Code::Value, "The ranges aren't the same size");
        }
        match cx.scalar(p[1]) {
            Bad(e) => return Err(e),
            c => tests.push((range, Criterion::new(c, false))),
        }
    }
    let mut f = Found { n: 0, total: 0.0, best: None };
    for k in 0..tests[0].0.cells.len() {
        if !tests.iter().all(|(r, t)| t.meets(&r.cells[k])) {
            continue;
        }
        match &values {
            None => f.n += 1,
            Some(vs) => {
                if let Num(v) = vs.cells[k] {
                    f.n += 1;
                    f.total += v;
                    f.best = Some(f.best.map_or(v, |b| best(b, v)));
                }
            }
        }
    }
    Ok(f)
}
fn mean(total: f64, n: usize) -> R<Value> {
    if n > 0 { Ok((total / n as f64).into()) } else { fail(Code::Div0) }
}

/// Two arguments as numbers, or the first error.
pub fn two(args: Args, cx: &Cx) -> R<(f64, f64)> {
    count(args, 2, 2)?;
    let (a, b) = (cx.number(args[0]), cx.number(args[1]));
    Ok((a?, b?))
}
/// Two arguments as whole numbers, or the first error (which leaves the second unread).
fn two_whole(args: Args, cx: &Cx) -> R<(f64, f64)> {
    count(args, 2, 2)?;
    Ok((cx.number(args[0])?.trunc(), cx.number(args[1])?.trunc()))
}
pub fn num1(args: Args, cx: &Cx, f: impl Fn(f64) -> f64) -> R<Value> {
    count(args, 1, 1)?;
    finite(f(cx.number(args[0])?))
}
pub fn text1(args: Args, cx: &Cx, f: impl Fn(&str) -> Value) -> R<Value> {
    count(args, 1, 1)?;
    Ok(f(&cx.text(args[0])?))
}

#[derive(Clone, Copy)]
enum Round {
    Half,
    Up,
    Down,
}
fn round_to(x: f64, digits: f64, mode: Round) -> f64 {
    // Past what a double holds, rounding changes nothing (or leaves nothing).
    if digits > 15.0 {
        return x;
    }
    if digits < -308.0 {
        return 0.0;
    }
    let f = js::pow(10.0, digits);
    let y = x.abs() * f;
    // Nudge by an epsilon so 2.675 rounds as Excel does, not as binary floats do.
    let r = match mode {
        Round::Half => js::round(y + 1e-9),
        Round::Up => (y - 1e-9).ceil(),
        Round::Down => (y + 1e-9).floor(),
    };
    js::sign(x) * r / f
}
fn round(args: Args, cx: &Cx, mode: Round) -> R<Value> {
    count(args, 1, 2)?;
    let (x, d) = (cx.number(args[0]), args.get(1).map_or(Ok(0.0), |a| cx.number(a)));
    Ok(round_to(x?, d?.trunc(), mode).into())
}

// ------------------------------------------------------------ matching

/// Text with Excel's wildcards: `*` any run, `?` any one character, `~` before either (or itself)
/// a literal one. Case doesn't matter.
pub struct Wild(Vec<Part>);
enum Part {
    Run,
    One,
    Unit(u16),
}
/// A UTF-16 unit as JavaScript's regular expressions compare it when case doesn't matter.
fn fold(u: u16) -> u16 {
    if u < 128 {
        return (u as u8).to_ascii_uppercase() as u16;
    }
    let Some(c) = char::from_u32(u as u32) else { return u };
    let mut up = c.to_uppercase();
    match (up.next(), up.next()) {
        (Some(v), None) if (128..0x10000).contains(&(v as u32)) => v as u32 as u16,
        _ => u,
    }
}
impl Wild {
    /// None if it has no wildcards.
    pub fn new(p: &str) -> Option<Wild> {
        p.contains(['*', '?']).then(|| Wild::of(p))
    }
    /// With or without wildcards; `~` is itself when there are none.
    fn of(p: &str) -> Wild {
        let wild = p.contains(['*', '?']);
        let u: Vec<u16> = p.encode_utf16().collect();
        let is = |i: usize, c: char| u.get(i) == Some(&(c as u16));
        let (mut out, mut i) = (Vec::new(), 0);
        while i < u.len() {
            if wild && is(i, '~') && (is(i + 1, '*') || is(i + 1, '?') || is(i + 1, '~')) {
                i += 1;
                out.push(Part::Unit(u[i]));
            } else {
                out.push(match u[i] {
                    0x2a => Part::Run,
                    0x3f => Part::One,
                    u => Part::Unit(fold(u)),
                });
            }
            i += 1;
        }
        Wild(out)
    }
    /// The first place in a text, from one on, where it is.
    pub fn find(p: &str, s: &str, from: usize) -> Option<usize> {
        let mut w = Wild::of(p);
        w.0.push(Part::Run); // whatever follows it
        let u: Vec<u16> = s.encode_utf16().map(fold).collect();
        (from..=u.len()).find(|i| w.run(u.len() - i, |k| u[i + k]))
    }
    pub fn matches(&self, s: &str) -> bool {
        if s.is_ascii() {
            return self.run(s.len(), |i| s.as_bytes()[i].to_ascii_uppercase() as u16);
        }
        let u: Vec<u16> = s.encode_utf16().map(fold).collect();
        self.run(u.len(), |i| u[i])
    }
    fn run(&self, n: usize, at: impl Fn(usize) -> u16) -> bool {
        let (mut p, mut i) = (0, 0);
        let mut back: Option<(usize, usize)> = None; // after the last *, and where it was tried from
        while i < n {
            match self.0.get(p) {
                Some(Part::Run) => {
                    p += 1;
                    back = Some((p, i));
                    continue;
                }
                Some(Part::One) => {
                    (p, i) = (p + 1, i + 1);
                    continue;
                }
                Some(Part::Unit(u)) if *u == at(i) => {
                    (p, i) = (p + 1, i + 1);
                    continue;
                }
                _ => {}
            }
            let Some((q, from)) = back else { return false };
            back = Some((q, from + 1));
            (p, i) = (q, from + 1);
        }
        self.0[p..].iter().all(|x| matches!(x, Part::Run))
    }
}

/// Criteria as COUNTIF and SUMIF have them: ">5", "<>x", "=x", "x", with wildcards in text ("b*", "<>?x").
/// With `starts`, as the database functions read them: plain text ("App") is what a text starts with, and "=App" the whole of it.
pub struct Criterion {
    /// None for a value that isn't text: equal to it, and of its kind.
    op: Option<&'static str>,
    rhs: Scalar,
    wild: Option<Wild>,
}
impl Criterion {
    pub fn new(c: Scalar, starts: bool) -> Criterion {
        let Text(t) = &c else { return Criterion { op: None, rhs: c, wild: None } };
        let found = ["<=", ">=", "<>", "<", ">", "="].into_iter().find_map(|o| t.strip_prefix(o).map(|r| (o, r)));
        let (op, rest) = found.unwrap_or(("=", t));
        let n = numeric(rest);
        let wild = if n.is_none() && starts && found.is_none() {
            Wild::new(&format!("{rest}*"))
        } else if n.is_none() && matches!(op, "=" | "<>") { Wild::new(rest) } else { None };
        Criterion { op: Some(op), rhs: n.map_or_else(|| rest.into(), Num), wild }
    }
    pub fn meets(&self, v: &Scalar) -> bool {
        let Some(op) = self.op else { return equal(v, &self.rhs) && v.same_kind(&self.rhs) };
        if let Some(w) = &self.wild {
            return matches!(v, Text(s) if w.matches(s)) == (op == "=");
        }
        if op == "=" && matches!(&self.rhs, Text(s) if s.is_empty()) {
            return matches!(v, Blank) || matches!(v, Text(s) if s.is_empty());
        }
        if matches!(self.rhs, Num(_)) && !matches!(v, Num(_)) {
            return op == "<>";
        }
        let Ok(r) = compare(v, &self.rhs) else { return false };
        match op {
            "=" => r == Ordering::Equal,
            "<>" => r != Ordering::Equal,
            "<" => r == Ordering::Less,
            ">" => r == Ordering::Greater,
            "<=" => r != Ordering::Greater,
            _ => r != Ordering::Less,
        }
    }
}

/// A row, a column, or every cell of a table, to look along without copying it.
#[derive(Clone, Copy)]
pub struct Line<'a> {
    cells: &'a [Scalar],
    step: usize,
    n: usize,
}
impl<'a> Line<'a> {
    fn of(t: &'a Table) -> Line<'a> {
        Line { cells: &t.cells, step: 1, n: t.cells.len() }
    }
    pub fn col(t: &'a Table, j: usize) -> Line<'a> {
        Line { cells: t.cells.get(j..).unwrap_or(&[]), step: t.w, n: t.h }
    }
    pub fn row(t: &'a Table, i: usize) -> Line<'a> {
        Line { cells: t.row(i), step: 1, n: t.w }
    }
    /// The only row, or else the first column.
    fn along(t: &'a Table) -> Line<'a> {
        if t.h == 1 { Line::of(t) } else { Line::col(t, 0) }
    }
    fn at(&self, i: usize) -> &'a Scalar {
        self.cells.get(i * self.step).unwrap_or(&Blank)
    }
    fn iter(self) -> impl DoubleEndedIterator<Item = (usize, &'a Scalar)> {
        (0..self.n).map(move |i| (i, self.at(i)))
    }
}

/// Where a key is, from 1, or 0. Text keys may use wildcards.
pub fn find_exact(list: Line, key: &Scalar) -> usize {
    let wild = if let Text(k) = key { Wild::new(k) } else { None };
    let hit = |v: &Scalar| match &wild {
        Some(w) => matches!(v, Text(s) if w.matches(s)),
        None => !matches!(v, Blank) && equal(v, key),
    };
    list.iter().find(|(_, v)| hit(v)).map_or(0, |(i, _)| i + 1)
}

/// XLOOKUP's and XMATCH's search: a position from 1, or 0. match_mode 0 exact, -1 exact or the
/// next smaller, 1 exact or the next larger, 2 wildcards; search_mode 1 first to last, -1 last
/// to first, 2 and -2 a binary search of sorted data (searched here in full, which finds the
/// same for sorted data). Next smaller and larger go by Excel's order: numbers, then text, then TRUE and FALSE.
fn xfind(list: Line, key: &Scalar, (mode, search): (f64, f64)) -> R<usize> {
    if ![0.0, -1.0, 1.0, 2.0].contains(&mode) || ![1.0, -1.0, 2.0, -2.0].contains(&search) {
        return fail(Code::Value);
    }
    let wild = if let (2.0, Text(k)) = (mode, key) { Wild::new(k) } else { None };
    let mut best: Option<usize> = None;
    let mut look = |(i, v): (usize, &Scalar)| -> Option<usize> {
        if matches!(v, Blank | Bad(_)) {
            return None;
        }
        let hit = match &wild {
            Some(w) => matches!(v, Text(s) if w.matches(s)),
            None => equal(v, key) && v.same_kind(key),
        };
        if hit {
            return Some(i + 1);
        }
        if mode.abs() == 1.0 {
            let past = if mode == -1.0 { Ordering::Greater } else { Ordering::Less };
            if compare(v, key) != Ok(past) && best.is_none_or(|b| compare(v, list.at(b)) == Ok(past)) {
                best = Some(i);
            }
        }
        None
    };
    let hit = if search == -1.0 { list.iter().rev().find_map(&mut look) } else { list.iter().find_map(&mut look) };
    Ok(hit.unwrap_or_else(|| best.map_or(0, |b| b + 1)))
}
/// XLOOKUP's and XMATCH's optional modes: match_mode (0) and search_mode (1).
fn xmodes(args: Args, cx: &Cx, from: usize) -> R<(f64, f64)> {
    let m = given(args, from).map_or(Ok(0.0), |a| cx.number(a));
    let s = given(args, from + 1).map_or(Ok(1.0), |a| cx.number(a));
    Ok((m?.trunc(), s?.trunc()))
}

/// Approximate match: the last position whose value is the key or less, in an ascending list.
pub fn find_approx(list: Line, key: &Scalar) -> usize {
    let (mut lo, mut hi, mut best) = (0, list.n, 0);
    while lo < hi {
        let mid = (lo + hi - 1) / 2;
        match compare(list.at(mid), key) {
            Err(_) => return 0,
            Ok(Ordering::Greater) => hi = mid,
            Ok(_) => (best, lo) = (mid + 1, mid + 1),
        }
    }
    best
}
/// In a descending list: the last position whose value is the key or more.
fn find_approx_desc(list: Line, key: &Scalar) -> usize {
    list.iter().take_while(|(_, v)| matches!(compare(v, key), Ok(c) if c != Ordering::Less)).count()
}

/// A place in a list from a number counting from 1: None if it's no whole number, or below 1.
pub fn place(n: f64) -> Option<usize> {
    (n >= 1.0 && n.fract() == 0.0).then(|| n as usize - 1)
}

// ------------------------------------------------------------ the functions

fn lookup(args: Args, cx: &Cx) -> R<Value> {
    count(args, 2, 3)?;
    let key = cx.scalar(args[0]);
    if let Bad(e) = key {
        return Err(e);
    }
    let a = cx.table(args[1]);
    let ret = args.get(2).map(|e| cx.table(e));
    let (look, ret) = match &ret {
        Some(r) => (Line::of(&a), Line::of(r)),
        None if a.w > a.h && a.h > 0 => (Line { cells: &a.cells, step: 1, n: a.w }, Line { cells: a.row(a.h - 1), step: 1, n: a.w }),
        None => (Line::col(&a, 0), Line::col(&a, a.w.saturating_sub(1))),
    };
    match find_approx(look, &key) {
        i if i > 0 && i <= ret.n => Ok(ret.at(i - 1).clone().into()),
        _ => fail(Code::Na),
    }
}

fn index(args: Args, cx: &Cx) -> R<Value> {
    count(args, 2, 3)?;
    let whole = cx.eval(args[0]);
    let (r, c) = (cx.number(args[1]), args.get(2).map_or(Ok(1.0), |a| cx.number(a)));
    let (mut r, mut c) = (r?.trunc(), c?.trunc());
    let whole = if whole.is_array() { whole } else { Table::one(whole.scalar()).into() };
    let a = whole.clone().table();
    if a.h == 1 && args.len() < 3 {
        (r, c) = (1.0, r); // INDEX(row, n)
    } else if a.w == 1 && c == 0.0 {
        c = 1.0; // a column has one cell per row
    }
    if r < 0.0 || c < 0.0 {
        return fail(Code::Value);
    }
    if r == 0.0 && c == 0.0 {
        return Ok(whole);
    }
    if r == 0.0 {
        return match place(c).filter(|&c| c < a.w) {
            Some(c) => Ok(Table::column(a.col(c)).into()),
            None => fail(Code::Ref),
        };
    }
    if c == 0.0 {
        return match place(r).filter(|&r| r < a.h) {
            Some(r) => Ok(Table::line(a.row(r).to_vec()).into()),
            None => fail(Code::Ref),
        };
    }
    match (place(r), place(c)) {
        (Some(r), Some(c)) => a.get(r, c).cloned().map(Value::from).ok_or(Code::Ref.into()),
        _ => fail(Code::Ref),
    }
}

fn match_(args: Args, cx: &Cx) -> R<Value> {
    count(args, 2, 3)?;
    let (key, within) = (cx.scalar(args[0]), cx.table(args[1]));
    if within.h > 1 && within.w > 1 {
        return fails(Code::Na, "MATCH looks along one row or column");
    }
    let list = Line::along(&within);
    let mode = args.get(2).map_or(Ok(1.0), |a| cx.number(a))?;
    let i = if mode == 0.0 {
        find_exact(list, &key)
    } else if mode < 0.0 {
        find_approx_desc(list, &key)
    } else {
        find_approx(list, &key)
    };
    if i > 0 { Ok(i.into()) } else { fail(Code::Na) }
}

/// XLOOKUP(key, lookup_array, return_array, [if_not_found], [match_mode], [search_mode]): from
/// a column, the return array's row where the key is (a whole row, if it's wider); from a row, its column.
fn xlookup(args: Args, cx: &Cx) -> R<Value> {
    count(args, 3, 6)?;
    let (key, look, ret) = (cx.scalar(args[0]), cx.table(args[1]), cx.table(args[2]));
    let modes = xmodes(args, cx, 4)?;
    let by_row = look.h > 1 || look.w == 1; // a column (or one cell)
    if !by_row && look.h != 1 {
        return fail(Code::Value);
    }
    let list = if by_row { Line::col(&look, 0) } else { Line::of(&look) };
    if (if by_row { ret.h } else { ret.w }) != list.n {
        return fail(Code::Value);
    }
    let i = xfind(list, &key, modes)?;
    if i == 0 {
        return given(args, 3).map_or(fail(Code::Na), |a| Ok(cx.eval(a)));
    }
    let mut out = if by_row { Table::line(ret.row(i - 1).to_vec()) } else { Table::column(ret.col(i - 1)) };
    Ok(if out.cells.len() == 1 { out.cells.remove(0).into() } else { out.into() })
}

fn address(args: Args, cx: &Cx) -> R<Value> {
    count(args, 2, 5)?;
    let (r, c) = (cx.number(args[0]), cx.number(args[1]));
    let abs = given(args, 2).map_or(Ok(1.0), |a| cx.number(a));
    let a1 = given(args, 3).map_or(Ok(true), |a| cx.bool(a));
    let sheet = given(args, 4).map_or(Ok("".into()), |a| cx.text(a));
    let (row, col, mode, a1, sheet) = (r?.trunc(), c?.trunc(), abs?.trunc(), a1?, sheet?);
    if !(1.0..=1048576.0).contains(&row) || !(1.0..=16384.0).contains(&col) || !(1.0..=4.0).contains(&mode) {
        return fail(Code::Value);
    }
    let (row_abs, col_abs) = (mode <= 2.0, mode == 1.0 || mode == 3.0);
    let at = if a1 {
        format!("{}{}{}{row}", if col_abs { "$" } else { "" }, number_to_col(col as usize), if row_abs { "$" } else { "" })
    } else {
        let part = |c: char, n: f64, abs: bool| if abs { format!("{c}{n}") } else { format!("{c}[{n}]") };
        part('R', row, row_abs) + &part('C', col, col_abs)
    };
    if sheet.is_empty() {
        return Ok(at.into());
    }
    let b = sheet.as_bytes();
    let plain = (b[0].is_ascii_alphabetic() || b[0] == b'_') && b.iter().all(|&c| c.is_ascii_alphanumeric() || c == b'_' || c == b'.');
    Ok(if plain { format!("{sheet}!{at}") } else { format!("'{}'!{at}", sheet.replace('\'', "''")) }.into())
}

/// `String(value)` of something parsed from JSON.
fn json_text(j: &Json) -> String {
    match j {
        Json::Str(s) => s.to_string(),
        Json::Arr(a) => a.iter().map(|x| if matches!(x, Json::Null) { String::new() } else { json_text(x) }).collect::<Vec<_>>().join(","),
        Json::Obj(_) => "[object Object]".into(),
        Json::Num(n) => js::show(*n),
        j => j.to_string(),
    }
}

/// REFS(refField, "otherField"): follow a ref or list<ref> field of the current entity
/// and return `otherField` of each target. For rules; the first argument is a field's name.
fn refs(args: Args, cx: &Cx) -> R<Value> {
    count(args, 2, 2)?;
    let Expr::Name(name) = args[0] else { return fail(Code::Value) };
    let (raw, field) = (cx.scalar(args[0]), cx.text(args[1]));
    if let Bad(e) = raw {
        return Err(e);
    }
    let field = field?;
    let ids: Vec<String> = match raw {
        Blank => vec![],
        Text(t) if t.is_empty() => vec![],
        Text(t) if t.trim_start_matches(crate::text::js_space).starts_with('[') => match Json::parse(&t) {
            Ok(Json::Arr(a)) => a.iter().map(json_text).collect(),
            _ => return fail(Code::Value),
        },
        Text(t) => vec![t.to_string()],
        Num(n) => vec![js::show(n)],
        Bool(b) => vec![b.to_string()],
        Bad(e) => return Err(e),
    };
    let targets = cx.rule.as_ref().and_then(|r| cx.eng.ref_targets(&r.ty, name));
    Ok(column(ids.iter().map(|id| cx.entity_field(id, &field, targets.as_deref()).scalar())))
}

/// TEXT(value, format_text): a number in one of Excel's formats (numfmt.rs): "#,##0.00",
/// "yyyy-mm-dd", "0%", "# ?/?". Numeric text is the number; other text goes in the format's
/// text section (@), or as it is.
fn text(args: Args, cx: &Cx) -> R<Value> {
    count(args, 2, 2)?;
    let (v, f) = (cx.scalar(args[0]), cx.text(args[1]));
    if let Bad(e) = v {
        return Err(e);
    }
    let f = f?;
    let x = match &v {
        Bool(b) => return Ok(if *b { "TRUE" } else { "FALSE" }.into()),
        Text(t) => match v.to_number() {
            Ok(n) => n,
            Err(_) => return Ok(numfmt::apply_text(t, &f).into()),
        },
        v => v.num().unwrap_or(0.0),
    };
    numfmt::apply(x, &f).map(Value::from).ok_or_else(|| error(Code::Value, "A date before 1899-12-30"))
}

fn rand_array(args: Args, cx: &Cx) -> R<Value> {
    count(args, 0, 5)?;
    let mut n = [1.0, 1.0, 0.0, 1.0, 0.0];
    for (i, n) in n.iter_mut().enumerate() {
        if let Some(a) = given(args, i) {
            *n = cx.number(a)?;
        }
    }
    let [rows, cols, min, max, whole] = n;
    let (rows, cols, whole) = (rows.trunc(), cols.trunc(), whole != 0.0);
    if rows < 0.0 || cols < 0.0 || min > max {
        return fail(Code::Value);
    }
    if rows == 0.0 || cols == 0.0 {
        return fails(Code::Calc, "An empty array");
    }
    if rows * cols > 1e6 {
        return fail(Code::Num);
    }
    let (lo, hi) = if whole { (min.ceil(), max.floor()) } else { (min, max) };
    if whole && lo > hi {
        return fail(Code::Value);
    }
    let mut cells = Vec::with_capacity((rows * cols) as usize);
    for _ in 0..(rows * cols) as usize {
        let x = cx.random()?;
        cells.push(Num(if whole { lo + (x * (hi - lo + 1.0)).floor() } else { lo + x * (hi - lo) }));
    }
    Ok(Table::new(rows as usize, cols as usize, cells).into())
}

/// Each letter after something that isn't one in capitals, the rest in lower case ("1+i" is "1+I").
fn proper(s: &str) -> String {
    static LETTER: LazyLock<regress::Regex> = LazyLock::new(|| regress::Regex::with_flags(r"^\p{L}", "u").expect("a pattern"));
    let mut out = String::with_capacity(s.len());
    let mut after = false;
    for c in s.to_lowercase().chars() {
        let letter = if c.is_ascii() { c.is_ascii_alphabetic() } else { LETTER.find(c.encode_utf8(&mut [0; 4])).is_some() };
        if letter && !after { out.extend(c.to_uppercase()) } else { out.push(c) }
        after = letter;
    }
    out
}

const OWN: Funs = &[
    // ---------------------------------------------------------- math and aggregates
    ("SUM", |args, cx| {
        let mut t = 0.0;
        numbers(args, cx, |x| t += x)?;
        Ok(t.into())
    }),
    ("PRODUCT", |args, cx| {
        let (mut t, mut any) = (1.0, false);
        numbers(args, cx, |x| (t, any) = (t * x, true))?;
        Ok(if any { t } else { 0.0 }.into()) // no numbers at all: 0, as in Excel
    }),
    ("AVERAGE", |args, cx| {
        let (mut t, mut n) = (0.0, 0);
        numbers(args, cx, |x| (t, n) = (t + x, n + 1))?;
        mean(t, n)
    }),
    ("MIN", |args, cx| {
        let mut m: Option<f64> = None;
        numbers(args, cx, |x| m = Some(m.map_or(x, |m| js::min(m, x))))?;
        Ok(m.unwrap_or(0.0).into())
    }),
    ("MAX", |args, cx| {
        let mut m: Option<f64> = None;
        numbers(args, cx, |x| m = Some(m.map_or(x, |m| js::max(m, x))))?;
        Ok(m.unwrap_or(0.0).into())
    }),
    // From references and arrays, numbers; typed in, anything that reads as one (TRUE, "10").
    ("COUNT", |args, cx| {
        let mut n = 0;
        for a in args {
            n += match cx.eval(a) {
                Value::Array(v) => v.rows.cells.iter().filter(|x| matches!(x, Num(_))).count(),
                v if is_ref(a) => matches!(v, Value::One(Num(_))) as usize,
                _ if matches!(a, Expr::Omit) => 1, // left out between commas: a 0, counted (COUNT(1,,2) is 3)
                v => (v.number().is_ok() && !matches!(v.scalar(), Blank)) as usize,
            };
        }
        Ok(n.into())
    }),
    ("COUNTA", |args, cx| {
        let mut n = 0usize;
        all(args, cx, |v| n += !matches!(v, Blank) as usize);
        Ok(n.into())
    }),
    ("COUNTBLANK", |args, cx| {
        let mut n = 0usize;
        all(args, cx, |v| n += (matches!(v, Blank) || matches!(v, Text(s) if s.is_empty())) as usize);
        Ok(n.into())
    }),
    ("COUNTIF", |args, cx| {
        count(args, 2, 2)?;
        let range = range_arg(args[0], cx)?;
        let test = Criterion::new(cx.scalar(args[1]), false);
        Ok(range.cells.iter().filter(|v| test.meets(v)).count().into())
    }),
    ("SUMIF", |args, cx| Ok(ifs(args, cx)?.0.into())),
    ("AVERAGEIF", |args, cx| ifs(args, cx).and_then(|(t, n)| mean(t, n))),
    ("COUNTIFS", |args, cx| Ok(multi(args, cx, false, js::max)?.n.into())),
    ("SUMIFS", |args, cx| Ok(multi(args, cx, true, js::max)?.total.into())),
    ("AVERAGEIFS", |args, cx| multi(args, cx, true, js::max).and_then(|f| mean(f.total, f.n))),
    ("MAXIFS", |args, cx| Ok(multi(args, cx, true, js::max)?.best.unwrap_or(0.0).into())),
    ("MINIFS", |args, cx| Ok(multi(args, cx, true, js::min)?.best.unwrap_or(0.0).into())),
    // ARRAYFORMULA(expression), as in Google Sheets: the expression in array mode.
    ("ARRAYFORMULA", |args, cx| {
        count(args, 1, 1)?;
        Ok(cx.eval_array(args[0]))
    }),
    // Products cell by cell, summed. Arrays the same shape; what isn't a number counts as 0.
    ("SUMPRODUCT", |args, cx| {
        if args.is_empty() {
            return fail(Code::Value);
        }
        let arrays: Vec<Arc<Table>> = args.iter().map(|a| cx.eval_array(a).table()).collect(); // SUMPRODUCT((A1:A9>1)*B1:B9)
        if arrays.iter().any(|a| !a.same_shape(&arrays[0])) {
            return fail(Code::Value);
        }
        let mut total = 0.0;
        for k in 0..arrays[0].cells.len() {
            let mut p = 1.0;
            for a in &arrays {
                p *= match &a.cells[k] {
                    Bad(e) => return Err(e.clone()),
                    Num(n) => *n,
                    _ => 0.0,
                };
            }
            total += p;
        }
        Ok(total.into())
    }),
    ("COMBIN", |args, cx| {
        let (n, k) = two_whole(args, cx)?;
        if n < 0.0 || k < 0.0 || k > n {
            return fail(Code::Num);
        }
        let m = js::min(k, n - k);
        let (mut r, mut i) = (1.0, 1.0);
        while i <= m && f64::is_finite(r) {
            r = r * (n - m + i) / i;
            i += 1.0;
        }
        finite(js::round(r))
    }),
    ("PERMUT", |args, cx| {
        let (n, k) = two_whole(args, cx)?;
        if n < 0.0 || k < 0.0 || k > n {
            return fail(Code::Num);
        }
        let (mut r, mut i) = (1.0, 0.0);
        while i < k && f64::is_finite(r) {
            r *= n - i;
            i += 1.0;
        }
        finite(r)
    }),
    ("ABS", |a, cx| num1(a, cx, f64::abs)),
    // ATAN2(x, y): the angle of the point (x, y).
    ("ATAN2", |args, cx| {
        let (x, y) = two(args, cx)?;
        if x == 0.0 && y == 0.0 { fail(Code::Div0) } else { Ok(math::atan2(y, x).into()) }
    }),
    // FLOOR(x, step) and CEILING(x, step): Excel's older forms. 0 rounds to 0; a negative step needs a negative x.
    ("FLOOR", |a, cx| round_to_step(a, cx, false)),
    ("CEILING", |a, cx| round_to_step(a, cx, true)),
    ("TANH", |a, cx| num1(a, cx, math::tanh)),
    ("COTH", |a, cx| num1(a, cx, |x| if x == 0.0 { f64::NAN } else { 1.0 / math::tanh(x) })),
    ("FISHERINV", |a, cx| num1(a, cx, math::tanh)),
    // LOOKUP(key, lookup, [result]): the last position whose value is the key or less, in an ascending
    // list. With one array, it searches its first row if it's wider than tall, else its first
    // column, and returns from the last row or column.
    ("LOOKUP", lookup),
    // ACOT: between 0 and pi, as in Excel.
    ("ACOT", |a, cx| num1(a, cx, |x| std::f64::consts::FRAC_PI_2 - math::atan(x))),
    ("SQRT", |a, cx| num1(a, cx, f64::sqrt)),
    ("INT", |a, cx| num1(a, cx, f64::floor)),
    ("EXP", |a, cx| num1(a, cx, math::exp)),
    ("LN", |a, cx| num1(a, cx, math::log)),
    ("ROUND", |a, cx| round(a, cx, Round::Half)),
    ("ROUNDUP", |a, cx| round(a, cx, Round::Up)),
    ("ROUNDDOWN", |a, cx| round(a, cx, Round::Down)),
    ("TRUNC", |args, cx| {
        count(args, 1, 2)?;
        let (x, d) = (cx.number(args[0]), args.get(1).map_or(Ok(0.0), |a| cx.number(a)));
        let (x, d) = (x?, d?.trunc());
        Ok(if x < 0.0 { -round_to(-x, d, Round::Down) } else { round_to(x, d, Round::Down) }.into())
    }),
    ("MOD", |args, cx| {
        let (a, b) = two(args, cx)?;
        if b == 0.0 { fail(Code::Div0) } else { Ok((a - b * (a / b).floor()).into()) } // sign follows divisor, as in Excel
    }),
    ("POWER", |args, cx| two(args, cx).and_then(|(a, b)| finite(js::pow(a, b)))),
    // ---------------------------------------------------------- logic
    ("IF", |args, cx| {
        count(args, 2, 3)?;
        if cx.bool(args[0])? {
            return Ok(cx.eval(args[1]));
        }
        Ok(args.get(2).map_or(false.into(), |a| cx.eval(a)))
    }),
    ("IFS", |args, cx| {
        if args.len() < 2 || !args.len().is_multiple_of(2) {
            return fails(Code::Value, "IFS takes conditions and values in pairs");
        }
        for p in args.chunks(2) {
            if cx.bool(p[0])? {
                return Ok(cx.eval(p[1]));
            }
        }
        fail(Code::Na)
    }),
    // SUBTOTAL(function, ref1, ...): AVERAGE (1), COUNT, COUNTA, MAX, MIN, PRODUCT, STDEV.S, STDEV.P,
    // SUM, VAR.S, VAR.P (11), of the references. 101 to 111 are the same: there are no hidden rows.
    ("SUBTOTAL", |args, cx| {
        if args.len() < 2 {
            return fail(Code::Value);
        }
        let n = cx.number(args[0])?.trunc();
        match place(n % 100.0).and_then(|k| lookups::TOTALS.get(k)) {
            Some(f) if n <= 11.0 || (101.0..=111.0).contains(&n) => Ok(call(f, &args[1..], cx)),
            _ => fail(Code::Value),
        }
    }),
    // CHOOSE(i, a, b, ...): only the one chosen is evaluated.
    ("CHOOSE", |args, cx| {
        if args.len() < 2 {
            return fail(Code::Value);
        }
        place(cx.number(args[0])?.trunc()).and_then(|k| args[1..].get(k)).map_or(fail(Code::Value), |a| Ok(cx.eval(a)))
    }),
    // SWITCH(x, v1, r1, v2, r2, ..., [default]): the result for the first value equal to x.
    ("SWITCH", |args, cx| {
        if args.len() < 3 {
            return fail(Code::Value);
        }
        let x = cx.scalar(args[0]);
        if let Bad(e) = x {
            return Err(e);
        }
        let (pairs, rest) = args[1..].as_chunks::<2>();
        for p in pairs {
            if compare(&x, &cx.scalar(p[0]))? == Ordering::Equal {
                return Ok(cx.eval(p[1])); // a blank is 0 or "", as in Excel
            }
        }
        rest.first().map_or(fail(Code::Na), |a| Ok(cx.eval(a)))
    }),
    ("IFERROR", |args, cx| {
        count(args, 2, 2)?;
        let v = cx.eval(args[0]);
        Ok(if v.scalar().is_err() { cx.eval(args[1]) } else { v })
    }),
    ("IFNA", |args, cx| {
        count(args, 2, 2)?;
        let v = cx.eval(args[0]);
        Ok(if matches!(v.scalar(), Bad(e) if e.code == Code::Na) { cx.eval(args[1]) } else { v })
    }),
    ("AND", |args, cx| {
        let bs = logicals(args, cx)?;
        Ok((!args.iter().any(|a| matches!(a, Expr::Omit)) && bs.iter().all(|b| *b)).into()) // a left-out argument is FALSE
    }),
    ("OR", |args, cx| Ok(logicals(args, cx)?.iter().any(|b| *b).into())),
    // XOR(logical1, ...): whether an odd number of them are TRUE.
    ("XOR", |args, cx| Ok((logicals(args, cx)?.iter().filter(|b| **b).count() % 2 == 1).into())),
    ("NOT", |args, cx| {
        count(args, 1, 1)?;
        Ok((!cx.bool(args[0])?).into())
    }),
    ("ISBLANK", |args, cx| Ok(matches!(cx.scalar(args[0]), Blank).into())),
    // Sapwood's: a blank, on purpose. An override written =BLANK() takes the value away (§15.2).
    ("BLANK", |_, _| Ok(Blank.into())),
    ("ISERROR", |args, cx| Ok(cx.scalar(args[0]).is_err().into())),
    ("ISNUMBER", |args, cx| Ok(matches!(cx.scalar(args[0]), Num(_)).into())),
    ("ISTEXT", |args, cx| Ok(matches!(cx.scalar(args[0]), Text(_)).into())),
    // 1 number (a blank too), 2 text, 4 TRUE or FALSE, 16 an error, 64 an array.
    ("TYPE", |args, cx| {
        let n = match cx.eval(args[0]).scalar_unless_array() {
            None => 64.0,
            Some(Bad(_)) => 16.0,
            Some(Text(_)) => 2.0,
            Some(Bool(_)) => 4.0,
            _ => 1.0,
        };
        Ok(n.into())
    }),
    // ---------------------------------------------------------- text
    ("CONCAT", |args, cx| {
        let (mut s, mut bad) = (String::new(), None);
        all(args, cx, |v| {
            if bad.is_none() {
                v.to_text().map_or_else(|e| bad = Some(e), |t| s.push_str(&t));
            }
        });
        bad.map_or(Ok(s.into()), Err)
    }),
    ("TEXT", text),
    // RAND(): a number from 0 up to 1, the same every time for its cell.
    ("RAND", |args, cx| {
        count(args, 0, 0)?;
        Ok(cx.random()?.into())
    }),
    // RANDBETWEEN(bottom, top): a whole number from bottom to top, fixed for its cell, as RAND.
    ("RANDBETWEEN", |args, cx| {
        let (lo, hi) = two(args, cx)?;
        let (lo, hi) = (lo.ceil(), hi.floor());
        if lo > hi {
            return fail(Code::Num);
        }
        Ok((lo + (cx.random()? * (hi - lo + 1.0)).floor()).into())
    }),
    // RANDARRAY([rows], [columns], [min], [max], [whole_number]): an array of them (1 by 1, from
    // 0 to 1, by default), fixed for its cell, as RAND.
    ("RANDARRAY", rand_array),
    // CONCATENATE(text1, ...): one value each, unlike CONCAT (a range where one goes is its row's cell).
    ("CONCATENATE", |args, cx| {
        let mut s = String::new();
        for a in args {
            s.push_str(&cx.text(a)?);
        }
        Ok(s.into())
    }),
    ("LEN", |a, cx| text1(a, cx, |s| units(s).into())),
    ("PROPER", |a, cx| text1(a, cx, |s| proper(s).into())),
    ("UPPER", |a, cx| text1(a, cx, |s| s.to_uppercase().into())),
    ("LOWER", |a, cx| text1(a, cx, |s| s.to_lowercase().into())),
    ("TRIM", |a, cx| {
        text1(a, cx, |s| {
            let mut out = String::with_capacity(s.len());
            let mut space = false;
            for c in js_trim(s).chars() {
                if c != ' ' || !space {
                    out.push(c);
                }
                space = c == ' ';
            }
            out.into()
        })
    }),
    ("LEFT", |args, cx| {
        let (s, n) = (cx.text(args[0]), args.get(1).map_or(Ok(1.0), |a| cx.number(a)));
        let (s, n) = (s?, n?);
        if n < 0.0 { fail(Code::Value) } else { Ok(slice(&s, 0, n as usize).into()) }
    }),
    ("RIGHT", |args, cx| {
        let (s, n) = (cx.text(args[0]), args.get(1).map_or(Ok(1.0), |a| cx.number(a)));
        let (s, n) = (s?, n?);
        if n < 0.0 {
            return fail(Code::Value);
        }
        Ok(slice(&s, units(&s).saturating_sub(n as usize), usize::MAX).into())
    }),
    ("MID", |args, cx| {
        count(args, 3, 3)?;
        let (s, start, n) = (cx.text(args[0]), cx.number(args[1]), cx.number(args[2]));
        let (s, start, n) = (s?, start?, n?);
        if start < 1.0 || n < 0.0 {
            return fail(Code::Value);
        }
        let from = start as usize - 1;
        Ok(slice(&s, from, from.saturating_add(n as usize)).into())
    }),
    // ---------------------------------------------------------- formula and sheet info
    // FORMULATEXT(reference): the cell's formula as text; #N/A if it holds none.
    ("FORMULATEXT", |args, cx| {
        count(args, 1, 1)?;
        cx.formula_text(args[0])?.map(Value::from).ok_or_else(|| error(Code::Na, "The cell holds no formula"))
    }),
    // ISFORMULA(reference): whether the cell holds a formula.
    ("ISFORMULA", |args, cx| {
        count(args, 1, 1)?;
        if !is_ref(args[0]) {
            return fails(Code::Value, "ISFORMULA takes a cell reference");
        }
        Ok(cx.formula_text(args[0])?.is_some().into())
    }),
    // ISREF(value): whether it's a reference to cells (A1, B2:C9, or a LET name for one).
    ("ISREF", |args, _| {
        count(args, 1, 1)?;
        Ok(is_ref(args[0]).into())
    }),
    // AREAS(reference): how many areas it has. A reference here is always one.
    ("AREAS", |args, _| {
        count(args, 1, 1)?;
        if is_ref(args[0]) { Ok(1.0.into()) } else { fails(Code::Value, "AREAS takes a reference") }
    }),
    // SHEET([value]): the number of a reference's sheet, of a sheet named in text ("Items", or
    // "DLC/Items"), or of the formula's own, counting the sheets its pack can reach.
    ("SHEET", |args, cx| {
        count(args, 0, 1)?;
        match cx.sheet_number(given(args, 0))?.0 {
            0 => fails(Code::Na, "There's no sheet here"),
            n => Ok(n.into()),
        }
    }),
    // SHEETS([reference]): how many sheets the formula's pack can reach; 1 for a reference.
    ("SHEETS", |args, cx| {
        count(args, 0, 1)?;
        match given(args, 0) {
            Some(a) if !is_ref(a) => fails(Code::Value, "SHEETS takes a reference"),
            Some(a) => cx.sheet_number(Some(a)).map(|_| 1.0.into()),
            None => Ok(cx.sheet_number(None)?.1.into()),
        }
    }),
    // ---------------------------------------------------------- lookup
    ("ROW", |args, cx| Ok(cx.position(args.first().copied())?.0.into())),
    ("COLUMN", |args, cx| Ok(cx.position(args.first().copied())?.1.into())),
    ("ROWS", |args, cx| match cx.eval(args[0]) {
        Value::One(Bad(e)) => Err(e),
        v => Ok(v.table().h.into()),
    }),
    ("COLUMNS", |args, cx| match cx.eval(args[0]) {
        Value::One(Bad(e)) => Err(e),
        v => Ok(v.table().w.into()),
    }),
    // INDEX(array, row, [col]): a cell; row 0 is a whole column, col 0 a whole row (as arrays).
    ("INDEX", index),
    ("MATCH", match_),
    ("XLOOKUP", xlookup),
    // XMATCH(key, lookup_array, [match_mode], [search_mode]): XLOOKUP's search, as a position.
    ("XMATCH", |args, cx| {
        count(args, 2, 4)?;
        let (key, look) = (cx.scalar(args[0]), cx.table(args[1]));
        if look.h > 1 && look.w > 1 {
            return fail(Code::Na);
        }
        match xfind(Line::along(&look), &key, xmodes(args, cx, 2)?)? {
            0 => fail(Code::Na),
            i => Ok(i.into()),
        }
    }),
    // ADDRESS(row, column, [abs_num], [a1], [sheet_text]): "$B$3", "B$3", "R3C[2]", "'My Sheet'!$B$3".
    ("ADDRESS", address),
    // ---------------------------------------------------------- Sapwood
    // ENTITY(id, [type]): the entity with that ID; the type (or trait) says which when types share it (§5.2).
    ("ENTITY", |args, cx| {
        count(args, 1, 2)?;
        let (id, ty) = (cx.text(args[0]), given(args, 1).map(|a| cx.text(a)));
        let (id, ty) = (id?, ty.transpose()?);
        cx.entity(&id, ty.filter(|t| !t.is_empty()))
    }),
    // ENTITIES("Type"): a column of IDs; ENTITIES("Type", "field"): a column of that field.
    ("ENTITIES", |args, cx| {
        count(args, 1, 2)?;
        let (ty, field) = (cx.text(args[0]), args.get(1).map(|a| cx.text(a)));
        let (ty, field) = (ty?, field.transpose()?);
        Ok(column(cx.entities_of_type(&ty, field.as_deref())))
    }),
    // JSONLIST(value1, [value2, ...]): a JSON list of every value given, arrays row by row, as
    // text a list field's JSON cell reads (§6.5.1). Blanks are skipped; text is quoted and
    // escaped, numbers stay numbers, TRUE and FALSE are true and false, an entity is its ID.
    // The first error given is the result.
    ("JSONLIST", |args, cx| {
        if args.is_empty() {
            return fail(Code::Value);
        }
        let mut out: Vec<Json> = Vec::new();
        for a in args {
            let t = match cx.eval(a) {
                Value::Entity(id, _) => {
                    out.push(id.into());
                    continue;
                }
                v => v.table(),
            };
            for x in &t.cells {
                out.push(match x {
                    Bad(e) => return Err(e.clone()),
                    Blank => continue,
                    Text(s) if s.is_empty() => continue,
                    Text(s) => s.clone().into(),
                    Num(n) if !n.is_finite() => Json::Null,
                    Num(n) => Json::Num(*n),
                    Bool(b) => Json::Bool(*b),
                });
            }
        }
        Ok(Json::Arr(out.into()).to_string().into())
    }),
    ("REFS", refs),
];

/// How many arguments these take, for those that don't check for themselves.
fn arity(name: &str) -> Option<(usize, usize)> {
    Some(match name {
        "SUM" | "PRODUCT" | "AVERAGE" | "MIN" | "MAX" | "COUNT" | "COUNTA" | "AND" | "OR" | "CONCAT" | "CONCATENATE" => (1, 255),
        "COUNTBLANK" | "TYPE" | "ISBLANK" | "ISERROR" | "ISNUMBER" | "ISTEXT" | "ROWS" | "COLUMNS" => (1, 1),
        "BLANK" => (0, 0),
        "LEFT" | "RIGHT" => (1, 2),
        "ROW" | "COLUMN" => (0, 1),
        _ => return None,
    })
}

struct Entry {
    f: Fun,
    arity: Option<(usize, usize)>,
    toolpak: bool,
}
static ALL: LazyLock<HashMap<&'static str, Entry>> = LazyLock::new(|| {
    let mut all = HashMap::new();
    #[rustfmt::skip]
    let lists = [
        OWN, arrays::LIST, complex::LIST, database::LIST, dates::LIST, distributions::LIST, finance::LIST, fitting::LIST, lambda::LIST, loans::LIST, lookups::LIST,
        maths::LIST, samples::LIST, shapes::LIST, stats::LIST, textfns::LIST, words::LIST,
    ];
    let toolpak = |name: &str| TOOLPAK.contains(&name) || name.starts_with("IM");
    for list in lists {
        for &(name, f) in list {
            let twice = all.insert(name, Entry { f, arity: arity(name), toolpak: toolpak(name) });
            debug_assert!(twice.is_none(), "two of {name}");
        }
    }
    for (old, now) in stats::OLD_NAMES {
        let f = all[now].f;
        all.insert(old, Entry { f, arity: None, toolpak: toolpak(old) });
    }
    all
});

/// Every function a formula can call, by name.
pub fn names() -> Vec<&'static str> {
    let mut v: Vec<&str> = ALL.keys().copied().collect();
    v.sort_unstable();
    v
}

/// Functions left out on purpose, and why: their #NAME? says so, where a misspelt name says there's no such function.
fn not_offered(name: &str) -> Option<String> {
    let why = match name {
        "NOW" | "TODAY" => ": a formula gives the same result every time, so exports are reproducible. Type the date, or DATE(year, month, day)",
        "INDIRECT" | "OFFSET" => ": a reference made from text or counts can't follow rows and columns as they move. Use INDEX, or a range",
        "QUERY" | "IMPORTRANGE" | "IMPORTXML" | "IMPORTHTML" | "IMPORTDATA" | "IMPORTFEED" | "GOOGLEFINANCE" | "GOOGLETRANSLATE" | "DETECTLANGUAGE" | "IMAGE" | "SPARKLINE" => {
            ": it's Google Sheets', and reaches outside the sheet"
        }
        "WEBSERVICE" | "FILTERXML" | "RTD" | "CALL" | "REGISTER.ID" | "STOCKHISTORY" | "CUBEKPIMEMBER" | "CUBEMEMBER" | "CUBEMEMBERPROPERTY" | "CUBERANKEDMEMBER" | "CUBESET" | "CUBESETCOUNT" | "CUBEVALUE"
        | "PY" => ": it reaches outside the workbook",
        "GROUPBY" | "PIVOTBY" | "FORECAST.ETS" | "FORECAST.ETS.CONFINT" | "FORECAST.ETS.SEASONALITY" | "FORECAST.ETS.STAT" | "ODDFPRICE" | "ODDFYIELD" | "ODDLPRICE" | "ODDLYIELD" | "AMORDEGRC" | "AMORLINC"
        | "CELL" | "INFO" => " yet",
        _ => return None,
    };
    Some(format!("{name} isn't offered{why}"))
}

pub fn call(name: &str, args: Args, cx: &Cx) -> Value {
    let Some(e) = ALL.get(name) else {
        return error(Code::Name, not_offered(name).unwrap_or_else(|| format!("There's no function {name}"))).into();
    };
    if e.arity.is_some_and(|(min, max)| args.len() < min || args.len() > max) {
        return Code::Value.into();
    }
    if !e.toolpak {
        return (e.f)(args, cx).into();
    }
    // Each argument evaluated once, for the check and then the function: evaluating twice
    // would double the work at every level of QUOTIENT(QUOTIENT(...)).
    cx.once(args, |cx| {
        // (ACCRINT's calc_method is TRUE or FALSE.)
        if args.iter().enumerate().any(|(i, a)| !(name == "ACCRINT" && i == 7) && matches!(cx.eval(a), Value::One(Bool(_)))) {
            return error(Code::Value, format!("{name} doesn't take TRUE or FALSE")).into();
        }
        (e.f)(args, cx).into()
    })
}

/// The numbers of a list argument, as Excel reads them: from a range or array only the numbers
/// count; typed in, a value is converted. Or the first error.
pub fn number_list(e: &Bound, v: &Value) -> R<Vec<f64>> {
    let v = match v {
        Value::Array(a) => {
            let mut out = Vec::new();
            for x in &a.rows.cells {
                match x {
                    Bad(e) => return Err(e.clone()),
                    Num(n) => out.push(*n),
                    _ => {}
                }
            }
            return Ok(out);
        }
        v => v.scalar(),
    };
    Ok(match (&v, e) {
        (Bad(e), _) => return Err(e.clone()),
        (_, Expr::Omit) => vec![0.0], // left out between commas: 0, counted (STDEV(1,,3))
        (Num(n), _) => vec![*n],
        (_, Expr::Ref(_)) | (Blank, _) => vec![], // a single cell is a range too
        (Bool(b), _) => vec![*b as u8 as f64],
        (Text(s), _) => vec![numeric(s).ok_or(Code::Value)?],
    })
}
/// Text that's a number, as JavaScript reads one.
pub fn numeric(s: &str) -> Option<f64> {
    if js_trim(s).is_empty() { None } else { Some(js::number(s)).filter(|n| n.is_finite()) }
}
/// All the numbers of the arguments, as number lists; or the first error.
pub fn all_numbers(args: Args, cx: &Cx) -> R<Vec<f64>> {
    count(args, 1, usize::MAX)?;
    let mut out = Vec::new();
    for a in args {
        out.append(&mut number_list(a, &cx.eval(a))?);
    }
    Ok(out)
}
