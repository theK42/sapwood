//! The JSON export (DESIGN §10; core's export/json.ts), byte for byte: a file for each pack and a
//! manifest; with locales (§15.5), a file of its text in each; with other dimensions (§15.7),
//! each pack as each variant sees it, in files named by their content's hash; and live
//! experiments' arms (§15.6), as what they change. Export plugins (§10.4) are JavaScript: not here.
//!
//! A large project's entities are written straight to text, in pieces, on every thread.

use super::overrides::{row_condition, source_text, translation_value};
use super::read::Entity;
use super::records::NONE;
use super::values::{FieldValue, put};
use super::variants::{Layered, Variant, field_default, resolve_text, value_json, variants_of};
use super::version::{Answer, Reads, refuse};
use crate::formula::book::root;
use crate::formula::engine::Place;
use crate::json::{Json, Map, Str, array_index, write_str};
use crate::lines::each;
use crate::obj;
use crate::resolve::{Field, Type};
use crate::text::js_cmp;
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

#[derive(Default)]
pub struct Options {
    pub branch: Option<Str>,
    pub commit: Option<Str>,
    pub schema_version: Option<Str>,
    /// ISO time to stamp the manifest with.
    pub exported_at: Option<Str>,
    /// Refs as bare IDs, not `{type, id}`.
    pub bare_refs: bool,
    /// Export even with validation errors; the manifest says so.
    pub allow_invalid: bool,
    /// Export as it's written here, without the schema's plugins.
    pub skip_plugins: bool,
}

pub struct File {
    pub path: String,
    /// Its text, in parts.
    pub parts: Vec<Arc<String>>,
    pub bytes: usize,
    pub sha256: String,
}
impl File {
    fn new(path: String, parts: Vec<Arc<String>>) -> File {
        let mut h = Sha256::new();
        parts.iter().for_each(|p| h.update(p.as_bytes()));
        let sha256 = h.finalize().iter().map(|b| format!("{b:02x}")).collect();
        File { path, bytes: parts.iter().map(|p| p.len()).sum(), parts, sha256 }
    }
    fn of(path: String, j: &Json) -> File {
        let mut text = String::new();
        j.pretty(0, &mut text);
        text.push('\n');
        File::new(path, vec![Arc::new(text)])
    }
}
/// Characters of a file's SHA-256 in its name, with variants (§15.7).
const HASHED: usize = 16;
/// Entities written as one piece of text.
const PIECE: usize = 1024;

/// Keys as a JavaScript object made of them sorted has them: array indexes first.
fn by_key(a: &str, b: &str) -> Ordering {
    match (array_index(a), array_index(b)) {
        (Some(x), Some(y)) => x.cmp(&y),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        _ => js_cmp(a, b),
    }
}
#[derive(PartialEq, Eq, Clone)]
struct ByKey(Str);
impl Ord for ByKey {
    fn cmp(&self, o: &Self) -> Ordering {
        by_key(&self.0, &o.0)
    }
}
impl PartialOrd for ByKey {
    fn partial_cmp(&self, o: &Self) -> Option<Ordering> {
        Some(self.cmp(o))
    }
}
/// Things by type, then ID, in the order they're written.
type ByType<T> = BTreeMap<ByKey, BTreeMap<ByKey, T>>;
fn by_type_json(m: ByType<Map>) -> Json {
    m.into_iter().map(|(t, l)| (t.0, l.into_iter().map(|(id, v)| (id.0, v.into())).collect::<Map>().into())).collect::<Map>().into()
}

/// An entity among a pack's: the rows it may be exported from.
struct Listed {
    id: Str,
    /// Those that are the same for every variant; more than one only with duplicate IDs (the last counts).
    places: Vec<Place>,
}

/// Some of a type's entities as text: the pack's file's, and each locale's, for each variant.
#[derive(Default, Clone, PartialEq)]
struct Text {
    own: Arc<String>,
    locales: Vec<Arc<String>>,
    /// Whether a locale has any text here, where an array's entities with none are written anyway.
    texts: Vec<bool>,
}
/// A type's, in pieces; each with the place of every variant's text in its list.
struct Pieces<'v> {
    ty: &'v Type,
    pieces: Vec<(Vec<Text>, Vec<usize>)>,
}

/// An entity's distinct JSON among the variants, which of them each has (None where it doesn't exist), and its text by locale.
struct Versions {
    own: Vec<Json>,
    pick: Vec<Option<usize>>,
    texts: Vec<Option<Map>>,
}

/// A pack's files for a variant, until they're listed.
type Untaken = Vec<Option<File>>;

struct Export<'r, 'v> {
    r: &'r Reads<'v>,
    opts: &'r Options,
    variants: Option<Vec<Variant>>,
    /// For each type, by its place: which of its fields are localized.
    localized: Vec<Vec<bool>>,
    defaults: Vec<Vec<Option<FieldValue>>>,
    /// IDs, by number, with override rows.
    layered: HashSet<u32>,
}

impl<'v> Reads<'v> {
    /// The export: refused with validation errors, unless they're allowed, and where plugins would run.
    pub fn export(&self, opts: &Options) -> Answer<Vec<File>> {
        let errors = self.of().counts().0;
        if errors > 0 && !opts.allow_invalid {
            let s = if errors == 1 { "" } else { "s" };
            return refuse("invalid", format!("Export refused: {errors} validation error{s}. Fix them, or export with allowInvalid."));
        }
        let plugins = self.doc().schema.json.get("export").and_then(Json::arr).map_or(0, |l| l.len());
        if plugins > 0 && !opts.skip_plugins {
            return refuse("needs-plugins", "This project's export runs plugins, which are JavaScript: export it there, or skip them");
        }
        Ok(self.exporter(opts).files())
    }
    fn exporter<'r>(&'r self, opts: &'r Options) -> Export<'r, 'v> {
        let schema = self.v.schema;
        let layered = if schema.dimensions.is_empty() { HashSet::new() } else { self.h.recs.iter().flat_map(|l| l.iter()).filter(|r| r.there && r.active && r.cond.is_some()).map(|r| r.id).collect() };
        Export {
            r: self,
            opts,
            variants: variants_of(schema),
            localized: schema.types.keys().map(|t| self.localized(t)).collect(),
            defaults: schema.types.values().map(|t| t.fields.iter().map(|f| field_default(schema, f)).collect()).collect(),
            layered,
        }
    }

    /// How many distinct files each pack's own data comes to across the variants (§15.8), packs in
    /// tree order; none without variants.
    pub fn file_counts(&self) -> Vec<Json> {
        let opts = Options { allow_invalid: true, skip_plugins: true, ..Options::default() };
        let x = self.exporter(&opts);
        let Some(n) = x.variants.as_ref().map(Vec::len) else { return Vec::new() };
        let count = |pack: &Str| {
            let types = x.pack(pack);
            (0..n).map(|at| types.iter().flat_map(|t| t.pieces.iter().map(move |p| p.1[at])).collect::<Vec<usize>>()).collect::<HashSet<_>>().len()
        };
        x.tree().iter().map(|p| obj! {"pack": crate::formula::book::pack_name(self.doc(), p), "files": count(p)}).collect()
    }

    /// Where each exported entity's row is, for export plugins (§10.4; core's rowIndex), by pack name:
    /// `{rows: {type: {id: at}}, arrays: {type: [at]}}`, each `at` its sheet's name, its row from
    /// 0, and its place across the workbook. An `ids: auto` type's are an array, in its file's order.
    pub fn export_rows(&self) -> Json {
        use indexmap::IndexMap;
        type Of = (IndexMap<Str, IndexMap<Str, Json>>, IndexMap<Str, Vec<Json>>);
        let schema = self.v.schema;
        let doc = self.doc();
        let mut out: IndexMap<Str, Of> = IndexMap::new();
        let mut order = 0usize;
        for r in self.v.data() {
            let pack = crate::formula::book::pack_name(doc, &r.s.pack);
            let rows = self.rows(r.n);
            for &row in r.rows() {
                let p = (r.n, row);
                let Some(rec) = self.h.rec(p) else { continue };
                if !rec.there || !rec.active || rec.id == NONE || !self.is_main(p, rec) {
                    continue;
                }
                let ty = self.h.ty(rec);
                let at = obj! {"sheet": &r.s.name, "row": rows.pos(row).map_or(0, |n| n - 1), "order": order};
                order += 1;
                let of = out.entry(pack.clone()).or_default();
                if schema.types.get(ty).is_some_and(|t| t.auto) {
                    of.1.entry(ty.clone()).or_default().push(at);
                } else {
                    of.0.entry(ty.clone()).or_default().insert(self.h.id(rec).expect("an ID").into(), at);
                }
            }
        }
        let map = |m: IndexMap<Str, Json>| m.into_iter().collect::<Map>();
        out.into_iter()
            .map(|(pack, (rows, arrays))| {
                let rows: Map = rows.into_iter().map(|(t, ids)| (t, map(ids).into())).collect();
                let arrays: Map = arrays.into_iter().map(|(t, l)| (t, l.into())).collect();
                (pack, obj! {"rows": rows, "arrays": arrays})
            })
            .collect::<Map>()
            .into()
    }

    /// The lines for translators of a locale other than the base (§15.5; core's translationLines): each
    /// active entity's localized fields with source text, by type then ID. With `todo`, those with no translation or a stale one.
    pub fn translation_lines(&self, locale: &str, todo: bool) -> Answer<Json> {
        let schema = self.v.schema;
        let Some(loc) = &schema.locale else { return refuse("bad-value", "The schema declares no locales") };
        if !loc.others.iter().any(|l| **l == *locale) {
            return refuse("bad-value", if *loc.base == *locale { format!("{locale} is the base locale: it's the source text") } else { format!("\"{locale}\" isn't one of the schema's locales ({})", loc.values.iter().map(|s| &**s).collect::<Vec<_>>().join(", ")) });
        }
        let mut out: Vec<(&Str, Str, &Str, Json)> = Vec::new();
        for (ty, t) in schema.types.values().enumerate() {
            let localized = self.localized(&t.name);
            if !localized.contains(&true) {
                continue;
            }
            let Some(n) = self.h.types.find(&t.name) else { continue };
            for r in self.v.data() {
                let Some(of) = self.of().entities().get(&r.n).and_then(|m| m.get(&n)) else { continue };
                let shape = r.shape(ty);
                let pieces: Vec<&[(u32, u32)]> = of.rows.chunks(PIECE).collect();
                let lines = each(&pieces, |l| {
                    let mut out = Vec::new();
                    for &(row, _) in *l {
                        let p = (r.n, row);
                        let rec = self.h.rec(p).expect("its record");
                        if !rec.active || rec.id == NONE || !self.is_main(p, rec) {
                            continue;
                        }
                        let Some(e) = self.entity(p) else { continue };
                        let trs: Vec<_> = r.translations(row, shape).filter(|x| *x.of.locale == *locale).collect();
                        let id = e.id.clone().expect("its ID");
                        for (i, f) in t.fields.iter().enumerate().filter(|x| localized[x.0]) {
                            let value = e.fields[i].value.as_ref();
                            let source = source_text(value);
                            if source.is_empty() {
                                continue;
                            }
                            let tr = trs.iter().rfind(|x| x.of.def.id == f.id);
                            let target = tr.and_then(|x| x.text.as_deref()).unwrap_or("");
                            let state = if target.is_empty() { "new" } else if tr.is_some_and(|x| super::api::stale(x, value)) { "stale" } else { "done" };
                            if todo && state == "done" {
                                continue;
                            }
                            let line = obj! {"type": &t.name, "id": &id, "field": &f.name, "source": source.as_str(), "hash": super::overrides::basis_of(&source), "target": target, "state": state};
                            out.push((id.clone(), &f.name, f.description.as_ref().map_or(line.clone(), |d| line.with("note", d.clone()))));
                        }
                    }
                    out
                });
                out.extend(lines.into_iter().flatten().map(|(id, f, j)| (&t.name, id, f, j)));
            }
        }
        out.sort_by(|a, b| js_cmp(a.0, b.0).then_with(|| js_cmp(&a.1, &b.1)).then_with(|| js_cmp(a.2, b.2)));
        Ok(out.into_iter().map(|x| x.3).collect::<Vec<_>>().into())
    }
}

impl<'v> Export<'_, 'v> {
    fn locales(&self) -> &'v [Str] {
        self.r.v.schema.locale.as_ref().map_or(&[], |l| &l.values)
    }
    fn type_at(&self, e: &Entity) -> usize {
        self.r.v.schema.types.get_index_of(&e.ty.name).expect("a type")
    }

    /// A ref, as `{type, id}`: the type of the entity it means, of those with the ID.
    fn reference(&self, id: &Str, targets: &Option<Vec<Str>>) -> Json {
        if self.opts.bare_refs {
            return id.into();
        }
        let found = self.r.with_id(id);
        let mut types = found.iter().filter(|x| x.1.active).map(|x| self.r.h.ty(x.1));
        let first = types.clone().next();
        obj! {"type": types.find(|t| self.r.v.schema.ref_accepts(targets, t)).or(first), "id": id}
    }
    fn value(&self, f: &Field, v: &FieldValue) -> Json {
        value_json(self.r.v.schema, Some(&f.ty), v, &|id, t| self.reference(id, t), true)
    }

    /// An entity's fields but its localized ones: from its row, or as its layers make it for a variant.
    fn entity(&self, e: &Entity, ty: usize, of: Option<(&Layered, &Variant)>) -> Json {
        let mut out = Map::new();
        for (i, f) in e.ty.fields.iter().enumerate().filter(|x| !self.localized[ty][x.0]) {
            let v = match of {
                Some((l, x)) => l.layer(self.r.v.schema, i, x).and_then(|l| l.value.as_ref()),
                None => e.fields[i].value.as_ref(),
            };
            if let Some(v) = v.or(self.defaults[ty][i].as_ref()) {
                out.set(f.name.clone(), self.value(f, v));
            }
        }
        out.into()
    }
    /// Its localized fields for each locale's file, through the fallbacks; None for a locale with none.
    fn texts(&self, e: &Entity, ty: usize) -> Vec<Option<Map>> {
        if !self.localized[ty].contains(&true) {
            return vec![None; self.locales().len()];
        }
        let r = self.r.v.reader(e.sheet).expect("its sheet");
        let said: Vec<(usize, &Str, FieldValue)> =
            r.translations(e.row, e.shape).filter_map(|t| Some((t.of.field, &t.of.locale, translation_value(t.of.def, t.text.as_ref()?)?))).collect();
        self.locales()
            .iter()
            .map(|l| {
                let mut out = Map::new();
                for (i, f) in e.ty.fields.iter().enumerate().filter(|x| self.localized[ty][x.0]) {
                    let base = e.fields[i].value.as_ref().or(self.defaults[ty][i].as_ref()).map(|v| match v {
                        FieldValue::List(_) | FieldValue::Text(_) => v.clone(),
                        v => FieldValue::Text(source_text(Some(v)).into()),
                    });
                    let text = |l: &str| said.iter().rfind(|x| x.0 == i && **x.1 == *l).map(|x| x.2.clone());
                    if let Some(v) = resolve_text(self.r.v.schema, l, base, text) {
                        out.set(f.name.clone(), v.to_json());
                    }
                }
                (!out.is_empty()).then_some(out)
            })
            .collect()
    }

    /// An entity for each variant; `pick` has one for them all where it's the same for each.
    fn versions(&self, p: Place, ty: usize) -> Versions {
        let schema = self.r.v.schema;
        let e = self.r.entity(p).expect("the entity");
        let texts = self.texts(&e, ty);
        if let Some(variants) = &self.variants {
            let rec = self.r.h.rec(p).expect("its record");
            let rows: Vec<Entity> = if self.layered.contains(&rec.id) {
                let same = self.r.with_id(self.r.h.id(rec).expect("its ID"));
                let layered = same.iter().any(|x| x.1.active && x.1.ty == rec.ty && x.1.cond.is_some());
                if layered { same.iter().filter(|x| x.1.active && x.1.ty == rec.ty).filter_map(|x| self.r.entity(x.0)).collect() } else { Vec::new() }
            } else {
                Vec::new()
            };
            let all: Vec<&Entity> = if rows.is_empty() { vec![&e] } else { rows.iter().collect() };
            if (!rows.is_empty() || !e.shape.overrides.is_empty())
                && let Some(l) = self.r.layered(&all).filter(|l| l.varies)
            {
                let mut own: Vec<Json> = Vec::new();
                let mut seen: HashMap<String, usize> = HashMap::new();
                let pick = variants
                    .iter()
                    .map(|x| {
                        l.exists(schema, x).then(|| {
                            let j = self.entity(&e, ty, Some((&l, x)));
                            *seen.entry(j.to_string()).or_insert_with(|| {
                                own.push(j);
                                own.len() - 1
                            })
                        })
                    })
                    .collect();
                return Versions { own, pick, texts };
            }
        }
        Versions { own: vec![self.entity(&e, ty, None)], pick: Vec::new(), texts }
    }

    /// Some of a type's entities as text, for each variant.
    fn piece(&self, ty: usize, auto: bool, l: &[Listed]) -> (Vec<Text>, Vec<usize>) {
        let count = self.variants.as_ref().map_or(1, Vec::len);
        let entities: Vec<(&Str, Vec<Versions>)> = l.iter().map(|x| (&x.id, x.places.iter().map(|p| self.versions(*p, ty)).collect())).collect();
        // Variants that see every one of them the same share their text.
        let mut made: HashMap<Vec<Option<(usize, usize)>>, usize> = HashMap::new();
        let mut out: Vec<Text> = Vec::new();
        let of = (0..count)
            .map(|at| {
                // With duplicate IDs, the last that's there; one that varies before one that doesn't.
                let pick: Vec<Option<(usize, usize)>> = entities
                    .iter()
                    .map(|(_, vs)| {
                        let varying = vs.iter().enumerate().rev().find_map(|(i, v)| Some((i, (*v.pick.get(at)?)?)));
                        varying.or_else(|| vs.iter().rposition(|v| v.pick.is_empty()).map(|i| (i, 0)))
                    })
                    .collect();
                *made.entry(pick).or_insert_with_key(|pick| {
                    let mut own = String::new();
                    let mut locales = vec![String::new(); self.locales().len()];
                    let mut texts = vec![false; locales.len()];
                    let head = |out: &mut String, id: &str| {
                        out.push_str(",\n      ");
                        if !auto {
                            write_str(id, out);
                            out.push_str(": ");
                        }
                    };
                    for ((id, vs), p) in entities.iter().zip(pick) {
                        let Some((i, v)) = *p else { continue };
                        head(&mut own, id);
                        vs[i].own[v].pretty(6, &mut own);
                        for (l, out) in locales.iter_mut().enumerate() {
                            // A duplicate's text stays, where the one that counts has none.
                            let last = |varying: bool| vs.iter().rev().filter(|x| if varying { x.pick.get(at).is_some_and(|p| p.is_some()) } else { x.pick.is_empty() }).find_map(|x| x.texts[l].as_ref());
                            let text = last(true).or_else(|| last(false));
                            texts[l] |= text.is_some();
                            match text {
                                Some(m) => {
                                    head(out, id);
                                    Json::from(m.clone()).pretty(6, out);
                                }
                                None if auto => out.push_str(",\n      {}"),
                                None => {}
                            }
                        }
                    }
                    out.push(Text { own: Arc::new(own), locales: locales.into_iter().map(Arc::new).collect(), texts });
                    out.len() - 1
                })
            })
            .collect();
        (out, of)
    }

    /// A pack's entities as text, its types in order.
    fn pack(&self, pack: &Str) -> Vec<Pieces<'v>> {
        let schema = self.r.v.schema;
        let sheets: Vec<_> = self.r.v.data().filter(|r| r.s.pack == *pack).filter_map(|r| Some((r.n, self.r.of().entities().get(&r.n)?))).collect();
        let mut types: Vec<(usize, &'v Type)> = schema.types.values().enumerate().filter(|x| !x.1.singleton).collect();
        types.sort_by(|a, b| by_key(&a.1.name, &b.1.name));
        let mut out = Vec::new();
        for (i, ty) in types {
            let Some(n) = self.r.h.types.find(&ty.name) else { continue };
            let mut all: Vec<(&str, Place)> = Vec::new();
            for (sheet, of) in &sheets {
                for &(row, _) in of.get(&n).map_or(&[][..], |t| &t.rows) {
                    let r = self.r.h.rec((*sheet, row)).expect("its record");
                    if r.active && r.id != NONE && self.r.is_main((*sheet, row), r) {
                        all.push((self.r.h.id(r).expect("its ID"), (*sheet, row)));
                    }
                }
            }
            if !ty.auto {
                all.sort_by(|a, b| by_key(a.0, b.0)); // an array's stay in the sheets' order
            }
            let mut listed: Vec<Listed> = Vec::new();
            for (id, p) in all {
                match listed.last_mut().filter(|l| *l.id == *id) {
                    Some(l) => l.places.push(p),
                    None => listed.push(Listed { id: id.into(), places: vec![p] }),
                }
            }
            let pieces: Vec<&[Listed]> = listed.chunks(PIECE).collect();
            let pieces = each(&pieces, |l| self.piece(i, ty.auto, l));
            if !pieces.is_empty() {
                out.push(Pieces { ty, pieces });
            }
        }
        out
    }

    /// A pack's singletons (§10.1): those with any value, by name.
    fn singletons(&self, pack: &Str) -> Option<Json> {
        let mut out: Vec<(&Str, Json)> = Vec::new();
        for (i, t) in self.r.v.schema.types.values().enumerate() {
            if !t.singleton || *t.pack.as_ref().unwrap_or(&root(self.r.doc())) != *pack {
                continue;
            }
            // Its value, nested: `.reviveCost.amount` rows become { reviveCost: { amount } }.
            let mut raw: Vec<(Str, FieldValue)> = Vec::new();
            for s in self.r.singleton_entries().filter(|s| s.active && s.ty == t.name) {
                let Some(v) = &s.entry.value else { continue };
                let (last, before) = s.path.split_last().expect("a path");
                let mut o = &mut raw;
                for k in before {
                    if !o.iter().any(|x| x.0 == *k) {
                        o.push((k.clone(), FieldValue::Object(Vec::new())));
                    }
                    let Some(FieldValue::Object(next)) = o.iter_mut().find(|x| x.0 == *k).map(|x| &mut x.1) else { unreachable!("a struct's value") };
                    o = next;
                }
                put(o, last, v.clone());
            }
            if raw.is_empty() {
                continue;
            }
            let mut m = Map::new();
            for (k, f) in t.fields.iter().enumerate() {
                let v = raw.iter().find(|x| x.0 == f.name).map(|x| &x.1);
                if let Some(v) = v.or(self.defaults[i][k].as_ref()) {
                    m.set(f.name.clone(), self.value(f, v));
                }
            }
            out.push((&t.name, m.into()));
        }
        out.sort_by(|a, b| by_key(a.0, b.0));
        (!out.is_empty()).then(|| out.into_iter().map(|(k, v)| (k.clone(), v)).collect::<Map>().into())
    }

    /// A pack's files for a variant: its own, then each locale's.
    fn pack_files(&self, pack: &Str, types: &[Pieces], singletons: Option<&Json>, at: usize) -> Vec<File> {
        let p = &self.r.doc().packs[pack];
        // -1 for the pack's own.
        let one = |l: Option<usize>| {
            let mut parts = Vec::new();
            let mut cur = String::from("{\n  \"pack\": ");
            write_str(&p.name, &mut cur);
            let (key, v) = match l {
                None => ("parent", p.parent.as_ref()),
                Some(l) => ("locale", Some(&self.locales()[l])),
            };
            cur.push_str(&format!(",\n  \"{key}\": "));
            Json::from(v).write(&mut cur);
            if let Some(c) = &self.opts.commit {
                cur.push_str(",\n  \"commit\": ");
                write_str(c, &mut cur);
            }
            cur.push_str(",\n  \"types\": ");
            let mut any = false;
            for t in types {
                let texts: Vec<&Text> = t.pieces.iter().map(|(l, of)| &l[of[at]]).filter(|x| !x.own.is_empty()).collect();
                if texts.is_empty() || l.is_some_and(|l| !texts.iter().any(|x| x.texts[l])) {
                    continue;
                }
                cur.push_str(if any { ",\n    " } else { "{\n    " });
                any = true;
                write_str(&t.ty.name, &mut cur);
                cur.push_str(if t.ty.auto { ": [" } else { ": {" });
                // Each entity starts with a comma, which the first of all has no need of.
                let mut first = true;
                for x in texts {
                    let x = l.map_or(&x.own, |l| &x.locales[l]);
                    if x.is_empty() {
                        continue;
                    }
                    if first {
                        cur.push_str(&x[1..]);
                        first = false;
                    } else {
                        parts.push(Arc::new(std::mem::take(&mut cur)));
                        parts.push(x.clone());
                    }
                }
                cur.push_str(if t.ty.auto { "\n    ]" } else { "\n    }" });
            }
            cur.push_str(if any { "\n  }" } else { "{}" });
            if let Some(s) = singletons.filter(|_| l.is_none()) {
                cur.push_str(",\n  \"singletons\": ");
                s.pretty(2, &mut cur);
            }
            cur.push_str("\n}\n");
            parts.push(Arc::new(cur));
            let tail = l.map_or(String::new(), |l| format!(".{}", self.locales()[l]));
            let mut f = File::new(format!("{}{tail}.json", p.name), parts);
            if self.variants.is_some() {
                f.path = format!("packs/{}{tail}.{}.json", p.name, &f.sha256[..HASHED]);
            }
            f
        };
        let which: Vec<Option<usize>> = std::iter::once(None).chain((0..self.locales().len()).map(Some)).collect();
        each(&which, |l| one(*l))
    }

    /// Packs in the tree's order: parents first, siblings by ID.
    fn tree(&self) -> Vec<Str> {
        let packs = &self.r.doc().packs;
        let mut out = vec![root(self.r.doc())];
        let mut i = 0;
        // Each pack's own go right after it.
        while i < out.len() {
            let mut kids: Vec<Str> = packs.values().filter(|p| p.parent.as_ref() == Some(&out[i])).map(|p| p.id.clone()).collect();
            kids.sort_by(|a, b| js_cmp(a, b));
            i += 1;
            out.splice(i..i, kids);
        }
        out
    }

    /// Each arm of the experiments that are live or archived (§15.6), with what it changes for each variant.
    fn experiments(&self) -> Vec<(Str, Str, bool, Vec<Json>)> {
        let (r, schema) = (self.r, self.r.v.schema);
        let mut out = Vec::new();
        for x in r.doc().experiments.values().filter(|x| *x.state != *"draft") {
            for arm in &x.arms {
                let mut rows: Vec<_> = r
                    .arm_rows(&arm.id)
                    .into_iter()
                    .filter(|e| e.active && e.id.is_some())
                    .map(|e| {
                        let place = e.cond.as_ref().map(|c| row_condition(schema, c));
                        let rank = if let Some(Ok(c)) = &place { c.is.len() + c.ranges.len() } else { 0 };
                        (e, place, rank)
                    })
                    .collect();
                rows.sort_by_key(|x| x.2); // wider first, so narrower ones win
                let delta = |v: Option<&Variant>| {
                    let mut types: ByType<Map> = BTreeMap::new();
                    let mut removed: BTreeMap<ByKey, Vec<Str>> = BTreeMap::new();
                    let mut texts: BTreeMap<ByKey, ByType<Map>> = BTreeMap::new();
                    for (e, place, _) in &rows {
                        match place {
                            Some(Err(_)) => continue,
                            Some(Ok(c)) if v.is_some_and(|v| !v.holds(schema, c)) => continue,
                            _ => {}
                        }
                        let (id, ty) = (e.id.as_ref().expect("its ID"), ByKey(e.ty.name.clone()));
                        if e.removed {
                            removed.entry(ty).or_default().push(id.clone());
                            continue;
                        }
                        let at = self.type_at(e);
                        let fresh = !r.with_id(id).iter().any(|x| x.1.active && *r.h.ty(x.1) == e.ty.name);
                        let of = types.entry(ty.clone()).or_default();
                        let res = of.entry(ByKey(id.clone())).or_default();
                        let mut filled: Vec<&Str> = Vec::new();
                        for (i, f) in e.ty.fields.iter().enumerate() {
                            let entry = &e.fields[i];
                            if entry.value.is_none() && !(entry.formula && !entry.invalid) && !fresh {
                                continue;
                            }
                            filled.push(&f.name);
                            if self.localized[at][i] {
                                continue;
                            }
                            match entry.value.as_ref().or(self.defaults[at][i].as_ref().filter(|_| fresh)) {
                                Some(v) => res.set(f.name.clone(), self.value(f, v)),
                                None if !fresh => res.set(f.name.clone(), Json::Null), // =BLANK(): taken away
                                None => {}
                            }
                        }
                        if res.is_empty() && !fresh {
                            of.remove(&ByKey(id.clone()));
                        }
                        for (l, m) in self.locales().iter().zip(self.texts(e, at)) {
                            let mine: Vec<_> = m.iter().flat_map(Map::iter).filter(|x| filled.contains(&x.0)).collect();
                            if !mine.is_empty() {
                                let into = texts.entry(ByKey(l.clone())).or_default().entry(ty.clone()).or_default().entry(ByKey(id.clone())).or_default();
                                mine.into_iter().for_each(|(k, v)| into.set(k.clone(), v.clone()));
                            }
                        }
                    }
                    let mut d = Map::new();
                    d.set("experiment", (&x.name).into());
                    d.set("arm", (&arm.name).into());
                    if *x.state == *"archived" {
                        d.set("archived", true.into()); // ran on after its good side was promoted
                    }
                    if let Some(c) = &self.opts.commit {
                        d.set("commit", c.into());
                    }
                    d.set("types", by_type_json(types));
                    let sorted = |mut l: Vec<Str>| {
                        l.sort_by(|a, b| js_cmp(a, b));
                        Json::from(&l[..])
                    };
                    d.set("removed", removed.into_iter().map(|(t, l)| (t.0, sorted(l))).collect::<Map>().into());
                    if schema.locale.is_some() {
                        d.set("locales", texts.into_iter().map(|(l, m)| (l.0, by_type_json(m))).collect::<Map>().into());
                    }
                    d.into()
                };
                let deltas = match &self.variants {
                    None => vec![delta(None)],
                    Some(l) => l.iter().map(|v| delta(Some(v))).collect(),
                };
                out.push((x.name.clone(), arm.name.clone(), *x.state == *"archived", deltas));
            }
        }
        out
    }

    fn files(&self) -> Vec<File> {
        let schema = self.r.v.schema;
        let count = self.variants.as_ref().map_or(1, Vec::len);
        // By pack: its files, and each variant's place among them.
        let packs: Vec<(Str, Vec<Vec<File>>, Vec<usize>)> = self
            .tree()
            .into_iter()
            .map(|pack| {
                let (types, singletons) = (self.pack(&pack), self.singletons(&pack));
                let mut made: HashMap<Vec<usize>, usize> = HashMap::new();
                let mut first: Vec<usize> = Vec::new();
                let of = (0..count)
                    .map(|at| {
                        let key = types.iter().flat_map(|t| t.pieces.iter().map(|p| p.1[at])).collect();
                        *made.entry(key).or_insert_with(|| {
                            first.push(at);
                            first.len() - 1
                        })
                    })
                    .collect();
                let files = each(&first, |at| self.pack_files(&pack, &types, singletons.as_ref(), *at));
                (pack, files, of)
            })
            .collect();
        let experiments = self.experiments();

        let mut order: Vec<File> = Vec::new();
        let mut paths: HashSet<String> = HashSet::new();
        let list = |at: usize| -> Json {
            let each = packs.iter().map(|(id, files, of)| {
                let (p, files) = (&self.r.doc().packs[id], &files[of[at]]);
                let mut m = Map::new();
                m.set("name", (&p.name).into());
                m.set("parent", p.parent.as_ref().into());
                m.set("file", files[0].path.as_str().into());
                m.set("sha256", files[0].sha256.as_str().into());
                if schema.locale.is_some() {
                    let l = self.locales().iter().zip(&files[1..]).map(|(l, f)| (l.clone(), obj! {"file": f.path.as_str(), "sha256": f.sha256.as_str()}));
                    m.set("locales", l.collect::<Map>().into());
                }
                Json::from(m)
            });
            each.collect::<Vec<_>>().into()
        };
        let mut add = |f: File| {
            if paths.insert(f.path.clone()) {
                order.push(f);
            }
        };
        // Live experiments' arms: a delta each, outside the packs; with variants, each variant's, by hash.
        let arms = |at: usize, add: &mut dyn FnMut(File)| -> Option<Json> {
            let mut out: Map = Map::new();
            for (x, arm, archived, deltas) in &experiments {
                let mut f = File::of(format!("experiments/{x}/{arm}.json"), &deltas[at]);
                if self.variants.is_some() {
                    f.path = format!("experiments/{x}/{arm}.{}.json", &f.sha256[..HASHED]);
                }
                let one = obj! {"file": f.path.as_str(), "sha256": f.sha256.as_str()};
                let one = if *archived { one.with("archived", true.into()) } else { one };
                let had = out.get(x).cloned().unwrap_or_else(|| Map::new().into());
                out.set(x.clone(), had.with(arm, one));
                add(f);
            }
            (!experiments.is_empty()).then(|| out.into())
        };
        let mut m = Map::new();
        let o = self.opts;
        for (k, v) in [("branch", &o.branch), ("commit", &o.commit), ("exportedAt", &o.exported_at), ("schemaVersion", &o.schema_version)] {
            if let Some(v) = v {
                m.set(k, v.into());
            }
        }
        let errors = self.r.of().counts().0;
        if errors > 0 {
            m.set("invalid", obj! {"errors": errors});
        }
        if let Some(l) = &schema.locale {
            m.set("locales", obj! {"base": &l.base, "values": &l.values[..]});
        }
        let lists: Vec<Json> = (0..count).map(list).collect();
        let mut files: Vec<(Vec<Untaken>, Vec<usize>)> = packs.into_iter().map(|(_, l, of)| (l.into_iter().map(|l| l.into_iter().map(Some).collect()).collect(), of)).collect();
        let mut put_packs = |at: usize, add: &mut dyn FnMut(File)| {
            for (l, of) in &mut files {
                l[of[at]].iter_mut().filter_map(Option::take).for_each(&mut *add);
            }
        };
        match &self.variants {
            None => {
                m.set("packs", lists[0].clone());
                put_packs(0, &mut add);
                if let Some(d) = arms(0, &mut add) {
                    m.set("experiments", d);
                }
            }
            Some(variants) => {
                let dims = schema.dimensions.iter().map(|d| {
                    let mut m = Map::new();
                    m.set("name", (&d.name).into());
                    m.set("values", d.values.iter().map(Json::from).collect::<Vec<_>>().into());
                    if d.ordered {
                        m.set("ordered", true.into());
                    }
                    if !d.deprecated.is_empty() {
                        m.set("deprecated", d.deprecated.iter().map(Json::from).collect::<Vec<_>>().into());
                    }
                    Json::from(m)
                });
                m.set("dimensions", dims.collect::<Vec<_>>().into());
                let mut manifests = Vec::new();
                let mut listed: Vec<Json> = Vec::new();
                for (at, x) in variants.iter().enumerate() {
                    let mut vm = Map::new();
                    vm.set("variant", x.values(schema));
                    if x.deprecated(schema) {
                        vm.set("deprecated", true.into());
                    }
                    if let Some(c) = &o.commit {
                        vm.set("commit", c.into());
                    }
                    vm.set("packs", lists[at].clone());
                    put_packs(at, &mut add);
                    if let Some(d) = arms(at, &mut add) {
                        vm.set("experiments", d);
                    }
                    let f = File::of(format!("variants/{}.json", x.name), &vm.into());
                    let mut l = Map::new();
                    l.set("name", x.name.as_str().into());
                    l.set("values", x.values(schema));
                    if x.deprecated(schema) {
                        l.set("deprecated", true.into());
                    }
                    l.set("file", f.path.as_str().into());
                    l.set("sha256", f.sha256.as_str().into());
                    listed.push(l.into());
                    manifests.push(f);
                }
                m.set("variants", listed.into());
                order.extend(manifests);
            }
        }
        order.insert(0, File::of("manifest.json".into(), &m.into()));
        order
    }
}
