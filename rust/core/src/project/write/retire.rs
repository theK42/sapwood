//! Retiring a dimension's value (DESIGN §15.8, core's api/retire.ts): what goes from the data with it, as ops.
//!
//! - An unordered value (a platform): overrides naming it go, as do the rows of entities that
//!   existed there, and so the entities that existed only there.
//! - The oldest client version: what held only for it goes; a bound from the next version on now
//!   holds for every version still shipped, so it's dropped (`ios clientVersion>=1.4` is now
//!   `ios`), and an override that then holds everywhere becomes the base value.
//! - A locale: its translation columns go.
//!
//! Where a condition, rewritten, is the same as another's, the rewritten one wins where it has
//! something: it was the more specific of the two. The schema change is the caller's.

use super::super::condition::Condition;
use super::super::overrides::row_condition;
use super::super::version::Answer;
use super::{Planned, Writer, bad, set_cell, text};
use crate::doc::{AxisKind, Kind, Layout, LayoutColumn};
use crate::formula::book::SheetN;
use crate::formula::engine::Place;
use crate::json::{Json, Map, Str};
use crate::obj;
use crate::op::Op;
use crate::resolve::Resolved;
use indexmap::{IndexMap, IndexSet};
use std::collections::{HashMap, HashSet};

/// What a condition comes to once the value is retired.
enum Fate {
    Same,
    Gone,
    Becomes(Condition),
    Everywhere,
}

/// What retiring `value` of `dim` does to a condition (read under the schema as it is).
fn fate_of(schema: &Resolved, dim: &str, value: &str, c: &Condition) -> Fate {
    let Some(d) = schema.dimensions.iter().find(|d| *d.name == *dim) else { return Fate::Same };
    if c.is.iter().any(|x| *x.0 == *dim && *x.1 == *value) {
        return Fate::Gone;
    }
    // The oldest version goes: index 0. The next, index 1, is the oldest left.
    let Some(at) = c.ranges.iter().position(|x| *x.0 == *dim).filter(|_| d.ordered) else { return Fate::Same };
    let r = c.ranges[at].1;
    if r.until.is_some_and(|u| u <= 1) {
        return Fate::Gone;
    }
    if r.from.is_none_or(|f| f > 1) {
        return Fate::Same;
    }
    let mut next = c.clone();
    if r.until.is_none() { drop(next.ranges.remove(at)) } else { next.ranges[at].1.from = None }
    if next.everywhere() { Fate::Everywhere } else { Fate::Becomes(next) }
}

fn same_spot(a: &LayoutColumn, b: &LayoutColumn) -> bool {
    a.field == b.field && a.index == b.index && a.path == b.path
}

/// An entity's row, as it's written.
struct Row {
    at: Place,
    ty: Str,
    id: Option<Str>,
    cond: Option<Str>,
}

/// The ops retiring `value` of dimension `dim` (or of the locales, `locale`) makes to the data,
/// what they do going in `report`. Refused, saying why, when the value can't be retired.
pub(super) fn retire_ops(w: &mut Writer, dim: &str, value: &str, report: &mut Map) -> Answer<Planned> {
    let schema = w.schema();
    let schema = schema.resolved();
    let is_locale = dim == "locale" && schema.locale.is_some();
    let field_name = |ty: &str, id: &Str| schema.types.get(ty).and_then(|t| t.field(id)).map_or_else(|| id.clone(), |f| f.name.clone());
    let col_name = |ty: &str, c: &LayoutColumn| {
        let mut out = field_name(ty, &c.field).to_string();
        if !c.path.is_empty() {
            out.push_str(&format!(".{}", c.path.join(".")));
        }
        if let Some(i) = c.index {
            out.push_str(&format!("[{i}]"));
        }
        if let Some(x) = c.locale.as_ref().or(c.condition.as_ref()) {
            out.push_str(&format!("@{x}"));
        }
        out
    };
    let (mut columns, mut rewritten, mut deleted, mut row_list) = (Vec::<Json>::new(), Vec::<Json>::new(), Vec::<Json>::new(), Vec::<Json>::new());
    let mut ops = Vec::new();

    // Entities' rows, in the document's order.
    let rows: Vec<Row> = {
        let r = w.p.reads();
        let mut out = Vec::new();
        for reader in r.v.data() {
            for &row in reader.rows() {
                if let Some(rec) = r.h.rec((reader.n, row)).filter(|x| x.there) {
                    out.push(Row { at: (reader.n, row), ty: r.h.ty(rec).clone(), id: r.h.id(rec).map(Str::from), cond: rec.cond.clone() });
                }
            }
        }
        out
    };
    let mut rows_of: HashMap<(SheetN, &Str), Vec<&Row>> = HashMap::new();
    rows.iter().for_each(|r| rows_of.entry((r.at.0, &r.ty)).or_default().push(r));

    // ---- Columns: override columns, and for a locale its translation columns.
    let data: Vec<SheetN> = w.sheets().filter(|x| x.1.kind == Kind::Data).map(|x| x.0).collect();
    for n in data {
        let s = w.s(n).clone();
        let dead = |c: &LayoutColumn| s.cols.dead_id(&c.col);
        let mut used: HashMap<&Str, usize> = HashMap::new(); // how many layouts on the sheet use each column
        s.layouts.values().flat_map(|l| l.iter()).for_each(|c| *used.entry(&c.col).or_insert(0) += 1);
        let mut delete_cols: IndexSet<Str> = IndexSet::new();
        for (ty, layout) in s.layouts.iter() {
            let rows = rows_of.get(&(n, ty)).map_or(&[][..], |l| l);
            let mut next: Layout = layout.to_vec();
            let mut drop: HashSet<usize> = HashSet::new();
            let cell = |row: u32, col: &str| s.content(row, s.cols.ids.find(col)?);
            let write = |row: u32, col: &Str, content| set_cell(&s.id, &s.rows.id(row).into(), col, content);
            for (i, c) in layout.iter().enumerate().filter(|x| !dead(x.1)) {
                // Clear this type's cells in the column, or delete it if nothing else uses it.
                let mut remove = |ops: &mut Vec<Op>| {
                    drop.insert(i);
                    if used[&c.col] <= 1 {
                        delete_cols.insert(c.col.clone());
                    } else {
                        ops.extend(rows.iter().filter(|r| cell(r.at.1, &c.col).is_some()).map(|r| write(r.at.1, &c.col, None)));
                    }
                };
                let gone = || obj! {"sheet": &s.name, "type": ty, "column": col_name(ty, c)};
                if is_locale {
                    if c.locale.as_ref().is_some_and(|l| **l == *value) {
                        remove(&mut ops);
                        columns.push(gone());
                    }
                    continue;
                }
                let Some(Ok(read)) = c.condition.as_ref().map(|t| row_condition(schema, t)) else { continue };
                let fate = fate_of(schema, dim, value, &read);
                match &fate {
                    Fate::Same => continue,
                    Fate::Gone => {
                        remove(&mut ops);
                        columns.push(gone());
                        continue;
                    }
                    _ => {}
                }
                // Where it's to be, if a column holds that already: the base, or the same condition.
                let target = layout.iter().enumerate().find(|(j, o)| {
                    *j != i && !dead(o) && same_spot(o, c) && o.locale.is_none()
                        && match (&fate, &o.condition) {
                            (Fate::Becomes(to), Some(x)) => row_condition(schema, x).is_ok_and(|x| x.same(to)),
                            (Fate::Everywhere, None) => true,
                            _ => false,
                        }
                });
                match (target, &fate) {
                    (Some((_, to)), _) => {
                        // Where it has something, it's written there, for this type's rows.
                        ops.extend(rows.iter().filter_map(|r| Some(write(r.at.1, &to.col, Some(cell(r.at.1, &c.col)?)))));
                        remove(&mut ops);
                        columns.push(gone().with("into", col_name(ty, to).into()));
                    }
                    (None, Fate::Becomes(to)) => {
                        next[i].condition = Some(to.text(schema).into());
                        rewritten.push(obj! {"sheet": &s.name, "type": ty, "from": col_name(ty, c), "to": col_name(ty, &next[i])});
                    }
                    _ => return bad(format!("{} on {} would become {}'s value, which has no column there: add one first", col_name(ty, c), s.name, field_name(ty, &c.field))),
                }
            }
            if !drop.is_empty() || next.iter().zip(layout.iter()).any(|(a, b)| a.condition != b.condition) {
                let left: Layout = next.into_iter().enumerate().filter(|x| !drop.contains(&x.0)).map(|x| x.1).collect();
                ops.push(Op::SetLayout { sheet: s.id.clone(), ty: ty.clone(), layout: Some(left.into()) });
            }
        }
        if !delete_cols.is_empty() {
            ops.push(Op::Delete { sheet: s.id.clone(), axis: AxisKind::Col, ids: delete_cols.into_iter().collect() });
        }
    }

    // ---- Rows with a condition on their ID (§15.3): where an entity exists, and its layers.
    if !is_locale {
        let mut by: IndexMap<(&Str, &Str), Vec<&Row>> = IndexMap::new();
        for r in &rows {
            if let Some(id) = &r.id {
                by.entry((&r.ty, id)).or_default().push(r);
            }
        }
        let mut delete_rows: IndexMap<SheetN, IndexSet<Str>> = IndexMap::new();
        for ((ty, id), rows) in by.into_iter().filter(|x| x.1.iter().any(|r| r.cond.is_some())) {
            let fates: Vec<Fate> = rows.iter().map(|r| match r.cond.as_ref().map(|t| row_condition(schema, t)) {
                Some(Ok(c)) => fate_of(schema, dim, value, &c),
                _ => Fate::Same,
            }).collect();
            let mut del = |w: &Writer, r: &Row| {
                delete_rows.entry(r.at.0).or_default().insert(w.row_id(r.at));
            };
            if fates.iter().all(|f| matches!(f, Fate::Gone)) {
                rows.iter().for_each(|r| del(w, r));
                deleted.push(obj! {"type": ty, "id": id});
                continue;
            }
            let at = |c: &Option<Str>| c.as_ref().map_or_else(|| id.to_string(), |c| format!("{id}@{c}"));
            for (i, r) in rows.iter().enumerate() {
                let said = |to: Option<String>| {
                    let o = obj! {"type": ty, "id": id, "from": at(&r.cond)};
                    if let Some(to) = to { o.with("to", to.into()) } else { o }
                };
                match &fates[i] {
                    Fate::Same => continue,
                    Fate::Gone => {
                        del(w, r);
                        row_list.push(said(None));
                        continue;
                    }
                    _ => {}
                }
                // Another row the same, once rewritten: the plain row for "everywhere".
                let same = rows.iter().enumerate().find(|(j, o)| {
                    *j != i && !matches!(fates[*j], Fate::Gone)
                        && match (&fates[i], &o.cond) {
                            (Fate::Becomes(to), Some(x)) => row_condition(schema, x).is_ok_and(|x| x.same(to)),
                            (Fate::Everywhere, None) => true,
                            _ => false,
                        }
                });
                if let Some((_, to)) = same {
                    // Its cells win where it has something: folded into the other row, then it's dropped.
                    let (s, dest) = (w.s(r.at.0), w.s(to.at.0));
                    let (from, into) = (s.layouts.get(ty), dest.layouts.get(ty));
                    for c in from.into_iter().flat_map(|l| l.iter()).filter(|c| !c.is_overlay()) {
                        let Some(content) = s.cols.ids.find(&c.col).and_then(|col| s.content(r.at.1, col)) else { continue };
                        if let Some(o) = into.into_iter().flat_map(|l| l.iter()).find(|o| same_spot(o, c) && !o.is_overlay()) {
                            ops.push(set_cell(&dest.id, &w.row_id(to.at), &o.col, Some(content)));
                        }
                    }
                    del(w, r);
                    row_list.push(said(Some(at(&to.cond))));
                    continue;
                }
                let to = at(&if let Fate::Becomes(c) = &fates[i] { Some(c.text(schema).into()) } else { None });
                let b = w.col_at(r.at.0, 2)?;
                ops.push(set_cell(&w.sheet_id(r.at.0), &w.row_id(r.at), &b, text(to.as_str())));
                row_list.push(said(Some(to)));
            }
        }
        for (n, ids) in delete_rows {
            ops.push(Op::Delete { sheet: w.sheet_id(n), axis: AxisKind::Row, ids: ids.into_iter().collect() });
        }
    }
    for (k, l) in [("columns", columns), ("rewritten", rewritten), ("deleted", deleted), ("rows", row_list)] {
        report.set(k, l.into());
    }
    Ok(ops.into())
}
