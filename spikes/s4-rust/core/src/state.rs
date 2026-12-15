use crate::expr::Expr;
use hashbrown::{DefaultHashBuilder, HashMap, HashTable};
use std::hash::BuildHasher;
use std::sync::Arc;

pub const SHIFT: u32 = 12;
pub const CHUNK: usize = 1 << SHIFT;
pub const MASK: u32 = CHUNK as u32 - 1;

pub const EMPTY: u8 = 0;
pub const NUM: u8 = 1;
pub const BOOL: u8 = 2;
pub const STR: u8 = 3;
pub const ERR: u8 = 4;
/// A formula still to be worked out, and one being worked out (met again: a cycle).
pub const PENDING: u8 = 5;
pub const BUSY: u8 = 6;

pub const ERRORS: [&str; 9] = ["#VALUE!", "#DIV/0!", "#REF!", "#NAME?", "#NUM!", "#N/A", "#NULL!", "#CYCLE!", "#CALC!"];
pub const VALUE: u8 = 0;
pub const DIV0: u8 = 1;
pub const REF: u8 = 2;
pub const NAME: u8 = 3;
pub const NUMBER: u8 = 4;
pub const CYCLE: u8 = 7;

/// Text in one block, and each item's end.
#[derive(Clone, Default)]
pub struct Texts {
    text: String,
    ends: Vec<u32>,
}
impl Texts {
    pub fn get(&self, n: u32) -> &str {
        let from = if n == 0 { 0 } else { self.ends[n as usize - 1] as usize };
        &self.text[from..self.ends[n as usize] as usize]
    }
    pub fn push(&mut self, s: &str) -> u32 {
        self.text.push_str(s);
        self.ends.push(self.text.len() as u32);
        self.ends.len() as u32 - 1
    }
    pub fn len(&self) -> usize {
        self.ends.len()
    }
}

/// Row IDs and their numbers (only ever added to, as in cellstore.ts).
#[derive(Clone, Default)]
pub struct RowIds {
    pub ids: Texts,
    index: HashTable<u32>,
    hasher: DefaultHashBuilder,
}
impl RowIds {
    pub fn find(&self, id: &str) -> Option<u32> {
        self.index.find(self.hasher.hash_one(id), |&n| self.ids.get(n) == id).copied()
    }
    pub fn number(&mut self, id: &str) -> u32 {
        if let Some(n) = self.find(id) {
            return n;
        }
        let n = self.ids.push(id);
        let (ids, hasher) = (&self.ids, &self.hasher);
        self.index.insert_unique(hasher.hash_one(id), n, |&m| hasher.hash_one(ids.get(m)));
        n
    }
}

/// 4,096 rows of a column: each cell's tag and 8 bytes (a number, or where its text is), the
/// text in one block, and which formula each cell holds (0: none) if any do.
#[derive(Clone)]
pub struct Chunk {
    pub tag: Box<[u8; CHUNK]>,
    pub val: Box<[u64; CHUNK]>,
    pub text: String,
    /// Bytes of `text` no cell uses now.
    waste: usize,
    pub fx: Option<Box<[u32; CHUNK]>>,
}
impl Chunk {
    pub fn new() -> Chunk {
        Chunk { tag: Box::new([0; CHUNK]), val: Box::new([0; CHUNK]), text: String::new(), waste: 0, fx: None }
    }
    pub fn str_at(&self, i: usize) -> &str {
        let (from, len) = Chunk::span(self.val[i]);
        &self.text[from..from + len]
    }
    pub fn span(v: u64) -> (usize, usize) {
        ((v >> 32) as usize, (v & 0xffff_ffff) as usize)
    }
    pub fn formula(&self, i: usize) -> u32 {
        self.fx.as_ref().map_or(0, |f| f[i])
    }
    pub fn set_formula(&mut self, i: usize, f: u32) {
        if f != 0 || self.fx.is_some() {
            self.fx.get_or_insert_with(|| Box::new([0; CHUNK]))[i] = f;
        }
    }
    pub fn put(&mut self, i: usize, v: Cell<'_>) {
        if self.tag[i] == STR {
            self.waste += Chunk::span(self.val[i]).1;
            if self.waste > 4096 && self.waste > self.text.len() / 2 {
                self.tag[i] = EMPTY;
                self.pack();
            }
        }
        (self.tag[i], self.val[i]) = match v {
            Cell::Empty => (EMPTY, 0),
            Cell::Num(n) => (NUM, n.to_bits()),
            Cell::Bool(b) => (BOOL, b as u64),
            Cell::Err(e) => (ERR, e as u64),
            Cell::Str(s) => {
                let from = self.text.len();
                self.text.push_str(s);
                (STR, (from as u64) << 32 | s.len() as u64)
            }
        };
    }
    fn pack(&mut self) {
        let mut text = String::with_capacity(self.text.len() - self.waste);
        for i in 0..CHUNK {
            if self.tag[i] == STR {
                let from = text.len();
                let s = self.str_at(i);
                let len = s.len();
                text.push_str(s);
                self.val[i] = (from as u64) << 32 | len as u64;
            }
        }
        self.text = text;
        self.waste = 0;
    }
    pub fn get(&self, i: usize) -> Cell<'_> {
        match self.tag[i] {
            NUM => Cell::Num(f64::from_bits(self.val[i])),
            BOOL => Cell::Bool(self.val[i] != 0),
            STR => Cell::Str(self.str_at(i)),
            ERR => Cell::Err(self.val[i] as u8),
            _ => Cell::Empty,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Cell<'a> {
    Empty,
    Num(f64),
    Bool(bool),
    Str(&'a str),
    Err(u8),
}

#[derive(Clone, Default)]
pub struct Column {
    pub chunks: Vec<Option<Arc<Chunk>>>,
}

#[derive(Clone, Default)]
pub struct Sheet {
    pub id: String,
    pub name: String,
    pub cols: Vec<String>,
    pub rows: Arc<RowIds>,
    /// Row numbers in order, and each number's position.
    pub order: Arc<Vec<u32>>,
    pub pos: Arc<Vec<u32>>,
    pub data: Vec<Arc<Column>>,
}
impl Sheet {
    pub fn chunk(&self, col: usize, row: u32) -> Option<&Chunk> {
        self.data.get(col)?.chunks.get((row >> SHIFT) as usize)?.as_deref()
    }
    pub fn cell(&self, col: usize, row: u32) -> Cell<'_> {
        self.chunk(col, row).map_or(Cell::Empty, |c| c.get((row & MASK) as usize))
    }
    pub fn formula(&self, col: usize, row: u32) -> u32 {
        self.chunk(col, row).map_or(0, |c| c.formula((row & MASK) as usize))
    }
    /// A chunk to write to: copied first if a reader has it.
    pub fn chunk_mut(&mut self, col: usize, row: u32) -> &mut Chunk {
        if self.data.len() <= col {
            self.data.resize_with(col + 1, Default::default);
        }
        let c = Arc::make_mut(&mut self.data[col]);
        let k = (row >> SHIFT) as usize;
        if c.chunks.len() <= k {
            c.chunks.resize_with(k + 1, || None);
        }
        Arc::make_mut(c.chunks[k].get_or_insert_with(|| Arc::new(Chunk::new())))
    }
}

/// Entities by ID: where each is.
#[derive(Clone, Default)]
pub struct Entities {
    pub at: Vec<(u16, u32)>,
    index: HashTable<u32>,
    hasher: DefaultHashBuilder,
}

#[derive(Clone, Default)]
pub struct State {
    pub sheets: Vec<Arc<Sheet>>,
    /// Formulas, by number less one. Those that differ only in their own row share one.
    pub formulas: Arc<Vec<Formula>>,
    pub entities: Arc<Entities>,
    /// Each type's fields, in order: columns C on.
    pub types: Arc<HashMap<String, Vec<String>>>,
}
pub struct Formula {
    pub expr: Expr,
    /// The columns it reads on its own row.
    pub own_row: Vec<u16>,
}

fn id_of(sheets: &[Arc<Sheet>], at: (u16, u32)) -> &str {
    match sheets[at.0 as usize].cell(1, at.1) {
        Cell::Str(s) => s,
        _ => "",
    }
}
impl State {
    pub fn entity(&self, id: &str) -> Option<u32> {
        let e = &*self.entities;
        e.index.find(e.hasher.hash_one(id), |&n| id_of(&self.sheets, e.at[n as usize]) == id).copied()
    }
    /// The type and ID of the entity on a row, if it's one's.
    pub fn entity_on(&self, sheet: usize, row: u32) -> Option<(&str, &str)> {
        let s = &self.sheets[sheet];
        match (s.cell(0, row), s.cell(1, row)) {
            (Cell::Str(t), Cell::Str(id)) if self.types.contains_key(t) => Some((t, id)),
            _ => None,
        }
    }
    pub fn index_entities(&mut self) {
        let mut e = Entities::default();
        for (s, sheet) in self.sheets.iter().enumerate() {
            for &row in sheet.order.iter() {
                if self.entity_on(s, row).is_some() {
                    e.at.push((s as u16, row));
                }
            }
        }
        e.index.reserve(e.at.len(), |_| unreachable!());
        for (n, &at) in e.at.iter().enumerate() {
            e.index.insert_unique(e.hasher.hash_one(id_of(&self.sheets, at)), n as u32, |&m| e.hasher.hash_one(id_of(&self.sheets, e.at[m as usize])));
        }
        self.entities = Arc::new(e);
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub struct Loc {
    pub sheet: u16,
    pub col: u16,
    pub row: u32,
}

/// What reads what, beyond a formula's own row: only the writer needs it.
#[derive(Default)]
pub struct Watch {
    pub cells: HashMap<Loc, Vec<Loc>>,
    pub entities: HashMap<u32, Vec<Loc>>,
}
