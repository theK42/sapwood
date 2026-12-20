//! The ops that take one document to another with the same schema nodes, packs and sheets: the
//! difference, said plainly (core's ops/reconcile.ts).

use crate::apply::{apply, pack_before, sheet_before};
use crate::doc::{AXES, AxisKind, Doc, Fail, Res, Sheet};
use crate::json::Str;
use crate::op::Op;
use crate::schema::{props, same_value};
use indexmap::IndexSet;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

/// Ops taking `from` to exactly `to`; None when they differ in which schema nodes, packs,
/// experiments or sheets there are.
pub fn reconcile(from: &Doc, to: &Doc) -> Res<Option<Vec<Op>>> {
    let shape = |d: &Doc| {
        let mut m: BTreeMap<Str, Vec<Str>> = BTreeMap::new();
        d.schema.nodes().iter().for_each(|(id, n)| m.entry(n.parent.clone()).or_default().push(id.clone()));
        m.values_mut().for_each(|v| v.sort());
        m
    };
    let packs = |d: &Doc| d.packs.clone().into_iter().collect::<BTreeMap<_, _>>();
    let experiments = |d: &Doc| d.experiments.values().map(|x| (x.id.clone(), x.arms.iter().map(|a| a.id.clone()).collect::<Vec<_>>())).collect::<Vec<_>>();
    let sheets = |d: &Doc| d.sheets.values().map(|s| (s.id.clone(), s.kind.name())).collect::<HashSet<_>>();
    if shape(from) != shape(to) || packs(from) != packs(to) || experiments(from) != experiments(to) || sheets(from) != sheets(to) {
        return Ok(None);
    }
    let mut r = Run { doc: from.clone(), ops: Vec::new() };
    match r.run(to) {
        Ok(true) => Ok(Some(r.ops)),
        Ok(false) | Err(Fail::Op(_)) => Ok(None), // a move the sheet doesn't allow, say
        Err(e) => Err(e),
    }
}

struct Run {
    doc: Doc,
    ops: Vec<Op>,
}

impl Run {
    fn emit(&mut self, op: Op) -> Res<()> {
        apply(&mut self.doc, &op)?;
        self.ops.push(op);
        Ok(())
    }

    fn run(&mut self, to: &Doc) -> Res<bool> {
        // Schema properties, set as values: a name written this way rewrites nothing.
        for (id, n) in to.schema.nodes() {
            let have = self.doc.schema.node(id).expect("the same nodes").def.clone();
            let keys: IndexSet<&Str> = props(&have).chain(props(&n.def)).map(|(k, _)| k).collect();
            for k in keys {
                if !same_value(have.get(k), n.def.get(k)) {
                    self.emit(Op::SetSchema { id: id.clone(), key: k.clone(), value: n.def.get(k).cloned() })?;
                }
            }
        }
        // Then each node after the sibling it follows in `to`.
        for (id, n) in to.schema.nodes() {
            let want = to.schema.before(&n.parent, id);
            if self.doc.schema.before(&n.parent, id) != want {
                self.emit(Op::MoveSchema { id: id.clone(), after: want })?;
            }
        }
        if !self.doc.schema.json.same(&to.schema.json) {
            return Ok(false);
        }
        for x in to.experiments.values() {
            if self.doc.experiments[&x.id] != *x {
                self.emit(Op::SetExperiment { experiment: x.id.clone(), name: Some(x.name.clone()), state: Some(x.state.clone()), arms: Some(x.arms.clone()) })?;
            }
        }
        for p in to.packs.values().filter(|p| p.parent.is_some()) {
            let want = pack_before(to, &p.id);
            if pack_before(&self.doc, &p.id) != want {
                self.emit(Op::OrderPack { pack: p.id.clone(), after: want })?;
            }
        }
        for t in to.sheets.values() {
            self.sheet(t)?;
        }
        // Sheets in `to`'s order, now each is in its pack.
        for id in to.sheets.keys() {
            let want = sheet_before(to, id);
            if sheet_before(&self.doc, id) != want {
                self.emit(Op::OrderSheet { sheet: id.clone(), after: want })?;
            }
        }
        Ok(true)
    }

    fn sheet(&mut self, t: &Arc<Sheet>) -> Res<()> {
        let id = &t.id;
        let now = |r: &Run| r.doc.sheets[id].clone();
        if Arc::ptr_eq(&now(self), t) {
            return Ok(());
        }
        if now(self).name != t.name {
            self.emit(Op::RenameSheet { sheet: id.clone(), name: t.name.clone() })?;
        }
        if now(self).pack != t.pack {
            self.emit(Op::SetSheetPack { sheet: id.clone(), pack: t.pack.clone() })?;
        }
        // Rows and columns `to` has that this doesn't come back with their own IDs; ones it
        // doesn't have are removed at the end, once they're empty.
        let mut extra: HashMap<AxisKind, Vec<Str>> = HashMap::new();
        for axis in AXES {
            let want = t.axis(axis).order();
            let before = |i: usize| i.checked_sub(1).map(|i| want[i].clone());
            for (i, x) in want.iter().enumerate() {
                if !self.doc.sheets[id].axis(axis).has_id(x) {
                    self.emit(Op::Insert { sheet: id.clone(), axis, after: before(i), ids: vec![x.clone()] })?;
                }
            }
            let pos: HashMap<&Str, usize> = want.iter().enumerate().map(|(i, x)| (x, i)).collect();
            let (have, rest): (Vec<Str>, Vec<Str>) = now(self).axis(axis).order().into_iter().partition(|x| pos.contains_key(x));
            extra.insert(axis, rest);
            // The longest run already in order stays; the rest move, each after its predecessor.
            let keep: HashSet<usize> = longest_rising(&have.iter().map(|x| pos[x]).collect::<Vec<_>>()).into_iter().collect();
            for (i, x) in want.iter().enumerate() {
                if !keep.contains(&i) {
                    self.emit(Op::Move { sheet: id.clone(), axis, after: before(i), ids: vec![x.clone()] })?;
                }
            }
        }
        // Restores and deletes before cell writes, so those know whether they are seen. Extra rows
        // come back too, to be emptied and removed.
        for axis in AXES {
            let (s, a) = (now(self), t.axis(axis));
            let back: Vec<Str> = s.axis(axis).dead_ids().into_iter().filter(|x| !a.dead_id(x)).collect();
            if !back.is_empty() {
                self.emit(Op::Restore { sheet: id.clone(), axis, ids: back })?;
            }
        }
        for axis in AXES {
            let s = now(self);
            let gone: Vec<Str> = t.axis(axis).dead_ids().into_iter().filter(|x| s.axis(axis).live_id(x)).collect();
            if !gone.is_empty() {
                self.emit(Op::Delete { sheet: id.clone(), axis, ids: gone })?;
            }
        }
        let s = now(self);
        let hidden = |r: &str, c: &str| !(s.rows.live_id(r) && s.cols.live_id(c));
        for (row, col) in s.cells_apart(t) {
            let (hidden, content) = (hidden(&row, &col), t.content_at(&row, &col));
            self.emit(Op::SetCell { sheet: id.clone(), row, col, content, hidden })?;
        }
        for (row, col) in s.formats_apart(t) {
            let (hidden, format) = (hidden(&row, &col), t.format_at(&row, &col).cloned());
            self.emit(Op::SetFormat { sheet: id.clone(), row, col, format, hidden })?;
        }
        let types: IndexSet<&Str> = s.layouts.keys().chain(t.layouts.keys()).collect();
        for ty in types {
            if s.layouts.get(ty) != t.layouts.get(ty) {
                self.emit(Op::SetLayout { sheet: id.clone(), ty: ty.clone(), layout: t.layouts.get(ty).cloned() })?;
            }
        }
        // Row flags, before rows go.
        let flagged = |x: &Arc<Sheet>| x.flags.keys().map(|&n| Str::from(x.rows.id(n))).collect::<Vec<_>>();
        for row in flagged(&s).into_iter().chain(flagged(t)).collect::<IndexSet<_>>() {
            let (have, want) = (s.flags_at(&row), t.flags_at(&row));
            for flag in have.iter().chain(want).collect::<IndexSet<_>>() {
                let on = want.contains(flag);
                if have.contains(flag) != on {
                    self.emit(Op::SetRowFlag { sheet: id.clone(), row: row.clone(), flag: flag.clone(), on })?;
                }
            }
        }
        for axis in AXES {
            let ids = extra.remove(&axis).unwrap_or_default();
            if !ids.is_empty() {
                self.emit(Op::Purge { sheet: id.clone(), axis, ids })?;
            }
        }
        Ok(())
    }
}

/// The values of a longest strictly rising subsequence.
pub fn longest_rising(xs: &[usize]) -> Vec<usize> {
    let mut tails: Vec<usize> = Vec::new(); // where the smallest end of a run of each length is
    let mut prev: Vec<Option<usize>> = vec![None; xs.len()];
    for (i, &x) in xs.iter().enumerate() {
        let n = tails.partition_point(|&t| xs[t] < x);
        prev[i] = n.checked_sub(1).map(|n| tails[n]);
        if n == tails.len() { tails.push(i) } else { tails[n] = i }
    }
    let mut out: Vec<usize> = std::iter::successors(tails.last().copied(), |&i| prev[i]).map(|i| xs[i]).collect();
    out.reverse();
    out
}
