//! Experiments (§15.6): made, changed and ended; what an arm changes, adds and removes; an arm
//! promoted into the base, and the rest kept as their players had it.

use super::super::experiments::{arm_named, experiment_named};
use super::super::overrides::{row_condition, same_row_condition};
use super::super::read::Entity;
use super::super::version::{Answer, refuse};
use super::columns::is_locale;
use super::entity::Placement;
use super::{Change, Planned, Who, Writer, bad, text};
use crate::doc::{Arm, AxisKind, Experiment, Kind};
use crate::formula::book::pack_name;
use crate::formula::engine::Place;
use crate::json::{Json, Map, Str};
use crate::obj;
use crate::op::Op;
use crate::resolve::Resolved;
use crate::text::{js_cmp, js_trim};
use indexmap::{IndexMap, IndexSet};
use std::collections::HashSet;

/// An arm's row, as a change needs it.
struct ArmRow {
    who: Who,
    removed: bool,
    /// What it fills in (Reads::arm_fields).
    fields: Map,
}
impl ArmRow {
    /// Its fields, each named as a set of its entity names it (`damage@ios` on an `@ios` row).
    fn keys(&self) -> impl Iterator<Item = Str> {
        self.fields.iter().map(|(f, _)| at_cond(f, self.who.cond.as_ref()))
    }
    fn at(&self, schema: &Resolved, cond: Option<&str>) -> bool {
        same_row_condition(schema, self.who.cond.as_deref(), cond)
    }
}

/// An entity that promoting an arm changes or removes: as the base had it.
struct Touched {
    id: Str,
    ty: Str,
    sheet: Str,
    old: Map,
    /// The fields changed, each with the condition of its row.
    keys: IndexSet<Str>,
}

fn names(j: Option<&Json>) -> Answer<Vec<&Str>> {
    let l: Option<Vec<&Str>> = j.and_then(Json::arr).and_then(|l| l.iter().map(Json::str).collect());
    l.map_or_else(|| bad("arms is a list of names"), Ok)
}
fn at_cond(field: &str, cond: Option<&Str>) -> Str {
    cond.map_or_else(|| field.into(), |c| format!("{field}@{c}").into())
}
fn set_experiment(x: &Experiment, state: Option<&str>, arms: Option<Vec<Arm>>) -> Op {
    Op::SetExperiment { experiment: x.id.clone(), name: None, state: state.map(Str::from), arms }
}

impl Writer {
    /// A new experiment, a draft, with these arms besides control.
    pub fn create_experiment(&mut self, name: &str, arms: Option<&Json>) -> Answer<Change> {
        self.write(false, false, |w| {
            let arms = names(arms)?;
            let ids = w.fresh_arms(arms.len());
            let taken = |id: &str| w.doc().experiments.contains_key(id);
            let salted = || (1..).map(|i| format!("x{}{i}", w.p.eng.book.salt)).find(|id| !taken(id)).expect("one that's free");
            let experiment: Str = if taken("x1") { salted().into() } else { "x1".into() };
            let arms = ids.into_iter().zip(arms).map(|(id, n)| Arm { id, name: js_trim(n).into() }).collect();
            Ok(vec![Op::CreateExperiment { experiment, name: js_trim(name).into(), state: "draft".into(), arms, after: None }].into())
        })
    }

    /// Change an experiment: its `state` (draft or live), `name`, or `arms`. `arms` is the whole
    /// list: a name it doesn't have yet adds an arm; one it leaves out is taken away with its changes.
    pub fn set_experiment(&mut self, name: &str, opts: &Json) -> Answer<Change> {
        self.write(false, false, |w| {
            let x = experiment_named(w.doc(), name)?.clone();
            let state = match opts.get("state") {
                None => None,
                Some(Json::Str(s)) if matches!(&**s, "draft" | "live") => Some(s.clone()),
                _ => return bad("state is \"draft\" or \"live\"; ending one is promoteArm or discardExperiment, and archiving one is archiveExperiment"),
            };
            if state.is_some() && *x.state == *"archived" {
                return bad(format!("{} is archived: it stays so until it's ended with promoteArm or discardExperiment", x.name));
            }
            let mut ops = Vec::new();
            let arms = opts.get("arms").map(|l| names(Some(l))).transpose()?.map(|l| {
                let fresh = w.fresh_arms(l.len());
                let had = |n: &str| x.arms.iter().find(|a| a.name.to_lowercase() == js_trim(n).to_lowercase()).cloned();
                l.into_iter().zip(fresh).map(|(n, id)| had(n).unwrap_or_else(|| Arm { id, name: js_trim(n).into() })).collect::<Vec<_>>()
            });
            if let Some(l) = &arms {
                ops.extend(x.arms.iter().filter(|a| !l.iter().any(|b| b.id == a.id)).flat_map(|a| w.arm_sheets_gone(&a.id)));
            }
            let name = opts.get("name").map(|n| js_trim(&n.str().cloned().unwrap_or_else(|| n.to_string().into())).into());
            ops.push(Op::SetExperiment { experiment: x.id.clone(), name, state, arms });
            Ok(ops.into())
        })
    }

    /// Discard an experiment: its arms and their changes go; history keeps them.
    pub fn discard_experiment(&mut self, name: &str) -> Answer<Change> {
        self.write(false, false, |w| Ok(w.ended(experiment_named(w.doc(), name)?).into()))
    }
    fn ended(&self, x: &Experiment) -> Vec<Op> {
        let sheets = x.arms.iter().flat_map(|a| self.arm_sheets_gone(&a.id));
        sheets.chain([Op::RemoveExperiment { experiment: x.id.clone() }]).collect()
    }

    /// Promote an arm: its changes written into the base, its removals deleted, its new entities
    /// made in the root pack, then the experiment ended, all as one change. Refused while validation
    /// finds errors in the arm, so what lands is what was checked.
    pub fn promote_arm(&mut self, experiment: &str, arm: &str) -> Answer<Change> {
        let (x, a) = self.arm(&format!("{experiment}/{arm}"))?;
        let rows = self.promotable(&x, &a)?;
        self.write(false, true, |w| {
            let moved = w.stage_promotion(&rows)?;
            let mut p = Planned::from(w.ended(&x));
            p.more.set("moved", moved.into());
            Ok(p)
        })
    }

    /// Promote and archive: for an experiment that has to keep running after its good side is
    /// known. The good side (an arm, or control) becomes the base; every other side is frozen
    /// against the base as it was, so its players see what they saw; the experiment is archived,
    /// exported and checked as a live one. Control, when another side wins, becomes an arm of that name.
    pub fn archive_experiment(&mut self, experiment: &str, winner: &str) -> Answer<Change> {
        let x = experiment_named(self.doc(), experiment)?.clone();
        if *x.state == *"archived" {
            return bad(format!("{} is archived already: end it with promoteArm or discardExperiment", x.name));
        }
        if js_trim(winner).to_lowercase() == "control" {
            let mut p = Planned::from(vec![set_experiment(&x, Some("archived"), None)]);
            p.more.set("moved", Vec::new().into());
            return self.write(false, false, |_| Ok(p));
        }
        let (_, won) = self.arm(&format!("{}/{winner}", x.name))?;
        let rows = self.promotable(&x, &won)?;
        // What promoting the winner changes, read off the base as it is now.
        let mut changed: IndexMap<(Str, Str), Touched> = IndexMap::new();
        let mut removed: IndexMap<(Str, Str), Touched> = IndexMap::new();
        let mut added: Vec<(Str, Str, Str)> = Vec::new();
        for r in rows.iter().filter(|r| r.who.active) {
            let Some(id) = &r.who.id else { continue };
            let k = (r.who.ty.clone(), id.clone());
            let Some(t) = self.touched(id, &k.0) else {
                if r.who.cond.is_none() {
                    added.push((id.clone(), k.0, self.s(r.who.sheet).name.clone()));
                }
                continue;
            };
            if r.removed {
                removed.insert(k, t);
            } else {
                changed.entry(k).or_insert(t).keys.extend(r.keys());
            }
        }
        self.write(false, true, |w| {
            // Control, a side of its own now; the experiment archived.
            let control = Arm { id: w.fresh_arms(1).remove(0), name: "control".into() };
            let sides: Vec<Arm> = x.arms.iter().filter(|a| a.id != won.id).chain([&control]).cloned().collect();
            w.stage(set_experiment(&x, Some("archived"), Some(x.arms.iter().chain([&control]).cloned().collect())))?;
            for side in &sides {
                for t in changed.iter().filter(|x| !removed.contains_key(x.0)).map(|x| x.1) {
                    let mine = w.active_in(side, t);
                    if mine.iter().any(|r| r.removed) {
                        continue; // it has none of it: the promotion doesn't reach it
                    }
                    for key in &t.keys {
                        match w.covering(&mine, &t.ty, key) {
                            None => w.freeze(side, t, key)?,
                            // Its own change stands, over the new base.
                            Some(cell) => w.confirming.extend(cell),
                        }
                    }
                }
                for t in removed.values() {
                    let mine = w.active_in(side, t);
                    let gone: Vec<&Who> = mine.iter().filter(|r| r.removed).map(|r| &r.who).collect();
                    if !gone.is_empty() {
                        // It removed it too: with the base's gone, there's nothing left to remove.
                        for op in w.rows_gone(gone) {
                            w.stage(op)?;
                        }
                        continue;
                    }
                    // It keeps it: in full, as a new entity of its own, its own changes kept.
                    let have: HashSet<Str> = mine.iter().flat_map(ArmRow::keys).collect();
                    for (key, _) in t.old.iter().filter(|(k, _)| !k.starts_with('$') && !have.contains(*k)) {
                        w.freeze(side, t, key)?;
                    }
                    if !mine.iter().any(|r| r.who.cond.is_none()) {
                        w.arm_row_for(side, &t.id, &t.ty, None, &t.sheet, false)?;
                    }
                }
                for (id, ty, sheet) in &added {
                    if !w.arm_rows(side, id, Some(ty)).iter().any(|r| r.removed) {
                        w.arm_row_for(side, id, ty, None, sheet, true)?;
                    }
                }
            }
            let moved = w.stage_promotion(&rows)?;
            let mut ops = w.arm_sheets_gone(&won.id);
            ops.push(set_experiment(&x, None, Some(sides)));
            let mut p = Planned::from(ops);
            p.more.set("moved", moved.into());
            Ok(p) // stamped: the base's new values are what the kept sides' changes now stand over
        })
    }
    /// An entity as the base has it, if it does.
    fn touched(&mut self, id: &str, ty: &Str) -> Option<Touched> {
        let r = self.p.reads();
        let l = r.base_rows(id, Some(ty));
        let p = l[r.main(&l)?].0;
        let e = r.entity(p)?;
        let old = r.entity_json(&e, &r.override_rows(&e)).obj().cloned()?;
        Some(Touched { id: id.into(), ty: ty.clone(), sheet: r.s(p.0).name.clone(), old, keys: IndexSet::new() })
    }
    fn active_in(&mut self, side: &Arm, t: &Touched) -> Vec<ArmRow> {
        let mut l = self.arm_rows(side, &t.id, Some(&t.ty));
        l.retain(|r| r.who.active);
        l
    }

    /// What archive_experiment would do: the confirmation's list. `blocks` is each field the
    /// archived experiment will change, which no other experiment can change while it stands.
    pub fn preview_archive(&mut self, experiment: &str, winner: &str) -> Answer<Json> {
        self.report_of(|w| {
            let mut c = w.archive_experiment(experiment, winner)?;
            let x = experiment_named(w.doc(), experiment)?.clone();
            let mut blocks: IndexSet<String> = IndexSet::new();
            let mut sides = Vec::new();
            for a in &x.arms {
                let [mut changed, mut added, mut removed] = [0; 3];
                for r in w.rows_of(&a.id, |_| true).iter().filter(|r| r.who.active) {
                    let Some(id) = &r.who.id else { continue };
                    if r.removed {
                        removed += 1;
                    } else if w.in_base(id, &r.who.ty) {
                        changed += 1;
                        blocks.extend(r.fields.iter().map(|(f, _)| format!("{} {id}.{}", r.who.ty, f.split('@').next().unwrap_or(""))));
                    } else if r.who.cond.is_none() {
                        added += 1;
                    }
                }
                sides.push(obj! {"name": &a.name, "changed": changed, "added": added, "removed": removed});
            }
            blocks.sort_by(|a, b| js_cmp(a, b));
            let blocks: Vec<Json> = blocks.iter().map(|b| b.as_str().into()).collect();
            let moved = c.more.get("moved").cloned().unwrap_or(Json::Null);
            c.more.set("report", obj! {"experiment": &x.name, "winner": js_trim(winner), "sides": sides, "blocks": blocks, "moved": moved});
            Ok(c)
        })
    }

    /// An arm's rows, once validation finds no errors on its sheets: what promoting it writes.
    fn promotable(&mut self, x: &Experiment, a: &Arm) -> Answer<Vec<ArmRow>> {
        let mut issues = self.p.validate();
        issues.retain(|i| !i.warning && i.at.as_ref().is_some_and(|at| self.p.eng.book.get(self.doc(), at.sheet).is_some_and(|s| s.pack == a.id)));
        if let Some(first) = issues.first() {
            let (s, it) = if issues.len() == 1 { ("", "it") } else { ("s", "them") };
            return bad(format!("{}/{} has {} error{s} ({}): fix {it} before promoting it", x.name, a.name, issues.len(), first.message));
        }
        Ok(self.rows_of(&a.id, |_| true))
    }

    /// Write an arm's rows into the base, then move its new entities down where one pack uses them: which, and where to.
    fn stage_promotion(&mut self, rows: &[ArmRow]) -> Answer<Vec<Json>> {
        // What the base has before: the arm's other entities are new.
        let all: HashSet<(Str, Str)> = rows.iter().filter_map(|r| Some((r.who.ty.clone(), r.who.id.clone()?))).collect();
        let had: HashSet<(Str, Str)> = all.into_iter().filter(|(ty, id)| self.in_base(id, ty)).collect();
        let mut fresh: HashSet<(Str, Str)> = HashSet::new();
        for r in rows.iter().filter(|r| r.who.active) {
            let Some(id) = &r.who.id else { continue };
            let k = (r.who.ty.clone(), id.clone());
            let ops = if r.removed {
                self.delete_ops(id, Some(&k.0))?
            } else if had.contains(&k) {
                let fields = r.keys().zip(r.fields.iter().map(|x| x.1.clone())).collect();
                self.set_ops(id, &fields, true, Some(&k.0))?.ops
            } else {
                let mut fields = Map::new();
                fields.set("$id", id.into());
                if let Some(c) = &r.who.cond {
                    fields.set("$where", c.into());
                }
                r.fields.iter().for_each(|(f, v)| fields.set(f.clone(), v.clone()));
                let ops = self.create_ops(&k.0, &fields, &Placement::default())?.ops;
                if r.who.cond.is_none() {
                    fresh.insert(k);
                }
                ops
            };
            for op in ops {
                self.stage(op)?;
            }
        }
        // The new entities came in at root: each used only from below goes down to the pack its users share (§7.4).
        if fresh.is_empty() {
            return Ok(Vec::new());
        }
        let home = self.root();
        let r = self.p.reads();
        let mut by: IndexMap<Str, Vec<Json>> = IndexMap::new();
        let mut moved = Vec::new();
        for s in r.suggestions(Some(&home)).into_iter().filter(|s| fresh.contains(&(s.ty.clone(), s.id.clone()))) {
            let to = pack_name(r.doc(), &s.to);
            moved.push(obj! {"id": &s.id, "type": &s.ty, "pack": &to});
            by.entry(to).or_default().push(obj! {"id": &s.id, "type": &s.ty});
        }
        for (pack, ids) in by {
            for op in self.move_ops(&ids, &pack, None)?.ops {
                self.stage(op)?;
            }
        }
        Ok(moved)
    }

    /// A field key (`damage`, `damage@ios`, `name@fr`): its field, the key in its row, and the row condition it's set on.
    fn key_parts<'k>(&self, ty: &str, key: &'k str) -> (&'k str, &'k str, Option<&'k str>) {
        let Some((field, x)) = key.split_once('@') else { return (key, key, None) };
        let schema = self.schema();
        let schema = schema.resolved();
        let locale = schema.types.get(ty).and_then(|t| t.named(field)).is_some_and(|d| is_locale(schema, d, x));
        if locale { (field, key, None) } else { (field, field, Some(js_trim(x))) }
    }

    /// A side's own change to a key, if it has one, and its cell (None for a translation): a row with
    /// the key's condition exactly, changing the field. A less specific one doesn't cover it, since the
    /// base's override for the key won over it where it holds; a more specific one still wins over what
    /// freezing writes.
    fn covering(&mut self, mine: &[ArmRow], ty: &str, key: &str) -> Option<Option<(Place, u32)>> {
        let (_, spec, cond) = self.key_parts(ty, key);
        let schema = self.schema();
        let r = mine.iter().find(|r| !r.removed && r.fields.has(spec) && r.at(schema.resolved(), cond))?;
        Some(if spec.contains('@') { None } else { self.field_cell(&r.who, spec).map(|x| x.0) })
    }
    /// A field's first cell in a row, and whether there's anything in it.
    fn field_cell(&mut self, e: &Who, field: &str) -> Option<((Place, u32), bool)> {
        let r = self.p.reads();
        let x = r.v.entity(e.place())?; // an arm's row too: not only those on data sheets
        let i = x.ty.fields.iter().position(|f| *f.name == *field)?;
        let col = x.shape.cols[i].first()?.col.n?;
        Some(((e.place(), col), x.fields[i].value.is_some() || x.fields[i].formula))
    }

    /// Copy a key's value as the base had it before the promotion into a side's rows.
    fn freeze(&mut self, side: &Arm, t: &Touched, key: &str) -> Answer<()> {
        let (field, spec, cond) = self.key_parts(&t.ty, key);
        let mut v = t.old.get(key);
        if v.is_none()
            && let Some(cond) = cond
        {
            // No override of its own there: the most specific one of the base's that held there, else the field.
            let schema = self.schema();
            let schema = schema.resolved();
            let mut best: Option<(usize, &Json)> = None;
            if let Ok(want) = row_condition(schema, cond) {
                for (k, x) in t.old.iter() {
                    let Some(c) = k.strip_prefix(field).and_then(|k| k.strip_prefix('@')) else { continue };
                    let Some(c) = row_condition(schema, c).ok().filter(|c| c.contains(&want)) else { continue };
                    let n = c.is.len() + c.ranges.len();
                    if best.is_none_or(|b| n > b.0) {
                        best = Some((n, x));
                    }
                }
            }
            v = best.map(|b| b.1).or_else(|| t.old.get(field));
        }
        // What players got: a formula's value, not the formula, which may read differently from the arm.
        if v.is_some_and(|v| v.get("$invalid").is_some()) {
            return Ok(());
        }
        let got = v.map(|v| v.get("$value").unwrap_or(v)).filter(|v| !matches!(v, Json::Null));
        let value = got.cloned().unwrap_or_else(|| obj! {"$formula": "=BLANK()"});
        let e = self.arm_row_for(side, &t.id, &t.ty, cond, &t.sheet, false)?;
        let only: Map = [(Str::from(spec), value.clone())].into_iter().collect();
        for op in self.value_ops(&e, spec, &value, &only, true)? {
            self.stage(op)?;
        }
        Ok(())
    }

    /// Set fields of an entity in an arm: `field@ios` in its `@ios` row; null takes a change back.
    pub fn set_in_arm(&mut self, spec: &str, id: &str, fields: &Map, force: bool, ty: Option<&str>) -> Answer<Change> {
        self.write(false, true, |w| {
            let (_, arm) = w.arm(spec)?;
            if let Some((k, _)) = fields.iter().find(|(k, _)| k.starts_with('$') && ***k != *"$confirmed") {
                return bad(format!("{k} can't be set in an arm: an arm changes fields, adds entities (create) and removes them (delete)"));
            }
            let (ty, sheet) = w.arm_entity(&arm, id, ty)?;
            let schema = w.schema();
            if let Some(list) = fields.get("$confirmed") {
                // Changes that still stand over the base as it is now (§15.4): their record made again.
                let list: Option<Vec<&Str>> = list.arr().and_then(|l| l.iter().map(Json::str).collect());
                let Some(list) = list else { return bad("$confirmed is a list of the fields whose changes still stand: [\"damage\", \"damage@ios\"]") };
                for x in list {
                    let (field, cond) = x.split_once('@').map_or((&**x, None), |(f, c)| (f, Some(js_trim(c))));
                    let row = w.arm_rows(&arm, id, Some(&ty)).into_iter().find(|r| !r.removed && r.at(schema.resolved(), cond));
                    let Some((cell, _)) = row.and_then(|r| w.field_cell(&r.who, field)).filter(|c| c.1) else {
                        return refuse("not-found", format!("{spec} doesn't change {x} of {id}"));
                    };
                    w.confirming.push(cell);
                }
            }
            let mut by: IndexMap<Option<Str>, Map> = IndexMap::new();
            for (name, value) in fields.iter().filter(|x| **x.0 != *"$confirmed") {
                let (_, k, cond) = w.key_parts(&ty, name);
                by.entry(cond.map(Str::from)).or_default().set(k, value.clone());
            }
            let mut ops = Vec::new();
            for (cond, f) in &by {
                let e = w.arm_row_for(&arm, id, &ty, cond.as_deref(), &sheet, false)?;
                for (name, value) in f.iter() {
                    ops.extend(w.value_ops(&e, name, value, f, force)?);
                }
            }
            Ok(ops.into())
        })
    }

    /// Start changing a base field in an arm: the entity's row there, with the field as the base has
    /// it, to edit in the arm's sheet. A blank field gives the row alone.
    pub fn copy_to_arm(&mut self, spec: &str, id: &str, field: &str, ty: Option<&str>) -> Answer<Change> {
        let (_, arm) = self.arm(spec)?;
        let (ty, sheet) = self.arm_entity(&arm, id, ty)?;
        let Some(t) = self.touched(id, &ty) else { return refuse("not-found", format!("{id} is new in {spec}: change it on the arm's sheet")) };
        let v = t.old.get(field).map(|v| v.get("$formula").map_or_else(|| v.clone(), |f| obj! {"$formula": f.clone()}));
        if let Some(v) = v.filter(|v| !matches!(v, Json::Null)) {
            return self.set_in_arm(spec, id, &[(Str::from(field), v)].into_iter().collect(), false, Some(&ty));
        }
        let (f, _, cond) = self.key_parts(&ty, field);
        if self.schema().resolved().types[&ty].named(f).is_none() {
            return refuse("not-found", format!("{ty} has no field {field}"));
        }
        self.write(false, true, |w| {
            w.arm_row_for(&arm, id, &ty, cond, &sheet, false)?;
            Ok(Planned::default())
        })
    }

    /// A new entity in an arm: it exists only there, in the root pack.
    pub fn create_in_arm(&mut self, spec: &str, ty: &str, fields: &Map) -> Answer<Change> {
        self.write(false, true, |w| {
            let (_, arm) = w.arm(spec)?;
            let schema = w.schema();
            let Some(t) = schema.resolved().types.get(ty) else { return refuse("unknown-type", format!("No type called {ty}")) };
            if t.singleton || t.auto {
                return bad(format!("An arm adds entities with IDs; {ty} {}", if t.singleton { "is a singleton" } else { "has automatic IDs" }));
            }
            if let Some((k, _)) = fields.iter().find(|(k, _)| k.starts_with('$') && ***k != *"$id") {
                return bad(format!("{k} can't be given in an arm"));
            }
            let id = w.new_id(fields.get("$id"), ty, None)?;
            if !w.arm_rows(&arm, &id, Some(ty)).is_empty() {
                return refuse("exists", format!("{spec} already has {ty} \"{id}\""));
            }
            // On the arm's sheet that has the type already, else one named after it.
            let r = w.p.reads();
            let sheet = r.arm_rows(&arm.id).iter().find(|e| *e.ty.name == *ty).map_or_else(|| ty.into(), |e| r.s(e.sheet).name.clone());
            let e = w.arm_row_for(&arm, &id, ty, None, &sheet, false)?;
            let mut ops = Vec::new();
            for (name, value) in fields.iter().filter(|x| **x.0 != *"$id" && !matches!(x.1, Json::Null)) {
                ops.extend(w.value_ops(&e, name, value, fields, false)?);
            }
            Ok(ops.into())
        })
    }

    /// Remove an entity in an arm: its `-Weapon` row. Its changes there go; an entity new in the arm just goes.
    pub fn remove_in_arm(&mut self, spec: &str, id: &str, ty: Option<&str>) -> Answer<Change> {
        self.write(false, false, |w| {
            let (_, arm) = w.arm(spec)?;
            let mine = w.arm_rows(&arm, id, ty);
            let ops = w.rows_gone(mine.iter().map(|r| &r.who));
            let r = w.p.reads();
            let base = r.base_rows(id, ty);
            let Some(i) = r.main(&base) else {
                return if mine.is_empty() { refuse("not-found", format!("No entity \"{id}\" in the base or in {spec}")) } else { Ok(ops.into()) };
            };
            let (p, rec) = base[i];
            let (ty, sheet) = (r.h.ty(rec).clone(), r.s(p.0).name.clone());
            for op in ops {
                w.stage(op)?;
            }
            w.arm_row_for(&arm, id, &ty, None, &sheet, true)?;
            Ok(Planned::default())
        })
    }

    /// Take back an arm's removal of an entity: its `-Weapon` rows go, and the arm has it as the base does.
    pub fn restore_in_arm(&mut self, spec: &str, id: &str, ty: Option<&str>) -> Answer<Change> {
        self.write(false, false, |w| {
            let (_, arm) = w.arm(spec)?;
            let mut gone = w.arm_rows(&arm, id, ty);
            gone.retain(|r| r.removed);
            if gone.is_empty() {
                return refuse("not-found", format!("{spec} doesn't remove \"{id}\""));
            }
            Ok(w.rows_gone(gone.iter().map(|r| &r.who)).into())
        })
    }

    // -------------------------------------------------------- parts

    fn arm(&self, spec: &str) -> Answer<(Experiment, Arm)> {
        arm_named(self.doc(), spec).map(|(x, a)| (x.clone(), a.clone()))
    }
    fn in_base(&mut self, id: &str, ty: &str) -> bool {
        !self.p.reads().base_rows(id, Some(ty)).is_empty()
    }
    /// An arm's rows of an ID (and type), commented out or not.
    fn arm_rows(&mut self, arm: &Arm, id: &str, ty: Option<&str>) -> Vec<ArmRow> {
        self.rows_of(&arm.id, |e| e.id.as_ref().is_some_and(|i| **i == *id) && ty.is_none_or(|t| *e.ty.name == *t))
    }
    fn rows_of(&mut self, arm: &str, of: impl Fn(&Entity) -> bool) -> Vec<ArmRow> {
        let r = self.p.reads();
        let row = |e: &Entity| ArmRow {
            who: Who { ty: e.ty.name.clone(), id: e.id.clone(), cond: e.cond.clone(), active: e.active, sheet: e.sheet, row: Some(e.row), row_id: r.s(e.sheet).rows.id(e.row).into() },
            removed: e.removed,
            fields: r.arm_fields(e),
        };
        r.arm_rows(arm).iter().filter(|e| of(e)).map(row).collect()
    }
    /// Ops deleting rows, a sheet's together.
    pub(super) fn rows_gone<'w>(&self, rows: impl IntoIterator<Item = &'w Who>) -> Vec<Op> {
        let mut by: IndexMap<u32, Vec<Str>> = IndexMap::new();
        rows.into_iter().for_each(|r| by.entry(r.sheet).or_default().push(r.row_id.clone()));
        by.into_iter().map(|(n, ids)| Op::Delete { sheet: self.sheet_id(n), axis: AxisKind::Row, ids }).collect()
    }

    /// The entity a set in an arm changes, its type and its sheet's name: the base's, or one new in the arm.
    fn arm_entity(&mut self, arm: &Arm, id: &str, ty: Option<&str>) -> Answer<(Str, Str)> {
        let r = self.p.reads();
        let base = r.base_rows(id, ty);
        if let Some(i) = r.main(&base) {
            let mut kinds: Vec<&str> = base.iter().map(|x| &**r.h.ty(x.1)).collect();
            kinds.sort_by(|a, b| js_cmp(a, b));
            kinds.dedup();
            if kinds.len() > 1 {
                return refuse("ambiguous", format!("\"{id}\" is the ID of a {}: say which type", kinds.join(" and a ")));
            }
            let (p, rec) = base[i];
            return Ok((r.h.ty(rec).clone(), r.s(p.0).name.clone()));
        }
        match self.arm_rows(arm, id, ty).into_iter().find(|r| !r.removed) {
            Some(r) => Ok((r.who.ty.clone(), self.s(r.who.sheet).name.clone())),
            None => refuse("not-found", format!("No entity \"{id}\" in the base or in the arm: add one to the arm with create")),
        }
    }

    /// An arm's row for an entity, where it holds (`cond`): the one it has, or a new one at the end
    /// of the arm's sheet of this name (made if it isn't there). `removed`: a `-Weapon` row.
    fn arm_row_for(&mut self, arm: &Arm, id: &str, ty: &str, cond: Option<&str>, sheet: &Str, removed: bool) -> Answer<Who> {
        let schema = self.schema();
        if !removed && let Some(r) = self.arm_rows(arm, id, Some(ty)).into_iter().find(|r| !r.removed && r.at(schema.resolved(), cond)) {
            return Ok(r.who);
        }
        let name = sheet.to_lowercase();
        let found = self.sheets().find(|(_, s)| s.kind == Kind::Arm && s.pack == arm.id && s.name.to_lowercase() == name).map(|x| x.0);
        let n = match found {
            Some(n) => n,
            None => {
                let id = self.fresh_sheet();
                self.stage(Op::CreateSheet { sheet: id.clone(), name: sheet.clone(), pack: arm.id.clone(), kind: Kind::Arm, after: None, contents: None })?;
                self.p.eng.book.find(&id).expect("just made")
            }
        };
        // Room for the type's fields as its default layout has them, so a new entity's missing ones show as blank cells.
        if !self.s(n).layouts.contains_key(ty) {
            self.grow_cols(n, 2 + schema.resolved().types.get(ty).map_or(0, |t| t.fields.len()))?;
        }
        let row = self.fresh(n, AxisKind::Row, 1).remove(0);
        let after = self.last_used_row(n).map(|r| self.row_id((n, r)));
        self.stage(Op::Insert { sheet: self.sheet_id(n), axis: AxisKind::Row, after, ids: vec![row.clone()] })?;
        let at = self.s(n).rows.ids.find(&row);
        let e = Who { ty: ty.into(), id: Some(id.into()), cond: cond.map(Str::from), active: true, sheet: n, row: at, row_id: row };
        let a = self.col_at(n, 1)?;
        self.stage(self.write_cell(&e, &a, text(if removed { format!("-{ty}") } else { ty.to_string() })))?;
        let b = self.col_at(n, 2)?;
        self.stage(self.write_cell(&e, &b, text(at_cond(id, e.cond.as_ref()))))?;
        Ok(e)
    }

    /// Ops removing an arm's sheets, for an arm going away.
    fn arm_sheets_gone(&self, arm: &str) -> Vec<Op> {
        self.doc().sheets.values().filter(|s| s.kind == Kind::Arm && *s.pack == *arm).map(|s| Op::RemoveSheet { sheet: s.id.clone() }).collect()
    }
    /// Arm IDs no pack or arm has.
    fn fresh_arms(&self, count: usize) -> Vec<Str> {
        let d = self.doc();
        let taken: HashSet<&str> = d.packs.keys().map(|k| &**k).chain(d.experiments.values().flat_map(|x| x.arms.iter().map(|a| &*a.id))).collect();
        (1..).map(|i| format!("arm{}{i}", self.p.eng.book.salt)).filter(|id| !taken.contains(&**id)).take(count).map(Str::from).collect()
    }
}
