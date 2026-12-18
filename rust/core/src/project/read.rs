//! A sheet's rows as entities and singletons' fields (DESIGN §6.2 to §6.4; core's
//! project/project.ts, layout.ts and translations.ts). Reading changes nothing, so rows may be
//! read on many threads at once.

use super::condition::Condition;
use super::values::{FieldValue, error_text, parse_cell, put};
use super::{At, Issue};
use crate::doc::{Kind, LayoutColumn, Sheet};
use crate::formula::book::SheetN;
use crate::formula::engine::{Key, Sheets};
use crate::formula::js;
use crate::formula::value::{Scalar, format_number};
use crate::grid::Slot;
use crate::json::{Json, Str};
use crate::resolve::{Field, FieldType, Resolved, RowClass, Type, mistake, read_row, sheet_layout};
use crate::text::js_trim;
use std::collections::{BTreeMap, HashMap};
use std::sync::OnceLock;

/// A column by its ID, and by number (None: one the sheet doesn't have, which reads as blank).
#[derive(Clone, Debug)]
pub struct Col {
    pub id: Str,
    pub n: Option<u32>,
}
/// A column of a field's own.
pub struct FieldCol<'e> {
    pub col: Col,
    pub index: Option<u32>,
    /// For a split struct's, the sub-fields it's of, outermost first; None if the struct has no such field now.
    path: Option<Vec<&'e Field>>,
}
impl FieldCol<'_> {
    fn whole(&self) -> bool {
        self.index.is_none() && self.path.as_ref().is_some_and(Vec::is_empty)
    }
}
pub struct TranslationCol<'e> {
    /// The field's place among its type's.
    pub field: usize,
    pub def: &'e Field,
    pub locale: Str,
    pub col: Col,
}
pub struct OverrideCol<'e> {
    pub field: usize,
    pub def: &'e Field,
    /// As written: `ios clientVersion>=1.4`.
    pub text: Str,
    pub condition: Condition,
    pub col: Col,
}

/// Which columns hold a type's fields on a sheet: the same for each of its entities there.
pub struct Shape<'e> {
    pub ty: &'e Type,
    /// Each of the type's fields' own columns, none for one the sheet has no column for.
    pub cols: Vec<Vec<FieldCol<'e>>>,
    pub translations: Vec<TranslationCol<'e>>,
    pub overrides: Vec<OverrideCol<'e>>,
}

/// Whether a field can have a column for a locale.
pub fn translates(schema: &Resolved, f: &Field, locale: &str) -> bool {
    f.ty.translatable() && schema.locale.as_ref().is_some_and(|l| l.others.iter().any(|o| **o == *locale))
}

impl<'e> Shape<'e> {
    pub fn new(schema: &'e Resolved, s: &'e Sheet, ty: &'e Type) -> Shape<'e> {
        let col = |id: &Str| Col { id: id.clone(), n: s.cols.ids.find(id) };
        let mut by: HashMap<Str, Vec<FieldCol>> = HashMap::new();
        for c in sheet_layout(schema, s, &ty.name) {
            let path = ty.field(&c.field).and_then(|f| sub_fields(schema, f, &c.path));
            by.entry(c.field).or_default().push(FieldCol { col: col(&c.col), index: c.index, path });
        }
        // Two fields with one ID (a mistake in the schema) have the same columns.
        let cols = ty.fields.iter().map(|f| by.get(&f.id).map_or(Vec::new(), |l| l.iter().map(|c| FieldCol { col: c.col.clone(), index: c.index, path: c.path.clone() }).collect())).collect();
        let mut out = Shape { ty, cols, translations: Vec::new(), overrides: Vec::new() };
        for c in s.layouts.get(&ty.name).into_iter().flat_map(|l| l.iter()).filter(|c| !s.cols.dead_id(&c.col)) {
            let Some(field) = ty.fields.iter().position(|f| f.id == c.field) else { continue };
            let def = &ty.fields[field];
            if let Some(locale) = c.locale.as_ref().filter(|l| translates(schema, def, l)) {
                out.translations.push(TranslationCol { field, def, locale: locale.clone(), col: col(&c.col) });
            }
            if let Some(Ok(condition)) = c.condition.as_ref().map(|t| Condition::parse(schema, t))
                && !condition.everywhere()
            {
                out.overrides.push(OverrideCol { field, def, text: condition.text(schema).into(), condition, col: col(&c.col) });
            }
        }
        out
    }
}

/// The definitions along a struct path of field IDs.
pub fn sub_fields<'e>(schema: &'e Resolved, top: &'e Field, path: &[Str]) -> Option<Vec<&'e Field>> {
    let mut def = top;
    path.iter()
        .map(|id| {
            let FieldType::Struct(s) = &def.ty else { return None };
            def = schema.structs.get(s)?.iter().find(|f| f.id == *id)?;
            Some(def)
        })
        .collect()
}

/// A column of a layout as it's written: `cooldown`, `price.amount`, `projectiles[0]`, `damage@ios`.
pub fn column_spec(schema: &Resolved, ty: &Type, c: &LayoutColumn) -> Option<String> {
    let top = ty.field(&c.field)?;
    let mut out = top.name.to_string();
    let mut n = c.path.len();
    let path = loop {
        match sub_fields(schema, top, &c.path[..n]) {
            Some(p) => break p,
            None => n -= 1,
        }
    };
    path.iter().for_each(|f| out.push_str(&format!(".{}", f.name)));
    match (c.locale.as_ref().or(c.condition.as_ref()), c.index) {
        (Some(x), _) => out.push_str(&format!("@{x}")),
        (None, Some(i)) => out.push_str(&format!("[{i}]")),
        _ => {}
    }
    Some(out)
}

/// A field of an entity, as read.
#[derive(Clone, Debug, Default)]
pub struct Entry {
    /// None when its cells are blank, or don't parse.
    pub value: Option<FieldValue>,
    /// Any of its cells holds a formula.
    pub formula: bool,
    /// A cell doesn't parse (said already), so having no value isn't being blank.
    pub invalid: bool,
}

pub struct Entity<'e> {
    pub ty: &'e Type,
    /// None when column B is blank or isn't text. On an override row (`s3@clientVersion>=1.4`, §15.3), the part before the @.
    pub id: Option<Str>,
    /// On an override row, its condition as written: the row is a layer of its entity, not one of its own.
    pub cond: Option<Str>,
    /// An arm's `-Weapon` row (§15.6).
    pub removed: bool,
    pub active: bool,
    pub sheet: SheetN,
    pub row: u32,
    pub shape: &'e Shape<'e>,
    /// For each of its type's fields.
    pub fields: Vec<Entry>,
}
impl Entity<'_> {
    pub fn at(&self) -> At {
        At { sheet: self.sheet, row: self.row, col: None }
    }
    pub fn cell(&self, col: &Str) -> At {
        At { sheet: self.sheet, row: self.row, col: Some(col.clone()) }
    }
    /// The first of a field's cells; the row, if it has none.
    pub fn field_at(&self, i: usize) -> At {
        self.shape.cols[i].first().map_or_else(|| self.at(), |c| self.cell(&c.col.id))
    }
    pub fn has(&self, i: usize) -> bool {
        !self.shape.cols[i].is_empty()
    }
}

pub struct SingletonEntry {
    pub ty: Str,
    /// Field name, then struct sub-fields.
    pub path: Vec<Str>,
    pub field: Field,
    pub sheet: SheetN,
    pub row: u32,
    pub active: bool,
    pub qualified: bool,
    pub entry: Entry,
}

/// A row, as far as it can be read without those around it.
pub enum Row<'e> {
    Nothing,
    Issue(Issue),
    /// A singleton block's.
    Header(Str, bool),
    Entity(Entity<'e>, Vec<Issue>),
    /// A singleton's field: its type (None: the block's it's in), path, and whether it's active.
    Field(Option<Str>, Vec<Str>, bool),
}

/// Reads one sheet.
pub struct Reader<'e> {
    pub sheets: &'e Sheets,
    pub schema: &'e Resolved,
    pub n: SheetN,
    pub s: &'e Sheet,
    /// Columns A and B.
    pub a: Option<Col>,
    pub b: Option<Col>,
    /// By the type's place in the schema, made when first asked for.
    shapes: OnceLock<Box<[OnceLock<Shape<'e>>]>>,
}

/// What a translation says, and what it was made from.
pub struct Translation<'s> {
    pub of: &'s TranslationCol<'s>,
    /// None where the cell is blank (no translation: the fallback shows).
    pub text: Option<String>,
    /// Its cell holds a formula.
    pub formula: bool,
    /// A formula's error.
    pub error: Option<String>,
    pub basis: Option<Str>,
}

impl<'e> Reader<'e> {
    pub fn new(sheets: &'e Sheets, schema: &'e Resolved, n: SheetN) -> Reader<'e> {
        let s = sheets.book.sheet(&sheets.doc, n);
        let mut live = s.cols.iter_live().map(|c| Col { id: s.cols.id(c).into(), n: Some(c) });
        Reader { sheets, schema, n, s, a: live.next(), b: live.next(), shapes: OnceLock::new() }
    }
    /// The live rows, from the top: none on a sheet with no columns.
    pub fn rows(&self) -> &'e [u32] {
        if self.a.is_none() { &[] } else { self.sheets.book.rows(&self.sheets.doc, self.n).live() }
    }
    /// A type's columns here; its place is its place in the schema.
    pub fn shape(&self, ty: usize) -> &Shape<'e> {
        let all = self.shapes.get_or_init(|| std::iter::repeat_with(OnceLock::new).take(self.schema.types.len()).collect());
        all[ty].get_or_init(|| Shape::new(self.schema, self.s, &self.schema.types[ty]))
    }

    /// A cell's value, and whether it holds a formula.
    pub fn cell(&self, row: u32, col: &Col) -> (Scalar, bool) {
        let Some(c) = col.n else { return (Scalar::Blank, false) };
        let k = Key::new(self.n, row, c);
        (self.sheets.value(k), matches!(self.s.cells.get(row, c), Some(Slot::Formula(..) | Slot::Bad(_))))
    }
    /// What a cell's translation or override remembers of the value it was made over (§15.4), from its format.
    pub fn basis(&self, row: u32, col: &Col) -> Option<Str> {
        let f = self.s.formats.get(row, col.n?)?;
        if !f.contains("\"$basis\"") {
            return None;
        }
        Json::parse(f).ok()?.text("$basis").cloned()
    }

    pub fn read(&self, row: u32) -> Row<'_> {
        let Some(a) = &self.a else { return Row::Nothing };
        let (v, formula) = self.cell(row, a);
        let issue = |code, message: String| Row::Issue(Issue::error(code, message, At { sheet: self.n, row, col: Some(a.id.clone()) }));
        if formula {
            return issue("row.formula-type", "Column A holds the row type and can't be a formula".into());
        }
        let text: Str = match v {
            Scalar::Blank => return Row::Nothing,
            Scalar::Text(t) => t,
            Scalar::Num(n) => js::show(n).into(),
            Scalar::Bool(b) => b.to_string().into(),
            Scalar::Bad(e) => e.code.text().into(),
        };
        let r = read_row(self.schema, &text);
        match r.class {
            RowClass::Nothing => Row::Nothing,
            RowClass::Mistake => issue("row.unknown-type", mistake(self.schema, &text)),
            RowClass::Header(t) => Row::Header(t, r.active),
            RowClass::Field(t, path) => Row::Field(t, path, r.active),
            RowClass::Entity(t) if r.removed && self.s.kind != Kind::Arm => {
                issue("row.removed", format!("{text} removes an entity in an experiment's arm (§15.6): only an arm's sheets can have it. Write {t}, or #{t} to comment it out"))
            }
            RowClass::Entity(t) => {
                let mut issues = Vec::new();
                let mut e = self.entity(row, self.schema.types.get_index_of(&t).expect("a type"), r.active, &mut issues);
                e.removed = r.removed;
                Row::Entity(e, issues)
            }
        }
    }

    fn entity(&self, row: u32, ty: usize, active: bool, issues: &mut Vec<Issue>) -> Entity<'_> {
        let shape = self.shape(ty);
        let t = shape.ty;
        let mut id: Option<Str> = None;
        let mut say = |code, message: String, b: &Col| {
            if active {
                issues.push(Issue::error(code, message, At { sheet: self.n, row, col: Some(b.id.clone()) }));
            }
        };
        let b = self.b.as_ref().map(|b| (self.cell(row, b).0, b));
        if t.auto {
            // Automatic IDs (§5.2): hidden, from the sheet and row; column B stays blank.
            id = Some(format!("~{}.{}", self.s.id, self.s.rows.id(row)).into());
            if let Some((_, b)) = b.filter(|(v, _)| !blank(v)) {
                say("id.auto", format!("{} IDs are automatic: clear this cell (nothing can refer to a {})", t.name, t.name), b);
            }
        } else if let Some((v, b)) = b {
            let name = |shown: String, kind: &str| format!("IDs are text, not {kind}: name it {}_{shown}, or type '{shown} to keep it as text", t.name.to_lowercase());
            match v {
                Scalar::Bad(e) => say("id.error", format!("The ID formula fails: {}", error_text(&e)), b),
                Scalar::Num(n) => say("id.not-text", name(format_number(n), "numbers"), b),
                Scalar::Bool(x) => say("id.not-text", name(x.to_string(), "TRUE/FALSE"), b),
                Scalar::Text(x) if !x.is_empty() => id = Some(x),
                _ => {}
            }
        }
        let fields = t.fields.iter().zip(&shape.cols).map(|(f, cols)| if cols.is_empty() { Entry::default() } else { self.field(row, f, cols, active, issues) }).collect();
        // An override row (§15.3): its ID, @, and where it holds.
        let mut cond = None;
        if let Some((i, c)) = id.as_ref().and_then(|x| x.split_once('@')) {
            cond = Some(js_trim(c).into());
            id = Some(js_trim(i).into());
        }
        Entity { ty: t, id, cond, removed: false, active, sheet: self.n, row, shape, fields }
    }

    /// A field from its columns: one whole, a split struct's, or a list's, spread.
    fn field(&self, row: u32, f: &Field, cols: &[FieldCol], active: bool, issues: &mut Vec<Issue>) -> Entry {
        let mut out = Entry::default();
        let mut bad = false;
        let mut cell = |col: &Col, ty: &FieldType, out: &mut Entry, issues: &mut Vec<Issue>| -> Option<FieldValue> {
            let (v, formula) = self.cell(row, col);
            out.formula |= formula;
            match parse_cell(self.schema, ty, &v, formula)? {
                Ok(v) => Some(v),
                Err(m) => {
                    out.invalid = true;
                    bad = true;
                    if active {
                        issues.push(Issue::error("cell.parse", format!("{}: {m}", f.name), At { sheet: self.n, row, col: Some(col.id.clone()) }));
                    }
                    None
                }
            }
        };
        if let Some(c) = cols.iter().find(|c| c.whole()) {
            out.value = cell(&c.col, &f.ty, &mut out, issues);
            return out;
        }
        if cols[0].index.is_some() {
            // Repeated columns (§6.4): blanks at the end are passed over; one before a filled one is an error.
            let FieldType::List(of) = &f.ty else { return out };
            let mut sorted: Vec<&FieldCol> = cols.iter().collect();
            sorted.sort_by_key(|c| c.index);
            let mut items = BTreeMap::new();
            for c in &sorted {
                let i = c.index.unwrap_or(0);
                match cell(&c.col, of, &mut out, issues) {
                    Some(v) => drop(items.insert(i, v)),
                    None => drop(items.remove(&i)),
                }
            }
            let gap = items.keys().zip(0..).find(|(k, i)| **k != *i).map(|x| x.1);
            if let Some(gap) = gap {
                out.invalid = true;
                if !bad && active {
                    let c = sorted.iter().find(|c| c.index == Some(gap)).unwrap_or(&sorted[0]);
                    issues.push(Issue::error("cell.list-gap", format!("{}[{gap}] is blank but a later column is filled", f.name), At { sheet: self.n, row, col: Some(c.col.id.clone()) }));
                }
            } else if !bad && !items.is_empty() {
                out.value = Some(FieldValue::List(items.into_values().collect()));
            }
            return out;
        }
        // A split struct's columns (§5.6): the object from its parts.
        let mut obj: Vec<(Str, FieldValue)> = Vec::new();
        for c in cols {
            let Some((last, before)) = c.path.as_ref().and_then(|p| p.split_last()) else { continue };
            let Some(v) = cell(&c.col, &last.ty, &mut out, issues) else { continue };
            let mut o = &mut obj;
            for d in before {
                if !o.iter().any(|x| x.0 == d.name) {
                    o.push((d.name.clone(), FieldValue::Object(Vec::new())));
                }
                let Some(FieldValue::Object(inner)) = o.iter_mut().find(|x| x.0 == d.name).map(|x| &mut x.1) else { unreachable!("a struct's value") };
                o = inner;
            }
            put(o, &last.name, v);
        }
        if !obj.is_empty() && !bad {
            out.value = Some(FieldValue::Object(obj));
        }
        out
    }

    /// The translations on a row (§15.5), in column order.
    pub fn translations<'s>(&self, row: u32, shape: &'s Shape<'s>) -> impl Iterator<Item = Translation<'s>> {
        shape.translations.iter().map(move |of| {
            let (v, formula) = self.cell(row, &of.col);
            let (mut text, mut error) = (None, None);
            match v {
                Scalar::Bad(e) => error = Some(error_text(&e)),
                Scalar::Num(n) => text = Some(js::show(n)),
                Scalar::Bool(b) => text = Some(b.to_string()),
                Scalar::Text(t) if !t.is_empty() => text = Some(t.to_string()),
                _ => {}
            }
            Translation { of, basis: if text.is_some() { self.basis(row, &of.col) } else { None }, text, formula, error }
        })
    }

    /// The sheet's singletons' fields (§6.2), and what's wrong with where they are.
    pub fn singletons(&self) -> (Vec<SingletonEntry>, Vec<Issue>) {
        let (mut out, mut issues) = (Vec::new(), Vec::new());
        let Some(a) = &self.a else { return (out, issues) };
        let mut block: Option<(Str, bool)> = None;
        // Column A says what a row is, and most rows are like the one before: entities' fields aren't read for this.
        let mut last: (Str, Option<crate::resolve::Row>) = ("".into(), None);
        for &row in self.rows() {
            let (v, formula) = self.cell(row, a);
            let Scalar::Text(text) = v else { continue };
            if formula {
                continue;
            }
            if last.1.is_none() || last.0 != text {
                last = (text.clone(), Some(read_row(self.schema, &text)));
            }
            let r = last.1.as_ref().expect("just read");
            match &r.class {
                RowClass::Entity(_) if !r.removed => block = None,
                RowClass::Header(t) => block = Some((t.clone(), r.active)),
                RowClass::Field(of, path) => {
                    let at = At { sheet: self.n, row, col: Some(a.id.clone()) };
                    let (ty, active) = match (of, &block) {
                        (Some(t), _) => (t.clone(), r.active),
                        (None, Some((t, on))) => (t.clone(), r.active && *on),
                        (None, None) => {
                            let p = path.join(".");
                            issues.push(Issue::error("row.field-outside-block", format!("\".{p}\" isn't inside a singleton block: add a header row naming the singleton, or write Type.{p}"), at));
                            continue;
                        }
                    };
                    match field_at(self.schema, &self.schema.types[&ty], path) {
                        Err(m) if active => issues.push(Issue::error("row.unknown-field", m, at)),
                        Err(_) => {}
                        Ok(field) => {
                            let entry = self.singleton_value(row, field, path, active, &mut issues);
                            out.push(SingletonEntry { ty, path: path.clone(), field: field.clone(), sheet: self.n, row, active, qualified: of.is_some(), entry });
                        }
                    }
                }
                _ => {}
            }
        }
        (out, issues)
    }
    fn singleton_value(&self, row: u32, field: &Field, path: &[Str], active: bool, issues: &mut Vec<Issue>) -> Entry {
        let mut out = Entry::default();
        let Some(b) = &self.b else { return out };
        let (v, formula) = self.cell(row, b);
        out.formula = formula;
        match parse_cell(self.schema, &field.ty, &v, formula) {
            Some(Ok(v)) => out.value = Some(v),
            Some(Err(m)) => {
                out.invalid = true;
                if active {
                    issues.push(Issue::error("cell.parse", format!("{}: {m}", path.join(".")), At { sheet: self.n, row, col: Some(b.id.clone()) }));
                }
            }
            None => {}
        }
        out
    }
}

pub fn blank(v: &Scalar) -> bool {
    match v {
        Scalar::Blank => true,
        Scalar::Text(t) => t.is_empty(),
        _ => false,
    }
}

/// The field a singleton's path names, or what's wrong with it.
fn field_at<'e>(schema: &'e Resolved, ty: &'e Type, path: &[Str]) -> Result<&'e Field, String> {
    let mut def = ty.named(&path[0]).ok_or_else(|| format!("{} has no field \"{}\"", ty.name, path[0]))?;
    for name in &path[1..] {
        let FieldType::Struct(s) = &def.ty else { return Err(format!("\"{}\" isn't a struct, so it has no \"{name}\"", def.name)) };
        let Some(fields) = schema.structs.get(s) else { return Err(format!("\"{}\" isn't a struct, so it has no \"{name}\"", def.name)) };
        def = fields.iter().find(|f| f.name == *name).ok_or_else(|| format!("{s} has no field \"{name}\""))?;
    }
    Ok(def)
}
