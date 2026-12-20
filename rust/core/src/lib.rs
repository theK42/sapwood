//! Sapwood's core in Rust (docs/rust-core.md). TypeScript's core is the specification: this does
//! what it does, and packages/core/src/testing/rust.test.ts compares the two. No I/O, and no need of threads.

pub mod apply;
pub mod axis;
pub mod doc;
pub mod formula;
pub mod grid;
pub mod history;
pub mod json;
pub mod lines;
pub mod op;
pub mod paged;
pub mod project;
pub mod rebase;
pub mod reconcile;
pub mod rename;
pub mod resolve;
pub mod schema;
pub mod schema_issues;
pub mod share;
pub mod text;
