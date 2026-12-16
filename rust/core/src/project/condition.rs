//! Conditions (DESIGN §15.2; core's schema/condition.ts): where an override holds, or where an
//! entity exists. Written as dimension values and bounds, separated by spaces: `ios`,
//! `clientVersion>=1.4`, `ios clientVersion>=1.4`. Every part must hold; no part is everywhere.

use crate::json::Str;
use crate::resolve::{Dimension, Resolved};
use crate::text::{js_space, name_len};

/// A range of an ordered dimension, as places in its values: from `from` on, before `until`.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Range {
    pub from: Option<usize>,
    pub until: Option<usize>,
}
impl Range {
    fn bounded(self) -> bool {
        self.from.is_some() || self.until.is_some()
    }
}

/// Dimensions by name, in the order they were come to.
#[derive(Clone, Debug, Default)]
pub struct Condition {
    /// For each unordered dimension it names, the value.
    pub is: Vec<(Str, Str)>,
    /// For each ordered dimension it bounds, the range.
    pub ranges: Vec<(Str, Range)>,
}

fn get<'a, T>(l: &'a [(Str, T)], k: &str) -> Option<&'a T> {
    l.iter().find(|x| *x.0 == *k).map(|x| &x.1)
}
fn put<T>(l: &mut Vec<(Str, T)>, k: &Str, v: T) {
    match l.iter_mut().find(|x| x.0 == *k) {
        Some(x) => x.1 = v,
        None => l.push((k.clone(), v)),
    }
}

fn named<'a>(schema: &'a Resolved, name: &str) -> Option<&'a Dimension> {
    schema.dimensions.iter().find(|d| *d.name == *name)
}
fn ordered(schema: &Resolved) -> Vec<&Dimension> {
    schema.dimensions.iter().filter(|d| d.ordered).collect()
}
fn shown(v: Option<&Str>) -> &str {
    v.map_or("undefined", |v| v)
}
fn list<'a>(v: impl IntoIterator<Item = &'a Str>) -> String {
    v.into_iter().map(|s| &**s).collect::<Vec<_>>().join(", ")
}

/// `clientVersion>=1.4`, for a message: the schema's first ordered dimension, with its newest value.
fn bound_example(schema: &Resolved) -> String {
    match ordered(schema).first() {
        Some(d) => format!("{}>={}", d.name, d.values.last().map_or("1.4", |v| v)),
        None => "clientVersion>=1.4".into(),
    }
}

/// A bound: `clientVersion>=1.4` as its name (maybe none), its sign and its value.
fn bound(part: &str) -> Option<(&str, &str, &str)> {
    let n = name_len(part);
    let rest = &part[n..];
    let op = [">=", "≥", "<"].into_iter().find(|o| rest.starts_with(o))?;
    Some((&part[..n], op, &rest[op.len()..]))
}

impl Condition {
    /// Read a condition, or say what's wrong with it.
    pub fn parse(schema: &Resolved, text: &str) -> Result<Condition, String> {
        let mut out = Condition::default();
        for part in text.split(js_space).filter(|p| !p.is_empty()) {
            if let Some((name, op, value)) = bound(part) {
                let (dim, at) = read_bound(schema, part, name, op, value)?;
                let mut r = get(&out.ranges, name).copied().unwrap_or_default();
                let less = op == "<";
                let end = if less { &mut r.until } else { &mut r.from };
                if end.is_some() {
                    return Err(format!("{part}: there's already a {name}{} bound", if less { "<" } else { ">=" }));
                }
                *end = Some(at);
                put(&mut out.ranges, &dim.name, r);
                continue;
            }
            if part.contains(['<', '>', '=', '≤', '≥']) {
                return Err(format!("{part}: a bound is >= (from a value on) or < (before it), after the dimension's name, with no spaces: {}", bound_example(schema)));
            }
            let Some(&at) = schema.dimension_of.get(part) else { return Err(no_value(schema, part)) };
            let dim = &schema.dimensions[at];
            if let Some(had) = get(&out.is, &dim.name) {
                return Err(format!("{had} and {part} are both {}s: a condition holds for one of each", dim.name));
            }
            out.is.push((dim.name.clone(), part.into()));
        }
        for (name, r) in &out.ranges {
            if let Range { from: Some(a), until: Some(b) } = *r
                && a >= b
            {
                let d = named(schema, name).expect("its dimension");
                return Err(format!("{name}>={} {name}<{} is never: the range is empty", d.values[a], d.values[b]));
            }
        }
        Ok(out)
    }

    /// As it's written: values in the schema's order of dimensions, then the bounds, each lower one first.
    pub fn text(&self, schema: &Resolved) -> String {
        let mut parts: Vec<String> = schema.dimensions.iter().filter_map(|d| get(&self.is, &d.name)).map(|v| v.to_string()).collect();
        for d in &schema.dimensions {
            let r = get(&self.ranges, &d.name).copied().unwrap_or_default();
            parts.extend(r.from.map(|i| format!("{}>={}", d.name, shown(d.values.get_index(i)))));
            parts.extend(r.until.map(|i| format!("{}<{}", d.name, shown(d.values.get_index(i)))));
        }
        parts.join(" ")
    }

    pub fn everywhere(&self) -> bool {
        self.is.is_empty() && !self.ranges.iter().any(|r| r.1.bounded())
    }
    /// Whether it holds in every context where `inner` does.
    pub fn contains(&self, inner: &Condition) -> bool {
        self.is.iter().all(|(d, v)| get(&inner.is, d) == Some(v))
            && self.ranges.iter().all(|(d, o)| {
                let i = get(&inner.ranges, d).copied().unwrap_or_default();
                o.from.is_none_or(|a| i.from.is_some_and(|b| b >= a)) && o.until.is_none_or(|a| i.until.is_some_and(|b| b <= a))
            })
    }
    pub fn same(&self, o: &Condition) -> bool {
        self.contains(o) && o.contains(self)
    }
    /// Where both hold, or None where they never do together.
    pub fn and(&self, o: &Condition) -> Option<Condition> {
        let mut out = Condition { is: self.is.clone(), ranges: Vec::new() };
        for (d, v) in &o.is {
            if get(&out.is, d).is_some_and(|x| x != v) {
                return None;
            }
            put(&mut out.is, d, v.clone());
        }
        let both = self.ranges.iter().chain(o.ranges.iter().filter(|r| get(&self.ranges, &r.0).is_none()));
        for (d, _) in both {
            let (x, y) = (get(&self.ranges, d).copied().unwrap_or_default(), get(&o.ranges, d).copied().unwrap_or_default());
            let r = Range { from: x.from.max(y.from), until: [x.until, y.until].into_iter().flatten().min() };
            if let Range { from: Some(a), until: Some(b) } = r
                && a >= b
            {
                return None;
            }
            if r.bounded() {
                out.ranges.push((d.clone(), r));
            }
        }
        Some(out)
    }

    /// Where it holds only for deprecated values of a dimension (§15.8), those values, as in
    /// "android" or "clientVersion 1.0 and 1.4", and whether they're several.
    pub fn only_deprecated(&self, schema: &Resolved) -> Option<String> {
        for d in schema.dimensions.iter().filter(|d| !d.deprecated.is_empty()) {
            if let Some(v) = get(&self.is, &d.name)
                && d.deprecated.contains(v)
            {
                return Some(v.to_string());
            }
            let Some(r) = get(&self.ranges, &d.name) else { continue };
            let (from, until) = (r.from.unwrap_or(0), r.until.unwrap_or(d.values.len()));
            let held: Vec<&str> = d.values.iter().take(until).skip(from).map(|v| &**v).collect();
            if !held.is_empty() && held.iter().all(|v| d.deprecated.contains(*v)) {
                return Some(format!("{} {}", d.name, held.join(if held.len() == 2 { " and " } else { ", " })));
            }
        }
        None
    }

    fn with_range(&self, d: &Str, r: Range) -> Condition {
        let mut out = self.clone();
        if r.bounded() { put(&mut out.ranges, d, r) } else { out.ranges.retain(|x| x.0 != *d) }
        out
    }
    /// Where it holds but none of `by` does, as one condition (the first found), or None where
    /// they cover it all. Split by the dimensions' values and the bounds the others name, so a
    /// region covered by several together (ios, android and switch) is covered.
    pub fn uncovered(&self, schema: &Resolved, by: &[Condition]) -> Option<Condition> {
        let mut live = Vec::new();
        for x in by.iter().filter_map(|b| self.and(b)) {
            if x.contains(self) {
                return None;
            }
            live.push(x);
        }
        // Each one left is narrower than the region somewhere: split it there.
        let Some(b) = live.first() else { return Some(self.clone()) };
        for (d, v) in &b.is {
            if get(&self.is, d).is_some() {
                continue;
            }
            let Some(dim) = named(schema, d) else { continue };
            return std::iter::once(v).chain(dim.values.iter().filter(|y| *y != v)).find_map(|x| {
                let mut part = self.clone();
                part.is.push((d.clone(), x.clone()));
                part.uncovered(schema, &live)
            });
        }
        for (d, br) in &b.ranges {
            let r = get(&self.ranges, d).copied().unwrap_or_default();
            let from = br.from.filter(|b| r.from.is_none_or(|a| *b > a));
            let Some(cut) = from.or(br.until.filter(|b| r.until.is_none_or(|a| *b < a))) else { continue };
            let below = self.with_range(d, Range { until: Some(cut), ..r });
            let above = self.with_range(d, Range { from: Some(cut), ..r });
            return below.uncovered(schema, &live).or_else(|| above.uncovered(schema, &live));
        }
        Some(self.clone()) // can't be: b is inside the region and narrower
    }
}

/// The dimension a bound names, and the place of its value there.
fn read_bound<'a>(schema: &'a Resolved, part: &str, name: &str, op: &str, value: &str) -> Result<(&'a Dimension, usize), String> {
    if name.is_empty() {
        let dims = ordered(schema);
        let which = dims.iter().find(|d| value.is_empty() || d.values.contains(value)).or(dims.first());
        return Err(match which {
            None => format!("{part}: the schema has no ordered dimension, such as clientVersion, for it to bound"),
            Some(d) => format!("{part}: name the dimension it bounds, as in {}{op}{}", d.name, if value.is_empty() { shown(d.values.last()) } else { value }),
        });
    }
    let Some(dim) = named(schema, name) else {
        if name == "locale" && schema.locale.is_some() {
            return Err(format!("{part}: locales aren't ordered"));
        }
        let dims = ordered(schema);
        let has = match dims.len() {
            0 => String::new(),
            n => format!(": its ordered {} {}", if n == 1 { "one is" } else { "ones are" }, list(dims.iter().map(|d| &d.name))),
        };
        return Err(format!("{part}: the schema has no {name} dimension{has}"));
    };
    if !dim.ordered {
        return Err(format!("{part}: {name} isn't ordered, so it has no ranges: name one of its values, as in {}", shown(dim.values.first())));
    }
    if value.is_empty() {
        return Err(format!("{part}: name a {name}, as in {name}{op}{}", shown(dim.values.last())));
    }
    dim.values.get_index_of(value).map(|at| (dim, at)).ok_or_else(|| {
        if dim.retired.iter().any(|r| **r == *value) { format!("{name} {value} is retired: it's no longer shipped") } else { format!("\"{value}\" isn't a {name}: it's one of {}", list(&dim.values)) }
    })
}

/// What's wrong with a part of a condition that's no dimension's value.
fn no_value(schema: &Resolved, part: &str) -> String {
    match named(schema, part) {
        Some(d) if d.ordered => return format!("{part}: give it a bound, with no spaces, as in {part}>={}", shown(d.values.last())),
        Some(d) => return format!("{part} is a dimension: name one of its values, as in {}", shown(d.values.first())),
        None => {}
    }
    if let Some(d) = schema.dimensions.iter().find(|d| d.retired.iter().any(|r| **r == *part)) {
        return format!("{part} is retired from {}: it's no longer shipped", d.name);
    }
    if let Some(d) = ordered(schema).into_iter().find(|d| d.values.contains(part)) {
        return format!("{part}: say {}>={part} for from {part} on, or {}<{part} for before it", d.name, d.name);
    }
    if schema.locale.as_ref().is_some_and(|l| l.values.iter().any(|v| **v == *part)) {
        return format!("{part} is a locale: a translation is a column, as in displayName@{part}");
    }
    let known: Vec<&Str> = schema.dimensions.iter().filter(|d| !d.ordered).flat_map(|d| &d.values).collect();
    let tries = if known.is_empty() { String::new() } else { format!(": try {}", list(known.iter().copied())) };
    let locale = schema.locale.as_ref().and_then(|l| l.others.first());
    let locale = locale.map_or(String::new(), |l| format!("{} a locale, such as {l}", if known.is_empty() { ":" } else { ", or" }));
    format!("\"{part}\" isn't a value of any dimension{tries}{locale}")
}
