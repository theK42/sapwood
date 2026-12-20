//! Excel's functions that make arrays (MMULT, FREQUENCY, LINEST, LOGEST, UNIQUE, FILTER, ...) and
//! a few text ones (DOLLAR, FIXED, NUMBERVALUE, ERROR.TYPE): core's formula/arrays.ts.

use super::functions::{Args, Cx, Funs, count, given, number_list};
use super::parse::Code;
use super::value::*;
use super::{js, numfmt};
use crate::text::js_space;
use Scalar::{Bad, Blank, Num, Text};
use std::cmp::Ordering;

/// The most cells an array made from nothing has.
pub const MAX_CELLS: f64 = 1e6;

pub fn empty<T>() -> R<T> {
    fails(Code::Calc, "The result is empty")
}
pub type Matrix = Vec<Vec<f64>>;
/// A matrix of numbers; any cell that isn't one is #VALUE!.
pub fn matrix(v: Value) -> R<Matrix> {
    v.table()
        .rows()
        .map(|r| {
            r.iter()
                .map(|x| match x {
                    Num(n) => Ok(*n),
                    Bad(e) => Err(e.clone()),
                    _ => fail(Code::Value),
                })
                .collect()
        })
        .collect()
}
fn array(m: Matrix) -> Value {
    Table::from_rows(m.into_iter().map(|r| r.into_iter().map(Num).collect()).collect()).into()
}

/// Sorted, ties kept in order. (The standard library's may refuse an order that isn't a whole
/// one: numbers that agree to 15 digits are equal, but not all of a chain of them.)
pub fn sorted(v: Vec<usize>, cmp: &impl Fn(usize, usize) -> Ordering) -> Vec<usize> {
    if v.len() < 2 {
        return v;
    }
    let mut a = v;
    let b = sorted(a.split_off(a.len() / 2), cmp);
    let a = sorted(a, cmp);
    let mut out = Vec::with_capacity(a.len() + b.len());
    let (mut i, mut j) = (0, 0);
    while i < a.len() && j < b.len() {
        if cmp(a[i], b[j]) == Ordering::Greater {
            out.push(b[j]);
            j += 1;
        } else {
            out.push(a[i]);
            i += 1;
        }
    }
    out.extend(&a[i..]);
    out.extend(&b[j..]);
    out
}

/// A square matrix's determinant, by elimination with partial pivoting.
fn determinant(a: &Matrix) -> f64 {
    let (mut m, n, mut det) = (a.clone(), a.len(), 1.0);
    for c in 0..n {
        let mut p = c;
        for r in c + 1..n {
            if m[r][c].abs() > m[p][c].abs() {
                p = r;
            }
        }
        if m[p][c] == 0.0 {
            return 0.0;
        }
        if p != c {
            m.swap(c, p);
            det = -det;
        }
        det *= m[c][c];
        for r in c + 1..n {
            let f = m[r][c] / m[c][c];
            for j in c..n {
                m[r][j] -= f * m[c][j];
            }
        }
    }
    det
}

/// TOCOL and TOROW: an array's cells in order (by row, or by column), some skipped.
fn line(args: Args, cx: &Cx) -> R<Vec<Scalar>> {
    count(args, 1, 3)?;
    let a = cx.table(args[0]);
    let (ignore, by_col) = (given(args, 1).map_or(Ok(0.0), |a| cx.number(a)), given(args, 2).map_or(Ok(false), |a| cx.bool(a)));
    let (ignore, by_col) = (ignore?.trunc(), by_col?);
    if !(0.0..=3.0).contains(&ignore) {
        return fail(Code::Value);
    }
    let ignore = ignore as u8;
    let cells = if by_col { a.transposed().cells } else { a.cells.clone() };
    let kept: Vec<Scalar> = cells.into_iter().filter(|x| !((ignore & 1 > 0 && matches!(x, Blank)) || (ignore & 2 > 0 && x.is_err()))).collect();
    if kept.is_empty() { empty() } else { Ok(kept) }
}

/// WRAPROWS and WRAPCOLS.
fn wrap(args: Args, cx: &Cx, rows: bool) -> R<Value> {
    count(args, 2, 3)?;
    let a = cx.table(args[0]);
    if a.h > 1 && a.w > 1 {
        return fail(Code::Value); // a row or a column
    }
    let n = cx.number(args[1])?.trunc();
    if !(1.0..=MAX_CELLS).contains(&n) {
        return fail(Code::Num);
    }
    let pad = given(args, 2).map_or(Code::Na.into(), |a| cx.scalar(a));
    let n = n as usize;
    let mut cells = a.cells.clone();
    cells.resize(cells.len().next_multiple_of(n), pad);
    let t = Table::new(cells.len() / n, n, cells);
    Ok(if rows { t } else { t.transposed() }.into())
}

/// Inverse of a square matrix by Gauss-Jordan elimination; None if singular.
pub fn inverse(a: &Matrix) -> Option<Matrix> {
    let n = a.len();
    let size: Vec<f64> = (0..n).map(|c| a.iter().fold(0.0, |s, r| js::max(s, r[c].abs()))).collect();
    let mut m: Matrix = a.iter().enumerate().map(|(i, r)| r.iter().copied().chain((0..n).map(|j| (i == j) as u8 as f64)).collect()).collect();
    for c in 0..n {
        let mut p = c;
        for r in c + 1..n {
            if m[r][c].abs() > m[p][c].abs() {
                p = r;
            }
        }
        if m[p][c].abs().partial_cmp(&(1e-14 * size[c])) != Some(Ordering::Greater) {
            return None;
        }
        m.swap(c, p);
        let pivot = m[c][c];
        m[c].iter_mut().for_each(|x| *x /= pivot);
        let row = m[c].clone();
        for (r, line) in m.iter_mut().enumerate() {
            let f = line[c];
            if r != c && f != 0.0 {
                line.iter_mut().zip(&row).for_each(|(x, y)| *x -= f * y);
            }
        }
    }
    Some(m.into_iter().map(|mut r| r.split_off(n)).collect())
}

/// The mean: exactly the value, when they're all the same.
pub fn mean(xs: &[f64]) -> f64 {
    let Some(first) = xs.first() else { return f64::NAN };
    if xs.iter().all(|x| x == first) { *first } else { xs.iter().fold(0.0, |s, x| s + x) / xs.len() as f64 }
}

/// Rows or columns picked by number from 1, or from the end when negative.
fn choose(args: Args, cx: &Cx, cols: bool) -> R<Value> {
    count(args, 2, usize::MAX)?;
    let a = cx.table(args[0]);
    let lines = if cols { a.transposed() } else { (*a).clone() };
    let mut picked = Vec::new();
    for e in &args[1..] {
        for x in &cx.table(e).cells {
            let i = x.to_number()?.trunc();
            let at = if i < 0.0 { lines.h as f64 + i } else { i - 1.0 };
            if i == 0.0 || !(0.0..lines.h as f64).contains(&at) {
                return fail(Code::Value);
            }
            picked.push(lines.row(at as usize).to_vec());
        }
    }
    let t = Table::from_rows(picked);
    Ok(if cols { t.transposed() } else { t }.into())
}

/// A number with its decimal point moved `d` places to the right, as written.
fn shifted(x: f64, d: i64) -> f64 {
    let s = js::show(x);
    let (m, e) = s.split_once('e').unwrap_or((&s, "0"));
    js::number(&format!("{m}e{}", e.parse::<i64>().unwrap_or(0) + d))
}
/// A number rounded half away from zero to `d` places (negative: to tens, hundreds...), exactly as written.
fn round_to(x: f64, d: f64) -> f64 {
    let a = x.abs();
    if a >= 1e21 || d > 15.0 {
        return x; // past a double's digits, rounding changes nothing
    }
    if d < -21.0 {
        return 0.0;
    }
    let d = d as i64;
    js::sign(x) * shifted(js::round(shifted(a, d)), -d)
}

/// A number with `d` decimals (0 if negative) and, unless `plain`, thousands commas.
fn grouped(x: f64, d: f64, plain: bool) -> String {
    let mut s = js::fixed(x.abs(), d.clamp(0.0, 100.0) as usize);
    if d > 100.0 {
        s.push_str(&"0".repeat(d as usize - 100));
    }
    if plain {
        return s;
    }
    let (whole, frac) = s.split_once('.').map_or((&*s, None), |(a, b)| (a, Some(b)));
    let whole = if whole.bytes().all(|c| c.is_ascii_digit()) { numfmt::commas(whole) } else { whole.into() };
    frac.map_or(whole.clone(), |f| format!("{whole}.{f}"))
}

/// DOLLAR and FIXED: a number, the decimals (at most 127), and a flag, as text.
fn formatted(args: Args, cx: &Cx, max: usize, f: fn(f64, f64, bool) -> String) -> R<Value> {
    count(args, 1, max)?;
    let x = cx.number(args[0])?;
    let d = args.get(1).map_or(Ok(2.0), |a| cx.number(a))?.trunc();
    if d > 127.0 {
        return fail(Code::Value);
    }
    let flag = args.get(2).map_or(Ok(false), |a| cx.bool(a))?;
    Ok(f(round_to(x, d), d, flag).into())
}

/// UNIQUE(array, [by_col], [exactly_once]): rows (or columns) in order of first appearance, whatever their case.
fn unique(args: Args, cx: &Cx) -> R<Value> {
    count(args, 1, 3)?;
    let a = cx.table(args[0]);
    let (by_col, once) = (args.get(1).map_or(Ok(false), |a| cx.bool(a)), args.get(2).map_or(Ok(false), |a| cx.bool(a)));
    let (by_col, once) = (by_col?, once?);
    let mut lines = if by_col { a.transposed() } else { (*a).clone() };
    // A blank is "", to compare.
    let plain: Vec<Scalar> = lines.cells.iter().map(|v| if matches!(v, Blank) { "".into() } else { v.clone() }).collect();
    let row = |i: usize| &plain[i * lines.w..(i + 1) * lines.w];
    let same = |x: &[Scalar], y: &[Scalar]| x.iter().zip(y).all(|(a, b)| equal(a, b) && a.same_kind(b));
    let mut groups: Vec<(usize, usize)> = Vec::new();
    for i in 0..lines.h {
        match groups.iter_mut().find(|g| same(row(g.0), row(i))) {
            Some(g) => g.1 += 1,
            None => groups.push((i, 1)),
        }
    }
    let kept: Vec<usize> = groups.into_iter().filter(|g| !once || g.1 == 1).map(|g| g.0).collect();
    if kept.is_empty() {
        return empty();
    }
    let cells = kept.iter().flat_map(|&i| lines.row(i).to_vec()).collect();
    lines = Table::new(kept.len(), lines.w, cells);
    Ok(if by_col { lines.transposed() } else { lines }.into())
}

/// FILTER(array, include, [if_empty]): the rows of an array where include (a column as tall)
/// is true, or its columns where include (a row as wide) is; if_empty, or #CALC!, if none.
fn filter(args: Args, cx: &Cx) -> R<Value> {
    count(args, 2, 3)?;
    let (a, inc) = (cx.table(args[0]), cx.eval_array(args[1]).table()); // FILTER(A1:C9, B1:B9 > 30)
    let (by_row, by_col) = (inc.h == a.h && inc.w == 1, inc.h == 1 && inc.w == a.w);
    if !by_row && !by_col {
        return fail(Code::Value);
    }
    let mut keep = Vec::new();
    for (i, f) in inc.cells.iter().enumerate() {
        match f {
            Bad(e) => return Err(e.clone()),
            Text(_) => return fail(Code::Value),
            f if f.to_bool()? => keep.push(i),
            _ => {}
        }
    }
    if keep.is_empty() {
        return given(args, 2).map_or_else(|| fails(Code::Calc, "No rows match"), |a| Ok(cx.eval(a)));
    }
    Ok(if by_row && !(by_col && a.h == 1) {
        Table::new(keep.len(), a.w, keep.iter().flat_map(|&i| a.row(i).to_vec()).collect())
    } else {
        Table::make(a.h, keep.len(), |i, j| a.row(i)[keep[j]].clone())
    }
    .into())
}

/// TRIMRANGE(range, [trim_rows], [trim_cols]): the range without its blank rows and columns at
/// the edges: 0 none, 1 leading, 2 trailing, 3 both (the default).
fn trim_range(args: Args, cx: &Cx) -> R<Value> {
    count(args, 1, 3)?;
    let a = cx.table(args[0]);
    let (tr, tc) = (given(args, 1).map_or(Ok(3.0), |a| cx.number(a)), given(args, 2).map_or(Ok(3.0), |a| cx.number(a)));
    let (tr, tc) = (tr?.trunc(), tc?.trunc());
    if !(0.0..=3.0).contains(&tr) || !(0.0..=3.0).contains(&tc) {
        return fail(Code::Value);
    }
    let ends = |n: usize, how: f64, blank: &dyn Fn(usize) -> bool| {
        let (mut from, mut to, how) = (0, n, how as u8);
        while how & 1 > 0 && from < to && blank(from) {
            from += 1;
        }
        while how & 2 > 0 && from < to && blank(to - 1) {
            to -= 1;
        }
        (from, to)
    };
    let is_blank = |x: Option<&Scalar>| matches!(x, None | Some(Blank));
    let (r0, r1) = ends(a.h, tr, &|i| a.row(i).iter().all(|x| is_blank(Some(x))));
    let (c0, c1) = ends(a.w, tc, &|j| (0..a.h).all(|i| is_blank(a.get(i, j))));
    if r0 == r1 || c0 == c1 {
        return empty();
    }
    Ok(Table::make(r1 - r0, c1 - c0, |i, j| a.row(r0 + i)[c0 + j].clone()).into())
}

/// NUMBERVALUE(text, [decimal_separator], [group_separator]): text as a number, whatever its locale.
fn number_value(args: Args, cx: &Cx) -> R<Value> {
    count(args, 1, 3)?;
    let t = cx.text(args[0])?;
    let sep = |i: usize, d: char| args.get(i).map_or(Ok(d), |a| cx.text(a).map(|s| s.chars().next().unwrap_or(d))); // blank: the default
    let (dec, grp) = (sep(1, '.'), sep(2, ','));
    let (dec, grp) = (dec?, grp?);
    if dec == grp {
        return fail(Code::Value);
    }
    let s: String = t.chars().filter(|&c| !js_space(c)).collect();
    if s.is_empty() {
        return Ok(0.0.into());
    }
    let n = s.trim_end_matches('%');
    let pct = s.len() - n.len();
    let (whole, frac) = n.split_once(dec).map_or((n, None), |(a, b)| (a, Some(b)));
    if frac.is_some_and(|f| f.contains([dec, grp])) {
        return fail(Code::Value);
    }
    let mut digits = whole.replace(grp, "");
    if let Some(f) = frac {
        digits.push('.');
        digits.push_str(f);
    }
    if !js::is_decimal(&digits) {
        return fail(Code::Value);
    }
    let n = js::number(&digits) / js::pow(100.0, pct as f64);
    if n.is_finite() { Ok(n.into()) } else { fail(Code::Value) }
}

pub const LIST: Funs = &[
    ("MMULT", |args, cx| {
        count(args, 2, 2)?;
        let (a, b) = (matrix(cx.eval(args[0])), matrix(cx.eval(args[1])));
        let (a, b) = (a?, b?);
        if a.first().map_or(0, Vec::len) != b.len() {
            return fail(Code::Value);
        }
        let w = b.first().map_or(0, Vec::len);
        Ok(array(a.iter().map(|r| (0..w).map(|j| r.iter().zip(&b).fold(0.0, |s, (v, c)| s + v * c[j])).collect()).collect()))
    }),
    // FREQUENCY(data, bins): how many values fall in each bin (up to and including it), and above the last.
    ("FREQUENCY", |args, cx| {
        count(args, 2, 2)?;
        let (data, bins) = (number_list(args[0], &cx.eval(args[0])), number_list(args[1], &cx.eval(args[1])));
        let (data, bins) = (data?, bins?);
        let mut order: Vec<usize> = (0..bins.len()).collect();
        order.sort_by(|&a, &b| bins[a].partial_cmp(&bins[b]).unwrap_or(Ordering::Equal));
        let mut counts = vec![0usize; bins.len() + 1];
        for v in data {
            let at = order.partition_point(|&b| bins[b] < v);
            counts[order.get(at).copied().unwrap_or(bins.len())] += 1;
        }
        Ok(column(counts.into_iter().map(Scalar::from)))
    }),
    ("CHOOSECOLS", |a, cx| choose(a, cx, true)),
    ("CHOOSEROWS", |a, cx| choose(a, cx, false)),
    ("UNIQUE", unique),
    // SEQUENCE(rows, [columns], [start], [step]): numbers counting along each row, then down.
    ("SEQUENCE", |args, cx| {
        count(args, 1, 4)?;
        let mut n = [1.0; 4];
        for (i, n) in n.iter_mut().enumerate() {
            if let Some(a) = given(args, i) {
                *n = cx.number(a)?; // a blank cell is 0; left out, the default
            }
        }
        let [rows, cols, start, step] = [n[0].trunc(), n[1].trunc(), n[2], n[3]];
        if rows < 0.0 || cols < 0.0 {
            return fail(Code::Value);
        }
        if rows == 0.0 || cols == 0.0 {
            return empty();
        }
        if rows * cols > MAX_CELLS {
            return fail(Code::Num);
        }
        let (h, w) = (rows as usize, cols as usize);
        Ok(Table::make(h, w, |i, j| Num(start + (i * w + j) as f64 * step)).into())
    }),
    ("FILTER", filter),
    // TOCOL(array, [ignore], [scan_by_column]): one column; ignore 1 skips blanks, 2 errors, 3 both. TOROW, one row.
    ("TOCOL", |a, cx| Ok(column(line(a, cx)?))),
    ("TOROW", |a, cx| Ok(Table::line(line(a, cx)?).into())),
    // WRAPROWS(vector, wrap_count, [pad_with]): a row or column into rows of wrap_count, the last padded (#N/A). WRAPCOLS, into columns.
    ("WRAPROWS", |a, cx| wrap(a, cx, true)),
    ("WRAPCOLS", |a, cx| wrap(a, cx, false)),
    // MDETERM(array): a square matrix's determinant.
    ("MDETERM", |args, cx| {
        count(args, 1, 1)?;
        let m = matrix(cx.eval(args[0]))?;
        if m.iter().any(|r| r.len() != m.len()) { fail(Code::Value) } else { Ok(determinant(&m).into()) }
    }),
    // MINVERSE(array): a square matrix's inverse; #NUM! if it has none.
    ("MINVERSE", |args, cx| {
        count(args, 1, 1)?;
        let m = matrix(cx.eval(args[0]))?;
        if m.iter().any(|r| r.len() != m.len()) {
            return fail(Code::Value);
        }
        if determinant(&m) == 0.0 {
            return fail(Code::Num);
        }
        Ok(array(inverse(&m).ok_or(Code::Num)?))
    }),
    // PERCENTOF(data_subset, data_all): the subset's sum as a fraction of the whole's.
    ("PERCENTOF", |args, cx| {
        count(args, 2, 2)?;
        let (part, whole) = (number_list(args[0], &cx.eval(args[0])), number_list(args[1], &cx.eval(args[1])));
        let sum = |xs: Vec<f64>| xs.iter().fold(0.0, |s, x| s + x);
        let (part, whole) = (sum(part?), sum(whole?));
        if whole == 0.0 { fail(Code::Div0) } else { Ok((part / whole).into()) }
    }),
    ("TRIMRANGE", trim_range),
    // DOLLAR(number, [decimals]): "$1,234.57", negatives in brackets: "($1,234.57)".
    ("DOLLAR", |a, cx| {
        formatted(a, cx, 2, |x, d, _| {
            let s = grouped(x, d, false);
            if x < 0.0 { format!("(${s})") } else { format!("${s}") }
        })
    }),
    // FIXED(number, [decimals], [no_commas]): "1,234.57".
    ("FIXED", |a, cx| formatted(a, cx, 3, |x, d, plain| format!("{}{}", if x < 0.0 { "-" } else { "" }, grouped(x, d, plain)))),
    ("NUMBERVALUE", number_value),
    // ERROR.TYPE(value): Excel's number for an error (#DIV/0! is 2); #N/A for anything else.
    ("ERROR.TYPE", |args, cx| {
        count(args, 1, 1)?;
        let n = match cx.scalar(args[0]) {
            Bad(e) => match e.code {
                Code::Null => 1.0,
                Code::Div0 => 2.0,
                Code::Value => 3.0,
                Code::Ref => 4.0,
                Code::Name => 5.0,
                Code::Num => 6.0,
                Code::Na => 7.0,
                Code::Spill => 9.0,
                Code::Calc => 14.0,
                _ => return fail(Code::Na),
            },
            _ => return fail(Code::Na),
        };
        Ok(n.into())
    }),
];
