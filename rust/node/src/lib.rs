//! The Node binding: requests in, JSON out (docs/rust-core.md). Reading and writing files run off
//! Node's thread; the rest wait for a thread with room for deeply nested JSON (`roomy`). An op that can't apply throws an error whose `code` is "OpError".

use napi::bindgen_prelude::*;
use napi_derive::napi;
use sapwood_core::doc::{Doc as Core, Fail};
use sapwood_core::json::Json;
use sapwood_core::lines::roomy;
use sapwood_core::op::Op;
use sapwood_core::project::Project as Entities;
use sapwood_core::rebase::{Side, rebase};
use sapwood_core::{apply, lines, obj, reconcile};
use sapwood_core::formula::bind;
use sapwood_core::formula::book::Book;
use sapwood_core::formula::cx::RuleEntity;
use sapwood_core::formula::engine::{Engine as Formulas, Entry, TimeKind};
use sapwood_core::formula::functions;
use sapwood_core::formula::value::{Value, scalar_json as scalar};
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
    #[napi]
    pub fn same(&self, other: &Doc) -> bool {
        self.0.same(&other.0)
    }
    /// The ops taking this document to another, as JSON; null if they differ in more than ops between them can say.
    #[napi(catch_unwind)]
    pub fn reconcile(&self, to: &Doc) -> Result<Option<String>, &'static str> {
        roomy(|| Ok(reconcile::reconcile(&self.0, &to.0).map_err(fail)?.map(|o| Op::list_json(&o).to_string())))
    }
    /// Rebase `mine` over `theirs`, both written on this document. `mine_wins` names the
    /// conflicts (core's conflictId) to settle for mine; the rest keep theirs.
    #[napi(catch_unwind)]
    pub fn rebase(&self, theirs: String, mine: String, mine_wins: Vec<String>, mine_first: bool) -> Result<Rebased, &'static str> {
        roomy(|| {
            let mut choose = |c: &sapwood_core::rebase::Conflict| if mine_wins.contains(&c.id(false)) { Side::Mine } else { Side::Theirs };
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
        roomy(|| {
            let issues = self.0.validate();
            let v = self.0.view();
            Json::from(issues.iter().map(|i| v.issue_json(i)).collect::<Vec<_>>()).to_string()
        })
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
