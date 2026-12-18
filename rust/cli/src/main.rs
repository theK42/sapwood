//! The Rust core's debug command line (docs/rust-core.md): look into a document, apply ops to it,
//! and compare two. JSON out, for agents as much as people.

use sapwood_core::axis::Axis;
use sapwood_core::doc::{Doc, Sheet};
use sapwood_core::formula::cx::RuleEntity;
use sapwood_core::formula::engine::{Engine, Key};
use sapwood_core::formula::value::{Value, scalar_json};
use sapwood_core::json::{Json, Str};
use sapwood_core::op::Op;
use sapwood_core::project::read::Row;
use sapwood_core::project::reads;
use sapwood_core::project::version::Answer;
use sapwood_core::project::write::{Writer, calls};
use sapwood_core::project::{Project, View};
use sapwood_core::{apply, lines, obj, rebase, reconcile};
use std::fs::{File, create_dir_all};
use std::io::{BufRead, BufReader, BufWriter, Read, Write};
use std::path::{Component, Path};
use std::sync::Arc;
use std::time::Instant;

const HELP: &str = "sapwood-rust: look into a Sapwood document with the Rust core (debugging).

A document is a file of lines (core's docLines) or one JSON document. Output is JSON.
SHEET is a sheet's name or ID; ROW and COL are IDs, or positions from 1. OPS is a file
holding a JSON list of ops, or - for standard input.

  info DOC                          its sheets, packs and sizes, and how long it took to read
  schema DOC [NAME]                 its schema, or one definition
  rows DOC SHEET [FROM] [COUNT]     rows as [ID, [cells]], 20 from the first unless told
  cell DOC SHEET ROW COL            what a cell holds, its format and its row's flags
  value DOC SHEET ROW COL           what a cell's worked out to, its formula, what that reads, and
                                    the formulas that read the cell (cells as SHEET|ROW|COL, by ID)
  values DOC SHEET [FROM] [COUNT]   rows as worked out, as [ID, [values]]
  eval DOC FORMULA [ID TYPE]        a formula's value, as a validation rule of that entity or of none
  validate DOC [CODE]               what's wrong (only issues of that code), and how long it took
  entities DOC [TYPE]               how many entities of each type, or a type's entities
  entity DOC ID [TYPE]              an entity as read: each field's columns and value
  refs DOC ID [TYPE]                where an ID is defined and used
  layout DOC SHEET TYPE             the columns of a sheet that hold a type's fields
  read DOC NAME [ARGS]              a read of the API, as a server answers it, its arguments a JSON
                                    object (or -, for standard input); they're listed below
  export DOC DIR [ARGS]             write the exported files into a folder; ARGS as the read's
  formulas DOC                      how many formulas, how long they took, and how many give each error
  apply DOC OPS [OUT]               apply ops; prints their inverse, writes the document to OUT
  call DOC NAME [ARGS] [OUT]        a change or a preview, as a server makes it, its arguments a JSON
                                    object (or -); prints its answer, writes the document to OUT.
                                    Calls: CALLS (applySchema takes the schema as JSON, not YAML)
  diff DOC DOC                      the ops that take the first to the second
  rebase DOC THEIRS MINE [--mine]   rebase MINE (ops) over THEIRS; conflicts go to theirs, or to mine
  convert DOC OUT                   write it as lines

Reads, each with its arguments (? may be left out; sheets, rows and packs are by ID):
";

type Out<T> = Result<T, String>;

fn read(path: &str) -> Out<Doc> {
    let mut f = BufReader::with_capacity(1 << 20, File::open(path).map_err(|e| format!("{path}: {e}"))?);
    lines::read_any(move || {
        let mut l = String::new();
        f.read_line(&mut l).map(|n| (n > 0).then_some(l)).map_err(|e| e.to_string())
    })
    .map_err(|e| format!("{path}: {e}"))
}
fn write(doc: &Doc, path: &str) -> Out<()> {
    let save = || -> std::io::Result<()> {
        let mut out = BufWriter::with_capacity(1 << 20, File::create(path)?);
        lines::write(doc, |l| writeln!(out, "{l}"))?;
        out.flush()
    };
    save().map_err(|e| format!("{path}: {e}"))
}
fn ops(path: &str) -> Out<Vec<Op>> {
    let mut text = String::new();
    if path == "-" { std::io::stdin().read_to_string(&mut text) } else { File::open(path).and_then(|mut f| f.read_to_string(&mut text)) }.map_err(|e| format!("{path}: {e}"))?;
    Op::list(&Json::parse(&text)?)
}
fn sheet<'a>(doc: &'a Doc, name: &str) -> Out<&'a Arc<Sheet>> {
    doc.sheets.get(name).or_else(|| doc.sheets.values().find(|s| *s.name == *name)).ok_or_else(|| format!("No sheet {name}. There are: {}", doc.sheets.values().map(|s| &*s.name).collect::<Vec<_>>().join(", ")))
}
fn place(a: &Axis, at: &str, what: &str) -> Out<u32> {
    a.find(at).or_else(|| at.parse::<usize>().ok().and_then(|n| a.iter().nth(n.checked_sub(1)?))).ok_or_else(|| format!("No {what} {at}: there are {}", a.len()))
}
fn content(s: &Sheet, row: u32, col: u32) -> Json {
    s.content(row, col).map(|c| c.to_json()).into()
}

/// Rows of a sheet, 20 from the first unless told.
fn rows(s: &Sheet, rest: &[&str], mut cell: impl FnMut(u32, u32) -> Json) -> Out<Json> {
    let from = rest.first().map_or(Ok(None), |r| place(&s.rows, r, "row").map(Some))?;
    let count: usize = rest.get(1).map_or(Ok(20), |n| n.parse().map_err(|_| format!("Not a count: {n}")))?;
    let cols: Vec<Json> = s.cols.iter().map(|c| s.cols.id(c).into()).collect();
    let rows = from.into_iter().chain(s.rows.iter_after(from)).take(count);
    let rows: Vec<Json> = rows.map(|r| vec![Json::from(s.rows.id(r)), s.cols.iter().map(|c| cell(r, c)).collect::<Vec<_>>().into()].into()).collect();
    Ok(obj! {"cols": cols, "rows": rows})
}
/// A document with its formulas worked out, and how long that took in ms.
fn worked_out(path: &str) -> Out<(Engine, f64)> {
    let doc = read(path)?;
    let t = Instant::now();
    let mut e = Engine::new(doc);
    e.flush();
    Ok((e, (t.elapsed().as_secs_f64() * 1000.0).round()))
}
fn each_entity(v: &View, mut f: impl FnMut(&sapwood_core::project::read::Entity)) {
    for r in v.data() {
        for &row in r.rows() {
            if let Row::Entity(e, _) = r.read(row) {
                f(&e);
            }
        }
    }
}
fn value(v: Value) -> Json {
    match v {
        Value::Array(a) => a.rows.rows().map(|r| Json::from(r.iter().map(scalar_json).collect::<Vec<_>>())).collect::<Vec<_>>().into(),
        v => scalar_json(&v.scalar()),
    }
}

fn info(doc: &Doc, ms: f64) -> Json {
    let sheets: Vec<Json> = doc
        .sheets
        .values()
        .map(|s| {
            obj! {
                "id": &s.id, "name": &s.name, "pack": &s.pack, "kind": s.kind.name(), "rows": s.rows.len(), "deletedRows": s.rows.len() - s.rows.live_len(), "cols": s.cols.len(),
                "cells": s.cells.len(), "formats": s.formats.len(), "cellBytes": s.cells.bytes(),
            }
        })
        .collect();
    let packs: Vec<Json> = doc.packs.values().map(|p| p.to_json()).collect();
    let experiments: Vec<Json> = doc.experiments.values().map(|x| x.to_json()).collect();
    let sum = |f: fn(&Arc<Sheet>) -> usize| doc.sheets.values().map(f).sum::<usize>();
    obj! {
        "readMs": ms.round(), "rows": sum(|s| s.rows.len()), "cells": sum(|s| s.cells.len()), "cellBytes": sum(|s| s.cells.bytes()),
        "schemaNodes": doc.schema.nodes().len(), "packs": packs, "experiments": experiments, "sheets": sheets,
    }
}

/// A read's arguments: a JSON object.
fn arguments(a: &[&str]) -> Out<Json> {
    let text = match a {
        [] => return Ok(Json::Obj(Default::default())),
        ["-"] => std::io::read_to_string(std::io::stdin()).map_err(|e| e.to_string())?,
        [a, ..] => a.to_string(),
    };
    Json::parse(&text).ok().filter(|j| matches!(j, Json::Obj(_))).ok_or_else(|| format!("Not a JSON object: {text}"))
}
fn said<T>(a: Answer<T>) -> Out<T> {
    a.map_err(|r| format!("{}: {}", r.code, r.message))
}
fn help() -> String {
    HELP.replace("CALLS", &calls::CALLS.join(", ")) + &reads::READS.lines().map(|l| format!("  {l}")).collect::<Vec<_>>().join("\n")
}

fn run(args: &[&str]) -> Out<()> {
    let fail = |f: sapwood_core::doc::Fail| f.message().to_string();
    let say = |j: Json| println!("{j}");
    match args {
        ["info", doc] => {
            let t = Instant::now();
            let d = read(doc)?;
            say(info(&d, t.elapsed().as_secs_f64() * 1000.0));
        }
        ["schema", doc] => say(read(doc)?.schema.json.clone()),
        ["schema", doc, name] => {
            let d = read(doc)?;
            let n = d.schema.nodes().iter().find(|(id, n)| ***id == **name || n.def.text("name").is_some_and(|x| **x == **name));
            say(n.map(|(_, n)| n.def.clone()).ok_or_else(|| format!("Nothing called {name} in the schema"))?);
        }
        ["rows", doc, name, rest @ ..] if rest.len() <= 2 => {
            let d = read(doc)?;
            let s = sheet(&d, name)?;
            say(rows(s, rest, |r, c| content(s, r, c))?);
        }
        ["cell", doc, name, row, col] => {
            let d = read(doc)?;
            let s = sheet(&d, name)?;
            let (r, c) = (place(&s.rows, row, "row")?, place(&s.cols, col, "column")?);
            let (row, col) = (s.rows.id(r), s.cols.id(c));
            let flags: Vec<Json> = s.flags_at(row).iter().map(|f: &Str| f.into()).collect();
            let format = s.format_at(row, col).map_or(Ok(Json::Null), |f| Json::parse(f))?;
            say(obj! {"row": row, "col": col, "deleted": !(s.rows.live(r) && s.cols.live(c)), "content": content(s, r, c), "format": format, "rowFlags": flags});
        }
        ["value", doc, name, row, col] => {
            let (e, _) = worked_out(doc)?;
            let s = sheet(&e.doc, name)?;
            let k = Key::new(e.book.find(&s.id).expect("a sheet"), place(&s.rows, row, "row")?, place(&s.cols, col, "column")?);
            let spill = e.spill_area(k).map(|(from, h, w)| obj! {"from": e.key_text(from), "rows": h, "cols": w});
            say(obj! {
                "cell": e.key_text(k), "value": scalar_json(&e.value(k)), "formula": e.formula_text(k), "graph": e.graph(k), "spill": spill,
                "needs": e.spill_needs(k).map(|(h, w)| obj! {"rows": h, "cols": w}),
            });
        }
        ["values", doc, name, rest @ ..] if rest.len() <= 2 => {
            let (e, _) = worked_out(doc)?;
            let s = sheet(&e.doc, name)?;
            let n = e.book.find(&s.id).expect("a sheet");
            say(rows(s, rest, |r, c| scalar_json(&e.value(Key::new(n, r, c))))?);
        }
        ["eval", doc, formula, of @ ..] if matches!(of.len(), 0 | 2) => {
            let rule = Engine::rule(formula.strip_prefix('=').unwrap_or(formula))?;
            let entity = of.first().zip(of.get(1)).map(|(id, ty)| RuleEntity { id: (*id).into(), ty: (*ty).into() });
            say(worked_out(doc)?.0.eval_rule(&rule, entity, value));
        }
        ["validate", doc, code @ ..] if code.len() <= 1 => {
            let doc = read(doc)?;
            let t = Instant::now();
            let mut p = Project::new(doc);
            p.eng.flush();
            let worked = t.elapsed();
            let all = p.validate();
            let ms = |d: std::time::Duration| (d.as_secs_f64() * 1000.0).round();
            let took = obj! {"formulasMs": ms(worked), "validateMs": ms(t.elapsed() - worked)};
            let v = p.view();
            let mut by = std::collections::BTreeMap::<&str, usize>::new();
            all.iter().for_each(|i| *by.entry(i.code).or_default() += 1);
            let by: Vec<Json> = by.into_iter().map(|(code, n)| obj! {"code": code, "count": n}).collect();
            let issues: Vec<Json> = all.iter().filter(|i| code.first().is_none_or(|c| i.code == *c)).map(|i| v.issue_json(i)).collect();
            say(obj! {"errors": all.iter().filter(|i| !i.warning).count(), "warnings": all.iter().filter(|i| i.warning).count(), "took": took, "codes": by, "issues": issues});
        }
        ["entities", doc, ty @ ..] if ty.len() <= 1 => {
            let (e, _) = worked_out(doc)?;
            let v = View::new(&e);
            let mut by = std::collections::BTreeMap::<String, (usize, Vec<Json>)>::new();
            each_entity(&v, |x| {
                if ty.first().is_none_or(|t| *x.ty.name == **t) {
                    let (count, l) = by.entry(x.ty.name.to_string()).or_default();
                    *count += 1;
                    if !ty.is_empty() {
                        l.push(v.entity_json(x));
                    }
                }
            });
            let one = |(t, (count, l)): (String, (usize, Vec<Json>))| {
                let o = obj! {"type": t, "count": count};
                if ty.is_empty() { o } else { o.with("entities", l.into()) }
            };
            say(by.into_iter().map(one).collect::<Vec<_>>().into());
        }
        ["entity", doc, id, ty @ ..] if ty.len() <= 1 => {
            let (e, _) = worked_out(doc)?;
            let v = View::new(&e);
            let mut out = Vec::new();
            each_entity(&v, |x| {
                if x.id.as_ref().is_some_and(|i| **i == **id) && ty.first().is_none_or(|t| *x.ty.name == **t) {
                    out.push(v.entity_json(x));
                }
            });
            if out.is_empty() {
                return Err(format!("No entity {id}"));
            }
            say(out.into());
        }
        ["refs", doc, id, ty @ ..] if ty.len() <= 1 => say(Project::new(read(doc)?).references(id, ty.first().copied())),
        ["layout", doc, name, ty] => {
            let (e, _) = worked_out(doc)?;
            let n = e.book.find(&sheet(&e.doc, name)?.id).expect("a sheet");
            say(View::new(&e).layout_json(n, ty).ok_or_else(|| format!("No type {ty}, or {name} holds no entities"))?);
        }
        ["read", doc, name, args @ ..] if args.len() <= 1 => println!("{}", said(reads::read(&Project::new(read(doc)?).version(), name, &arguments(args)?))?),
        ["export", doc, dir, args @ ..] if args.len() <= 1 => {
            let args = arguments(args)?;
            let v = Project::new(read(doc)?).version();
            let t = Instant::now();
            let files = said(v.read().export(&reads::export_options(&args)))?;
            let ms = (t.elapsed().as_secs_f64() * 1000.0).round();
            for f in &files {
                let path = Path::new(&f.path);
                if !path.components().all(|c| matches!(c, Component::Normal(_))) {
                    return Err(format!("{} isn't a path inside a folder", f.path));
                }
                let path = Path::new(dir).join(path);
                let save = || -> std::io::Result<()> {
                    create_dir_all(path.parent().expect("a folder"))?;
                    let mut out = File::create(&path)?;
                    f.parts.iter().try_for_each(|p| out.write_all(p.as_bytes()))
                };
                save().map_err(|e| format!("{}: {e}", path.display()))?;
            }
            let files: Vec<Json> = files.iter().map(|f| obj! {"path": &f.path[..], "bytes": f.bytes, "sha256": &f.sha256[..]}).collect();
            say(obj! {"ms": ms, "files": files});
        }
        ["formulas", doc] => {
            let (e, ms) = worked_out(doc)?;
            let (mut formulas, mut errors) = (0usize, std::collections::BTreeMap::<String, (usize, String)>::new());
            for (id, s) in &e.doc.sheets {
                let n = e.book.find(id).expect("a sheet");
                for (r, c, _) in s.cells.iter().filter(|x| matches!(x.2, sapwood_core::grid::Slot::Formula(..))) {
                    let k = Key::new(n, r, c);
                    formulas += 1;
                    if let Some(code) = scalar_json(&e.value(k)).get("e").and_then(|e| e.str()) {
                        errors.entry(code.to_string()).or_insert_with(|| (0, e.key_text(k))).0 += 1;
                    }
                }
            }
            let errors: Vec<Json> = errors.into_iter().map(|(code, (n, first))| obj! {"error": code, "count": n, "first": first}).collect();
            say(obj! {"formulas": formulas, "ms": ms, "errors": errors});
        }
        ["apply", doc, list, out @ ..] if out.len() <= 1 => {
            let mut d = read(doc)?;
            let back = apply::apply_all(&mut d, &ops(list)?).map_err(fail)?;
            if let [out] = out {
                write(&d, out)?;
            }
            say(Op::list_json(&back));
        }
        ["call", doc, name, rest @ ..] if rest.len() <= 2 => {
            let mut w = Writer::new(Project::new(read(doc)?));
            let answer = said(w.call(name, &arguments(&rest[..rest.len().min(1)])?))?;
            if let [_, out] = rest {
                write(&w.p.eng.doc, out)?;
            }
            say(answer);
        }
        ["diff", a, b] => {
            let (a, b) = (read(a)?, read(b)?);
            let list = reconcile::reconcile(&a, &b).map_err(fail)?;
            say(Op::list_json(&list.ok_or("They differ in which definitions, packs, experiments or sheets there are, which ops alone can't say")?));
        }
        ["rebase", doc, theirs, mine, how @ ..] if matches!(how, [] | ["--mine"]) => {
            let side = if how.is_empty() { rebase::Side::Theirs } else { rebase::Side::Mine };
            let r = rebase::rebase(&read(doc)?, &ops(theirs)?, &ops(mine)?, &mut |_| side, false).map_err(fail)?;
            say(obj! {"ops": Op::list_json(&r.ops), "conflicts": r.conflicts.iter().map(|c| c.to_json()).collect::<Vec<_>>()});
        }
        ["convert", doc, out] => write(&read(doc)?, out)?,
        [] | ["help" | "--help" | "-h"] => println!("{}", help()),
        _ => return Err(format!("Not a command, or not its arguments: {}\n\n{}", args.join(" "), help())),
    }
    Ok(())
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let Err(e) = lines::roomy(|| run(&args.iter().map(|a| a.as_str()).collect::<Vec<_>>())) {
        eprintln!("{e}");
        std::process::exit(1);
    }
}
