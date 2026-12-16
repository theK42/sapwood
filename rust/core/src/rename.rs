//! Renames that rewrite cells (DESIGN §8.2; core's ops/rename.ts): each comes down to plain ops
//! on the document as it is. Places are found through the schema, not by matching text, and
//! JSON in a cell is rewritten string by string, the rest of its text left as it was written.

use crate::apply::op_fail;
use crate::doc::{Content, Doc, Kind, Res, Sheet};
use crate::grid::Slot;
use crate::json::{Json, Str, number, quoted, write_num};
use crate::op::Op;
use crate::resolve::{Field, FieldType, Resolved, RowClass, classify, sheet_layout};
use crate::schema::{is_section, map_type_names};
use crate::text::{is_name, js_space, js_trim, name_len};
use std::collections::HashMap;

// ------------------------------------------------------------ walking typed cells

/// What the schema says a text cell holds.
enum At<'a> {
    /// Column A. `block`: the singleton whose block the row is in.
    A { class: &'a RowClass, block: Option<&'a Str> },
    /// Column B of an entity row.
    Id { ty: &'a Str },
    /// A field's value, or one element or sub-field of it.
    Value { ty: &'a FieldType },
}

#[derive(Clone, Copy)]
struct Reads {
    a: bool,
    id: bool,
    value: bool,
}

/// Writes for every text cell `f` changes, commented-out rows among them. `reads` says which it can change.
fn rewrite_cells(doc: &Doc, reads: Reads, f: &dyn Fn(&At, &str) -> Option<String>) -> Vec<Op> {
    let schema = doc.schema.resolved();
    let mut out = Vec::new();
    for s in doc.sheets.values() {
        if s.kind != Kind::Data {
            continue;
        }
        let mut live = s.cols.iter_live();
        let (Some(col_a), Some(col_b)) = (live.next(), live.next()) else { continue };
        let text = |row: u32, col: u32| match s.cells.get(row, col) {
            Some(Slot::Text(t)) => Some(t),
            _ => None,
        };
        let mut visit = |row: u32, col: u32, at: At, t: &str| {
            if let Some(next) = f(&at, t).filter(|n| n != t) {
                out.push(Op::SetCell { sheet: s.id.clone(), row: s.rows.id(row).into(), col: s.cols.id(col).into(), content: Some(Content::Text(next.into())), hidden: false });
            }
        };
        // Each different text in column A is classified once, and each type's layout worked out once.
        let mut classes: HashMap<String, RowClass> = HashMap::new();
        let mut layouts: HashMap<Str, Vec<(u32, FieldType)>> = HashMap::new();
        let mut block: Option<Str> = None;
        let mut a = String::new();
        for row in s.rows.iter_live() {
            a.clear();
            match s.cells.get(row, col_a) {
                Some(Slot::Text(t)) => a.push_str(t),
                Some(Slot::Num(n)) => write_num(n, &mut a),
                Some(Slot::Bool(b)) => a.push_str(if b { "true" } else { "false" }),
                _ => {}
            }
            if !classes.contains_key(&a) {
                classes.insert(a.clone(), classify(schema, &a));
            }
            let class = &classes[&a];
            match class {
                RowClass::Header(t) => block = Some(t.clone()),
                RowClass::Entity(_) => block = None,
                _ => {}
            }
            if reads.a
                && let Some(t) = text(row, col_a)
            {
                visit(row, col_a, At::A { class, block: block.as_ref() }, t);
            }
            match class {
                RowClass::Entity(ty) => {
                    if reads.id
                        && let Some(t) = text(row, col_b)
                    {
                        visit(row, col_b, At::Id { ty }, t);
                    }
                    if reads.value {
                        if !layouts.contains_key(ty) {
                            layouts.insert(ty.clone(), typed_layout(schema, s, ty));
                        }
                        for (col, ty) in &layouts[ty] {
                            if let Some(t) = text(row, *col) {
                                visit(row, *col, At::Value { ty }, t);
                            }
                        }
                    }
                }
                RowClass::Field(ty, path) if reads.value => {
                    let def = ty.as_ref().or(block.as_ref()).and_then(|t| singleton_path(schema, t, path)?.pop());
                    if let (Some(def), Some(t)) = (def, text(row, col_b)) {
                        visit(row, col_b, At::Value { ty: &def.ty }, t);
                    }
                }
                _ => {}
            }
        }
    }
    out
}

/// Each of a type's columns on a sheet, with the type it holds: the field's, a struct sub-field's, or one list element's.
fn typed_layout(schema: &Resolved, s: &Sheet, ty: &str) -> Vec<(u32, FieldType)> {
    let held = |c: &crate::doc::LayoutColumn| {
        let mut def = schema.types.get(ty)?.field(&c.field)?;
        for id in &c.path {
            let FieldType::Struct(n) = &def.ty else { return None };
            def = schema.structs.get(n)?.iter().find(|f| f.id == *id)?;
        }
        match (&def.ty, c.index) {
            (t, None) => Some(t.clone()),
            (FieldType::List(of), Some(_)) => Some((**of).clone()),
            _ => None,
        }
    };
    sheet_layout(schema, s, ty).iter().filter_map(|c| Some((s.cols.find(&c.col)?, held(c)?))).collect()
}

/// The field a singleton field row's path names, and each step's on the way.
fn singleton_path<'a>(schema: &'a Resolved, ty: &str, path: &[Str]) -> Option<Vec<&'a Field>> {
    let mut out = vec![schema.types.get(ty)?.named(&path[0])?];
    for name in &path[1..] {
        let FieldType::Struct(s) = &out.last()?.ty else { return None };
        out.push(schema.structs.get(s)?.iter().find(|f| f.name == *name)?);
    }
    Some(out)
}

// ------------------------------------------------------------ rewriting JSON in place

/// Where a string in a JSON cell sits, as the schema sees it.
enum Hit<'a> {
    Value(&'a FieldType),
    /// The tag naming this union's variant.
    Tag(&'a Str),
    /// A key of this struct.
    Key(Str),
}

/// A cell's text with strings rewritten by `f` (None: left). A single scalar is one value; lists,
/// structs and unions are JSON. Text without `needle` is left alone.
fn rewrite_text(schema: &Resolved, ty: &FieldType, text: &str, needle: &str, f: &dyn Fn(&str, Hit) -> Option<Str>) -> Option<String> {
    if !matches!(ty, FieldType::List(_) | FieldType::Struct(_) | FieldType::Union(_)) {
        return f(text, Hit::Value(ty)).map(|s| s.to_string());
    }
    let q = quoted(needle);
    if !text.contains(&q[1..q.len() - 1]) {
        return None;
    }
    let (value, spans) = Spans::of(text)?; // not JSON: a mistake, reported elsewhere
    let mut out = String::new();
    let mut from = 0;
    for sp in &spans {
        let to = hit_at(schema, ty, &value, sp).and_then(|h| f(&sp.value, h));
        if let Some(to) = to.filter(|t| **t != *sp.value) {
            out.push_str(&text[from..sp.start]);
            out.push_str(&quoted(&to));
            from = sp.end;
        }
    }
    out.push_str(&text[from..]);
    Some(out)
}

/// The struct a value is, given its JSON (a union's tag picks the variant).
fn struct_of(schema: &Resolved, t: &FieldType, v: Option<&Json>) -> Option<Str> {
    match t {
        FieldType::Struct(n) => Some(n.clone()),
        FieldType::Union(n) => {
            let u = schema.unions.get(n)?;
            v?.text(&u.discriminator).filter(|t| u.variants.contains(t)).cloned()
        }
        _ => None,
    }
}

fn hit_at<'a>(schema: &'a Resolved, ty: &'a FieldType, value: &Json, sp: &Span) -> Option<Hit<'a>> {
    let mut t = ty;
    let mut v = Some(value);
    for (i, step) in sp.path.iter().enumerate() {
        match (t, step) {
            (FieldType::List(of), Step::Item(n)) => {
                t = of;
                v = v.and_then(Json::arr).and_then(|a| a.get(*n));
            }
            (FieldType::Struct(_) | FieldType::Union(_), Step::Key(k)) => {
                if let FieldType::Union(n) = t {
                    let u = schema.unions.get(n)?;
                    if *k == u.discriminator {
                        return (!sp.key && i == sp.path.len() - 1).then_some(Hit::Tag(n));
                    }
                }
                t = &schema.structs.get(&struct_of(schema, t, v)?)?.iter().find(|f| f.name == *k)?.ty;
                v = v.and_then(|v| v.get(k));
            }
            _ => return None,
        }
    }
    if !sp.key {
        return Some(Hit::Value(t));
    }
    if let FieldType::Union(n) = t
        && schema.unions.get(n).is_some_and(|u| u.discriminator == sp.value)
    {
        return None;
    }
    struct_of(schema, t, v).map(Hit::Key)
}

#[derive(Clone)]
enum Step {
    Key(Str),
    Item(usize),
}
/// A string in JSON text. For a value, `path` is where it is; for a key, the object it's in.
struct Span {
    path: Vec<Step>,
    key: bool,
    start: usize,
    end: usize,
    value: Str,
}

/// Reads JSON as JSON.parse does, noting where each string is.
struct Spans<'a> {
    text: &'a str,
    at: usize,
    path: Vec<Step>,
    out: Vec<Span>,
}
impl<'a> Spans<'a> {
    fn of(text: &str) -> Option<(Json, Vec<Span>)> {
        let mut p = Spans { text, at: 0, path: Vec::new(), out: Vec::new() };
        let v = p.value()?;
        p.ws();
        (p.at == text.len()).then_some((v, p.out))
    }
    fn byte(&self) -> u8 {
        self.text.as_bytes().get(self.at).copied().unwrap_or(0)
    }
    fn ws(&mut self) {
        while matches!(self.byte(), b' ' | b'\t' | b'\n' | b'\r') {
            self.at += 1;
        }
    }
    fn eat(&mut self, c: u8) -> bool {
        self.ws();
        let hit = self.byte() == c;
        self.at += hit as usize;
        hit
    }
    fn string(&mut self, key: bool) -> Option<Str> {
        let start = self.at;
        let mut p = crate::json::Parser::new(self.text);
        p.at = start;
        let value: Str = match p.string() {
            Ok(s) => s.into(),
            // Half of a surrogate pair, which JavaScript's text can hold: no name has one, so it's
            // enough to pass over it, as text that's the same as nothing.
            Err(e) if e.starts_with("Half") => {
                p.at = start;
                p.raw().ok()?;
                "\u{fffd}".into()
            }
            Err(_) => return None,
        };
        self.at = p.at;
        self.out.push(Span { path: self.path.clone(), key, start, end: self.at, value: value.clone() });
        Some(value)
    }
    fn value(&mut self) -> Option<Json> {
        self.ws();
        match self.byte() {
            b'"' => self.string(false).map(Json::Str),
            b'[' => {
                self.at += 1;
                let mut arr: Vec<Json> = Vec::new();
                if self.eat(b']') {
                    return Some(arr.into());
                }
                loop {
                    self.path.push(Step::Item(arr.len()));
                    arr.push(self.value()?);
                    self.path.pop();
                    if self.eat(b']') {
                        return Some(arr.into());
                    }
                    self.eat(b',').then_some(())?;
                }
            }
            b'{' => {
                self.at += 1;
                let mut obj = crate::json::Map::new();
                if self.eat(b'}') {
                    return Some(obj.into());
                }
                loop {
                    self.ws();
                    (self.byte() == b'"').then_some(())?;
                    let k = self.string(true)?;
                    self.eat(b':').then_some(())?;
                    self.path.push(Step::Key(k.clone()));
                    obj.set(k, self.value()?);
                    self.path.pop();
                    if self.eat(b'}') {
                        return Some(obj.into());
                    }
                    self.eat(b',').then_some(())?;
                }
            }
            _ => {
                let rest = &self.text[self.at..];
                for (w, v) in [("true", Json::Bool(true)), ("false", Json::Bool(false)), ("null", Json::Null)] {
                    if rest.starts_with(w) {
                        self.at += w.len();
                        return Some(v);
                    }
                }
                let n = rest.bytes().take_while(|c| matches!(c, b'0'..=b'9' | b'-' | b'+' | b'.' | b'e' | b'E')).count();
                let v = number(&rest[..n])?;
                self.at += n;
                Some(Json::Num(v))
            }
        }
    }
}

// ------------------------------------------------------------ the renames

/// An entity's ID: column B, and every literal reference to it. `ty`: the entity's type, when
/// others may share its ID (§5.2). Its override rows (`s3@clientVersion>=1.4`, §15.3) go with it.
pub fn id(doc: &Doc, from: &Str, to: &Str, ty: Option<&Str>) -> Res<Vec<Op>> {
    if from == to {
        return op_fail("renameId: the new ID is the same as the old one");
    }
    let schema = doc.schema.resolved();
    Ok(rewrite_cells(doc, Reads { a: false, id: true, value: true }, &|at, text| match at {
        At::Id { ty: t } => {
            let rest = text.strip_prefix(&**from).filter(|r| r.is_empty() || r.starts_with('@'))?;
            ty.is_none_or(|ty| ty == *t).then(|| format!("{to}{rest}"))
        }
        At::Value { ty: t } => rewrite_text(schema, t, text, from, &|s, hit| match hit {
            Hit::Value(FieldType::Ref(targets)) if *s == **from && ty.is_none_or(|ty| schema.ref_accepts(targets, ty)) => Some(to.clone()),
            _ => None,
        }),
        At::A { .. } => None,
    }))
}

fn set(id: &Str, key: &str, value: impl Into<Json>) -> Op {
    Op::SetSchema { id: id.clone(), key: key.into(), value: Some(value.into()) }
}

/// One name in column A's text (`Weapon`, `#Weapon`, `GameConfig.lives`) replaced, the rest kept.
fn replace_type_name(text: &str, from: &str, to: &str) -> Option<String> {
    let body = text.trim_start_matches(js_space);
    let body = body.strip_prefix('#').unwrap_or(body);
    let n = name_len(body);
    (n > 0 && body[..n] == *from).then(|| format!("{}{to}{}", &text[..text.len() - body.len()], &body[n..]))
}

/// A type, trait, struct, union or enum: its name, and everywhere that names it.
pub fn definition(doc: &Doc, id: &Str, name: &Str) -> Res<Vec<Op>> {
    let Some(node) = doc.schema.node(id).filter(|n| is_section(&n.parent) && *n.parent != *"rules") else { return op_fail(format!("renameType: no type {id}")) };
    let Some(from) = node.def.text("name").cloned() else { return op_fail(format!("renameType: no type {id}")) }; // the settings
    if from == *name {
        return op_fail("renameType: the new name is the same as the old one");
    }
    if !is_name(name) {
        return op_fail(format!("renameType: \"{name}\" isn't a valid name: use letters, digits and _, not starting with a digit"));
    }
    if doc.schema.defines(name) {
        return op_fail(format!("renameType: the name \"{name}\" is already used"));
    }
    let mut ops = vec![set(id, "name", name)];
    let rename = |n: &str| if *n == *from { name.clone() } else { n.into() };
    for (nid, n) in doc.schema.nodes() {
        let list = |k: &str| n.def.get(k).and_then(Json::arr).filter(|a: &&Vec<Json>| a.iter().any(|x| x.str() == Some(&from)));
        let renamed = |a: &Vec<Json>| a.iter().map(|x| x.str().map_or_else(|| x.clone(), |s| rename(s).into())).collect::<Vec<Json>>();
        match &*n.parent {
            p if !is_section(p) => {
                if let Some(t) = n.def.get("type") {
                    let next = map_type_names(t, &rename);
                    if !next.same(t) {
                        ops.push(set(nid, "type", next));
                    }
                }
            }
            "types" | "traits" => ops.extend(list("traits").map(|a| set(nid, "traits", renamed(a)))),
            "unions" => ops.extend(list("variants").map(|a| set(nid, "variants", renamed(a)))),
            "rules" if n.def.text("type") == Some(&from) => ops.push(set(nid, "type", name)),
            _ => {}
        }
    }
    let schema = doc.schema.resolved();
    if *node.parent == *"types" {
        // Column A: entity rows, singletons' headers, and their field rows that name them.
        ops.extend(rewrite_cells(doc, Reads { a: true, id: false, value: false }, &|at, text| match at {
            At::A { class: RowClass::Entity(t) | RowClass::Header(t) | RowClass::Field(Some(t), _), .. } if **t == *from => replace_type_name(text, &from, name),
            _ => None,
        }));
        // Layouts are kept by type name.
        for s in doc.sheets.values() {
            if let Some(l) = s.layouts.get(&from) {
                ops.push(Op::SetLayout { sheet: s.id.clone(), ty: from.clone(), layout: None });
                ops.push(Op::SetLayout { sheet: s.id.clone(), ty: name.clone(), layout: Some(l.clone()) });
            }
        }
    }
    if *node.parent == *"structs" && schema.unions.values().any(|u| u.variants.contains(&from)) {
        // A union variant's name is its tag in JSON cells.
        ops.extend(rewrite_cells(doc, Reads { a: false, id: false, value: true }, &|at, text| {
            let At::Value { ty } = at else { return None };
            rewrite_text(schema, ty, text, &from, &|s, hit| match hit {
                Hit::Tag(u) if *s == *from && schema.unions[u].variants.contains(&from) => Some(name.clone()),
                _ => None,
            })
        }));
    }
    Ok(ops)
}

/// A field of a type, trait or struct: its name, singletons' field rows, and a struct field's key in JSON cells.
pub fn field(doc: &Doc, id: &Str, name: &Str) -> Res<Vec<Op>> {
    let Some(node) = doc.schema.node(id).filter(|n| !is_section(&n.parent)) else { return op_fail(format!("renameField: no field {id}")) };
    let owner = doc.schema.node(&node.parent).expect("a field's owner");
    let from: Str = node.def.text("name").cloned().unwrap_or_else(|| "undefined".into());
    if from == *name {
        return op_fail("renameField: the new name is the same as the old one");
    }
    if !is_name(name) {
        return op_fail(format!("renameField: \"{name}\" isn't a valid field name"));
    }
    if doc.schema.siblings(&node.parent).iter().any(|f| f.text("name") == Some(name)) {
        return op_fail(format!("renameField: {} already has a field \"{name}\"", owner.def.text("name").map_or("undefined", |n| n)));
    }
    let schema = doc.schema.resolved();
    let in_struct = *owner.parent == *"structs";
    let mut ops = vec![set(id, "name", name)];
    ops.extend(rewrite_cells(doc, Reads { a: true, id: false, value: in_struct }, &|at, text| match at {
        At::A { class: RowClass::Field(ty, path), block } => {
            // `.lives`, `GameConfig.lives`, `.cost.amount`.
            let i = singleton_path(schema, ty.as_ref().or(*block)?, path)?.iter().position(|f| f.id == *id)?;
            let mut steps = path.clone();
            steps[i] = name.clone();
            let end = text.trim_end_matches(js_space);
            let dot = end.find('.')?;
            Some(format!("{}.{}{}", &text[..dot], steps.join("."), &text[end.len()..]))
        }
        At::Value { ty } if in_struct => rewrite_text(schema, ty, text, &from, &|s, hit| match hit {
            Hit::Key(st) if *s == *from && schema.structs.get(&st).and_then(|fs| fs.iter().find(|f| *f.name == *s)).is_some_and(|f| f.id == *id) => Some(name.clone()),
            _ => None,
        }),
        _ => None,
    }));
    Ok(ops)
}

/// An enum's member: its name, fields' defaults, and every cell holding it.
pub fn enum_member(doc: &Doc, id: &Str, from: &Str, to: &Str) -> Res<Vec<Op>> {
    let Some(node) = doc.schema.node(id).filter(|n| *n.parent == *"enums") else { return op_fail(format!("renameEnumMember: no enum {id}")) };
    let members = node.def.get("members").and_then(Json::arr).cloned().unwrap_or_default();
    let enum_name: Str = node.def.text("name").cloned().unwrap_or_else(|| "undefined".into());
    let has = |n: &Str| members.iter().any(|m| m.text("name") == Some(n));
    if from == to {
        return op_fail("renameEnumMember: the new name is the same as the old one");
    }
    if !has(from) {
        return op_fail(format!("renameEnumMember: {enum_name} has no member \"{from}\""));
    }
    if has(to) {
        return op_fail(format!("renameEnumMember: {enum_name} already has a member \"{to}\""));
    }
    if to.is_empty() || *js_trim(to) != **to || to.contains(',') {
        return op_fail(format!("renameEnumMember: \"{to}\" isn't a valid member name: no commas or surrounding spaces"));
    }
    let mut ops = vec![set(id, "members", members.iter().map(|m| if m.text("name") == Some(from) { m.with("name", to.into()) } else { m.clone() }).collect::<Vec<_>>())];
    for (nid, n) in doc.schema.nodes() {
        let of_it = !is_section(&n.parent) && n.def.get("type").is_some_and(|t| t.text("kind").is_some_and(|k| **k == *"enum") && t.text("name") == Some(&enum_name));
        if of_it && n.def.text("default") == Some(from) {
            ops.push(set(nid, "default", to));
        }
    }
    let schema = doc.schema.resolved();
    ops.extend(rewrite_cells(doc, Reads { a: false, id: false, value: true }, &|at, text| {
        let At::Value { ty } = at else { return None };
        rewrite_text(schema, ty, text, from, &|s, hit| match hit {
            Hit::Value(FieldType::Enum(n)) if *n == enum_name && *s == **from => Some(to.clone()),
            _ => None,
        })
    }));
    Ok(ops)
}
