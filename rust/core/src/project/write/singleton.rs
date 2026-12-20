//! A singleton's fields (§6.8): rows of its block, written in column B.

use super::super::version::{Answer, refuse};
use super::{Change, Planned, Writer, bad, is_formula, set_cell, text};
use crate::doc::{AxisKind, Kind};
use crate::formula::book::SheetN;
use crate::formula::engine::Place;
use crate::formula::value::Scalar;
use crate::json::{Json, Map, Str};
use crate::op::Op;
use crate::resolve::{Field, FieldType, RowClass, read_row};

/// A field row there already: where it is, and whether column B holds a formula.
struct Row {
    path: Vec<Str>,
    at: Place,
    formula: bool,
}
/// One to be added.
struct New {
    path: Vec<Str>,
    ty: FieldType,
    value: Json,
    label: String,
}

impl Writer {
    /// Set fields of a singleton, as `set` does for an entity. A field with a row is written in
    /// column B; a struct split into rows is written row by row. A field with no row yet gets one,
    /// appended to the singleton's block; with no block, a block is added on the pack's only data
    /// sheet (unless it's named after another type), or else on the sheet named after the
    /// singleton, created if need be. Null clears a field's value.
    pub fn set_singleton(&mut self, ty: &str, fields: &Map, force: bool) -> Answer<Change> {
        self.write(false, false, |w| w.singleton_ops(ty, fields, force))
    }

    fn singleton_ops(&mut self, ty: &str, fields: &Map, force: bool) -> Answer<Planned> {
        let schema = self.schema();
        let Some(t) = schema.resolved().types.get(ty) else { return refuse("unknown-type", format!("No type called {ty}")) };
        if !t.singleton {
            return refuse("unknown-type", format!("{ty} isn't a singleton: use get or query"));
        }
        let mut rows = Vec::new();
        let v = self.p.view();
        for r in v.data() {
            let all = r.singletons().0.into_iter().filter(|s| s.active && *s.ty == *ty);
            rows.extend(all.map(|s| Row { path: s.path, at: (s.sheet, s.row), formula: s.entry.formula }));
        }
        let (mut ops, mut missing) = (Vec::new(), Vec::new());
        for (name, value) in fields.iter() {
            if name.starts_with('$') {
                return bad(format!("{name} can't be set on a singleton: it has no ID, and its rows are commented out on the sheet"));
            }
            let Some(f) = t.named(name) else { return refuse("unknown-field", format!("{ty} has no field {name}")) };
            self.singleton_field(ty, f, &mut vec![name.clone()], value, force, &rows, &mut ops, &mut missing)?;
        }
        if !missing.is_empty() {
            missing.sort_by_key(|m: &New| t.fields.iter().position(|f| f.name == m.path[0]));
            ops.extend(self.new_field_rows(ty, t.pack.as_ref(), missing)?);
        }
        Ok(ops.into())
    }

    #[allow(clippy::too_many_arguments)]
    fn singleton_field(&mut self, ty: &str, def: &Field, path: &mut Vec<Str>, value: &Json, force: bool, rows: &[Row], ops: &mut Vec<Op>, missing: &mut Vec<New>) -> Answer<()> {
        let key = path.join(".");
        let label = format!("{ty}.{key}");
        let exact: Vec<&Row> = rows.iter().filter(|r| r.path == *path).collect();
        if exact.len() > 1 {
            let at: Vec<String> = exact.iter().map(|r| self.row_name(r.at)).collect();
            return refuse("ambiguous", format!("{label} has {} active rows ({}); fix the duplicate first", exact.len(), at.join(", ")));
        }
        if let Some(r) = exact.first() {
            let b = self.col_at(r.at.0, 2)?;
            if r.formula && !force && !is_formula(value) {
                let n = self.col(r.at.0, &b).expect("the column");
                return refuse("formula", format!("{label} is computed by a formula ({}); pass force to replace it", self.formula_at(r.at, n)));
            }
            let content = self.content(r.at.0, &def.ty, value, &label)?;
            ops.push(set_cell(&self.sheet_id(r.at.0), &self.row_id(r.at), &b, content));
            return Ok(());
        }
        let below: Vec<&Row> = rows.iter().filter(|r| r.path.len() > path.len() && r.path.starts_with(path)).collect();
        let schema = self.schema();
        if let FieldType::Struct(name) = &def.ty
            && let Some(subs) = schema.resolved().structs.get(name).filter(|_| !below.is_empty())
        {
            // Split into rows: each sub-field goes to its own row, as with struct sub-columns.
            if !matches!(value, Json::Null | Json::Obj(_)) || is_formula(value) {
                return bad(format!("{label} is split into rows (.{key}.…): write an object"));
            }
            if let Some((k, _)) = value.obj().into_iter().flat_map(Map::iter).find(|x| !subs.iter().any(|f| f.name == *x.0)) {
                return bad(format!("{label}: {name} has no field {k}"));
            }
            for sub in subs {
                let v = value.get(&sub.name).unwrap_or(&Json::Null);
                if !matches!(v, Json::Null) || below.iter().any(|r| r.path[path.len()] == sub.name) {
                    path.push(sub.name.clone());
                    self.singleton_field(ty, sub, path, v, force, rows, ops, missing)?;
                    path.pop();
                }
            }
            return Ok(());
        }
        if !matches!(value, Json::Null) {
            // With null there's no row, so nothing to clear.
            missing.push(New { path: path.clone(), ty: def.ty.clone(), value: value.clone(), label });
        }
        Ok(())
    }

    /// New field rows: after the last row of the singleton's block, or in a new block.
    fn new_field_rows(&mut self, ty: &str, pack: Option<&Str>, rows: Vec<New>) -> Answer<Vec<Op>> {
        let pack = pack.cloned().unwrap_or_else(|| self.root());
        let block = self.singleton_block(ty, &pack);
        let (n, after) = match block {
            Some((n, last)) => (n, Some(last)),
            None => {
                let n = self.singleton_sheet(ty, &pack)?;
                (n, self.last_used_row(n))
            }
        };
        let after = after.map(|r| self.row_id((n, r)));
        let ids = self.fresh(n, AxisKind::Row, rows.len() + block.is_none() as usize);
        let (a, b) = (self.col_at(n, 1)?, self.col_at(n, 2)?);
        let sheet = self.sheet_id(n);
        let mut ops = vec![Op::Insert { sheet: sheet.clone(), axis: AxisKind::Row, after, ids: ids.clone() }];
        let mut ids = ids.iter();
        if block.is_none() {
            ops.push(set_cell(&sheet, ids.next().expect("a row"), &a, text(ty)));
        }
        for (r, id) in rows.iter().zip(ids) {
            ops.push(set_cell(&sheet, id, &a, text(format!(".{}", r.path.join(".")))));
            let content = self.content(n, &r.ty, &r.value, &r.label)?;
            ops.push(set_cell(&sheet, id, &b, content));
        }
        Ok(ops)
    }

    /// The singleton's first active block in its pack, and its last header or field row.
    fn singleton_block(&self, ty: &str, pack: &str) -> Option<Place> {
        let schema = self.doc().schema.resolved();
        for (n, _) in self.sheets().filter(|x| x.1.kind == Kind::Data && *x.1.pack == *pack) {
            let Some(&a) = self.cols(n).first() else { continue };
            let mut last = None;
            for &row in self.rows(n) {
                let (v, formula) = self.cell((n, row), a);
                if formula || matches!(v, Scalar::Blank) {
                    continue;
                }
                let r = read_row(schema, &v.to_text().unwrap_or_default());
                match r.class {
                    RowClass::Entity(_) | RowClass::Header(_) if last.is_some() => break,
                    RowClass::Header(t) if *t == *ty && r.active => last = Some(row),
                    RowClass::Field(..) if last.is_some() => last = Some(row),
                    _ => {}
                }
            }
            if let Some(row) = last {
                return Some((n, row));
            }
        }
        None
    }

    /// Where a singleton's first block goes (see set_singleton).
    fn singleton_sheet(&mut self, ty: &str, pack: &Str) -> Answer<SheetN> {
        let data: Vec<(SheetN, Str)> = self.sheets().filter(|x| x.1.kind == Kind::Data && x.1.pack == *pack).map(|x| (x.0, x.1.name.clone())).collect();
        if let [(n, name)] = &data[..]
            && (**name == *ty || !self.doc().schema.resolved().types.contains_key(name))
        {
            return Ok(*n);
        }
        match data.iter().find(|x| *x.1 == *ty) {
            Some(x) => Ok(x.0),
            None => self.new_sheet(ty, pack),
        }
    }
}
