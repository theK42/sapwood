//! The functions that take a LAMBDA: MAP, REDUCE, SCAN, BYROW, BYCOL and MAKEARRAY (core's
//! formula/lambda.ts). LET, LAMBDA and ISOMITTED need the names in scope: cx.rs has them.

use super::bind::Bound;
use super::functions::{Args, Cx, Funs, count, given};
use super::parse::Code;
use super::value::*;
use std::sync::Arc;

/// The last argument, a LAMBDA taking `n` parameters.
fn lambda_of(args: Args, cx: &Cx, n: usize) -> R<Value> {
    let f = cx.eval(args.last().ok_or(Code::Value)?);
    match &f {
        Value::One(Scalar::Bad(e)) => Err(e.clone()),
        Value::Lambda(l) if l.params.len() == n => Ok(f),
        Value::Lambda(_) => fails(Code::Value, format!("The LAMBDA needs {n} parameter{} here", if n == 1 { "" } else { "s" })),
        _ => fails(Code::Value, "Expected a LAMBDA"),
    }
}

/// An array argument, read in array mode (MAP(A1:A3*2, ...)).
fn grid(e: &Bound, cx: &Cx) -> Arc<Table> {
    cx.eval_array(e).table()
}

/// What a LAMBDA gave for one cell: a single value (an array in a cell is #CALC!, as in Excel).
fn one(v: Value) -> Scalar {
    match v {
        Value::Array(a) if a.rows.cells.len() != 1 => error(Code::Calc, "The LAMBDA gave an array where one value goes").into(),
        Value::Array(a) => a.rows.cells[0].clone(),
        v => v.scalar(),
    }
}

pub const LIST: Funs = &[
    // MAP(array1, [array2, ...], lambda): the LAMBDA on each cell (and the cells at the same place
    // in the other arrays). A single value goes with every cell; past a smaller array's edge, #N/A.
    ("MAP", |args, cx| {
        if args.len() < 2 {
            return fail(Code::Value);
        }
        let f = lambda_of(args, cx, args.len() - 1)?;
        let gs: Vec<Arc<Table>> = args[..args.len() - 1].iter().map(|a| grid(a, cx)).collect();
        let (h, w) = (gs.iter().map(|g| g.h).max().unwrap_or(0), gs.iter().map(|g| g.w).max().unwrap_or(0));
        let at = |g: &Table, i, j| if g.cells.len() == 1 { g.cells[0].clone() } else { g.get(i, j).cloned().unwrap_or(Code::Na.into()) };
        Ok(Table::make(h, w, |i, j| one(cx.apply(&f, gs.iter().map(|g| at(g, i, j).into()).collect()))).into())
    }),
    // REDUCE([initial_value], array, lambda(accumulator, value)): the accumulator through every cell, by rows.
    ("REDUCE", |args, cx| {
        count(args, 3, 3)?;
        let f = lambda_of(args, cx, 2)?;
        let mut acc = given(args, 0).map_or(0.0.into(), |a| cx.eval(a));
        for x in &grid(args[1], cx).cells {
            acc = cx.apply(&f, vec![acc, x.clone().into()]);
        }
        Ok(acc)
    }),
    // SCAN([initial_value], array, lambda(accumulator, value)): REDUCE's accumulator after each cell, in the array's shape.
    ("SCAN", |args, cx| {
        count(args, 3, 3)?;
        let f = lambda_of(args, cx, 2)?;
        let mut acc = given(args, 0).map_or(0.0.into(), |a| cx.eval(a));
        let g = grid(args[1], cx);
        let mut step = |x: &Scalar| {
            let v = one(cx.apply(&f, vec![acc.clone(), x.clone().into()]));
            acc = v.clone().into();
            v
        };
        Ok(Table::make(g.h, g.w, |i, j| step(&g.row(i)[j])).into())
    }),
    // BYROW(array, lambda(row)): one value from each row, as a column.
    ("BYROW", |args, cx| {
        count(args, 2, 2)?;
        let f = lambda_of(args, cx, 1)?;
        let g = grid(args[0], cx);
        Ok(column(g.rows().map(|r| one(cx.apply(&f, vec![Table::line(r.to_vec()).into()])))))
    }),
    // BYCOL(array, lambda(column)): one value from each column, as a row.
    ("BYCOL", |args, cx| {
        count(args, 2, 2)?;
        let f = lambda_of(args, cx, 1)?;
        let g = grid(args[0], cx);
        Ok(Table::line((0..g.w).map(|j| one(cx.apply(&f, vec![Table::column(g.col(j)).into()]))).collect()).into())
    }),
    // MAKEARRAY(rows, cols, lambda(row, col)): an array of the LAMBDA's values at each row and column, from 1.
    ("MAKEARRAY", |args, cx| {
        count(args, 3, 3)?;
        let (r, c) = (cx.eval(args[0]), cx.eval(args[1]));
        if r.is_array() || c.is_array() {
            return fail(Code::Value); // a count, not an array
        }
        let (h, w) = (r.number()?.trunc(), c.number()?.trunc());
        if h < 1.0 || w < 1.0 {
            return fail(Code::Value);
        }
        if h * w > 1e6 {
            return fails(Code::Num, "Too many cells");
        }
        let f = lambda_of(args, cx, 2)?;
        Ok(Table::make(h as usize, w as usize, |i, j| one(cx.apply(&f, vec![(i + 1).into(), (j + 1).into()]))).into())
    }),
    // Here so they're listed as functions.
    ("LET", |_, _| fail(Code::Value)),
    ("LAMBDA", |_, _| fail(Code::Value)),
    ("ISOMITTED", |_, _| fail(Code::Value)),
];
