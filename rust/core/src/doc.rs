//! The document: a project's state as plain data (DESIGN §8.1; core's ops/doc.ts).
//!
//! A Doc is a version: copying one costs a few pointers a sheet, and changing a copy leaves the
//! others as they were, so any thread can read one while the next is made.

use crate::axis::Axis;
use crate::grid::{Cells, Chunk, Formats, Grid, Slot};
use crate::json::{Json, Map, Str};
use crate::obj;
use crate::schema::Schema;
use crate::share;
use crate::text::js_cmp;
use indexmap::{IndexMap, IndexSet};
use std::collections::BTreeMap;
use std::sync::Arc;

/// Why something couldn't be done. `Op`: the op can't apply to the document as it is (core's OpError).
#[derive(Clone, Debug, PartialEq)]
pub enum Fail {
    Op(String),
    Other(String),
}
pub type Res<T> = Result<T, Fail>;
impl From<String> for Fail {
    fn from(s: String) -> Fail {
        Fail::Other(s)
    }
}
impl Fail {
    pub fn message(&self) -> &str {
        match self {
            Fail::Op(m) | Fail::Other(m) => m,
        }
    }
}

/// What a cell holds, as ops carry it. An empty cell is None.
#[derive(Clone, Debug)]
pub enum Content {
    Num(f64),
    Bool(bool),
    Text(Str),
    /// The bound expression's JSON.
    Formula(Str),
    /// Formula text that didn't parse or bind: `{bad, code, message}`, as JSON.
    Bad(Str),
}

impl Content {
    pub fn from_json(j: &Json) -> Result<Option<Content>, String> {
        if let Json::Null = j {
            return Ok(None);
        }
        Ok(Some(match (j.get("f"), j.get("v")) {
            (Some(f), _) => Content::Formula(f.to_string().into()),
            (_, Some(Json::Num(n))) => Content::Num(*n),
            (_, Some(Json::Bool(b))) => Content::Bool(*b),
            (_, Some(Json::Str(s))) => Content::Text(s.clone()),
            _ if j.get("bad").is_some() => Content::Bad(j.to_string().into()),
            _ => return Err(format!("Not a cell's content: {j}")),
        }))
    }
    pub fn to_json(&self) -> Json {
        match self {
            Content::Num(n) => obj! {"v": *n},
            Content::Bool(b) => obj! {"v": *b},
            Content::Text(s) => obj! {"v": s},
            Content::Formula(f) => obj! {"f": Json::parse(f).expect("a formula's JSON")},
            Content::Bad(b) => Json::parse(b).expect("a content's JSON"),
        }
    }
    pub fn same(a: Option<&Content>, b: Option<&Content>) -> bool {
        match (a, b) {
            (None, None) => true,
            (Some(Content::Num(a)), Some(Content::Num(b))) => a == b,
            (Some(Content::Bool(a)), Some(Content::Bool(b))) => a == b,
            (Some(Content::Text(a)), Some(Content::Text(b))) => a == b,
            (Some(Content::Formula(a)), Some(Content::Formula(b))) | (Some(Content::Bad(a)), Some(Content::Bad(b))) => same_json(a, b),
            _ => false,
        }
    }
}

/// Whether two JSON texts are the same value.
pub fn same_json(a: &str, b: &str) -> bool {
    a == b || matches!((Json::parse(a), Json::parse(b)), (Ok(a), Ok(b)) if a.same(&b))
}

/// A cell's format (§6.7), as JSON text (share.rs).
pub type Format = Arc<str>;
pub fn same_format(a: Option<&Format>, b: Option<&Format>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => Arc::ptr_eq(a, b) || same_json(a, b),
        _ => false,
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    Data,
    Scratch,
    /// An experiment arm's sheet (§15.6): its `pack` is the arm's ID.
    Arm,
}
impl Kind {
    pub fn parse(s: &str) -> Option<Kind> {
        Some(match s {
            "data" => Kind::Data,
            "scratch" => Kind::Scratch,
            "arm" => Kind::Arm,
            _ => return None,
        })
    }
    pub fn name(self) -> &'static str {
        match self {
            Kind::Data => "data",
            Kind::Scratch => "scratch",
            Kind::Arm => "arm",
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub enum AxisKind {
    Row,
    Col,
}
pub const AXES: [AxisKind; 2] = [AxisKind::Row, AxisKind::Col];
impl AxisKind {
    pub fn name(self) -> &'static str {
        match self {
            AxisKind::Row => "row",
            AxisKind::Col => "col",
        }
    }
}

/// One column of a type's custom layout on a sheet (core's project/layout.ts).
#[derive(Clone, Debug, PartialEq)]
pub struct LayoutColumn {
    pub col: Str,
    pub field: Str,
    pub path: Vec<Str>,
    pub index: Option<u32>,
    pub locale: Option<Str>,
    pub condition: Option<Str>,
}
impl LayoutColumn {
    pub fn is_overlay(&self) -> bool {
        self.locale.is_some() || self.condition.is_some()
    }
}
pub type Layout = Vec<LayoutColumn>;

pub fn layout_from(j: &Json) -> Result<Layout, String> {
    let bad = || format!("Not a layout: {j}");
    let column = |c: &Json| {
        Some(LayoutColumn {
            col: c.text("col")?.clone(),
            field: c.text("field")?.clone(),
            path: c.get("path")?.arr()?.iter().map(|x| x.str().cloned()).collect::<Option<_>>()?,
            index: match c.get("index") {
                Some(Json::Num(n)) => Some(*n as u32),
                None => None,
                _ => return None,
            },
            locale: c.text("locale").cloned(),
            condition: c.text("condition").cloned(),
        })
    };
    j.arr().ok_or_else(bad)?.iter().map(|c| column(c).ok_or_else(bad)).collect()
}
pub fn layout_json(l: &Layout) -> Json {
    let column = |c: &LayoutColumn| {
        let mut m = Map::new();
        m.set("col", (&c.col).into());
        m.set("field", (&c.field).into());
        m.set("path", c.path[..].into());
        if let Some(i) = c.index {
            m.set("index", Json::Num(i as f64));
        }
        if let Some(l) = &c.locale {
            m.set("locale", l.into());
        }
        if let Some(x) = &c.condition {
            m.set("condition", x.into());
        }
        Json::from(m)
    };
    l.iter().map(column).collect::<Vec<_>>().into()
}

#[derive(Clone)]
pub struct Sheet {
    pub id: Str,
    pub name: Str,
    pub pack: Str,
    pub kind: Kind,
    pub rows: Axis,
    pub cols: Axis,
    pub cells: Grid<Cells>,
    pub formats: Grid<Formats>,
    /// Custom layouts by type name. Types without one use the default (§6.3).
    pub layouts: IndexMap<Str, Arc<Layout>>,
    /// Flags on rows (`keepHere`, `wizard:<name>`), by row number, in the order they were set.
    pub flags: Arc<BTreeMap<u32, Vec<Str>>>,
}

impl Sheet {
    pub fn new(id: Str, name: Str, pack: Str, kind: Kind) -> Sheet {
        Sheet { id, name, pack, kind, rows: Axis::default(), cols: Axis::default(), cells: Grid::default(), formats: Grid::default(), layouts: IndexMap::new(), flags: Arc::default() }
    }
    pub fn axis(&self, a: AxisKind) -> &Axis {
        if a == AxisKind::Row { &self.rows } else { &self.cols }
    }
    pub fn axis_mut(&mut self, a: AxisKind) -> &mut Axis {
        if a == AxisKind::Row { &mut self.rows } else { &mut self.cols }
    }

    pub fn content(&self, row: u32, col: u32) -> Option<Content> {
        self.cells.get(row, col).map(|s| self.full(row, s))
    }
    fn full(&self, row: u32, s: Slot) -> Content {
        match s {
            Slot::Num(n) => Content::Num(n),
            Slot::Bool(b) => Content::Bool(b),
            Slot::Text(t) => Content::Text(t.into()),
            Slot::Bad(t) => Content::Bad(t.into()),
            Slot::Blank => unreachable!("a document keeps nothing for a blank cell"),
            Slot::Formula(f, rows) => Content::Formula(share::formula_json(f, rows, self.rows.id(row)).into()),
        }
    }
    pub fn content_at(&self, row: &str, col: &str) -> Option<Content> {
        self.content(self.rows.ids.find(row)?, self.cols.ids.find(col)?)
    }
    pub fn set_content(&mut self, row: u32, col: u32, c: Option<&Content>) -> Result<(), String> {
        let f;
        let slot = match c {
            None => None,
            Some(Content::Num(n)) => Some(Slot::Num(*n)),
            Some(Content::Bool(b)) => Some(Slot::Bool(*b)),
            Some(Content::Text(t)) => Some(Slot::Text(t)),
            Some(Content::Bad(t)) => Some(Slot::Bad(t)),
            Some(Content::Formula(x)) => {
                f = share::formula(x, self.rows.id(row))?;
                Some(Slot::Formula(&f.0, &f.1))
            }
        };
        self.cells.set(row, col, slot);
        Ok(())
    }
    pub fn format_at(&self, row: &str, col: &str) -> Option<&Format> {
        self.formats.get(self.rows.ids.find(row)?, self.cols.ids.find(col)?)
    }
    /// A cell's `row|col` key.
    pub fn key(&self, row: u32, col: u32) -> String {
        format!("{}|{}", self.rows.id(row), self.cols.id(col))
    }
    /// The first two columns, which on a data sheet hold the type and the ID (§6.2): they stay where they are.
    pub fn system_cols(&self) -> Vec<u32> {
        if self.kind == Kind::Data { self.cols.iter().take(2).collect() } else { Vec::new() }
    }
    pub fn flags_at(&self, row: &str) -> &[Str] {
        self.rows.ids.find(row).and_then(|n| self.flags.get(&n)).map_or(&[], |v| v)
    }
    pub fn put_flags(&mut self, row: &str, flags: Vec<Str>) {
        let n = self.rows.ids.number(row);
        let all = Arc::make_mut(&mut self.flags);
        if flags.is_empty() { all.remove(&n) } else { all.insert(n, flags) };
    }
    /// Whether it has nothing to bring back if it's removed: no rows, columns or layouts.
    pub fn is_bare(&self) -> bool {
        self.rows.is_empty() && self.cols.is_empty() && self.layouts.is_empty()
    }

    /// The cells two sheets have differently, by row and column ID.
    pub fn cells_apart(&self, o: &Sheet) -> Vec<(Str, Str)> {
        self.apart(o, &self.cells, &o.cells, Sheet::content, |a, b| Content::same(a.as_ref(), b.as_ref()))
    }
    pub fn formats_apart(&self, o: &Sheet) -> Vec<(Str, Str)> {
        self.apart(o, &self.formats, &o.formats, |s, r, c| s.formats.get(r, c).cloned(), |a, b| same_format(a.as_ref(), b.as_ref()))
    }
    fn apart<C: Chunk, T>(&self, o: &Sheet, a: &Grid<C>, b: &Grid<C>, at: impl Fn(&Sheet, u32, u32) -> Option<T>, same: impl Fn(&Option<T>, &Option<T>) -> bool) -> Vec<(Str, Str)> {
        let mut out = IndexSet::new();
        let mut look = |r: &str, c: &str| {
            let find = |s: &Sheet| at(s, s.rows.ids.find(r)?, s.cols.ids.find(c)?);
            if !same(&find(self), &find(o)) {
                out.insert((Str::from(r), Str::from(c)));
            }
        };
        if self.rows.ids.related(&o.rows.ids) && self.cols.ids.related(&o.cols.ids) {
            // Versions of one sheet: only what they don't share can differ. A number given since
            // they parted may be a different row in each, so both are looked at.
            for (r, c) in a.apart(b) {
                for s in [self, o] {
                    if (r as usize) < s.rows.ids.len() && (c as usize) < s.cols.ids.len() {
                        look(s.rows.id(r), s.cols.id(c));
                    }
                }
            }
        } else {
            a.iter().for_each(|(r, c, _)| look(self.rows.id(r), self.cols.id(c)));
            b.iter().for_each(|(r, c, _)| look(o.rows.id(r), o.cols.id(c)));
        }
        out.into_iter().collect()
    }

    /// What it holds, as an op carries it (core's SheetContents).
    pub fn contents_json(&self) -> Json {
        let axis = |a: &Axis| obj! {"order": &a.order()[..], "dead": &a.dead_ids()[..]};
        let cells: Vec<Json> = self.cells.iter().map(|(r, c, s)| vec![self.key(r, c).into(), self.full(r, s).to_json()].into()).collect();
        let formats: Vec<Json> = self.formats.iter().map(|(r, c, f)| vec![self.key(r, c).into(), Json::parse(f).expect("a format's JSON")].into()).collect();
        obj! {
            "rows": axis(&self.rows), "cols": axis(&self.cols), "cells": cells, "formats": formats,
            "layouts": self.layouts_json(false), "rowFlags": self.flags_json(false),
        }
    }
    pub fn layouts_json(&self, sorted: bool) -> Vec<Json> {
        let mut ls: Vec<_> = self.layouts.iter().collect();
        if sorted {
            ls.sort_by(|a, b| js_cmp(a.0, b.0));
        }
        ls.into_iter().map(|(t, l)| vec![t.into(), layout_json(l)].into()).collect()
    }
    pub fn flags_json(&self, sorted: bool) -> Vec<Json> {
        let mut fs: Vec<(&str, Vec<Str>)> = self.flags.iter().map(|(&r, f)| (self.rows.id(r), f.clone())).collect();
        if sorted {
            fs.sort_by(|a, b| js_cmp(a.0, b.0));
            fs.iter_mut().for_each(|f| f.1.sort_by(|a, b| js_cmp(a, b)));
        }
        fs.into_iter().map(|(r, f)| vec![r.into(), f[..].into()].into()).collect()
    }

    /// Put back what `contents_json` gave. An order listing an ID twice, or a cell on no row or
    /// column, is the fault of the op carrying it.
    pub fn fill(&mut self, j: &Json) -> Res<()> {
        let ids = |a: &str, k: &str| strings(j.get(a).and_then(|a| a.get(k)));
        let (rows, cols) = (ids("rows", "order")?, ids("cols", "order")?);
        self.rows = Axis::from(&rows, &ids("rows", "dead")?);
        self.cols = Axis::from(&cols, &ids("cols", "dead")?);
        if self.rows.len() != rows.len() || self.cols.len() != cols.len() {
            return Err(Fail::Op("createSheet: a row or column is listed twice".into()));
        }
        let place = |s: &Sheet, k: &str| -> Res<(u32, u32)> {
            let (r, c) = split_key(k);
            s.rows.find(r).zip(s.cols.find(c)).ok_or_else(|| Fail::Op(format!("createSheet: cell {k} is on no row or column")))
        };
        for (k, v) in pairs(j.get("cells"))? {
            let (r, c) = place(self, k)?;
            self.set_content(r, c, Content::from_json(v)?.as_ref())?;
        }
        for (k, v) in pairs(j.get("formats"))? {
            let (r, c) = place(self, k)?;
            self.formats.set(r, c, Some(&share::format(&v.to_string())?));
        }
        for (k, v) in pairs(j.get("layouts"))? {
            self.layouts.insert(k.clone(), Arc::new(layout_from(v)?));
        }
        for (k, v) in pairs(j.get("rowFlags"))? {
            self.put_flags(k, strings(Some(v))?);
        }
        Ok(())
    }
}

pub fn split_key(k: &str) -> (&str, &str) {
    k.split_once('|').unwrap_or((k, ""))
}

pub fn strings(j: Option<&Json>) -> Result<Vec<Str>, String> {
    let items = j.and_then(Json::arr).ok_or("Expected a list of text")?;
    items.iter().map(|x| x.str().cloned().ok_or_else(|| format!("Expected text: {x}"))).collect()
}
/// `[[key, value], …]`; none if it's left out.
pub fn pairs(j: Option<&Json>) -> Result<Vec<(&Str, &Json)>, String> {
    let Some(j) = j else { return Ok(Vec::new()) };
    let pair = |x: &'_ Json| format!("Expected a pair: {x}");
    j.arr().ok_or("Expected a list of pairs")?.iter().map(|x| x.arr().and_then(|a| Some((a.first()?.str()?, a.get(1)?))).ok_or_else(|| pair(x))).collect()
}

#[derive(Clone, Debug, PartialEq)]
pub struct Pack {
    pub id: Str,
    pub name: Str,
    pub parent: Option<Str>,
}
impl Pack {
    fn from_json(p: &Json) -> Result<(Str, Pack), String> {
        let (Some(id), Some(name)) = (p.text("id"), p.text("name")) else { return Err(format!("Not a pack: {p}")) };
        Ok((id.clone(), Pack { id: id.clone(), name: name.clone(), parent: p.text("parent").cloned() }))
    }
    pub fn to_json(&self) -> Json {
        obj! {"id": &self.id, "name": &self.name, "parent": self.parent.as_ref()}
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Arm {
    pub id: Str,
    pub name: Str,
}
pub fn arms_from(j: &Json) -> Result<Vec<Arm>, String> {
    let arm = |a: &Json| Some(Arm { id: a.text("id")?.clone(), name: a.text("name")?.clone() });
    j.arr().and_then(|a| a.iter().map(arm).collect()).ok_or_else(|| format!("Not experiment arms: {j}"))
}
pub fn arms_json(a: &[Arm]) -> Json {
    a.iter().map(|a| obj! {"id": &a.id, "name": &a.name}).collect::<Vec<_>>().into()
}

/// An experiment (§15.6): arms besides control, which is the base.
#[derive(Clone, Debug, PartialEq)]
pub struct Experiment {
    pub id: Str,
    pub name: Str,
    /// `draft`, `live` or `archived`.
    pub state: Str,
    pub arms: Vec<Arm>,
}
impl Experiment {
    fn from_json(x: &Json) -> Result<(Str, Experiment), String> {
        let (Some(id), Some(name), Some(state), Some(arms)) = (x.text("id"), x.text("name"), x.text("state"), x.get("arms")) else { return Err(format!("Not an experiment: {x}")) };
        Ok((id.clone(), Experiment { id: id.clone(), name: name.clone(), state: state.clone(), arms: arms_from(arms)? }))
    }
    pub fn to_json(&self) -> Json {
        obj! {"id": &self.id, "name": &self.name, "state": &self.state, "arms": arms_json(&self.arms)}
    }
}

#[derive(Clone)]
pub struct Doc {
    pub schema: Arc<Schema>,
    pub packs: IndexMap<Str, Pack>,
    /// In tab order.
    pub sheets: IndexMap<Str, Arc<Sheet>>,
    /// In the order they were made.
    pub experiments: IndexMap<Str, Experiment>,
}

impl Doc {
    /// The experiment an arm is in, and the arm.
    pub fn arm_of(&self, arm: &str) -> Option<(&Experiment, &Arm)> {
        self.experiments.values().find_map(|x| x.arms.iter().find(|a| *a.id == *arm).map(|a| (x, a)))
    }

    /// A document with no sheets yet, from the header of its JSON, at the version it says (core's upgradeDocJson).
    pub fn header(j: &Json) -> Result<Doc, String> {
        let j = upgrade(j)?;
        let list = |k: &str| j.get(k).and_then(Json::arr).cloned().unwrap_or_default();
        let schema = j.get("schema").filter(|s| s.obj().is_some()).ok_or("Not a Sapwood document: it has no schema")?;
        Ok(Doc {
            schema: Arc::new(Schema::new(Schema::filled(schema))),
            packs: list("packs").iter().map(Pack::from_json).collect::<Result<_, _>>()?,
            sheets: IndexMap::new(),
            experiments: list("experiments").iter().map(Experiment::from_json).collect::<Result<_, _>>()?,
        })
    }
    /// The header, with `lines: true` or not.
    pub fn header_json(&self, lines: bool) -> Map {
        let mut m = Map::new();
        m.set("format", "sapwood-doc".into());
        m.set("version", Json::Num(VERSION as f64));
        if lines {
            m.set("lines", true.into());
        }
        m.set("schema", self.schema.json.clone());
        m.set("packs", self.packs.values().map(Pack::to_json).collect::<Vec<_>>().into());
        m.set("experiments", self.experiments.values().map(Experiment::to_json).collect::<Vec<_>>().into());
        m
    }

    /// A whole document's JSON (core's DocJson): version 1's project files, and small ones passed about.
    pub fn from_json(j: &Json) -> Result<Doc, String> {
        let mut doc = Doc::header(j)?;
        for s in j.get("sheets").and_then(Json::arr).ok_or("Not a Sapwood document: it has no sheets")? {
            let mut sheet = sheet_from(s)?;
            sheet.fill(s).map_err(|e| e.message().to_string())?;
            doc.sheets.insert(sheet.id.clone(), Arc::new(sheet));
        }
        Ok(doc)
    }
    pub fn to_json(&self) -> Json {
        let sheet = |s: &Arc<Sheet>| {
            let c = s.contents_json();
            let by_key = |k: &str| {
                let mut v = c.get(k).and_then(Json::arr).cloned().unwrap_or_default();
                let key = |j: &Json| j.arr().and_then(|a| a.first()?.str().cloned()).unwrap_or_else(|| "".into());
                v.sort_by_cached_key(|j| crate::text::JsOrd(key(j)));
                v
            };
            obj! {
                "id": &s.id, "name": &s.name, "pack": &s.pack, "kind": s.kind.name(),
                "rows": c.get("rows").cloned(), "cols": c.get("cols").cloned(),
                "cells": by_key("cells"), "formats": by_key("formats"),
                "layouts": s.layouts_json(true), "rowFlags": s.flags_json(true),
            }
        };
        let mut m = self.header_json(false);
        m.set("sheets", self.sheets.values().map(sheet).collect::<Vec<_>>().into());
        m.into()
    }

    /// Whether two documents are the same (core's docsEqual). Parts that versions share aren't looked at.
    pub fn same(&self, o: &Doc) -> bool {
        // Among one parent's packs, their order is part of the document; under different parents, not.
        let packs = |d: &Doc| {
            let mut m: BTreeMap<Option<Str>, Vec<Pack>> = BTreeMap::new();
            d.packs.values().for_each(|p| m.entry(p.parent.clone()).or_default().push(p.clone()));
            m
        };
        (Arc::ptr_eq(&self.schema, &o.schema) || self.schema.json.same(&o.schema.json))
            && packs(self) == packs(o)
            && self.experiments.values().eq(o.experiments.values())
            && self.sheets.len() == o.sheets.len()
            && self.sheets.values().zip(o.sheets.values()).all(|(a, b)| {
                Arc::ptr_eq(a, b)
                    || (a.id == b.id && a.name == b.name && a.pack == b.pack && a.kind == b.kind)
                        && a.rows.same(&b.rows)
                        && a.cols.same(&b.cols)
                        && a.cells_apart(b).is_empty()
                        && a.formats_apart(b).is_empty()
                        && same_layouts(a, b)
                        && same_flags(a, b)
            })
    }
}

pub fn same_layouts(a: &Sheet, b: &Sheet) -> bool {
    a.layouts.len() == b.layouts.len() && a.layouts.iter().all(|(t, l)| b.layouts.get(t).is_some_and(|m| Arc::ptr_eq(l, m) || l == m))
}
pub fn same_flags(a: &Sheet, b: &Sheet) -> bool {
    Arc::ptr_eq(&a.flags, &b.flags) && a.rows.ids.related(&b.rows.ids) || Json::from(a.flags_json(true)).same(&b.flags_json(true).into())
}

/// A sheet with nothing on it yet, from `{id, name, pack, kind, …}`.
pub fn sheet_from(s: &Json) -> Result<Sheet, String> {
    let bad = || "Not a sheet of a Sapwood document".to_string();
    let t = |k: &str| s.text(k).cloned().ok_or_else(bad);
    Ok(Sheet::new(t("id")?, t("name")?, t("pack")?, Kind::parse(&t("kind")?).ok_or_else(bad)?))
}

/// The version of document this writes (core's DOC_VERSION).
pub const VERSION: u32 = 3;

/// An older document's JSON as VERSION has it; a newer one is refused.
fn upgrade(j: &Json) -> Result<Json, String> {
    if j.text("format").is_none_or(|f| **f != *"sapwood-doc") {
        return Err("Not a Sapwood document".into());
    }
    let shown = |v: &Json| v.str().map_or_else(|| v.to_string(), |s| s.to_string());
    let v = match j.get("version") {
        Some(Json::Num(n)) if n.fract() == 0.0 && *n >= 1.0 => *n,
        v => return Err(format!("Unreadable Sapwood document version: {}", v.map_or("undefined".into(), shown))),
    };
    if v > VERSION as f64 {
        return Err(format!("This Sapwood document is version {}; this Sapwood reads up to version {VERSION}. Use a newer Sapwood.", Json::Num(v)));
    }
    // 2 added the lines form, and changed nothing here. 3 added experiments.
    Ok(if v < 3.0 { j.with("experiments", Vec::new().into()) } else { j.clone() })
}
