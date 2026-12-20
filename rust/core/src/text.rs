//! Text as JavaScript treats it.

use std::cmp::Ordering;

/// `a < b` as JavaScript compares strings: by UTF-16 code unit. Bytes give the same order, but
/// for the characters past U+FFFF, which UTF-16 puts before U+E000 to U+FFFF.
pub fn js_cmp(a: &str, b: &str) -> Ordering {
    let (x, y) = (a.as_bytes(), b.as_bytes());
    let Some(i) = x.iter().zip(y).position(|(p, q)| p != q) else { return x.len().cmp(&y.len()) };
    let (p, q) = (x[i], y[i]);
    if p >= 0xee && q >= 0xee && (p >= 0xf0) != (q >= 0xf0) {
        return q.cmp(&p);
    }
    p.cmp(&q)
}

/// Text sorted as JavaScript sorts it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct JsOrd(pub crate::json::Str);
impl Ord for JsOrd {
    fn cmp(&self, o: &Self) -> Ordering {
        js_cmp(&self.0, &o.0)
    }
}
impl PartialOrd for JsOrd {
    fn partial_cmp(&self, o: &Self) -> Option<Ordering> {
        Some(self.cmp(o))
    }
}

/// `\s`, and what `trim` takes off.
pub fn js_space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

/// `text.trim()`.
pub fn js_trim(s: &str) -> &str {
    s.trim_matches(js_space)
}

/// `[A-Za-z_]`
pub fn name_start(c: u8) -> bool {
    c.is_ascii_alphabetic() || c == b'_'
}
/// `\w`
pub fn name_char(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c == b'_'
}

/// The length of the name (`[A-Za-z_]\w*`) a text starts with; 0 if it starts with none.
pub fn name_len(s: &str) -> usize {
    let b = s.as_bytes();
    if b.first().is_some_and(|&c| name_start(c)) { b.iter().take_while(|&&c| name_char(c)).count() } else { 0 }
}

/// `[A-Za-z_][A-Za-z0-9_]*`, whole: what a type, field, experiment or arm may be called.
pub fn is_name(s: &str) -> bool {
    !s.is_empty() && name_len(s) == s.len()
}

// Lengths and places as JavaScript counts them, in UTF-16 units. A slice that would cut a
// character in two (an emoji's) has U+FFFD for its half: text here can't hold half of one.

/// `text.length`
pub fn units(s: &str) -> usize {
    if s.is_ascii() { s.len() } else { s.encode_utf16().count() }
}
/// `text.slice(from, to)`, for `from` and `to` 0 or more.
pub fn slice(s: &str, from: usize, to: usize) -> String {
    if s.is_ascii() {
        let to = to.min(s.len());
        return s[from.min(to)..to].to_string();
    }
    let u: Vec<u16> = s.encode_utf16().skip(from).take(to.saturating_sub(from)).collect();
    String::from_utf16_lossy(&u)
}
/// `text.indexOf(what, from)`
pub fn index_of(s: &str, what: &str, from: usize) -> Option<usize> {
    if s.is_ascii() {
        let from = from.min(s.len());
        return s[from..].find(what).map(|i| from + i);
    }
    let (s, what): (Vec<u16>, Vec<u16>) = (s.encode_utf16().collect(), what.encode_utf16().collect());
    let from = from.min(s.len());
    if what.is_empty() { Some(from) } else { s[from..].windows(what.len()).position(|w| w == what).map(|i| from + i) }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn order_is_by_utf16() {
        let mut v = vec!["\u{e000}", "😀", "a", "ab", "", "é", "\u{ffff}", "\u{d7ff}"];
        v.sort_by(|a, b| js_cmp(a, b));
        let mut w = v.clone();
        w.sort_by_key(|s| s.encode_utf16().collect::<Vec<_>>());
        assert_eq!(v, w);
        assert_eq!(v[4], "\u{d7ff}");
        assert_eq!(v[5], "😀");
    }
    #[test]
    fn trims_as_javascript() {
        assert_eq!(js_trim("\u{feff}\u{a0} a\u{85}\u{2028}"), "a\u{85}");
    }
}
