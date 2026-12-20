//! Spike S4: the document, its formulas and cell search in Rust. Throwaway: see docs/spikes/S4-rust-core.md.
//!
//! A project is a `State`: sheets of columns of chunks (4,096 rows), all behind `Arc`s. The
//! writer copies what it changes and publishes a new `State`; a reader keeps the one it has.

pub mod calc;
pub mod expr;
pub mod load;
pub mod num;
pub mod search;
pub mod state;

use state::{State, Watch};
use std::sync::{Arc, Mutex, RwLock};

pub struct Core {
    now: RwLock<Arc<State>>,
    writer: Mutex<Watch>,
}

impl Core {
    pub fn new(state: State, watch: Watch) -> Core {
        Core { now: RwLock::new(Arc::new(state)), writer: Mutex::new(watch) }
    }
    /// The project as it is now, to read on any thread.
    pub fn read(&self) -> Arc<State> {
        self.now.read().unwrap().clone()
    }
    /// Type into a cell. Returns how many formulas were worked out again.
    pub fn set(&self, sheet: &str, a1: &str, input: &str) -> Result<usize, String> {
        let mut watch = self.writer.lock().unwrap();
        let mut next = State::clone(&self.read());
        let n = calc::set(&mut next, &mut watch, sheet, a1, input)?;
        *self.now.write().unwrap() = Arc::new(next);
        Ok(n)
    }
}
