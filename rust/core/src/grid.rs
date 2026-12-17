//! Cells and formats, by column, in chunks of CHUNK rows (by row number: axis.rs). Versions share
//! chunks until one writes: then it copies the chunk, and its column's list of them.

use std::sync::Arc;

const SHIFT: usize = 10;
pub const CHUNK: usize = 1 << SHIFT;
const MASK: usize = CHUNK - 1;

/// What a grid's chunk does: holds something, or nothing, for each of CHUNK rows.
pub trait Chunk: Clone + Default + Send + Sync {
    type Item<'a>
    where
        Self: 'a;
    fn get(&self, i: usize) -> Option<Self::Item<'_>>;
    /// Whether it held anything there before.
    fn set(&mut self, i: usize, v: Option<Self::Item<'_>>) -> bool;
    fn shrink(&mut self);
    fn bytes(&self) -> usize;
}

type Column<C> = Arc<Vec<Option<Arc<C>>>>;

#[derive(Clone)]
pub struct Grid<C: Chunk> {
    /// By column number.
    cols: Vec<Column<C>>,
    count: usize,
}

impl<C: Chunk> Default for Grid<C> {
    fn default() -> Self {
        Grid { cols: Vec::new(), count: 0 }
    }
}

impl<C: Chunk> Grid<C> {
    pub fn len(&self) -> usize {
        self.count
    }
    pub fn is_empty(&self) -> bool {
        self.count == 0
    }
    #[inline]
    pub fn get(&self, row: u32, col: u32) -> Option<C::Item<'_>> {
        self.cols.get(col as usize)?.get(row as usize >> SHIFT)?.as_ref()?.get(row as usize & MASK)
    }
    pub fn set(&mut self, row: u32, col: u32, v: Option<C::Item<'_>>) {
        let (row, col) = (row as usize, col as usize);
        if v.is_none() && self.get(row as u32, col as u32).is_none() {
            return;
        }
        while self.cols.len() <= col {
            self.cols.push(Default::default());
        }
        let chunks = Arc::make_mut(&mut self.cols[col]);
        while chunks.len() <= row >> SHIFT {
            chunks.push(None);
        }
        let chunk = Arc::make_mut(chunks[row >> SHIFT].get_or_insert_default());
        let is = v.is_some();
        let was = chunk.set(row & MASK, v);
        self.count = self.count + is as usize - was as usize;
    }

    /// Every one, by column then row number.
    pub fn iter(&self) -> impl Iterator<Item = (u32, u32, C::Item<'_>)> {
        self.cols.iter().enumerate().flat_map(|(c, _)| self.in_col(c as u32).map(move |(r, v)| (r, c as u32, v)))
    }
    /// A column's, by row number.
    pub fn in_col(&self, col: u32) -> impl Iterator<Item = (u32, C::Item<'_>)> {
        self.cols.get(col as usize).into_iter().flat_map(|c| c.iter().enumerate()).filter_map(|(i, c)| Some((i, c.as_ref()?))).flat_map(|(i, c)| (0..CHUNK).filter_map(move |j| Some((((i << SHIFT) + j) as u32, c.get(j)?))))
    }
    /// A row's, by column number.
    pub fn in_row(&self, row: u32) -> impl Iterator<Item = (u32, C::Item<'_>)> {
        (0..self.cols.len() as u32).filter_map(move |c| Some((c, self.get(row, c)?)))
    }

    /// Its chunks: each one's column, and the number of its first row.
    pub fn chunks(&self) -> impl Iterator<Item = (u32, u32, &C)> {
        (0..).zip(&self.cols).flat_map(|(col, c)| c.iter().enumerate().filter_map(move |(i, c)| Some((col, (i << SHIFT) as u32, &**c.as_ref()?))))
    }

    /// The places (row, column) two versions of a grid may differ: those in chunks they don't share.
    pub fn apart(&self, o: &Grid<C>) -> Vec<(u32, u32)> {
        let mut out = Vec::new();
        for c in 0..self.cols.len().max(o.cols.len()) {
            let (a, b) = (self.cols.get(c), o.cols.get(c));
            if let (Some(a), Some(b)) = (a, b)
                && Arc::ptr_eq(a, b)
            {
                continue;
            }
            for i in 0..a.map_or(0, |x| x.len()).max(b.map_or(0, |x| x.len())) {
                let at = |x: Option<&Column<C>>| x.and_then(|x| x.get(i).cloned().flatten());
                let (p, q) = (at(a), at(b));
                match (&p, &q) {
                    (None, None) => continue,
                    (Some(p), Some(q)) if Arc::ptr_eq(p, q) => continue,
                    _ => {}
                }
                for j in 0..CHUNK {
                    if p.as_ref().is_some_and(|x| x.get(j).is_some()) || q.as_ref().is_some_and(|x| x.get(j).is_some()) {
                        out.push((((i << SHIFT) + j) as u32, c as u32));
                    }
                }
            }
        }
        out
    }
    /// Whether two versions share everything.
    pub fn shared(&self, o: &Grid<C>) -> bool {
        self.count == o.count && self.cols.len() == o.cols.len() && self.cols.iter().zip(&o.cols).all(|(a, b)| Arc::ptr_eq(a, b))
    }

    /// Room kept for more is given back, once a document has been read.
    pub fn shrink(&mut self) {
        for c in &mut self.cols {
            let Some(c) = Arc::get_mut(c) else { continue };
            c.shrink_to_fit();
            c.iter_mut().flatten().filter_map(Arc::get_mut).for_each(C::shrink);
        }
    }
    /// About how much memory it takes, shared parts and all (but not formulas and formats themselves).
    pub fn bytes(&self) -> usize {
        self.cols.iter().map(|c| 64 + c.len() * 8 + c.iter().flatten().map(|c| c.bytes()).sum::<usize>()).sum()
    }
}

// ------------------------------------------------------------ cells

/// What a cell holds, as kept. A formula leaves its own row out (share.rs).
#[derive(Clone, Copy, Debug)]
pub enum Slot<'a> {
    Num(f64),
    Bool(bool),
    Text(&'a str),
    /// And the rows it names besides its own (share.rs).
    Formula(&'a Arc<str>, &'a str),
    /// Formula text that didn't parse or bind: its content whole, as JSON.
    Bad(&'a str),
    /// A formula's result that's blank. Only among values: a document keeps nothing for a blank cell.
    Blank,
}

const NONE: u8 = 0;
const NUM: u8 = 1;
const FALSE: u8 = 2;
const TRUE: u8 = 3;
const TEXT: u8 = 4;
const FORMULA: u8 = 5;
const BAD: u8 = 6;
const BLANK: u8 = 7;
/// A formula's value has its place in `formulas` in these low bits, then how long its rows' text is, then where that is.
const ROWS_AT: usize = 12;
const PLACE: usize = (1 << ROWS_AT) - 1;
const MAX_ROWS: usize = (1 << (32 - ROWS_AT)) - 1;

#[derive(Clone, Default)]
pub struct Cells {
    tags: Vec<u8>,
    /// A number's bits; where a text is in `text` and its length; a formula's place in `formulas`.
    vals: Vec<u64>,
    text: String,
    formulas: Vec<Arc<str>>,
    /// Bytes of `text` and entries of `formulas` no cell uses any more.
    waste: usize,
}

impl Cells {
    fn put(&mut self, i: usize, v: Slot) {
        let mut text = |s: &str| {
            let at = self.text.len() as u64;
            self.text.push_str(s);
            at << 32 | s.len() as u64
        };
        let (tag, val) = match v {
            Slot::Num(n) => (NUM, n.to_bits()),
            Slot::Bool(b) => (if b { TRUE } else { FALSE }, 0),
            Slot::Text(s) => (TEXT, text(s)),
            Slot::Bad(s) => (BAD, text(s)),
            Slot::Blank => (BLANK, 0),
            Slot::Formula(f, rows) => {
                // Filled down, it's the one before.
                let back = self.formulas.iter().rev().take(4).position(|x| Arc::ptr_eq(x, f));
                let at = back.map_or(self.formulas.len(), |b| self.formulas.len() - 1 - b);
                if back.is_none() {
                    self.formulas.push(f.clone());
                }
                let rows = if rows.is_empty() { 0 } else { text(rows) };
                assert!(at <= PLACE && rows as u32 as usize <= MAX_ROWS, "a formula too large to keep");
                (FORMULA, rows & !(u32::MAX as u64) | (rows as u32 as u64) << ROWS_AT | at as u64)
            }
        };
        self.tags[i] = tag;
        self.vals[i] = val;
    }
}

impl Chunk for Cells {
    type Item<'a> = Slot<'a>;
    #[inline]
    fn get(&self, i: usize) -> Option<Slot<'_>> {
        let v = || self.vals[i];
        let text = || {
            let at = (v() >> 32) as usize;
            &self.text[at..at + v() as u32 as usize]
        };
        Some(match self.tags.get(i).copied().unwrap_or(NONE) {
            NUM => Slot::Num(f64::from_bits(v())),
            FALSE => Slot::Bool(false),
            TRUE => Slot::Bool(true),
            TEXT => Slot::Text(text()),
            BAD => Slot::Bad(text()),
            BLANK => Slot::Blank,
            FORMULA => {
                let (at, n) = ((v() >> 32) as usize, (v() >> ROWS_AT) as usize & MAX_ROWS);
                Slot::Formula(&self.formulas[v() as usize & PLACE], &self.text[at..at + n])
            }
            _ => return None,
        })
    }
    fn set(&mut self, i: usize, v: Option<Slot<'_>>) -> bool {
        if self.tags.len() <= i {
            self.tags.resize(i + 1, NONE);
            self.vals.resize(i + 1, 0);
        }
        let was = self.tags[i];
        match was {
            TEXT | BAD => self.waste += self.vals[i] as u32 as usize,
            FORMULA => self.waste += 16 + ((self.vals[i] >> ROWS_AT) as usize & MAX_ROWS),
            _ => {}
        }
        self.tags[i] = NONE;
        if let Some(v) = v {
            self.put(i, v);
        }
        if (self.waste > 4096 && self.waste * 2 > self.text.len() + self.formulas.len() * 16) || self.formulas.len() > PLACE - CHUNK {
            let mut next = Cells { tags: vec![NONE; self.tags.len()], vals: vec![0; self.tags.len()], ..Default::default() };
            (0..self.tags.len()).for_each(|j| {
                if let Some(v) = self.get(j) {
                    next.put(j, v);
                }
            });
            *self = next;
        }
        was != NONE
    }
    fn shrink(&mut self) {
        self.tags.shrink_to_fit();
        self.vals.shrink_to_fit();
        self.text.shrink_to_fit();
        self.formulas.shrink_to_fit();
    }
    fn bytes(&self) -> usize {
        128 + self.tags.capacity() + self.vals.capacity() * 8 + self.text.capacity() + self.formulas.capacity() * 16
    }
}

// ------------------------------------------------------------ formats

/// Formats repeat (a row's translations share one stale mark): each is listed once, or a few times, and cells say which.
#[derive(Clone, Default)]
pub struct Formats {
    /// 1 on; 0 for none.
    which: Vec<u16>,
    list: Vec<Arc<str>>,
    count: usize,
}

impl Formats {
    fn put(&mut self, i: usize, f: &Arc<str>) {
        let back = self.list.iter().rev().take(8).position(|x| Arc::ptr_eq(x, f));
        if back.is_none() {
            self.list.push(f.clone());
        }
        self.which[i] = (self.list.len() - back.unwrap_or(0)) as u16;
    }
}

impl Chunk for Formats {
    type Item<'a> = &'a Arc<str>;
    #[inline]
    fn get(&self, i: usize) -> Option<&Arc<str>> {
        match self.which.get(i) {
            None | Some(0) => None,
            Some(&n) => Some(&self.list[n as usize - 1]),
        }
    }
    fn set(&mut self, i: usize, v: Option<&Arc<str>>) -> bool {
        if self.which.len() <= i {
            self.which.resize(i + 1, 0);
        }
        let was = self.which[i] != 0;
        self.which[i] = 0;
        if let Some(f) = v {
            self.put(i, f);
        }
        self.count = self.count + v.is_some() as usize - was as usize;
        if self.list.len() > self.count * 2 + 16 {
            let mut next = Formats { which: vec![0; self.which.len()], list: Vec::new(), count: self.count };
            (0..self.which.len()).for_each(|j| {
                if let Some(f) = self.get(j) {
                    next.put(j, f);
                }
            });
            *self = next;
        }
        was
    }
    fn shrink(&mut self) {
        self.which.shrink_to_fit();
        self.list.shrink_to_fit();
    }
    fn bytes(&self) -> usize {
        96 + self.which.capacity() * 2 + self.list.capacity() * 16
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    /// Random writes, against a plain map; older versions stay as they were, and `apart` finds every change.
    #[test]
    fn as_a_plain_map() {
        let mut s = 0x9e3779b97f4a7c15u64;
        let mut r = |n: u64| {
            s ^= s << 13;
            s ^= s >> 7;
            s ^= s << 17;
            s % n
        };
        let mut g: Grid<Cells> = Grid::default();
        let mut m: HashMap<(u32, u32), String> = HashMap::new();
        let mut kept = vec![(g.clone(), m.clone())];
        let show = |s: Slot| format!("{s:?}");
        let f: Vec<Arc<str>> = (0..5).map(|i| format!("f{i}").into()).collect();
        for i in 0..40_000u64 {
            let at = (r(3000) as u32, r(3) as u32);
            let text = "x".repeat(r(40) as usize);
            let v = match r(7) {
                0 => None,
                1 => Some(Slot::Num(i as f64)),
                2 => Some(Slot::Bool(i % 2 == 0)),
                3 => Some(Slot::Bad(&text)),
                4 => Some(Slot::Formula(&f[r(5) as usize], &text)),
                _ => Some(Slot::Text(&text)),
            };
            g.set(at.0, at.1, v);
            match v {
                Some(v) => m.insert(at, show(v)),
                None => m.remove(&at),
            };
            if i % 10_000 == 0 {
                kept.push((g.clone(), m.clone()));
            }
        }
        kept.push((g, m));
        for (g, m) in &kept {
            assert_eq!(g.len(), m.len());
            assert_eq!(g.iter().count(), m.len());
            assert!(g.iter().all(|(r, c, v)| m[&(r, c)] == show(v)));
        }
        let (a, b) = (&kept[1], &kept[2]);
        let apart = a.0.apart(&b.0);
        for k in a.1.keys().chain(b.1.keys()) {
            assert!(a.1.get(k) == b.1.get(k) || apart.contains(k));
        }
        assert!(b.0.apart(&b.0.clone()).is_empty());
    }
}
