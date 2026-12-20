//! Moving entities to another pack (DESIGN §7.4, core's api/move.ts): their rows made anew on its
//! sheets, with formulas everywhere following the cells, and which refs the move puts out of reach.

use super::super::refs::refs_with_targets;
use super::super::variants::{bare, value_json};
use super::super::version::Answer;
use super::columns::Overlay;
use super::entity::Placement;
use super::{Change, Planned, Who, Writer, bad, set_cell};
use crate::doc::{AxisKind, Content, Doc, LayoutColumn, Sheet};
use crate::formula::book::{Book, SheetN, can_reach, pack_name};
use crate::formula::engine::Place;
use crate::grid::Slot;
use crate::json::{Json, Map, Str};
use crate::obj;
use crate::op::Op;
use crate::share;
use indexmap::IndexMap;
use std::collections::{HashMap, HashSet};

/// What a move comes to: its last ops (the rest are staged), its report, and formulas it couldn't
/// carry along, each with why.
#[derive(Default)]
pub struct Moves {
    pub ops: Vec<Op>,
    report: Map,
    formulas: Vec<(Place, u32, String)>,
}

/// Where a moved cell went: its new sheet, row and column.
type Moved = HashMap<(SheetN, u32, u32), (SheetN, Str, Str)>;

/// A formula's references to moved cells pointed at where they went.
struct Follow<'a> {
    doc: &'a Doc,
    book: &'a Book,
    moved: &'a Moved,
    rows: &'a HashSet<Place>,
    /// The sheet it's on after the move, and that sheet's pack.
    host: &'a Str,
    pack: &'a Str,
    /// The formula itself moves: everything it reads is checked for reach, not just moved cells.
    moves: bool,
    changed: bool,
    problems: Vec<String>,
}
impl Follow<'_> {
    fn sheet(&self, e: &Json) -> Option<(SheetN, &Sheet)> {
        let n = self.book.find(e.text("sheet")?)?;
        Some((n, self.book.get(self.doc, n)?))
    }
    fn row(&self, e: &Json, p: &str) -> Option<Place> {
        let (n, s) = self.sheet(e)?;
        Some((n, s.rows.ids.find(e.get(p)?.text("row")?)?))
    }
    fn moved_row(&self, e: &Json, p: &str) -> bool {
        self.row(e, p).is_some_and(|p| self.rows.contains(&p))
    }
    fn reach(&mut self, sheet: &Str) {
        let Some(s) = self.doc.sheets.get(sheet) else { return };
        if !can_reach(self.doc, self.pack, &s.pack) {
            self.problems.push(format!("#REACH!: it reads {}, which pack {} can't reach", s.name, pack_name(self.doc, self.pack)));
        }
    }
    /// A reference to another sheet that doesn't say so says so.
    fn explicit(&mut self, e: &Json) -> Json {
        if elsewhere(e, self.host) {
            self.changed = true;
            return e.with("explicit", true.into());
        }
        e.clone()
    }
    fn go(&mut self, e: &Json) -> Json {
        match e.text("k").map_or("", |k| k) {
            "ref" => {
                let p = e.get("p").unwrap_or(&Json::Null);
                let at = self.row(e, "p").and_then(|(n, row)| Some((n, row, self.sheet(e)?.1.cols.ids.find(p.text("col")?)?)));
                if let Some((n, row, col)) = at.and_then(|at| self.moved.get(&at)) {
                    self.changed = true;
                    let to = self.book.id(*n).clone();
                    self.reach(&to);
                    let p = p.with("row", row.into()).with("col", col.into());
                    return obj! {"k": "ref", "sheet": &to, "explicit": to != *self.host, "p": p};
                }
                if self.moved_row(e, "p") {
                    self.problems.push("#REF!: it reads a cell of a moved row that isn't a field's, which stays behind".into());
                } else if self.moves {
                    e.text("sheet").into_iter().for_each(|s| self.reach(s));
                }
                self.explicit(e)
            }
            "range" => {
                if self.moved_row(e, "a") || self.moved_row(e, "b") {
                    self.problems.push("a range in it starts or ends on a moved row, and stays where it is".into());
                } else if self.moves {
                    e.text("sheet").into_iter().for_each(|s| self.reach(s));
                }
                self.explicit(e)
            }
            "call" => {
                let args: Vec<Json> = e.get("args").and_then(Json::arr).into_iter().flatten().map(|a| self.go(a)).collect();
                e.with("args", args.into())
            }
            "bin" => ["l", "r"].into_iter().fold(e.clone(), |out, k| self.part(out, k)),
            "neg" | "pct" | "field" => self.part(e.clone(), "e"),
            _ => e.clone(),
        }
    }
    fn part(&mut self, e: Json, k: &str) -> Json {
        let Some(x) = e.get(k) else { return e };
        let x = self.go(x);
        e.with(k, x)
    }
}
/// Whether a reference is to another sheet than its formula's without saying so.
fn elsewhere(e: &Json, host: &str) -> bool {
    !matches!(e.get("explicit"), Some(Json::Bool(true))) && e.text("sheet").is_some_and(|s| **s != *host)
}
/// Whether any reference in a formula is.
fn any_elsewhere(e: &Json, host: &str) -> bool {
    let at = |k: &str| e.get(k).is_some_and(|x| any_elsewhere(x, host));
    match e.text("k").map_or("", |k| k) {
        "ref" | "range" => elsewhere(e, host),
        "call" => e.get("args").and_then(Json::arr).is_some_and(|a| a.iter().any(|x| any_elsewhere(x, host))),
        "bin" => at("l") || at("r"),
        "neg" | "pct" | "field" => at("e"),
        _ => false,
    }
}

/// A column by what it's for: its field, sub-field and index.
fn same_column(a: &LayoutColumn, b: &LayoutColumn) -> bool {
    a.field == b.field && a.path == b.path && a.index == b.index
}

/// An entity's row moved.
struct Plan {
    e: Who,
    to: SheetN,
    row: Str,
    /// Fields laid out differently there, by ID: written as values.
    whole: HashSet<Str>,
    /// Each field's column where it was, by its number.
    cols: HashMap<u32, Str>,
}

impl Writer {
    /// Move entities to another pack: each to its type's sheet there (or the one named), its fields,
    /// translations, overrides and override rows with it. The report says what else should go along.
    pub fn move_entities(&mut self, ids: &[Json], pack: &str, sheet: Option<&Str>) -> Answer<Change> {
        let before = self.issue_counts();
        let mut moves = Moves::default();
        let mut change = self.write(false, false, |w| {
            moves = w.move_ops(ids, pack, sheet)?;
            Ok(Planned { ops: std::mem::take(&mut moves.ops), formulas: Some(Vec::new()), ..Planned::default() })
        })?;
        // Formula cells as they are now the old rows are gone.
        let formulas: Vec<Json> = moves.formulas.iter().map(|(p, col, why)| obj! {"cell": self.address(*p, *col), "why": why.as_str()}).collect();
        let mut report = moves.report;
        report.set("formulas", formulas.into());
        report.set("issues", self.new_issues(before).into());
        change.more.set("report", report.into());
        Ok(change)
    }

    /// The move's rows, staged, and the ops that fill them and take the old ones away.
    pub(super) fn move_ops(&mut self, ids: &[Json], to_pack: &str, sheet: Option<&Str>) -> Answer<Moves> {
        if ids.is_empty() {
            return bad("Say which entities to move");
        }
        let pack = self.pack(to_pack)?;
        let mut all: IndexMap<Place, Who> = IndexMap::new();
        for id in ids {
            let e = self.find_name(id)?;
            for r in self.override_rows(&e) {
                // Its override rows go with it (§15.3).
                all.entry(e.place()).or_insert_with(|| e.clone());
                all.entry(r.place()).or_insert(r);
            }
            all.entry(e.place()).or_insert(e);
        }
        let mut out = Moves::default();
        let (needs, breaks) = self.out_of_reach(&all, &pack);
        // Their fields as they are now, for those written as values.
        let schema = self.schema();
        let schema = schema.resolved();
        let values: Vec<Vec<(Json, bool)>> = {
            let r = self.p.reads();
            let of = |p: &Place| {
                let e = r.entity(*p).expect("its entity");
                let value = |(x, f): (&super::super::read::Entry, &crate::resolve::Field)| (x.value.as_ref().map_or(Json::Null, |v| value_json(schema, Some(&f.ty), v, &bare, false)), x.formula);
                e.fields.iter().zip(&e.ty.fields).map(value).collect()
            };
            all.keys().map(of).collect()
        };

        // Each entity's new row, made now (with its type and ID), so the next of its type goes after it.
        let mut moved = Moved::new();
        let mut rows: HashSet<Place> = HashSet::new();
        let mut plans: Vec<(Plan, Vec<(Json, bool)>)> = Vec::new();
        let mut named: Vec<Json> = Vec::new();
        for (e, values) in all.into_values().zip(values) {
            let at = Placement { sheet: sheet.cloned(), pack: Some(to_pack.into()), after: None };
            let (to, after) = self.placement(&e.ty, &at)?;
            if to == e.sheet {
                continue;
            }
            let (from, old_row) = e.place();
            let row = self.fresh(to, AxisKind::Row, 1).remove(0);
            let to_id = self.sheet_id(to);
            self.stage(Op::Insert { sheet: to_id.clone(), axis: AxisKind::Row, after, ids: vec![row.clone()] })?;
            self.grow_cols(to, 2)?;
            rows.insert((from, old_row));
            // Its row's flags go with it.
            for flag in self.s(from).flags_at(&e.row_id).to_vec() {
                self.stage(Op::SetRowFlag { sheet: to_id.clone(), row: row.clone(), flag, on: true })?;
            }
            for i in 0..2 {
                let col = self.cols(from)[i];
                let dest = self.col_id(to, self.cols(to)[i]);
                let content = self.s(from).content(old_row, col);
                moved.insert((from, old_row, col), (to, row.clone(), dest.clone()));
                self.stage(set_cell(&to_id, &row, &dest, content))?;
            }
            // Each field's column there: the same one (by field, sub-field and index), added if the
            // sheet's default layout runs short. One it lacks (split there, say) is written as a value.
            let t = &schema.types[&e.ty];
            let layout = self.layout(from, &e.ty);
            let mut there = self.layout(to, &e.ty);
            let (mut whole, mut cols) = (HashSet::new(), HashMap::new());
            for c in layout {
                let mut dest = there.iter().find(|x| same_column(x, &c)).map(|x| x.col.clone());
                if dest.is_none() && !self.s(to).layouts.contains_key(&e.ty) && c.path.is_empty() && c.index.is_none() {
                    let i = t.fields.iter().position(|f| f.id == c.field).map_or(2, |i| 3 + i);
                    self.grow_cols(to, i)?;
                    there = self.layout(to, &e.ty);
                    dest = there.iter().find(|x| same_column(x, &c)).map(|x| x.col.clone());
                }
                let n = self.col(from, &c.col);
                match (dest, n) {
                    (Some(dest), Some(n)) => {
                        moved.insert((from, old_row, n), (to, row.clone(), dest));
                    }
                    (None, _) => {
                        whole.insert(c.field.clone());
                    }
                    _ => {}
                }
                cols.extend(n.map(|n| (n, c.field)));
            }
            // Its translations and overrides (§15.2, §15.5): each to the same column there, made if need be.
            let overlays = self.translation_columns(from, &e.ty).into_iter().chain(self.override_columns(from, &e.ty));
            for c in overlays.collect::<Vec<_>>() {
                let Some(n) = self.col(from, &c.col).filter(|&n| self.s(from).cells.get(old_row, n).is_some()) else { continue };
                let Some(def) = t.fields.iter().find(|f| f.id == c.field) else { continue };
                let key = c.locale.map(Overlay::Locale).or(c.condition.map(Overlay::Condition)).expect("an overlay");
                if let Some(dest) = self.overlay_column(to, &e.ty, def, &key, true)? {
                    moved.insert((from, old_row, n), (to, row.clone(), dest));
                }
            }
            if e.cond.is_none() {
                named.push(obj! {"id": e.id.as_ref(), "type": &e.ty, "sheet": &self.s(to).name, "pack": to_pack});
            }
            plans.push((Plan { e, to, row, whole, cols }, values));
        }

        // The cells, each to its new place; formulas in them follow too.
        let mut ops: Vec<Op> = Vec::new();
        let mut lost: Vec<Json> = Vec::new();
        for (Plan { e, to, row, whole, cols }, values) in &plans {
            let (from, old_row) = e.place();
            let (to_id, s) = (self.sheet_id(*to), self.s(from).clone());
            let new_row = self.s(*to).rows.ids.find(row).expect("just made");
            let made: Vec<Str> = (0..2).map(|i| self.col_id(*to, self.cols(*to)[i])).collect();
            for (col, _) in s.cells.in_row(old_row) {
                let Some((_, _, dest)) = moved.get(&(from, old_row, col)) else {
                    if !cols.get(&col).is_some_and(|f| whole.contains(f)) {
                        lost.push(self.address((from, old_row), col));
                    }
                    continue;
                };
                if let Some(format) = s.formats.get(old_row, col) {
                    ops.push(Op::SetFormat { sheet: to_id.clone(), row: row.clone(), col: dest.clone(), format: Some(format.clone()), hidden: false });
                }
                if made.contains(dest) {
                    continue; // made already
                }
                let mut content = s.content(old_row, col);
                if let Some(Content::Formula(f)) = &content {
                    let mut follow = self.follow(&moved, &rows, &to_id, &pack, true);
                    let f = follow.go(&Json::parse(f).expect("its own JSON"));
                    let col = self.col(*to, dest).expect("its column");
                    out.formulas.extend(follow.problems.into_iter().map(|why| ((*to, new_row), col, why)));
                    content = Some(Content::Formula(f.to_string().into()));
                }
                ops.push(set_cell(&to_id, row, dest, content));
            }
            // Fields the sheet there holds differently: written as values.
            let here = Who { sheet: *to, row: Some(new_row), row_id: row.clone(), ..e.clone() };
            let t = &schema.types[&e.ty];
            for (f, (value, formula)) in t.fields.iter().zip(values).filter(|(f, v)| whole.contains(&f.id) && !matches!(v.0, Json::Null)) {
                let first = self.layout(*to, &e.ty).into_iter().find(|c| c.field == f.id).and_then(|c| self.col(*to, &c.col));
                if let Some(col) = first.filter(|_| *formula) {
                    let why = format!("{} is laid out differently on {}, so it's written there as its value", f.name, self.s(*to).name);
                    out.formulas.push(((*to, new_row), col, why));
                }
                ops.extend(self.field_ops(&here, &f.name, value, true)?);
            }
        }

        // Formulas anywhere else that read the moved cells. Those filled down are one text, kept once, with
        // the rows it names apart (share.rs): few are read through.
        let gone: HashSet<&str> = rows.iter().map(|p| self.s(p.0).rows.id(p.1)).collect();
        for (n, s) in self.sheets() {
            let mut texts: HashMap<*const u8, bool> = HashMap::new();
            for (row, col, c) in s.cells.iter() {
                let Slot::Formula(f, others) = c else { continue };
                if rows.contains(&(n, row)) {
                    continue;
                }
                let read = || Json::parse(&share::formula_json(f, others, s.rows.id(row))).expect("its own JSON");
                // Every one to be followed whatever rows it names: it names a sheet without saying so, or a row in its text.
                let always = *texts.entry(f.as_ptr()).or_insert_with(|| f.contains("\"row\":\"") || any_elsewhere(&read(), &s.id));
                if !always && !share::rows(others).any(|r| gone.contains(r)) {
                    continue;
                }
                let mut follow = self.follow(&moved, &rows, &s.id, &s.pack, false);
                let f = follow.go(&read());
                if follow.changed {
                    ops.push(set_cell(&s.id, &s.rows.id(row).into(), &s.cols.id(col).into(), Some(Content::Formula(f.to_string().into()))));
                }
                out.formulas.extend(follow.problems.into_iter().map(|why| ((n, row), col, why)));
            }
        }

        // Then the old rows go.
        ops.extend(self.rows_gone(plans.iter().map(|x| &x.0.e)));
        out.ops = ops;
        for (k, l) in [("moved", named), ("needs", needs), ("breaks", breaks), ("lost", lost)] {
            out.report.set(k, l.into());
        }
        Ok(out)
    }
    fn follow<'a>(&'a self, moved: &'a Moved, rows: &'a HashSet<Place>, host: &'a Str, pack: &'a Str, moves: bool) -> Follow<'a> {
        Follow { doc: self.doc(), book: &self.p.eng.book, moved, rows, host, pack, moves, changed: false, problems: Vec::new() }
    }

    /// For entities about to move to a pack: refs in them to entities it can't reach (moving those
    /// along would mend them), and refs to them from entities that won't reach them there (the same).
    fn out_of_reach(&mut self, moving: &IndexMap<Place, Who>, pack: &Str) -> (Vec<Json>, Vec<Json>) {
        let r = self.p.reads();
        let (doc, schema) = (r.doc(), r.v.schema);
        let pack_of = |p: Place| &r.s(p.0).pack;
        let reaches = |from: &Str, to: &Str, down: bool| can_reach(doc, from, to) || (down && can_reach(doc, to, from));
        // The entity a ref goes to: the first active one with its ID, of a type the ref may point at;
        // none when that's more than one type (§5.2).
        let mut known: HashMap<(Str, Option<Vec<Str>>), Option<Place>> = HashMap::new();
        let mut target = |id: &Str, targets: Option<Vec<Str>>| {
            *known.entry((id.clone(), targets)).or_insert_with_key(|(id, targets)| {
                let mut ok = r.with_id(id);
                ok.retain(|x| x.1.active && schema.ref_accepts(targets, r.h.ty(x.1)));
                let first = ok.first()?;
                ok.iter().all(|x| x.1.ty == first.1.ty).then_some(first.0)
            })
        };
        // Each entity's refs that the test says break: `{from, fromType, field, to, toType}`.
        let mut broken = |places: Vec<Place>, test: &dyn Fn(Place, Place, &Str, bool) -> bool| {
            let mut out = Vec::new();
            for p in places {
                let Some(e) = r.entity(p) else { continue };
                for (x, f) in e.fields.iter().zip(&e.ty.fields) {
                    let mut refs = Vec::new();
                    x.value.iter().for_each(|v| refs_with_targets(schema, v, Some(&f.ty), &mut refs));
                    for (id, targets) in refs {
                        if let Some(t) = target(&id, targets).filter(|t| test(p, *t, &id, f.descendants)) {
                            let ty = r.h.ty(r.h.rec(t).expect("its record"));
                            out.push(obj! {"from": e.id.as_deref().unwrap_or(""), "fromType": &e.ty.name, "field": &f.name, "to": &id, "toType": ty});
                        }
                    }
                }
            }
            out
        };
        let sorted = |mut l: Vec<Place>| {
            l.sort_by_cached_key(|p| r.v.order(*p));
            l
        };
        let needs = broken(sorted(moving.keys().copied().collect()), &|_, t, _, down| !moving.contains_key(&t) && !reaches(pack, pack_of(t), down));
        // Who may refer to them, in the document's order.
        let ids: HashSet<&str> = moving.values().filter_map(|e| e.id.as_deref()).collect();
        let lows: HashSet<u32> = ids.iter().filter_map(|id| r.h.ids.lows.find(&id.to_lowercase())).collect();
        let mut users = r.h.users(&lows);
        users.retain(|p| !moving.contains_key(p));
        let breaks = broken(sorted(users), &|p, t, id, down| {
            let from = pack_of(p);
            ids.contains(&**id) && moving.contains_key(&t) && reaches(from, pack_of(t), down) && !reaches(from, pack, down)
        });
        (needs, breaks)
    }

    /// A move reviewed, as the move panel shows it: what the entities refer to that the pack can't
    /// reach is offered to move along, ticked; what refers to them and would lose them is offered, not
    /// ticked; `choices` ticks or unticks offers by their `key`. The preview moves the ticked ones too,
    /// and what they refer to is offered in turn.
    pub fn review_move(&mut self, ids: &[Json], pack: Option<&str>, sheet: Option<&Str>, choices: &Map) -> Json {
        let key = |id: &str, ty: &str| Str::from(format!("{ty}:{id}"));
        // Each by its type, so those sharing an ID with another type are told apart (§5.2).
        let mut all: IndexMap<Str, Json> = IndexMap::new();
        let mut here: HashSet<Str> = HashSet::new();
        let mut error: Option<String> = None;
        for id in ids {
            match self.find_name(id) {
                Ok(e) => {
                    here.insert(self.s(e.sheet).pack.clone());
                    all.insert(key(e.name(), &e.ty), obj! {"id": e.name(), "type": &e.ty});
                }
                Err(e) => {
                    error.get_or_insert(e.message.to_string());
                }
            }
        }
        let to = pack.map(Str::from).unwrap_or_else(|| {
            let packs = &self.doc().packs;
            packs.values().find(|p| !here.contains(&p.id)).or(packs.values().next()).expect("the root, at least").name.clone()
        });
        let mut offers: IndexMap<Str, Json> = IndexMap::new();
        let mut report = Json::Null;
        for _ in 0..if error.is_some() { 0 } else { 20 } {
            let names: Vec<Json> = all.values().cloned().collect();
            report = match self.report_of(|w| w.move_entities(&names, &to, sheet.filter(|s| !s.is_empty()))) {
                Ok(r) => r,
                Err(e) => {
                    (error, report) = (Some(e.message.to_string()), Json::Null);
                    break;
                }
            };
            for (part, start) in [("needs", true), ("breaks", false)] {
                for n in report.get(part).and_then(Json::arr).into_iter().flatten() {
                    let t = |k: &str| n.text(k).map_or("", |t| t);
                    let (id, ty) = if start { (t("to"), t("toType")) } else { (t("from"), t("fromType")) };
                    let why = if start { format!("{}.{} refers to it, and {to} can't reach where it is", t("from"), t("field")) } else { format!("its {} refers to {}, and won't reach it in {to}", t("field"), t("to")) };
                    let k = key(id, ty);
                    if !all.contains_key(&k) {
                        offers.entry(k.clone()).or_insert_with(|| obj! {"id": id, "type": ty, "key": &k, "why": why.as_str(), "start": start});
                    }
                }
            }
            let before = all.len();
            for (k, o) in &offers {
                let on = choices.get(k).filter(|c| !matches!(c, Json::Null)).or(o.get("start"));
                if matches!(on, Some(Json::Bool(true))) && !all.contains_key(k) {
                    all.insert(k.clone(), obj! {"id": o.text("id"), "type": o.text("type")});
                }
            }
            if all.len() == before {
                break;
            }
        }
        let offers: Vec<Json> = offers.into_values().collect();
        let all: Vec<Json> = all.into_values().collect();
        obj! {"pack": &to, "all": all, "offers": offers, "report": report, "error": error.as_deref()}
    }
}
