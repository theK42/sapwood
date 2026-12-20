//! Working a formula out (the evaluating half of core's formula/engine.ts). Nothing here changes
//! the engine: what a formula read, and what it found not ready, is noted for the engine to act on.

use super::bind::{Bound, Point, Rows, formula_text};
use super::book::{Positions, SheetN, ancestors, can_reach, pack_name, root};
use super::engine::{Dep, Engine, Entry, Key, RangeDep, State};
use super::functions;
use super::js;
use super::parse::{Code, Expr, Literal, Op};
use super::time;
use super::value::*;
use crate::doc::Sheet;
use crate::json::Str;
use crate::text::js_cmp;
use Scalar::{Bad, Blank, Bool, Num, Text};
use std::cell::{Cell, RefCell};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::Arc;

/// How deep LAMBDAs may call each other (one passed to itself recurses).
const LAMBDA_DEPTH: u32 = 1000;

/// The entity a rule is checked for: types may share an ID (§5.2: idScope).
#[derive(Clone, Debug)]
pub struct RuleEntity {
    pub id: Str,
    pub ty: Str,
}

/// What a formula reads, each once.
#[derive(Default)]
pub struct Deps {
    list: Vec<Dep>,
    /// The same, once there are many.
    set: HashSet<Dep>,
}
impl Deps {
    pub fn add(&mut self, d: Dep) {
        if self.list.len() < 32 {
            if !self.list.contains(&d) {
                self.list.push(d);
            }
            return;
        }
        if self.set.is_empty() {
            self.set.extend(self.list.iter().copied());
        }
        if self.set.insert(d) {
            self.list.push(d);
        }
    }
    pub fn list(&self) -> &[Dep] {
        &self.list
    }
    pub fn has(&self, d: Dep) -> bool {
        if self.set.is_empty() { self.list.contains(&d) } else { self.set.contains(&d) }
    }
}
/// An entity, type or field named that the engine has no number for yet (lower case, for an entity's ID).
#[derive(Clone, Debug, PartialEq)]
pub enum Unmet {
    Entity(Str),
    Type(Str),
    Field(Str, Str),
}
#[derive(Default)]
pub struct Collect {
    pub deps: Deps,
    pub unmet: Vec<Unmet>,
    pub ranges: Vec<RangeDep>,
    pub uses_index: bool,
    /// Precedents not worked out yet.
    pub missing: Vec<Key>,
    /// And those that are waiting themselves, further down the stack.
    pub waiting: Vec<Key>,
    pub reads_sheets: bool,
    /// It has FORMULATEXT.
    pub reads_text: bool,
    /// Something read isn't ready: a range with it in isn't kept.
    incomplete: bool,
    /// Nor is one that holds the formula reading it, whose value there is only an error to itself.
    own: bool,
}
impl Collect {
    fn unmet(&mut self, u: Unmet) {
        if !self.unmet.contains(&u) {
            self.unmet.push(u);
        }
    }
    fn not_ready(&self) -> usize {
        self.missing.len() + self.waiting.len()
    }
}

/// A range's corners: the first's row and column, then the other's. None for a whole column's rows or a whole row's columns.
pub type Corners = [Option<u32>; 4];
/// A range as read, and whether its values depend on the entity index.
type Kept = (Arc<Table>, bool);
/// Ranges read in this recalculation, until something on their sheet is worked out again.
#[derive(Default)]
pub struct Ranges(RefCell<HashMap<SheetN, HashMap<Corners, Kept>>>);
impl Ranges {
    pub fn clear(&self, sheet: SheetN) {
        if let Some(m) = self.0.borrow_mut().get_mut(&sheet) {
            m.clear();
        }
    }
}

/// One formula, or rule, being worked out.
pub struct Ev<'e> {
    pub eng: &'e Engine,
    ranges: &'e Ranges,
    /// The formula's cell; None for a rule.
    pub owner: Option<Key>,
    rows: Rows,
    pub rule: Option<RuleEntity>,
    pub collect: RefCell<Collect>,
    /// It called ROW() or COLUMN(), or picked a range's cell by where it is.
    pub positional: Rc<Cell<bool>>,
    /// LET and LAMBDA names in scope.
    env: RefCell<Option<Rc<Env>>>,
    /// Scopes something still holds, to be emptied at the end: a LAMBDA in one it can see would keep both for good.
    envs: RefCell<Vec<Rc<Env>>>,
    /// Array mode's depth: operators work cell by cell.
    lift: Cell<u32>,
    depth: Cell<u32>,
    randoms: Cell<u32>,
}
impl Drop for Ev<'_> {
    fn drop(&mut self) {
        self.envs.borrow().iter().for_each(|e| e.names.borrow_mut().clear());
    }
}

/// Arguments evaluated once, however often the function reads them.
struct Once<'a> {
    args: Args<'a>,
    seen: RefCell<Vec<Option<Value>>>,
    /// Arrays give one cell each where one value goes (`lifting`): the run it's for.
    #[allow(clippy::type_complexity)]
    at: Option<Rc<Cell<Option<(usize, usize)>>>>,
    up: Option<&'a Once<'a>>,
}

/// What a function evaluates its arguments with.
pub struct Cx<'a, 'e> {
    ev: &'a Ev<'e>,
    once: Option<&'a Once<'a>>,
}
impl<'e> std::ops::Deref for Cx<'_, 'e> {
    type Target = Ev<'e>;
    fn deref(&self) -> &Ev<'e> {
        self.ev
    }
}

pub type Args<'a> = &'a [&'a Bound];

impl Cx<'_, '_> {
    pub fn eval(&self, e: &Bound) -> Value {
        Cx::eval_in(self.ev, self.once, e)
    }
    fn eval_in(ev: &Ev, once: Option<&Once>, e: &Bound) -> Value {
        let Some(o) = once else { return ev.eval(e) };
        let Some(i) = o.args.iter().position(|a| std::ptr::eq(*a, e)) else { return Cx::eval_in(ev, o.up, e) };
        if let Some(v) = &o.seen.borrow()[i] {
            return v.clone();
        }
        let mut v = Cx::eval_in(ev, o.up, e);
        if let (Some(at), Value::Array(a)) = (&o.at, &v) {
            let each = Each { rows: a.rows.clone(), at: at.clone(), used: Cell::new(false) };
            v = Value::Array(Array { rows: a.rows.clone(), single: Some(Single::Each(Rc::new(each))) });
        }
        o.seen.borrow_mut()[i] = Some(v.clone());
        v
    }
    pub fn scalar(&self, e: &Bound) -> Scalar {
        self.eval(e).scalar()
    }
    pub fn number(&self, e: &Bound) -> R<f64> {
        self.eval(e).number()
    }
    pub fn text(&self, e: &Bound) -> R<Str> {
        self.eval(e).text()
    }
    pub fn bool(&self, e: &Bound) -> R<bool> {
        self.eval(e).bool()
    }
    pub fn table(&self, e: &Bound) -> Arc<Table> {
        self.eval(e).table()
    }
    /// Evaluate in array mode, as functions that want arrays read their arguments (FILTER's
    /// conditions, SUMPRODUCT, ARRAYFORMULA): `A1:A9 > 1` is a column of TRUE and FALSE.
    pub fn eval_array(&self, e: &Bound) -> Value {
        self.lifted(|| self.ev.eval(e))
    }
    /// With every argument evaluated once.
    pub fn once<T>(&self, args: Args, f: impl FnOnce(&Cx) -> T) -> T {
        let o = Once { args, seen: RefCell::new(vec![None; args.len()]), at: None, up: self.once };
        f(&Cx { ev: self.ev, once: Some(&o) })
    }
}

impl<'e> Ev<'e> {
    pub fn new(eng: &'e Engine, ranges: &'e Ranges, owner: Option<Key>, rows: Rows, rule: Option<RuleEntity>) -> Ev<'e> {
        Ev {
            eng,
            ranges,
            owner,
            rows,
            rule,
            collect: Default::default(),
            positional: Default::default(),
            env: Default::default(),
            envs: Default::default(),
            lift: Cell::new(0),
            depth: Cell::new(0),
            randoms: Cell::new(0),
        }
    }
    fn lifted<T>(&self, f: impl FnOnce() -> T) -> T {
        self.lift.set(self.lift.get() + 1);
        let v = f();
        self.lift.set(self.lift.get() - 1);
        v
    }
    fn lifts(&self) -> bool {
        self.lift.get() > 0
    }
    fn host(&self) -> Option<SheetN> {
        self.owner.map(|k| k.sheet())
    }
    fn sheet(&self, n: SheetN) -> Option<&'e Arc<Sheet>> {
        self.eng.book.get(&self.eng.doc, n)
    }
    /// The pack whose reach applies; None for rules, which may read anything.
    fn reach(&self) -> Option<&'e Str> {
        self.host().and_then(|s| self.sheet(s)).map(|s| &s.pack)
    }
    fn rows_of(&self, sheet: SheetN) -> &'e Positions {
        self.eng.book.rows(&self.eng.doc, sheet)
    }
    fn cols_of(&self, sheet: SheetN) -> &'e Positions {
        self.eng.book.cols(&self.eng.doc, sheet)
    }

    // -------------------------------------------------------- expressions

    pub fn eval(&self, e: &Bound) -> Value {
        match e {
            Expr::Num(v) => (*v).into(),
            Expr::Text(t) => t.clone().into(),
            Expr::Bool(b) => (*b).into(),
            Expr::Omit => Blank.into(), // an argument left out reads as a blank cell, as in Excel
            Expr::Array(rows) => {
                let one = |x: &Literal| match x {
                    Literal::Num(v) => Num(*v),
                    Literal::Text(t) => Text(t.clone()),
                    Literal::Bool(b) => Bool(*b),
                    Literal::Err(c) => (*c).into(),
                };
                Table::from_rows(rows.iter().map(|r| r.iter().map(one).collect()).collect()).into()
            }
            Expr::Dur(t) => time::duration_days(t).map_or(Code::Value.into(), Value::from),
            Expr::Err(c) => (*c).into(),
            Expr::Ref(r) => {
                let (Some(row), Some(col)) = (self.rows.at(r.p.row), r.p.col) else { return Code::Ref.into() };
                if let Err(e) = self.check_reach(r.sheet) {
                    self.collect.borrow_mut().deps.add(Dep::cell(Key::new(r.sheet, row, col))); // so its sheet's removal reaches us
                    return e.into();
                }
                if r.spill { self.read_spill(r.sheet, row, col) } else { self.read_cell(r.sheet, row, col).into() }
            }
            Expr::Range(r) => self.read_range(r.sheet, [self.rows.at(r.a.row), r.a.col, self.rows.at(r.b.row), r.b.col]).into(),
            Expr::Name(n) => {
                if let Some(b) = self.lookup(n) {
                    return self.read(&b);
                }
                match &self.rule {
                    Some(r) => self.entity_field(&r.id, n, Some(std::slice::from_ref(&r.ty))),
                    None => error(Code::Name, format!("Unknown name '{n}'")).into(),
                }
            }
            Expr::Call(f, args) => self.call(f, args),
            Expr::Field(e, f) => match self.eval(e) {
                Value::Entity(id, ty) => self.entity_field(&id, f, Some(&[ty])),
                base if base.err().is_some() => base,
                _ => Code::Value.into(),
            },
            Expr::Neg(e) => self.each_number(e, |n| -n),
            Expr::Pct(e) => self.each_number(e, |n| n / 100.0),
            Expr::Bin(op, b) => {
                let (l, r) = (self.eval(&b.0), self.eval(&b.1));
                if self.lifts() && (l.is_array() || r.is_array()) { cell_by_cell(*op, l, r).into() } else { binary(*op, &l, &r).into() }
            }
        }
    }

    fn each_number(&self, e: &Bound, f: impl Fn(f64) -> f64) -> Value {
        let v = self.eval(e);
        let one = |x: &Scalar| Scalar::from(x.to_number().map(|n| Num(f(n))));
        match &v {
            Value::Array(a) if self.lifts() => Table::new(a.rows.h, a.rows.w, a.rows.cells.iter().map(one).collect()).into(),
            _ => one(&v.scalar()).into(),
        }
    }

    // -------------------------------------------------------- calls, LET and LAMBDA

    fn call(&self, f: &str, args: &Arc<Vec<Bound>>) -> Value {
        match f {
            "LET" => return self.let_(args).into(),
            "LAMBDA" => return self.lambda(args).into(),
            "ISOMITTED" => {
                return match &args[..] {
                    [Expr::Name(n)] => matches!(self.lookup(n), Some(Binding::Omitted)).into(),
                    [_] => false.into(),
                    _ => Code::Value.into(),
                };
            }
            // A value called: LAMBDA(x, x+1)(5).
            "" => {
                let Some((callee, rest)) = args.split_first() else { return Code::Value.into() };
                let callee = self.eval(callee);
                return self.invoke(&callee, rest.iter().map(|a| self.binding(a)).collect());
            }
            _ => {}
        }
        let mut refs: Vec<Option<Rc<Bound>>> = Vec::new();
        if self.env.borrow().is_some() {
            // A name LET gave a LAMBDA, called; other names a function gets are what they stand for.
            if let Some(b) = self.lookup(f)
                && let v @ Value::Lambda(_) = self.read(&b)
            {
                return self.invoke(&v, args.iter().map(|a| self.binding(a)).collect());
            }
            let named = |a: &Bound| match a {
                Expr::Name(n) => self.lookup(n).and_then(|b| if let Binding::Ref(r) = b { Some(r) } else { None }),
                _ => None,
            };
            refs = args.iter().map(named).collect();
        }
        let arg = |i: usize| refs.get(i).and_then(|r| r.as_deref()).unwrap_or(&args[i]);
        if args.len() <= 8 {
            let mut few: [&Bound; 8] = [&Expr::Omit; 8];
            (0..args.len()).for_each(|i| few[i] = arg(i));
            self.call_function(f, &few[..args.len()])
        } else {
            self.call_function(f, &(0..args.len()).map(arg).collect::<Vec<_>>())
        }
    }
    fn call_function(&self, f: &str, args: Args) -> Value {
        if self.lifts() { self.lifting(f, args) } else { functions::call(f, args, &Cx { ev: self, once: None }) }
    }

    /// A function called in array mode. Where it reads one value of an array argument (a range or
    /// array at ISNUMBER's value, VLOOKUP's lookup value), it runs once for each cell instead, as
    /// in Excel 365: `ISNUMBER(A2:A9)` is a column of TRUE and FALSE. The arrays it reads that way
    /// set the result's size, a single row or column stretching as operators do, and #N/A past an edge.
    fn lifting(&self, f: &str, args: Args) -> Value {
        let at = Rc::new(Cell::new(None));
        let once = Once { args, seen: RefCell::new(vec![None; args.len()]), at: Some(at.clone()), up: None };
        let cx = Cx { ev: self, once: Some(&once) };
        let first = functions::call(f, args, &cx);
        // An argument it gives back whole counts too: CHOOSE({1,2}, A1:A6, C1:C6) is 6 by 2.
        let each = |v: &Value| if let Value::Array(Array { single: Some(Single::Each(e)), .. }) = v { Some(e.clone()) } else { None };
        let back = each(&first);
        let (mut h, mut w, mut narrowed) = (0, 0, false);
        for e in once.seen.borrow().iter().flatten().filter_map(each) {
            if e.used.get() || back.as_ref().is_some_and(|b| Rc::ptr_eq(b, &e)) {
                (h, w, narrowed) = (h.max(e.rows.h), w.max(e.rows.w), narrowed || e.used.get());
            }
        }
        if !narrowed || h * w <= 1 {
            return first;
        }
        let one = |i, j| {
            at.set(Some((i, j)));
            functions::call(f, args, &cx).scalar()
        };
        Table::make(h, w, one).into()
    }

    fn lookup(&self, name: &str) -> Option<Binding> {
        let env = self.env.borrow();
        let mut e = env.as_ref()?;
        let n = name.to_uppercase();
        loop {
            if let Some(b) = e.names.borrow().get(&*n) {
                return Some(b.clone());
            }
            e = e.up.as_ref()?;
        }
    }
    /// Run in a scope, then back in the one before.
    fn scoped<T>(&self, names: HashMap<Str, Binding>, up: Option<Rc<Env>>, f: impl FnOnce(&Env) -> T) -> T {
        let env = Rc::new(Env { names: RefCell::new(names), up });
        let saved = self.env.replace(Some(env.clone()));
        let v = f(&env);
        self.env.replace(saved);
        if Rc::strong_count(&env) > 1 {
            self.envs.borrow_mut().push(env);
        }
        v
    }

    /// What an argument or LET value binds a name to: a reference stays one, so ROW(x) and
    /// INDEX(x, 1) see the cells; anything else is evaluated once, here.
    fn binding(&self, e: &Bound) -> Binding {
        match e {
            Expr::Ref(_) | Expr::Range(_) => return Binding::Ref(Rc::new(e.clone())),
            Expr::Omit => return Binding::Omitted,
            Expr::Name(n) => {
                if let Some(b @ Binding::Ref(_)) = self.lookup(n) {
                    return b;
                }
            }
            _ => {}
        }
        Binding::Value(self.eval(e))
    }
    fn read(&self, b: &Binding) -> Value {
        match b {
            Binding::Ref(e) => self.eval(e),
            Binding::Value(v) => v.clone(),
            Binding::Omitted => Blank.into(),
        }
    }

    /// LET(name1, value1, [name2, value2, ...], calculation): each value can use the names before it.
    fn let_(&self, args: &[Bound]) -> R<Value> {
        let Some((calc, pairs)) = args.split_last().filter(|(_, p)| !p.is_empty() && p.len() % 2 == 0) else {
            return fails(Code::Value, "LET takes names and values in pairs, then a calculation");
        };
        let up = self.env.borrow().clone();
        self.scoped(HashMap::new(), up, |env| {
            for p in pairs.chunks(2) {
                let Expr::Name(n) = &p[0] else { return fails(Code::Name, "LET's names must be names, not cell references or values") };
                let b = self.binding(&p[1]);
                env.names.borrow_mut().insert(n.to_uppercase().into(), b);
            }
            Ok(self.eval(calc))
        })
    }

    /// LAMBDA([parameter1, ...], calculation): a function, called later with values for its parameters.
    fn lambda(&self, args: &Arc<Vec<Bound>>) -> R<Value> {
        let Some((_, names)) = args.split_last() else { return fail(Code::Value) };
        let mut params: Vec<Str> = Vec::new();
        for p in names {
            let Expr::Name(name) = p else { return fails(Code::Value, "LAMBDA's parameters must be names, not cell references or values") };
            let n: Str = name.to_uppercase().into();
            if params.contains(&n) {
                return fails(Code::Value, format!("LAMBDA names '{name}' twice"));
            }
            params.push(n);
        }
        Ok(Value::Lambda(Rc::new(Lambda { params, args: args.clone(), env: self.env.borrow().clone() })))
    }

    /// A LAMBDA called with these values.
    pub fn apply(&self, f: &Value, args: Vec<Value>) -> Value {
        self.invoke(f, args.into_iter().map(Binding::Value).collect())
    }
    /// In the scope it was made in, in array mode. Parameters left out at the end are omitted (ISOMITTED).
    fn invoke(&self, f: &Value, args: Vec<Binding>) -> Value {
        let f = match f {
            Value::Lambda(f) => f,
            f if f.err().is_some() => return f.clone(),
            _ => return error(Code::Value, "Only a LAMBDA can be called").into(),
        };
        let n = f.params.len();
        if args.len() > n {
            return error(Code::Value, format!("The LAMBDA takes {n} argument{}", if n == 1 { "" } else { "s" })).into();
        }
        if self.depth.get() >= LAMBDA_DEPTH {
            return error(Code::Num, "LAMBDAs call each other too deeply").into();
        }
        let names = f.params.iter().cloned().zip(args.into_iter().chain(std::iter::repeat(Binding::Omitted))).collect();
        // In array mode, as Excel 365 has it: no LAMBDA predates dynamic arrays, so nothing in one
        // reads a range's single cell (x*2 of a row is a row).
        self.depth.set(self.depth.get() + 1);
        let v = self.scoped(names, f.env.clone(), |_| self.lifted(|| self.eval(f.args.last().expect("a body"))));
        self.depth.set(self.depth.get() - 1);
        v
    }

    // -------------------------------------------------------- cells

    fn check_reach(&self, sheet: SheetN) -> R<()> {
        let Some(from) = self.reach() else { return Ok(()) };
        let Some(s) = self.sheet(sheet) else {
            self.collect.borrow_mut().reads_sheets = true; // it may come back (the removal undone)
            return fails(Code::Ref, "Its sheet was deleted");
        };
        let doc = &self.eng.doc;
        if *from == s.pack || can_reach(doc, from, &s.pack) {
            return Ok(());
        }
        fails(Code::Reach, format!("Pack '{}' cannot read pack '{}'", pack_name(doc, from), pack_name(doc, &s.pack)))
    }

    fn read_cell(&self, sheet: SheetN, row: u32, col: u32) -> Scalar {
        let k = Key::new(sheet, row, col);
        self.collect.borrow_mut().deps.add(Dep::cell(k)); // even when dead, so a restore reaches us
        let Some(s) = self.sheet(sheet) else { return Code::Ref.into() }; // its sheet was removed
        if s.rows.dead(row) || s.cols.dead(col) {
            return Code::Ref.into();
        }
        self.value_at(s, k)
    }

    /// A cell's value for a formula reading it; the caller records the dependency.
    fn value_at(&self, s: &Sheet, k: Key) -> Scalar {
        let from = match self.eng.entry(s, k) {
            Entry::None => return Blank,
            Entry::Literal(v) => return v,
            Entry::Formula => k,
            Entry::Invalid => return self.eng.stored(k),
            Entry::Spilled(a) => a, // as ready as its formula
        };
        if self.owner == Some(from) {
            self.collect.borrow_mut().own = true;
            return error(Code::Cycle, "Circular reference").into();
        }
        match self.eng.state(from) {
            State::Stale { waiting } => {
                let mut c = self.collect.borrow_mut();
                if waiting { c.waiting.push(from) } else { c.missing.push(from) }
                c.incomplete = true;
                return Blank;
            }
            State::Fresh { uses_index: true } => self.collect.borrow_mut().uses_index = true,
            State::Fresh { .. } => {}
        }
        self.eng.stored(k)
    }

    /// `A1#`: the whole array the formula at A1 spills; #REF! if it spills none.
    fn read_spill(&self, sheet: SheetN, row: u32, col: u32) -> Value {
        let n = self.collect.borrow().not_ready();
        let v = self.read_cell(sheet, row, col); // the dependency, and waiting for it
        let k = Key::new(sheet, row, col);
        let ready = self.collect.borrow().not_ready() == n;
        if !ready || !self.eng.holds_result(k) || matches!(&v, Bad(e) if matches!(e.code, Code::Ref | Code::Cycle)) {
            return v.into();
        }
        match self.eng.spilled(k) {
            Some(rows) => Array { rows, single: None }.into(),
            None => error(Code::Ref, "No array spills from that cell").into(),
        }
    }

    fn read_range(&self, sheet: SheetN, at: Corners) -> R<Value> {
        // Even out of reach, so its sheet's removal reaches us.
        if self.sheet(sheet).is_some() {
            self.collect.borrow_mut().ranges.push(RangeDep { owner: self.owner.unwrap_or(Key::NONE), sheet, at });
        }
        self.check_reach(sheet)?;
        // Many formulas often read the same range (a lookup table). Within one recalc the
        // array is shared until some cell on that sheet is recomputed.
        let hit = self.ranges.0.borrow().get(&sheet).and_then(|m| m.get(&at)).cloned();
        let (rows, uses_index) = match hit {
            Some(h) => h,
            None => {
                let take = |index: bool, incomplete: bool| {
                    let mut c = self.collect.borrow_mut();
                    (std::mem::replace(&mut c.uses_index, index), std::mem::replace(&mut c.incomplete, incomplete))
                };
                let was = take(false, false);
                self.collect.borrow_mut().own = false;
                let built = self.build_range(sheet, at);
                let (index, incomplete) = take(was.0, was.1);
                let rows = Arc::new(built?);
                if incomplete {
                    self.collect.borrow_mut().incomplete = true;
                    return Ok(Array { rows, single: None }.into()); // has placeholders: never kept
                }
                if !self.collect.borrow().own {
                    self.ranges.0.borrow_mut().entry(sheet).or_default().insert(at, (rows.clone(), index));
                }
                (rows, index)
            }
        };
        if uses_index {
            self.collect.borrow_mut().uses_index = true;
        }
        let single = match self.owner {
            Some(k) if rows.h > 1 || rows.h == 1 && rows.w > 1 => Some(Single::Here(Box::new(self.intersect(sheet, at, &rows, k)), self.positional.clone())),
            _ => None,
        };
        Ok(Array { rows, single }.into())
    }

    /// Implicit intersection: the cell of a range in the formula's own row, for a range one
    /// column wide; in its own column, for one a row high; in both, for a block. Excel matches
    /// rows and columns by number, whatever the sheet. No such cell is #VALUE!.
    fn intersect(&self, sheet: SheetN, at: Corners, cells: &Table, owner: Key) -> Scalar {
        if self.eng.first_intersection {
            return cells.get(0, 0).cloned().unwrap_or(Blank);
        }
        let place = || Some((self.eng.spans(sheet, at)?, self.rows_of(owner.sheet()).pos(owner.row())?, self.cols_of(owner.sheet()).pos(owner.col())?));
        let Some((((r0, r1), (c0, c1)), r, c)) = place() else { return Code::Value.into() };
        let at = |from, to, p| if from == to { Some(from) } else { (from..=to).contains(&p).then_some(p) };
        match (at(r0, r1, r), at(c0, c1, c)) {
            (Some(r), Some(c)) => cells.get(r - r0, c - c0).cloned().unwrap_or(Blank),
            _ => error(Code::Value, "The range has no cell in this formula's row or column").into(),
        }
    }

    fn build_range(&self, sheet: SheetN, at: Corners) -> R<Table> {
        let Some(s) = self.sheet(sheet) else { return fail(Code::Ref) }; // its sheet was removed
        let Some(((r0, r1), (c0, c1))) = self.eng.spans(sheet, at) else { return fail(Code::Ref) };
        let rows = &self.rows_of(sheet).live()[r0 - 1..r1];
        let cols = &self.cols_of(sheet).live()[c0 - 1..c1];
        // By columns, as the TypeScript core reads them: those not ready are then worked out in its
        // order, which decides between two arrays that would spill into the same cells.
        let mut cells = vec![Blank; rows.len() * cols.len()];
        for (j, &c) in cols.iter().enumerate() {
            for (i, &r) in rows.iter().enumerate() {
                cells[i * cols.len() + j] = self.value_at(s, Key::new(sheet, r, c));
            }
        }
        // (A table of no rows has no columns either, as the TypeScript core's lists of rows can't say.)
        Ok(Table::new(rows.len(), if rows.is_empty() { 0 } else { cols.len() }, cells))
    }

    // -------------------------------------------------------- for functions

    /// The cells from a reference's top-left one, in this many rows and columns, as SUMIF reads a
    /// sum range shaped unlike its criteria range: those the sheet has. None if it isn't a reference.
    pub fn area(&self, e: &Bound, h: usize, w: usize) -> Option<R<Value>> {
        let (sheet, at) = self.corners(e)?;
        if !self.eng.book.has(sheet) {
            return Some(fail(Code::Ref));
        }
        if at.iter().any(Option::is_none) {
            return None; // whole rows or columns: as they are
        }
        let Some(((r, _), (c, _))) = self.eng.spans(sheet, at) else { return Some(fail(Code::Ref)) };
        let (rows, cols) = (self.rows_of(sheet).live(), self.cols_of(sheet).live());
        let last = |from: usize, n: usize, len: usize| (from + n.max(1) - 1).min(len) - 1;
        Some(self.read_range(sheet, [Some(rows[r - 1]), Some(cols[c - 1]), Some(rows[last(r, h, rows.len())]), Some(cols[last(c, w, cols.len())])]))
    }
    /// A reference's sheet and corners.
    fn corners(&self, e: &Bound) -> Option<(SheetN, Corners)> {
        let p = |p: &Point| (self.rows.at(p.row), p.col);
        let (sheet, a, b) = match e {
            Expr::Ref(r) => (r.sheet, p(&r.p), p(&r.p)),
            Expr::Range(r) => (r.sheet, p(&r.a), p(&r.b)),
            _ => return None,
        };
        Some((sheet, [a.0, a.1, b.0, b.1]))
    }

    /// A number from 0 up to 1 for RAND and the like, fixed by the formula's cell (its IDs, which
    /// stay as rows and columns move) and by how many it has asked for so far.
    pub fn random(&self) -> R<f64> {
        let Some(k) = self.owner else { return fails(Code::Value, "RAND needs a cell: its numbers are fixed by the cell they're in") };
        let n = self.randoms.replace(self.randoms.get() + 1);
        Ok(seeded(&format!("{}#{n}", self.eng.key_text(k))))
    }

    /// The formula in a reference's (top-left) cell, as the grid shows it; None if it holds none.
    pub fn formula_text(&self, e: &Bound) -> R<Option<String>> {
        let Some((sheet, at)) = self.corners(e) else { return fails(Code::Na, "FORMULATEXT takes a cell reference") };
        self.check_reach(sheet)?;
        let Some(s) = self.sheet(sheet) else { return fail(Code::Ref) };
        let row = at[0].or_else(|| self.rows_of(sheet).live().first().copied());
        let col = at[1].or_else(|| self.cols_of(sheet).live().first().copied());
        let (Some(row), Some(col)) = (row, col) else { return fail(Code::Ref) };
        if s.rows.dead(row) || s.cols.dead(col) {
            return fail(Code::Ref);
        }
        self.collect.borrow_mut().reads_text = true;
        self.collect.borrow_mut().deps.add(Dep::cell(Key::new(sheet, row, col))); // its formula changing tells this one; its value isn't read
        Ok(formula_text(&self.eng.doc, &self.eng.book, sheet, row, col))
    }

    /// SHEET and SHEETS: a sheet's number (a reference's, one named in text, or the formula's own;
    /// 0 if it has none) among the sheets the formula can reach, and how many of those there are.
    pub fn sheet_number(&self, e: Option<&Bound>) -> R<(usize, usize)> {
        self.collect.borrow_mut().reads_sheets = true;
        let (doc, book) = (&self.eng.doc, &self.eng.book);
        let from = self.reach();
        let target = match e.map(|e| (e, self.corners(e))) {
            None => self.host(),
            Some((_, Some((sheet, _)))) => Some(sheet),
            Some((e, None)) => {
                let t = self.eval(e).text()?;
                let (pack, name) = t.rsplit_once('/').map_or((None, &*t), |(p, n)| (Some(p), n));
                let host = from.cloned().unwrap_or_else(|| root(doc));
                let Some(n) = book.resolve_sheet(doc, &host, pack, name) else { return fails(Code::Na, format!("No sheet '{t}'")) };
                Some(n)
            }
        };
        if e.is_some() {
            self.check_reach(target.unwrap())?;
        }
        // The root's first and on down its packs, each pack's in order.
        let reached = doc.sheets.iter().filter(|(_, s)| from.is_none_or(|f| can_reach(doc, f, &s.pack)));
        let mut sheets: Vec<(usize, SheetN)> = reached.map(|(id, s)| (ancestors(doc, &s.pack).len(), book.find(id).expect("a sheet"))).collect();
        sheets.sort_by_key(|s| s.0);
        Ok((sheets.iter().position(|s| Some(s.1) == target).map_or(0, |i| i + 1), sheets.len()))
    }

    /// The position (row, column, from 1) of a reference, or of the formula's own cell.
    pub fn position(&self, e: Option<&Bound>) -> R<(usize, usize)> {
        self.positional.set(true);
        let (sheet, row, col) = match (e, self.owner) {
            (None, Some(k)) => (k.sheet(), Some(k.row()), Some(k.col())),
            (None, None) => return fails(Code::Value, "ROW() and COLUMN() need a cell"),
            (Some(e), _) => match self.corners(e) {
                Some((sheet, at)) => (sheet, at[0], at[1]),
                None => return fails(Code::Value, "ROW() and COLUMN() take a reference"),
            },
        };
        if !self.eng.book.has(sheet) {
            return fail(Code::Ref);
        }
        let pos = |p: &Positions, n: Option<u32>| n.map_or(Some(1), |n| p.pos(n));
        match (pos(self.rows_of(sheet), row), pos(self.cols_of(sheet), col)) {
            (Some(r), Some(c)) => Ok((r, c)),
            _ => fail(Code::Ref),
        }
    }

    // -------------------------------------------------------- entities

    /// Every entity of a type the formula can reach, in document order: their IDs, or one field of each.
    pub fn entities_of_type(&self, ty: &str, field: Option<&str>) -> Vec<Scalar> {
        let eng = self.eng;
        let t = eng.types.find(ty);
        {
            let mut c = self.collect.borrow_mut();
            c.uses_index = true;
            match t {
                Some(t) => c.deps.add(Dep::listed(t)),
                None => c.unmet(Unmet::Type(ty.into())),
            }
            if let Some(f) = field.filter(|f| *f != "id") {
                match (t, eng.fields.find(f)) {
                    (Some(t), Some(f)) => c.deps.add(Dep::field(t, f)),
                    _ => c.unmet(Unmet::Field(ty.into(), f.into())),
                }
            }
        }
        let Some(t) = t else { return Vec::new() };
        let from = self.reach();
        let mut out = Vec::new();
        for (sheet, rows) in eng.rows_of_type(t).iter() {
            let s = eng.book.sheet(&eng.doc, *sheet);
            if from.is_some_and(|f| *f != s.pack && !can_reach(&eng.doc, f, &s.pack)) {
                continue;
            }
            let col = field.filter(|f| *f != "id").map(|f| match eng.field_column(*sheet, t, f) {
                None => fails(Code::Name, format!("{ty} has no field '{f}'")),
                Some(Some(c)) if s.cols.dead(c) => fail(Code::Ref),
                Some(c) => Ok(c),
            });
            for &row in rows {
                let ent = eng.ent(*sheet, row).expect("an entity");
                // A duplicate ID reads the first in document order, as ENTITY(id) would, and depends on that ID.
                if let Some(f) = field
                    && eng.places(ent.lower).len() > 1
                    && eng.places(ent.lower).iter().filter_map(|l| eng.ent(l.0, l.1)).filter(|e| e.id == ent.id && e.ty == t).count() > 1
                {
                    out.push(self.entity_field(&ent.id, f, Some(&[ty.into()])).scalar());
                    continue;
                }
                out.push(match &col {
                    None => Text(ent.id.clone()),
                    Some(Ok(None)) => Blank,
                    Some(Ok(Some(c))) => self.value_at(s, Key::new(*sheet, row, *c)),
                    Some(Err(e)) => Bad(e.clone()),
                });
            }
        }
        out
    }

    /// The entity with an ID, of one of `types` (types or traits) if given. Types may share an ID
    /// (§5.2): found in more than one, the ID alone doesn't say which, and that's an error.
    fn find_entity(&self, id: &str, types: Option<&[Str]>) -> R<(SheetN, u32)> {
        let eng = self.eng;
        let low = lower(id);
        let n = eng.ids.find(&low);
        {
            let mut c = self.collect.borrow_mut();
            c.uses_index = true;
            match n {
                Some(n) => c.deps.add(Dep::entity(n)),
                None => c.unmet(Unmet::Entity(low.as_ref().into())),
            }
        }
        let places = n.map_or(&[][..], |n| eng.places(n));
        let ent = |l: (SheetN, u32)| eng.ent(l.0, l.1).expect("an entity");
        let exact: Vec<(SheetN, u32)> = places.iter().copied().filter(|&l| *ent(l).id == *id).collect();
        // Of several, a message names the least: which comes first here hangs on what was edited last.
        if exact.is_empty() {
            let hint = places.iter().map(|&l| &ent(l).id).min_by(|a, b| js_cmp(a, b)).map_or(String::new(), |id| format!(" (did you mean \"{id}\"?)"));
            return fails(Code::Ref, format!("No entity \"{id}\"{hint}"));
        }
        let ty = exact.iter().map(|&l| eng.types.name(ent(l).ty)).min_by(|a, b| js_cmp(a, b)).expect("one");
        let of: Vec<(SheetN, u32)> = exact.into_iter().filter(|&l| types.is_none_or(|ts| eng.is_of(ent(l).ty, ts))).collect();
        let mut at = match of.first() {
            Some(&l) => l,
            None => return fails(Code::Ref, format!("\"{id}\" is a {}, not {}", ty, types.unwrap_or_default().join(" or "))),
        };
        if of.len() > 1 {
            let mut kinds: Vec<&str> = of.iter().map(|&l| &**eng.types.name(ent(l).ty)).collect();
            kinds.sort_by(|a, b| js_cmp(a, b));
            kinds.dedup();
            if kinds.len() > 1 {
                return fails(Code::Ref, format!("\"{id}\" is the ID of a {}: say which, as ENTITY(\"{id}\", \"{}\")", kinds.join(" and a "), kinds[0]));
            }
            // A duplicate ID is a validation error; until it's fixed, the first in document order wins.
            at = eng.first_in_document(&of);
        }
        self.check_reach(at.0)?;
        Ok(at)
    }
    pub fn entity(&self, id: &str, ty: Option<Str>) -> R<Value> {
        let at = self.find_entity(id, ty.as_ref().map(std::slice::from_ref))?;
        let e = self.eng.ent(at.0, at.1).expect("an entity");
        Ok(Value::Entity(e.id.clone(), self.eng.types.name(e.ty).clone()))
    }
    /// A field of the entity with this ID, of one of these types if given.
    pub fn entity_field(&self, id: &str, field: &str, types: Option<&[Str]>) -> Value {
        let at = match self.find_entity(id, types) {
            Ok(at) => at,
            Err(e) => return e.into(),
        };
        let e = self.eng.ent(at.0, at.1).expect("an entity");
        if field == "id" {
            return e.id.clone().into();
        }
        match self.eng.field_column(at.0, e.ty, field) {
            None => error(Code::Name, format!("{} has no field '{field}'", self.eng.types.name(e.ty))).into(),
            Some(None) => Blank.into(), // a field with no column on this sheet is blank
            Some(Some(c)) => self.read_cell(at.0, at.1, c).into(),
        }
    }
}

/// A number from 0 up to 1 from a string, the same on every machine: cyrb53's hash, its 53 bits as a fraction.
fn seeded(s: &str) -> f64 {
    let (mut h1, mut h2) = (0xdeadbeefu32, 0x41c6ce57u32);
    for c in s.encode_utf16() {
        h1 = (h1 ^ c as u32).wrapping_mul(2654435761);
        h2 = (h2 ^ c as u32).wrapping_mul(1597334677);
    }
    h1 = (h1 ^ (h1 >> 16)).wrapping_mul(2246822507) ^ (h2 ^ (h2 >> 13)).wrapping_mul(3266489909);
    h2 = (h2 ^ (h2 >> 16)).wrapping_mul(2246822507) ^ (h1 ^ (h1 >> 13)).wrapping_mul(3266489909);
    (2097152.0 * h2 as f64 + (h1 >> 11) as f64) / 9007199254740992.0
}

// ------------------------------------------------------------ operators

/// An operator cell by cell, in array mode. A single value, row or column stretches to the
/// other side's size (A1:A3 * B1:D1 is 3 by 3), as in Excel; cells beyond a side's size are #N/A.
fn cell_by_cell(op: Op, l: Value, r: Value) -> Table {
    let (a, b) = (l.table(), r.table());
    let na = Scalar::from(Code::Na);
    Table::make(a.h.max(b.h), a.w.max(b.w), |i, j| {
        let (x, y) = (a.stretched(i, j).unwrap_or(&na), b.stretched(i, j).unwrap_or(&na));
        match (x, y) {
            (Bad(_), _) => x.clone(),
            (_, Bad(_)) => y.clone(),
            _ => operate(op, x, y).into(),
        }
    })
}
fn binary(op: Op, l: &Value, r: &Value) -> R<Scalar> {
    if let (Value::One(x), Value::One(y)) = (l, r) { operate(op, x, y) } else { operate(op, &l.scalar(), &r.scalar()) }
}
fn operate(op: Op, x: &Scalar, y: &Scalar) -> R<Scalar> {
    if op == Op::Cat {
        let (a, b) = (x.to_text()?, y.to_text()?);
        return Ok(format!("{a}{b}").into());
    }
    if op.level() == 0 {
        let c = compare(x, y)?;
        return Ok(Bool(match op {
            Op::Eq => c == Ordering::Equal,
            Op::Ne => c != Ordering::Equal,
            Op::Lt => c == Ordering::Less,
            Op::Gt => c == Ordering::Greater,
            Op::Le => c != Ordering::Greater,
            _ => c != Ordering::Less,
        }));
    }
    let (a, b) = (x.to_number()?, y.to_number()?);
    Ok(Num(match op {
        Op::Add => a + b,
        Op::Sub => a - b,
        Op::Mul => a * b,
        Op::Div if b == 0.0 => return fail(Code::Div0),
        Op::Div => a / b,
        _ => {
            let p = js::pow(a, b);
            if !p.is_finite() {
                return fail(Code::Num);
            }
            p
        }
    }))
}

pub fn is_ref(e: &Bound) -> bool {
    matches!(e, Expr::Ref(_) | Expr::Range(_))
}
