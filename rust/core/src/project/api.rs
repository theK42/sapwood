//! Entities as the API gives them (core's api/sapwood.ts: get, query, singleton):
//! `{$type, $id, $pack, $sheet, $active, …fields}`, as stored, or as a locale or a variant sees them.

use super::filter::Filter;
use super::overrides::{basis_of, is_stale, rows_where, source_text, translation_value};
use super::read::{Entity, SingletonEntry, Translation};
use super::records::{NONE, Rec};
use super::values::FieldValue;
use super::variants::{Variant, bare, parse_variant, resolve_text, value_json};
use super::version::{Answer, Reads, refuse};
use crate::formula::book::{SheetN, pack_name, root};
use crate::formula::engine::{Key, Place};
use crate::formula::value::Scalar;
use crate::json::{Json, Map, Str};
use crate::lines::each;
use crate::obj;
use crate::resolve::FieldType;
use crate::text::js_cmp;
use std::sync::Arc;

/// What a query or a `get` asks to see entities as.
#[derive(Default)]
pub struct As {
    locale: Option<Str>,
    variant: Option<Variant>,
}

#[derive(Default)]
pub struct Query {
    /// `field<op>value`, every one to hold (filter.rs).
    pub conditions: Vec<Str>,
    /// A pack's name.
    pub pack: Option<Str>,
    pub inactive: bool,
    pub locale: Option<Str>,
    pub variant: Option<Str>,
}

/// What a cell holds as JSON: an error as null.
pub fn plain(v: &Scalar) -> Json {
    match v {
        Scalar::Num(n) => Json::Num(*n),
        Scalar::Bool(b) => Json::Bool(*b),
        Scalar::Text(t) => t.into(),
        _ => Json::Null,
    }
}
fn invalid(v: Json) -> Json {
    obj! {"$invalid": v}
}
/// A translation made from other text than the field's now (§15.4).
pub fn stale(tr: &Translation, base: Option<&FieldValue>) -> bool {
    tr.text.is_some() && tr.basis.as_ref().is_some_and(|b| *b != basis_of(&source_text(base)))
}

impl<'v> Reads<'v> {
    /// The variant and locale a read asks for, checked: a variant may name the locale too.
    pub fn read_as(&self, locale: Option<&Str>, variant: Option<&Str>) -> Answer<As> {
        let schema = self.v.schema;
        let mut out = As { locale: locale.cloned(), variant: None };
        if let Some(t) = variant {
            match parse_variant(schema, t) {
                Err(m) => return refuse("bad-value", m),
                Ok((x, l)) => {
                    out.variant = Some(x);
                    if let Some(l) = l {
                        if let Some(had) = out.locale.as_ref().filter(|had| **had != l) {
                            return refuse("bad-value", format!("The variant names {l}, and the locale is {had}: say one"));
                        }
                        out.locale = Some(l);
                    }
                }
            }
        }
        if let Some(l) = &out.locale {
            match &schema.locale {
                None => return refuse("bad-value", "The schema declares no locales"),
                Some(loc) if !loc.values.contains(l) => {
                    let all = loc.values.iter().map(|s| &**s).collect::<Vec<_>>().join(", ");
                    return refuse("bad-value", format!("\"{l}\" isn't one of the schema's locales ({all})"));
                }
                _ => {}
            }
        }
        Ok(out)
    }

    /// One entity by its exact ID, commented out or not.
    pub fn get(&self, id: &str, ty: Option<&str>, locale: Option<&Str>, variant: Option<&Str>) -> Answer<Json> {
        let how = self.read_as(locale, variant)?;
        let at = self.find(id, ty)?;
        let e = self.entity(at).expect("the entity");
        let others = self.override_rows(&e);
        let mut j = self.entity_json(&e, &others);
        if let Some(x) = &how.variant {
            match self.in_variant(&e, &others, &j, x) {
                Some(v) => j = v,
                None => {
                    let places = j.get("$where").and_then(Json::arr).map(|l| l.iter().filter_map(|x| x.str()).map(|s| &**s).collect::<Vec<_>>().join(" or "));
                    return refuse("not-found", format!("{id} doesn't exist in {}: it exists {}", x.name, places.as_deref().unwrap_or("nowhere")));
                }
            }
        }
        Ok(match &how.locale {
            Some(l) => self.in_locale(&e, &j, l),
            None => j,
        })
    }

    /// The entity with this ID. With duplicates (an error), the active one; more than one active, or several commented out, is ambiguous.
    pub fn find(&self, id: &str, ty: Option<&str>) -> Answer<Place> {
        let schema = self.v.schema;
        let found = self.with_id(id);
        if let Some(t) = ty.filter(|t| !schema.types.contains_key(*t) && !schema.traits.contains_key(*t)) {
            return refuse("unknown-type", format!("No type or trait called {t}"));
        }
        let kinds = |l: &[(Place, &'v Rec)]| {
            let mut k: Vec<&'v Str> = l.iter().map(|x| self.h.ty(x.1)).collect();
            k.sort_by(|a, b| js_cmp(a, b));
            k.dedup();
            k.into_iter().map(|s| &**s).collect::<Vec<&str>>()
        };
        let all: Vec<(Place, &'v Rec)> = found.iter().copied().filter(|x| ty.is_none_or(|t| self.is_a(x.1, t))).collect();
        if !found.is_empty() && all.is_empty() {
            return refuse("not-found", format!("No {} \"{id}\": it's the ID of a {}", ty.unwrap_or(""), kinds(&found).join(" and a ")));
        }
        // Types may share an ID (§5.2): the ID alone doesn't say which.
        let k = kinds(&all);
        if k.len() > 1 {
            return refuse("ambiguous", format!("\"{id}\" is the ID of a {}: say which type", k.join(" and a ")));
        }
        let active: Vec<(Place, &'v Rec)> = all.iter().copied().filter(|x| x.1.active).collect();
        let live = if active.is_empty() { &all } else { &active };
        if live.len() == 1 {
            return Ok(live[0].0);
        }
        // Override rows (§15.3) are layers of one entity: its main row stands for it.
        if !live.is_empty() && live.iter().filter(|x| x.1.cond.is_none()).count() < 2 {
            return Ok(live[self.main(live).expect("a main row")].0);
        }
        if all.is_empty() {
            let near = self.h.with_id(&self.v, id).first().and_then(|x| self.h.id(x.1)).filter(|n| !n.is_empty());
            if schema.types.get(id).is_some_and(|t| t.singleton) {
                return refuse("singleton", format!("{id} is a singleton, not an entity: read it with singleton(\"{id}\")"));
            }
            return refuse("not-found", format!("No entity \"{id}\"{}", near.map_or(String::new(), |n| format!(" (IDs are case-sensitive: did you mean \"{n}\"?)"))));
        }
        let places: Vec<String> = live.iter().map(|x| format!("{} row {}", self.s(x.0.0).name, self.rows(x.0.0).pos(x.0.1).unwrap_or(0))).collect();
        refuse("ambiguous", format!("Several entities have the ID \"{id}\" ({}); fix the duplicate first", places.join(", ")))
    }
    /// Whether it's of a type, or of one with a trait.
    pub fn is_a(&self, r: &Rec, name: &str) -> bool {
        let ty = self.h.ty(r);
        **ty == *name || self.v.schema.types.get(ty).is_some_and(|t| t.traits.contains(name))
    }

    /// An entity's other rows (§15.3): its override rows, active and of its type.
    pub fn override_rows(&self, e: &Entity) -> Vec<Entity<'_>> {
        let Some(id) = e.id.as_ref().filter(|_| !self.v.schema.dimensions.is_empty()) else { return Vec::new() };
        let rows = self.with_id(id);
        rows.iter().filter(|(p, r)| r.cond.is_some() && r.active && *self.h.ty(r) == e.ty.name && *p != (e.sheet, e.row)).filter_map(|x| self.entity(x.0)).collect()
    }

    pub fn value(&self, ty: &FieldType, v: Option<&FieldValue>) -> Json {
        v.map_or(Json::Null, |v| value_json(self.v.schema, Some(ty), v, &bare, false))
    }
    pub fn formula_at(&self, n: SheetN, row: u32, col: Option<u32>) -> Option<String> {
        self.v.sheets.formula_text(Key::new(n, row, col?))
    }
    /// What a cell holds, where it can't be read as it should be.
    pub fn raw(&self, n: SheetN, row: u32, col: Option<u32>) -> Scalar {
        col.map_or(Scalar::Blank, |c| self.v.sheets.value(Key::new(n, row, c)))
    }

    /// An entity as JSON: its fields; its translations (`field@locale`); its overrides (`field@condition`),
    /// its override rows' among them; which of those are stale; and where it exists.
    pub fn entity_json(&self, e: &Entity, others: &[Entity]) -> Json {
        let mut out = Map::new();
        let s = self.s(e.sheet);
        out.set("$type", (&e.ty.name).into());
        out.set("$id", e.id.as_ref().map_or(Json::Null, Json::from));
        out.set("$pack", pack_name(self.doc(), &s.pack).into());
        out.set("$sheet", (&s.name).into());
        out.set("$active", e.active.into());
        if self.keeps_here(e) {
            out.set("$keepHere", true.into());
        }
        let computed = |v: Json, p: Place, col: Option<u32>| obj! {"$value": v, "$formula": self.formula_at(p.0, p.1, col).unwrap_or_default()};
        let here = (e.sheet, e.row);
        for (i, f) in e.ty.fields.iter().enumerate().filter(|x| e.has(x.0)) {
            let (entry, cols) = (&e.fields[i], &e.shape.cols[i]);
            let v = self.value(&f.ty, entry.value.as_ref());
            if entry.formula && cols.len() == 1 {
                out.set(f.name.clone(), computed(v, here, cols[0].col.n));
            } else if !matches!(v, Json::Null) {
                out.set(f.name.clone(), v);
            } else if entry.invalid {
                let raw = cols.iter().map(|c| self.raw(e.sheet, e.row, c.col.n)).find(|v| !matches!(v, Scalar::Blank));
                out.set(f.name.clone(), invalid(raw.map_or(Json::Null, |v| plain(&v))));
            }
        }
        // Translations (§15.5): `field@locale`.
        let mut old: Vec<Json> = Vec::new();
        let r = self.v.reader(e.sheet).expect("its sheet");
        for tr in r.translations(e.row, e.shape) {
            let key = format!("{}@{}", tr.of.def.name, tr.of.locale);
            let v = match (&tr.error, &tr.text) {
                (Some(_), _) => invalid(Json::Null),
                (_, None) => continue,
                (_, Some(t)) => match translation_value(tr.of.def, t) {
                    None => invalid(t.as_str().into()),
                    Some(v) if tr.formula => computed(v.to_json(), here, tr.of.col.n),
                    Some(v) => v.to_json(),
                },
            };
            out.set(key.as_str(), v);
            if stale(&tr, e.fields[tr.of.field].value.as_ref()) {
                old.push(key.into());
            }
        }
        // Overrides (§15.2), its own, then its override rows'; one taking the value away is =BLANK().
        let own = r.overrides(e);
        let mut all = own.clone();
        others.iter().for_each(|x| all.extend(self.v.reader(x.sheet).expect("its sheet").row_layers(x)));
        for (i, o) in all.iter().enumerate() {
            let key = format!("{}@{}", o.def.name, o.text);
            let mine = own.get(i);
            if mine.is_none() && out.has(&key) {
                continue; // set twice: validation says so
            }
            let base = e.fields[o.field].value.as_ref();
            if mine.map_or_else(|| is_stale(&all, base, o), |m| is_stale(&own, base, m)) {
                old.push(key.as_str().into());
            }
            let col = o.at.col.as_ref().and_then(|c| self.s(o.at.sheet).cols.ids.find(c));
            let v = match o.error {
                Some(_) => invalid(plain(&self.raw(o.at.sheet, o.at.row, col))),
                None if o.formula => computed(self.value(&o.def.ty, o.value.as_ref()), (o.at.sheet, o.at.row), col),
                None => self.value(&o.def.ty, o.value.as_ref()),
            };
            out.set(key, v);
        }
        if !old.is_empty() {
            out.set("$stale", old.into());
        }
        let conds: Vec<Option<&str>> = std::iter::once(e).chain(others).map(|r| r.cond.as_deref()).collect();
        if let Some(l) = rows_where(self.v.schema, &conds) {
            out.set("$where", l.iter().map(|x| Json::from(x.as_str())).collect::<Vec<_>>().into());
        }
        out.into()
    }

    /// An entity's JSON as a variant sees it (§15.7); None where it doesn't exist. A field the main
    /// row's own cell gives stays as stored; one an override gives is its value.
    fn in_variant(&self, e: &Entity, others: &[Entity], j: &Json, x: &Variant) -> Option<Json> {
        let schema = self.v.schema;
        let rows: Vec<&Entity> = std::iter::once(e).chain(others).collect();
        let l = self.layered(&rows).filter(|l| l.exists(schema, x))?;
        let mut out = Map::new();
        for (k, v) in j.obj().expect("an object").iter() {
            let of_locale = |at: &str| schema.locale.as_ref().is_some_and(|l| l.values.iter().any(|x| **x == *at));
            if **k == *"$where" || k.split_once('@').is_some_and(|(name, at)| !name.is_empty() && !of_locale(at)) {
                continue; // overrides, applied below
            }
            out.set(k.clone(), v.clone());
        }
        for (i, f) in e.ty.fields.iter().enumerate().filter(|x| !l.layers[x.0].is_empty()) {
            let w = l.layer(schema, i, x);
            if w.is_some_and(|w| w.base) {
                continue; // as stored
            }
            out.remove(&f.name);
            if let Some(v) = w.and_then(|w| w.value.as_ref()) {
                out.set(f.name.clone(), self.value(&f.ty, Some(v)));
            }
        }
        out.set("$variant", x.values(schema));
        Some(out.into())
    }

    /// An entity's JSON as a locale sees it: each localized field's text through the fallbacks.
    fn in_locale(&self, e: &Entity, j: &Json, locale: &str) -> Json {
        let schema = self.v.schema;
        let others = schema.locale.as_ref().map_or(&[][..], |l| &l.others);
        // Text, or a list of text (§15.5).
        let text = |m: &Map, k: &str| {
            let v = m.get(k)?;
            let v = v.get("$value").unwrap_or(v);
            matches!(v, Json::Str(_) | Json::Arr(_)).then(|| v.clone())
        };
        let from = j.obj().expect("an object");
        let mut out = from.clone();
        for f in &e.ty.fields {
            let key = |l: &str| format!("{}@{l}", f.name);
            if !f.varies.iter().any(|v| **v == *"locale") && !others.iter().any(|l| from.has(&key(l))) {
                continue;
            }
            others.iter().for_each(|l| out.remove(&key(l)));
            let of = |l: &str| if others.iter().any(|o| **o == *l) { text(from, &key(l)) } else { None };
            match resolve_text(schema, locale, text(from, &f.name), of) {
                Some(v) => out.set(f.name.clone(), v),
                None => out.remove(&f.name),
            }
        }
        out.remove("$stale");
        out.set("$locale", locale.into());
        out.into()
    }

    /// The rows of a type's entities, or of those of every type with a trait, sheet by sheet as their tabs are.
    fn rows_of(&self, name: &str, pack: Option<&Str>) -> Vec<Place> {
        let schema = self.v.schema;
        let types: Vec<&Str> = match schema.types.get(name) {
            Some(t) => vec![&t.name],
            None => schema.types.values().filter(|t| t.traits.contains(name)).map(|t| &t.name).collect(),
        };
        let types: Vec<u32> = types.into_iter().filter_map(|t| self.h.types.find(t)).collect();
        let mut out = Vec::new();
        for r in self.v.data().filter(|r| pack.is_none_or(|p| r.s.pack == *p)) {
            let Some(of) = self.of().entities().get(&r.n) else { continue };
            let mut on: Vec<(u32, u32)> = types.iter().filter_map(|t| of.get(t)).flat_map(|t| t.rows.iter().copied()).collect();
            if types.len() > 1 {
                on.sort_unstable_by_key(|x| x.1);
            }
            out.extend(on.into_iter().map(|x| (r.n, x.0)));
        }
        out
    }

    /// Entities of a type, or of every type with a trait, in the document's order: a JSON list's
    /// text, as there may be a great many.
    pub fn query(&self, name: &str, q: &Query) -> Answer<String> {
        let conditions: Vec<Filter> = q.conditions.iter().map(|c| Filter::parse(c)).collect::<Answer<_>>()?;
        let (schema, doc) = (self.v.schema, self.doc());
        if !schema.types.contains_key(name) && !schema.traits.contains_key(name) {
            return refuse("unknown-type", format!("No type or trait called {name}"));
        }
        let pack = match &q.pack {
            None => None,
            Some(p) => match doc.packs.values().find(|x| x.name == *p).map(|x| x.id.clone()).or_else(|| doc.arm_of(p).map(|_| p.clone())) {
                None => return refuse("not-found", format!("No pack called {p}")),
                id => id,
            },
        };
        let how = self.read_as(q.locale.as_ref(), q.variant.as_ref())?;
        let one = |p: Place, out: &mut String| {
            let r = self.h.rec(p).expect("its record");
            if r.id == NONE || (!r.active && !q.inactive) || !self.is_main(p, r) {
                return;
            }
            let Some(e) = self.entity(p) else { return };
            let others = self.override_rows(&e);
            let mut j = self.entity_json(&e, &others);
            if let Some(x) = &how.variant {
                let Some(v) = self.in_variant(&e, &others, &j, x) else { return };
                j = v;
            }
            if let Some(l) = &how.locale {
                j = self.in_locale(&e, &j, l);
            }
            if conditions.iter().all(|c| c.holds(&j)) {
                if !out.is_empty() {
                    out.push(',');
                }
                j.write(out);
            }
        };
        let rows = self.rows_of(name, pack.as_ref());
        let pieces: Vec<&[Place]> = rows.chunks(1024).collect();
        let texts = each(&pieces, |l| {
            let mut out = String::new();
            l.iter().for_each(|p| one(*p, &mut out));
            out
        });
        let texts: Vec<String> = texts.into_iter().filter(|t| !t.is_empty()).collect();
        Ok(format!("[{}]", texts.join(",")))
    }

    /// A singleton's fields, from its active field rows; with two rows for a field (an error), the first.
    pub fn singleton(&self, name: &str) -> Answer<Json> {
        let t = match self.v.schema.types.get(name) {
            None => return refuse("unknown-type", format!("No type called {name}")),
            Some(t) if !t.singleton => return refuse("unknown-type", format!("{name} isn't a singleton: use get or query")),
            Some(t) => t,
        };
        let mut out = Map::new();
        out.set("$type", name.into());
        out.set("$pack", pack_name(self.doc(), t.pack.as_ref().unwrap_or(&root(self.doc()))).into());
        let entries: Vec<&SingletonEntry> = self.singleton_entries().filter(|s| s.active && *s.ty == *name).collect();
        let value = |s: &SingletonEntry| {
            let v = self.value(&s.field.ty, s.entry.value.as_ref());
            let b = self.v.reader(s.sheet).and_then(|r| r.b.as_ref()).map(|b| b.n);
            match b {
                Some(b) if s.entry.formula => Some(obj! {"$value": v, "$formula": self.formula_at(s.sheet, s.row, b).unwrap_or_default()}),
                Some(b) if s.entry.invalid && matches!(v, Json::Null) => Some(invalid(plain(&self.raw(s.sheet, s.row, b)))),
                _ => Some(v).filter(|v| !matches!(v, Json::Null)),
            }
        };
        for f in &t.fields {
            let mine: Vec<&&SingletonEntry> = entries.iter().filter(|s| s.path[0] == f.name).collect();
            let v = match mine.iter().find(|s| s.path.len() == 1) {
                Some(s) => value(s),
                None => {
                    // Split into rows: the struct from its sub-fields' rows.
                    let mut o = Map::new();
                    for s in &mine {
                        if let Some(v) = value(s) {
                            put_at(&mut o, &s.path[1..], v);
                        }
                    }
                    (!o.is_empty()).then(|| o.into())
                }
            };
            if let Some(v) = v {
                out.set(f.name.clone(), v);
            }
        }
        Ok(out.into())
    }
    /// Every singleton's fields, in the document's order.
    pub fn singleton_entries(&self) -> impl Iterator<Item = &'v SingletonEntry> {
        let h = self.h;
        self.v.data().filter_map(move |r| h.singletons.get(&r.n)).flat_map(|b| &b.0)
    }
}

/// Put a value at a path, unless something's there.
fn put_at(o: &mut Map, path: &[Str], v: Json) {
    let (last, before) = path.split_last().expect("a path");
    let mut o = o;
    for k in before {
        if !o.get(k).is_some_and(|x| x.obj().is_some() && x.get("$formula").is_none()) {
            o.set(k.clone(), Map::new().into());
        }
        let Some(Json::Obj(next)) = o.get_mut(k) else { unreachable!("an object") };
        o = Arc::make_mut(next);
    }
    if !o.has(last) {
        o.set(last.clone(), v);
    }
}
