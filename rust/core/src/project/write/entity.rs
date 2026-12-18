//! Entities set, created and deleted: fields, translations and overrides, where they exist, and their IDs.

use super::super::condition::Condition;
use super::super::overrides::{basis_of, row_condition, rows_where, source_text, translation_value};
use super::super::read::sub_fields;
use super::super::values::parse_json;
use super::super::version::{Answer, refuse};
use super::columns::{Overlay, is_locale, read_override, translation_problem};
use super::marks::with_basis;
use super::{Change, Made, Planned, Who, Writer, bad, is_formula, set_cell, text};
use crate::doc::{AxisKind, Content, Format, Kind};
use crate::formula::book::SheetN;
use crate::formula::js;
use crate::formula::value::Scalar;
use crate::json::{Json, Map, Str};
use crate::op::Op;
use crate::resolve::{Field, FieldType, Resolved, Type};
use crate::text::js_trim;
use indexmap::IndexMap;
use std::collections::HashSet;

/// Keys that aren't fields.
const META: [&str; 9] = ["$type", "$id", "$pack", "$sheet", "$active", "$keepHere", "$stale", "$confirmed", "$where"];
fn is_meta(name: &str) -> bool {
    META.contains(&name)
}

/// Where a new entity goes.
#[derive(Default)]
pub struct Placement {
    pub sheet: Option<Str>,
    pub pack: Option<Str>,
    /// An entity's ID, or `{id, type}`.
    pub after: Option<Json>,
}

impl Writer {
    /// Set fields of an entity by its ID.
    pub fn set(&mut self, id: &str, fields: &Map, force: bool, ty: Option<&str>) -> Answer<Change> {
        self.write(false, true, |w| w.set_ops(id, fields, force, ty))
    }

    pub(super) fn set_ops(&mut self, id: &str, fields: &Map, force: bool, ty: Option<&str>) -> Answer<Planned> {
        let e = self.find(id, ty)?;
        let schema = self.schema();
        let schema = schema.resolved();
        let mut ops = Vec::new();
        for (name, value) in fields.iter().filter(|x| !is_meta(x.0)) {
            ops.extend(self.value_ops(&e, name, value, fields, force)?);
        }
        if let Some(list) = fields.get("$confirmed") {
            ops.extend(self.confirm_ops(&e, list, fields)?);
        }
        if let Some(active) = fields.get("$active") {
            let Json::Bool(active) = *active else { return bad("$active is true or false") };
            if active != e.active {
                let a = self.col_at(e.sheet, 1)?;
                ops.push(self.write_cell(&e, &a, text(if active { e.ty.to_string() } else { format!("#{}", e.ty) })));
            }
        }
        if let Some(keep) = fields.get("$keepHere") {
            let Json::Bool(on) = *keep else { return bad("$keepHere is true or false") };
            let now = self.s(e.sheet).flags_at(&e.row_id).iter().any(|f| **f == *"keepHere");
            if on != now {
                ops.push(Op::SetRowFlag { sheet: self.sheet_id(e.sheet), row: e.row_id.clone(), flag: "keepHere".into(), on });
            }
        }
        if let Some(k) = ["$type", "$pack", "$sheet"].iter().find(|k| fields.has(k)) {
            return bad(format!("{k} can't be set: create the entity anew where it should be, and delete this one"));
        }
        let renamed = fields.get("$id").filter(|v| v.str() != e.id.as_ref());
        if schema.types[&e.ty].auto && (renamed.is_some() || fields.has("$where")) {
            return bad(format!("{} IDs are automatic: they can't be {}", e.ty, if fields.has("$where") { "given a $where" } else { "renamed" }));
        }
        if let Some(v) = fields.get("$where") {
            ops.extend(self.where_ops(&e, v)?);
        }
        let mut out = Planned::from(ops);
        if renamed.is_some() {
            let to = self.new_id(renamed, &e.ty, Some(&e))?;
            out.ops.push(Op::RenameId { from: e.name().into(), to, ty: Some(e.ty.clone()) });
            out.renamed = e.id;
        }
        Ok(out)
    }

    /// Add an entity: `fields` must include `$id`, unless its IDs are automatic.
    pub fn create(&mut self, ty: &str, fields: &Map, at: &Placement) -> Answer<Change> {
        let change = self.write(false, true, |w| w.create_ops(ty, fields, at))?;
        if let Some(m) = &self.made {
            self.last_made = Some(Made { key: m.key.clone(), sheet: m.sheet, row: m.row.clone(), changes: self.p.eng.changes });
        }
        Ok(change)
    }

    pub(super) fn create_ops(&mut self, ty: &str, fields: &Map, at: &Placement) -> Answer<Planned> {
        let schema = self.schema();
        let schema = schema.resolved();
        let Some(t) = schema.types.get(ty) else { return refuse("unknown-type", format!("No type called {ty}")) };
        if t.singleton {
            return refuse("singleton", format!("{ty} is a singleton: it has no ID, and is edited as field rows"));
        }
        if t.auto && (fields.has("$id") || fields.has("$where")) {
            return bad(format!("{ty} IDs are automatic: create it without {}", if fields.has("$id") { "$id" } else { "$where" }));
        }
        let given = if t.auto { None } else { Some(self.new_id(fields.get("$id"), ty, None)?) };
        let active = match fields.get("$active") {
            None | Some(Json::Null) => true,
            Some(Json::Bool(b)) => *b,
            _ => return bad("$active is true or false"),
        };
        if let Some(k) = ["$type", "$pack", "$sheet"].iter().find(|k| fields.has(k)) {
            return bad(format!("{k} is set by where the entity goes: use the type, and sheet or pack"));
        }
        self.made = None;
        let blank = |s: &Option<Str>| s.as_deref().unwrap_or("").to_string();
        let key = at.after.is_none().then(|| format!("{ty}|{}|{}", blank(&at.sheet), blank(&at.pack)));
        let last = self.last_made.as_ref().filter(|m| Some(&m.key) == key.as_ref() && m.changes == self.p.eng.changes);
        let (sheet, after) = match last {
            Some(m) => (m.sheet, Some(m.row.clone())),
            None => self.placement(ty, at)?,
        };
        let row = self.fresh(sheet, AxisKind::Row, 1).remove(0);
        if let Some(key) = key {
            self.made = Some(Made { key, sheet, row: row.clone(), changes: 0 });
        }
        let e = Who { ty: ty.into(), id: given.clone(), cond: None, active, sheet, row: None, row_id: row.clone() };
        let mut ops = vec![Op::Insert { sheet: self.sheet_id(sheet), axis: AxisKind::Row, after, ids: vec![row] }];
        let a = self.col_at(sheet, 1)?;
        ops.push(self.write_cell(&e, &a, text(if active { ty.to_string() } else { format!("#{ty}") })));
        // An automatic ID (§5.2) isn't written: column B stays blank.
        if let Some(id) = given {
            let b = self.col_at(sheet, 2)?;
            let c = fields.get("$where").map(|v| where_of(schema, v)).transpose()?.flatten();
            ops.push(self.write_cell(&e, &b, text(id_text(schema, &id, c.as_ref()))));
        }
        for (name, value) in fields.iter().filter(|x| !is_meta(x.0) && !matches!(x.1, Json::Null)) {
            ops.extend(self.value_ops(&e, name, value, fields, false)?);
        }
        Ok(ops.into())
    }

    /// Which sheet a new entity goes on, and the row it goes after (None: first).
    pub(super) fn placement(&mut self, ty: &str, at: &Placement) -> Answer<(SheetN, Option<Str>)> {
        let pack = at.pack.as_ref().map(|p| self.pack(p)).transpose()?;
        let shown = at.pack.as_deref().unwrap_or("");
        if let Some(after) = &at.after {
            let e = self.find_name(after)?;
            if let Some(s) = at.sheet.as_ref().filter(|s| self.s(e.sheet).name != **s) {
                return bad(format!("{} isn't on sheet {s}", e.name()));
            }
            if pack.is_some_and(|p| self.s(e.sheet).pack != p) {
                return bad(format!("{} isn't in pack {shown}", e.name()));
            }
            return Ok((e.sheet, Some(e.row_id)));
        }
        let mut sheet = None;
        if let Some(name) = &at.sheet {
            let found: Vec<(SheetN, Kind)> = self.sheets().filter(|(_, s)| s.name == *name && pack.as_ref().is_none_or(|p| s.pack == *p)).map(|x| (x.0, x.1.kind)).collect();
            sheet = Some(match found[..] {
                [] => return refuse("not-found", format!("No sheet called {name}{}", if shown.is_empty() { String::new() } else { format!(" in pack {shown}") })),
                [(n, Kind::Data)] => n,
                [_] => return bad(format!("{name} is a scratch sheet: entities live on data sheets")),
                _ => return refuse("ambiguous", format!("Several packs have a sheet called {name}: say which pack")),
            });
        }
        // DESIGN §9.3. The pack is the one given, or the root.
        let home = pack.unwrap_or_else(|| self.root());
        let (sheet, last) = match sheet {
            Some(n) => (n, self.type_rows(&[n], ty).remove(0).last().copied()),
            None => {
                // Data sheets in the pack with a row of the type, active or commented out.
                let here: Vec<SheetN> = self.sheets().filter(|(_, s)| s.pack == home && s.kind == Kind::Data).map(|x| x.0).collect();
                let lists = self.type_rows(&here, ty);
                let found: Vec<(SheetN, u32)> = here.iter().zip(&lists).filter_map(|(n, l)| Some((*n, *l.last()?))).collect();
                if let [(n, last)] = found[..] {
                    (n, Some(last))
                } else {
                    // None, or several: the sheet named after the type (made if it isn't there). Never a guess between sheets.
                    let Some(n) = self.p.eng.book.find_sheet(self.doc(), &home, ty) else { return Ok((self.new_sheet(ty, &home)?, None)) };
                    if self.s(n).kind != Kind::Data {
                        return refuse("no-sheet", format!("{ty} would go on the sheet named after it, but {ty} is a scratch sheet: say which sheet"));
                    }
                    (n, found.iter().find(|x| x.0 == n).map(|x| x.1))
                }
            }
        };
        // After the last row of the type on the sheet, active or commented out; else at the end.
        let after = last.or_else(|| self.last_used_row(sheet));
        Ok((sheet, after.map(|r| self.row_id((sheet, r)))))
    }

    /// The rows of a type on each of these sheets, active or commented out, in order.
    pub(super) fn type_rows(&mut self, sheets: &[SheetN], ty: &str) -> Vec<Vec<u32>> {
        let r = self.p.reads();
        let Some(ty) = r.h.types.find(ty) else { return vec![Vec::new(); sheets.len()] };
        let on = |n: SheetN| -> Vec<u32> {
            let Some(recs) = r.h.recs.get(n as usize) else { return Vec::new() };
            r.rows(n).live().iter().copied().filter(|&row| recs.get(row as usize).is_some_and(|x| x.there && x.ty == ty)).collect()
        };
        sheets.iter().map(|&n| on(n)).collect()
    }

    /// The last row of a sheet with anything in it, so a new row doesn't go below blank ones.
    pub(super) fn last_used_row(&self, n: SheetN) -> Option<u32> {
        let s = self.s(n);
        self.rows(n).iter().rev().copied().find(|&r| s.cells.in_row(r).next().is_some())
    }

    /// Delete an entity's row, and its override rows (§15.3). Refs to it break, and validation says where.
    pub fn delete(&mut self, id: &str, ty: Option<&str>) -> Answer<Change> {
        self.write(false, false, |w| Ok(w.delete_ops(id, ty)?.into()))
    }
    pub(super) fn delete_ops(&mut self, id: &str, ty: Option<&str>) -> Answer<Vec<Op>> {
        let e = self.find(id, ty)?;
        let mut by: IndexMap<SheetN, Vec<Str>> = IndexMap::new();
        for r in std::iter::once(e.clone()).chain(self.override_rows(&e)) {
            by.entry(r.sheet).or_default().push(r.row_id);
        }
        Ok(by.into_iter().map(|(n, ids)| Op::Delete { sheet: self.sheet_id(n), axis: AxisKind::Row, ids }).collect())
    }

    // -------------------------------------------------------- a field's cells

    pub(super) fn write_cell(&self, e: &Who, col: &Str, content: Option<Content>) -> Op {
        set_cell(&self.sheet_id(e.sheet), &e.row_id, col, content)
    }
    /// Refuse to write over a formula, unless it's with another, or forced.
    fn not_computed<'c>(&self, e: &Who, label: &str, cols: impl IntoIterator<Item = &'c Str>, value: &Json, force: bool) -> Answer<()> {
        if force || is_formula(value) {
            return Ok(());
        }
        for c in cols {
            if let Some(n) = self.col(e.sheet, c).filter(|&n| self.computed(e, n)) {
                return refuse("formula", format!("{}.{label} is computed by a formula ({}); pass force to replace it", e.name(), self.formula_at(e.place(), n)));
            }
        }
        Ok(())
    }

    /// Ops for one key of a set: a field, or `field@x`, a translation (`displayName@fr`) or an override (`damage@ios`).
    pub(super) fn value_ops(&mut self, e: &Who, name: &str, value: &Json, fields: &Map, force: bool) -> Answer<Vec<Op>> {
        let Some((field, x)) = name.split_once('@') else { return self.field_ops(e, name, value, force) };
        let schema = self.schema();
        let schema = schema.resolved();
        match schema.types[&e.ty].named(field) {
            Some(def) if !is_locale(schema, def, x) => self.override_ops(e, def, name, x, value, force),
            _ => self.translation_ops(e, name, value, fields, force),
        }
    }

    /// Ops writing one field of an entity into the cells its layout gives it.
    pub(super) fn field_ops(&mut self, e: &Who, name: &str, value: &Json, force: bool) -> Answer<Vec<Op>> {
        let schema = self.schema();
        let schema = schema.resolved();
        let t = &schema.types[&e.ty];
        let Some(i) = t.fields.iter().position(|f| *f.name == *name) else { return refuse("unknown-field", format!("{} has no field {name}", e.ty)) };
        let def = &t.fields[i];
        let mine = |w: &Writer| {
            let mut l = w.layout(e.sheet, &e.ty);
            l.retain(|c| c.field == def.id);
            l
        };
        let mut cols = mine(self);
        if cols.is_empty() && !self.s(e.sheet).layouts.contains_key(&e.ty) {
            // The default layout runs past the sheet's last column: add columns up to this field's.
            self.grow_cols(e.sheet, 3 + i)?;
            cols = mine(self);
        }
        if cols.is_empty() {
            return refuse("no-column", format!("{}'s {} layout has no column for {name}", self.s(e.sheet).name, e.ty));
        }
        self.not_computed(e, name, cols.iter().map(|c| &c.col), value, force)?;

        if let Some(whole) = cols.iter().find(|c| c.path.is_empty() && c.index.is_none()) {
            let content = self.content(e.sheet, &def.ty, value, name)?;
            return Ok(vec![self.write_cell(e, &whole.col, content)]);
        }
        let mut ops = Vec::new();
        if cols[0].index.is_some() {
            // Repeated columns (§6.4): one item per column.
            let FieldType::List(of) = &def.ty else { return Ok(ops) };
            let items: &[Json] = match value {
                Json::Null => &[],
                Json::Arr(l) => l,
                _ => return bad(format!("{name} is a list")),
            };
            if items.len() > cols.len() {
                return bad(format!("{name} has {} items, but the layout has {} columns for it", items.len(), cols.len()));
            }
            for c in &cols {
                let item = c.index.and_then(|i| items.get(i as usize)).unwrap_or(&Json::Null);
                let label = format!("{name}[{}]", c.index.map_or("undefined".into(), |i| i.to_string()));
                let content = self.content(e.sheet, of, item, &label)?;
                ops.push(self.write_cell(e, &c.col, content));
            }
            return Ok(ops);
        }
        // Struct sub-columns (§5.6): each column holds one sub-field.
        if !matches!(value, Json::Null | Json::Obj(_)) {
            return bad(format!("{name} is a struct: write an object"));
        }
        let mut covered = HashSet::new();
        for c in &cols {
            let Some(defs) = sub_fields(schema, def, &c.path) else { continue };
            let names: Vec<&str> = defs.iter().map(|d| &*d.name).collect();
            covered.insert(names.join("."));
            let v = names.iter().try_fold(value, |v, n| v.get(n)).unwrap_or(&Json::Null);
            let content = self.content(e.sheet, &defs.last().unwrap_or(&def).ty, v, &format!("{name}.{}", names.join(".")))?;
            ops.push(self.write_cell(e, &c.col, content));
        }
        if !matches!(value, Json::Null) {
            check_covered(schema, def, value, &mut Vec::new(), &covered, name)?;
        }
        Ok(ops)
    }

    /// An override (§15.2): `field@condition` written, its column added if the sheet has none. Null takes it out.
    fn override_ops(&mut self, e: &Who, def: &Field, spec: &str, at: &str, value: &Json, force: bool) -> Answer<Vec<Op>> {
        let schema = self.schema();
        let schema = schema.resolved();
        let (of, cond) = read_override(schema, def, at).or_else(|m| bad(format!("{spec}: {m}")))?;
        let label = format!("{}@{of}", def.name);
        // An override row for the same place (§15.3) holds it, if the entity has one.
        let same = |r: &Who| row_condition(schema, r.cond.as_deref().unwrap_or("")).is_ok_and(|c| c.same(&cond));
        if let Some(layer) = self.override_rows(e).into_iter().find(same) {
            return self.field_ops(&layer, &def.name, value, force);
        }
        let Some(col) = self.overlay_column(e.sheet, &e.ty, def, &Overlay::Condition(of.into()), !matches!(value, Json::Null))? else { return Ok(Vec::new()) };
        self.not_computed(e, &label, [&col], value, force)?;
        let content = self.content(e.sheet, &def.ty, value, &label)?;
        Ok(vec![self.write_cell(e, &col, content)])
    }

    /// A translation (§15.5): `field@locale` written, its column added if the sheet has none.
    pub(super) fn translation_ops(&mut self, e: &Who, spec: &str, value: &Json, fields: &Map, force: bool) -> Answer<Vec<Op>> {
        let schema = self.schema();
        let schema = schema.resolved();
        let (def, locale) = translation_field(schema, &schema.types[&e.ty], spec)?;
        let mut value = value.clone();
        if let FieldType::List(_) = def.ty {
            // A list of text, or its JSON as a cell holds it (as a translator's file gives it back).
            let list = match &value {
                Json::Str(t) => translation_value(def, t).map(|v| v.to_json()),
                v => Some(v.clone()),
            };
            match list {
                Some(v) if matches!(v, Json::Null | Json::Arr(_)) || is_formula(&v) => value = v,
                _ => return bad(format!("{spec} is a list of text, such as [\"a\", \"b\"]")),
            }
        } else if !matches!(value, Json::Null | Json::Str(_)) && !is_formula(&value) {
            return bad(format!("{spec} is text"));
        }
        let Some(col) = self.overlay_column(e.sheet, &e.ty, def, &Overlay::Locale(locale), !matches!(value, Json::Null))? else { return Ok(Vec::new()) };
        self.not_computed(e, spec, [&col], &value, force)?;
        let content = self.content(e.sheet, &def.ty, &value, spec)?;
        let format = self.format(e, &col);
        let basis = content.is_some().then(|| basis_of(&self.base_text(e, def, fields)));
        let next = with_basis(format.as_ref(), basis);
        let mut ops = vec![self.write_cell(e, &col, content)];
        if next != format {
            ops.push(Op::SetFormat { sheet: self.sheet_id(e.sheet), row: e.row_id.clone(), col, format: next, hidden: false });
        }
        Ok(ops)
    }
    fn format(&self, e: &Who, col: &str) -> Option<Format> {
        self.s(e.sheet).format_at(&e.row_id, col).cloned()
    }

    /// Confirm translations still stand (§15.4): each takes the base text as it is now (or as this set makes it) as its basis.
    fn confirm_ops(&mut self, e: &Who, list: &Json, fields: &Map) -> Answer<Vec<Op>> {
        let list: Option<Vec<&Str>> = list.arr().and_then(|l| l.iter().map(Json::str).collect());
        let Some(list) = list else { return bad("$confirmed is a list of translations or overrides, such as [\"displayName@fr\", \"damage@ios\"]") };
        let schema = self.schema();
        let schema = schema.resolved();
        let t = &schema.types[&e.ty];
        let mut ops = Vec::new();
        for spec in list {
            let none = || bad(format!("{} has no {spec} to confirm", e.name()));
            let of = spec.split_once('@').filter(|x| !x.0.is_empty()).and_then(|(f, x)| Some((t.named(f)?, x)));
            if let Some((def, x)) = of.filter(|(def, x)| !is_locale(schema, def, x)) {
                // An override (§15.4): marked once the set is made, with what it replaces then.
                if fields.has(spec) {
                    continue;
                }
                let (_, cond) = read_override(schema, def, x).or_else(|m| bad(format!("{spec}: {m}")))?;
                let others = self.override_rows(e);
                let r = self.p.reads();
                let Some(main) = r.v.entity(e.place()) else { return none() };
                let layers: Vec<_> = others.iter().filter_map(|o| r.v.entity(o.place())).collect();
                let all = r.v.reader(e.sheet).expect("its sheet").all_overrides(&r.v, &main, &layers);
                let Some(o) = all.iter().find(|o| o.def.id == def.id && o.condition.same(&cond) && (o.value.is_some() || o.clears)) else { return none() };
                let col = o.at.col.as_ref().and_then(|c| r.s(o.at.sheet).cols.ids.find(c)).expect("its column");
                let at = ((o.at.sheet, o.at.row), col);
                self.confirming.push(at);
                continue;
            }
            let (def, locale) = translation_field(schema, t, spec)?;
            let col = self.overlay_column(e.sheet, &e.ty, def, &Overlay::Locale(locale), false)?;
            let there = |c: &Str| fields.has(spec) || self.col(e.sheet, c).is_some_and(|c| !matches!(self.cell(e.place(), c).0, Scalar::Blank));
            let Some(col) = col.filter(there) else { return none() };
            if fields.has(spec) {
                continue; // written in this set: it takes the basis already
            }
            let basis = basis_of(&self.base_text(e, def, fields));
            let format = with_basis(self.format(e, &col).as_ref(), Some(basis));
            ops.push(Op::SetFormat { sheet: self.sheet_id(e.sheet), row: e.row_id.clone(), col, format, hidden: false });
        }
        Ok(ops)
    }

    /// A field's base text as a set leaves it: the value it writes, or the value now.
    fn base_text(&mut self, e: &Who, def: &Field, fields: &Map) -> String {
        match fields.get(&def.name).filter(|v| !is_formula(v)) {
            Some(Json::Null) => String::new(),
            Some(Json::Str(t)) => t.to_string(),
            Some(Json::Obj(_)) => "[object Object]".into(),
            Some(v) => v.to_string(),
            None => {
                let Some(row) = e.row else { return String::new() };
                let v = self.p.view();
                let e = v.entity((e.sheet, row));
                e.map_or(String::new(), |x| source_text(x.ty.fields.iter().position(|f| f.name == def.name).and_then(|i| x.fields[i].value.as_ref())))
            }
        }
    }

    /// What a cell holds for a JSON value of a field type: checked as a cell would be read.
    pub(super) fn content(&mut self, n: SheetN, ty: &FieldType, v: &Json, label: &str) -> Answer<Option<Content>> {
        if let Json::Null = v {
            return Ok(None);
        }
        if let Some(f) = v.get("$formula") {
            let Some(t) = f.str().filter(|t| t.starts_with('=')) else { return bad(format!("{label}: $formula is text starting with =")) };
            return self.parse_input(n, t);
        }
        let schema = self.schema();
        let read = parse_json(schema.resolved(), ty, v, &mut String::new()).or_else(|m| bad(format!("{label}: {m}")))?;
        Ok(match (ty, v) {
            (FieldType::List(_) | FieldType::Struct(_) | FieldType::Union(_), _) => text(v.to_string()), // one cell holds JSON (§6.4)
            (t, _) if t.is("json") => text(v.to_string()),
            (t, _) if t.is("datetime") => text(read.to_json().str().map_or("", |t| t)), // normalised to UTC
            (t, Json::Num(n)) if t.is("duration") => text(format!("{}s", js::show(*n))), // a bare number in a cell has no unit
            (_, Json::Num(n)) => Some(Content::Num(*n)),
            (_, Json::Bool(b)) => Some(Content::Bool(*b)),
            (_, v) => text(v.str().cloned().unwrap_or_else(|| v.to_string().into())),
        })
    }

    // -------------------------------------------------------- where it exists, and its ID

    /// Setting `$where` (§15.3): the main row holds there, and each other row where it held and
    /// there. Unchanged where the rows already say so (a get's JSON set back as it is).
    fn where_ops(&mut self, e: &Who, v: &Json) -> Answer<Vec<Op>> {
        let schema = self.schema();
        let schema = schema.resolved();
        let others = self.override_rows(e);
        let conds: Vec<Option<&str>> = std::iter::once(e).chain(&others).map(|r| r.cond.as_deref()).collect();
        // As read: several places, given back unchanged.
        if let (Some(l), Some(now)) = (v.arr().filter(|l| l.len() > 1), rows_where(schema, &conds))
            && l.len() == now.len()
        {
            let same = |a: &str, b: &str| match (row_condition(schema, a), row_condition(schema, b)) {
                (Ok(x), Ok(y)) => x.same(&y),
                _ => js_trim(a) == js_trim(b),
            };
            if l.iter().all(|x| x.str().is_some_and(|x| now.iter().any(|n| same(x, n)))) {
                return Ok(Vec::new());
            }
        }
        let to = where_of(schema, v)?;
        let label = to.as_ref().map_or("everywhere".into(), |c| c.text(schema));
        let id = e.name().to_string();
        let mut plans: Vec<(&Who, Option<Condition>)> = vec![(e, to.clone())];
        for r in &others {
            let cond = r.cond.as_deref().unwrap_or("");
            let name = format!("{}@{cond}", r.name());
            let c = row_condition(schema, cond).or_else(|m| bad(format!("$where: the row {name}'s condition is wrong ({m}): fix it first")))?;
            let Some(to) = to.as_ref().filter(|t| !t.contains(&c)) else {
                plans.push((r, Some(c)));
                continue;
            };
            let Some(both) = c.and(to) else {
                return bad(format!("$where: the row {name} would never hold, as {id} would exist only {label}: delete the row first"));
            };
            if both.contains(to) {
                return bad(format!("$where: the row {name} would hold wherever {id} exists ({label}): move its values to {id}'s main row first"));
            }
            plans.push((r, Some(both)));
        }
        // Two rows for one place: a duplicate.
        for (i, (_, a)) in plans.iter().enumerate() {
            for (_, b) in &plans[i + 1..] {
                let same = match (a, b) {
                    (None, None) => true,
                    (Some(a), Some(b)) => a.same(b),
                    _ => false,
                };
                if same {
                    return bad(format!("$where: two of {id}'s rows would both hold {}: delete or change one first", a.as_ref().map_or("everywhere".into(), |a| a.text(schema))));
                }
            }
        }
        let mut ops = Vec::new();
        for (r, c) in plans {
            let to = id_text(schema, r.name(), c.as_ref());
            let col = self.col_at(r.sheet, 2)?;
            let n = self.col(r.sheet, &col).expect("the column");
            let (now, formula) = self.cell(r.place(), n);
            if formula {
                return refuse("formula", format!("$where: {id}'s ID on {} is computed by a formula ({})", self.s(r.sheet).name, self.formula_at(r.place(), n)));
            }
            if !matches!(&now, Scalar::Text(t) if **t == *to) {
                ops.push(self.write_cell(r, &col, text(to)));
            }
        }
        Ok(ops)
    }

    /// A new ID for an entity of `ty` (`own`, when it's renamed): taken if an entity it can't
    /// share an ID with has it (§5.2), regardless of case.
    pub(super) fn new_id(&mut self, v: Option<&Json>, ty: &str, own: Option<&Who>) -> Answer<Str> {
        let Some(v) = v.and_then(Json::str).filter(|v| !js_trim(v).is_empty()) else { return bad("$id is non-empty text") };
        if v.contains('@') {
            return bad(format!("$id \"{v}\": an ID has no @; say where the entity exists with $where"));
        }
        let r = self.p.reads();
        for (p, rec) in r.h.with_id(&r.v, v) {
            let taken = Self::who(&r, p, rec);
            if own.is_some_and(|e| e.ty == taken.ty && e.id == taken.id) {
                continue; // its own rows
            }
            let Some(why) = r.v.schema.id_clash(ty, &taken.ty) else { continue };
            let mut notes: Vec<String> = if why.is_empty() { Vec::new() } else { vec![why] };
            if taken.name() != &**v {
                notes.push(format!("\"{}\": IDs are unique regardless of case", taken.name()));
            }
            let notes = if notes.is_empty() { String::new() } else { format!(" ({})", notes.join("; ")) };
            return refuse("exists", format!("ID \"{v}\" is taken by a {} on {}{notes}", taken.ty, r.s(p.0).name));
        }
        Ok(v.clone())
    }
}

/// Every sub-field given in a struct value must have a column.
fn check_covered(schema: &Resolved, def: &Field, v: &Json, path: &mut Vec<Str>, covered: &HashSet<String>, top: &str) -> Answer<()> {
    if !path.is_empty() && covered.contains(&path.join(".")) {
        return Ok(());
    }
    let s = if let FieldType::Struct(n) = &def.ty { schema.structs.get(n).map(|f| (n, f)) } else { None };
    let (Some((name, fields)), Some(o), false) = (s, v.obj(), is_formula(v)) else {
        return if path.is_empty() { Ok(()) } else { refuse("no-column", format!("The layout has no column for {top}.{}", path.join("."))) };
    };
    for (k, x) in o.iter() {
        let Some(f) = fields.iter().find(|f| f.name == *k) else {
            return bad(format!("{top}{}: {name} has no field {k}", if path.is_empty() { String::new() } else { format!(".{}", path.join(".")) }));
        };
        if !matches!(x, Json::Null) {
            path.push(k.clone());
            check_covered(schema, f, x, path, covered, top)?;
            path.pop();
        }
    }
    Ok(())
}

pub(super) fn translation_field<'s>(schema: &Resolved, t: &'s Type, spec: &str) -> Answer<(&'s Field, Str)> {
    // With no @, as JavaScript slices it: all but the last character, then the whole.
    let (name, locale) = spec.split_once('@').unwrap_or_else(|| (spec.char_indices().last().map_or("", |(i, _)| &spec[..i]), spec));
    let Some(def) = t.named(name) else { return refuse("unknown-field", format!("{} has no field {name}", t.name)) };
    match translation_problem(schema, def, locale) {
        Some(why) => bad(format!("{spec}: {why}")),
        None => Ok((def, locale.into())),
    }
}

/// `$where` (§15.3) read: one condition, or None for everywhere (null, "", or none in a list).
/// Several places are several rows; this sets one.
pub(super) fn where_of(schema: &Resolved, v: &Json) -> Answer<Option<Condition>> {
    let list: Option<Vec<&str>> = match v {
        Json::Null => Some(Vec::new()),
        Json::Str(t) => Some(vec![t]),
        Json::Arr(l) => l.iter().map(|x| x.str().map(|t| &**t)).collect(),
        _ => None,
    };
    let Some(mut texts) = list else { return bad("$where is where the entity exists: a condition, such as \"clientVersion>=1.4\" or \"ios\", or null for everywhere") };
    texts.iter_mut().for_each(|t| *t = js_trim(t));
    texts.retain(|t| !t.is_empty());
    if texts.len() > 1 {
        return bad(format!("$where is one condition: an entity in several places ({}) is a row for each, written in the sheet", texts.join(", ")));
    }
    let Some(t) = texts.first() else { return Ok(None) };
    if schema.dimensions.is_empty() {
        return bad("$where: the schema has no dimensions (platform, clientVersion, …) for an entity to exist in some of");
    }
    let c = Condition::parse(schema, t).or_else(|m| bad(format!("$where: {m}")))?;
    Ok(Some(c).filter(|c| !c.everywhere()))
}

/// An entity row's ID cell: its ID, and `@` its condition if it has one.
pub(super) fn id_text(schema: &Resolved, id: &str, c: Option<&Condition>) -> String {
    c.map_or(id.into(), |c| format!("{id}@{}", c.text(schema)))
}
