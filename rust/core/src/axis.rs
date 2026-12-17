//! A sheet's rows or columns: their IDs, their order, and which are deleted (DESIGN §8.1).
//!
//! Each ID has a number, given when it's first seen and kept for good, which cells are kept by.
//! Versions of a sheet share what they can: changing one never changes another, nor waits for it.
//! So both the IDs and the order are in parts that are copied only when written:
//!
//! - IDs are added to a small table of recent ones once the large one is shared, and folded into
//!   it now and then.
//! - The order is in runs of up to RUN numbers, and each number knows its run, so finding,
//!   inserting or taking out a row of 2M costs looking along a run and a list of some 2,000 runs.

use crate::json::Str;
use crate::lines::each;
use hashbrown::{DefaultHashBuilder, HashTable};
use std::hash::BuildHasher;
use std::sync::{Arc, LazyLock};

static HASH: LazyLock<DefaultHashBuilder> = LazyLock::new(DefaultHashBuilder::default);
pub fn hash(s: &str) -> u64 {
    HASH.hash_one(s)
}

#[derive(Clone, Default)]
struct IdTable {
    text: String,
    ends: Vec<u32>,
    of: HashTable<u32>,
}

impl IdTable {
    fn len(&self) -> usize {
        self.ends.len()
    }
    fn at(&self, i: usize) -> &str {
        let from = if i == 0 { 0 } else { self.ends[i - 1] as usize };
        &self.text[from..self.ends[i] as usize]
    }
    fn find(&self, id: &str) -> Option<usize> {
        self.of.find(hash(id), |&i| self.at(i as usize) == id).map(|&i| i as usize)
    }
    fn reserve(&mut self, more: usize) {
        let IdTable { text, ends, of } = self;
        ends.reserve(more);
        of.reserve(more, |&j| hash(&text[if j == 0 { 0 } else { ends[j as usize - 1] as usize }..ends[j as usize] as usize]));
    }
    fn push(&mut self, id: &str) {
        let i = self.ends.len() as u32;
        self.text.push_str(id);
        self.ends.push(self.text.len() as u32);
        let IdTable { text, ends, of } = self;
        of.insert_unique(hash(id), i, |&j| hash(&text[if j == 0 { 0 } else { ends[j as usize - 1] as usize }..ends[j as usize] as usize]));
    }
}

/// IDs and their numbers, 0 on. Numbers mean the same IDs in every version that has them.
#[derive(Clone)]
pub struct Ids {
    base: Arc<IdTable>,
    recent: Arc<IdTable>,
    /// Shared by every version of the sheet: see `related`.
    origin: Arc<()>,
}

impl Default for Ids {
    fn default() -> Ids {
        Ids { base: Default::default(), recent: Default::default(), origin: Arc::new(()) }
    }
}

impl Ids {
    pub fn len(&self) -> usize {
        self.base.len() + self.recent.len()
    }
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
    pub fn id(&self, n: u32) -> &str {
        let n = n as usize;
        if n < self.base.len() { self.base.at(n) } else { self.recent.at(n - self.base.len()) }
    }
    pub fn find(&self, id: &str) -> Option<u32> {
        self.base.find(id).or_else(|| self.recent.find(id).map(|i| i + self.base.len())).map(|i| i as u32)
    }
    /// An ID's number, given now if it has none.
    pub fn number(&mut self, id: &str) -> u32 {
        if let Some(n) = self.find(id) {
            return n;
        }
        let n = self.len() as u32;
        let alone = Arc::get_mut(&mut self.base).is_some();
        if (alone && self.recent.len() > 0) || self.recent.len() > (self.base.len() / 16).max(4096) {
            let base = Arc::make_mut(&mut self.base);
            (0..self.recent.len()).for_each(|i| base.push(self.recent.at(i)));
            self.recent = Default::default();
        }
        match Arc::get_mut(&mut self.base) {
            Some(b) => b.push(id),
            None => Arc::make_mut(&mut self.recent).push(id),
        }
        n
    }
    /// Room for this many more, if nothing else has these.
    pub fn reserve(&mut self, more: usize) {
        if let Some(b) = Arc::get_mut(&mut self.base) {
            b.reserve(more);
        }
    }
    /// The IDs holding some text (not blank), by number: `f` of each that gives something, in no order.
    pub fn holding<R: Send>(&self, what: &str, f: impl Fn(u32, &str) -> Option<R> + Sync + Send) -> Vec<R> {
        const PIECE: usize = 16 << 10;
        let find = memchr::memmem::Finder::new(what);
        let tables = [(0, &self.base), (self.base.len(), &self.recent)];
        let pieces: Vec<(usize, &IdTable, usize)> = tables.iter().flat_map(|(n, t)| (0..t.len()).step_by(PIECE).map(|i| (*n, &***t, i))).collect();
        each(&pieces, |&(first, t, from)| {
            let mut out = Vec::new();
            let to = (from + PIECE).min(t.len());
            let start = |i: usize| if i == 0 { 0 } else { t.ends[i - 1] as usize };
            let text = &t.text.as_bytes()[..t.ends[to - 1] as usize];
            let (mut p, mut i) = (start(from), from);
            while let Some(k) = find.find(&text[p..]) {
                let at = p + k;
                // The ID it's in: the first to end after it starts.
                i += t.ends[i..to].partition_point(|&e| e as usize <= at);
                if at + what.len() > t.ends[i] as usize {
                    p = at + 1; // across two
                    continue;
                }
                out.extend(f((first + i) as u32, t.at(i)));
                p = t.ends[i] as usize;
                i += 1;
                if i >= to {
                    break;
                }
            }
            out
        })
        .into_iter()
        .flatten()
        .collect()
    }
    /// Versions of one sheet: where a part of it is still shared between them, its numbers mean the same IDs.
    pub fn related(&self, o: &Ids) -> bool {
        Arc::ptr_eq(&self.origin, &o.origin)
    }
}

const PAGE: usize = 1024;
/// A value for each number, in pages copied when written.
#[derive(Clone)]
struct Pages(Arc<Vec<Arc<Vec<u32>>>>);

const NOWHERE: u32 = u32::MAX >> 1;
const DEAD: u32 = 1 << 31;

impl Pages {
    fn get(&self, n: u32) -> u32 {
        self.0.get(n as usize / PAGE).map_or(NOWHERE, |p| p[n as usize % PAGE])
    }
    fn set(&mut self, n: u32, v: u32) {
        let pages = Arc::make_mut(&mut self.0);
        while pages.len() <= n as usize / PAGE {
            pages.push(Arc::new(vec![NOWHERE; PAGE]));
        }
        Arc::make_mut(&mut pages[n as usize / PAGE])[n as usize % PAGE] = v;
    }
}

const RUN: usize = 2048;
#[derive(Clone)]
struct Run {
    id: u32,
    len: u32,
    items: Arc<Vec<u32>>,
}

#[derive(Clone)]
pub struct Axis {
    pub ids: Ids,
    runs: Arc<Vec<Run>>,
    /// The run each number is in, and whether it's deleted.
    run_of: Pages,
    next_run: u32,
    len: u32,
    dead: u32,
}

impl Default for Axis {
    fn default() -> Axis {
        Axis { ids: Ids::default(), runs: Default::default(), run_of: Pages(Default::default()), next_run: 0, len: 0, dead: 0 }
    }
}

impl Axis {
    pub fn from(order: &[Str], dead: &[Str]) -> Axis {
        let mut a = Axis::default();
        order.iter().for_each(|id| a.push(id));
        dead.iter().for_each(|id| a.set_dead(id, true));
        a
    }

    /// How many there are, deleted ones included.
    pub fn len(&self) -> usize {
        self.len as usize
    }
    pub fn is_empty(&self) -> bool {
        self.len == 0
    }
    pub fn live_len(&self) -> usize {
        (self.len - self.dead) as usize
    }

    // ---- by number

    pub fn has(&self, n: u32) -> bool {
        self.run_of.get(n) & !DEAD != NOWHERE
    }
    /// In the order, and not deleted.
    pub fn live(&self, n: u32) -> bool {
        let r = self.run_of.get(n);
        r != NOWHERE && r & DEAD == 0
    }
    pub fn dead(&self, n: u32) -> bool {
        self.run_of.get(n) & DEAD != 0
    }
    pub fn id(&self, n: u32) -> &str {
        self.ids.id(n)
    }
    /// The number of an ID in the order.
    pub fn find(&self, id: &str) -> Option<u32> {
        self.ids.find(id).filter(|&n| self.has(n))
    }

    /// Where it is: its run, and its place there.
    fn place(&self, n: u32) -> (usize, usize) {
        let id = self.run_of.get(n) & !DEAD;
        let r = self.runs.iter().position(|r| r.id == id).expect("a run for every number in the order");
        (r, self.runs[r].items.iter().position(|&x| x == n).expect("the number in its run"))
    }
    /// Its index in the order.
    pub fn pos(&self, n: u32) -> usize {
        let (r, i) = self.place(n);
        self.runs[..r].iter().map(|r| r.len as usize).sum::<usize>() + i
    }
    /// The one before it in the order.
    pub fn before(&self, n: u32) -> Option<u32> {
        let (r, i) = self.place(n);
        if i > 0 { Some(self.runs[r].items[i - 1]) } else { self.runs[..r].last().and_then(|r| r.items.last().copied()) }
    }
    /// Every number, in order.
    pub fn iter(&self) -> impl Iterator<Item = u32> + '_ {
        self.runs.iter().flat_map(|r| r.items.iter().copied())
    }
    /// Every number after one (None: all of them), in order.
    pub fn iter_after(&self, n: Option<u32>) -> impl Iterator<Item = u32> + '_ {
        let (r, i) = n.map_or((0, 0), |n| {
            let (r, i) = self.place(n);
            (r, i + 1)
        });
        self.runs[r.min(self.runs.len())..].iter().enumerate().flat_map(move |(k, run)| run.items[if k == 0 { i } else { 0 }..].iter().copied())
    }
    pub fn iter_live(&self) -> impl Iterator<Item = u32> + '_ {
        self.iter().filter(|&n| !self.dead(n))
    }

    /// Put a number, not in the order now, right after another (None: first).
    pub fn insert(&mut self, after: Option<u32>, n: u32) {
        let (r, i) = match after {
            Some(a) => {
                let (r, i) = self.place(a);
                (r, i + 1)
            }
            None => (0, 0),
        };
        let runs = Arc::make_mut(&mut self.runs);
        let end = r + 1 == runs.len() && runs.get(r).is_some_and(|x| i == x.items.len());
        let fresh = runs.is_empty() || (end && i >= RUN); // at the very end, runs are left full
        let mut id = self.next_run;
        let at = if fresh { runs.len() } else { r };
        if fresh {
            runs.push(Run { id, len: 0, items: Default::default() });
            self.next_run += 1;
        } else {
            id = runs[r].id;
        }
        let run = &mut runs[at];
        let items = Arc::make_mut(&mut run.items);
        items.insert(if fresh { 0 } else { i }, n);
        run.len += 1;
        self.run_of.set(n, id);
        self.len += 1;
        if runs[at].items.len() > RUN {
            let items = Arc::make_mut(&mut runs[at].items);
            let rest = items.split_off(RUN / 2);
            runs[at].len = (RUN / 2) as u32;
            for &x in &rest {
                self.run_of.set(x, self.next_run | (self.run_of.get(x) & DEAD));
            }
            runs.insert(at + 1, Run { id: self.next_run, len: rest.len() as u32, items: Arc::new(rest) });
            self.next_run += 1;
        }
    }

    /// Take a number out of the order. It stays deleted, if it was, when put back.
    pub fn take_out(&mut self, n: u32) -> bool {
        let (r, i) = self.place(n);
        let dead = self.dead(n);
        let runs = Arc::make_mut(&mut self.runs);
        Arc::make_mut(&mut runs[r].items).remove(i);
        runs[r].len -= 1;
        if runs[r].len == 0 {
            runs.remove(r);
        }
        self.run_of.set(n, NOWHERE);
        self.len -= 1;
        self.dead -= dead as u32;
        dead
    }

    pub fn mark(&mut self, n: u32, dead: bool) {
        let r = self.run_of.get(n);
        if r & !DEAD == NOWHERE || (r & DEAD != 0) == dead {
            return;
        }
        self.run_of.set(n, r ^ DEAD);
        if dead { self.dead += 1 } else { self.dead -= 1 }
    }

    // ---- by ID

    /// Put an ID last, as when a document is read. One there already stays where it is.
    pub fn push(&mut self, id: &str) {
        let n = self.ids.number(id);
        if !self.has(n) {
            let last = self.runs.last().and_then(|r| r.items.last().copied());
            self.insert(last, n);
        }
    }
    pub fn has_id(&self, id: &str) -> bool {
        self.find(id).is_some()
    }
    pub fn live_id(&self, id: &str) -> bool {
        self.ids.find(id).is_some_and(|n| self.live(n))
    }
    pub fn dead_id(&self, id: &str) -> bool {
        self.ids.find(id).is_some_and(|n| self.dead(n))
    }
    pub fn set_dead(&mut self, id: &str, dead: bool) {
        if let Some(n) = self.ids.find(id) {
            self.mark(n, dead);
        }
    }
    pub fn order(&self) -> Vec<Str> {
        self.iter().map(|n| self.id(n).into()).collect()
    }
    pub fn dead_ids(&self) -> Vec<Str> {
        if self.dead == 0 { Vec::new() } else { self.iter().filter(|&n| self.dead(n)).map(|n| self.id(n).into()).collect() }
    }

    /// The same IDs in the same order, the same ones deleted.
    pub fn same(&self, o: &Axis) -> bool {
        if self.len != o.len || self.dead != o.dead {
            return false;
        }
        if Arc::ptr_eq(&self.runs, &o.runs) && Arc::ptr_eq(&self.run_of.0, &o.run_of.0) && self.ids.related(&o.ids) {
            return true;
        }
        self.iter().zip(o.iter()).all(|(x, y)| self.dead(x) == o.dead(y) && self.id(x) == o.id(y))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A small random number generator, for tests.
    fn rng(mut s: u64) -> impl FnMut(usize) -> usize {
        move |n| {
            s ^= s << 13;
            s ^= s >> 7;
            s ^= s << 17;
            (s % n as u64) as usize
        }
    }

    /// Random inserts, removals and deletions, against a plain list; older versions stay as they were.
    #[test]
    fn as_a_plain_list() {
        let mut r = rng(0x2545f4914f6cdd1d);
        let mut a = Axis::default();
        let mut v: Vec<(String, bool)> = Vec::new();
        let mut kept: Vec<(Axis, Vec<(String, bool)>)> = Vec::new();
        for i in 0..30_000 {
            match r(if i < 12_000 { 4 } else { 12 }) {
                0..=2 | 8..=10 => {
                    let at = if r(3) == 0 { v.len() } else { r(v.len() + 1) };
                    let n = a.ids.number(&format!("r{i}"));
                    a.insert(at.checked_sub(1).map(|j| a.find(&v[j].0).unwrap()), n);
                    v.insert(at, (format!("r{i}"), false));
                }
                3 | 4 if !v.is_empty() => {
                    let at = r(v.len());
                    let n = a.find(&v[at].0).unwrap();
                    assert_eq!(a.pos(n), at);
                    assert_eq!(a.before(n).map(|n| a.id(n).to_string()), at.checked_sub(1).map(|j| v[j].0.clone()));
                    assert_eq!(a.iter_after(Some(n)).next().map(|n| a.id(n).to_string()), v.get(at + 1).map(|x| x.0.clone()));
                    a.take_out(n);
                    v.remove(at);
                }
                _ if !v.is_empty() => {
                    let at = r(v.len());
                    v[at].1 = !v[at].1;
                    a.set_dead(&v[at].0, v[at].1);
                }
                _ => {}
            }
            if i % 3000 == 0 {
                kept.push((a.clone(), v.clone()));
            }
        }
        kept.push((a, v));
        for (a, v) in &kept {
            assert_eq!(a.len(), v.len());
            assert_eq!(a.live_len(), v.iter().filter(|x| !x.1).count());
            assert!(a.iter().map(|n| (a.id(n).to_string(), a.dead(n))).eq(v.iter().cloned()));
        }
        assert!(kept[2].0.same(&kept[2].0.clone()) && !kept[2].0.same(&kept[3].0));
    }
}
