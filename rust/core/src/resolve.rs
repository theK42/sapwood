//! What a schema's names stand for (core's schema/resolve.ts), as far as renames need it: each
//! type's fields, its traits' first; structs and unions; what column A says a row is; and which
//! column of a sheet holds which field. Reporting what's wrong with a schema comes with
//! validation; until then, a schema with mistakes in it is read here as core reads it.

use crate::doc::{Layout, LayoutColumn, Sheet};
use crate::json::{Json, Str};
use crate::schema::Schema;
use crate::text::{is_name, js_trim, name_len};
use indexmap::IndexMap;
use std::collections::{HashMap, HashSet};

#[derive(Clone, Debug, PartialEq)]
pub enum FieldType {
    Enum(Str),
    /// Type or trait names; None for any.
    Ref(Option<Vec<Str>>),
    List(Box<FieldType>),
    Struct(Str),
    Union(Str),
    /// `string`, `int`, `json` and the rest, which name nothing.
    Simple(Str),
}

impl FieldType {
    fn from_json(t: Option<&Json>) -> FieldType {
        let Some(t) = t else { return FieldType::Simple("".into()) };
        let name = || t.text("name").cloned().unwrap_or_else(|| "".into());
        match t.text("kind").map_or("", |k| &**k) {
            "enum" => FieldType::Enum(name()),
            "struct" => FieldType::Struct(name()),
            "union" => FieldType::Union(name()),
            "ref" => FieldType::Ref(t.get("targets").and_then(Json::arr).map(|a| a.iter().filter_map(|x| x.str().cloned()).collect())),
            "list" => FieldType::List(Box::new(FieldType::from_json(t.get("of")))),
            k => FieldType::Simple(k.into()),
        }
    }
}

#[derive(Clone, Debug)]
pub struct Field {
    pub id: Str,
    pub name: Str,
    pub ty: FieldType,
}

#[derive(Debug)]
pub struct Type {
    pub singleton: bool,
    pub fields: Vec<Field>,
    /// Every trait it includes, directly or through others.
    pub traits: HashSet<Str>,
}
impl Type {
    pub fn named(&self, name: &str) -> Option<&Field> {
        self.fields.iter().find(|f| *f.name == *name)
    }
    pub fn field(&self, id: &str) -> Option<&Field> {
        self.fields.iter().find(|f| *f.id == *id)
    }
}

#[derive(Debug)]
pub struct Union {
    pub discriminator: Str,
    pub variants: Vec<Str>,
}

#[derive(Default, Debug)]
pub struct Resolved {
    pub types: IndexMap<Str, Type>,
    pub structs: HashMap<Str, Vec<Field>>,
    pub unions: HashMap<Str, Union>,
}

fn name_of(d: &Json) -> Str {
    d.text("name").cloned().unwrap_or_else(|| "".into())
}
fn names(d: &Json, k: &str) -> Vec<Str> {
    d.get(k).and_then(Json::arr).into_iter().flatten().filter_map(|x| x.str().cloned()).collect()
}
fn fields(d: &Json) -> Vec<Field> {
    let field = |f: &Json| Field { id: f.text("id").cloned().unwrap_or_else(|| "".into()), name: name_of(f), ty: FieldType::from_json(f.get("type")) };
    d.get("fields").and_then(Json::arr).into_iter().flatten().map(field).collect()
}

impl Resolved {
    pub fn new(s: &Schema) -> Resolved {
        let mut out = Resolved::default();
        // One namespace: the first definition with a name has it.
        let mut kinds: HashMap<Str, &str> = HashMap::new();
        let mut traits: HashMap<Str, (Vec<Str>, Vec<Field>)> = HashMap::new();
        for section in ["enums", "traits", "structs", "unions", "types"] {
            for d in s.section(section) {
                let name = name_of(d);
                if kinds.contains_key(&name) {
                    continue;
                }
                kinds.insert(name.clone(), section);
                match section {
                    "traits" => drop(traits.insert(name, (names(d, "traits"), fields(d)))),
                    "structs" => drop(out.structs.insert(name, fields(d))),
                    "unions" => drop(out.unions.insert(name, Union { discriminator: d.text("discriminator").cloned().unwrap_or_else(|| "".into()), variants: names(d, "variants") })),
                    _ => {}
                }
            }
        }
        // Traits that include each other in a circle give no fields.
        let mut circle: HashSet<Str> = HashSet::new();
        let mut done: HashMap<Str, bool> = HashMap::new();
        fn visit(name: &Str, traits: &HashMap<Str, (Vec<Str>, Vec<Field>)>, done: &mut HashMap<Str, bool>, stack: &mut Vec<Str>, circle: &mut HashSet<Str>) {
            let Some((includes, _)) = traits.get(name) else { return };
            match done.get(name) {
                Some(true) => return,
                Some(false) => {
                    let from = stack.iter().position(|x| x == name).unwrap_or(0);
                    return circle.extend(stack[from..].iter().cloned());
                }
                None => {}
            }
            done.insert(name.clone(), false);
            stack.push(name.clone());
            includes.iter().for_each(|i| visit(i, traits, done, stack, circle));
            stack.pop();
            done.insert(name.clone(), true);
        }
        for d in s.section("traits") {
            visit(&name_of(d), &traits, &mut done, &mut Vec::new(), &mut circle);
        }
        for d in s.section("types") {
            let name = name_of(d);
            if kinds.get(&name) != Some(&"types") {
                continue;
            }
            let mut t = Type { singleton: matches!(d.get("singleton"), Some(Json::Bool(true))), fields: Vec::new(), traits: HashSet::new() };
            fn add(t: &mut Type, f: &Field) {
                if t.named(&f.name).is_none() {
                    t.fields.push(f.clone());
                }
            }
            fn walk(name: &Str, t: &mut Type, traits: &HashMap<Str, (Vec<Str>, Vec<Field>)>, circle: &HashSet<Str>) {
                let Some((includes, own)) = traits.get(name) else { return };
                if circle.contains(name) || !t.traits.insert(name.clone()) {
                    return;
                }
                includes.iter().for_each(|i| walk(i, t, traits, circle));
                own.iter().for_each(|f| add(t, f));
            }
            names(d, "traits").iter().for_each(|n| walk(n, &mut t, &traits, &circle));
            fields(d).iter().for_each(|f| add(&mut t, f));
            out.types.insert(name, t);
        }
        out
    }

    /// Whether an entity of a type satisfies a ref's targets.
    pub fn ref_accepts(&self, targets: &Option<Vec<Str>>, ty: &str) -> bool {
        let Some(t) = self.types.get(ty).filter(|t| !t.singleton) else { return false };
        targets.as_ref().is_none_or(|ts| ts.iter().any(|n| **n == *ty || t.traits.contains(n)))
    }
}

// ------------------------------------------------------------ rows

/// What column A says a row is (§6.2; core's project/rows.ts).
#[derive(Clone, Debug, PartialEq)]
pub enum RowClass {
    Entity(Str),
    /// A singleton block's header.
    Header(Str),
    /// `.field` (None: of the block it's in) or `GameConfig.field`, and struct sub-fields after it.
    Field(Option<Str>, Vec<Str>),
    /// Scratch, a comment, or a mistake.
    Other,
}

/// `[A-Za-z_]\w*(\.[A-Za-z_]\w*)*`
fn path(s: &str) -> Option<Vec<Str>> {
    let parts: Vec<&str> = s.split('.').collect();
    parts.iter().all(|p| is_name(p)).then(|| parts.into_iter().map(Str::from).collect())
}

pub fn classify(schema: &Resolved, a: &str) -> RowClass {
    let text = js_trim(a);
    if let Some(name) = text.strip_prefix('-') {
        return match schema.types.get_key_value(name) {
            Some((n, t)) if !t.singleton => RowClass::Entity(n.clone()),
            _ => RowClass::Other,
        };
    }
    let body = text.strip_prefix('#').unwrap_or(text);
    if let Some(p) = body.strip_prefix('.') {
        return path(p).map_or(RowClass::Other, |p| RowClass::Field(None, p));
    }
    let Some(p) = path(body) else { return RowClass::Other };
    match schema.types.get(&p[0]) {
        Some(t) if p.len() == 1 => if t.singleton { RowClass::Header(p[0].clone()) } else { RowClass::Entity(p[0].clone()) },
        Some(t) if t.singleton => RowClass::Field(Some(p[0].clone()), p[1..].to_vec()),
        _ => RowClass::Other,
    }
}

// ------------------------------------------------------------ layouts

/// The layout in force for a type on a sheet, translations and overrides aside (core's
/// project/layout.ts): its custom one, or else each field in order from column C.
pub fn sheet_layout(schema: &Resolved, s: &Sheet, ty: &str) -> Layout {
    let Some(t) = schema.types.get(ty) else { return Vec::new() };
    if let Some(custom) = s.layouts.get(ty) {
        return custom.iter().filter(|c| !c.is_overlay() && !s.cols.dead_id(&c.col) && t.field(&c.field).is_some()).cloned().collect();
    }
    let mut out: Layout = Vec::new();
    for (f, col) in t.fields.iter().zip(s.cols.iter_live().skip(2)) {
        if let Some(c) = named_column(schema, t, &f.name, s.cols.id(col).into())
            && !out.iter().any(|o| o.field == c.field && o.path == c.path && o.index == c.index)
        {
            out.push(c);
        }
    }
    out
}

/// A column as its name is written: `cooldown`, `price.amount`, `projectiles[0]`. (A default
/// layout's names are fields' own, so only a badly named field has the last two forms, or the
/// `field@condition` of an override, which is no column of the field's here.)
fn named_column(schema: &Resolved, t: &Type, spec: &str, col: Str) -> Option<LayoutColumn> {
    let spec = js_trim(spec);
    let (names, index) = match spec.strip_suffix(']').and_then(|s| s.split_once('[')) {
        Some((a, i)) if !i.is_empty() && i.bytes().all(|c| c.is_ascii_digit()) => (a, Some(i.parse::<f64>().ok()? as u32)),
        _ => (spec, None),
    };
    let n = name_len(names);
    let top = t.named(&names[..n]).filter(|_| n > 0)?;
    let mut def = top;
    let mut ids = Vec::new();
    if n < names.len() {
        for sub in path(names[n..].strip_prefix('.')?)? {
            let FieldType::Struct(s) = &def.ty else { return None };
            def = schema.structs.get(s)?.iter().find(|f| f.name == sub)?;
            ids.push(def.id.clone());
        }
    }
    if index.is_some() && (!matches!(def.ty, FieldType::List(_)) || !ids.is_empty()) {
        return None;
    }
    Some(LayoutColumn { col, field: top.id.clone(), path: ids, index, locale: None, condition: None })
}
