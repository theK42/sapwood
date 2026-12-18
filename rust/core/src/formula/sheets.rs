//! What the document's cells come to, as reads see it: the document, its formulas' values, and
//! the entity on each row. Copying one is quick, and the copy stays as it is while the engine goes
//! on (docs/rust-core.md, "Versions"): everything in it is shared until it's written. What only
//! recalculation needs, the dependency graph above all, is the engine's (engine.rs).

use super::bind::{self, Formula, Rows, compile, rows_of};
use super::book::{Book, Positions, SheetN};
use super::cx::Corners;
use super::parse::Code;
use super::time::{date_serial, duration_days, may_be_time};
use super::value::*;
use crate::axis::Ids;
use crate::doc::{AxisKind, Doc, Kind, Sheet};
use crate::grid::{Cells, Grid, Slot};
use crate::json::Str;
use crate::paged::Paged;
use crate::resolve::{FieldType, Resolved};
use Scalar::{Bad, Blank, Bool, Num, Text};
use std::collections::{HashMap, HashSet};
use std::hash::{BuildHasherDefault, Hasher};
use std::sync::Arc;

/// Readers of a cell kept in a list, past which a set.
const SMALL_READERS: usize = 16;

/// A cell: its sheet's number, its column's and its row's.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug, PartialOrd, Ord)]
pub struct Key(pub(super) u64);
const ROW_BITS: u32 = 28;
const COL_BITS: u32 = 17;
pub(super) const SHEET_BITS: u32 = 17;
impl Key {
    /// No cell's: a rule's.
    pub const NONE: Key = Key(u64::MAX >> 2);
    pub fn new(sheet: SheetN, row: u32, col: u32) -> Key {
        Key((sheet as u64) << (ROW_BITS + COL_BITS) | (col as u64) << ROW_BITS | row as u64)
    }
    pub fn sheet(self) -> SheetN {
        (self.0 >> (ROW_BITS + COL_BITS)) as u32 & ((1 << SHEET_BITS) - 1)
    }
    pub fn col(self) -> u32 {
        (self.0 >> ROW_BITS) as u32 & ((1 << COL_BITS) - 1)
    }
    pub fn row(self) -> u32 {
        self.0 as u32 & ((1 << ROW_BITS) - 1)
    }
}

/// Keys are numbers already spread over their bits by what they mean: one multiplication mixes them.
#[derive(Default)]
pub struct Mix(u64);
impl Hasher for Mix {
    fn finish(&self) -> u64 {
        self.0
    }
    fn write(&mut self, _: &[u8]) {
        unreachable!("keys are numbers")
    }
    fn write_u64(&mut self, n: u64) {
        let x = (n ^ self.0).wrapping_mul(0x9e37_79b9_7f4a_7c15);
        self.0 = x ^ (x >> 32);
    }
}
pub(super) type Mixed = BuildHasherDefault<Mix>;
pub(super) type Keys = HashSet<Key, Mixed>;

/// The formulas that read something: mostly one, or a few.
#[derive(Clone, Default)]
pub enum Readers {
    #[default]
    None,
    One(Key),
    #[allow(clippy::box_collection)] // a pointer, not three words: there's one of these for every ID some formula may read
    Few(Box<Vec<Key>>),
    Many(Box<Keys>),
}
impl Readers {
    pub(super) fn add(&mut self, k: Key) {
        match self {
            Readers::None => *self = Readers::One(k),
            Readers::One(x) if *x == k => {}
            Readers::One(x) => *self = Readers::Few(Box::new(vec![*x, k])),
            Readers::Few(xs) if xs.contains(&k) => {}
            Readers::Few(xs) if xs.len() < SMALL_READERS => xs.push(k),
            Readers::Few(xs) => *self = Readers::Many(Box::new(xs.drain(..).chain([k]).collect())),
            Readers::Many(xs) => drop(xs.insert(k)),
        }
    }
    /// Whether any are left.
    pub(super) fn drop(&mut self, k: Key) -> bool {
        match self {
            Readers::None => false,
            Readers::One(x) => {
                if *x == k {
                    *self = Readers::None;
                }
                !matches!(self, Readers::None)
            }
            Readers::Few(xs) => {
                xs.retain(|x| *x != k);
                !xs.is_empty()
            }
            Readers::Many(xs) => {
                xs.remove(&k);
                !xs.is_empty()
            }
        }
    }
    pub(super) fn each(&self, f: &mut impl FnMut(Key)) {
        match self {
            Readers::None => {}
            Readers::One(x) => f(*x),
            Readers::Few(xs) => xs.iter().copied().for_each(f),
            Readers::Many(xs) => xs.iter().copied().for_each(f),
        }
    }
}

/// What an array spilled.
#[derive(Clone)]
pub struct Spill {
    /// The cells, besides its own.
    pub(super) cells: Vec<Key>,
    pub(super) array: Arc<Table>,
}

/// Numbers for names, given as they're met and kept for good.
#[derive(Default, Clone)]
pub struct Names(Arc<Named>);
#[derive(Default, Clone)]
struct Named {
    of: hashbrown::HashMap<Str, u32>,
    names: Vec<Str>,
}
impl Names {
    pub fn find(&self, name: &str) -> Option<u32> {
        self.0.of.get(name).copied()
    }
    pub fn number(&mut self, name: &str) -> u32 {
        self.find(name).unwrap_or_else(|| self.add(name.into()))
    }
    /// The same, of a name to share if it's new.
    pub fn number_of(&mut self, name: &Str) -> u32 {
        self.find(name).unwrap_or_else(|| self.add(name.clone()))
    }
    pub fn len(&self) -> usize {
        self.0.names.len()
    }
    pub fn is_empty(&self) -> bool {
        self.0.names.is_empty()
    }
    fn add(&mut self, name: Str) -> u32 {
        let of = Arc::make_mut(&mut self.0);
        let n = of.names.len() as u32;
        of.names.push(name.clone());
        of.of.insert(name, n);
        n
    }
    pub fn name(&self, n: u32) -> &Str {
        &self.0.names[n as usize]
    }
}

/// The entity on a row.
#[derive(Clone, Debug, PartialEq)]
pub struct Ent {
    pub id: Str,
    /// Its ID in lower case, by number: IDs are unique regardless of case.
    pub lower: u32,
    pub ty: u32,
}
pub type Place = (SheetN, u32);

/// How a field's literals read in formulas (§5.3): dates and durations as numbers; text-like
/// fields (string, enum, ref, JSON) as typed, so "2d" in a string field stays text; anything else
/// as an untyped cell would.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum FieldKind {
    Date,
    Duration,
    Text,
    Other,
}
pub(super) fn field_kind(t: &FieldType) -> FieldKind {
    match t {
        FieldType::Simple(k) => match &**k {
            "datetime" => FieldKind::Date,
            "duration" => FieldKind::Duration,
            "string" | "json" => FieldKind::Text,
            _ => FieldKind::Other,
        },
        _ => FieldKind::Text,
    }
}
/// What a number shows as.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum TimeKind {
    Date,
    Duration,
}

/// Which column holds each field of a type on a sheet with rows of it.
#[derive(Clone, PartialEq, Debug)]
pub struct Columns {
    /// By field number; None for a field with no column of its own, which reads as blank.
    pub(super) of: HashMap<u32, Option<u32>>,
    /// The other way: each column's fields, the first deciding how its literals read.
    pub(super) at: HashMap<u32, (Vec<u32>, FieldKind)>,
}

/// What a cell holds, to the formulas reading it.
pub enum Entry {
    None,
    /// As formulas see it: a date or duration is a number.
    Literal(Scalar),
    Formula,
    /// Formula text that didn't parse or bind.
    Invalid,
    /// Spilled into by the formula in this cell.
    Spilled(Key),
}

/// A value as it's kept: an error as its code's number and what's said of it.
pub(super) fn bad_text(e: &FError) -> String {
    let code = (b'A' + Code::ALL.iter().position(|c| *c == e.code).unwrap() as u8) as char;
    match &e.detail {
        None => code.to_string(),
        Some(d) => format!("{code}{d}"),
    }
}
pub(super) fn slot_value(s: Slot) -> Scalar {
    match s {
        Slot::Num(n) => Num(n),
        Slot::Bool(b) => Bool(b),
        Slot::Text(t) => Text(t.into()),
        Slot::Bad(t) => Bad(FError { code: Code::ALL[(t.as_bytes()[0] - b'A') as usize], detail: (t.len() > 1).then(|| t[1..].into()) }),
        Slot::Blank | Slot::Formula(..) => Blank,
    }
}

#[derive(Clone)]
pub struct Sheets {
    pub doc: Doc,
    pub book: Book,
    /// By the sheet's number: formulas' values, cells a formula's array spilled into, and the errors of text that's no formula.
    pub(super) values: Vec<Grid<Cells>>,
    pub types: Names,
    pub fields: Names,
    /// Entities' IDs, in lower case.
    pub ids: Ids,
    /// By the sheet's number, then the row's.
    pub(super) ents: Vec<Paged<Option<Ent>>>,
    pub(super) columns: Arc<HashMap<(SheetN, u32), Columns>>,
    /// Each sheet's columns A and B as of when its entities were last read.
    pub(super) system_cols: Arc<HashMap<SheetN, [Option<u32>; 2]>>,
    pub(super) spills: Arc<HashMap<Key, Spill, Mixed>>,
    pub(super) spilled: Arc<HashMap<Key, Key, Mixed>>,
    /// By an ID's number: the formulas that read its entity.
    pub(super) id_readers: Paged<Readers>,
}

impl Sheets {
    pub(super) fn new(doc: Doc) -> Sheets {
        let book = Book::new(&doc);
        Sheets {
            doc,
            book,
            values: Vec::new(),
            types: Names::default(),
            fields: Names::default(),
            ids: Ids::default(),
            ents: Vec::new(),
            columns: Default::default(),
            system_cols: Default::default(),
            spills: Default::default(),
            spilled: Default::default(),
            id_readers: Paged::default(),
        }
    }
    /// Sheets came, went, or were put in another order.
    pub(super) fn reordered(&mut self) {
        self.book.sheets_changed(&self.doc);
    }
    pub(super) fn schema(&self) -> &Resolved {
        self.doc.schema.resolved()
    }
    pub fn key_text(&self, k: Key) -> String {
        let line = |a, n| self.book.line_id(&self.doc, k.sheet(), a, n);
        format!("{}|{}|{}", self.book.id(k.sheet()), line(AxisKind::Row, k.row()), line(AxisKind::Col, k.col()))
    }
    /// A cell by its IDs.
    pub fn key(&self, sheet: &str, row: &str, col: &str) -> Option<Key> {
        let n = self.book.find(sheet)?;
        let s = self.book.sheet(&self.doc, n);
        Some(Key::new(n, s.rows.ids.find(row)?, s.cols.ids.find(col)?))
    }
    /// A formula's value, a spilled cell's, or an invalid one's error.
    pub fn stored(&self, k: Key) -> Scalar {
        self.values[k.sheet() as usize].get(k.row(), k.col()).map_or(Blank, slot_value)
    }
    /// `s` is the cell's sheet.
    pub fn entry(&self, s: &Sheet, k: Key) -> Entry {
        match s.cells.get(k.row(), k.col()) {
            Some(Slot::Num(n)) => Entry::Literal(Num(n)),
            Some(Slot::Bool(b)) => Entry::Literal(Bool(b)),
            Some(Slot::Text(t)) => Entry::Literal(match self.time_of(s, k, t) {
                Some((n, _)) => Num(n),
                None => Text(t.into()),
            }),
            Some(Slot::Formula(..)) => Entry::Formula,
            Some(Slot::Bad(_)) => Entry::Invalid,
            Some(Slot::Blank) | None => match self.spilled.get(&k) {
                Some(a) if !self.spilled.is_empty() => Entry::Spilled(*a),
                _ => Entry::None,
            },
        }
    }
    /// A formula, an invalid one, or a cell spilled into.
    pub fn holds_result(&self, k: Key) -> bool {
        self.book.get(&self.doc, k.sheet()).is_some_and(|s| !matches!(self.entry(s, k), Entry::None | Entry::Literal(_)))
    }
    pub fn spilled(&self, k: Key) -> Option<Arc<Table>> {
        self.spills.get(&k).map(|s| s.array.clone())
    }
    /// A sheet's cells with something in them, spilled ones too.
    pub fn held(&self, n: SheetN) -> Vec<Key> {
        let s = self.book.sheet(&self.doc, n);
        let spilled = self.spilled.keys().copied().filter(|k| k.sheet() == n && s.cells.get(k.row(), k.col()).is_none());
        s.cells.iter().map(|(row, col, _)| Key::new(n, row, col)).chain(spilled).collect()
    }
    /// A cell's value as the grid has it: a date typed is its text.
    pub fn value(&self, k: Key) -> Scalar {
        let Some(s) = self.book.get(&self.doc, k.sheet()) else { return Blank };
        match s.cells.get(k.row(), k.col()) {
            Some(Slot::Formula(..) | Slot::Bad(_) | Slot::Blank) | None => self.stored(k),
            Some(literal) => slot_value(literal),
        }
    }
    /// The positions a range covers, from 1: its rows, then its columns.
    pub fn spans(&self, sheet: SheetN, at: Corners) -> Option<((usize, usize), (usize, usize))> {
        let (rows, cols) = (self.book.rows(&self.doc, sheet), self.book.cols(&self.doc, sheet));
        let span = |p: &Positions, a: Option<u32>, b: Option<u32>| match (a, b) {
            (Some(a), Some(b)) => p.span(a, b),
            _ => Some((1, p.len())),
        };
        Some((span(rows, at[0], at[2])?, span(cols, at[1], at[3])?))
    }
    /// How a cell's column reads a literal; None off any typed field.
    pub fn literal_kind(&self, s: &Sheet, k: Key) -> Option<FieldKind> {
        if s.kind != Kind::Data {
            return None;
        }
        let sys = self.system_cols.get(&k.sheet()).copied().unwrap_or_default();
        let sys = if sys == [None; 2] { first_cols(s) } else { sys };
        if sys[0] == Some(k.col()) {
            return Some(FieldKind::Text); // a type's name, or a comment
        }
        let e = self.ent(k.sheet(), k.row())?;
        if sys[1] == Some(k.col()) {
            return Some(FieldKind::Text); // an ID
        }
        self.columns.get(&(k.sheet(), e.ty))?.at.get(&k.col()).map(|c| c.1)
    }
    /// A literal's date or duration, if its column reads it as one.
    pub fn time_of(&self, s: &Sheet, k: Key, t: &str) -> Option<(f64, TimeKind)> {
        if !may_be_time(t) {
            return None;
        }
        let kind = self.literal_kind(s, k);
        if kind == Some(FieldKind::Text) {
            return None;
        }
        let date = || date_serial(t).map(|n| (n, TimeKind::Date));
        let duration = || duration_days(t).map(|n| (n, TimeKind::Duration));
        match kind {
            Some(FieldKind::Duration) => duration(),
            Some(FieldKind::Date) => date(),
            _ => date().or_else(duration),
        }
    }
    /// A field read by name (`ENTITY(x).start`): a date or a duration if it is one in the types
    /// that have it, on some sheet; a date if they differ.
    /// Whether a field read by name is a date or a duration: as any type laid out on a data
    /// sheet has it. Every type but a singleton is laid out on every data sheet, rows of it there
    /// or not (as the TypeScript core's syncLayouts does).
    pub fn field_time(&self, field: &str) -> Option<TimeKind> {
        if !self.doc.sheets.values().any(|s| s.kind == Kind::Data) {
            return None;
        }
        let kinds: Vec<FieldKind> = self.schema().types.values().filter(|t| !t.singleton).filter_map(|t| t.named(field)).map(|f| field_kind(&f.ty)).collect();
        let one = |k, t| kinds.contains(&k).then_some(t);
        one(FieldKind::Date, TimeKind::Date).or(one(FieldKind::Duration, TimeKind::Duration))
    }
    pub fn ent(&self, sheet: SheetN, row: u32) -> Option<&Ent> {
        self.ents.get(sheet as usize)?.get(row as usize)?.as_ref()
    }
    /// A field's column on a sheet with rows of its type: None if the type has no such field,
    /// Some(None) if the field has no column of its own there.
    pub fn field_column(&self, sheet: SheetN, ty: u32, field: &str) -> Option<Option<u32>> {
        self.columns.get(&(sheet, ty))?.of.get(&self.fields.find(field)?).copied()
    }
    /// The spill a cell is part of: where its formula is, and how many rows and columns. None for an array of one cell.
    pub fn spill_area(&self, k: Key) -> Option<(Key, usize, usize)> {
        let a = self.spilled.get(&k).copied().unwrap_or(k);
        self.spills.get(&a).filter(|s| !s.cells.is_empty()).map(|s| (a, s.array.h, s.array.w))
    }
    /// The formulas that read an entity by its ID, ignoring case.
    pub fn readers_of_id(&self, id: &str) -> Vec<Key> {
        let mut out = Vec::new();
        if let Some(n) = self.ids.find(&id.to_lowercase()) {
            self.id_readers.get(n as usize).into_iter().for_each(|r| r.each(&mut |k| out.push(k)));
        }
        out
    }
    pub fn formula_text(&self, k: Key) -> Option<String> {
        bind::formula_text(&self.doc, &self.book, k.sheet(), k.row(), k.col())
    }
}

/// The first two columns not deleted.
pub(super) fn first_cols(s: &Sheet) -> [Option<u32>; 2] {
    let mut live = s.cols.iter_live();
    [live.next(), live.next()]
}

/// Formulas ready to work out, by their templates' address (which each keeps in use).
#[derive(Default)]
pub struct Compiled(HashMap<usize, (Arc<str>, Arc<Formula>)>);
impl Compiled {
    pub fn clear(&mut self) {
        self.0.clear();
    }
    /// A cell's formula, and its rows.
    pub fn formula(&mut self, v: &mut Sheets, k: Key) -> Option<(Arc<Formula>, Rows)> {
        let s = v.book.get(&v.doc, k.sheet())?.clone();
        let Some(Slot::Formula(t, others)) = s.cells.get(k.row(), k.col()) else { return None };
        let at = t.as_ptr() as usize;
        let f = match self.0.get(&at) {
            Some((_, f)) => f.clone(),
            None => {
                let f = Arc::new(compile(t, &mut (&mut v.doc, &mut v.book)));
                if self.0.len() > 100_000 {
                    self.0.clear();
                }
                self.0.insert(at, (t.clone(), f.clone()));
                f
            }
        };
        let rows = rows_of(&f, others, k.row(), &mut (&mut v.doc, &mut v.book));
        Some((f, rows))
    }
}
