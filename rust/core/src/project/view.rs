//! What the web app's grid and panels read (core's api/view.ts): the project without its rows,
//! a sheet's rows a window at a time, the issues in order, and what a cell defines and names.

use super::read::Entity;
use super::refs::refs_with_targets;
use super::version::{Answer, Kinds, Reads, refuse, shown};
use super::{At, Issue};
use crate::doc::{Kind, Sheet};
use crate::formula::book::SheetN;
use crate::formula::engine::{Entry, Key, Place, TimeKind};
use crate::formula::parse::number_to_col;
use crate::formula::time::{show_date, show_duration};
use crate::formula::value::Scalar;
use crate::json::{Json, Map, Str};
use crate::obj;
use crate::resolve::{RowClass, classify};
use std::collections::HashMap;
use std::sync::{Arc, LazyLock};

/// The most rows, and issues, given at once.
pub const ROWS_PAGE: usize = 1000;
const ISSUES_PAGE: usize = 5000;

pub fn level(i: &Issue) -> &'static str {
    if i.warning { "warning" } else { "error" }
}

/// Which issues, and which page of them.
#[derive(Default)]
pub struct IssuesQuery {
    pub offset: usize,
    pub limit: usize,
    pub level: Option<Str>,
    pub sheet: Option<Str>,
}

impl<'v> Reads<'v> {
    pub fn s(&self, n: SheetN) -> &'v Arc<Sheet> {
        self.v.sheets.book.sheet(self.doc(), n)
    }
    pub fn issues_on(&self, p: Place) -> impl Iterator<Item = &'v Issue> {
        self.of().on_row(p).iter().map(|&i| &self.of().issues[i as usize])
    }
    /// A column's position, if it's there.
    pub fn col_pos(&self, n: SheetN, col: &str) -> Option<usize> {
        self.cols(n).pos(self.s(n).cols.ids.find(col)?)
    }

    // -------------------------------------------------------- the outline

    /// The document without its rows, how many there are, and validation's counts.
    pub fn outline(&self) -> Json {
        let doc = self.doc();
        let sheets: Vec<Json> = doc
            .sheets
            .values()
            .map(|s| {
                obj! {
                    "id": &s.id, "name": &s.name, "pack": &s.pack, "kind": s.kind.name(),
                    "rows": obj! {"order": Vec::<Json>::new(), "dead": Vec::<Json>::new()},
                    "cols": obj! {"order": &s.cols.order()[..], "dead": &s.cols.dead_ids()[..]},
                    "cells": Vec::<Json>::new(), "formats": Vec::<Json>::new(), "layouts": s.layouts_json(false),
                }
            })
            .collect();
        let mut shape = doc.header_json(false);
        shape.set("sheets", sheets.into());
        let mut rows = Map::new();
        doc.sheets.values().for_each(|s| rows.set(s.id.clone(), s.rows.live_len().into()));
        let mut types = Map::new();
        self.type_counts().into_iter().for_each(|(t, n)| types.set(t, n.into()));
        obj! {"doc": shape, "rows": rows, "types": types, "validation": self.counts()}
    }
    /// Validation's counts: overall, by sheet, and those on no sheet; each errors, then warnings.
    fn counts(&self) -> Json {
        let mut by: HashMap<Option<SheetN>, [usize; 2]> = HashMap::new();
        for i in &self.of().issues {
            by.entry(i.at.as_ref().map(|a| a.sheet)).or_default()[i.warning as usize] += 1;
        }
        let pair = |c: [usize; 2]| Json::from(vec![c[0].into(), c[1].into()]);
        // By sheet ID: the same whichever order the sheets were numbered in.
        let mut each: Vec<(Str, [usize; 2])> = by.iter().filter_map(|(n, c)| Some((self.s((*n)?).id.clone(), *c))).collect();
        each.sort_by(|a, b| a.0.cmp(&b.0));
        let mut sheets = Map::new();
        for (id, c) in each {
            sheets.set(id, pair(c));
        }
        let (errors, warnings) = self.of().counts();
        obj! {"errors": errors, "warnings": warnings, "sheets": sheets, "project": pair(by.get(&None).copied().unwrap_or_default())}
    }

    // -------------------------------------------------------- rows

    /// Rows `from` on (0-based) of a sheet, `count` at most, as the grid shows them, with their issues.
    pub fn sheet_rows(&self, n: SheetN, from: usize, count: usize) -> Json {
        let live = self.rows(n).live();
        let start = from.min(live.len());
        let end = live.len().min(start.saturating_add(count.min(ROWS_PAGE)));
        let mut kinds = None;
        let rows: Vec<Json> = live[start..end].iter().map(|&r| self.row((n, r), &mut kinds)).collect();
        obj! {"sheet": &self.s(n).id, "from": start, "total": live.len(), "rows": rows}
    }
    pub fn row(&self, p: Place, kinds: &mut Option<Kinds>) -> Json {
        let (n, r) = p;
        let s = self.s(n);
        let mut cells: Vec<Json> = self.cols(n).live().iter().map(|&c| self.cell(s, Key::new(n, r, c), kinds).unwrap_or(Json::Num(0.0))).collect();
        while cells.last().is_some_and(|c| matches!(c, Json::Num(_))) {
            cells.pop();
        }
        let mut row = Map::new();
        row.set("id", s.rows.id(r).into());
        row.set("cells", cells.into());
        if !self.of().on_row(p).is_empty() {
            let mut out = Vec::new();
            for i in self.issues_on(p) {
                let mut one = |col: Option<usize>| out.push(obj! {"col": col.map(|c| c - 1), "level": level(i), "code": i.code, "message": i.message.as_str()});
                match &i.at.as_ref().expect("a row's issue").col {
                    None => one(None),
                    Some(c) => match self.col_pos(n, c) {
                        None => continue, // its column is gone
                        at => one(at),
                    },
                }
                i.also.iter().filter_map(|c| self.col_pos(n, c)).for_each(|c| one(Some(c)));
            }
            row.set("issues", out.into());
        }
        if s.flags.get(&r).is_some_and(|f| f.iter().any(|x| **x == *"keepHere")) {
            row.set("keepHere", true.into());
        }
        if let Some(places) = self.new_in(p) {
            row.set("newIn", places.iter().map(|x| Json::from(x.as_str())).collect::<Vec<_>>().into());
        }
        row.into()
    }
    /// Where an entity with no plain row exists (§15.3), if this is its main row.
    fn new_in(&self, p: Place) -> Option<Vec<String>> {
        let e = self.h.rec(p).filter(|e| e.active && e.cond.is_some())?;
        if self.v.schema.dimensions.is_empty() {
            return None;
        }
        let mut rows = self.h.with_id(&self.v, self.h.id(e)?);
        rows.retain(|x| x.1.active && x.1.ty == e.ty);
        self.main(&rows).filter(|&i| rows[i].0 == p)?;
        super::overrides::rows_where(self.v.schema, &rows.iter().map(|x| x.1.cond.as_deref()).collect::<Vec<_>>())
    }
    /// A cell as the grid shows it; None when it shows nothing.
    fn cell(&self, s: &Sheet, k: Key, kinds: &mut Option<Kinds>) -> Option<Json> {
        let sheets = self.v.sheets;
        let format = s.formats.get(k.row(), k.col());
        let (formula, spilled) = match sheets.entry(s, k) {
            Entry::Formula | Entry::Invalid => (true, false),
            Entry::Spilled(_) => (false, true),
            Entry::Literal(_) => (false, false),
            Entry::None if format.is_some() => (false, false),
            Entry::None => return None,
        };
        let computed = formula || spilled;
        let value = sheets.value(k);
        // A formula's date or duration shows as one (2026-11-14, 1h 5m 30s), not as its serial number.
        let time = if computed && let Scalar::Num(v) = value { kinds.get_or_insert_with(|| self.kinds()).of(k).map(|t| (t, v)) } else { None };
        let text: Str = match time {
            Some((TimeKind::Date, v)) => show_date(v).into(),
            Some((TimeKind::Duration, v)) => show_duration(v).into(),
            None => shown(&value),
        };
        let mut out = Map::new();
        out.set("input", sheets.input(k).into());
        out.set("text", text.into());
        let yes = |out: &mut Map, k: &str, is: bool| {
            if is {
                out.set(k, true.into());
            }
        };
        yes(&mut out, "formula", computed);
        yes(&mut out, "number", matches!(value, Scalar::Num(_)));
        if let Scalar::Bad(e) = &value {
            yes(&mut out, "error", true);
            if let Some(d) = e.detail.as_ref().filter(|d| !d.is_empty()) {
                out.set("why", format!("{} {d}", e.code.text()).into());
            }
        }
        if let Some(f) = format {
            out.set("format", Json::parse(f).expect("a format's JSON"));
        }
        yes(&mut out, "spilled", spilled);
        if computed
            && let Some((a, h, w)) = sheets.spill_area(k)
            && let (Some(x), Some(y)) = (self.cols(k.sheet()).pos(a.col()), self.rows(k.sheet()).pos(a.row()))
        {
            out.set("spill", obj! {"x": x - 1, "y": y - 1, "width": w, "height": h});
        }
        Some(out.into())
    }

    // -------------------------------------------------------- issues

    /// A page of the issues, in the pack tree's order of sheets (those on no sheet first), then down each.
    pub fn issue_rows(&self, q: &IssuesQuery) -> Answer<Json> {
        let sheet = q.sheet.as_ref().map(|s| self.sheet(s)).transpose()?;
        let mut items = Vec::new();
        let mut total = 0;
        for i in self.of().in_order().iter().map(|&i| &self.of().issues[i as usize]) {
            if q.level.as_ref().is_some_and(|l| **l != *level(i)) || (sheet.is_some() && i.at.as_ref().map(|a| a.sheet) != sheet) {
                continue;
            }
            if total >= q.offset && items.len() < q.limit.min(ISSUES_PAGE) {
                items.push(self.issue_row(i));
            }
            total += 1;
        }
        let (errors, warnings) = self.of().counts();
        Ok(obj! {"errors": errors, "warnings": warnings, "total": total, "offset": q.offset, "items": items})
    }
    fn issue_row(&self, i: &Issue) -> Json {
        let at = i.at.as_ref();
        let row = at.and_then(|a| self.rows(a.sheet).pos(a.row));
        let col = at.and_then(|a| self.col_pos(a.sheet, a.col.as_ref()?));
        let entity = at.filter(|a| row.is_some() && self.s(a.sheet).kind == Kind::Data).and_then(|a| {
            let cols = self.cols(a.sheet).live();
            let input = |i: usize| cols.get(i).map(|&c| self.v.sheets.input(Key::new(a.sheet, a.row, c)));
            let RowClass::Entity(t) = classify(self.v.schema, &input(0)?) else { return None };
            Some(match input(1).filter(|id| !id.is_empty()) {
                Some(id) => format!("{t} {id}"),
                None => t.to_string(),
            })
        });
        obj! {"level": level(i), "code": i.code, "message": i.message.as_str(), "sheet": at.map(|a| &self.s(a.sheet).id), "row": row.map(|r| r - 1), "col": col.map(|c| c - 1), "entity": entity}
    }
    /// Validation's counts, and a page of its issues, as the API describes them. `sheet` is a name.
    pub fn validation(&self, q: &IssuesQuery) -> Answer<Json> {
        let sheets: Option<Vec<SheetN>> = match &q.sheet {
            None => None,
            Some(name) => {
                let l: Vec<SheetN> = self.doc().sheets.values().filter(|s| s.name == *name).map(|s| self.v.sheets.book.find(&s.id).expect("a sheet")).collect();
                if l.is_empty() {
                    return refuse("not-found", format!("No sheet called {name}"));
                }
                Some(l)
            }
        };
        let wanted = |i: &Issue| q.level.as_ref().is_none_or(|l| **l == *level(i)) && sheets.as_ref().is_none_or(|l| i.at.as_ref().is_some_and(|a| l.contains(&a.sheet)));
        let mut issues = Vec::new();
        let mut total = 0;
        for i in self.of().issues.iter().filter(|i| wanted(i)) {
            if total >= q.offset && issues.len() < q.limit {
                issues.push(self.issue_json(i));
            }
            total += 1;
        }
        let (errors, warnings) = self.of().counts();
        let next = q.offset + issues.len();
        let out = obj! {"errors": errors, "warnings": warnings, "total": total, "offset": q.offset, "issues": issues};
        Ok(if next < total && q.limit > 0 { out.with("next", next.into()) } else { out })
    }
    pub fn issue_json(&self, i: &Issue) -> Json {
        let mut m = Map::new();
        m.set("level", level(i).into());
        m.set("code", i.code.into());
        m.set("message", i.message.as_str().into());
        if let Some(a) = &i.at {
            m.set("sheet", (&self.s(a.sheet).name).into());
            if let Some(r) = self.rows(a.sheet).pos(a.row) {
                m.set("row", r.into());
                if let Some(c) = a.col.as_ref().and_then(|c| self.col_pos(a.sheet, c)) {
                    m.set("cell", format!("{}{r}", number_to_col(c)).into());
                }
                if let Some(e) = self.entity((a.sheet, a.row)) {
                    m.set("entity", obj! {"type": &e.ty.name, "id": e.id.as_ref()});
                }
            }
        }
        m.into()
    }

    // -------------------------------------------------------- references

    /// Where an ID is defined, then where it's used, in the document's order.
    pub fn refs(&self, id: &str, ty: Option<&str>) -> Json {
        let (definitions, uses) = self.v.uses(self.h, id, ty);
        let mut out = Vec::new();
        for d in definitions {
            let b = self.cols(d.sheet).live().get(1).map(|&c| self.s(d.sheet).cols.id(c).into());
            let owner = format!("{} {}", d.ty.name, d.id.as_ref().expect("its ID"));
            out.extend(self.place_json(&At { col: b, ..d.at() }, "definition", Some(owner), None, d.active));
        }
        for u in uses {
            let owner = u.owner.map(|(t, id)| match id.filter(|id| !id.is_empty()) {
                Some(id) => format!("{t} {id}"),
                None => t.to_string(),
            });
            out.extend(self.place_json(&u.at, if u.formula { "formula" } else { "field" }, owner, u.field, u.active));
        }
        out.into()
    }
    fn place_json(&self, at: &At, kind: &str, owner: Option<String>, field: Option<String>, active: bool) -> Option<Json> {
        let r = self.rows(at.sheet).pos(at.row)?;
        let col = match &at.col {
            Some(c) => Some(self.col_pos(at.sheet, c)?),
            None => None,
        };
        let place = col.map_or_else(|| format!("Row {r}"), |c| format!("{}{r}", number_to_col(c)));
        let s = self.s(at.sheet);
        Some(obj! {"sheet": &s.id, "sheetName": &s.name, "row": r - 1, "col": col.map(|c| c - 1), "where": place, "kind": kind, "owner": owner, "field": field, "active": active})
    }

    /// What a cell, by position (0-based), defines and names, with the type of each ID's entity where the cell says it.
    pub fn ids_at(&self, n: SheetN, row: f64, col: f64) -> Json {
        let at = |x: f64, l: &[u32]| if x >= 0.0 { l.get(x as usize).copied() } else { None };
        let (mut names, mut types): (Vec<Str>, Map) = (Vec::new(), Map::new());
        let answer = |defines: Option<&Str>, names: &[Str], types: Map| obj! {"defines": defines, "names": names, "types": types};
        let Some(r) = at(row, self.rows(n).live()) else { return answer(None, &names, types) };
        let e = self.entity((n, r));
        if let Some(e) = &e
            && col == 1.0
        {
            if let Some(id) = &e.id {
                types.set(id.clone(), (&e.ty.name).into());
            }
            return answer(e.id.as_ref(), &names, types);
        }
        let Some(c) = at(col, self.cols(n).live()) else { return answer(None, &names, types) };
        let input = self.v.sheets.input(Key::new(n, r, c));
        let mut name = |id: Str, ty: Option<Str>| {
            if let Some(t) = ty {
                types.set(id.clone(), t.into());
            }
            if !names.contains(&id) {
                names.push(id);
            }
        };
        // A formula naming an entity as text: ENTITY("Blaster"), or ENTITY("Blaster", "Weapon").
        if input.starts_with('=') {
            static NAMED: LazyLock<regress::Regex> = LazyLock::new(|| regress::Regex::with_flags(r#"ENTITY\(\s*"((?:[^"]|"")+)"\s*(?:,\s*"((?:[^"]|"")*)"\s*)?\)"#, "i").expect("a pattern"));
            for m in NAMED.find_iter(&input) {
                let part = |i: usize| m.group(i).map(|g| input[g].replace("\"\"", "\""));
                name(part(1).expect("an ID").into(), part(2).filter(|t| self.v.schema.types.contains_key(&**t)).map(Str::from));
            }
        }
        let mut named = Vec::new();
        let split = if let Some(e) = &e {
            let col = |l: &&super::read::FieldCol| l.col.n == Some(c);
            let here: Vec<usize> = (0..e.ty.fields.len()).filter(|&i| e.shape.cols[i].iter().any(|l| col(&l))).collect();
            let mut out = Vec::new();
            for i in here {
                let from = named.len();
                if let Some(v) = &e.fields[i].value {
                    refs_with_targets(self.v.schema, v, Some(&e.ty.fields[i].ty), &mut named);
                }
                out.extend(std::iter::repeat_n(e.shape.cols[i].len() > 1, named.len() - from));
            }
            out
        } else {
            for s in self.h.singletons.get(&n).iter().flat_map(|b| &b.0).filter(|s| s.row == r) {
                if let Some(v) = &s.entry.value {
                    refs_with_targets(self.v.schema, v, Some(&s.field.ty), &mut named);
                }
            }
            vec![false; named.len()]
        };
        let typed = input.to_lowercase();
        for ((id, targets), split) in named.into_iter().zip(split) {
            // A split list's cell holds one element: only the IDs typed in it.
            if !split || typed.contains(&id.to_lowercase()) {
                let ty = self.ref_type(&id, &targets);
                name(id, ty);
            }
        }
        answer(None, &names, types)
    }
    /// The type of the entity a ref means, if it's one: of those with the ID, those of a type it may point at (§5.2).
    fn ref_type(&self, id: &str, targets: &Option<Vec<Str>>) -> Option<Str> {
        let mut kinds: Vec<&Str> = self.with_id(id).iter().map(|x| self.h.ty(x.1)).filter(|t| self.v.schema.ref_accepts(targets, t)).collect();
        kinds.dedup();
        kinds.sort();
        kinds.dedup();
        if let [one] = kinds[..] { Some(one.clone()) } else { None }
    }
}

impl Reads<'_> {
    pub fn keeps_here(&self, e: &Entity) -> bool {
        self.s(e.sheet).flags.get(&e.row).is_some_and(|f| f.iter().any(|x| **x == *"keepHere"))
    }
}
