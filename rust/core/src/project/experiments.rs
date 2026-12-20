//! Experiments (DESIGN §15.6, core's api/sapwood.ts): what their arms change over the base, read.
//! An arm is a pack of its own, its sheets' rows changing, adding and removing (`-Weapon`) entities.

use super::read::Entity;
use super::records::Rec;
use super::version::{Answer, Reads, refuse};
use crate::doc::{Arm, Doc, Experiment, Kind};
use crate::formula::book::{SheetN, pack_name, root};
use crate::formula::engine::Place;
use crate::json::{Json, Map, Str, quoted};
use crate::obj;
use crate::text::js_trim;
use indexmap::{IndexMap, IndexSet};

pub fn experiment_named<'d>(doc: &'d Doc, name: &str) -> Answer<&'d Experiment> {
    let n = js_trim(name).to_lowercase();
    if let Some(x) = doc.experiments.values().find(|x| x.name.to_lowercase() == n) {
        return Ok(x);
    }
    let all: Vec<&str> = doc.experiments.values().map(|x| &*x.name).collect();
    refuse("not-found", format!("No experiment called {name}{}", if all.is_empty() { String::new() } else { format!(": there's {}", all.join(", ")) }))
}

/// An experiment's arm, named `priceTest/cheap`.
pub fn arm_named<'d>(doc: &'d Doc, spec: &str) -> Answer<(&'d Experiment, &'d Arm)> {
    let Some((x, n)) = spec.split_once('/') else { return refuse("bad-value", format!("An arm is named with its experiment, as priceTest/cheap: not {}", quoted(spec))) };
    let x = experiment_named(doc, x)?;
    let n = js_trim(n);
    match x.arms.iter().find(|a| a.name.to_lowercase() == n.to_lowercase()) {
        Some(a) => Ok((x, a)),
        None if n.to_lowercase() == "control" => refuse("not-found", "control is the base: edit the base itself"),
        None => refuse("not-found", format!("{} has no arm {n}: it has {}", x.name, x.arms.iter().map(|a| &*a.name).collect::<Vec<_>>().join(", "))),
    }
}

impl<'v> Reads<'v> {
    /// An arm's active rows of an ID (and type).
    fn arm_rows_of(&self, arm: &str, id: &str, ty: Option<&str>) -> Vec<Entity<'_>> {
        let mut l = self.arm_rows(arm);
        l.retain(|e| e.active && e.id.as_ref().is_some_and(|i| **i == *id) && ty.is_none_or(|t| *e.ty.name == *t));
        l
    }
    /// The base's active rows of an ID (and type, or trait).
    pub fn base_rows(&self, id: &str, ty: Option<&str>) -> Vec<(Place, &'v Rec)> {
        let mut l = self.with_id(id);
        l.retain(|x| x.1.active && ty.is_none_or(|t| self.is_a(x.1, t)));
        l
    }
    fn in_base(&self, e: &Entity) -> bool {
        e.id.as_ref().is_some_and(|id| !self.base_rows(id, Some(&e.ty.name)).is_empty())
    }
    /// The base's main row for an arm's row.
    pub fn base_of(&self, e: &Entity) -> Option<Place> {
        let l = self.base_rows(e.id.as_ref()?, Some(&e.ty.name));
        self.main(&l).map(|i| l[i].0)
    }

    /// What an arm's row fills in, as `set` takes it: values, or `{$value, $formula}` for a formula.
    pub fn arm_fields(&self, e: &Entity) -> Map {
        // Its own cells only: the base's override rows for the ID aren't its own.
        let j = self.entity_json(e, &[]);
        j.obj().into_iter().flat_map(Map::iter).filter(|(k, v)| !k.starts_with('$') && !matches!(v, Json::Null)).map(|(k, v)| (k.clone(), v.clone())).collect()
    }

    /// The experiments, each with its state and arms, what each arm changes, and its issues.
    pub fn experiments(&self) -> Json {
        let one = |x: &Experiment| {
            let mut sheets: IndexSet<SheetN> = IndexSet::new();
            let arms: Vec<Json> = x.arms.iter().map(|a| {
                let mut kinds: [IndexSet<(Str, Str)>; 3] = Default::default();
                for e in self.arm_rows(&a.id).iter().filter(|e| e.active) {
                    let Some(id) = &e.id else { continue };
                    kinds[if e.removed { 2 } else { !self.in_base(e) as usize }].insert((e.ty.name.clone(), id.clone()));
                }
                let mine: Vec<Json> = self.doc().sheets.values().filter(|s| s.kind == Kind::Arm && s.pack == a.id).map(|s| {
                    sheets.insert(self.v.sheets.book.find(&s.id).expect("a sheet"));
                    obj! {"id": &s.id, "name": &s.name}
                }).collect();
                obj! {"name": &a.name, "changed": kinds[0].len(), "added": kinds[1].len(), "removed": kinds[2].len(), "sheets": mine}
            }).collect();
            let mut n = [0, 0];
            self.of().issues.iter().filter(|i| i.at.as_ref().is_some_and(|a| sheets.contains(&a.sheet))).for_each(|i| n[i.warning as usize] += 1);
            obj! {"name": &x.name, "state": &x.state, "arms": arms, "errors": n[0], "warnings": n[1]}
        };
        obj! {"experiments": self.doc().experiments.values().map(one).collect::<Vec<_>>()}
    }

    /// An entity as an arm has it: the base's, with the arm's changes; `$arm` says which, `$changed` what.
    pub fn get_in_arm(&self, spec: &str, id: &str, ty: Option<&str>) -> Answer<Json> {
        let (x, arm) = arm_named(self.doc(), spec)?;
        let mine = self.arm_rows_of(&arm.id, id, ty);
        let base = self.base_rows(id, ty);
        let label = format!("{}/{}", x.name, arm.name);
        if mine.iter().any(|r| r.removed) {
            return refuse("not-found", format!("{label} removes \"{id}\""));
        }
        if base.is_empty() {
            let Some(plain) = mine.iter().find(|r| r.cond.is_none()) else { return refuse("not-found", format!("No entity \"{id}\" in the base or in {label}")) };
            let j = self.entity_json(plain, &self.override_rows(plain));
            return Ok(j.with("$pack", pack_name(self.doc(), &root(self.doc())).into()).with("$arm", label.into()).with("$new", true.into()));
        }
        let mut j = self.get(id, ty, None, None)?.obj().cloned().expect("an object");
        let mut changed: Vec<Json> = Vec::new();
        for r in &mine {
            for (k, v) in self.arm_fields(r).iter() {
                let key = r.cond.as_ref().map_or_else(|| k.to_string(), |c| format!("{k}@{c}"));
                j.set(key.as_str(), v.clone());
                changed.push(key.into());
            }
        }
        j.set("$arm", label.into());
        j.set("$changed", changed.into());
        Ok(j.into())
    }

    /// What experiments' arms change on a base sheet, cell by cell; on an arm's sheet, what each row changes.
    pub fn arm_marks(&self, sheet: SheetN) -> Json {
        let s = self.s(sheet);
        if s.kind == Kind::Arm {
            let (Some((x, a)), Some(col)) = (self.doc().arm_of(&s.pack), self.cols(sheet).live().get(1)) else { return Vec::new().into() };
            let rows = self.arm_rows(&a.id);
            let mark = |e: &Entity| {
                let mut arm = obj! {"experiment": &x.name, "arm": &a.name, "state": &x.state};
                if e.removed {
                    arm = arm.with("removed", true.into());
                }
                let (n, row) = self.base_of(e).unwrap_or((e.sheet, e.row));
                arm = arm.with("sheet", (&self.s(n).id).into()).with("row", self.s(n).rows.id(row).into());
                if self.base_of(e).is_none() {
                    arm = arm.with("new", true.into());
                }
                obj! {"row": s.rows.id(e.row), "col": s.cols.id(*col), "arms": vec![arm]}
            };
            return rows.iter().filter(|e| e.sheet == sheet && e.id.is_some()).map(mark).collect::<Vec<_>>().into();
        }
        // By cell: each arm that changes it, once, by its experiment's name and its own.
        type Mark<'a> = ((&'a Str, &'a Str), Json);
        let mut marks: IndexMap<(u32, Str), Vec<Mark>> = IndexMap::new();
        for x in self.doc().experiments.values() {
            for a in &x.arms {
                for e in self.arm_rows(&a.id).iter().filter(|e| e.active && e.id.is_some()) {
                    let Some(at) = self.base_of(e).filter(|p| p.0 == sheet) else { continue };
                    let from = self.s(e.sheet);
                    let mut add = |col: Str, removed: bool| {
                        let l = marks.entry((at.1, col)).or_default();
                        if l.iter().any(|m| m.0 == (&x.name, &a.name)) {
                            return;
                        }
                        let j = obj! {"experiment": &x.name, "arm": &a.name, "state": &x.state, "sheet": &from.id, "row": from.rows.id(e.row)};
                        l.push(((&x.name, &a.name), if removed { j.with("removed", true.into()) } else { j }));
                    };
                    if e.removed {
                        if let Some(&c) = self.cols(sheet).live().get(1) {
                            add(s.cols.id(c).into(), true); // its ID cell
                        }
                        continue;
                    }
                    let shape = self.v.reader(sheet).expect("its sheet").shape(self.v.schema.types.get_index_of(&e.ty.name).expect("a type"));
                    for (i, _) in e.fields.iter().enumerate().filter(|x| x.1.value.is_some() || x.1.formula) {
                        if let Some(c) = shape.cols[i].first() {
                            add(c.col.id.clone(), false);
                        }
                    }
                }
            }
        }
        marks.into_iter().map(|((row, col), arms)| obj! {"row": s.rows.id(row), "col": col, "arms": arms.into_iter().map(|a| a.1).collect::<Vec<_>>()}).collect::<Vec<_>>().into()
    }

}
