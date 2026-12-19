//! The Rust core as WebAssembly, for the web app (docs/rust-core.md, step 6): what the Node binding
//! gives, on one thread, with no tools between. Everything goes in and out as text: the caller
//! writes its arguments into memory it asks for (`alloc`), names what it wants done (`run`), and
//! reads the answer from `out`. Documents, writers and versions are held here, by number.
//! core's wasm.ts wraps this in the Node binding's classes.

use sapwood_core::doc::{Doc, Fail};
use sapwood_core::formula::{bind, functions};
use sapwood_core::json::Json;
use sapwood_core::obj;
use sapwood_core::lines;
use sapwood_core::op::Op;
use sapwood_core::project::diff;
use sapwood_core::project::load;
use sapwood_core::project::reads;
use sapwood_core::project::version::{Answer, Version, refuse};
use sapwood_core::project::write::Writer;
use sapwood_core::project::Project;
use std::cell::RefCell;
use std::sync::Arc;

enum Held {
    Doc(Box<Doc>),
    Writer(Box<Writer>),
    Version(Arc<Version>),
}

#[derive(Default)]
struct State {
    held: Vec<Option<Held>>,
    free: Vec<u32>,
    out: Vec<u8>,
}

thread_local! {
    static STATE: RefCell<State> = RefCell::new(State::default());
}

/// Memory for the caller to write `n` bytes into.
#[unsafe(no_mangle)]
pub extern "C" fn alloc(n: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(n.max(1));
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}
/// Give back what `alloc` gave.
///
/// # Safety
/// `p` came from `alloc(n)`, and isn't used again.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dealloc(p: *mut u8, n: usize) {
    drop(unsafe { Vec::from_raw_parts(p, 0, n.max(1)) });
}
/// Where the last answer is, and how long.
#[unsafe(no_mangle)]
pub extern "C" fn out_ptr() -> *const u8 {
    STATE.with(|s| s.borrow().out.as_ptr())
}
#[unsafe(no_mangle)]
pub extern "C" fn out_len() -> usize {
    STATE.with(|s| s.borrow().out.len())
}
/// Let go of something held.
#[unsafe(no_mangle)]
pub extern "C" fn let_go(h: u32) {
    STATE.with(|s| {
        let mut s = s.borrow_mut();
        if let Some(x) = s.held.get_mut(h as usize).filter(|x| x.is_some()) {
            *x = None;
            s.free.push(h);
        }
    });
}

/// What `run` gave: text in `out`, a refusal there as `{code, message}`, or what went wrong.
const DONE: u32 = 0;
const REFUSED: u32 = 1;
const FAILED: u32 = 2;

type Got = Result<Answer<String>, String>;

fn text<'a>(p: *const u8, n: usize) -> &'a str {
    if n == 0 {
        return "";
    }
    std::str::from_utf8(unsafe { std::slice::from_raw_parts(p, n) }).unwrap_or("")
}

/// Do something by name, with up to two texts, on something held (`h`, or 0): what it gave is in `out`.
///
/// # Safety
/// Each pointer, with its length, is text the caller wrote into memory from `alloc`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn run(op: *const u8, op_n: usize, h: u32, a: *const u8, a_n: usize, b: *const u8, b_n: usize) -> u32 {
    let (op, a, b) = (text(op, op_n), text(a, a_n), text(b, b_n));
    let got = STATE.with(|s| act(&mut s.borrow_mut(), op, h, a, b));
    let (code, out) = match got {
        Ok(Ok(t)) => (DONE, t),
        Ok(Err(r)) => (REFUSED, obj! {"code": r.code, "message": r.message}.to_string()),
        Err(m) => (FAILED, m),
    };
    STATE.with(|s| s.borrow_mut().out = out.into_bytes());
    code
}

fn hold(s: &mut State, x: Held) -> String {
    let h = match s.free.pop() {
        Some(h) => {
            s.held[h as usize] = Some(x);
            h
        }
        None => {
            s.held.push(Some(x));
            s.held.len() as u32 - 1
        }
    };
    h.to_string()
}
fn ops(json: &str) -> Result<Vec<Op>, String> {
    Json::parse(json).and_then(|j| Op::list(&j))
}

fn act(s: &mut State, op: &str, h: u32, a: &str, b: &str) -> Got {
    if s.held.is_empty() {
        s.held.push(None); // 0 is nothing
    }
    let ok = |t: String| -> Got { Ok(Ok(t)) };
    match op {
        "functionNames" => ok(Json::from(functions::names().into_iter().map(Json::from).collect::<Vec<_>>()).to_string()),
        "moveFormula" => {
            let (r, c) = b.split_once(',').ok_or("rows,cols")?;
            ok(bind::move_formula(a, r.parse().unwrap_or(0.0), c.parse().unwrap_or(0.0)))
        }
        "formulaR1C1" => {
            let (r, c) = b.split_once(',').ok_or("row,col")?;
            ok(Json::from(bind::formula_r1c1(a, r.parse().unwrap_or(0.0), c.parse().unwrap_or(0.0))).to_string())
        }
        "docFromLines" => {
            let mut l = a.split('\n').map(String::from);
            let d = lines::read(|| Ok(l.next()))?;
            ok(hold(s, Held::Doc(Box::new(d))))
        }
        "docFromJson" => {
            let d = Doc::from_json(&Json::parse(a)?)?;
            ok(hold(s, Held::Doc(Box::new(d))))
        }
        "docLoad" => {
            let d = load::load(&Json::parse(a)?, &Json::parse(b)?)?;
            ok(hold(s, Held::Doc(Box::new(d))))
        }
        "writerNew" => {
            let d = doc(s, h)?.clone();
            let mut p = Project::new(d);
            p.eng.book.salt = a.to_string();
            ok(hold(s, Held::Writer(Box::new(Writer::new(p)))))
        }
        "versionRead" => Ok(reads::read(version(s, h)?, a, &Json::parse(b)?)),
        // The export's files, their text in parts: `[{path, bytes, sha256, parts}]`.
        "versionExport" => Ok(version(s, h)?.read().export(&reads::export_options(&Json::parse(a)?)).map(|files| {
            let f = |f: &sapwood_core::project::export::File| obj! {"path": f.path.as_str(), "bytes": f.bytes, "sha256": f.sha256.as_str(), "parts": f.parts.iter().map(|p| Json::from(p.as_str())).collect::<Vec<_>>()};
            Json::from(files.iter().map(f).collect::<Vec<_>>()).to_string()
        })),
        "versionCount" => {
            let (e, w) = version(s, h)?.counts();
            ok(format!("[{e},{w}]"))
        }
        _ if op.starts_with("doc") => {
            let d = doc(s, h)?;
            match op {
                "docLines" => {
                    let mut out = String::new();
                    lines::write(d, |l| -> Result<(), ()> {
                        out.push_str(&l);
                        out.push('\n');
                        Ok(())
                    })
                    .map_err(|_| "unwritten")?;
                    out.pop();
                    ok(out)
                }
                "docJson" => ok(d.to_json().to_string()),
                "docHeader" => ok(Json::from(d.header_json(true)).to_string()),
                "docSchema" => ok(d.schema.json.to_string()),
                "docDiff" => {
                    let to = doc(s, a.parse().map_err(|_| "a document")?)?;
                    let only = if b.is_empty() { None } else { diff::sheets_touched(&ops(b)?) };
                    ok(diff::diff(d, to, only.as_ref(), None).to_string())
                }
                _ => Err(format!("No {op}")),
            }
        }
        _ if op.starts_with("writer") => {
            let w = writer(s, h)?;
            match op {
                "writerDoc" => {
                    let d = w.p.eng.doc.clone();
                    ok(hold(s, Held::Doc(Box::new(d))))
                }
                "writerSetSalt" => {
                    w.p.eng.book.salt = a.to_string();
                    ok(String::new())
                }
                // An op that doesn't apply is refused as "op", as the Node binding's OpError.
                "writerApply" => Ok(match w.p.apply(&ops(a)?) {
                    Ok(inverse) => Ok(Op::list_json(&inverse).to_string()),
                    Err(Fail::Op(m)) => refuse("op", m),
                    Err(f) => return Err(f.message().to_string()),
                }),
                "writerCall" => Ok(w.call(a, &Json::parse(b)?).map(|j| j.to_string())),
                "writerForget" => {
                    w.done.clear();
                    w.undone.clear();
                    ok(String::new())
                }
                "writerIssues" => {
                    let issues = w.p.validate();
                    let v = w.p.view();
                    ok(Json::from(issues.iter().map(|i| v.issue_json(i)).collect::<Vec<_>>()).to_string())
                }
                "writerProjection" => ok(w.p.view().projection().to_string()),
                "writerReferences" => ok(w.p.references(a, if b.is_empty() { None } else { Some(b) }).to_string()),
                "writerVersion" => {
                    let v = Arc::new(w.p.version());
                    ok(hold(s, Held::Version(v)))
                }
                _ => Err(format!("No {op}")),
            }
        }
        _ => Err(format!("No {op}")),
    }
}

fn doc(s: &State, h: u32) -> Result<&Doc, String> {
    match s.held.get(h as usize) {
        Some(Some(Held::Doc(d))) => Ok(d.as_ref()),
        _ => Err("Not a document".into()),
    }
}
fn writer(s: &mut State, h: u32) -> Result<&mut Writer, String> {
    match s.held.get_mut(h as usize) {
        Some(Some(Held::Writer(w))) => Ok(w),
        _ => Err("Not a writer".into()),
    }
}
fn version(s: &State, h: u32) -> Result<&Version, String> {
    match s.held.get(h as usize) {
        Some(Some(Held::Version(v))) => Ok(v),
        _ => Err("Not a version".into()),
    }
}
