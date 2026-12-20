//! New projects from text (core's project/load.ts): a project definition (packs, sheets, rows
//! of cell inputs, as `project.yaml` has them, parsed), or the rows form, read a line at a time,
//! for imports too large for YAML (DESIGN §12.4). The schema comes parsed, as the document has it.
//!
//! The document is built directly, not through the formula engine: structure as ops, cells put
//! in place. A row or column's ID is its position (`s1r4`), as a project made one edit at a
//! time would give it.

use crate::apply::apply;
use crate::doc::{AxisKind, Content, Doc, Kind, LayoutColumn};
use crate::formula::bind::{Appends, parse_input};
use crate::formula::book::{Book, SheetN, pack_by_name, root};
use crate::formula::js;
use crate::json::{Json, Str};
use crate::obj;
use crate::op::Op;
use crate::resolve::{FieldType, Resolved, Type};
use crate::text::js_trim;
use super::write::columns::{is_locale, read_override, translation_problem};
use indexmap::IndexSet;
use std::sync::Arc;

type Fails<T> = Result<T, String>;

/// A document being built.
struct Builder {
    doc: Doc,
    book: Book,
    /// Formulas wait until every sheet is there (the rows form), or are bound as they come.
    late: bool,
    formulas: Vec<(SheetN, u32, u32, String)>,
}

impl Builder {
    fn new(schema: &Json, late: bool) -> Fails<Builder> {
        let doc = Doc::header(&obj! {"format": "sapwood-doc", "version": 3, "schema": schema.clone(), "packs": vec![obj! {"id": "root", "name": "root", "parent": Json::Null}], "experiments": Vec::<Json>::new()})?;
        let book = Book::new(&doc);
        Ok(Builder { doc, book, late, formulas: Vec::new() })
    }
    fn op(&mut self, op: Op) -> Fails<()> {
        apply(&mut self.doc, &op).map_err(|f| f.message().to_string())?;
        Ok(())
    }

    fn add_pack(&mut self, name: &str, parent: Str) -> Fails<()> {
        let mut id: Str = name.into();
        let mut n = 1;
        while self.doc.packs.contains_key(&id) {
            id = format!("p{n}").into();
            n += 1;
        }
        self.op(Op::CreatePack { pack: id, name: name.into(), parent, after: None })
    }
    fn add_sheet(&mut self, name: &str, pack: Str, kind: Kind) -> Fails<SheetN> {
        let id = self.book.fresh_sheet(&self.doc);
        self.op(Op::CreateSheet { sheet: id.clone(), name: name.into(), pack, kind, after: None, contents: None })?;
        self.book.sheets_changed(&self.doc);
        Ok(self.book.find(&id).expect("the sheet"))
    }
    fn len(&self, n: SheetN, axis: AxisKind) -> usize {
        self.book.sheet(&self.doc, n).axis(axis).live_len()
    }
    /// The sheet with at least `count` rows or columns: those it lacks are added at its end.
    fn grow(&mut self, n: SheetN, axis: AxisKind, count: usize) -> Fails<()> {
        let have = self.len(n, axis);
        if count <= have {
            return Ok(());
        }
        let s = self.book.sheet(&self.doc, n).clone();
        let a = s.axis(axis);
        let after = a.iter().last().map(|x| Str::from(a.id(x)));
        let c = if axis == AxisKind::Row { 'r' } else { 'c' };
        let ids = (have + 1..=count).map(|i| Str::from(format!("{}{c}{i}", s.id))).collect();
        self.op(Op::Insert { sheet: s.id.clone(), axis, after, ids })?;
        self.book.moved(n, axis);
        Ok(())
    }
    fn id_at(&self, n: SheetN, axis: AxisKind, pos: usize) -> Str {
        let s = self.book.sheet(&self.doc, n);
        let a = s.axis(axis);
        a.id(a.iter().filter(|x| !a.dead(*x)).nth(pos - 1).expect("a line there")).into()
    }

    /// Columns from C for a type, as specs (Project.setLayout).
    fn set_layout(&mut self, n: SheetN, ty: &str, specs: &[Json]) -> Fails<()> {
        let schema = self.doc.schema.clone();
        let schema = schema.resolved();
        let Some(t) = schema.types.get(ty) else { return Err(format!("Unknown type {ty}")) };
        let specs: Vec<String> = specs.iter().map(|s| s.str().map_or_else(|| s.to_string(), |s| s.to_string())).collect();
        if !specs.is_empty() {
            self.grow(n, AxisKind::Col, 2 + specs.len())?;
        }
        let cols: Vec<Str> = (0..specs.len()).map(|i| self.id_at(n, AxisKind::Col, 3 + i)).collect();
        let (layout, errors) = build_layout(schema, t, &specs, &cols);
        if !errors.is_empty() {
            return Err(errors.join("; "));
        }
        let sheet = self.book.id(n).clone();
        self.op(Op::SetLayout { sheet, ty: ty.into(), layout: Some(Arc::new(layout)) })
    }

    /// A cell's input, put in place; a formula's bound now, or once every sheet is there.
    fn put(&mut self, n: SheetN, row: usize, col: usize, input: String) -> Fails<()> {
        if input.is_empty() {
            return Ok(());
        }
        let (r, c) = (self.book.rows(&self.doc, n).live()[row - 1], self.book.cols(&self.doc, n).live()[col - 1]);
        if self.late && input.len() > 1 && input.starts_with('=') {
            self.formulas.push((n, r, c, input));
            return Ok(());
        }
        self.parse(n, r, c, &input)
    }
    fn parse(&mut self, n: SheetN, r: u32, c: u32, input: &str) -> Fails<()> {
        let mut appends: Appends = Vec::new();
        let content = parse_input(input, &self.doc, &mut self.book, n, &mut appends);
        self.set(n, r, c, content.as_ref())?;
        for (m, axis, ids) in appends {
            let s = self.book.sheet(&self.doc, m).clone();
            let a = s.axis(axis);
            let after = a.iter().last().map(|x| Str::from(a.id(x)));
            self.op(Op::Insert { sheet: s.id.clone(), axis, after, ids })?;
            self.book.moved(m, axis);
        }
        Ok(())
    }
    fn set(&mut self, n: SheetN, r: u32, c: u32, content: Option<&Content>) -> Fails<()> {
        let id = self.book.id(n).clone();
        let s = self.doc.sheets.get_mut(&id).expect("the sheet");
        Arc::make_mut(s).set_content(r, c, content)
    }

    fn finish(mut self) -> Fails<Doc> {
        for (n, r, c, input) in std::mem::take(&mut self.formulas) {
            self.parse(n, r, c, &input)?;
        }
        Ok(self.doc)
    }
}

/// A cell of a definition as it would be typed: numbers and booleans as they'd be typed, a list
/// or map as JSON, as a list or struct cell holds it.
fn input(v: &Json) -> String {
    match v {
        Json::Null => String::new(),
        Json::Num(n) => js::show(if n.fract() == 0.0 || !n.is_finite() { *n } else { js::precise(*n, 15) }),
        Json::Bool(b) => (if *b { "TRUE" } else { "FALSE" }).into(),
        Json::Str(s) => s.to_string(),
        _ => v.to_string(),
    }
}

/// A sheet's kind, `data` when it's not given.
fn kind(j: &Json) -> Fails<Kind> {
    match j.text("kind") {
        None => Ok(Kind::Data),
        Some(k) => Kind::parse(k).ok_or_else(|| format!("No sheet kind {k}")),
    }
}

fn layouts(b: &mut Builder, n: SheetN, sheet: &Json) -> Fails<()> {
    for (ty, specs) in sheet.get("layouts").and_then(Json::obj).into_iter().flat_map(|m| m.iter()) {
        b.set_layout(n, ty, specs.arr().map_or(&[][..], |v| &v[..]))?;
    }
    Ok(())
}

/// A project from its definition (core's loadProject): `{packs?, sheets: [{name, pack?, kind?,
/// layouts?, rows}]}`, as `project.yaml` has it. A sheet's rows and columns go as far as its last
/// cell with something in it.
pub fn load(schema: &Json, def: &Json) -> Fails<Doc> {
    let mut b = Builder::new(schema, false)?;
    let root = root(&b.doc);
    for p in def.get("packs").and_then(Json::arr).into_iter().flatten() {
        let name = p.text("name").ok_or("A pack needs a name")?.clone();
        b.add_pack(&name, p.text("parent").cloned().unwrap_or_else(|| root.clone()))?;
    }
    for s in def.get("sheets").and_then(Json::arr).into_iter().flatten() {
        let name = s.text("name").ok_or("A sheet needs a name")?.clone();
        let n = b.add_sheet(&name, s.text("pack").cloned().unwrap_or_else(|| root.clone()), kind(s)?)?;
        layouts(&mut b, n, s)?;
        for (i, row) in s.get("rows").and_then(Json::arr).into_iter().flatten().enumerate() {
            for (j, v) in row.arr().into_iter().flatten().enumerate() {
                let text = input(v);
                if text.is_empty() {
                    continue;
                }
                b.grow(n, AxisKind::Row, i + 1)?;
                b.grow(n, AxisKind::Col, j + 1)?;
                b.put(n, i + 1, j + 1, text)?;
            }
        }
    }
    b.finish()
}

/// A project in the rows form (core's docFromRowLines), a line at a time:
///
/// ```text
/// {"format":"sapwood-rows","packs":[{"name":"dlc","parent":"root"}]}   first; packs optional
/// {"sheet":"Weapons","pack":"dlc","kind":"data","layouts":{"Weapon":["C","D"]}}   a sheet; then
/// ["Weapon","blaster",10,"=C1*2"]                                       its rows, from row 1
/// ```
///
/// A sheet has as many rows as are given and as many columns as its longest row. Formulas are
/// bound once every sheet is there, so they may name sheets that come later.
pub struct Rows {
    b: Builder,
    header: bool,
    line: usize,
    sheet: Option<(SheetN, Vec<Json>)>,
}

impl Rows {
    pub fn new(schema: &Json) -> Fails<Rows> {
        Ok(Rows { b: Builder::new(schema, true)?, header: false, line: 0, sheet: None })
    }

    pub fn line(&mut self, raw: &str) -> Fails<()> {
        self.line += 1;
        let n = self.line;
        let text = js_trim(raw);
        if text.is_empty() {
            return Ok(());
        }
        let j = Json::parse(text).map_err(|m| format!("Line {n}: {m}"))?;
        if !self.header {
            if j.text("format").map(|f| &**f) != Some("sapwood-rows") {
                return Err("Line 1: expected {\"format\":\"sapwood-rows\", …}".into());
            }
            let root = root(&self.b.doc);
            for p in j.get("packs").and_then(Json::arr).into_iter().flatten() {
                let name = p.text("name").ok_or_else(|| format!("Line {n}: a pack needs a name"))?.clone();
                let parent = match p.text("parent") {
                    None => root.clone(),
                    Some(x) => pack_by_name(&self.b.doc, x).unwrap_or_else(|| x.clone()),
                };
                self.b.add_pack(&name, parent)?;
            }
            self.header = true;
        } else if let Json::Arr(row) = &j {
            let Some((_, rows)) = &mut self.sheet else { return Err(format!("Line {n}: a row before any sheet")) };
            rows.push(Json::Arr(row.clone()));
        } else if let Some(name) = j.text("sheet").cloned() {
            self.flush()?;
            let pack = match j.text("pack") {
                None => root(&self.b.doc),
                Some(p) => pack_by_name(&self.b.doc, p).ok_or_else(|| format!("Line {n}: no pack {p}"))?,
            };
            let s = self.b.add_sheet(&name, pack, kind(&j)?)?;
            layouts(&mut self.b, s, &j)?;
            self.sheet = Some((s, Vec::new()));
        } else {
            return Err(format!("Line {n}: expected a row (a JSON list) or a sheet ({{\"sheet\": name, …}})"));
        }
        Ok(())
    }

    fn flush(&mut self) -> Fails<()> {
        let Some((n, rows)) = self.sheet.take() else { return Ok(()) };
        let width = rows.iter().map(|r| r.arr().map_or(0, Vec::len)).max().unwrap_or(0);
        if rows.is_empty() || width == 0 {
            return Ok(());
        }
        self.b.grow(n, AxisKind::Row, rows.len())?;
        self.b.grow(n, AxisKind::Col, width)?;
        for (i, row) in rows.iter().enumerate() {
            for (j, v) in row.arr().into_iter().flatten().enumerate() {
                self.b.put(n, i + 1, j + 1, input(v))?;
            }
        }
        Ok(())
    }

    pub fn finish(mut self) -> Fails<Doc> {
        self.flush()?;
        if !self.header {
            return Err("Not a project in rows: it's empty".into());
        }
        self.b.finish()
    }
}

/// Column specs, as people write them (`cooldown`, `price.amount`, `projectiles[0]`,
/// `name@fr`, `damage@ios`), as a layout against field IDs, for columns `cols` (C, D, …); and
/// what's wrong with them (core's buildLayout).
pub fn build_layout(schema: &Resolved, t: &Type, specs: &[String], cols: &[Str]) -> (Vec<LayoutColumn>, Vec<String>) {
    let mut layout: Vec<LayoutColumn> = Vec::new();
    let mut errors = Vec::new();
    let mut seen = IndexSet::new();
    let column = |col: &Str, field: &Str| LayoutColumn { col: col.clone(), field: field.clone(), path: Vec::new(), index: None, locale: None, condition: None };
    for (i, spec) in specs.iter().enumerate() {
        if spec.is_empty() {
            continue;
        }
        let Some(col) = cols.get(i) else { continue };
        let Some(m) = read_spec(js_trim(spec)) else {
            errors.push(format!("\"{spec}\" isn't a column: write field, field.sub, field[0], field@locale or field@condition"));
            continue;
        };
        let Some(top) = t.named(m.name) else {
            errors.push(format!("{} has no field \"{}\"", t.name, m.name));
            continue;
        };
        let (name, split) = (m.name, !m.rest.is_empty() || m.index.is_some());
        if let Some(after) = m.after {
            if !is_locale(schema, top, after) {
                if split {
                    errors.push(format!("\"{spec}\": an override is of a whole field, such as {name}@{after}"));
                    continue;
                }
                match read_override(schema, top, after) {
                    Err(e) => errors.push(format!("{name}@{}: {e}", js_trim(after))),
                    Ok((text, _)) => {
                        if !seen.insert(format!("{}@{text}", top.id)) {
                            errors.push(format!("\"{spec}\" appears twice"));
                        } else {
                            layout.push(LayoutColumn { condition: Some(text.into()), ..column(col, &top.id) });
                        }
                    }
                }
                continue;
            }
            if split {
                errors.push(format!("\"{spec}\": a translation is of a whole field, such as {name}@{after}"));
            } else if let Some(why) = translation_problem(schema, top, after) {
                errors.push(why);
            } else if !seen.insert(format!("{}@{after}", top.id)) {
                errors.push(format!("\"{spec}\" appears twice"));
            } else {
                layout.push(LayoutColumn { locale: Some(after.into()), ..column(col, &top.id) });
            }
            continue;
        }
        let mut def = top;
        let mut path: Vec<Str> = Vec::new();
        let mut wrong = None;
        for sub in m.rest.split('.').filter(|s| !s.is_empty()) {
            let FieldType::Struct(s) = &def.ty else {
                wrong = Some(format!("\"{}\" isn't a struct, so it has no \"{sub}\"", def.name));
                break;
            };
            let Some(f) = schema.structs.get(s).and_then(|l| l.iter().find(|x| *x.name == *sub)) else {
                wrong = Some(format!("{s} has no field \"{sub}\""));
                break;
            };
            path.push(f.id.clone());
            def = f;
        }
        if let Some(w) = wrong {
            errors.push(w);
            continue;
        }
        if m.index.is_some() && !matches!(def.ty, FieldType::List(_)) {
            errors.push(format!("\"{}\" isn't a list, so it can't be spread over columns", def.name));
            continue;
        }
        if m.index.is_some() && !path.is_empty() {
            errors.push("Lists inside flattened structs can't be spread over columns".into());
            continue;
        }
        let key = format!("{}/{}/{}", top.id, path.iter().map(|p| &**p).collect::<Vec<_>>().join("/"), m.index.map_or(String::new(), |i| i.to_string()));
        if !seen.insert(key) {
            errors.push(format!("\"{spec}\" appears twice"));
            continue;
        }
        layout.push(LayoutColumn { path, index: m.index, ..column(col, &top.id) });
    }
    // A field can be one whole column, or split, but not both.
    let mut whole: IndexSet<Str> = layout.iter().filter(|c| c.path.is_empty() && c.index.is_none() && !c.is_overlay()).map(|c| c.field.clone()).collect();
    for c in &layout {
        if (!c.path.is_empty() || c.index.is_some()) && whole.contains(&c.field) {
            let name = t.field(&c.field).map_or_else(|| c.field.clone(), |f| f.name.clone());
            errors.push(format!("\"{name}\" has a whole column and split columns"));
            whole.shift_remove(&c.field);
        }
    }
    (layout, errors)
}

/// A spec's parts: `name`, `.sub.sub`, `[index]`, `@after`.
struct Spec<'a> {
    name: &'a str,
    rest: &'a str,
    index: Option<u32>,
    after: Option<&'a str>,
}

/// `^([A-Za-z_]\w*)((?:\.[A-Za-z_]\w*)*)(?:\[(\d+)\])?(?:@(.*))?$`
fn read_spec(s: &str) -> Option<Spec<'_>> {
    let b = s.as_bytes();
    let word = |from: usize| -> Option<usize> {
        if from >= b.len() || !(b[from].is_ascii_alphabetic() || b[from] == b'_') {
            return None;
        }
        let mut i = from + 1;
        while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'_') {
            i += 1;
        }
        Some(i)
    };
    let end = word(0)?;
    let mut i = end;
    while i < b.len() && b[i] == b'.' {
        match word(i + 1) {
            Some(e) => i = e,
            None => break,
        }
    }
    let rest = &s[end..i];
    let mut index = None;
    if i < b.len() && b[i] == b'[' {
        let from = i + 1;
        let mut j = from;
        while j < b.len() && b[j].is_ascii_digit() {
            j += 1;
        }
        if j == from || j >= b.len() || b[j] != b']' {
            return None;
        }
        index = Some(s[from..j].parse::<u32>().ok()?);
        i = j + 1;
    }
    let after = if i < b.len() && b[i] == b'@' {
        let a = &s[i + 1..];
        // `.` in the regex doesn't match line ends.
        if a.contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
            return None;
        }
        i = b.len();
        Some(a)
    } else {
        None
    };
    (i == b.len()).then_some(Spec { name: &s[..end], rest, index, after })
}
