//! Forms (DESIGN §9.3; core's api/form.ts): one entity's fields, each with its value, the formula
//! computing it, its cell and its issues; its translations, overrides and values in experiments' arms.

use super::api::stale;
use super::overrides::{Override, rows_where};
use super::read::{Col, Entity, Row};
use super::version::{Answer, Reads, display, refuse};
use super::{At, Issue};
use crate::doc::Kind;
use crate::formula::engine::Place;
use crate::formula::value::Scalar;
use crate::json::{Json, Map, Str};
use crate::obj;
use std::collections::HashSet;

type Issues<'v> = Vec<&'v Issue>;

impl<'v> Reads<'v> {
    /// The form of the entity on a row, commented out or not; None for any other row.
    pub fn form_at(&self, p: Place) -> Option<Json> {
        let e = self.entity(p)?;
        // An override row's form is its entity's (§15.3).
        let mut rows = vec![p];
        if let Some(id) = e.id.as_ref().filter(|_| !self.v.schema.dimensions.is_empty()) {
            rows.extend(self.with_id(id).iter().filter(|x| x.0 != p && *self.h.ty(x.1) == e.ty.name).map(|x| x.0));
        }
        let mut all: Vec<Entity> = rows.into_iter().filter_map(|p| self.entity(p)).collect();
        let main = if e.cond.is_none() { 0 } else { super::overrides::main_row(self.v.schema, &all.iter().map(|r| (r.active, r.cond.as_deref())).collect::<Vec<_>>()).unwrap_or(0) };
        let main = all.remove(main);
        all.retain(|r| r.cond.is_some() && r.active);
        Some(self.form_json(&main, &all))
    }

    /// The form of the entity with an ID (any case): the first active one, else the first commented-out one.
    pub fn form(&self, id: &str, ty: Option<&str>) -> Answer<Json> {
        let mut found = self.h.with_id(&self.v, id);
        found.retain(|x| ty.is_none_or(|t| **self.h.ty(x.1) == *t));
        let first = found.iter().find(|x| x.1.active).or(found.first());
        first.and_then(|x| self.form_at(x.0)).map_or_else(|| refuse("not-found", format!("No entity {id}")), Ok)
    }

    /// Which of a type's fields are localized (§15.5): those declared to vary by locale, and any other
    /// text with a translation column on some sheet.
    pub fn localized(&self, ty: &str) -> Vec<bool> {
        let schema = self.v.schema;
        let Some((i, t)) = schema.types.get_full(ty).map(|x| (x.0, x.2)) else { return Vec::new() };
        if schema.locale.is_none() {
            return vec![false; t.fields.len()];
        }
        let mut out: Vec<bool> = t.fields.iter().map(|f| f.varies.iter().any(|v| **v == *"locale") && f.ty.translatable()).collect();
        for r in self.v.readers.iter().filter(|r| r.s.layouts.contains_key(ty)) {
            r.shape(i).translations.iter().for_each(|c| out[c.field] = true);
        }
        // A scratch sheet can have a layout too, left from when it held entities.
        for s in self.doc().sheets.values().filter(|s| s.kind == Kind::Scratch && s.layouts.contains_key(ty)) {
            super::read::Shape::new(schema, s, t).translations.iter().for_each(|c| out[c.field] = true);
        }
        out
    }

    fn cell_at(&self, at: &At) -> Option<Json> {
        let col = at.col.as_ref()?;
        let (r, c) = (self.rows(at.sheet).pos(at.row)?, self.col_pos(at.sheet, col)?);
        let s = self.s(at.sheet);
        Some(obj! {"sheet": &s.id, "row": s.rows.id(at.row), "col": col, "rowPos": r - 1, "colPos": c - 1})
    }
    fn issue_list(&self, l: &[&Issue]) -> Json {
        l.iter().map(|i| self.v.issue_json(i)).collect::<Vec<_>>().into()
    }
    fn row_pos(&self, p: Place) -> usize {
        self.rows(p.0).pos(p.1).map_or(0, |r| r - 1)
    }
    fn override_json(&self, o: &Override, issues: &[&Issue], row: Option<usize>) -> Json {
        let col = o.at.col.as_ref().and_then(|c| self.s(o.at.sheet).cols.ids.find(c));
        let mut m = Map::new();
        m.set("condition", (&o.text).into());
        m.set("formula", if o.formula { self.formula_at(o.at.sheet, o.at.row, col).into() } else { Json::Null });
        m.set("cell", self.cell_at(&o.at).into());
        m.set("issues", self.issue_list(issues));
        if let Some(r) = row {
            m.set("rowPos", r.into());
        }
        if o.value.is_some() {
            m.set("value", self.value(&o.def.ty, o.value.as_ref()));
        } else if o.error.is_some() {
            m.set("invalid", display(&self.raw(o.at.sheet, o.at.row, col)).into());
        }
        m.into()
    }

    fn form_json(&self, e: &Entity, layers: &[Entity]) -> Json {
        let schema = self.v.schema;
        let r = self.v.reader(e.sheet).expect("its sheet");
        let here = (e.sheet, e.row);
        let issues: Issues = self.issues_on(here).collect();
        let mut used: HashSet<*const Issue> = HashSet::new();
        let on_col = |l: &Issues<'v>, c: &Str| l.iter().copied().filter(|i| i.at.as_ref().and_then(|a| a.col.as_ref()) == Some(c)).collect::<Issues>();
        let localized = self.localized(&e.ty.name);
        let mut overridden = vec![false; e.ty.fields.len()];
        e.shape.overrides.iter().for_each(|c| overridden[c.field] = true);
        // Override rows' overrides (§15.3), with their cells' issues, and their rows' others.
        let mut from_rows: Vec<(Override, usize, Issues)> = Vec::new();
        let mut layer_issues: Issues = Vec::new();
        for l in layers {
            let theirs: Issues = self.issues_on((l.sheet, l.row)).collect();
            let mut told: HashSet<*const Issue> = HashSet::new();
            for o in self.v.reader(l.sheet).expect("its sheet").row_layers(l) {
                let mine = on_col(&theirs, o.at.col.as_ref().expect("a cell"));
                told.extend(mine.iter().map(|i| *i as *const _));
                overridden[o.field] = true;
                from_rows.push((o, self.row_pos((l.sheet, l.row)), mine));
            }
            layer_issues.extend(theirs.iter().filter(|i| !told.contains(&(**i as *const _))));
        }
        let translations: Vec<_> = r.translations(e.row, e.shape).collect();
        let own = r.overrides(e);
        let mut fields: Vec<Map> = Vec::new();
        for (i, f) in e.ty.fields.iter().enumerate() {
            let (entry, cols) = (&e.fields[i], &e.shape.cols[i]);
            let said = format!("{} ", f.name);
            let mine: Issues = issues
                .iter()
                .copied()
                .filter(|x| match x.at.as_ref().and_then(|a| a.col.as_ref()) {
                    Some(c) => cols.iter().any(|k| k.col.id == *c),
                    None => x.message.starts_with(&said),
                })
                .collect();
            used.extend(mine.iter().map(|i| *i as *const _));
            let mut formula = None;
            let mut cell = cols.first().map(|c| &c.col);
            if entry.formula
                && let Some((text, c)) = cols.iter().find_map(|c| Some((self.formula_at(e.sheet, e.row, c.col.n)?, &c.col)))
            {
                (formula, cell) = (Some(text), Some(c));
            }
            let mut out = Map::new();
            out.set("name", (&f.name).into());
            out.set("formula", formula.into());
            out.set("cell", cell.and_then(|c| self.cell_at(&e.cell(&c.id))).into());
            out.set("issues", self.issue_list(&mine));
            match self.value(&f.ty, entry.value.as_ref()) {
                Json::Null if entry.invalid => {
                    let raw = cols.iter().map(|c| self.raw(e.sheet, e.row, c.col.n)).find(|v| !matches!(v, Scalar::Blank));
                    if let Some(v) = raw {
                        out.set("invalid", display(&v).into());
                    }
                }
                Json::Null => {}
                v => out.set("value", v),
            }
            if let Some(loc) = schema.locale.as_ref().filter(|_| localized[i]) {
                let each = loc.others.iter().map(|l| {
                    let Some(tr) = translations.iter().find(|t| t.of.field == i && t.of.locale == *l) else {
                        return obj! {"locale": l, "text": Json::Null, "formula": Json::Null, "stale": false, "cell": Json::Null, "issues": Vec::<Json>::new()};
                    };
                    let theirs = on_col(&issues, &tr.of.col.id);
                    used.extend(theirs.iter().map(|i| *i as *const _));
                    let formula = if tr.formula { self.formula_at(e.sheet, e.row, tr.of.col.n) } else { None };
                    obj! {"locale": l, "text": tr.text.as_deref(), "formula": formula, "stale": stale(tr, entry.value.as_ref()), "cell": self.cell_at(&e.cell(&tr.of.col.id)), "issues": self.issue_list(&theirs)}
                });
                out.set("translations", each.collect::<Vec<_>>().into());
            }
            if !schema.dimensions.is_empty() && (overridden[i] || f.varies.iter().any(|d| **d != *"locale")) {
                let mut l: Vec<Json> = Vec::new();
                for o in own.iter().filter(|o| o.field == i) {
                    let theirs = on_col(&issues, o.at.col.as_ref().expect("a cell"));
                    used.extend(theirs.iter().map(|i| *i as *const _));
                    l.push(self.override_json(o, &theirs, None));
                }
                l.extend(from_rows.iter().filter(|x| x.0.field == i).map(|(o, row, theirs)| self.override_json(o, theirs, Some(*row))));
                out.set("overrides", l.into());
            }
            fields.push(out);
        }
        let experiments = self.arms_of(e, &mut fields);
        let s = self.s(e.sheet);
        let mut out = Map::new();
        out.set("type", (&e.ty.name).into());
        out.set("id", e.id.as_ref().into());
        out.set("active", e.active.into());
        out.set("pack", (&s.pack).into());
        out.set("sheet", (&s.id).into());
        out.set("row", s.rows.id(e.row).into());
        out.set("rowPos", self.row_pos(here).into());
        out.set("keepHere", self.keeps_here(e).into());
        out.set("fields", fields.into_iter().map(Json::from).collect::<Vec<_>>().into());
        let rest: Issues = issues.iter().copied().filter(|i| !used.contains(&(*i as *const _))).chain(layer_issues).collect();
        out.set("rowIssues", self.issue_list(&rest));
        let conds: Vec<Option<&str>> = std::iter::once(e).chain(layers).map(|r| r.cond.as_deref()).collect();
        if let Some(l) = rows_where(schema, &conds) {
            out.set("where", l.iter().map(|x| Json::from(x.as_str())).collect::<Vec<_>>().into());
        }
        if !experiments.is_empty() {
            out.set("experiments", experiments.into());
        }
        out.into()
    }

    /// The rows of an experiment's arm, as entities.
    pub fn arm_rows(&self, arm: &str) -> Vec<Entity<'_>> {
        let of = self.v.readers.iter().filter(|r| r.s.kind == Kind::Arm && *r.s.pack == *arm);
        of.flat_map(|r| r.rows().iter().filter_map(|&row| if let Row::Entity(e, _) = r.read(row) { Some(e) } else { None })).collect()
    }

    /// Experiments' arms with a row for an entity (§15.6), and each field's values in them.
    fn arms_of(&self, e: &Entity, fields: &mut [Map]) -> Vec<Json> {
        let mut out = Vec::new();
        let Some(id) = &e.id else { return out };
        for x in self.doc().experiments.values() {
            for a in &x.arms {
                for r in self.arm_rows(&a.id) {
                    if !r.active || r.id.as_ref() != Some(id) || r.ty.name != e.ty.name {
                        continue;
                    }
                    let head = || {
                        let mut m = Map::new();
                        m.set("experiment", (&x.name).into());
                        m.set("arm", (&a.name).into());
                        m.set("state", (&x.state).into());
                        m
                    };
                    let mut m = head();
                    if r.removed {
                        m.set("removed", true.into());
                    }
                    if let Some(c) = &r.cond {
                        m.set("condition", c.into());
                    }
                    let s = self.s(r.sheet);
                    m.set("sheet", (&s.id).into());
                    m.set("row", s.rows.id(r.row).into());
                    m.set("rowPos", self.row_pos((r.sheet, r.row)).into());
                    out.push(m.into());
                    if r.removed {
                        continue;
                    }
                    let theirs: Issues = self.issues_on((r.sheet, r.row)).collect();
                    for (i, entry) in r.fields.iter().enumerate().filter(|x| r.has(x.0)) {
                        if entry.value.is_none() && !entry.formula && !entry.invalid {
                            continue;
                        }
                        let cols = &r.shape.cols[i];
                        let first: &Col = &cols[0].col;
                        let mine: Issues = theirs.iter().copied().filter(|x| x.at.as_ref().and_then(|a| a.col.as_ref()).is_some_and(|c| cols.iter().any(|k| k.col.id == *c))).collect();
                        let mut f = head();
                        if let Some(c) = &r.cond {
                            f.set("condition", c.into());
                        }
                        f.set("formula", if entry.formula { self.formula_at(r.sheet, r.row, first.n).into() } else { Json::Null });
                        f.set("cell", self.cell_at(&r.cell(&first.id)).into());
                        f.set("issues", self.issue_list(&mine));
                        if entry.value.is_some() {
                            f.set("value", self.value(&r.ty.fields[i].ty, entry.value.as_ref()));
                        } else if entry.invalid {
                            f.set("invalid", display(&self.raw(r.sheet, r.row, first.n)).into());
                        }
                        let mut l = fields[i].get("arms").and_then(Json::arr).cloned().unwrap_or_default();
                        l.push(f.into());
                        fields[i].set("arms", l.into());
                    }
                }
            }
        }
        out
    }
}
