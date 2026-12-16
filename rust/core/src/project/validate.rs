//! Validation (DESIGN §8.4 step 3, §5.7; core's project/validate.ts): presence and constraints,
//! IDs, refs and what they reach, arrays, experiments and custom rules.
//!
//! What's kept between runs is little: a record of each row's entity (its ID, type, and what it
//! refers to), and the issues found. A run reads again the rows that changed, and checks again
//! their entities and those sharing or referring to their IDs. Most IDs and refs pass a check of
//! the records alone; a row is read again only where one doesn't.

use super::condition::Condition;
use super::json_schema;
use super::overrides::{Override, basis_of, is_stale, main_row, row_condition, same_row_condition, source_text, stale_message, translation_value, unsettled, value_basis};
use super::read::{Entity, Entry, Reader, Row, SingletonEntry};
use super::values::{FieldValue, datetime, duration};
use super::{At, Issue, View};
use crate::doc::{Kind, Sheet};
use crate::formula::book::{SheetN, can_reach, pack_name, root};
use crate::formula::cx::RuleEntity;
use crate::formula::engine::{Engine, Key, Names, Place, ReadChanges};
use crate::formula::js;
use crate::formula::time::iso_ms;
use crate::formula::value::{Scalar, Value};
use crate::grid::Slot;
use crate::json::{Json, Str};
use crate::lines::each;
use crate::resolve::{Field, FieldType, Resolved, RowClass, read_row};
use crate::schema::Schema;
use crate::schema_issues::schema_issues;
use crate::text::{js_space, js_trim, name_char};
use indexmap::{IndexMap, IndexSet};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

const NONE: u32 = u32::MAX;

// ------------------------------------------------------------ what's kept

/// A row's entity, as others see it.
#[derive(Clone, Default, Debug)]
struct Rec {
    /// Whether the row holds one.
    there: bool,
    active: bool,
    /// The ID's formula uses ROW() or COLUMN().
    positional: bool,
    ty: u32,
    /// Its ID's number (NONE for none).
    id: u32,
    /// An override row's condition as written (§15.3): `id` is its entity's.
    cond: Option<Str>,
    /// The IDs it refers to, each with what the field says of it (`Held.kinds`).
    refs: Box<[(u32, u32)]>,
}

/// IDs as written, by number, each knowing its number in lower case.
#[derive(Default)]
struct Ids {
    names: Names,
    /// For each: the number its entities are listed under.
    low: Vec<u32>,
    lows: Names,
    /// By the number in lower case: the rows with the ID, active or not.
    rows: Vec<Few>,
}
impl Ids {
    /// Room for this many more.
    fn reserve(&mut self, more: usize) {
        self.names.reserve(more);
        self.low.reserve(more);
        self.lows.reserve(more);
        self.rows.reserve(more);
    }
    fn number(&mut self, id: &Str) -> u32 {
        if let Some(n) = self.names.find(id) {
            return n;
        }
        let n = self.names.add(id.clone());
        let lower = id.to_lowercase();
        let low = if lower == **id { self.lows.number_of(id) } else { self.lows.number(&lower) };
        self.low.push(low);
        if self.rows.len() <= low as usize {
            self.rows.push(Few::None);
        }
        n
    }
}

/// A few rows: most IDs are used once.
#[derive(Default)]
enum Few {
    #[default]
    None,
    One(Place),
    Many(Box<IndexSet<Place>>),
}
impl Few {
    fn list(&self) -> Vec<Place> {
        match self {
            Few::None => Vec::new(),
            Few::One(p) => vec![*p],
            Few::Many(l) => l.iter().copied().collect(),
        }
    }
    fn add(&mut self, p: Place) {
        match self {
            Few::None => *self = Few::One(p),
            Few::One(q) => *self = Few::Many(Box::new(IndexSet::from([*q, p]))),
            Few::Many(l) => drop(l.insert(p)),
        }
    }
    fn remove(&mut self, p: Place) {
        match self {
            Few::One(q) if *q == p => *self = Few::None,
            Few::Many(l) => {
                l.swap_remove(&p);
                if l.len() == 1 {
                    *self = Few::One(l[0]);
                }
            }
            _ => {}
        }
    }
}

/// What a ref's field says of it: the types it may point at, and whether at descendant packs.
type RefKind = (Option<Vec<Str>>, bool);
type Issues = HashMap<Place, Vec<Issue>>;

pub struct Held {
    /// The schema it was last brought up to date under.
    schema: Arc<Schema>,
    schema_issues: Vec<Issue>,
    ids: Ids,
    types: Names,
    kinds: IndexSet<RefKind>,
    /// By the sheet's number, then the row's.
    recs: Vec<Vec<Rec>>,
    /// Issues found reading rows.
    read: Issues,
    /// Entities' own values'.
    own: Issues,
    id_issues: Issues,
    ref_issues: Issues,
    /// Rows in singleton blocks.
    blocks: HashMap<SheetN, HashSet<u32>>,
    singletons: HashMap<SheetN, (Vec<SingletonEntry>, Vec<Issue>)>,
}

impl Held {
    fn new(schema: &Arc<Schema>) -> Held {
        let mut h = Held {
            schema: schema.clone(),
            schema_issues: Vec::new(),
            ids: Ids::default(),
            types: Names::default(),
            kinds: IndexSet::new(),
            recs: Vec::new(),
            read: Issues::new(),
            own: Issues::new(),
            id_issues: Issues::new(),
            ref_issues: Issues::new(),
            blocks: HashMap::new(),
            singletons: HashMap::new(),
        };
        h.check_schema();
        h
    }
    fn check_schema(&mut self) {
        let say = |i: crate::schema_issues::SchemaIssue| Issue { warning: false, code: "schema", message: format!("{}: {}", i.path, i.message), at: None, also: Vec::new() };
        self.schema_issues = schema_issues(&self.schema).into_iter().map(say).collect();
    }
    fn rec(&self, p: Place) -> Option<&Rec> {
        self.recs.get(p.0 as usize)?.get(p.1 as usize).filter(|r| r.there)
    }
    fn id(&self, r: &Rec) -> Option<&Str> {
        (r.id != NONE).then(|| self.ids.names.name(r.id))
    }
    fn ty(&self, r: &Rec) -> &Str {
        self.types.name(r.ty)
    }
    /// The entities with an ID, ignoring case, in the document's order.
    fn with_id(&self, v: &View, id: &str) -> Vec<(Place, &Rec)> {
        let lower = id.to_lowercase();
        self.ids.lows.find(&lower).map_or(Vec::new(), |low| self.listed(v, low))
    }
    fn listed(&self, v: &View, low: u32) -> Vec<(Place, &Rec)> {
        let mut l = self.ids.rows[low as usize].list();
        if l.len() > 1 {
            l.sort_by_cached_key(|p| v.order(*p));
        }
        l.into_iter().map(|p| (p, self.rec(p).expect("its record"))).collect()
    }
    /// The active entities whose refs name any of these IDs (by their numbers in lower case), in no order.
    fn users(&self, lows: &HashSet<u32>) -> Vec<Place> {
        let sheets: Vec<(SheetN, &Vec<Rec>)> = (0..).zip(&self.recs).collect();
        let pieces: Vec<(SheetN, usize, &[Rec])> = sheets.iter().flat_map(|(n, r)| r.chunks(PIECE * 4).enumerate().map(|(i, c)| (*n, i * PIECE * 4, c))).collect();
        each(&pieces, |(n, from, recs)| {
            let hit = |r: &Rec| r.there && r.active && r.refs.iter().any(|x| lows.contains(&self.ids.low[x.0 as usize]));
            recs.iter().enumerate().filter(|x| hit(x.1)).map(|(i, _)| (*n, (from + i) as u32)).collect::<Vec<_>>()
        })
        .concat()
    }
    /// For finding references: the rows with the ID; those that may refer to it (commented-out ones all,
    /// as their refs aren't kept); and the sheets with singletons.
    pub fn candidates(&self, v: &View, id: &str) -> (Vec<Place>, Vec<Place>, Vec<SheetN>) {
        let defining = self.with_id(v, id).into_iter().map(|x| x.0).collect();
        let mut using = self.ids.lows.find(&id.to_lowercase()).map_or(Vec::new(), |low| self.users(&HashSet::from([low])));
        for (n, recs) in (0..).zip(&self.recs) {
            using.extend((0..).zip(recs).filter(|x| x.1.there && !x.1.active).map(|x| (n, x.0)));
        }
        using.sort_by_cached_key(|p| v.order(*p));
        (defining, using, v.data().map(|r| r.n).filter(|n| self.blocks.get(n).is_some_and(|b| !b.is_empty())).collect())
    }
}

// ------------------------------------------------------------ reading and checking a row

/// A ref, and where it is.
struct Use {
    id: Str,
    kind: RefKind,
    /// The pack it lives in: the entity's, or the singleton's.
    from: Str,
    label: String,
    at: At,
    /// Where the value holds (§15.3), as written, if not wherever its entity exists.
    holds: Option<Str>,
}

/// What checking values finds.
struct Found<'a> {
    issues: Vec<Issue>,
    uses: Vec<Use>,
    from: &'a Str,
}
impl<'a> Found<'a> {
    fn new(from: &'a Str) -> Found<'a> {
        Found { issues: Vec::new(), uses: Vec::new(), from }
    }
}

fn plural(dep: &str) -> &'static str {
    if dep.contains(" and ") || dep.contains(',') { "are" } else { "is" }
}

/// An entity's own values: each field present and within its constraints, its translations and its overrides.
fn check_entity(r: &Reader, e: &Entity, out: &mut Found) {
    for (i, f) in e.ty.fields.iter().enumerate() {
        let entry = &e.fields[i];
        if let Some(cond) = e.cond.as_ref().filter(|_| entry.value.is_none()) {
            // An override row fills in only what changes (§15.3); =BLANK() takes a value away.
            if entry.formula && !entry.invalid && f.required {
                out.issues.push(Issue::error("field.required", format!("{} is required, but this row takes it away where {cond} holds", f.name), e.field_at(i)));
            }
            continue;
        }
        let from = out.uses.len();
        check_field(r.schema, f, e.has(i).then_some(entry), &e.field_at(i), &e.ty.name, f.name.to_string(), out);
        if e.cond.is_some() {
            out.uses[from..].iter_mut().for_each(|u| u.holds = e.cond.clone());
        }
    }
    check_translations(r, e, out);
    if !r.schema.dimensions.is_empty() {
        check_overrides(r, e, out);
    }
    let Some(cond) = &e.cond else { return };
    let id = e.id.as_ref().expect("an override row's ID");
    match row_condition(r.schema, cond) {
        Err(m) => out.issues.push(Issue::error("id.condition", format!("{id}@{cond}: {m}"), id_cell(r, e.row))),
        Ok(c) => {
            if let Some(dep) = c.only_deprecated(r.schema) {
                let m = format!("{id}@{cond} holds only for {dep}, which {} deprecated: it goes when that's retired", plural(&dep));
                out.issues.push(Issue::warning("variant.deprecated", m, id_cell(r, e.row)));
            }
        }
    }
}

/// Column B of a row; the row, on a sheet without one.
fn id_cell(r: &Reader, row: u32) -> At {
    At { sheet: r.n, row, col: r.b.as_ref().map(|b| b.id.clone()) }
}

fn check_translations(r: &Reader, e: &Entity, out: &mut Found) {
    if r.schema.locale.is_none() {
        return;
    }
    for t in r.translations(e.row, e.shape) {
        let (name, locale) = (&t.of.def.name, &t.of.locale);
        let at = e.cell(&t.of.col.id);
        if let Some(m) = &t.error {
            out.issues.push(Issue::error("field.parse", format!("{name}@{locale}: {m}"), at));
            continue;
        }
        let Some(text) = &t.text else { continue };
        let Some(value) = translation_value(t.of.def, text) else {
            out.issues.push(Issue::error("field.parse", format!("{name}@{locale}: {name} is a list of text, so its translation is too, such as [\"a\", \"b\"]"), at));
            continue;
        };
        check_value(r.schema, t.of.def, &t.of.def.ty, &value, &mut format!("{name}@{locale}"), &at, out);
        if t.basis.is_some_and(|b| b != basis_of(&source_text(e.fields[t.of.field].value.as_ref()))) {
            out.issues.push(Issue::warning("translation.stale", format!("{name}@{locale} was translated from other text than {name} has now: check it, then edit or confirm it"), at));
        }
    }
}

fn check_overrides(r: &Reader, e: &Entity, out: &mut Found) {
    let schema = r.schema;
    let all = r.overrides(e);
    if all.is_empty() {
        return;
    }
    let row = e.cond.as_ref().and_then(|c| row_condition(schema, c).ok());
    let mut by: IndexMap<usize, Vec<&Override>> = IndexMap::new();
    for o in &all {
        let name = &o.def.name;
        let mut label = format!("{name}@{}", o.text);
        by.entry(o.field).or_default().push(o);
        if let Some(dep) = o.condition.only_deprecated(schema) {
            out.issues.push(Issue::warning("variant.deprecated", format!("{label} holds only for {dep}, which {} deprecated: it goes when that's retired", plural(&dep)), o.at.clone()));
        }
        if let Some(m) = &o.error {
            out.issues.push(Issue::error("field.parse", format!("{label}: {m}"), o.at.clone()));
        } else if o.clears {
            if o.def.required {
                out.issues.push(Issue::error("field.required", format!("{name} is required, but {label} takes it away"), o.at.clone()));
            }
        } else if let Some(v) = &o.value {
            let from = out.uses.len();
            check_value(schema, o.def, &o.def.ty, v, &mut label, &o.at, out);
            if out.uses.len() > from {
                // Where it holds: the column's condition, on this row's.
                let both = row.as_ref().map_or_else(|| Some(o.condition.clone()), |c| c.and(&o.condition));
                let holds = both.map_or_else(|| o.text.clone(), |c| c.text(schema).into());
                out.uses[from..].iter_mut().for_each(|u| u.holds = Some(holds.clone()));
            }
        }
    }
    // Stale (§15.4): set over another value than the one it replaces now. An override row's are its entity's to check (stale_layers).
    if e.cond.is_none() {
        for o in all.iter().filter(|o| is_stale(&all, e.fields[o.field].value.as_ref(), o)) {
            out.issues.push(Issue::warning("override.stale", stale_message(&all, o), o.at.clone()));
        }
    }
    for list in by.values() {
        for (a, b, both) in unsettled(list) {
            let (n, both) = (&a.def.name, both.text(schema));
            let m = format!("{n}@{} and {n}@{} both hold for {both}: add {n}@{both} to say which value it has there", a.text, b.text);
            let mut i = Issue::error("override.overlap", m, b.at.clone());
            i.also.extend(a.at.col.clone());
            out.issues.push(i);
        }
    }
}

/// `entry` is None where the sheet has no column for the field.
fn check_field(schema: &Resolved, f: &Field, entry: Option<&Entry>, at: &At, owner: &str, mut label: String, out: &mut Found) {
    if entry.is_some_and(|e| e.invalid) {
        return; // reported already
    }
    let Some(v) = entry.and_then(|e| e.value.as_ref()) else {
        if f.required {
            let m = if entry.is_some() { format!("{label} is required") } else { format!("{label} is required, but this sheet's {owner} layout has no column for it") };
            out.issues.push(Issue::error("field.required", m, at.clone()));
        }
        return;
    };
    check_value(schema, f, &f.ty, v, &mut label, at, out);
}

fn check_value(schema: &Resolved, f: &Field, ty: &FieldType, v: &FieldValue, label: &mut String, at: &At, out: &mut Found) {
    let here = label.len();
    let bad = |out: &mut Found, label: &str, m: String| out.issues.push(Issue::error("field.constraint", format!("{label}: {m}"), at.clone()));
    match (ty, v) {
        (FieldType::Simple(k), v) => match (&**k, v) {
            ("string", FieldValue::Text(s)) => {
                if f.non_empty && js_trim(s).is_empty() {
                    bad(out, label, "must not be empty".into());
                }
                if f.min_length.is_some() || f.max_length.is_some() {
                    let n = s.chars().count() as f64;
                    if let Some(m) = f.min_length.filter(|m| n < *m) {
                        bad(out, label, format!("must be at least {} characters", js::show(m)));
                    }
                    if let Some(m) = f.max_length.filter(|m| n > *m) {
                        bad(out, label, format!("must be at most {} characters", js::show(m)));
                    }
                }
                if let Some(p) = f.pattern.as_ref().filter(|p| !p.test(s)) {
                    bad(out, label, format!("must {}", p.says));
                }
            }
            (k @ ("int" | "float"), FieldValue::Num(n)) => {
                if !n.is_finite() {
                    if k == "int" || !f.infinite {
                        bad(out, label, "must be a finite number".into());
                    }
                    return;
                }
                if let Some(Json::Num(m)) = f.min.as_ref().filter(|m| matches!(m, Json::Num(m) if n < m)) {
                    bad(out, label, format!("must be at least {}", js::show(*m)));
                }
                if let Some(Json::Num(m)) = f.max.as_ref().filter(|m| matches!(m, Json::Num(m) if n > m)) {
                    bad(out, label, format!("must be at most {}", js::show(*m)));
                }
            }
            (k @ ("datetime" | "duration"), v) => {
                let number = |v: &FieldValue| match v {
                    FieldValue::Text(t) => iso_ms(t),
                    FieldValue::Num(n) => Some(*n),
                    _ => None,
                };
                for (raw, min) in [(&f.min, true), (&f.max, false)] {
                    let (limit, shown) = match raw {
                        // A number is a duration's, in seconds. One that isn't a date or a duration limits nothing.
                        Some(Json::Num(n)) if k == "duration" => (Some(*n), js::show(*n)),
                        Some(Json::Str(t)) => (if k == "datetime" { datetime(t) } else { duration(t) }.ok().and_then(|v| number(&v)), t.to_string()),
                        _ => continue,
                    };
                    let (Some(limit), Some(n)) = (limit, number(v)) else { continue };
                    if if min { n < limit } else { n > limit } {
                        bad(out, label, format!("must be {} {shown}", if min { "at or after" } else { "at or before" }));
                    }
                }
            }
            // Its JSON Schema, if it has one; any JSON otherwise.
            ("json", FieldValue::Json(j)) => {
                if let Some(s) = &f.json_schema {
                    let mut l = Vec::new();
                    json_schema::check(s, j, "", &mut l);
                    for i in l {
                        let sep = if i.message.starts_with("is ") || i.message.starts_with("isn't ") { " " } else { ": " };
                        out.issues.push(Issue::error("field.schema", format!("{label}{}{sep}{}", i.path, i.message), at.clone()));
                    }
                }
            }
            _ => {}
        },
        (FieldType::Ref(targets), FieldValue::Ref(id)) => {
            out.uses.push(Use { id: id.clone(), kind: (targets.clone(), f.descendants), from: out.from.clone(), label: label.clone(), at: at.clone(), holds: None });
        }
        (FieldType::List(of), FieldValue::List(items)) => {
            let n = items.len() as f64;
            let s = |m: f64| if m == 1.0 { "" } else { "s" };
            if let Some(m) = f.min_items.filter(|m| n < *m) {
                bad(out, label, format!("needs at least {} item{}", js::show(m), s(m)));
            }
            if let Some(m) = f.max_items.filter(|m| n > *m) {
                bad(out, label, format!("allows at most {} item{}", js::show(m), s(m)));
            }
            if f.unique {
                let mut seen = HashSet::new();
                for x in items {
                    let k = x.to_json().to_string();
                    let shown = if let FieldValue::Ref(id) = x { format!("\"{id}\"") } else { k.clone() };
                    if !seen.insert((matches!(x, FieldValue::Ref(_)), k)) {
                        bad(out, label, format!("has {shown} twice, but must be unique"));
                    }
                }
            }
            for (i, x) in items.iter().enumerate() {
                label.push_str(&format!("[{i}]"));
                check_value(schema, f, of, x, label, at, out);
                label.truncate(here);
            }
        }
        (FieldType::Struct(_) | FieldType::Union(_), v) => {
            let name = match ty {
                FieldType::Struct(n) => Some(n),
                FieldType::Union(n) => match v.get(schema.unions.get(n).map_or("kind", |u| &u.discriminator)) {
                    Some(FieldValue::Text(t)) => Some(t),
                    _ => None,
                },
                _ => None,
            };
            for sub in name.and_then(|n| schema.structs.get(n)).into_iter().flatten() {
                label.push('.');
                label.push_str(&sub.name);
                match v.get(&sub.name) {
                    Some(x) => check_value(schema, sub, &sub.ty, x, label, at, out),
                    None if sub.required => out.issues.push(Issue::error("field.required", format!("{label} is required"), at.clone())),
                    None => {}
                }
                label.truncate(here);
            }
        }
        _ => {}
    }
}

/// `/\b(ROW|COLUMN)\s*\(/i`
fn says_where(formula: &str) -> bool {
    let b = formula.as_bytes();
    (0..b.len()).any(|i| {
        let word = ["row", "column"].into_iter().find(|w| b.len() >= i + w.len() && b[i..i + w.len()].eq_ignore_ascii_case(w.as_bytes()));
        word.is_some_and(|w| (i == 0 || !name_char(b[i - 1])) && formula[i + w.len()..].trim_start_matches(js_space).starts_with('('))
    })
}

// ------------------------------------------------------------ bringing what's kept up to date

/// A row, read and its values checked, on whichever thread.
struct Read {
    row: u32,
    issues: Vec<Issue>,
    own: Vec<Issue>,
    block: bool,
    /// Its entity, and its refs: each with its kind's number in the piece's list.
    rec: Option<(NewRec, Vec<(Str, u32)>)>,
}
struct NewRec {
    ty: Str,
    id: Option<Str>,
    cond: Option<Str>,
    active: bool,
    positional: bool,
}

fn read_one(r: &Reader, row: u32, kinds: &mut IndexSet<RefKind>) -> Option<Read> {
    let mut out = Read { row, issues: Vec::new(), own: Vec::new(), block: false, rec: None };
    match r.read(row) {
        Row::Nothing => return None,
        Row::Issue(i) => out.issues.push(i),
        Row::Header(..) | Row::Field(..) => out.block = true,
        Row::Entity(e, issues) => {
            out.issues = issues;
            let mut found = Found::new(&r.s.pack);
            let mut positional = false;
            if e.active {
                check_entity(r, &e, &mut found);
                let k = r.b.as_ref().and_then(|b| b.n).map(|b| Key::new(r.n, row, b));
                let formula = k.filter(|k| matches!(r.s.cells.get(row, k.col()), Some(Slot::Formula(..))));
                positional = formula.and_then(|k| r.eng.formula_text(k)).is_some_and(|f| says_where(&f));
            }
            out.own = found.issues;
            let rec = NewRec { ty: e.ty.name.clone(), id: e.id, cond: e.cond, active: e.active, positional };
            out.rec = Some((rec, found.uses.into_iter().map(|u| (u.id, kinds.get_index_of(&u.kind).unwrap_or_else(|| kinds.insert_full(u.kind).0) as u32)).collect()));
        }
    }
    Some(out)
}

/// Rows read or checked at once, on one thread.
const PIECE: usize = 2048;

/// Bring validation's records up to date with what's been written since: or make them.
pub fn update(eng: &Engine, held: &mut Option<Held>, mut changes: ReadChanges) {
    let v = View::new(eng);
    let schema = &eng.doc.schema;
    let first = held.is_none() || changes.all;
    if first {
        *held = Some(Held::new(schema));
        changes = ReadChanges { sheets: v.data().map(|r| r.n).collect(), ..ReadChanges::default() };
    }
    let h = held.as_mut().expect("just made");
    let before = std::mem::replace(&mut h.schema, schema.clone());
    if !Arc::ptr_eq(&before, schema) {
        h.check_schema();
        match schema_touched(&v, before.resolved()) {
            None => {
                *held = None;
                return update(eng, held, ReadChanges { all: true, ..ReadChanges::default() });
            }
            Some(sheets) => changes.sheets.extend(sheets),
        }
    }
    let h = held.as_mut().expect("kept");
    if changes.sheets.is_empty() && changes.rows.is_empty() {
        return;
    }
    h.recs.resize_with(h.recs.len().max(eng.book.len()), Vec::new);
    changes.rows.retain(|p, _| !changes.sheets.contains(&p.0));

    // ---- what's there of the rows to read again
    let mut old: HashMap<Place, Rec> = HashMap::new();
    let mut again: HashSet<SheetN> = HashSet::new(); // sheets whose singletons are to be read again
    for &n in &changes.sheets {
        let recs = std::mem::take(&mut h.recs[n as usize]);
        if !recs.is_empty() {
            old.extend((0..).zip(recs).filter(|r| r.1.there).map(|(row, r)| ((n, row), r)));
            for m in [&mut h.read, &mut h.own, &mut h.id_issues, &mut h.ref_issues] {
                m.retain(|p, _| p.0 != n);
            }
        } else {
            h.read.retain(|p, _| p.0 != n);
        }
        h.blocks.remove(&n);
        h.singletons.remove(&n);
    }
    for &p in changes.rows.keys() {
        let held = h.singletons.contains_key(&p.0);
        let block = h.blocks.get_mut(&p.0).is_some_and(|b| b.remove(&p.1));
        if block || held {
            again.insert(p.0);
        }
        if let Some(r) = h.recs[p.0 as usize].get_mut(p.1 as usize).filter(|r| r.there) {
            old.insert(p, std::mem::take(r));
        }
        for m in [&mut h.read, &mut h.own, &mut h.id_issues, &mut h.ref_issues] {
            m.remove(&p);
        }
    }

    // ---- read again
    let mut rows: HashMap<SheetN, Vec<u32>> = HashMap::new();
    for p in changes.rows.keys() {
        rows.entry(p.0).or_default().push(p.1);
    }
    let mut pieces: Vec<(&Reader, Vec<u32>)> = Vec::new();
    for r in v.data() {
        if changes.sheets.contains(&r.n) {
            h.recs[r.n as usize] = vec![Rec::default(); r.s.rows.ids.len()];
            pieces.extend(r.rows().chunks(PIECE).map(|c| (r, c.to_vec())));
        } else if let Some(l) = rows.get(&r.n) {
            let pos = eng.book.rows(&eng.doc, r.n);
            let l: Vec<u32> = l.iter().copied().filter(|&x| r.a.is_some() && pos.pos(x).is_some()).collect();
            pieces.extend(l.chunks(PIECE).map(|c| (r, c.to_vec())));
        }
    }
    let read: Vec<(Vec<Read>, IndexSet<RefKind>)> = each(&pieces, |(r, rows)| {
        let mut kinds = IndexSet::new();
        (rows.iter().filter_map(|&row| read_one(r, row, &mut kinds)).collect(), kinds)
    });
    // IDs are numbered one after another; refs, most of which name one of them, then find theirs at once.
    if first {
        let n = read.iter().flat_map(|p| &p.0).filter(|x| x.rec.as_ref().is_some_and(|r| r.0.id.is_some())).count();
        h.ids.reserve(n);
    }
    let ids: Vec<u32> = read.iter().flat_map(|p| &p.0).filter_map(|x| Some(x.rec.as_ref()?.0.id.as_ref().map_or(NONE, |id| h.ids.number(id)))).collect();
    let mut ids = ids.into_iter();
    let names = &h.ids.names;
    let found: Vec<Vec<u32>> = each(&read, |(list, _)| list.iter().filter_map(|x| x.rec.as_ref()).flat_map(|r| &r.1).map(|(id, _)| names.find(id).unwrap_or(NONE)).collect());

    // ---- note what they say
    let mut dirty: HashSet<u32> = HashSet::new(); // IDs, by number in lower case, whose entities and refs are to be checked again
    let mut added: Vec<Place> = Vec::new();
    let mut quiet: HashSet<Place> = HashSet::new();
    let mut shares: HashMap<Str, bool> = HashMap::new();
    let (was, now) = (before.resolved(), schema.resolved());
    for (((r, _), (list, kinds)), found) in pieces.iter().zip(read).zip(found) {
        let kinds: Vec<u32> = kinds.into_iter().map(|k| h.kinds.insert_full(k).0 as u32).collect();
        let mut found = found.into_iter();
        for x in list {
            let p = (r.n, x.row);
            if !x.issues.is_empty() {
                h.read.insert(p, x.issues);
            }
            if !x.own.is_empty() {
                h.own.insert(p, x.own);
            }
            if x.block {
                h.blocks.entry(r.n).or_default().insert(x.row);
                again.insert(r.n);
            }
            let Some((n, uses)) = x.rec else { continue };
            let id = ids.next().expect("one for each");
            let refs = uses
                .into_iter()
                .map(|(id, kind)| match found.next().expect("one for each") {
                    NONE => (h.ids.number(&id), kinds[kind as usize]), // nothing has this ID
                    n => (n, kinds[kind as usize]),
                })
                .collect();
            let rec = Rec { there: true, active: n.active, positional: n.positional, ty: h.types.number_of(&n.ty), id, cond: n.cond, refs };
            // An entity read again as what others see of it leaves their checks as they were: a
            // schema change reads every row of a type again, and most of a large project may
            // refer to it. One of several rows is checked again with them.
            if !first
                && let Some(o) = old.get(&p)
                && (o.id, &o.cond, o.ty, o.active) == (rec.id, &rec.cond, rec.ty, rec.active)
                && (o.id == NONE || !matches!(h.ids.rows[h.ids.low[o.id as usize] as usize], Few::Many(_)))
                && (Arc::ptr_eq(&before, schema) || *shares.entry(n.ty.clone()).or_insert_with(|| sharing(was, &n.ty) == sharing(now, &n.ty)))
            {
                quiet.insert(p);
            }
            let recs = &mut h.recs[r.n as usize];
            if recs.len() <= x.row as usize {
                recs.resize_with(r.s.rows.ids.len(), Rec::default);
            }
            recs[x.row as usize] = rec;
            added.push(p);
        }
    }
    for (p, o) in &old {
        if o.id != NONE {
            let low = h.ids.low[o.id as usize];
            if !quiet.contains(p) {
                dirty.insert(low);
                h.ids.rows[low as usize].remove(*p);
            }
        }
    }
    for p in &added {
        let id = h.recs[p.0 as usize][p.1 as usize].id;
        if id != NONE && !quiet.contains(p) {
            let low = h.ids.low[id as usize];
            if !first {
                dirty.insert(low);
            }
            h.ids.rows[low as usize].add(*p);
        }
    }
    // Rows moved: an ID they share with others has them in another order now, which decides the first.
    for (p, _) in changes.rows.iter().filter(|x| *x.1) {
        if let Some(r) = h.rec(*p).filter(|r| r.id != NONE) {
            let low = h.ids.low[r.id as usize];
            if matches!(h.ids.rows[low as usize], Few::Many(_)) {
                dirty.insert(low);
            }
        }
    }
    for n in again {
        let s = v.reader(n).filter(|r| r.s.kind == Kind::Data).map(|r| r.singletons());
        match s.filter(|s| !s.0.is_empty() || !s.1.is_empty()) {
            Some(s) => drop(h.singletons.insert(n, s)),
            None => drop(h.singletons.remove(&n)),
        }
    }

    // ---- check IDs and refs where that reaches
    let mut ids: HashSet<Place> = HashSet::new();
    let mut refs: HashSet<Place> = HashSet::new();
    if !dirty.is_empty() {
        // With dimensions, an entity's refs hang on its other rows too (its overrides, §15.3).
        let layered = !now.dimensions.is_empty();
        for &low in &dirty {
            for p in h.ids.rows[low as usize].list() {
                ids.insert(p);
                if layered {
                    refs.insert(p);
                }
            }
        }
        refs.extend(h.users(&dirty));
    }
    added.iter().for_each(|p| {
        ids.remove(p);
        refs.remove(p);
    });
    let mut all: Vec<(Place, bool, bool)> = added.into_iter().map(|p| (p, true, true)).collect();
    all.extend(ids.iter().map(|p| (*p, true, refs.contains(p))));
    all.extend(refs.iter().filter(|p| !ids.contains(*p)).map(|p| (*p, false, true)));
    let c = Checker::new(&v, h);
    let chunks: Vec<&[(Place, bool, bool)]> = all.chunks(PIECE).collect();
    type Pair = (Option<Vec<Issue>>, Option<Vec<Issue>>);
    let found: Vec<Vec<Pair>> = each(&chunks, |l| l.iter().map(|&(p, id, refs)| (id.then(|| c.ids(p)), refs.then(|| c.refs(p)))).collect());
    for (&(p, ..), (a, b)) in all.iter().zip(found.into_iter().flatten()) {
        for (m, x) in [(&mut h.id_issues, a), (&mut h.ref_issues, b)] {
            match x {
                Some(l) if l.is_empty() => drop(m.remove(&p)),
                Some(l) => drop(m.insert(p, l)),
                None => {}
            }
        }
    }
}

/// What others' checks read of a type, to compare: its traits, and how widely its IDs are unique.
fn sharing(s: &Resolved, ty: &str) -> Option<String> {
    let t = s.types.get(ty)?;
    let mut traits: Vec<(Str, bool)> = t.traits.iter().map(|n| (n.clone(), s.traits.get(n) == Some(&true))).collect();
    traits.sort();
    Some(format!("{:?}", (&t.id_scope, t.universal, traits)))
}

/// The sheets whose rows read differently now than under the schema before, or None: every one.
fn schema_touched(v: &View, was: &Resolved) -> Option<Vec<SheetN>> {
    let now = v.schema;
    let dims = |s: &Resolved| format!("{:?}", s.dimensions.iter().map(|d| (&d.name, &d.values, d.ordered, d.values.iter().filter(|v| d.deprecated.contains(*v)).collect::<Vec<_>>(), &d.retired)).collect::<Vec<_>>());
    if dims(was) != dims(now) {
        return None;
    }
    let names: HashSet<&Str> = was.types.keys().chain(now.types.keys()).collect();
    let touched: HashSet<&Str> = names.into_iter().filter(|n| view_of(was, n) != view_of(now, n)).collect();
    let set = |s: &Resolved| s.types.values().map(|t| (t.name.clone(), t.singleton)).collect::<HashSet<_>>();
    let same_names = set(was) == set(now);
    if same_names && touched.is_empty() {
        return Some(Vec::new());
    }
    let differs = |text: &str| {
        let (a, b) = (read_row(was, text), read_row(now, text));
        let of = |r: &crate::resolve::Row| match &r.class {
            RowClass::Entity(t) | RowClass::Header(t) | RowClass::Field(Some(t), _) => touched.contains(t),
            _ => false,
        };
        of(&a) || of(&b) || (!same_names && (a != b || matches!(a.class, RowClass::Mistake)))
    };
    let readers: Vec<&Reader> = v.data().collect();
    let hit = each(&readers, |r| {
        let Some(a) = &r.a else { return false };
        let mut last: Option<Scalar> = None;
        let mut seen: HashSet<Str> = HashSet::new();
        r.rows().iter().any(|&row| {
            let x = r.cell(row, a).0;
            if last.as_ref().is_some_and(|l| l.same(&x)) {
                return false;
            }
            let text = x.to_text().unwrap_or_else(|_| "#".into());
            last = Some(x);
            seen.insert(text.clone()) && differs(&text)
        })
    });
    Some(readers.iter().zip(hit).filter(|x| x.1).map(|x| x.0.n).collect())
}
/// What reading and checking a type's rows depends on in a schema, as text to compare: the type,
/// the structs, unions and enums its fields use, and the locales.
fn view_of(s: &Resolved, name: &str) -> Option<String> {
    use std::fmt::Write;
    let t = s.types.get(name)?;
    let mut traits: Vec<&Str> = t.traits.iter().collect();
    traits.sort();
    let mut out = format!("{:?}", (t.singleton, &t.pack, t.auto, &t.split, &t.id_scope, t.universal, &t.id_pattern, &t.fields, traits, sharing(s, name)));
    let mut deps: IndexSet<&FieldType> = IndexSet::new();
    let mut todo: Vec<&FieldType> = t.fields.iter().map(|f| &f.ty).collect();
    while let Some(ty) = todo.pop() {
        match ty {
            FieldType::List(of) => todo.push(of),
            FieldType::Enum(n) if deps.insert(ty) => write!(out, "{n}{:?}", s.enums.get(n)).unwrap(),
            FieldType::Struct(n) if deps.insert(ty) => {
                let l = s.structs.get(n);
                write!(out, "{n}{l:?}").unwrap();
                todo.extend(l.into_iter().flatten().map(|f| &f.ty));
            }
            FieldType::Union(n) if deps.insert(ty) => {
                let u = s.unions.get(n);
                write!(out, "{n}{u:?}").unwrap();
                for v in u.into_iter().flat_map(|u| &u.variants) {
                    let l = s.structs.get(v);
                    write!(out, "{v}{l:?}").unwrap();
                    todo.extend(l.into_iter().flatten().map(|f| &f.ty));
                }
            }
            _ => {}
        }
    }
    if let Some(l) = s.locale.as_ref().filter(|_| t.fields.iter().any(|f| f.ty.translatable())) {
        write!(out, "{:?}", (&l.base, &l.others)).unwrap();
    }
    Some(out)
}

// ------------------------------------------------------------ IDs and refs

/// Checks IDs and refs against what's kept, on many threads.
struct Checker<'a, 'e> {
    v: &'a View<'e>,
    h: &'a Held,
    schema: &'e Resolved,
    /// By type: its place in the schema.
    types: Vec<Option<usize>>,
    /// By kind of ref, then type: whether a ref of that kind may point at an entity of that type.
    accepts: Vec<bool>,
    /// By sheet: its pack's place among those sheets are in.
    packs: Vec<usize>,
    /// By pack, then pack: whether the first reaches the second.
    reaches: Vec<bool>,
    count: usize,
}

impl<'a, 'e> Checker<'a, 'e> {
    fn new(v: &'a View<'e>, h: &'a Held) -> Checker<'a, 'e> {
        let schema = v.schema;
        let names: Vec<&Str> = (0..h.types.len() as u32).map(|n| h.types.name(n)).collect();
        let types: Vec<Option<usize>> = names.iter().map(|n| schema.types.get_index_of(*n)).collect();
        let auto = |n: &Str| schema.types.get(n).is_some_and(|t| t.auto);
        let accepts = h.kinds.iter().flat_map(|k| names.iter().map(move |n| schema.ref_accepts(&k.0, n) && !auto(n))).collect();
        let mut seen: IndexSet<Str> = IndexSet::new();
        let mut packs = vec![0; v.eng.book.len()];
        for r in &v.readers {
            packs[r.n as usize] = seen.insert_full(r.s.pack.clone()).0;
        }
        let reaches = seen.iter().flat_map(|a| seen.iter().map(|b| can_reach(&v.eng.doc, a, b))).collect();
        Checker { v, h, schema, types, accepts, packs, reaches, count: seen.len() }
    }

    /// An active entity's issues about its ID: missing, breaking the ID rule, used twice, or worked out from where it is.
    fn ids(&self, p: Place) -> Vec<Issue> {
        let mut out = Vec::new();
        let (h, schema) = (self.h, self.schema);
        let e = h.rec(p).expect("its record");
        if !e.active {
            return out;
        }
        let r = self.v.reader(p.0).expect("its sheet");
        let at = || id_cell(r, p.1);
        let ty = h.ty(e);
        let Some(id) = h.id(e) else {
            if !h.read.get(&p).into_iter().flatten().any(|i| i.code.starts_with("id.")) {
                out.push(Issue::error("id.missing", format!("This {ty} has no ID"), at()));
            }
            return out;
        };
        // Every ID follows one rule (§5.2), so `@` can only ever start a condition (§15.3); a type may ask for more.
        let spaced = js_trim(id).len() != id.len();
        if id.is_empty() || id.contains('@') || spaced {
            out.push(Issue::error("id.invalid", format!("\"{id}\" isn't a valid ID: {}", if spaced { "take the spaces off its ends" } else { "an ID has no @" }), at()));
        } else if let Some(pat) = self.types[e.ty as usize].and_then(|t| schema.types[t].id_pattern.as_ref()).filter(|x| !x.test(id)) {
            let say = if id.bytes().all(|c| c.is_ascii_digit()) { format!(" (say {}_{id})", ty.to_lowercase()) } else { String::new() };
            out.push(Issue::error("id.invalid", format!("\"{id}\" isn't a valid {ty} ID: {ty} IDs must {}{say}", pat.says), at()));
        }
        let low = h.ids.low[e.id as usize];
        let alone = matches!(h.ids.rows[low as usize], Few::One(_));
        if !alone || e.cond.is_some() {
            let mut same = h.listed(self.v, low);
            if same.len() > 1 {
                same.retain(|x| x.1.active);
            }
            self.clashes(p, e, id, &same, at(), &mut out);
            if same.len() > 1 {
                self.row_clashes(p, e, &same, at(), &mut out);
            }
            if e.cond.is_some() {
                self.stale_layers(p, e, &same, &mut out);
            }
        }
        if e.positional {
            out.push(Issue::warning("id.positional", "This ID uses ROW() or COLUMN(): moving the row renames the entity".into(), at()));
        }
        out
    }

    /// An entity's rows (§15.3) are one each for where they hold, and of one type. Other types may
    /// share its ID, unless one of them, or a trait of both, says IDs are unique more widely (§5.2).
    fn clashes(&self, p: Place, e: &Rec, id: &Str, same: &[(Place, &Rec)], at: At, out: &mut Vec<Issue>) {
        let h = self.h;
        let mut why: IndexSet<String> = IndexSet::new();
        let mut others: Vec<String> = Vec::new();
        let mut cased = false;
        for &(q, x) in same {
            let clash = q != p
                && if x.ty == e.ty {
                    x.id != e.id || same_row_condition(self.schema, x.cond.as_deref(), e.cond.as_deref())
                } else {
                    let w = self.schema.id_clash(h.ty(e), h.ty(x));
                    why.extend(w.iter().filter(|w| !w.is_empty()).cloned());
                    w.is_some()
                };
            if clash {
                others.push(format!("{} on {}", h.ty(x), self.v.eng.book.sheet(&self.v.eng.doc, q.0).name));
                cased |= x.id != e.id;
            }
        }
        if others.is_empty() {
            return;
        }
        if cased {
            why.insert("IDs are unique regardless of case".into());
        }
        let named = e.cond.as_ref().map_or_else(|| id.to_string(), |c| format!("{id}@{c}"));
        let why = if why.is_empty() { String::new() } else { format!(" ({})", why.iter().map(|w| &**w).collect::<Vec<_>>().join("; ")) };
        out.push(Issue::error("id.duplicate", format!("ID \"{named}\" is also used by {}{why}", others.join(", ")), at));
    }

    /// The overrides a row makes where others' rows may clash with them: field and condition.
    fn layers(&self, p: Place) -> Vec<(Str, Str)> {
        let Some(e) = self.v.entity(p).filter(|e| e.active) else { return Vec::new() };
        let r = self.v.reader(p.0).expect("its sheet");
        let l = if e.cond.is_some() { r.row_layers(&e) } else { r.overrides(&e) };
        l.into_iter().map(|o| (o.def.name.clone(), o.text)).collect()
    }

    /// Where an entity's row makes an override another of its rows makes too (§15.3): the same
    /// field, for the same place, or for places that overlap with neither inside the other and no
    /// override for where both hold.
    fn row_clashes(&self, p: Place, e: &Rec, rows: &[(Place, &Rec)], at: At, out: &mut Vec<Issue>) {
        if self.schema.dimensions.is_empty() {
            return;
        }
        let schema = self.schema;
        let mut all: Vec<(Place, &Rec, Str, Str, Condition)> = Vec::new();
        for &(q, r) in rows.iter().filter(|x| x.1.ty == e.ty) {
            for (field, text) in self.layers(q) {
                if let Ok(c) = row_condition(schema, &text) {
                    all.push((q, r, field, text, c));
                }
            }
        }
        let mut told: HashSet<(bool, Str, Str)> = HashSet::new();
        let place = |q: Place, r: &Rec| {
            let id = self.h.id(r).map_or("", |x| x);
            let cond = r.cond.as_ref().map_or(String::new(), |c| format!("@{c}"));
            format!("{id}{cond} ({})", self.v.eng.book.sheet(&self.v.eng.doc, q.0).name)
        };
        for (_, _, f, a, ca) in all.iter().filter(|x| x.0 == p) {
            for (q, r, g, b, cb) in &all {
                if *q == p || g != f || same_row_condition(schema, r.cond.as_deref(), e.cond.as_deref()) {
                    continue; // a duplicate row is reported as one
                }
                if ca.same(cb) {
                    if told.insert((true, f.clone(), a.clone())) {
                        out.push(Issue::error("override.twice", format!("{f}@{a} is also set on {}: keep one", place(*q, r)), at.clone()));
                    }
                    continue;
                }
                if ca.contains(cb) || cb.contains(ca) {
                    continue;
                }
                let Some(both) = ca.and(cb).filter(|both| !all.iter().any(|x| x.2 == *f && x.4.same(both))) else { continue };
                let both: Str = both.text(schema).into();
                if told.insert((false, f.clone(), both.clone())) {
                    let m = format!("{f}@{a} here and {f}@{b} on {} both hold for {both}: add {f}@{both} to say which value it has there", place(*q, r));
                    out.push(Issue::error("override.overlap", m, at.clone()));
                }
            }
        }
    }

    /// An entity's row with a condition (§15.3): its overrides made over another value than the
    /// one each replaces now (§15.4). The main row's are its own: what its other values and
    /// columns replace. An override row's: what the entity's other rows give where it holds.
    fn stale_layers(&self, p: Place, e: &Rec, same: &[(Place, &Rec)], out: &mut Vec<Issue>) {
        let rows: Vec<&(Place, &Rec)> = same.iter().filter(|x| x.1.ty == e.ty && x.1.id == e.id && x.1.active).collect();
        let main = main_row(self.schema, &rows.iter().map(|x| (true, x.1.cond.as_deref())).collect::<Vec<_>>());
        let Some(main) = main.map(|i| rows[i].0) else { return };
        let Some(m) = self.v.entity(main) else { return };
        let mut all = self.v.reader(main.0).expect("its sheet").overrides(&m);
        let others: Vec<Entity> = if main == p { Vec::new() } else { rows.iter().filter(|x| x.0 != main).filter_map(|x| self.v.entity(x.0)).collect() };
        for o in &others {
            all.extend(self.v.reader(o.sheet).expect("its sheet").row_layers(o));
        }
        for o in all.iter().filter(|o| (o.at.sheet, o.at.row) == p && is_stale(&all, m.fields[o.field].value.as_ref(), o)) {
            out.push(Issue::warning("override.stale", stale_message(&all, o), o.at.clone()));
        }
    }

    /// An active entity's issues about its references.
    fn refs(&self, p: Place) -> Vec<Issue> {
        let e = self.h.rec(p).expect("its record");
        if !e.active || e.refs.iter().all(|&(id, kind)| self.fine(p, id, kind)) {
            return Vec::new();
        }
        let r = self.v.reader(p.0).expect("its sheet");
        let Some(entity) = self.v.entity(p) else { return Vec::new() };
        let mut found = Found::new(&r.s.pack);
        check_entity(r, &entity, &mut found);
        found.uses.iter().filter_map(|u| self.check(u, Some(e))).collect()
    }
    /// Whether a ref is right by the records alone: to the one entity with the ID, a plain row, of a type it may point at and in reach.
    fn fine(&self, p: Place, id: u32, kind: u32) -> bool {
        let Few::One(q) = self.h.ids.rows[self.h.ids.low[id as usize] as usize] else { return false };
        let t = self.h.rec(q).expect("its record");
        let (a, b) = (self.packs[p.0 as usize], self.packs[q.0 as usize]);
        let reaches = |a: usize, b: usize| self.reaches[a * self.count + b];
        t.id == id && t.active && t.cond.is_none() && self.accepts[kind as usize * self.types.len() + t.ty as usize] && (reaches(a, b) || (self.h.kinds[kind as usize].1 && reaches(b, a)))
    }

    /// A reference's issue, if it has one: its entity missing, commented out, of another type, or out of reach.
    fn check(&self, u: &Use, owner: Option<&Rec>) -> Option<Issue> {
        let (h, schema, label, id) = (self.h, self.schema, &u.label, &u.id);
        let error = |code, m: String| Some(Issue::error(code, format!("{label}: {m}"), u.at.clone()));
        if let Some(i) = id.find('@') {
            return error("ref.condition", format!("refer to an entity by its plain ID, {}, not one of its override rows", &id[..i]));
        }
        let list = h.with_id(self.v, id);
        let mut exact: Vec<&(Place, &Rec)> = list.iter().filter(|x| h.id(x.1) == Some(id)).collect();
        // Types may share an ID (§5.2): the ref means the one of a type it may point at, if any is.
        if exact.iter().any(|x| x.1.ty != exact[0].1.ty) {
            let ok: Vec<_> = exact.iter().copied().filter(|x| schema.ref_accepts(&u.kind.0, h.ty(x.1))).collect();
            let mut kinds: Vec<&Str> = ok.iter().map(|x| h.ty(x.1)).collect();
            kinds.sort_by(|a, b| crate::text::js_cmp(a, b));
            kinds.dedup();
            if kinds.len() > 1 {
                let kinds = kinds.iter().map(|k| &***k).collect::<Vec<_>>().join(" and a ");
                return error("ref.ambiguous", format!("\"{id}\" is the ID of a {kinds}, and the field may refer to either: narrow the ref's type, or give one of them another ID"));
            }
            if !ok.is_empty() {
                exact = ok;
            }
        }
        let main = main_row(schema, &exact.iter().map(|x| (x.1.active, x.1.cond.as_deref())).collect::<Vec<_>>());
        let Some(&&(q, target)) = main.map(|i| &exact[i]) else {
            let near = list.first().and_then(|x| h.id(x.1)).map_or(String::new(), |n| format!(" (IDs are case-sensitive: did you mean \"{n}\"?)"));
            return error("ref.missing", format!("no entity \"{id}\"{near}"));
        };
        let ty = h.ty(target);
        if !target.active {
            return error("ref.inactive", format!("\"{id}\" is commented out"));
        }
        if schema.types.get(ty).is_some_and(|t| t.auto) {
            return error("ref.auto", format!("\"{id}\" is a {ty}, whose IDs are automatic: nothing can refer to it"));
        }
        if !schema.ref_accepts(&u.kind.0, ty) {
            return error("ref.type", format!("\"{id}\" is a {ty}, not {}", wanted(&u.kind)));
        }
        let (doc, pack) = (&self.v.eng.doc, &self.sheet(q).pack);
        if !can_reach(doc, &u.from, pack) && !(u.kind.1 && can_reach(doc, pack, &u.from)) {
            let more = if u.kind.1 { " and descendants" } else { "" };
            return error("ref.reach", format!("\"{id}\" is in pack {pack}, which {} can't reach. Refs may point at their own pack or its ancestors{more}", u.from));
        }
        // Where it exists (§15.3): wherever the ref holds this value. Most have a plain row: everywhere.
        if schema.dimensions.is_empty() {
            return None;
        }
        let rows: Vec<&Rec> = exact.iter().map(|x| x.1).filter(|r| r.active && r.ty == target.ty).collect();
        self.check_where(u, &rows, owner)
    }
    fn sheet(&self, p: Place) -> &Arc<Sheet> {
        self.v.eng.book.sheet(&self.v.eng.doc, p.0)
    }

    /// A ref's target exists wherever the ref holds its value (§15.3): where its row's (or
    /// column's) condition holds, but for where the referrer's own more specific overrides of the
    /// field give it another.
    fn check_where(&self, u: &Use, rows: &[&Rec], owner: Option<&Rec>) -> Option<Issue> {
        let schema = self.schema;
        // A wrong condition has an issue of its own (id.condition).
        let exists: Vec<Condition> = rows.iter().map(|r| row_condition(schema, r.cond.as_ref()?).ok()).collect::<Option<_>>()?;
        let region = u.holds.as_ref().map_or(Ok(Condition::default()), |w| row_condition(schema, w)).ok()?;
        let mut by = exists.clone();
        let field = &u.label[..u.label.find(['@', '.', '[']).unwrap_or(u.label.len())];
        if let Some(owner) = owner.filter(|o| o.id != NONE && !field.is_empty()) {
            for (p, o) in self.h.listed(self.v, self.h.ids.low[owner.id as usize]) {
                if !o.active || o.ty != owner.ty {
                    continue;
                }
                for (f, text) in self.layers(p) {
                    if *f == *field
                        && let Ok(c) = row_condition(schema, &text)
                        && region.contains(&c)
                        && !c.contains(&region)
                    {
                        by.push(c);
                    }
                }
            }
        }
        let gap = region.uncovered(schema, &by)?;
        let show = |c: &Condition| Some(c.text(schema)).filter(|t| !t.is_empty()).unwrap_or_else(|| "everywhere".into());
        let widest = exists.iter().enumerate().filter(|(i, c)| !exists.iter().enumerate().any(|(j, o)| j != *i && o.contains(c) && (!c.contains(o) || j < *i)));
        let only = widest.map(|x| show(x.1)).collect::<Vec<_>>().join(" or ");
        let (label, id) = (&u.label, &u.id);
        let what = if field.is_empty() { label } else { field };
        let m = format!("{label}: \"{id}\" exists only for {only}, so it's missing for {}: override {what} there, or make {id} exist there too", show(&gap));
        Some(Issue::error("ref.where", m, u.at.clone()))
    }
}
fn wanted(k: &RefKind) -> String {
    k.0.as_ref().map_or("an entity".into(), |t| t.join(" or "))
}

// ------------------------------------------------------------ every issue

/// What's wrong, in the order it's shown.
pub fn issues(v: &View, h: &Held) -> Vec<Issue> {
    let mut out = h.schema_issues.clone();
    let sorted = |m: &Issues, more: Vec<&Issue>, out: &mut Vec<Issue>| {
        let of = |i: &Issue| i.at.as_ref().map_or((usize::MAX, 0), |at| v.order((at.sheet, at.row)));
        let mut l: Vec<((usize, usize), &Issue)> = m.iter().flat_map(|(p, l)| l.iter().map(|i| (v.order(*p), i))).chain(more.into_iter().map(|i| (of(i), i))).collect();
        l.sort_by_key(|x| x.0);
        out.extend(l.into_iter().map(|x| x.1.clone()));
    };
    sorted(&h.read, h.singletons.values().flat_map(|s| &s.1).collect(), &mut out);
    sorted(&h.own, Vec::new(), &mut out);
    // Singletons: one active entry per field, in the singleton's pack, required fields present.
    let uses = check_singletons(v, h, &mut out);
    sorted(&h.id_issues, Vec::new(), &mut out);
    sorted(&h.ref_issues, Vec::new(), &mut out);
    let c = Checker::new(v, h);
    out.extend(uses.iter().filter_map(|u| c.check(u, None)));
    split_arrays(v, h, &mut out);
    experiments(&c, &mut out);
    rules(v, h, &mut out);
    out
}

fn check_singletons(v: &View, h: &Held, out: &mut Vec<Issue>) -> Vec<Use> {
    let all: Vec<&SingletonEntry> = v.data().filter_map(|r| h.singletons.get(&r.n)).flat_map(|s| &s.0).filter(|s| s.active).collect();
    let col = |s: &SingletonEntry, i: usize| {
        let r = v.reader(s.sheet).expect("its sheet");
        At { sheet: s.sheet, row: s.row, col: if i == 0 { &r.a } else { &r.b }.as_ref().map(|c| c.id.clone()) }
    };
    let key = |s: &SingletonEntry| format!("{}.{}", s.ty, s.path.join("."));
    let mut by: IndexMap<String, Vec<&SingletonEntry>> = IndexMap::new();
    all.iter().for_each(|s| by.entry(key(s)).or_default().push(s));
    for (k, l) in by.iter().filter(|x| x.1.len() > 1) {
        for s in l {
            out.push(Issue::error("singleton.duplicate", format!("{k} has {} active entries; keep one, or comment the others out", l.len()), col(s, 0)));
        }
    }
    let mut uses = Vec::new();
    for t in v.schema.types.values().filter(|t| t.singleton) {
        let pack = t.pack.clone().unwrap_or_else(|| root(&v.eng.doc));
        let mut found = Found::new(&pack);
        let mine: Vec<&&SingletonEntry> = all.iter().filter(|s| s.ty == t.name).collect();
        for s in &mine {
            let on = &v.eng.book.sheet(&v.eng.doc, s.sheet).pack;
            if *on != pack {
                found.issues.push(Issue::error("singleton.pack", format!("{} lives in pack {pack}; this entry is on a sheet in {on}", t.name), col(s, 0)));
            }
            if by[&key(s)].len() > 1 {
                continue;
            }
            check_field(v.schema, &s.field, Some(&s.entry), &col(s, 1), &t.name, s.path.join("."), &mut found);
        }
        // Required top-level fields with no entry at all (sub-fields of split structs count as an entry).
        for f in t.fields.iter().filter(|f| f.required && !mine.iter().any(|s| s.path[0] == f.name)) {
            found.issues.push(Issue { warning: false, code: "field.required", message: format!("{}.{} is required, but has no entry", t.name, f.name), at: None, also: Vec::new() });
        }
        out.append(&mut found.issues);
        uses.append(&mut found.uses);
    }
    uses
}

/// Each `ids: auto` type whose active rows are on more sheets than it allows (§5.2): one, unless
/// it says `split: sheets` (one pack's) or `split: packs`.
fn split_arrays(v: &View, h: &Held, out: &mut Vec<Issue>) {
    let types: Vec<_> = v.schema.types.values().filter(|t| t.auto && t.split.as_deref() != Some("packs")).collect();
    if types.is_empty() {
        return;
    }
    let mut first: HashMap<u32, Vec<Place>> = HashMap::new();
    for r in v.data() {
        let mut seen = HashSet::new();
        for &row in r.rows() {
            if let Some(e) = h.rec((r.n, row)).filter(|e| e.active)
                && seen.insert(e.ty)
            {
                first.entry(e.ty).or_default().push((r.n, row));
            }
        }
    }
    let sheet = |p: Place| v.eng.book.sheet(&v.eng.doc, p.0);
    for t in types {
        let Some((home, rest)) = h.types.find(&t.name).and_then(|n| first.get(&n)).and_then(|l| l.split_first()) else { continue };
        for p in rest {
            let (a, b) = (sheet(*home), sheet(*p));
            let m = if t.split.as_deref() == Some("sheets") {
                if a.pack == b.pack {
                    continue;
                }
                format!("{}'s rows are in packs {} and {}: keep them in one pack, or say split: packs", t.name, pack_name(&v.eng.doc, &a.pack), pack_name(&v.eng.doc, &b.pack))
            } else {
                format!("{}'s rows are on sheets {} and {}: keep them on one sheet, or say split: sheets (or packs) if they must be", t.name, a.name, b.name)
            };
            out.push(Issue::error("array.split", m, At { sheet: p.0, row: p.1, col: None }));
        }
    }
}

// ------------------------------------------------------------ experiments (§15.6)

/// One arm's change to a field, for finding live experiments that change the same thing.
struct Change<'a> {
    experiment: &'a Str,
    archived: bool,
    holds: Condition,
    at: At,
}

/// Experiments' arms over the base: each arm's rows as entities are, what they remove there to be
/// removed, new IDs unique, and no two live experiments changing one field of one entity.
fn experiments(c: &Checker, out: &mut Vec<Issue>) {
    let (v, h, schema) = (c.v, c.h, c.schema);
    let doc = &v.eng.doc;
    let home = root(doc);
    let mut live: IndexMap<(Str, Str, Str), Vec<Change>> = IndexMap::new();
    let mut made: IndexMap<String, Vec<(String, &Str, At)>> = IndexMap::new(); // new IDs, in lower case
    for x in doc.experiments.values() {
        for arm in &x.arms {
            let label = format!("{}/{}", x.name, arm.name);
            let rows: Vec<(&Reader, u32, Row)> = v.readers.iter().filter(|r| r.s.kind == Kind::Arm && r.s.pack == arm.id).flat_map(|r| r.rows().iter().map(move |&row| (r, row, r.read(row)))).collect();
            let base_of = |e: &Entity| -> Vec<(Place, &Rec)> {
                let Some(id) = &e.id else { return Vec::new() };
                h.with_id(v, id).into_iter().filter(|x| x.1.active && h.id(x.1) == Some(id) && *h.ty(x.1) == e.ty.name).collect()
            };
            let mut mine: HashMap<String, &Entity> = HashMap::new(); // its new entities
            let mut gone: HashSet<String> = HashSet::new(); // what it removes
            for (_, _, row) in &rows {
                if let Row::Entity(e, _) = row
                    && let Some(id) = e.id.as_ref().filter(|_| e.active)
                {
                    if e.removed {
                        gone.insert(id.to_lowercase());
                    } else if base_of(e).is_empty() {
                        mine.insert(id.to_lowercase(), e);
                    }
                }
            }
            for (r, row, read) in &rows {
                let at = || id_cell(r, *row);
                let e = match read {
                    Row::Nothing => continue,
                    Row::Issue(i) => {
                        out.push(i.clone());
                        continue;
                    }
                    Row::Header(..) | Row::Field(..) => {
                        out.push(Issue::error("arm.singleton", "An experiment's arm changes entities, not singletons".into(), At { sheet: r.n, row: *row, col: None }));
                        continue;
                    }
                    Row::Entity(e, issues) => {
                        out.extend(issues.iter().cloned());
                        e
                    }
                };
                if !e.active {
                    continue;
                }
                let ty = &e.ty.name;
                let Some(id) = &e.id else {
                    out.push(Issue::error("id.missing", format!("An arm's row needs the ID of the {ty} it changes, removes or adds"), at()));
                    continue;
                };
                let holds = match e.cond.as_ref().map_or(Ok(Condition::default()), |t| row_condition(schema, t)) {
                    Ok(c) => c,
                    Err(m) => {
                        out.push(Issue::error("id.condition", format!("{id}@{}: {m}", e.cond.as_ref().expect("a condition")), at()));
                        continue;
                    }
                };
                let base = base_of(e);
                if e.removed {
                    if base.is_empty() {
                        out.push(Issue::error("arm.removed-missing", format!("{label} removes {ty} \"{id}\", which the base doesn't have"), at()));
                        continue;
                    }
                    if let Some(cond) = &e.cond {
                        out.push(Issue::error("arm.removed-where", format!("-{ty} {id}@{cond}: an arm removes an entity everywhere, not only where a condition holds"), at()));
                    }
                    let n = h.ids.names.find(id).expect("the base's ID");
                    let mut by = h.users(&HashSet::from([h.ids.low[n as usize]]));
                    by.retain(|p| h.rec(*p).expect("its record").refs.iter().any(|x| x.0 == n));
                    by.sort_by_cached_key(|p| v.order(*p));
                    if !by.is_empty() {
                        let names: Vec<&str> = by.iter().take(3).map(|p| h.id(h.rec(*p).expect("its record")).map_or("?", |id| id)).collect();
                        let more = if by.len() > 3 { format!(" and {} more", by.len() - 3) } else { String::new() };
                        out.push(Issue::error("arm.removed-referred", format!("{label} removes {id}, but {}{more} refer{} to it in the base", names.join(", "), if by.len() == 1 { "s" } else { "" }), at()));
                    }
                    continue;
                }
                let fresh = base.is_empty();
                let main = main_row(schema, &base.iter().map(|x| (true, x.1.cond.as_deref())).collect::<Vec<_>>()).map(|i| base[i].0);
                let pack = main.map_or(&home, |p| &v.eng.book.sheet(doc, p.0).pack);
                let over = main.and_then(|p| v.entity(p));
                if fresh {
                    let lower = id.to_lowercase();
                    if let Some((_, x)) = h.with_id(v, id).iter().find(|x| schema.id_clash(h.ty(x.1), ty).is_some()) {
                        out.push(Issue::error("id.duplicate", format!("{label} adds {ty} \"{id}\", but the base has a {} \"{}\"", h.ty(x), h.id(x).map_or("", |id| id)), at()));
                    }
                    let l = made.entry(lower).or_default();
                    if e.cond.is_none() && l.iter().any(|m| m.0 == label) {
                        out.push(Issue::error("id.duplicate", format!("{label} adds \"{id}\" twice"), at()));
                    }
                    l.push((label.clone(), &x.name, at()));
                }
                let mut found = Found::new(pack);
                for (i, f) in e.ty.fields.iter().enumerate() {
                    let entry = &e.fields[i];
                    let cell = e.field_at(i);
                    let set = entry.value.is_some() || entry.formula;
                    if (!fresh || e.cond.is_some()) && entry.value.is_none() {
                        // A change fills in only what it changes; =BLANK() takes a value away.
                        if !entry.formula || entry.invalid {
                            continue;
                        }
                        if f.required {
                            found.issues.push(Issue::error("field.required", format!("{} is required, but {label} takes it away", f.name), cell.clone()));
                        }
                    } else {
                        check_field(schema, f, e.has(i).then_some(entry), &cell, ty, f.name.to_string(), &mut found);
                    }
                    // Stale (§15.4): changed over a base value that has moved since.
                    if !fresh
                        && set
                        && let Some(basis) = e.shape.cols[i].first().and_then(|c| r.basis(*row, &c.col))
                        && basis != value_basis(over.as_ref().and_then(|b| b.fields[i].value.as_ref()))
                    {
                        let m = format!("{} of {id} was changed in {label} over another value than the base has now: check it, then edit it or confirm it still stands", f.name);
                        found.issues.push(Issue::warning("arm.stale", m, cell.clone()));
                    }
                    if *x.state != *"draft" && !fresh && set {
                        let change = Change { experiment: &x.name, archived: *x.state == *"archived", holds: holds.clone(), at: cell };
                        live.entry((ty.clone(), id.clone(), f.name.clone())).or_default().push(change);
                    }
                }
                out.append(&mut found.issues);
                for u in &found.uses {
                    let lower = u.id.to_lowercase();
                    if gone.contains(&lower) {
                        out.push(Issue::error("ref.removed", format!("{}: {label} removes \"{}\"", u.label, u.id), u.at.clone()));
                    } else if let Some(t) = mine.get(&lower) {
                        if !schema.ref_accepts(&u.kind.0, &t.ty.name) {
                            out.push(Issue::error("ref.type", format!("{}: \"{}\" is a {}, not {}", u.label, u.id, t.ty.name, wanted(&u.kind)), u.at.clone()));
                        }
                    } else {
                        out.extend(c.check(u, None));
                    }
                }
            }
        }
    }
    for (lower, l) in &made {
        // Arms of one experiment may share one: no player gets two of them, and promoting one ends the rest.
        if l.iter().all(|m| m.1 == l[0].1) {
            continue;
        }
        let arms: IndexSet<&str> = l.iter().map(|m| &*m.0).collect();
        let arms = arms.into_iter().collect::<Vec<_>>().join(" and ");
        for m in l {
            out.push(Issue::error("id.duplicate", format!("\"{lower}\" is added by {arms}: an ID new in an arm is unique across experiments, so promoting either never collides"), m.2.clone()));
        }
    }
    for ((ty, id, field), l) in &live {
        for a in l {
            let Some(o) = l.iter().find(|o| o.experiment != a.experiment && o.holds.and(&a.holds).is_some()) else { continue };
            let (x, y) = (a.experiment, o.experiment);
            let m = if o.archived {
                format!("{field} of {ty} {id} is changed by {y}, archived to run on for good: no other experiment can change it while it stands. End {y} (promote or discard), or leave {field} out of {x}")
            } else if a.archived {
                format!("{field} of {ty} {id} is changed by {x}, archived, and by {y}: leave {field} out of {y}, or end {x}")
            } else {
                format!("{field} of {ty} {id} is changed by two live experiments, {x} and {y}: a player in both would get either. Change it in one of them only")
            };
            out.push(Issue::error("experiment.overlap", m, a.at.clone()));
        }
    }
}

// ------------------------------------------------------------ custom rules (§5.7)

fn rules(v: &View, h: &Held, out: &mut Vec<Issue>) {
    let Some(rules) = v.eng.doc.schema.json.get("rules").and_then(Json::arr).filter(|r| !r.is_empty()) else { return };
    let mut active: Vec<(Place, &Rec)> = Vec::new();
    for r in v.data() {
        active.extend(r.rows().iter().filter_map(|&row| h.rec((r.n, row)).filter(|e| e.active && e.cond.is_none()).map(|e| ((r.n, row), e))));
    }
    for r in rules.iter() {
        let text = |k: &str| r.text(k).map_or("", |t| t);
        let rule = Engine::rule(text("expr"));
        let warning = text("severity") == "warning";
        let run = |e: Option<(Place, &Rec)>| -> Option<Issue> {
            let at = e.map(|x| At { sheet: x.0.0, row: x.0.1, col: None });
            let say = |warning, code, message| Some(Issue { warning, code, message, at: at.clone(), also: Vec::new() });
            let rule = match &rule {
                Err(m) => return say(false, "rule.invalid", format!("Rule {}: {m}", text("id"))),
                Ok(r) => r,
            };
            let of = e.map(|x| RuleEntity { id: h.id(x.1).expect("an ID").clone(), ty: h.ty(x.1).clone() });
            let why = v.eng.eval_rule(rule, of, |x| match x.bool() {
                Ok(b) => Ok(b),
                Err(_) => Err(x.err().map_or_else(|| format!("got {}", display(&x)), super::values::error_text)),
            });
            match why {
                Ok(true) => None,
                Ok(false) => say(warning, "rule", text("message").to_string()),
                Err(why) => say(false, "rule.error", format!("Rule {} couldn't be checked: {why}", text("id"))),
            }
        };
        let Some(ty) = r.text("type") else {
            out.extend(run(None));
            continue;
        };
        let is: Vec<bool> = (0..h.types.len() as u32).map(|n| h.types.name(n)).map(|n| n == ty || v.schema.types.get(n).is_some_and(|t| t.traits.contains(ty))).collect();
        // A rule checks only an entity whose ID is the only active one of its type.
        let unique = |e: &Rec| {
            e.id != NONE && {
                let l = &h.ids.rows[h.ids.low[e.id as usize] as usize];
                matches!(l, Few::One(_)) || l.list().iter().filter_map(|p| h.rec(*p)).filter(|x| x.active && x.cond.is_none() && x.ty == e.ty).count() == 1
            }
        };
        let chunks: Vec<&[(Place, &Rec)]> = active.chunks(PIECE).collect();
        let found = each(&chunks, |l| l.iter().filter(|x| is[x.1.ty as usize] && unique(x.1)).filter_map(|x| run(Some(*x))).collect::<Vec<_>>());
        out.extend(found.into_iter().flatten());
    }
}
/// A value as a message shows it.
fn display(v: &Value) -> Str {
    match v {
        Value::Entity(id, _) => format!("ENTITY(\"{id}\")").into(),
        v => v.text().unwrap_or_else(|e| e.code.text().into()),
    }
}
