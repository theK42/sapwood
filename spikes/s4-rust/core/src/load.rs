//! Reading a document's lines (doclines.ts): pieces are parsed on every thread, a batch at a
//! time, and put together in order.

use crate::expr::{self, Expr, Row};
use crate::state::*;
use crate::calc;
use hashbrown::HashMap;
use rayon::prelude::*;
use serde::de::{Deserialize, Deserializer, IgnoredAny, MapAccess, Visitor};
use serde_json::{Value, value::RawValue};
use std::borrow::Cow;
use std::io::BufRead;
use std::sync::Arc;

/// Text, borrowed from the line when it has no escapes.
struct T<'a>(Cow<'a, str>);
impl<'de> Deserialize<'de> for T<'de> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = T<'de>;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { f.write_str("text") }
            fn visit_borrowed_str<E>(self, v: &'de str) -> Result<T<'de>, E> { Ok(T(Cow::Borrowed(v))) }
            fn visit_str<E>(self, v: &str) -> Result<T<'de>, E> { Ok(T(Cow::Owned(v.into()))) }
        }
        d.deserialize_str(V)
    }
}
enum Content<'a> { Num(f64), Bool(bool), Str(T<'a>), Formula(&'a RawValue), Other }
impl<'de> Deserialize<'de> for Content<'de> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct Lit<'a>(Content<'a>);
        impl<'de> Deserialize<'de> for Lit<'de> {
            fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
                struct V;
                impl<'de> Visitor<'de> for V {
                    type Value = Lit<'de>;
                    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { f.write_str("a value") }
                    fn visit_bool<E>(self, v: bool) -> Result<Lit<'de>, E> { Ok(Lit(Content::Bool(v))) }
                    fn visit_u64<E>(self, v: u64) -> Result<Lit<'de>, E> { Ok(Lit(Content::Num(v as f64))) }
                    fn visit_i64<E>(self, v: i64) -> Result<Lit<'de>, E> { Ok(Lit(Content::Num(v as f64))) }
                    fn visit_f64<E>(self, v: f64) -> Result<Lit<'de>, E> { Ok(Lit(Content::Num(v))) }
                    fn visit_borrowed_str<E>(self, v: &'de str) -> Result<Lit<'de>, E> { Ok(Lit(Content::Str(T(Cow::Borrowed(v))))) }
                    fn visit_str<E>(self, v: &str) -> Result<Lit<'de>, E> { Ok(Lit(Content::Str(T(Cow::Owned(v.into()))))) }
                }
                d.deserialize_any(V)
            }
        }
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Content<'de>;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { f.write_str("a cell") }
            fn visit_map<A: MapAccess<'de>>(self, mut m: A) -> Result<Content<'de>, A::Error> {
                let mut out = Content::Other;
                while let Some(k) = m.next_key::<T>()? {
                    match &*k.0 {
                        "v" => out = m.next_value::<Lit>()?.0,
                        "f" => out = Content::Formula(m.next_value()?),
                        _ => { m.next_value::<IgnoredAny>()?; }
                    }
                }
                Ok(out)
            }
        }
        d.deserialize_map(V)
    }
}
struct Piece<'a> { sheet: T<'a>, rows: Vec<T<'a>>, dead: Vec<T<'a>>, cells: Vec<(T<'a>, Vec<(T<'a>, Content<'a>)>)> }
impl<'de> Deserialize<'de> for Piece<'de> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Piece<'de>;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { f.write_str("a piece") }
            fn visit_map<A: MapAccess<'de>>(self, mut m: A) -> Result<Piece<'de>, A::Error> {
                let mut p = Piece { sheet: T("".into()), rows: vec![], dead: vec![], cells: vec![] };
                while let Some(k) = m.next_key::<T>()? {
                    match &*k.0 {
                        "piece" => p.sheet = m.next_value()?,
                        "rows" => p.rows = m.next_value()?,
                        "dead" => p.dead = m.next_value()?,
                        "cells" => p.cells = m.next_value()?,
                        _ => { m.next_value::<IgnoredAny>()?; }
                    }
                }
                Ok(p)
            }
        }
        d.deserialize_map(V)
    }
}

/// A piece, and its formulas: each different one once, and which each formula cell has, in order.
struct Parsed<'a> { piece: Piece<'a>, formulas: Vec<(String, Expr)>, which: Vec<u32> }

fn parse(line: &str, share: bool) -> Result<Parsed<'_>, String> {
    let piece: Piece = serde_json::from_str(line).map_err(|e| e.to_string())?;
    let (mut formulas, mut which, mut seen) = (vec![], vec![], HashMap::<String, u32>::new());
    for (row, cells) in &piece.cells {
        let own = format!("\"row\":\"{}\"", row.0);
        for (_, c) in cells {
            let Content::Formula(raw) = c else { continue };
            let host = share.then_some(&*row.0);
            // The same but for the row it's on: the same formula.
            let key = if share { raw.get().replace(&own, "\"row\":0") } else { String::new() };
            if let Some(&n) = seen.get(&key).filter(|_| share) {
                which.push(n);
                continue;
            }
            let v: Value = serde_json::from_str(raw.get()).map_err(|e| e.to_string())?;
            which.push(formulas.len() as u32);
            formulas.push((key.clone(), expr::from_json(&v, host)?));
            if share { seen.insert(key, formulas.len() as u32 - 1); }
        }
    }
    Ok(Parsed { piece, formulas, which })
}

struct Loader {
    st: State,
    sheets: HashMap<String, usize>,
    formulas: Vec<Formula>,
    known: HashMap<String, u32>,
    share: bool,
}
impl Loader {
    /// A sheet by ID: a formula may name one before its line comes.
    fn sheet(&mut self, id: &str) -> usize {
        if let Some(&n) = self.sheets.get(id) { return n }
        self.st.sheets.push(Arc::new(Sheet { id: id.into(), ..Default::default() }));
        self.sheets.insert(id.into(), self.st.sheets.len() - 1);
        self.st.sheets.len() - 1
    }
    fn header(&mut self, v: &Value) {
        let mut types = HashMap::new();
        for t in v["schema"]["types"].as_array().unwrap_or(&vec![]) {
            let fields = t["fields"].as_array().unwrap().iter().map(|f| f["name"].as_str().unwrap().to_string()).collect();
            types.insert(t["name"].as_str().unwrap().to_string(), fields);
        }
        self.st.types = Arc::new(types);
    }
    fn begin(&mut self, v: &Value) {
        let n = self.sheet(v["id"].as_str().unwrap());
        let s = Arc::get_mut(&mut self.st.sheets[n]).unwrap();
        s.name = v["name"].as_str().unwrap().into();
        s.cols = v["cols"]["order"].as_array().unwrap().iter().map(|c| c.as_str().unwrap().into()).collect();
    }
    fn add(&mut self, p: Parsed) -> Result<(), String> {
        let si = self.sheet(&p.piece.sheet.0);
        let mut ids = Vec::with_capacity(p.formulas.len());
        for (key, mut e) in p.formulas {
            if let Some(&n) = self.known.get(&key).filter(|_| self.share) { ids.push(n); continue }
            let mut bad = None;
            e.refs(&mut |r| {
                let (sheet, col) = *r.ids.take().unwrap();
                let t = self.sheet(&sheet);
                r.sheet = t as u16;
                let s = Arc::get_mut(&mut self.st.sheets[t]).unwrap();
                match s.cols.iter().position(|c| *c == col) { Some(c) => r.col = c as u16, None => bad = Some("a formula reads a sheet that comes later: not in the spike") }
                if let Row::Id(id) = &r.row { r.row = Row::At(Arc::get_mut(&mut s.rows).unwrap().number(id)) }
            });
            if let Some(b) = bad { return Err(b.into()) }
            self.formulas.push(Formula::new(e, si as u16));
            ids.push(self.formulas.len() as u32);
            if self.share { self.known.insert(key, self.formulas.len() as u32); }
        }
        let s = Arc::get_mut(&mut self.st.sheets[si]).unwrap();
        let rows = Arc::get_mut(&mut s.rows).unwrap();
        if !p.piece.dead.is_empty() { return Err("deleted rows aren't in the spike".into()) }
        let nums: Vec<u32> = p.piece.rows.iter().map(|r| rows.number(&r.0)).collect();
        Arc::get_mut(&mut s.order).unwrap().extend(&nums);
        let (mut at, mut f) = (0, 0);
        for (row, cells) in &p.piece.cells {
            while p.piece.rows[at].0 != row.0 { at += 1 }
            let n = nums[at];
            let i = (n & MASK) as usize;
            let mut c = 0;
            for (col, v) in cells {
                while s.cols[c] != col.0 { c += 1 }
                let ch = s.chunk_mut(c, n);
                match v {
                    Content::Num(x) => ch.put(i, Cell::Num(*x)),
                    Content::Bool(x) => ch.put(i, Cell::Bool(*x)),
                    Content::Str(x) => ch.put(i, Cell::Str(&x.0)),
                    Content::Formula(_) => { ch.set_formula(i, ids[p.which[f] as usize]); ch.tag[i] = PENDING; f += 1 }
                    Content::Other => return Err("a cell not in the spike".into()),
                }
            }
        }
        Ok(())
    }
}

/// A document's lines, read. `share`: formulas that differ only in their row are kept once.
pub fn read(mut lines: impl BufRead, share: bool) -> Result<(State, Watch), String> {
    let mut l = Loader { st: State::default(), sheets: HashMap::new(), formulas: vec![], known: HashMap::new(), share };
    let mut batch: Vec<String> = vec![];
    loop {
        let mut line = String::new();
        let n = lines.read_line(&mut line).map_err(|e| e.to_string())?;
        let piece = line.starts_with("{\"piece\"");
        if batch.len() >= 48 || (!piece && !batch.is_empty()) {
            let parsed: Vec<_> = batch.par_iter().map(|b| parse(b, share)).collect();
            for p in parsed { l.add(p?)? }
            batch.clear();
        }
        if n == 0 { break }
        if piece { batch.push(line); continue }
        let v: Value = serde_json::from_str(&line).map_err(|e| e.to_string())?;
        if v.get("sheet").is_some() { l.begin(&v["sheet"]) } else { l.header(&v) }
    }
    let mut st = l.st;
    st.formulas = Arc::new(l.formulas);
    for s in &mut st.sheets {
        let s = Arc::get_mut(s).unwrap();
        let mut pos = vec![u32::MAX; s.rows.ids.len()];
        for (i, &n) in s.order.iter().enumerate() { pos[n as usize] = i as u32 }
        s.pos = Arc::new(pos);
        for c in &mut s.data {
            for ch in Arc::get_mut(c).unwrap().chunks.iter_mut().flatten() { Arc::get_mut(ch).unwrap().text.shrink_to_fit() }
        }
    }
    Ok((st, Watch::default()))
}

/// The rest of making a project: entities by ID, and every formula.
pub fn finish(st: &mut State, watch: &mut Watch) -> usize {
    st.index_entities();
    calc::all(st, watch)
}
