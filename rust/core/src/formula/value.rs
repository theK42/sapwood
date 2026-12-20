//! Values as formulas see them (core's formula/values.ts).

use super::bind::Bound;
use super::js;
use super::parse::Code;
use super::time::date_serial;
use crate::json::{Json, Str};
use crate::text::{js_cmp, js_trim};
use std::borrow::Cow;
use std::cell::{Cell, RefCell};
use std::cmp::Ordering;
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::Arc;

/// An error, and what's said of it.
#[derive(Clone, Debug, PartialEq)]
pub struct FError {
    pub code: Code,
    pub detail: Option<Str>,
}
impl From<Code> for FError {
    fn from(code: Code) -> FError {
        FError { code, detail: None }
    }
}
/// An error with something said of it.
pub fn error(code: Code, detail: impl Into<Str>) -> FError {
    FError { code, detail: Some(detail.into()) }
}
pub type R<T> = Result<T, FError>;
pub fn fail<T>(code: Code) -> R<T> {
    Err(code.into())
}
pub fn fails<T>(code: Code, detail: impl Into<Str>) -> R<T> {
    Err(error(code, detail))
}

#[derive(Clone, Debug)]
pub enum Scalar {
    Blank,
    Num(f64),
    Bool(bool),
    Text(Str),
    Bad(FError),
}
use Scalar::{Bad, Blank, Bool, Num, Text};

impl From<f64> for Scalar {
    fn from(n: f64) -> Scalar {
        Num(n)
    }
}
impl From<usize> for Scalar {
    fn from(n: usize) -> Scalar {
        Num(n as f64)
    }
}
impl From<bool> for Scalar {
    fn from(b: bool) -> Scalar {
        Bool(b)
    }
}
impl From<&str> for Scalar {
    fn from(s: &str) -> Scalar {
        Text(s.into())
    }
}
impl From<String> for Scalar {
    fn from(s: String) -> Scalar {
        Text(s.into())
    }
}
impl From<Str> for Scalar {
    fn from(s: Str) -> Scalar {
        Text(s)
    }
}
impl From<FError> for Scalar {
    fn from(e: FError) -> Scalar {
        Bad(e)
    }
}
impl From<Code> for Scalar {
    fn from(e: Code) -> Scalar {
        Bad(e.into())
    }
}
impl From<R<Scalar>> for Scalar {
    fn from(r: R<Scalar>) -> Scalar {
        r.unwrap_or_else(Bad)
    }
}

impl Scalar {
    pub fn is_err(&self) -> bool {
        matches!(self, Bad(_))
    }
    /// The number it is, if it is one: nothing's read as one.
    pub fn num(&self) -> Option<f64> {
        if let Num(n) = self { Some(*n) } else { None }
    }
    /// As arithmetic reads it. Date text reads as its serial, as in Excel: `="2026-11-14" + 7`.
    pub fn to_number(&self) -> R<f64> {
        match self {
            Blank => Ok(0.0),
            Num(n) => Ok(*n),
            Bool(b) => Ok(*b as u8 as f64),
            Text(s) => {
                let t = js_trim(s);
                if t.is_empty() {
                    return fail(Code::Value);
                }
                let n = js::number(t);
                if n.is_finite() { Ok(n) } else { date_serial(t).ok_or(Code::Value.into()) }
            }
            Bad(e) => Err(e.clone()),
        }
    }
    pub fn to_text(&self) -> R<Str> {
        Ok(match self {
            Blank => "".into(),
            Num(n) => format_number(*n).into(),
            Bool(b) => if *b { "TRUE" } else { "FALSE" }.into(),
            Text(s) => s.clone(),
            Bad(e) => return Err(e.clone()),
        })
    }
    pub fn to_bool(&self) -> R<bool> {
        match self {
            Blank => Ok(false),
            Num(n) => Ok(*n != 0.0),
            Bool(b) => Ok(*b),
            Text(s) if s.eq_ignore_ascii_case("TRUE") => Ok(true),
            Text(s) if s.eq_ignore_ascii_case("FALSE") => Ok(false),
            Text(_) => fail(Code::Value),
            Bad(e) => Err(e.clone()),
        }
    }
    /// Values as JavaScript's `===` has them, errors by what they say.
    pub fn same(&self, o: &Scalar) -> bool {
        match (self, o) {
            (Blank, Blank) => true,
            (Num(a), Num(b)) => a == b,
            (Bool(a), Bool(b)) => a == b,
            (Text(a), Text(b)) => a == b,
            (Bad(a), Bad(b)) => a == b,
            _ => false,
        }
    }
    /// The same kind of value (JavaScript's `typeof`; a blank and an error are both objects).
    pub fn same_kind(&self, o: &Scalar) -> bool {
        matches!((self, o), (Num(_), Num(_)) | (Bool(_), Bool(_)) | (Text(_), Text(_)) | (Blank | Bad(_), Blank | Bad(_)))
    }
}

/// A number as text, to 15 significant digits, as Excel shows it.
pub fn format_number(n: f64) -> String {
    if n.fract() == 0.0 { js::show(n) } else { js::show(js::precise(n, 15)) }
}

pub fn lower(s: &str) -> Cow<'_, str> {
    if s.bytes().any(|c| c.is_ascii_uppercase() || c >= 0x80) { Cow::Owned(s.to_lowercase()) } else { Cow::Borrowed(s) }
}

/// Excel's order: numbers, then text, whatever its case, then TRUE and FALSE. A blank is 0, "" or FALSE.
pub fn compare(a: &Scalar, b: &Scalar) -> R<Ordering> {
    let rank = |x: &Scalar, o: &Scalar| match (x, o) {
        (Num(_), _) => 0,
        (Text(_), _) => 1,
        (Bool(_), _) => 2,
        (_, Text(_)) => 1,
        (_, Bool(_)) => 2,
        _ => 0,
    };
    if let Bad(e) = a {
        return Err(e.clone());
    }
    if let Bad(e) = b {
        return Err(e.clone());
    }
    let (ra, rb) = (rank(a, b), rank(b, a));
    if ra != rb {
        return Ok(ra.cmp(&rb));
    }
    if ra == 1 {
        let text = |x: &Scalar| if let Text(s) = x { s.clone() } else { "".into() };
        let (x, y) = (text(a), text(b));
        return Ok(js_cmp(&lower(&x), &lower(&y)));
    }
    let (x, y) = (a.to_number()?, b.to_number()?);
    // As Excel: numbers that agree to 15 significant digits are equal, so 10s + 20s = 30s.
    if x == y || (x - y).abs() <= 1e-15 * x.abs().max(y.abs()) {
        return Ok(Ordering::Equal);
    }
    Ok(if x < y { Ordering::Less } else { Ordering::Greater })
}
/// Whether two values are equal as formulas compare them. Errors equal nothing.
pub fn equal(a: &Scalar, b: &Scalar) -> bool {
    compare(a, b) == Ok(Ordering::Equal)
}

// ------------------------------------------------------------ arrays, entities, LAMBDAs

/// Rows of values, all as long.
#[derive(Clone, Debug, Default)]
pub struct Table {
    pub h: usize,
    pub w: usize,
    /// Row by row.
    pub cells: Vec<Scalar>,
}
impl Table {
    pub fn new(h: usize, w: usize, cells: Vec<Scalar>) -> Table {
        debug_assert_eq!(h * w, cells.len());
        Table { h, w, cells }
    }
    pub fn make(h: usize, w: usize, mut f: impl FnMut(usize, usize) -> Scalar) -> Table {
        let mut cells = Vec::with_capacity(h * w);
        (0..h).for_each(|i| (0..w).for_each(|j| cells.push(f(i, j))));
        Table { h, w, cells }
    }
    /// From rows; a short one's filled out with blanks.
    pub fn from_rows(rows: Vec<Vec<Scalar>>) -> Table {
        let (h, w) = (rows.len(), rows.iter().map(Vec::len).max().unwrap_or(0));
        let mut cells = Vec::with_capacity(h * w);
        for mut r in rows {
            r.resize(w, Blank);
            cells.append(&mut r);
        }
        Table { h, w, cells }
    }
    pub fn one(v: Scalar) -> Table {
        Table { h: 1, w: 1, cells: vec![v] }
    }
    pub fn column(cells: Vec<Scalar>) -> Table {
        Table { h: cells.len(), w: 1, cells }
    }
    pub fn line(cells: Vec<Scalar>) -> Table {
        Table { h: 1, w: cells.len(), cells }
    }
    pub fn get(&self, i: usize, j: usize) -> Option<&Scalar> {
        if i < self.h && j < self.w { self.cells.get(i * self.w + j) } else { None }
    }
    pub fn row(&self, i: usize) -> &[Scalar] {
        &self.cells[i * self.w..(i + 1) * self.w]
    }
    pub fn rows(&self) -> impl ExactSizeIterator<Item = &[Scalar]> {
        (0..self.h).map(|i| self.row(i))
    }
    /// A column; blanks if it isn't there.
    pub fn col(&self, j: usize) -> Vec<Scalar> {
        (0..self.h).map(|i| self.get(i, j).cloned().unwrap_or(Blank)).collect()
    }
    /// The only row, or else the first column (what MATCH looks along).
    pub fn along(&self) -> Vec<Scalar> {
        if self.h == 1 { self.row(0).to_vec() } else { self.col(0) }
    }
    pub fn same_shape(&self, o: &Table) -> bool {
        self.h == o.h && self.w == o.w
    }
    pub fn transposed(&self) -> Table {
        Table::make(self.w, self.h, |i, j| self.cells[j * self.w + i].clone())
    }
    /// The cell an operator run cell by cell reads at a place: a single row or column is every one; past the edge, none.
    pub fn stretched(&self, i: usize, j: usize) -> Option<&Scalar> {
        self.get(if self.h == 1 { 0 } else { i }, if self.w == 1 { 0 } else { j })
    }
}

/// An array. `single`: what it gives where one value goes, if that isn't its top-left one.
#[derive(Clone, Debug)]
pub struct Array {
    pub rows: Arc<Table>,
    pub single: Option<Single>,
}
#[derive(Clone, Debug)]
pub enum Single {
    /// A range's, read by a formula in a cell: the one in the formula's own row or column, as
    /// Excel picks it (implicit intersection). `used` is set when it's asked for.
    Here(Box<Scalar>, Rc<Cell<bool>>),
    /// An argument of a function run once for each cell of it (cx.rs, `lifting`).
    Each(Rc<Each>),
}
#[derive(Debug)]
pub struct Each {
    pub rows: Arc<Table>,
    /// The cell this run is for; None for the first run.
    pub at: Rc<Cell<Option<(usize, usize)>>>,
    pub used: Cell<bool>,
}
impl Each {
    fn cell(&self) -> Scalar {
        match self.at.get() {
            None => {
                self.used.set(true);
                self.rows.get(0, 0).cloned().unwrap_or(Blank)
            }
            Some((i, j)) => self.rows.stretched(i, j).cloned().unwrap_or(Code::Na.into()),
        }
    }
}

impl Array {
    pub fn new(rows: Table) -> Array {
        Array { rows: Arc::new(rows), single: None }
    }
    pub fn scalar(&self) -> Scalar {
        match &self.single {
            None => self.rows.get(0, 0).cloned().unwrap_or(Blank),
            Some(Single::Here(v, used)) => {
                used.set(true);
                (**v).clone()
            }
            Some(Single::Each(e)) => e.cell(),
        }
    }
}

/// A LAMBDA: its parameters (upper case), its body (the last of `args`), and the names in scope
/// where it was made. A cell can't hold one: a LAMBDA left uncalled is #CALC!.
#[derive(Debug)]
pub struct Lambda {
    pub params: Vec<Str>,
    pub args: Arc<Vec<Bound>>,
    pub env: Option<Rc<Env>>,
}
/// What a LET or LAMBDA name stands for: a reference (read when used), or a value.
#[derive(Clone, Debug)]
pub enum Binding {
    Ref(Rc<Bound>),
    Value(Value),
    /// A LAMBDA's parameter its call left out (ISOMITTED).
    Omitted,
}
/// LET and LAMBDA names in scope, in upper case; `up` is the scope around this one.
#[derive(Debug)]
pub struct Env {
    pub names: RefCell<HashMap<Str, Binding>>,
    pub up: Option<Rc<Env>>,
}

#[derive(Clone, Debug)]
pub enum Value {
    One(Scalar),
    Array(Array),
    /// Its ID and type: types may share an ID (§5.2: idScope).
    Entity(Str, Str),
    Lambda(Rc<Lambda>),
}

macro_rules! one {
    ($($t:ty),*) => {$(impl From<$t> for Value {
        fn from(v: $t) -> Value {
            Value::One(v.into())
        }
    })*};
}
one!(f64, usize, bool, &str, String, Str, FError, Code, R<Scalar>);
impl From<Scalar> for Value {
    fn from(v: Scalar) -> Value {
        Value::One(v)
    }
}
impl From<Array> for Value {
    fn from(a: Array) -> Value {
        Value::Array(a)
    }
}
impl From<Table> for Value {
    fn from(t: Table) -> Value {
        Value::Array(Array::new(t))
    }
}
impl From<R<Value>> for Value {
    fn from(r: R<Value>) -> Value {
        r.unwrap_or_else(|e| Value::One(Bad(e)))
    }
}

pub fn column(values: impl IntoIterator<Item = Scalar>) -> Value {
    Table::column(values.into_iter().collect()).into()
}

impl Value {
    /// One value: an array's `single`, or its top-left one.
    pub fn scalar(&self) -> Scalar {
        match self {
            Value::One(v) => v.clone(),
            Value::Array(a) => a.scalar(),
            Value::Entity(..) => Code::Value.into(),
            Value::Lambda(_) => Bad(error(Code::Calc, "A LAMBDA needs calling: its arguments in parentheses after it")),
        }
    }
    /// The error it is, if it's one itself.
    pub fn err(&self) -> Option<&FError> {
        if let Value::One(Bad(e)) = self { Some(e) } else { None }
    }
    pub fn number(&self) -> R<f64> {
        self.scalar().to_number()
    }
    pub fn text(&self) -> R<Str> {
        self.scalar().to_text()
    }
    pub fn bool(&self) -> R<bool> {
        self.scalar().to_bool()
    }
    /// As an array, one value being one of one cell.
    pub fn table(self) -> Arc<Table> {
        match self {
            Value::Array(a) => a.rows,
            v => Arc::new(Table::one(v.scalar())),
        }
    }
    /// One value; None for an array, whose `single` isn't asked for.
    pub fn scalar_unless_array(&self) -> Option<Scalar> {
        if self.is_array() { None } else { Some(self.scalar()) }
    }
    pub fn is_array(&self) -> bool {
        matches!(self, Value::Array(_))
    }
}

/// A value as JSON: an error as `{e, m}`, a number JSON can't hold as `{n}`.
pub fn scalar_json(v: &Scalar) -> Json {
    match v {
        Scalar::Blank => Json::Null,
        Scalar::Num(n) if !n.is_finite() => crate::obj! {"n": n.to_string()},
        Scalar::Num(n) => Json::from(*n),
        Scalar::Text(t) => t.clone().into(),
        Scalar::Bool(b) => Json::from(*b),
        Scalar::Bad(e) => {
            let o = crate::obj! {"e": e.code.text()};
            if let Some(d) = &e.detail { o.with("m", d.into()) } else { o }
        }
    }
}
