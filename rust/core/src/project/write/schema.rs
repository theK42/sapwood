//! The schema changed (DESIGN §5.8, core's ops/schemaDiff.ts): an edited schema's differences from
//! the one it was made from as ops, in one change; a dimension's values added, deprecated and
//! retired (§15.8); and what a schema would do, worked out as a trial.

use super::super::version::{Answer, Refused, refuse};
use super::super::view::{IssuesQuery, level};
use super::super::{Issue, refs::says, validate};
use super::retire::retire_ops;
use super::{Change, Planned, Writer, bad};
use crate::apply::{apply, apply_all};
use crate::doc::{Doc, Kind};
use crate::formula::engine::Place;
use crate::grid::Slot;
use crate::json::{Json, Map, Str};
use crate::obj;
use crate::op::Op;
use crate::reconcile::longest_rising;
use crate::resolve::{FieldType, RowClass, classify, sheet_layout};
use crate::schema::{SECTIONS, Schema, WITH_FIELDS, is_section, props, same_value};
use crate::schema_issues::{schema_issues, text_issues};
use crate::text::name_char;
use indexmap::{IndexMap, IndexSet};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

/// Added issues a preview gives at most: the count says how many in all.
const PREVIEW_ISSUES: usize = 100;
/// Entities a checked rule flags, given at most.
const RULE_FLAGGED: usize = 50;

// ------------------------------------------------------------ two schemas' differences, as ops

/// Nodes of `cur` that `next` doesn't have in the same place. A definition's fields go with it.
fn removals(cur: &Schema, next: &Schema) -> Vec<Op> {
    let stays = |id: &Str| next.node(id).is_some_and(|n| n.parent == cur.nodes()[id].parent);
    let gone = cur.nodes().iter().filter(|(id, n)| !stays(id) && (is_section(&n.parent) || stays(&n.parent)));
    gone.map(|(id, _)| Op::RemoveSchema { id: id.clone() }).collect()
}

#[derive(Clone, PartialEq)]
struct Rename {
    id: Str,
    /// Names must be unique within a scope: all definitions (""), or one owner's fields.
    scope: Str,
    from: Str,
    to: Str,
}

/// The renames taking `cur`'s names to `next`'s, for nodes in the same place in both, as the ops
/// that rewrite cells. One whose name another being renamed holds (a swap) goes by a temporary name.
fn renames(cur: &Schema, next: &Schema) -> Vec<Op> {
    let name = |d: &Json| d.text("name").cloned();
    let scope = |p: &Str| if is_section(p) { Str::from("") } else { p.clone() };
    let mut pending = Vec::new();
    for (id, n) in next.nodes() {
        let Some(o) = cur.node(id).filter(|o| o.parent == n.parent && *n.parent != *"rules") else { continue };
        if let (Some(from), Some(to)) = (name(&o.def), name(&n.def))
            && from != to
        {
            pending.push(Rename { id: id.clone(), scope: scope(&n.parent), from, to });
        }
    }
    // Names now taken, per scope.
    let mut taken: HashSet<(Str, Str)> = cur.nodes().values().filter(|n| *n.parent != *"rules").filter_map(|n| Some((scope(&n.parent), name(&n.def)?))).collect();
    let mut ops = Vec::new();
    let mut rename = |taken: &mut HashSet<(Str, Str)>, r: &Rename, to: Str| {
        taken.remove(&(r.scope.clone(), r.from.clone()));
        taken.insert((r.scope.clone(), to.clone()));
        let id = r.id.clone();
        ops.push(if r.scope.is_empty() { Op::RenameType { id, name: to } } else { Op::RenameField { id, name: to } });
    };
    let mut temp = 0;
    while !pending.is_empty() {
        let (free, held): (Vec<Rename>, Vec<Rename>) = pending.iter().cloned().partition(|r| !taken.contains(&(r.scope.clone(), r.to.clone())));
        if !free.is_empty() {
            free.iter().for_each(|r| rename(&mut taken, r, r.to.clone()));
            pending = held;
            continue;
        }
        // Every target is held. Held by a node being renamed: move that one aside. Held by
        // anything else: the rename stays, and fails with the op's own message.
        let holder = |r: &Rename| pending.iter().position(|x| x != r && x.scope == r.scope && x.from == r.to);
        let Some(at) = pending.iter().find_map(|r| holder(r).map(|_| pending.iter().position(|x| x.scope == r.scope && x.from == r.to).expect("the holder"))) else {
            pending.iter().for_each(|r| rename(&mut taken, r, r.to.clone()));
            break;
        };
        let blocker = pending[at].clone();
        let aside = loop {
            temp += 1;
            let aside = Str::from(format!("{}_renaming{temp}", blocker.from));
            if !taken.contains(&(blocker.scope.clone(), aside.clone())) {
                break aside;
            }
        };
        rename(&mut taken, &blocker, aside.clone());
        pending[at].from = aside;
    }
    // Enum members have no IDs, so they're matched by name: with the same number of them, one whose
    // name changed in place, from a name the new list doesn't have to one the old didn't, is a rename.
    for e in next.section("enums") {
        let Some(id) = e.text("id") else { continue };
        let Some(o) = cur.node(id).filter(|o| *o.parent == *"enums") else { continue };
        let names = |d: &Json| -> Vec<Str> { d.get("members").and_then(Json::arr).into_iter().flatten().filter_map(name).collect() };
        let (was, now) = (names(&o.def), names(e));
        if was.len() == now.len() {
            for (from, to) in was.iter().zip(&now).filter(|(a, b)| a != b && !now.contains(a) && !was.contains(b)) {
                ops.push(Op::RenameEnumMember { id: id.clone(), from: from.clone(), to: to.clone() });
            }
        }
    }
    ops
}

/// Additions, property changes and moves taking `cur` to `next`, where every node `next` shares
/// with `cur` is in the same place and has the same name (after removals and renames).
fn changes(cur: &Arc<Schema>, next: &Schema) -> Answer<Vec<Op>> {
    let mut ops = Vec::new();
    let set = |ops: &mut Vec<Op>, was: &Json, now: &Json| {
        let (p, q): (Vec<_>, Vec<_>) = (props(was).collect(), props(now).collect());
        let keys: IndexSet<&Str> = p.iter().chain(&q).map(|x| x.0).collect();
        for key in keys {
            let (a, b) = (was.get(key), now.get(key));
            if a.is_some() != b.is_some() || !same_value(a, b) {
                ops.push(Op::SetSchema { id: now.text("id").expect("an ID").clone(), key: key.clone(), value: b.cloned() });
            }
        }
    };
    let mut parents: Vec<Str> = SECTIONS.iter().map(|s| Str::from(*s)).collect();
    for section in SECTIONS {
        let with_fields = WITH_FIELDS.contains(&section);
        let mut after = None;
        for d in next.section(section) {
            let Some(id) = d.text("id") else { continue };
            let at = after.replace(id.clone());
            if with_fields {
                parents.push(id.clone());
            }
            let Some(o) = cur.node(id) else {
                ops.push(Op::AddSchema { parent: section.into(), def: d.clone(), after: at });
                continue;
            };
            set(&mut ops, &o.def, d);
            let mut after = None;
            for f in d.get("fields").and_then(Json::arr).into_iter().flatten().filter(|_| with_fields) {
                let Some(fid) = f.text("id") else { continue };
                let at = after.replace(fid.clone());
                match cur.node(fid) {
                    Some(o) => set(&mut ops, &o.def, f),
                    None => ops.push(Op::AddSchema { parent: id.clone(), def: f.clone(), after: at }),
                }
            }
        }
    }
    // Then the order: in each section and each owner's fields, the nodes not in the longest run
    // already in order go, one by one in the new order, after the one before them there.
    let mut doc = Doc { schema: cur.clone(), packs: IndexMap::new(), sheets: IndexMap::new(), experiments: IndexMap::new() };
    apply_all(&mut doc, &ops)?;
    for parent in parents {
        let want = next.sibling_ids(&parent);
        let have = doc.schema.sibling_ids(&parent);
        if have == want {
            continue;
        }
        let pos: Vec<usize> = have.iter().filter_map(|id| want.iter().position(|w| w == id)).collect();
        let keep: HashSet<usize> = longest_rising(&pos).into_iter().collect();
        for (i, id) in want.iter().enumerate().filter(|x| !keep.contains(&x.0)) {
            let op = Op::MoveSchema { id: id.clone(), after: i.checked_sub(1).map(|i| want[i].clone()) };
            apply(&mut doc, &op)?;
            ops.push(op);
        }
    }
    Ok(ops)
}

/// Rules whose expression mentions a word: as a name (a field), or in quotes (a type, an enum member).
fn rules_saying(schema: &Schema, word: &str, quoted: bool) -> Vec<Str> {
    let edge = |c: Option<u8>| !c.is_some_and(|c| name_char(c) || c == b'"');
    let has = |expr: &str| {
        if quoted {
            return expr.contains(&format!("\"{word}\""));
        }
        let b = expr.as_bytes();
        // Every place it could be, one over another too.
        (0..=expr.len()).any(|i| expr.is_char_boundary(i) && expr[i..].starts_with(word) && edge(i.checked_sub(1).map(|i| b[i])) && edge(b.get(i + word.len()).copied()))
    };
    schema.section("rules").iter().filter(|r| r.text("expr").is_some_and(|e| has(e))).filter_map(|r| r.text("id").cloned()).collect()
}
/// Whether a formula reads a field by this name, `ENTITY(x).cooldown`.
fn reads_field(e: &Json, name: &str) -> bool {
    let at = |k: &str| e.get(k).is_some_and(|x| reads_field(x, name));
    match e.text("k").map_or("", |k| k) {
        "field" => e.text("field").is_some_and(|f| **f == *name) || at("e"),
        "call" => e.get("args").and_then(Json::arr).is_some_and(|a| a.iter().any(|x| reads_field(x, name))),
        "bin" => at("l") || at("r"),
        "neg" | "pct" => at("e"),
        _ => false,
    }
}

/// A schema refused, with each problem.
fn check(schema: &Schema) -> Answer<()> {
    // As reading its text says first, and only then what resolving it does.
    let text = text_issues(schema);
    let issues = if text.is_empty() { schema_issues(schema) } else { text };
    if issues.is_empty() {
        return Ok(());
    }
    let each: Vec<String> = issues.iter().map(|i| if i.path.is_empty() { format!("- {}", i.message) } else { format!("- {}: {}", i.path, i.message) }).collect();
    refuse("bad-schema", format!("The schema has problems:\n{}", each.join("\n")))
}
fn as_schema(e: Refused) -> Refused {
    Refused { code: if e.code == "op" { "bad-schema" } else { e.code }, ..e }
}

// ------------------------------------------------------------ a dimension's values

fn values(d: &Json, k: &str) -> Vec<Str> {
    d.get(k).and_then(Json::arr).into_iter().flatten().filter_map(|v| v.str().cloned()).collect()
}
fn has(d: &Json, k: &str, v: &str) -> bool {
    values(d, k).iter().any(|x| **x == *v)
}
fn part(d: &Map, k: &str) -> Map {
    d.get(k).and_then(Json::obj).cloned().unwrap_or_default()
}
/// A property set, or taken out once there's nothing in it.
fn put_map(d: &mut Map, k: &str, v: Map) {
    if v.is_empty() { d.remove(k) } else { d.set(k, v.into()) }
}
fn list(l: Vec<Str>) -> Json {
    l.iter().map(Json::from).collect::<Vec<_>>().into()
}

impl Writer {
    /// Apply an edited schema (§5.8), read and checked already (YAML is JavaScript's to read): its
    /// differences become schema ops, in one change. A name changed under the same ID is a rename
    /// that rewrites cells (§8.2). Removing fields whose cells hold data needs `force`.
    pub fn apply_schema(&mut self, next: &Json, force: bool) -> Answer<Change> {
        let next = Schema::new(Schema::filled(next));
        self.write(false, false, |w| w.schema_plan(&next, force).map_err(as_schema))
    }

    fn schema_plan(&mut self, next: &Schema, force: bool) -> Answer<Planned> {
        let cur = self.schema();
        // Removals, then renames, then the rest, each against what the ones before leave.
        let mut work = self.doc().clone();
        let removals = removals(&cur, next);
        apply_all(&mut work, &removals)?;
        let renames = renames(&work.schema, next);
        let mut mentions: IndexSet<(Place, u32)> = IndexSet::new();
        let mut rules: IndexSet<Str> = IndexSet::new();
        for op in &renames {
            let named = |id: &Str| work.schema.node(id).and_then(|n| n.def.text("name")).cloned().unwrap_or_default();
            let (word, quoted) = match op {
                Op::RenameType { id, .. } => (named(id), true),
                Op::RenameField { id, .. } => (named(id), false),
                Op::RenameEnumMember { from, .. } => (from.clone(), true),
                _ => unreachable!("a rename"),
            };
            mentions.extend(if quoted { self.mentioning(&|f| says(f, &word), &word) } else { self.mentioning(&|f| reads_field(f, &word), &word) });
            rules.extend(rules_saying(&work.schema, &word, quoted));
            apply(&mut work, op)?;
        }
        let rest = changes(&work.schema, next)?;

        // Removed fields' cells become scratch: with data in them, that needs confirming.
        let gone: IndexSet<Str> = removals.iter().filter_map(|op| if let Op::RemoveSchema { id } = op { Some(id.clone()) } else { None }).filter(|id| !is_section(&cur.nodes()[id].parent)).collect();
        let cells = if gone.is_empty() { Vec::new() } else { self.gone_cells(&gone) };
        let scratch: Vec<Json> = cells.iter().map(|&(p, c)| self.address(p, c)).collect();
        if !cells.is_empty() && !force {
            let name = |id: &Str| cur.nodes()[id].def.text("name").cloned().unwrap_or_default();
            let names: Vec<String> = gone.iter().map(|id| format!("{}.{}", name(&cur.nodes()[id].parent), name(id))).collect();
            let shown: Vec<String> = scratch.iter().take(5).map(|a| format!("{}!{}", a.text("sheet").expect("a sheet"), a.text("cell").expect("a cell"))).collect();
            let (s, more) = (if cells.len() == 1 { "" } else { "s" }, if cells.len() > 5 { ", …" } else { "" });
            return refuse("confirm", format!("Removing {} turns {} cell{s} holding data into scratch ({}{more}); pass force to go ahead", names.join(", "), cells.len(), shown.join(", ")));
        }
        let mut more = Map::new();
        more.set("rules", rules.iter().map(Json::from).collect::<Vec<_>>().into());
        more.set("scratch", scratch.into());
        more.set("notes", Vec::new().into());
        let formulas = mentions.into_iter().map(|(p, c)| self.address(p, c)).collect();
        let ops = self.with_pins([removals, renames, rest].concat())?;
        Ok(Planned { ops, formulas: Some(formulas), more, ..Planned::default() })
    }

    /// The cells holding data of fields a schema edit removes: each entity's cells for such a
    /// field, if any holds something. Found through the sheets' layouts and column A.
    fn gone_cells(&mut self, gone: &IndexSet<Str>) -> Vec<(Place, u32)> {
        let mut out = Vec::new();
        let schema = self.schema();
        let schema = schema.resolved();
        for (n, s) in self.sheets().filter(|x| x.1.kind == Kind::Data) {
            let cols = self.cols(n);
            if cols.len() < 2 {
                continue;
            }
            // Each type's gone fields here: each one's columns (several for a split field), in the type's field order.
            let gone_of = |ty: &Str| -> Vec<Vec<u32>> {
                let layout = sheet_layout(schema, s, ty);
                let of = |f: &Str| layout.iter().filter(|c| c.field == *f).filter_map(|c| s.cols.ids.find(&c.col)).collect::<Vec<u32>>();
                schema.types[ty].fields.iter().filter(|f| gone.contains(&f.id)).map(|f| of(&f.id)).filter(|l| !l.is_empty()).collect()
            };
            let mut by: HashMap<Str, Vec<Vec<u32>>> = HashMap::new(); // by column A's text
            for &row in self.rows(n) {
                let a: Str = match s.cells.get(row, cols[0]) {
                    Some(Slot::Text(t)) => t.into(),
                    _ => continue, // what isn't text is no type's name
                };
                let fields = by.entry(a).or_insert_with_key(|a| if let RowClass::Entity(t) = classify(schema, a) { gone_of(&t) } else { Vec::new() });
                for cols in fields {
                    if cols.iter().any(|&c| !matches!(s.cells.get(row, c), None | Some(Slot::Blank)) && !matches!(s.cells.get(row, c), Some(Slot::Text(t)) if t.is_empty())) {
                        out.extend(cols.iter().map(|&c| ((n, row), c)));
                    }
                }
            }
        }
        // Singletons' field rows (few): read as the project reads them, if a singleton loses a field.
        if schema.types.values().any(|t| t.singleton && t.fields.iter().any(|f| gone.contains(&f.id))) {
            let v = self.p.view();
            let at: Vec<Place> = v.data().flat_map(|r| r.singletons().0).filter(|s| gone.contains(&s.field.id)).map(|s| (s.sheet, s.row)).collect();
            out.extend(at.into_iter().filter_map(|p| Some((p, *self.cols(p.0).get(1)?))));
        }
        out
    }

    // -------------------------------------------------------- values of a dimension (§15.8)

    /// A schema change to one dimension, planned as an edited schema is.
    fn dimension_plan(&mut self, dimension: &str, edit: impl FnOnce(&Json) -> Answer<Map>) -> Answer<Planned> {
        let schema = self.schema();
        let all = schema.section("dimensions");
        let Some(i) = all.iter().position(|d| d.text("name").is_some_and(|n| **n == *dimension)) else {
            let names: Vec<&str> = all.iter().filter_map(|d| d.text("name")).map(|n| &**n).collect();
            let has = if names.is_empty() { String::new() } else { format!(": it has {}", names.join(", ")) };
            return refuse("not-found", format!("The schema has no {dimension} dimension{has}"));
        };
        let mut next = all.to_vec();
        next[i] = edit(&all[i])?.into();
        let next = Schema::new(schema.json.with("dimensions", next.into()));
        check(&next)?;
        let plan = self.schema_plan(&next, false).map_err(as_schema)?;
        Ok(Planned { more: Map::new(), ..plan })
    }

    /// Add a value to a dimension: a client version goes last, as overrides "from" earlier ones
    /// already cover it. A retired value may come back this way, with none of what retiring removed.
    pub fn add_variant_value(&mut self, dimension: &str, value: &str) -> Answer<Change> {
        self.write(false, false, |w| {
            w.dimension_plan(dimension, |d| {
                let mut l = values(d, "values");
                if has(d, "values", value) {
                    return refuse("exists", format!("{dimension} has {value} already"));
                }
                l.push(value.into());
                let mut m = d.obj().cloned().unwrap_or_default();
                m.set("values", list(l));
                if has(d, "retired", value) {
                    let rest: Vec<Str> = values(d, "retired").into_iter().filter(|v| **v != *value).collect();
                    if rest.is_empty() { m.remove("retired") } else { m.set("retired", list(rest)) }
                }
                Ok(m)
            })
        })
    }

    /// Deprecate a value, with a date after which it may be retired (None: as it was; null: none),
    /// or make it active again.
    pub fn set_variant_state(&mut self, dimension: &str, value: &str, state: &str, retire_after: Option<&Json>) -> Answer<Change> {
        self.write(false, false, |w| {
            w.dimension_plan(dimension, |d| {
                if !has(d, "values", value) {
                    return refuse("not-found", format!("{dimension} has no value {value}{}", if has(d, "retired", value) { ": it's retired" } else { "" }));
                }
                let mut m = d.obj().cloned().unwrap_or_default();
                let mut deprecated = part(&m, "deprecated");
                let date = retire_after.and_then(Json::str);
                match state {
                    "active" => {
                        if date.is_some_and(|d| !d.is_empty()) {
                            return bad("Only a deprecated value has a retire-after date");
                        }
                        deprecated.remove(value);
                        put_map(&mut m, "deprecated", deprecated);
                    }
                    "deprecated" => {
                        let before = deprecated.get(value).and_then(|o| o.text("retireAfter")).cloned();
                        let at = if retire_after.is_none() { before } else { date.cloned() };
                        deprecated.set(value, at.map_or_else(|| Map::new().into(), |at| obj! {"retireAfter": &at}));
                        m.set("deprecated", deprecated.into());
                    }
                    _ => return bad("state is \"active\" or \"deprecated\"; retiring is its own op, retireVariantValue"),
                }
                Ok(m)
            })
        })
    }

    /// Retire a value, in one change: overrides and rows that hold only there go, and the entities
    /// that existed only there; for the oldest client version, bounds from the next one on are
    /// dropped, and overrides that then hold everywhere become the base values; for a locale, its
    /// translations go. The value is listed as retired in the schema. A dimension keeps two values
    /// at least: past that, remove it from the schema instead.
    pub fn retire_variant_value(&mut self, dimension: &str, value: &str) -> Answer<Change> {
        let before = self.issue_counts();
        let schema = self.schema();
        let Some(d) = schema.section("dimensions").iter().find(|d| d.text("name").is_some_and(|n| **n == *dimension)) else {
            return refuse("not-found", format!("The schema has no {dimension} dimension"));
        };
        let all = values(d, "values");
        if !has(d, "values", value) {
            let m = if has(d, "retired", value) { format!("{dimension} {value} is retired already") } else { format!("{dimension} has no value {value}") };
            return refuse("not-found", m);
        }
        let locale = dimension == "locale";
        if locale && d.text("base").is_some_and(|b| **b == *value) {
            return bad(format!("{value} is the base locale: its text is the source, so it can't be retired"));
        }
        if matches!(d.get("ordered"), Some(Json::Bool(true))) && *all[0] != *value {
            return bad(format!("Retire {dimension}'s oldest value first, {}: a version is retired with every one before it", all[0]));
        }
        if !locale && all.len() <= 2 {
            let left = all.iter().find(|v| ***v != *value).map_or("undefined", |v| v);
            return bad(format!("Retiring {value} would leave {dimension} with one value, {left}, which every player has: remove the dimension from the schema instead"));
        }
        let report = RefCell::new(Map::new());
        let step = |dimension_goes: bool| {
            let report = &report;
            move |w: &mut Writer| {
                w.write(false, false, |w| match dimension_goes {
                    false => retire_ops(w, dimension, value, &mut report.borrow_mut()),
                    true => w.dimension_plan(dimension, |d| Ok(retired(d, value))),
                })
            }
        };
        let mut change = self.together([false, true].into_iter().map(step))?;
        let mut report = report.into_inner();
        let issues = self.new_issues(before);
        report.set("dimension", dimension.into());
        report.set("value", value.into());
        let broken = |i: &&Json| i.text("message").is_some_and(|m| m.contains("#REF!"));
        report.set("formulas", issues.iter().filter(broken).cloned().collect::<Vec<_>>().into());
        report.set("issues", issues.into());
        change.more.set("report", report.into());
        Ok(change)
    }

    // -------------------------------------------------------- what a change would do

    /// Each issue now, by code, message and entity, and how many times: to tell what a change adds.
    pub(super) fn issue_counts(&mut self) -> HashMap<String, usize> {
        let mut out = HashMap::new();
        self.keyed_issues().into_iter().for_each(|(k, _)| *out.entry(k).or_insert(0) += 1);
        out
    }
    fn keyed_issues(&mut self) -> Vec<(String, Issue)> {
        let issues = self.p.validate();
        let r = self.p.reads();
        let key = |i: &Issue| {
            let e = i.at.as_ref().filter(|a| r.rows(a.sheet).pos(a.row).is_some()).and_then(|a| r.entity((a.sheet, a.row)));
            format!("{}|{}|{}|{}", i.code, i.message, e.as_ref().map_or("", |e| &e.ty.name), e.as_ref().and_then(|e| e.id.as_deref()).unwrap_or(""))
        };
        issues.into_iter().map(|i| (key(&i), i)).collect()
    }
    /// The issues there weren't before (as many times), as the API gives them.
    pub(super) fn new_issues(&mut self, mut before: HashMap<String, usize>) -> Vec<Json> {
        let now = self.keyed_issues();
        let r = self.p.reads();
        let new = now.into_iter().filter(|(k, _)| match before.get_mut(k) {
            Some(n) if *n > 0 => {
                *n -= 1;
                false
            }
            _ => true,
        });
        new.map(|(_, i)| r.issue_json(&i)).collect()
    }

    /// A change made, what's wanted of it worked out, and the change taken back. The undo history is left as it was.
    pub fn trial<T>(&mut self, make: impl FnOnce(&mut Writer) -> Answer<Change>, then: impl FnOnce(&mut Writer, &Change) -> T) -> Answer<T> {
        let (done, undone) = (self.done.len(), std::mem::take(&mut self.undone));
        let schema = self.schema();
        let made = make(self);
        let out = made.map(|c| {
            let out = then(self, &c);
            self.take_back(&c.inverse);
            // Changed and changed back: the schema as it was, the same one (its keys in their
            // order: a key taken away and put back goes last), as the TypeScript core's trialTakenBack.
            if !Arc::ptr_eq(&self.p.eng.doc.schema, &schema) && self.p.eng.doc.schema.json.same(&schema.json) {
                self.p.eng.doc.schema = schema;
            }
            out
        });
        self.done.truncate(done);
        self.undone = undone;
        out
    }
    /// The report of a change that isn't to be made.
    pub fn report_of(&mut self, make: impl FnOnce(&mut Writer) -> Answer<Change>) -> Answer<Json> {
        self.trial(make, |_, c| c.more.get("report").cloned().unwrap_or(Json::Null))
    }

    /// What applying an edited schema would do (the schema page's preview): applied (with force) as
    /// a trial, and its issues compared with those now; or without `issues`, from the plan alone.
    pub fn preview_schema(&mut self, next: &Json, issues: bool) -> Answer<Json> {
        let old = self.schema();
        let next = Schema::new(Schema::filled(next));
        let problems = |e: Refused| {
            let lines: Vec<Json> = e.message.split('\n').filter_map(|l| l.strip_prefix("- ")).map(Json::from).collect();
            preview(obj! {"problems": if lines.is_empty() { vec![Json::from(e.message.as_str())] } else { lines }})
        };
        let part = |m: &Map, k: &str| m.get(k).cloned().unwrap_or_else(|| Vec::new().into());
        if !issues {
            let mut grown = std::mem::take(&mut self.grown);
            let plan = self.schema_plan(&next, true).map_err(as_schema);
            std::mem::swap(&mut self.grown, &mut grown);
            return Ok(match plan {
                Err(e) => problems(e),
                Ok(p) if p.ops.is_empty() => preview(obj! {"same": true, "notes": part(&p.more, "notes")}),
                Ok(p) => preview(obj! {
                    "changes": described(&old, &next, &p.ops), "scratch": part(&p.more, "scratch"), "formulas": p.formulas.unwrap_or_default(), "rules": part(&p.more, "rules"),
                    "notes": part(&p.more, "notes"), "checked": false,
                }),
            });
        }
        let before = self.p.validate();
        let tried = self.trial(
            |w| w.write(false, false, |w| w.schema_plan(&next, true).map_err(as_schema)),
            |w, c| {
                if c.ops.is_empty() {
                    return preview(obj! {"same": true, "notes": part(&c.more, "notes")});
                }
                let after = w.p.validate();
                let added = minus(&after, &before);
                let fixed = minus(&before, &after).len();
                let now = w.schema();
                let r = w.p.reads();
                let shown: Vec<Json> = added.iter().take(PREVIEW_ISSUES).map(|i| r.issue_json(i)).collect();
                preview(obj! {
                    "changes": described(&old, &now, &c.ops), "scratch": part(&c.more, "scratch"), "formulas": c.formulas.clone(), "rules": part(&c.more, "rules"),
                    "notes": part(&c.more, "notes"), "issues": shown, "added": added.len(), "fixed": fixed,
                })
            },
        );
        Ok(tried.unwrap_or_else(problems))
    }

    /// A rule checked (§5.7), in the schema or not: on the project as an edited schema would leave
    /// it, as a trial, when that changes more than rules and wizards (which change no data); else,
    /// or if it can't be applied, on the project as it is.
    pub fn check_rule(&mut self, rule: &Json, next: Option<&Json>) -> Json {
        let run = |w: &mut Writer| {
            let (eng, held) = w.p.held();
            let (issues, checked) = validate::check_rule(eng, held, rule);
            let of = |code: &str| issues.iter().filter(|x| x.0.code == code).collect::<Vec<_>>();
            let (flagged, unchecked) = (of("rule"), of("rule.error"));
            let who = |x: &&(Issue, Option<(Str, Str)>)| obj! {"type": x.1.as_ref().map_or("", |e| &*e.0), "id": x.1.as_ref().map(|e| &e.1)};
            obj! {
                "invalid": of("rule.invalid").first().map(|x| x.0.message.as_str()), "checked": checked,
                "flagged": flagged.iter().take(RULE_FLAGGED).map(who).collect::<Vec<_>>(), "failed": flagged.len(),
                "unchecked": unchecked.len(), "why": unchecked.first().map(|x| x.0.message.as_str()),
            }
        };
        let data = |j: &Json| j.with("rules", Vec::new().into()).with("wizards", Vec::new().into());
        let next = next.map(Schema::filled).filter(|n| !data(n).same(&data(&self.schema().json)));
        let tried = next.map(|n| self.trial(|w| w.apply_schema(&n, true), |w, _| run(w)));
        match tried {
            Some(Ok(out)) => out,
            _ => run(self),
        }
    }

    /// Validation's counts and a page of its issues, as a change leaves the project.
    pub fn validation(&mut self, q: &IssuesQuery) -> Answer<Json> {
        let v = self.p.version();
        v.read().validation(q)
    }
}

/// A dimension without a value it retires.
fn retired(d: &Json, value: &str) -> Map {
    let mut m = d.obj().cloned().unwrap_or_default();
    m.set("values", list(values(d, "values").into_iter().filter(|v| **v != *value).collect()));
    let mut gone = values(d, "retired");
    gone.push(value.into());
    m.set("retired", list(gone));
    let mut deprecated = part(&m, "deprecated");
    if m.has("deprecated") {
        deprecated.remove(value);
        put_map(&mut m, "deprecated", deprecated);
    }
    if m.has("fallback") {
        // What fell back to it falls back to what it fell back to.
        let all = part(&m, "fallback");
        let to = all.get(value).cloned();
        let mut next = Map::new();
        for (k, v) in all.iter().filter(|x| **x.0 != *value) {
            match (v.str().is_some_and(|v| **v == *value), &to) {
                (false, _) => next.set(k.clone(), v.clone()),
                (true, Some(to)) => next.set(k.clone(), to.clone()),
                (true, None) => {}
            }
        }
        put_map(&mut m, "fallback", next);
    }
    m
}

/// A preview, with what isn't said of it as nothing.
fn preview(said: Json) -> Json {
    let none = || Json::from(Vec::new());
    let mut m = Map::new();
    for k in ["problems", "same", "changes", "scratch", "formulas", "rules", "notes", "issues", "added", "fixed", "checked"] {
        m.set(k, match k {
            "same" => false.into(),
            "added" | "fixed" => 0.into(),
            "checked" => true.into(),
            _ => none(),
        });
    }
    said.obj().into_iter().flat_map(Map::iter).for_each(|(k, v)| m.set(k.clone(), v.clone()));
    m.into()
}

/// Issues in `a` that `b` hasn't (as many times).
fn minus<'i>(a: &'i [Issue], b: &[Issue]) -> Vec<&'i Issue> {
    let key = |i: &Issue| (i.code, level(i), i.at.as_ref().map(|a| (a.sheet, a.row, a.col.clone())));
    let mut n: HashMap<(&str, _), usize> = HashMap::new();
    // Only issues whose message is on both sides can match.
    let messages: HashSet<&str> = (if a.len() < b.len() { a } else { b }).iter().map(|i| &*i.message).collect();
    for i in b.iter().filter(|i| messages.contains(&*i.message)) {
        *n.entry((&i.message, key(i))).or_insert(0) += 1;
    }
    let mut out = Vec::new();
    for i in a {
        match n.get_mut(&(&*i.message, key(i))) {
            Some(k) if *k > 0 => *k -= 1,
            _ => out.push(i),
        }
    }
    out
}

/// A change's schema ops, said plainly, and how many cells it rewrote (renames, enum members).
fn described(old: &Schema, now: &Schema, ops: &[Op]) -> Vec<Json> {
    fn name(first: &Schema, old: &Schema, now: &Schema, id: &str) -> String {
        let Some(n) = first.node(id).or_else(|| now.node(id)).or_else(|| old.node(id)) else { return id.into() };
        let own = n.def.text("name").map_or_else(|| if *n.parent == *"settings" { "settings".into() } else { id.into() }, |n| n.to_string());
        if is_section(&n.parent) { own } else { format!("{}.{own}", name(first, old, now, &n.parent)) }
    }
    let was = |id: &str| name(old, old, now, id);
    let is = |id: &str| name(now, old, now, id);
    let kind = |id: &str| match now.node(id).or_else(|| old.node(id)) {
        None => "",
        Some(n) if !is_section(&n.parent) => "field",
        Some(n) => match &*n.parent {
            "types" => "type",
            "traits" => "trait",
            "structs" => "struct",
            "unions" => "union",
            "enums" => "enum",
            "rules" => "rule",
            _ => "",
        },
    };
    let mut out: Vec<String> = Vec::new();
    let mut cells = 0;
    let mut made: HashSet<&Str> = HashSet::new();
    let mut sheets: IndexMap<String, IndexSet<&Str>> = IndexMap::new(); // by a column's name
    for op in ops {
        match op {
            Op::RenameType { id, name } | Op::RenameField { id, name } => out.push(format!("{} {} renamed to {name}", kind(id), was(id))),
            Op::RenameEnumMember { id, from, to } => out.push(format!("enum {}: member {from} renamed to {to}", was(id))),
            Op::AddSchema { def, .. } => {
                let id = def.text("id").map_or("", |i| i);
                out.push(format!("{} {} added", kind(id), is(id)));
            }
            Op::RemoveSchema { id } => out.push(format!("{} {} removed", kind(id), was(id))),
            Op::SetSchema { id, key, value } => {
                let v = match value {
                    None => "removed".into(),
                    Some(v @ Json::Obj(_)) if **key == *"type" => format!("set to {}", FieldType::from_json(Some(v)).text()),
                    Some(Json::Str(t)) => format!("set to {t}"),
                    Some(v) => format!("set to {v}"),
                };
                out.push(format!("{}: {key} {v}", is(id)));
            }
            Op::MoveSchema { id, after } => out.push(format!("{} {} moved {}", kind(id), is(id), after.as_ref().map_or("first".into(), |a| format!("after {}", is(a))))),
            Op::SetCell { .. } => cells += 1,
            Op::Insert { axis: crate::doc::AxisKind::Col, ids, .. } => made.extend(ids),
            _ => {}
        }
    }
    if cells > 0 {
        out.push(format!("{cells} {} rewritten to match", if cells == 1 { "cell" } else { "cells" }));
    }
    // Columns its declarations make (§15.2): the translation and override columns new here.
    for op in ops {
        let Op::SetLayout { sheet, layout: Some(l), .. } = op else { continue };
        for c in l.iter().filter(|c| made.contains(&c.col)) {
            if let Some(x) = c.locale.as_ref().or(c.condition.as_ref()) {
                let field = is(&c.field);
                sheets.entry(format!("{}@{x}", field.rsplit('.').next().unwrap_or(""))).or_default().insert(sheet);
            }
        }
    }
    if !sheets.is_empty() {
        let on: HashSet<&Str> = sheets.values().flatten().copied().collect();
        let names: Vec<&str> = sheets.keys().map(|k| &**k).collect();
        let on = if on.len() > 1 { format!(" on {} sheets", on.len()) } else { String::new() };
        out.push(format!("{} added for {}{on}", if sheets.len() == 1 { "a column" } else { "columns" }, names.join(", ")));
    }
    out.iter().map(|t| Json::from(t.as_str())).collect()
}

#[cfg(test)]
mod tests {
    use super::super::super::{At, Issue};
    use super::minus;

    /// As counted afresh: an issue matches one in the other list with the same code, message and place, as many times as it's there.
    fn naive<'i>(a: &'i [Issue], b: &[Issue]) -> Vec<&'i Issue> {
        let key = |i: &Issue| (i.code, i.message.clone(), i.at.as_ref().map(|a| (a.sheet, a.row, a.col.clone())));
        let mut left: Vec<_> = b.iter().map(key).collect();
        a.iter()
            .filter(|i| match left.iter().position(|k| *k == key(i)) {
                Some(at) => {
                    left.remove(at);
                    false
                }
                None => true,
            })
            .collect()
    }

    #[test]
    fn issues_one_side_has_that_the_other_hasnt_are_as_counted_afresh() {
        let mut seed = 0x2545_f491_4f6c_dd1d_u64;
        let mut next = |n: u64| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed % n
        };
        for _ in 0..2000 {
            let mut list = || -> Vec<Issue> {
                (0..next(13))
                    .map(|_| Issue {
                        warning: false,
                        code: ["a", "b"][next(2) as usize],
                        message: format!("m{}", next(4) + 1),
                        at: (next(3) > 0).then(|| At { sheet: next(2) as u32, row: next(2) as u32, col: Some(["c1", "c2"][next(2) as usize].into()) }),
                        also: Vec::new(),
                    })
                    .collect()
            };
            let (a, b) = (list(), list());
            assert_eq!(minus(&a, &b), naive(&a, &b));
            assert_eq!(minus(&b, &a), naive(&b, &a));
        }
    }
}
