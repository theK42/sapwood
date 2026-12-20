//! Cell search, as api/search.ts: cells whose text or formula hold every word typed.

use crate::expr::render;
use crate::num::{col_name, shown};
use crate::state::*;
use memchr::memmem::Finder;
use rayon::prelude::*;
use serde_json::{Value, json};

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct Hit { other: bool, s: u16, r: u32, c: u16 }

pub fn text(c: Cell) -> String {
    match c {
        Cell::Empty => String::new(),
        Cell::Num(n) => shown(n, 12),
        Cell::Bool(b) => if b { "TRUE" } else { "FALSE" }.into(),
        Cell::Str(s) => s.into(),
        Cell::Err(e) => ERRORS[e as usize].into(),
    }
}

pub fn search(st: &State, query: &str, limit: usize) -> Value {
    let whole = query.trim().to_lowercase();
    let mut words: Vec<&str> = whole.split_whitespace().collect();
    if words.is_empty() { return json!({ "hits": [], "more": 0 }) }
    words.sort_by_key(|w| std::cmp::Reverse(w.len())); // the longest is the rarest, likely
    let finders: Vec<Finder> = words.iter().map(|w| Finder::new(w.as_bytes())).collect();
    let numbers = words.iter().all(|w| w.bytes().all(|c| matches!(c, b'0'..=b'9' | b'.' | b'e' | b'+' | b'-')));
    let holds = |t: &[u8]| finders.iter().all(|f| f.find(t).is_some());

    let mut work = vec![];
    for (s, sheet) in st.sheets.iter().enumerate() {
        for (c, col) in sheet.data.iter().enumerate() {
            for (k, ch) in col.chunks.iter().enumerate() {
                if let Some(ch) = ch { work.push((s, c, k, &**ch)) }
            }
        }
    }
    // Each chunk gives how many it has and the first `limit` of them: a common letter is in millions.
    let first = |mut v: Vec<Hit>| {
        if v.len() > limit {
            v.select_nth_unstable(limit);
            v.truncate(limit);
        }
        v
    };
    let (count, mut hits) = work.par_iter().map_init(|| (Vec::<u8>::new(), String::new()), |(low, f), &(s, c, k, ch)| {
        let sheet = &st.sheets[s];
        let mut out = vec![];
        let mut hit = |i: usize, exact: bool| {
            let r = sheet.pos[k << SHIFT | i];
            if r != u32::MAX { out.push(Hit { other: !exact, s: s as u16, r, c: c as u16 }) }
        };
        let ascii = ch.text.is_ascii();
        low.clear();
        if ascii { low.extend(ch.text.bytes().map(|b| b.to_ascii_lowercase())) }
        // Whether any text here holds the first word at all: usually none does.
        let any = !ascii || finders[0].find(low).is_some();
        for i in 0..CHUNK {
            let fx = ch.formula(i);
            if fx == 0 {
                match ch.tag[i] {
                    EMPTY => {}
                    STR if any => {
                        if ascii {
                            let (from, len) = Chunk::span(ch.val[i]);
                            let t = &low[from..from + len];
                            if holds(t) { hit(i, t == whole.as_bytes()) }
                        } else {
                            let t = ch.str_at(i).to_lowercase();
                            if holds(t.as_bytes()) { hit(i, t == whole) }
                        }
                    }
                    NUM if numbers => {
                        let t = text(ch.get(i));
                        if holds(t.as_bytes()) { hit(i, t == whole) }
                    }
                    BOOL | ERR => {
                        let t = text(ch.get(i)).to_lowercase();
                        if holds(t.as_bytes()) { hit(i, t == whole) }
                    }
                    _ => {}
                }
                continue;
            }
            f.clear();
            render(st, &st.formulas[fx as usize - 1].expr, s as u16, (k << SHIFT | i) as u32, f);
            if f.is_ascii() { f.make_ascii_lowercase() } else { *f = f.to_lowercase() }
            let owned;
            let t: &[u8] = if ch.tag[i] == STR && ascii {
                let (from, len) = Chunk::span(ch.val[i]);
                &low[from..from + len]
            } else if ch.tag[i] == NUM && !numbers && finders.iter().all(|w| w.find(f.as_bytes()).is_some()) {
                b"" // the formula holds them all: the number needn't be written out
            } else if ch.tag[i] == NUM && !words.iter().any(|w| w.bytes().all(|c| matches!(c, b'0'..=b'9' | b'.' | b'e' | b'+' | b'-'))) {
                b""
            } else {
                owned = text(ch.get(i)).to_lowercase();
                owned.as_bytes()
            };
            if finders.iter().all(|w| w.find(t).is_some() || w.find(f.as_bytes()).is_some()) { hit(i, t == whole.as_bytes() || *f == whole) }
        }
        (out.len(), first(out))
    }).reduce(|| (0, vec![]), |(n, mut a), (m, mut b)| { a.append(&mut b); (n + m, first(a)) });

    hits.sort_unstable();
    let shown: Vec<Value> = hits.iter().map(|h| {
        let sheet = &st.sheets[h.s as usize];
        let row = sheet.order[h.r as usize];
        let c = h.c as usize;
        let fx = sheet.formula(c, row);
        let formula = (fx != 0).then(|| { let mut f = String::new(); render(st, &st.formulas[fx as usize - 1].expr, h.s, row, &mut f); f });
        let entity = st.entity_on(h.s as usize, row).and_then(|(t, id)| {
            let field = match c { 0 => "$type", 1 => "$id", _ => st.types[t].get(c - 2)? };
            Some(json!({ "id": id, "type": t, "field": field }))
        });
        json!({
            "kind": "cell", "sheet": sheet.id, "row": sheet.rows.ids.get(row), "col": sheet.cols[c], "rowPos": h.r, "colPos": c,
            "address": format!("{}!{}{}", sheet.name, col_name(c + 1), h.r + 1), "text": text(sheet.cell(c, row)), "formula": formula, "entity": entity,
        })
    }).collect();
    json!({ "more": count - shown.len(), "hits": shown })
}
