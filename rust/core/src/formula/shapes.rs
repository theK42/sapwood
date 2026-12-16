//! Arrays sorted, stacked, cut and made larger: SORT, SORTBY, HSTACK, TAKE, EXPAND and the rest
//! (a part of core's formula/arrays.ts).

use super::arrays::{MAX_CELLS, empty, sorted};
use super::functions::{Args, Cx, Funs, count, given};
use super::parse::Code;
use super::value::*;
use Scalar::{Blank, Num};
use std::cmp::Ordering;

/// 0 to n - 1 in the order of keys (and whether each descends), ties kept in order. Blanks go last either way.
fn order_by(n: usize, keys: &[(Vec<Scalar>, bool)]) -> Vec<usize> {
    sorted((0..n).collect(), &|x, y| {
        for (k, down) in keys {
            let c = match (&k[x], &k[y]) {
                (Blank, Blank) => continue,
                (Blank, _) => return Ordering::Greater,
                (_, Blank) => return Ordering::Less,
                (p, q) => compare(p, q).unwrap_or_else(|_| p.is_err().cmp(&q.is_err())), // errors after the rest
            };
            if c != Ordering::Equal {
                return if *down { c.reverse() } else { c };
            }
        }
        Ordering::Equal
    })
}
fn reordered(a: &Table, order: &[usize], rows: bool) -> Value {
    Table::make(a.h, a.w, |i, j| if rows { a.row(order[i])[j].clone() } else { a.row(i)[order[j]].clone() }).into()
}

/// SORT(array, [sort_index], [sort_order], [by_col]): its rows by a column, or with by_col its
/// columns by a row; several of each, as arrays.
fn sort(args: Args, cx: &Cx) -> R<Value> {
    count(args, 1, 4)?;
    let a = cx.table(args[0]);
    let list = |i: usize| -> Vec<R<f64>> {
        let Some(e) = given(args, i) else { return vec![Ok(1.0)] };
        cx.table(e).cells.iter().map(|v| v.to_number().map(f64::trunc)).collect()
    };
    let (by, orders) = (list(1), list(2));
    let by_col = given(args, 3).map_or(Ok(false), |a| cx.bool(a))?;
    let n = if by_col { a.h } else { a.w } as f64;
    if orders.len() != 1 && orders.len() != by.len() {
        return fail(Code::Value);
    }
    let mut keys = Vec::new();
    for (i, at) in by.into_iter().enumerate() {
        let (at, order) = (at?, orders[if orders.len() == 1 { 0 } else { i }].clone()?);
        if at < 1.0 || at > n || order.abs() != 1.0 {
            return fail(Code::Value);
        }
        let i = at as usize - 1;
        keys.push((if by_col { a.row(i).to_vec() } else { a.col(i) }, order < 0.0));
    }
    Ok(reordered(&a, &order_by(if by_col { a.w } else { a.h }, &keys), !by_col))
}

/// SORTBY(array, by_array1, [sort_order1], ...): the array's rows sorted by columns as tall
/// (or its columns by rows as wide), ascending (1) or descending (-1), ties kept in order.
fn sort_by(args: Args, cx: &Cx) -> R<Value> {
    count(args, 2, usize::MAX)?;
    let a = cx.table(args[0]);
    let mut keys = Vec::new();
    let mut by_rows = None;
    for i in (1..args.len()).step_by(2) {
        let b = cx.table(args[i]);
        let order = given(args, i + 1).map_or(Ok(1.0), |a| cx.number(a))?;
        if order.abs() != 1.0 {
            return fail(Code::Value);
        }
        // A column as tall as the array sorts its rows; a row as wide, its columns (one cell sorts one cell).
        let col = b.h == a.h && b.w == 1 && (a.h > 1 || a.w == 1);
        let row = b.h == 1 && b.w == a.w && a.w > 1;
        if !(col || row) || *by_rows.get_or_insert(col) != col {
            return fail(Code::Value);
        }
        keys.push((b.cells.clone(), order < 0.0));
    }
    let by_rows = by_rows.unwrap_or(true);
    Ok(reordered(&a, &order_by(if by_rows { a.h } else { a.w }, &keys), by_rows))
}

/// The most cells arrays put together have.
const MAX_STACK: usize = 20_000_000;
/// HSTACK and VSTACK: arrays side by side or one under another, #N/A where one is shorter.
fn stack(args: Args, cx: &Cx, down: bool) -> R<Value> {
    count(args, 1, usize::MAX)?;
    let all: Vec<_> = args.iter().map(|a| cx.table(a)).collect();
    let size = |t: &Table, d: bool| if d { t.h } else { t.w };
    let long: usize = all.iter().map(|t| size(t, down)).sum();
    let wide = all.iter().map(|t| size(t, !down)).max().unwrap_or(0);
    if long * wide > MAX_STACK {
        return fail(Code::Num);
    }
    let mut cells: Vec<Scalar> = Vec::with_capacity(long * wide);
    if down {
        for r in all.iter().flat_map(|t| t.rows()) {
            cells.extend_from_slice(r);
            cells.resize(cells.len() + wide - r.len(), Code::Na.into());
        }
        return Ok(Table::new(long, wide, cells).into());
    }
    for r in 0..wide {
        for t in &all {
            cells.extend((0..t.w).map(|c| t.get(r, c).cloned().unwrap_or(Code::Na.into())));
        }
    }
    Ok(Table::new(wide, long, cells).into())
}

/// TAKE and DROP(array, rows, [columns]): from the start, or with a negative count the end.
fn part(args: Args, cx: &Cx, take: bool) -> R<Value> {
    count(args, 2, 3)?;
    let t = cx.table(args[0]);
    let at = |i: usize| given(args, i).map(|a| cx.number(a).map(f64::trunc)).transpose();
    let (rows, cols) = (at(1), at(2));
    let span = |n: usize, c: Option<f64>| {
        let Some(c) = c else { return (0, n) };
        let k = (c.abs() as usize).min(n);
        match (take, c < 0.0) {
            (true, true) => (n - k, n),
            (true, false) => (0, k),
            (false, true) => (0, n - k),
            (false, false) => (k, n),
        }
    };
    let (rows, cols) = (rows?, cols?);
    let ((a, b), (c, d)) = (span(t.h, rows), span(t.w, cols));
    if a == b || c == d { empty() } else { Ok(Table::make(b - a, d - c, |i, j| t.row(a + i)[c + j].clone()).into()) }
}

/// EXPAND(array, rows, [columns], [pad_with]): made as large, padded with #N/A.
fn expand(args: Args, cx: &Cx) -> R<Value> {
    count(args, 2, 4)?;
    let t = cx.table(args[0]);
    let at = |i: usize, d: usize| given(args, i).map_or(Ok(d as f64), |a| cx.number(a).map(f64::trunc));
    let (h, w) = (at(1, t.h), at(2, t.w));
    let pad = given(args, 3).map_or(Code::Na.into(), |a| cx.scalar(a));
    let (h, w) = (h?, w?);
    if h < t.h as f64 || w < t.w as f64 {
        return fail(Code::Value);
    }
    if h * w > MAX_CELLS {
        return fail(Code::Num);
    }
    Ok(Table::make(h as usize, w as usize, |i, j| t.get(i, j).unwrap_or(&pad).clone()).into())
}

pub const LIST: Funs = &[
    ("SORT", sort),
    ("SORTBY", sort_by),
    ("HSTACK", |a, cx| stack(a, cx, false)),
    ("VSTACK", |a, cx| stack(a, cx, true)),
    ("TAKE", |a, cx| part(a, cx, true)),
    ("DROP", |a, cx| part(a, cx, false)),
    ("EXPAND", expand),
    ("TRANSPOSE", |args, cx| {
        count(args, 1, 1)?;
        Ok(cx.table(args[0]).transposed().into())
    }),
    // MUNIT(n): the identity matrix.
    ("MUNIT", |args, cx| {
        count(args, 1, 1)?;
        let n = cx.number(args[0])?.trunc();
        if n < 1.0 {
            return fail(Code::Value);
        }
        if n * n > MAX_CELLS {
            return fail(Code::Num);
        }
        Ok(Table::make(n as usize, n as usize, |i, j| Num((i == j) as u8 as f64)).into())
    }),
];
