//! Formulas: read from their stored form and from text, and written as text.

use crate::num::{col_name, js};
use crate::state::{ERRORS, State};
use serde_json::Value;

#[derive(Clone, Debug, PartialEq)]
pub enum Row {
    /// The row the formula is on.
    Own,
    At(u32),
    /// By ID, until it's resolved.
    Id(Box<str>),
}
#[derive(Clone, Debug, PartialEq)]
pub struct CellRef {
    pub sheet: u16,
    pub explicit: bool,
    pub row: Row,
    pub col: u16,
    pub row_abs: bool,
    pub col_abs: bool,
    /// Sheet and column by ID, until they're resolved.
    pub ids: Option<Box<(String, String)>>,
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Op { Eq, Ne, Lt, Gt, Le, Ge, Cat, Add, Sub, Mul, Div, Pow }
#[derive(Clone, Debug, PartialEq)]
pub enum Expr {
    Num(f64),
    Str(Box<str>),
    Bool(bool),
    Err(u8),
    Ref(Box<CellRef>),
    Call(Box<str>, Vec<Expr>),
    Bin(Op, Box<(Expr, Expr)>),
    Neg(Box<Expr>),
    Pct(Box<Expr>),
    Field(Box<Expr>, Box<str>),
}

const OPS: [(&str, Op, i32); 12] = [
    ("<>", Op::Ne, 0), ("<=", Op::Le, 0), (">=", Op::Ge, 0), ("=", Op::Eq, 0), ("<", Op::Lt, 0), (">", Op::Gt, 0),
    ("&", Op::Cat, 2), ("+", Op::Add, 4), ("-", Op::Sub, 4), ("*", Op::Mul, 6), ("/", Op::Div, 6), ("^", Op::Pow, 8),
];

/// From the stored JSON. `host`: a reference to this row is kept as the formula's own.
pub fn from_json(v: &Value, host: Option<&str>) -> Result<Expr, String> {
    let s = |k: &str| v[k].as_str().unwrap_or("");
    let e = |k: &str| from_json(&v[k], host).map(Box::new);
    Ok(match s("k") {
        "num" => Expr::Num(v["v"].as_f64().unwrap_or(f64::NAN)),
        "str" => Expr::Str(s("v").into()),
        "bool" => Expr::Bool(v["v"] == true),
        "err" => Expr::Err(ERRORS.iter().position(|x| *x == s("v")).ok_or("an error code not in the spike")? as u8),
        "ref" => {
            let p = &v["p"];
            let (Some(row), Some(col)) = (p["row"].as_str(), p["col"].as_str()) else { return Err("a whole row or column".into()) };
            Expr::Ref(Box::new(CellRef {
                sheet: 0,
                explicit: v["explicit"] == true,
                row: if Some(row) == host { Row::Own } else { Row::Id(row.into()) },
                col: 0,
                row_abs: p["rowAbs"] == true,
                col_abs: p["colAbs"] == true,
                ids: Some(Box::new((s("sheet").into(), col.into()))),
            }))
        }
        "call" => Expr::Call(s("fn").into(), v["args"].as_array().ok_or("no args")?.iter().map(|a| from_json(a, host)).collect::<Result<_, _>>()?),
        "bin" => {
            let op = OPS.iter().find(|o| o.0 == s("op")).ok_or("an operator not in the spike")?.1;
            Expr::Bin(op, Box::new((from_json(&v["l"], host)?, from_json(&v["r"], host)?)))
        }
        "neg" => Expr::Neg(e("e")?),
        "pct" => Expr::Pct(e("e")?),
        "field" => Expr::Field(e("e")?, s("field").into()),
        k => return Err(format!("a formula part not in the spike: {k}")),
    })
}

impl Expr {
    pub fn refs(&mut self, f: &mut impl FnMut(&mut CellRef)) {
        match self {
            Expr::Ref(r) => f(r),
            Expr::Call(_, args) => args.iter_mut().for_each(|a| a.refs(f)),
            Expr::Bin(_, b) => { b.0.refs(f); b.1.refs(f) }
            Expr::Neg(e) | Expr::Pct(e) | Expr::Field(e, _) => e.refs(f),
            _ => {}
        }
    }
}

/// A formula as A1 text, as seen from its cell, added to `out`.
pub fn render(st: &State, e: &Expr, sheet: u16, row: u32, out: &mut String) {
    out.push('=');
    go(st, e, sheet, row, -1, out);
}
fn go(st: &State, e: &Expr, sheet: u16, row: u32, outer: i32, out: &mut String) {
    use std::fmt::Write;
    match e {
        Expr::Num(n) => out.push_str(&js(*n)),
        Expr::Str(s) => { out.push('"'); if s.contains('"') { out.push_str(&s.replace('"', "\"\"")) } else { out.push_str(s) } out.push('"') }
        Expr::Bool(b) => out.push_str(if *b { "TRUE" } else { "FALSE" }),
        Expr::Err(c) => out.push_str(ERRORS[*c as usize]),
        Expr::Ref(r) => {
            let s = &st.sheets[r.sheet as usize];
            if r.sheet != sheet || r.explicit {
                let _ = write!(out, "{}!", s.name); // (quoting and packs aren't in the spike)
            }
            let n = match r.row { Row::Own => row, Row::At(n) => n, Row::Id(_) => unreachable!() };
            if r.col_abs { out.push('$') }
            if r.col < 26 { out.push((b'A' + r.col as u8) as char) } else { out.push_str(&col_name(r.col as usize + 1)) }
            if r.row_abs { out.push('$') }
            let _ = write!(out, "{}", s.pos[n as usize] + 1);
        }
        Expr::Call(f, args) => {
            out.push_str(f);
            out.push('(');
            for (i, a) in args.iter().enumerate() {
                if i > 0 { out.push_str(", ") }
                go(st, a, sheet, row, -1, out);
            }
            out.push(')');
        }
        Expr::Bin(op, b) => {
            let o = OPS.iter().find(|o| o.1 == *op).unwrap();
            if o.2 <= outer { out.push('(') }
            go(st, &b.0, sheet, row, o.2 - 1, out);
            out.push_str(o.0);
            go(st, &b.1, sheet, row, o.2, out);
            if o.2 <= outer { out.push(')') }
        }
        Expr::Neg(e) => { out.push('-'); go(st, e, sheet, row, 10, out) }
        Expr::Pct(e) => { go(st, e, sheet, row, 12, out); out.push('%') }
        Expr::Field(e, f) => { go(st, e, sheet, row, 12, out); out.push('.'); out.push_str(f) }
    }
}

/// Formula text (without its `=`) parsed and bound, for a cell of a sheet.
pub fn parse(st: &State, text: &str, sheet: u16, row: u32) -> Result<Expr, String> {
    let mut p = Parser { st, t: text.as_bytes(), s: text, i: 0, sheet, row };
    let e = p.binary(0)?;
    p.space();
    if p.i < p.t.len() { return Err(format!("unexpected text at {}", p.i)) }
    Ok(e)
}
struct Parser<'a> { st: &'a State, t: &'a [u8], s: &'a str, i: usize, sheet: u16, row: u32 }
impl Parser<'_> {
    fn space(&mut self) { while self.t.get(self.i) == Some(&b' ') { self.i += 1 } }
    fn eat(&mut self, c: u8) -> bool {
        self.space();
        let yes = self.t.get(self.i) == Some(&c);
        self.i += yes as usize;
        yes
    }
    fn binary(&mut self, min: i32) -> Result<Expr, String> {
        let mut l = self.unary()?;
        loop {
            self.space();
            let Some(o) = OPS.iter().find(|o| self.t[self.i..].starts_with(o.0.as_bytes())) else { return Ok(l) };
            if o.2 < min { return Ok(l) }
            self.i += o.0.len();
            let r = self.binary(o.2 + 1)?;
            l = Expr::Bin(o.1, Box::new((l, r)));
        }
    }
    fn unary(&mut self) -> Result<Expr, String> {
        if self.eat(b'-') { return Ok(Expr::Neg(Box::new(self.unary()?))) }
        let mut e = self.primary()?;
        loop {
            if self.eat(b'%') { e = Expr::Pct(Box::new(e)) }
            else if self.t.get(self.i) == Some(&b'.') { self.i += 1; let w = self.word(); e = Expr::Field(Box::new(e), w.into()) }
            else { return Ok(e) }
        }
    }
    fn word(&mut self) -> &str {
        let from = self.i;
        while self.t.get(self.i).is_some_and(|c| c.is_ascii_alphanumeric() || *c == b'_' || *c == b'$') { self.i += 1 }
        &self.s[from..self.i]
    }
    fn primary(&mut self) -> Result<Expr, String> {
        self.space();
        let from = self.i;
        match self.t.get(self.i) {
            Some(b'(') => {
                self.i += 1;
                let e = self.binary(0)?;
                if !self.eat(b')') { return Err("no )".into()) }
                Ok(e)
            }
            Some(b'"') => {
                let mut s = String::new();
                self.i += 1;
                loop {
                    let n = memchr::memchr(b'"', &self.t[self.i..]).ok_or("no closing quote")?;
                    s.push_str(&self.s[self.i..self.i + n]);
                    self.i += n + 1;
                    if self.t.get(self.i) != Some(&b'"') { return Ok(Expr::Str(s.into())) }
                    s.push('"');
                    self.i += 1;
                }
            }
            Some(c) if c.is_ascii_digit() || *c == b'.' => {
                while self.t.get(self.i).is_some_and(|c| c.is_ascii_digit() || *c == b'.') { self.i += 1 }
                self.s[from..self.i].parse().map(Expr::Num).map_err(|e| format!("{e}"))
            }
            _ => {
                let w = self.word().to_string();
                if self.t.get(self.i) == Some(&b'(') {
                    self.i += 1;
                    let mut args = vec![];
                    if !self.eat(b')') {
                        loop {
                            args.push(self.binary(0)?);
                            if self.eat(b')') { break }
                            if !self.eat(b',') { return Err("no , or )".into()) }
                        }
                    }
                    return Ok(Expr::Call(w.to_ascii_uppercase().into(), args));
                }
                let (mut sheet, mut a1, mut explicit) = (self.sheet, w, false);
                if self.t.get(self.i) == Some(&b'!') {
                    self.i += 1;
                    sheet = self.st.sheets.iter().position(|s| s.name == a1).ok_or("no such sheet")? as u16;
                    explicit = true;
                    a1 = self.word().to_string();
                }
                if a1.eq_ignore_ascii_case("true") || a1.eq_ignore_ascii_case("false") { return Ok(Expr::Bool(a1.len() == 4)) }
                let (col, pos, col_abs, row_abs) = cell(&a1).ok_or_else(|| format!("not in the spike: {a1:?} at {from}"))?;
                let s = &self.st.sheets[sheet as usize];
                let n = *s.order.get(pos as usize).ok_or("no such row")?;
                let row = if sheet == self.sheet && n == self.row { Row::Own } else { Row::At(n) };
                Ok(Expr::Ref(Box::new(CellRef { sheet, explicit, row, col, row_abs, col_abs, ids: None })))
            }
        }
    }
}
/// `$B$12`: its column and row position, from 0, and which are absolute.
pub fn cell(a1: &str) -> Option<(u16, u32, bool, bool)> {
    let t = a1.strip_prefix('$').unwrap_or(a1);
    let n = t.bytes().take_while(u8::is_ascii_alphabetic).count();
    if n == 0 || n > 3 { return None }
    let col = t[..n].bytes().fold(0u32, |x, c| x * 26 + (c.to_ascii_uppercase() - b'A') as u32 + 1);
    let r = t[n..].strip_prefix('$').unwrap_or(&t[n..]);
    let row: u32 = r.parse().ok().filter(|r| *r > 0)?;
    Some((col as u16 - 1, row - 1, t.len() < a1.len(), r.len() < t.len() - n))
}
