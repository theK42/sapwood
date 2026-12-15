//! One copy of each formula and format, however many cells hold it. A formula's own row is left
//! out of its text (`OWN`), so those filled down a column are one.

use crate::axis::hash;
use crate::json::{Json, quoted};
use hashbrown::HashTable;
use std::borrow::Cow;
use std::sync::{Arc, LazyLock, Mutex, Weak};

const SHARDS: usize = 64;
struct Shard {
    table: HashTable<(u64, Weak<str>)>,
    sweep_at: usize,
}
static SHARED: LazyLock<Vec<Mutex<Shard>>> = LazyLock::new(|| (0..SHARDS).map(|_| Mutex::new(Shard { table: HashTable::new(), sweep_at: 1024 })).collect());

/// The shared copy of a text, if there is one; `make`: a new one, if not.
fn shared(text: &str, make: bool) -> Option<Arc<str>> {
    let h = hash(text);
    let mut s = SHARED[(h >> 57) as usize % SHARDS].lock().unwrap_or_else(|e| e.into_inner());
    if let Some((_, w)) = s.table.find(h, |(k, w)| *k == h && w.upgrade().is_some_and(|t| *t == *text)) {
        return w.upgrade();
    }
    if !make {
        return None;
    }
    if s.table.len() >= s.sweep_at {
        s.table.retain(|(_, w)| w.strong_count() > 0);
        s.sweep_at = (s.table.len() * 2).max(1024);
    }
    let t: Arc<str> = text.into();
    s.table.insert_unique(h, (h, Arc::downgrade(&t)), |(k, _)| *k);
    Some(t)
}

/// Stands for the formula's own row ID, quotes and all: never in JSON otherwise.
pub const OWN: char = '\u{1}';

fn template<'a>(json: &'a str, row: &str) -> Cow<'a, str> {
    let own = quoted(row);
    let mut out = String::new();
    let mut from = 0;
    for i in memchr::memmem::find_iter(json.as_bytes(), own.as_bytes()) {
        if i > 0 && json.as_bytes()[i - 1] == b'\\' {
            continue; // an escaped quote, inside some other text
        }
        out.push_str(&json[from..i]);
        out.push(OWN);
        from = i + own.len();
    }
    if from == 0 {
        return Cow::Borrowed(json);
    }
    out.push_str(&json[from..]);
    Cow::Owned(out)
}

/// A formula's JSON as it's kept: shared, its own row left out.
pub fn formula(json: &str, row: &str) -> Result<Arc<str>, String> {
    if let Some(t) = shared(&template(json, row), false) {
        return Ok(t);
    }
    // Not seen before: checked, and written as JSON.stringify would.
    let canon = Json::parse(json)?.to_string();
    Ok(shared(&template(&canon, row), true).unwrap())
}

/// A kept formula's JSON, on its row.
pub fn formula_json(kept: &str, row: &str) -> String {
    let own = quoted(row);
    let mut out = String::with_capacity(kept.len() + 16);
    for (i, part) in kept.split(OWN).enumerate() {
        if i > 0 {
            out.push_str(&own);
        }
        out.push_str(part);
    }
    out
}

/// A format's JSON, shared.
pub fn format(json: &str) -> Result<Arc<str>, String> {
    if let Some(t) = shared(json, false) {
        return Ok(t);
    }
    Ok(shared(&Json::parse(json)?.to_string(), true).unwrap())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn own_row_goes_and_comes_back() {
        let on = |r: &str| format!(r#"{{"k":"ref","row":"{r}","x":["{r}","{r}0","\"{r}"]}}"#);
        let (a, b) = (formula(&on("r7"), "r7").unwrap(), formula(&on("r7").replace("\"r7\"", "\"r8\""), "r8").unwrap());
        assert!(Arc::ptr_eq(&formula(&on("r7"), "r7").unwrap(), &a));
        assert_eq!(formula_json(&a, "r7"), on("r7"));
        assert!(!Arc::ptr_eq(&a, &b)); // "r70" and the text's own r7 differ between the rows
        assert!(Arc::ptr_eq(&formula(r#"{"row":"r1"}"#, "r1").unwrap(), &formula(r#"{ "row" : "r2" }"#, "r2").unwrap()));
        assert!(formula("{", "r1").is_err());
    }
}
