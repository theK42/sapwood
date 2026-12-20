//! Formulas against rows and columns by ID (core's formula/bind.ts): typed text bound to them,
//! the JSON that's stored read for the engine, and text written from it.

use super::book::{Book, SheetN, can_reach, pack_name, sheet_shown};
use super::js;
use super::parse::{A1, Area, Cell, Code, Expr, Literal, Op, Raw, SheetText, number_to_col, parse};
use crate::doc::{AxisKind, Content, Doc};
use crate::grid::Slot;
use crate::json::{Json, Str};
use crate::obj;
use crate::share::{self, OWN, ROW};
use crate::text::{is_name, js_trim};
use std::sync::Arc;

/// Where a reference's row is: the formula's own, or another it names (by its place among them, share.rs).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RowAt {
    /// The whole column.
    Whole,
    Own,
    Other(u16),
}
/// One end of a reference, its column by number.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Point {
    pub row: RowAt,
    /// None: the whole row.
    pub col: Option<u32>,
    pub row_abs: bool,
    pub col_abs: bool,
}
/// A formula as the engine works it out.
pub type Bound = Expr<SheetN, Point>;

/// A kept formula (share.rs) made ready for the engine: one for every cell that has it.
#[derive(Debug)]
pub struct Formula {
    pub expr: Bound,
    /// The sheet each other row it names is on.
    pub others: Vec<SheetN>,
    /// The fields it reads of entities (`ENTITY("x").damage`): always written out, so a change
    /// to some fields of a type wakes only the formulas that name one of them.
    pub fields: Vec<Str>,
}

/// A formula's rows: the one it's on, and the others it names.
#[derive(Clone, Debug, Default)]
pub struct Rows {
    pub own: u32,
    pub others: Vec<u32>,
}
impl Rows {
    /// None: the whole column.
    pub fn at(&self, r: RowAt) -> Option<u32> {
        match r {
            RowAt::Whole => None,
            RowAt::Own => Some(self.own),
            RowAt::Other(i) => Some(self.others[i as usize]),
        }
    }
}

// ------------------------------------------------------------ typed text, bound

/// Rows and columns a formula named past its sheet's end, to be added there: the sheet, which, and their IDs.
pub type Appends = Vec<(SheetN, AxisKind, Vec<Str>)>;

/// Parsed text as it's stored (core's bind, as JSON). The error is what the cell shows, and why.
pub fn bind(raw: &Raw, doc: &Doc, book: &mut Book, host: SheetN, appends: &mut Appends) -> Result<Json, (Code, String)> {
    let go = |e: &Raw, book: &mut Book, appends: &mut Appends| bind(e, doc, book, host, appends);
    let one = |k: &str, e: &Raw, book: &mut Book, appends: &mut Appends| Ok(obj! {"k": k, "e": bind(e, doc, book, host, appends)?});
    Ok(match raw {
        Expr::Num(v) => obj! {"k": "num", "v": *v},
        Expr::Dur(t) => obj! {"k": "dur", "text": t},
        Expr::Text(v) => obj! {"k": "str", "v": v},
        Expr::Bool(v) => obj! {"k": "bool", "v": *v},
        Expr::Err(v) => obj! {"k": "err", "v": v.text()},
        Expr::Name(n) => obj! {"k": "name", "name": n},
        Expr::Omit => obj! {"k": "omit"},
        Expr::Array(rows) => {
            let one = |x: &Literal| match x {
                Literal::Num(v) => obj! {"k": "num", "v": *v},
                Literal::Text(v) => obj! {"k": "str", "v": v},
                Literal::Bool(v) => obj! {"k": "bool", "v": *v},
                Literal::Err(v) => obj! {"k": "err", "v": v.text()},
            };
            obj! {"k": "array", "rows": rows.iter().map(|r| r.iter().map(one).collect::<Vec<_>>().into()).collect::<Vec<Json>>()}
        }
        Expr::Ref(r) => {
            let sheet = sheet_of(&r.sheet, doc, book, host)?;
            let p = point(&r.p, sheet, doc, book, appends);
            let out = obj! {"k": "ref", "sheet": book.id(sheet), "explicit": r.explicit, "p": p};
            if r.spill { out.with("spill", true.into()) } else { out }
        }
        Expr::Range(r) => {
            let sheet = sheet_of(&r.sheet, doc, book, host)?;
            let (a, b) = (point(&r.a, sheet, doc, book, appends), point(&r.b, sheet, doc, book, appends));
            obj! {"k": "range", "sheet": book.id(sheet), "explicit": r.explicit, "a": a, "b": b}
        }
        Expr::Call(f, args) => {
            let args = args.iter().map(|a| go(a, book, appends)).collect::<Result<Vec<_>, _>>()?;
            obj! {"k": "call", "fn": f, "args": args}
        }
        Expr::Bin(op, b) => {
            let (l, r) = (go(&b.0, book, appends)?, go(&b.1, book, appends)?);
            obj! {"k": "bin", "op": op.text(), "l": l, "r": r}
        }
        Expr::Neg(e) => one("neg", e, book, appends)?,
        Expr::Pct(e) => one("pct", e, book, appends)?,
        Expr::Field(e, f) => one("field", e, book, appends)?.with("field", f.into()),
    })
}

fn sheet_of(s: &SheetText, doc: &Doc, book: &Book, host: SheetN) -> Result<SheetN, (Code, String)> {
    let Some((pack, name)) = s else { return Ok(host) };
    let from = &book.sheet(doc, host).pack;
    let Some(n) = book.resolve_sheet(doc, from, pack.as_deref(), name) else {
        return Err((Code::Ref, format!("No sheet '{}' reachable from pack '{}'", sheet_shown(s), pack_name(doc, from))));
    };
    let to = &book.sheet(doc, n).pack;
    if !can_reach(doc, from, to) {
        return Err((Code::Reach, format!("Pack '{}' cannot read sheet '{}' (pack '{}' is not itself or an ancestor)", pack_name(doc, from), sheet_shown(s), pack_name(doc, to))));
    }
    Ok(n)
}

fn point(a: &A1, sheet: SheetN, doc: &Doc, book: &mut Book, appends: &mut Appends) -> Json {
    let mut line = |axis, p: Option<f64>| p.map(|p| id_at(doc, book, sheet, axis, p as usize, appends));
    let (row, col) = (line(AxisKind::Row, a.row), line(AxisKind::Col, a.col));
    obj! {"row": row, "col": col, "rowAbs": a.row_abs, "colAbs": a.col_abs}
}

/// The ID at a position. A grid has no end: positions past it are added.
pub fn id_at(doc: &Doc, book: &mut Book, sheet: SheetN, axis: AxisKind, pos: usize, appends: &mut Appends) -> Str {
    let s = book.sheet(doc, sheet).clone();
    let positions = if axis == AxisKind::Row { book.rows(doc, sheet) } else { book.cols(doc, sheet) };
    if let Some(&n) = positions.live().get(pos - 1) {
        return s.axis(axis).id(n).into();
    }
    let past = pos - positions.len();
    let i = appends.iter().position(|a| a.0 == sheet && a.1 == axis).unwrap_or_else(|| {
        appends.push((sheet, axis, Vec::new()));
        appends.len() - 1
    });
    while appends[i].2.len() < past {
        let id = book.fresh(sheet, axis, |id| s.axis(axis).has_id(id));
        appends[i].2.push(id);
    }
    appends[i].2[past - 1].clone()
}

// ------------------------------------------------------------ stored JSON, for the engine

/// Who says which number a sheet, row or column has.
pub trait Numbers {
    fn sheet(&mut self, id: &str) -> SheetN;
    fn line(&mut self, sheet: SheetN, axis: AxisKind, id: &str) -> u32;
}
/// Gives one to what has none: a formula may name what isn't there, and comes to.
impl Numbers for (&mut Doc, &mut Book) {
    fn sheet(&mut self, id: &str) -> SheetN {
        self.1.number(id)
    }
    fn line(&mut self, sheet: SheetN, axis: AxisKind, id: &str) -> u32 {
        self.1.line(self.0, sheet, axis, id)
    }
}
/// Only looks: what has none is nowhere, which is enough to write a formula as text.
impl Numbers for (&Doc, &Book) {
    fn sheet(&mut self, id: &str) -> SheetN {
        self.1.find(id).unwrap_or(SheetN::MAX)
    }
    fn line(&mut self, sheet: SheetN, axis: AxisKind, id: &str) -> u32 {
        self.1.get(self.0, sheet).and_then(|s| s.axis(axis).ids.find(id)).unwrap_or(u32::MAX)
    }
}

/// A kept formula's template read for the engine.
pub fn compile(template: &str, numbers: &mut impl Numbers) -> Formula {
    // Rows are left out of the template as control characters, which JSON text can't have: read as text no ID is.
    let json = template.replace(OWN, "\"\\u0001\"").replace(ROW, "\"\\u0002\"");
    let json = Json::parse(&json).expect("a formula's JSON");
    let mut c = Compiler { numbers, others: Vec::new(), fields: Vec::new() };
    let expr = c.expr(&json);
    Formula { expr, others: c.others, fields: c.fields }
}

struct Compiler<'a, N: Numbers> {
    numbers: &'a mut N,
    others: Vec<SheetN>,
    fields: Vec<Str>,
}
fn literal(j: &Json) -> Option<Literal> {
    Some(match (&**j.text("k")?, j.get("v")?) {
        ("num", Json::Num(v)) => Literal::Num(*v),
        ("str", Json::Str(v)) => Literal::Text(v.clone()),
        ("bool", Json::Bool(v)) => Literal::Bool(*v),
        ("err", Json::Str(v)) => Literal::Err(Code::of(v)?),
        _ => return None,
    })
}
impl<N: Numbers> Compiler<'_, N> {
    /// What isn't a formula's part reads as an error, rather than stopping everything.
    fn expr(&mut self, j: &Json) -> Bound {
        self.part(j).unwrap_or(Expr::Err(Code::Error))
    }
    fn part(&mut self, j: &Json) -> Option<Bound> {
        let inner = |me: &mut Self| Some(Box::new(me.expr(j.get("e")?)));
        let explicit = matches!(j.get("explicit"), Some(Json::Bool(true)));
        Some(match &**j.text("k")? {
            "dur" => Expr::Dur(j.text("text")?.clone()),
            "name" => Expr::Name(j.text("name")?.clone()),
            "omit" => Expr::Omit,
            "array" => Expr::Array(Arc::new(j.get("rows")?.arr()?.iter().map(|r| r.arr()?.iter().map(literal).collect()).collect::<Option<_>>()?)),
            "ref" => {
                let sheet = self.numbers.sheet(j.text("sheet")?);
                let p = self.point(j.get("p")?, sheet)?;
                if p.row == RowAt::Whole || p.col.is_none() {
                    return None;
                }
                Expr::Ref(Box::new(Cell { sheet, explicit, p, spill: matches!(j.get("spill"), Some(Json::Bool(true))) }))
            }
            "range" => {
                let sheet = self.numbers.sheet(j.text("sheet")?);
                Expr::Range(Box::new(Area { sheet, explicit, a: self.point(j.get("a")?, sheet)?, b: self.point(j.get("b")?, sheet)? }))
            }
            "call" => Expr::Call(j.text("fn")?.clone(), Arc::new(j.get("args")?.arr()?.iter().map(|a| self.expr(a)).collect())),
            "bin" => {
                let op = Op::of(j.text("op")?)?;
                Expr::Bin(op, Box::new((self.expr(j.get("l")?), self.expr(j.get("r")?))))
            }
            "neg" => Expr::Neg(inner(self)?),
            "pct" => Expr::Pct(inner(self)?),
            "field" => {
                let f = j.text("field")?;
                if !self.fields.contains(f) {
                    self.fields.push(f.clone());
                }
                Expr::Field(inner(self)?, f.clone())
            }
            _ => match literal(j)? {
                Literal::Num(v) => Expr::Num(v),
                Literal::Text(v) => Expr::Text(v),
                Literal::Bool(v) => Expr::Bool(v),
                Literal::Err(v) => Expr::Err(v),
            },
        })
    }
    fn point(&mut self, j: &Json, sheet: SheetN) -> Option<Point> {
        let on = |k: &str| matches!(j.get(k), Some(Json::Bool(true)));
        let row = match j.get("row")? {
            Json::Null => RowAt::Whole,
            Json::Str(s) if **s == *"\u{1}" => RowAt::Own,
            Json::Str(s) if **s == *"\u{2}" => {
                self.others.push(sheet);
                RowAt::Other(u16::try_from(self.others.len() - 1).ok()?)
            }
            _ => return None,
        };
        let col = match j.get("col")? {
            Json::Null => None,
            Json::Str(s) => Some(self.numbers.line(sheet, AxisKind::Col, s)),
            _ => return None,
        };
        Some(Point { row, col, row_abs: on("rowAbs"), col_abs: on("colAbs") })
    }
}

// ------------------------------------------------------------ text

/// How references are written.
trait Refs<S, P> {
    fn cell(&self, c: &Cell<S, P>, out: &mut String);
    fn area(&self, a: &Area<S, P>, out: &mut String);
}

/// Levels doubled, so a left operand's can sit between two.
fn write<S, P>(e: &Expr<S, P>, outer: i32, refs: &impl Refs<S, P>, out: &mut String) {
    let text = |t: &str, out: &mut String| {
        out.push('"');
        out.push_str(&t.replace('"', "\"\""));
        out.push('"');
    };
    match e {
        Expr::Num(v) => out.push_str(&js::show(*v)),
        Expr::Dur(t) => out.push_str(t),
        Expr::Text(t) => text(t, out),
        Expr::Bool(b) => out.push_str(if *b { "TRUE" } else { "FALSE" }),
        Expr::Err(c) => out.push_str(c.text()),
        Expr::Name(n) => out.push_str(n),
        Expr::Omit => {}
        Expr::Array(rows) => {
            out.push('{');
            for (i, r) in rows.iter().enumerate() {
                if i > 0 {
                    out.push(';');
                }
                for (j, x) in r.iter().enumerate() {
                    if j > 0 {
                        out.push(',');
                    }
                    match x {
                        Literal::Num(v) => out.push_str(&js::show(*v)),
                        Literal::Text(t) => text(t, out),
                        Literal::Bool(b) => out.push_str(if *b { "TRUE" } else { "FALSE" }),
                        Literal::Err(c) => out.push_str(c.text()),
                    }
                }
            }
            out.push('}');
        }
        Expr::Ref(c) => refs.cell(c, out),
        Expr::Range(a) => refs.area(a, out),
        Expr::Call(f, args) => {
            // A value called is its callee, then the arguments: LAMBDA(x, x+1)(5).
            let mut args = args.iter();
            if f.is_empty()
                && let Some(callee) = args.next()
            {
                let bare = matches!(callee, Expr::Call(..));
                if !bare {
                    out.push('(');
                }
                write(callee, -2, refs, out);
                if !bare {
                    out.push(')');
                }
            }
            out.push_str(f);
            out.push('(');
            for (i, a) in args.enumerate() {
                if i > 0 {
                    out.push_str(", ");
                }
                write(a, -2, refs, out);
            }
            out.push(')');
        }
        Expr::Bin(op, b) => {
            let p = op.level() * 2;
            if p <= outer {
                out.push('(');
            }
            // Left to right: the right operand needs parentheses at the same level.
            write(&b.0, p - 1, refs, out);
            out.push_str(op.text());
            write(&b.1, p, refs, out);
            if p <= outer {
                out.push(')');
            }
        }
        Expr::Neg(e) => {
            out.push('-');
            write(e, 10, refs, out);
        }
        Expr::Pct(e) => {
            write(e, 12, refs, out);
            out.push('%');
        }
        Expr::Field(e, f) => {
            write(e, 12, refs, out);
            out.push('.');
            out.push_str(f);
        }
    }
}

struct Shown<'a> {
    doc: &'a Doc,
    book: &'a Book,
    rows: &'a Rows,
    host: SheetN,
}
/// `$A$1`, or what there is of it.
fn at(row: Option<usize>, col: Option<usize>, row_abs: bool, col_abs: bool, out: &mut String) {
    if let Some(c) = col {
        if col_abs {
            out.push('$');
        }
        out.push_str(&number_to_col(c));
    }
    if let Some(r) = row {
        if row_abs {
            out.push('$');
        }
        out.push_str(&r.to_string());
    }
}
fn quoted_sheet(name: &str, out: &mut String) {
    // A name that reads as a cell (AB12) is quoted too.
    let letters = name.bytes().take_while(u8::is_ascii_alphabetic).count();
    let cell = (1..=3).contains(&letters) && letters < name.len() && name.bytes().skip(letters).all(|c| c.is_ascii_digit());
    if is_name(name) && !cell {
        out.push_str(name);
    } else {
        out.push('\'');
        out.push_str(&name.replace('\'', "''"));
        out.push('\'');
    }
    out.push('!');
}
impl Shown<'_> {
    fn prefix(&self, sheet: SheetN, explicit: bool, out: &mut String) {
        if sheet == self.host && !explicit {
            return;
        }
        let target = self.book.sheet(self.doc, sheet);
        // Its name alone, if that's the same sheet from here; else its pack's too.
        let bare = self.book.resolve_sheet(self.doc, &self.book.sheet(self.doc, self.host).pack, None, &target.name) == Some(sheet);
        if bare { quoted_sheet(&target.name, out) } else { quoted_sheet(&format!("{}/{}", pack_name(self.doc, &target.pack), target.name), out) }
    }
}
impl Refs<SheetN, Point> for Shown<'_> {
    fn cell(&self, c: &Cell<SheetN, Point>, out: &mut String) {
        let place = || {
            self.book.has(c.sheet).then_some(())?;
            Some((self.book.rows(self.doc, c.sheet).pos(self.rows.at(c.p.row)?)?, self.book.cols(self.doc, c.sheet).pos(c.p.col?)?))
        };
        let Some((row, col)) = place() else { return out.push_str("#REF!") };
        self.prefix(c.sheet, c.explicit, out);
        at(Some(row), Some(col), c.p.row_abs, c.p.col_abs, out);
        if c.spill {
            out.push('#');
        }
    }
    fn area(&self, r: &Area<SheetN, Point>, out: &mut String) {
        if !self.book.has(r.sheet) {
            return out.push_str("#REF!");
        }
        // A deleted corner is drawn at the edge of what's left.
        let rows = self.rows.at(r.a.row).zip(self.rows.at(r.b.row)).map(|(a, b)| self.book.rows(self.doc, r.sheet).span(a, b));
        let cols = r.a.col.zip(r.b.col).map(|(a, b)| self.book.cols(self.doc, r.sheet).span(a, b));
        if rows == Some(None) || cols == Some(None) {
            return out.push_str("#REF!");
        }
        let (rows, cols) = (rows.flatten(), cols.flatten());
        self.prefix(r.sheet, r.explicit, out);
        at(rows.map(|r| r.0), cols.map(|c| c.0), r.a.row_abs, r.a.col_abs, out);
        out.push(':');
        at(rows.map(|r| r.1), cols.map(|c| c.1), r.b.row_abs, r.b.col_abs, out);
    }
}

/// A formula as text, as its sheet shows it now.
pub fn render(f: &Formula, rows: &Rows, host: SheetN, doc: &Doc, book: &Book) -> String {
    let mut out = String::from("=");
    write(&f.expr, -2, &Shown { doc, book, rows, host }, &mut out);
    out
}

/// Whether what a formula says depends on another sheet's rows and columns.
pub fn elsewhere(e: &Bound, host: SheetN) -> bool {
    match e {
        Expr::Ref(c) => c.sheet != host,
        Expr::Range(a) => a.sheet != host,
        Expr::Call(_, args) => args.iter().any(|a| elsewhere(a, host)),
        Expr::Bin(_, b) => elsewhere(&b.0, host) || elsewhere(&b.1, host),
        Expr::Neg(e) | Expr::Pct(e) | Expr::Field(e, _) => elsewhere(e, host),
        _ => false,
    }
}

// ------------------------------------------------------------ typed text, moved

/// Typed references, in A1, or in R1C1 relative to a cell.
struct Typed(Option<(f64, f64)>);
impl Typed {
    fn sheet(&self, s: &SheetText, out: &mut String) {
        if s.is_some() {
            quoted_sheet(&sheet_shown(s), out);
        }
    }
    fn point(&self, p: &A1, out: &mut String) {
        let Some((row, col)) = self.0 else { return at(p.row.map(|r| r as usize), p.col.map(|c| c as usize), p.row_abs, p.col_abs, out) };
        let mut one = |c: char, p: Option<f64>, abs: bool, from: f64| {
            if let Some(p) = p {
                out.push(c);
                out.push_str(&if abs { js::show(p) } else { format!("[{}]", js::show(p - from)) });
            }
        };
        one('R', p.row, p.row_abs, row);
        one('C', p.col, p.col_abs, col);
    }
}
impl Refs<SheetText, A1> for Typed {
    fn cell(&self, c: &Cell<SheetText, A1>, out: &mut String) {
        self.sheet(&c.sheet, out);
        self.point(&c.p, out);
        if c.spill {
            out.push('#');
        }
    }
    fn area(&self, a: &Area<SheetText, A1>, out: &mut String) {
        self.sheet(&a.sheet, out);
        self.point(&a.a, out);
        out.push(':');
        self.point(&a.b, out);
    }
}

/// Relative references moved by rows and columns. None if one goes off the grid.
fn shift(e: &Raw, rows: f64, cols: f64) -> Option<Raw> {
    let pt = |a: &A1| {
        let row = a.row.map(|r| if a.row_abs { r } else { r + rows });
        let col = a.col.map(|c| if a.col_abs { c } else { c + cols });
        (row.is_none_or(|r| r >= 1.0) && col.is_none_or(|c| c >= 1.0)).then_some(A1 { row, col, ..*a })
    };
    let one = |e: &Raw| shift(e, rows, cols).map(Box::new);
    Some(match e {
        Expr::Ref(c) => Expr::Ref(Box::new(Cell { p: pt(&c.p)?, ..(**c).clone() })),
        Expr::Range(r) => Expr::Range(Box::new(Area { a: pt(&r.a)?, b: pt(&r.b)?, ..(**r).clone() })),
        Expr::Call(f, args) => Expr::Call(f.clone(), Arc::new(args.iter().map(|a| shift(a, rows, cols)).collect::<Option<_>>()?)),
        Expr::Bin(op, b) => Expr::Bin(*op, Box::new((shift(&b.0, rows, cols)?, shift(&b.1, rows, cols)?))),
        Expr::Neg(e) => Expr::Neg(one(e)?),
        Expr::Pct(e) => Expr::Pct(one(e)?),
        Expr::Field(e, f) => Expr::Field(one(e)?, f.clone()),
        _ => e.clone(),
    })
}

/// Formula text typed at one cell, as it reads moved by rows and columns (copy and paste, fill).
/// A reference moved off the grid makes it `=#REF!`. Text that's no formula is unchanged.
pub fn move_formula(input: &str, rows: f64, cols: f64) -> String {
    if !input.starts_with('=') || input.len() < 2 {
        return input.into();
    }
    let Ok(e) = parse(input, false) else { return input.into() };
    let Some(e) = shift(&e, rows, cols) else { return "=#REF!".into() };
    let mut out = String::from("=");
    write(&e, -2, &Typed(None), &mut out);
    out
}
/// Formula text typed at a cell in relative R1C1 form (`=R[0]C[-2]*2`). None if it's no formula.
pub fn formula_r1c1(input: &str, row: f64, col: f64) -> Option<String> {
    if !input.starts_with('=') || input.len() < 2 {
        return None;
    }
    let mut out = String::from("=");
    write(&parse(input, false).ok()?, -2, &Typed(Some((row, col))), &mut out);
    Some(out)
}

// ------------------------------------------------------------ what's typed

/// What's typed into a cell as stored content: a formula bound, or a literal (core's parseInput).
pub fn parse_input(input: &str, doc: &Doc, book: &mut Book, host: SheetN, appends: &mut Appends) -> Option<Content> {
    if input.len() > 1 && input.starts_with('=') {
        let bad = |code: Code, message: String| Content::Bad(obj! {"bad": input, "code": code.text(), "message": message}.to_string().into());
        let raw = match parse(input, false) {
            Ok(raw) => raw,
            Err(m) => return Some(bad(Code::Error, m)),
        };
        return Some(match bind(&raw, doc, book, host, appends) {
            Ok(j) => Content::Formula(j.to_string().into()),
            Err((code, m)) => bad(code, m),
        });
    }
    typed_literal(input)
}
/// A literal as it's typed; None for nothing.
fn typed_literal(input: &str) -> Option<Content> {
    if input.is_empty() {
        return None;
    }
    if let Some(t) = input.strip_prefix('\'') {
        return Some(Content::Text(t.into()));
    }
    let t = js_trim(input);
    if js::is_decimal(t) {
        return Some(Content::Num(js::number(t)));
    }
    Some(match input.len() < 12 {
        true if input.to_uppercase() == "TRUE" => Content::Bool(true),
        true if input.to_uppercase() == "FALSE" => Content::Bool(false),
        _ => Content::Text(input.into()),
    })
}

/// What to type for this text, as a cell holds it: a ' first, where it would be read as something else.
pub fn typed_text(t: &str) -> String {
    let same = !t.starts_with(['=', '\'']) && matches!(typed_literal(t), Some(Content::Text(x)) if *x == *t);
    if same { t.into() } else { format!("'{t}") }
}

/// A cell's formula as text, or what was typed if it's no formula. None for anything else.
pub fn formula_text(doc: &Doc, book: &Book, sheet: SheetN, row: u32, col: u32) -> Option<String> {
    match book.get(doc, sheet)?.cells.get(row, col)? {
        Slot::Formula(t, others) => {
            let f = compile(t, &mut (doc, book));
            let rows = rows_of(&f, others, row, &mut (doc, book));
            Some(render(&f, &rows, sheet, doc, book))
        }
        Slot::Bad(b) => Json::parse(b).ok()?.text("bad").map(|t| t.to_string()),
        _ => None,
    }
}

/// The rows a cell's formula names, by number.
pub fn rows_of(f: &Formula, others: &str, own: u32, numbers: &mut impl Numbers) -> Rows {
    Rows { own, others: share::rows(others).zip(&f.others).map(|(id, &s)| numbers.line(s, AxisKind::Row, id)).collect() }
}

/// A rule's expression (§5.7), which has no grid: names, values and calls.
pub fn rule(raw: &Raw) -> Result<Bound, String> {
    let one = |e: &Raw| rule(e).map(Box::new);
    Ok(match raw {
        Expr::Num(v) => Expr::Num(*v),
        Expr::Dur(t) => Expr::Dur(t.clone()),
        Expr::Text(t) => Expr::Text(t.clone()),
        Expr::Bool(b) => Expr::Bool(*b),
        Expr::Err(c) => Expr::Err(*c),
        Expr::Name(n) => Expr::Name(n.clone()),
        Expr::Array(a) => Expr::Array(a.clone()),
        Expr::Omit => Expr::Omit,
        Expr::Ref(_) | Expr::Range(_) => return Err("A rule can't name cells".into()),
        Expr::Call(f, args) => Expr::Call(f.clone(), Arc::new(args.iter().map(rule).collect::<Result<_, _>>()?)),
        Expr::Bin(op, b) => Expr::Bin(*op, Box::new((rule(&b.0)?, rule(&b.1)?))),
        Expr::Neg(e) => Expr::Neg(one(e)?),
        Expr::Pct(e) => Expr::Pct(one(e)?),
        Expr::Field(e, f) => Expr::Field(one(e)?, f.clone()),
    })
}
