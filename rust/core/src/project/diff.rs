//! What changed between two states of a project (DESIGN §8.7; core's project/diff.ts): schema
//! definitions and fields; and on each sheet, entities added, removed, commented out or back, and
//! their fields before and after; other cells by address; and rows, columns and formats.
//!
//! Versions of a sheet share what neither has changed, so only what they don't is read. No formulas
//! are worked out.

use super::read::column_spec;
use super::write::columns::{override_columns, translation_columns};
use crate::axis::Axis;
use crate::doc::{Doc, Kind, Sheet, same_format};
use crate::formula::bind;
use crate::formula::book::{Book, SheetN};
use crate::formula::js;
use crate::formula::parse::number_to_col;
use crate::grid::Slot;
use crate::json::{Json, Map, Str};
use crate::obj;
use crate::op::Op;
use crate::reconcile::longest_rising;
use crate::resolve::{FieldType, RowClass, read_row, sheet_layout};
use crate::schema::{Schema, same_value};
use indexmap::{IndexMap, IndexSet};
use std::collections::{HashMap, HashSet};

/// A state, with names for its sheets to show formulas by.
struct State<'a> {
    doc: &'a Doc,
    book: Book,
}
/// A sheet in a state, with its live rows' and columns' positions, from 0, by ID.
struct Side<'a> {
    of: &'a State<'a>,
    n: SheetN,
    s: &'a Sheet,
    rows: HashMap<&'a str, usize>,
    cols: HashMap<&'a str, usize>,
    col_ids: Vec<&'a str>,
}
fn positions(a: &Axis) -> HashMap<&str, usize> {
    a.iter_live().enumerate().map(|(i, n)| (a.id(n), i)).collect()
}
impl<'a> State<'a> {
    fn side(&'a self, id: &str) -> Option<Side<'a>> {
        let s = &**self.doc.sheets.get(id)?;
        Some(Side { of: self, n: self.book.find(id)?, s, rows: positions(&s.rows), cols: positions(&s.cols), col_ids: s.cols.iter_live().map(|c| s.cols.id(c)).collect() })
    }
}
impl Side<'_> {
    fn live(&self, r: &str, c: &str) -> bool {
        self.rows.contains_key(r) && self.cols.contains_key(c)
    }
    fn at(&self, r: &str, c: &str) -> Option<(u32, u32)> {
        if self.live(r, c) { self.s.rows.ids.find(r).zip(self.s.cols.ids.find(c)) } else { None }
    }
    /// What's in a cell as it's typed; nothing where it isn't there.
    fn input(&self, r: &str, c: &str) -> String {
        let Some((row, col)) = self.at(r, c) else { return String::new() };
        match self.s.cells.get(row, col) {
            None | Some(Slot::Blank) => String::new(),
            Some(Slot::Num(n)) => js::show(n),
            Some(Slot::Bool(b)) => if b { "TRUE" } else { "FALSE" }.into(),
            Some(Slot::Text(t)) => bind::typed_text(t),
            Some(Slot::Formula(..) | Slot::Bad(_)) => bind::formula_text(self.of.doc, &self.of.book, self.n, row, col).unwrap_or_default(),
        }
    }
    /// The entity on a row: its type, and whether it's active.
    fn entity(&self, r: &str) -> Option<(Str, bool)> {
        self.rows.get(r)?;
        let row = read_row(self.of.doc.schema.resolved(), &self.input(r, self.col_ids.first()?));
        if let RowClass::Entity(t) = row.class { Some((t, row.active)) } else { None }
    }
}

/// The sheets ops may change: every one they name; None (any) if one renames something cells may name.
pub fn sheets_touched(ops: &[Op]) -> Option<HashSet<Str>> {
    let mut out = HashSet::new();
    for op in ops {
        match op {
            Op::RenameId { .. } | Op::RenameType { .. } | Op::RenameField { .. } | Op::RenameEnumMember { .. } => return None,
            Op::CreateSheet { sheet, .. } => drop(out.insert(sheet.clone())),
            op => out.extend(op.sheet().cloned()),
        }
    }
    Some(out)
}

/// `only`: the sheets that may have changed; None for any. `limit`: at most this many entities and cells
/// of each sheet, `more` saying how many more.
pub fn diff(before: &Doc, after: &Doc, only: Option<&HashSet<Str>>, limit: Option<usize>) -> Json {
    let (a, b) = (State { doc: before, book: Book::new(before) }, State { doc: after, book: Book::new(after) });
    let ids: IndexSet<&Str> = after.sheets.keys().chain(before.sheets.keys()).filter(|id| only.is_none_or(|o| o.contains(*id))).collect();
    let sheets: Vec<Json> = ids.into_iter().filter_map(|id| diff_sheet(a.side(id), b.side(id), limit)).collect();
    obj! {"schema": diff_schema(&before.schema, &after.schema), "sheets": sheets}
}

fn axis_diff(a: Option<&Axis>, b: &Axis) -> (Json, bool) {
    let x: Vec<&str> = a.into_iter().flat_map(|a| a.iter_live().map(|n| a.id(n))).collect();
    let pos = positions(b);
    let seq: Vec<usize> = x.iter().filter_map(|id| pos.get(id).copied()).collect();
    let moved = if seq.is_sorted() { 0 } else { seq.len() - longest_rising(&seq).len() };
    let (added, removed) = (pos.len() - seq.len(), x.len() - seq.len());
    (obj! {"added": added, "removed": removed, "moved": moved}, added + removed + moved > 0)
}

fn diff_sheet(a: Option<Side>, b: Option<Side>, limit: Option<usize>) -> Option<Json> {
    let Some(b) = b else {
        let s = a?.s;
        let none = || obj! {"added": 0, "removed": 0, "moved": 0};
        return Some(obj! {"sheet": &s.id, "name": &s.name, "status": "removed", "entities": Vec::<Json>::new(), "cells": Vec::<Json>::new(), "rows": none(), "cols": none(), "formats": 0});
    };
    let gone = Sheet::new(b.s.id.clone(), b.s.name.clone(), b.s.pack.clone(), b.s.kind);
    let was = a.as_ref().map_or(&gone, |a| a.s);
    let live0 = |r: &str, c: &str| a.as_ref().is_some_and(|a| a.live(r, c));

    // Rows and columns that came, went, or were deleted or brought back: their cells changed with them.
    let apart = |x: &HashMap<&str, usize>, y: &HashMap<&str, usize>| -> Vec<Str> { x.keys().filter(|k| !y.contains_key(*k)).map(|k| Str::from(*k)).collect() };
    let none = HashMap::new();
    let (rows0, cols0) = a.as_ref().map_or((&none, &none), |a| (&a.rows, &a.cols));
    let (rows_gone, rows_new, cols_gone, cols_new) = (apart(rows0, &b.rows), apart(&b.rows, rows0), apart(cols0, &b.cols), apart(&b.cols, cols0));
    let mut cells: IndexSet<(Str, Str)> = was.cells_apart(b.s).into_iter().collect();
    let mut formats: IndexSet<(Str, Str)> = was.formats_apart(b.s).into_iter().collect();
    for s in [was, b.s] {
        for r in rows_gone.iter().chain(&rows_new) {
            let Some(n) = s.rows.ids.find(r) else { continue };
            cells.extend(s.cells.in_row(n).map(|(c, _)| (r.clone(), s.cols.id(c).into())));
            formats.extend(s.formats.in_row(n).map(|(c, _)| (r.clone(), s.cols.id(c).into())));
        }
        for c in cols_gone.iter().chain(&cols_new) {
            let Some(n) = s.cols.ids.find(c) else { continue };
            cells.extend(s.cells.in_col(n).map(|(r, _)| (s.rows.id(r).into(), c.clone())));
            formats.extend(s.formats.in_col(n).map(|(r, _)| (s.rows.id(r).into(), c.clone())));
        }
    }
    // Changed as they show: one that's on a deleted row or column shows nothing.
    let mut by_row: HashMap<Str, Vec<Str>> = HashMap::new();
    for (r, c) in cells {
        let x = live0(&r, &c).then(|| was.content_at(&r, &c)).flatten();
        let y = b.live(&r, &c).then(|| b.s.content_at(&r, &c)).flatten();
        if !crate::doc::Content::same(x.as_ref(), y.as_ref()) {
            by_row.entry(r).or_default().push(c);
        }
    }
    formats.retain(|(r, c)| {
        let x = if live0(r, c) { was.format_at(r, c) } else { None };
        let y = if b.live(r, c) { b.s.format_at(r, c) } else { None };
        !same_format(x, y)
    });
    for r in rows_new.into_iter().chain(rows_gone) {
        by_row.entry(r).or_default(); // with nothing in them, they still count as rows
    }

    // Down the sheet as it is, each row that's gone after the one it was at.
    let mut order: Vec<(Str, Vec<Str>)> = by_row.into_iter().collect();
    order.sort_by_cached_key(|(r, _)| b.rows.get(&**r).map_or_else(|| rows0[&**r] * 2 + 1, |i| i * 2));
    let mut specs: HashMap<Str, IndexMap<Str, String>> = HashMap::new();
    let mut entities: Vec<Json> = Vec::new();
    let mut others: Vec<(usize, usize, Json)> = Vec::new();
    for (r, changed) in order {
        let (is, had) = if b.s.kind == Kind::Data { (b.entity(&r), a.as_ref().and_then(|a| a.entity(&r))) } else { (None, None) };
        if is.is_some() || had.is_some() {
            entities.extend(entity_diff(a.as_ref(), &b, &r, changed, had, is, &mut specs));
            continue;
        }
        let at1 = b.rows.get(&*r);
        for c in changed {
            let row = at1.copied().unwrap_or_else(|| rows0[&*r]);
            let Some(&col) = (if at1.is_some() { b.cols.get(&*c) } else { cols0.get(&*c) }) else { continue };
            let before = a.as_ref().map_or(String::new(), |a| a.input(&r, &c));
            let mut x = obj! {"where": format!("{}{}", number_to_col(col + 1), row + 1), "row": row, "col": col, "before": before, "after": b.input(&r, &c)};
            if at1.is_none() {
                x = x.with("removed", true.into());
            }
            others.push((row, col, x));
        }
    }
    others.sort_by_key(|x| (x.0, x.1));
    let mut cells: Vec<Json> = others.into_iter().map(|x| x.2).collect();

    let (rows, rows_moved) = axis_diff(a.as_ref().map(|a| &a.s.rows), &b.s.rows);
    let (cols, cols_moved) = axis_diff(a.as_ref().map(|a| &a.s.cols), &b.s.cols);
    let renamed = a.as_ref().map(|a| &a.s.name).filter(|n| **n != b.s.name);
    if a.is_some() && entities.is_empty() && cells.is_empty() && formats.is_empty() && renamed.is_none() && !rows_moved && !cols_moved {
        return None;
    }
    let n = entities.len() + cells.len();
    if let Some(limit) = limit {
        entities.truncate(limit);
        cells.truncate(limit - entities.len());
    }
    let more = n - entities.len() - cells.len();
    let mut d = Map::new();
    d.set("sheet", (&b.s.id).into());
    d.set("name", (&b.s.name).into());
    d.set("status", if a.is_some() { "changed" } else { "added" }.into());
    if let Some(from) = renamed {
        d.set("renamedFrom", from.into());
    }
    d.set("entities", entities.into());
    d.set("cells", cells.into());
    d.set("rows", rows);
    d.set("cols", cols);
    d.set("formats", formats.len().into());
    if more > 0 {
        d.set("more", more.into());
    }
    Some(d.into())
}

/// An entity's change; None if nothing shows.
fn entity_diff(a: Option<&Side>, b: &Side, r: &str, changed: Vec<Str>, was: Option<(Str, bool)>, is: Option<(Str, bool)>, specs: &mut HashMap<Str, IndexMap<Str, String>>) -> Option<Json> {
    let id = |s: &Side| s.col_ids.get(1).map_or(String::new(), |c| s.input(r, c));
    let id0 = a.filter(|_| was.is_some()).map_or(String::new(), id);
    let Some((ty, active)) = is else {
        return Some(obj! {"type": was?.0, "id": id0, "change": "removed", "row": Json::Null, "fields": Vec::<Json>::new()});
    };
    let id1 = id(b);
    let specs = specs.entry(ty.clone()).or_insert_with(|| {
        let schema = b.of.doc.schema.resolved();
        let Some(t) = schema.types.get(&ty) else { return IndexMap::new() };
        let layout = sheet_layout(schema, b.s, &ty).into_iter().chain(translation_columns(schema, b.s, &ty)).chain(override_columns(schema, b.s, &ty));
        layout.filter_map(|c| Some((c.col.clone(), column_spec(schema, t, &c)?))).collect()
    });
    let col = |c: &str| Json::from(b.cols.get(c).copied());
    let field = |name: &str, c: &str, before: String| obj! {"name": name, "col": col(c), "before": before, "after": b.input(r, c)};
    let row = b.rows.get(r).copied();
    let Some((ty0, active0)) = was else {
        let fields: Vec<Json> = specs.iter().map(|(c, name)| field(name, c, String::new())).filter(|f| f.text("after").is_some_and(|t| !t.is_empty())).collect();
        return Some(obj! {"type": &ty, "id": id1, "change": "added", "row": row, "fields": fields});
    };
    let mut fields: Vec<(usize, Json)> = Vec::new();
    for c in changed.iter().filter(|c| !b.col_ids.iter().take(2).any(|x| **x == ***c)) {
        let at = b.cols.get(&**c).copied().unwrap_or(0);
        let name = specs.get(c).cloned().unwrap_or_else(|| format!("column {}", number_to_col(at + 1)));
        fields.push((at, field(&name, c, a.map_or(String::new(), |a| a.input(r, c)))));
    }
    fields.sort_by_key(|f| f.0);
    let mut fields: Vec<Json> = fields.into_iter().map(|f| f.1).collect();
    let change = match (active0, active) {
        (true, false) => "commented out",
        (false, true) => "uncommented",
        _ => "changed",
    };
    if ty0 != ty {
        fields.insert(0, obj! {"name": "type", "col": 0, "before": ty0, "after": &ty});
    }
    if change == "changed" && fields.is_empty() && id0 == id1 {
        return None;
    }
    let mut d = obj! {"type": &ty, "id": &*id1, "change": change};
    if id0 != id1 {
        d = d.with("renamedFrom", id0.into());
    }
    Some(d.with("row", row.into()).with("fields", fields.into()))
}

// ------------------------------------------------------------ schema

fn label(s: &Schema, id: &str) -> String {
    let n = &s.nodes()[id];
    let name = n.def.get("name").filter(|v| !matches!(v, Json::Null)).map(|v| v.str().map_or_else(|| v.to_string(), |t| t.to_string()));
    let name = name.unwrap_or_else(|| if *n.parent == *"settings" { "settings".into() } else { id.into() });
    if s.has(&n.parent) { format!("{}.{name}", label(s, &n.parent)) } else { name }
}
fn kind(s: &Schema, id: &str) -> &'static str {
    let p = &s.nodes()[id].parent;
    if s.has(p) {
        return "field";
    }
    match &**p {
        "types" => "type",
        "traits" => "trait",
        "structs" => "struct",
        "unions" => "union",
        "enums" => "enum",
        "rules" => "rule",
        _ => "definition",
    }
}
fn show(key: &str, v: Option<&Json>) -> String {
    match v {
        None | Some(Json::Null) => "none".into(),
        Some(v @ (Json::Obj(_) | Json::Arr(_))) if key == "type" => FieldType::from_json(Some(v)).text(),
        Some(Json::Str(t)) => t.to_string(),
        Some(v) => v.to_string(),
    }
}
fn diff_schema(a: &Schema, b: &Schema) -> Vec<Json> {
    let mut out: Vec<String> = Vec::new();
    out.extend(b.nodes().keys().filter(|id| !a.has(id)).map(|id| format!("{} {} added", kind(b, id), label(b, id))));
    out.extend(a.nodes().keys().filter(|id| !b.has(id)).map(|id| format!("{} {} removed", kind(a, id), label(a, id))));
    for (id, n) in b.nodes() {
        let Some(o) = a.node(id) else { continue };
        let keys: IndexSet<&Str> = [&o.def, &n.def].into_iter().filter_map(Json::obj).flat_map(Map::iter).map(|x| x.0).filter(|k| !["id", "fields"].contains(&&***k)).collect();
        for k in keys {
            let (x, y) = (o.def.get(k), n.def.get(k));
            let set = |v: Option<&Json>| v.filter(|v| !matches!(v, Json::Null)).cloned();
            if same_value(set(x).as_ref(), set(y).as_ref()) {
                continue;
            }
            out.push(if k.as_ref() == "name" {
                format!("{} {} renamed to {}", kind(b, id), label(a, id), y.map_or("undefined".into(), |v| v.str().map_or_else(|| v.to_string(), |t| t.to_string())))
            } else {
                format!("{}: {k} {} → {}", label(b, id), show(k, x), show(k, y))
            });
        }
    }
    out.iter().map(|l| l.as_str().into()).collect()
}
