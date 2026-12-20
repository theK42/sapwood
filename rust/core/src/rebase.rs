//! Rebase a task's ops ("mine") onto a branch head that has moved on ("theirs"), both written
//! against one base (DESIGN §8.5; core's ops/rebase.ts, which has the reasoning in full).

use crate::apply::{apply, in_use, pack_before, sheet_before, sibling_before};
use crate::doc::{AXES, AxisKind, Content, Doc, Fail, Kind, Res, Sheet, same_flags, same_format, same_layouts};
use crate::json::{Json, Map, Str};
use crate::obj;
use crate::op::{Contents, Op};
use crate::schema::{Schema, is_list_key, is_section, item_key, map_def_names, map_prop_names, merge_list, props, same_value, subtree_ids};
use indexmap::{IndexMap, IndexSet};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Side {
    Mine,
    Theirs,
}
impl Side {
    pub fn name(self) -> &'static str {
        if self == Side::Mine { "mine" } else { "theirs" }
    }
    fn other(self) -> Side {
        if self == Side::Mine { Side::Theirs } else { Side::Mine }
    }
}

#[derive(Clone)]
pub enum Conflict {
    Cell { sheet: Str, row: Str, col: Str, base: Option<Content>, mine: Option<Content>, theirs: Option<Content> },
    Deleted { sheet: Str, axis: AxisKind, id: Str, by: Side },
    Move { sheet: Str, axis: AxisKind, id: Str, mine: Option<Str>, theirs: Option<Str> },
    Rename { from: Str, mine: Str, theirs: Str },
    /// Both sides set one property of a schema node differently.
    Schema { id: Str, key: Str, base: Option<Json>, mine: Option<Json>, theirs: Option<Json> },
    /// One side removed a definition or field that the other changed.
    SchemaDeleted { id: Str, by: Side },
    EnumRename { id: Str, from: Str, mine: Str, theirs: Str },
    /// One side removed a sheet that the other changed.
    SheetDeleted { sheet: Str, name: Str, by: Side },
    /// One of mine's ops no longer applies on the head. It's dropped.
    Op { op: Op, message: String },
}

impl Conflict {
    pub fn to_json(&self) -> Json {
        use Conflict::*;
        let content = |c: &Option<Content>| Json::from(c.as_ref().map(Content::to_json));
        match self {
            Cell { sheet, row, col, base, mine, theirs } => obj! {"kind": "cell", "sheet": sheet, "row": row, "col": col, "base": content(base), "mine": content(mine), "theirs": content(theirs)},
            Deleted { sheet, axis, id, by } => obj! {"kind": "deleted", "sheet": sheet, "axis": axis.name(), "id": id, "deletedBy": by.name()},
            Move { sheet, axis, id, mine, theirs } => obj! {"kind": "move", "sheet": sheet, "axis": axis.name(), "id": id, "mine": mine.as_ref(), "theirs": theirs.as_ref()},
            Rename { from, mine, theirs } => obj! {"kind": "rename", "from": from, "mine": mine, "theirs": theirs},
            Schema { id, key, base, mine, theirs } => {
                let mut m = Map::new();
                m.set("kind", "schema".into());
                m.set("id", id.into());
                m.set("key", key.into());
                for (k, v) in [("base", base), ("mine", mine), ("theirs", theirs)] {
                    if let Some(v) = v {
                        m.set(k, v.clone()); // left out: cleared, or not there
                    }
                }
                m.into()
            }
            SchemaDeleted { id, by } => obj! {"kind": "schemaDeleted", "id": id, "deletedBy": by.name()},
            EnumRename { id, from, mine, theirs } => obj! {"kind": "enumRename", "enum": id, "from": from, "mine": mine, "theirs": theirs},
            SheetDeleted { sheet, name, by } => obj! {"kind": "sheetDeleted", "sheet": sheet, "name": name, "deletedBy": by.name()},
            Op { op, message } => obj! {"kind": "op", "op": op.to_json(), "message": &**message},
        }
    }
    /// A name for it, the same in both cores (core's conflictId). `swap`: as the other side would name it.
    pub fn id(&self, swap: bool) -> String {
        use Conflict::*;
        let side = |s: &Side| if swap { s.other() } else { *s }.name();
        match self {
            Cell { sheet, row, col, .. } => format!("cell {sheet}/{row}|{col}"),
            Deleted { sheet, axis, id, by } => format!("deleted {sheet}/{}/{id} by {}", axis.name(), side(by)),
            Move { sheet, axis, id, .. } => format!("move {sheet}/{}/{id}", axis.name()),
            Rename { from, .. } => format!("rename {from}"),
            SheetDeleted { sheet, by, .. } => format!("sheetDeleted {sheet} by {}", side(by)),
            Schema { id, key, .. } => format!("schema {id}#{key}"),
            SchemaDeleted { id, by } => format!("schemaDeleted {id} by {}", side(by)),
            EnumRename { id, from, .. } => format!("enumRename {id}/{from}"),
            Op { op, .. } => format!("op {}", op.to_json().stable()),
        }
    }
}

/// A row or column of a sheet.
type Line = (Str, AxisKind, Str);
type CellAt = (Str, Str, Str);

/// What one side's ops did, relative to the base.
pub struct Analysis {
    pub last: Doc,
    /// Cells with a net change, and what they hold now.
    cells: IndexMap<CellAt, Option<Content>>,
    formats: HashSet<CellAt>,
    /// Base rows and columns that are gone.
    deleted: IndexSet<Line>,
    /// Base rows and columns with a net cell change, or moved.
    edited: HashSet<Line>,
    /// Moved base rows and columns, and the anchor of their last move.
    moved: IndexMap<Line, Option<Str>>,
    /// Every row or column an insert or move placed, and the anchor it was placed at.
    placed: HashMap<Line, Option<Str>>,
    /// Base IDs, and what they were finally renamed to.
    renames: IndexMap<Str, Str>,
    /// Net changes to properties of base schema nodes (None: cleared).
    schema: IndexMap<(Str, Str), Option<Json>>,
    schema_deleted: IndexSet<Str>,
    /// Nodes with a change of their own, or to their fields.
    schema_edited: HashSet<Str>,
    schema_placed: HashMap<Str, Option<Str>>,
    schema_moved: HashSet<Str>,
    /// An enum and its base member, and what that was finally renamed to.
    enum_renames: IndexMap<(Str, Str), Str>,
    sheets_deleted: IndexSet<Str>,
    sheets_edited: HashSet<Str>,
}

/// A name now, to the name it started as; a rename moves it on.
fn renamed<K: std::hash::Hash + Eq>(names: &mut IndexMap<K, Str>, from: K, to: K, was: &Str) -> Str {
    let origin = names.shift_remove(&from).unwrap_or_else(|| was.clone());
    names.insert(to, origin.clone());
    origin
}

pub fn analyze(base: &Doc, ops: &[Op]) -> Res<Analysis> {
    let mut a = Analysis {
        last: base.clone(),
        cells: IndexMap::new(),
        formats: HashSet::new(),
        deleted: IndexSet::new(),
        edited: HashSet::new(),
        moved: IndexMap::new(),
        placed: HashMap::new(),
        renames: IndexMap::new(),
        schema: IndexMap::new(),
        schema_deleted: IndexSet::new(),
        schema_edited: HashSet::new(),
        schema_placed: HashMap::new(),
        schema_moved: HashSet::new(),
        enum_renames: IndexMap::new(),
        sheets_deleted: IndexSet::new(),
        sheets_edited: HashSet::new(),
    };
    let mut renames: IndexMap<Str, Str> = IndexMap::new();
    let mut enum_renames: IndexMap<(Str, Str), Str> = IndexMap::new();
    // Only a row or column a delete or purge names can be gone, unless its sheet was removed and made again.
    let mut named: HashMap<(Str, AxisKind), IndexSet<Str>> = HashMap::new();
    let mut remade: HashSet<Str> = HashSet::new();
    for op in ops {
        match op {
            Op::AddSchema { def, after, .. } => {
                if let Some(id) = def.text("id") {
                    a.schema_placed.insert(id.clone(), after.clone());
                }
            }
            Op::MoveSchema { id, .. } => drop(a.schema_moved.insert(id.clone())),
            Op::RenameEnumMember { id, from, to } => drop(renamed(&mut enum_renames, (id.clone(), from.clone()), (id.clone(), to.clone()), from)),
            Op::RenameId { from, to, .. } => drop(renamed(&mut renames, from.clone(), to.clone(), from)),
            Op::Insert { sheet, axis, after, ids } | Op::Move { sheet, axis, after, ids } => {
                let moves = matches!(op, Op::Move { .. });
                let was = base.sheets.get(sheet).map(|b| b.axis(*axis));
                for id in ids {
                    let k = (sheet.clone(), *axis, id.clone());
                    if moves && was.is_some_and(|w| w.has_id(id)) {
                        a.moved.insert(k.clone(), after.clone());
                    }
                    a.placed.insert(k, after.clone());
                }
            }
            Op::Delete { sheet, axis, ids } | Op::Purge { sheet, axis, ids } => named.entry((sheet.clone(), *axis)).or_default().extend(ids.iter().cloned()),
            Op::CreateSheet { sheet, .. } | Op::RemoveSheet { sheet } => drop(remade.insert(sheet.clone())),
            _ => {}
        }
        apply(&mut a.last, op)?;
    }

    for (id, b) in &base.sheets {
        let Some(f) = a.last.sheets.get(id) else {
            a.sheets_deleted.insert(id.clone());
            continue;
        };
        if Arc::ptr_eq(b, f) {
            continue;
        }
        for axis in AXES {
            let (ba, fa) = (b.axis(axis), f.axis(axis));
            let gone = |n: u32| ba.live(n) && !fa.live_id(ba.id(n));
            let ns: Vec<u32> = if remade.contains(id) {
                ba.iter().filter(|&n| gone(n)).collect()
            } else {
                let mut ns: Vec<u32> = named.get(&(id.clone(), axis)).into_iter().flatten().filter_map(|x| ba.find(x)).filter(|&n| gone(n)).collect();
                ns.sort_by_cached_key(|&n| ba.pos(n));
                ns
            };
            a.deleted.extend(ns.into_iter().map(|n| (id.clone(), axis, ba.id(n).into())));
        }
        for (r, c) in f.cells_apart(b) {
            let now = f.content_at(&r, &c);
            a.edited.insert((id.clone(), AxisKind::Row, r.clone()));
            a.edited.insert((id.clone(), AxisKind::Col, c.clone()));
            a.cells.insert((id.clone(), r, c), now);
        }
        a.formats.extend(f.formats_apart(b).into_iter().map(|(r, c)| (id.clone(), r, c)));
        if !same_layouts(b, f) || !same_flags(b, f) {
            a.sheets_edited.insert(id.clone());
        }
    }
    a.edited.extend(a.moved.keys().cloned());
    a.sheets_edited.extend(a.cells.keys().map(|k| k.0.clone()));
    a.sheets_edited.extend(a.formats.iter().map(|k| k.0.clone()));
    a.sheets_edited.extend(a.deleted.iter().map(|k| k.0.clone()));
    a.sheets_edited.extend(a.placed.keys().map(|k| k.0.clone()));
    a.sheets_edited.retain(|s| !a.sheets_deleted.contains(s));

    a.renames = renames.into_iter().filter(|(to, from)| to != from).map(|(to, from)| (from, to)).collect();
    a.enum_renames = enum_renames.into_iter().filter(|((_, to), from)| to != from).map(|((e, to), from)| ((e, from), to)).collect();
    schema_diff(base, &mut a);
    Ok(a)
}

/// What changed in the schema, node by node.
fn schema_diff(base: &Doc, a: &mut Analysis) {
    let (b, f) = (&base.schema, a.last.schema.clone());
    if Arc::ptr_eq(b, &f) {
        return;
    }
    let mut edit = |id: &Str, parent: &Str| {
        a.schema_edited.insert(id.clone());
        if !is_section(parent) {
            a.schema_edited.insert(parent.clone());
        }
    };
    for (id, bn) in b.nodes() {
        let Some(n) = f.node(id) else {
            a.schema_deleted.insert(id.clone());
            continue;
        };
        let keys: IndexSet<&Str> = props(&bn.def).chain(props(&n.def)).map(|(k, _)| k).collect();
        for k in keys {
            if !same_value(bn.def.get(k), n.def.get(k)) {
                a.schema.insert((id.clone(), k.clone()), n.def.get(k).cloned());
                edit(id, &bn.parent);
            }
        }
    }
    for (id, n) in f.nodes() {
        if !b.has(id) && !is_section(&n.parent) {
            edit(&n.parent, &"types".into());
        }
    }
}

/// The conflicts of DESIGN §8.5, from both sides' net effects. Symmetric in the two sides.
pub fn detect(mine: &Analysis, theirs: &Analysis, base: &Doc) -> Vec<Conflict> {
    let mut out = Vec::new();
    let gone = |k: &Line| mine.deleted.contains(k) || theirs.deleted.contains(k);
    let sides = [(theirs, mine, Side::Theirs), (mine, theirs, Side::Mine)];

    for (k, m) in &mine.cells {
        let Some(t) = theirs.cells.get(k).filter(|t| !Content::same(t.as_ref(), m.as_ref())) else { continue };
        let (sheet, row, col) = k;
        if gone(&(sheet.clone(), AxisKind::Row, row.clone())) || gone(&(sheet.clone(), AxisKind::Col, col.clone())) {
            continue;
        }
        let was = base.sheets.get(sheet).and_then(|s| s.content_at(row, col));
        out.push(Conflict::Cell { sheet: sheet.clone(), row: row.clone(), col: col.clone(), base: was, mine: m.clone(), theirs: t.clone() });
    }
    for (by, other, side) in sides {
        for k in &by.deleted {
            if !other.deleted.contains(k) && other.edited.contains(k) {
                out.push(Conflict::Deleted { sheet: k.0.clone(), axis: k.1, id: k.2.clone(), by: side });
            }
        }
    }
    for (by, other, side) in sides {
        for s in &by.sheets_deleted {
            if !other.sheets_deleted.contains(s) && other.sheets_edited.contains(s) {
                out.push(Conflict::SheetDeleted { sheet: s.clone(), name: base.sheets[s].name.clone(), by: side });
            }
        }
    }
    for (k, m) in &mine.moved {
        if let Some(t) = theirs.moved.get(k).filter(|t| *t != m && !gone(k)) {
            out.push(Conflict::Move { sheet: k.0.clone(), axis: k.1, id: k.2.clone(), mine: m.clone(), theirs: t.clone() });
        }
    }
    for (from, m) in &mine.renames {
        if let Some(t) = theirs.renames.get(from).filter(|t| *t != m) {
            out.push(Conflict::Rename { from: from.clone(), mine: m.clone(), theirs: t.clone() });
        }
    }
    // Schema: properties, then removals against changes, then enum members' renames.
    for (k, m) in &mine.schema {
        let Some(t) = theirs.schema.get(k) else { continue };
        let (id, key) = k;
        if is_list_key(key) || same_value(t.as_ref(), m.as_ref()) || mine.schema_deleted.contains(id) || theirs.schema_deleted.contains(id) {
            continue;
        }
        out.push(Conflict::Schema { id: id.clone(), key: key.clone(), base: base.schema.nodes()[id].def.get(key).cloned(), mine: m.clone(), theirs: t.clone() });
    }
    for (by, other, side) in sides {
        for id in &by.schema_deleted {
            // A field that went with its definition is reported on the definition.
            if !other.schema_deleted.contains(id) && other.schema_edited.contains(id) && !by.schema_deleted.contains(&base.schema.nodes()[id].parent) {
                out.push(Conflict::SchemaDeleted { id: id.clone(), by: side });
            }
        }
    }
    for (k, m) in &mine.enum_renames {
        if let Some(t) = theirs.enum_renames.get(k).filter(|t| *t != m) {
            out.push(Conflict::EnumRename { id: k.0.clone(), from: k.1.clone(), mine: m.clone(), theirs: t.clone() });
        }
    }
    out
}

pub struct Rebased {
    /// Mine, rewritten to apply on top of theirs.
    pub ops: Vec<Op>,
    /// For each op, the one of mine it came from; None for one that settles a conflict.
    pub origins: Vec<Option<usize>>,
    pub conflicts: Vec<Conflict>,
    /// The head with the ops applied.
    pub state: Doc,
}

struct Out {
    cur: Doc,
    ops: Vec<Op>,
    origins: Vec<Option<usize>>,
    /// The op of mine being replayed, if one is.
    origin: Option<usize>,
    conflicts: Vec<Conflict>,
}
impl Out {
    fn emit(&mut self, op: Op) -> Res<()> {
        apply(&mut self.cur, &op)?;
        self.ops.push(op);
        self.origins.push(self.origin);
        Ok(())
    }
    /// Dropped, and reported, if it no longer applies.
    fn try_emit(&mut self, op: Op) -> Res<()> {
        match self.emit(op.clone()) {
            Err(Fail::Op(message)) => self.conflicts.push(Conflict::Op { op, message }),
            r => r?,
        }
        Ok(())
    }
    fn sheet(&self, id: &str) -> Option<&Arc<Sheet>> {
        self.cur.sheets.get(id)
    }
    fn live(&self, sheet: &str, row: &str, col: &str) -> bool {
        self.sheet(sheet).is_some_and(|s| s.rows.live_id(row) && s.cols.live_id(col))
    }
    fn schema(&self) -> &Schema {
        &self.cur.schema
    }
    /// Whether a schema node's parent is there for it.
    fn parent_here(&self, p: &str) -> bool {
        is_section(p) || self.schema().has(p)
    }
}

/// How mine's renames of something both sides renamed are replayed: as one rename, or not at all.
type Swaps<K> = HashMap<K, Option<Op>>;

/// Rebase `mine` onto `theirs`. Each conflict is settled by `resolve`. With `mine_first`, mine
/// counts as the side that landed first, though it's rebased over theirs.
pub fn rebase(base: &Doc, theirs: &[Op], mine: &[Op], resolve: &mut dyn FnMut(&Conflict) -> Side, mine_first: bool) -> Res<Rebased> {
    let t = analyze(base, theirs)?;
    let m = analyze(base, mine)?;
    let mut o = Out { cur: t.last.clone(), ops: Vec::new(), origins: Vec::new(), origin: None, conflicts: detect(&m, &t, base) };

    let mut no_delete: HashSet<Line> = HashSet::new(); // rows and columns mine must not delete or purge
    let mut no_move: HashSet<Line> = HashSet::new();
    let mut restore: Vec<Line> = Vec::new();
    let mut rename_swap: Swaps<Str> = HashMap::new();
    let mut fixups: Vec<(CellAt, Option<Content>)> = Vec::new();
    let mut schema_fixups: Vec<((Str, Str), Option<Json>)> = Vec::new();
    let mut schema_side: HashMap<(Str, Str), Side> = HashMap::new();
    let mut schema_keep: HashSet<Str> = HashSet::new(); // nodes mine must not remove
    let mut schema_restore: Vec<Str> = Vec::new(); // ... or must bring back
    let mut enum_swap: Swaps<(Str, Str)> = HashMap::new();
    // Sheets theirs removed that mine keeps come back as they were in the base, and mine's ops
    // replay on them. Sheets mine removed that theirs changed, and theirs keeps, stay.
    let mut sheet_back: Vec<Str> = Vec::new();
    let mut sheet_keep: HashSet<Str> = HashSet::new();
    for c in &o.conflicts {
        let side = resolve(c);
        let (keeps, stays) = match c {
            Conflict::Deleted { by, .. } | Conflict::SchemaDeleted { by, .. } | Conflict::SheetDeleted { by, .. } => (*by == Side::Theirs && side == Side::Mine, *by == Side::Mine && side == Side::Theirs),
            _ => (false, false),
        };
        let mine_won = side == Side::Mine;
        match c {
            Conflict::SheetDeleted { sheet, .. } => {
                if keeps {
                    sheet_back.push(sheet.clone());
                }
                if stays {
                    sheet_keep.insert(sheet.clone());
                }
            }
            Conflict::Schema { id, key, mine, theirs, .. } => {
                schema_fixups.push(((id.clone(), key.clone()), if mine_won { mine } else { theirs }.clone()));
                schema_side.insert((id.clone(), key.clone()), side);
            }
            Conflict::SchemaDeleted { id, .. } => {
                if keeps {
                    schema_restore.push(id.clone());
                }
                if stays {
                    schema_keep.extend(subtree_ids(&base.schema.nodes()[id].def));
                }
            }
            Conflict::EnumRename { id, from, mine, theirs } => {
                enum_swap.insert((id.clone(), from.clone()), mine_won.then(|| Op::RenameEnumMember { id: id.clone(), from: theirs.clone(), to: mine.clone() }));
            }
            Conflict::Cell { sheet, row, col, mine, theirs, .. } => fixups.push(((sheet.clone(), row.clone(), col.clone()), if mine_won { mine } else { theirs }.clone())),
            Conflict::Deleted { sheet, axis, id, .. } => {
                let k = (sheet.clone(), *axis, id.clone());
                if keeps {
                    restore.push(k);
                } else if stays {
                    no_delete.insert(k);
                }
            }
            Conflict::Move { sheet, axis, id, .. } => {
                if !mine_won {
                    no_move.insert((sheet.clone(), *axis, id.clone()));
                }
            }
            Conflict::Rename { from, mine, theirs } => drop(rename_swap.insert(from.clone(), mine_won.then(|| Op::RenameId { from: theirs.clone(), to: mine.clone(), ty: None }))),
            Conflict::Op { .. } => {}
        }
    }
    // Both moved it to the same place: nothing left for mine to do.
    no_move.extend(m.moved.iter().filter(|(k, at)| t.moved.get(*k) == Some(at)).map(|(k, _)| k.clone()));

    let sheet_drop: HashSet<Str> = t.sheets_deleted.iter().filter(|id| !sheet_back.contains(id)).cloned().collect();
    for id in &sheet_back {
        // In its old place; and its packs first, if theirs removed those.
        let b = &base.sheets[id];
        let arm = b.kind == Kind::Arm;
        if arm {
            arm_back(&mut o, base, &b.pack)?;
        }
        let mut chain = Vec::new();
        let mut p = (!arm).then(|| b.pack.clone());
        while let Some(x) = p.filter(|x| !o.cur.packs.contains_key(x)) {
            p = base.packs.get(&x).and_then(|q| q.parent.clone());
            chain.push(x);
        }
        for p in chain.iter().rev() {
            let bp = base.packs.get(p).ok_or_else(|| Fail::Other(format!("No pack {p}")))?;
            o.try_emit(Op::CreatePack { pack: p.clone(), name: bp.name.clone(), parent: bp.parent.clone().unwrap_or_else(|| "".into()), after: None })?;
        }
        let was = sibling_before(&base.sheets, id, |_| true);
        let after = was.as_ref().is_none_or(|w| o.cur.sheets.contains_key(w)).then_some(was);
        let contents = (!b.is_bare()).then(|| Contents { sheet: b.clone(), fault: None });
        o.try_emit(Op::CreateSheet { sheet: id.clone(), name: b.name.clone(), pack: b.pack.clone(), kind: b.kind, after, contents })?;
    }
    // Rows theirs deleted that mine keeps come back, with their cells.
    for (sheet, axis, id) in &restore {
        if o.sheet(sheet).is_some_and(|s| s.axis(*axis).dead_id(id)) {
            o.emit(Op::Restore { sheet: sheet.clone(), axis: *axis, ids: vec![id.clone()] })?;
        }
    }
    let mut ctx = base.clone(); // the document as mine saw it when writing each op
    // Schema nodes theirs removed that mine keeps come back in their old place, after nodes
    // theirs added there whichever side landed first, as a node never removed would be.
    for id in &schema_restore {
        let n = &base.schema.nodes()[id];
        if !o.schema().has(id) && o.parent_here(&n.parent) {
            let after = place_schema(&o.cur, &ctx, &t, false, &n.parent, base.schema.before(&n.parent, id));
            o.emit(Op::AddSchema { parent: n.parent.clone(), def: n.def.clone(), after })?;
        }
    }

    let mut swapped: HashSet<Str> = HashSet::new();
    let mut swapped_schema: HashSet<(Str, Str)> = HashSet::new();
    let mut mine_renamed: IndexMap<Str, bool> = IndexMap::new(); // definitions (true) and fields whose renames were replayed
    let mut names: IndexMap<Str, Str> = IndexMap::new(); // mine's current ID -> base ID
    let mut enum_names: IndexMap<(Str, Str), Str> = IndexMap::new();
    let mut mine_moved: HashSet<Line> = HashSet::new(); // rows mine really moved on the head
    let mut ctx_moved: HashSet<Line> = HashSet::new(); // rows mine moved as written

    for (i, op) in mine.iter().enumerate() {
        o.origin = Some(i);
        // On a sheet theirs removed (and mine let go), or mine's removal of one theirs keeps (or
        // removed too): nothing to replay.
        let dropped = op.sheet().is_some_and(|s| sheet_drop.contains(s)) || matches!(op, Op::RemoveSheet { sheet } if sheet_keep.contains(sheet) || !o.cur.sheets.contains_key(sheet));
        if dropped {
            apply(&mut ctx, op)?;
            continue;
        }
        // Those of its IDs, if its sheet's there, that `keep` says.
        let on_axis = |o: &Out, sheet: &Str, axis: AxisKind, ids: &[Str], keep: &dyn Fn(&crate::axis::Axis, &Str) -> bool| -> Vec<Str> {
            o.sheet(sheet).map_or(Vec::new(), |s| ids.iter().filter(|id| keep(s.axis(axis), id)).cloned().collect())
        };
        match op {
            Op::SetCell { sheet, row, col, .. } => {
                // Cells theirs changed are settled by the fix-ups, unless theirs deleted the row or
                // column and mine keeps it: then mine's writes apply as made.
                let gone = t.deleted.contains(&(sheet.clone(), AxisKind::Row, row.clone())) || t.deleted.contains(&(sheet.clone(), AxisKind::Col, col.clone()));
                let k = (sheet.clone(), row.clone(), col.clone());
                let settled = t.cells.contains_key(&k) && !(gone && m.cells.contains_key(&k));
                if !settled && o.live(sheet, row, col) {
                    o.emit(op.clone())?;
                }
            }
            Op::SetFormat { sheet, row, col, .. } => {
                // The last write wins, but only a real change: one set and then cleared mustn't wipe theirs.
                let k = (sheet.clone(), row.clone(), col.clone());
                if m.formats.contains(&k) && !(mine_first && t.formats.contains(&k)) && o.live(sheet, row, col) {
                    o.emit(op.clone())?;
                }
            }
            Op::Insert { sheet, axis, after, ids } => {
                // Rows theirs has already (both brought one back) stay as theirs has them.
                let ids = on_axis(&o, sheet, *axis, ids, &|a, id| !a.has_id(id));
                if !ids.is_empty() {
                    let after = anchor(&o.cur, &ctx, &t, mine_first, &ctx_moved, &mine_moved, (sheet, *axis), after, &[]);
                    o.emit(Op::Insert { sheet: sheet.clone(), axis: *axis, after, ids })?;
                }
            }
            Op::Move { sheet, axis, after, ids } => {
                // A row theirs deleted still moves, unseen, so both landing orders leave it in one place.
                let ids = on_axis(&o, sheet, *axis, ids, &|a, id| a.has_id(id) && !no_move.contains(&(sheet.clone(), *axis, id.clone())));
                if !ids.is_empty() {
                    let after = anchor(&o.cur, &ctx, &t, mine_first, &ctx_moved, &mine_moved, (sheet, *axis), after, &ids);
                    mine_moved.extend(ids.iter().map(|id| (sheet.clone(), *axis, id.clone())));
                    o.emit(Op::Move { sheet: sheet.clone(), axis: *axis, after, ids })?;
                }
            }
            Op::Delete { sheet, axis, ids } => {
                let ids = on_axis(&o, sheet, *axis, ids, &|a, id| a.live_id(id) && !no_delete.contains(&(sheet.clone(), *axis, id.clone())));
                if !ids.is_empty() {
                    o.emit(Op::Delete { sheet: sheet.clone(), axis: *axis, ids })?;
                }
            }
            Op::Purge { sheet, axis, ids } => {
                // Rows theirs wrote into can't be purged without losing data: they're deleted instead.
                let here = on_axis(&o, sheet, *axis, ids, &|a, id| a.live_id(id) && !no_delete.contains(&(sheet.clone(), *axis, id.clone())));
                let (del, purge): (Vec<Str>, Vec<Str>) = here.into_iter().partition(|id| o.sheet(sheet).is_some_and(|s| in_use(s, *axis, s.axis(*axis).find(id).unwrap())));
                if !purge.is_empty() {
                    o.try_emit(Op::Purge { sheet: sheet.clone(), axis: *axis, ids: purge })?;
                }
                if !del.is_empty() {
                    o.try_emit(Op::Delete { sheet: sheet.clone(), axis: *axis, ids: del })?;
                }
            }
            Op::Restore { sheet, axis, ids } => {
                let ids = on_axis(&o, sheet, *axis, ids, &|a, id| a.dead_id(id));
                if !ids.is_empty() {
                    o.emit(Op::Restore { sheet: sheet.clone(), axis: *axis, ids })?;
                }
            }
            Op::RenameId { from, to, .. } => {
                let origin = renamed(&mut names, from.clone(), to.clone(), from);
                match rename_swap.get(&origin) {
                    None => o.emit(op.clone())?,
                    // Once for the whole chain a -> b -> c.
                    Some(Some(swap)) if swapped.insert(origin.clone()) => o.emit(swap.clone())?,
                    _ => {}
                }
            }
            Op::SetSchema { id, key, value } => {
                // Gone on the head (a conflict, if mine changed it); or mine removed it and theirs
                // kept it, so mine's changes to it go with the removal.
                let Some(now) = o.schema().node(id).cloned().filter(|_| !schema_keep.contains(id)) else {
                    apply(&mut ctx, op)?;
                    continue;
                };
                if is_list_key(key) {
                    let list = |j: Option<&Json>| j.and_then(Json::arr).cloned().unwrap_or_default();
                    let of = |d: &Doc| list(d.schema.node(id).and_then(|n| n.def.get(key)));
                    let in_base: HashSet<Str> = of(base).iter().map(item_key).collect();
                    // Mine removing an item it added itself mustn't take away the same one theirs added.
                    let added: HashSet<Str> = of(&t.last).iter().map(item_key).filter(|k| !in_base.contains(k)).collect();
                    let have = now.def.get(key);
                    let merged = Json::from(merge_list(&of(&ctx), &list(value.as_ref()), &list(have), &added, mine_first));
                    if !merged.same(have.unwrap_or(&Vec::new().into())) {
                        o.emit(Op::SetSchema { id: id.clone(), key: key.clone(), value: Some(merged) })?;
                    }
                } else if !t.schema.contains_key(&(id.clone(), key.clone())) {
                    let value = value.as_ref().map(|v| map_prop_names(&now.parent, key, v, &names_now(&ctx, &o.cur)));
                    o.emit(Op::SetSchema { id: id.clone(), key: key.clone(), value })?;
                }
            }
            Op::AddSchema { parent, def, after } => {
                if o.parent_here(parent) {
                    let def = map_def_names(parent, def, &names_now(&ctx, &o.cur));
                    let after = place_schema(&o.cur, &ctx, &t, mine_first, parent, after.clone());
                    o.try_emit(Op::AddSchema { parent: parent.clone(), def, after })?;
                }
            }
            Op::RemoveSchema { id } => {
                if o.schema().has(id) && !schema_keep.contains(id) {
                    o.emit(op.clone())?;
                }
            }
            Op::MoveSchema { id, after } => {
                // The last write wins the order. After the same sibling if it's still beside it,
                // else the one before that as mine saw them.
                if let Some(parent) = o.schema().node(id).map(|n| n.parent.clone()).filter(|_| !(mine_first && t.schema_moved.contains(id))) {
                    let after = sibling_here(&o.schema().sibling_ids(&parent), &ctx.schema.sibling_ids(&parent), after.clone());
                    if after.as_ref() != Some(id) {
                        o.try_emit(Op::MoveSchema { id: id.clone(), after })?;
                    }
                }
            }
            Op::RenameType { id, .. } | Op::RenameField { id, .. } => {
                if o.schema().has(id) && !schema_keep.contains(id) {
                    let k = (id.clone(), Str::from("name"));
                    let definition = matches!(op, Op::RenameType { .. });
                    match schema_side.get(&k) {
                        Some(Side::Theirs) => {}
                        // Once, straight to mine's final name.
                        Some(Side::Mine) => {
                            if swapped_schema.insert(k.clone()) {
                                let name = m.schema.get(&k).cloned().flatten().and_then(|n| n.str().cloned()).unwrap_or_else(|| "undefined".into());
                                o.try_emit(rename_op(definition, id, name))?;
                            }
                        }
                        None => {
                            o.try_emit(op.clone())?;
                            mine_renamed.insert(id.clone(), definition);
                        }
                    }
                }
            }
            Op::RenameEnumMember { id, from, to } => {
                let origin = (id.clone(), renamed(&mut enum_names, (id.clone(), from.clone()), (id.clone(), to.clone()), from));
                // A chain of mine's that ends where it began changes nothing; if theirs renamed
                // that member, replaying it would only fail.
                if m.enum_renames.contains_key(&origin) || !t.enum_renames.contains_key(&origin) {
                    match enum_swap.get(&origin) {
                        None => o.try_emit(op.clone())?,
                        Some(Some(swap)) if swapped_schema.insert(origin.clone()) => o.try_emit(swap.clone())?,
                        _ => {}
                    }
                }
            }
            // Sheet, pack, layout and experiment ops: the last write wins, if it still applies.
            _ => {
                if !(mine_first && theirs_set(base, &t.last, op)) {
                    o.try_emit(op.clone())?;
                }
            }
        }
        if let Op::Move { sheet, axis, ids, .. } = op {
            ctx_moved.extend(ids.iter().map(|id| (sheet.clone(), *axis, id.clone())));
        }
        apply(&mut ctx, op)?;
    }
    o.origin = None;

    // Settle conflicted cells by name: a rename run again may have touched them.
    for ((sheet, row, col), want) in fixups {
        if o.live(&sheet, &row, &col) && !Content::same(o.cur.sheets[&sheet].content_at(&row, &col).as_ref(), want.as_ref()) {
            o.emit(Op::SetCell { sheet, row, col, content: want, hidden: false })?;
        }
    }
    // Mine renamed something and back again, while theirs renamed it: the replayed renames took
    // theirs' name away, so it comes back.
    for (id, definition) in mine_renamed {
        let k = (id.clone(), Str::from("name"));
        let name = |d: &Doc| d.schema.node(&id).and_then(|n| n.def.get("name").cloned());
        if let (Some(Json::Str(want)), Some(now)) = (name(&t.last), name(&o.cur))
            && !m.schema.contains_key(&k)
            && t.schema.contains_key(&k)
            && now.str() != Some(&want)
        {
            o.try_emit(rename_op(definition, &id, want))?;
        }
    }
    for ((id, key), want) in schema_fixups {
        if o.schema().node(&id).is_some_and(|n| !same_value(n.def.get(&key), want.as_ref())) {
            o.emit(Op::SetSchema { id, key, value: want })?;
        }
    }
    under_deletions(&mut o, &t, &m, mine_first)?;
    Ok(Rebased { ops: o.ops, origins: o.origins, conflicts: o.conflicts, state: o.cur })
}

fn rename_op(definition: bool, id: &Str, name: Str) -> Op {
    if definition { Op::RenameType { id: id.clone(), name } } else { Op::RenameField { id: id.clone(), name } }
}

/// An experiment's arm theirs discarded comes back, with its experiment if that's gone too.
fn arm_back(o: &mut Out, base: &Doc, arm: &str) -> Res<()> {
    let Some((x, a)) = base.arm_of(arm) else { return Err(Fail::Other(format!("No arm {arm}"))) };
    match o.cur.experiments.get(&x.id) {
        None => {
            let was = sibling_before(&base.experiments, &x.id, |_| true);
            let after = was.as_ref().is_none_or(|w| o.cur.experiments.contains_key(w)).then_some(was);
            o.try_emit(Op::CreateExperiment { experiment: x.id.clone(), name: x.name.clone(), state: x.state.clone(), arms: x.arms.clone(), after })
        }
        Some(now) if !now.arms.iter().any(|b| b.id == a.id) => {
            let arms = now.arms.iter().chain([a]).cloned().collect();
            o.try_emit(Op::SetExperiment { experiment: x.id.clone(), name: None, state: None, arms: Some(arms) })
        }
        _ => Ok(()),
    }
}

/// Under a deletion that stands, the cells keep what the deleting side left there (what a restore
/// brings back); deleted by both, the side that landed first. Otherwise they'd hold whichever
/// side's state the rebase started from.
fn under_deletions(o: &mut Out, t: &Analysis, m: &Analysis, mine_first: bool) -> Res<()> {
    for sheet in o.cur.sheets.keys().cloned().collect::<Vec<_>>() {
        let s = o.cur.sheets[&sheet].clone();
        let mut owner: HashMap<(AxisKind, Str), &Analysis> = HashMap::new();
        for a in [t, m] {
            for k in a.deleted.iter().filter(|k| k.0 == sheet && s.axis(k.1).dead_id(&k.2)) {
                let both = t.deleted.contains(k) && m.deleted.contains(k);
                owner.insert((k.1, k.2.clone()), if both { if mine_first { m } else { t } } else { a });
            }
        }
        if owner.is_empty() {
            continue;
        }
        // Every cell and format there, in any of the three.
        let mut cells: IndexSet<(Str, Str)> = IndexSet::new();
        let mut formats: IndexSet<(Str, Str)> = IndexSet::new();
        for d in [Some(&s), t.last.sheets.get(&sheet), m.last.sheets.get(&sheet)].into_iter().flatten() {
            let key = |r: u32, c: u32| (Str::from(d.rows.id(r)), Str::from(d.cols.id(c)));
            for (axis, id) in owner.keys() {
                let Some(n) = d.axis(*axis).ids.find(id) else { continue };
                if *axis == AxisKind::Row {
                    cells.extend(d.cells.in_row(n).map(|(c, _)| key(n, c)));
                    formats.extend(d.formats.in_row(n).map(|(c, _)| key(n, c)));
                } else {
                    cells.extend(d.cells.in_col(n).map(|(r, _)| key(r, n)));
                    formats.extend(d.formats.in_col(n).map(|(r, _)| key(r, n)));
                }
            }
        }
        let kept = |r: &Str, c: &Str| owner.get(&(AxisKind::Row, r.clone())).or_else(|| owner.get(&(AxisKind::Col, c.clone()))).and_then(|a| a.last.sheets.get(&sheet));
        for (row, col) in cells {
            let want = kept(&row, &col).and_then(|d| d.content_at(&row, &col));
            if !Content::same(s.content_at(&row, &col).as_ref(), want.as_ref()) {
                o.emit(Op::SetCell { sheet: sheet.clone(), row, col, content: want, hidden: true })?;
            }
        }
        for (row, col) in formats {
            let want = kept(&row, &col).and_then(|d| d.format_at(&row, &col).cloned());
            if !same_format(s.format_at(&row, &col), want.as_ref()) {
                o.emit(Op::SetFormat { sheet: sheet.clone(), row, col, format: want, hidden: true })?;
            }
        }
    }
    Ok(())
}

/// Theirs changed what this sheet, pack or layout op sets (for last-write-wins ties).
fn theirs_set(base: &Doc, last: &Doc, op: &Op) -> bool {
    let (bs, fs) = (|s: &Str| base.sheets.get(s), |s: &Str| last.sheets.get(s));
    let (bp, fp) = (|p: &Str| base.packs.get(p), |p: &Str| last.packs.get(p));
    match op {
        Op::RenameSheet { sheet, .. } => bs(sheet).is_some_and(|b| fs(sheet).is_none_or(|f| f.name != b.name)),
        Op::SetSheetPack { sheet, .. } => bs(sheet).is_some_and(|b| fs(sheet).is_none_or(|f| f.pack != b.pack)),
        Op::SetLayout { sheet, ty, .. } => bs(sheet).and_then(|b| b.layouts.get(ty)) != fs(sheet).and_then(|f| f.layouts.get(ty)),
        Op::RenamePack { pack, .. } => bp(pack).is_some_and(|b| fp(pack).is_none_or(|f| f.name != b.name)),
        Op::SetPackParent { pack, .. } => bp(pack).is_some_and(|b| fp(pack).is_none_or(|f| f.parent != b.parent)),
        Op::OrderSheet { sheet, .. } => bs(sheet).is_some() && fs(sheet).is_some() && sheet_before(base, sheet) != sheet_before(last, sheet),
        Op::OrderPack { pack, .. } => bp(pack).is_some() && fp(pack).is_some() && pack_before(base, pack) != pack_before(last, pack),
        Op::SetRowFlag { sheet, row, flag, .. } => {
            let on = |s: Option<&Arc<Sheet>>| s.is_some_and(|s| s.flags_at(row).contains(flag));
            on(bs(sheet)) != on(fs(sheet))
        }
        _ => false,
    }
}

/// A definition's name in one of mine's schema values names, as mine saw it, some definition: on
/// the head it's called whatever that one is called now. Mine's own renames are run again, so need nothing here.
fn names_now(ctx: &Doc, cur: &Doc) -> impl Fn(&str) -> Str {
    let mut now: HashMap<Str, Str> = HashMap::new();
    for (id, n) in ctx.schema.nodes() {
        if let Some(name) = n.def.text("name").filter(|_| is_section(&n.parent) && *n.parent != *"rules") {
            now.insert(name.clone(), cur.schema.node(id).and_then(|c| c.def.text("name")).unwrap_or(name).clone());
        }
    }
    move |name| now.get(name).cloned().unwrap_or_else(|| name.into())
}

/// The nearest of `after` and the siblings before it, as mine saw them, that's here.
fn sibling_here(here: &[Str], seen: &[Str], mut after: Option<Str>) -> Option<Str> {
    while let Some(a) = &after {
        if here.contains(a) {
            break;
        }
        after = seen.iter().position(|x| x == a).and_then(|i| seen.get(i.checked_sub(1)?)).cloned();
    }
    after
}

/// Where a schema node added after `after` goes on the head: after the same sibling, or the
/// nearest before it; then past nodes theirs added there, so the side that landed first comes first.
fn place_schema(cur: &Doc, ctx: &Doc, t: &Analysis, mine_first: bool, parent: &str, after: Option<Str>) -> Option<Str> {
    let list = cur.schema.sibling_ids(parent);
    let a = sibling_here(&list, &ctx.schema.sibling_ids(parent), after);
    let mut next = a.as_ref().and_then(|a| list.iter().position(|x| x == a)).map_or(0, |i| i + 1);
    let mut skipped = HashSet::from([a]);
    while !mine_first && list.get(next).is_some_and(|n| t.schema_placed.get(n).is_some_and(|at| skipped.contains(at))) {
        skipped.insert(Some(list[next].clone()));
        next += 1;
    }
    next.checked_sub(1).map(|i| list[i].clone())
}

/// Where an insert or move anchored after `after` goes on the head (core's `anchor`, which has the
/// reasons). After the anchor, if it's still where mine saw it; else after the one before it, as
/// mine saw the sheet, and so on. Never before columns A and B. Then past rows theirs placed at
/// the same spot, so the side that landed first comes first. Rows being moved are passed over.
#[allow(clippy::too_many_arguments)]
fn anchor(cur: &Doc, ctx: &Doc, t: &Analysis, mine_first: bool, ctx_moved: &HashSet<Line>, mine_moved: &HashSet<Line>, (sheet, axis): (&Str, AxisKind), after: &Option<Str>, moving: &[Str]) -> Option<Str> {
    let s = &cur.sheets[sheet];
    let ax = s.axis(axis);
    let seen = ctx.sheets.get(sheet).map(|s| s.axis(axis));
    let key = |id: &str| (sheet.clone(), axis, Str::from(id));
    let displaced = |id: &Str| {
        let k = key(id);
        !ax.has_id(id) || moving.contains(id) || ((t.moved.contains_key(&k) || ctx_moved.contains(&k)) && !mine_moved.contains(&k))
    };
    let mut a = after.clone();
    while let Some(x) = a.as_ref().filter(|x| displaced(x)) {
        a = seen.and_then(|s| s.before(s.find(x)?).map(|n| s.id(n).into()));
    }
    let moves = |n: u32| moving.iter().any(|m| **m == *ax.id(n));
    if axis == AxisKind::Col && s.kind == Kind::Data {
        let sys: Vec<&str> = ax.iter().filter(|&n| !moves(n)).take(2).map(|n| ax.id(n)).collect();
        if !sys.is_empty() && a.as_ref().is_none_or(|a| **a == *sys[0]) {
            a = sys.last().map(|x| Str::from(*x));
        }
    }
    let mut at = a.as_ref().and_then(|a| ax.find(a));
    if !mine_first {
        let mut skipped = HashSet::from([a]);
        for next in ax.iter_after(at) {
            if moves(next) {
                continue;
            }
            let k = key(ax.id(next));
            if mine_moved.contains(&k) || !t.placed.get(&k).is_some_and(|p| skipped.contains(p)) {
                break;
            }
            skipped.insert(Some(k.2));
            at = Some(next);
        }
    }
    at.map(|n| ax.id(n).into())
}
