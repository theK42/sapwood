//! What a schema's names stand for (core's schema/resolve.ts): each type's fields, its traits'
//! first; structs, unions, enums and dimensions; what column A says a row is; and which column
//! of a sheet holds which field. A schema with mistakes in it is read here as core reads it;
//! schema_issues.rs says what they are.

use crate::doc::{Layout, LayoutColumn, Sheet};
use crate::json::{Json, Str};
use crate::schema::Schema;
use crate::text::{is_name, js_trim, name_len, units};
use indexmap::{IndexMap, IndexSet};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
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
    pub fn from_json(t: Option<&Json>) -> FieldType {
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
    /// `string`, `list<ref<Ammo|Mine>>`: as a schema writes it.
    pub fn text(&self) -> String {
        match self {
            FieldType::Enum(n) => format!("enum<{n}>"),
            FieldType::Struct(n) => format!("struct<{n}>"),
            FieldType::Union(n) => format!("union<{n}>"),
            FieldType::Ref(None) => "ref<any>".into(),
            FieldType::Ref(Some(t)) => format!("ref<{}>", t.join("|")),
            FieldType::List(of) => format!("list<{}>", of.text()),
            FieldType::Simple(k) => k.to_string(),
        }
    }
    /// `string`, `list`, `ref`.
    pub fn kind(&self) -> &str {
        match self {
            FieldType::Enum(_) => "enum",
            FieldType::Struct(_) => "struct",
            FieldType::Union(_) => "union",
            FieldType::Ref(_) => "ref",
            FieldType::List(_) => "list",
            FieldType::Simple(k) => k,
        }
    }
    pub fn is(&self, simple: &str) -> bool {
        matches!(self, FieldType::Simple(k) if **k == *simple)
    }
    /// Whether a field of this type can be translated (§15.5): text, or a list of text.
    pub fn translatable(&self) -> bool {
        self.is("string") || matches!(self, FieldType::List(of) if of.is("string"))
    }
}

/// A pattern, as a test and what to say when a value fails it: a regular expression as JavaScript
/// reads one (with its `u` flag), or a preset by name.
#[derive(Debug)]
pub struct Pattern {
    re: regress::Regex,
    pub says: String,
}
/// The presets' names.
pub const PRESETS: [&str; 1] = ["identifier"];
impl Pattern {
    pub fn read(p: &str) -> Result<Pattern, String> {
        let (text, says) = match p {
            "identifier" => ("^[A-Za-z_][A-Za-z0-9_]*$", "be an identifier: a letter or _, then letters, digits or _".to_string()),
            p => (p, format!("match {p}")),
        };
        // As V8 words it, as far as the two engines say the same.
        let re = regress::Regex::with_flags(text, "u").map_err(|e| format!("Invalid regular expression: /{text}/u: {e}"))?;
        Ok(Pattern { re, says })
    }
    pub fn test(&self, s: &str) -> bool {
        self.re.find(s).is_some()
    }
}

/// A field, with what its values must be (§5.3). A property that fits nothing (text for a
/// `minLength`) asks for nothing.
#[derive(Clone, Debug)]
pub struct Field {
    pub id: Str,
    pub name: Str,
    pub ty: FieldType,
    pub required: bool,
    pub non_empty: bool,
    pub unique: bool,
    /// `finite: false`: a float may be infinite.
    pub infinite: bool,
    /// Refs may point at descendant packs (§7.2).
    pub descendants: bool,
    /// A number; or for dates and durations, their text.
    pub min: Option<Json>,
    pub max: Option<Json>,
    pub min_length: Option<f64>,
    pub max_length: Option<f64>,
    pub min_items: Option<f64>,
    pub max_items: Option<f64>,
    pub pattern: Option<Arc<Pattern>>,
    pub json_schema: Option<Json>,
    /// For people: said to translators too.
    pub description: Option<Json>,
    /// What a blank one exports as (§5.3).
    pub default: Option<Json>,
    /// Dimensions declared to vary it (§15.2).
    pub varies: Vec<Str>,
}

#[derive(Debug)]
pub struct Type {
    pub id: Str,
    pub name: Str,
    pub singleton: bool,
    /// A singleton's pack; None for the root.
    pub pack: Option<Str>,
    /// `ids: auto` (§5.2).
    pub auto: bool,
    /// Where an array's rows may be: `sheets`, `packs`, or one sheet.
    pub split: Option<Str>,
    /// Its own idScope.
    pub id_scope: Option<Str>,
    /// Whether its IDs are unique among every entity: by its own idScope, or the settings'.
    pub universal: bool,
    /// What its IDs must match: its own idPattern, or the settings'.
    pub id_pattern: Option<Arc<Pattern>>,
    pub fields: Vec<Field>,
    /// Every trait it includes, directly or through others, as they're come to.
    pub traits: IndexSet<Str>,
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

/// The `locale` dimension (§15.5).
#[derive(Debug)]
pub struct Locale {
    pub values: Vec<Str>,
    pub base: Str,
    /// Those a localized field has a column for.
    pub others: Vec<Str>,
    /// Where each locale looks for a field's text, in order: itself, its fallbacks, then the base.
    pub chain: HashMap<Str, Vec<Str>>,
}

/// Another dimension (§15.1): a platform, an audience, or an ordered one such as clientVersion.
#[derive(Debug)]
pub struct Dimension {
    pub name: Str,
    /// For an ordered one, oldest first.
    pub values: IndexSet<Str>,
    pub ordered: bool,
    pub deprecated: IndexSet<Str>,
    pub retired: Vec<Str>,
}

#[derive(Default, Debug)]
pub struct Resolved {
    pub types: IndexMap<Str, Type>,
    pub structs: HashMap<Str, Vec<Field>>,
    pub unions: HashMap<Str, Union>,
    /// Each enum's members.
    pub enums: HashMap<Str, Vec<Str>>,
    /// Traits, by whether their entities' IDs are unique among all of them (`idScope: trait`).
    pub traits: HashMap<Str, bool>,
    pub locale: Option<Locale>,
    /// Those besides locale, in the schema's order.
    pub dimensions: Vec<Dimension>,
    /// Each unordered dimension's values, by its place: a condition names `ios`, not `platform=ios`.
    pub dimension_of: HashMap<Str, usize>,
}

fn name_of(d: &Json) -> Str {
    d.text("name").cloned().unwrap_or_else(|| "".into())
}
fn names(d: &Json, k: &str) -> Vec<Str> {
    d.get(k).and_then(Json::arr).into_iter().flatten().filter_map(|x| x.str().cloned()).collect()
}
fn yes(d: &Json, k: &str) -> bool {
    matches!(d.get(k), Some(Json::Bool(true)))
}
fn pattern(d: &Json, k: &str) -> Option<Arc<Pattern>> {
    Pattern::read(d.text(k)?).ok().map(Arc::new)
}
fn field(f: &Json) -> Field {
    let n = |k: &str| if let Some(Json::Num(n)) = f.get(k) { Some(*n) } else { None };
    Field {
        id: f.text("id").cloned().unwrap_or_else(|| "".into()),
        name: name_of(f),
        ty: FieldType::from_json(f.get("type")),
        required: yes(f, "required"),
        non_empty: yes(f, "nonEmpty"),
        unique: yes(f, "unique"),
        infinite: matches!(f.get("finite"), Some(Json::Bool(false))),
        descendants: f.text("reach").is_some(),
        min: f.get("min").cloned(),
        max: f.get("max").cloned(),
        min_length: n("minLength"),
        max_length: n("maxLength"),
        min_items: n("minItems"),
        max_items: n("maxItems"),
        pattern: pattern(f, "pattern"),
        json_schema: f.get("jsonSchema").cloned(),
        description: f.get("description").cloned(),
        default: f.get("default").cloned(),
        varies: names(f, "varies"),
    }
}
fn fields(d: &Json) -> Vec<Field> {
    d.get("fields").and_then(Json::arr).into_iter().flatten().map(field).collect()
}
/// The properties of an object, or none.
pub fn entries(j: Option<&Json>) -> impl Iterator<Item = (&Str, &Json)> {
    j.and_then(Json::obj).into_iter().flat_map(|m| m.iter())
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
                    "enums" => drop(out.enums.insert(name, d.get("members").and_then(Json::arr).into_iter().flatten().map(name_of).collect())),
                    "traits" => {
                        out.traits.insert(name.clone(), d.text("idScope").is_some_and(|s| **s == *"trait"));
                        traits.insert(name, (names(d, "traits"), fields(d)));
                    }
                    "structs" => drop(out.structs.insert(name, fields(d))),
                    "unions" => drop(out.unions.insert(name, Union { discriminator: d.text("discriminator").cloned().unwrap_or_else(|| "".into()), variants: names(d, "variants") })),
                    _ => {}
                }
            }
        }
        out.read_dimensions(s);
        let circle = trait_circles(s);
        let settings = s.section("settings").first().cloned().unwrap_or(Json::Null);
        let shared = pattern(&settings, "idPattern").filter(|_| !is_any(&settings));
        for d in s.section("types") {
            let name = name_of(d);
            if kinds.get(&name) != Some(&"types") {
                continue;
            }
            let auto = d.text("ids").is_some_and(|i| **i == *"auto");
            let id_scope = d.text("idScope").cloned();
            let mut t = Type {
                id: d.text("id").cloned().unwrap_or_else(|| "".into()),
                name: name.clone(),
                singleton: yes(d, "singleton"),
                pack: d.text("pack").cloned(),
                auto,
                split: d.text("split").cloned(),
                universal: id_scope.as_ref().or(settings.text("idScope")).is_none_or(|s| **s == *"universal"),
                id_scope,
                id_pattern: match d.get("idPattern") {
                    _ if auto => None,
                    None => shared.clone(),
                    Some(_) => pattern(d, "idPattern").filter(|_| !is_any(d)),
                },
                fields: Vec::new(),
                traits: IndexSet::new(),
            };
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

    fn read_dimensions(&mut self, s: &Schema) {
        for d in s.section("dimensions") {
            let name = name_of(d);
            if !is_name(&name) {
                continue;
            }
            let values: IndexSet<Str> = names(d, "values").into_iter().collect();
            if *name != *"locale" {
                let at = self.dimensions.len();
                let ordered = yes(d, "ordered");
                if !ordered {
                    for v in &values {
                        self.dimension_of.entry(v.clone()).or_insert(at);
                    }
                }
                self.dimensions.push(Dimension { name, ordered, deprecated: entries(d.get("deprecated")).map(|e| e.0.clone()).collect(), retired: names(d, "retired"), values });
                continue;
            }
            let Some(base) = d.text("base").filter(|b| values.contains(&***b)) else { continue };
            let falls = |v: &str| d.get("fallback").and_then(|f| f.text(v)).filter(|n| values.contains(&***n) && *n != base);
            let chain = values.iter().map(|v| {
                let mut seen = vec![v.clone()];
                let mut next = falls(v);
                while let Some(n) = next.filter(|n| !seen.contains(n)) {
                    seen.push(n.clone());
                    next = falls(n);
                }
                if v != base {
                    seen.push(base.clone());
                }
                (v.clone(), seen)
            });
            let others = values.iter().filter(|v| *v != base).cloned().collect();
            self.locale = Some(Locale { base: base.clone(), others, chain: chain.collect(), values: values.iter().cloned().collect() });
        }
    }

    /// Why entities of two types can't share an ID (§5.2), as said of them (maybe nothing), or
    /// None if they may: they're of one type, either type's IDs are universal, or a trait of
    /// both has `idScope: trait`.
    pub fn id_clash(&self, a: &str, b: &str) -> Option<String> {
        if a == b {
            return Some(String::new());
        }
        let (ta, tb) = (self.types.get(a)?, self.types.get(b)?);
        let both = [ta, tb];
        if let Some(t) = both.iter().find(|t| t.id_scope.as_ref().is_some_and(|s| **s == *"universal")) {
            return Some(format!("{} IDs are unique among every entity", t.name));
        }
        if both.iter().any(|t| t.universal) {
            return Some(String::new());
        }
        let shared = |n: &&Str| tb.traits.contains(*n) && self.traits.get(*n) == Some(&true);
        ta.traits.iter().find(shared).map(|n| format!("{n} IDs are unique among all of its entities"))
    }

    /// Whether an entity of a type satisfies a ref's targets.
    pub fn ref_accepts(&self, targets: &Option<Vec<Str>>, ty: &str) -> bool {
        let Some(t) = self.types.get(ty).filter(|t| !t.singleton) else { return false };
        targets.as_ref().is_none_or(|ts| ts.iter().any(|n| **n == *ty || t.traits.contains(n)))
    }
}

fn is_any(d: &Json) -> bool {
    d.text("idPattern").is_some_and(|p| **p == *"any")
}

/// Traits that include each other in a circle: they give no fields.
pub fn trait_circles(s: &Schema) -> HashSet<Str> {
    let mut all: HashMap<Str, Vec<Str>> = HashMap::new();
    let taken: HashSet<Str> = s.section("enums").iter().map(name_of).collect();
    for d in s.section("traits") {
        let name = name_of(d);
        if !taken.contains(&name) {
            all.entry(name).or_insert_with(|| names(d, "traits"));
        }
    }
    fn visit(name: &Str, all: &HashMap<Str, Vec<Str>>, done: &mut HashMap<Str, bool>, stack: &mut Vec<Str>, circle: &mut HashSet<Str>) {
        let Some(includes) = all.get(name) else { return };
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
        includes.iter().for_each(|i| visit(i, all, done, stack, circle));
        stack.pop();
        done.insert(name.clone(), true);
    }
    let (mut circle, mut done) = (HashSet::new(), HashMap::new());
    for d in s.section("traits") {
        visit(&name_of(d), &all, &mut done, &mut Vec::new(), &mut circle);
    }
    circle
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
    /// Scratch, or a comment.
    Nothing,
    /// `mistake` says what's wrong with it.
    Mistake,
}
#[derive(Clone, Debug, PartialEq)]
pub struct Row {
    pub class: RowClass,
    /// Not commented out (`#Weapon`).
    pub active: bool,
    /// `-Weapon`, an experiment arm's row removing the entity in that arm (§15.6).
    pub removed: bool,
}

/// `[A-Za-z_]\w*(\.[A-Za-z_]\w*)*`
fn path(s: &str) -> Option<Vec<Str>> {
    let parts: Vec<&str> = s.split('.').collect();
    parts.iter().all(|p| is_name(p)).then(|| parts.into_iter().map(Str::from).collect())
}

pub fn classify(schema: &Resolved, a: &str) -> RowClass {
    read_row(schema, a).class
}

pub fn read_row(schema: &Resolved, a: &str) -> Row {
    let text = js_trim(a);
    if let Some(name) = text.strip_prefix('-') {
        let of = schema.types.get_key_value(name).filter(|t| !t.1.singleton);
        return Row { class: of.map_or(RowClass::Mistake, |t| RowClass::Entity(t.0.clone())), active: true, removed: of.is_some() };
    }
    // `#Weapon` is a commented-out row; `# Weapon …` (with a space) is a comment.
    let active = !text.starts_with('#');
    let body = text.strip_prefix('#').unwrap_or(text);
    let row = |class| Row { class, active, removed: false };
    let neither = || row(if active && !text.is_empty() { RowClass::Mistake } else { RowClass::Nothing });
    if let Some(p) = body.strip_prefix('.') {
        return path(p).map_or_else(neither, |p| row(RowClass::Field(None, p)));
    }
    let Some(p) = path(body) else { return neither() };
    match schema.types.get(&p[0]) {
        Some(t) if p.len() == 1 => row(if t.singleton { RowClass::Header(p[0].clone()) } else { RowClass::Entity(p[0].clone()) }),
        Some(t) if t.singleton => row(RowClass::Field(Some(p[0].clone()), p[1..].to_vec())),
        _ => neither(),
    }
}

/// What's wrong with column A's text, where it's a `Mistake`.
pub fn mistake(schema: &Resolved, a: &str) -> String {
    let text = js_trim(a);
    if let Some(name) = text.strip_prefix('-') {
        if schema.types.contains_key(name) {
            return format!("{name} is a singleton: an arm can't remove it");
        }
        return format!("\"{text}\": -{name} removes an entity in an experiment's arm, and {}", unknown_type(schema, name).replacen("Unknown", "there's no", 1));
    }
    if text.starts_with('.') {
        return format!("\"{text}\" isn't a field row: write .field or .field.sub");
    }
    match path(text) {
        Some(p) if schema.types.contains_key(&p[0]) => format!("{} isn't a singleton, so \"{text}\" isn't a field row", p[0]),
        _ => unknown_type(schema, text),
    }
}
fn unknown_type(schema: &Resolved, text: &str) -> String {
    let name = text.split('.').next().unwrap_or("");
    let lower = name.to_lowercase();
    let mut best: Option<(&Str, usize)> = None;
    for t in schema.types.keys() {
        let low = t.to_lowercase();
        if low == lower {
            return format!("Unknown type \"{name}\" (types are case-sensitive: did you mean \"{t}\"?)");
        }
        let d = distance(&lower, &low);
        if best.is_none_or(|b| d < b.1) {
            best = Some((t, d));
        }
    }
    let hint = best.filter(|b| b.1 <= (units(name) / 4).max(1)).map_or(String::new(), |b| format!(" Did you mean \"{}\"?", b.0));
    format!("Unknown type \"{name}\". Put # in front to make this a comment row.{hint}")
}
/// Levenshtein distance, for "did you mean" hints.
fn distance(a: &str, b: &str) -> usize {
    let (a, b): (Vec<u16>, Vec<u16>) = (a.encode_utf16().collect(), b.encode_utf16().collect());
    let mut row: Vec<usize> = (0..=b.len()).collect();
    for (i, x) in a.iter().enumerate() {
        let mut prev = std::mem::replace(&mut row[0], i + 1);
        for (j, y) in b.iter().enumerate() {
            let was = row[j + 1];
            row[j + 1] = (was + 1).min(row[j] + 1).min(prev + (x != y) as usize);
            prev = was;
        }
    }
    row[b.len()]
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
