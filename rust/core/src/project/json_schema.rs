//! JSON Schema for `json` fields (DESIGN §5.3; core's project/jsonSchema.ts): the part of it
//! that game data needs. Keywords it doesn't know are passed over, so a schema that uses them
//! checks less than it says, never more.

use super::values::{show_json, with_pattern};
use crate::json::{Json, quoted};
use crate::text::is_name;
use std::collections::HashSet;

pub struct JsonIssue {
    /// Where in the value: "" for the whole, then `.key` and `[0]`.
    pub path: String,
    pub message: String,
}

/// The JSON type of a value, as JSON Schema names it.
fn type_of(v: &Json) -> &'static str {
    match v {
        Json::Null => "null",
        Json::Bool(_) => "boolean",
        Json::Num(n) if n.fract() == 0.0 => "integer",
        Json::Num(_) => "number",
        Json::Str(_) => "string",
        Json::Arr(_) => "array",
        Json::Obj(_) => "object",
    }
}
fn article(t: &str) -> String {
    match t {
        "integer" => "a whole number".into(),
        "array" => "a list".into(),
        "object" => "an object".into(),
        "null" => "null".into(),
        "boolean" => "true or false".into(),
        "string" => "text".into(),
        t => format!("a {t}"),
    }
}
fn s_if(n: f64) -> &'static str {
    if n == 1.0 { "" } else { "s" }
}
fn key(path: &str, k: &str) -> String {
    if is_name(k) { format!("{path}.{k}") } else { format!("{path}[{}]", quoted(k)) }
}

/// Check a value against a JSON Schema: each problem once, outermost first.
pub fn check(s: &Json, v: &Json, path: &str, out: &mut Vec<JsonIssue>) {
    let mut bad = |message: String| out.push(JsonIssue { path: path.into(), message });
    if matches!(s, Json::Bool(false)) {
        return bad("isn't allowed here".into());
    }
    if s.obj().is_none() {
        return; // true, or not a schema: anything goes
    }
    let num = |k: &str| if let Some(Json::Num(n)) = s.get(k) { Some(*n) } else { None };
    let shown = |n: f64| Json::Num(n).to_string();

    if let Some(t) = s.get("type") {
        let one = std::slice::from_ref(t);
        let types: Vec<&str> = t.arr().map_or(one, |a| a).iter().filter_map(Json::str).map(|t| &**t).collect();
        let t = type_of(v);
        if !types.is_empty() && !types.iter().any(|x| *x == t || (*x == "number" && t == "integer")) {
            return bad(format!("must be {}, not {}", types.into_iter().map(article).collect::<Vec<_>>().join(" or "), show_json(v)));
        }
    }
    if let Some(e) = s.get("enum").and_then(Json::arr)
        && !e.iter().any(|x| same(x, v))
    {
        return bad(format!("must be one of {}", e.iter().map(show_json).collect::<Vec<_>>().join(", ")));
    }
    if let Some(c) = s.get("const")
        && !same(c, v)
    {
        return bad(format!("must be {}", show_json(c)));
    }
    if let Some(any) = s.get("anyOf").and_then(Json::arr).filter(|a| !a.is_empty()) {
        let mut best: Option<(usize, Vec<JsonIssue>)> = None;
        let mut passed = false;
        for x in any {
            let mut r = Vec::new();
            check(x, v, path, &mut r);
            passed |= r.is_empty();
            // The closest option's problems say the most: one of the value's own type, with fewest.
            let score = r.len() + if r.iter().any(|i| i.path == path && i.message.starts_with("must be ")) { 1000 } else { 0 };
            if best.as_ref().is_none_or(|b| score < b.0) {
                best = Some((score, r));
            }
        }
        if !passed {
            return out.extend(best.expect("an option").1);
        }
    }

    match v {
        Json::Num(n) => {
            for (k, fails, say) in [
                ("minimum", (|n, m| n < m) as fn(f64, f64) -> bool, "at least"),
                ("maximum", |n, m| n > m, "at most"),
                ("exclusiveMinimum", |n, m| n <= m, "more than"),
                ("exclusiveMaximum", |n, m| n >= m, "less than"),
            ] {
                if let Some(m) = num(k).filter(|m| fails(*n, *m)) {
                    bad(format!("must be {say} {}", shown(m)));
                }
            }
        }
        Json::Str(t) => {
            let n = t.chars().count() as f64;
            if let Some(m) = num("minLength").filter(|m| n < *m) {
                bad(format!("must be at least {} character{}", shown(m), s_if(m)));
            }
            if let Some(m) = num("maxLength").filter(|m| n > *m) {
                bad(format!("must be at most {} character{}", shown(m), s_if(m)));
            }
            if let Some(p) = s.text("pattern")
                && with_pattern(p, |re| !re.test(t)) == Some(true)
            {
                bad(format!("must match {p}"));
            }
        }
        Json::Arr(a) => {
            let n = a.len() as f64;
            if let Some(m) = num("minItems").filter(|m| n < *m) {
                bad(format!("needs at least {} item{}", shown(m), s_if(m)));
            }
            if let Some(m) = num("maxItems").filter(|m| n > *m) {
                bad(format!("allows at most {} item{}", shown(m), s_if(m)));
            }
            if matches!(s.get("uniqueItems"), Some(Json::Bool(true))) {
                let mut seen = HashSet::new();
                for x in a.iter() {
                    if !seen.insert(x.stable()) {
                        bad(format!("has {} twice, but must be unique", show_json(x)));
                    }
                }
            }
            if let Some(items) = s.get("items").filter(|i| i.arr().is_none()) {
                for (i, x) in a.iter().enumerate() {
                    check(items, x, &format!("{path}[{i}]"), out);
                }
            }
        }
        Json::Obj(o) => {
            for k in s.get("required").and_then(Json::arr).into_iter().flatten().filter_map(Json::str).filter(|k| !o.has(k)) {
                out.push(JsonIssue { path: key(path, k), message: "is required".into() });
            }
            for (k, x) in o.iter() {
                match (s.get("properties").and_then(|p| p.get(k)), s.get("additionalProperties")) {
                    (Some(p), _) => check(p, x, &key(path, k), out),
                    (None, Some(Json::Bool(false))) => out.push(JsonIssue { path: key(path, k), message: "isn't a known key".into() }),
                    (None, Some(p @ Json::Obj(_))) => check(p, x, &key(path, k), out),
                    _ => {}
                }
            }
        }
        _ => {}
    }
}

/// Equal, whatever order objects' keys are in.
fn same(a: &Json, b: &Json) -> bool {
    a.stable() == b.stable()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Each problem as "path message", "(value)" for the whole.
    fn said(schema: &str, value: &str) -> Vec<String> {
        let mut out = Vec::new();
        check(&Json::parse(schema).unwrap(), &Json::parse(value).unwrap(), "", &mut out);
        out.into_iter().map(|i| format!("{} {}", if i.path.is_empty() { "(value)" } else { &i.path }, i.message)).collect()
    }

    const DROP: &str = r#"{"type": "object", "required": ["item", "weight"], "additionalProperties": false, "properties": {
        "item": {"type": "string", "minLength": 1}, "weight": {"type": "number", "minimum": 0, "maximum": 1},
        "count": {"type": "integer"}, "tags": {"type": "array", "items": {"enum": ["rare", "boss"]}, "uniqueItems": true, "maxItems": 2}}}"#;

    #[test]
    fn passes_a_good_value() {
        assert!(said(DROP, r#"{"item": "gem", "weight": 0.5, "count": 2, "tags": ["rare"]}"#).is_empty());
    }

    #[test]
    fn names_each_problem_by_its_path() {
        assert_eq!(
            said(DROP, r#"{"item": "", "weight": 2, "count": 1.5, "tags": ["rare", "rare", "epic"], "extra": 1}"#),
            [
                ".item must be at least 1 character",
                ".weight must be at most 1",
                ".count must be a whole number, not 1.5",
                ".tags allows at most 2 items",
                r#".tags has "rare" twice, but must be unique"#,
                r#".tags[2] must be one of "rare", "boss""#,
                ".extra isn't a known key",
            ]
        );
        assert_eq!(said(DROP, "{}"), [".item is required", ".weight is required"]);
        assert_eq!(said(DROP, "[1]"), ["(value) must be an object, not [1]"]);
    }

    #[test]
    fn any_of_passes_on_any_option_and_otherwise_says_the_closest_ones_problems() {
        let s = r#"{"anyOf": [{"type": "string"}, {"type": "object", "required": ["id"]}]}"#;
        assert!(said(s, r#""a""#).is_empty());
        assert!(said(s, r#"{"id": 1}"#).is_empty());
        assert_eq!(said(s, "{}"), [".id is required"]);
    }

    #[test]
    fn ignores_what_it_doesnt_know_and_true_allows_anything() {
        assert!(said(r##"{"$ref": "#/x", "format": "email"}"##, "5").is_empty());
        assert!(said("true", "5").is_empty());
        assert_eq!(said(r#"{"properties": {"a": false}}"#, r#"{"a": 1}"#), [".a isn't allowed here"]);
    }
}
