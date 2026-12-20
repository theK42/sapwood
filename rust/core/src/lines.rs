//! The document in lines (DESIGN §12.4; core's ops/doclines.ts, which says what they are). The
//! same document gives the same lines, byte for byte, from this core and the TypeScript one.

use crate::axis::Axis;
use crate::doc::{Content, Doc, Sheet, layout_from, pairs, sheet_from, strings};
use crate::grid::Slot;
use crate::json::{Json, Parser, Str, write_num, write_str};
use crate::obj;
use crate::share;
use crate::text::js_cmp;
use std::borrow::Cow;
use std::sync::Arc;

const PIECE_ROWS: u32 = 2048;
const MIN_ROWS: usize = 256;
const MAX_ROWS: usize = 4 * PIECE_ROWS as usize;

/// FNV-1a over UTF-16 units: where a piece ends.
fn fnv(s: &str) -> u32 {
    s.encode_utf16().fold(0x811c9dc5, |h, c| (h ^ c as u32).wrapping_mul(0x01000193))
}

/// The core's threads, each with stack for the deepest JSON taken (json.rs's MAX_DEPTH). In pools
/// apart, as a pool gives a newcomer a thread only once its own work runs out: a small read would
/// wait for all of a search, or for a project being opened.
#[cfg(feature = "threads")]
mod pools {
    use rayon::{ThreadPool, ThreadPoolBuilder};
    use std::cell::Cell;
    use std::sync::LazyLock;

    #[derive(Clone, Copy, PartialEq)]
    pub enum Kind {
        /// Not one of these.
        Other,
        /// Starts each thing asked for, and does what one thread can.
        Front,
        /// What's shared out among threads.
        Wide,
        /// A writer's work, behind readers': `writing`.
        Writer,
    }
    thread_local!(static KIND: Cell<Kind> = const { Cell::new(Kind::Other) });
    pub fn here() -> Kind {
        KIND.get()
    }
    /// As many as rayon would have: not asked of it, as on a pool's thread it says how many that has.
    fn threads() -> usize {
        let asked = std::env::var("RAYON_NUM_THREADS").ok().and_then(|n| n.parse().ok()).filter(|&n| n > 0);
        asked.unwrap_or_else(|| std::thread::available_parallelism().map_or(1, |n| n.get()))
    }
    fn pool(kind: Kind, name: &'static str, threads: usize) -> ThreadPool {
        ThreadPoolBuilder::new().num_threads(threads).stack_size(64 << 20).thread_name(move |i| format!("sapwood-{name}-{i}")).start_handler(move |_| KIND.set(kind)).build().expect("threads")
    }
    pub static FRONT: LazyLock<ThreadPool> = LazyLock::new(|| pool(Kind::Front, "front", threads().clamp(1, 8)));
    pub static WIDE: LazyLock<ThreadPool> = LazyLock::new(|| pool(Kind::Wide, "wide", threads()));
    pub static WRITER: LazyLock<ThreadPool> = LazyLock::new(|| pool(Kind::Writer, "writer", threads().div_ceil(2)));
}

/// Run where there's stack for the deepest JSON taken (json.rs's MAX_DEPTH): on one of the core's
/// own threads, if it has them. Without, the caller sees to it.
pub fn roomy<R: Send>(f: impl FnOnce() -> R + Send) -> R {
    #[cfg(feature = "threads")]
    if pools::here() == pools::Kind::Other {
        return pools::FRONT.install(f);
    }
    f()
}
/// As `roomy`, for work that readers shouldn't wait for: on threads of its own, half as many.
pub fn writing<R: Send>(f: impl FnOnce() -> R + Send) -> R {
    #[cfg(feature = "threads")]
    return pools::WRITER.install(f);
    #[cfg(not(feature = "threads"))]
    f()
}

/// `f` of each item, on many threads if there are any, in order.
pub fn each<'a, T: Sync, R: Send>(items: &'a [T], f: impl Fn(&'a T) -> R + Sync + Send) -> Vec<R> {
    #[cfg(feature = "threads")]
    {
        use pools::Kind;
        use rayon::prelude::*;
        let all = || items.par_iter().map(f).collect();
        if items.len() > 1 && matches!(pools::here(), Kind::Front | Kind::Other) { pools::WIDE.install(all) } else { all() }
    }
    #[cfg(not(feature = "threads"))]
    items.iter().map(f).collect()
}
/// Lines worked on at once: enough for every thread, few enough not to hold the whole project as text.
const BATCH: usize = 96;

// ------------------------------------------------------------ writing

/// The document's lines, each without its newline.
pub fn write<E>(doc: &Doc, mut out: impl FnMut(String) -> Result<(), E>) -> Result<(), E> {
    out(Json::from(doc.header_json(true)).to_string())?;
    doc.sheets.values().try_for_each(|s| write_sheet(s, &mut out))
}

/// A sheet's lines: the sheet, then its rows in pieces.
pub fn write_sheet<E>(s: &Sheet, out: &mut impl FnMut(String) -> Result<(), E>) -> Result<(), E> {
    let cols = obj! {"order": &s.cols.order()[..], "dead": &s.cols.dead_ids()[..]};
    let head = obj! {"id": &s.id, "name": &s.name, "pack": &s.pack, "kind": s.kind.name(), "cols": cols, "layouts": s.layouts_json(true)};
    out(obj! {"sheet": head}.to_string())?;

    let mut pieces: Vec<Vec<u32>> = Vec::new();
    let mut cur = Vec::new();
    for n in s.rows.iter() {
        cur.push(n);
        if cur.len() >= MAX_ROWS || (cur.len() >= MIN_ROWS && fnv(s.rows.id(n)).is_multiple_of(PIECE_ROWS)) {
            pieces.push(std::mem::take(&mut cur));
        }
    }
    if !cur.is_empty() || pieces.is_empty() {
        pieces.push(cur);
    }
    // Columns in order, then any not in it. What's on rows not in the order (there shouldn't be
    // any) goes with the last piece, so nothing is lost.
    let mut cols: Vec<u32> = s.cols.iter().collect();
    let mut strays: Vec<u32> = (0..s.cols.ids.len() as u32).filter(|&c| !s.cols.has(c)).collect();
    strays.sort_by(|&a, &b| js_cmp(s.cols.id(a), s.cols.id(b)));
    cols.extend(strays);
    let extra: Vec<u32> = (0..s.rows.ids.len() as u32).filter(|&r| !s.rows.has(r)).collect();
    let last = pieces.len() - 1;
    let pieces: Vec<(Vec<u32>, &[u32])> = pieces.into_iter().enumerate().map(|(i, p)| (p, if i == last { &extra[..] } else { &[] })).collect();
    for batch in pieces.chunks(BATCH) {
        for line in each(batch, |(rows, extra)| piece_line(s, &cols, rows, extra)) {
            out(line)?;
        }
    }
    Ok(())
}

fn piece_line(s: &Sheet, cols: &[u32], rows: &[u32], extra: &[u32]) -> String {
    let mut o = String::from("{\"piece\":");
    write_str(&s.id, &mut o);
    let ids = |o: &mut String, only_dead: bool| {
        let mut first = true;
        for &n in rows.iter().filter(|&&n| !only_dead || s.rows.dead(n)) {
            if !std::mem::take(&mut first) {
                o.push(',');
            }
            write_str(s.rows.id(n), o);
        }
    };
    o.push_str(",\"rows\":[");
    ids(&mut o, false);
    o.push_str("],\"dead\":[");
    ids(&mut o, true);
    // [[row,[[col,x],…]],…], of the rows that have any.
    let table = |o: &mut String, put: &dyn Fn(&mut String, u32, u32) -> bool| {
        o.push('[');
        let start = o.len();
        for &r in rows.iter().chain(extra) {
            let mark = o.len();
            o.push_str(if mark > start { ",[" } else { "[" });
            write_str(s.rows.id(r), o);
            o.push_str(",[");
            let mut any = false;
            for &c in cols {
                let before = o.len();
                o.push_str(if any { ",[" } else { "[" });
                write_str(s.cols.id(c), o);
                o.push(',');
                if put(o, r, c) {
                    o.push(']');
                    any = true;
                } else {
                    o.truncate(before);
                }
            }
            if any { o.push_str("]]") } else { o.truncate(mark) }
        }
        o.push(']');
    };
    o.push_str("],\"cells\":");
    table(&mut o, &|o, r, c| s.cells.get(r, c).inspect(|x| write_slot(*x, s.rows.id(r), o)).is_some());
    o.push_str(",\"formats\":");
    if s.formats.is_empty() { o.push_str("[]") } else { table(&mut o, &|o, r, c| s.formats.get(r, c).inspect(|f| o.push_str(f)).is_some()) }
    o.push_str(",\"rowFlags\":[");
    let mut first = true;
    for r in rows.iter().chain(extra) {
        let Some(f) = s.flags.get(r) else { continue };
        let mut f = f.clone();
        f.sort_by(|a, b| js_cmp(a, b));
        if !std::mem::take(&mut first) {
            o.push(',');
        }
        Json::from(vec![s.rows.id(*r).into(), f[..].into()]).write(&mut o);
    }
    o.push_str("]}");
    o
}

/// A cell's content as JSON.
pub fn write_slot(x: Slot, row: &str, o: &mut String) {
    match x {
        Slot::Bad(b) => return o.push_str(b),
        Slot::Blank => return o.push_str("null"),
        Slot::Formula(f, rows) => {
            o.push_str("{\"f\":");
            o.push_str(&share::formula_json(f, rows, row));
        }
        Slot::Num(n) => {
            o.push_str("{\"v\":");
            write_num(n, o);
        }
        Slot::Bool(b) => o.push_str(if b { "{\"v\":true" } else { "{\"v\":false" }),
        Slot::Text(t) => {
            o.push_str("{\"v\":");
            write_str(t, o);
        }
    }
    o.push('}');
}

// ------------------------------------------------------------ reading

/// A cell read from a line, its text still the line's if it can be.
enum Held<'a> {
    Num(f64),
    Bool(bool),
    Text(Cow<'a, str>),
    Formula((Arc<str>, String)),
    Bad(Str),
}

/// `[[row, [[col, value], …]], …]`
type Table<'a, T> = Vec<(Cow<'a, str>, Vec<(Cow<'a, str>, T)>)>;

#[derive(Default)]
struct Piece<'a> {
    sheet: Cow<'a, str>,
    rows: Vec<Cow<'a, str>>,
    dead: Vec<Cow<'a, str>>,
    cells: Table<'a, Option<Held<'a>>>,
    formats: Table<'a, Arc<str>>,
    flags: Vec<(Str, Vec<Str>)>,
}

enum Line<'a> {
    Piece(Piece<'a>),
    Other(Json),
}

fn table<'a, T>(p: &mut Parser<'a>, read: impl Fn(&mut Parser<'a>, &str) -> Result<T, String>) -> Result<Table<'a, T>, String> {
    let mut out = Vec::new();
    p.list(|p| {
        p.want(b'[')?;
        let row = p.string()?;
        p.want(b',')?;
        let mut cells = Vec::new();
        p.list(|p| {
            p.want(b'[')?;
            let col = p.string()?;
            p.want(b',')?;
            cells.push((col, read(p, &row)?));
            p.want(b']')
        })?;
        out.push((row, cells));
        p.want(b']')
    })?;
    Ok(out)
}

fn held<'a>(p: &mut Parser<'a>, row: &str) -> Result<Option<Held<'a>>, String> {
    let start = p.at;
    if p.eat(b'{') {
        // As Sapwood writes them, {"v":…} or {"f":…}: read without making a value of them.
        let k = p.string()?;
        p.want(b':')?;
        let quick = match &*k {
            "v" if p.peek() == b'"' => Some(Held::Text(p.string()?)),
            "v" => match p.value()? {
                Json::Num(n) => Some(Held::Num(n)),
                Json::Bool(b) => Some(Held::Bool(b)),
                _ => None,
            },
            "f" => Some(Held::Formula(share::formula(p.raw()?, row)?)),
            _ => None,
        };
        if quick.is_some() && p.eat(b'}') {
            return Ok(quick);
        }
        p.at = start;
    }
    Ok(match Content::from_json(&p.value()?)? {
        None => None,
        Some(Content::Num(n)) => Some(Held::Num(n)),
        Some(Content::Bool(b)) => Some(Held::Bool(b)),
        Some(Content::Text(t)) => Some(Held::Text(Cow::Owned(t.to_string()))),
        Some(Content::Formula(f)) => Some(Held::Formula(share::formula(&f, row)?)),
        Some(Content::Bad(b)) => Some(Held::Bad(b)),
    })
}

fn parse_line(text: &str) -> Result<Line<'_>, String> {
    if !text.starts_with("{\"piece\"") {
        return Json::parse(text).map(Line::Other);
    }
    let mut p = Parser::new(text);
    let mut out = Piece::default();
    p.object(|p, k| {
        match &*k {
            "piece" => out.sheet = p.string()?,
            "rows" => p.list(|p| p.string().map(|s| out.rows.push(s)))?,
            "dead" => p.list(|p| p.string().map(|s| out.dead.push(s)))?,
            "cells" => out.cells = table(p, held)?,
            "formats" => out.formats = table(p, |p, _| share::format(p.raw()?))?,
            "rowFlags" => {
                for (r, f) in pairs(Some(&p.value()?))? {
                    out.flags.push((r.clone(), strings(Some(f))?));
                }
            }
            _ => drop(p.value()?),
        }
        Ok(())
    })?;
    p.end()?;
    Ok(Line::Piece(out))
}

/// Columns' numbers, guessed from the row before: rows mostly fill the same columns.
#[derive(Default)]
struct Guess<'a>(Vec<(Cow<'a, str>, u32)>);
impl<'a> Guess<'a> {
    fn col(&mut self, i: usize, id: Cow<'a, str>, cols: &mut Axis) -> u32 {
        if let Some((c, n)) = self.0.get(i)
            && *c == id
        {
            return *n;
        }
        let n = cols.ids.number(&id);
        self.0.truncate(i);
        self.0.push((id, n));
        n
    }
}

fn add_piece(s: &mut Sheet, p: Piece) {
    p.rows.iter().for_each(|r| s.rows.push(r));
    p.dead.iter().for_each(|r| s.rows.set_dead(r, true));
    let mut guess = Guess::default();
    for (r, cells) in p.cells {
        let r = s.rows.ids.number(&r);
        for (i, (c, v)) in cells.into_iter().enumerate() {
            let c = guess.col(i, c, &mut s.cols);
            let slot = v.as_ref().map(|v| match v {
                Held::Num(n) => Slot::Num(*n),
                Held::Bool(b) => Slot::Bool(*b),
                Held::Text(t) => Slot::Text(t),
                Held::Formula((f, rows)) => Slot::Formula(f, rows),
                Held::Bad(b) => Slot::Bad(b),
            });
            s.cells.set(r, c, slot);
        }
    }
    let mut guess = Guess::default();
    for (r, fs) in p.formats {
        let r = s.rows.ids.number(&r);
        for (i, (c, f)) in fs.into_iter().enumerate() {
            let c = guess.col(i, c, &mut s.cols);
            s.formats.set(r, c, Some(&f));
        }
    }
    for (r, f) in p.flags {
        s.put_flags(&r, f);
    }
}

fn finish(doc: &mut Option<Doc>, s: Option<Sheet>) {
    if let (Some(d), Some(mut s)) = (doc.as_mut(), s) {
        s.cells.shrink();
        s.formats.shrink();
        d.sheets.insert(s.id.clone(), Arc::new(s));
    }
}

/// A document from its lines, taken from `next` until it gives none.
pub fn read(mut next: impl FnMut() -> Result<Option<String>, String>) -> Result<Doc, String> {
    let mut doc: Option<Doc> = None;
    let mut sheet: Option<Sheet> = None;
    let mut n = 0;
    loop {
        let mut batch: Vec<(usize, String)> = Vec::new();
        while batch.len() < BATCH {
            let Some(line) = next()? else { break };
            n += 1;
            if !line.trim().is_empty() {
                batch.push((n, line));
            }
        }
        if batch.is_empty() {
            break;
        }
        for ((n, _), line) in batch.iter().zip(each(&batch, |(_, text)| parse_line(text.trim()))) {
            let line = line.map_err(|e| format!("Line {n}: {e}"))?;
            if doc.is_none() {
                doc = Some(match &line {
                    Line::Other(j) if matches!(j.get("lines"), Some(Json::Bool(true))) => Doc::header(j)?,
                    _ => return Err("Not a Sapwood document in lines".into()),
                });
                continue;
            }
            match line {
                Line::Piece(p) => match &mut sheet {
                    Some(s) if *s.id == *p.sheet => add_piece(s, p),
                    _ => return Err(format!("Line {n}: rows of sheet {} where its sheet isn't", p.sheet)),
                },
                Line::Other(j) => {
                    let Some(h) = j.get("sheet") else { return Err(format!("Line {n}: not a part of a Sapwood document")) };
                    finish(&mut doc, sheet.take());
                    let mut s = sheet_from(h)?;
                    let ids = |k: &str| strings(h.get("cols").and_then(|c| c.get(k)));
                    s.cols = Axis::from(&ids("order")?, &ids("dead")?);
                    for (t, l) in pairs(h.get("layouts"))? {
                        s.layouts.insert(t.clone(), Arc::new(layout_from(l)?));
                    }
                    sheet = Some(s);
                }
            }
        }
    }
    finish(&mut doc, sheet);
    doc.ok_or_else(|| "Not a Sapwood document: it's empty".into())
}

/// A document from a file's lines in either form: in lines, or one JSON document (core's docFromAnyLines).
pub fn read_any(mut next: impl FnMut() -> Result<Option<String>, String>) -> Result<Doc, String> {
    let Some(first) = next()? else { return Err("Not a Sapwood document: it's empty".into()) };
    let in_lines = |j: &Json| j.text("format").is_some_and(|f| **f == *"sapwood-doc") && matches!(j.get("lines"), Some(Json::Bool(true)));
    if Json::parse(&first).is_ok_and(|j| in_lines(&j)) {
        let mut first = Some(first);
        return read(move || if first.is_some() { Ok(first.take()) } else { next() });
    }
    let mut all = first;
    while let Some(l) = next()? {
        all.push('\n');
        all.push_str(&l);
    }
    Doc::from_json(&Json::parse(&all)?)
}
