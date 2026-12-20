//! The history of one entity or one cell (DESIGN §8.7; core's ops/history.ts): which of a run of
//! commits changed it, by replaying them; and the keys of what a commit touched, which a server
//! keeps so that a history is the commits under its keys.

use crate::apply::{apply, apply_all};
use crate::doc::{AxisKind, Content, Doc, Kind, Res, Sheet};
use crate::grid::Slot;
use crate::json::{Json, Str};
use crate::op::Op;
use crate::text::js_cmp;
use indexmap::IndexSet;
use std::collections::HashSet;

/// Any entity or cell: a commit with ops other than on rows and cells.
pub const ALL: &str = "*";

/// The entity's rows, by its ID in column B: everything about them, as text to compare.
struct Found {
    key: String,
    rows: HashSet<(Str, Str)>,
}
fn column_b(s: &Sheet) -> Option<u32> {
    s.cols.iter_live().nth(1)
}
fn text(c: Option<Content>) -> String {
    c.map_or("null".into(), |c| c.to_json().stable())
}
fn find(doc: &Doc, id: &str) -> Found {
    let mut out: Vec<Json> = Vec::new();
    let mut rows = HashSet::new();
    for s in doc.sheets.values().filter(|s| s.kind == Kind::Data) {
        let Some(b) = column_b(s) else { continue };
        let mut on: Vec<u32> = s.cells.in_col(b).filter(|(r, c)| matches!(c, Slot::Text(t) if *t == id) && s.rows.live(*r)).map(|x| x.0).collect();
        on.sort_by_cached_key(|&r| s.rows.pos(r));
        for r in on {
            let row: Str = s.rows.id(r).into();
            let cells: Vec<Json> = s.cols.iter_live().map(|c| text(s.content(r, c)).as_str().into()).collect();
            let mut flags = s.flags_at(&row).to_vec();
            flags.sort_by(|a, b| js_cmp(a, b));
            out.push(vec![Json::from(&s.id), (&s.pack).into(), (&row).into(), cells.into(), flags[..].into()].into());
            rows.insert((s.id.clone(), row));
        }
    }
    Found { key: Json::from(out).to_string(), rows }
}

/// Whether ops could change the entity with these rows and IDs; false means they didn't.
fn may_touch(doc: &Doc, ops: &[Op], rows: &HashSet<(Str, Str)>, ids: [&str; 2]) -> bool {
    let has = |s: &Str, r: &Str| rows.contains(&(s.clone(), r.clone()));
    let on = |s: &Str| rows.iter().any(|r| r.0 == *s);
    let is_b = |s: &Str, col: &Str| doc.sheets.get(s).is_some_and(|s| column_b(s).is_some_and(|b| *s.cols.id(b) == **col));
    ops.iter().any(|op| match op {
        Op::SetCell { sheet, row, col, .. } => has(sheet, row) || is_b(sheet, col), // its row, or an ID cell anywhere
        Op::SetFormat { sheet, row, .. } | Op::SetRowFlag { sheet, row, .. } => has(sheet, row),
        // A row coming back may hold the ID.
        Op::Insert { axis: AxisKind::Row, .. } | Op::Restore { axis: AxisKind::Row, .. } => true,
        Op::Insert { sheet, .. } | Op::Restore { sheet, .. } => on(sheet),
        Op::Delete { sheet, axis, ids, .. } | Op::Move { sheet, axis, ids, .. } | Op::Purge { sheet, axis, ids } => {
            if *axis == AxisKind::Col { on(sheet) } else { ids.iter().any(|r| has(sheet, r)) }
        }
        Op::RenameId { from, to, .. } => ids.contains(&&**from) || ids.contains(&&**to),
        Op::SetLayout { sheet, .. } | Op::SetSheetPack { sheet, .. } | Op::RenameSheet { sheet, .. } | Op::RemoveSheet { sheet } => on(sheet),
        _ => true, // schema changes and anything else: look
    })
}

/// A step that changed an entity, with its ID before and after.
pub struct Touch {
    pub index: usize,
    pub before: Str,
    pub after: Str,
}
/// The steps that changed the entity whose ID is `id` after the last of them.
pub fn entity_touches(start: &Doc, steps: &[Vec<Op>], id: &str) -> Res<Vec<Touch>> {
    // Its ID before and after each step: followed back through renames from the end.
    let mut ids: Vec<(Str, Str)> = Vec::new();
    let mut cur: Str = id.into();
    for ops in steps.iter().rev() {
        let after = cur.clone();
        for op in ops.iter().rev() {
            if let Op::RenameId { from, to, .. } = op
                && *to == cur
            {
                cur = from.clone();
            }
        }
        ids.push((cur.clone(), after));
    }
    ids.reverse();
    let mut doc = start.clone();
    let mut out = Vec::new();
    let mut found = Some(find(&doc, &cur));
    for (i, ops) in steps.iter().enumerate() {
        let (before, after) = &ids[i];
        let was = found.take().unwrap_or_else(|| find(&doc, before));
        let may = may_touch(&doc, ops, &was.rows, [before, after]);
        apply_all(&mut doc, ops)?;
        if !may && before == after {
            found = Some(was);
            continue;
        }
        let now = find(&doc, after);
        if now.key != was.key {
            out.push(Touch { index: i, before: before.clone(), after: after.clone() });
        }
        found = ids.get(i + 1).is_some_and(|x| x.0 == *after).then_some(now);
    }
    Ok(out)
}

/// A cell's contents and format, or that it's gone (its row or column deleted).
fn cell_state(doc: &Doc, sheet: &str, row: &str, col: &str) -> Option<(String, Option<Json>)> {
    let s = doc.sheets.get(sheet)?;
    (s.rows.live_id(row) && s.cols.live_id(col)).then(|| (text(s.content_at(row, col)), s.format_at(row, col).map(|f| Json::parse(f).expect("a format's JSON"))))
}
/// The steps that changed a cell (its contents or format), or took it away or brought it back.
pub fn cell_touches(start: &Doc, steps: &[Vec<Op>], sheet: &str, row: &str, col: &str) -> Res<Vec<usize>> {
    let mut doc = start.clone();
    let mut out = Vec::new();
    let mut was = cell_state(&doc, sheet, row, col);
    for (i, ops) in steps.iter().enumerate() {
        apply_all(&mut doc, ops)?;
        let now = cell_state(&doc, sheet, row, col);
        let same = match (&was, &now) {
            (Some(a), Some(b)) => a.0 == b.0 && a.1.as_ref().zip(b.1.as_ref()).map_or(a.1.is_none() && b.1.is_none(), |(x, y)| x.same(y)),
            (a, b) => a.is_none() && b.is_none(),
        };
        if !same {
            out.push(i);
        }
        was = now;
    }
    Ok(out)
}

/// Apply ops in order, as apply_all does: their inverse, and the history keys of what they touched.
/// A key may name more than changed (the reader compares before and after); it never names less.
pub fn apply_indexed(doc: &mut Doc, ops: &[Op]) -> Res<(Vec<Op>, IndexSet<String>)> {
    let mut keys: IndexSet<String> = IndexSet::new();
    let mut inverses = Vec::new();
    let entities = |doc: &Doc, keys: &mut IndexSet<String>, sheet: &str, rows: &[Str]| {
        let Some(s) = doc.sheets.get(sheet).filter(|s| s.kind == Kind::Data) else { return };
        let Some(b) = column_b(s) else { return };
        for r in rows.iter().filter_map(|r| s.rows.ids.find(r)) {
            if let Some(Slot::Text(t)) = s.cells.get(r, b)
                && !t.is_empty()
            {
                keys.insert(format!("e:{t}"));
            }
        }
    };
    for op in ops {
        let on: Option<(&Str, &[Str])> = match op {
            Op::SetCell { sheet, row, col, .. } | Op::SetFormat { sheet, row, col, .. } => {
                keys.insert(format!("c:{sheet}|{row}|{col}"));
                Some((sheet, std::slice::from_ref(row)))
            }
            Op::SetRowFlag { sheet, row, .. } => Some((sheet, std::slice::from_ref(row))),
            Op::Insert { sheet, axis, ids, .. } | Op::Delete { sheet, axis, ids } | Op::Move { sheet, axis, ids, .. } | Op::Purge { sheet, axis, ids } | Op::Restore { sheet, axis, ids } => {
                let col = *axis == AxisKind::Col;
                keys.extend(ids.iter().map(|x| format!("{}:{sheet}|{x}", if col { "k" } else { "r" })));
                if col {
                    keys.insert(ALL.into()); // every entity on the sheet reads its fields anew
                }
                (!col).then_some((sheet, &ids[..]))
            }
            Op::RenameId { from, to, .. } => {
                keys.extend([format!("e:{from}"), format!("e:{to}"), ALL.into()]); // and refs to it, anywhere
                None
            }
            _ => {
                keys.insert(ALL.into());
                None
            }
        };
        if let Some((sheet, rows)) = on {
            entities(doc, &mut keys, sheet, rows);
        }
        inverses.push(apply(doc, op)?);
        if let Some((sheet, rows)) = on {
            entities(doc, &mut keys, sheet, rows);
        }
    }
    Ok((inverses.into_iter().rev().flatten().collect(), keys))
}
