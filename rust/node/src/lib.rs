//! The Node binding: requests in, JSON out (docs/rust-core.md). Reading and writing files run off
//! Node's thread; the rest wait for a thread with room for deeply nested JSON (`roomy`). An op that can't apply throws an error whose `code` is "OpError".

use napi::bindgen_prelude::*;
use napi_derive::napi;
use sapwood_core::doc::{Doc as Core, Fail};
use sapwood_core::json::Json;
use sapwood_core::lines::roomy;
use sapwood_core::op::Op;
use sapwood_core::rebase::{Side, rebase};
use sapwood_core::{apply, lines, obj, reconcile};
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
}
