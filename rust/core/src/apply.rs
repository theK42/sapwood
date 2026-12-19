//! Applying ops (core's ops/ops.ts). Each gives its exact inverse: the ops that take the new
//! state back to the old one. An op that can't apply says why, and leaves the document as it was.

use crate::doc::{Arm, AxisKind, Content, Doc, Experiment, Fail, Kind, Pack, Res, Sheet};
use crate::grid::{Chunk, Grid};
use crate::json::{Str, quoted};
use crate::op::{Contents, Op};
use crate::rename;
use crate::text::{is_name, js_trim};
use indexmap::IndexMap;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

pub(crate) fn op_fail<T>(m: impl Into<String>) -> Res<T> {
    Err(Fail::Op(m.into()))
}

/// The plain ops an op comes down to on this document: a rename's cell and schema writes; None if it's plain already.
pub fn expand(doc: &Doc, op: &Op) -> Res<Option<Vec<Op>>> {
    Ok(Some(match op {
        Op::RenameId { from, to, ty } => rename::id(doc, from, to, ty.as_ref())?,
        Op::RenameType { id, name } => rename::definition(doc, id, name)?,
        Op::RenameField { id, name } => rename::field(doc, id, name)?,
        Op::RenameEnumMember { id, from, to } => rename::enum_member(doc, id, from, to)?,
        _ => return Ok(None),
    }))
}

/// Apply one op. Gives its inverse, in the order to apply.
pub fn apply(doc: &mut Doc, op: &Op) -> Res<Vec<Op>> {
    match expand(doc, op)? {
        None => plain(doc, op),
        Some(ops) => {
            let back = ops.iter().map(|p| plain(doc, p)).collect::<Res<Vec<_>>>()?;
            Ok(undo_all(back))
        }
    }
}

/// Apply ops in order. Gives what undoes all of them. If one fails, the document has those before it.
pub fn apply_all(doc: &mut Doc, ops: &[Op]) -> Res<Vec<Op>> {
    Ok(undo_all(ops.iter().map(|op| apply(doc, op)).collect::<Res<Vec<_>>>()?))
}

/// The inverse of a sequence, from each op's: the last op's undo comes first.
pub(crate) fn undo_all(back: Vec<Vec<Op>>) -> Vec<Op> {
    back.into_iter().rev().flatten().collect()
}

/// A sheet to write: its own copy, if another version shares it.
fn sheet_mut<'a>(doc: &'a mut Doc, id: &str) -> Res<&'a mut Sheet> {
    match doc.sheets.get_mut(id) {
        Some(s) => Ok(Arc::make_mut(s)),
        None => op_fail(format!("No sheet {id}")),
    }
}

/// Nothing goes before columns A and B of a data sheet (§6.2). `after` is an anchor that stays where it is.
fn check_placement(s: &Sheet, axis: AxisKind, after: Option<u32>, what: &str) -> Res<()> {
    let sys = if axis == AxisKind::Col { s.system_cols() } else { Vec::new() };
    if (after.is_none() && !sys.is_empty()) || (sys.len() == 2 && after == Some(sys[0])) {
        return op_fail(format!("{what}: columns A and B of a data sheet hold the type and ID; nothing goes before them"));
    }
    Ok(())
}

fn twice(ids: &[Str]) -> bool {
    ids.len() > 1 && ids.iter().collect::<HashSet<_>>().len() != ids.len()
}

/// A cell on a row or column, as its key.
fn cell_on<C: Chunk>(s: &Sheet, g: &Grid<C>, axis: AxisKind, n: u32) -> Option<String> {
    match axis {
        AxisKind::Row => g.in_row(n).next().map(|(c, _)| s.key(n, c)),
        AxisKind::Col => g.in_col(n).next().map(|(r, _)| s.key(r, n)),
    }
}
/// Whether a row or column holds a cell or a format, or a layout uses it.
pub fn in_use(s: &Sheet, axis: AxisKind, n: u32) -> bool {
    cell_on(s, &s.cells, axis, n).is_some() || cell_on(s, &s.formats, axis, n).is_some() || (axis == AxisKind::Col && s.layouts.values().any(|l| l.iter().any(|c| *c.col == *s.cols.id(n))))
}

/// Put `key` right after another in a map's order (None: just before the first entry `sibling`
/// says is one), keeping the rest as they are.
fn place<V>(map: &mut IndexMap<Str, V>, key: &str, after: Option<&Str>, sibling: impl Fn(&V) -> bool) {
    let Some((_, k, v)) = map.shift_remove_full(key) else { return };
    let at = match after {
        Some(a) => map.get_index_of(a).map_or(0, |i| i + 1),
        None => map.values().position(sibling).unwrap_or(map.len()),
    };
    map.shift_insert(at, k, v);
}

/// Put `key` right after `after` among its siblings, or first of them, in the places they have
/// now: the others' places are kept, so its inverse (after the sibling it followed) puts back the
/// order there was, whatever is between them.
fn reorder<V>(map: &mut IndexMap<Str, V>, key: &str, after: Option<&Str>, sibling: impl Fn(&V) -> bool) {
    let slots: Vec<usize> = map.values().enumerate().filter(|(_, v)| sibling(v)).map(|(i, _)| i).collect();
    let mut order: Vec<Str> = slots.iter().map(|&i| map.get_index(i).unwrap().0.clone()).collect();
    let Some(from) = order.iter().position(|k| &**k == key) else { return };
    let moved = order.remove(from);
    let to = after.and_then(|a| order.iter().position(|k| k == a)).map_or(0, |i| i + 1);
    order.insert(to, moved);
    let at: HashMap<Str, usize> = order.into_iter().zip(slots).collect();
    let now: HashMap<Str, usize> = map.keys().enumerate().map(|(i, k)| (k.clone(), i)).collect();
    map.sort_by_cached_key(|k, _| at.get(k).or_else(|| now.get(k)).copied().unwrap_or(0));
}

/// The entry before `key` among those `sibling` says are its siblings, in order.
pub fn sibling_before<V>(map: &IndexMap<Str, V>, key: &str, sibling: impl Fn(&V) -> bool) -> Option<Str> {
    let i = map.get_index_of(key)?;
    map.iter().take(i).rev().find(|(_, v)| sibling(v)).map(|(k, _)| k.clone())
}
pub fn pack_before(doc: &Doc, id: &str) -> Option<Str> {
    let parent = &doc.packs.get(id)?.parent;
    sibling_before(&doc.packs, id, |p| p.parent == *parent)
}
/// The sheet before one among its pack's.
pub fn sheet_before(doc: &Doc, id: &str) -> Option<Str> {
    let pack = &doc.sheets.get(id)?.pack;
    sibling_before(&doc.sheets, id, |s| s.pack == *pack)
}

/// Apply an op that needs no expanding.
pub(crate) fn plain(doc: &mut Doc, op: &Op) -> Res<Vec<Op>> {
    match op {
        Op::SetCell { sheet, row, col, content, hidden } => {
            let s = sheet_mut(doc, sheet)?;
            let (r, c) = cell(s, row, col, *hidden, "setCell")?;
            let prev = s.content(r, c);
            s.set_content(r, c, content.as_ref())?;
            if Content::same(prev.as_ref(), content.as_ref()) {
                return Ok(Vec::new());
            }
            Ok(vec![Op::SetCell { sheet: sheet.clone(), row: row.clone(), col: col.clone(), content: prev, hidden: *hidden }])
        }
        Op::SetFormat { sheet, row, col, format, hidden } => {
            let s = sheet_mut(doc, sheet)?;
            let (r, c) = cell(s, row, col, *hidden, "setFormat")?;
            let prev = s.formats.get(r, c).cloned();
            s.formats.set(r, c, format.as_ref().filter(|f| &***f != "{}"));
            Ok(vec![Op::SetFormat { sheet: sheet.clone(), row: row.clone(), col: col.clone(), format: prev, hidden: *hidden }])
        }
        Op::Insert { sheet, axis, after, ids } => {
            let s = sheet_mut(doc, sheet)?;
            let a = s.axis(*axis);
            if ids.is_empty() {
                return op_fail("insert: no IDs");
            }
            if twice(ids) {
                return op_fail("insert: an ID is listed twice");
            }
            if let Some(id) = ids.iter().find(|id| a.has_id(id)) {
                return op_fail(format!("insert: {id} already exists"));
            }
            let mut at = anchor(a, after, "insert")?;
            check_placement(s, *axis, at, "insert")?;
            let a = s.axis_mut(*axis);
            for id in ids {
                let n = a.ids.number(id);
                a.insert(at, n);
                at = Some(n);
            }
            Ok(vec![Op::Purge { sheet: sheet.clone(), axis: *axis, ids: ids.clone() }])
        }
        Op::Purge { sheet, axis, ids } => {
            let s = sheet_mut(doc, sheet)?;
            let a = s.axis(*axis);
            let mut ns: indexmap::IndexSet<u32> = Default::default();
            for id in ids {
                let Some(n) = a.find(id) else { return op_fail(format!("purge: no {id}")) };
                if a.dead(n) {
                    return op_fail(format!("purge: {id} is deleted; restore it first"));
                }
                ns.insert(n);
            }
            let sys = if *axis == AxisKind::Col { s.system_cols() } else { Vec::new() };
            if let Some(&first) = sys.iter().find(|&&n| ns.contains(&n))
                && a.iter_after(Some(first)).any(|n| !ns.contains(&n))
            {
                return op_fail("purge: columns A and B of a data sheet can't be removed while there are columns after them");
            }
            if let Some(k) = ns.iter().find_map(|&n| cell_on(s, &s.cells, *axis, n)).or_else(|| ns.iter().find_map(|&n| cell_on(s, &s.formats, *axis, n))) {
                return op_fail(format!("purge: {k} is not empty"));
            }
            if *axis == AxisKind::Col
                && let Some((ty, _)) = s.layouts.iter().find(|(_, l)| l.iter().any(|c| ids.contains(&c.col)))
            {
                return op_fail(format!("purge: the {ty} layout uses a column being removed"));
            }
            // They need not be side by side (a rebase may have put rows between them), so the
            // inverse puts each back after its own predecessor.
            let a = s.axis_mut(*axis);
            if *axis == AxisKind::Col {
                ns.sort_by_key(|&n| std::cmp::Reverse(a.pos(n))); // so A and B come back before those after them
            }
            let mut back: Vec<Op> = Vec::new();
            for n in ns {
                let after = a.before(n).map(|p| a.id(p).into());
                back.push(Op::Insert { sheet: sheet.clone(), axis: *axis, after, ids: vec![a.id(n).into()] });
                a.take_out(n);
            }
            back.reverse();
            Ok(back)
        }
        Op::Delete { sheet, axis, ids } => {
            let s = sheet_mut(doc, sheet)?;
            let sys = if *axis == AxisKind::Col { s.system_cols() } else { Vec::new() };
            let a = s.axis_mut(*axis);
            for id in ids {
                let Some(n) = a.find(id).filter(|&n| a.live(n)) else { return op_fail(format!("delete: {id} is not there")) };
                if sys.contains(&n) {
                    return op_fail("delete: columns A and B of a data sheet can't be deleted");
                }
            }
            ids.iter().for_each(|id| a.set_dead(id, true));
            Ok(vec![Op::Restore { sheet: sheet.clone(), axis: *axis, ids: ids.clone() }])
        }
        Op::Restore { sheet, axis, ids } => {
            let a = sheet_mut(doc, sheet)?.axis_mut(*axis);
            if let Some(id) = ids.iter().find(|id| !a.dead_id(id)) {
                return op_fail(format!("restore: {id} is not deleted"));
            }
            ids.iter().for_each(|id| a.set_dead(id, false));
            Ok(vec![Op::Delete { sheet: sheet.clone(), axis: *axis, ids: ids.clone() }])
        }
        Op::Move { sheet, axis, after, ids } => {
            let s = sheet_mut(doc, sheet)?;
            let sys = if *axis == AxisKind::Col { s.system_cols() } else { Vec::new() };
            let a = s.axis(*axis);
            if ids.is_empty() {
                return op_fail("move: no IDs");
            }
            if twice(ids) {
                return op_fail("move: an ID is listed twice");
            }
            for id in ids {
                let Some(n) = a.find(id) else { return op_fail(format!("move: {id} is not there")) }; // deleted ones move too, unseen
                if sys.contains(&n) {
                    return op_fail("move: columns A and B of a data sheet can't be moved");
                }
            }
            if after.as_ref().is_some_and(|x| ids.contains(x)) {
                return op_fail("move: the anchor is one of the moving IDs");
            }
            let mut at = anchor(a, after, "move")?;
            check_placement(s, *axis, at, "move")?;
            // The inverse moves each back after its old predecessor, the last moved first.
            let a = s.axis_mut(*axis);
            let mut back = Vec::new();
            for id in ids {
                let n = a.find(id).unwrap();
                back.push(Op::Move { sheet: sheet.clone(), axis: *axis, after: a.before(n).map(|p| a.id(p).into()), ids: vec![id.clone()] });
                let dead = a.take_out(n);
                a.insert(at, n);
                a.mark(n, dead);
                at = Some(n);
            }
            back.reverse();
            Ok(back)
        }

        Op::CreateSheet { sheet, name, pack, kind, after, contents } => {
            if doc.sheets.contains_key(sheet) {
                return op_fail(format!("createSheet: {sheet} exists"));
            }
            let arm = *kind == Kind::Arm;
            if if arm { doc.arm_of(pack).is_none() } else { !doc.packs.contains_key(pack) } {
                return op_fail(format!("createSheet: no {} {pack}", if arm { "experiment arm" } else { "pack" }));
            }
            check_sheet_name(doc, pack, name, None)?;
            if let Some(Some(a)) = after
                && !doc.sheets.contains_key(a)
            {
                return op_fail(format!("createSheet: no sheet {a} to go after"));
            }
            let s = match contents {
                Some(Contents { fault: Some(f), .. }) => return Err(f.clone()),
                Some(Contents { sheet: c, .. }) => Sheet { id: sheet.clone(), name: name.clone(), pack: pack.clone(), kind: *kind, ..(**c).clone() },
                None => Sheet::new(sheet.clone(), name.clone(), pack.clone(), *kind),
            };
            doc.sheets.insert(sheet.clone(), Arc::new(s));
            if let Some(a) = after {
                place(&mut doc.sheets, sheet, a.as_ref(), |_| true);
            }
            Ok(vec![Op::RemoveSheet { sheet: sheet.clone() }])
        }
        Op::RemoveSheet { sheet } => {
            let Some(s) = doc.sheets.get(sheet).cloned() else { return op_fail(format!("No sheet {sheet}")) };
            let after = sibling_before(&doc.sheets, sheet, |_| true);
            doc.sheets.shift_remove(sheet);
            let contents = (!s.is_bare()).then(|| Contents { sheet: s.clone(), fault: None });
            Ok(vec![Op::CreateSheet { sheet: s.id.clone(), name: s.name.clone(), pack: s.pack.clone(), kind: s.kind, after: Some(after), contents }])
        }
        Op::OrderSheet { sheet, after } => {
            let Some(pack) = doc.sheets.get(sheet).map(|s| s.pack.clone()) else { return op_fail(format!("orderSheet: no sheet {sheet}")) };
            if after.as_ref() == Some(sheet) {
                return op_fail("orderSheet: a sheet can't go after itself");
            }
            if let Some(a) = after
                && doc.sheets.get(a).is_none_or(|x| x.pack != pack)
            {
                return op_fail(format!("orderSheet: {a} is not a sheet of the same pack"));
            }
            let prev = sheet_before(doc, sheet);
            reorder(&mut doc.sheets, sheet, after.as_ref(), |x| x.pack == pack);
            Ok(vec![Op::OrderSheet { sheet: sheet.clone(), after: prev }])
        }
        Op::RenameSheet { sheet, name } => {
            let pack = sheet_mut(doc, sheet)?.pack.clone();
            check_sheet_name(doc, &pack, name, Some(sheet))?;
            let prev = std::mem::replace(&mut sheet_mut(doc, sheet)?.name, name.clone());
            Ok(vec![Op::RenameSheet { sheet: sheet.clone(), name: prev }])
        }
        Op::SetSheetPack { sheet, pack } => {
            let s = sheet_mut(doc, sheet)?;
            let (name, arm) = (s.name.clone(), s.kind == Kind::Arm);
            if !doc.packs.contains_key(pack) {
                return op_fail(format!("setSheetPack: no pack {pack}"));
            }
            if arm {
                return op_fail("setSheetPack: an experiment arm's sheet stays in its arm");
            }
            check_sheet_name(doc, pack, &name, Some(sheet))?;
            let prev = std::mem::replace(&mut sheet_mut(doc, sheet)?.pack, pack.clone());
            Ok(vec![Op::SetSheetPack { sheet: sheet.clone(), pack: prev }])
        }
        Op::SetRowFlag { sheet, row, flag, on } => {
            let s = sheet_mut(doc, sheet)?;
            if !s.rows.has_id(row) {
                return op_fail(format!("setRowFlag: no row {row}"));
            }
            let mut flags = s.flags_at(row).to_vec();
            let was = flags.contains(flag);
            if was != *on {
                if *on { flags.push(flag.clone()) } else { flags.retain(|f| f != flag) }
                s.put_flags(row, flags);
            }
            Ok(vec![Op::SetRowFlag { sheet: sheet.clone(), row: row.clone(), flag: flag.clone(), on: was }])
        }
        Op::SetLayout { sheet, ty, layout } => {
            let s = sheet_mut(doc, sheet)?;
            if s.kind == Kind::Scratch {
                return op_fail("setLayout: only data sheets (and experiment arms' sheets) have layouts");
            }
            let cols = layout.iter().flat_map(|l| l.iter()).map(|c| &c.col);
            if let Some(c) = cols.clone().find(|c| !s.cols.has_id(c)) {
                return op_fail(format!("setLayout: no column {c}"));
            }
            let sys = s.system_cols();
            if cols.clone().any(|c| sys.iter().any(|&n| *s.cols.id(n) == **c)) {
                return op_fail("setLayout: columns A and B hold the type and ID");
            }
            let prev = match layout {
                Some(l) => s.layouts.insert(ty.clone(), l.clone()),
                None => s.layouts.shift_remove(ty),
            };
            Ok(vec![Op::SetLayout { sheet: sheet.clone(), ty: ty.clone(), layout: prev }])
        }

        Op::CreatePack { pack, name, parent, after } => {
            if doc.packs.contains_key(pack) || doc.arm_of(pack).is_some() {
                return op_fail(format!("createPack: {pack} exists"));
            }
            if !doc.packs.contains_key(parent) {
                return op_fail(format!("createPack: no parent {parent}"));
            }
            check_pack_name(doc, name)?;
            let sibling = |p: &Pack| p.parent.as_ref() == Some(parent);
            if let Some(Some(a)) = after
                && !doc.packs.get(a).is_some_and(sibling)
            {
                return op_fail(format!("createPack: {a} is not a pack of that parent"));
            }
            doc.packs.insert(pack.clone(), Pack { id: pack.clone(), name: name.clone(), parent: Some(parent.clone()) });
            if let Some(a) = after {
                place(&mut doc.packs, pack, a.as_ref(), sibling);
            }
            Ok(vec![Op::RemovePack { pack: pack.clone() }])
        }
        Op::RemovePack { pack } => {
            let Some(p) = doc.packs.get(pack) else { return op_fail(format!("removePack: no pack {pack}")) };
            let Some(parent) = p.parent.clone() else { return op_fail("removePack: the root pack stays") };
            if doc.sheets.values().any(|s| s.pack == *pack) {
                return op_fail(format!("removePack: {} still has sheets", p.name));
            }
            if doc.packs.values().any(|q| q.parent.as_ref() == Some(pack)) {
                return op_fail(format!("removePack: {} still has packs", p.name));
            }
            let name = p.name.clone();
            let after = pack_before(doc, pack);
            doc.packs.shift_remove(pack);
            Ok(vec![Op::CreatePack { pack: pack.clone(), name, parent, after: Some(after) }])
        }
        Op::OrderPack { pack, after } => {
            let Some(p) = doc.packs.get(pack) else { return op_fail(format!("orderPack: no pack {pack}")) };
            let parent = p.parent.clone();
            if parent.is_none() {
                return op_fail("orderPack: the root pack has no siblings");
            }
            if after.as_ref() == Some(pack) {
                return op_fail("orderPack: a pack can't go after itself");
            }
            if let Some(a) = after
                && doc.packs.get(a).is_none_or(|q| q.parent != parent)
            {
                return op_fail(format!("orderPack: {a} is not a pack with the same parent"));
            }
            let prev = pack_before(doc, pack);
            place(&mut doc.packs, pack, after.as_ref(), |q| q.parent == parent);
            Ok(vec![Op::OrderPack { pack: pack.clone(), after: prev }])
        }
        Op::RenamePack { pack, name } => {
            let Some(p) = doc.packs.get(pack) else { return op_fail(format!("renamePack: no pack {pack}")) };
            if p.name != *name {
                check_pack_name(doc, name)?;
            }
            let prev = std::mem::replace(&mut doc.packs[pack].name, name.clone());
            Ok(vec![Op::RenamePack { pack: pack.clone(), name: prev }])
        }
        Op::SetPackParent { pack, parent } => {
            let Some(p) = doc.packs.get(pack) else { return op_fail(format!("setPackParent: no pack {pack}")) };
            let Some(prev) = p.parent.clone() else { return op_fail("The root pack has no parent") };
            if !doc.packs.contains_key(parent) {
                return op_fail(format!("setPackParent: no pack {parent}"));
            }
            let mut q = Some(parent);
            while let Some(x) = q {
                if x == pack {
                    return op_fail(format!("A pack can't go inside itself: {} is {}{}", doc.packs[parent].name, if parent == pack { "" } else { "inside " }, p.name));
                }
                q = doc.packs.get(x).and_then(|x| x.parent.as_ref());
            }
            doc.packs[pack].parent = Some(parent.clone());
            Ok(vec![Op::SetPackParent { pack: pack.clone(), parent: prev }])
        }

        Op::CreateExperiment { experiment, name, state, arms, after } => {
            if doc.experiments.contains_key(experiment) {
                return op_fail(format!("createExperiment: {experiment} exists"));
            }
            if let Some(Some(a)) = after
                && !doc.experiments.contains_key(a)
            {
                return op_fail(format!("createExperiment: no experiment {a} to go after"));
            }
            check_experiment(doc, experiment, name, arms, state)?;
            doc.experiments.insert(experiment.clone(), Experiment { id: experiment.clone(), name: name.clone(), state: state.clone(), arms: arms.clone() });
            if let Some(a) = after {
                place(&mut doc.experiments, experiment, a.as_ref(), |_| true);
            }
            Ok(vec![Op::RemoveExperiment { experiment: experiment.clone() }])
        }
        Op::RemoveExperiment { experiment } => {
            let Some(x) = doc.experiments.get(experiment).cloned() else { return op_fail(format!("removeExperiment: no experiment {experiment}")) };
            if x.arms.iter().any(|a| arm_has_sheets(doc, a)) {
                return op_fail(format!("removeExperiment: {} still has sheets", x.name));
            }
            let after = sibling_before(&doc.experiments, experiment, |_| true);
            doc.experiments.shift_remove(experiment);
            Ok(vec![Op::CreateExperiment { experiment: x.id, name: x.name, state: x.state, arms: x.arms, after: Some(after) }])
        }
        Op::SetExperiment { experiment, name, state, arms } => {
            let Some(x) = doc.experiments.get(experiment).cloned() else { return op_fail(format!("setExperiment: no experiment {experiment}")) };
            let next = Experiment { id: x.id.clone(), name: name.clone().unwrap_or_else(|| x.name.clone()), state: state.clone().unwrap_or_else(|| x.state.clone()), arms: arms.clone().unwrap_or_else(|| x.arms.clone()) };
            check_experiment(doc, &x.id, &next.name, &next.arms, &next.state)?;
            for a in &x.arms {
                if !next.arms.iter().any(|b| b.id == a.id) && arm_has_sheets(doc, a) {
                    return op_fail(format!("setExperiment: arm {} still has sheets", a.name));
                }
            }
            doc.experiments[experiment] = next;
            Ok(vec![Op::SetExperiment { experiment: x.id, name: name.as_ref().map(|_| x.name), state: state.as_ref().map(|_| x.state), arms: arms.as_ref().map(|_| x.arms) }])
        }

        Op::AddSchema { parent, def, after } => {
            doc.schema = doc.schema.add(parent, def, after.as_deref())?.shared();
            Ok(vec![Op::RemoveSchema { id: def.text("id").cloned().unwrap_or_else(|| "".into()) }])
        }
        Op::RemoveSchema { id } => {
            let (next, node, after) = doc.schema.remove(id)?;
            doc.schema = next.shared();
            Ok(vec![Op::AddSchema { parent: node.parent, def: node.def, after }])
        }
        Op::MoveSchema { id, after } => {
            let (Some(next), prev) = doc.schema.move_to(id, after.as_deref())? else { return Ok(Vec::new()) };
            doc.schema = next.shared();
            Ok(vec![Op::MoveSchema { id: id.clone(), after: prev }])
        }
        Op::SetSchema { id, key, value } => {
            let (Some(next), prev) = doc.schema.set(id, key, value.as_ref())? else { return Ok(Vec::new()) };
            doc.schema = next.shared();
            Ok(vec![Op::SetSchema { id: id.clone(), key: key.clone(), value: prev }])
        }

        Op::RenameId { .. } | Op::RenameType { .. } | Op::RenameField { .. } | Op::RenameEnumMember { .. } => apply(doc, op),
    }
}

/// A cell an op writes: on a live row and column, or with `hidden`, on a deleted one.
fn cell(s: &Sheet, row: &str, col: &str, hidden: bool, what: &str) -> Res<(u32, u32)> {
    if let (Some(r), Some(c)) = (s.rows.find(row), s.cols.find(col))
        && (s.rows.live(r) && s.cols.live(c)) != hidden
    {
        return Ok((r, c));
    }
    op_fail(format!("{what}: no {}cell {row}|{col} on {}", if hidden { "hidden " } else { "" }, s.name))
}

fn anchor(a: &crate::axis::Axis, after: &Option<Str>, what: &str) -> Res<Option<u32>> {
    match after {
        None => Ok(None),
        Some(x) => a.find(x).map(Some).map_or_else(|| op_fail(format!("{what}: no anchor {x}")), Ok),
    }
}

fn arm_has_sheets(doc: &Doc, a: &Arm) -> bool {
    doc.sheets.values().any(|s| s.kind == Kind::Arm && s.pack == a.id)
}

fn check_sheet_name(doc: &Doc, pack: &str, name: &str, this: Option<&Str>) -> Res<()> {
    if js_trim(name).is_empty() {
        return op_fail("A sheet needs a name");
    }
    let lower = name.to_lowercase();
    match doc.sheets.values().find(|s| Some(&s.id) != this && *s.pack == *pack && s.name.to_lowercase() == lower) {
        Some(s) => op_fail(format!("There is already a sheet called {} in this pack", s.name)),
        None => Ok(()),
    }
}

fn check_pack_name(doc: &Doc, name: &str) -> Res<()> {
    if js_trim(name).is_empty() {
        return op_fail("A pack needs a name");
    }
    if doc.packs.values().any(|p| *p.name == *name) { op_fail(format!("There is already a pack called {name}")) } else { Ok(()) }
}

/// An experiment's name and arms (§15.6): identifiers; arms named apart, `control` not among them; arm IDs used nowhere else.
fn check_experiment(doc: &Doc, id: &str, name: &str, arms: &[Arm], state: &str) -> Res<()> {
    if !is_name(name) {
        return op_fail(format!("An experiment's name is a letter or _ then letters, digits or _: not {}", quoted(name)));
    }
    let others = || doc.experiments.values().filter(|x| *x.id != *id);
    if let Some(x) = others().find(|x| x.name.to_lowercase() == name.to_lowercase()) {
        return op_fail(format!("There is already an experiment called {}", x.name));
    }
    if arms.is_empty() {
        return op_fail(format!("{name} needs an arm besides control"));
    }
    let mut seen = HashSet::new();
    for a in arms {
        if !is_name(&a.name) {
            return op_fail(format!("An arm's name is a letter or _ then letters, digits or _: not {}", quoted(&a.name)));
        }
        // Archived, control is a side of its own when another won: the base moved on.
        if a.name.to_lowercase() == "control" && state != "archived" {
            return op_fail("control is the base: an experiment has it without naming it");
        }
        if !seen.insert(a.name.to_lowercase()) {
            return op_fail(format!("{name} has two arms called {}", a.name));
        }
        if doc.packs.contains_key(&a.id) {
            return op_fail(format!("Arm ID {} is a pack's", a.id));
        }
        if let Some(x) = others().find(|x| x.arms.iter().any(|b| b.id == a.id)) {
            return op_fail(format!("Arm ID {} is {}'s", a.id, x.name));
        }
    }
    if arms.iter().map(|a| &a.id).collect::<HashSet<_>>().len() != arms.len() {
        return op_fail(format!("{name} has an arm ID twice"));
    }
    Ok(())
}
