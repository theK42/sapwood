//! Suggested moves down the pack tree (DESIGN §7.4, core's api/suggest.ts): entities used only from
//! one branch of the tree could live lower, in the lowest pack every user still reaches. A user is
//! an entity whose ref names it, or a formula that reads its row, names it with ENTITY("id"), or
//! reads its type with ENTITIES("Type"). Entities nothing uses aren't suggested, nor ones whose row
//! is marked "don't suggest moving".

use super::read::Entity;
use super::records::{NONE, Rec};
use super::refs::refs_with_targets;
use super::version::Reads;
use crate::doc::{Content, Doc};
use crate::formula::book::{SheetN, ancestors, can_reach, pack_name};
use crate::formula::engine::Place;
use crate::formula::parse::number_to_col;
use crate::grid::Slot;
use crate::json::{Json, Str};
use crate::lines::each;
use crate::obj;
use indexmap::IndexSet;
use std::collections::HashMap;

pub struct Suggestion {
    pub id: Str,
    pub ty: Str,
    /// Pack IDs.
    pub from: Str,
    pub to: Str,
    /// Who uses it: entity IDs, and formula cells as `Sheet!A1`.
    pub used_by: IndexSet<Str>,
}
impl Suggestion {
    pub fn to_json(&self, doc: &Doc) -> Json {
        let few: Vec<Json> = self.used_by.iter().take(5).map(Json::from).collect();
        obj! {"id": &self.id, "type": &self.ty, "from": pack_name(doc, &self.from), "to": pack_name(doc, &self.to), "usedBy": few, "uses": self.used_by.len()}
    }
}

/// What a formula reads of entities.
enum Hit {
    Row(SheetN, u32),
    /// From one row's position to another's.
    Rows(SheetN, usize, usize),
    Id(Str),
    Type(Str),
}

/// Things used, each by the packs its users are in, and who they are.
#[derive(Default, Clone)]
struct Users {
    packs: IndexSet<Str>,
    names: IndexSet<Str>,
}

/// The lowest pack every one of these reaches: their common ancestor (or one of them).
fn lowest_common(doc: &Doc, packs: &IndexSet<Str>) -> Str {
    let lists: Vec<Vec<Str>> = packs.iter().map(|p| ancestors(doc, p)).collect();
    lists[0].iter().find(|a| lists.iter().all(|l| l.contains(a))).expect("the root, at least").clone()
}

impl<'v> Reads<'v> {
    /// Suggested moves, in the order the entities are in the project: of those in a pack and its sub-packs, if one's given.
    pub fn suggestions(&self, within: Option<&str>) -> Vec<Suggestion> {
        let doc = self.doc();
        // Active entities, override rows moving with theirs (§15.3).
        let mut all: Vec<(Place, &Rec)> = Vec::new();
        for r in self.v.data() {
            let rows = r.rows().iter().map(|&row| (r.n, row)).filter_map(|p| Some((p, self.h.rec(p)?)));
            all.extend(rows.filter(|(p, e)| e.active && e.id != NONE && self.is_main(*p, e)));
        }
        let mut by_id: HashMap<&str, usize> = HashMap::with_capacity(all.len());
        for (i, (_, e)) in all.iter().enumerate() {
            by_id.entry(self.h.id(e).expect("an ID")).or_insert(i);
        }
        let by_row: HashMap<Place, usize> = all.iter().enumerate().map(|(i, x)| (x.0, i)).collect();
        let mut users: HashMap<usize, Users> = HashMap::new();
        let mut add = |i: usize, pack: &Str, name: &Str| {
            let u = users.entry(i).or_default();
            u.packs.insert(pack.clone());
            u.names.insert(name.clone());
        };

        // Refs from entities (commented-out ones keep their data, but don't count).
        let pieces: Vec<&[(Place, &Rec)]> = all.chunks(2048).collect();
        let found: Vec<Vec<(usize, usize)>> = each(&pieces, |l| {
            let mut out = Vec::new();
            for (p, rec) in *l {
                let e = self.entity(*p).expect("its entity");
                let id = self.h.id(rec).expect("an ID");
                let i = by_row[p];
                for to in refs_in(self, &e).iter().filter(|r| *r.0 != *id) {
                    out.extend(by_id.get(&*to.0).map(|&t| (t, i)));
                }
            }
            out
        });
        for (to, from) in found.into_iter().flatten() {
            let (p, rec) = all[from];
            add(to, &self.s(p.0).pack, &self.h.id(rec).expect("an ID").into());
        }

        // Formulas: the rows they read, and the IDs and types they name.
        for s in doc.sheets.values() {
            let n = self.v.sheets.book.find(&s.id).expect("a sheet");
            let cells: Vec<(u32, u32)> = s.cells.iter().filter(|x| matches!(x.2, Slot::Formula(..))).map(|x| (x.0, x.1)).collect();
            let pieces: Vec<&[(u32, u32)]> = cells.chunks(2048).collect();
            let hits: Vec<Vec<(u32, u32, Vec<Hit>)>> = each(&pieces, |l| {
                let read = |&(row, col): &(u32, u32)| {
                    let Some(Content::Formula(f)) = s.content(row, col) else { return None };
                    let mut hits = Vec::new();
                    self.hits(&Json::parse(&f).ok()?, &mut hits);
                    (!hits.is_empty()).then_some((row, col, hits))
                };
                l.iter().filter_map(read).collect()
            });
            for (row, col, hits) in hits.into_iter().flatten() {
                let host = by_row.get(&(n, row));
                let c = self.cols(n).pos(col).map_or(String::new(), number_to_col);
                let name: Str = format!("{}!{c}{}", s.name, self.rows(n).pos(row).unwrap_or(0)).into();
                for h in hits {
                    match h {
                        Hit::Row(n, row) => by_row.get(&(n, row)).filter(|x| Some(*x) != host).into_iter().for_each(|&i| add(i, &s.pack, &name)),
                        Hit::Rows(n, a, b) => {
                            let rows = self.rows(n).live();
                            (a..=b).filter_map(|i| by_row.get(&(n, *rows.get(i.checked_sub(1)?)?))).filter(|x| Some(*x) != host).for_each(|&i| add(i, &s.pack, &name));
                        }
                        Hit::Id(id) => by_id.get(&*id).into_iter().for_each(|&i| add(i, &s.pack, &name)),
                        Hit::Type(t) => (0..all.len()).filter(|&i| self.is_a(all[i].1, &t)).for_each(|i| add(i, &s.pack, &name)),
                    }
                }
            }
        }

        let mut used: Vec<(usize, Users)> = users.into_iter().collect();
        used.sort_unstable_by_key(|x| x.0);
        let mut out = Vec::new();
        for (i, u) in used {
            let (p, rec) = all[i];
            let s = self.s(p.0);
            if within.is_some_and(|w| !can_reach(doc, &s.pack, w)) || s.flags_at(s.rows.id(p.1)).iter().any(|f| **f == *"keepHere") {
                continue;
            }
            let to = lowest_common(doc, &u.packs);
            if to == s.pack || !can_reach(doc, &to, &s.pack) {
                continue; // not below where it is
            }
            out.push(Suggestion { id: self.h.id(rec).expect("an ID").into(), ty: self.h.ty(rec).clone(), from: s.pack.clone(), to, used_by: u.names });
        }
        out
    }

    fn hits(&self, e: &Json, out: &mut Vec<Hit>) {
        let sheet = |e: &Json| self.v.sheets.book.find(e.text("sheet")?);
        let row = |e: &Json, k: &str| e.get(k).and_then(|p| p.text("row")).cloned();
        match e.text("k").map_or("", |k| k) {
            "ref" => {
                if let (Some(n), Some(id)) = (sheet(e), row(e, "p"))
                    && let Some(s) = self.v.sheets.book.get(self.doc(), n)
                {
                    out.extend(s.rows.ids.find(&id).map(|r| Hit::Row(n, r)));
                }
            }
            "range" => {
                if let Some(n) = sheet(e)
                    && let Some(s) = self.v.sheets.book.get(self.doc(), n)
                {
                    let rows = self.rows(n);
                    let at = |k: &str, open: usize| row(e, k).map_or(open, |id| s.rows.ids.find(&id).and_then(|r| rows.pos(r)).unwrap_or(open));
                    let (a, b) = (at("a", 1), at("b", rows.live().len()));
                    out.push(Hit::Rows(n, a.min(b), a.max(b)));
                }
            }
            "call" => {
                let args = e.get("args").and_then(Json::arr).map_or(&[][..], |l| l);
                if let Some(of) = args.first().filter(|a| a.text("k").is_some_and(|k| **k == *"str")).and_then(|a| a.text("v")) {
                    match &*e.text("fn").map_or("", |f| f).to_uppercase() {
                        "ENTITY" => out.push(Hit::Id(of.clone())),
                        "ENTITIES" if self.v.schema.types.contains_key(of) || self.v.schema.types.values().any(|t| t.traits.contains(of)) => out.push(Hit::Type(of.clone())),
                        _ => {}
                    }
                }
                args.iter().for_each(|a| self.hits(a, out));
            }
            "bin" => ["l", "r"].iter().filter_map(|k| e.get(k)).for_each(|x| self.hits(x, out)),
            "neg" | "pct" | "field" => e.get("e").into_iter().for_each(|x| self.hits(x, out)),
            _ => {}
        }
    }
}

/// The refs in an entity's fields, in their order.
fn refs_in(r: &Reads, e: &Entity) -> Vec<(Str, Option<Vec<Str>>)> {
    let mut out = Vec::new();
    e.fields.iter().zip(&e.ty.fields).for_each(|(x, f)| x.value.iter().for_each(|v| refs_with_targets(r.v.schema, v, Some(&f.ty), &mut out)));
    out
}
