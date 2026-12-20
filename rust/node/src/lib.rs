//! The Node binding: requests in, JSON out (docs/rust-core.md). Reading and writing files run off
//! Node's thread; the rest wait for a thread with room for deeply nested JSON (`roomy`). An op that can't apply throws an error whose `code` is "OpError".

use napi::bindgen_prelude::*;
use napi_derive::napi;
use sapwood_core::doc::{Doc as Core, Fail};
use sapwood_core::json::Json;
use sapwood_core::lines::{roomy, writing};
use sapwood_core::op::Op;
use sapwood_core::project::Project as Entities;
use sapwood_core::project::export::{File as ExportFile, Options};
use sapwood_core::project::{diff, load, reads};
use sapwood_core::project::version::{Answer, Version as Reading};
use sapwood_core::project::write::Writer as Writing;
use sapwood_core::rebase::{Side, rebase};
use sapwood_core::{apply, history, lines, obj, reconcile};
use sapwood_core::formula::bind;
use sapwood_core::formula::book::Book;
use sapwood_core::formula::cx::RuleEntity;
use sapwood_core::formula::engine::{Engine as Formulas, Entry, TimeKind};
use sapwood_core::formula::functions;
use sapwood_core::formula::value::{Value, scalar_json as scalar};
use std::sync::{Arc, Mutex, MutexGuard};
use std::io::{BufRead, BufReader, BufWriter, Write};

fn fail(f: Fail) -> Error<&'static str> {
    let code = if matches!(f, Fail::Op(_)) { "OpError" } else { "Error" };
    Error::new(code, f.message().to_string())
}
fn other(m: String) -> Error<&'static str> {
    Error::new("Error", m)
}
fn ops(json: &str) -> Result<Vec<Op>, &'static str> {
    Json::parse(json).and_then(|j| Op::list(&j)).map_err(other)
}

/// A new project's document in the rows form, given a line at a time (core's docFromRowLines).
#[napi]
pub struct RowsLoader(Option<load::Rows>);
#[napi]
impl RowsLoader {
    #[napi(constructor, catch_unwind)]
    pub fn new(schema_json: String) -> Result<RowsLoader, &'static str> {
        let schema = Json::parse(&schema_json).map_err(other)?;
        load::Rows::new(&schema).map(|r| RowsLoader(Some(r))).map_err(other)
    }
    /// Lines, in order.
    #[napi(catch_unwind)]
    pub fn lines(&mut self, lines: Vec<String>) -> Result<(), &'static str> {
        let r = self.0.as_mut().ok_or_else(|| other("finished".into()))?;
        lines.iter().try_for_each(|l| r.line(l)).map_err(other)
    }
    /// The document; the loader is done with.
    #[napi(catch_unwind)]
    pub fn finish(&mut self) -> Result<Doc, &'static str> {
        let r = self.0.take().ok_or_else(|| other("finished".into()))?;
        roomy(|| r.finish()).map(Doc).map_err(other)
    }
}

/// A version of a document. `apply` moves this one on; forks and others read from it stay as they are.
#[napi]
pub struct Doc(Core);

/// What a rebase gave: `result` is `{ops, origins, conflicts}` as JSON.
#[napi]
pub struct Rebased {
    result: String,
    state: Core,
}
#[napi]
impl Rebased {
    #[napi(getter)]
    pub fn result(&self) -> &str {
        &self.result
    }
    /// The head with the ops applied.
    #[napi(getter)]
    pub fn state(&self) -> Doc {
        Doc(self.state.clone())
    }
}

pub struct Read(String);
impl Task for Read {
    type Output = Core;
    type JsValue = Doc;
    fn compute(&mut self) -> Result<Core> {
        let mut file = BufReader::with_capacity(1 << 20, std::fs::File::open(&self.0)?);
        let next = move || {
            let mut line = String::new();
            file.read_line(&mut line).map(|n| (n > 0).then_some(line)).map_err(|e| e.to_string())
        };
        roomy(|| lines::read_any(next)).map_err(Error::from_reason)
    }
    fn resolve(&mut self, _: Env, doc: Core) -> Result<Doc> {
        Ok(Doc(doc))
    }
}

pub struct Save(Core, String);
impl Task for Save {
    type Output = ();
    type JsValue = ();
    fn compute(&mut self) -> Result<()> {
        let mut out = BufWriter::with_capacity(1 << 20, std::fs::File::create(&self.1)?);
        lines::write(&self.0, |l| out.write_all(l.as_bytes()).and_then(|_| out.write_all(b"\n")))?;
        Ok(out.flush()?)
    }
    fn resolve(&mut self, _: Env, _: ()) -> Result<()> {
        Ok(())
    }
}

#[napi]
impl Doc {
    /// A document in lines (core's docLines).
    #[napi(factory, catch_unwind)]
    pub fn from_lines(text: Vec<String>) -> Result<Doc, &'static str> {
        let mut text = text.into_iter();
        roomy(|| lines::read(|| Ok(text.next()))).map(Doc).map_err(other)
    }
    /// A new project's document from its definition, as `project.yaml` has it, parsed; the schema parsed too (core's loadProject).
    #[napi(factory, catch_unwind)]
    pub fn load(schema_json: String, def_json: String) -> Result<Doc, &'static str> {
        roomy(|| {
            let (schema, def) = (Json::parse(&schema_json)?, Json::parse(&def_json)?);
            load::load(&schema, &def)
        })
        .map(Doc)
        .map_err(other)
    }
    /// `read`, on this thread.
    #[napi(factory)]
    pub fn read_sync(path: String) -> Result<Doc> {
        Read(path).compute().map(Doc)
    }
    /// `write`, on this thread.
    #[napi]
    pub fn write_sync(&self, path: String) -> Result<()> {
        Save(self.0.clone(), path).compute()
    }
    /// A document's file, in lines or one JSON document.
    #[napi(ts_return_type = "Promise<Doc>")]
    pub fn read(path: String) -> AsyncTask<Read> {
        AsyncTask::new(Read(path))
    }
    /// Write it to a file, in lines.
    #[napi(ts_return_type = "Promise<void>")]
    pub fn write(&self, path: String) -> AsyncTask<Save> {
        AsyncTask::new(Save(self.0.clone(), path))
    }
    #[napi(catch_unwind)]
    pub fn lines(&self) -> Vec<String> {
        let mut out = Vec::new();
        let Ok(()) = lines::write::<std::convert::Infallible>(&self.0, |l| {
            out.push(l);
            Ok(())
        });
        out
    }
    /// The whole document as one JSON value (core's docToJson).
    #[napi(catch_unwind)]
    pub fn json(&self) -> String {
        roomy(|| self.0.to_json().to_string())
    }

    /// A version of its own, sharing everything with this one until either changes.
    #[napi]
    pub fn fork(&self) -> Doc {
        Doc(self.0.clone())
    }
    /// Apply ops (a JSON list), all or none. Gives their inverse as JSON.
    #[napi(catch_unwind)]
    pub fn apply(&mut self, ops_json: String) -> Result<String, &'static str> {
        let mut next = self.0.clone();
        let back = roomy(|| -> Result<String, &'static str> {
            let back = apply::apply_all(&mut next, &ops(&ops_json)?).map_err(fail)?;
            Ok(Op::list_json(&back).to_string())
        })?;
        self.0 = next;
        Ok(back)
    }
    /// `apply`, with the history keys of what it touched: `{inverse, keys}` (core's applyIndexed).
    #[napi(catch_unwind)]
    pub fn apply_indexed(&mut self, ops_json: String) -> Result<String, &'static str> {
        let mut next = self.0.clone();
        let out = roomy(|| -> Result<String, &'static str> {
            let (back, keys) = history::apply_indexed(&mut next, &ops(&ops_json)?).map_err(fail)?;
            let keys: Vec<Json> = keys.iter().map(|k| k.as_str().into()).collect();
            Ok(obj! {"inverse": Op::list_json(&back), "keys": keys}.to_string())
        })?;
        self.0 = next;
        Ok(out)
    }
    /// Which of some steps from this document, each a list of ops, changed the entity whose ID is
    /// `id` after them: `[{index, idBefore, idAfter}]` (core's entityTouches).
    #[napi(catch_unwind)]
    pub fn entity_touches(&self, steps: Vec<String>, id: String) -> Result<String, &'static str> {
        roomy(|| {
            let steps = steps.iter().map(|s| ops(s)).collect::<Result<Vec<_>, _>>()?;
            let all = history::entity_touches(&self.0, &steps, &id).map_err(fail)?;
            Ok(Json::from(all.iter().map(|t| obj! {"index": t.index, "idBefore": &t.before, "idAfter": &t.after}).collect::<Vec<_>>()).to_string())
        })
    }
    /// Which steps changed a cell (core's cellTouches).
    #[napi(catch_unwind)]
    pub fn cell_touches(&self, steps: Vec<String>, sheet: String, row: String, col: String) -> Result<Vec<u32>, &'static str> {
        roomy(|| {
            let steps = steps.iter().map(|s| ops(s)).collect::<Result<Vec<_>, _>>()?;
            Ok(history::cell_touches(&self.0, &steps, &sheet, &row, &col).map_err(fail)?.into_iter().map(|i| i as u32).collect())
        })
    }
    /// What changed from this document to another (core's diffProjects): on the sheets `ops` touch,
    /// or on any without them; at most `limit` entities and cells of each.
    #[napi(catch_unwind)]
    pub fn diff(&self, to: &Doc, ops_json: Option<String>, limit: Option<u32>) -> Result<String, &'static str> {
        roomy(|| {
            let only = ops_json.map(|o| ops(&o)).transpose()?.and_then(|o| diff::sheets_touched(&o));
            Ok(diff::diff(&self.0, &to.0, only.as_ref(), limit.map(|l| l as usize)).to_string())
        })
    }
    /// The first of its lines: everything but its sheets.
    #[napi(catch_unwind)]
    pub fn header(&self) -> String {
        roomy(|| Json::from(self.0.header_json(true)).to_string())
    }
    /// Its sheets' IDs, in order.
    #[napi]
    pub fn sheets(&self) -> Vec<String> {
        self.0.sheets.keys().map(|id| id.to_string()).collect()
    }
    /// A sheet's lines.
    #[napi(catch_unwind)]
    pub fn sheet_lines(&self, sheet: String) -> Vec<String> {
        let mut out = Vec::new();
        if let Some(s) = self.0.sheets.get(&*sheet) {
            let Ok(()) = roomy(|| {
                lines::write_sheet::<std::convert::Infallible>(s, &mut |l| {
                    out.push(l);
                    Ok(())
                })
            });
        }
        out
    }
    /// Whether a sheet is the very one another version has: nothing on it has been written since.
    #[napi]
    pub fn shares(&self, other: &Doc, sheet: String) -> bool {
        self.0.sheets.get(&*sheet).zip(other.0.sheets.get(&*sheet)).is_some_and(|(a, b)| Arc::ptr_eq(a, b))
    }
    /// Its schema, as JSON.
    #[napi(catch_unwind)]
    pub fn schema(&self) -> String {
        roomy(|| self.0.schema.json.to_string())
    }
    /// Each experiment's name and state.
    #[napi]
    pub fn experiments(&self) -> Vec<Vec<String>> {
        self.0.experiments.values().map(|x| vec![x.name.to_string(), x.state.to_string()]).collect()
    }
    #[napi]
    pub fn same(&self, other: &Doc) -> bool {
        self.0.same(&other.0)
    }
    /// The ops taking this document to another, as JSON; null if they differ in more than ops between them can say.
    #[napi(catch_unwind)]
    pub fn reconcile(&self, to: &Doc) -> Result<Option<String>, &'static str> {
        roomy(|| Ok(reconcile::reconcile(&self.0, &to.0).map_err(fail)?.map(|o| Op::list_json(&o).to_string())))
    }
    /// Rebase `mine` over `theirs`, both written on this document. `named` are the conflicts
    /// (core's conflictId) to settle for mine; the rest keep theirs. `mirrored`: the two sides stand
    /// the other way round to how they were named, so those are theirs, and the rest mine.
    #[napi(catch_unwind)]
    pub fn rebase(&self, theirs: String, mine: String, named: Vec<String>, mine_first: bool, mirrored: Option<bool>) -> Result<Rebased, &'static str> {
        roomy(|| {
            let mirrored = mirrored.unwrap_or(false);
            let mut choose = |c: &sapwood_core::rebase::Conflict| if named.contains(&c.id(mirrored)) != mirrored { Side::Mine } else { Side::Theirs };
            let r = rebase(&self.0, &ops(&theirs)?, &ops(&mine)?, &mut choose, mine_first).map_err(fail)?;
            let origins: Vec<Json> = r.origins.iter().map(|o| Json::from(*o)).collect();
            let conflicts: Vec<Json> = r.conflicts.iter().map(|c| c.to_json()).collect();
            let result = obj! {"ops": Op::list_json(&r.ops), "origins": origins, "conflicts": conflicts}.to_string();
            Ok(Rebased { result, state: r.state })
        })
    }

    /// What's typed into a cell of a sheet as content (core's Project.parseInput), and the rows and
    /// columns it names past a sheet's end, as JSON: `{content, appends: [[sheet, axis, ids]]}`.
    #[napi(catch_unwind)]
    pub fn parse_input(&self, sheet: String, input: String, salt: String) -> Result<String, &'static str> {
        roomy(|| {
            let mut book = Book::new(&self.0);
            book.salt = salt;
            let host = book.find(&sheet).ok_or_else(|| other(format!("No sheet {sheet}")))?;
            let mut appends = Vec::new();
            let content = bind::parse_input(&input, &self.0, &mut book, host, &mut appends);
            let appends: Vec<Json> = appends.iter().map(|(s, axis, ids)| vec![Json::from(book.id(*s)), axis.name().into(), ids[..].into()].into()).collect();
            Ok(obj! {"content": content.map(|c| c.to_json()), "appends": appends}.to_string())
        })
    }
    /// A cell's formula as text (core's Engine.formulaById).
    #[napi(catch_unwind)]
    pub fn formula_text(&self, sheet: String, row: String, col: String) -> Option<String> {
        roomy(|| {
            let book = Book::new(&self.0);
            let n = book.find(&sheet)?;
            let s = book.sheet(&self.0, n);
            let (row, col) = (s.rows.ids.find(&row)?, s.cols.ids.find(&col)?);
            bind::formula_text(&self.0, &book, n, row, col)
        })
    }
}

/// A document with its formulas worked out (core's Engine, with the parts of Project that keep it in step).
#[napi]
pub struct Engine(Formulas);
#[napi]
impl Engine {
    /// `saved`: each sheet's values as `saved` gave them for this same document, as `[[sheet, values]]`.
    #[napi(constructor, catch_unwind)]
    pub fn new(doc: &Doc, saved: Option<String>) -> Result<Engine, &'static str> {
        let doc = doc.0.clone();
        roomy(|| {
            let mut e = Formulas::new(doc);
            if let Some(saved) = saved {
                for pair in Json::parse(&saved).map_err(other)?.arr().into_iter().flatten() {
                    let Some([sheet, values]) = pair.arr().map(|a| &a[..]) else { continue };
                    if let (Some(n), Some(values)) = (sheet.str().and_then(|s| e.book.find(s)), values.arr()) {
                        e.restore_values(n, values);
                    }
                }
            }
            e.flush();
            Ok(Engine(e))
        })
    }
    #[napi]
    pub fn doc(&self) -> Doc {
        Doc(self.0.doc.clone())
    }
    /// Apply ops, all or none, and work out what they change. Gives their inverse as JSON.
    #[napi(catch_unwind)]
    pub fn apply(&mut self, ops_json: String) -> Result<String, &'static str> {
        let e = &mut self.0;
        roomy(|| {
            let back = e.apply(&ops(&ops_json)?).map_err(fail)?;
            e.flush();
            Ok(Op::list_json(&back).to_string())
        })
    }
    /// A sheet's cells with anything in them: `[[row, col, value, how, time]]`, where how is 0 for a
    /// literal, 1 for a formula and 2 for a spilled cell, and time "date", "duration" or null.
    #[napi(catch_unwind)]
    pub fn cells(&mut self, sheet: String) -> String {
        let e = &mut self.0;
        roomy(|| {
            let Some(n) = e.book.find(&sheet).filter(|n| e.book.has(*n)) else { return "[]".into() };
            let s = e.book.sheet(&e.doc, n).clone();
            let mut out: Vec<Json> = Vec::new();
            for k in e.held(n) {
                let how = match e.entry(&s, k) {
                    Entry::None => continue,
                    Entry::Literal(_) => 0.0,
                    Entry::Formula | Entry::Invalid => 1.0,
                    Entry::Spilled(_) => 2.0,
                };
                let time = e.time_kind(k).map(|t| if t == TimeKind::Date { "date" } else { "duration" });
                out.push(vec![Json::from(s.rows.id(k.row())), s.cols.id(k.col()).into(), scalar(&e.value(k)), how.into(), time.map_or(Json::Null, Json::from)].into());
            }
            Json::from(out).to_string()
        })
    }
    /// A cell's value as JSON.
    #[napi(catch_unwind)]
    pub fn value(&self, sheet: String, row: String, col: String) -> String {
        self.0.key(&sheet, &row, &col).map_or(Json::Null, |k| scalar(&self.0.value(k))).to_string()
    }
    /// The spill a cell is part of: `[row, col, rows, cols]` as JSON, or null.
    #[napi(catch_unwind)]
    pub fn spill_area(&self, sheet: String, row: String, col: String) -> Option<String> {
        let (a, h, w) = self.0.spill_area(self.0.key(&sheet, &row, &col)?)?;
        let s = self.0.book.sheet(&self.0.doc, a.sheet());
        Some(Json::from(vec![Json::from(s.rows.id(a.row())), s.cols.id(a.col()).into(), h.into(), w.into()]).to_string())
    }
    /// The rows and columns a formula's array needs added to spill.
    #[napi(catch_unwind)]
    pub fn spill_needs(&self, sheet: String, row: String, col: String) -> Option<Vec<u32>> {
        self.0.spill_needs(self.0.key(&sheet, &row, &col)?).map(|(h, w)| vec![h as u32, w as u32])
    }
    /// Cells written or worked out since the last call, each `sheet|row|col`; null for too many to list.
    #[napi(catch_unwind)]
    pub fn take_changed(&mut self) -> Option<Vec<String>> {
        let keys = self.0.take_changed()?;
        Some(keys.into_iter().map(|k| self.0.key_text(k)).collect())
    }
    /// A sheet's values and what each formula read, to give back to `new` (core's SavedValue).
    #[napi(catch_unwind)]
    pub fn saved(&self, sheet: String) -> String {
        Json::from(self.0.book.find(&sheet).map_or(vec![], |n| self.0.saved_values(n))).to_string()
    }
    /// A validation rule's value for an entity, or for none: a table as rows.
    #[napi(catch_unwind)]
    pub fn rule(&self, text: String, id: Option<String>, ty: Option<String>) -> Result<String, &'static str> {
        roomy(|| {
            let rule = Formulas::rule(&text).map_err(other)?;
            let entity = id.zip(ty).map(|(id, ty)| RuleEntity { id: id.as_str().into(), ty: ty.as_str().into() });
            Ok(self.0.eval_rule(&rule, entity, |v| match v {
                Value::Array(a) => Json::from(a.rows.rows().map(|r| Json::from(r.iter().map(scalar).collect::<Vec<_>>())).collect::<Vec<_>>()),
                v => scalar(&v.scalar()),
            })
            .to_string())
        })
    }
    /// What a cell's formula reads and the formulas reading the cell, as JSON.
    #[napi(catch_unwind)]
    pub fn graph(&self, sheet: String, row: String, col: String) -> Option<String> {
        Some(self.0.graph(self.0.key(&sheet, &row, &col)?).to_string())
    }
    /// How many formulas the last recalculation worked out.
    #[napi(getter)]
    pub fn evaluations(&self) -> u32 {
        self.0.evaluations as u32
    }
    /// Arrays show their first value rather than spill, and a range where one value goes gives its first cell.
    #[napi(catch_unwind)]
    pub fn plain_arrays(&mut self) {
        (self.0.no_spills, self.0.first_intersection) = (true, true);
    }
}

/// A document read as its schema's entities, and validated (core's Project and validate).
#[napi]
pub struct Project(Entities);
#[napi]
impl Project {
    #[napi(constructor, catch_unwind)]
    pub fn new(doc: &Doc) -> Project {
        let doc = doc.0.clone();
        roomy(|| Project(Entities::new(doc)))
    }
    #[napi]
    pub fn doc(&self) -> Doc {
        Doc(self.0.eng.doc.clone())
    }
    /// Apply ops, all or none, and work out what they change. Gives their inverse as JSON.
    #[napi(catch_unwind)]
    pub fn apply(&mut self, ops_json: String) -> Result<String, &'static str> {
        roomy(|| Ok(Op::list_json(&self.0.apply(&ops(&ops_json)?).map_err(fail)?).to_string()))
    }
    /// What's wrong, as JSON, in the order it's shown: what's changed since the last call is checked again.
    #[napi(catch_unwind)]
    pub fn issues(&mut self) -> String {
        roomy(|| issues(&mut self.0))
    }
    /// How many errors and warnings there are, without listing them.
    #[napi(catch_unwind)]
    pub fn count(&mut self) -> Vec<u32> {
        let issues = roomy(|| self.0.validate());
        let warnings = issues.iter().filter(|i| i.warning).count();
        vec![(issues.len() - warnings) as u32, warnings as u32]
    }
    /// Every entity and singleton's field, as JSON.
    #[napi(catch_unwind)]
    pub fn projection(&mut self) -> String {
        roomy(|| self.0.view().projection().to_string())
    }
    /// Where an ID is defined and used, as JSON; with a type, of its entity.
    #[napi(catch_unwind)]
    pub fn references(&mut self, id: String, ty: Option<String>) -> String {
        roomy(|| self.0.references(&id, ty.as_deref()).to_string())
    }
    /// The project as it is now, validated, to read from while this one changes.
    #[napi(catch_unwind)]
    pub fn version(&mut self) -> Version {
        Version::of(roomy(|| self.0.version()))
    }
}

/// A project changed by patches (docs/rust-core.md, step 5; core's Sapwood).
#[napi]
pub struct Writer(Arc<Mutex<Writing>>);

pub struct Calling(Arc<Mutex<Writing>>, String, String);
impl Task for Calling {
    type Output = Answer<String>;
    type JsValue = Either<Buffer, Refusal>;
    fn compute(&mut self) -> Result<Answer<String>> {
        let args = Json::parse(&self.2).map_err(Error::from_reason)?;
        let w = &mut *self.0.lock().map_err(lost)?;
        Ok(roomy(|| w.call(&self.1, &args).map(|j| j.to_string())))
    }
    fn resolve(&mut self, _: Env, a: Answer<String>) -> Result<Either<Buffer, Refusal>> {
        Ok(answer(a, |s| s.into_bytes().into()))
    }
}
impl Drop for Writer {
    fn drop(&mut self) {
        let w = self.0.clone();
        std::thread::spawn(move || drop(w));
    }
}
#[napi]
impl Writer {
    /// `salt` goes into the IDs it makes, so those two make at once differ.
    #[napi(constructor, catch_unwind)]
    pub fn new(doc: &Doc, salt: Option<String>) -> Writer {
        let doc = doc.0.clone();
        roomy(|| {
            let mut p = Entities::new(doc);
            p.eng.book.salt = salt.unwrap_or_default();
            Writer(Arc::new(Mutex::new(Writing::new(p))))
        })
    }
    fn held(&self) -> Result<MutexGuard<'_, Writing>, &'static str> {
        self.0.lock().map_err(|_| other("This project failed before, and can't go on".into()))
    }
    #[napi(catch_unwind)]
    pub fn doc(&self) -> Result<Doc, &'static str> {
        Ok(Doc(self.held()?.p.eng.doc.clone()))
    }
    #[napi(catch_unwind)]
    pub fn set_salt(&self, salt: String) -> Result<(), &'static str> {
        self.held()?.p.eng.book.salt = salt;
        Ok(())
    }
    /// Ops as they are, all or none, not a change to undo. Gives their inverse as JSON.
    #[napi(catch_unwind)]
    pub fn apply(&self, ops_json: String) -> Result<String, &'static str> {
        let w = &mut *self.held()?;
        roomy(|| Ok(Op::list_json(&w.p.apply(&ops(&ops_json)?).map_err(fail)?).to_string()))
    }
    /// A change by name (write/calls.rs says which there are), its arguments a JSON object: what it
    /// gives as JSON, or why it was refused, with nothing changed.
    #[napi(catch_unwind)]
    pub fn call(&self, name: String, args: String) -> Result<Either<String, Refusal>, &'static str> {
        let w = &mut *self.held()?;
        roomy(|| Ok(answer(w.call(&name, &Json::parse(&args).map_err(other)?), |j| j.to_string())))
    }
    /// `call`, off Node's thread, as UTF-8. Anything else asked of this meanwhile holds Node's thread up until it's done.
    #[napi(ts_return_type = "Promise<Buffer | Refusal>")]
    pub fn ask(&self, name: String, args: String) -> AsyncTask<Calling> {
        AsyncTask::new(Calling(self.0.clone(), name, args))
    }
    /// Forget the changes made: they can't be undone here.
    #[napi(catch_unwind)]
    pub fn forget(&self) -> Result<(), &'static str> {
        let mut w = self.held()?;
        w.done.clear();
        w.undone.clear();
        Ok(())
    }
    /// The project as it is now, validated, to read from while this one changes.
    #[napi(catch_unwind)]
    pub fn version(&self) -> Result<Version, &'static str> {
        let w = &mut *self.held()?;
        Ok(Version::of(roomy(|| w.p.version())))
    }
    /// As Project's.
    #[napi(catch_unwind)]
    pub fn issues(&self) -> Result<String, &'static str> {
        let w = &mut *self.held()?;
        Ok(roomy(|| issues(&mut w.p)))
    }
    #[napi(catch_unwind)]
    pub fn projection(&self) -> Result<String, &'static str> {
        let w = &mut *self.held()?;
        Ok(roomy(|| w.p.view().projection().to_string()))
    }
    #[napi(catch_unwind)]
    pub fn references(&self, id: String, ty: Option<String>) -> Result<String, &'static str> {
        let w = &mut *self.held()?;
        Ok(roomy(|| w.p.references(&id, ty.as_deref()).to_string()))
    }
}

fn issues(p: &mut Entities) -> String {
    let issues = p.validate();
    let v = p.view();
    Json::from(issues.iter().map(|i| v.issue_json(i)).collect::<Vec<_>>()).to_string()
}

/// Why a read gave nothing (core's ApiError).
#[napi(object)]
pub struct Refusal {
    pub code: String,
    pub message: String,
}
fn answer<T, U>(a: Answer<T>, f: impl FnOnce(T) -> U) -> Either<U, Refusal> {
    match a {
        Ok(v) => Either::A(f(v)),
        Err(r) => Either::B(Refusal { code: r.code.to_string(), message: r.message }),
    }
}

/// A project as it was, to read from on any thread (core's reads.rs says which reads there are).
#[napi]
pub struct Version(Arc<Reading>);
impl Version {
    fn of(v: Reading) -> Version {
        Version(Arc::new(v))
    }
}
/// The last to hold a large project's takes a while to let it go: not on Node's thread.
impl Drop for Version {
    fn drop(&mut self) {
        if Arc::strong_count(&self.0) == 1 {
            let v = self.0.clone();
            std::thread::spawn(move || drop(v));
        }
    }
}

pub struct Ask(Arc<Reading>, String, String);
impl Task for Ask {
    type Output = Answer<String>;
    type JsValue = Either<Buffer, Refusal>;
    fn compute(&mut self) -> Result<Answer<String>> {
        let args = Json::parse(&self.2).map_err(Error::from_reason)?;
        Ok(roomy(|| reads::read(&self.0, &self.1, &args)))
    }
    fn resolve(&mut self, _: Env, a: Answer<String>) -> Result<Either<Buffer, Refusal>> {
        Ok(answer(a, |s| s.into_bytes().into()))
    }
}
pub struct Exporting(Arc<Reading>, Options);
impl Task for Exporting {
    type Output = Answer<Vec<ExportFile>>;
    type JsValue = Either<Exported, Refusal>;
    fn compute(&mut self) -> Result<Answer<Vec<ExportFile>>> {
        Ok(roomy(|| self.0.read().export(&self.1)))
    }
    fn resolve(&mut self, _: Env, a: Answer<Vec<ExportFile>>) -> Result<Either<Exported, Refusal>> {
        Ok(answer(a, Exported))
    }
}

#[napi]
impl Version {
    /// A read's answer as JSON, its arguments a JSON object.
    #[napi(catch_unwind)]
    pub fn read(&self, name: String, args: String) -> Result<Either<String, Refusal>, &'static str> {
        roomy(|| Ok(answer(reads::read(&self.0, &name, &Json::parse(&args).map_err(other)?), |s| s)))
    }
    /// `read`, off Node's thread, as UTF-8.
    #[napi(ts_return_type = "Promise<Buffer | Refusal>")]
    pub fn ask(&self, name: String, args: String) -> AsyncTask<Ask> {
        AsyncTask::new(Ask(self.0.clone(), name, args))
    }
    /// The export's files (core's exportFiles), off Node's thread.
    #[napi(ts_return_type = "Promise<Exported | Refusal>")]
    pub fn export(&self, args: String) -> Result<AsyncTask<Exporting>, &'static str> {
        Ok(AsyncTask::new(Exporting(self.0.clone(), reads::export_options(&Json::parse(&args).map_err(other)?))))
    }
    /// How many errors, and how many warnings.
    #[napi]
    pub fn count(&self) -> Vec<u32> {
        let (errors, warnings) = self.0.counts();
        vec![errors as u32, warnings as u32]
    }
}

/// An export's files.
#[napi]
pub struct Exported(Vec<ExportFile>);
#[napi]
impl Exported {
    /// `[{path, bytes, sha256}]` as JSON.
    #[napi]
    pub fn files(&self) -> String {
        Json::from(self.0.iter().map(|f| obj! {"path": f.path.as_str(), "bytes": f.bytes, "sha256": f.sha256.as_str()}).collect::<Vec<_>>()).to_string()
    }
    /// How many parts each file's text is in.
    #[napi]
    pub fn parts(&self) -> Vec<u32> {
        self.0.iter().map(|f| f.parts.len() as u32).collect()
    }
    /// A part of a file's text, as UTF-8.
    #[napi]
    pub fn part(&self, file: u32, part: u32) -> Option<Buffer> {
        Some(self.0.get(file as usize)?.parts.get(part as usize)?.as_bytes().into())
    }
}

/// A project that moves on with its branch's commits (docs/rust-core.md, step 4), each giving a
/// version to read. Its work is off Node's thread, on threads that readers don't wait for.
#[napi]
pub struct Head(Arc<Mutex<Option<Entities>>>, Vec<String>);

fn lost<T>(_: T) -> Error {
    Error::from_reason("This project failed before, and can't go on")
}
/// What it was: a list of its document's lines, or lists of ops to apply.
pub enum Step {
    Open(Vec<String>),
    Apply(Vec<String>),
}
pub struct Move(Arc<Mutex<Option<Entities>>>, Step);
impl Task for Move {
    type Output = Reading;
    type JsValue = Version;
    fn compute(&mut self) -> Result<Reading> {
        let mut held = self.0.lock().map_err(lost)?;
        // Taken out until it's done: if it fails part way, it's gone.
        let mut p = held.take();
        let v = writing(|| -> std::result::Result<Reading, String> {
            match &mut self.1 {
                Step::Open(lines) => {
                    let mut lines = std::mem::take(lines).into_iter();
                    p = Some(Entities::new(lines::read(|| Ok(lines.next()))?));
                }
                Step::Apply(list) => {
                    let p = p.as_mut().ok_or("This project failed before, and can't go on")?;
                    for ops_json in list {
                        let l = Json::parse(ops_json).and_then(|j| Op::list(&j))?;
                        p.apply(&l).map_err(|f| f.message().to_string())?;
                    }
                }
            }
            Ok(p.as_mut().expect("a project").version())
        });
        let v = v.map_err(Error::from_reason)?;
        *held = p;
        Ok(v)
    }
    fn resolve(&mut self, _: Env, v: Reading) -> Result<Version> {
        Ok(Version::of(v))
    }
}
#[napi]
impl Head {
    #[allow(clippy::new_without_default)]
    #[napi(constructor)]
    pub fn new() -> Head {
        Head(Default::default(), Vec::new())
    }
    /// Some more of a document's lines: a few at a time, as copying them holds up Node's thread.
    #[napi]
    pub fn add(&mut self, lines: Vec<String>) {
        self.1.extend(lines);
    }
    /// Read the document whose lines were given.
    #[napi(ts_return_type = "Promise<Version>")]
    pub fn open(&mut self) -> AsyncTask<Move> {
        AsyncTask::new(Move(self.0.clone(), Step::Open(std::mem::take(&mut self.1))))
    }
    /// Apply lists of ops, each as JSON.
    #[napi(ts_return_type = "Promise<Version>")]
    pub fn apply(&self, ops: Vec<String>) -> AsyncTask<Move> {
        AsyncTask::new(Move(self.0.clone(), Step::Apply(ops)))
    }
}
impl Drop for Head {
    fn drop(&mut self) {
        let p = self.0.clone();
        std::thread::spawn(move || drop(p));
    }
}

/// Every function's name.
#[napi]
pub fn function_names() -> Vec<String> {
    functions::names().into_iter().map(String::from).collect()
}
/// core's moveFormula
#[napi]
pub fn move_formula(input: String, rows: f64, cols: f64) -> String {
    roomy(|| bind::move_formula(&input, rows, cols))
}
/// core's formulaR1C1
#[napi(js_name = "formulaR1C1")]
pub fn formula_r1c1(input: String, row: f64, col: f64) -> Option<String> {
    roomy(|| bind::formula_r1c1(&input, row, col))
}
