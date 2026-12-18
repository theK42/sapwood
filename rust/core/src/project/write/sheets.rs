//! Packs and sheets: made, named, moved, put in order and deleted.

use super::super::version::{Answer, refuse};
use super::{Change, Planned, Writer, bad};
use crate::apply::{pack_before, sheet_before};
use crate::doc::{Content, Kind};
use crate::formula::book::{SheetN, can_reach, pack_name};
use crate::grid::Slot;
use crate::json::{Json, Str};
use crate::op::Op;
use crate::text::js_trim;
use std::collections::HashSet;

fn pack_named(to: &str) -> Answer<Str> {
    let n = js_trim(to);
    if n.is_empty() || n.contains('/') { bad("A pack's name is non-empty text without a /") } else { Ok(n.into()) }
}
fn sheet_named(to: &str) -> Answer<Str> {
    let n = js_trim(to);
    if n.is_empty() || n.contains(['!', '/']) { bad("A sheet's name is non-empty text without ! or /") } else { Ok(n.into()) }
}

/// Whether a stored formula reads a cell or range on one of these sheets.
fn reads(e: &Json, sheets: &HashSet<Str>) -> bool {
    let at = |k: &str| e.get(k).is_some_and(|x| reads(x, sheets));
    match e.text("k").map_or("", |k| k) {
        "ref" | "range" => e.text("sheet").is_some_and(|s| sheets.contains(s)),
        "call" => e.get("args").and_then(Json::arr).is_some_and(|a| a.iter().any(|x| reads(x, sheets))),
        "bin" => at("l") || at("r"),
        "neg" | "pct" | "field" => at("e"),
        _ => false,
    }
}

impl Writer {
    /// A sheet by name, data or scratch: in the pack given, or the only one of that name.
    pub(super) fn any_sheet(&self, name: &str, pack: Option<&Str>) -> Answer<SheetN> {
        let p = pack.map(|p| self.pack(p)).transpose()?;
        let found: Vec<SheetN> = self.sheets().filter(|(_, s)| *s.name == *name && p.as_ref().is_none_or(|p| s.pack == *p)).map(|x| x.0).collect();
        match found[..] {
            [n] => Ok(n),
            [] => refuse("not-found", format!("No sheet called {name}{}", pack.filter(|p| !p.is_empty()).map_or(String::new(), |p| format!(" in pack {p}")))),
            _ => refuse("ambiguous", format!("Several packs have a sheet called {name}: say which pack")),
        }
    }
    fn plan(&mut self, f: impl FnOnce(&mut Writer) -> Answer<Vec<Op>>) -> Answer<Change> {
        self.write(false, false, |w| Ok(Planned::from(f(w)?)))
    }
    fn taken(&self, pack: &str, name: &str) -> String {
        format!("Pack {} has a sheet called {name} already", pack_name(self.doc(), pack))
    }

    /// A new data sheet, made now, for what the change being written puts on it.
    pub(super) fn new_sheet(&mut self, name: &str, pack: &Str) -> Answer<SheetN> {
        if self.p.eng.book.find_sheet(self.doc(), pack, name).is_some() {
            return refuse("no-sheet", format!("No data sheet has a {name} yet, and a sheet called {name} already exists: say which sheet"));
        }
        let sheet = self.fresh_sheet();
        self.stage(Op::CreateSheet { sheet: sheet.clone(), name: name.into(), pack: pack.clone(), kind: Kind::Data, after: None, contents: None })?;
        Ok(self.p.eng.book.find(&sheet).expect("just made"))
    }
    pub(super) fn fresh_sheet(&mut self) -> Str {
        let s = &mut self.p.eng.sheets;
        s.book.fresh_sheet(&s.doc)
    }
    /// A pack's ID: its name, if no other has that, else one that's free.
    pub(super) fn fresh_pack(&self, name: &str) -> Str {
        let taken = |id: &str| self.doc().packs.contains_key(id);
        if !taken(name) {
            return name.into();
        }
        (1..).map(|i| format!("p{}{i}", self.p.eng.book.salt)).find(|id| !taken(id)).expect("one that's free").into()
    }

    pub fn create_sheet(&mut self, name: &str, pack: Option<&Str>, kind: Option<&str>) -> Answer<Change> {
        self.plan(|w| {
            let name = sheet_named(name)?;
            let kind = match kind {
                None | Some("data") => Kind::Data,
                Some("scratch") => Kind::Scratch,
                _ => return bad("A sheet's kind is data or scratch"),
            };
            let pack = pack.map_or_else(|| Ok(w.root()), |p| w.pack(p))?;
            if w.p.eng.book.find_sheet(w.doc(), &pack, &name).is_some() {
                return refuse("exists", w.taken(&pack, &name));
            }
            Ok(vec![Op::CreateSheet { sheet: w.fresh_sheet(), name, pack, kind, after: None, contents: None }])
        })
    }

    /// Make a pack (§7.1) under root, or under the pack `parent` names. Pack names are unique.
    pub fn create_pack(&mut self, name: &str, parent: Option<&str>) -> Answer<Change> {
        self.plan(|w| {
            let name = pack_named(name)?;
            w.no_pack(&name, None)?;
            let parent = parent.map_or_else(|| Ok(w.root()), |p| w.pack(p))?;
            Ok(vec![Op::CreatePack { pack: w.fresh_pack(&name), name, parent, after: None }])
        })
    }
    /// The pack a pack is in; None for the root, and for an experiment's arm.
    fn parent(&self, pack: &str) -> Option<Str> {
        self.doc().packs.get(pack)?.parent.clone()
    }
    /// Refuse a name another pack has.
    fn no_pack(&self, name: &str, but: Option<&Str>) -> Answer<()> {
        if self.doc().packs.values().any(|p| *p.name == *name && Some(&p.id) != but) {
            return refuse("exists", format!("There's a pack called {name} already"));
        }
        Ok(())
    }

    /// Rename a pack. Formulas name packs by stable ID, so they keep working, shown with the new name.
    pub fn rename_pack(&mut self, name: &str, to: &str) -> Answer<Change> {
        self.plan(|w| {
            let (pack, to) = (w.pack(name)?, pack_named(to)?);
            if *to == *name {
                return Ok(Vec::new());
            }
            w.no_pack(&to, Some(&pack))?;
            Ok(vec![Op::RenamePack { pack, name: to }])
        })
    }

    /// Move a pack, with its sheets and sub-packs, under another pack (§7.1). What its entities and
    /// formulas may refer to changes with it (§7.2): those that no longer reach show as issues.
    pub fn move_pack(&mut self, name: &str, parent_name: &str) -> Answer<Change> {
        self.plan(|w| {
            let pack = w.pack(name)?;
            if pack == w.root() {
                return bad("The root pack stays where it is");
            }
            let parent = w.pack(parent_name)?;
            if w.parent(&pack).as_ref() == Some(&parent) {
                return Ok(Vec::new());
            }
            if can_reach(w.doc(), &parent, &pack) {
                return bad(format!("{parent_name} is {}{name}: a pack can't go inside itself", if parent == pack { "" } else { "inside " }));
            }
            Ok(vec![Op::SetPackParent { pack, parent }])
        })
    }

    /// Rename a sheet. Formulas refer to it by stable ID, so they keep working, shown with the new name.
    pub fn rename_sheet(&mut self, name: &str, to: &str, pack: Option<&Str>) -> Answer<Change> {
        self.plan(|w| {
            let n = w.any_sheet(name, pack)?;
            let name = sheet_named(to)?;
            let s = w.s(n);
            if name == s.name {
                return Ok(Vec::new());
            }
            if w.p.eng.book.find_sheet(w.doc(), &s.pack, &name).is_some_and(|o| o != n) {
                return refuse("exists", w.taken(&s.pack, &name));
            }
            Ok(vec![Op::RenameSheet { sheet: s.id.clone(), name }])
        })
    }

    /// Move a sheet to another pack. Its entities are then that pack's (§7.2): refs to them, and
    /// formulas reading the sheet, that no longer reach show as issues.
    pub fn move_sheet(&mut self, name: &str, to: &str, pack: Option<&Str>) -> Answer<Change> {
        self.plan(|w| {
            let n = w.any_sheet(name, pack)?;
            let s = w.s(n);
            let pack = w.pack(to)?;
            if s.pack == pack {
                return Ok(Vec::new());
            }
            if w.p.eng.book.find_sheet(w.doc(), &pack, &s.name).is_some() {
                return refuse("exists", format!("Pack {to} has a sheet called {} already: rename one first", s.name));
            }
            Ok(vec![Op::SetSheetPack { sheet: s.id.clone(), pack }])
        })
    }

    /// Delete a sheet and everything on it, as one change. Refused while formulas on other sheets
    /// read it: those would have nothing to read, so change them first. Refs to its entities from
    /// elsewhere show as issues.
    pub fn delete_sheet(&mut self, name: &str, pack: Option<&Str>) -> Answer<Change> {
        self.plan(|w| {
            let n = w.any_sheet(name, pack)?;
            let sheet = w.sheet_id(n);
            w.refuse_readers(&HashSet::from([sheet.clone()]), &format!("{name} is read by formulas elsewhere"))?;
            Ok(vec![Op::RemoveSheet { sheet }])
        })
    }

    /// Delete a pack with its sheets and its packs, as one change. Not the root. Refused while
    /// formulas outside it read its sheets.
    pub fn delete_pack(&mut self, name: &str) -> Answer<Change> {
        self.plan(|w| {
            let pack = w.pack(name)?;
            if pack == w.root() {
                return bad("The root pack can't be deleted");
            }
            // The pack and those inside it, deepest last, so they're removed deepest first.
            let mut packs = vec![pack];
            let mut i = 0;
            while i < packs.len() {
                let inside: Vec<Str> = w.doc().packs.values().filter(|p| p.parent.as_ref() == Some(&packs[i])).map(|p| p.id.clone()).collect();
                packs.extend(inside);
                i += 1;
            }
            let sheets: Vec<Str> = w.doc().sheets.values().filter(|s| packs.contains(&s.pack)).map(|s| s.id.clone()).collect();
            w.refuse_readers(&sheets.iter().cloned().collect(), &format!("Sheets in {name} are read by formulas outside it"))?;
            let sheets = sheets.into_iter().map(|sheet| Op::RemoveSheet { sheet });
            Ok(sheets.chain(packs.into_iter().rev().map(|pack| Op::RemovePack { pack })).collect())
        })
    }

    /// A refusal naming the formulas on other sheets that read these, if there are any.
    fn refuse_readers(&self, sheets: &HashSet<Str>, what: &str) -> Answer<()> {
        let readers = self.formulas_reading(sheets);
        if readers.is_empty() {
            return Ok(());
        }
        let shown: Vec<String> = readers.iter().take(5).map(|a| format!("{}!{}", a.text("sheet").expect("a sheet"), a.text("cell").expect("a cell"))).collect();
        let more = if readers.len() > 5 { format!(" and {} more", readers.len() - 5) } else { String::new() };
        refuse("in-use", format!("{what}: {}{more}. Change those formulas first.", shown.join(", ")))
    }
    /// Cells outside these sheets whose formulas read a cell or range on one of them, as `{sheet, cell}`.
    pub fn formulas_reading(&self, sheets: &HashSet<Str>) -> Vec<Json> {
        let mut out = Vec::new();
        for (n, s) in self.sheets().filter(|x| !sheets.contains(&x.1.id)) {
            let mut last: (*const u8, bool) = (std::ptr::null(), false);
            for (row, col, c) in s.cells.iter() {
                let Slot::Formula(f, _) = c else { continue };
                if last.0 != f.as_ptr() {
                    // Filled down, it's the same formula: what sheets it reads is in its text.
                    let read = s.content(row, col).is_some_and(|c| matches!(c, Content::Formula(f) if Json::parse(&f).is_ok_and(|f| reads(&f, sheets))));
                    last = (f.as_ptr(), read);
                }
                if last.1 && s.rows.live(row) && s.cols.live(col) {
                    out.push(self.address((n, row), col));
                }
            }
        }
        out
    }

    /// Put a sheet right after another of its pack (by name), or first.
    pub fn order_sheet(&mut self, name: &str, after: Option<&str>, pack: Option<&Str>) -> Answer<Change> {
        self.plan(|w| {
            let n = w.any_sheet(name, pack)?;
            let s = w.s(n);
            let after = match after {
                None => None,
                Some(a) => match w.p.eng.book.find_sheet(w.doc(), &s.pack, a) {
                    None => return refuse("not-found", format!("Pack {} has no sheet called {a}", pack_name(w.doc(), &s.pack))),
                    Some(a) if a == n => return Ok(Vec::new()),
                    Some(a) => Some(w.sheet_id(a)),
                },
            };
            if sheet_before(w.doc(), &s.id) == after {
                return Ok(Vec::new());
            }
            Ok(vec![Op::OrderSheet { sheet: s.id.clone(), after }])
        })
    }

    /// Put a pack right after another with the same parent (by name), or first.
    pub fn order_pack(&mut self, name: &str, after: Option<&str>) -> Answer<Change> {
        self.plan(|w| {
            let pack = w.pack(name)?;
            let parent = w.parent(&pack);
            if parent.is_none() {
                return bad("The root pack has no place to change");
            }
            let mut to = None;
            if let Some(a) = after {
                let id = w.pack(a)?;
                if id == pack {
                    return Ok(Vec::new());
                }
                if w.parent(&id) != parent {
                    return bad(format!("{a} isn't in the same pack as {name}"));
                }
                to = Some(id);
            }
            if pack_before(w.doc(), &pack) == to {
                return Ok(Vec::new());
            }
            Ok(vec![Op::OrderPack { pack, after: to }])
        })
    }
}
