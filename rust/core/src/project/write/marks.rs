//! What overrides and translations remember of the value they were made over (§15.4), and rows
//! commented out or in along with the one that stands for their entity (§15.3).

use super::super::overrides::{Override, basis_of, main_row, replaces, source_text, value_basis};
use super::super::read::Entity;
use super::super::values::{FieldValue, parse_cell};
use super::super::version::{Answer, Reads};
use super::{Writer, text};
use crate::doc::{Format, Kind};
use crate::formula::book::SheetN;
use crate::formula::engine::Place;
use crate::formula::value::Scalar;
use crate::json::{Json, Map, Str};
use crate::op::Op;
use crate::resolve::{FieldType, RowClass, classify, sheet_layout};
use crate::share;
use indexmap::{IndexMap, IndexSet};
use std::collections::HashSet;

pub const BASIS: &str = "$basis";

/// A format with a basis, or with none; None where nothing's left of it.
pub fn with_basis(format: Option<&Format>, basis: Option<Str>) -> Option<Format> {
    let mut m = format.and_then(|f| Json::parse(f).ok()).and_then(|j| j.obj().cloned()).unwrap_or_default();
    match basis {
        Some(b) => m.set(BASIS, b.into()),
        None => m.remove(BASIS),
    }
    format_of(m)
}
pub fn format_of(m: Map) -> Option<Format> {
    (!m.is_empty()).then(|| share::format(&Json::from(m).to_string()).expect("its own JSON"))
}

type Cells = IndexSet<(Place, u32)>;

impl Writer {
    /// Commenting out an entity's main row comments out its override rows too, and bringing it back
    /// brings them back when they were all commented out with it. Rows the change itself comments
    /// out or in are left as it has them, and so is a lone override row.
    pub(super) fn along(&mut self, toggled: &[Place]) -> Answer<Vec<Op>> {
        let mut out = Vec::new();
        let mut seen: HashSet<(Str, Str)> = HashSet::new();
        for &p in toggled {
            let r = self.p.reads();
            let Some(rec) = r.h.rec(p).filter(|_| r.s(p.0).kind == Kind::Data) else { continue };
            let e = Self::who(&r, p, rec);
            let Some(id) = e.id.clone().filter(|id| seen.insert((e.ty.clone(), id.clone()))) else { continue };
            let mut rows = self.with_id(&id);
            rows.retain(|r| r.ty == e.ty);
            let others: Vec<_> = rows.iter().filter(|r| !toggled.contains(&r.place())).cloned().collect();
            if others.is_empty() {
                continue;
            }
            // Whether this row stands for the entity: its main row, were the rows it's weighed against live.
            let weighed = if e.active { rows } else { std::iter::once(e.clone()).chain(others.iter().filter(|r| r.active).cloned()).collect() };
            let schema = self.schema();
            let main = main_row(schema.resolved(), &weighed.iter().map(|r| (true, r.cond.as_deref())).collect::<Vec<_>>());
            if main.is_none_or(|i| weighed[i].place() != p) || (e.active && others.iter().any(|r| r.active)) {
                continue; // or it wasn't commented out whole
            }
            for r in others.iter().filter(|r| r.active != e.active) {
                let a = self.col_at(r.sheet, 1)?;
                out.push(self.write_cell(r, &a, text(if e.active { r.ty.to_string() } else { format!("#{}", r.ty) })));
            }
        }
        Ok(out)
    }

    /// The override cells these ops wrote (§15.4), each marked with what it replaces as the project
    /// is now: the value of its field's next wider override, or the field's own. Moves and
    /// other copies keep the marks they copy.
    pub(super) fn marks(&mut self, ops: &[Op]) -> Vec<Op> {
        let mut cells = Cells::new();
        for op in ops {
            if let Op::SetCell { sheet, row, col, hidden: false, .. } = op
                && let Some(n) = self.p.eng.book.find(sheet)
                && let (Some(r), Some(c)) = (self.s(n).rows.ids.find(row), self.col(n, col))
            {
                cells.insert(((n, r), c));
            }
        }
        cells.extend(std::mem::take(&mut self.confirming));
        if cells.is_empty() {
            return Vec::new();
        }
        let r = self.p.reads();
        let schema = r.v.schema;
        let mut out = Vec::new();
        let mut mark = |n: SheetN, row: u32, col: u32, basis: Option<Str>| {
            let s = r.s(n);
            let format = s.formats.get(row, col);
            let next = with_basis(format, basis);
            if next.as_ref() != format {
                out.push(Op::SetFormat { sheet: s.id.clone(), row: s.rows.id(row).into(), col: s.cols.id(col).into(), format: next, hidden: false });
            }
        };
        // An arm's changes (§15.6) remember the base value they replace.
        let mut arms: IndexSet<&Str> = IndexSet::new();
        arms.extend(cells.iter().map(|c| r.s(c.0.0)).filter(|s| s.kind == Kind::Arm).map(|s| &s.pack));
        for arm in arms {
            for reader in r.v.readers.iter().filter(|x| x.s.kind == Kind::Arm && x.s.pack == *arm) {
                for &row in reader.rows() {
                    let Some(e) = r.v.entity((reader.n, row)).filter(|e| e.active && !e.removed) else { continue };
                    let Some(id) = &e.id else { continue };
                    let Some(main) = base_row(&r, id, &e.ty.name).and_then(|p| r.v.entity(p)) else { continue };
                    for (i, entry) in e.fields.iter().enumerate() {
                        let Some(col) = e.shape.cols[i].first().and_then(|c| c.col.n).filter(|c| cells.contains(&((reader.n, row), *c))) else { continue };
                        let blank = entry.value.is_none() && !entry.formula;
                        mark(reader.n, row, col, (!blank).then(|| value_basis(main.fields[i].value.as_ref())));
                    }
                }
            }
        }
        if schema.dimensions.is_empty() {
            return out; // overrides need dimensions
        }
        let mut seen: HashSet<(Str, Str)> = HashSet::new(); // entities done
        for &(p, _) in &cells {
            let Some(e) = r.entity(p) else { continue };
            let Some(id) = e.id.clone().filter(|id| seen.insert((e.ty.name.clone(), id.clone()))) else { continue };
            // Its rows, as validation reads them: the main row's columns replace its values; an override row's cells what the others give.
            let mut main = e;
            let mut layers: Vec<Entity> = Vec::new();
            if main.cond.is_some() || r.h.with_id(&r.v, &id).len() > 1 {
                let mut rows = r.with_id(&id);
                rows.retain(|x| x.1.active && *r.h.ty(x.1) == main.ty.name);
                if let Some(i) = r.main(&rows) {
                    main = r.v.entity(rows[i].0).expect("its entity");
                }
                layers = rows.iter().filter(|x| x.0 != (main.sheet, main.row)).filter_map(|x| r.v.entity(x.0)).collect();
            }
            let reader = r.v.reader(main.sheet).expect("its sheet");
            let mut each = |o: &Override, list: &[Override]| {
                let (n, row) = (o.at.sheet, o.at.row);
                let Some(col) = o.at.col.as_ref().and_then(|c| r.s(n).cols.ids.find(c)).filter(|c| cells.contains(&((n, row), *c))) else { return };
                let blank = o.value.is_none() && !o.clears && o.error.is_none();
                let over: Option<&FieldValue> = replaces(list, o).map_or(main.fields[o.field].value.as_ref(), |w| w.value.as_ref());
                mark(n, row, col, (!blank).then(|| value_basis(over)));
            };
            let own = reader.overrides(&main);
            own.iter().for_each(|o| each(o, &own));
            let all = if layers.is_empty() { Vec::new() } else { reader.all_overrides(&r.v, &main, &layers) };
            all.iter().filter(|o| (o.at.sheet, o.at.row) != (main.sheet, main.row)).for_each(|o| each(o, &all));
        }
        out
    }

    /// Translations an edit of a sheet wrote (§15.4): each takes the base text its row has now as
    /// its basis, so it goes stale when that changes; one cleared loses its basis.
    pub(super) fn translation_marks(&self, n: SheetN, ops: &[Op]) -> Vec<Op> {
        let schema = self.schema();
        let schema = schema.resolved();
        let s = self.s(n);
        if schema.locale.is_none() || !s.layouts.values().any(|l| l.iter().any(|c| c.locale.is_some())) {
            return Vec::new();
        }
        let mut written: IndexMap<(u32, u32), ()> = IndexMap::new();
        for op in ops {
            if let Op::SetCell { sheet, row, col, hidden: false, .. } = op
                && *sheet == s.id
                && let (Some(r), Some(c)) = (s.rows.ids.find(row), s.cols.ids.find(col))
            {
                written.insert((r, c), ());
            }
        }
        let mut out = Vec::new();
        for (&(row, col), ()) in &written {
            if !s.rows.live(row) {
                continue;
            }
            let a = self.cell((n, row), self.cols(n)[0]).0;
            let RowClass::Entity(ty) = classify(schema, &a.to_text().unwrap_or_default()) else { continue };
            let Some(tr) = self.translation_columns(n, &ty).into_iter().find(|c| *c.col == *s.cols.id(col)) else { continue };
            let base = sheet_layout(schema, s, &ty).into_iter().find(|c| c.field == tr.field && c.path.is_empty() && c.index.is_none());
            let base = base.and_then(|c| s.cols.ids.find(&c.col)).and_then(|c| {
                let (v, formula) = self.cell((n, row), c);
                parse_cell(schema, &FieldType::Simple("string".into()), &v, formula)?.ok()
            });
            let blank = match self.cell((n, row), col).0 {
                Scalar::Blank => true,
                Scalar::Text(t) => t.is_empty(),
                _ => false,
            };
            let format = s.formats.get(row, col);
            let next = with_basis(format, (!blank).then(|| basis_of(&source_text(base.as_ref()))));
            if next.as_ref() != format {
                out.push(Op::SetFormat { sheet: s.id.clone(), row: s.rows.id(row).into(), col: s.cols.id(col).into(), format: next, hidden: false });
            }
        }
        out
    }
}

/// The main row among the base's active rows of an ID and type.
pub(super) fn base_row(r: &Reads, id: &str, ty: &str) -> Option<Place> {
    let mut rows = r.with_id(id);
    rows.retain(|x| x.1.active && **r.h.ty(x.1) == *ty);
    r.main(&rows).map(|i| rows[i].0)
}
