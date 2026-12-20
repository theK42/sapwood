//! Where things are (core's formula/model.ts): rows and columns by position, sheets by name as a
//! formula finds them, and which packs a pack reaches. Worked out from the document when first
//! asked for, and dropped when an op changes it.

use super::parse::SheetText;
use crate::axis::{Axis, Ids};
use crate::doc::{AxisKind, Doc, Sheet};
use crate::json::Str;
use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

/// A sheet's number: each ID's for good, whether the sheet's there or not.
pub type SheetN = u32;

const GONE: u32 = u32::MAX;

/// Rows or columns by position. Positions are 1-based, and count only what isn't deleted.
#[derive(Default)]
pub struct Positions {
    live: Vec<u32>,
    /// By number: its place in the order, deleted ones counted.
    at: Vec<u32>,
    /// How many of those before each place aren't deleted.
    before: Vec<u32>,
}
impl Positions {
    pub fn of(a: &Axis) -> Positions {
        let mut p = Positions { live: Vec::with_capacity(a.live_len()), at: vec![GONE; a.ids.len()], before: Vec::with_capacity(a.len() + 1) };
        for (i, n) in a.iter().enumerate() {
            p.at[n as usize] = i as u32;
            p.before.push(p.live.len() as u32);
            if !a.dead(n) {
                p.live.push(n);
            }
        }
        p.before.push(p.live.len() as u32);
        p
    }
    pub fn len(&self) -> usize {
        self.live.len()
    }
    pub fn is_empty(&self) -> bool {
        self.live.is_empty()
    }
    /// Those not deleted, in order.
    pub fn live(&self) -> &[u32] {
        &self.live
    }
    fn place(&self, n: u32) -> Option<usize> {
        self.at.get(n as usize).filter(|&&i| i != GONE).map(|&i| i as usize)
    }
    /// None if it's deleted, or isn't there.
    pub fn pos(&self, n: u32) -> Option<usize> {
        let i = self.place(n)?;
        let p = self.before[i + 1];
        (p > self.before[i]).then_some(p as usize)
    }
    /// The positions two corners span, either of which may be deleted. None if nothing's left there.
    pub fn span(&self, a: u32, b: u32) -> Option<(usize, usize)> {
        let (a, b) = (self.place(a)?, self.place(b)?);
        let from = self.before[a.min(b)] as usize + 1;
        let to = self.before[a.max(b) + 1] as usize;
        (to >= from).then_some((from, to))
    }
}

#[derive(Clone)]
struct At {
    id: Str,
    /// Its place among the document's sheets, if it's there.
    index: Option<usize>,
    rows: OnceLock<Arc<Positions>>,
    cols: OnceLock<Arc<Positions>>,
    /// The last number used in a new row's or column's ID.
    counters: [u64; 2],
    /// While it's gone, the numbers its rows and columns had, and those formulas have named since.
    gone: [Ids; 2],
}

/// Sheets by pack and name in lower case.
type Names = HashMap<Str, HashMap<String, SheetN>>;

#[derive(Default, Clone)]
pub struct Book {
    numbers: Arc<HashMap<Str, SheetN>>,
    sheets: Vec<At>,
    names: OnceLock<Arc<Names>>,
    made: u32,
    /// Goes into new rows' and columns' IDs, so those two writers make at once differ.
    pub salt: String,
}

impl Book {
    pub fn new(doc: &Doc) -> Book {
        let mut b = Book::default();
        b.sheets_changed(doc);
        b
    }

    /// Sheets came, went, or were put in another order.
    pub fn sheets_changed(&mut self, doc: &Doc) {
        self.sheets.iter_mut().for_each(|s| s.index = None);
        for (i, id) in doc.sheets.keys().enumerate() {
            let n = self.number(id);
            self.sheets[n as usize].index = Some(i);
        }
        self.renamed();
    }
    /// A sheet or pack was renamed, or a sheet moved to another pack.
    pub fn renamed(&mut self) {
        self.names = OnceLock::new();
    }
    /// A sheet's rows or columns came, went or moved.
    pub fn moved(&mut self, sheet: SheetN, axis: AxisKind) {
        let s = &mut self.sheets[sheet as usize];
        *if axis == AxisKind::Row { &mut s.rows } else { &mut s.cols } = OnceLock::new();
    }

    pub fn number(&mut self, id: &str) -> SheetN {
        if let Some(n) = self.numbers.get(id) {
            return *n;
        }
        let (n, id) = (self.sheets.len() as SheetN, Str::from(id));
        self.sheets.push(At { id: id.clone(), index: None, rows: OnceLock::new(), cols: OnceLock::new(), counters: [0; 2], gone: Default::default() });
        Arc::make_mut(&mut self.numbers).insert(id, n);
        n
    }
    pub fn find(&self, id: &str) -> Option<SheetN> {
        self.numbers.get(id).copied().filter(|&n| self.has(n))
    }
    pub fn id(&self, n: SheetN) -> &Str {
        &self.sheets[n as usize].id
    }
    pub fn has(&self, n: SheetN) -> bool {
        self.sheets.get(n as usize).is_some_and(|s| s.index.is_some())
    }
    /// How many numbers have been given.
    pub fn len(&self) -> usize {
        self.sheets.len()
    }
    pub fn is_empty(&self) -> bool {
        self.sheets.is_empty()
    }
    /// The place of a sheet's tab; past the end for one that's gone.
    pub fn tab(&self, n: SheetN) -> usize {
        self.sheets[n as usize].index.unwrap_or(usize::MAX)
    }
    pub fn get<'d>(&self, doc: &'d Doc, n: SheetN) -> Option<&'d Arc<Sheet>> {
        doc.sheets.get_index(self.sheets.get(n as usize)?.index?).map(|(_, s)| s)
    }
    /// The same, for a sheet known to be there.
    pub fn sheet<'d>(&self, doc: &'d Doc, n: SheetN) -> &'d Arc<Sheet> {
        self.get(doc, n).expect("the sheet")
    }
    pub fn get_mut<'d>(&self, doc: &'d mut Doc, n: SheetN) -> Option<&'d mut Arc<Sheet>> {
        doc.sheets.get_index_mut(self.sheets[n as usize].index?).map(|(_, s)| s)
    }
    pub fn rows(&self, doc: &Doc, n: SheetN) -> &Positions {
        self.sheets[n as usize].rows.get_or_init(|| self.get(doc, n).map(|s| Positions::of(&s.rows)).unwrap_or_default().into())
    }
    pub fn shared_rows(&self, doc: &Doc, n: SheetN) -> Arc<Positions> {
        self.rows(doc, n);
        self.sheets[n as usize].rows.get().expect("just made").clone()
    }
    pub fn cols(&self, doc: &Doc, n: SheetN) -> &Positions {
        self.sheets[n as usize].cols.get_or_init(|| self.get(doc, n).map(|s| Positions::of(&s.cols)).unwrap_or_default().into())
    }

    /// A sheet is going: its rows' and columns' numbers are kept, for what formulas still say of them.
    pub fn going(&mut self, n: SheetN, s: &Sheet) {
        let at = &mut self.sheets[n as usize];
        at.gone = [s.rows.ids.clone(), s.cols.ids.clone()];
        at.counters = [0; 2];
    }
    /// A sheet is there again: the numbers its rows and columns had, or were given, meanwhile.
    pub fn take_gone(&mut self, n: SheetN) -> [Ids; 2] {
        std::mem::take(&mut self.sheets[n as usize].gone)
    }
    /// The number of a row or column by ID, one given to it if it has none: a formula may name one that isn't there.
    pub fn line(&mut self, doc: &mut Doc, n: SheetN, axis: AxisKind, id: &str) -> u32 {
        match self.get(doc, n) {
            Some(s) => match s.axis(axis).ids.find(id) {
                Some(i) => i,
                None => Arc::make_mut(self.get_mut(doc, n).unwrap()).axis_mut(axis).ids.number(id),
            },
            None => self.sheets[n as usize].gone[(axis == AxisKind::Col) as usize].number(id),
        }
    }
    /// A row's or column's ID by its number.
    pub fn line_id<'a>(&'a self, doc: &'a Doc, n: SheetN, axis: AxisKind, i: u32) -> &'a str {
        match self.get(doc, n) {
            Some(s) => s.axis(axis).ids.id(i),
            None => self.sheets[n as usize].gone[(axis == AxisKind::Col) as usize].id(i),
        }
    }

    /// An ID for a new row or column, which `taken` says isn't used.
    pub fn fresh(&mut self, n: SheetN, axis: AxisKind, taken: impl Fn(&str) -> bool) -> Str {
        let At { id, counters, .. } = &mut self.sheets[n as usize];
        let (i, c) = if axis == AxisKind::Row { (0, 'r') } else { (1, 'c') };
        loop {
            counters[i] += 1;
            let id = format!("{id}{c}{}{}", self.salt, counters[i]);
            if !taken(&id) {
                return id.into();
            }
        }
    }

    /// An ID for a new sheet.
    pub fn fresh_sheet(&mut self, doc: &Doc) -> Str {
        loop {
            self.made += 1;
            let id = format!("s{}{}", self.salt, self.made);
            if !doc.sheets.contains_key(&*id) {
                return id.into();
            }
        }
    }

    // -------------------------------------------------------- packs and names

    /// A sheet by the pack it's in and its name, whatever its case.
    pub fn find_sheet(&self, doc: &Doc, pack: &str, name: &str) -> Option<SheetN> {
        let names = self.names.get_or_init(|| {
            let mut out = Names::new();
            for (id, s) in &doc.sheets {
                out.entry(s.pack.clone()).or_default().entry(s.name.to_lowercase()).or_insert(self.numbers[id]);
            }
            out.into()
        });
        names.get(pack)?.get(&name.to_lowercase()).copied()
    }
    /// A sheet as a formula names it: in its own pack, or the nearest above it that has one; or in the pack named.
    pub fn resolve_sheet(&self, doc: &Doc, host_pack: &str, pack: Option<&str>, name: &str) -> Option<SheetN> {
        match pack {
            Some(p) => self.find_sheet(doc, &pack_by_name(doc, p)?, name),
            None => ancestors(doc, host_pack).iter().find_map(|p| self.find_sheet(doc, p, name)),
        }
    }
}

pub fn root(doc: &Doc) -> Str {
    doc.packs.values().find(|p| p.parent.is_none()).expect("a root pack").id.clone()
}
/// The pack itself, then its parent, up to the root. An experiment's arm (§15.6) counts as a pack under the root.
pub fn ancestors(doc: &Doc, pack: &str) -> Vec<Str> {
    let mut out: Vec<Str> = vec![pack.into()];
    if !doc.packs.contains_key(pack) && doc.arm_of(pack).is_some() {
        out.push(root(doc));
        return out;
    }
    while let Some(p) = doc.packs.get(&**out.last().unwrap()).and_then(|p| p.parent.clone()) {
        out.push(p);
    }
    out
}
/// What a formula may read: its own pack, and those above it.
pub fn can_reach(doc: &Doc, from: &str, to: &str) -> bool {
    from == to || ancestors(doc, from).iter().any(|p| **p == *to)
}
pub fn pack_name(doc: &Doc, id: &str) -> Str {
    doc.packs.get(id).map_or_else(|| id.into(), |p| p.name.clone())
}
/// A pack by its name, or an experiment's arm (§15.6), which is one too.
pub fn pack_by_name(doc: &Doc, name: &str) -> Option<Str> {
    doc.packs.values().find(|p| *p.name == *name).map(|p| p.id.clone()).or_else(|| doc.arm_of(name).map(|_| name.into()))
}

/// As typed: `Weapon`, or `root/Weapon`.
pub fn sheet_shown(s: &SheetText) -> Str {
    match s {
        None => "".into(),
        Some((None, s)) => s.clone(),
        Some((Some(p), s)) => format!("{p}/{s}").into(),
    }
}
