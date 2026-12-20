//! VLOOKUP and HLOOKUP, AGGREGATE, and tests of a value (parts of core's formula/functions.ts).

use super::bind::Bound;
use super::functions::{Args, Cx, Funs, Line, call, count, find_approx, find_exact, place};
use super::parse::{Code, Expr, Literal};
use super::value::*;
use Scalar::{Bad, Blank, Bool, Num, Text};

fn table_lookup(args: Args, cx: &Cx, across: bool) -> R<Value> {
    count(args, 3, 4)?;
    let (key, table) = (cx.scalar(args[0]), cx.table(args[1]));
    let (at, approx) = (cx.number(args[2]), args.get(3).map_or(Ok(true), |a| cx.bool(a)));
    if let Bad(e) = key {
        return Err(e);
    }
    let (n, approx) = (at?.trunc(), approx?);
    if n < 1.0 {
        return fail(Code::Value);
    }
    if n > if across { table.h } else { table.w } as f64 {
        return fail(Code::Ref);
    }
    let first = if across { Line::row(&table, 0) } else { Line::col(&table, 0) };
    let i = if approx { find_approx(first, &key) } else { find_exact(first, &key) };
    if i == 0 {
        return fail(Code::Na);
    }
    let n = n as usize;
    let (r, c) = if across { (n - 1, i - 1) } else { (i - 1, n - 1) };
    Ok(table.row(r)[c].clone().into())
}

/// A test of one value.
fn is(args: Args, cx: &Cx, f: fn(&Scalar) -> bool) -> R<Value> {
    count(args, 1, 1)?;
    Ok(f(&cx.scalar(args[0])).into())
}
/// ISEVEN and ISODD, by the whole part.
fn parity(args: Args, cx: &Cx, odd: f64) -> R<Value> {
    count(args, 1, 1)?;
    Ok(((cx.number(args[0])?.trunc() % 2.0).abs() == odd).into())
}

/// What SUBTOTAL and AGGREGATE do, from 1.
pub const TOTALS: [&str; 11] = ["AVERAGE", "COUNT", "COUNTA", "MAX", "MIN", "PRODUCT", "STDEV.S", "STDEV.P", "SUM", "VAR.S", "VAR.P"];
/// What else AGGREGATE does, from 12.
const MORE: [&str; 8] = ["MEDIAN", "MODE.SNGL", "LARGE", "SMALL", "PERCENTILE.INC", "QUARTILE.INC", "PERCENTILE.EXC", "QUARTILE.EXC"];
/// AGGREGATE(function, options, ref1, ...): SUBTOTAL's 11, MEDIAN (12) and MODE.SNGL, and of an
/// array and a k, LARGE (14), SMALL, PERCENTILE.INC, QUARTILE.INC, PERCENTILE.EXC, QUARTILE.EXC.
/// Options 2, 3, 6 and 7 leave errors out; the rest are about hidden rows, and there are none.
fn aggregate(args: Args, cx: &Cx) -> R<Value> {
    count(args, 3, usize::MAX)?;
    let (k, options) = (cx.number(args[0]), cx.number(args[1]));
    let (n, how) = (k?.trunc(), options?.trunc());
    let name = place(n).and_then(|k| TOTALS.iter().chain(&MORE).nth(k)).ok_or(Code::Value)?;
    if !(0.0..=7.0).contains(&how) || (n >= 14.0 && args.len() != 4) {
        return fail(Code::Value);
    }
    let rest = &args[2..];
    if how as u8 & 2 == 0 {
        return Ok(call(name, rest, cx));
    }
    let lists = if n >= 14.0 { 1 } else { rest.len() };
    // The lists again, written out without their errors (nor blanks, which none of these counts).
    let one = |v: &Scalar| match v {
        Num(n) => Some(vec![Literal::Num(*n)]),
        Text(t) => Some(vec![Literal::Text(t.clone())]),
        Bool(b) => Some(vec![Literal::Bool(*b)]),
        Blank | Bad(_) => None,
    };
    let clean: Vec<Bound> = rest[..lists].iter().map(|a| Expr::Array(cx.table(a).cells.iter().filter_map(one).collect::<Vec<_>>().into())).collect();
    let args: Vec<&Bound> = clean.iter().chain(rest[lists..].iter().copied()).collect();
    Ok(call(name, &args, cx))
}

pub const LIST: Funs = &[
    ("VLOOKUP", |a, cx| table_lookup(a, cx, false)),
    // HLOOKUP(key, table, row, [approximate]): the key in the first row, the value under it.
    ("HLOOKUP", |a, cx| table_lookup(a, cx, true)),
    ("AGGREGATE", aggregate),
    ("ISERR", |a, cx| is(a, cx, |v| matches!(v, Bad(e) if e.code != Code::Na))),
    ("ISNA", |a, cx| is(a, cx, |v| matches!(v, Bad(e) if e.code == Code::Na))),
    ("ISLOGICAL", |a, cx| is(a, cx, |v| matches!(v, Bool(_)))),
    ("ISNONTEXT", |a, cx| is(a, cx, |v| !matches!(v, Text(_)))),
    ("ISEVEN", |a, cx| parity(a, cx, 0.0)),
    ("ISODD", |a, cx| parity(a, cx, 1.0)),
    ("NA", |a, _| count(a, 0, 0).and(fail(Code::Na))),
    ("TRUE", |a, _| count(a, 0, 0).map(|_| true.into())),
    ("FALSE", |a, _| count(a, 0, 0).map(|_| false.into())),
    // N(value): a number as it is, TRUE as 1, anything else but an error as 0.
    ("N", |args, cx| {
        count(args, 1, 1)?;
        match cx.scalar(args[0]) {
            Bad(e) => Err(e),
            Num(n) => Ok(n.into()),
            v => Ok((matches!(v, Bool(true)) as u8 as f64).into()),
        }
    }),
];
