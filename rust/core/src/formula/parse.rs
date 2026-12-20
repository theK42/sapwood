//! Formula text to its parts (core's formula/parse.ts). References here are still positions (A1);
//! bind.rs turns them into rows and columns by ID.

use crate::json::Str;
use crate::text::js_space;
use std::sync::Arc;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Code {
    Null,
    Div0,
    Value,
    Ref,
    Name,
    Num,
    Na,
    Cycle,
    Reach,
    Spill,
    Calc,
    Error,
}
impl Code {
    pub const ALL: [Code; 12] = [Code::Null, Code::Div0, Code::Value, Code::Ref, Code::Name, Code::Num, Code::Na, Code::Cycle, Code::Reach, Code::Spill, Code::Calc, Code::Error];
    pub fn text(self) -> &'static str {
        match self {
            Code::Null => "#NULL!",
            Code::Div0 => "#DIV/0!",
            Code::Value => "#VALUE!",
            Code::Ref => "#REF!",
            Code::Name => "#NAME?",
            Code::Num => "#NUM!",
            Code::Na => "#N/A",
            Code::Cycle => "#CYCLE!",
            Code::Reach => "#REACH!",
            Code::Spill => "#SPILL!",
            Code::Calc => "#CALC!",
            Code::Error => "#ERROR!",
        }
    }
    pub fn of(text: &str) -> Option<Code> {
        Code::ALL.into_iter().find(|c| c.text() == text)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Op {
    Add,
    Sub,
    Mul,
    Div,
    Pow,
    Cat,
    Eq,
    Ne,
    Lt,
    Gt,
    Le,
    Ge,
}
impl Op {
    const ALL: [Op; 12] = [Op::Add, Op::Sub, Op::Mul, Op::Div, Op::Pow, Op::Cat, Op::Eq, Op::Ne, Op::Lt, Op::Gt, Op::Le, Op::Ge];
    pub fn text(self) -> &'static str {
        match self {
            Op::Add => "+",
            Op::Sub => "-",
            Op::Mul => "*",
            Op::Div => "/",
            Op::Pow => "^",
            Op::Cat => "&",
            Op::Eq => "=",
            Op::Ne => "<>",
            Op::Lt => "<",
            Op::Gt => ">",
            Op::Le => "<=",
            Op::Ge => ">=",
        }
    }
    pub fn of(text: &str) -> Option<Op> {
        Op::ALL.into_iter().find(|o| o.text() == text)
    }
    /// Excel's precedence, loosest first. Unary minus binds tighter than ^ (-2^2 = 4).
    pub fn level(self) -> i32 {
        match self {
            Op::Eq | Op::Ne | Op::Lt | Op::Gt | Op::Le | Op::Ge => 0,
            Op::Cat => 1,
            Op::Add | Op::Sub => 2,
            Op::Mul | Op::Div => 3,
            Op::Pow => 4,
        }
    }
}

/// A value written in an array constant.
#[derive(Clone, Debug, PartialEq)]
pub enum Literal {
    Num(f64),
    Text(Str),
    Bool(bool),
    Err(Code),
}

/// A formula. `S` is how it names sheets, `P` how it names a corner: as typed, by ID, or by number.
#[derive(Clone, Debug)]
pub enum Expr<S, P> {
    Num(f64),
    /// A duration literal (`30s`, `1h 5m`), as written: Sapwood's own (time.rs).
    Dur(Str),
    Text(Str),
    Bool(bool),
    Err(Code),
    Ref(Box<Cell<S, P>>),
    Range(Box<Area<S, P>>),
    Name(Str),
    /// An array constant, `{1,2;3,4}`.
    Array(Arc<Vec<Vec<Literal>>>),
    /// An argument left out between commas, `PV(r, n, p, , 1)`: blank, or the default for some functions.
    Omit,
    /// A function call; with no name, a value called (`LAMBDA(x, x+1)(5)`), the callee first.
    Call(Str, Arc<Vec<Expr<S, P>>>),
    Bin(Op, Box<(Expr<S, P>, Expr<S, P>)>),
    Neg(Box<Expr<S, P>>),
    Pct(Box<Expr<S, P>>),
    Field(Box<Expr<S, P>>, Str),
}
#[derive(Clone, Debug)]
pub struct Cell<S, P> {
    pub sheet: S,
    pub explicit: bool,
    pub p: P,
    /// `A1#`: the whole array a formula at A1 spills.
    pub spill: bool,
}
#[derive(Clone, Debug)]
pub struct Area<S, P> {
    pub sheet: S,
    pub explicit: bool,
    pub a: P,
    pub b: P,
}

/// A sheet as written: `Weapon`, or `root/Weapon`. None: the formula's own.
pub type SheetText = Option<(Option<Str>, Str)>;
/// One end of a reference: 1-based positions; None means the whole column or row.
#[derive(Clone, Copy, Debug)]
pub struct A1 {
    pub row: Option<f64>,
    pub col: Option<f64>,
    pub row_abs: bool,
    pub col_abs: bool,
}
pub type Raw = Expr<SheetText, A1>;

// ------------------------------------------------------------ reading text

#[derive(Clone, Debug, PartialEq)]
enum Tok {
    Num(f64),
    Dur(Str),
    Text(Str),
    /// 'quoted name', only good before `!`.
    Sheet(Str),
    Ident(Str),
    Err(Code),
    Op(&'static str),
    Eof,
}

const OPS: [&str; 22] = ["<=", ">=", "<>", "+", "-", "*", "/", "^", "&", "=", "<", ">", "%", "(", ")", ",", ":", "!", ".", "{", "}", ";"];

fn fail<T>(message: &str, text: &str, at: usize, offset: usize) -> Result<T, String> {
    Err(format!("{message} (at {})", text[..at].encode_utf16().count() + offset))
}
fn digits(b: &[u8]) -> usize {
    b.iter().take_while(|c| c.is_ascii_digit()).count()
}
/// One piece of a duration literal, a number with its unit attached (`30s`, `1.5h`): its length.
fn dur_piece(b: &[u8]) -> Option<usize> {
    let whole = digits(b);
    let mut i = whole;
    if b.get(i) == Some(&b'.') {
        let n = digits(&b[i + 1..]);
        if n > 0 {
            i += 1 + n;
        }
    }
    if i == 0 {
        return None;
    }
    let low = |k: usize| b.get(i + k).map_or(0, u8::to_ascii_lowercase);
    let unit = match low(0) {
        b'm' if low(1) == b's' => 2,
        b'w' | b'd' | b'h' | b'm' | b's' => 1,
        _ => return None,
    };
    i += unit;
    (!b.get(i).is_some_and(|c| c.is_ascii_alphabetic() || *c == b'_')).then_some(i)
}
fn ident_char(c: &u8) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, b'_' | b'$')
}

fn lex(src: &str) -> Result<Vec<(Tok, usize)>, String> {
    let b = src.as_bytes();
    let mut out: Vec<(Tok, usize)> = Vec::new();
    let mut i = 0;
    while i < b.len() {
        let (c, p) = (b[i], i);
        if matches!(c, b' ' | b'\t' | b'\n' | b'\r') {
            i += 1;
            continue;
        }
        if c.is_ascii_digit() || (c == b'.' && b.get(i + 1).is_some_and(u8::is_ascii_digit)) {
            // A duration: numbers with units right after them, `30s`, `1h5m`, `1h 5m 30s`.
            if let Some(n) = dur_piece(&b[i..]) {
                let mut j = i + n;
                loop {
                    let k = j + b[j..].iter().take_while(|c| **c == b' ').count();
                    match dur_piece(&b[k..]) {
                        Some(n) => j = k + n,
                        None => break,
                    }
                }
                out.push((Tok::Dur(src[i..j].into()), p));
                i = j;
                continue;
            }
            i += digits(&b[i..]);
            if b.get(i) == Some(&b'.') {
                i += 1 + digits(&b[i + 1..]);
            }
            if matches!(b.get(i), Some(b'e' | b'E')) {
                let sign = matches!(b.get(i + 1), Some(b'+' | b'-')) as usize;
                let n = digits(&b[(i + 1 + sign).min(b.len())..]);
                if n > 0 {
                    i += 1 + sign + n;
                }
            }
            let v: f64 = src[p..i].parse().expect("a number");
            if !v.is_finite() {
                return fail("Number too large", src, p, 0);
            }
            out.push((Tok::Num(v), p));
            continue;
        }
        if c == b'"' || c == b'\'' {
            let mut s = String::new();
            i += 1;
            loop {
                let Some(n) = memchr::memchr(c, &b[i..]) else { return fail("Unterminated string", src, p, 0) };
                s.push_str(&src[i..i + n]);
                i += n + 1;
                if b.get(i) != Some(&c) {
                    break;
                }
                s.push(c as char);
                i += 1;
            }
            out.push((if c == b'"' { Tok::Text(s.into()) } else { Tok::Sheet(s.into()) }, p));
            continue;
        }
        if c == b'#' {
            if matches!(out.last(), Some((Tok::Ident(_), _))) && b[i - 1].is_ascii_digit() {
                out.push((Tok::Op("#"), p)); // A1#: a spill
                i += 1;
                continue;
            }
            let Some(code) = Code::ALL.into_iter().find(|e| src[i..].starts_with(e.text())) else { return fail("Unknown error literal", src, p, 0) };
            out.push((Tok::Err(code), p));
            i += code.text().len();
            continue;
        }
        if c.is_ascii_alphabetic() || matches!(c, b'_' | b'$') {
            i += b[i..].iter().take_while(|c| ident_char(c)).count();
            // A function's name may have dots (STDEV.S, NORM.S.DIST): only right before a "(".
            let mut j = i;
            while b.get(j) == Some(&b'.') {
                let n = b[j + 1..].iter().take_while(|c| c.is_ascii_alphanumeric()).count();
                if n == 0 {
                    break;
                }
                j += 1 + n;
            }
            if j > i && src[j..].trim_start_matches(js_space).starts_with('(') {
                i = j;
            }
            out.push((Tok::Ident(src[p..i].into()), p));
            continue;
        }
        let Some(op) = OPS.iter().find(|o| src[i..].starts_with(**o)) else {
            return fail(&format!("Unexpected character '{}'", src[i..].chars().next().unwrap()), src, p, 0);
        };
        out.push((Tok::Op(op), p));
        i += op.len();
    }
    out.push((Tok::Eof, src.len()));
    Ok(out)
}

// ------------------------------------------------------------ A1

pub fn col_to_number(letters: &str) -> f64 {
    letters.bytes().fold(0.0, |n, c| n * 26.0 + (c.to_ascii_uppercase() - 64) as f64)
}
pub fn number_to_col(mut n: usize) -> String {
    let mut s = Vec::new();
    while n > 0 {
        s.push(b'A' + ((n - 1) % 26) as u8);
        n = (n - 1) / 26;
    }
    s.reverse();
    String::from_utf8(s).unwrap()
}
const MAX_COL: f64 = 16384.0; // XFD, as in Excel
/// Well past any sheet: naming a row past a sheet's end adds the rows up to it.
const MAX_ROW: f64 = 10_000_000.0;

/// `A1`, `$A$1`, or with no row, `A` or `$A`: a column and what's after it.
fn letters(id: &str) -> Option<(f64, bool, &str)> {
    let abs = id.starts_with('$');
    let rest = &id[abs as usize..];
    let n = rest.bytes().take_while(u8::is_ascii_alphabetic).count();
    let col = if (1..=3).contains(&n) { col_to_number(&rest[..n]) } else { return None };
    (col <= MAX_COL).then_some((col, abs, &rest[n..]))
}
pub fn as_cell(id: &str) -> Option<A1> {
    let (col, col_abs, rest) = letters(id)?;
    let row_abs = rest.starts_with('$');
    let n = &rest[row_abs as usize..];
    if n.is_empty() || !n.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let row: f64 = n.parse().ok()?;
    (1.0..=MAX_ROW).contains(&row).then_some(A1 { row: Some(row), col: Some(col), row_abs, col_abs })
}
fn as_col(id: &str) -> Option<A1> {
    let (col, col_abs, rest) = letters(id)?;
    rest.is_empty().then_some(A1 { row: None, col: Some(col), row_abs: false, col_abs })
}

// ------------------------------------------------------------ parsing

/// Deeper than anyone writes: Excel stops at 64.
const MAX_NEST: usize = 250;

struct Parser<'a> {
    text: &'a str,
    /// What was cut from the front (`=`), for positions in messages.
    offset: usize,
    toks: Vec<(Tok, usize)>,
    i: usize,
    /// A rule: no grid, so every identifier is a name (`cooldown`, `hp1`).
    rule: bool,
    nest: usize,
}

/// Formula text, with or without its `=`. `rule`: a validation rule's, which has no grid. The error is the message.
pub fn parse(src: &str, rule: bool) -> Result<Raw, String> {
    let text = src.strip_prefix('=').unwrap_or(src);
    let mut p = Parser { text, offset: src.len() - text.len(), toks: lex(text)?, i: 0, rule, nest: 0 };
    let e = p.binary(0)?;
    if *p.peek() != Tok::Eof {
        return p.fail("Unexpected trailing input", p.i);
    }
    Ok(e)
}

impl Parser<'_> {
    fn peek(&self) -> &Tok {
        &self.toks[self.i].0
    }
    fn is(&self, op: &str) -> bool {
        self.is_at(self.i, op)
    }
    fn is_at(&self, i: usize, op: &str) -> bool {
        matches!(&self.toks[i].0, Tok::Op(o) if *o == op)
    }
    fn eat(&mut self, op: &str) -> bool {
        let hit = self.is(op);
        self.i += hit as usize;
        hit
    }
    /// An error at a token.
    fn fail<T>(&self, message: &str, tok: usize) -> Result<T, String> {
        fail(message, self.text, self.toks[tok].1, self.offset)
    }
    fn want(&mut self, op: &str) -> Result<(), String> {
        if self.eat(op) { Ok(()) } else { self.fail(&format!("Expected '{op}'"), self.i) }
    }
    /// The token here, passed over; its place. The last one is never passed.
    fn next(&mut self) -> usize {
        let i = self.i;
        self.i = (i + 1).min(self.toks.len() - 1);
        i
    }
    fn deeper(&mut self) -> Result<(), String> {
        self.nest += 1;
        if self.nest > MAX_NEST { self.fail("Nested too deeply", self.i) } else { Ok(()) }
    }

    /// Operators from a level up, left to right.
    fn binary(&mut self, level: i32) -> Result<Raw, String> {
        if level == 0 {
            self.deeper()?;
        }
        let mut l = self.unary()?;
        while let Tok::Op(o) = self.peek() {
            let Some(op) = Op::of(o).filter(|o| o.level() >= level) else { break };
            self.i += 1;
            let r = self.binary(op.level() + 1)?;
            l = Expr::Bin(op, Box::new((l, r)));
        }
        if level == 0 {
            self.nest -= 1;
        }
        Ok(l)
    }

    fn unary(&mut self) -> Result<Raw, String> {
        let minus = self.is("-");
        if minus || self.is("+") {
            self.i += 1;
            self.deeper()?;
            let e = self.unary()?;
            self.nest -= 1;
            return Ok(if minus { Expr::Neg(Box::new(e)) } else { e });
        }
        let mut e = self.primary()?;
        loop {
            if self.eat("%") {
                e = Expr::Pct(Box::new(e));
            } else if self.eat(".") {
                let f = self.next();
                let Tok::Ident(name) = self.toks[f].0.clone() else { return self.fail("Expected field name after '.'", f) };
                e = Expr::Field(Box::new(e), name);
            } else {
                return Ok(e);
            }
        }
    }

    /// `3:5`, a range of whole rows: the number, passed already.
    fn row_only(&self, tok: usize, start: bool) -> Option<A1> {
        let Tok::Num(v) = self.toks[tok].0 else { return None };
        (v.fract() == 0.0 && (1.0..=MAX_ROW).contains(&v) && (!start || self.is(":"))).then_some(A1 { row: Some(v), col: None, row_abs: false, col_abs: false })
    }
    fn word(&self, tok: usize) -> Str {
        match &self.toks[tok].0 {
            Tok::Ident(v) => v.clone(),
            Tok::Num(v) => super::js::show(*v).into(),
            _ => "".into(),
        }
    }

    /// What follows an optional `Sheet!`: a cell, a range of cells, or one of whole columns or rows.
    fn reference(&mut self, sheet: SheetText) -> Result<Raw, String> {
        let t = self.next();
        if !matches!(self.toks[t].0, Tok::Ident(_) | Tok::Num(_)) {
            return self.fail("Expected a cell reference", t);
        }
        let text = self.word(t);
        let Some(a) = as_cell(&text).or_else(|| as_col(&text)).or_else(|| self.row_only(t, true)) else {
            return self.fail(&format!("'{text}' is not a cell reference"), t);
        };
        let explicit = sheet.is_some();
        if self.eat(":") {
            let t2 = self.next();
            let text2 = self.word(t2);
            let Some(b) = as_cell(&text2).or_else(|| as_col(&text2)).or_else(|| self.row_only(t2, false)) else {
                return self.fail("Expected the end of a range", t2);
            };
            if a.row.is_none() != b.row.is_none() || a.col.is_none() != b.col.is_none() {
                return self.fail("Mismatched range ends", t2);
            }
            return Ok(Expr::Range(Box::new(Area { sheet, explicit, a, b })));
        }
        if a.row.is_none() || a.col.is_none() {
            return self.fail("Whole-column and whole-row references need a range (A:A, 3:3)", t);
        }
        let spill = self.eat("#");
        Ok(Expr::Ref(Box::new(Cell { sheet, explicit, p: a, spill })))
    }

    /// `(a, , b)`: a call's arguments, any left out between commas.
    fn call_args(&mut self, args: &mut Vec<Raw>) -> Result<(), String> {
        self.i += 1; // (
        if !self.is(")") {
            loop {
                args.push(if self.is(",") || self.is(")") { Expr::Omit } else { self.binary(0)? });
                if !self.eat(",") {
                    break;
                }
            }
        }
        self.want(")")
    }
    /// `LAMBDA(x, x+1)(5)`: a value called with arguments.
    fn invoked(&mut self, mut e: Raw) -> Result<Raw, String> {
        let mut n = 0;
        while self.is("(") {
            n += 1;
            if n > MAX_NEST {
                return self.fail("Nested too deeply", self.i);
            }
            let mut args = vec![e];
            self.call_args(&mut args)?;
            e = Expr::Call("".into(), Arc::new(args));
        }
        Ok(e)
    }

    /// `{1, 2; "a", TRUE}`: commas between columns, semicolons between rows, every row as long.
    fn array(&mut self) -> Result<Raw, String> {
        self.i += 1; // {
        let mut rows: Vec<Vec<Literal>> = vec![Vec::new()];
        loop {
            let x = self.literal()?;
            rows.last_mut().unwrap().push(x);
            if self.eat(",") {
            } else if self.eat(";") {
                rows.push(Vec::new());
            } else {
                break;
            }
        }
        self.want("}")?;
        if rows.iter().any(|r| r.len() != rows[0].len()) {
            return self.fail("Every row of an array constant needs as many values", self.i);
        }
        Ok(Expr::Array(Arc::new(rows)))
    }
    fn literal(&mut self) -> Result<Literal, String> {
        let minus = self.is("-");
        let signed = minus || self.is("+");
        if signed {
            self.i += 1;
            if !matches!(self.peek(), Tok::Num(_)) {
                return self.fail("Expected a number after the sign", self.i);
            }
        }
        let v = match self.peek() {
            Tok::Num(v) => Literal::Num(if minus { -v } else { *v }),
            Tok::Text(v) => Literal::Text(v.clone()),
            Tok::Err(v) => Literal::Err(*v),
            Tok::Ident(v) if v.eq_ignore_ascii_case("TRUE") => Literal::Bool(true),
            Tok::Ident(v) if v.eq_ignore_ascii_case("FALSE") => Literal::Bool(false),
            _ => return self.fail("An array constant holds numbers, text, TRUE, FALSE and errors", self.i),
        };
        self.i += 1;
        Ok(v)
    }

    fn primary(&mut self) -> Result<Raw, String> {
        let after = (self.i + 1).min(self.toks.len() - 1);
        match self.peek().clone() {
            Tok::Num(_) if !self.rule && self.is_at(after, ":") => self.reference(None), // 3:5
            Tok::Num(v) => {
                self.i += 1;
                Ok(Expr::Num(v))
            }
            Tok::Dur(text) => {
                self.i += 1;
                Ok(Expr::Dur(text))
            }
            Tok::Text(v) => {
                self.i += 1;
                Ok(Expr::Text(v))
            }
            Tok::Err(v) => {
                self.i += 1;
                Ok(Expr::Err(v))
            }
            Tok::Sheet(v) => {
                self.i += 1;
                self.want("!")?;
                let sheet = match v.rfind('/') {
                    None => (None, v),
                    Some(i) => (Some(v[..i].into()), v[i + 1..].into()),
                };
                self.reference(Some(sheet))
            }
            Tok::Ident(v) => {
                if self.is_at(after, "(") {
                    self.i += 1;
                    let mut args = Vec::new();
                    self.call_args(&mut args)?;
                    return self.invoked(Expr::Call(v.to_ascii_uppercase().into(), Arc::new(args)));
                }
                if !self.rule && self.is_at(after, "!") {
                    self.i += 2;
                    return self.reference(Some((None, v)));
                }
                for (word, b) in [("TRUE", true), ("FALSE", false)] {
                    if v.eq_ignore_ascii_case(word) {
                        self.i += 1;
                        return Ok(Expr::Bool(b));
                    }
                }
                if !self.rule && (as_cell(&v).is_some() || (as_col(&v).is_some() && self.is_at(after, ":"))) {
                    return self.reference(None);
                }
                self.i += 1;
                Ok(Expr::Name(v))
            }
            Tok::Op("(") => {
                self.i += 1;
                let e = self.binary(0)?;
                self.want(")")?;
                self.invoked(e)
            }
            Tok::Op("{") => self.array(),
            Tok::Op(o) => self.fail(&format!("Unexpected '{o}'"), self.i),
            Tok::Eof => self.fail("Unexpected end of formula", self.i),
        }
    }
}
