//! One copy of each formula and format, however many cells hold it. A formula's own row is left
//! out of its text (`OWN`), and so are the other rows it names (`ROW`), kept with the cell: those
//! filled down a column are one, whether they read their own row, the one above or a table's.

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

/// Stands for the formula's own row's ID, quotes and all, as a reference names it (`"row":"…"`): never in JSON otherwise.
pub const OWN: char = '\u{1}';
/// The same for another row's.
pub const ROW: char = '\u{2}';
/// What a reference's row comes after.
const BEFORE_ROW: &str = "\"row\":";

/// A formula's JSON with the rows it names taken out, and those besides its own, each ended by `OWN`.
fn template<'a>(json: &'a str, row: &str) -> (Cow<'a, str>, String) {
    let b = json.as_bytes();
    let own = quoted(row);
    let (mut out, mut rows) = (String::new(), String::new());
    let mut from = 0;
    for i in memchr::memmem::find_iter(b, BEFORE_ROW.as_bytes()) {
        let at = i + BEFORE_ROW.len();
        if (i > 0 && b[i - 1] == b'\\') || b.get(at) != Some(&b'"') {
            continue; // inside other text, or a whole column
        }
        let n = if b[at..].starts_with(own.as_bytes()) {
            out.push_str(&json[from..at]);
            out.push(OWN);
            own.len()
        } else {
            let Some(n) = memchr::memchr2(b'"', b'\\', &b[at + 1..]) else { break };
            if b[at + 1 + n] == b'\\' {
                continue; // an ID with something escaped in it stays where it is
            }
            out.push_str(&json[from..at]);
            out.push(ROW);
            rows.push_str(&json[at + 1..at + 1 + n]);
            rows.push(OWN);
            n + 2
        };
        from = at + n;
    }
    if from == 0 {
        return (Cow::Borrowed(json), rows);
    }
    out.push_str(&json[from..]);
    (Cow::Owned(out), rows)
}

/// A formula's JSON as it's kept: shared, its own row left out, and the other rows it names apart.
pub fn formula(json: &str, row: &str) -> Result<(Arc<str>, String), String> {
    let (t, rows) = template(json, row);
    if let Some(t) = shared(&t, false) {
        return Ok((t, rows));
    }
    // Not seen before: checked, and written as JSON.stringify would.
    let canon = Json::parse(json)?.to_string();
    let (t, rows) = template(&canon, row);
    Ok((shared(&t, true).unwrap(), rows))
}

/// The rows a kept formula names besides its own, in order.
pub fn rows(rows: &str) -> impl Iterator<Item = &str> {
    rows.split_terminator(OWN)
}

/// A kept formula's JSON, on its row.
pub fn formula_json(kept: &str, others: &str, row: &str) -> String {
    let own = quoted(row);
    let mut out = String::with_capacity(kept.len() + others.len() + 16);
    let mut others = rows(others);
    let mut from = 0;
    for i in memchr::memchr2_iter(OWN as u8, ROW as u8, kept.as_bytes()) {
        out.push_str(&kept[from..i]);
        if kept.as_bytes()[i] == OWN as u8 {
            out.push_str(&own);
        } else {
            out.push('"');
            out.push_str(others.next().unwrap_or_default());
            out.push('"');
        }
        from = i + 1;
    }
    out.push_str(&kept[from..]);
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
        let ((a, none), (b, _)) = (formula(&on("r7"), "r7").unwrap(), formula(&on("r7").replace(r#""row":"r7""#, r#""row":"r8""#), "r8").unwrap());
        assert_eq!((none.as_str(), formula_json(&a, &none, "r7")), ("", on("r7")));
        assert!(Arc::ptr_eq(&a, &b)); // text that happens to be the row's ID stays
        assert!(Arc::ptr_eq(&formula(r#"{"row":"r1"}"#, "r1").unwrap().0, &formula(r#"{ "row" : "r2" }"#, "r2").unwrap().0));
        assert!(formula("{", "r1").is_err());
    }
    #[test]
    fn other_rows_are_kept_apart() {
        let on = |r: &str, above: &str| format!(r#"{{"l":{{"row":"{r}"}},"r":{{"row":"{above}","v":"\"row\":\"x\""}},"n":{{"row":null}},"q":{{"row":"a\"b"}}}}"#);
        let (a, b) = (formula(&on("r7", "r6"), "r7").unwrap(), formula(&on("r8", "r7"), "r8").unwrap());
        assert!(Arc::ptr_eq(&a.0, &b.0));
        assert_eq!(rows(&a.1).collect::<Vec<_>>(), ["r6"]);
        assert_eq!(formula_json(&a.0, &a.1, "r7"), on("r7", "r6"));
        assert_eq!(formula_json(&b.0, &b.1, "r8"), on("r8", "r7"));
    }
}
