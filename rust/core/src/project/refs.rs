//! Find references and go to definition for entity IDs (DESIGN §9.2; core's project/refs.ts): a
//! ref naming the ID in any entity's or singleton's field, or a formula with the ID as text. IDs
//! match ignoring case. Commented-out rows count, marked inactive.

use super::read::{Entity, Row};
use super::values::FieldValue;
use super::{At, Project, View};
use crate::doc::{AxisKind, Content};
use crate::formula::engine::{Key, Place};
use crate::formula::js;
use crate::formula::value::Scalar;
use crate::json::{Json, Str};
use crate::obj;
use crate::resolve::{FieldType, Resolved};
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
            let name = match ty {
                Some(FieldType::Struct(n)) => Some(n),
                Some(FieldType::Union(n)) => match schema.unions.get(n).and_then(|u| v.get(&u.discriminator)) {
                    Some(FieldValue::Text(t)) => Some(t),
                    _ => None,
                },
                _ => None,
            };
            let fields = name.and_then(|n| schema.structs.get(n));
            for (k, x) in o {
                ref_paths(schema, x, fields.and_then(|l| l.iter().find(|f| f.name == *k)).map(|f| &f.ty), &format!("{label}.{k}"), lower, of, out);
            }
        }
        _ => {}
    }
}

/// Whether a formula, as JSON, has this text in quotes.
fn says(e: &Json, s: &str) -> bool {
    let at = |k: &str| e.get(k).is_some_and(|x| says(x, s));
    match e.text("k").map_or("", |k| k) {
        "str" => e.text("v").is_some_and(|v| **v == *s),
        "call" => e.get("args").and_then(Json::arr).is_some_and(|a| a.iter().any(|x| says(x, s))),
        "bin" => at("l") || at("r"),
        "neg" | "pct" | "field" => at("e"),
        _ => false,
    }
}

impl View<'_> {
    /// What's in a cell, as it's typed.
    fn input(&self, p: Place, col: &Str) -> String {
        let Some(c) = self.reader(p.0).and_then(|r| r.s.cols.ids.find(col)) else { return String::new() };
        let k = Key::new(p.0, p.1, c);
        self.eng.formula_text(k).unwrap_or_else(|| match self.eng.value(k) {
            Scalar::Text(t) => t.to_string(),
            Scalar::Num(n) => js::show(n),
            Scalar::Bool(b) => b.to_string(),
            _ => String::new(),
        })
    }
}

impl Project {
    /// Where an ID is defined and used, in the document's order; with a type, of its entity.
    pub fn references(&mut self, id: &str, ty: Option<&str>) -> Json {
        let (eng, held) = self.held();
        let v = View::new(eng);
        let lower = id.to_lowercase();
        let (defining, using, sheets) = held.candidates(&v, id);
        let definitions: Vec<Entity> = defining.iter().filter_map(|p| v.entity(*p)).filter(|e| ty.is_none_or(|t| *e.ty.name == *t)).collect();
        let mut seen: HashSet<(Place, Option<Str>)> = HashSet::new();
        let mut out: Vec<Json> = Vec::new();
        let mut add = |at: At, kind: &str, owner: Json, field: Json, active: bool| {
            if seen.insert(((at.sheet, at.row), at.col.clone())) {
                out.push(obj! {"at": v.at_json(&at), "kind": kind, "owner": owner, "field": field, "active": active});
            }
        };
        let owner = |e: &Entity| obj! {"type": &e.ty.name, "id": e.id.as_ref().map_or(Json::Null, Json::from)};
        let mut paths = Vec::new();
        for e in using.iter().filter_map(|p| v.entity(*p)) {
            for (i, f) in e.ty.fields.iter().enumerate() {
                paths.clear();
                if let Some(x) = &e.fields[i].value {
                    ref_paths(v.schema, x, Some(&f.ty), &f.name, &lower, ty, &mut paths);
                }
                let Some(path) = paths.first() else { continue };
                // Of its cells (a split field has several), the one naming the ID.
                let cols = &e.shape.cols[i];
                let hit = cols.iter().find(|c| cols.len() > 1 && v.input((e.sheet, e.row), &c.col.id).to_lowercase().contains(&lower)).unwrap_or(&cols[0]);
                add(e.cell(&hit.col.id), "field", owner(&e), path.as_str().into(), e.active);
            }
        }
        for n in sheets {
            let r = v.reader(n).expect("a sheet");
            for s in r.singletons().0 {
                paths.clear();
                if let Some(x) = &s.entry.value {
                    ref_paths(v.schema, x, Some(&s.field.ty), &s.path.join("."), &lower, ty, &mut paths);
                }
                let Some(path) = paths.first() else { continue };
                let at = At { sheet: n, row: s.row, col: r.b.as_ref().map(|b| b.id.clone()) };
                add(at, "field", obj! {"type": &s.ty, "id": Json::Null}, path.as_str().into(), s.active);
            }
        }
        // Formulas: by the exact text, and by any other spelling a ref would match.
        let mut spellings: Vec<Str> = vec![id.into()];
        for d in definitions.iter().filter_map(|d| d.id.as_ref()) {
            if !spellings.contains(d) {
                spellings.push(d.clone());
            }
        }
        let doc = &eng.doc;
        let place = |k: &Key| Some((v.order((k.sheet(), k.row())), eng.book.rows(doc, k.sheet()).pos(k.row())?, eng.book.cols(doc, k.sheet()).pos(k.col())?));
        let mut reading: Vec<_> = eng.readers_of_id(id).into_iter().filter_map(|k| Some((doc.sheets.get_index_of(eng.book.id(k.sheet()))?, place(&k)?, k))).collect();
        reading.sort_by_key(|x| (x.0, x.1.1, x.1.2));
        let formulas: Vec<(Key, Json)> = reading
            .into_iter()
            .filter_map(|(.., k)| match eng.book.sheet(doc, k.sheet()).content(k.row(), k.col())? {
                Content::Formula(f) => Json::parse(&f).ok().map(|f| (k, f)),
                _ => None,
            })
            .collect();
        for s in &spellings {
            for (k, _) in formulas.iter().filter(|x| says(x.1.get("f").unwrap_or(&x.1), s)) {
                let p = (k.sheet(), k.row());
                let e = v.reader(p.0).filter(|r| r.s.kind == crate::doc::Kind::Data).and_then(|r| if let Row::Entity(e, _) = r.read(p.1) { Some(e) } else { None });
                let col: Str = eng.book.line_id(doc, k.sheet(), AxisKind::Col, k.col()).into();
                add(At { sheet: p.0, row: p.1, col: Some(col) }, "formula", e.as_ref().map_or(Json::Null, owner), Json::Null, e.as_ref().is_none_or(|e| e.active));
            }
        }
        obj! {"definitions": definitions.iter().map(|e| v.entity_json(e)).collect::<Vec<_>>(), "references": out}
    }
}
