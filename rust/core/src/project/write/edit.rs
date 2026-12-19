//! The grid's edits (core's api/sheetedit.ts), by 0-based position on a sheet: typing, pasting and
//! clearing cells, filling, formats, and inserting, deleting and moving rows and columns. Typing
//! past the sheet's end makes the rows or columns up to it first, in the same change.

use super::super::read::column_spec;
use super::super::version::{Answer, Refused, refuse};
use super::columns::{Columns, kept_overlays};
use super::marks::{BASIS, format_of};
use super::{Change, Planned, Writer, set_cell};
use crate::apply::undo_all;
use crate::doc::{AxisKind, Format, Kind};
use crate::formula::bind::{self, move_formula};
use crate::formula::book::SheetN;
use crate::formula::engine::Key;
use crate::formula::js;
use crate::formula::parse::number_to_col;
use crate::grid::Slot;
use crate::json::{Json, Map, Str};
use crate::op::Op;
use crate::resolve::{FieldType, RowClass, classify};
use crate::share;
use crate::text::{js_trim, units};
use std::collections::{BTreeSet, HashMap};

/// The most rows (columns) a typed formula's spill adds to the sheet; past that it shows #SPILL!.
const MAX_SPILL: (usize, usize) = (10_000, 200);
/// How far past the sheet's end a move may land (the grid shows some blank rows and columns there).
fn max_landing_past(axis: AxisKind) -> usize {
    if axis == AxisKind::Row { 10_000 } else { 200 }
}

/// What to put in a cell by position; `format` is set too when it's given (None in it clears it).
struct CellEdit {
    row: f64,
    col: f64,
    input: Str,
    format: Option<Option<Format>>,
}
/// A block of cells, by position.
#[derive(Clone, Copy)]
struct Rect {
    row: i64,
    col: i64,
    rows: i64,
    cols: i64,
}

fn number(j: &Json, k: &str) -> f64 {
    if let Some(Json::Num(n)) = j.get(k) { *n } else { f64::NAN }
}
fn whole(j: &Json, k: &str) -> i64 {
    number(j, k) as i64
}
fn rect(j: Option<&Json>) -> Rect {
    let j = j.unwrap_or(&Json::Null);
    Rect { row: whole(j, "row"), col: whole(j, "col"), rows: whole(j, "rows"), cols: whole(j, "cols") }
}
fn format_json(j: &Json) -> Option<Format> {
    j.obj().map(|_| share::format(&j.to_string()).expect("its own JSON"))
}

/// The fields of types with rows on the sheet, by the column that holds each whole.
type Fields = HashMap<Str, HashMap<u32, usize>>;

impl Writer {
    /// One of the grid's edits, as the web app makes it (DESIGN §12.4 step 5).
    pub fn edit_sheet(&mut self, sheet: &str, edit: &Json, pack: Option<&Str>) -> Answer<Change> {
        let t = |k: &str| edit.text(k).map_or("undefined", |t| t);
        match t("kind") {
            "columns" => return self.set_columns(sheet, t("type"), t("field"), Columns::from_json(edit.get("to").unwrap_or(&Json::Null)), pack),
            "addColumn" => return self.add_column(sheet, t("type"), t("spec"), pack),
            _ => {}
        }
        self.write(false, true, |w| {
            let n = w.any_sheet(sheet, pack)?;
            w.grid_edit(n, edit).map_err(|e| Refused { code: if e.code == "op" { "bad-value" } else { e.code }, ..e })?;
            Ok(Planned::from(w.translation_marks(n, &w.grown.ops)))
        })
    }

    fn grid_edit(&mut self, n: SheetN, e: &Json) -> Answer<()> {
        let axis = if e.text("axis").is_some_and(|a| **a == *"col") { AxisKind::Col } else { AxisKind::Row };
        match e.text("kind").map_or("", |k| k) {
            "cells" => {
                let input = |c: &Json| c.text("input").cloned().unwrap_or_else(|| "".into());
                let cells = e.get("cells").and_then(Json::arr).into_iter().flatten();
                self.type_cells(n, cells.map(|c| CellEdit { row: number(c, "row"), col: number(c, "col"), input: input(c), format: c.get("format").map(format_json) }).collect())
            }
            "cell" => {
                let s = self.s(n);
                let at = |axis: AxisKind, k: &str| {
                    let i = s.axis(axis).ids.find(e.text(k)?)?;
                    if axis == AxisKind::Row { self.p.eng.book.rows(self.doc(), n).pos(i) } else { self.p.eng.book.cols(self.doc(), n).pos(i) }
                };
                let (Some(r), Some(c)) = (at(AxisKind::Row, "row"), at(AxisKind::Col, "col")) else { return refuse("op", "The cell isn't there now: its row or column was deleted") };
                let input = e.text("input").cloned().unwrap_or_else(|| "".into());
                self.type_cells(n, vec![CellEdit { row: r as f64 - 1.0, col: c as f64 - 1.0, input, format: None }])
            }
            "insert" => {
                let (at, count, len) = (whole(e, "at"), whole(e, "count"), self.len(n, axis));
                if count < 1 || at < 0 || at as usize > len || (axis == AxisKind::Col && (at as usize) < self.fixed_cols(n)) {
                    return Ok(());
                }
                self.pins(n, axis, (at as usize) < len)?;
                self.insert_at(n, axis, at as usize, count as usize)
            }
            "remove" => {
                let Some((from, count)) = self.can_change(n, axis, whole(e, "from"), whole(e, "count")) else { return Ok(()) };
                self.pins(n, axis, true)?;
                let ids = self.live_ids(n, axis)[from..from + count].to_vec();
                self.stage(Op::Delete { sheet: self.sheet_id(n), axis, ids })
            }
            "move" => {
                let (from, to) = (whole(e, "from"), whole(e, "to"));
                let Some((at, count)) = self.can_change(n, axis, from, whole(e, "count")) else { return Ok(()) };
                if to < 0 || to as usize >= self.len(n, axis) || (axis == AxisKind::Col && (to as usize) < self.fixed_cols(n)) || to == from {
                    return Ok(());
                }
                self.pins(n, axis, true)?;
                // Where they end up is where they go once taken out.
                let mut rest = self.live_ids(n, axis);
                let ids: Vec<Str> = rest.drain(at..at + count).collect();
                let k = (to as usize).min(rest.len());
                let after = k.checked_sub(1).map(|i| rest[i].clone());
                self.stage(Op::Move { sheet: self.sheet_id(n), axis, after, ids })
            }
            "moveTo" => {
                let set = e.get("indices").and_then(Json::arr).into_iter().flatten().filter_map(|x| if let Json::Num(i) = x { Some(*i as i64) } else { None });
                self.move_to(n, axis, set, whole(e, "before"))
            }
            "fill" => self.fill(n, rect(e.get("from")), rect(e.get("to"))),
            "format" => self.format_range(n, rect(e.get("range")), e.get("change").and_then(Json::obj)),
            _ => Ok(()),
        }
    }

    fn len(&self, n: SheetN, axis: AxisKind) -> usize {
        if axis == AxisKind::Row { self.rows(n).len() } else { self.cols(n).len() }
    }
    fn live_ids(&self, n: SheetN, axis: AxisKind) -> Vec<Str> {
        let (a, live) = (self.s(n).axis(axis), if axis == AxisKind::Row { self.rows(n) } else { self.cols(n) });
        live.iter().map(|&i| a.id(i).into()).collect()
    }
    /// On a data sheet, columns A and B are the type and ID: they stay first (§6.2).
    fn fixed_cols(&self, n: SheetN) -> usize {
        if self.s(n).kind == Kind::Scratch { 0 } else { self.cols(n).len().min(2) }
    }
    /// The rows or columns at [from, from+count) that may be deleted or moved: where, and how many.
    fn can_change(&self, n: SheetN, axis: AxisKind, from: i64, count: i64) -> Option<(usize, usize)> {
        let len = self.len(n, axis);
        if count < 1 || from < 0 || from as usize >= len || (axis == AxisKind::Col && (from as usize) < self.fixed_cols(n)) {
            return None;
        }
        Some((from as usize, (count as usize).min(len - from as usize)))
    }
    /// Insert before a position (0-based; the end is fine).
    fn insert_at(&mut self, n: SheetN, axis: AxisKind, at: usize, count: usize) -> Answer<()> {
        let after = at.checked_sub(1).map(|i| {
            let live = if axis == AxisKind::Row { self.rows(n) } else { self.cols(n) };
            self.s(n).axis(axis).id(live[i]).into()
        });
        let ids = self.fresh(n, axis, count);
        self.stage(Op::Insert { sheet: self.sheet_id(n), axis, after, ids })
    }
    /// Before columns change on a data sheet, each type's fields are fixed to their columns.
    fn pins(&mut self, n: SheetN, axis: AxisKind, shifts: bool) -> Answer<()> {
        if axis == AxisKind::Col && shifts && self.s(n).kind != Kind::Scratch {
            let sheet = self.sheet_id(n);
            let free: Vec<Str> = self.types_on(n).into_iter().filter(|t| !self.s(n).layouts.contains_key(t)).collect();
            let ops: Vec<Op> = free.into_iter().map(|ty| Op::SetLayout { sheet: sheet.clone(), layout: Some(self.layout(n, &ty).into()), ty }).collect();
            self.stage_all(ops)?;
        }
        Ok(())
    }
    /// Ops applied now, as one.
    fn stage_all(&mut self, ops: Vec<Op>) -> Answer<()> {
        if !ops.is_empty() {
            let back = self.apply(&ops)?;
            self.grown.ops.extend(ops);
            self.grown.inverses.push(back);
        }
        Ok(())
    }

    // -------------------------------------------------------- typing

    /// Type these inputs: the rows and columns they need first, then the cells.
    fn type_cells(&mut self, n: SheetN, cells: Vec<CellEdit>) -> Answer<()> {
        if cells.is_empty() {
            return Ok(());
        }
        let fits = |x: f64| x >= 0.0 && x.fract() == 0.0 && x.is_finite();
        if let Some(c) = cells.iter().find(|c| !fits(c.row) || !fits(c.col)) {
            return refuse("op", format!("No cell at row {}, column {}", js::show(c.row), js::show(c.col)));
        }
        if let Some(c) = cells.iter().find(|c| c.col >= 18_278.0) {
            return refuse("error", format!("bad cell address {}{}", number_to_col(c.col as usize + 1), c.row + 1.0)); // past ZZZ
        }
        let (rows, cols) = (self.len(n, AxisKind::Row), self.len(n, AxisKind::Col));
        let most = |at: fn(&CellEdit) -> f64| cells.iter().map(at).fold(0.0, f64::max) as usize + 1;
        let (need_rows, need_cols) = (most(|c| c.row), most(|c| c.col));
        if need_rows > rows {
            self.insert_at(n, AxisKind::Row, rows, need_rows - rows)?;
        }
        if need_cols > cols {
            self.insert_at(n, AxisKind::Col, cols, need_cols - cols)?;
        }
        let sheet = self.sheet_id(n);
        let mut fields = Fields::new();
        // Written together where none depends on another: what a row's column A says is read as the next is typed.
        let mut pending: Vec<Op> = Vec::new();
        let mut typed = false;
        for c in &cells {
            let (row, col) = (self.rows(n)[c.row as usize], self.cols(n)[c.col as usize]);
            if c.col >= 2.0 && typed {
                self.stage_all(std::mem::take(&mut pending))?;
                typed = false;
            }
            let input = self.typed(n, row, col, c.col as usize, &c.input, &mut fields);
            let mut appends = Vec::new();
            let sheets = &mut self.p.eng.sheets;
            let content = bind::parse_input(&input, &sheets.doc, &mut sheets.book, n, &mut appends);
            if !appends.is_empty() {
                self.stage_all(std::mem::take(&mut pending))?;
                self.append(appends)?;
            }
            let (row, at) = (self.row_id((n, row)), self.col_id(n, col));
            pending.push(set_cell(&sheet, &row, &at, content));
            if let Some(format) = &c.format {
                pending.push(Op::SetFormat { sheet: sheet.clone(), row, col: at, format: format.clone(), hidden: false });
            }
            typed |= c.col == 0.0;
        }
        self.stage_all(pending)?;
        // A formula typed whose array needs more rows or columns than the sheet has: add them, so it spills.
        let (mut rows, mut cols) = (0, 0);
        for c in &cells {
            if let Some((r, k)) = self.p.eng.spill_needs(Key::new(n, self.rows(n)[c.row as usize], self.cols(n)[c.col as usize])) {
                (rows, cols) = (rows.max(r), cols.max(k));
            }
        }
        if rows > 0 && rows <= MAX_SPILL.0 {
            self.insert_at(n, AxisKind::Row, self.len(n, AxisKind::Row), rows)?;
        }
        if cols > 0 && cols <= MAX_SPILL.1 {
            self.insert_at(n, AxisKind::Col, self.len(n, AxisKind::Col), cols)?;
        }
        Ok(())
    }

    /// What typing `input` in a cell writes. In a cell holding a whole list of plain values or IDs,
    /// a plain list is written as the JSON the cell holds, as the CLI reads it (`a, b` is
    /// `["a","b"]`). Anything else is written as typed.
    fn typed(&self, n: SheetN, row: u32, col: u32, pos: usize, input: &Str, fields: &mut Fields) -> Str {
        let s = self.s(n);
        if s.kind == Kind::Scratch || pos < 2 {
            return input.clone();
        }
        let schema = self.doc().schema.resolved();
        let a = self.cols(n)[0];
        let a = match s.cells.get(row, a) {
            Some(Slot::Text(t)) => bind::typed_text(t),
            Some(_) => self.p.eng.sheets.input(Key::new(n, row, a)),
            None => return input.clone(),
        };
        if a.starts_with('=') {
            return input.clone();
        }
        let RowClass::Entity(name) = classify(schema, &a) else { return input.clone() };
        let ty = &schema.types[&name];
        let at = fields.entry(name).or_insert_with_key(|name| {
            let layout = [self.layout(n, name), kept_overlays(s, name)].concat();
            let whole = |c: &crate::doc::LayoutColumn| Some((s.cols.ids.find(&c.col)?, column_spec(schema, ty, c)?));
            layout.iter().filter_map(whole).filter_map(|(c, spec)| Some((c, ty.fields.iter().position(|f| *f.name == *spec)?))).collect()
        });
        at.get(&col).map_or_else(|| input.clone(), |&i| list_text(&ty.fields[i].ty, input))
    }

    // -------------------------------------------------------- moving, filling, formats

    /// Move these rows or columns (any, not only side by side) so they land together just before
    /// `before`, as the sheet is now. Landing past the sheet's end, the blank rows or columns up to
    /// there are made first, in the same change.
    fn move_to(&mut self, n: SheetN, axis: AxisKind, indices: impl Iterator<Item = i64>, before: i64) -> Answer<()> {
        let min = if axis == AxisKind::Col { self.fixed_cols(n) } else { 0 };
        let len = self.len(n, axis);
        let set: BTreeSet<usize> = indices.filter(|&i| i >= min as i64 && i < len as i64).map(|i| i as usize).collect();
        if set.is_empty() || before < min as i64 || before > (len + max_landing_past(axis)) as i64 {
            return Ok(());
        }
        let before = before as usize;
        // The fields are pinned to their columns first; if nothing then moves, that's undone.
        self.pins(n, axis, true)?;
        if before > len {
            self.insert_at(n, axis, len, before - len)?;
        }
        let live = self.live_ids(n, axis);
        let after = (0..before.min(live.len())).rev().find(|i| !set.contains(i));
        // Together already, and there: nothing moves.
        let first = after.map_or(0, |i| i + 1);
        if set.iter().enumerate().all(|(k, &i)| i == first + k) {
            let grown = std::mem::take(&mut self.grown);
            self.take_back(&undo_all(grown.inverses));
            return Ok(());
        }
        let ids = set.iter().map(|&i| live[i].clone()).collect();
        self.stage(Op::Move { sheet: self.sheet_id(n), axis, after: after.map(|i| live[i].clone()), ids })
    }

    /// Fill `to` from `from` (the fill handle, Ctrl+D, Ctrl+R), as Excel and Sheets do. Along the
    /// fill, each line of the source carries on as a series when it is two or more numbers with a
    /// steady step (1, 2 gives 3, 4…), or text ending in such numbers ("Wave 1", "Wave 2" gives
    /// "Wave 3"). Anything else repeats, formulas moving with each copy. A single cell is never
    /// taken for a series. Formats repeat.
    fn fill(&mut self, n: SheetN, from: Rect, to: Rect) -> Answer<()> {
        if from.rows < 1 || from.cols < 1 {
            return Ok(());
        }
        let down = to.col == from.col && to.cols == from.cols && (to.row < from.row || to.row + to.rows > from.row + from.rows);
        let across = to.row == from.row && to.rows == from.rows && (to.col < from.col || to.col + to.cols > from.col + from.cols);
        // As typed, and its format, at a position; nothing past the sheet's end.
        let at = |r: i64, c: i64| -> (String, Option<Format>) {
            let line = |live: &[u32], i: i64| usize::try_from(i).ok().and_then(|i| live.get(i).copied());
            let (Some(row), Some(col)) = (line(self.rows(n), r), line(self.cols(n), c)) else { return (String::new(), None) };
            (self.p.eng.sheets.input(Key::new(n, row, col)), self.s(n).formats.get(row, col).cloned())
        };
        let mut series: HashMap<i64, Option<Series>> = HashMap::new();
        let mut cells = Vec::new();
        for r in to.row..to.row + to.rows {
            for c in to.col..to.col + to.cols {
                if (from.row..from.row + from.rows).contains(&r) && (from.col..from.col + from.cols).contains(&c) {
                    continue;
                }
                let sr = from.row + (r - from.row).rem_euclid(from.rows);
                let sc = from.col + (c - from.col).rem_euclid(from.cols);
                let (input, format) = at(sr, sc);
                let line = if down { c } else { r };
                let s = series.entry(line).or_insert_with(|| match (down, across) {
                    (true, _) => series_in((0..from.rows).map(|i| at(from.row + i, line).0).collect()),
                    (_, true) => series_in((0..from.cols).map(|i| at(line, from.col + i).0).collect()),
                    _ => None,
                });
                let input = s.as_ref().map_or_else(|| move_formula(&input, (r - sr) as f64, (c - sc) as f64), |s| s.at(if down { r - from.row } else { c - from.col }));
                cells.push(CellEdit { row: r as f64, col: c as f64, input: input.into(), format: Some(format) });
            }
        }
        self.type_cells(n, cells)
    }

    /// Set (or, with None, clear) format keys over a range; only cells the sheet has. A key set to
    /// false or "" is cleared.
    fn format_range(&mut self, n: SheetN, range: Rect, change: Option<&Map>) -> Answer<()> {
        let s = self.s(n);
        let mut ops = Vec::new();
        let span = |from: i64, count: i64, live: &[u32]| {
            let end = (from + count).clamp(0, live.len() as i64) as usize;
            live[(from.max(0) as usize).min(end)..end].to_vec()
        };
        let cols = span(range.col, range.cols, self.cols(n));
        for row in span(range.row, range.rows, self.rows(n)) {
            for &col in &cols {
                let had = s.formats.get(row, col);
                let now = had.and_then(|f| Json::parse(f).ok()).and_then(|j| j.obj().cloned()).unwrap_or_default();
                let mut next = Map::new();
                match change {
                    // A translation's basis (§15.4) is kept with its format but isn't one: clearing formats leaves it.
                    None => {
                        if let Some(b) = now.get(BASIS) {
                            next.set(BASIS, b.clone());
                        }
                    }
                    Some(change) => {
                        next = now;
                        for (k, v) in change.iter().filter(|x| **x.0 != *BASIS) {
                            match v {
                                Json::Bool(false) => next.remove(k),
                                Json::Str(t) if t.is_empty() => next.remove(k),
                                v => next.set(k.clone(), v.clone()),
                            }
                        }
                    }
                }
                let next = format_of(next);
                if next.as_ref() != had {
                    ops.push(Op::SetFormat { sheet: s.id.clone(), row: s.rows.id(row).into(), col: s.cols.id(col).into(), format: next, hidden: false });
                }
            }
        }
        self.stage_all(ops)
    }
}

/// A series a fill carries on: the value at an index along it (0 is the source's first).
enum Series {
    Numbers { first: f64, step: f64 },
    Named { inputs: Vec<String>, stem: String, tail: String, first: f64, step: f64, width: usize },
}
impl Series {
    fn at(&self, i: i64) -> String {
        match self {
            Series::Numbers { first, step } => js::show(js::precise(first + i as f64 * step, 15)), // 0.1 + 0.2 shows as 0.3
            Series::Named { inputs, stem, tail, first, step, width } => {
                let n = first + i as f64 * step;
                if n < 0.0 {
                    return inputs[i.rem_euclid(inputs.len() as i64) as usize].clone();
                }
                let n = js::show(n);
                format!("{stem}{}{n}{tail}", "0".repeat(width.saturating_sub(n.len())))
            }
        }
    }
}

/// The series in a line of typed inputs: two or more plain numbers with a steady step, or text
/// that's the same around its last number, with a steady step in that number. Formulas, blanks and
/// anything uneven are no series.
fn series_in(inputs: Vec<String>) -> Option<Series> {
    if inputs.len() < 2 {
        return None;
    }
    if inputs.iter().all(|x| js::is_decimal(js_trim(x))) {
        let ns: Vec<f64> = inputs.iter().map(|x| js::number(x)).collect();
        return Some(Series::Numbers { first: ns[0], step: steady(&ns)? });
    }
    let parts: Vec<_> = inputs.iter().map(|x| numbered(x)).collect::<Option<_>>()?;
    let (stem, digits, tail) = parts[0];
    if inputs.iter().any(|x| x.starts_with(['=', '\''])) || parts.iter().any(|p| p.0 != stem || p.2 != tail) {
        return None;
    }
    let ns: Vec<f64> = parts.iter().map(|p| js::number(p.1)).collect();
    let step = steady(&ns)?;
    // "Wave 01" stays two digits.
    let width = if digits.starts_with('0') { units(digits) } else { 0 };
    Some(Series::Named { stem: stem.into(), tail: tail.into(), first: ns[0], step, width, inputs })
}
/// Text around its last number: "star1.png" is "star", "1", ".png". None where it has none, or is of several lines before it.
fn numbered(t: &str) -> Option<(&str, &str, &str)> {
    let end = t.rfind(|c: char| c.is_ascii_digit())? + 1;
    let start = t[..end].rfind(|c: char| !c.is_ascii_digit()).map_or(0, |i| i + t[i..].chars().next().map_or(1, char::len_utf8));
    let mut before = t[..start].chars();
    before.next_back();
    if before.any(|c| matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')) {
        return None;
    }
    Some((&t[..start], &t[start..end], &t[end..]))
}
/// The step between successive numbers, if it never changes.
fn steady(ns: &[f64]) -> Option<f64> {
    let step = ns[1] - ns[0];
    ns[1..].windows(2).all(|w| (w[1] - w[0] - step).abs() <= 1e-9 * step.abs().max(1.0)).then_some(step)
}

/// A plain list typed for a list of plain values or IDs, as its JSON (`a, b` is `["a","b"]`); anything else as it is.
fn list_text(ty: &FieldType, input: &Str) -> Str {
    let FieldType::List(of) = ty else { return input.clone() };
    let plain = matches!(**of, FieldType::Ref(_) | FieldType::Enum(_)) || ["string", "int", "float", "duration", "bool", "datetime"].iter().any(|k| of.is(k));
    let t = js_trim(input);
    if !plain || t.is_empty() || t.starts_with(['[', '=', '\'']) {
        return input.clone();
    }
    let number = of.is("int") || of.is("float") || of.is("duration");
    let items = t.split(',').map(js_trim).filter(|x| !x.is_empty()).map(|x| {
        let n = if number { js::number(x) } else { f64::NAN };
        if n.is_finite() {
            return Json::Num(n);
        }
        if of.is("bool") && (x.eq_ignore_ascii_case("true") || x.eq_ignore_ascii_case("false")) {
            return Json::Bool(x.eq_ignore_ascii_case("true"));
        }
        Json::from(x)
    });
    Json::from(items.collect::<Vec<_>>()).to_string().into()
}

#[cfg(test)]
mod tests {
    use super::series_in;

    fn at(xs: &[&str], n: i64) -> Vec<Option<String>> {
        let s = series_in(xs.iter().map(|x| x.to_string()).collect());
        (0..n).map(|i| s.as_ref().map(|s| s.at(i))).collect()
    }
    fn none(xs: &[&str]) -> bool {
        series_in(xs.iter().map(|x| x.to_string()).collect()).is_none()
    }

    #[test]
    fn fill_carries_on_a_series_of_two_or_more_and_never_from_one_cell() {
        let some = |xs: &[&str]| xs.iter().map(|x| Some(x.to_string())).collect::<Vec<_>>();
        assert_eq!(at(&["1", "2"], 5), some(&["1", "2", "3", "4", "5"]));
        assert_eq!(at(&["10", "7.5"], 4), some(&["10", "7.5", "5", "2.5"]));
        assert_eq!(at(&["0.1", "0.2"], 3), some(&["0.1", "0.2", "0.3"]));
        assert_eq!(at(&["Wave 1", "Wave 2"], 4), some(&["Wave 1", "Wave 2", "Wave 3", "Wave 4"]));
        assert_eq!(at(&["lvl08", "lvl09"], 3), some(&["lvl08", "lvl09", "lvl10"]));
        assert_eq!(at(&["star1.png", "star2.png"], 3), some(&["star1.png", "star2.png", "star3.png"]));
        assert_eq!(at(&["v2.1-final", "v2.3-final"], 3), some(&["v2.1-final", "v2.3-final", "v2.5-final"])); // the last number counts
        for xs in [&["star1.png", "star2.jpg"][..], &["star1.png"], &["5"], &["Wave 1"], &["1", "2", "4"], &["Wave 1", "Boss 2"], &["=A1", "=A2"], &["1", ""], &["a", "b"], &["'1", "'2"]] {
            assert!(none(xs), "{xs:?}");
        }
    }
}
