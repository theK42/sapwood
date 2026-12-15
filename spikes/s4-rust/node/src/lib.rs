//! The Node binding: requests in, JSON out. Loads and searches run off Node's thread.
use napi::bindgen_prelude::*;
use napi_derive::napi;
use s4_core::{Core, load, search};
use std::io::BufReader;
use std::sync::Arc;

#[napi]
pub struct Project(Arc<Core>);

pub struct Load(String, bool);
impl Task for Load {
    type Output = Core;
    type JsValue = Project;
    fn compute(&mut self) -> Result<Core> {
        let file = std::fs::File::open(&self.0)?;
        let (mut st, mut w) = load::read(BufReader::with_capacity(1 << 20, file), self.1).map_err(Error::from_reason)?;
        load::finish(&mut st, &mut w);
        Ok(Core::new(st, w))
    }
    fn resolve(&mut self, _: Env, out: Core) -> Result<Project> {
        Ok(Project(Arc::new(out)))
    }
}

pub struct Search(Arc<Core>, String, u32);
impl Task for Search {
    type Output = String;
    type JsValue = String;
    fn compute(&mut self) -> Result<String> {
        Ok(search::search(&self.0.read(), &self.1, self.2 as usize).to_string())
    }
    fn resolve(&mut self, _: Env, out: String) -> Result<String> {
        Ok(out)
    }
}

#[napi(ts_return_type = "Promise<Project>")]
pub fn load(path: String, share: bool) -> AsyncTask<Load> {
    AsyncTask::new(Load(path, share))
}

#[napi]
impl Project {
    #[napi(ts_return_type = "Promise<string>")]
    pub fn search(&self, query: String, limit: u32) -> AsyncTask<Search> {
        AsyncTask::new(Search(self.0.clone(), query, limit))
    }
    #[napi]
    pub fn set(&self, sheet: String, a1: String, input: String) -> Result<u32> {
        self.0.set(&sheet, &a1, &input).map(|n| n as u32).map_err(Error::from_reason)
    }
}
