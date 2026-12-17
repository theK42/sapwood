//! JSON as JavaScript has it: objects keep the order their keys were written in (but keys that
//! are array indexes come first, in order, as in any JavaScript object), numbers are f64 and are
//! written as `JSON.stringify` writes them.
//!
//! Values are cheap to copy (lists and objects are shared until changed), so a schema, which is
//! kept as JSON, can be changed a little without copying it all.

use std::borrow::Cow;
use std::sync::Arc;

pub type Str = Arc<str>;

#[derive(Clone, Debug)]
pub enum Json {
    Null,
    Bool(bool),
    Num(f64),
    Str(Str),
    Arr(Arc<Vec<Json>>),
    Obj(Arc<Map>),
}

#[derive(Clone, Debug, Default)]
pub struct Map(Vec<(Str, Json)>);

/// A key JavaScript counts as an array index, and so puts before the others, in order.
pub fn array_index(k: &str) -> Option<u32> {
    let b = k.as_bytes();
    if b.is_empty() || b.len() > 10 || !b.iter().all(u8::is_ascii_digit) || (b[0] == b'0' && b.len() > 1) {
        return None;
    }
    k.parse::<u32>().ok().filter(|&n| n != u32::MAX)
}

impl Map {
    pub fn new() -> Map {
        Map(Vec::new())
    }
    pub fn get(&self, k: &str) -> Option<&Json> {
        self.0.iter().find(|(x, _)| **x == *k).map(|(_, v)| v)
    }
    pub fn has(&self, k: &str) -> bool {
        self.get(k).is_some()
    }
    /// Set a key: in its place if it's there, else last (or by number, for an array index).
    pub fn set(&mut self, k: impl Into<Str>, v: Json) {
        let k = k.into();
        if let Some(e) = self.0.iter_mut().find(|(x, _)| *x == k) {
            e.1 = v;
            return;
        }
        let at = match array_index(&k) {
            Some(n) => self.0.iter().position(|(x, _)| array_index(x).is_none_or(|m| m > n)).unwrap_or(self.0.len()),
            None => self.0.len(),
        };
        self.0.insert(at, (k, v));
    }
    pub fn get_mut(&mut self, k: &str) -> Option<&mut Json> {
        self.0.iter_mut().find(|(x, _)| **x == *k).map(|(_, v)| v)
    }
    pub fn remove(&mut self, k: &str) {
        self.0.retain(|(x, _)| **x != *k);
    }
    pub fn iter(&self) -> impl Iterator<Item = (&Str, &Json)> {
        self.0.iter().map(|(k, v)| (k, v))
    }
    pub fn len(&self) -> usize {
        self.0.len()
    }
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

/// Of keys that differ, in the order an object has them: that isn't checked, so a great many are quick.
impl FromIterator<(Str, Json)> for Map {
    fn from_iter<I: IntoIterator<Item = (Str, Json)>>(l: I) -> Map {
        Map(l.into_iter().collect())
    }
}

/// An object from its keys and values.
#[macro_export]
macro_rules! obj {
    ($($k:literal : $v:expr),* $(,)?) => {{
        #[allow(unused_mut)]
        let mut m = $crate::json::Map::new();
        $(m.set($k, $crate::json::Json::from($v));)*
        $crate::json::Json::Obj(std::sync::Arc::new(m))
    }};
}

impl From<&str> for Json {
    fn from(s: &str) -> Json {
        Json::Str(s.into())
    }
}
impl From<String> for Json {
    fn from(s: String) -> Json {
        Json::Str(s.into())
    }
}
impl From<&Str> for Json {
    fn from(s: &Str) -> Json {
        Json::Str(s.clone())
    }
}
impl From<Str> for Json {
    fn from(s: Str) -> Json {
        Json::Str(s)
    }
}
impl From<bool> for Json {
    fn from(b: bool) -> Json {
        Json::Bool(b)
    }
}
impl From<f64> for Json {
    fn from(n: f64) -> Json {
        Json::Num(n)
    }
}
impl From<usize> for Json {
    fn from(n: usize) -> Json {
        Json::Num(n as f64)
    }
}
impl From<Vec<Json>> for Json {
    fn from(v: Vec<Json>) -> Json {
        Json::Arr(Arc::new(v))
    }
}
impl From<Map> for Json {
    fn from(m: Map) -> Json {
        Json::Obj(Arc::new(m))
    }
}
/// None is null.
impl<T: Into<Json>> From<Option<T>> for Json {
    fn from(v: Option<T>) -> Json {
        v.map_or(Json::Null, Into::into)
    }
}
impl From<&[Str]> for Json {
    fn from(v: &[Str]) -> Json {
        v.iter().map(Json::from).collect::<Vec<_>>().into()
    }
}

impl Json {
    pub fn str(&self) -> Option<&Str> {
        if let Json::Str(s) = self { Some(s) } else { None }
    }
    pub fn arr(&self) -> Option<&Vec<Json>> {
        if let Json::Arr(a) = self { Some(a) } else { None }
    }
    pub fn obj(&self) -> Option<&Map> {
        if let Json::Obj(o) = self { Some(o) } else { None }
    }
    /// A property of an object; None for anything else.
    pub fn get(&self, k: &str) -> Option<&Json> {
        self.obj()?.get(k)
    }
    /// A property holding text.
    pub fn text(&self, k: &str) -> Option<&Str> {
        self.get(k)?.str()
    }
    /// An object with one property set.
    pub fn with(&self, k: &str, v: Json) -> Json {
        let mut m = self.obj().cloned().unwrap_or_default();
        m.set(k, v);
        m.into()
    }

    /// The same value, whatever order objects' keys are in: equal `stable()` texts.
    pub fn same(&self, o: &Json) -> bool {
        match (self, o) {
            (Json::Null, Json::Null) => true,
            (Json::Bool(a), Json::Bool(b)) => a == b,
            (Json::Num(a), Json::Num(b)) => a == b || (!a.is_finite() && !b.is_finite()),
            (Json::Str(a), Json::Str(b)) => a == b,
            (Json::Arr(a), Json::Arr(b)) => Arc::ptr_eq(a, b) || (a.len() == b.len() && a.iter().zip(b.iter()).all(|(x, y)| x.same(y))),
            (Json::Obj(a), Json::Obj(b)) => Arc::ptr_eq(a, b) || (a.len() == b.len() && a.iter().all(|(k, v)| b.get(k).is_some_and(|w| v.same(w)))),
            _ => false,
        }
    }

    /// As `JSON.stringify` writes it.
    pub fn write(&self, out: &mut String) {
        self.put(out, false);
    }
    /// As `JSON.stringify(value, null, 2)` writes it, each line after the first indented this far.
    pub fn pretty(&self, indent: usize, out: &mut String) {
        let line = |out: &mut String, n: usize| {
            out.push('\n');
            out.extend(std::iter::repeat_n(' ', n));
        };
        match self {
            Json::Arr(a) if !a.is_empty() => {
                for (i, x) in a.iter().enumerate() {
                    out.push(if i == 0 { '[' } else { ',' });
                    line(out, indent + 2);
                    x.pretty(indent + 2, out);
                }
                line(out, indent);
                out.push(']');
            }
            Json::Obj(o) if !o.is_empty() => {
                for (i, (k, v)) in o.iter().enumerate() {
                    out.push(if i == 0 { '{' } else { ',' });
                    line(out, indent + 2);
                    write_str(k, out);
                    out.push_str(": ");
                    v.pretty(indent + 2, out);
                }
                line(out, indent);
                out.push('}');
            }
            _ => self.write(out),
        }
    }
    /// With objects' keys sorted, so equal values give equal text (core's `stableJson`).
    pub fn stable(&self) -> String {
        let mut s = String::new();
        self.put(&mut s, true);
        s
    }
    fn put(&self, out: &mut String, sorted: bool) {
        match self {
            Json::Null => out.push_str("null"),
            Json::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
            Json::Num(n) => write_num(*n, out),
            Json::Str(s) => write_str(s, out),
            Json::Arr(a) => {
                out.push('[');
                for (i, x) in a.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    x.put(out, sorted);
                }
                out.push(']');
            }
            Json::Obj(o) => {
                out.push('{');
                let mut each = |i: usize, k: &Str, v: &Json| {
                    if i > 0 {
                        out.push(',');
                    }
                    write_str(k, out);
                    out.push(':');
                    v.put(out, sorted);
                };
                if sorted {
                    let mut es: Vec<_> = o.iter().collect();
                    es.sort_by(|a, b| crate::text::js_cmp(a.0, b.0));
                    es.into_iter().enumerate().for_each(|(i, (k, v))| each(i, k, v));
                } else {
                    o.iter().enumerate().for_each(|(i, (k, v))| each(i, k, v));
                }
                out.push('}');
            }
        }
    }

    pub fn parse(text: &str) -> Result<Json, String> {
        let mut p = Parser::new(text);
        let v = p.value()?;
        p.end()?;
        Ok(v)
    }
}

impl std::fmt::Display for Json {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let mut s = String::new();
        self.write(&mut s);
        f.write_str(&s)
    }
}

pub fn write_num(n: f64, out: &mut String) {
    if n.is_finite() { out.push_str(ryu_js::Buffer::new().format_finite(n)) } else { out.push_str("null") }
}

pub fn write_str(s: &str, out: &mut String) {
    out.push('"');
    let b = s.as_bytes();
    let mut from = 0;
    for (i, &c) in b.iter().enumerate() {
        if c >= 0x20 && c != b'"' && c != b'\\' {
            continue;
        }
        out.push_str(&s[from..i]);
        from = i + 1;
        match c {
            b'"' => out.push_str("\\\""),
            b'\\' => out.push_str("\\\\"),
            b'\n' => out.push_str("\\n"),
            b'\r' => out.push_str("\\r"),
            b'\t' => out.push_str("\\t"),
            8 => out.push_str("\\b"),
            12 => out.push_str("\\f"),
            _ => {
                use std::fmt::Write;
                write!(out, "\\u{c:04x}").unwrap();
            }
        }
    }
    out.push_str(&s[from..]);
    out.push('"');
}

pub fn quoted(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    write_str(s, &mut out);
    out
}

/// Deeper than any formula 8,192 characters long can nest, and well within a thread's stack.
const MAX_DEPTH: u32 = 10_000;

/// What half of a surrogate pair becomes, which JavaScript's text can hold and Rust's can't (core's text.ts).
const LONE: char = '\u{fffd}';

/// Reads JSON a token at a time, so a large line can be read without a value being made of it.
pub struct Parser<'a> {
    text: &'a str,
    pub at: usize,
    depth: u32,
}

impl<'a> Parser<'a> {
    pub fn new(text: &'a str) -> Parser<'a> {
        Parser { text, at: 0, depth: 0 }
    }
    pub fn fail<T>(&self, what: &str) -> Result<T, String> {
        Err(format!("{what} at position {}", self.at))
    }
    #[inline]
    pub fn peek(&mut self) -> u8 {
        let b = self.text.as_bytes();
        while self.at < b.len() && matches!(b[self.at], b' ' | b'\t' | b'\n' | b'\r') {
            self.at += 1;
        }
        b.get(self.at).copied().unwrap_or(0)
    }
    pub fn end(&mut self) -> Result<(), String> {
        self.peek();
        if self.at == self.text.len() { Ok(()) } else { self.fail("Unexpected text after JSON") }
    }
    pub fn eat(&mut self, c: u8) -> bool {
        let hit = self.peek() == c;
        self.at += hit as usize;
        hit
    }
    pub fn want(&mut self, c: u8) -> Result<(), String> {
        if self.eat(c) { Ok(()) } else { self.fail(&format!("Expected '{}' in JSON", c as char)) }
    }

    /// Each item of a list.
    pub fn list(&mut self, mut f: impl FnMut(&mut Self) -> Result<(), String>) -> Result<(), String> {
        self.want(b'[')?;
        if self.eat(b']') {
            return Ok(());
        }
        loop {
            f(self)?;
            if self.eat(b']') {
                return Ok(());
            }
            self.want(b',')?;
        }
    }

    /// Each property of an object: `f` reads its value.
    pub fn object(&mut self, mut f: impl FnMut(&mut Self, Cow<'a, str>) -> Result<(), String>) -> Result<(), String> {
        self.want(b'{')?;
        if self.eat(b'}') {
            return Ok(());
        }
        loop {
            let k = self.string()?;
            self.want(b':')?;
            f(self, k)?;
            if self.eat(b'}') {
                return Ok(());
            }
            self.want(b',')?;
        }
    }

    pub fn string(&mut self) -> Result<Cow<'a, str>, String> {
        self.want(b'"')?;
        let b = self.text.as_bytes();
        let start = self.at;
        let mut out: Option<String> = None;
        let mut from = start;
        loop {
            let Some(&c) = b.get(self.at) else { return self.fail("Unterminated string in JSON") };
            match c {
                b'"' => {
                    let rest = &self.text[from..self.at];
                    self.at += 1;
                    return Ok(match out {
                        None => Cow::Borrowed(rest),
                        Some(mut s) => {
                            s.push_str(rest);
                            Cow::Owned(s)
                        }
                    });
                }
                b'\\' => {
                    let s = out.get_or_insert_with(String::new);
                    s.push_str(&self.text[from..self.at]);
                    self.at += 1;
                    let e = b.get(self.at).copied().unwrap_or(0);
                    self.at += 1;
                    s.push(match e {
                        b'"' | b'\\' | b'/' => e as char,
                        b'b' => '\u{8}',
                        b'f' => '\u{c}',
                        b'n' => '\n',
                        b'r' => '\r',
                        b't' => '\t',
                        b'u' => {
                            let hi = hex4(b, self.at);
                            self.at += 4;
                            match hi {
                                Some(hi @ 0xd800..=0xdbff) if b.get(self.at) == Some(&b'\\') && b.get(self.at + 1) == Some(&b'u') => match hex4(b, self.at + 2) {
                                    Some(lo @ 0xdc00..=0xdfff) => {
                                        self.at += 6;
                                        char::from_u32(0x10000 + ((hi - 0xd800) << 10) + (lo - 0xdc00)).unwrap()
                                    }
                                    _ => LONE,
                                },
                                Some(n) => char::from_u32(n).unwrap_or(LONE),
                                None => return self.fail("Bad Unicode escape in JSON"),
                            }
                        }
                        _ => return self.fail("Bad escaped character in JSON"),
                    });
                    from = self.at;
                }
                0..0x20 => return self.fail("Bad control character in string literal in JSON"),
                _ => self.at += 1,
            }
        }
    }
    /// A value's text, passed over without being read: it's only known to be balanced.
    pub fn raw(&mut self) -> Result<&'a str, String> {
        let first = self.peek();
        let start = self.at;
        let b = self.text.as_bytes();
        let mut depth = 0u32;
        match first {
            b'{' | b'[' | b'"' => loop {
                match b.get(self.at) {
                    None => return self.fail("Unexpected end of JSON"),
                    Some(b'"') => {
                        self.at += 1;
                        loop {
                            match memchr::memchr2(b'"', b'\\', &b[self.at.min(b.len())..]) {
                                None => return self.fail("Unterminated string in JSON"),
                                Some(n) if b[self.at + n] == b'"' => break self.at += n + 1,
                                Some(n) => self.at += n + 2,
                            }
                        }
                    }
                    Some(b'{' | b'[') => (self.at += 1, depth += 1).0,
                    Some(b'}' | b']') => (self.at += 1, depth -= 1).0,
                    Some(_) => self.at += 1,
                }
                if depth == 0 {
                    break;
                }
            },
            _ => {
                while self.at < b.len() && !matches!(b[self.at], b',' | b'}' | b']' | b' ' | b'\t' | b'\n' | b'\r') {
                    self.at += 1;
                }
                if self.at == start {
                    return self.fail("Unexpected token in JSON");
                }
            }
        }
        Ok(&self.text[start..self.at])
    }

    pub fn value(&mut self) -> Result<Json, String> {
        match self.peek() {
            b'"' => Ok(Json::Str(self.string()?.into())),
            b'[' => {
                self.deeper()?;
                let mut out = Vec::new();
                self.list(|p| p.value().map(|v| out.push(v)))?;
                self.depth -= 1;
                Ok(out.into())
            }
            b'{' => {
                self.deeper()?;
                let mut out = Map::new();
                self.object(|p, k| p.value().map(|v| out.set(&*k, v)))?;
                self.depth -= 1;
                Ok(out.into())
            }
            b't' => self.word("true", Json::Bool(true)),
            b'f' => self.word("false", Json::Bool(false)),
            b'n' => self.word("null", Json::Null),
            b'-' | b'0'..=b'9' => {
                let t = self.raw()?;
                number(t).map(Json::Num).map_or_else(|| self.fail(&format!("Bad number {t} in JSON")), Ok)
            }
            _ => self.fail("Unexpected token in JSON"),
        }
    }
    fn deeper(&mut self) -> Result<(), String> {
        self.depth += 1;
        if self.depth > MAX_DEPTH { self.fail("JSON nested too deeply") } else { Ok(()) }
    }
    fn word(&mut self, w: &str, v: Json) -> Result<Json, String> {
        if self.text[self.at..].starts_with(w) {
            self.at += w.len();
            return Ok(v);
        }
        self.fail("Unexpected token in JSON")
    }
}

fn hex4(b: &[u8], at: usize) -> Option<u32> {
    let h = b.get(at..at + 4)?;
    h.iter().try_fold(0, |n, &c| Some(n * 16 + (c as char).to_digit(16)?))
}

/// A number as JSON writes them: no leading zeros or +, digits on both sides of a point.
pub fn number(t: &str) -> Option<f64> {
    let b = t.as_bytes();
    let digits = |i: usize| b[i.min(b.len())..].iter().take_while(|c| c.is_ascii_digit()).count();
    let mut i = (b.first() == Some(&b'-')) as usize;
    let n = digits(i);
    if n == 0 || (n > 1 && b[i] == b'0') {
        return None;
    }
    i += n;
    if b.get(i) == Some(&b'.') {
        let n = digits(i + 1);
        if n == 0 {
            return None;
        }
        i += 1 + n;
    }
    if matches!(b.get(i), Some(b'e' | b'E')) {
        i += 1 + matches!(b.get(i + 1), Some(b'+' | b'-')) as usize;
        let n = digits(i);
        if n == 0 {
            return None;
        }
        i += n;
    }
    if i == b.len() { t.parse().ok() } else { None }
}
