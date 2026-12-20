//! Find references and go to definition for entity IDs (DESIGN §9.2; core's project/refs.ts): a
//! ref naming the ID in any entity's or singleton's field, or a formula with the ID as text. IDs
//! match ignoring case. Commented-out rows count, marked inactive.

use super::read::Entity;
use super::records::Records;
use super::values::FieldValue;
use super::{At, Project, View};
use crate::doc::{AxisKind, Content, Kind};
use crate::formula::engine::{Key, Place};
use crate::json::{Json, Str};
use crate::obj;
use crate::resolve::{Field, FieldType, Resolved};
use std::collections::HashSet;

/// Where in a value its refs to an ID (in lower case) sit, as `name[1].sub`: with a type, only
/// those that may point at an entity of it.
fn ref_paths(schema: &Resolved, v: &FieldValue, ty: Option<&FieldType>, label: &str, lower: &str, of: Option<&str>, out: &mut Vec<String>) {
    match v {
        FieldValue::Ref(id) if id.to_lowercase() == lower => {
            let may = match (of, ty) {
                (Some(of), Some(FieldType::Ref(targets))) => schema.ref_accepts(targets, of),
                _ => true,
            };
            if may {
                out.push(label.into());
            }
        }
        FieldValue::List(l) => {
            let of_item = if let Some(FieldType::List(t)) = ty { Some(&**t) } else { None };
            for (i, x) in l.iter().enumerate() {
                ref_paths(schema, x, of_item, &format!("{label}[{i}]"), lower, of, out);
            }
        }
        FieldValue::Object(o) => {
            let fields = struct_of(schema, v, ty);
            for (k, x) in o {
                ref_paths(schema, x, fields.and_then(|l| l.iter().find(|f| f.name == *k)).map(|f| &f.ty), &format!("{label}.{k}"), lower, of, out);
            }
        }
        _ => {}
    }
}

/// Whether a formula, as JSON, has this text in quotes.
pub fn says(e: &Json, s: &str) -> bool {
    let at = |k: &str| e.get(k).is_some_and(|x| says(x, s));
    match e.text("k").map_or("", |k| k) {
        "str" => e.text("v").is_some_and(|v| **v == *s),
        "call" => e.get("args").and_then(Json::arr).is_some_and(|a| a.iter().any(|x| says(x, s))),
        "bin" => at("l") || at("r"),
        "neg" | "pct" | "field" => at("e"),
        _ => false,
    }
}

pub struct Use {
    pub at: At,
    /// A ref in a field, or a formula naming the ID.
    pub formula: bool,
    /// The entity or singleton whose cell it is, if any: its type and ID.
    pub owner: Option<(Str, Option<Str>)>,
    /// Where in the owner: `projectiles[0]`, `cost.item`.
    pub field: Option<String>,
    pub active: bool,
}

/// The refs in a value, each with the types it may point at (None where the schema doesn't say).
pub fn refs_with_targets(schema: &Resolved, v: &FieldValue, ty: Option<&FieldType>, out: &mut Vec<(Str, Option<Vec<Str>>)>) {
    match v {
        FieldValue::Ref(id) => out.push((id.clone(), if let Some(FieldType::Ref(t)) = ty { t.clone() } else { None })),
        FieldValue::List(l) => {
            let of = if let Some(FieldType::List(t)) = ty { Some(&**t) } else { None };
            l.iter().for_each(|x| refs_with_targets(schema, x, of, out));
        }
        FieldValue::Object(o) => {
            let fields = struct_of(schema, v, ty);
            for (k, x) in o {
                refs_with_targets(schema, x, fields.and_then(|l| l.iter().find(|f| f.name == *k)).map(|f| &f.ty), out);
            }
        }
        _ => {}
    }
}
/// The fields of the struct a value is: its type's, or its union's variant's.
fn struct_of<'e>(schema: &'e Resolved, v: &FieldValue, ty: Option<&FieldType>) -> Option<&'e Vec<Field>> {
    schema.structs.get(match ty? {
        FieldType::Struct(n) => &**n,
        FieldType::Union(n) => match v.get(&schema.unions.get(n)?.discriminator)? {
            FieldValue::Text(t) => t,
            _ => return None,
        },
        _ => return None,
    })
}

impl View<'_> {
    /// Where an ID is defined and used, in the document's order; with a type, of its entity.
    pub fn uses(&self, held: &Records, id: &str, ty: Option<&str>) -> (Vec<Entity<'_>>, Vec<Use>) {
        let v = self;
        let lower = id.to_lowercase();
        let (defining, using, sheets) = held.candidates(v, id);
        let definitions: Vec<Entity> = defining.iter().filter_map(|p| v.entity(*p)).filter(|e| ty.is_none_or(|t| *e.ty.name == *t)).collect();
        let mut seen: HashSet<(Place, Option<Str>)> = HashSet::new();
        let mut out: Vec<Use> = Vec::new();
        let mut add = |u: Use| {
            if seen.insert(((u.at.sheet, u.at.row), u.at.col.clone())) {
                out.push(u);
            }
        };
        let owner = |e: &Entity| Some((e.ty.name.clone(), e.id.clone()));
        let mut paths = Vec::new();
        for e in using.iter().filter_map(|p| v.entity(*p)) {
            for (i, f) in e.ty.fields.iter().enumerate() {
                paths.clear();
                if let Some(x) = &e.fields[i].value {
                    ref_paths(v.schema, x, Some(&f.ty), &f.name, &lower, ty, &mut paths);
                }
                if paths.is_empty() {
                    continue;
                }
                // Of its cells (a split field has several), the one naming the ID.
                let cols = &e.shape.cols[i];
                let hit = cols.iter().find(|c| cols.len() > 1 && v.input((e.sheet, e.row), &c.col.id).to_lowercase().contains(&lower)).unwrap_or(&cols[0]);
                add(Use { at: e.cell(&hit.col.id), formula: false, owner: owner(&e), field: paths.first().cloned(), active: e.active });
            }
        }
        for n in sheets {
            let r = v.reader(n).expect("a sheet");
            for s in held.singletons.get(&n).into_iter().flat_map(|b| &b.0) {
                paths.clear();
                if let Some(x) = &s.entry.value {
                    ref_paths(v.schema, x, Some(&s.field.ty), &s.path.join("."), &lower, ty, &mut paths);
                }
                if !paths.is_empty() {
                    let at = At { sheet: n, row: s.row, col: r.b.as_ref().map(|b| b.id.clone()) };
                    add(Use { at, formula: false, owner: Some((s.ty.clone(), None)), field: paths.first().cloned(), active: s.active });
                }
            }
        }
        // Formulas: by the exact text, and by any other spelling a ref would match.
        let mut spellings: Vec<Str> = vec![id.into()];
        for d in definitions.iter().filter_map(|d| d.id.as_ref()) {
            if !spellings.contains(d) {
                spellings.push(d.clone());
            }
        }
        let (doc, book) = (&v.sheets.doc, &v.sheets.book);
        let place = |k: &Key| Some((book.tab(k.sheet()), book.rows(doc, k.sheet()).pos(k.row())?, book.cols(doc, k.sheet()).pos(k.col())?));
        let mut reading: Vec<_> = v.sheets.readers_of_id(id).into_iter().filter(|k| book.has(k.sheet())).filter_map(|k| Some((place(&k)?, k))).collect();
        reading.sort_by_key(|x| x.0);
        let formulas: Vec<(Key, Json)> = reading
            .into_iter()
            .filter_map(|(_, k)| match book.sheet(doc, k.sheet()).content(k.row(), k.col())? {
                Content::Formula(f) => Json::parse(&f).ok().map(|f| (k, f)),
                _ => None,
            })
            .collect();
        for s in &spellings {
            for (k, _) in formulas.iter().filter(|x| says(x.1.get("f").unwrap_or(&x.1), s)) {
                let e = v.entity((k.sheet(), k.row())).filter(|e| book.sheet(doc, e.sheet).kind == Kind::Data);
                let at = At { sheet: k.sheet(), row: k.row(), col: Some(book.line_id(doc, k.sheet(), AxisKind::Col, k.col()).into()) };
                add(Use { at, formula: true, owner: e.as_ref().and_then(owner), field: None, active: e.as_ref().is_none_or(|e| e.active) });
            }
        }
        (definitions, out)
    }
}

impl Project {
    /// `View::uses`, as JSON.
    pub fn references(&mut self, id: &str, ty: Option<&str>) -> Json {
        let (eng, held) = self.held();
        let v = View::new(eng);
        let (definitions, references) = v.uses(held, id, ty);
        let references: Vec<Json> = references
            .iter()
            .map(|u| {
                let owner = u.owner.as_ref().map(|(ty, id)| obj! {"type": ty, "id": id.as_ref()});
                obj! {"at": v.at_json(&u.at), "kind": if u.formula { "formula" } else { "field" }, "owner": owner, "field": u.field.as_deref(), "active": u.active}
            })
            .collect();
        obj! {"definitions": definitions.iter().map(|e| v.entity_json(e)).collect::<Vec<_>>(), "references": references}
    }
}
