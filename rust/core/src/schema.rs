//! The schema as ops change it (DESIGN §5.9; core's ops/schema.ts): a tree of nodes with stable
//! IDs, kept as JSON. An op makes a new Schema, so what's worked out from one (its nodes, its
//! types) is kept with it.

use crate::doc::{Fail, Res};
use crate::json::{Json, Map, Str};
use crate::resolve::Resolved;
use crate::text::{name_len, name_start};
use indexmap::IndexMap;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, OnceLock};

pub const SECTIONS: [&str; 10] = ["dimensions", "enums", "traits", "structs", "unions", "types", "rules", "wizards", "settings", "export"];
pub const WITH_FIELDS: [&str; 3] = ["traits", "structs", "types"];
pub fn is_section(p: &str) -> bool {
    SECTIONS.contains(&p)
}
/// Properties that hold lists of names: both sides' changes to one merge, item by item (merge_list).
pub fn is_list_key(k: &str) -> bool {
    matches!(k, "members" | "traits" | "variants" | "values" | "varies")
}

pub struct Schema {
    pub json: Json,
    nodes: OnceLock<IndexMap<Str, Node>>,
    resolved: OnceLock<Resolved>,
}

/// A definition or a field.
#[derive(Clone, Debug)]
pub struct Node {
    /// A section, or the ID of the type, trait or struct whose field it is.
    pub parent: Str,
    pub def: Json,
    section: &'static str,
    /// Its place in the section, and for a field, in its definition's fields.
    at: usize,
    field: Option<usize>,
}

fn fail<T>(m: String) -> Res<T> {
    Err(Fail::Op(m))
}
fn id_of(d: &Json) -> Option<&Str> {
    d.text("id")
}
fn items(j: Option<&Json>) -> &[Json] {
    j.and_then(Json::arr).map_or(&[], |v| v)
}

impl Schema {
    pub fn new(json: Json) -> Schema {
        Schema { json, nodes: OnceLock::new(), resolved: OnceLock::new() }
    }
    /// A stored schema with the sections added since empty (`{...emptySchema(), ...schema}`).
    pub fn filled(json: &Json) -> Json {
        let mut m = Map::new();
        for s in ["dimensions", "enums", "traits", "structs", "unions", "types", "rules", "wizards"] {
            m.set(s, Vec::new().into());
        }
        m.set("settings", vec![crate::obj! {"id": "$settings"}].into());
        m.set("export", Vec::new().into());
        for (k, v) in json.obj().into_iter().flat_map(Map::iter) {
            m.set(k.clone(), v.clone());
        }
        m.into()
    }
    pub fn section(&self, s: &str) -> &[Json] {
        items(self.json.get(s))
    }

    /// Every node by ID, in order. The first wins if the schema repeats an ID.
    pub fn nodes(&self) -> &IndexMap<Str, Node> {
        self.nodes.get_or_init(|| {
            let mut out = IndexMap::new();
            for section in SECTIONS {
                for (at, d) in self.section(section).iter().enumerate() {
                    let Some(id) = id_of(d) else { continue };
                    out.entry(id.clone()).or_insert_with(|| Node { parent: section.into(), def: d.clone(), section, at, field: None });
                    if WITH_FIELDS.contains(&section) {
                        for (i, f) in items(d.get("fields")).iter().enumerate() {
                            let Some(fid) = id_of(f) else { continue };
                            out.entry(fid.clone()).or_insert_with(|| Node { parent: id.clone(), def: f.clone(), section, at, field: Some(i) });
                        }
                    }
                }
            }
            out
        })
    }
    pub fn node(&self, id: &str) -> Option<&Node> {
        self.nodes().get(id)
    }
    pub fn has(&self, id: &str) -> bool {
        self.nodes().contains_key(id)
    }
    pub fn resolved(&self) -> &Resolved {
        self.resolved.get_or_init(|| Resolved::new(self))
    }

    /// The nodes under a parent, in order.
    pub fn siblings(&self, parent: &str) -> &[Json] {
        if is_section(parent) { self.section(parent) } else { self.node(parent).map_or(&[], |n| items(n.def.get("fields"))) }
    }
    pub fn sibling_ids(&self, parent: &str) -> Vec<Str> {
        self.siblings(parent).iter().filter_map(|d| id_of(d).cloned()).collect()
    }
    /// The sibling before a node.
    pub fn before(&self, parent: &str, id: &str) -> Option<Str> {
        let ids = self.sibling_ids(parent);
        let i = ids.iter().position(|x| **x == *id)?;
        Some(ids[i.checked_sub(1)?].clone())
    }

    fn with_siblings(&self, parent: &str, f: impl FnOnce(&mut Vec<Json>)) -> Schema {
        let (section, owner) = match self.node(parent) {
            _ if is_section(parent) => (parent, None),
            Some(n) => (n.section, Some(n.at)),
            None => unreachable!("a parent that's there"),
        };
        let mut defs = self.section(section).to_vec();
        match owner {
            None => f(&mut defs),
            Some(i) => {
                let mut fields = items(defs[i].get("fields")).to_vec();
                f(&mut fields);
                defs[i] = defs[i].with("fields", fields.into());
            }
        }
        Schema::new(self.json.with(section, defs.into()))
    }

    pub fn add(&self, parent: &str, def: &Json, after: Option<&str>) -> Res<Schema> {
        let section = is_section(parent);
        if !section {
            if !self.node(parent).is_some_and(|n| WITH_FIELDS.contains(&&*n.parent)) {
                return fail(format!("addSchema: {parent} can't have fields"));
            }
        } else if !WITH_FIELDS.contains(&parent) && def.get("fields").is_some() {
            return fail(format!("addSchema: {parent} have no fields"));
        }
        let Some(id) = id_of(def).filter(|x| !x.is_empty()) else { return fail("addSchema: a schema node needs an ID".into()) };
        if parent == "settings" {
            return fail("addSchema: the settings are one node, there already; set their properties".into());
        }
        let def = normalize(parent, def);
        let ids = if section { subtree_ids(&def) } else { vec![id.clone()] };
        if !section && def.get("fields").is_some() {
            return fail("addSchema: a field has no fields".into());
        }
        if ids.iter().collect::<HashSet<_>>().len() != ids.len() {
            return fail("addSchema: an ID is listed twice".into());
        }
        if let Some(id) = ids.iter().find(|id| self.has(id)) {
            return fail(format!("addSchema: {id} already exists"));
        }
        let i = match after {
            None => 0,
            Some(a) => match self.siblings(parent).iter().position(|x| id_of(x).is_some_and(|x| **x == *a)) {
                Some(i) => i + 1,
                None => return fail(format!("addSchema: no {a} under {parent}")),
            },
        };
        Ok(self.with_siblings(parent, |l| l.insert(i, def)))
    }

    /// Without a node; what it was, and the sibling it was after.
    pub fn remove(&self, id: &str) -> Res<(Schema, Node, Option<Str>)> {
        let Some(n) = self.node(id) else { return fail(format!("removeSchema: no {id}")) };
        if *n.parent == *"settings" {
            return fail("removeSchema: the settings stay; clear their properties instead".into());
        }
        let i = n.field.unwrap_or(n.at);
        let after = self.sibling_at(n, i.checked_sub(1));
        Ok((self.with_siblings(&n.parent, |l| drop(l.remove(i))), n.clone(), after))
    }
    fn sibling_at(&self, n: &Node, i: Option<usize>) -> Option<Str> {
        id_of(self.siblings(&n.parent).get(i?)?).cloned()
    }

    /// A node put right after a sibling (None: first); None if it's there already. And the sibling it was after.
    pub fn move_to(&self, id: &str, after: Option<&str>) -> Res<(Option<Schema>, Option<Str>)> {
        let Some(n) = self.node(id) else { return fail(format!("moveSchema: no {id}")) };
        if after == Some(id) {
            return fail("moveSchema: a node can't go after itself".into());
        }
        let place = |l: &[Json], a: &str| l.iter().position(|x| id_of(x).is_some_and(|x| **x == *a));
        if let Some(a) = after
            && place(self.siblings(&n.parent), a).is_none()
        {
            return fail(format!("moveSchema: {a} isn't beside {id}"));
        }
        let i = n.field.unwrap_or(n.at);
        let prev = self.sibling_at(n, i.checked_sub(1));
        if prev.as_deref() == after {
            return Ok((None, prev));
        }
        let next = self.with_siblings(&n.parent, |l| {
            let d = l.remove(i);
            let j = after.and_then(|a| place(l, a)).map_or(0, |j| j + 1);
            l.insert(j, d);
        });
        Ok((Some(next), prev))
    }

    /// One property set (None: cleared); None if it's so already. And its value before.
    pub fn set(&self, id: &str, key: &str, value: Option<&Json>) -> Res<(Option<Schema>, Option<Json>)> {
        let Some(n) = self.node(id) else { return fail(format!("setSchema: no {id}")) };
        if key == "id" || key == "fields" {
            return fail(format!("setSchema: \"{key}\" isn't a property; use addSchema and removeSchema"));
        }
        let prev = n.def.get(key).cloned();
        // A property that isn't there and one that's null are the same, as core compares them.
        if same_value(prev.as_ref(), value) {
            return Ok((None, prev));
        }
        let mut def = n.def.obj().cloned().unwrap_or_default();
        match value {
            Some(v) => def.set(key, v.clone()),
            None => def.remove(key),
        }
        Ok((Some(self.with_siblings(&n.parent, |l| l[n.field.unwrap_or(n.at)] = def.into())), prev))
    }

    /// Whether a definition (not a field or rule) has a name.
    pub fn defines(&self, name: &str) -> bool {
        SECTIONS.iter().filter(|s| **s != "rules").any(|s| self.section(s).iter().any(|d| d.text("name").is_some_and(|n| **n == *name)))
    }
}

/// Equal as `stableJson` writes them, where nothing writes as null.
pub fn same_value(a: Option<&Json>, b: Option<&Json>) -> bool {
    a.unwrap_or(&Json::Null).same(b.unwrap_or(&Json::Null))
}

/// A node's own properties: all but its ID and fields.
pub fn props(def: &Json) -> impl Iterator<Item = (&Str, &Json)> {
    def.obj().into_iter().flat_map(Map::iter).filter(|(k, _)| ***k != *"id" && ***k != *"fields")
}

/// A node's ID and its fields'.
pub fn subtree_ids(def: &Json) -> Vec<Str> {
    id_of(def).into_iter().chain(items(def.get("fields")).iter().filter_map(id_of)).cloned().collect()
}

/// Fill in the parts every definition of a section has.
fn normalize(parent: &str, def: &Json) -> Json {
    let mut m = def.obj().cloned().unwrap_or_default();
    let mut fill = |k: &str, v: Json| {
        if matches!(m.get(k), None | Some(Json::Null)) {
            m.set(k, v);
        }
    };
    let none = || Json::from(Vec::new());
    if parent == "types" || parent == "traits" {
        fill("traits", none());
    }
    if WITH_FIELDS.contains(&parent) {
        fill("fields", none());
    }
    match parent {
        "unions" => {
            fill("variants", none());
            fill("discriminator", "kind".into());
        }
        "enums" => fill("members", none()),
        "dimensions" => fill("values", none()),
        _ => {}
    }
    m.into()
}

// ------------------------------------------------------------ names of definitions in the schema

/// A field type with each definition name it mentions passed through `f`.
pub fn map_type_names(t: &Json, f: &dyn Fn(&str) -> Str) -> Json {
    match t.text("kind").map(|k| &**k) {
        Some("ref") => match t.get("targets") {
            Some(Json::Arr(a)) => t.with("targets", map_names(a, f)),
            _ => t.clone(),
        },
        Some("enum" | "struct" | "union") => t.text("name").map_or_else(|| t.clone(), |n| t.with("name", f(n).into())),
        Some("list") => t.get("of").map_or_else(|| t.clone(), |of| t.with("of", map_type_names(of, f))),
        _ => t.clone(),
    }
}
fn map_names(xs: &[Json], f: &dyn Fn(&str) -> Str) -> Json {
    xs.iter().map(|x| x.str().map_or_else(|| x.clone(), |n| f(n).into())).collect::<Vec<_>>().into()
}

/// One property of a node under `parent`, with each definition name it mentions passed through
/// `f`: in field types, a type's or trait's traits, a union's variants, a rule's type, a wizard's rows and parameters.
pub fn map_prop_names(parent: &str, key: &str, v: &Json, f: &dyn Fn(&str) -> Str) -> Json {
    let typed = |x: &Json, g: &dyn Fn(&str) -> Str| x.text("type").map_or_else(|| x.clone(), |t| x.with("type", g(t).into()));
    match (key, parent, v) {
        ("type", p, Json::Obj(_)) if !is_section(p) => map_type_names(v, f),
        ("type", "rules", Json::Str(s)) => f(s).into(),
        ("rows", "wizards", Json::Arr(a)) => a.iter().map(|r| typed(r, f)).collect::<Vec<_>>().into(),
        ("params", "wizards", Json::Obj(o)) => {
            // A parameter's type is text: `list<ref<Ammo>>`.
            let mut m = Map::new();
            o.iter().for_each(|(k, d)| m.set(k.clone(), typed(d, &|t| each_name(t, f).into())));
            m.into()
        }
        ("traits", "types" | "traits", Json::Arr(a)) | ("variants", "unions", Json::Arr(a)) => map_names(a, f),
        _ => v.clone(),
    }
}
/// A whole node under `parent`, its fields too.
pub fn map_def_names(parent: &str, def: &Json, f: &dyn Fn(&str) -> Str) -> Json {
    let mut d = def.clone();
    let keys: &[&str] = if is_section(parent) { &["type", "traits", "variants", "rows", "params"] } else { &["type"] };
    for k in keys {
        if let Some(v) = def.get(k) {
            d = d.with(k, map_prop_names(parent, k, v, f));
        }
    }
    if let Some(Json::Arr(fs)) = def.get("fields")
        && is_section(parent)
    {
        let id = id_of(def).cloned().unwrap_or_else(|| "".into());
        d = d.with("fields", fs.iter().map(|x| map_def_names(&id, x, f)).collect::<Vec<_>>().into());
    }
    d
}

/// `text.replace(/[A-Za-z_]\w*/g, f)`
fn each_name(t: &str, f: &dyn Fn(&str) -> Str) -> String {
    let mut out = String::new();
    let mut rest = t;
    while let Some(i) = rest.bytes().position(name_start) {
        out.push_str(&rest[..i]);
        let n = name_len(&rest[i..]);
        out.push_str(&f(&rest[i..i + n]));
        rest = &rest[i + n..];
    }
    out + rest
}

// ------------------------------------------------------------ merging name lists

/// What an item of a list of names goes by.
pub fn item_key(x: &Json) -> Str {
    match x.str() {
        Some(s) => s.clone(),
        None => x.get("name").map_or("undefined".into(), |n| n.str().cloned().unwrap_or_else(|| n.to_string().into())),
    }
}

/// Carry one change to a list of names from the list it was made against (`was`) to the list as
/// it is now, item by item (core's mergeList, which says how).
pub fn merge_list(was: &[Json], next: &[Json], now: &[Json], keep: &HashSet<Str>, next_first: bool) -> Vec<Json> {
    let was_keys: HashMap<Str, &Json> = was.iter().map(|x| (item_key(x), x)).collect();
    let next_keys: HashSet<Str> = next.iter().map(item_key).collect();
    let changed = |x: &Json, k: &Str| !was_keys.get(k).is_some_and(|w| w.same(x));
    let all_in_was = |xs: &[Json]| was.len() == xs.len() && xs.iter().all(|x| was_keys.contains_key(&item_key(x)));
    if all_in_was(next) && all_in_was(now) {
        // Only reordered, or a description changed. The last write wins the order, unless next
        // counts as landed first and now was reordered too.
        let order = |xs: &[Json]| xs.iter().map(item_key).collect::<Vec<_>>();
        if next_first && order(now) != order(was) {
            let mine = |x: &Json| {
                let k = item_key(x);
                next.iter().find(|y| item_key(y) == k).filter(|m| changed(m, &k)).unwrap_or(x).clone()
            };
            return now.iter().map(mine).collect();
        }
        let now_by: HashMap<Str, &Json> = now.iter().map(|x| (item_key(x), x)).collect();
        return next.iter().map(|x| if changed(x, &item_key(x)) { x.clone() } else { now_by.get(&item_key(x)).map_or(Json::Null, |y| (*y).clone()) }).collect();
    }
    let mut out: Vec<Json> = now.iter().filter(|x| { let k = item_key(x); !was_keys.contains_key(&k) || next_keys.contains(&k) || keep.contains(&k) }).cloned().collect();
    let find = |out: &[Json], k: &Str| out.iter().position(|y| item_key(y) == *k);
    for (i, x) in next.iter().enumerate() {
        let k = item_key(x);
        if let Some(at) = find(&out, &k) {
            if was_keys.contains_key(&k) && changed(x, &k) {
                out[at] = x.clone();
            }
            continue;
        }
        if was_keys.contains_key(&k) {
            continue; // the other side removed it: stays removed
        }
        // After the nearest item before it that's here, past those the other side added there:
        // the side that landed first comes first (§8.5).
        let mut at = next[..i].iter().rev().find_map(|y| find(&out, &item_key(y))).map_or(0, |p| p + 1);
        while !next_first && out.get(at).is_some_and(|y| { let k = item_key(y); !was_keys.contains_key(&k) && !next_keys.contains(&k) }) {
            at += 1;
        }
        out.insert(at, x.clone());
    }
    out
}

impl Schema {
    pub fn shared(self) -> Arc<Schema> {
        Arc::new(self)
    }
}
