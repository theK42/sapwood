//! Search across the project, and the IDs a ref may be (core's api/search.ts and api/form.ts):
//! entities by ID, types and sheets by name, and the cells holding what's typed.
//!
//! Names are ranked as the web app lists them: the whole name, then names starting with a word,
//! then those with it at a word's start, then anywhere; each word must be there, the worst counts.

use super::records::Rec;
use super::version::{Answer, Reads, display, shown};
use crate::axis::Axis;
use crate::formula::bind::{Formula, compile, render, rows_of};
use crate::formula::book::{Positions, SheetN, can_reach, pack_name, root};
use crate::formula::engine::{Key, Place};
use crate::formula::parse::number_to_col;
use crate::formula::value::Scalar;
use crate::grid::{CHUNK, Cells, Chunk, Slot};
use crate::json::{Json, Str};
use crate::lines::each;
use crate::obj;
use crate::text::{js_cmp, js_space, js_trim, units};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

/// The most of each a search lists.
const MAX_NAMES: usize = 200;
const MAX_CELLS: usize = 500;
const MAX_IDS: usize = 500;

fn words(query: &str) -> Vec<String> {
    js_trim(query).to_lowercase().split(js_space).filter(|w| !w.is_empty()).map(String::from).collect()
}

/// Whether a word starts between two characters: after a separator, a case change or a letter/digit change.
fn breaks(a: u16, b: u16) -> bool {
    let is = |x: u16, f: fn(&u8) -> bool| u8::try_from(x).is_ok_and(|x| f(&x));
    let (lower, upper, digit, letter) = (u8::is_ascii_lowercase, u8::is_ascii_uppercase, u8::is_ascii_digit, u8::is_ascii_alphabetic);
    let separates = matches!(u8::try_from(a), Ok(b'_' | b'-' | b'.' | b'/')) || char::from_u32(a as u32).is_some_and(js_space);
    separates || (is(a, lower) && is(b, upper)) || (is(a, letter) && is(b, digit)) || (is(a, digit) && is(b, letter))
}

/// How well a name matches (lower is better): 0 the whole name, 1 its start, 2 a word's start, 3
/// anywhere; None if a word isn't in it. `low` is the name in lower case.
fn score(name: &str, low: &str, words: &[String]) -> Option<u8> {
    let mut worst = 0;
    for w in words {
        let i = low.find(&**w)?;
        worst = worst.max(match i {
            0 if low.len() == w.len() => 0,
            0 => 1,
            _ if name.is_ascii() => {
                let b = name.as_bytes();
                if (1..b.len()).any(|i| breaks(b[i - 1] as u16, b[i] as u16) && low.as_bytes()[i..].starts_with(w.as_bytes())) { 2 } else { 3 }
            }
            _ => {
                // Places in the name as JavaScript has them; lowering may have moved its characters.
                let [name, low, w] = [name, low, w].map(|s| s.encode_utf16().collect::<Vec<_>>());
                if (1..name.len()).any(|i| breaks(name[i - 1], name[i]) && low.get(i..).is_some_and(|l| l.starts_with(&w))) { 2 } else { 3 }
            }
        });
    }
    Some(worst)
}
/// Names in order whatever their case.
fn by_name(a: &str, b: &str) -> Ordering {
    js_cmp(&a.to_lowercase(), &b.to_lowercase()).then_with(|| js_cmp(a, b))
}

/// The first `n` by an order.
fn first_by<T>(mut l: Vec<T>, n: usize, by: impl Fn(&T, &T) -> Ordering) -> Vec<T> {
    if l.len() > n * 2 && n > 0 {
        l.select_nth_unstable_by(n - 1, &by);
    }
    if l.len() > n && n > 0 {
        l.select_nth_unstable_by(n - 1, &by);
        l.truncate(n);
    }
    l.sort_by(by);
    l.truncate(n);
    l
}

/// An entity found by its ID.
struct Found<'v> {
    s: u8,
    len: usize,
    name: &'v str,
    at: Place,
    rec: &'v Rec,
}

impl<'v> Reads<'v> {
    /// Sheets' places in the pack tree's order.
    fn tree(&self) -> HashMap<SheetN, usize> {
        super::version::tree_order(self.v.sheets).into_iter().enumerate().map(|(i, n)| (n, i)).collect()
    }

    /// Types, sheets and entities by name, so many of each at most.
    pub fn search(&self, query: &str, types: usize, sheets: usize, entities: usize) -> Json {
        let words = words(query);
        if words.is_empty() {
            return obj! {"hits": Vec::<Json>::new(), "moreEntities": 0};
        }
        let doc = self.doc();
        let best = |mut l: Vec<(u8, &Str, Json)>, n: usize| {
            l.sort_by(|a, b| a.0.cmp(&b.0).then(units(a.1).cmp(&units(b.1))).then_with(|| by_name(a.1, b.1)));
            l.into_iter().take(n.min(MAX_NAMES)).map(|x| x.2).collect::<Vec<_>>()
        };
        let of = |name: &Str| score(name, &name.to_lowercase(), &words);
        let counts = self.type_counts();
        let t = self.v.schema.types.values().filter(|t| !t.singleton);
        let t = best(t.filter_map(|t| Some((of(&t.name)?, &t.name, obj! {"kind": "type", "name": &t.name, "count": counts.get(&t.name).copied().unwrap_or(0)}))).collect(), types);
        let root = root(doc);
        let place = |pack: &Str| if *pack == root { "root".into() } else { pack_name(doc, pack) };
        let s = doc.sheets.values().filter_map(|s| Some((of(&s.name)?, &s.name, obj! {"kind": "sheet", "id": &s.id, "name": &s.name, "where": place(&s.pack), "rows": s.rows.live_len()})));
        let s = best(s.collect(), sheets);

        let n = entities.min(MAX_NAMES);
        let keep = n.max(1);
        // The longest word is looked for in every ID at once; only those holding it are looked at further.
        let first = words.iter().fold("", |a, b| if units(b) > units(a) { b } else { a });
        let tree = self.tree();
        let by = |a: &Found, b: &Found| {
            let place = |f: &Found| (tree.get(&f.at.0), self.rows(f.at.0).pos(f.at.1));
            a.s.cmp(&b.s).then(a.len.cmp(&b.len)).then_with(|| by_name(a.name, b.name)).then_with(|| place(a).cmp(&place(b)))
        };
        let found: Vec<Found<'v>> = self
            .h
            .ids
            .lows
            .holding(first, |low, text| {
                let rows = self.h.ids.rows[low as usize].list();
                let mut out = Vec::new();
                let mut last = None;
                for at in rows {
                    let rec = self.h.rec(at).expect("its record");
                    let name = self.h.id(rec).expect("its ID");
                    let s = match last {
                        Some((id, s)) if id == rec.id => s,
                        _ => score(name, text, &words),
                    };
                    last = Some((rec.id, s));
                    let Some(s) = s.filter(|_| self.is_main(at, rec)) else { continue };
                    // Commented-out ones after the live ones that match as well.
                    out.push(Found { s: s * 2 + !rec.active as u8, len: units(name), name, at, rec });
                }
                (!out.is_empty()).then_some(out)
            })
            .into_iter()
            .flatten()
            .collect();
        let matched = found.len();
        let found = first_by(found, keep, by);
        let hit = |f: &Found| {
            let pos = self.rows(f.at.0).pos(f.at.1).map_or(0, |p| p - 1);
            obj! {"kind": "entity", "id": f.name, "type": self.h.ty(f.rec), "where": self.place(f.at.0), "active": f.rec.active, "at": self.row_at(f.at), "rowPos": pos}
        };
        // An entity whose ID is exactly what was typed comes first of all.
        let exact = found.first().is_some_and(|f| f.s == 0) as usize;
        let mut hits: Vec<Json> = found[..exact].iter().map(hit).collect();
        hits.extend(t);
        hits.extend(s);
        hits.extend(found.iter().take(n).skip(exact).map(hit));
        obj! {"hits": hits, "moreEntities": matched.saturating_sub(n)}
    }

    /// The cells whose text or formula holds every word: the first of them, those that are just what's typed before the rest.
    pub fn search_cells(&self, query: &str, limit: usize) -> Json {
        let words = words(query);
        if words.is_empty() {
            return obj! {"hits": Vec::<Json>::new(), "more": 0};
        }
        let n = limit.min(MAX_CELLS);
        let whole = js_trim(query).to_lowercase();
        let (doc, book) = (self.doc(), &self.v.sheets.book);
        let order = super::version::tree_order(self.v.sheets);
        let pieces: Vec<(u32, SheetN, &Positions, u32, usize, u32, &Cells)> = (0..)
            .zip(&order)
            .flat_map(|(i, &n)| {
                let (rows, cols) = (self.rows(n), self.cols(n));
                let cells = &book.sheet(doc, n).cells;
                cells.chunks().filter_map(move |(col, from, c)| Some((i, n, rows, col, cols.pos(col)?, from, c)))
            })
            .collect();
        let look = Look::new(&words, &whole);
        type Hit = (bool, u32, usize, usize, Key);
        let found = each(&pieces, |&(i, n_, rows, col, c, from, cells)| {
            let mut out: Vec<Hit> = Vec::new();
            let mut formulas: HashMap<usize, Arc<Formula>> = HashMap::new();
            let (mut a, mut b) = (String::new(), String::new());
            for j in 0..CHUNK {
                let Some(slot) = cells.get(j) else { continue };
                let row = from + j as u32;
                let k = Key::new(n_, row, col);
                let exact = match slot {
                    Slot::Blank => None,
                    Slot::Text(t) => look.one(t, &mut a),
                    Slot::Num(_) if !look.numbers => None,
                    Slot::Num(v) => look.one(&shown(&Scalar::Num(v)), &mut a),
                    Slot::Bool(v) => look.one(if v { "TRUE" } else { "FALSE" }, &mut a),
                    Slot::Bad(t) => {
                        let Ok(t) = Json::parse(t) else { continue };
                        look.two(t.text("code").map_or("", |t| t), t.text("bad").map_or("", |t| t), &mut a, &mut b)
                    }
                    Slot::Formula(t, others) => {
                        let f = formulas.entry(t.as_ptr() as usize).or_insert_with(|| Arc::new(compile(t, &mut (doc, book))));
                        let rows = rows_of(f, others, row, &mut (doc, book));
                        look.two(&shown(&self.v.sheets.stored(k)), &render(f, &rows, n_, doc, book), &mut a, &mut b)
                    }
                };
                if let Some((exact, pos)) = exact.and_then(|e| Some((e, rows.pos(row)?))) {
                    out.push((!exact, i, pos, c, k));
                }
            }
            (out.len(), first_by(out, n, Ord::cmp))
        });
        let count: usize = found.iter().map(|x| x.0).sum();
        let found = first_by(found.into_iter().flat_map(|x| x.1).collect(), n, Ord::cmp);
        let hits: Vec<Json> = found
            .iter()
            .map(|&(_, _, r, c, k)| {
                let s = book.sheet(doc, k.sheet());
                let (text, formula) = match s.cells.get(k.row(), k.col()) {
                    Some(Slot::Formula(..)) => (shown(&self.v.sheets.stored(k)), self.v.sheets.formula_text(k)),
                    Some(Slot::Bad(_)) => (display(&self.v.sheets.value(k)), self.v.sheets.formula_text(k)),
                    _ => (shown(&self.v.sheets.value(k)), None),
                };
                let address = format!("{}!{}{r}", self.place(k.sheet()), number_to_col(c));
                obj! {"kind": "cell", "sheet": &s.id, "row": s.rows.id(k.row()), "col": s.cols.id(k.col()), "rowPos": r - 1, "colPos": c - 1, "address": address, "text": text, "formula": formula, "entity": self.holder(k, c)}
            })
            .collect();
        let more = count - hits.len();
        obj! {"hits": hits, "more": more}
    }

    /// The entity and field a cell holds, if it holds one: columns A and B its type and ID.
    fn holder(&self, k: Key, col: usize) -> Option<Json> {
        let e = self.entity((k.sheet(), k.row()))?;
        let field = match col {
            1 => "$type",
            2 => "$id",
            _ => &e.ty.fields[e.shape.cols.iter().position(|l| l.iter().any(|c| c.col.n == Some(k.col())))?].name,
        };
        Some(obj! {"id": e.id.as_ref(), "type": &e.ty.name, "field": field})
    }

    /// The IDs a ref may point at that hold `prefix` (any case; blank for all): active entities of an
    /// accepted type or trait, in a pack it can reach; an ID defined twice is offered once.
    pub fn id_suggestions(&self, targets: &Option<Vec<Str>>, descendants: bool, from: &str, prefix: &str, limit: usize) -> Answer<Json> {
        let n = limit.min(MAX_IDS);
        let doc = self.doc();
        let p = prefix.to_lowercase();
        let reach: HashMap<&str, bool> = doc.packs.keys().map(|to| (&**to, can_reach(doc, from, to) || (descendants && can_reach(doc, to, from)))).collect();
        let accepts: Vec<bool> = (0..self.h.types.len() as u32).map(|i| self.v.schema.ref_accepts(targets, self.h.types.name(i))).collect();
        let sheet_ok: HashMap<SheetN, bool> = self.v.data().map(|r| (r.n, reach.get(&*r.s.pack).copied().unwrap_or(false))).collect();
        let offered = |at: Place, r: &Rec| r.active && accepts[r.ty as usize] && sheet_ok.get(&at.0) == Some(&true);
        let exact = self.with_id(prefix).iter().any(|x| offered(x.0, x.1));
        let tree = self.tree();
        let mut found: Vec<(Place, &Rec)> = Vec::new();
        let mut seen: HashSet<u32> = HashSet::new();
        if p.is_empty() {
            'all: for sheet in super::version::tree_order(self.v.sheets).into_iter().filter(|n| sheet_ok.get(n) == Some(&true)) {
                for &row in self.rows(sheet).live() {
                    if found.len() >= n {
                        break 'all;
                    }
                    let Some(r) = self.h.rec((sheet, row)) else { continue };
                    let at = (sheet, row);
                    if self.h.id(r).is_some() && offered(at, r) && !seen.contains(&r.id) && self.is_main(at, r) {
                        seen.insert(r.id);
                        found.push((at, r));
                    }
                }
            }
        } else {
            let held = self.h.ids.lows.holding(&p, |low, text| {
                let mut out = Vec::new();
                for at in self.h.ids.rows[low as usize].list() {
                    let r = self.h.rec(at).expect("its record");
                    let id = self.h.id(r).expect("its ID");
                    if !offered(at, r) || id == prefix || !self.is_main(at, r) {
                        continue;
                    }
                    out.push((word_break(id, text, &p), tree[&at.0], self.rows(at.0).pos(at.1).unwrap_or(0), at));
                }
                (!out.is_empty()).then_some(out)
            });
            let mut l: Vec<_> = held.into_iter().flatten().collect();
            // Cut to the best few, more of them while IDs defined twice leave too few.
            let mut keep = (n * 4).max(256);
            loop {
                let all = keep >= l.len();
                if !all {
                    l.select_nth_unstable(keep);
                }
                let held = keep.min(l.len());
                l[..held].sort_unstable();
                found.clear();
                seen.clear();
                for x in l.iter().take(keep) {
                    let r = self.h.rec(x.3).expect("its record");
                    if found.len() < n && seen.insert(r.id) {
                        found.push((x.3, r));
                    }
                }
                if all || found.len() >= n {
                    break;
                }
                keep *= 8;
            }
        }
        let items: Vec<Json> = found.iter().map(|(at, r)| obj! {"id": self.h.id(r), "type": self.h.ty(r), "where": self.place(at.0)}).collect();
        Ok(obj! {"items": items, "exact": exact})
    }

    /// A row by its IDs.
    pub fn row_at(&self, p: Place) -> Json {
        let s = self.v.sheets.book.sheet(self.doc(), p.0);
        obj! {"sheet": &s.id, "row": Axis::id(&s.rows, p.1)}
    }
}

/// Where a text is in an ID: 0 at its start, 1 after a word break (after _ or . or the like, or where camelCase starts a word), else 2.
fn word_break(id: &str, low: &str, p: &str) -> u8 {
    let at = low.find(p).expect("it's there");
    if at == 0 {
        return 0;
    }
    let (a, b) = if id.is_ascii() {
        (Some(id.as_bytes()[at - 1] as u16), Some(id.as_bytes()[at] as u16))
    } else {
        let k = units(&low[..at]);
        let mut u = id.encode_utf16().skip(k - 1);
        (u.next(), u.next())
    };
    let is = |x: Option<u16>, f: fn(u8) -> bool| x.and_then(|x| u8::try_from(x).ok()).is_some_and(f);
    let after = a.is_some() && !is(a, |x| x.is_ascii_alphanumeric());
    if after || (is(b, |x| x.is_ascii_uppercase()) && is(a, |x| x.is_ascii_lowercase() || x.is_ascii_digit())) { 1 } else { 2 }
}

/// What a cell search looks for.
struct Look<'a> {
    words: Vec<memchr::memmem::Finder<'a>>,
    whole: &'a str,
    /// A number shows as digits, a point, a sign and an exponent's e: a word with anything else isn't in one.
    numbers: bool,
}
impl<'a> Look<'a> {
    fn new(words: &'a [String], whole: &'a str) -> Look<'a> {
        let numbers = words.iter().all(|w| w.bytes().all(|c| matches!(c, b'0'..=b'9' | b'.' | b'e' | b'+' | b'-')));
        Look { words: words.iter().map(memchr::memmem::Finder::new).collect(), whole, numbers }
    }
    /// Whether a text holds every word, and then whether it's just what's typed.
    fn one(&self, text: &str, buf: &mut String) -> Option<bool> {
        lower(text, buf);
        self.words.iter().all(|w| w.find(buf.as_bytes()).is_some()).then(|| *buf == self.whole)
    }
    /// The same, of a value shown and its formula: each word in either.
    fn two(&self, text: &str, formula: &str, a: &mut String, b: &mut String) -> Option<bool> {
        lower(text, a);
        lower(formula, b);
        self.words.iter().all(|w| w.find(a.as_bytes()).is_some() || w.find(b.as_bytes()).is_some()).then(|| *a == self.whole || *b == self.whole)
    }
}
fn lower(text: &str, buf: &mut String) {
    buf.clear();
    if text.is_ascii() {
        buf.push_str(text);
        buf.make_ascii_lowercase();
    } else {
        buf.push_str(&text.to_lowercase());
    }
}
