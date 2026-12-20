//! The variants page (DESIGN §15.8, core's api/variants.ts): each dimension's values, their
//! states, and what depends on each.

use super::condition::Condition;
use super::overrides::{row_condition, source_text};
use super::records::NONE;
use super::variants::variants_of;
use super::version::Reads;
use crate::json::{Json, Map, Str};
use crate::obj;
use crate::resolve::Resolved;
use indexmap::IndexMap;
use std::collections::{HashMap, HashSet};

/// Which of the dimensions' values a condition names: those it's limited to, and its bounds'.
fn named(schema: &Resolved, c: &Condition, mut each: impl FnMut(&Str, &Str)) {
    c.is.iter().for_each(|(d, v)| each(d, v));
    for (name, r) in &c.ranges {
        let Some(d) = schema.dimensions.iter().find(|d| d.name == *name) else { continue };
        [r.from, r.until].into_iter().flatten().filter_map(|i| d.values.get_index(i)).for_each(|v| each(name, v));
    }
}
/// The one value of a dimension a condition holds for, if it's limited to one.
fn only_value(schema: &Resolved, c: &Condition, dim: &str) -> Option<Str> {
    if let Some((_, v)) = c.is.iter().find(|x| *x.0 == *dim) {
        return Some(v.clone());
    }
    let d = schema.dimensions.iter().find(|d| *d.name == *dim)?;
    let r = c.ranges.iter().find(|x| *x.0 == *dim)?.1;
    let (a, b) = (r.from.unwrap_or(0), r.until.unwrap_or(d.values.len()));
    if b == a + 1 { d.values.get_index(a).cloned() } else { None }
}

impl Reads<'_> {
    /// `today` (YYYY-MM-DD) says which retire-after dates have passed.
    pub fn dimensions(&self, today: &str) -> Json {
        let schema = self.v.schema;
        // Overrides naming each value, and each entity's rows' conditions (None: plain).
        let mut overrides: HashMap<(Str, Str), usize> = HashMap::new();
        let mut places: IndexMap<(u32, u32), Vec<Option<Condition>>> = IndexMap::new();
        if !schema.dimensions.is_empty() {
            let mut count = |c: &Condition| named(schema, c, |d, v| *overrides.entry((d.clone(), v.clone())).or_insert(0) += 1);
            for r in self.v.data() {
                for &row in r.rows() {
                    let Some(rec) = self.h.rec((r.n, row)).filter(|e| e.active && e.id != NONE) else { continue };
                    if let Some(c) = &rec.cond {
                        let c = row_condition(schema, c).ok();
                        c.iter().for_each(&mut count);
                        places.entry((rec.ty, rec.id)).or_default().push(c);
                    }
                    let shape = r.shape(schema.types.get_index_of(self.h.ty(rec)).expect("a type"));
                    if !shape.overrides.is_empty() {
                        let e = self.entity((r.n, row)).expect("its entity");
                        r.overrides(&e).iter().for_each(|o| count(&o.condition));
                    }
                }
            }
            // A plain row is everywhere.
            places.retain(|&(ty, id), _| !self.with_id(self.h.ids.names.id(id)).iter().any(|x| x.1.active && x.1.ty == ty && x.1.cond.is_none()));
        }
        let mut only: HashMap<(Str, Str), usize> = HashMap::new();
        for l in places.values() {
            let Some(l) = l.iter().map(Option::as_ref).collect::<Option<Vec<_>>>() else { continue };
            for d in &schema.dimensions {
                let vs: HashSet<Option<Str>> = l.iter().map(|c| only_value(schema, c, &d.name)).collect();
                if let (1, Some(Some(v))) = (vs.len(), vs.into_iter().next()) {
                    *only.entry((d.name.clone(), v)).or_insert(0) += 1;
                }
            }
        }

        let mut counts = self.translation_counts();
        let schema_json = &self.doc().schema.json;
        let defs = schema_json.get("dimensions").and_then(Json::arr).map_or(&[][..], |l| l);
        let one = |def: &Json| -> Option<Json> {
            let name = def.text("name")?;
            let locale = schema.locale.as_ref().filter(|_| **name == *"locale");
            let d = schema.dimensions.iter().find(|d| d.name == *name);
            let values: Vec<&Str> = match (locale, d) {
                (Some(l), _) => l.values.iter().collect(),
                (_, Some(d)) => d.values.iter().collect(),
                _ => return None,
            };
            let value = |v: &Str| {
                let key = (name.clone(), v.clone());
                let dep = def.get("deprecated").and_then(|d| d.get(v));
                let mut m = Map::new();
                m.set("value", v.into());
                m.set("state", if dep.is_some() { "deprecated" } else { "active" }.into());
                m.set("overrides", overrides.get(&key).copied().unwrap_or(0).into());
                m.set("onlyHere", only.get(&key).copied().unwrap_or(0).into());
                if let Some(at) = dep.and_then(|d| d.text("retireAfter")) {
                    m.set("retireAfter", at.into());
                    if **at < *today {
                        m.set("due", true.into());
                    }
                }
                if let Some([done, stale, missing]) = locale.and_then(|_| counts.remove(v)) {
                    m.set("translations", obj! {"done": done, "stale": stale, "missing": missing});
                }
                Json::from(m)
            };
            let values: Vec<Json> = values.into_iter().map(value).collect();
            let retired = def.get("retired").cloned().unwrap_or_else(|| Vec::new().into());
            let out = obj! {"name": name, "ordered": d.is_some_and(|d| d.ordered), "values": values, "retired": retired};
            Some(if let Some(l) = locale { out.with("base", (&l.base).into()) } else { out })
        };
        let mut one = one;
        let dimensions: Vec<Json> = defs.iter().filter_map(&mut one).collect();
        obj! {"dimensions": dimensions, "variants": variants_of(schema).map_or(0, |l| l.len()), "files": self.file_counts()}
    }

    /// Each locale other than the base: its translations done, stale and missing, over every active entity's localized text.
    fn translation_counts(&self) -> HashMap<Str, [usize; 3]> {
        let schema = self.v.schema;
        let Some(loc) = &schema.locale else { return HashMap::new() };
        let mut out: HashMap<Str, [usize; 3]> = loc.others.iter().map(|l| (l.clone(), [0; 3])).collect();
        let localized: Vec<Vec<bool>> = schema.types.keys().map(|t| self.localized(t)).collect();
        for r in self.v.data() {
            for &row in r.rows() {
                let p = (r.n, row);
                let Some(rec) = self.h.rec(p).filter(|e| e.active && e.id != NONE) else { continue };
                let ty = schema.types.get_index_of(self.h.ty(rec)).expect("a type");
                if !localized[ty].contains(&true) || !self.is_main(p, rec) {
                    continue;
                }
                let e = self.entity(p).expect("its entity");
                let trs: Vec<_> = r.translations(row, e.shape).collect();
                for (i, f) in e.ty.fields.iter().enumerate().filter(|x| localized[ty][x.0]) {
                    let value = e.fields[i].value.as_ref();
                    if source_text(value).is_empty() {
                        continue;
                    }
                    for l in &loc.others {
                        let tr = trs.iter().find(|x| x.of.def.id == f.id && x.of.locale == *l).filter(|x| x.text.as_ref().is_some_and(|t| !t.is_empty()));
                        let at = tr.map_or(2, |x| super::api::stale(x, value) as usize);
                        out.get_mut(l).expect("a locale")[at] += 1;
                    }
                }
            }
        }
        out
    }
}
