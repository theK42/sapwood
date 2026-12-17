//! What validation keeps of each row (validate.rs), which reads find entities by: a record of its
//! entity, and where each ID is. Like a document, it's quick to copy: a version of the project has its own.

use super::View;
use super::read::SingletonEntry;
use super::Issue;
use crate::axis;
use crate::formula::book::SheetN;
use crate::formula::engine::{Names, Place};
use crate::json::Str;
use crate::lines::each;
use crate::paged::Paged;
use indexmap::IndexSet;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

pub const NONE: u32 = u32::MAX;

/// A row's entity, as others see it.
#[derive(Clone, Default, Debug)]
pub struct Rec {
    /// Whether the row holds one.
    pub there: bool,
    pub active: bool,
    /// The ID's formula uses ROW() or COLUMN().
    pub positional: bool,
    pub ty: u32,
    /// Its ID's number (NONE for none).
    pub id: u32,
    /// An override row's condition as written (§15.3): `id` is its entity's.
    pub cond: Option<Str>,
    /// The IDs it refers to, each with what the field says of it (`Records.kinds`).
    pub refs: Box<[(u32, u32)]>,
}

/// IDs as written, by number, each knowing its number in lower case.
#[derive(Default, Clone)]
pub struct Ids {
    pub names: axis::Ids,
    /// For each: the number its entities are listed under.
    pub low: Paged<u32>,
    pub lows: axis::Ids,
    /// By the number in lower case: the rows with the ID, active or not.
    pub rows: Paged<Few>,
}
impl Ids {
    /// Room for this many more.
    pub fn reserve(&mut self, more: usize) {
        self.names.reserve(more);
        self.lows.reserve(more);
    }
    pub fn number(&mut self, id: &Str) -> u32 {
        if let Some(n) = self.names.find(id) {
            return n;
        }
        let n = self.names.number(id);
        let low = self.lows.number(&id.to_lowercase());
        self.low.push(low);
        self.rows.grow(low as usize + 1);
        n
    }
}

/// A few rows: most IDs are used once.
#[derive(Default, Clone)]
pub enum Few {
    #[default]
    None,
    One(Place),
    Many(Box<IndexSet<Place>>),
}
impl Few {
    pub fn list(&self) -> Vec<Place> {
        match self {
            Few::None => Vec::new(),
            Few::One(p) => vec![*p],
            Few::Many(l) => l.iter().copied().collect(),
        }
    }
    pub fn add(&mut self, p: Place) {
        match self {
            Few::None => *self = Few::One(p),
            Few::One(q) => *self = Few::Many(Box::new(IndexSet::from([*q, p]))),
            Few::Many(l) => drop(l.insert(p)),
        }
    }
    pub fn remove(&mut self, p: Place) {
        match self {
            Few::One(q) if *q == p => *self = Few::None,
            Few::Many(l) => {
                l.swap_remove(&p);
                if l.len() == 1 {
                    *self = Few::One(l[0]);
                }
            }
            _ => {}
        }
    }
}

/// What a ref's field says of it: the types it may point at, and whether at descendant packs.
pub type RefKind = (Option<Vec<Str>>, bool);

/// A sheet's singletons' fields, and what's wrong with where they are.
pub type Blocks = (Vec<SingletonEntry>, Vec<Issue>);

#[derive(Default, Clone)]
pub struct Records {
    pub ids: Ids,
    pub types: Names,
    pub kinds: Arc<IndexSet<RefKind>>,
    /// By the sheet's number, then the row's.
    pub recs: Vec<Paged<Rec>>,
    /// Rows in singleton blocks.
    pub blocks: HashMap<SheetN, Arc<HashSet<u32>>>,
    pub singletons: HashMap<SheetN, Arc<Blocks>>,
}

impl Records {
    pub fn rec(&self, p: Place) -> Option<&Rec> {
        self.recs.get(p.0 as usize)?.get(p.1 as usize).filter(|r| r.there)
    }
    pub fn id(&self, r: &Rec) -> Option<&str> {
        (r.id != NONE).then(|| self.ids.names.id(r.id))
    }
    pub fn ty(&self, r: &Rec) -> &Str {
        self.types.name(r.ty)
    }
    /// The entities with an ID, ignoring case, in the document's order.
    pub fn with_id(&self, v: &View, id: &str) -> Vec<(Place, &Rec)> {
        let lower = id.to_lowercase();
        self.ids.lows.find(&lower).map_or(Vec::new(), |low| self.listed(v, low))
    }
    pub fn listed(&self, v: &View, low: u32) -> Vec<(Place, &Rec)> {
        let mut l = self.ids.rows[low as usize].list();
        if l.len() > 1 {
            l.sort_by_cached_key(|p| v.order(*p));
        }
        l.into_iter().map(|p| (p, self.rec(p).expect("its record"))).collect()
    }
    /// The active entities whose refs name any of these IDs (by their numbers in lower case), in no order.
    pub fn users(&self, lows: &HashSet<u32>) -> Vec<Place> {
        let pages: Vec<(SheetN, usize, &[Rec])> = (0..).zip(&self.recs).flat_map(|(n, r)| r.pages().map(move |(i, p)| (n, i, p))).collect();
        let pieces: Vec<&[(SheetN, usize, &[Rec])]> = pages.chunks(8).collect();
        let hit = |r: &Rec| r.there && r.active && r.refs.iter().any(|x| lows.contains(&self.ids.low[x.0 as usize]));
        each(&pieces, |l| l.iter().flat_map(|(n, from, recs)| recs.iter().enumerate().filter(|x| hit(x.1)).map(move |(i, _)| (*n, (from + i) as u32))).collect::<Vec<_>>())
        .concat()
    }
    /// For finding references: the rows with the ID; those that may refer to it (commented-out ones all,
    /// as their refs aren't kept); and the sheets with singletons.
    pub fn candidates(&self, v: &View, id: &str) -> (Vec<Place>, Vec<Place>, Vec<SheetN>) {
        let defining = self.with_id(v, id).into_iter().map(|x| x.0).collect();
        let mut using = self.ids.lows.find(&id.to_lowercase()).map_or(Vec::new(), |low| self.users(&HashSet::from([low])));
        for (n, recs) in (0..).zip(&self.recs) {
            using.extend((0..).zip(recs.iter()).filter(|x| x.1.there && !x.1.active).map(|x| (n, x.0)));
        }
        using.sort_by_cached_key(|p| v.order(*p));
        (defining, using, v.data().map(|r| r.n).filter(|n| self.blocks.get(n).is_some_and(|b| !b.is_empty())).collect())
    }}
