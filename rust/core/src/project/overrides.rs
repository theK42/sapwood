//! Override columns and rows (DESIGN §15.2, §15.3; core's project/overrides.ts): a field's value
//! where a condition holds, in a column of its own (`damage@ios`), or on a row of its own for the
//! entity (`s3@clientVersion>=1.4`). The most specific that holds wins.

use super::{At, View};
use super::condition::Condition;
use super::read::{Entity, Reader, blank};
use super::values::{FieldValue, parse_cell};
use crate::json::{Json, Str};
use crate::resolve::{Field, Resolved};

#[derive(Clone)]
pub struct Override<'e> {
    /// The field's place among its type's.
    pub field: usize,
    pub def: &'e Field,
    /// As written: `ios clientVersion>=1.4`.
    pub text: Str,
    pub condition: Condition,
    /// None where it's taken away (=BLANK()) or can't be read (`error`).
    pub value: Option<FieldValue>,
    /// Written =BLANK(): the field has no value where it holds.
    pub clears: bool,
    pub error: Option<String>,
    /// Its cell holds a formula; on an override row, any of the field's does.
    pub formula: bool,
    pub at: At,
    /// A hash of the value it replaced when it was written or last confirmed (§15.4).
    pub basis: Option<Str>,
}

/// What a text is remembered as: a 64-bit hash of its UTF-16 code units, as 16 hex digits.
pub fn basis_of(text: &str) -> Str {
    let (mut a, mut b) = (0xdead_beef_u32, 0x41c6_ce57_u32);
    for c in text.encode_utf16() {
        a = (a ^ c as u32).wrapping_mul(2654435761);
        b = (b ^ c as u32).wrapping_mul(1597334677);
    }
    let mix = |x: u32, y: u32| (x ^ (x >> 16)).wrapping_mul(2246822507) ^ (y ^ (y >> 13)).wrapping_mul(3266489909);
    a = mix(a, b);
    b = mix(b, a);
    format!("{b:08x}{a:08x}").into()
}
/// What an override remembers of the value it replaced: a hash of its JSON.
pub fn value_basis(v: Option<&FieldValue>) -> Str {
    basis_of(&v.map_or(String::new(), |v| v.to_json().to_string()))
}
/// A field's base value as the text a translator works from: a list as JSON.
pub fn source_text(v: Option<&FieldValue>) -> String {
    match v {
        None => String::new(),
        Some(FieldValue::Text(t)) => t.to_string(),
        Some(v) => v.to_json().to_string(),
    }
}
/// A translation's text as the field's value: for a list of text, its list. None where that isn't a JSON list of text.
pub fn translation_value(def: &Field, text: &str) -> Option<FieldValue> {
    if def.ty.is("string") {
        return Some(FieldValue::Text(text.into()));
    }
    let j = Json::parse(text).ok()?;
    j.arr()?.iter().map(|x| x.str().map(|t| FieldValue::Text(t.clone()))).collect::<Option<_>>().map(FieldValue::List)
}

/// The override another replaces (`ios` for `ios clientVersion>=1.4`), or None: the field's own value.
pub fn replaces<'a, 'e>(all: &'a [Override<'e>], o: &Override) -> Option<&'a Override<'e>> {
    let wider: Vec<&Override> = all
        .iter()
        .filter(|x| !std::ptr::eq(*x, o) && x.def.id == o.def.id && x.error.is_none() && x.condition.contains(&o.condition) && !x.condition.same(&o.condition))
        .collect();
    wider.iter().find(|x| wider.iter().all(|y| std::ptr::eq(*y, **x) || y.condition.contains(&x.condition))).copied()
}
/// A stale override's warning text (§15.4).
pub fn stale_message(all: &[Override], o: &Override) -> String {
    let what = replaces(all, o).map_or_else(|| o.def.name.to_string(), |r| format!("{}@{}", r.def.name, r.text));
    format!("{}@{} was set over another value of {what} than it has now: check it, then edit it or confirm it still stands", o.def.name, o.text)
}
/// Whether an override was made over another value than the one it replaces now (§15.4). One with no basis never is.
pub fn is_stale(all: &[Override], base: Option<&FieldValue>, o: &Override) -> bool {
    let Some(b) = o.basis.as_ref().filter(|_| o.error.is_none()) else { return false };
    *b != value_basis(replaces(all, o).map_or(base, |r| r.value.as_ref()))
}

/// Where one field's overrides overlap, neither inside the other, with no override for where
/// both hold: each such place once, with the first pair found to hold there.
pub fn unsettled<'a, 'e>(l: &[&'a Override<'e>]) -> Vec<(&'a Override<'e>, &'a Override<'e>, Condition)> {
    let mut out: Vec<(&Override, &Override, Condition)> = Vec::new();
    for (i, a) in l.iter().enumerate() {
        for b in &l[i + 1..] {
            if a.condition.contains(&b.condition) || b.condition.contains(&a.condition) {
                continue;
            }
            if let Some(both) = a.condition.and(&b.condition)
                && !l.iter().any(|o| o.condition.same(&both))
                && !out.iter().any(|x| x.2.same(&both))
            {
                out.push((a, b, both));
            }
        }
    }
    out
}

/// An override row's condition, read, or what's wrong with it.
pub fn row_condition(schema: &Resolved, text: &str) -> Result<Condition, String> {
    if text.is_empty() {
        return Err("write where the row holds after the @, as in s3@clientVersion>=1.4".into());
    }
    if schema.dimensions.is_empty() {
        return Err("the schema has no dimensions, so an ID can't have an @ condition".into());
    }
    Condition::parse(schema, text)
}
/// Whether two of an entity's rows hold in the same place: both plain, or conditions the same.
pub fn same_row_condition(schema: &Resolved, a: Option<&str>, b: Option<&str>) -> bool {
    let (Some(a), Some(b)) = (a, b) else { return a == b };
    a == b || matches!((row_condition(schema, a), row_condition(schema, b)), (Ok(x), Ok(y)) if x.same(&y))
}

/// An entity's main row among its rows (§15.3), each given by whether it's active and its
/// condition: active ones first, its plain row, else the one whose condition holds wherever the
/// others' do, else the first.
pub fn main_row(schema: &Resolved, rows: &[(bool, Option<&str>)]) -> Option<usize> {
    let any = rows.iter().any(|r| r.0);
    let live: Vec<usize> = (0..rows.len()).filter(|&i| rows[i].0 || !any).collect();
    if let Some(&i) = live.iter().find(|&&i| rows[i].1.is_none()) {
        return Some(i);
    }
    let conds: Vec<_> = live.iter().map(|&i| row_condition(schema, rows[i].1.expect("a condition"))).collect();
    let widest = conds.iter().position(|c| c.as_ref().is_ok_and(|c| conds.iter().all(|o| o.as_ref().is_ok_and(|o| c.contains(o)))));
    live.get(widest.unwrap_or(0)).copied()
}

/// Where an entity exists (§15.3), from its rows' conditions: None where one is plain (everywhere),
/// else those no other row's holds around, as written. A wrong one counts as its own place.
pub fn rows_where(schema: &Resolved, rows: &[Option<&str>]) -> Option<Vec<String>> {
    let texts: Vec<&str> = rows.iter().copied().collect::<Option<_>>()?;
    let read: Vec<_> = texts.iter().map(|t| row_condition(schema, t)).collect();
    let mut out = Vec::new();
    for (i, x) in read.iter().enumerate() {
        let Ok(c) = x else {
            out.push(texts[i].to_string());
            continue;
        };
        // Inside another (the same: only the first of them counts).
        let inside = read.iter().enumerate().any(|(j, y)| j != i && y.as_ref().is_ok_and(|y| y.contains(c) && (!c.contains(y) || j < i)));
        if !inside {
            out.push(c.text(schema));
        }
    }
    (!rows.is_empty()).then_some(out)
}

impl<'e> Reader<'e> {
    /// The overrides in an entity's columns, in their order: blank cells, which are none, left out.
    pub fn overrides<'s>(&self, e: &Entity<'s>) -> Vec<Override<'s>> {
        let mut out = Vec::new();
        for c in &e.shape.overrides {
            let (v, formula) = self.cell(e.row, &c.col);
            let clears = blank(&v);
            if clears && !formula {
                continue;
            }
            let (mut value, mut error) = (None, None);
            match parse_cell(self.schema, &c.def.ty, &v, formula) {
                Some(Ok(v)) => value = Some(v),
                Some(Err(m)) => error = Some(m),
                None => {}
            }
            out.push(Override { field: c.field, def: c.def, text: c.text.clone(), condition: c.condition.clone(), value, clears, error, formula, at: e.cell(&c.col.id), basis: self.basis(e.row, &c.col) });
        }
        out
    }
    /// Every override an entity's rows make (§15.3): its main row's columns, then each override row's cells and columns.
    pub fn all_overrides<'s>(&self, v: &'s View<'_>, main: &'s Entity<'s>, layers: &'s [Entity<'s>]) -> Vec<Override<'s>> {
        let mut out = self.overrides(main);
        layers.iter().for_each(|r| out.extend(v.reader(r.sheet).expect("its sheet").row_layers(r)));
        out
    }
    /// The overrides an override row makes: each field it fills in, where its condition holds,
    /// and each of its override columns, where both hold. None if its condition is wrong.
    pub fn row_layers<'s>(&self, e: &Entity<'s>) -> Vec<Override<'s>> {
        let Some(Ok(c)) = e.cond.as_ref().map(|t| row_condition(self.schema, t)) else { return Vec::new() };
        let mut out = Vec::new();
        for (i, f) in e.fields.iter().enumerate() {
            let Some(col) = e.shape.cols[i].first().map(|c| &c.col) else { continue };
            let clears = f.value.is_none() && f.formula && !f.invalid;
            if f.value.is_none() && !clears && !f.invalid {
                continue;
            }
            let error = f.invalid.then(|| "it can't be read".to_string());
            let (text, basis) = (e.cond.clone().expect("a condition"), self.basis(e.row, col));
            out.push(Override { field: i, def: &e.ty.fields[i], text, condition: c.clone(), value: f.value.clone(), clears, error, formula: f.formula, at: e.cell(&col.id), basis });
        }
        for o in self.overrides(e) {
            if let Some(both) = c.and(&o.condition) {
                out.push(Override { text: both.text(self.schema).into(), condition: both, ..o });
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::basis_of;

    /// Stale marks' hash is fixed: other implementations must compute the same.
    #[test]
    fn basis_is_fixed() {
        assert_eq!([basis_of(""), basis_of("Sword"), basis_of("Épée 🗡")].map(|s| s.to_string()), ["488bdcb81aee8d83", "adb98379131d71b8", "19d67c12a983825f"]);
    }
}
