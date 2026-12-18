//! How fields sit in a sheet's columns, as changes need them: layouts pinned before columns shift,
//! columns added for translations and overrides, those a field's `varies` declares (§15.2), and a
//! field split, spread or made whole.

use super::super::condition::Condition;
use super::super::read::translates;
use super::super::variants::{bare, value_json};
use super::super::version::{Answer, refuse};
use super::{Change, Planned, Who, Writer, Written, bad, last_line};
use crate::apply;
use crate::doc::{AxisKind, Doc, Kind, Layout, LayoutColumn, Sheet};
use crate::formula::book::SheetN;
use crate::formula::value::Scalar;
use crate::grid::Slot;
use crate::json::{Json, Str};
use crate::op::Op;
use crate::resolve::{Field, FieldType, Resolved, RowClass, Type, classify, sheet_layout};
use crate::text::{js_space, js_trim};
use indexmap::{IndexMap, IndexSet};
use std::collections::HashSet;
use std::sync::Arc;

/// Why a field can't have a column for a locale, or None if it can.
pub fn translation_problem(schema: &Resolved, def: &Field, locale: &str) -> Option<String> {
    let Some(loc) = &schema.locale else { return Some("The schema declares no locales".into()) };
    if !def.ty.translatable() {
        let kind = def.ty.kind();
        return Some(format!("Only text and lists of text are translated: {} is {} {kind}", def.name, if kind.starts_with(['a', 'e', 'i', 'o', 'u']) { "an" } else { "a" }));
    }
    if *locale == *loc.base {
        return Some(format!("{locale} is the base locale: its text is in {}'s own column", def.name));
    }
    (!translates(schema, def, locale)).then(|| format!("\"{locale}\" isn't one of the schema's locales ({})", loc.values.iter().map(|v| &**v).collect::<Vec<_>>().join(", ")))
}

/// Whether `field@x` is a translation rather than an override: x is a locale, or looks like one (a
/// bare word that's no dimension's value) and the field is text that can be translated.
pub fn is_locale(schema: &Resolved, def: &Field, x: &str) -> bool {
    if schema.locale.as_ref().is_some_and(|l| l.values.iter().any(|v| **v == *x)) {
        return true;
    }
    if schema.dimension_of.contains_key(js_trim(x)) || x.contains(|c| js_space(c) || matches!(c, '<' | '>' | '=' | '≥')) {
        return false;
    }
    let word = x.starts_with(|c: char| c.is_ascii_alphanumeric()) && x.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    def.ty.translatable() && schema.locale.is_some() && schema.dimensions.is_empty() && word
}

/// An override's condition for a field, as it's written (`ios clientVersion>=1.4`), or why it's no condition.
pub fn read_override(schema: &Resolved, def: &Field, text: &str) -> Result<(String, Condition), String> {
    let c = Condition::parse(schema, text)?;
    if c.everywhere() {
        let of = |v: Option<&Str>| v.map_or("undefined", |v| v).to_string();
        let like = schema.dimensions.first().map_or("ios".into(), |d| if d.ordered { format!("{}>={}", d.name, of(d.values.last())) } else { of(d.values.first()) });
        return Err(format!("name where it holds, as in {}@{like}", def.name));
    }
    Ok((c.text(schema), c))
}

/// What a field's column besides its own is for: a translation, or an override.
#[derive(Clone, PartialEq, Debug)]
pub enum Overlay {
    Locale(Str),
    Condition(Str),
}
impl Overlay {
    fn column(&self, col: Str, field: Str) -> LayoutColumn {
        let (locale, condition) = match self.clone() {
            Overlay::Locale(l) => (Some(l), None),
            Overlay::Condition(c) => (None, Some(c)),
        };
        LayoutColumn { col, field, path: Vec::new(), index: None, locale, condition }
    }
    fn is(&self, field: &str, c: &LayoutColumn) -> bool {
        let same = match self {
            Overlay::Locale(l) => c.locale.as_ref() == Some(l),
            Overlay::Condition(x) => c.condition.as_ref() == Some(x),
        };
        same && *c.field == *field
    }
    fn text(&self) -> &Str {
        let (Overlay::Locale(t) | Overlay::Condition(t)) = self;
        t
    }
}

/// The columns a type's declarations (`varies`) call for on each of its sheets, field by field.
pub fn declared_columns(schema: &Resolved, t: &Type) -> Vec<(Str, Overlay)> {
    let mut out = Vec::new();
    for f in &t.fields {
        for d in &f.varies {
            if **d == *"locale" {
                if let Some(l) = schema.locale.as_ref().filter(|_| f.ty.translatable()) {
                    out.extend(l.others.iter().map(|l| (f.id.clone(), Overlay::Locale(l.clone()))));
                }
            } else if let Some(dim) = schema.dimensions.iter().find(|x| x.name == *d && !x.ordered) {
                let of = |v: &Str| Condition { is: vec![(d.clone(), v.clone())], ranges: Vec::new() }.text(schema);
                out.extend(dim.values.iter().map(|v| (f.id.clone(), Overlay::Condition(of(v).into()))));
            }
        }
    }
    out
}

/// A custom layout's translation and override columns as they are, valid now or not: kept when the
/// rest of it is written again, so a locale taken out of the schema and put back finds its columns.
pub fn kept_overlays(s: &Sheet, ty: &str) -> Layout {
    s.layouts.get(ty).into_iter().flat_map(|l| l.iter()).filter(|c| c.is_overlay() && !s.cols.dead_id(&c.col)).cloned().collect()
}
pub fn translation_columns(schema: &Resolved, s: &Sheet, ty: &str) -> Layout {
    let Some(t) = schema.types.get(ty) else { return Vec::new() };
    let mut l = kept_overlays(s, ty);
    l.retain(|c| c.locale.as_ref().is_some_and(|l| t.field(&c.field).is_some_and(|f| translates(schema, f, l))));
    l
}
pub fn override_columns(schema: &Resolved, s: &Sheet, ty: &str) -> Layout {
    let Some(t) = schema.types.get(ty) else { return Vec::new() };
    let read = |c: &LayoutColumn| read_override(schema, t.field(&c.field)?, c.condition.as_ref()?).ok();
    kept_overlays(s, ty).into_iter().filter_map(|c| Some(Overlay::Condition(read(&c)?.0.into()).column(c.col, c.field))).collect()
}
fn whole(col: Str, field: Str) -> LayoutColumn {
    LayoutColumn { col, field, path: Vec::new(), index: None, locale: None, condition: None }
}

/// How a field sits in a sheet's columns (§6.3, §6.4, §5.6).
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Columns {
    Whole,
    Split,
    Spread(f64),
    None,
}
impl Columns {
    pub fn from_json(j: &Json) -> Columns {
        match j.text("kind").map_or("", |k| k) {
            "whole" => Columns::Whole,
            "split" => Columns::Split,
            "spread" => Columns::Spread(if let Some(Json::Num(n)) = j.get("columns") { *n } else { f64::NAN }),
            _ => Columns::None,
        }
    }
    fn of(layout: &Layout, field: &str) -> Columns {
        let mine: Vec<&LayoutColumn> = layout.iter().filter(|c| *c.field == *field).collect();
        if mine.is_empty() {
            Columns::None
        } else if mine.iter().any(|c| c.index.is_some()) {
            Columns::Spread(mine.len() as f64)
        } else if mine.iter().any(|c| !c.path.is_empty()) {
            Columns::Split
        } else {
            Columns::Whole
        }
    }
}

/// The columns to add for types, each field's with what it's for.
type Fresh = IndexMap<Str, Vec<(Str, Overlay)>>;

/// A copy of the document, brought up to date as each op planned is written.
struct Draft {
    doc: Doc,
    out: Vec<Op>,
}
impl Draft {
    fn run(&mut self, op: Op) -> Answer<()> {
        apply::apply(&mut self.doc, &op)?;
        self.out.push(op);
        Ok(())
    }
}

impl Writer {
    /// The layout in force for a type on a sheet, translations and overrides aside.
    pub(super) fn layout(&self, n: SheetN, ty: &str) -> Layout {
        sheet_layout(self.doc().schema.resolved(), self.s(n), ty)
    }
    /// A type's translation columns in force on a sheet (§15.5).
    pub(super) fn translation_columns(&self, n: SheetN, ty: &str) -> Layout {
        translation_columns(self.doc().schema.resolved(), self.s(n), ty)
    }
    /// A type's override columns in force on a sheet (§15.2), each condition as it's written.
    pub(super) fn override_columns(&self, n: SheetN, ty: &str) -> Layout {
        override_columns(self.doc().schema.resolved(), self.s(n), ty)
    }

    /// The different texts in a sheet's column A, as they read now, in the order they're come to.
    pub(super) fn column_a(&self, n: SheetN) -> IndexSet<Str> {
        let mut out: IndexSet<Str> = IndexSet::new();
        let Some(&a) = self.cols(n).first() else { return out };
        let s = self.s(n);
        for &row in self.rows(n) {
            match s.cells.get(row, a) {
                Some(Slot::Text(t)) if out.contains(t) => {}
                Some(Slot::Text(t)) => drop(out.insert(t.into())),
                _ => drop(out.insert(self.cell((n, row), a).0.to_text().unwrap_or_default())),
            }
        }
        out
    }
    /// The entity types with rows on a sheet, commented out or not, as column A reads now.
    pub(super) fn types_on(&self, n: SheetN) -> IndexSet<Str> {
        if self.s(n).kind == Kind::Scratch {
            return IndexSet::new();
        }
        let schema = self.doc().schema.resolved();
        self.column_a(n).iter().filter_map(|t| if let RowClass::Entity(t) = classify(schema, t) { Some(t) } else { None }).collect()
    }
    /// Pin a type's fields to the columns they're in on a sheet, if its layout there is the default.
    pub(super) fn pin(&mut self, n: SheetN, ty: Str) -> Answer<()> {
        if self.s(n).layouts.contains_key(&ty) {
            return Ok(());
        }
        let layout = Some(Arc::new(self.layout(n, &ty)));
        self.stage(Op::SetLayout { sheet: self.sheet_id(n), ty, layout })
    }

    /// The column holding a field's translation into a locale, or its override for a condition, on a
    /// sheet; with none, one made just after the field's columns (or the sheet's last) if `add`.
    /// Making one pins the layouts of the sheet's types that have none, so it shifts no other's fields.
    pub(super) fn overlay_column(&mut self, n: SheetN, ty: &str, def: &Field, key: &Overlay, add: bool) -> Answer<Option<Str>> {
        let have = if let Overlay::Locale(_) = key { self.translation_columns(n, ty) } else { self.override_columns(n, ty) };
        if let Some(c) = have.into_iter().find(|c| key.is(&def.id, c)) {
            return Ok(Some(c.col));
        }
        if !add {
            return Ok(None);
        }
        let sheet = self.sheet_id(n);
        let schema = self.schema();
        let schema = schema.resolved();
        // A default layout reaches as far as its type's fields: columns the sheet hasn't yet are made first, so pinning keeps them.
        let mut types = self.types_on(n);
        types.insert(ty.into());
        types.retain(|t| !self.s(n).layouts.contains_key(t));
        let reach = types.iter().filter_map(|t| schema.types.get(t)).map(|t| t.fields.len() + 2).max().unwrap_or(0);
        self.grow_cols(n, reach)?;
        for t in types {
            self.pin(n, t)?;
        }
        let col = self.fresh(n, AxisKind::Col, 1).remove(0);
        // Just after the field's own columns and its other translations and overrides, if it has any here.
        let mut layout = self.layout(n, ty);
        let s = self.s(n);
        let kept = kept_overlays(s, ty);
        let mine: HashSet<&Str> = layout.iter().chain(&kept).filter(|c| c.field == def.id).map(|c| &c.col).collect();
        let after = self.cols(n).iter().rev().map(|&c| Str::from(s.cols.id(c))).find(|c| mine.contains(c)).or_else(|| last_line(s, AxisKind::Col));
        self.stage(Op::Insert { sheet: sheet.clone(), axis: AxisKind::Col, after, ids: vec![col.clone()] })?;
        layout.extend(kept.into_iter().filter(|c| !key.is(&def.id, c)));
        layout.push(key.column(col.clone(), def.id.clone()));
        self.stage(Op::SetLayout { sheet, ty: ty.into(), layout: Some(Arc::new(layout)) })?;
        Ok(Some(col))
    }

    // -------------------------------------------------------- declared columns (§15.2)

    /// The declared columns for types whose first rows on a sheet a change just wrote. A type with
    /// other rows there was there before, and keeps its columns as they are.
    pub(super) fn arrived_columns(&mut self, written: &Written) -> Answer<Vec<Op>> {
        let schema = self.schema();
        let schema = schema.resolved();
        let declaring = |t: &str| schema.types.get(t).filter(|t| !t.singleton).map_or(Vec::new(), |t| declared_columns(schema, t));
        if !schema.types.values().any(|t| t.fields.iter().any(|f| !f.varies.is_empty())) {
            return Ok(Vec::new());
        }
        let mut d = Draft { doc: self.doc().clone(), out: Vec::new() };
        for (&n, rows) in written {
            if !self.p.eng.book.has(n) || self.s(n).kind == Kind::Scratch || self.cols(n).is_empty() {
                continue;
            }
            let type_at = |row: u32| {
                let t = self.cell((n, row), self.cols(n)[0]).0.to_text().unwrap_or_default();
                if let RowClass::Entity(t) = classify(schema, &t) { Some(t) } else { None }
            };
            let live = self.rows(n);
            let on: Vec<u32> = match rows {
                None => live.to_vec(),
                Some(l) => l.iter().copied().filter(|&r| self.s(n).rows.live(r)).collect(),
            };
            let mut arrived: IndexSet<Str> = on.into_iter().filter_map(type_at).filter(|t| !declaring(t).is_empty()).collect();
            if let Some(rows) = rows {
                for &row in live.iter().filter(|r| !rows.contains(*r)) {
                    if arrived.is_empty() {
                        break;
                    }
                    if let Some(t) = type_at(row) {
                        arrived.shift_remove(&t);
                    }
                }
            }
            if arrived.is_empty() {
                continue;
            }
            let fresh: Fresh = arrived.into_iter().map(|t| (t.clone(), declaring(&t))).collect();
            let types = self.types_on(n);
            self.declared_on_sheet(schema, &mut d, n, &types, &fresh)?;
        }
        Ok(d.out)
    }

    /// Add a sheet's declared columns that `fresh` lists for its types: every type on the sheet is
    /// pinned to its columns first, since inserting shifts default layouts.
    fn declared_on_sheet(&mut self, next: &Resolved, d: &mut Draft, n: SheetN, types: &IndexSet<Str>, fresh: &Fresh) -> Answer<()> {
        let sheet = self.sheet_id(n);
        let at = |d: &Draft| d.doc.sheets[&sheet].clone();
        // Types with a declared column to add here: for a field with a column (a default layout has one for each).
        let s = at(d);
        let lacks = |t: &Str| {
            let (custom, kept) = (s.layouts.get(t), kept_overlays(&s, t));
            let lacking = |(f, o): &(Str, Overlay)| !kept.iter().any(|c| o.is(f, c)) && custom.is_none_or(|l| l.iter().any(|c| c.field == *f && !c.is_overlay()));
            fresh.get(t).is_some_and(|l| l.iter().any(lacking))
        };
        let wanted: Vec<&Str> = types.iter().filter(|t| lacks(t)).collect();
        if wanted.is_empty() {
            return Ok(());
        }
        // Every type on the sheet keeps its columns, those past the sheet's end (fields it has no column for yet) made first.
        let free: Vec<&Str> = types.iter().filter(|t| !s.layouts.contains_key(*t) && next.types.contains_key(*t)).collect();
        let reach = free.iter().map(|t| next.types[*t].fields.len() + 2).max().unwrap_or(0);
        if reach > s.cols.live_len() {
            let ids = self.fresh(n, AxisKind::Col, reach - s.cols.live_len());
            d.run(Op::Insert { sheet: sheet.clone(), axis: AxisKind::Col, after: last_line(&s, AxisKind::Col), ids })?;
        }
        drop(s);
        for ty in free {
            let layout = Some(Arc::new(sheet_layout(next, &at(d), ty)));
            d.run(Op::SetLayout { sheet: sheet.clone(), ty: ty.clone(), layout })?;
        }
        for ty in wanted {
            let s = at(d);
            let (base, kept) = (sheet_layout(next, &s, ty), kept_overlays(&s, ty));
            drop(s);
            let mut by: IndexMap<&Str, Vec<&Overlay>> = IndexMap::new();
            for (f, o) in &fresh[ty] {
                if base.iter().any(|c| c.field == *f) && !kept.iter().any(|c| o.is(f, c)) {
                    by.entry(f).or_default().push(o);
                }
            }
            let mut added = Layout::new();
            for (field, list) in by {
                let s = at(d);
                let live: IndexSet<&str> = s.cols.iter_live().map(|c| s.cols.id(c)).collect();
                let second: Str = live.get_index(1).map_or("", |x| x).into();
                let mine = base.iter().chain(&kept).filter(|c| c.field == *field).map(|c| &c.col);
                let anchor = mine.filter_map(|c| Some((live.get_index_of(&**c)?, c))).filter(|x| x.0 > 1).max_by_key(|x| x.0).map_or(second, |x| x.1.clone());
                let ids = self.fresh(n, AxisKind::Col, list.len());
                added.extend(list.iter().zip(&ids).map(|(o, id)| o.column(id.clone(), field.clone())));
                d.run(Op::Insert { sheet: sheet.clone(), axis: AxisKind::Col, after: Some(anchor), ids })?;
            }
            if !added.is_empty() {
                let layout = Some(Arc::new([base, kept, added].concat()));
                d.run(Op::SetLayout { sheet: sheet.clone(), ty: ty.clone(), layout })?;
            }
        }
        Ok(())
    }

    /// Schema ops, with what keeps fields in their columns put before them (§5.9), and the columns
    /// they newly declare after.
    pub(super) fn with_pins(&mut self, ops: Vec<Op>) -> Answer<Vec<Op>> {
        let mut after = self.doc().clone();
        apply::apply_all(&mut after, &ops)?;
        let next = after.schema.clone();
        let mut out = self.pin_layouts(next.resolved());
        out.extend(ops);
        let more = self.newly_declared(next.resolved(), &out)?;
        out.extend(more);
        Ok(out)
    }
    /// Sheets a schema's types may have rows on.
    fn typed_sheets(&self) -> Vec<SheetN> {
        self.sheets().filter(|x| x.1.kind != Kind::Scratch && x.1.cols.live_len() > 0).map(|x| x.0).collect()
    }

    /// Default layouts follow the schema's order of fields, so adding or removing one would shift
    /// every later column on sheets holding rows of the type: there the layout is pinned first, as
    /// it is. Removed fields' columns drop out of it, and new fields go last. Where that's just the
    /// new default, nothing is pinned. Custom layouts get new fields too.
    fn pin_layouts(&mut self, next: &Resolved) -> Vec<Op> {
        let schema = self.schema();
        let now = schema.resolved();
        let mut out = Vec::new();
        // By ID: a type renamed in the same edit is still the same type. Pins use the name it has now; the rename moves them.
        let after = |t: &Type| next.types.values().find(|x| x.id == t.id);
        for n in self.typed_sheets() {
            let s = self.s(n).clone();
            let mut pins = Vec::new();
            // Each type to pin, by the name its layout is kept under: the type's name now, or, for rows
            // that only become it in this edit (their type removed, and another renamed to its name), its
            // new name, as the rows' layout is found once the edit is done.
            let mut types: IndexMap<Str, Str> = IndexMap::new();
            for text in self.column_a(n) {
                let mine = if let RowClass::Entity(t) = classify(now, &text) { now.types.get(&t) } else { None };
                if let Some(t) = mine {
                    types.insert(t.name.clone(), t.name.clone());
                }
                let RowClass::Entity(to) = classify(next, &text) else { continue };
                if mine.is_some_and(|t| after(t).is_some()) {
                    continue; // their type stays theirs
                }
                let id = &next.types[&to].id;
                if let Some(t) = now.types.values().find(|x| x.id == *id)
                    && !s.layouts.contains_key(&to)
                    && !s.layouts.contains_key(&t.name)
                {
                    types.insert(to, t.name.clone());
                }
            }
            // A removed type's layouts go with it: left behind, they'd apply to a type given its name later.
            for t in now.types.values().filter(|t| after(t).is_none() && s.layouts.contains_key(&t.name)) {
                pins.push(Op::SetLayout { sheet: s.id.clone(), ty: t.name.clone(), layout: None });
            }
            let live: Vec<Str> = s.cols.iter_live().map(|c| s.cols.id(c).into()).collect();
            let mut extra: Vec<Str> = Vec::new();
            for (key, name) in types {
                let old = &now.types[&name];
                let Some(t) = after(old) else { continue };
                let custom = s.layouts.contains_key(&key);
                // Rows that become the type here take it as removals have left it (they come before renames):
                // its default layout, of the fields it keeps.
                let mut layout: Layout = if key == name {
                    sheet_layout(now, &s, &name).into_iter().filter(|c| t.field(&c.field).is_some()).collect()
                } else {
                    old.fields.iter().filter(|f| t.field(&f.id).is_some()).zip(live.iter().skip(2)).map(|(f, c)| whole(c.clone(), f.id.clone())).collect()
                };
                // New fields go after the last column. A custom layout keeps hiding the fields it hid.
                let known: HashSet<Str> = if custom { old.fields.iter().map(|f| f.id.clone()).collect() } else { layout.iter().map(|c| c.field.clone()).collect() };
                let fresh: Vec<&Field> = t.fields.iter().filter(|f| !known.contains(&f.id)).collect();
                if custom && fresh.is_empty() {
                    continue; // removed fields already drop out of custom layouts
                }
                let at = |c: &LayoutColumn| live.iter().position(|x| *x == c.col).map_or(0, |i| i + 1);
                // A custom layout's translation columns (§15.5) stay, and new fields go after them too.
                let kept = if custom { kept_overlays(&s, &key) } else { Vec::new() };
                let from = layout.iter().chain(&kept).map(at).max().unwrap_or(0).max(2) + 1;
                // Already the new default: fields in order, one whole column each, from C.
                let had = layout.iter().map(|c| (&c.field, c.path.is_empty() && c.index.is_none(), at(c)));
                let slots: Vec<_> = had.chain(fresh.iter().enumerate().map(|(i, f)| (&f.id, true, from + i))).collect();
                if !custom && slots.len() == t.fields.len() && slots.iter().enumerate().all(|(i, x)| *x.0 == t.fields[i].id && x.1 && x.2 == 3 + i) {
                    continue;
                }
                // Past the sheet's last column, new fields get columns of their own.
                for (i, f) in fresh.into_iter().enumerate() {
                    let p = from + i;
                    while live.len() + extra.len() < p {
                        extra.extend(self.fresh(n, AxisKind::Col, 1));
                    }
                    let col = live.get(p - 1).unwrap_or_else(|| &extra[p - live.len() - 1]).clone();
                    layout.push(whole(col, f.id.clone()));
                }
                layout.extend(kept);
                pins.push(Op::SetLayout { sheet: s.id.clone(), ty: key, layout: Some(Arc::new(layout)) });
            }
            if !extra.is_empty() {
                out.push(Op::Insert { sheet: s.id.clone(), axis: AxisKind::Col, after: last_line(&s, AxisKind::Col), ids: extra });
            }
            out.append(&mut pins);
        }
        out
    }

    /// The columns a schema edit newly declares: a field given `varies: [locale]` or `[platform]`, or
    /// a declared dimension given a value, gets a column for each new one on each sheet with rows of
    /// its type, just after the field's columns. Columns already there stay as they are; one taken
    /// out by hand comes back only when it's declared afresh.
    fn newly_declared(&mut self, next: &Resolved, done: &[Op]) -> Answer<Vec<Op>> {
        let schema = self.schema();
        let now = schema.resolved();
        let mut fresh = Fresh::new(); // by the type's name after the edit
        for t in next.types.values().filter(|t| !t.singleton) {
            let had = now.types.values().find(|x| x.id == t.id).filter(|x| !x.singleton).map_or(Vec::new(), |x| declared_columns(now, x));
            let mut add = declared_columns(next, t);
            add.retain(|d| !had.contains(d));
            if !add.is_empty() {
                fresh.insert(t.name.clone(), add);
            }
        }
        if fresh.is_empty() {
            return Ok(Vec::new());
        }
        let mut d = Draft { doc: self.doc().clone(), out: Vec::new() };
        apply::apply_all(&mut d.doc, done)?;
        for n in self.typed_sheets() {
            // The types of its rows once the edit is done: by ID, so a rename keeps them.
            let mut types = IndexSet::new();
            for text in self.column_a(n) {
                let same = if let RowClass::Entity(t) = classify(now, &text) { next.types.values().find(|x| x.id == now.types[&t].id) } else { None };
                if let Some(t) = same {
                    types.insert(t.name.clone());
                } else if let RowClass::Entity(t) = classify(next, &text) {
                    types.insert(t);
                }
            }
            self.declared_on_sheet(next, &mut d, n, &types, &fresh)?;
        }
        Ok(d.out)
    }

    // -------------------------------------------------------- a field's columns, changed by hand

    /// How a field of a type sits in a sheet's columns (§6.3, §6.4): one whole cell, a struct split
    /// into a column per sub-field, or a list spread over N columns. Every row of the type on the
    /// sheet, commented out or not, keeps its value, moved to the new columns. Columns are added
    /// after the field's last one as needed; ones it no longer uses are deleted when nothing else is
    /// in them, and left otherwise. Refused when a row's value is a formula or doesn't read, or a
    /// list is longer than the columns asked for.
    pub fn set_columns(&mut self, sheet: &str, ty: &str, field: &str, to: Columns, pack: Option<&Str>) -> Answer<Change> {
        self.write(false, false, |w| w.columns_ops(sheet, ty, field, to, pack))
    }
    fn columns_ops(&mut self, sheet_name: &str, ty: &str, field: &str, to: Columns, pack: Option<&Str>) -> Answer<Planned> {
        let n = self.any_sheet(sheet_name, pack)?;
        if self.s(n).kind != Kind::Data {
            return bad(format!("{sheet_name} is a scratch sheet: it has no layouts"));
        }
        let schema = self.schema();
        let schema = schema.resolved();
        let Some(t) = schema.types.get(ty) else { return refuse("unknown-type", format!("No type called {ty}")) };
        if t.singleton {
            return refuse("singleton", format!("{ty} is a singleton: its fields are rows, not columns"));
        }
        let Some(fi) = t.fields.iter().position(|f| *f.name == *field) else { return refuse("unknown-field", format!("{ty} has no field {field}")) };
        let def = &t.fields[fi];
        let label = format!("{ty}.{field}");
        let one = || whole("".into(), def.id.clone());
        // The field's new columns.
        let made: Layout = match to {
            Columns::None => return bad("A field's columns can be whole, split or spread"),
            Columns::Whole => vec![one()],
            Columns::Split => match &def.ty {
                FieldType::Struct(s) if schema.structs.contains_key(s) => schema.structs[s].iter().map(|f| LayoutColumn { path: vec![f.id.clone()], ..one() }).collect(),
                _ => return bad(format!("{label} isn't a struct, so it can't be split into columns")),
            },
            Columns::Spread(count) => {
                let simple = |of: &FieldType| !matches!(of, FieldType::Struct(_) | FieldType::Union(_) | FieldType::List(_)) && !of.is("json");
                if !matches!(&def.ty, FieldType::List(of) if simple(of)) {
                    return bad(format!("{label} isn't a list of simple values, so it can't be spread over columns"));
                }
                if count.fract() != 0.0 || !(1.0..=100.0).contains(&count) {
                    return bad("A list is spread over 1 to 100 columns");
                }
                (0..count as u32).map(|i| LayoutColumn { index: Some(i), ..one() }).collect()
            }
        };
        let layout = self.layout(n, ty);
        if Columns::of(&layout, &def.id) == to {
            return Ok(Planned::default());
        }

        // Every row's value, read before anything moves.
        let on = self.type_rows(&[n], ty).remove(0);
        let mut rows: Vec<Who> = Vec::new();
        let mut values: Vec<(usize, Json)> = Vec::new();
        let mut wrong: Vec<String> = Vec::new();
        let r = self.p.reads();
        for row in on {
            let (Some(e), Some(rec)) = (r.v.entity((n, row)), r.h.rec((n, row))) else { continue };
            let entry = &e.fields[fi];
            let mut say = |what: String| wrong.push(format!("{} ({} row {}) {what}", e.id.as_deref().unwrap_or("(no ID)"), r.s(n).name, r.rows(n).pos(row).unwrap_or(0)));
            if entry.formula {
                say("is a formula".into());
            } else if entry.invalid {
                say("doesn't read".into());
            } else if let Some(v) = &entry.value {
                let v = value_json(schema, Some(&def.ty), v, &bare, false);
                if let (Columns::Spread(count), Json::Arr(l)) = (to, &v)
                    && l.len() as f64 > count
                {
                    say(format!("has {} items", l.len()));
                }
                if !matches!(v, Json::Null) {
                    values.push((rows.len(), v));
                }
            }
            rows.push(Self::who(&r, (n, row), rec));
        }
        if !wrong.is_empty() {
            let more = if wrong.len() > 5 { "; …" } else { "" };
            wrong.truncate(5);
            return bad(format!("{label} on {sheet_name} can't change columns: {}{more}", wrong.join("; ")));
        }

        let sheet = self.sheet_id(n);
        let old: Vec<Str> = layout.iter().filter(|c| c.field == def.id).map(|c| c.col.clone()).collect();
        let more = made.len().saturating_sub(old.len());
        let leftover = old.get(made.len()..).unwrap_or(&[]);
        if more > 0 || !leftover.is_empty() {
            // Columns come and go: every other type's layout here is pinned first, so none shifts.
            for other in self.types_on(n).into_iter().filter(|t| **t != *ty) {
                self.pin(n, other)?;
            }
        }
        let mut cols: Vec<Str> = old.iter().take(made.len()).cloned().collect();
        if more > 0 {
            // After the field's last column; with none, after the sheet's last column.
            self.grow_cols(n, 2)?;
            let s = self.s(n);
            let at = |c: &Str| s.cols.ids.find(c).and_then(|c| self.p.eng.book.cols(self.doc(), n).pos(c)).unwrap_or(0);
            let after = old.iter().max_by_key(|c| at(c)).cloned().or_else(|| last_line(s, AxisKind::Col));
            let fresh = self.fresh(n, AxisKind::Col, more);
            self.stage(Op::Insert { sheet: sheet.clone(), axis: AxisKind::Col, after, ids: fresh.clone() })?;
            cols.extend(fresh);
        }
        // In place of its old ones.
        let at = layout.iter().position(|c| c.field == def.id);
        let mut next: Layout = layout.iter().filter(|c| c.field != def.id).cloned().collect();
        let at = at.unwrap_or(next.len());
        next.splice(at..at, made.into_iter().zip(cols).map(|(m, col)| LayoutColumn { col, ..m }));
        next.extend(kept_overlays(self.s(n), ty));
        self.stage(Op::SetLayout { sheet: sheet.clone(), ty: ty.into(), layout: Some(Arc::new(next)) })?;

        // Clear the old cells, then write each value to the new ones.
        let mut ops = Vec::new();
        let filled = |w: &Writer, row: u32, c: &str| w.col(n, c).is_some_and(|c| !matches!(w.cell((n, row), c), (Scalar::Blank, false)));
        for e in &rows {
            for c in old.iter().filter(|c| filled(self, e.place().1, c)) {
                ops.push(self.write_cell(e, c, None));
            }
        }
        for (i, v) in values {
            ops.extend(self.field_ops(&rows[i], &def.name, &v, true)?);
        }
        // Columns no longer used: deleted when no other layout here uses them and no other row has anything in them.
        let mine: HashSet<u32> = rows.iter().map(|e| e.place().1).collect();
        let s = self.s(n);
        let elsewhere = |c: &Str| s.layouts.iter().any(|(t, l)| **t != *ty && l.iter().any(|x| x.col == *c));
        let gone: Vec<Str> = leftover.iter().filter(|c| !elsewhere(c) && self.rows(n).iter().all(|r| mine.contains(r) || !filled(self, *r, c))).cloned().collect();
        if !gone.is_empty() {
            ops.push(Op::Delete { sheet, axis: AxisKind::Col, ids: gone });
        }
        Ok(ops.into())
    }

    /// Add a translation or override column for a field of a type on a sheet (§15.2, §15.5):
    /// `displayName@fr`, `price@clientVersion>=1.4`, placed just after the field's columns, its cells
    /// blank. Refused if the sheet has it.
    pub fn add_column(&mut self, sheet: &str, ty: &str, spec: &str, pack: Option<&Str>) -> Answer<Change> {
        self.write(false, false, |w| {
            let n = w.any_sheet(sheet, pack)?;
            let schema = w.schema();
            let schema = schema.resolved();
            let Some(t) = schema.types.get(ty).filter(|t| !t.singleton) else { return refuse("unknown-type", format!("No entity type called {ty}")) };
            let Some((field, x)) = spec.split_once('@').map(|(f, x)| (js_trim(f), js_trim(x))).filter(|s| !s.1.is_empty()) else {
                return bad(format!("{spec}: write field@locale or field@condition, as in price@ios"));
            };
            let Some(def) = t.named(field) else { return refuse("unknown-field", format!("{ty} has no field {field}")) };
            let key = if is_locale(schema, def, x) {
                match translation_problem(schema, def, x) {
                    Some(why) => return bad(format!("{field}@{x}: {why}")),
                    None => Overlay::Locale(x.into()),
                }
            } else {
                Overlay::Condition(read_override(schema, def, x).or_else(|m| bad(format!("{field}@{x}: {m}")))?.0.into())
            };
            if w.overlay_column(n, ty, def, &key, false)?.is_some() {
                return bad(format!("{field}@{}: the sheet has that column already", key.text()));
            }
            w.overlay_column(n, ty, def, &key, true)?;
            Ok(Planned::default())
        })
    }
}
