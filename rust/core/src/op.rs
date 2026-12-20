//! Ops (DESIGN §8.1; core's ops/ops.ts): every change to a document, against stable IDs, and
//! how each is written as JSON.

use crate::doc::{Arm, AxisKind, Content, Fail, Format, Kind, Layout, Sheet, arms_from, arms_json, layout_from, layout_json, strings};
use crate::json::{Json, Map, Str};
use crate::share;
use std::sync::Arc;

/// A removed sheet's contents: the sheet as it was, so taking one away and bringing it back costs nothing.
#[derive(Clone)]
pub struct Contents {
    pub sheet: Arc<Sheet>,
    /// Why it can't be used, if it can't: reported when the op is applied, after what's checked before it.
    pub fault: Option<Fail>,
}

/// Where a new sheet, pack or experiment goes: last (left out), or after another (None: first).
pub type After = Option<Option<Str>>;

#[derive(Clone)]
pub enum Op {
    /// `hidden`: the cell is under a deleted row or column, and stays so.
    SetCell { sheet: Str, row: Str, col: Str, content: Option<Content>, hidden: bool },
    SetFormat { sheet: Str, row: Str, col: Str, format: Option<Format>, hidden: bool },
    Insert { sheet: Str, axis: AxisKind, after: Option<Str>, ids: Vec<Str> },
    Delete { sheet: Str, axis: AxisKind, ids: Vec<Str> },
    Move { sheet: Str, axis: AxisKind, after: Option<Str>, ids: Vec<Str> },
    /// Undo an insert: the IDs go entirely. Their cells must be empty.
    Purge { sheet: Str, axis: AxisKind, ids: Vec<Str> },
    /// Undo a delete.
    Restore { sheet: Str, axis: AxisKind, ids: Vec<Str> },
    CreateSheet { sheet: Str, name: Str, pack: Str, kind: Kind, after: After, contents: Option<Contents> },
    RemoveSheet { sheet: Str },
    OrderSheet { sheet: Str, after: Option<Str> },
    RenameSheet { sheet: Str, name: Str },
    SetSheetPack { sheet: Str, pack: Str },
    SetLayout { sheet: Str, ty: Str, layout: Option<Arc<Layout>> },
    SetRowFlag { sheet: Str, row: Str, flag: Str, on: bool },
    CreatePack { pack: Str, name: Str, parent: Str, after: After },
    RemovePack { pack: Str },
    OrderPack { pack: Str, after: Option<Str> },
    RenamePack { pack: Str, name: Str },
    SetPackParent { pack: Str, parent: Str },
    CreateExperiment { experiment: Str, name: Str, state: Str, arms: Vec<Arm>, after: After },
    RemoveExperiment { experiment: Str },
    SetExperiment { experiment: Str, name: Option<Str>, state: Option<Str>, arms: Option<Vec<Arm>> },
    AddSchema { parent: Str, def: Json, after: Option<Str> },
    RemoveSchema { id: Str },
    /// Without a value, the property is cleared.
    SetSchema { id: Str, key: Str, value: Option<Json> },
    MoveSchema { id: Str, after: Option<Str> },
    // Renames with intent (§8.2), expanded on the document they apply to: rename.rs.
    RenameId { from: Str, to: Str, ty: Option<Str> },
    RenameType { id: Str, name: Str },
    RenameField { id: Str, name: Str },
    RenameEnumMember { id: Str, from: Str, to: Str },
}

impl Op {
    /// The sheet it's on, if it's on one that's there already.
    pub fn sheet(&self) -> Option<&Str> {
        use Op::*;
        match self {
            SetCell { sheet, .. } | SetFormat { sheet, .. } | Insert { sheet, .. } | Delete { sheet, .. } | Move { sheet, .. } | Purge { sheet, .. } | Restore { sheet, .. } => Some(sheet),
            RemoveSheet { sheet } | OrderSheet { sheet, .. } | RenameSheet { sheet, .. } | SetSheetPack { sheet, .. } | SetLayout { sheet, .. } | SetRowFlag { sheet, .. } => Some(sheet),
            _ => None,
        }
    }

    pub fn from_json(j: &Json) -> Result<Op, String> {
        let kind = j.text("kind").ok_or_else(|| format!("Not an op: {j}"))?.clone();
        let bad = |k: &str| format!("{kind}: {k} isn't what it should be");
        let s = |k: &str| j.text(k).cloned().ok_or_else(|| bad(k));
        let opt = |k: &str| match j.get(k) {
            None | Some(Json::Null) => Ok(None),
            Some(Json::Str(s)) => Ok(Some(s.clone())),
            _ => Err(bad(k)),
        };
        let after = || Ok::<After, String>(if j.get("after").is_some() { Some(opt("after")?) } else { None });
        let axis = || match j.text("axis").map(|a| &**a) {
            Some("row") => Ok(AxisKind::Row),
            Some("col") => Ok(AxisKind::Col),
            _ => Err(bad("axis")),
        };
        let ids = || strings(j.get("ids")).map_err(|_| bad("ids"));
        let on = |k: &str| matches!(j.get(k), Some(Json::Bool(true)));
        Ok(match &*kind {
            "setCell" => Op::SetCell { sheet: s("sheet")?, row: s("row")?, col: s("col")?, content: Content::from_json(j.get("content").ok_or_else(|| bad("content"))?)?, hidden: on("hidden") },
            "setFormat" => {
                let format = match j.get("format") {
                    None | Some(Json::Null) => None,
                    Some(f) => Some(share::format(&f.to_string())?),
                };
                Op::SetFormat { sheet: s("sheet")?, row: s("row")?, col: s("col")?, format, hidden: on("hidden") }
            }
            "insert" => Op::Insert { sheet: s("sheet")?, axis: axis()?, after: opt("after")?, ids: ids()? },
            "delete" => Op::Delete { sheet: s("sheet")?, axis: axis()?, ids: ids()? },
            "move" => Op::Move { sheet: s("sheet")?, axis: axis()?, after: opt("after")?, ids: ids()? },
            "purge" => Op::Purge { sheet: s("sheet")?, axis: axis()?, ids: ids()? },
            "restore" => Op::Restore { sheet: s("sheet")?, axis: axis()?, ids: ids()? },
            "createSheet" => {
                let (sheet, name, pack) = (s("sheet")?, s("name")?, s("pack")?);
                let kind = Kind::parse(&s("sheetKind")?).ok_or_else(|| bad("sheetKind"))?;
                let contents = match j.get("contents") {
                    None | Some(Json::Null) => None,
                    Some(c) => {
                        let mut x = Sheet::new(sheet.clone(), name.clone(), pack.clone(), kind);
                        let fault = match x.fill(c) {
                            Err(Fail::Other(m)) => return Err(m),
                            r => r.err(),
                        };
                        Some(Contents { sheet: Arc::new(x), fault })
                    }
                };
                Op::CreateSheet { sheet, name, pack, kind, after: after()?, contents }
            }
            "removeSheet" => Op::RemoveSheet { sheet: s("sheet")? },
            "orderSheet" => Op::OrderSheet { sheet: s("sheet")?, after: opt("after")? },
            "renameSheet" => Op::RenameSheet { sheet: s("sheet")?, name: s("name")? },
            "setSheetPack" => Op::SetSheetPack { sheet: s("sheet")?, pack: s("pack")? },
            "setLayout" => {
                let layout = match j.get("layout") {
                    None | Some(Json::Null) => None,
                    Some(l) => Some(Arc::new(layout_from(l)?)),
                };
                Op::SetLayout { sheet: s("sheet")?, ty: s("type")?, layout }
            }
            "setRowFlag" => Op::SetRowFlag { sheet: s("sheet")?, row: s("row")?, flag: s("flag")?, on: on("on") },
            "createPack" => Op::CreatePack { pack: s("pack")?, name: s("name")?, parent: s("parent")?, after: after()? },
            "removePack" => Op::RemovePack { pack: s("pack")? },
            "orderPack" => Op::OrderPack { pack: s("pack")?, after: opt("after")? },
            "renamePack" => Op::RenamePack { pack: s("pack")?, name: s("name")? },
            "setPackParent" => Op::SetPackParent { pack: s("pack")?, parent: s("parent")? },
            "createExperiment" => Op::CreateExperiment { experiment: s("experiment")?, name: s("name")?, state: s("state")?, arms: arms_from(j.get("arms").unwrap_or(&Json::Null))?, after: after()? },
            "removeExperiment" => Op::RemoveExperiment { experiment: s("experiment")? },
            "setExperiment" => Op::SetExperiment { experiment: s("experiment")?, name: opt("name")?, state: opt("state")?, arms: j.get("arms").map(arms_from).transpose()? },
            "addSchema" => Op::AddSchema { parent: s("parent")?, def: j.get("def").filter(|d| d.obj().is_some()).cloned().ok_or_else(|| bad("def"))?, after: opt("after")? },
            "removeSchema" => Op::RemoveSchema { id: s("id")? },
            "setSchema" => Op::SetSchema { id: s("id")?, key: s("key")?, value: j.get("value").cloned() },
            "moveSchema" => Op::MoveSchema { id: s("id")?, after: opt("after")? },
            "renameId" => Op::RenameId { from: s("from")?, to: s("to")?, ty: opt("type")? },
            "renameType" => Op::RenameType { id: s("id")?, name: s("name")? },
            "renameField" => Op::RenameField { id: s("id")?, name: s("name")? },
            "renameEnumMember" => Op::RenameEnumMember { id: s("enum")?, from: s("from")?, to: s("to")? },
            k => return Err(format!("Unknown op: {k}")),
        })
    }

    pub fn to_json(&self) -> Json {
        use Op::*;
        struct W(Map);
        impl W {
            fn new(kind: &str) -> W {
                let mut m = Map::new();
                m.set("kind", kind.into());
                W(m)
            }
            fn p(mut self, k: &str, v: impl Into<Json>) -> W {
                self.0.set(k, v.into());
                self
            }
            /// Left out if it's None.
            fn o(self, k: &str, v: Option<impl Into<Json>>) -> W {
                match v {
                    Some(v) => self.p(k, v),
                    None => self,
                }
            }
        }
        let w = W::new;
        let on_axis = |k: &str, sheet: &Str, axis: &AxisKind| w(k).p("sheet", sheet).p("axis", axis.name());
        let after = |a: &After| a.as_ref().map(|a| Json::from(a.as_ref()));
        let hid = |h: &bool| h.then_some(true);
        let m = match self {
            SetCell { sheet, row, col, content, hidden } => w("setCell").p("sheet", sheet).p("row", row).p("col", col).p("content", content.as_ref().map(Content::to_json)).o("hidden", hid(hidden)),
            SetFormat { sheet, row, col, format, hidden } => {
                let f = format.as_ref().map(|f| Json::parse(f).expect("a format's JSON"));
                w("setFormat").p("sheet", sheet).p("row", row).p("col", col).p("format", f).o("hidden", hid(hidden))
            }
            Insert { sheet, axis, after, ids } => on_axis("insert", sheet, axis).p("after", after.as_ref()).p("ids", &ids[..]),
            Delete { sheet, axis, ids } => on_axis("delete", sheet, axis).p("ids", &ids[..]),
            Move { sheet, axis, after, ids } => on_axis("move", sheet, axis).p("after", after.as_ref()).p("ids", &ids[..]),
            Purge { sheet, axis, ids } => on_axis("purge", sheet, axis).p("ids", &ids[..]),
            Restore { sheet, axis, ids } => on_axis("restore", sheet, axis).p("ids", &ids[..]),
            CreateSheet { sheet, name, pack, kind, after: a, contents } => {
                w("createSheet").p("sheet", sheet).p("name", name).p("pack", pack).p("sheetKind", kind.name()).o("after", after(a)).o("contents", contents.as_ref().map(|c| c.sheet.contents_json()))
            }
            RemoveSheet { sheet } => w("removeSheet").p("sheet", sheet),
            OrderSheet { sheet, after } => w("orderSheet").p("sheet", sheet).p("after", after.as_ref()),
            RenameSheet { sheet, name } => w("renameSheet").p("sheet", sheet).p("name", name),
            SetSheetPack { sheet, pack } => w("setSheetPack").p("sheet", sheet).p("pack", pack),
            SetLayout { sheet, ty, layout } => w("setLayout").p("sheet", sheet).p("type", ty).p("layout", layout.as_ref().map(|l| layout_json(l))),
            SetRowFlag { sheet, row, flag, on } => w("setRowFlag").p("sheet", sheet).p("row", row).p("flag", flag).p("on", *on),
            CreatePack { pack, name, parent, after: a } => w("createPack").p("pack", pack).p("name", name).p("parent", parent).o("after", after(a)),
            RemovePack { pack } => w("removePack").p("pack", pack),
            OrderPack { pack, after } => w("orderPack").p("pack", pack).p("after", after.as_ref()),
            RenamePack { pack, name } => w("renamePack").p("pack", pack).p("name", name),
            SetPackParent { pack, parent } => w("setPackParent").p("pack", pack).p("parent", parent),
            CreateExperiment { experiment, name, state, arms, after: a } => w("createExperiment").p("experiment", experiment).p("name", name).p("state", state).p("arms", arms_json(arms)).o("after", after(a)),
            RemoveExperiment { experiment } => w("removeExperiment").p("experiment", experiment),
            SetExperiment { experiment, name, state, arms } => w("setExperiment").p("experiment", experiment).o("name", name.as_ref()).o("state", state.as_ref()).o("arms", arms.as_ref().map(|a| arms_json(a))),
            AddSchema { parent, def, after } => w("addSchema").p("parent", parent).p("def", def.clone()).p("after", after.as_ref()),
            RemoveSchema { id } => w("removeSchema").p("id", id),
            SetSchema { id, key, value } => w("setSchema").p("id", id).p("key", key).o("value", value.clone()),
            MoveSchema { id, after } => w("moveSchema").p("id", id).p("after", after.as_ref()),
            RenameId { from, to, ty } => w("renameId").p("from", from).p("to", to).o("type", ty.as_ref()),
            RenameType { id, name } => w("renameType").p("id", id).p("name", name),
            RenameField { id, name } => w("renameField").p("id", id).p("name", name),
            RenameEnumMember { id, from, to } => w("renameEnumMember").p("enum", id).p("from", from).p("to", to),
        };
        m.0.into()
    }

    /// A list of ops from its JSON.
    pub fn list(j: &Json) -> Result<Vec<Op>, String> {
        j.arr().ok_or("Expected a list of ops")?.iter().map(Op::from_json).collect()
    }
    pub fn list_json(ops: &[Op]) -> Json {
        ops.iter().map(Op::to_json).collect::<Vec<_>>().into()
    }
}
