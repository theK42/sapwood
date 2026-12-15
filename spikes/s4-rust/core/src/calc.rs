//! Working formulas out, and edits.

use crate::expr::{self, Expr, Op, Row};
use crate::num;
use crate::state::*;
use std::sync::Arc;

#[derive(Clone, Debug)]
pub enum Val { Blank, Num(f64), Bool(bool), Str(String), Err(u8), Entity(u32) }

impl Val {
    fn of(c: Cell) -> Val {
        match c {
            Cell::Empty => Val::Blank,
            Cell::Num(n) => Val::Num(n),
            Cell::Bool(b) => Val::Bool(b),
            Cell::Str(s) => Val::Str(s.into()),
            Cell::Err(e) => Val::Err(e),
        }
    }
    fn cell(&self) -> Cell<'_> {
        match self {
            Val::Blank => Cell::Empty,
            Val::Num(n) => Cell::Num(*n),
            Val::Bool(b) => Cell::Bool(*b),
            Val::Str(s) => Cell::Str(s),
            Val::Err(e) => Cell::Err(*e),
            Val::Entity(_) => Cell::Err(VALUE),
        }
    }
    fn num(&self) -> Result<f64, u8> {
        match self {
            Val::Blank => Ok(0.0),
            Val::Num(n) => Ok(*n),
            Val::Bool(b) => Ok(*b as u8 as f64),
            Val::Str(s) => num::parse(s.trim()).ok_or(VALUE), // (dates as text aren't in the spike)
            Val::Err(e) => Err(*e),
            Val::Entity(_) => Err(VALUE),
        }
    }
    fn text(self) -> Result<String, u8> {
        match self {
            Val::Blank => Ok(String::new()),
            Val::Num(n) => Ok(num::shown(n, 15)),
            Val::Bool(b) => Ok(if b { "TRUE" } else { "FALSE" }.into()),
            Val::Str(s) => Ok(s),
            Val::Err(e) => Err(e),
            Val::Entity(_) => Err(VALUE),
        }
    }
}

pub struct Calc<'a> {
    pub st: &'a mut State,
    pub watch: &'a mut Watch,
    /// The formulas, held apart from `st`, which is written to.
    pub formulas: Arc<Vec<Formula>>,
    /// Whether a reader may be listed already (after an edit).
    pub again: bool,
}

impl Calc<'_> {
    /// A cell's value, its formula worked out first if it must be.
    pub fn value(&mut self, at: Loc) -> Val {
        let s = &self.st.sheets[at.sheet as usize];
        let Some(c) = s.chunk(at.col as usize, at.row) else { return Val::Blank };
        let i = (at.row & MASK) as usize;
        match c.tag[i] {
            PENDING => {
                let f = c.formula(i) as usize - 1;
                self.chunk(at).tag[i] = BUSY;
                let all = self.formulas.clone();
                let v = match self.eval(&all[f].expr, at) {
                    Ok(Val::Num(n)) if !n.is_finite() => Val::Err(NUMBER),
                    Ok(Val::Entity(_)) => Val::Err(VALUE),
                    Ok(v) => v,
                    Err(e) => Val::Err(e),
                };
                self.chunk(at).put(i, v.cell());
                v
            }
            BUSY => Val::Err(CYCLE),
            _ => Val::of(c.get(i)),
        }
    }
    fn chunk(&mut self, at: Loc) -> &mut Chunk {
        Arc::make_mut(&mut self.st.sheets[at.sheet as usize]).chunk_mut(at.col as usize, at.row)
    }
    fn note(&mut self, entity: Option<u32>, cell: Loc, reader: Loc) {
        let list = match entity {
            Some(e) => self.watch.entities.entry(e).or_default(),
            None => self.watch.cells.entry(cell).or_default(),
        };
        if !(if self.again { list.contains(&reader) } else { list.last() == Some(&reader) }) {
            list.push(reader);
        }
    }
    fn eval(&mut self, e: &Expr, at: Loc) -> Result<Val, u8> {
        Ok(match e {
            Expr::Num(n) => Val::Num(*n),
            Expr::Str(s) => Val::Str(s.to_string()),
            Expr::Bool(b) => Val::Bool(*b),
            Expr::Err(c) => return Err(*c),
            Expr::Ref(r) => {
                let own = r.row == Row::Own;
                let to = Loc { sheet: r.sheet, col: r.col, row: if let Row::At(n) = r.row { n } else { at.row } };
                if !own { self.note(None, to, at) }
                self.value(to)
            }
            Expr::Neg(e) => Val::Num(-self.eval(e, at)?.num()?),
            Expr::Pct(e) => Val::Num(self.eval(e, at)?.num()? / 100.0),
            Expr::Field(e, field) => {
                let Val::Entity(n) = self.eval(e, at)? else { return Err(VALUE) };
                let (sheet, row) = self.st.entities.at[n as usize];
                let col = self.st.entity_on(sheet as usize, row).and_then(|(t, _)| self.st.types[t].iter().position(|f| **f == **field)).ok_or(NAME)?;
                self.value(Loc { sheet, col: col as u16 + 2, row })
            }
            Expr::Bin(op, b) => {
                let (l, r) = (self.eval(&b.0, at)?, self.eval(&b.1, at)?);
                match op {
                    Op::Cat => { let mut s = l.text()?; s.push_str(&r.text()?); Val::Str(s) }
                    Op::Add => Val::Num(l.num()? + r.num()?),
                    Op::Sub => Val::Num(l.num()? - r.num()?),
                    Op::Mul => Val::Num(l.num()? * r.num()?),
                    Op::Div => { let (a, b) = (l.num()?, r.num()?); if b == 0.0 { return Err(DIV0) } Val::Num(a / b) }
                    Op::Pow => Val::Num(l.num()?.powf(r.num()?)),
                    _ => {
                        let o = compare(l, r)?;
                        Val::Bool(match op { Op::Eq => o.is_eq(), Op::Ne => o.is_ne(), Op::Lt => o.is_lt(), Op::Gt => o.is_gt(), Op::Le => o.is_le(), _ => o.is_ge() })
                    }
                }
            }
            Expr::Call(f, args) => match (&**f, args.as_slice()) {
                ("LEN", [x]) => Val::Num(self.eval(x, at)?.text()?.encode_utf16().count() as f64),
                ("ENTITY", [x]) => {
                    let id = self.eval(x, at)?.text()?;
                    let n = self.st.entity(&id).ok_or(REF)?;
                    self.note(Some(n), at, at);
                    Val::Entity(n)
                }
                ("IF", [c, rest @ ..]) if !rest.is_empty() => {
                    let yes = match self.eval(c, at)? { Val::Str(_) => return Err(VALUE), v => v.num()? != 0.0 };
                    match (yes, rest) { (true, [a, ..]) | (false, [_, a, ..]) => self.eval(a, at)?, _ => Val::Bool(false) }
                }
                ("SUM" | "MIN" | "MAX", args) => {
                    let mut xs = Vec::with_capacity(args.len());
                    for a in args { xs.push(self.eval(a, at)?.num()?) }
                    Val::Num(match &**f {
                        "SUM" => xs.iter().sum(),
                        "MIN" => xs.iter().copied().reduce(f64::min).unwrap_or(0.0),
                        _ => xs.iter().copied().reduce(f64::max).unwrap_or(0.0),
                    })
                }
                _ => return Err(NAME),
            },
        })
    }
}

fn compare(a: Val, b: Val) -> Result<std::cmp::Ordering, u8> {
    let rank = |v: &Val| match v { Val::Str(_) => 1, Val::Bool(_) => 2, _ => 0 };
    let blank = |v: Val, o: &Val| match (v, o) {
        (Val::Blank, Val::Str(_)) => Val::Str(String::new()),
        (Val::Blank, Val::Bool(_)) => Val::Bool(false),
        (Val::Blank, _) => Val::Num(0.0),
        (v, _) => v,
    };
    let a = blank(a, &b);
    let b = blank(b, &a);
    if rank(&a) != rank(&b) { return Ok(rank(&a).cmp(&rank(&b))) }
    if let (Val::Str(x), Val::Str(y)) = (&a, &b) { return Ok(x.to_lowercase().cmp(&y.to_lowercase())) }
    let (x, y) = (a.num()?, b.num()?);
    if (x - y).abs() <= 1e-15 * x.abs().max(y.abs()) { return Ok(std::cmp::Ordering::Equal) }
    Ok(x.total_cmp(&y))
}

/// Works out every formula marked pending.
pub fn all(st: &mut State, watch: &mut Watch) -> usize {
    let formulas = st.formulas.clone();
    let mut calc = Calc { st, watch, formulas, again: false };
    let mut n = 0;
    for s in 0..calc.st.sheets.len() {
        for c in 0..calc.st.sheets[s].data.len() {
            for k in 0..calc.st.sheets[s].data[c].chunks.len() {
                let pending: Vec<u32> = match &calc.st.sheets[s].data[c].chunks[k] {
                    Some(x) if x.fx.is_some() => (0..CHUNK as u32).filter(|&i| x.formula(i as usize) != 0).collect(),
                    _ => continue,
                };
                n += pending.len();
                for i in pending {
                    calc.value(Loc { sheet: s as u16, col: c as u16, row: (k as u32) << SHIFT | i });
                }
            }
        }
    }
    n
}

pub fn set(st: &mut State, watch: &mut Watch, sheet: &str, a1: &str, input: &str) -> Result<usize, String> {
    let s = st.sheets.iter().position(|s| s.name == sheet).ok_or("no such sheet")? as u16;
    let (col, pos, ..) = expr::cell(a1).ok_or("not a cell")?;
    if col < 2 { return Err("types and IDs can't be changed in the spike".into()) }
    let row = *st.sheets[s as usize].order.get(pos as usize).ok_or("no such row")?;
    let at = Loc { sheet: s, col, row };
    let f = match input.strip_prefix('=') {
        Some(text) => {
            let expr = expr::parse(st, text, s, row)?;
            // (The list is copied: the real one would be in chunks too.)
            let mut list: Vec<Formula> = st.formulas.iter().map(|f| Formula { expr: f.expr.clone(), own_row: f.own_row.clone() }).collect();
            list.push(Formula::new(expr, s));
            st.formulas = Arc::new(list);
            st.formulas.len() as u32
        }
        None => 0,
    };
    let i = (row & MASK) as usize;
    let c = Arc::make_mut(&mut st.sheets[s as usize]).chunk_mut(col as usize, row);
    c.set_formula(i, f);
    c.put(i, match (f, num::parse(input)) { (0, Some(n)) => Cell::Num(n), (0, None) if !input.is_empty() => Cell::Str(input), _ => Cell::Empty });
    // What reads it, and what reads those.
    let mut dirty = if f != 0 { vec![at] } else { vec![] };
    if f != 0 { c.tag[i] = PENDING }
    let mut next = vec![at];
    while let Some(x) = next.pop() {
        let sh = &st.sheets[x.sheet as usize];
        let mut readers: Vec<Loc> = (0..sh.data.len())
            .filter(|&c| matches!(sh.formula(c, x.row), f if f != 0 && st.formulas[f as usize - 1].own_row.contains(&x.col)))
            .map(|c| Loc { col: c as u16, ..x })
            .collect();
        if let Some(r) = watch.cells.get(&x) { readers.extend(r) }
        if let Some((_, id)) = st.entity_on(x.sheet as usize, x.row) {
            if let Some(r) = st.entity(id).and_then(|n| watch.entities.get(&n)) { readers.extend(r) }
        }
        for r in readers {
            let ch = Arc::make_mut(&mut st.sheets[r.sheet as usize]).chunk_mut(r.col as usize, r.row);
            let i = (r.row & MASK) as usize;
            if ch.tag[i] == PENDING || ch.formula(i) == 0 { continue }
            ch.put(i, Cell::Empty);
            ch.tag[i] = PENDING;
            dirty.push(r);
            next.push(r);
        }
    }
    let formulas = st.formulas.clone();
    let mut calc = Calc { st, watch, formulas, again: true };
    for &d in &dirty { calc.value(d); }
    Ok(dirty.len())
}

impl Formula {
    pub fn new(mut expr: Expr, sheet: u16) -> Formula {
        let mut own_row = vec![];
        expr.refs(&mut |r| if r.row == Row::Own && r.sheet == sheet && !own_row.contains(&r.col) { own_row.push(r.col) });
        Formula { expr, own_row }
    }
}
