//! A version of the project: the document, what its formulas come to, and what's wrong with it, as
//! they were when it was made. It never changes, so any number of threads read it at once while
//! the project goes on (docs/rust-core.md, "Versions"). What's dear to work out is worked out when
//! first asked for, and kept.

use super::read::Entity;
use super::records::{NONE, Rec, Records};
use super::{Issue, View};
use crate::doc::{Doc, Kind};
use crate::formula::book::{Positions, SheetN, pack_name, root};
use crate::formula::engine::{Key, Place, Sheets};
use crate::formula::sheets::Compiled;
use crate::formula::value::Scalar;
use crate::formula::{bind, js};
use crate::json::Str;
use crate::lines::each;
use crate::paged::Paged;
use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex, OnceLock};

#[derive(Clone)]
pub struct Version {
    pub sheets: Sheets,
    pub records: Records,
    pub issues: Vec<Issue>,
    by_row: OnceLock<HashMap<SheetN, HashMap<u32, Vec<u32>>>>,
    in_order: OnceLock<Vec<u32>>,
    entities: OnceLock<HashMap<SheetN, Arc<OfTypes>>>,
    kept: Arc<Kept>,
}

/// A sheet's entities by type: their rows, down.
pub type OfTypes = HashMap<u32, OfType>;
#[derive(Default)]
pub struct OfType {
    /// Each with its position, from 0.
    pub rows: Vec<(u32, u32)>,
    /// How many aren't override rows.
    pub plain: usize,
}

/// Sheets' entities by type, as the last version that asked had them, with what they were worked out from.
#[derive(Default)]
pub struct Kept(Mutex<HashMap<SheetN, KeptSheet>>);
type KeptSheet = (Paged<Rec>, Arc<Positions>, Arc<OfTypes>);

impl Version {
    pub(super) fn new(sheets: Sheets, records: Records, issues: Vec<Issue>, kept: Arc<Kept>) -> Version {
        Version { sheets, records, issues, by_row: OnceLock::new(), in_order: OnceLock::new(), entities: OnceLock::new(), kept }
    }
    pub fn read(&self) -> Reads<'_> {
        Reads { of: Some(self), v: View::new(&self.sheets), h: &self.records }
    }
    /// How many errors and warnings there are.
    pub fn counts(&self) -> (usize, usize) {
        let warnings = self.issues.iter().filter(|i| i.warning).count();
        (self.issues.len() - warnings, warnings)
    }
    /// The issues on a sheet's rows, by their places in the list.
    pub fn by_row(&self, n: SheetN) -> Option<&HashMap<u32, Vec<u32>>> {
        let all = self.by_row.get_or_init(|| {
            let mut out: HashMap<SheetN, HashMap<u32, Vec<u32>>> = HashMap::new();
            for (i, at) in self.issues.iter().enumerate().filter_map(|(i, x)| Some((i, x.at.as_ref()?))) {
                out.entry(at.sheet).or_default().entry(at.row).or_default().push(i as u32);
            }
            out
        });
        all.get(&n)
    }
    pub fn on_row(&self, p: Place) -> &[u32] {
        self.by_row(p.0).and_then(|m| m.get(&p.1)).map_or(&[], |l| l)
    }
    /// The issues as the panel lists them: in the pack tree's order of sheets, those on none first, then down each.
    pub fn in_order(&self) -> &[u32] {
        self.in_order.get_or_init(|| {
            let (doc, book) = (&self.sheets.doc, &self.sheets.book);
            let tree: HashMap<SheetN, usize> = tree_order(&self.sheets).into_iter().enumerate().map(|(i, n)| (n, i + 1)).collect();
            let mut all: Vec<((usize, usize, usize), u32)> = (0..)
                .zip(&self.issues)
                .map(|(i, x)| {
                    let Some(at) = &x.at else { return ((0, 0, 0), i) };
                    let col = at.col.as_ref().and_then(|c| book.cols(doc, at.sheet).pos(book.sheet(doc, at.sheet).cols.ids.find(c)?));
                    ((tree.get(&at.sheet).copied().unwrap_or(usize::MAX), book.rows(doc, at.sheet).pos(at.row).unwrap_or(0), col.unwrap_or(0)), i)
                })
                .collect();
            all.sort();
            all.into_iter().map(|x| x.1).collect()
        })
    }
    /// Each data sheet's entities by type. A sheet's are worked out again only when it has changed.
    pub fn entities(&self) -> &HashMap<SheetN, Arc<OfTypes>> {
        self.entities.get_or_init(|| {
            let (doc, book) = (&self.sheets.doc, &self.sheets.book);
            let sheets: Vec<SheetN> = doc.sheets.values().filter(|s| s.kind == Kind::Data).map(|s| book.find(&s.id).expect("a sheet")).collect();
            let mut kept = self.kept.0.lock().expect("no reader fails while it writes");
            let mut out = HashMap::new();
            for n in sheets {
                let Some(recs) = self.records.recs.get(n as usize) else { continue };
                let rows = book.shared_rows(doc, n);
                let of = match kept.get(&n) {
                    Some((r, p, of)) if r.shared(recs) && Arc::ptr_eq(p, &rows) => of.clone(),
                    _ => {
                        let of = Arc::new(of_types(recs, &rows));
                        kept.insert(n, (recs.clone(), rows, of.clone()));
                        of
                    }
                };
                out.insert(n, of);
            }
            kept.retain(|n, _| out.contains_key(n));
            out
        })
    }
}

fn of_types(recs: &Paged<Rec>, rows: &Positions) -> OfTypes {
    let chunks: Vec<(usize, &[u32])> = rows.live().chunks(32 << 10).enumerate().map(|(i, c)| (i * (32 << 10), c)).collect();
    let parts = each(&chunks, |(from, rows)| {
        let mut out: Vec<(u32, OfType)> = Vec::new();
        for (i, &row) in rows.iter().enumerate() {
            let Some(r) = recs.get(row as usize).filter(|r| r.there) else { continue };
            let at = out.iter().position(|x| x.0 == r.ty).unwrap_or_else(|| {
                out.push((r.ty, OfType::default()));
                out.len() - 1
            });
            out[at].1.rows.push((row, (from + i) as u32));
            out[at].1.plain += r.cond.is_none() as usize;
        }
        out
    });
    let mut out = OfTypes::new();
    for (ty, mut x) in parts.into_iter().flatten() {
        let all = out.entry(ty).or_default();
        all.rows.append(&mut x.rows);
        all.plain += x.plain;
    }
    out
}

/// Sheets in the pack tree's order: a pack's, then its packs', from the root.
pub fn tree_order(v: &Sheets) -> Vec<SheetN> {
    fn walk(doc: &Doc, v: &Sheets, pack: &Str, out: &mut Vec<SheetN>) {
        out.extend(doc.sheets.values().filter(|s| s.pack == *pack).map(|s| v.book.find(&s.id).expect("a sheet")));
        for p in doc.packs.values().filter(|p| p.parent.as_ref() == Some(pack)) {
            walk(doc, v, &p.id, out);
        }
    }
    let mut out = Vec::new();
    walk(&v.doc, v, &root(&v.doc), &mut out);
    out
}

/// What went wrong with a request, as the API says it (core's ApiError).
#[derive(Debug, PartialEq)]
pub struct Refused {
    pub code: &'static str,
    pub message: String,
}
pub type Answer<T> = Result<T, Refused>;
pub fn refuse<T>(code: &'static str, message: impl Into<String>) -> Answer<T> {
    Err(Refused { code, message: message.into() })
}

/// A version being read; or the project as it stands, by what's changing it.
pub struct Reads<'v> {
    pub of: Option<&'v Version>,
    pub v: View<'v>,
    pub h: &'v Records,
}

impl<'v> Reads<'v> {
    /// What only a version has: its issues, and each sheet's entities by type.
    pub fn of(&self) -> &'v Version {
        self.of.expect("a version")
    }
    pub fn doc(&self) -> &'v Doc {
        &self.v.sheets.doc
    }
    /// A sheet by its ID.
    pub fn sheet(&self, id: &str) -> Answer<SheetN> {
        self.v.sheets.book.find(id).map_or_else(|| refuse("not-found", format!("No sheet {id}")), Ok)
    }
    pub fn rows(&self, n: SheetN) -> &'v Positions {
        self.v.sheets.book.rows(self.doc(), n)
    }
    pub fn cols(&self, n: SheetN) -> &'v Positions {
        self.v.sheets.book.cols(self.doc(), n)
    }
    /// "Weapons", or "level1 / Enemies" outside the root pack.
    pub fn place(&self, n: SheetN) -> String {
        let s = self.v.sheets.book.sheet(self.doc(), n);
        if s.pack == root(self.doc()) { s.name.to_string() } else { format!("{} / {}", pack_name(self.doc(), &s.pack), s.name) }
    }
    /// An entity on a data sheet's row (core's rowView).
    pub fn entity(&self, p: Place) -> Option<Entity<'_>> {
        self.v.entity(p).filter(|_| self.v.reader(p.0).is_some_and(|r| r.s.kind == Kind::Data))
    }
    /// The rows with exactly an ID, in the document's order.
    pub fn with_id(&self, id: &str) -> Vec<(Place, &'v Rec)> {
        let mut l = self.h.with_id(&self.v, id);
        l.retain(|x| self.h.id(x.1) == Some(id));
        l
    }
    /// Whether a row stands for its entity, where each is listed once: any but an override row
    /// that isn't its entity's main row (§15.3).
    pub fn is_main(&self, p: Place, r: &Rec) -> bool {
        if r.cond.is_none() || r.id == NONE {
            return true;
        }
        let mut rows = self.with_id(self.h.id(r).expect("an ID"));
        rows.retain(|x| x.1.ty == r.ty);
        self.main(&rows).is_some_and(|i| rows[i].0 == p)
    }
    /// An entity's main row among these.
    pub fn main(&self, rows: &[(Place, &Rec)]) -> Option<usize> {
        super::overrides::main_row(self.v.schema, &rows.iter().map(|x| (x.1.active, x.1.cond.as_deref())).collect::<Vec<_>>())
    }
    /// How many entities each type has (override rows are part of one).
    pub fn type_counts(&self) -> BTreeMap<Str, usize> {
        let mut out = BTreeMap::new();
        for (ty, of) in self.of().entities().values().flat_map(|m| m.iter()).filter(|x| x.1.plain > 0) {
            *out.entry(self.h.types.name(*ty).clone()).or_insert(0) += of.plain;
        }
        out
    }
    /// Formulas' dates and durations, for a run of cells.
    pub fn kinds(&self) -> Kinds {
        Kinds { sheets: self.v.sheets.clone(), compiled: Compiled::default() }
    }
}

/// Says which cells' numbers are dates or durations.
pub struct Kinds {
    sheets: Sheets,
    compiled: Compiled,
}
impl Kinds {
    pub fn of(&mut self, k: Key) -> Option<crate::formula::engine::TimeKind> {
        self.sheets.time_kind(&mut self.compiled, k)
    }
}

/// A value as text: an error by its code.
pub fn display(v: &Scalar) -> Str {
    v.to_text().unwrap_or_else(|e| e.code.text().into())
}
/// A value as a cell shows it: numbers to 12 significant digits, so 50/3 doesn't run on.
pub fn shown(v: &Scalar) -> Str {
    match v {
        Scalar::Num(n) if n.fract() != 0.0 => js::show(js::precise(*n, 12)).into(),
        v => display(v),
    }
}

impl View<'_> {
    /// What's in a cell, as it's typed (core's Project.inputAt).
    pub fn input(&self, p: Place, col: &str) -> String {
        self.sheets.book.get(&self.sheets.doc, p.0).and_then(|s| s.cols.ids.find(col)).map_or(String::new(), |c| self.sheets.input(Key::new(p.0, p.1, c)))
    }
}
impl Sheets {
    pub fn input(&self, k: Key) -> String {
        use crate::grid::Slot;
        match self.book.get(&self.doc, k.sheet()).and_then(|s| s.cells.get(k.row(), k.col())) {
            None | Some(Slot::Blank) => String::new(),
            Some(Slot::Num(n)) => js::show(n),
            Some(Slot::Bool(b)) => if b { "TRUE" } else { "FALSE" }.into(),
            Some(Slot::Text(t)) => bind::typed_text(t),
            Some(Slot::Formula(..) | Slot::Bad(_)) => self.formula_text(k).unwrap_or_default(),
        }
    }
}
