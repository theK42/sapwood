//! A type's entities, as the web app's entity page and type view show them (core's
//! api/entities.ts): a page of them, searched by ID or sheet; the type view's columns and rows;
//! and where a new one goes in a pack.

use super::overrides::main_row;
use super::read::column_spec;
use super::records::{NONE, Rec};
use super::version::{Answer, OfType, Reads, refuse, tree_order};
use super::view::ROWS_PAGE;
use crate::doc::Kind;
use crate::formula::book::SheetN;
use crate::formula::engine::Place;
use crate::json::{Json, Map, Str};
use crate::obj;
use crate::resolve::{Type, sheet_layout};
use crate::text::js_trim;
use std::collections::{HashMap, HashSet};

/// The most entities a page lists.
const MAX_PAGE: usize = 5000;

impl<'v> Reads<'v> {
    /// An entity type, not a singleton.
    fn entity_type(&self, name: &str) -> Answer<&'v Type> {
        match self.v.schema.types.get(name).filter(|t| !t.singleton) {
            Some(t) => Ok(t),
            None => refuse("not-found", format!("No entity type {name}")),
        }
    }
    /// The sheets with entities of a type, in the pack tree's order, with their rows.
    fn type_sheets(&self, name: &str) -> Vec<(SheetN, &'v OfType)> {
        let Some(ty) = self.h.types.find(name) else { return Vec::new() };
        let all = self.of().entities();
        tree_order(self.v.sheets).into_iter().filter_map(|n| Some((n, all.get(&n)?.get(&ty)?))).collect()
    }

    /// A type's entities, commented-out ones too, with their issue counts: those whose ID or sheet holds the search text.
    pub fn entity_list(&self, name: &str, search: &str, offset: usize, limit: usize) -> Answer<Json> {
        self.entity_type(name)?;
        let sheets = self.type_sheets(name);
        let search = js_trim(search).to_lowercase();
        let limit = limit.min(MAX_PAGE);
        let rec = |p: Place| self.h.rec(p).expect("its record");
        // Override rows (§15.3): each entity once, by its main row, with its other rows' issues.
        let mut layers: HashMap<Place, Place> = HashMap::new();
        if !self.v.schema.dimensions.is_empty() {
            let places = || sheets.iter().flat_map(|(n, t)| t.rows.iter().map(move |r| (*n, r.0)));
            let low = |r: &Rec| self.h.ids.low[r.id as usize];
            let mut by: HashMap<u32, Vec<(Place, &Rec)>> = places().map(rec).filter(|r| r.cond.is_some() && r.id != NONE).map(|r| (low(r), Vec::new())).collect();
            if !by.is_empty() {
                for p in places() {
                    let r = rec(p);
                    if let Some(l) = if r.id == NONE { None } else { by.get_mut(&low(r)) } {
                        l.push((p, r));
                    }
                }
                for l in by.values() {
                    let main = main_row(self.v.schema, &l.iter().map(|x| (x.1.active, x.1.cond.as_deref())).collect::<Vec<_>>()).expect("a main row");
                    layers.extend(l.iter().enumerate().filter(|(i, x)| *i != main && x.1.cond.is_some()).map(|(_, x)| (x.0, l[main].0)));
                }
            }
        }
        // Issue counts, from the issues (few) rather than the rows (many).
        let mut counts: HashMap<Place, [usize; 2]> = HashMap::new();
        for (n, _) in &sheets {
            for (&row, l) in self.of().by_row(*n).into_iter().flatten() {
                let c = counts.entry(layers.get(&(*n, row)).copied().unwrap_or((*n, row))).or_default();
                l.iter().for_each(|&i| c[self.of().issues[i as usize].warning as usize] += 1);
            }
        }
        let matching: HashSet<u32> = if search.is_empty() { HashSet::new() } else { self.h.ids.lows.holding(&search, |low, _| Some(low)).into_iter().collect() };
        let mut items = Vec::new();
        let mut total = 0;
        for (n, t) in &sheets {
            let place = self.place(*n);
            let all = search.is_empty() || place.to_lowercase().contains(&search);
            if all && layers.is_empty() && (total + t.rows.len() <= offset || items.len() >= limit) {
                total += t.rows.len(); // none of these are on the page
                continue;
            }
            for &(row, pos) in &t.rows {
                let p = (*n, row);
                let r = rec(p);
                if layers.contains_key(&p) || (!all && (r.id == NONE || !matching.contains(&self.h.ids.low[r.id as usize]))) {
                    continue;
                }
                if total >= offset && items.len() < limit {
                    let [errors, warnings] = counts.get(&p).copied().unwrap_or_default();
                    items.push(obj! {"id": self.h.id(r), "at": self.row_at(p), "rowPos": pos as usize, "where": place.as_str(), "active": r.active, "errors": errors, "warnings": warnings});
                }
                total += 1;
            }
        }
        Ok(obj! {"total": total, "offset": offset, "items": items})
    }

    /// A type view's columns, after the sheet and ID: its fields, then any other column a sheet's layout gives it; and where each sheet has them.
    pub fn type_view(&self, name: &str) -> Answer<Json> {
        let t = self.entity_type(name)?;
        let mut specs: Vec<String> = t.fields.iter().map(|f| f.name.to_string()).collect();
        let (mut total, mut counts) = (0, [0, 0]);
        let mut sheets = Vec::new();
        for (n, of) in self.type_sheets(name) {
            if let Some(m) = self.of().by_row(n) {
                for i in of.rows.iter().filter_map(|r| m.get(&r.0)).flatten() {
                    counts[self.of().issues[*i as usize].warning as usize] += 1;
                }
            }
            let mut cols = Map::new();
            // A column once, where it was first listed, as what it was listed for last.
            let mut at: Vec<(Str, String)> = Vec::new();
            for (col, spec) in self.columns(n, t) {
                match at.iter_mut().find(|x| x.0 == col) {
                    Some(x) => x.1 = spec,
                    None => at.push((col, spec)),
                }
            }
            for (col, spec) in at {
                let Some(c) = self.col_pos(n, &col) else { continue };
                cols.set(spec.as_str(), (c - 1).into());
                if !specs.contains(&spec) {
                    specs.push(spec);
                }
            }
            sheets.push(obj! {"sheet": &self.s(n).id, "count": of.rows.len(), "cols": cols});
            total += of.rows.len();
        }
        let specs: Vec<Json> = specs.into_iter().map(Json::from).collect();
        Ok(obj! {"type": name, "specs": specs, "total": total, "errors": counts[0], "warnings": counts[1], "sheets": sheets})
    }
    /// The columns holding a type's fields on a sheet, then its translations and overrides there, each as it's written.
    fn columns(&self, n: SheetN, t: &Type) -> Vec<(Str, String)> {
        let (schema, r) = (self.v.schema, self.v.reader(n).expect("its sheet"));
        let shape = r.shape(schema.types.get_index_of(&t.name).expect("a type"));
        let mut out: Vec<(Str, String)> = sheet_layout(schema, r.s, &t.name).iter().filter_map(|c| Some((c.col.clone(), column_spec(schema, t, c)?))).collect();
        out.extend(shape.translations.iter().map(|c| (c.col.id.clone(), format!("{}@{}", c.def.name, c.locale))));
        out.extend(shape.overrides.iter().map(|c| (c.col.id.clone(), format!("{}@{}", c.def.name, c.text))));
        out
    }

    /// Rows `from` on (0-based) of a type view: each entity's row as its sheet shows it.
    pub fn type_rows(&self, name: &str, from: usize, count: usize) -> Answer<Json> {
        self.entity_type(name)?;
        let sheets = self.type_sheets(name);
        let total: usize = sheets.iter().map(|s| s.1.rows.len()).sum();
        let start = from.min(total);
        let mut kinds = None;
        let all = sheets.iter().flat_map(|(n, t)| t.rows.iter().map(move |r| (*n, *r)));
        let rows: Vec<Json> = all
            .skip(start)
            .take(count.min(ROWS_PAGE))
            .map(|(n, (row, pos))| {
                let active = self.h.rec((n, row)).is_some_and(|r| r.active);
                obj! {"sheet": &self.s(n).id, "rowPos": pos as usize, "active": active, "row": self.row((n, row), &mut kinds)}
            })
            .collect();
        Ok(obj! {"from": start, "total": total, "rows": rows})
    }

    /// Where a new entity of a type goes in a pack (§9.3): the sheet to use, or the ones to pick from.
    pub fn placing(&self, name: &str, pack: &str) -> Answer<Json> {
        self.entity_type(name)?;
        let doc = self.doc();
        if !doc.packs.contains_key(pack) && doc.arm_of(pack).is_none() {
            return refuse("not-found", format!("No pack {pack}"));
        }
        let ty = self.h.types.find(name);
        let all = self.of().entities();
        let has = |n: SheetN| ty.is_some_and(|t| all.get(&n).is_some_and(|m| m.contains_key(&t)));
        let here = || doc.sheets.values().filter(|s| *s.pack == *pack);
        let sheets: Vec<&Str> = here().filter(|s| s.kind == Kind::Data && has(self.v.sheets.book.find(&s.id).expect("a sheet"))).map(|s| &s.id).collect();
        let called = |id: &Str| &doc.sheets[id].name;
        let named = here().find(|s| *s.name == *name);
        let named = named.map_or_else(|| obj! {"name": name, "exists": false}, |s| obj! {"name": name, "exists": true, "id": &s.id});
        let default = if let [one] = sheets[..] { called(one).clone() } else { name.into() };
        let list: Vec<Json> = sheets.iter().map(|id| obj! {"id": *id, "name": called(id)}).collect();
        Ok(obj! {"sheets": list, "typeNamed": named, "default": default, "pick": sheets.len() > 1})
    }
}
