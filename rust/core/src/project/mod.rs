//! The project: the document and its formulas, read as a schema's entities, and validated
//! (core's project/). What's kept between edits is validation's (validate.rs): rows are read
//! again when they're wanted, which is quick.

pub mod condition;
pub mod json_schema;
pub mod overrides;
pub mod read;
pub mod records;
pub mod refs;
pub mod validate;
pub mod values;

use crate::doc::{Doc, Kind, LayoutColumn, Res};
use crate::formula::book::SheetN;
use crate::formula::engine::{Engine, Place};
use crate::formula::parse::number_to_col;
use crate::json::{Json, Map, Str};
use crate::obj;
use crate::op::Op;
use crate::resolve::{Resolved, sheet_layout};
use read::{column_spec, Entity, Entry, Reader, Row, SingletonEntry};
use std::collections::HashMap;
use validate::Held;

/// A cell, or a whole row.
#[derive(Clone, Debug, PartialEq)]
pub struct At {
    pub sheet: SheetN,
    pub row: u32,
    pub col: Option<Str>,
}
#[derive(Clone, Debug, PartialEq)]
pub struct Issue {
    pub warning: bool,
    pub code: &'static str,
    pub message: String,
    pub at: Option<At>,
    /// Other columns of the same row it's about.
    pub also: Vec<Str>,
}
impl Issue {
    pub fn error(code: &'static str, message: String, at: At) -> Issue {
        Issue { warning: false, code, message, at: Some(at), also: Vec::new() }
    }
    pub fn warning(code: &'static str, message: String, at: At) -> Issue {
        Issue { warning: true, ..Issue::error(code, message, at) }
    }
}

/// The document as it is now, its sheets read as they're asked for.
pub struct View<'e> {
    pub eng: &'e Engine,
    pub schema: &'e Resolved,
    /// The sheets with entities or arms' rows, in the document's order.
    pub readers: Vec<Reader<'e>>,
    /// By the sheet's number, its place in `readers`.
    of: HashMap<SheetN, usize>,
}
impl<'e> View<'e> {
    pub fn new(eng: &'e Engine) -> View<'e> {
        let schema = eng.doc.schema.resolved();
        let sheets = eng.doc.sheets.values().filter(|s| s.kind != Kind::Scratch);
        let readers: Vec<Reader> = sheets.map(|s| Reader::new(eng, schema, eng.book.find(&s.id).expect("a sheet"))).collect();
        let of = readers.iter().enumerate().map(|(i, r)| (r.n, i)).collect();
        View { eng, schema, readers, of }
    }
    pub fn reader(&self, n: SheetN) -> Option<&Reader<'e>> {
        self.of.get(&n).map(|&i| &self.readers[i])
    }
    pub fn data(&self) -> impl Iterator<Item = &Reader<'e>> {
        self.readers.iter().filter(|r| r.s.kind == Kind::Data)
    }
    /// The entity on a row, if it holds one.
    pub fn entity(&self, p: Place) -> Option<Entity<'_>> {
        let r = self.reader(p.0)?;
        self.pos(p)?;
        if let Row::Entity(e, _) = r.read(p.1) { Some(e) } else { None }
    }
    fn pos(&self, p: Place) -> Option<usize> {
        self.eng.book.rows(&self.eng.doc, p.0).pos(p.1)
    }
    /// Where a row is in the document, to sort by.
    pub fn order(&self, p: Place) -> (usize, usize) {
        (self.of.get(&p.0).copied().unwrap_or(usize::MAX), self.pos(p).unwrap_or(0))
    }
    fn at_json(&self, at: &At) -> Json {
        let s = self.eng.book.id(at.sheet);
        let row = self.eng.book.line_id(&self.eng.doc, at.sheet, crate::doc::AxisKind::Row, at.row);
        let o = obj! {"sheet": s, "row": row};
        if let Some(c) = &at.col { o.with("col", c.into()) } else { o }
    }
    pub fn issue_json(&self, i: &Issue) -> Json {
        let mut o = obj! {"level": if i.warning { "warning" } else { "error" }, "code": i.code, "message": i.message.as_str()};
        if let Some(at) = &i.at {
            o = o.with("at", self.at_json(at));
        }
        if i.also.is_empty() { o } else { o.with("also", i.also.iter().map(Json::from).collect::<Vec<_>>().into()) }
    }
    fn entry_json(e: &Entry) -> Map {
        let mut m = Map::new();
        if let Some(v) = &e.value {
            m.set("value", v.to_json());
        }
        for (k, yes) in [("formula", e.formula), ("invalid", e.invalid)] {
            if yes {
                m.set(k, true.into());
            }
        }
        m
    }
    /// An entity, as TypeScript's core has it: each of its fields' cells, and what they say.
    pub fn entity_json(&self, e: &Entity) -> Json {
        let mut o = Map::new();
        o.set("type", (&e.ty.name).into());
        o.set("id", e.id.as_ref().map_or(Json::Null, Json::from));
        if let Some(c) = &e.cond {
            o.set("cond", c.into());
        }
        if e.removed {
            o.set("removed", true.into());
        }
        o.set("active", e.active.into());
        o.set("pack", (&self.eng.book.sheet(&self.eng.doc, e.sheet).pack).into());
        o.set("at", self.at_json(&e.at()));
        let mut fields = Map::new();
        for (i, f) in e.ty.fields.iter().enumerate().filter(|x| e.has(x.0)) {
            let mut m = Self::entry_json(&e.fields[i]);
            m.set("cells", e.shape.cols[i].iter().map(|c| Json::from(&c.col.id)).collect::<Vec<_>>().into());
            fields.set(f.name.clone(), m.into());
        }
        o.set("fields", fields.into());
        o.into()
    }
    pub fn singleton_json(&self, s: &SingletonEntry) -> Json {
        let mut m = Map::new();
        m.set("type", (&s.ty).into());
        m.set("path", s.path.iter().map(Json::from).collect::<Vec<_>>().into());
        m.set("active", s.active.into());
        m.set("at", self.at_json(&At { sheet: s.sheet, row: s.row, col: None }));
        Self::entry_json(&s.entry).iter().for_each(|(k, v)| m.set(k.clone(), v.clone()));
        m.into()
    }
    /// Which columns hold a type's fields on a sheet, its translations and its overrides: `[{col, at, field}]`, `at` its letter.
    pub fn layout_json(&self, n: SheetN, ty: &str) -> Option<Json> {
        let (r, t) = (self.reader(n)?, self.schema.types.get(ty)?);
        let overlays = r.s.layouts.get(ty).into_iter().flat_map(|l| l.iter()).filter(|c| c.is_overlay()).cloned();
        let cols = self.eng.book.cols(&self.eng.doc, n);
        let mut all: Vec<(usize, LayoutColumn)> = sheet_layout(self.schema, r.s, ty).into_iter().chain(overlays).filter_map(|c| Some((cols.pos(r.s.cols.ids.find(&c.col)?)?, c))).collect();
        all.sort_by_key(|x| x.0);
        Some(all.iter().map(|(at, c)| obj! {"col": &c.col, "at": number_to_col(*at), "field": column_spec(self.schema, t, c)}).collect::<Vec<_>>().into())
    }
    /// Every entity and singleton's field, in the document's order.
    pub fn projection(&self) -> Json {
        let (mut entities, mut singletons) = (Vec::new(), Vec::new());
        for r in self.data() {
            for &row in r.rows() {
                if let Row::Entity(e, _) = r.read(row) {
                    entities.push(self.entity_json(&e));
                }
            }
            singletons.extend(r.singletons().0.iter().map(|s| self.singleton_json(s)));
        }
        obj! {"entities": entities, "singletons": singletons}
    }
}

/// A project's document, its formulas, and what validation keeps of it.
pub struct Project {
    pub eng: Engine,
    held: Option<Held>,
}
impl Project {
    pub fn new(doc: Doc) -> Project {
        let mut eng = Engine::new(doc);
        eng.follow_reads();
        eng.flush();
        Project { eng, held: None }
    }
    /// Apply ops, all or none: what undoes them.
    pub fn apply(&mut self, ops: &[Op]) -> Res<Vec<Op>> {
        let back = self.eng.apply(ops);
        self.eng.flush();
        back
    }
    /// Validation's records, brought up to date.
    pub fn held(&mut self) -> (&Engine, &Held) {
        self.eng.flush();
        let changes = self.eng.take_reads();
        validate::update(&self.eng, &mut self.held, changes);
        (&self.eng, self.held.as_ref().expect("held"))
    }
    /// What's wrong, in the order it's shown.
    pub fn validate(&mut self) -> Vec<Issue> {
        let (eng, held) = self.held();
        validate::issues(&View::new(eng), held)
    }
    pub fn view(&mut self) -> View<'_> {
        self.eng.flush();
        View::new(&self.eng)
    }
}
