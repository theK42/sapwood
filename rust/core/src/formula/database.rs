//! Excel's database functions: DSUM(database, field, criteria) and the rest (core's
//! formula/database.ts). The database is a table with headings in its first row; the criteria,
//! headings with conditions under them. A row of the database counts when it meets every
//! condition of any one row of the criteria.

use super::bind::Bound;
use super::functions::{Args, Criterion, Cx, Funs, count, given, is_ref};
use super::parse::Code;
use super::value::*;
use super::{js, samples};
use crate::text::js_trim;
use Scalar::{Bad, Blank, Num, Text};
use std::sync::Arc;

fn name(v: &Scalar) -> String {
    v.to_text().map_or_else(|_| String::new(), |t| lower(js_trim(&t)).into_owned())
}
/// The rows of a range (or array, as Google Sheets takes).
fn range(e: &Bound, v: Value) -> R<Arc<Table>> {
    if v.is_array() {
        return Ok(v.table());
    }
    match v.scalar() {
        Bad(e) => Err(e),
        x if is_ref(e) => Ok(Table::one(x).into()),
        _ => fails(Code::Value, "Expected a range"),
    }
}

/// The field's cells in the rows that meet the criteria (for DCOUNT without a field, 1s).
fn matching(args: Args, cx: &Cx, optional: bool) -> R<Vec<Scalar>> {
    count(args, 3, 3)?;
    let (db, f, criteria) = (range(args[0], cx.eval(args[0])), cx.scalar(args[1]), range(args[2], cx.eval(args[2])));
    let db = db?;
    if let Bad(e) = f {
        return Err(e);
    }
    let criteria = criteria?;
    let heads: Vec<String> = db.row(0).iter().map(name).collect();
    let head = |v: &Scalar| {
        let n = name(v);
        heads.iter().position(|h| *h == n)
    };
    let at = if given(args, 1).is_some() || !optional {
        let i = match &f {
            Num(n) if n.trunc() >= 1.0 && n.trunc() <= heads.len() as f64 => Some(*n as usize - 1),
            Text(_) => head(&f),
            _ => None,
        };
        match i {
            None => return fails(Code::Value, "The database has no such field"),
            i => i,
        }
    } else {
        None
    };
    if criteria.h < 2 {
        return fails(Code::Value, "Criteria are headings with conditions under them");
    }
    let cols: Vec<Option<usize>> = criteria.row(0).iter().map(head).collect();
    let mut tests: Vec<Vec<(usize, Criterion)>> = Vec::new();
    for row in criteria.rows().skip(1) {
        let mut all = Vec::new();
        for (j, c) in row.iter().enumerate() {
            match c {
                Blank => continue, // anything
                Text(t) if t.is_empty() => continue,
                Bad(e) => return Err(e.clone()),
                _ => {}
            }
            let Some(col) = cols[j] else { return fails(Code::Value, "A condition's heading isn't one of the database's") };
            all.push((col, Criterion::new(c.clone(), true)));
        }
        tests.push(all);
    }
    let meets = |r: &&[Scalar]| tests.iter().any(|all| all.iter().all(|(col, t)| t.meets(&r[*col])));
    Ok(db.rows().skip(1).filter(meets).map(|r| at.map_or(Num(1.0), |i| r[i].clone())).collect())
}

/// The matching numbers; or the first error among the cells.
fn numbers(args: Args, cx: &Cx) -> R<Vec<f64>> {
    let mut out = Vec::new();
    for v in matching(args, cx, false)? {
        match v {
            Num(n) => out.push(n),
            Bad(e) => return Err(e),
            _ => {}
        }
    }
    Ok(out)
}
/// The numbers put together two by two, 0 if there are none.
fn reduced(args: Args, cx: &Cx, f: fn(f64, f64) -> f64) -> R<Value> {
    Ok(numbers(args, cx)?.into_iter().reduce(f).unwrap_or(0.0).into())
}

pub const LIST: Funs = &[
    ("DSUM", |a, cx| Ok(numbers(a, cx)?.iter().fold(0.0, |s, x| s + x).into())),
    ("DPRODUCT", |a, cx| reduced(a, cx, |a, b| a * b)),
    ("DAVERAGE", |a, cx| {
        let xs = numbers(a, cx)?;
        if xs.is_empty() { fail(Code::Div0) } else { Ok((xs.iter().fold(0.0, |s, x| s + x) / xs.len() as f64).into()) }
    }),
    ("DMAX", |a, cx| reduced(a, cx, js::max)),
    ("DMIN", |a, cx| reduced(a, cx, js::min)),
    ("DCOUNT", |a, cx| Ok(matching(a, cx, true)?.iter().filter(|x| matches!(x, Num(_))).count().into())),
    ("DCOUNTA", |a, cx| Ok(matching(a, cx, true)?.iter().filter(|x| !matches!(x, Blank)).count().into())),
    // DGET: the one match's cell: #VALUE! if there's none, #NUM! if there are more.
    ("DGET", |a, cx| {
        let mut cells = matching(a, cx, false)?;
        if cells.len() > 1 { fail(Code::Num) } else { cells.pop().map(Value::from).ok_or(Code::Value.into()) }
    }),
    ("DVAR", |a, cx| samples::var_s(&numbers(a, cx)?).map(Value::from)),
    ("DVARP", |a, cx| samples::var_p(&numbers(a, cx)?).map(Value::from)),
    ("DSTDEV", |a, cx| Ok(samples::var_s(&numbers(a, cx)?)?.sqrt().into())),
    ("DSTDEVP", |a, cx| Ok(samples::var_p(&numbers(a, cx)?)?.sqrt().into())),
];
