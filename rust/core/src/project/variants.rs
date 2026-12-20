//! Variants (DESIGN §15.7; core's export/variants.ts): one value of each dimension other than
//! locale, such as `ios 1.4`, and what a client of one sees: fields with their overrides applied,
//! and only the entities that exist there. And a field's text in a locale, through its fallbacks.

use super::condition::Condition;
use super::overrides::row_condition;
use super::read::Entity;
use super::values::{FieldValue, parse_cell};
use super::version::Reads;
use crate::formula::value::Scalar;
use crate::json::{Json, Map, Str};
use crate::resolve::{Field, FieldType, Resolved};
use crate::text::js_space;
use std::borrow::Cow;

#[derive(Clone, Debug)]
pub struct Variant {
    /// `ios+1.4`: the values in the schema's order of dimensions.
    pub name: String,
    /// Each dimension's value, by its place: the value's place among the dimension's.
    at: Vec<usize>,
}
impl Variant {
    fn of(schema: &Resolved, at: Vec<usize>) -> Variant {
        let name = schema.dimensions.iter().zip(&at).map(|(d, &i)| &*d.values[i]).collect::<Vec<_>>().join("+");
        Variant { name, at }
    }
    pub fn values(&self, schema: &Resolved) -> Json {
        let mut m = Map::new();
        schema.dimensions.iter().zip(&self.at).for_each(|(d, &i)| m.set(d.name.clone(), (&d.values[i]).into()));
        m.into()
    }
    /// Whether a condition holds for a client of it.
    pub fn holds(&self, schema: &Resolved, c: &Condition) -> bool {
        let at = |name: &str| schema.dimensions.iter().position(|d| *d.name == *name).map(|i| (&schema.dimensions[i], self.at[i]));
        c.is.iter().all(|(d, v)| at(d).is_some_and(|(d, i)| !d.ordered && d.values[i] == *v))
            && c.ranges.iter().all(|(d, r)| {
                let at = at(d).filter(|x| x.0.ordered).map(|x| x.1);
                r.from.is_none_or(|f| at.is_some_and(|i| i >= f)) && r.until.is_none_or(|u| at.is_some_and(|i| i < u))
            })
    }
    /// Whether one of its values is deprecated (§15.8): still shipped, for old clients.
    pub fn deprecated(&self, schema: &Resolved) -> bool {
        schema.dimensions.iter().zip(&self.at).any(|(d, &i)| d.deprecated.contains(&d.values[i]))
    }
}

/// Every variant: each combination of the dimensions' values (None without dimensions other than locale).
pub fn variants_of(schema: &Resolved) -> Option<Vec<Variant>> {
    if schema.dimensions.is_empty() {
        return None;
    }
    let mut out: Vec<Vec<usize>> = vec![Vec::new()];
    for d in &schema.dimensions {
        out = out.into_iter().flat_map(|v| (0..d.values.len()).map(move |i| [&v[..], &[i]].concat())).collect();
    }
    Some(out.into_iter().map(|at| Variant::of(schema, at)).collect())
}

/// A variant as it's asked for: a value of every dimension other than locale, and optionally a
/// locale, separated by commas, spaces or + (`ios,1.4,fr`, `contentVersion=2`).
pub fn parse_variant(schema: &Resolved, text: &str) -> Result<(Variant, Option<Str>), String> {
    let dims = &schema.dimensions;
    if dims.is_empty() {
        return Err("The schema has no dimensions other than locale, so there are no variants".into());
    }
    let list = |l: &mut dyn Iterator<Item = &Str>| l.map(|s| &**s).collect::<Vec<_>>().join(", ");
    let values = |i: usize| list(&mut dims[i].values.iter());
    let is_locale = |v: &str| schema.locale.as_ref().is_some_and(|l| l.values.iter().any(|x| **x == *v));
    let mut at: Vec<Option<usize>> = vec![None; dims.len()];
    let mut locale: Option<Str> = None;
    let take = |locale: &mut Option<Str>, v: &str| match locale {
        Some(l) => Err(format!("Two locales: {l} and {v}")),
        None => {
            *locale = Some(v.into());
            Ok(())
        }
    };
    for part in text.split(|c| js_space(c) || c == ',' || c == '+').filter(|p| !p.is_empty()) {
        let (dim, value) = match part.split_once('=').filter(|x| !x.0.is_empty()) {
            Some(("locale", v)) => {
                if !is_locale(v) {
                    let of = schema.locale.as_ref().map_or(String::new(), |l| format!(" ({})", list(&mut l.values.iter())));
                    return Err(format!("\"{v}\" isn't one of the schema's locales{of}"));
                }
                take(&mut locale, v)?;
                continue;
            }
            Some((name, v)) => {
                let Some(i) = dims.iter().position(|d| *d.name == *name) else {
                    return Err(format!("The schema has no {name} dimension: it has {}", list(&mut dims.iter().map(|d| &d.name))));
                };
                if !dims[i].values.contains(v) {
                    return Err(format!("\"{v}\" isn't a {name}: it's one of {}", values(i)));
                }
                (i, v)
            }
            None if is_locale(part) => {
                take(&mut locale, part)?;
                continue;
            }
            None => {
                let dim = match schema.dimension_of.get(part) {
                    Some(&i) => Some(i),
                    None => {
                        let of: Vec<usize> = (0..dims.len()).filter(|&i| dims[i].ordered && dims[i].values.contains(part)).collect();
                        if of.len() > 1 {
                            let names = of.iter().map(|&i| &*dims[i].name).collect::<Vec<_>>().join(" and ");
                            return Err(format!("\"{part}\" is a value of {names}: say which, as in {}={part}", dims[of[0]].name));
                        }
                        of.first().copied()
                    }
                };
                let Some(i) = dim else {
                    let each = (0..dims.len()).map(|i| format!("{} is one of {}", dims[i].name, values(i))).collect::<Vec<_>>().join("; ");
                    return Err(format!("\"{part}\" isn't a value of any dimension: {each}"));
                };
                (i, part)
            }
        };
        if let Some(had) = at[dim] {
            return Err(format!("Two values of {}: {} and {value}", dims[dim].name, dims[dim].values[had]));
        }
        at[dim] = dims[dim].values.get_index_of(value);
    }
    let missing: Vec<String> = (0..dims.len()).filter(|&i| at[i].is_none()).map(|i| format!("{} ({})", dims[i].name, values(i))).collect();
    match at.into_iter().collect::<Option<Vec<usize>>>() {
        Some(at) => Ok((Variant::of(schema, at), locale)),
        None => Err(format!("A variant has a value of every dimension: say which {}", missing.join(" and "))),
    }
}

/// One value of a field where a condition holds: from a row's cell, or an override column.
pub struct Layer {
    pub condition: Condition,
    /// None where it's taken away (=BLANK()).
    pub value: Option<FieldValue>,
    /// From the main row's own cell for the field: the value as stored.
    pub base: bool,
}
/// An entity as its rows make it (§15.3): where any of them holds, and each field's layers.
pub struct Layered {
    pub main: usize,
    pub places: Vec<Condition>,
    /// For each of its type's fields.
    pub layers: Vec<Vec<Layer>>,
    /// It has override rows or override columns; else it's its main row everywhere.
    pub varies: bool,
}
impl Layered {
    /// Whether it exists for a variant.
    pub fn exists(&self, schema: &Resolved, x: &Variant) -> bool {
        self.places.iter().any(|c| x.holds(schema, c))
    }
    /// The layer that gives a field its value for a variant: the most specific that holds (§15.2, Q17).
    /// Where two hold with neither inside the other (an error validation reports), the first.
    pub fn layer(&self, schema: &Resolved, field: usize, x: &Variant) -> Option<&Layer> {
        let l: Vec<&Layer> = self.layers[field].iter().filter(|l| x.holds(schema, &l.condition)).collect();
        l.iter().find(|o| l.iter().all(|y| y.condition.contains(&o.condition))).or(l.first()).copied()
    }
}

impl Reads<'_> {
    /// An entity's rows (active, of one type and ID), layered: None if there are none.
    pub fn layered(&self, rows: &[&Entity]) -> Option<Layered> {
        let schema = self.v.schema;
        let main = super::overrides::main_row(schema, &rows.iter().map(|r| (r.active, r.cond.as_deref())).collect::<Vec<_>>())?;
        let mut out = Layered { main, places: Vec::new(), layers: Vec::new(), varies: false };
        out.layers.resize_with(rows[0].ty.fields.len(), Vec::new);
        for (i, r) in rows.iter().enumerate() {
            let mut c = Condition::default();
            if let Some(t) = &r.cond {
                let Ok(read) = row_condition(schema, t) else { continue }; // validation says so
                c = read;
                out.varies = true;
            }
            for (f, entry) in r.fields.iter().enumerate().filter(|x| r.has(x.0)) {
                if entry.value.is_some() || (entry.formula && !entry.invalid) {
                    out.layers[f].push(Layer { condition: c.clone(), value: entry.value.clone(), base: i == main });
                }
            }
            for o in self.v.reader(r.sheet).expect("its sheet").overrides(r).into_iter().filter(|o| o.error.is_none()) {
                if let Some(both) = c.and(&o.condition) {
                    out.varies = true;
                    out.layers[o.field].push(Layer { condition: both, value: o.value, base: false });
                }
            }
            out.places.push(c);
        }
        Some(out)
    }
}

// ------------------------------------------------------------ values as JSON

/// How refs are written: `{type, id}` from the types an ID and what the field accepts say, or bare IDs.
pub type RefOut<'a> = &'a (dyn Fn(&Str, &Option<Vec<Str>>) -> Json + Sync);

pub fn bare(id: &Str, _: &Option<Vec<Str>>) -> Json {
    id.into()
}

/// A field's value as JSON, as export writes it: structs in the schema's order, a union's tag
/// first. With `defaults`, a struct's blank fields that have one get it.
pub fn value_json(schema: &Resolved, ty: Option<&FieldType>, x: &FieldValue, refs: RefOut, defaults: bool) -> Json {
    let fields = |l: Option<&Vec<Field>>, tag: Option<(&Str, &Str)>| {
        let mut m = Map::new();
        if let Some((k, v)) = tag {
            m.set(k.clone(), v.into());
        }
        for f in l.into_iter().flatten() {
            let v = match x.get(&f.name) {
                Some(v) => Some(Cow::Borrowed(v)),
                None if defaults => field_default(schema, f).map(Cow::Owned),
                None => None,
            };
            if let Some(v) = v {
                m.set(f.name.clone(), value_json(schema, Some(&f.ty), &v, refs, defaults));
            }
        }
        Json::from(m)
    };
    match (x, ty) {
        (FieldValue::Ref(id), Some(FieldType::Ref(t))) => refs(id, t),
        (FieldValue::Ref(id), _) => refs(id, &None),
        (FieldValue::Json(j), _) => j.clone(),
        (FieldValue::List(l), Some(FieldType::List(of))) => l.iter().map(|x| value_json(schema, Some(of), x, refs, defaults)).collect::<Vec<_>>().into(),
        (_, Some(FieldType::Struct(n))) => fields(schema.structs.get(n), None),
        (_, Some(FieldType::Union(n))) => {
            let tag = &schema.unions[n].discriminator;
            let Some(FieldValue::Text(is)) = x.get(tag) else { return x.to_json() };
            fields(schema.structs.get(is), Some((tag, is)))
        }
        _ => x.to_json(),
    }
}

/// A field's default, read as a cell would be.
pub fn field_default(schema: &Resolved, f: &Field) -> Option<FieldValue> {
    let v = match f.default.as_ref()? {
        Json::Num(n) => Scalar::Num(*n),
        Json::Bool(b) => Scalar::Bool(*b),
        Json::Str(t) => Scalar::Text(t.clone()),
        _ => return None, // not a single value: the schema's check says so
    };
    parse_cell(schema, &f.ty, &v, false)?.ok()
}

/// A field's text in a locale, through its fallbacks (§15.5): the first of the locale's chain with a
/// translation, else the base.
pub fn resolve_text<T>(schema: &Resolved, locale: &str, base: Option<T>, mut text: impl FnMut(&str) -> Option<T>) -> Option<T> {
    let Some(loc) = &schema.locale else { return base };
    let own = [Str::from(locale)];
    for l in loc.chain.get(locale).map_or(&own[..], |c| c) {
        if *l == loc.base {
            return base;
        }
        if let Some(t) = text(l) {
            return Some(t);
        }
    }
    base
}
