//! Cells' values, the dependency graph and incremental recalculation (core's formula/engine.ts,
//! and the parts of project/project.ts that keep it in step with the document).
//!
//! Dependencies are recorded as a formula evaluates, so ENTITY(), INDEX and anything else that
//! decides at run time what it reads is tracked exactly.
//!
//! Recalculation doesn't recurse. Stale cells are evaluated off a stack; when a formula reads
//! precedents that are still stale, evaluation carries on with placeholders and collects them
//! all; then its result is dropped, they're pushed, and the formula is tried again after them. A
//! read of one that is itself waiting further down the stack means a cycle: every formula on it
//! becomes #CYCLE!.
//!
//! ENTITIES(type, field) depends on the column, not on each cell in it: an edit to one weapon's
//! dps finds its readers through the row's entity and the sheet's layout.
//!
//! What's kept for each formula is small, as a large project has millions: its value in a grid
//! like the document's own, and what it reads as numbers. A formula that reads its own row isn't
//! listed among that cell's readers: they're found by looking along the row.

use super::bind::{self, Bound, Formula, Rows, compile, rows_of};
use super::book::{can_reach, Book, SheetN};
use super::cx::{Collect, Corners, Ev, Ranges, RuleEntity, Unmet};
use super::parse::{Code, number_to_col, parse};
use super::time::{date_serial, duration_days, may_be_time};
use super::value::*;
use crate::axis::Ids;
use crate::apply::{expand, plain, undo_all};
use crate::doc::{AxisKind, Doc, Kind, Res, Sheet};
use crate::grid::{Cells, Grid, Slot};
use crate::json::{Json, Str};
use crate::op::Op;
use crate::resolve::{FieldType, Resolved, sheet_layout};
use crate::schema::Schema;
use Scalar::{Bad, Blank, Bool, Num, Text};
use indexmap::IndexSet;
use std::collections::{HashMap, HashSet};
use std::hash::{BuildHasherDefault, Hasher};
use std::sync::{Arc, OnceLock};

/// The most cells one formula's array may spill into.
const SPILL_LIMIT: usize = 100_000;
/// Past this many changed cells, readers of changes are told "all" instead.
const CHANGE_LIMIT: usize = 20_000;
/// Readers of a cell kept in a list, past which a set.
const SMALL_READERS: usize = 16;
/// Saved values are of this engine: bump it with core's VALUES_VERSION.
pub const VALUES_VERSION: u32 = 2;

// ------------------------------------------------------------ keys

/// A cell: its sheet's number, its column's and its row's.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug, PartialOrd, Ord)]
pub struct Key(u64);
const ROW_BITS: u32 = 28;
const COL_BITS: u32 = 17;
const SHEET_BITS: u32 = 17;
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

/// What a formula reads: a cell, an entity by its ID, a type's list of entities, or one field of all of them.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub struct Dep(u64);
const ENTITY: u64 = 1 << 62;
const LISTED: u64 = 2 << 62;
const FIELD: u64 = 3 << 62;
impl Dep {
    pub fn cell(k: Key) -> Dep {
        Dep(k.0)
    }
    pub fn entity(lower: u32) -> Dep {
        Dep(ENTITY | lower as u64)
    }
    pub fn listed(ty: u32) -> Dep {
        Dep(LISTED | ty as u64)
    }
    pub fn field(ty: u32, field: u32) -> Dep {
        Dep(FIELD | (ty as u64) << 31 | field as u64)
    }
    fn as_cell(self) -> Option<Key> {
        (self.0 >> 62 == 0).then_some(Key(self.0))
    }
}

/// Keys are numbers already spread over their bits by what they mean: one multiplication mixes them.
#[derive(Default)]
struct Mix(u64);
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
type Mixed = BuildHasherDefault<Mix>;
type Keys = HashSet<Key, Mixed>;

/// The formulas that read something: mostly one, or a few.
enum Readers {
    One(Key),
    Few(Vec<Key>),
    Many(Box<Keys>),
}
impl Readers {
    fn add(&mut self, k: Key) {
        match self {
            Readers::One(x) if *x == k => {}
            Readers::One(x) => *self = Readers::Few(vec![*x, k]),
            Readers::Few(xs) if xs.contains(&k) => {}
            Readers::Few(xs) if xs.len() < SMALL_READERS => xs.push(k),
            Readers::Few(xs) => *self = Readers::Many(Box::new(xs.drain(..).chain([k]).collect())),
            Readers::Many(xs) => drop(xs.insert(k)),
        }
    }
    /// Whether any are left.
    fn drop(&mut self, k: Key) -> bool {
        match self {
            Readers::One(x) => *x != k,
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
    fn each(&self, f: &mut impl FnMut(Key)) {
        match self {
            Readers::One(x) => f(*x),
            Readers::Few(xs) => xs.iter().copied().for_each(f),
            Readers::Many(xs) => xs.iter().copied().for_each(f),
        }
    }
}

/// A range a formula reads.
#[derive(Clone, Debug, PartialEq)]
pub struct RangeDep {
    pub owner: Key,
    pub sheet: SheetN,
    pub at: Corners,
}
/// A range's bucket among its sheet's, when it's of whole rows.
const EVERY_COL: u32 = u32::MAX;

// ------------------------------------------------------------ what's kept for a formula

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum State {
    /// `waiting`: on a precedent further down the stack.
    Stale { waiting: bool },
    /// `uses_index`: the value depends, directly or through other cells, on the entity index.
    Fresh { uses_index: bool },
}
/// What a formula reads, each once.
#[derive(Default, Clone)]
enum Reads {
    #[default]
    None,
    One(Dep),
    #[allow(clippy::box_collection)] // a pointer, not three words: there's one of these for every formula
    Many(Box<Vec<Dep>>),
}
impl Reads {
    fn list(&self) -> &[Dep] {
        match self {
            Reads::None => &[],
            Reads::One(d) => std::slice::from_ref(d),
            Reads::Many(v) => v,
        }
    }
    fn from(list: &[Dep]) -> Reads {
        match list {
            [] => Reads::None,
            [d] => Reads::One(*d),
            _ => Reads::Many(Box::new(list.to_vec())),
        }
    }
}
#[derive(Default, Clone)]
struct Meta {
    /// There's a formula here.
    on: bool,
    stale: bool,
    waiting: bool,
    uses_index: bool,
    reads: Reads,
}

const BLOCK: usize = 64;
/// One for each row of a column that has a formula near it.
#[derive(Default)]
struct Column(Vec<Option<Box<[Meta; BLOCK]>>>);
impl Column {
    fn get(&self, row: u32) -> Option<&Meta> {
        self.0.get(row as usize / BLOCK)?.as_ref().map(|b| &b[row as usize % BLOCK]).filter(|m| m.on)
    }
    fn get_mut(&mut self, row: u32) -> Option<&mut Meta> {
        self.0.get_mut(row as usize / BLOCK)?.as_mut().map(|b| &mut b[row as usize % BLOCK]).filter(|m| m.on)
    }
    fn make(&mut self, row: u32) -> &mut Meta {
        let i = row as usize / BLOCK;
        if self.0.len() <= i {
            self.0.resize_with(i + 1, || None);
        }
        let m = &mut self.0[i].get_or_insert_with(|| Box::new(std::array::from_fn(|_| Meta::default())))[row as usize % BLOCK];
        m.on = true;
        m
    }
}

/// Each sheet's formulas and what they came to.
#[derive(Default)]
struct Kept {
    /// Formulas' values, cells a formula's array spilled into, and the errors of text that's no formula.
    values: Grid<Cells>,
    /// By column number.
    metas: HashMap<u32, Column>,
}

/// What an array spilled.
struct Spill {
    /// The cells, besides its own.
    cells: Vec<Key>,
    array: Arc<Table>,
}

// ------------------------------------------------------------ names and entities

/// Numbers for names, given as they're met and kept for good.
#[derive(Default)]
pub struct Names {
    of: hashbrown::HashMap<Str, u32>,
    names: Vec<Str>,
}
impl Names {
    pub fn find(&self, name: &str) -> Option<u32> {
        self.of.get(name).copied()
    }
    pub fn number(&mut self, name: &str) -> u32 {
        if let Some(n) = self.find(name) {
            return n;
        }
        self.add(name.into())
    }
    /// The same, of a name to share if it's new.
    pub fn number_of(&mut self, name: &Str) -> u32 {
        self.find(name).unwrap_or_else(|| self.add(name.clone()))
    }
    /// Room for this many more.
    pub fn reserve(&mut self, more: usize) {
        self.of.reserve(more);
        self.names.reserve(more);
    }
    pub fn len(&self) -> usize {
        self.names.len()
    }
    pub fn is_empty(&self) -> bool {
        self.names.is_empty()
    }
    pub fn add(&mut self, name: Str) -> u32 {
        let n = self.names.len() as u32;
        self.names.push(name.clone());
        self.of.insert(name, n);
        n
    }
    pub fn name(&self, n: u32) -> &Str {
        &self.names[n as usize]
    }
}

/// Rows that may read differently than when a project last asked (project/validate.rs).
#[derive(Default)]
pub struct ReadChanges {
    pub all: bool,
    /// Every row of these: their columns changed, or they came or went.
    pub sheets: HashSet<SheetN>,
    /// Rows written, recalculated, or that came or went; true for those moved.
    pub rows: HashMap<Place, bool>,
}
impl ReadChanges {
    fn row(&mut self, p: Place, moved: bool) {
        if !self.all && !self.sheets.contains(&p.0) {
            *self.rows.entry(p).or_default() |= moved;
        }
    }
    fn sheet(&mut self, n: SheetN) {
        self.sheets.insert(n);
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
#[derive(Default, Clone)]
enum Places {
    #[default]
    None,
    One(Place),
    #[allow(clippy::box_collection)] // a pointer, not three words: there's one of these for every entity
    Many(Box<Vec<Place>>),
}
impl Places {
    fn list(&self) -> &[Place] {
        match self {
            Places::None => &[],
            Places::One(p) => std::slice::from_ref(p),
            Places::Many(v) => v,
        }
    }
    fn set(&mut self, list: Vec<Place>) {
        *self = match list[..] {
            [] => Places::None,
            [p] => Places::One(p),
            _ => Places::Many(Box::new(list)),
        };
    }
}
/// A type's rows, by sheet, in document order.
type TypeRows = Vec<(SheetN, Vec<u32>)>;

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
fn field_kind(t: &FieldType) -> FieldKind {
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
#[derive(PartialEq, Debug)]
struct Columns {
    /// By field number; None for a field with no column of its own, which reads as blank.
    of: HashMap<u32, Option<u32>>,
    /// The other way: each column's fields, the first deciding how its literals read.
    at: HashMap<u32, (Vec<u32>, FieldKind)>,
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

/// The fields of a type that read differently in formulas under another schema.
struct FieldsChanged {
    /// None: every one.
    fields: Option<HashSet<Str>>,
    /// Whether literals may read as dates or durations differently.
    time: bool,
}

// ------------------------------------------------------------ the engine

pub struct Engine {
    /// The truth: every change is an op applied here, then followed below.
    pub doc: Doc,
    pub book: Book,
    kept: Vec<Kept>,
    /// Formulas made ready, by their kept text's address (which the Arc keeps its own).
    compiled: HashMap<usize, (Arc<str>, Arc<Formula>)>,
    readers: HashMap<u64, Readers, Mixed>,
    /// Ranges by number, with the formulas reading them; free numbers are None.
    ranges: Vec<Option<RangeDep>>,
    free_ranges: Vec<u32>,
    ranges_of: HashMap<Key, Vec<u32>, Mixed>,
    /// Each sheet's ranges by the columns they cover.
    range_cols: HashMap<(SheetN, u32), HashSet<u32>>,
    sheet_ranges: HashMap<SheetN, HashSet<u32>>,

    pub types: Names,
    pub fields: Names,
    /// Entities' IDs, in lower case.
    pub ids: Names,
    ents: Vec<Vec<Option<Ent>>>,
    places: Vec<Places>,
    /// How many rows of each type each sheet holds.
    counts: HashMap<(SheetN, u32), usize>,
    /// Each type's rows, worked out when asked for, until they change.
    type_rows: Vec<OnceLock<Arc<TypeRows>>>,
    columns: HashMap<(SheetN, u32), Columns>,
    /// Each sheet's columns A and B as of when its entities were last read.
    system_cols: HashMap<SheetN, [Option<u32>; 2]>,
    /// Field names some formula reads of entities, or has: made on first asking, then added to.
    names_read: Option<HashSet<Str>>,

    pending: Vec<Key>,
    dirty_rows: HashSet<Place>,
    ents_dirty: bool,
    /// Cells whose formulas' values were given, not worked out (`restore_values`).
    restoring: bool,

    spills: HashMap<Key, Spill, Mixed>,
    spilled: HashMap<Key, Key, Mixed>,
    /// Formulas whose result is an array where it may spill: they spill, or would.
    anchors: IndexSet<Key, Mixed>, // in order of arrival: the first may take the cells another wants
    /// How often each spilled in this recalculation: one that keeps changing what it reads is a cycle.
    respills: HashMap<Key, u32, Mixed>,
    /// Whether any formula has read a whole field (ENTITIES(type, field)).
    fields_read: bool,
    /// Those that don't fit: the rows and columns they'd need added.
    spill_room: HashMap<Key, (usize, usize), Mixed>,
    /// Formulas that called ROW() or COLUMN(), or picked a range's cell by where they are.
    positional: Keys,
    /// Formulas with SHEET or SHEETS, or naming a sheet that's gone.
    sheet_readers: Keys,
    /// Formulas with FORMULATEXT: a formula's text names sheets and positions, so it changes as those do.
    text_readers: Keys,

    /// Cells written or recalculated since `take_changed`; None past CHANGE_LIMIT.
    changed: Option<Keys>,
    /// What a project is to read again; None if none has asked to follow that.
    reads: Option<ReadChanges>,
    /// How many formulas the last recalculation worked out, second tries included.
    pub evaluations: usize,
    /// For tests and the oracle: a range where one value goes gives its first cell, as Excel 365's spill would show.
    pub first_intersection: bool,
    /// For the same: arrays don't spill, and show their first value.
    pub no_spills: bool,
}

/// A value as it's kept: an error as its code's number and what's said of it.
fn bad_text(e: &FError) -> String {
    let code = (b'A' + Code::ALL.iter().position(|c| *c == e.code).unwrap() as u8) as char;
    match &e.detail {
        None => code.to_string(),
        Some(d) => format!("{code}{d}"),
    }
}
fn slot_value(s: Slot) -> Scalar {
    match s {
        Slot::Num(n) => Num(n),
        Slot::Bool(b) => Bool(b),
        Slot::Text(t) => Text(t.into()),
        Slot::Bad(t) => Bad(FError { code: Code::ALL[(t.as_bytes()[0] - b'A') as usize], detail: (t.len() > 1).then(|| t[1..].into()) }),
        Slot::Blank | Slot::Formula(..) => Blank,
    }
}

impl Engine {
    /// Of a document, with everything to work out at the first `flush`.
    pub fn new(doc: Doc) -> Engine {
        let book = Book::new(&doc);
        let mut e = Engine {
            doc,
            book,
            kept: Vec::new(),
            compiled: HashMap::new(),
            readers: Default::default(),
            ranges: Vec::new(),
            free_ranges: Vec::new(),
            ranges_of: Default::default(),
            range_cols: HashMap::new(),
            sheet_ranges: HashMap::new(),
            types: Names::default(),
            fields: Names::default(),
            ids: Names::default(),
            ents: Vec::new(),
            places: Vec::new(),
            counts: HashMap::new(),
            type_rows: Vec::new(),
            columns: HashMap::new(),
            system_cols: HashMap::new(),
            names_read: None,
            pending: Vec::new(),
            dirty_rows: HashSet::new(),
            ents_dirty: true,
            restoring: false,
            spills: Default::default(),
            spilled: Default::default(),
            anchors: Default::default(),
            respills: Default::default(),
            fields_read: false,
            spill_room: Default::default(),
            positional: Default::default(),
            sheet_readers: Default::default(),
            text_readers: Default::default(),
            changed: None,
            reads: None,
            evaluations: 0,
            first_intersection: false,
            no_spills: false,
        };
        e.number_types();
        for s in e.doc.sheets.values().cloned().collect::<Vec<_>>() {
            let n = e.book.number(&s.id);
            e.load(n, &s);
        }
        e
    }

    /// Every cell of a sheet just made.
    fn load(&mut self, n: SheetN, s: &Sheet) {
        self.room_for(n);
        for (row, col, slot) in s.cells.iter() {
            match slot {
                Slot::Formula(..) => {
                    self.kept[n as usize].metas.entry(col).or_default().make(row).stale = true;
                    self.pending.push(Key::new(n, row, col));
                }
                Slot::Bad(b) => {
                    let v = invalid(b);
                    self.store(Key::new(n, row, col), &v);
                }
                _ => {}
            }
        }
    }
    fn room_for(&mut self, n: SheetN) {
        assert!(n < 1 << SHEET_BITS, "too many sheets for one engine");
        while self.kept.len() <= n as usize {
            self.kept.push(Kept::default());
            self.ents.push(Vec::new());
        }
    }
    fn schema(&self) -> &Resolved {
        self.doc.schema.resolved()
    }
    fn number_types(&mut self) {
        let schema = self.doc.schema.clone();
        for (name, t) in &schema.resolved().types {
            self.types.number(name);
            for f in &t.fields {
                self.fields.number(&f.name);
            }
        }
        self.type_rows.resize_with(self.types.names.len(), OnceLock::new);
    }

    // -------------------------------------------------------- reading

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
    fn meta(&self, k: Key) -> Option<&Meta> {
        self.kept.get(k.sheet() as usize)?.metas.get(&k.col())?.get(k.row())
    }
    fn meta_mut(&mut self, k: Key) -> Option<&mut Meta> {
        self.kept.get_mut(k.sheet() as usize)?.metas.get_mut(&k.col())?.get_mut(k.row())
    }
    pub fn state(&self, k: Key) -> State {
        match self.meta(k) {
            Some(m) if m.stale => State::Stale { waiting: m.waiting },
            m => State::Fresh { uses_index: m.is_some_and(|m| m.uses_index) },
        }
    }
    /// A formula's value, a spilled cell's, or an invalid one's error.
    pub fn stored(&self, k: Key) -> Scalar {
        self.kept[k.sheet() as usize].values.get(k.row(), k.col()).map_or(Blank, slot_value)
    }
    fn store(&mut self, k: Key, v: &Scalar) {
        let err;
        let slot = match v {
            Blank => Slot::Blank,
            Num(n) => Slot::Num(*n),
            Bool(b) => Slot::Bool(*b),
            Text(t) => Slot::Text(t),
            Bad(e) => {
                err = bad_text(e);
                Slot::Bad(&err)
            }
        };
        self.kept[k.sheet() as usize].values.set(k.row(), k.col(), Some(slot));
    }
    fn unstore(&mut self, k: Key) {
        self.kept[k.sheet() as usize].values.set(k.row(), k.col(), None);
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
        let span = |p: &super::book::Positions, a: Option<u32>, b: Option<u32>| match (a, b) {
            (Some(a), Some(b)) => p.span(a, b),
            _ => Some((1, p.len())),
        };
        Some((span(rows, at[0], at[2])?, span(cols, at[1], at[3])?))
    }

    // -------------------------------------------------------- dates and durations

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
    pub fn field_time(&self, field: &str) -> Option<TimeKind> {
        let f = self.fields.find(field)?;
        let has = |(&(_, ty), c): (&(SheetN, u32), &Columns)| {
            c.of.contains_key(&f).then(|| self.schema().types.get(self.types.name(ty))?.named(field).map(|f| field_kind(&f.ty)))?
        };
        let kinds: Vec<FieldKind> = self.columns.iter().filter_map(has).collect();
        let one = |k, t| kinds.contains(&k).then_some(t);
        one(FieldKind::Date, TimeKind::Date).or(one(FieldKind::Duration, TimeKind::Duration))
    }

    // -------------------------------------------------------- entities, read

    pub fn ent(&self, sheet: SheetN, row: u32) -> Option<&Ent> {
        self.ents.get(sheet as usize)?.get(row as usize)?.as_ref()
    }
    /// Where an ID (in lower case, by number) is.
    pub fn places(&self, lower: u32) -> &[Place] {
        self.places.get(lower as usize).map_or(&[], Places::list)
    }
    /// Whether a type is one of these, or has one of them as a trait.
    pub fn is_of(&self, ty: u32, names: &[Str]) -> bool {
        let t = self.types.name(ty);
        names.iter().any(|n| n == t || self.schema().types.get(t).is_some_and(|t| t.traits.contains(n)))
    }
    pub fn first_in_document(&self, at: &[Place]) -> Place {
        *at.iter().min_by_key(|(s, r)| (self.book.tab(*s), self.book.rows(&self.doc, *s).pos(*r).unwrap_or(usize::MAX))).expect("a place")
    }
    /// A field's column on a sheet with rows of its type: None if the type has no such field,
    /// Some(None) if the field has no column of its own there.
    pub fn field_column(&self, sheet: SheetN, ty: u32, field: &str) -> Option<Option<u32>> {
        self.columns.get(&(sheet, ty))?.of.get(&self.fields.find(field)?).copied()
    }
    /// A type's rows, in document order.
    pub fn rows_of_type(&self, ty: u32) -> Arc<TypeRows> {
        let make = || {
            let mut out: TypeRows = Vec::new();
            let mut sheets: Vec<SheetN> = self.counts.keys().filter(|(_, t)| *t == ty).map(|(s, _)| *s).collect();
            sheets.sort_by_key(|s| self.book.tab(*s));
            for s in sheets {
                let rows = self.book.rows(&self.doc, s).live().iter().copied().filter(|&r| self.ent(s, r).is_some_and(|e| e.ty == ty)).collect();
                out.push((s, rows));
            }
            Arc::new(out)
        };
        self.type_rows[ty as usize].get_or_init(make).clone()
    }
    /// The types a ref field of a type refers to; None for any, or if it's no ref field.
    pub fn ref_targets(&self, ty: &str, field: &str) -> Option<Vec<Str>> {
        match &self.schema().types.get(ty)?.named(field)?.ty {
            FieldType::Ref(t) => t.clone(),
            FieldType::List(of) => if let FieldType::Ref(t) = &**of { t.clone() } else { None },
            _ => None,
        }
    }

    // -------------------------------------------------------- applying ops

    /// Apply ops to the document and follow them here, all or none; the values are worked out at
    /// the next `flush`. Gives what undoes them.
    pub fn apply(&mut self, ops: &[Op]) -> Res<Vec<Op>> {
        let before = self.doc.schema.clone();
        let mut done: Vec<Vec<Op>> = Vec::new();
        let mut fault = None;
        'ops: for op in ops {
            let plain_ops = match expand(&self.doc, op) {
                Ok(None) => vec![op.clone()],
                Ok(Some(ops)) => ops,
                Err(e) => {
                    fault = Some(e);
                    break;
                }
            };
            for p in &plain_ops {
                match self.one(p) {
                    Ok(back) => done.push(back),
                    Err(e) => {
                        fault = Some(e);
                        break 'ops;
                    }
                }
            }
        }
        let back = undo_all(done);
        if fault.is_some() {
            back.iter().for_each(|op| drop(self.one(op).expect("an inverse applies")));
        }
        if !Arc::ptr_eq(&before, &self.doc.schema) {
            self.schema_changed(&before);
        }
        fault.map_or(Ok(back), Err)
    }

    fn one(&mut self, op: &Op) -> Res<Vec<Op>> {
        // A sheet that's going tells what reads its cells first, while they're there to list.
        let going = if let Op::RemoveSheet { sheet } = op { self.book.find(sheet) } else { None };
        let held = going.map(|n| self.book.sheet(&self.doc, n).clone());
        let back = plain(&mut self.doc, op)?;
        if let (Some(n), Some(s)) = (going, held) {
            self.sheet_gone(n, &s);
        }
        self.follow(op);
        self.note_reads(op);
        Ok(back)
    }

    /// Bring the engine in line with an op just applied to the document.
    fn follow(&mut self, op: &Op) {
        match op {
            Op::SetCell { sheet, row, col, .. } => {
                let n = self.book.find(sheet).expect("the sheet");
                let s = self.book.sheet(&self.doc, n);
                let k = Key::new(n, s.rows.ids.find(row).unwrap(), s.cols.ids.find(col).unwrap());
                self.written(k);
            }
            Op::Insert { sheet, axis, ids, .. } | Op::Purge { sheet, axis, ids } => self.lines_changed(sheet, *axis, ids, false, false),
            Op::Delete { sheet, axis, ids } | Op::Restore { sheet, axis, ids } => self.lines_changed(sheet, *axis, ids, true, false),
            Op::Move { sheet, axis, ids, .. } => self.lines_changed(sheet, *axis, ids, false, true),
            Op::CreateSheet { sheet, .. } => self.sheet_made(sheet),
            Op::RemoveSheet { .. } => self.sheets_changed(),
            Op::OrderSheet { .. } | Op::OrderPack { .. } => {
                self.book.sheets_changed(&self.doc);
                self.ents_dirty = true; // types' entities are in the sheets' order
                self.sheets_changed();
            }
            Op::RenameSheet { .. } | Op::RenamePack { .. } => {
                self.book.renamed();
                self.sheets_changed();
            }
            // Reach may change anywhere, so everything recalculates.
            Op::SetSheetPack { .. } | Op::SetPackParent { .. } => {
                self.book.renamed();
                self.recalc_all();
            }
            Op::SetLayout { sheet, .. } => {
                let n = self.book.find(sheet).expect("the sheet");
                self.sync_columns(n);
            }
            Op::CreateExperiment { .. } | Op::RemoveExperiment { .. } | Op::SetExperiment { .. } => self.sheets_changed(),
            Op::CreatePack { .. } | Op::RemovePack { .. } | Op::SetFormat { .. } | Op::SetRowFlag { .. } => {}
            Op::AddSchema { .. } | Op::RemoveSchema { .. } | Op::SetSchema { .. } | Op::MoveSchema { .. } => {} // schema_changed, once
            Op::RenameId { .. } | Op::RenameType { .. } | Op::RenameField { .. } | Op::RenameEnumMember { .. } => unreachable!("expanded first"),
        }
    }

    /// Note what a project is to read again (`take_reads`): everything, to begin with.
    pub fn follow_reads(&mut self) {
        self.reads = Some(ReadChanges { all: true, ..ReadChanges::default() });
    }
    pub fn take_reads(&mut self) -> ReadChanges {
        self.reads.replace(ReadChanges::default()).unwrap_or(ReadChanges { all: true, ..ReadChanges::default() })
    }
    /// Of an op: what it has read again besides the cells it writes.
    fn note_reads(&mut self, op: &Op) {
        let Some(mut reads) = self.reads.take() else { return };
        match op {
            // A translation's or an override's format holds its basis (§15.4).
            Op::SetFormat { sheet, row, .. } => {
                let n = self.book.find(sheet).expect("the sheet");
                reads.row((n, self.book.sheet(&self.doc, n).rows.ids.find(row).expect("the row")), false);
            }
            Op::Insert { sheet, axis, ids, .. } | Op::Purge { sheet, axis, ids } | Op::Delete { sheet, axis, ids } | Op::Restore { sheet, axis, ids } | Op::Move { sheet, axis, ids, .. } => {
                let n = self.book.find(sheet).expect("the sheet");
                if *axis == AxisKind::Col {
                    reads.sheet(n);
                } else {
                    let rows = &self.book.sheet(&self.doc, n).rows.ids;
                    ids.iter().filter_map(|id| rows.find(id)).for_each(|r| reads.row((n, r), matches!(op, Op::Move { .. })));
                }
            }
            Op::CreateSheet { sheet, .. } | Op::RemoveSheet { sheet } | Op::SetLayout { sheet, .. } => reads.sheets.extend(self.book.find(sheet)),
            // Sheets' names are in messages, and packs decide what refs reach.
            Op::OrderSheet { .. } | Op::RenameSheet { .. } | Op::SetSheetPack { .. } | Op::OrderPack { .. } | Op::RenamePack { .. } | Op::SetPackParent { .. } => {
                reads = ReadChanges { all: true, ..ReadChanges::default() };
            }
            _ => {} // the schema is compared when it's read again; experiments are checked each time
        }
        self.reads = Some(reads);
    }

    fn note_changed(&mut self, k: Key) {
        if let Some(r) = &mut self.reads {
            r.row((k.sheet(), k.row()), false);
        }
        if let Some(c) = &mut self.changed {
            c.insert(k);
            if c.len() > CHANGE_LIMIT {
                self.changed = None;
            }
        }
    }

    /// A cell's content changed in the document.
    fn written(&mut self, k: Key) {
        let s = self.book.sheet(&self.doc, k.sheet()).clone();
        let slot = s.cells.get(k.row(), k.col());
        // A spilled cell becomes the writer's (its formula finds it in the way); a formula that
        // spilled takes its spill back.
        if let Some(&a) = self.spilled.get(&k) {
            if slot.is_none() {
                return; // it has no content to clear
            }
            self.pending.push(a);
            self.spilled.remove(&k);
            self.unstore(k);
        }
        if self.anchors.shift_remove(&k) {
            let back = self.unspill(k);
            self.pending.extend(back);
        }
        self.spill_room.remove(&k);
        self.note_changed(k);
        match slot {
            Some(Slot::Formula(t, _)) => {
                let m = self.kept[k.sheet() as usize].metas.entry(k.col()).or_default().make(k.row());
                m.stale = true;
                if let Some(names) = &mut self.names_read {
                    note_fields(t, names);
                }
            }
            other => {
                if self.meta(k).is_some() {
                    self.commit(k, &[], Vec::new());
                    *self.meta_mut(k).unwrap() = Meta::default();
                }
                self.unstore(k);
                if let Some(Slot::Bad(b)) = other {
                    self.store(k, &invalid(b));
                }
            }
        }
        // Edits in column A or B can change the entity index.
        if s.kind == Kind::Data {
            let sys = first_cols(&s);
            if sys.contains(&Some(k.col())) {
                self.dirty_rows.insert((k.sheet(), k.row()));
            }
            // Whether column B is an ID (with the ID rules) depends on column A.
            if sys[0] == Some(k.col())
                && let Some(b) = sys[1]
            {
                self.push_formula(Key::new(k.sheet(), k.row(), b));
            }
        }
        self.pending.push(k);
    }
    /// A column's formulas are to be worked out again.
    fn push_column(&mut self, n: SheetN, col: u32) {
        let cells = self.book.sheet(&self.doc, n).cells.clone();
        self.pending.extend(cells.in_col(col).filter(|(_, x)| matches!(x, Slot::Formula(..))).map(|(r, _)| Key::new(n, r, col)));
    }
    fn push_formula(&mut self, k: Key) {
        if self.meta(k).is_some() {
            self.pending.push(k);
        }
    }

    /// Rows or columns were inserted, removed, brought back or moved (`order`). `seen`: what they
    /// hold came or went with them. A row change touches only its rows: their entities appear or
    /// go, or (for a move) their order changes. A column change leaves the entity index alone
    /// unless columns A and B are no longer what they were.
    fn lines_changed(&mut self, sheet: &str, axis: AxisKind, ids: &[Str], seen: bool, order: bool) {
        let n = self.book.find(sheet).expect("the sheet");
        self.book.moved(n, axis);
        let s = self.book.sheet(&self.doc, n).clone();
        let lines: Vec<u32> = ids.iter().filter_map(|id| s.axis(axis).ids.find(id)).collect();
        if seen {
            let mut out = Vec::new();
            self.cells_on(n, &s, axis, &lines, &mut out);
            self.readers_on(n, &s, axis, &lines, &mut out);
            self.pending.append(&mut out);
        }
        let owners: Vec<Key> = self.sheet_ranges.get(&n).into_iter().flatten().filter_map(|&r| self.ranges[r as usize].as_ref()).map(|r| r.owner).collect();
        self.pending.extend(owners);
        // Those that read where they are, and spills, which land again where they now are.
        self.pending.extend(self.positional.iter().chain(&self.anchors).filter(|k| k.sheet() == n));
        self.pending.extend(&self.text_readers);
        if axis == AxisKind::Col {
            self.index_ranges_again(n);
            let now = first_cols(&s);
            if self.system_cols.get(&n) != Some(&now) {
                let was = self.system_cols.insert(n, now).unwrap_or_default();
                // Formulas in a type or ID column have rules of their own (`column_rules`).
                was.into_iter().chain(now).flatten().collect::<HashSet<u32>>().into_iter().for_each(|c| self.push_column(n, c));
                self.dirty_rows.extend(s.rows.iter_live().map(|r| (n, r)));
            }
            self.sync_columns(n); // default layouts follow the columns
        } else if order {
            self.rows_reordered(n, &lines);
        } else {
            self.dirty_rows.extend(lines.iter().map(|&r| (n, r)));
        }
    }

    /// The cells in these rows or columns.
    fn cells_on(&self, n: SheetN, s: &Sheet, axis: AxisKind, lines: &[u32], out: &mut Vec<Key>) {
        let values = &self.kept[n as usize].values;
        for &l in lines {
            if axis == AxisKind::Row {
                out.extend(s.cells.in_row(l).map(|(c, _)| Key::new(n, l, c)));
                out.extend(values.in_row(l).map(|(c, _)| Key::new(n, l, c)));
            } else {
                out.extend(s.cells.in_col(l).map(|(r, _)| Key::new(n, r, l)));
                out.extend(values.in_col(l).map(|(r, _)| Key::new(n, r, l)));
            }
        }
    }
    /// Formulas that read a position in these rows or columns, even an empty one (nothing else
    /// would tell them): a delete turns the read into #REF!.
    fn readers_on(&self, n: SheetN, s: &Sheet, axis: AxisKind, lines: &[u32], out: &mut Vec<Key>) {
        for &l in lines {
            let mut one = |k: Key| self.each_reader(k, &mut |r| out.push(r));
            if axis == AxisKind::Row {
                (0..s.cols.ids.len() as u32).for_each(|c| one(Key::new(n, l, c)));
            } else {
                (0..s.rows.ids.len() as u32).for_each(|r| one(Key::new(n, r, l)));
            }
        }
    }

    /// Moved rows keep their entities, but the order of their types changes, and so may which
    /// of a duplicate ID's rows comes first.
    fn rows_reordered(&mut self, n: SheetN, rows: &[u32]) {
        for &r in rows {
            let Some((ty, lower)) = self.ent(n, r).map(|e| (e.ty, e.lower)) else { continue };
            self.type_rows[ty as usize] = OnceLock::new();
            self.wake(Dep::listed(ty));
            if self.places(lower).len() > 1 {
                self.wake(Dep::entity(lower));
            }
        }
    }

    /// A sheet was made, or brought back with what it held.
    fn sheet_made(&mut self, id: &str) {
        let n = self.book.number(id);
        let was = self.book.take_gone(n);
        self.book.sheets_changed(&self.doc);
        self.book.moved(n, AxisKind::Row);
        self.book.moved(n, AxisKind::Col);
        self.room_for(n);
        self.renumber(n, &was);
        self.sheets_changed();
        let s = self.book.sheet(&self.doc, n).clone();
        self.system_cols.insert(n, first_cols(&s));
        if !s.rows.is_empty() || !s.cols.is_empty() {
            self.load(n, &s);
            // As edits, so formulas that read it are told.
            self.pending.extend(s.cells.iter().map(|(r, c, _)| Key::new(n, r, c)));
            let readers = self.readers_of_sheet(n);
            self.pending.extend(readers);
            self.dirty_rows.extend(s.rows.iter_live().map(|r| (n, r)));
            if let Some(names) = &mut self.names_read {
                s.cells.iter().for_each(|(_, _, x)| if let Slot::Formula(t, _) = x { note_fields(t, names) });
            }
        }
    }

    /// Formulas reading anything of a sheet that isn't a cell with content.
    fn readers_of_sheet(&self, n: SheetN) -> Vec<Key> {
        let mut out = Vec::new();
        for (d, r) in &self.readers {
            if Dep(*d).as_cell().is_some_and(|k| k.sheet() == n) {
                r.each(&mut |k| out.push(k));
            }
        }
        out.extend(self.sheet_ranges.get(&n).into_iter().flatten().filter_map(|&r| self.ranges[r as usize].as_ref()).map(|r| r.owner));
        out
    }

    /// A sheet came back under an ID formulas still name: its rows and columns may have other
    /// numbers now than those the formulas were noted as reading.
    fn renumber(&mut self, n: SheetN, was: &[Ids; 2]) {
        let s = self.book.sheet(&self.doc, n).clone();
        let same = |now: &Ids, was: &Ids| now.len() >= was.len() && (0..was.len() as u32).all(|i| now.id(i) == was.id(i));
        if same(&s.rows.ids, &was[0]) && same(&s.cols.ids, &was[1]) {
            return;
        }
        drop(s);
        self.compiled.clear(); // they have columns by number
        let mut line = |axis: AxisKind, i: u32| self.book.line(&mut self.doc, n, axis, was[(axis == AxisKind::Col) as usize].id(i));
        for r in self.ranges.iter_mut().flatten().filter(|r| r.sheet == n) {
            for (i, at) in r.at.iter_mut().enumerate() {
                *at = at.map(|x| line(if i.is_multiple_of(2) { AxisKind::Row } else { AxisKind::Col }, x));
            }
        }
        let cells: Vec<Key> = self.readers.keys().filter_map(|&d| Dep(d).as_cell()).filter(|k| k.sheet() == n).collect();
        let next: HashMap<u64, u64> = cells.into_iter().map(|k| (k.0, Key::new(n, line(AxisKind::Row, k.row()), line(AxisKind::Col, k.col())).0)).collect();
        let moved: Vec<(u64, Readers)> = next.iter().map(|(a, b)| (*b, self.readers.remove(a).expect("readers"))).collect();
        self.readers.extend(moved);
        let reads = self.kept.iter_mut().flat_map(|k| k.metas.values_mut()).flat_map(|c| c.0.iter_mut().flatten()).flat_map(|b| b.iter_mut());
        let renumber = |d: &mut Dep| d.0 = next.get(&d.0).copied().unwrap_or(d.0);
        for m in reads {
            match &mut m.reads {
                Reads::None => {}
                Reads::One(d) => renumber(d),
                Reads::Many(v) => v.iter_mut().for_each(renumber),
            }
        }
        self.index_ranges_again(n);
    }

    /// A sheet was removed: formulas elsewhere that read it are told (they read #REF! now), and
    /// what's kept of it goes.
    fn sheet_gone(&mut self, n: SheetN, s: &Arc<Sheet>) {
        for (row, col, _) in s.cells.iter() {
            let k = Key::new(n, row, col);
            self.note_changed(k);
            if self.meta(k).is_some() {
                self.commit(k, &[], Vec::new());
            }
        }
        self.anchors.retain(|k| k.sheet() != n);
        for set in [&mut self.positional, &mut self.sheet_readers, &mut self.text_readers] {
            set.retain(|k| k.sheet() != n);
        }
        self.spills.retain(|k, _| k.sheet() != n);
        self.spilled.retain(|k, _| k.sheet() != n);
        self.spill_room.retain(|k, _| k.sheet() != n);
        self.pending.retain(|k| k.sheet() != n);
        let readers = self.readers_of_sheet(n);
        self.pending.extend(readers);
        self.dirty_rows.retain(|d| d.0 != n);
        // Its entities go now, while there's a list of them.
        let rows: Vec<u32> = (0..self.ents[n as usize].len() as u32).filter(|&r| self.ent(n, r).is_some()).collect();
        let mut told = Vec::new();
        for r in rows {
            if let Some(old) = self.set_ent(n, r, None) {
                self.readers_of_entity(&old, (n, r), &mut told);
            }
        }
        self.pending.append(&mut told);
        self.kept[n as usize] = Kept::default();
        self.ents[n as usize] = Vec::new();
        self.system_cols.remove(&n);
        self.book.going(n, s);
        self.book.sheets_changed(&self.doc);
    }

    /// Sheets or packs came, went, or were renamed or put in another order: SHEET and SHEETS read again.
    fn sheets_changed(&mut self) {
        self.book.sheets_changed(&self.doc);
        self.pending.extend(self.sheet_readers.iter().chain(&self.text_readers));
    }
    fn every_formula(&self) -> impl Iterator<Item = Key> {
        self.doc.sheets.iter().flat_map(|(id, s)| {
            let n = self.book.find(id).expect("a sheet");
            s.cells.iter().filter(|x| matches!(x.2, Slot::Formula(..))).map(move |(r, c, _)| Key::new(n, r, c))
        })
    }
    fn recalc_all(&mut self) {
        self.ents_dirty = true;
        let all: Vec<Key> = self.every_formula().collect();
        self.pending.extend(all);
    }

    // -------------------------------------------------------- the schema and layouts

    /// The schema changed: cells are read under the new one (§5.9). What reads a type that reads
    /// differently now recalculates, not every formula, and of its entities' readers only those
    /// naming a field that changed.
    fn schema_changed(&mut self, before: &Schema) {
        self.number_types();
        let schema = self.doc.schema.clone();
        let (was, now) = (before.resolved(), schema.resolved());
        let is_entity = |r: &Resolved, t: &str| r.types.get(t).is_some_and(|t| !t.singleton);
        let names: HashSet<&Str> = was.types.keys().chain(now.types.keys()).collect();
        let mut changed: Vec<(Str, FieldsChanged)> = Vec::new();
        for t in names {
            let (a, b) = (was.types.get(t), now.types.get(t));
            let c = match (a, b) {
                (Some(a), Some(b)) if a.singleton == b.singleton => {
                    let mut c = FieldsChanged { fields: Some(HashSet::new()), time: false };
                    for f in a.fields.iter().chain(&b.fields) {
                        let kind = |t: &crate::resolve::Type| t.named(&f.name).map(|f| field_kind(&f.ty));
                        let (x, y) = (kind(a), kind(b));
                        if x != y {
                            c.fields.as_mut().unwrap().insert(f.name.clone());
                            c.time = true; // text never reads as a time, and any other kind may
                        }
                    }
                    if c.fields.as_ref().unwrap().is_empty() {
                        continue;
                    }
                    c
                }
                _ => FieldsChanged { fields: None, time: true },
            };
            changed.push((t.clone(), c));
        }
        if changed.iter().any(|(t, _)| is_entity(was, t) != is_entity(now, t)) {
            self.ents_dirty = true;
            // Whether column B is an ID (with the ID rules) depends on column A being a type.
            for n in self.data_sheets() {
                if let Some(b) = first_cols(self.book.sheet(&self.doc, n))[1] {
                    self.push_column(n, b);
                }
            }
        }
        for n in self.data_sheets() {
            self.sync_columns(n);
        }
        for (t, c) in changed {
            let t = self.types.number(&t);
            let fields = c.fields.map(|f| self.maybe_read(f));
            if c.time || fields.as_ref().is_none_or(|f| !f.is_empty()) {
                for (sheet, rows) in self.rows_of_type(t).iter() {
                    for &r in rows {
                        self.wake_entity(self.ent(*sheet, r).unwrap().lower, fields.as_ref());
                        if c.time {
                            self.push_times(*sheet, r, None);
                        }
                    }
                }
            }
            self.wake(Dep::listed(t));
        }
    }
    fn data_sheets(&self) -> Vec<SheetN> {
        self.doc.sheets.iter().filter(|(_, s)| s.kind == Kind::Data).map(|(id, _)| self.book.find(id).expect("a sheet")).collect()
    }

    /// Of these fields, the ones some formula may read. A field no formula names has no readers
    /// to wake, as one just added mostly hasn't.
    fn maybe_read(&mut self, fields: HashSet<Str>) -> HashSet<Str> {
        if fields.is_empty() {
            return fields;
        }
        let names = self.names_read.get_or_insert_with(|| {
            let mut names = HashSet::new();
            let mut last = 0;
            for s in self.doc.sheets.values() {
                for (_, _, x) in s.cells.iter() {
                    if let Slot::Formula(t, _) = x
                        && t.as_ptr() as usize != last
                    {
                        last = t.as_ptr() as usize;
                        note_fields(t, &mut names);
                    }
                }
            }
            names
        });
        fields.into_iter().filter(|f| names.contains(f)).collect()
    }

    /// Which columns hold a type's fields on a sheet, as the schema and the sheet's layout say.
    fn columns_for(&self, n: SheetN, ty: u32) -> Option<Columns> {
        let name = self.types.name(ty);
        let schema = self.schema();
        let t = schema.types.get(name).filter(|t| !t.singleton)?;
        let s = self.book.sheet(&self.doc, n);
        if s.kind != Kind::Data {
            return None;
        }
        // Every field is known to formulas; one without a single column of its own reads as blank.
        let number = |f: &str| self.fields.find(f).expect("a field's number");
        let mut held: HashMap<u32, u32> = HashMap::new();
        for c in sheet_layout(schema, s, name) {
            if c.path.is_empty() && c.index.is_none()
                && let (Some(f), Some(col)) = (t.field(&c.field), s.cols.ids.find(&c.col))
            {
                held.insert(number(&f.name), col);
            }
        }
        let mut out = Columns { of: HashMap::new(), at: HashMap::new() };
        for f in &t.fields {
            let i = number(&f.name);
            let col = held.get(&i).copied();
            out.of.insert(i, col);
            if let Some(c) = col {
                out.at.entry(c).or_insert_with(|| (Vec::new(), field_kind(&f.ty))).0.push(i);
            }
        }
        Some(out)
    }

    /// A sheet's layouts may be different: formulas reading a field that moved, or literals that
    /// read differently in the columns left or taken (a date column moved), are told.
    fn sync_columns(&mut self, n: SheetN) {
        let types: Vec<u32> = self.counts.keys().filter(|(s, _)| *s == n).map(|(_, t)| *t).collect();
        for ty in types {
            let Some(next) = self.columns_for(n, ty) else {
                self.columns.remove(&(n, ty));
                continue;
            };
            let Some(old) = self.columns.insert((n, ty), next) else { continue };
            let new = &self.columns[&(n, ty)];
            if old == *new {
                continue;
            }
            let mut fields: HashSet<Str> = HashSet::new();
            let mut moved: HashSet<u32> = HashSet::new();
            for f in old.of.keys().chain(new.of.keys()) {
                let (a, b) = (old.of.get(f), new.of.get(f));
                if a != b {
                    fields.insert(self.fields.name(*f).clone());
                    moved.extend([a, b].into_iter().filter_map(|x| x.copied().flatten()));
                }
            }
            let wake = self.maybe_read(fields);
            let s = self.book.sheet(&self.doc, n).clone();
            if !wake.is_empty() {
                for r in s.rows.iter_live() {
                    if let Some(lower) = self.ent(n, r).filter(|e| e.ty == ty).map(|e| e.lower) {
                        self.wake_entity(lower, Some(&wake));
                    }
                }
            }
            for &c in &moved {
                for (r, x) in s.cells.in_col(c) {
                    if matches!(x, Slot::Text(t) if may_be_time(t)) && s.rows.live(r) && self.ent(n, r).is_some_and(|e| e.ty == ty) {
                        self.pending.push(Key::new(n, r, c));
                    }
                }
            }
            self.wake(Dep::listed(ty));
        }
    }

    // -------------------------------------------------------- waking readers

    fn wake(&mut self, d: Dep) {
        if let Some(r) = self.readers.get(&d.0) {
            r.each(&mut |k| self.pending.push(k));
        }
    }
    /// The formulas reading an entity that name one of these fields (None: any).
    fn wake_entity(&mut self, lower: u32, fields: Option<&HashSet<Str>>) {
        if fields.is_some_and(|f| f.is_empty()) {
            return;
        }
        let mut readers = Vec::new();
        if let Some(r) = self.readers.get(&Dep::entity(lower).0) {
            r.each(&mut |k| readers.push(k));
        }
        for k in readers {
            if fields.is_none_or(|fs| self.formula(k).is_some_and(|f| f.0.fields.iter().any(|x| fs.contains(x)))) {
                self.pending.push(k);
            }
        }
    }
    /// The literals in a row that may read as a date or duration: they change with the row's type.
    fn push_times(&mut self, n: SheetN, row: u32, into: Option<&mut Vec<Key>>) {
        let Some(s) = self.book.get(&self.doc, n) else { return };
        let times = s.cells.in_row(row).filter(|(_, x)| matches!(x, Slot::Text(t) if may_be_time(t))).map(|(c, _)| Key::new(n, row, c));
        into.unwrap_or(&mut self.pending).extend(times);
    }

    /// A cell's readers, one by one.
    fn each_reader(&self, k: Key, f: &mut impl FnMut(Key)) {
        if let Some(r) = self.readers.get(&Dep::cell(k).0) {
            r.each(f);
        }
        let Some(kept) = self.kept.get(k.sheet() as usize) else { return };
        for (&c, col) in &kept.metas {
            if col.get(k.row()).is_some_and(|m| m.reads.list().contains(&Dep::cell(k))) {
                f(Key::new(k.sheet(), k.row(), c));
            }
        }
    }

    // -------------------------------------------------------- what formulas read

    /// A formula ready to work out, and its rows.
    pub fn formula(&mut self, k: Key) -> Option<(Arc<Formula>, Rows)> {
        let s = self.book.get(&self.doc, k.sheet())?.clone();
        let Some(Slot::Formula(t, others)) = s.cells.get(k.row(), k.col()) else { return None };
        let at = t.as_ptr() as usize;
        let f = match self.compiled.get(&at) {
            Some((_, f)) => f.clone(),
            None => {
                let f = Arc::new(compile(t, &mut (&mut self.doc, &mut self.book)));
                if self.compiled.len() > 100_000 {
                    self.compiled.clear();
                }
                self.compiled.insert(at, (t.clone(), f.clone()));
                f
            }
        };
        let rows = rows_of(&f, others, k.row(), &mut (&mut self.doc, &mut self.book));
        Some((f, rows))
    }

    /// Note what a formula reads now.
    fn commit(&mut self, k: Key, deps: &[Dep], ranges: Vec<RangeDep>) {
        let m = self.meta(k).expect("a formula");
        let had = m.reads.list();
        let same_ranges = || match self.ranges_of.get(&k) {
            None => ranges.is_empty(),
            Some(rs) => rs.len() == ranges.len() && rs.iter().zip(&ranges).all(|(&i, r)| self.ranges[i as usize].as_ref() == Some(r)),
        };
        let same_deps = had.len() == deps.len() && (had == deps || { if had.len() < 16 { had.iter().all(|d| deps.contains(d)) } else { had.iter().collect::<HashSet<_>>() == deps.iter().collect::<HashSet<_>>() } });
        if !same_ranges() {
            for i in self.ranges_of.remove(&k).unwrap_or_default() {
                let r = self.ranges[i as usize].take().expect("a range");
                self.sheet_ranges.get_mut(&r.sheet).map(|s| s.remove(&i));
                self.unindex_range(i, &r);
                self.free_ranges.push(i);
            }
            let mut list = Vec::with_capacity(ranges.len());
            for r in ranges {
                let i = self.free_ranges.pop().unwrap_or_else(|| {
                    self.ranges.push(None);
                    self.ranges.len() as u32 - 1
                });
                self.sheet_ranges.entry(r.sheet).or_default().insert(i);
                self.index_range(i, &r);
                self.ranges[i as usize] = Some(r);
                list.push(i);
            }
            if !list.is_empty() {
                self.ranges_of.insert(k, list);
            }
        }
        if same_deps {
            return; // the common case: nothing to re-index
        }
        let had = std::mem::replace(&mut self.meta_mut(k).unwrap().reads, Reads::from(deps));
        // One on the formula's own row isn't listed: each_reader looks along it.
        let listed = |d: &&Dep| d.as_cell().is_none_or(|c| c.sheet() != k.sheet() || c.row() != k.row());
        for d in had.list().iter().filter(listed) {
            if let std::collections::hash_map::Entry::Occupied(mut e) = self.readers.entry(d.0)
                && !e.get_mut().drop(k)
            {
                e.remove();
            }
        }
        for d in deps.iter().filter(listed) {
            self.fields_read |= d.0 >= FIELD;
            self.readers.entry(d.0).and_modify(|r| r.add(k)).or_insert(Readers::One(k));
        }
    }

    /// The columns a range covers: each is told of by the cells in it.
    fn range_buckets(&self, r: &RangeDep) -> Vec<u32> {
        let (Some(a), Some(b)) = (r.at[1], r.at[3]) else { return vec![EVERY_COL] };
        if !self.book.has(r.sheet) {
            return Vec::new();
        }
        let cols = self.book.cols(&self.doc, r.sheet);
        cols.span(a, b).map_or(Vec::new(), |(from, to)| cols.live()[from - 1..to].to_vec())
    }
    fn index_range(&mut self, i: u32, r: &RangeDep) {
        for c in self.range_buckets(r) {
            self.range_cols.entry((r.sheet, c)).or_default().insert(i);
        }
    }
    fn unindex_range(&mut self, i: u32, r: &RangeDep) {
        for c in self.range_buckets(r) {
            if let Some(s) = self.range_cols.get_mut(&(r.sheet, c)) {
                s.remove(&i);
            }
        }
    }
    /// A sheet's columns changed, and so which of them each range covers.
    fn index_ranges_again(&mut self, n: SheetN) {
        self.range_cols.retain(|(s, _), _| *s != n);
        for i in self.sheet_ranges.get(&n).into_iter().flatten().copied().collect::<Vec<_>>() {
            let r = self.ranges[i as usize].clone().expect("a range");
            self.index_range(i, &r);
        }
    }
    fn range_covers_row(&self, r: &RangeDep, row: u32) -> bool {
        let (Some(a), Some(b)) = (r.at[0], r.at[2]) else { return true };
        let rows = self.book.rows(&self.doc, r.sheet);
        let Some(p) = rows.pos(row) else { return true }; // a deleted row: to be safe
        rows.span(a, b).is_some_and(|(from, to)| p >= from && p <= to)
    }

    // -------------------------------------------------------- recalculation

    /// Work out everything that isn't.
    pub fn flush(&mut self) {
        if self.pending.is_empty() && !self.ents_dirty && self.dirty_rows.is_empty() {
            return; // reads call this often
        }
        // After restore_values, the restored formulas are as they were in the same document, and
        // so is the entity index about to be built: only those not restored are worked out.
        let trusted = std::mem::take(&mut self.restoring);
        let mut seeds = std::mem::take(&mut self.pending);
        if trusted {
            seeds.retain(|&k| matches!(self.state(k), State::Stale { .. }));
        }
        let mut affected = Vec::new();
        if self.ents_dirty {
            self.rebuild_entities(&mut affected);
        } else if !self.dirty_rows.is_empty() {
            let rows: Vec<Place> = std::mem::take(&mut self.dirty_rows).into_iter().collect();
            self.update_entities(&rows, &mut affected);
        }
        if !trusted {
            seeds.append(&mut affected);
        }
        if seeds.is_empty() {
            return;
        }
        let order = self.mark_stale(seeds, None).0;
        self.recalc(order);
    }

    /// Breadth-first from the changed cells: every formula downstream becomes stale. Gives those,
    /// and whether it reached `watch` (a formula being worked out, which stays as it is).
    fn mark_stale(&mut self, seeds: Vec<Key>, watch: Option<Key>) -> (Vec<Key>, bool) {
        let mut order = Vec::new();
        let mut reached = false;
        let mut seen: Keys = Keys::with_capacity_and_hasher(seeds.len(), Default::default());
        let mut queue = seeds;
        queue.retain(|k| seen.insert(*k));
        let mut i = 0;
        let mut next: Vec<Key> = Vec::new();
        while i < queue.len() {
            let k = queue[i];
            i += 1;
            if Some(k) == watch {
                reached = true;
            } else if let Some(m) = self.meta_mut(k) {
                m.stale = true;
                order.push(k);
            }
            self.readers_of(k, &seen, &mut next);
            queue.extend(next.drain(..).filter(|r| seen.insert(*r)));
        }
        (order, reached)
    }

    /// Every formula reading a cell: by itself, as a field of a type they read whole, or in a range
    /// (then but for those seen).
    fn readers_of(&self, k: Key, seen: &Keys, out: &mut Vec<Key>) {
        self.each_reader(k, &mut |r| out.push(r));
        // A field of an entity: formulas reading the whole column (ENTITIES(type, field)).
        if self.fields_read && let Some(e) = self.ent(k.sheet(), k.row()) {
            for f in self.columns.get(&(k.sheet(), e.ty)).and_then(|c| c.at.get(&k.col())).into_iter().flat_map(|c| &c.0) {
                if let Some(r) = self.readers.get(&Dep::field(e.ty, *f).0) {
                    r.each(&mut |r| {
                        if self.reaches(r.sheet(), k.sheet()) {
                            out.push(r);
                        }
                    });
                }
            }
        }
        if !self.range_cols.is_empty() {
            for c in [k.col(), EVERY_COL] {
                for &i in self.range_cols.get(&(k.sheet(), c)).into_iter().flatten() {
                    let r = self.ranges[i as usize].as_ref().expect("a range");
                    if !seen.contains(&r.owner) && self.range_covers_row(r, k.row()) {
                        out.push(r.owner);
                    }
                }
            }
        }
    }

    /// Whether formulas on a sheet can read another, by their packs. A column read over every
    /// sheet isn't fed by one out of reach: taken as fed, a spill read there would be on a cycle
    /// that isn't one.
    fn reaches(&self, from: SheetN, to: SheetN) -> bool {
        let pack = |n| self.book.get(&self.doc, n).map(|s| s.pack.clone());
        from == to || pack(from).zip(pack(to)).is_none_or(|(a, b)| can_reach(&self.doc, &a, &b))
    }

    fn recalc(&mut self, mut stack: Vec<Key>) {
        stack.reverse();
        let ranges = Ranges::default();
        let mut evaluations = 0;
        // Formulas made stale again by an ID change wait until the current work is done, so a
        // batch of ID changes recomputes each reader once.
        let mut deferred: Vec<Key> = Vec::new();
        // Cycles, found as in Tarjan's algorithm: each waiting formula gets an index in the order
        // it started waiting, and a low mark, the lowest index it reaches through formulas that
        // still wait. One that can't finish only because of those waits, and reaches nothing
        // older than itself, closes a loop: it and everything that started waiting after it are
        // on cycles through it. All of them are #CYCLE!, whichever happened to be first.
        let mut index: HashMap<Key, (u32, u32), Mixed> = HashMap::default();
        let mut waits: Vec<Key> = Vec::new();
        let mut next_index = 0;
        loop {
            let Some(&k) = stack.last() else {
                deferred.extend(self.close_loop(None, &mut waits, &mut index, &ranges)); // none should be left; any that are can't finish
                if deferred.is_empty() {
                    break;
                }
                stack = std::mem::take(&mut deferred);
                stack.reverse();
                continue;
            };
            if !self.meta(k).is_some_and(|m| m.stale) {
                stack.pop();
                continue;
            }
            let Some((f, rows)) = self.formula(k) else {
                stack.pop();
                continue;
            };
            evaluations += 1;
            self.note_changed(k);
            let (value, collect, positional) = {
                let ev = Ev::new(self, &ranges, Some(k), rows, None);
                let v = ev.eval(&f.expr);
                let v = match v {
                    Value::Array(a) => Ok(a),
                    Value::Entity(..) => Err(Code::Value.into()),
                    v => Err(v.scalar()),
                };
                (v, std::mem::take(&mut *ev.collect.borrow_mut()), ev.positional.clone())
            };
            // What a range gives where one value goes may be asked for now, so where the formula is counts after.
            let Collect { deps, unmet, ranges: mut read, uses_index, missing, waiting, reads_sheets, reads_text, .. } = collect;
            let mut deps = deps.list().to_vec();
            for u in unmet {
                let d = self.meet(u);
                if !deps.contains(&d) {
                    deps.push(d);
                }
            }
            if reads_text {
                self.text_readers.insert(k);
            }
            if reads_sheets {
                self.sheet_readers.insert(k);
            }
            let mut back = Vec::new();
            if missing.is_empty() && waiting.is_empty() {
                let mut v = match value {
                    Ok(a) if !self.no_spills && self.may_spill(k, &mut deps) => {
                        let (v, changed) = self.spill_from(k, &a.rows, &mut deps, &read);
                        back = changed;
                        v
                    }
                    other => {
                        let v = match other {
                            Ok(a) => a.scalar(),
                            Err(v) => v,
                        };
                        if self.anchors.shift_remove(&k) {
                            back = self.unspill(k);
                        }
                        self.spill_room.remove(&k);
                        self.column_rules(k, v, uses_index)
                    }
                };
                if positional.get() {
                    self.positional.insert(k);
                }
                let again = if back.is_empty() { Vec::new() } else { read.clone() };
                self.commit(k, &deps, std::mem::take(&mut read));
                // Cells it spilled into, or out of: their readers read again once this round is
                // done. If that comes back round to this formula (by what it reads now), its
                // spill feeds its own inputs: a cycle. (Only for a spill that landed: one in the
                // way reads what blocks it, on purpose.)
                if !back.is_empty() {
                    let (stale, reached) = self.mark_stale_but(back, k);
                    deferred.extend(stale);
                    if reached && self.spills.contains_key(&k) {
                        v = error(Code::Cycle, "Its result feeds back into what it reads").into();
                        let back = self.unspill(k);
                        // Something put there would be in its way, not on a cycle.
                        deps.extend(back.iter().map(|b| Dep::cell(*b)));
                        deferred.extend(self.mark_stale_but(back, k).0);
                        self.commit(k, &deps, again);
                    }
                }
                self.store(k, &v);
                ranges.clear(k.sheet()); // a value on this sheet changed
                let m = self.meta_mut(k).expect("a formula");
                (m.stale, m.waiting, m.uses_index) = (false, false, uses_index);
                stack.pop();
                if index.remove(&k).is_some() {
                    let i = waits.iter().rposition(|w| *w == k).expect("a wait");
                    waits.remove(i);
                }
                if self.is_id_column(k) {
                    // The ID is known only now: update this row of the index, and its readers read again.
                    let mut affected = Vec::new();
                    self.update_entities(&[(k.sheet(), k.row())], &mut affected);
                    if !affected.is_empty() {
                        deferred.extend(self.mark_stale(affected, None).0);
                    }
                }
            } else {
                if positional.get() {
                    self.positional.insert(k);
                }
                self.commit(k, &deps, read); // keep what we learned, so later edits still reach us
                self.meta_mut(k).expect("a formula").waiting = true;
                let (i, mut low) = *index.entry(k).or_insert_with(|| {
                    waits.push(k);
                    next_index += 1;
                    (next_index, next_index)
                });
                for w in waiting {
                    low = low.min(index.get(&w).map_or(low, |x| x.1));
                }
                index.insert(k, (i, low));
                if !missing.is_empty() {
                    stack.extend(missing.into_iter().rev());
                } else {
                    // Only waits are left: we are done here for now, and maybe a loop is too.
                    stack.pop();
                    if low == i {
                        deferred.extend(self.close_loop(Some(k), &mut waits, &mut index, &ranges));
                    }
                }
            }
        }
        self.respills.clear();
        self.evaluations = evaluations;
    }
    /// The readers of cells a formula spilled into or out of, while it's being worked out.
    fn mark_stale_but(&mut self, cells: Vec<Key>, k: Key) -> (Vec<Key>, bool) {
        self.mark_stale(cells, Some(k))
    }

    fn close_loop(&mut self, root: Option<Key>, waits: &mut Vec<Key>, index: &mut HashMap<Key, (u32, u32), Mixed>, ranges: &Ranges) -> Vec<Key> {
        let (mut ids, mut affected) = (Vec::new(), Vec::new());
        while let Some(m) = waits.pop() {
            index.remove(&m);
            if self.meta(m).is_some_and(|x| x.waiting) {
                self.store(m, &error(Code::Cycle, "Circular reference").into());
                let x = self.meta_mut(m).unwrap();
                (x.stale, x.waiting, x.uses_index) = (false, false, false);
                ranges.clear(m.sheet());
                if self.is_id_column(m) {
                    ids.push((m.sheet(), m.row()));
                }
                if self.anchors.shift_remove(&m) {
                    affected.extend(self.unspill(m)); // what it had spilled goes
                }
                self.spill_room.remove(&m);
            }
            if Some(m) == root {
                break;
            }
        }
        // An ID on a cycle is none: its row isn't an entity now.
        self.update_entities(&ids, &mut affected);
        if affected.is_empty() { affected } else { self.mark_stale(affected, None).0 }
    }

    fn meet(&mut self, u: Unmet) -> Dep {
        match u {
            Unmet::Entity(id) => Dep::entity(self.ids.number(&id)),
            Unmet::Type(t) => Dep::listed(self.type_number(&t)),
            Unmet::Field(t, f) => Dep::field(self.type_number(&t), self.fields.number(&f)),
        }
    }
    fn type_number(&mut self, t: &str) -> u32 {
        let n = self.types.number(t);
        self.type_rows.resize_with(self.types.names.len(), OnceLock::new);
        n
    }

    fn is_id_column(&self, k: Key) -> bool {
        let s = self.book.sheet(&self.doc, k.sheet());
        s.kind == Kind::Data && first_cols(s)[1] == Some(k.col())
    }

    /// Column rules for formulas: column A (the type) is never a formula; an entity's ID (column
    /// B) may be, but must not depend on the entity index. That rules out every cycle through the
    /// index (an ID that changes which entities exist, which changes the ID).
    fn column_rules(&self, k: Key, v: Scalar, uses_index: bool) -> Scalar {
        let s = self.book.sheet(&self.doc, k.sheet());
        if s.kind != Kind::Data {
            return v;
        }
        let sys = first_cols(s);
        if sys[0] == Some(k.col()) {
            return error(Code::Value, "Column A holds the row type and can't be a formula").into();
        }
        if sys[1] == Some(k.col()) && uses_index {
            let a = self.value(Key::new(k.sheet(), k.row(), sys[0].unwrap()));
            if matches!(&a, Text(t) if self.entity_type(t).is_some()) {
                return error(Code::Cycle, "An ID can't depend on ENTITY() or ENTITIES(), directly or through other cells").into();
            }
        }
        v
    }

    // -------------------------------------------------------- spills

    /// Whether a cell's formula may spill: anywhere on a scratch sheet; on a data sheet, outside
    /// columns A and B, in a row that holds no entity or singleton field (column A empty, or a
    /// #comment). An entity's field holds one value, so there an array shows its top-left one.
    fn may_spill(&self, k: Key, deps: &mut Vec<Dep>) -> bool {
        let s = self.book.sheet(&self.doc, k.sheet());
        if s.kind != Kind::Data {
            return true;
        }
        if self.book.cols(&self.doc, k.sheet()).pos(k.col()).unwrap_or(0) < 3 {
            return false;
        }
        !self.row_holds(k.sheet(), k.row(), deps)
    }
    /// A data sheet's row holds data: column A has a name. Read, so a change there runs the formula again.
    fn row_holds(&self, n: SheetN, row: u32, deps: &mut Vec<Dep>) -> bool {
        let Some(a) = self.book.cols(&self.doc, n).live().first() else { return false };
        let a = Key::new(n, row, *a);
        if !deps.contains(&Dep::cell(a)) {
            deps.push(Dep::cell(a));
        }
        if matches!(self.entry(self.book.sheet(&self.doc, n), a), Entry::Formula | Entry::Invalid) {
            return true; // always an error there, perhaps not worked out yet
        }
        match self.value(a) {
            Blank => false,
            Text(t) => !(t.is_empty() || t.starts_with('#')),
            _ => true,
        }
    }

    /// Spill a formula's array into the cells below and to its right, as Excel 365 and Sheets do:
    /// its own cell shows the top-left value. On a data sheet, columns A and B and rows that hold
    /// data are in the way too. Cells in the way (with content, or another formula's spill) make
    /// it #SPILL!, and it reads them, so it tries again once they're cleared. So does one too big
    /// for the sheet's rows or columns (`spill_needs`). Gives its cell's value and the cells
    /// spilled into, or out of: their readers must read again.
    fn spill_from(&mut self, k: Key, arr: &Arc<Table>, deps: &mut Vec<Dep>, ranges: &[RangeDep]) -> (Scalar, Vec<Key>) {
        self.anchors.insert(k);
        self.spill_room.remove(&k);
        let n = k.sheet();
        let s = self.book.sheet(&self.doc, n).clone();
        let (rows, cols) = (self.book.rows(&self.doc, n), self.book.cols(&self.doc, n));
        let (Some(r0), Some(c0)) = (rows.pos(k.row()), cols.pos(k.col())) else {
            return (arr.get(0, 0).cloned().unwrap_or(Blank), self.unspill(k)); // deleted
        };
        let (h, w) = (arr.h, arr.w);
        let no = |code: Code, m: String| Err::<(), _>((code, m));
        let more_rows = (r0 + h).saturating_sub(1 + rows.len());
        let more_cols = (c0 + w).saturating_sub(1 + cols.len());
        let mut room = None;
        let mut fits = || {
            if h == 0 || w == 0 {
                return no(Code::Spill, "The result is empty".into());
            }
            if h * w > SPILL_LIMIT {
                return no(Code::Spill, format!("The result is {h} by {w}, too big to spill"));
            }
            if more_rows > 0 || more_cols > 0 {
                room = Some((more_rows, more_cols));
                let need = |n: usize, what: &str| (n > 0).then(|| format!("{n} more {what}{}", if n > 1 { "s" } else { "" }));
                let need: Vec<String> = [need(more_rows, "row"), need(more_cols, "column")].into_iter().flatten().collect();
                return no(Code::Spill, format!("It needs {} to spill into", need.join(" and ")));
            }
            // Its result can't land on what it reads, directly or (spilling again and again) through other formulas.
            // (Before what's in the way: this doesn't change as that does.)
            let on_itself = || no(Code::Cycle, "Its result would land on cells it reads".into());
            for c in deps.iter().filter_map(|d| d.as_cell()).filter(|c| c.sheet() == n && *c != k) {
                if let (Some(r), Some(c)) = (rows.pos(c.row()), cols.pos(c.col()))
                    && (r0..r0 + h).contains(&r)
                    && (c0..c0 + w).contains(&c)
                {
                    return on_itself();
                }
            }
            for r in ranges.iter().filter(|r| r.sheet == n) {
                let span = |p: &super::book::Positions, a: Option<u32>, b: Option<u32>| if let (Some(a), Some(b)) = (a, b) { p.span(a, b) } else { Some((1, usize::MAX)) };
                if let (Some(rs), Some(cs)) = (span(rows, r.at[0], r.at[2]), span(cols, r.at[1], r.at[3]))
                    && rs.0 < r0 + h
                    && rs.1 >= r0
                    && cs.0 < c0 + w
                    && cs.1 >= c0
                    && !(rs == (r0, r0) && cs == (c0, c0))
                {
                    return on_itself();
                }
            }
            let mut blocker = None;
            if s.kind == Kind::Data {
                if c0 < 3 {
                    return no(Code::Spill, "Columns A and B hold types and IDs".into());
                }
                if let Some(i) = (1..h).find(|i| self.row_holds(n, rows.live()[r0 + i - 1], deps)) {
                    blocker = Some(format!("Row {}, which holds data,", r0 + i));
                }
            }
            // (Only the first is read: while it's there, what others come or go makes no difference.)
            'all: for i in (0..h).take_while(|_| blocker.is_none()) {
                for j in (0..w).filter(|j| i + j > 0) {
                    let t = Key::new(n, rows.live()[r0 + i - 1], cols.live()[c0 + j - 1]);
                    let free = match self.entry(&s, t) {
                        Entry::None => true,
                        Entry::Spilled(a) => a == k,
                        _ => false,
                    };
                    if !free {
                        if !deps.contains(&Dep::cell(t)) {
                            deps.push(Dep::cell(t)); // cleared, it lets us spill
                        }
                        blocker = Some(format!("{}{}", number_to_col(c0 + j), r0 + i));
                        break 'all;
                    }
                }
            }
            if let Some(b) = blocker {
                return no(Code::Spill, format!("{b} is in the way of its result"));
            }
            Ok(())
        };
        let mut fits = fits();
        if let Some(r) = room {
            self.spill_room.insert(k, r);
        }
        if fits.is_ok() {
            let times = self.respills.entry(k).or_default();
            *times += 1;
            if *times > 4 {
                fits = Err((Code::Cycle, "Its result feeds back into it".into()));
            }
        }
        if let Err((code, m)) = fits {
            return (error(code, m).into(), self.unspill(k));
        }
        let cells: Vec<Key> = {
            let (rows, cols) = (self.book.rows(&self.doc, n).live(), self.book.cols(&self.doc, n).live());
            (0..h * w).map(|i| Key::new(n, rows[r0 + i / w - 1], cols[c0 + i % w - 1])).collect()
        };
        let mut changed = Vec::new();
        for (&t, v) in cells.iter().zip(&arr.cells).skip(1) {
            if self.spilled.insert(t, k).is_some() && self.stored(t).same(v) {
                continue;
            }
            self.store(t, v);
            changed.push(t);
            self.note_changed(t);
        }
        let old = self.spills.remove(&k).map(|s| s.cells).unwrap_or_default();
        if !old.is_empty() {
            let next: Keys = cells.iter().copied().collect();
            for t in old.into_iter().filter(|t| !next.contains(t)) {
                self.take_back(t, k);
                changed.push(t);
            }
        }
        self.spills.insert(k, Spill { cells: cells[1..].to_vec(), array: arr.clone() });
        (arr.cells[0].clone(), changed)
    }
    fn take_back(&mut self, t: Key, from: Key) {
        if self.spilled.get(&t) == Some(&from) {
            self.spilled.remove(&t);
            self.unstore(t);
            self.note_changed(t);
        }
    }
    /// A formula's spill taken back (it no longer makes an array, or can't spill it). The cells that were in it.
    fn unspill(&mut self, k: Key) -> Vec<Key> {
        let cells = self.spills.remove(&k).map(|s| s.cells).unwrap_or_default();
        cells.iter().for_each(|&t| self.take_back(t, k));
        cells
    }

    // -------------------------------------------------------- the entity index

    fn entity_type(&self, name: &str) -> Option<u32> {
        self.schema().types.get(name).filter(|t| !t.singleton)?;
        self.types.find(name)
    }
    /// The entity on a row, from columns A (type) and B (ID).
    fn read_entity(&mut self, n: SheetN, row: u32) -> Option<Ent> {
        let s = self.book.get(&self.doc, n)?;
        if s.kind != Kind::Data || !s.rows.live(row) {
            return None;
        }
        let [Some(a), Some(b)] = first_cols(s) else { return None };
        let Some(Slot::Text(t)) = s.cells.get(row, a) else { return None }; // column A must be literal
        let ty = self.entity_type(t)?;
        let k = Key::new(n, row, b);
        let id: Str = match s.cells.get(row, b) {
            Some(Slot::Text(t)) => t.into(),
            // A formula ID not worked out yet: what we had; the row is updated when it is.
            Some(Slot::Formula(..)) if matches!(self.state(k), State::Stale { .. }) => return self.ent(n, row).map(|e| Ent { ty, ..e.clone() }),
            Some(Slot::Formula(..)) | None => if let Text(t) = self.stored(k) { t } else { return None },
            _ => return None,
        };
        if id.is_empty() {
            return None;
        }
        let low = lower(&id);
        let lower = match self.ids.find(&low) {
            Some(n) => n,
            None => {
                let name = if *low == *id { id.clone() } else { low.as_ref().into() };
                self.ids.add(name)
            }
        };
        Some(Ent { id, lower, ty })
    }
    /// Put an entity on a row, or take the one there off. Gives the one that was there.
    fn set_ent(&mut self, n: SheetN, row: u32, now: Option<Ent>) -> Option<Ent> {
        let ents = &mut self.ents[n as usize];
        if ents.len() <= row as usize {
            now.as_ref()?;
            ents.resize(row as usize + 1, None);
        }
        let old = std::mem::replace(&mut ents[row as usize], now.clone());
        if let Some(o) = &old {
            let left = self.places(o.lower).iter().copied().filter(|p| *p != (n, row)).collect();
            self.places[o.lower as usize].set(left);
            let c = self.counts.get_mut(&(n, o.ty)).expect("a count");
            *c -= 1;
            if *c == 0 {
                self.counts.remove(&(n, o.ty));
                self.columns.remove(&(n, o.ty));
            }
        }
        if let Some(e) = &now {
            if self.places.len() <= e.lower as usize {
                self.places.resize(e.lower as usize + 1, Places::None);
            }
            let mut list = self.places(e.lower).to_vec();
            list.push((n, row));
            self.places[e.lower as usize].set(list);
            *self.counts.entry((n, e.ty)).or_default() += 1;
            if !self.columns.contains_key(&(n, e.ty))
                && let Some(c) = self.columns_for(n, e.ty)
            {
                self.columns.insert((n, e.ty), c);
            }
        }
        // Where only the ID changed, the type's rows stand.
        if old.as_ref().map(|e| e.ty) != now.as_ref().map(|e| e.ty) {
            for t in [&old, &now].into_iter().flatten().map(|e| e.ty) {
                self.type_rows[t as usize] = OnceLock::new();
            }
        }
        old
    }
    fn readers_into(&self, d: Dep, out: &mut Vec<Key>) {
        if let Some(r) = self.readers.get(&d.0) {
            r.each(&mut |k| out.push(k));
        }
    }

    /// Read the entity on each row again; gives the formulas affected by what changed.
    fn update_entities(&mut self, rows: &[Place], out: &mut Vec<Key>) {
        for &(n, row) in rows {
            let now = self.read_entity(n, row);
            if self.ent(n, row) == now.as_ref() {
                continue;
            }
            let old = self.set_ent(n, row, now.clone());
            // Its type decides how its literals read.
            if old.as_ref().map(|e| e.ty) != now.as_ref().map(|e| e.ty) {
                self.push_times(n, row, Some(out));
            }
            for e in [&old, &now].into_iter().flatten() {
                self.readers_of_entity(e, (n, row), out);
            }
        }
    }
    /// The formulas reading an entity that came to a row, or went.
    fn readers_of_entity(&self, e: &Ent, at: Place, out: &mut Vec<Key>) {
        self.readers_into(Dep::entity(e.lower), out);
        self.readers_into(Dep::listed(e.ty), out);
        // An ID that gains or loses a duplicate may change which row ENTITIES(type, field) reads
        // for it, and those readers don't depend on the ID itself.
        let places = self.places(e.lower);
        if places.len() > 1 || places.iter().any(|p| *p != at) {
            for t in places.iter().filter_map(|p| self.ent(p.0, p.1)).map(|e| e.ty).collect::<HashSet<_>>() {
                self.readers_into(Dep::listed(t), out);
            }
        }
    }

    /// Every row's entity read again, after changes that may touch any: the formulas affected.
    fn rebuild_entities(&mut self, out: &mut Vec<Key>) {
        self.ents_dirty = false;
        self.dirty_rows.clear();
        let before: Vec<Option<Arc<TypeRows>>> = self.type_rows.iter_mut().map(|t| t.take()).collect();
        let mut rows: Vec<Place> = Vec::new();
        let sheets: Vec<(SheetN, Arc<Sheet>)> = self.doc.sheets.iter().map(|(id, s)| (self.book.find(id).expect("a sheet"), s.clone())).collect();
        for (n, s) in sheets {
            self.room_for(n);
            self.system_cols.insert(n, first_cols(&s));
            if s.kind == Kind::Data {
                let len = self.ents[n as usize].len() as u32;
                rows.extend((0..s.rows.ids.len() as u32).filter(|&r| s.rows.live(r) || (r < len && self.ent(n, r).is_some())).map(|r| (n, r)));
            }
        }
        self.update_entities(&rows, out);
        // With a duplicate ID, which one wins depends on document order, which may have changed.
        for lower in 0..self.places.len() as u32 {
            if self.places(lower).len() > 1 {
                self.readers_into(Dep::entity(lower), out);
                for t in self.places(lower).iter().filter_map(|p| self.ent(p.0, p.1)).map(|e| e.ty).collect::<HashSet<_>>() {
                    self.readers_into(Dep::listed(t), out);
                }
            }
        }
        // And so do a type's entities.
        for (t, was) in before.into_iter().enumerate() {
            if was.is_none_or(|w| *w != *self.rows_of_type(t as u32)) {
                self.readers_into(Dep::listed(t as u32), out);
            }
        }
    }

    // -------------------------------------------------------- for callers

    /// Cells written or worked out since the last call, for grids to repaint just those; None:
    /// more than it's worth listing. A value may be unchanged.
    pub fn take_changed(&mut self) -> Option<Vec<Key>> {
        self.flush();
        self.changed.replace(Keys::default()).map(|c| c.into_iter().collect())
    }
    /// The rows and columns a formula's array needs added below and to the right of the sheet's to spill.
    pub fn spill_needs(&self, k: Key) -> Option<(usize, usize)> {
        self.spill_room.get(&k).copied()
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
            self.readers_into(Dep::entity(n), &mut out);
        }
        out
    }
    pub fn formula_text(&self, k: Key) -> Option<String> {
        bind::formula_text(&self.doc, &self.book, k.sheet(), k.row(), k.col())
    }
    /// What a cell's formula reads, and the formulas that read the cell, for the debug command line.
    pub fn graph(&self, k: Key) -> Json {
        let mut readers = Vec::new();
        self.readers_of(k, &Keys::default(), &mut readers);
        readers.sort();
        readers.dedup();
        let readers: Vec<Json> = readers.into_iter().map(|r| Json::from(self.key_text(r))).collect();
        let (mut cells, mut other) = (Vec::new(), Vec::new());
        for d in self.meta(k).map_or(&[][..], |m| m.reads.list()) {
            let n = d.0 & (u64::MAX >> 2);
            match d.0 >> 62 {
                0 => cells.push(Json::from(self.key_text(Key(d.0)))),
                1 => other.push(Json::from(format!("entity {}", self.ids.name(n as u32)))),
                2 => other.push(Json::from(format!("every {}", self.types.name(n as u32)))),
                _ => other.push(Json::from(format!("every {}'s {}", self.types.name((n >> 31) as u32), self.fields.name((n & 0x7fff_ffff) as u32)))),
            }
        }
        for r in self.ranges_of.get(&k).into_iter().flatten().filter_map(|&i| self.ranges[i as usize].as_ref()) {
            let corner = |r: &RangeDep, i: usize| r.at[i].map_or("*".to_string(), |n| self.book.line_id(&self.doc, r.sheet, if i.is_multiple_of(2) { AxisKind::Row } else { AxisKind::Col }, n).to_string());
            other.push(format!("{}|{}|{} to {}|{}", self.book.id(r.sheet), corner(r, 0), corner(r, 1), corner(r, 2), corner(r, 3)).into());
        }
        crate::obj! {"cells": cells, "other": other, "readers": readers}
    }

    /// A validation rule (§5.7), to work out for entity after entity, or globally (for None).
    pub fn rule(text: &str) -> Result<Bound, String> {
        bind::rule(&parse(text, true)?)
    }
    /// Its value, and what to do with it while what it's read from is there.
    pub fn eval_rule<T>(&self, rule: &Bound, entity: Option<RuleEntity>, f: impl FnOnce(Value) -> T) -> T {
        let ranges = Ranges::default();
        let ev = Ev::new(self, &ranges, None, Rows::default(), entity);
        f(ev.eval(rule))
    }

    // -------------------------------------------------------- saved values

    /// A sheet's formulas, worked out, with what each read: to save beside a snapshot of the same
    /// document (core's SavedValue). Left out, and so worked out again when restored: spills,
    /// ranges, and formulas that read where they are or the list of sheets (they keep more than
    /// this), and numbers JSON can't hold.
    pub fn saved_values(&self, n: SheetN) -> Vec<Json> {
        let s = self.book.sheet(&self.doc, n);
        let mut out = Vec::new();
        for (row, col, x) in s.cells.iter() {
            let k = Key::new(n, row, col);
            let Some(m) = self.meta(k).filter(|m| matches!(x, Slot::Formula(..)) && !m.stale && !m.waiting) else { continue };
            if self.ranges_of.contains_key(&k) || self.positional.contains(&k) || self.sheet_readers.contains(&k) || self.text_readers.contains(&k) || self.anchors.contains(&k) || self.spill_room.contains_key(&k) {
                continue;
            }
            let value = match self.stored(k) {
                Blank => Json::Null,
                Num(v) if !v.is_finite() => continue,
                Num(v) => v.into(),
                Bool(b) => b.into(),
                Text(t) => t.into(),
                Bad(e) => {
                    let o = crate::obj! {"e": e.code.text()};
                    if let Some(d) = e.detail { o.with("m", d.into()) } else { o }
                }
            };
            let mut cells: Vec<Json> = Vec::new();
            let mut watch: [Vec<Json>; 3] = Default::default();
            for d in m.reads.list() {
                let x = d.0 & (u64::MAX >> 2);
                match d.0 >> 62 {
                    0 => cells.push(self.key_text(Key(d.0)).into()),
                    1 => watch[0].push(self.ids.name(x as u32).into()),
                    2 => watch[1].push(self.types.name(x as u32).into()),
                    _ => watch[2].push(format!("{}\0{}", self.types.name((x >> 31) as u32), self.fields.name((x & 0x7fff_ffff) as u32)).into()),
                }
            }
            let cells = match cells.len() {
                0 => Json::Num(0.0),
                1 => cells.remove(0),
                _ => cells.into(),
            };
            let mut rec: Vec<Json> = vec![s.rows.id(row).into(), s.cols.id(col).into(), value, cells, (m.uses_index as usize).into()];
            if watch.iter().any(|w| !w.is_empty()) {
                rec.extend(watch.map(Json::from));
            }
            out.push(rec.into());
        }
        out
    }

    /// Formulas' values and what they read, as `saved_values` gave them for this same document,
    /// before the first `flush`: those formulas are taken as worked out, and the rest (left out, or
    /// not matching a formula here) worked out as usual.
    pub fn restore_values(&mut self, n: SheetN, saved: &[Json]) {
        for rec in saved {
            self.restore_one(n, rec);
        }
        self.restoring = true;
    }
    fn restore_one(&mut self, n: SheetN, rec: &Json) -> Option<()> {
        let rec = rec.arr()?;
        let s = self.book.sheet(&self.doc, n);
        let k = Key::new(n, s.rows.ids.find(rec.first()?.str()?)?, s.cols.ids.find(rec.get(1)?.str()?)?);
        if !self.meta(k).is_some_and(|m| m.stale && m.reads.list().is_empty()) {
            return None;
        }
        let value = match rec.get(2)? {
            Json::Null => Blank,
            Json::Num(v) => Num(*v),
            Json::Bool(b) => Bool(*b),
            Json::Str(t) => Text(t.clone()),
            o => Bad(FError { code: Code::of(o.text("e")?)?, detail: o.text("m").cloned() }),
        };
        let mut deps: Vec<Dep> = Vec::new();
        let one = std::slice::from_ref(rec.get(3)?);
        let cells = if let Json::Arr(a) = &one[0] { &a[..] } else { one };
        for c in cells.iter().filter_map(Json::str) {
            let mut p = c.split('|');
            let (sheet, row, col) = (self.book.number(p.next()?), p.next()?, p.next()?);
            let (row, col) = (self.book.line(&mut self.doc, sheet, AxisKind::Row, row), self.book.line(&mut self.doc, sheet, AxisKind::Col, col));
            self.room_for(sheet);
            deps.push(Dep::cell(Key::new(sheet, row, col)));
        }
        let list = |i: usize| rec.get(i).and_then(Json::arr).into_iter().flatten().filter_map(Json::str);
        deps.extend(list(5).map(|id| Dep::entity(self.ids.number(id))).collect::<Vec<_>>());
        for t in list(6) {
            deps.push(Dep::listed(self.type_number(t)));
        }
        for f in list(7) {
            let (t, f) = f.split_once('\0')?;
            deps.push(Dep::field(self.type_number(t), self.fields.number(f)));
        }
        self.store(k, &value);
        self.commit(k, &deps, Vec::new());
        let uses_index = matches!(rec.get(4), Some(Json::Num(f)) if *f as u32 & 1 == 1);
        let m = self.meta_mut(k)?;
        (m.stale, m.uses_index) = (false, uses_index);
        Some(())
    }
}

/// The first two columns not deleted.
fn first_cols(s: &Sheet) -> [Option<u32>; 2] {
    let mut live = s.cols.iter_live();
    [live.next(), live.next()]
}
/// The error formula text that's no formula shows.
fn invalid(content: &str) -> Scalar {
    let j = Json::parse(content).expect("a content's JSON");
    let code = j.text("code").and_then(|c| Code::of(c)).unwrap_or(Code::Error);
    Bad(FError { code, detail: j.text("message").cloned() })
}
/// The fields a kept formula reads of entities: they're always written out.
fn note_fields(template: &str, names: &mut HashSet<Str>) {
    const FIELD: &str = "\"field\":\"";
    for i in memchr::memmem::find_iter(template.as_bytes(), FIELD) {
        let rest = &template[i + FIELD.len()..];
        if let Some(n) = rest.find('"') {
            let name = &rest[..n];
            if !names.contains(name) {
                names.insert(name.into());
            }
        }
    }
}
