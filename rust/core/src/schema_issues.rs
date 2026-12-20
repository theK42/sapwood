//! What's wrong with a schema (core's schema/resolve.ts, which finds these as it resolves one):
//! each with the path of what it's about, in the order core gives them.

use crate::json::{Json, Str};
use crate::resolve::{FieldType, PRESETS, Pattern, Resolved, Type, entries, trait_circles};
use crate::schema::Schema;
use crate::text::{is_name, js_space, js_trim, name_char, name_len, name_start};
use indexmap::{IndexMap, IndexSet};
use std::collections::{HashMap, HashSet};

#[derive(Clone, Debug)]
pub struct SchemaIssue {
    pub path: String,
    pub message: String,
}

struct TypeText<'a> {
    s: &'a str,
    i: usize,
}
impl TypeText<'_> {
    fn word(&mut self) -> Result<Str, String> {
        let n = name_len(&self.s[self.i..]);
        if n == 0 {
            return Err(format!("expected a name at position {}", self.i + 1));
        }
        self.i += n;
        Ok(self.s[self.i - n..self.i].into())
    }
    fn at(&self, c: char) -> bool {
        self.s[self.i..].starts_with(c)
    }
    fn eat(&mut self, c: char) -> Result<(), String> {
        if !self.at(c) {
            return Err(format!("expected \"{c}\" at position {}", self.i + 1));
        }
        self.i += 1;
        Ok(())
    }
    fn read(&mut self) -> Result<FieldType, String> {
        let w = self.word()?;
        Ok(match &*w {
            "string" | "int" | "float" | "bool" | "datetime" | "duration" | "json" => FieldType::Simple(w),
            "list" => {
                self.eat('<')?;
                let of = self.read()?;
                self.eat('>')?;
                if matches!(of, FieldType::List(_)) {
                    return Err("lists of lists aren't supported".into());
                }
                FieldType::List(Box::new(of))
            }
            "ref" => {
                self.eat('<')?;
                let mut names = vec![self.word()?];
                while self.at('|') {
                    self.i += 1;
                    names.push(self.word()?);
                }
                self.eat('>')?;
                if !names.iter().any(|n| **n == *"any") {
                    return Ok(FieldType::Ref(Some(names)));
                }
                if names.len() > 1 {
                    return Err("\"any\" can't be combined with other targets".into());
                }
                FieldType::Ref(None)
            }
            "enum" | "struct" | "union" => {
                self.eat('<')?;
                let name = self.word()?;
                self.eat('>')?;
                match &*w {
                    "enum" => FieldType::Enum(name),
                    "struct" => FieldType::Struct(name),
                    _ => FieldType::Union(name),
                }
            }
            _ => return Err(format!("unknown type \"{w}\"")),
        })
    }
}

/// A type as a schema writes it, `list<ref<Projectile|Enemy>>`. Its names are checked elsewhere.
pub fn parse_type(text: &str) -> Result<FieldType, String> {
    let s: String = text.chars().filter(|c| !js_space(*c)).collect();
    let mut p = TypeText { s: &s, i: 0 };
    let t = p.read().and_then(|t| if p.i == s.len() { Ok(t) } else { Err(format!("unexpected \"{}\"", &s[p.i..])) });
    t.map_err(|m| format!("{m} in type \"{text}\""))
}

/// `String(value)`
fn string(v: &Json) -> String {
    match v {
        Json::Str(s) => s.to_string(),
        Json::Arr(a) => a.iter().map(|x| if matches!(x, Json::Null) { String::new() } else { string(x) }).collect::<Vec<_>>().join(","),
        Json::Obj(_) => "[object Object]".into(),
        v => v.to_string(),
    }
}
fn list<'a>(d: &'a Json, k: &str) -> &'a [Json] {
    d.get(k).and_then(Json::arr).map_or(&[], |v| v)
}
fn texts<'a>(d: &'a Json, k: &str) -> impl Iterator<Item = &'a Str> {
    list(d, k).iter().filter_map(Json::str)
}
fn yes(d: &Json, k: &str) -> bool {
    matches!(d.get(k), Some(Json::Bool(true)))
}
fn name_of(d: &Json) -> &str {
    d.text("name").map_or("", |n| n)
}
fn id_of(d: &Json) -> &str {
    d.text("id").map_or("", |n| n)
}
/// A dimension's value as it may be written in a column (`displayName@pt-BR`); an ordered one's may have points (`1.4`).
fn is_value(v: &str, ordered: bool) -> bool {
    v.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric) && v.bytes().all(|c| name_char(c) || c == b'-' || (ordered && c == b'.'))
}
fn is_day(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 10 && b.iter().enumerate().all(|(i, c)| if i == 4 || i == 7 { *c == b'-' } else { c.is_ascii_digit() })
}
/// A whole number, 0 or more.
fn is_count(v: &Json) -> bool {
    matches!(v, Json::Num(n) if *n >= 0.0 && n.fract() == 0.0)
}

/// What each section's names are, as messages call them.
const KINDS: [(&str, &str); 5] = [("enums", "enum"), ("traits", "trait"), ("structs", "struct"), ("unions", "union"), ("types", "type")];

#[derive(Default)]
struct Check {
    issues: Vec<SchemaIssue>,
    ids: HashMap<Str, String>,
    kinds: HashMap<Str, &'static str>,
    dims: HashSet<Str>,
}

pub fn schema_issues(schema: &Schema) -> Vec<SchemaIssue> {
    let mut c = Check::default();
    let r = schema.resolved();
    for (section, kind) in KINDS {
        schema.section(section).iter().for_each(|d| c.declare(kind, section, d));
    }
    c.dimensions(schema, r);
    schema.section("enums").iter().for_each(|e| c.members(e));
    for section in ["traits", "structs", "types"] {
        for d in schema.section(section) {
            c.fields(schema, r, list(d, "fields"), &format!("{section}.{}", name_of(d)));
        }
    }
    schema.section("unions").iter().for_each(|u| c.union(r, u));
    for section in ["traits", "types"] {
        schema.section(section).iter().for_each(|d| c.includes(&format!("{section}.{}", name_of(d)), d));
    }
    let mut traits: HashMap<&str, &Json> = HashMap::new();
    for t in schema.section("traits").iter().filter(|t| c.kinds.get(name_of(t)) == Some(&"trait")) {
        traits.entry(name_of(t)).or_insert(t);
    }
    c.circles(schema, &traits);
    if let Some(p) = schema.section("settings").first().and_then(|s| s.get("idPattern")) {
        c.pattern("settings.idPattern", &string(p));
    }
    let circle = trait_circles(schema);
    for t in schema.section("types") {
        c.type_def(t, &traits, &circle);
    }
    for t in schema.section("traits").iter().filter(|t| !circle.contains(name_of(t))) {
        c.flatten(&format!("trait {}", name_of(t)), &format!("traits.{}", name_of(t)), t, &traits, &circle);
    }
    for rule in schema.section("rules") {
        let p = format!("rules.{}", id_of(rule));
        c.claim(id_of(rule), &p);
        if let Some(t) = rule.text("type")
            && !matches!(c.kinds.get(t), Some(&"type" | &"trait"))
        {
            c.say(format!("{p}.type"), format!("Unknown type or trait \"{t}\""));
        }
    }
    schema.section("wizards").iter().for_each(|w| c.wizard(r, w));
    c.issues
}

impl Check {
    fn say(&mut self, path: impl Into<String>, message: impl Into<String>) {
        self.issues.push(SchemaIssue { path: path.into(), message: message.into() });
    }
    /// Every ID is used once.
    fn claim(&mut self, id: &str, path: &str) {
        if let Some(prev) = self.ids.get(id) {
            let m = format!("ID \"{id}\" is already used by {prev}");
            self.say(path, m);
        } else {
            self.ids.insert(id.into(), path.into());
        }
    }
    fn declare(&mut self, kind: &'static str, section: &str, d: &Json) {
        let name = name_of(d);
        let path = format!("{section}.{name}");
        self.claim(id_of(d), &path);
        if !is_name(name) {
            self.say(&*path, format!("\"{name}\" isn't a valid name: use letters, digits and _, not starting with a digit"));
        }
        if let Some(prev) = self.kinds.get(name) {
            let m = format!("The name \"{name}\" is already used by a {prev}");
            self.say(path, m);
        } else {
            self.kinds.insert(name.into(), kind);
        }
    }
    fn pattern(&mut self, path: impl Into<String>, p: &str) {
        if let Err(e) = Pattern::read(p) {
            self.say(path, format!("Not a valid regular expression: {e}"));
        }
    }

    fn dimensions(&mut self, schema: &Schema, r: &Resolved) {
        let mut held: HashMap<&Str, &str> = HashMap::new();
        for d in schema.section("dimensions") {
            let name = name_of(d);
            let p = format!("dimensions.{name}");
            self.claim(id_of(d), &p);
            if !is_name(name) {
                self.say(&*p, format!("\"{name}\" isn't a valid dimension name: use letters, digits and _, not starting with a digit"));
                continue;
            }
            self.dims.insert(name.into());
            let ordered = yes(d, "ordered");
            let mut values: IndexSet<&Str> = IndexSet::new();
            let at = format!("{p}.values");
            for v in texts(d, "values") {
                if !is_value(v, ordered) {
                    self.say(&*at, format!("\"{v}\" isn't a valid value: use letters, digits, {}- and _", if ordered { ". " } else { "" }));
                }
                if !values.insert(v) {
                    self.say(&*at, format!("\"{v}\" is listed twice"));
                }
            }
            if list(d, "values").is_empty() {
                self.say(&*at, "A dimension needs at least one value");
            }
            let base = d.text("base");
            self.states(d, name, &p, &values);
            if name != "locale" {
                if let [v] = list(d, "values") {
                    let v = string(v);
                    self.say(
                        &*at,
                        if ordered {
                            format!("{name} has one value, which every player has: add the next, or remove the dimension until there is one")
                        } else {
                            format!("{name} has one value, which every player has, so its overrides would hold everywhere: list the other side too, as in [{v}, not_{v}], or remove the dimension")
                        },
                    );
                }
                if d.get("base").is_some() {
                    self.say(format!("{p}.base"), format!("Only locale has a base: {name}'s base is its cells' values, which hold everywhere without an override"));
                }
                if d.get("fallback").is_some() {
                    self.say(format!("{p}.fallback"), format!("Only locale falls back: where {name} has no override, the base value holds"));
                }
                // An ordered one's bounds name it: clientVersion>=1.4.
                for v in values.into_iter().filter(|_| !ordered) {
                    if let Some(other) = held.get(v) {
                        self.say(&*at, format!("\"{v}\" is a value of {other} too: a condition names a value alone, so each may be in only one dimension"));
                    } else {
                        held.insert(v, name);
                    }
                }
                continue;
            }
            if ordered {
                self.say(format!("{p}.ordered"), "Locales aren't ordered");
            }
            match base {
                None => self.say(format!("{p}.base"), "Name the base locale: the one fields' cells are written in"),
                Some(b) if !values.contains(b) => self.say(format!("{p}.base"), format!("The base, \"{b}\", isn't one of the values")),
                _ => {}
            }
            self.fallbacks(d, &format!("{p}.fallback"), &values);
        }
        for v in r.locale.iter().flat_map(|l| &l.values) {
            if let Some(d) = r.dimension_of.get(v) {
                self.say(format!("dimensions.{}.values", r.dimensions[*d].name), format!("\"{v}\" is a locale too: in name@{v}, it has to be one or the other"));
            }
        }
    }
    /// Deprecated values are values; retired ones aren't any more (§15.8).
    fn states(&mut self, d: &Json, name: &str, p: &str, values: &IndexSet<&Str>) {
        let at = format!("{p}.deprecated");
        for (v, o) in entries(d.get("deprecated")) {
            if !values.contains(v) {
                let gone = texts(d, "retired").any(|x| x == v);
                self.say(&*at, format!("\"{v}\" isn't one of the values{}", if gone { ": it's retired" } else { "" }));
            } else if name == "locale" && Some(v) == d.text("base") {
                self.say(&*at, format!("{v} is the base locale: its text is the source, so it can't be deprecated"));
            }
            if let Some(day) = o.text("retireAfter").filter(|s| !is_day(s)) {
                self.say(&*at, format!("{v}'s retireAfter, \"{day}\", isn't a date such as \"2027-03-01\""));
            }
        }
        let at = format!("{p}.retired");
        let mut retired = HashSet::new();
        for v in texts(d, "retired") {
            if values.contains(v) {
                self.say(&*at, format!("\"{v}\" is retired, so it can't be one of the values too"));
            }
            if !retired.insert(v) {
                self.say(&*at, format!("\"{v}\" is listed twice"));
            }
        }
    }
    fn fallbacks(&mut self, d: &Json, at: &str, values: &IndexSet<&Str>) {
        let base = d.text("base");
        for (from, to) in entries(d.get("fallback")) {
            if !values.contains(from) {
                self.say(at, format!("\"{from}\" isn't one of the values"));
            } else if !to.str().is_some_and(|t| values.contains(t)) {
                self.say(at, format!("\"{from}\" falls back to \"{}\", which isn't one of the values", string(to)));
            } else if Some(from) == base {
                self.say(at, "The base locale has nothing to fall back to");
            }
        }
        let Some(base) = base.filter(|b| values.contains(b)) else { return };
        let falls = |v: &Str| d.get("fallback").and_then(|f| f.text(v)).filter(|n| values.contains(n) && *n != base);
        for v in values {
            let mut seen = vec![&***v];
            let mut next = falls(v);
            while let Some(n) = next {
                let circle = seen.contains(&&**n);
                seen.push(n);
                if circle {
                    self.say(at, format!("Fallbacks go round in a circle: {}", seen.join(" → ")));
                    break;
                }
                next = falls(n);
            }
        }
    }

    fn members(&mut self, e: &Json) {
        let p = format!("enums.{}", name_of(e));
        if list(e, "members").is_empty() {
            self.say(&*p, "An enum needs at least one member");
        }
        let at = format!("{p}.members");
        let mut seen = HashSet::new();
        for m in list(e, "members").iter().map(name_of) {
            if m.is_empty() || js_trim(m) != m || m.contains(',') {
                self.say(&*at, format!("\"{m}\" isn't a valid member name: no commas or surrounding spaces"));
            }
            if !seen.insert(m) {
                self.say(&*at, format!("\"{m}\" is listed twice"));
            }
        }
    }

    fn fields(&mut self, schema: &Schema, r: &Resolved, fields: &[Json], path: &str) {
        let mut seen = HashSet::new();
        for f in fields {
            let name = name_of(f);
            let p = format!("{path}.fields.{name}");
            self.claim(id_of(f), &p);
            if !is_name(name) {
                self.say(&*p, format!("\"{name}\" isn't a valid field name: use letters, digits and _, not starting with a digit"));
            }
            if !seen.insert(name) {
                self.say(&*p, format!("Field \"{name}\" is declared twice"));
            }
            let ty = FieldType::from_json(f.get("type"));
            self.field_type(schema, &ty, &p);
            self.constraints(r, f, &ty, &p);
            self.varies(schema, f, &ty, &p, path.starts_with("structs."));
        }
    }
    fn field_type(&mut self, schema: &Schema, t: &FieldType, p: &str) {
        let at = format!("{p}.type");
        match t {
            FieldType::Enum(name) | FieldType::Struct(name) | FieldType::Union(name) => {
                let want = t.kind();
                match self.kinds.get(name) {
                    None => self.say(at, format!("Unknown {want} \"{name}\"")),
                    Some(k) if *k != want => self.say(at, format!("\"{name}\" is a {k}, not a {want}")),
                    _ => {}
                }
            }
            FieldType::List(of) => self.field_type(schema, of, p),
            FieldType::Ref(Some(targets)) => {
                for name in targets {
                    let def = schema.section("types").iter().find(|d| name_of(d) == &**name);
                    let m = match self.kinds.get(name) {
                        None => format!("Unknown type or trait \"{name}\""),
                        Some(&"trait") => continue,
                        Some(&"type") if def.is_some_and(|d| yes(d, "singleton")) => format!("\"{name}\" is a singleton, and refs can't point at singletons"),
                        Some(&"type") if def.is_some_and(|d| d.text("ids").is_some_and(|i| **i == *"auto")) => {
                            format!("\"{name}\" has automatic IDs, and refs can't point at it: give it IDs, or hold its entries in a list field")
                        }
                        Some(&"type") => continue,
                        Some(k) => format!("\"{name}\" is a {k}; refs point at types or traits"),
                    };
                    self.say(&*at, m);
                }
            }
            _ => {}
        }
    }
    fn varies(&mut self, schema: &Schema, f: &Json, ty: &FieldType, p: &str, in_struct: bool) {
        if f.get("varies").is_none() {
            return;
        }
        let at = format!("{p}.varies");
        if in_struct {
            return self.say(at, "A struct's fields can't vary: make the field that holds the struct vary instead");
        }
        let mut seen = HashSet::new();
        for d in texts(f, "varies") {
            if !seen.insert(d) {
                self.say(&*at, format!("\"{d}\" is listed twice"));
            }
            let def = schema.section("dimensions").iter().find(|x| name_of(x) == &**d);
            if !self.dims.contains(d) {
                self.say(&*at, format!("The schema declares no {d} dimension: add it under dimensions"));
            } else if let Some(def) = def.filter(|x| yes(x, "ordered")) {
                let newest = texts(def, "values").last().map_or("1.4", |v| v);
                self.say(&*at, format!("{d} is ordered: its overrides are ranges, added as columns such as {}@{d}>={newest}, not declared", name_of(f)));
            }
            if **d == *"locale" && !ty.translatable() {
                self.say(&*at, format!("Only string and list<string> fields can be localized, not {}", ty.text()));
            }
        }
    }
    fn constraints(&mut self, r: &Resolved, f: &Json, ty: &FieldType, p: &str) {
        let k = ty.kind();
        let has = |key: &str| f.get(key).is_some();
        let misplaced = |c: &mut Check, key: &str, of: &str| c.say(format!("{p}.{key}"), format!("\"{key}\" only applies to {of}, not {}", ty.text()));
        for key in ["min", "max"] {
            if has(key) && !matches!(k, "int" | "float" | "datetime" | "duration") {
                misplaced(self, key, "int, float, datetime and duration fields");
            }
        }
        if let (Some(a @ Json::Num(x)), Some(b @ Json::Num(y))) = (f.get("min"), f.get("max"))
            && x > y
        {
            self.say(p, format!("min ({a}) is greater than max ({b})"));
        }
        let not_number = |key: &str| f.get(key).is_some_and(|v| !matches!(v, Json::Num(_)));
        if matches!(k, "int" | "float") && (not_number("min") || not_number("max")) {
            self.say(p, "min and max must be numbers here");
        }
        if has("finite") && k != "float" {
            misplaced(self, "finite", "float fields");
        }
        for key in ["minLength", "maxLength", "pattern", "nonEmpty"] {
            if has(key) && k != "string" {
                misplaced(self, key, "string fields");
            }
        }
        for key in ["minItems", "maxItems", "unique"] {
            if has(key) && k != "list" {
                misplaced(self, key, "list fields");
            }
        }
        let elem = if let FieldType::List(of) = ty { of } else { ty };
        if has("reach") && !matches!(elem, FieldType::Ref(_)) {
            misplaced(self, "reach", "ref and list<ref> fields");
        }
        if has("jsonSchema") && k != "json" {
            misplaced(self, "jsonSchema", "json fields");
        }
        if let Some(pattern) = f.get("pattern") {
            self.pattern(format!("{p}.pattern"), &string(pattern));
        }
        for key in ["minLength", "maxLength", "minItems", "maxItems"] {
            if f.get(key).is_some_and(|v| !is_count(v)) {
                self.say(format!("{p}.{key}"), format!("\"{key}\" must be a whole number, 0 or more"));
            }
        }
        let Some(d) = f.get("default") else { return };
        if yes(f, "required") {
            self.say(p, "A field can't be both required and have a default");
        }
        let want = match (ty, k) {
            (_, "list" | "struct" | "union" | "json") => return self.say(format!("{p}.default"), format!("{} fields can't have a default", ty.text())),
            (_, "int") if !matches!(d, Json::Num(n) if n.fract() == 0.0) => "a whole number".to_string(),
            (_, "float") if !matches!(d, Json::Num(_)) => "a number".into(),
            (_, "bool") if !matches!(d, Json::Bool(_)) => "true or false".into(),
            (_, "string" | "ref" | "datetime" | "duration") if d.str().is_none() => "text".into(),
            (FieldType::Enum(name), _) if r.enums.get(name).is_some_and(|ms| !ms.iter().any(|m| Some(m) == d.str())) => format!("a member of {name}"),
            _ => return,
        };
        self.say(format!("{p}.default"), format!("The default must be {want}"));
    }

    fn union(&mut self, r: &Resolved, u: &Json) {
        let p = format!("unions.{}", name_of(u));
        let tag = u.text("discriminator").map_or("", |d| d);
        if !is_name(tag) {
            self.say(format!("{p}.discriminator"), format!("\"{tag}\" isn't a valid field name"));
        }
        let at = format!("{p}.variants");
        if list(u, "variants").is_empty() {
            self.say(&*at, "A union needs at least one variant");
        }
        let mut seen = HashSet::new();
        for v in texts(u, "variants") {
            if !seen.insert(v) {
                self.say(&*at, format!("\"{v}\" is listed twice"));
            }
            match self.kinds.get(v) {
                None => self.say(&*at, format!("Unknown struct \"{v}\"")),
                Some(k) if *k != "struct" => self.say(&*at, format!("\"{v}\" is a {k}; a union's variants are structs")),
                _ if r.structs[v].iter().any(|f| *f.name == *tag) => self.say(&*at, format!("Struct \"{v}\" has a field named \"{tag}\", which is this union's discriminator")),
                _ => {}
            }
        }
    }

    fn includes(&mut self, path: &str, d: &Json) {
        let at = format!("{path}.traits");
        for name in texts(d, "traits") {
            match self.kinds.get(name) {
                None => self.say(&*at, format!("Unknown trait \"{name}\"")),
                Some(k) if *k != "trait" => self.say(&*at, format!("\"{name}\" is a {k}, not a trait")),
                _ => {}
            }
        }
        if texts(d, "traits").collect::<HashSet<_>>().len() != list(d, "traits").len() {
            self.say(at, "A trait is listed twice");
        }
    }
    fn circles(&mut self, schema: &Schema, all: &HashMap<&str, &Json>) {
        struct Walk<'a> {
            all: &'a HashMap<&'a str, &'a Json>,
            done: HashMap<&'a str, bool>,
            stack: Vec<&'a str>,
            circle: HashSet<&'a str>,
            found: Vec<SchemaIssue>,
        }
        fn visit(w: &mut Walk, name: &str) {
            let Some((&name, &t)) = w.all.get_key_value(name) else { return };
            match w.done.get(name) {
                Some(true) => return,
                Some(false) => {
                    let from = w.stack.iter().position(|x| *x == name).unwrap_or(0);
                    let mut cycle = w.stack[from..].to_vec();
                    cycle.push(name);
                    if !cycle.iter().any(|c| w.circle.contains(c)) {
                        w.found.push(SchemaIssue { path: format!("traits.{name}.traits"), message: format!("Traits include each other in a cycle: {}", cycle.join(" → ")) });
                    }
                    return w.circle.extend(cycle);
                }
                None => {}
            }
            w.done.insert(name, false);
            w.stack.push(name);
            texts(t, "traits").for_each(|i| visit(w, i));
            w.stack.pop();
            w.done.insert(name, true);
        }
        let mut w = Walk { all, done: HashMap::new(), stack: Vec::new(), circle: HashSet::new(), found: Vec::new() };
        schema.section("traits").iter().for_each(|t| visit(&mut w, name_of(t)));
        self.issues.append(&mut w.found);
    }

    /// The fields a type or trait has, its traits' first, by name: two of one name are an issue.
    fn flatten<'a>(&mut self, owner: &str, path: &str, d: &'a Json, traits: &HashMap<&'a str, &'a Json>, circle: &HashSet<Str>) -> IndexMap<&'a str, &'a Json> {
        struct Flat<'a, 'c> {
            traits: &'c HashMap<&'a str, &'a Json>,
            circle: &'c HashSet<Str>,
            seen: HashSet<&'a str>,
            by: IndexMap<&'a str, (&'a Json, String)>,
            found: Vec<String>,
        }
        impl<'a> Flat<'a, '_> {
            fn add(&mut self, f: &'a Json, from: String) {
                match self.by.get(name_of(f)) {
                    Some((prev, was)) if id_of(prev) != id_of(f) => self.found.push(format!("Field \"{}\" comes from both {was} and {from}", name_of(f))),
                    Some(_) => {}
                    None => drop(self.by.insert(name_of(f), (f, from))),
                }
            }
            fn walk(&mut self, name: &'a str) {
                let Some(&t) = self.traits.get(name) else { return };
                if self.circle.contains(name) || !self.seen.insert(name) {
                    return;
                }
                texts(t, "traits").for_each(|i| self.walk(i));
                list(t, "fields").iter().for_each(|f| self.add(f, format!("trait {name}")));
            }
        }
        let mut w = Flat { traits, circle, seen: HashSet::new(), by: IndexMap::new(), found: Vec::new() };
        texts(d, "traits").for_each(|n| w.walk(n));
        list(d, "fields").iter().for_each(|f| w.add(f, owner.into()));
        for m in w.found {
            self.say(path, m);
        }
        w.by.into_iter().map(|(k, v)| (k, v.0)).collect()
    }
    fn type_def<'a>(&mut self, t: &'a Json, traits: &HashMap<&'a str, &'a Json>, circle: &HashSet<Str>) {
        let name = name_of(t);
        let path = format!("types.{name}");
        if self.kinds.get(name) != Some(&"type") {
            return; // a name used twice, said already
        }
        let singleton = yes(t, "singleton");
        let auto = t.text("ids").is_some_and(|i| **i == *"auto");
        let has = |k: &str| t.get(k).is_some();
        if has("pack") && !singleton {
            self.say(format!("{path}.pack"), "\"pack\" only applies to singletons; other types live wherever their rows are");
        }
        if singleton && t.text("pack").is_some_and(|p| p.is_empty()) {
            self.say(format!("{path}.pack"), "Name the pack");
        }
        if has("ids") && singleton {
            self.say(format!("{path}.ids"), "A singleton has no ID");
        }
        if has("split") && !auto {
            self.say(format!("{path}.split"), "Only a type with ids: auto is an array that could be split");
        }
        if auto && has("idPattern") {
            self.say(format!("{path}.idPattern"), "Its IDs are automatic: they have no pattern to match");
        }
        if has("idScope") && (singleton || auto) {
            self.say(format!("{path}.idScope"), if singleton { "A singleton has no ID" } else { "Its IDs are automatic, and no other entity's are like them" });
        }
        if let Some(p) = t.get("idPattern") {
            if singleton {
                self.say(format!("{path}.idPattern"), "A singleton has no ID");
            } else {
                self.pattern(format!("{path}.idPattern"), &string(p));
            }
        }
        let fields = self.flatten(name, &path, t, traits, circle);
        for (f, d) in fields.into_iter().filter(|_| singleton) {
            if !list(d, "varies").is_empty() {
                self.say(format!("{path}.fields.{f}.varies"), "A singleton's fields can't vary yet: put the text in an entity, and refer to it");
            }
        }
    }

    /// A wizard (§9.3): its parameters, and what its templates name.
    fn wizard(&mut self, r: &Resolved, w: &Json) {
        let p = format!("wizards.{}", name_of(w));
        self.claim(id_of(w), &p);
        for (name, d) in entries(w.get("params")) {
            if let Some(Err(e)) = d.get("pattern").map(|x| Pattern::read(&string(x))) {
                self.say(format!("{p}.params.{name}.pattern"), format!("Not a valid regular expression, nor a preset ({}): {e}", PRESETS.join(", ")));
            }
            let ty = d.text("type").map_or("", |t| t);
            if let Some(Err(e)) = (ty != "pack").then(|| parse_type(ty)) {
                self.say(format!("{p}.params.{name}.type"), e);
            }
        }
        let names = Names { params: w.get("params"), rows: list(w, "rows").iter().filter_map(|r| r.text("name")).collect() };
        names.check(self, w.get("sheet"), &format!("{p}.sheet"), None);
        for (i, s) in list(w, "steps").iter().enumerate() {
            names.check(self, Some(s), &format!("{p}.steps.{i}"), None);
        }
        for (i, row) in list(w, "rows").iter().enumerate() {
            self.wizard_row(r, w, row, &format!("{p}.rows.{i}"), &names);
        }
    }
    fn wizard_row(&mut self, r: &Resolved, w: &Json, row: &Json, rp: &str, names: &Names) {
        let t: Option<&Type> = row.text("type").and_then(|t| r.types.get(t));
        let shown = row.get("type").map_or("undefined".into(), string);
        match t {
            None => self.say(format!("{rp}.type"), format!("Unknown type \"{shown}\"")),
            Some(t) if t.singleton => self.say(format!("{rp}.type"), format!("{shown} is a singleton: a wizard makes entities")),
            _ => {}
        }
        if row.text("id").is_none_or(|i| i.is_empty()) {
            self.say(format!("{rp}.id"), "Each row needs an ID, a template such as mail_{key}");
        }
        let mut item = None;
        if let Some(each) = row.get("forEach").map(string) {
            match w.get("params").and_then(|p| p.get(&each)) {
                None => self.say(format!("{rp}.forEach"), format!("forEach names no parameter: {each}")),
                Some(d) if !d.text("type").is_some_and(|t| t.starts_with("list<")) => self.say(format!("{rp}.forEach"), format!("{each} isn't a list")),
                _ => {}
            }
            item = Some(row.get("as").map_or("item".into(), string));
        }
        if let Some(when) = row.get("when").map(string) {
            let name = when.strip_prefix('!').unwrap_or(&when).trim_start_matches(js_space);
            if !names.param(&name[..name_len(name)]) {
                self.say(format!("{rp}.when"), format!("when names no parameter: {when}"));
            }
        }
        if let Some(t) = t {
            for (f, _) in entries(row.get("fields")).filter(|(f, _)| t.named(f).is_none()) {
                self.say(format!("{rp}.fields.{f}"), format!("{shown} has no field \"{f}\""));
            }
        }
        for k in ["sheet", "pack"] {
            if row.get(k).is_some_and(|v| v.str().is_none_or(|s| s.is_empty())) {
                self.say(format!("{rp}.{k}"), format!("A row's {k} is a name, or a template such as level_{{n}}"));
            }
        }
        for k in ["sheet", "pack", "id", "fields"] {
            names.check(self, row.get(k), &format!("{rp}.{k}"), item.as_deref());
        }
    }
}

/// What a wizard's templates may name, as `{a}` or `{a.b}`: a parameter, the row's item, or a named row's `.ids`.
struct Names<'a> {
    params: Option<&'a Json>,
    rows: HashSet<&'a Str>,
}
impl Names<'_> {
    fn param(&self, name: &str) -> bool {
        !name.is_empty() && self.params.is_some_and(|p| p.get(name).is_some())
    }
    fn check(&self, c: &mut Check, v: Option<&Json>, path: &str, item: Option<&str>) {
        match v {
            Some(Json::Str(s)) => {
                for (root, rest) in placeholders(s) {
                    if self.param(root) || Some(root) == item {
                        continue;
                    }
                    if self.rows.iter().any(|n| ***n == *root) {
                        if rest != ".ids" {
                            c.say(path, format!("{{{root}{rest}}}: a named row gives {{{root}.ids}}, the IDs it makes"));
                        }
                        continue;
                    }
                    let or = item.filter(|i| !i.is_empty()).map_or(String::new(), |i| format!(", nor the row's item ({i})"));
                    c.say(path, format!("{{{root}{rest}}} names no parameter{or}"));
                }
            }
            Some(Json::Arr(a)) => a.iter().for_each(|x| self.check(c, Some(x), path, item)),
            Some(Json::Obj(o)) => o.iter().for_each(|(_, x)| self.check(c, Some(x), path, item)),
            _ => {}
        }
    }
}
/// Each `\{([A-Za-z_]\w*)((?:\.\w+)*)\}` of a text: its name, and what's after it.
fn placeholders(s: &str) -> Vec<(&str, &str)> {
    let b = s.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while let Some(at) = s[i..].find('{').map(|n| i + n + 1) {
        i = at;
        if !b.get(at).is_some_and(|c| name_start(*c)) {
            continue;
        }
        let root = at + name_len(&s[at..]);
        let mut end = root;
        while b.get(end) == Some(&b'.') {
            let n = b[end + 1..].iter().take_while(|c| name_char(**c)).count();
            if n == 0 {
                break;
            }
            end += 1 + n;
        }
        if b.get(end) == Some(&b'}') {
            out.push((&s[at..root], &s[root..end]));
            i = end + 1;
        }
    }
    out
}

/**
 * What reading the schema as text would say of it that the checks above don't: a schema an op
 * set straight is read so whenever it's written out to plan a change (the TypeScript core's
 * parseSchema, of formatSchema's text). Of what ops may set, only rules can say it.
 */
pub fn text_issues(schema: &Schema) -> Vec<SchemaIssue> {
    let mut out = Vec::new();
    let mut issue = |path: String, message: &str| out.push(SchemaIssue { path, message: message.into() });
    for (i, v) in schema.section("rules").iter().enumerate() {
        let path = format!("rules.{i}");
        let severity = v.get("severity").and_then(Json::str).map(|s| &**s);
        if v.get("severity").is_some_and(|s| !matches!(s, Json::Null)) && !matches!(severity, Some("error" | "warning")) {
            issue(format!("{path}.severity"), "Severity is \"error\" or \"warning\"");
        }
        if !v.get("expr").and_then(Json::str).is_some_and(|e| e.starts_with('=')) {
            issue(format!("{path}.expr"), "A rule needs an expression starting with \"=\"");
        }
        if v.get("message").and_then(Json::str).is_none() {
            issue(format!("{path}.message"), "A rule needs a message");
        }
    }
    out
}
