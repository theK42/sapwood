//! Changes (docs/rust-core.md, step 5; core's api/sapwood.ts): a patch becomes ops against the
//! project as it stands, applied all or none, with what undoes them and the formulas that still
//! name what it renamed. What a patch can't do is refused in words, and leaves nothing behind.
//!
//! A change is planned in steps: columns or a sheet it needs are made at once (`stage`), so the
//! ops after are written against them, and taken back if the rest fails.

pub mod calls;
pub mod columns;
mod edit;
mod entity;
mod experiments;
mod marks;
mod moves;
mod patch;
mod retire;
mod schema;
mod sheets;
mod singleton;
mod wizard;

use super::Project;
use super::records::Rec;
use super::version::{Answer, Reads, Refused, refuse};
use crate::apply::undo_all;
use crate::doc::{AxisKind, Content, Doc, Fail, Sheet};
use crate::formula::bind;
use crate::formula::book::{SheetN, pack_by_name, root};
use crate::formula::engine::{Key, Place};
use crate::formula::parse::number_to_col;
use crate::formula::value::Scalar;
use crate::grid::Slot;
use crate::json::{Json, Map, Str};
use crate::obj;
use crate::op::Op;
use crate::schema::Schema;
use indexmap::{IndexMap, IndexSet};
use std::sync::Arc;

impl From<Fail> for Refused {
    /// An op that can't apply, as core's OpError; or something that shouldn't happen.
    fn from(f: Fail) -> Refused {
        Refused { code: if matches!(f, Fail::Op(_)) { "op" } else { "error" }, message: f.message().into() }
    }
}

/// A change made: its ops, what undoes them, and what's to be said of it.
#[derive(Clone, Default)]
pub struct Change {
    pub ops: Vec<Op>,
    pub inverse: Vec<Op>,
    /// Formulas that mention what it renamed, which it left as they are: each `{sheet, cell}`.
    pub formulas: Vec<Json>,
    /// A report, and whatever else a kind of change gives.
    pub more: Map,
}
impl Change {
    pub fn to_json(&self) -> Json {
        let mut m = self.more.clone();
        m.set("ops", Op::list_json(&self.ops));
        m.set("inverse", Op::list_json(&self.inverse));
        m.set("formulas", self.formulas.clone().into());
        m.into()
    }
}

/// What a plan gives: the ops still to apply.
#[derive(Default)]
struct Planned {
    ops: Vec<Op>,
    /// An ID it renames: the formulas mentioning it are reported.
    renamed: Option<Str>,
    formulas: Option<Vec<Json>>,
    more: Map,
}
impl From<Vec<Op>> for Planned {
    fn from(ops: Vec<Op>) -> Planned {
        Planned { ops, ..Planned::default() }
    }
}

/// Ops applied as a plan went, each with what undoes it.
#[derive(Default)]
struct Grown {
    ops: Vec<Op>,
    inverses: Vec<Vec<Op>>,
}

/// An entity as a change needs it: what it is and where, the project free to change meanwhile.
#[derive(Clone)]
struct Who {
    ty: Str,
    /// None where column B has none.
    id: Option<Str>,
    cond: Option<Str>,
    active: bool,
    sheet: SheetN,
    /// None for one about to be made.
    row: Option<u32>,
    row_id: Str,
}
impl Who {
    fn place(&self) -> Place {
        (self.sheet, self.row.expect("a row that's there"))
    }
    fn name(&self) -> &str {
        self.id.as_deref().unwrap_or("null")
    }
}

/// The last entity made: the next like it goes right after, while nothing else has changed.
struct Made {
    key: String,
    sheet: SheetN,
    row: Str,
    changes: u64,
}

pub struct Writer {
    pub p: Project,
    /// The changes made, to undo, and those undone, to make again.
    pub done: Vec<Change>,
    pub undone: Vec<Change>,
    grown: Grown,
    /// Overrides a set confirms (§15.4): marked again once it's made.
    confirming: Vec<(Place, u32)>,
    made: Option<Made>,
    last_made: Option<Made>,
}

fn set_cell(sheet: &Str, row: &Str, col: &Str, content: Option<Content>) -> Op {
    Op::SetCell { sheet: sheet.clone(), row: row.clone(), col: col.clone(), content, hidden: false }
}
fn text(t: impl Into<Str>) -> Option<Content> {
    Some(Content::Text(t.into()))
}
fn last_line(s: &Sheet, axis: AxisKind) -> Option<Str> {
    let a = s.axis(axis);
    a.iter().last().map(|n| a.id(n).into())
}
/// `{$formula: …}`.
fn is_formula(v: &Json) -> bool {
    v.get("$formula").is_some()
}
fn bad<T>(message: impl Into<String>) -> Answer<T> {
    refuse("bad-value", message)
}

impl Writer {
    pub fn new(p: Project) -> Writer {
        Writer { p, done: Vec::new(), undone: Vec::new(), grown: Grown::default(), confirming: Vec::new(), made: None, last_made: None }
    }

    // -------------------------------------------------------- the project, read

    fn doc(&self) -> &Doc {
        &self.p.eng.doc
    }
    fn schema(&self) -> Arc<Schema> {
        self.p.eng.doc.schema.clone()
    }
    fn s(&self, n: SheetN) -> &Arc<Sheet> {
        self.p.eng.book.sheet(&self.p.eng.doc, n)
    }
    fn sheets(&self) -> impl Iterator<Item = (SheetN, &Arc<Sheet>)> {
        self.doc().sheets.values().map(|s| (self.p.eng.book.find(&s.id).expect("a sheet"), s))
    }
    fn sheet_id(&self, n: SheetN) -> Str {
        self.p.eng.book.id(n).clone()
    }
    fn root(&self) -> Str {
        root(self.doc())
    }
    fn rows(&self, n: SheetN) -> &[u32] {
        self.p.eng.book.rows(self.doc(), n).live()
    }
    fn cols(&self, n: SheetN) -> &[u32] {
        self.p.eng.book.cols(self.doc(), n).live()
    }
    /// A column by its ID.
    fn col(&self, n: SheetN, id: &str) -> Option<u32> {
        self.s(n).cols.ids.find(id)
    }
    fn row_id(&self, p: Place) -> Str {
        self.s(p.0).rows.id(p.1).into()
    }
    fn col_id(&self, n: SheetN, col: u32) -> Str {
        self.s(n).cols.id(col).into()
    }
    /// A cell's value, and whether it holds a formula.
    fn cell(&self, p: Place, col: u32) -> (Scalar, bool) {
        (self.p.eng.value(Key::new(p.0, p.1, col)), matches!(self.s(p.0).cells.get(p.1, col), Some(Slot::Formula(..) | Slot::Bad(_))))
    }
    /// Whether an entity's cell holds a formula.
    fn computed(&self, e: &Who, col: u32) -> bool {
        e.row.is_some_and(|r| self.cell((e.sheet, r), col).1)
    }
    fn formula_at(&self, p: Place, col: u32) -> String {
        self.p.eng.formula_text(Key::new(p.0, p.1, col)).unwrap_or_default()
    }
    /// A cell by its sheet's name and A1 address.
    fn address(&self, p: Place, col: u32) -> Json {
        let (doc, book) = (self.doc(), &self.p.eng.book);
        let cell = format!("{}{}", number_to_col(book.cols(doc, p.0).pos(col).unwrap_or(0)), book.rows(doc, p.0).pos(p.1).unwrap_or(0));
        obj! {"sheet": &self.s(p.0).name, "cell": cell}
    }
    fn row_name(&self, p: Place) -> String {
        format!("{} row {}", self.s(p.0).name, self.p.eng.book.rows(self.doc(), p.0).pos(p.1).map_or("null".into(), |n| n.to_string()))
    }

    fn who(r: &Reads, p: Place, rec: &Rec) -> Who {
        let h = r.h;
        Who { ty: h.ty(rec).clone(), id: h.id(rec).map(Str::from), cond: rec.cond.clone(), active: rec.active, sheet: p.0, row: Some(p.1), row_id: r.s(p.0).rows.id(p.1).into() }
    }
    /// The entity with this ID (Reads::find).
    fn find(&mut self, id: &str, ty: Option<&str>) -> Answer<Who> {
        let r = self.p.reads();
        let p = r.find(id, ty)?;
        Ok(Self::who(&r, p, r.h.rec(p).expect("its record")))
    }
    /// `find`, of an ID, or `{id, type}`.
    fn find_name(&mut self, n: &Json) -> Answer<Who> {
        match (n.str(), n.text("id"), n.text("type")) {
            (Some(id), ..) => self.find(id, None),
            (_, Some(id), Some(ty)) => self.find(id, Some(ty)),
            _ => bad("Name an entity by its ID, or as { \"id\": …, \"type\": … }"),
        }
    }
    /// Every row with exactly an ID, in the document's order.
    fn with_id(&mut self, id: &str) -> Vec<Who> {
        let r = self.p.reads();
        r.with_id(id).into_iter().map(|(p, rec)| Self::who(&r, p, rec)).collect()
    }
    /// An entity's other rows (§15.3): its override rows, active and of its type.
    fn override_rows(&mut self, e: &Who) -> Vec<Who> {
        let Some(id) = e.id.clone().filter(|_| !self.schema().resolved().dimensions.is_empty()) else { return Vec::new() };
        let mut l = self.with_id(&id);
        l.retain(|r| r.cond.is_some() && r.active && r.ty == e.ty && (r.sheet, r.row) != (e.sheet, e.row));
        l
    }

    /// A pack by its name.
    fn pack(&self, name: &str) -> Answer<Str> {
        pack_by_name(self.doc(), name).map_or_else(|| refuse("not-found", format!("No pack called {name}")), Ok)
    }

    // -------------------------------------------------------- making a change

    fn apply(&mut self, ops: &[Op]) -> Answer<Vec<Op>> {
        Ok(if ops.is_empty() { Vec::new() } else { self.p.apply(ops)? })
    }
    fn take_back(&mut self, inverse: &[Op]) {
        self.p.apply(inverse).expect("an inverse applies");
    }
    /// An op applied now, the ops after written against it.
    fn stage(&mut self, op: Op) -> Answer<()> {
        let back = self.apply(std::slice::from_ref(&op))?;
        self.grown.ops.push(op);
        self.grown.inverses.push(back);
        Ok(())
    }
    fn fresh(&mut self, n: SheetN, axis: AxisKind, count: usize) -> Vec<Str> {
        let s = self.s(n).clone();
        (0..count).map(|_| self.p.eng.book.fresh(n, axis, |id| s.axis(axis).has_id(id))).collect()
    }
    /// Give a sheet at least this many columns.
    fn grow_cols(&mut self, n: SheetN, count: usize) -> Answer<()> {
        self.grow(n, AxisKind::Col, count)
    }
    fn grow(&mut self, n: SheetN, axis: AxisKind, count: usize) -> Answer<()> {
        let have = if axis == AxisKind::Col { self.cols(n).len() } else { self.rows(n).len() };
        if have >= count {
            return Ok(());
        }
        let ids = self.fresh(n, axis, count - have);
        self.stage(Op::Insert { sheet: self.sheet_id(n), axis, after: last_line(self.s(n), axis), ids })
    }
    /// A live column by position, from 1, added if the sheet doesn't have it yet.
    fn col_at(&mut self, n: SheetN, pos: usize) -> Answer<Str> {
        self.grow_cols(n, pos)?;
        Ok(self.col_id(n, self.cols(n)[pos - 1]))
    }

    /// What a typed text comes to on a sheet; rows and columns it names past a sheet's end are made.
    fn parse_input(&mut self, n: SheetN, input: &str) -> Answer<Option<Content>> {
        let mut appends = Vec::new();
        let sheets = &mut self.p.eng.sheets;
        let content = bind::parse_input(input, &sheets.doc, &mut sheets.book, n, &mut appends);
        self.append(appends)?;
        Ok(content)
    }
    fn append(&mut self, mut appends: bind::Appends) -> Answer<()> {
        appends.sort_by_key(|a| (self.p.eng.book.tab(a.0), a.1 == AxisKind::Col));
        for (n, axis, ids) in appends {
            self.stage(Op::Insert { sheet: self.sheet_id(n), axis, after: last_line(self.s(n), axis), ids })?;
        }
        Ok(())
    }

    /// Make a change. Unless `raw`, a type whose first rows it brings onto a sheet gets the columns
    /// its fields declare (§15.2), and an entity's override rows are commented out or in with it;
    /// with `stamp`, overrides it writes remember what they replace (§15.4).
    fn write(&mut self, raw: bool, stamp: bool, plan: impl FnOnce(&mut Writer) -> Answer<Planned>) -> Answer<Change> {
        self.confirming.clear();
        self.grown = Grown::default();
        let r = plan(self).and_then(|mut planned| {
            let mut inverse = self.apply(&planned.ops)?;
            match if raw { Ok(()) } else { self.follow_on(&mut planned.ops, &mut inverse, stamp) } {
                Ok(()) => Ok((planned, inverse)),
                Err(e) => {
                    self.take_back(&inverse);
                    Err(e)
                }
            }
        });
        let grown = std::mem::take(&mut self.grown);
        let undo_grown = undo_all(grown.inverses);
        let (planned, mut inverse) = match r {
            Ok(x) => x,
            Err(e) => {
                self.take_back(&undo_grown);
                return Err(e);
            }
        };
        let formulas = match (planned.formulas, &planned.renamed) {
            (Some(f), _) => f,
            (None, Some(id)) => self.mentions(&|f| super::refs::says(f, id), id),
            _ => Vec::new(),
        };
        let mut ops = grown.ops;
        ops.extend(planned.ops);
        inverse.extend(undo_grown);
        let change = Change { ops, inverse, formulas, more: planned.more };
        self.done.push(change.clone());
        self.undone.clear();
        Ok(change)
    }

    /// What a change brings with it, applied and added to its ops.
    fn follow_on(&mut self, ops: &mut Vec<Op>, inverse: &mut Vec<Op>, stamp: bool) -> Answer<()> {
        let schema = self.schema();
        let dimensions = !schema.resolved().dimensions.is_empty();
        let toggled = if dimensions { self.toggled(inverse) } else { Vec::new() };
        let written = self.rows_written(ops);
        let mut run = |w: &mut Writer, more: Vec<Op>| -> Answer<()> {
            if !more.is_empty() {
                let mut back = w.apply(&more)?;
                back.append(inverse);
                *inverse = back;
                ops.extend(more);
            }
            Ok(())
        };
        if !written.is_empty() {
            let more = self.arrived_columns(&written)?;
            run(self, more)?;
        }
        if !toggled.is_empty() {
            let along = self.along(&toggled)?;
            run(self, along)?;
        }
        if stamp && (dimensions || !self.doc().experiments.is_empty()) {
            let marks = self.marks(&[&self.grown.ops[..], ops].concat());
            let mut back = self.apply(&marks)?;
            back.append(inverse);
            *inverse = back;
            ops.extend(marks);
        }
        Ok(())
    }
    /// Entity rows the change commented out or back in (§15.3): column A losing or gaining its `#`,
    /// and nothing else. What a cell held before is in the ops that undo the change.
    fn toggled(&self, inverse: &[Op]) -> Vec<Place> {
        let mut out = Vec::new();
        for op in self.grown.inverses.iter().flatten().chain(inverse) {
            let Op::SetCell { sheet, row, col, content: Some(Content::Text(was)), .. } = op else { continue };
            let Some(n) = self.p.eng.book.find(sheet) else { continue };
            let s = self.s(n);
            let (Some(r), Some(c)) = (s.rows.ids.find(row), s.cols.ids.find(col)) else { continue };
            let bare = |t: &str| t.strip_prefix('#').unwrap_or(t).to_string();
            if self.cols(n).first() == Some(&c)
                && let Some(Slot::Text(now)) = s.cells.get(r, c)
                && **was != *now
                && bare(was) == bare(now)
            {
                out.push((n, r));
            }
        }
        out
    }
    /// The rows whose column A the change wrote, by sheet: a cell written there, rows restored, or a sheet made (None: all).
    fn rows_written(&self, ops: &[Op]) -> Written {
        let mut out = Written::new();
        for op in self.grown.ops.iter().chain(ops) {
            match op {
                Op::SetCell { sheet, row, col, .. } => {
                    let Some(n) = self.p.eng.book.find(sheet) else { continue };
                    let s = self.s(n);
                    if let (Some(r), Some(&a)) = (s.rows.ids.find(row), self.cols(n).first())
                        && *s.cols.id(a) == **col
                        && let Some(l) = out.entry(n).or_insert_with(|| Some(IndexSet::new()))
                    {
                        l.insert(r);
                    }
                }
                Op::CreateSheet { sheet, .. } => {
                    if let Some(n) = self.p.eng.book.find(sheet) {
                        out.insert(n, None);
                    }
                }
                Op::Restore { sheet, axis: AxisKind::Row, ids } => {
                    let Some(n) = self.p.eng.book.find(sheet) else { continue };
                    if let Some(l) = out.entry(n).or_insert_with(|| Some(IndexSet::new())) {
                        let s = self.p.eng.book.sheet(&self.p.eng.doc, n);
                        l.extend(ids.iter().filter_map(|id| s.rows.ids.find(id)));
                    }
                }
                _ => {}
            }
        }
        out
    }

    /// Formulas (their stored JSON) a test says mention something, as `{sheet, cell}`. Each has `word` in its text.
    fn mentions(&self, test: &dyn Fn(&Json) -> bool, word: &str) -> Vec<Json> {
        self.mentioning(test, word).into_iter().map(|(p, c)| self.address(p, c)).collect()
    }
    fn mentioning(&self, test: &dyn Fn(&Json) -> bool, word: &str) -> Vec<(Place, u32)> {
        let word = crate::json::quoted(word);
        let mut out = Vec::new();
        for (n, s) in self.sheets() {
            // Formulas filled down are one text, kept once: most are told apart by it alone.
            let mut last: (*const u8, bool) = (std::ptr::null(), false);
            for (row, col, c) in s.cells.iter() {
                let Slot::Formula(f, _) = c else { continue };
                if last.0 != f.as_ptr() {
                    last = (f.as_ptr(), memchr::memmem::find(f.as_bytes(), word.as_bytes()).is_some());
                }
                if last.1
                    && s.rows.live(row)
                    && s.cols.live(col)
                    && let Some(Content::Formula(f)) = s.content(row, col)
                    && Json::parse(&f).is_ok_and(|f| test(&f))
                {
                    out.push(((n, row), col));
                }
            }
        }
        out
    }

    /// Several changes made as one: all or none, undone together.
    fn together(&mut self, steps: impl Iterator<Item = impl FnOnce(&mut Writer) -> Answer<Change>>) -> Answer<Change> {
        let from = self.done.len();
        let mut given = Vec::new();
        for step in steps {
            match step(self) {
                Ok(c) => given.push(c.more),
                Err(e) => {
                    let made = self.done.split_off(from);
                    self.take_back(&undo_all(made.into_iter().map(|c| c.inverse).collect()));
                    return Err(e);
                }
            }
        }
        let made = self.done.split_off(from);
        let mut all = Change::default();
        // A lone change keeps what it reports (a move's report, an archive's moves).
        if let [one] = &mut given[..] {
            all.more = std::mem::take(one);
        }
        let mut back = Vec::new();
        for c in made {
            all.ops.extend(c.ops);
            all.formulas.extend(c.formulas);
            back.push(c.inverse);
        }
        all.inverse = undo_all(back);
        self.done.push(all.clone());
        Ok(all)
    }

    /// Apply ops as they are (DESIGN §8.1), as one change.
    pub fn apply_ops(&mut self, ops: Vec<Op>) -> Answer<Change> {
        self.write(true, false, |_| Ok(ops.into()))
    }
    /// Undo the last change. False when there's nothing to undo.
    pub fn undo(&mut self) -> Answer<bool> {
        let Some(c) = self.done.pop() else { return Ok(false) };
        self.p.apply(&c.inverse)?;
        self.undone.push(c);
        Ok(true)
    }
    pub fn redo(&mut self) -> Answer<bool> {
        let Some(c) = self.undone.pop() else { return Ok(false) };
        let inverse = self.p.apply(&c.ops)?;
        self.done.push(Change { inverse, ..c });
        Ok(true)
    }
}

/// Rows whose column A a change wrote, by sheet (None: all of a sheet it made).
type Written = IndexMap<SheetN, Option<IndexSet<u32>>>;
