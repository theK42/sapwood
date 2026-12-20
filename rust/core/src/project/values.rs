//! What a cell holds as a field's value (DESIGN §5.3; core's project/values.ts). A cell's value
//! is the engine's: what was typed, or what a formula gave. Lists, structs, unions and json
//! fields hold JSON in one cell. This checks the shape only, "is this an int?": the field's
//! constraints, and whether a ref's target exists, are validate.rs's.

use crate::formula::js;
use crate::formula::time::{civil, duration_seconds, iso_ms, serial_ms};
use crate::formula::value::{FError, Scalar, format_number};
use crate::json::{Json, Map, Str, quoted};
use crate::resolve::{Field, FieldType, Pattern, Resolved};
use crate::text::{js_trim, slice, units};
use std::cell::RefCell;
use std::collections::HashMap;

#[derive(Clone, Debug)]
pub enum FieldValue {
    Text(Str),
    Num(f64),
    Bool(bool),
    /// An entity by its ID.
    Ref(Str),
    /// A `json` field's: any JSON, kept as it is.
    Json(Json),
    List(Vec<FieldValue>),
    /// A struct's fields, or a union's with its tag, in order.
    Object(Vec<(Str, FieldValue)>),
}

impl FieldValue {
    /// As TypeScript's core has it written by `JSON.stringify`: a ref as `{"id"}`, JSON as `{"value"}`.
    pub fn to_json(&self) -> Json {
        match self {
            FieldValue::Text(t) => t.into(),
            FieldValue::Num(n) => Json::Num(*n),
            FieldValue::Bool(b) => Json::Bool(*b),
            FieldValue::Ref(id) => crate::obj! {"id": id},
            FieldValue::Json(j) => crate::obj! {"value": j.clone()},
            FieldValue::List(l) => l.iter().map(FieldValue::to_json).collect::<Vec<_>>().into(),
            FieldValue::Object(o) => {
                let mut m = Map::new();
                o.iter().for_each(|(k, v)| m.set(k.clone(), v.to_json()));
                m.into()
            }
        }
    }
    pub fn get(&self, name: &str) -> Option<&FieldValue> {
        if let FieldValue::Object(o) = self { o.iter().find(|x| *x.0 == *name).map(|x| &x.1) } else { None }
    }
}
/// An object's field set: in its place if it's there, else last.
pub fn put(o: &mut Vec<(Str, FieldValue)>, k: &Str, v: FieldValue) {
    match o.iter_mut().find(|x| x.0 == *k) {
        Some(x) => x.1 = v,
        None => o.push((k.clone(), v)),
    }
}

pub type Parsed = Result<FieldValue, String>;

/// A pattern, read once for each thread, put to use; None if it isn't valid.
pub fn with_pattern<T>(p: &str, f: impl FnOnce(&Pattern) -> T) -> Option<T> {
    thread_local!(static READ: RefCell<HashMap<String, Option<Pattern>>> = RefCell::default());
    READ.with_borrow_mut(|m| {
        if !m.contains_key(p) {
            if m.len() > 1000 {
                m.clear();
            }
            m.insert(p.into(), Pattern::read(p).ok());
        }
        m[p].as_ref().map(f)
    })
}

pub fn error_text(e: &FError) -> String {
    match &e.detail {
        Some(d) if !d.is_empty() => format!("{} {d}", e.code.text()),
        _ => e.code.text().into(),
    }
}
fn show(v: &Scalar) -> String {
    match v {
        Scalar::Text(t) => quoted(t),
        Scalar::Num(n) => format_number(*n),
        Scalar::Bool(b) => if *b { "TRUE" } else { "FALSE" }.into(),
        Scalar::Blank => "null".into(),
        Scalar::Bad(e) => e.code.text().into(),
    }
}
fn cut(s: String) -> String {
    if units(&s) > 40 { slice(&s, 0, 40) + "…" } else { s }
}
pub fn show_json(j: &Json) -> String {
    cut(j.to_string())
}

/// One cell of a field. None for a blank one, which what's required, and defaults, deal with.
pub fn parse_cell(schema: &Resolved, ty: &FieldType, v: &Scalar, formula: bool) -> Option<Parsed> {
    Some(match v {
        Scalar::Blank => return None,
        Scalar::Text(t) if t.is_empty() => return None,
        Scalar::Bad(e) => Err(error_text(e)),
        v => parse_scalar(schema, ty, v, formula),
    })
}
fn parse_scalar(schema: &Resolved, ty: &FieldType, v: &Scalar, formula: bool) -> Parsed {
    let text = if let Scalar::Text(t) = v { Some(t) } else { None };
    Ok(match ty {
        FieldType::Enum(name) => return enum_member(schema, name, v),
        FieldType::Ref(_) => FieldValue::Ref(text.ok_or_else(|| format!("Expected an ID, got {}", show(v)))?.clone()),
        FieldType::Simple(k) => match &**k {
            "string" => FieldValue::Text(match v {
                Scalar::Text(t) => t.clone(),
                v => show(v).into(),
            }),
            "int" | "float" => return number(**k == *"int", v.num().ok_or_else(|| format!("Expected a number, got {}", show(v)))?),
            "bool" => return boolean(v),
            "datetime" => match (v, text) {
                (Scalar::Num(n), _) if formula => return serial_date(*n),
                (Scalar::Num(_), _) => return Err("Write a date as 2026-11-14 or 2026-11-14 18:00 (UTC)".into()),
                (_, Some(t)) => return datetime(t),
                _ => return Err(format!("Expected a date, got {}", show(v))),
            },
            "duration" => match (v, text) {
                (Scalar::Num(n), _) if formula => FieldValue::Num(js::round(n * 86400.0 * 1e6) / 1e6),
                (Scalar::Num(_), _) => return Err("Add a unit: 90s, 5m, 1d 2h 30m or PT1H30M".into()),
                (_, Some(t)) => return duration(t),
                _ => return Err(format!("Expected a duration, got {}", show(v))),
            },
            _ => match (v, text) {
                (_, Some(t)) => return cell_json(schema, ty, t, ""),
                (Scalar::Num(n), _) => FieldValue::Json(Json::Num(*n)),
                (v, _) => FieldValue::Json(Json::Bool(matches!(v, Scalar::Bool(true)))),
            },
        },
        _ => {
            // One cell holds JSON (§6.4, §5.6): a list is `["BlasterBolt"]`, never a bare ID.
            let hint = if matches!(ty, FieldType::List(_)) { ", such as [\"a\", \"b\"]" } else { "" };
            return cell_json(schema, ty, text.ok_or_else(|| format!("Expected JSON{hint}, got {}", show(v)))?, hint);
        }
    })
}
fn cell_json(schema: &Resolved, ty: &FieldType, text: &str, hint: &str) -> Parsed {
    let t = js_trim(text);
    let j = Json::parse(t).map_err(|_| format!("Not valid JSON{hint}: {}", cut(t.into())))?;
    parse_json(schema, ty, &j, &mut String::new())
}

/// A JSON value as a field type: a list's elements, a struct's fields, a union's variants.
/// `path` is where it is in the cell.
pub fn parse_json(schema: &Resolved, ty: &FieldType, j: &Json, path: &mut String) -> Parsed {
    let at = |path: &str, m: String| if path.is_empty() { m } else { format!("{path}: {m}") };
    let expected = |what: &str| format!("Expected {what}, got {}", show_json(j));
    let here = path.len();
    let r = match ty {
        FieldType::List(of) => {
            let Some(items) = j.arr() else { return Err(at(path, expected("a list"))) };
            let mut out = Vec::with_capacity(items.len());
            for (i, x) in items.iter().enumerate() {
                path.push_str(&format!("[{i}]"));
                out.push(parse_json(schema, of, x, path)?);
                path.truncate(here);
            }
            return Ok(FieldValue::List(out));
        }
        FieldType::Struct(name) => {
            let fields = schema.structs.get(name).ok_or_else(|| format!("Unknown struct {name}"))?;
            return struct_fields(schema, fields, j, path, None);
        }
        FieldType::Union(name) => {
            let u = schema.unions.get(name).ok_or_else(|| format!("Unknown union {name}"))?;
            if j.obj().is_none() {
                return Err(at(path, expected(&format!("an object with \"{}\"", u.discriminator))));
            }
            let tag = j.get(&u.discriminator);
            let Some(v) = tag.and_then(Json::str).and_then(|t| u.variants.iter().find(|v| *v == t)) else {
                let not = tag.map_or(String::new(), |t| format!(", not {}", show_json(t)));
                let of: Vec<&str> = u.variants.iter().map(|v| &**v).collect();
                return Err(at(path, format!("\"{}\" must be one of {}{not}", u.discriminator, of.join(", "))));
            };
            // The schema reports a variant that isn't there too.
            let fields = schema.structs.get(v).ok_or_else(|| format!("Unknown struct {v}, a variant of {name}"))?;
            return struct_fields(schema, fields, j, path, Some((&u.discriminator, v)));
        }
        FieldType::Enum(name) => match j {
            Json::Str(t) => enum_member(schema, name, &Scalar::Text(t.clone())),
            _ => Err(expected("a member name")),
        },
        FieldType::Ref(_) => j.str().filter(|t| !t.is_empty()).map(|t| FieldValue::Ref(t.clone())).ok_or_else(|| expected("an ID")),
        FieldType::Simple(k) => match (&**k, j) {
            ("string", Json::Str(t)) => Ok(FieldValue::Text(t.clone())),
            ("string", _) => Err(expected("text")),
            ("int" | "float", Json::Num(n)) => number(**k == *"int", *n),
            ("int" | "float", _) => Err(expected("a number")),
            ("bool", Json::Bool(b)) => Ok(FieldValue::Bool(*b)),
            ("bool", _) => Err(expected("true or false")),
            ("datetime", Json::Str(t)) => datetime(t),
            ("datetime", _) => Err(expected("a date")),
            ("duration", Json::Num(n)) => Ok(FieldValue::Num(*n)), // inside JSON, durations are seconds, as exported
            ("duration", Json::Str(t)) => duration(t),
            ("duration", _) => Err(expected("a duration")),
            _ => Ok(FieldValue::Json(j.clone())),
        },
    };
    r.map_err(|m| at(path, m))
}

fn struct_fields(schema: &Resolved, fields: &[Field], j: &Json, path: &mut String, tag: Option<(&Str, &Str)>) -> Parsed {
    let here = path.len();
    let before = |path: &str| if path.is_empty() { String::new() } else { format!("{path}: ") };
    let Some(o) = j.obj() else { return Err(format!("{}Expected an object, got {}", before(path), show_json(j))) };
    let mut out: Vec<(Str, FieldValue)> = tag.iter().map(|t| (t.0.clone(), FieldValue::Text(t.1.clone()))).collect();
    let known = |k: &Str| tag.is_some_and(|t| t.0 == k) || fields.iter().any(|f| f.name == *k);
    if let Some((k, _)) = o.iter().find(|x| !known(x.0)) {
        return Err(format!("{}Unknown field \"{k}\"", before(path)));
    }
    for f in fields {
        let Some(x) = o.get(&f.name).filter(|x| !matches!(x, Json::Null)) else { continue }; // what's required is validation's
        if here > 0 {
            path.push('.');
        }
        path.push_str(&f.name);
        let v = parse_json(schema, &f.ty, x, path)?;
        path.truncate(here);
        put(&mut out, &f.name, v);
    }
    Ok(FieldValue::Object(out))
}

// ------------------------------------------------------------ scalars

fn number(whole: bool, v: f64) -> Parsed {
    if !whole || !v.is_finite() {
        return Ok(FieldValue::Num(v)); // `finite` is a constraint, checked by validation
    }
    // A whole result of a formula counts (3.0); noise from arithmetic is let pass.
    let r = js::round(v);
    if (v - r).abs() > 1e-9 {
        return Err(format!("Expected a whole number, got {}", format_number(v)));
    }
    if r.abs() > 9_007_199_254_740_991.0 {
        return Err(format!("{} is outside the int range (±2^53)", format_number(v)));
    }
    Ok(FieldValue::Num(r))
}
fn boolean(v: &Scalar) -> Parsed {
    let b = match v {
        Scalar::Bool(b) => Some(*b),
        Scalar::Num(n) => [(0.0, false), (1.0, true)].into_iter().find(|x| x.0 == *n).map(|x| x.1),
        Scalar::Text(t) => match &*js_trim(t).to_lowercase() {
            "true" | "1" | "yes" => Some(true),
            "false" | "0" | "no" => Some(false),
            _ => None,
        },
        _ => None,
    };
    b.map(FieldValue::Bool).ok_or_else(|| format!("Expected TRUE or FALSE, got {}", show(v)))
}
fn enum_member(schema: &Resolved, name: &Str, v: &Scalar) -> Parsed {
    let members = schema.enums.get(name).ok_or_else(|| format!("Unknown enum {name}"))?;
    let text: Str = match v {
        Scalar::Text(t) => t.clone(),
        Scalar::Bool(b) => b.to_string().into(),
        v => show(v).into(),
    };
    if let Some(m) = members.iter().find(|m| **m == text) {
        return Ok(FieldValue::Text(m.clone()));
    }
    let low = text.to_lowercase();
    Err(match members.iter().find(|m| m.to_lowercase() == low) {
        Some(near) => format!("\"{text}\" isn't a {name} (did you mean \"{near}\"?)"),
        None => format!("\"{text}\" isn't a {name}: use {}", members.iter().map(|m| &**m).collect::<Vec<_>>().join(", ")),
    })
}

// ------------------------------------------------------------ time (UTC everywhere, §5.3)

/// UTC milliseconds as the ISO text Sapwood stores: `2026-11-14T18:00:00Z`.
pub fn iso_text(ms: f64) -> String {
    let day = (ms / 86_400_000.0).floor();
    let left = (ms - day * 86_400_000.0) as u64;
    let (y, m, d) = civil(day as i64);
    let year = if (0..=9999).contains(&y) { format!("{y:04}") } else { format!("{}{:06}", if y < 0 { '-' } else { '+' }, y.abs()) };
    let (secs, milli) = (left / 1000, left % 1000);
    let frac = if milli == 0 { String::new() } else { format!(".{milli:03}") };
    format!("{year}-{m:02}-{d:02}T{:02}:{:02}:{:02}{frac}Z", secs / 3600, secs / 60 % 60, secs % 60)
}
/// An ISO 8601 date or date-time, no offset meaning UTC, as UTC.
pub fn datetime(text: &str) -> Parsed {
    if let Some(ms) = iso_ms(text) {
        return Ok(FieldValue::Text(iso_text(ms).into()));
    }
    let b = js_trim(text).as_bytes();
    let looks = b.len() >= 10 && b[..10].iter().enumerate().all(|(i, c)| if i == 4 || i == 7 { *c == b'-' } else { c.is_ascii_digit() });
    Err(if looks { format!("\"{text}\" isn't a real date") } else { format!("\"{text}\" isn't a date: write 2026-11-14, 2026-11-14 18:00, or with an offset (+02:00)") })
}
/// A formula's number as a date: one that could be written as a date, so from year 100 to 9999.
fn serial_date(v: f64) -> Parsed {
    let iso = if v.abs() < 1e7 { iso_text(serial_ms(v)) } else { String::new() };
    if iso_ms(&iso).is_none() { Err(format!("{} isn't a date: dates go from year 100 to 9999", format_number(v))) } else { Ok(FieldValue::Text(iso.into())) }
}
/// `1d 2h 30m`, `90s`, `1.5h`, `250ms` or ISO 8601 `PT1H30M`, in seconds.
pub fn duration(text: &str) -> Parsed {
    duration_seconds(text).map(FieldValue::Num).ok_or_else(|| format!("\"{text}\" isn't a duration: write 90s, 5m, 1d 2h 30m or PT1H30M"))
}
