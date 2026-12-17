//! Whether a cell's number is a date or a duration, to show it as one: from its field's type, the
//! literal typed, or what its formula makes, as Excel infers a format: `=DATE(...)` and
//! `=start + 7` are dates, `=end - start` and `=cooldown * 2` durations.

use super::bind::{Bound, Rows};
use super::dates::{DATE_RESULTS, DURATION_RESULTS};
use super::engine::Engine;
use super::sheets::{Compiled, Entry, FieldKind, Key, Sheets, TimeKind};
use super::parse::{Area, Expr, Op};
use super::value::Scalar;
use super::{bind::Point, book::SheetN};
use TimeKind::{Date, Duration};
use crate::grid::Slot;
use std::collections::HashSet;

/// Functions whose result is like their first argument (or the first one that's a date or duration).
#[rustfmt::skip]
const LIKE_ARGS: &[&str] = &[
    "SUM", "MIN", "MAX", "AVERAGE", "MEDIAN", "MODE.SNGL", "MODE", "ABS", "ROUND", "ROUNDUP", "ROUNDDOWN", "MROUND", "CEILING", "FLOOR",
    "CEILING.MATH", "FLOOR.MATH", "TRUNC", "INT", "LARGE", "SMALL", "PERCENTILE", "PERCENTILE.INC", "PERCENTILE.EXC", "QUARTILE",
    "QUARTILE.INC", "QUARTILE.EXC", "TRIMMEAN", "INDEX", "MINIFS", "MAXIFS", "MINA", "MAXA", "AVERAGEA", "SUMIFS", "AVERAGEIFS",
];
/// Functions whose result is one of some of their arguments: those, by position.
fn picks(f: &str, n: usize) -> Vec<usize> {
    match f {
        "IF" => vec![1, 2],
        "IFERROR" | "IFNA" => vec![0, 1],
        "VLOOKUP" | "HLOOKUP" => vec![1],
        "XLOOKUP" => vec![2, 3],
        "LOOKUP" => vec![2, 1],
        "SUMIF" | "AVERAGEIF" => vec![2, 0],
        "IFS" => (1..n).step_by(2).collect(),
        "CHOOSE" => (1..n).collect(),
        "SWITCH" => (2..n).step_by(2).collect(),
        _ => vec![],
    }
}

/// Finds one, visiting each formula once. Reading a formula may number a row or column that isn't
/// there, so it needs the sheets to itself; a version's reader copies them, which is quick.
struct Finder<'e> {
    eng: &'e mut Sheets,
    compiled: &'e mut Compiled,
    seen: HashSet<Key>,
}

impl Sheets {
    pub fn time_kind(&mut self, compiled: &mut Compiled, k: Key) -> Option<TimeKind> {
        Finder { eng: self, compiled, seen: HashSet::new() }.cell(k)
    }
}
impl Engine {
    pub fn time_kind(&mut self, k: Key) -> Option<TimeKind> {
        self.sheets.time_kind(&mut self.compiled, k)
    }
}

impl Finder<'_> {
    fn cell(&mut self, k: Key) -> Option<TimeKind> {
        let s = self.eng.book.get(&self.eng.doc, k.sheet())?.clone();
        if let Some(Slot::Text(t)) = s.cells.get(k.row(), k.col()) {
            return self.eng.time_of(&s, k, t).map(|t| t.1);
        }
        let number = |e: &Sheets| matches!(e.stored(k), Scalar::Num(_));
        match self.eng.entry(&s, k) {
            Entry::Spilled(a) => number(self.eng).then(|| self.formula(a))?, // shown as its formula's
            Entry::Formula if number(self.eng) => match self.eng.literal_kind(&s, k) {
                Some(FieldKind::Date) => Some(Date),
                Some(FieldKind::Duration) => Some(Duration),
                Some(FieldKind::Text) => None,
                _ => self.formula(k),
            },
            _ => None,
        }
    }
    fn formula(&mut self, k: Key) -> Option<TimeKind> {
        if !self.seen.insert(k) {
            return None;
        }
        let (f, rows) = self.compiled.formula(self.eng, k)?;
        self.expr(&f.expr, &rows)
    }
    fn first<'a>(&mut self, es: impl IntoIterator<Item = &'a Bound>, rows: &Rows) -> Option<TimeKind> {
        es.into_iter().find_map(|e| self.expr(e, rows))
    }
    fn expr(&mut self, e: &Bound, rows: &Rows) -> Option<TimeKind> {
        match e {
            Expr::Dur(_) => Some(Duration),
            Expr::Ref(r) => self.cell(Key::new(r.sheet, rows.at(r.p.row)?, r.p.col?)),
            Expr::Range(r) => self.range(r, rows),
            Expr::Neg(e) | Expr::Pct(e) => self.expr(e, rows),
            Expr::Field(_, f) => self.eng.field_time(f),
            Expr::Bin(op, b) => {
                let (l, r) = (self.expr(&b.0, rows), self.expr(&b.1, rows));
                match (op, l, r) {
                    (Op::Add, Some(Date), Some(Date)) => None,
                    (Op::Add, Some(Date), _) | (Op::Add, _, Some(Date)) => Some(Date),
                    (Op::Sub, Some(Date), Some(Date)) => Some(Duration),
                    (Op::Sub, Some(Date), _) => Some(Date),
                    (Op::Sub, _, Some(Date)) => None,
                    (Op::Add | Op::Sub, l, r) => l.or(r),
                    (Op::Mul, Some(Duration), None) | (Op::Mul, None, Some(Duration)) | (Op::Div, Some(Duration), None) => Some(Duration),
                    _ => None,
                }
            }
            Expr::Call(f, _) if DATE_RESULTS.contains(&&**f) => Some(Date),
            Expr::Call(f, _) if DURATION_RESULTS.contains(&&**f) => Some(Duration),
            Expr::Call(f, args) if LIKE_ARGS.contains(&&**f) => self.first(&args[..], rows),
            Expr::Call(f, args) => self.first(picks(f, args.len()).into_iter().filter_map(|i| args.get(i)), rows),
            _ => None,
        }
    }
    /// The first cells of a range that are dates or durations say what it holds.
    fn range(&mut self, r: &Area<SheetN, Point>, rows: &Rows) -> Option<TimeKind> {
        let s = self.eng.book.get(&self.eng.doc, r.sheet)?.clone();
        let ((top, bottom), (left, right)) = self.eng.spans(r.sheet, [rows.at(r.a.row), r.a.col, rows.at(r.b.row), r.b.col])?;
        let mut looked = 0;
        for c in left..=right {
            let col = self.eng.book.cols(&self.eng.doc, r.sheet).live()[c - 1];
            for i in top..=bottom {
                let k = Key::new(r.sheet, self.eng.book.rows(&self.eng.doc, r.sheet).live()[i - 1], col);
                if matches!(self.eng.entry(&s, k), Entry::None) || matches!(self.eng.value(k), Scalar::Blank) {
                    continue;
                }
                let found = self.cell(k);
                looked += 1;
                if found.is_some() || looked == 20 {
                    return found;
                }
            }
        }
        None
    }
}
