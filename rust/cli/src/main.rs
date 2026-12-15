//! The Rust core's debug command line (docs/rust-core.md): look into a document, apply ops to it,
//! and compare two. JSON out, for agents as much as people.

use sapwood_core::axis::Axis;
use sapwood_core::doc::{Doc, Sheet};
use sapwood_core::json::{Json, Str};
use sapwood_core::op::Op;
use sapwood_core::{apply, lines, obj, rebase, reconcile};
use std::fs::File;
use std::io::{BufRead, BufReader, BufWriter, Read, Write};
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
  apply DOC OPS [OUT]               apply ops; prints their inverse, writes the document to OUT
  diff DOC DOC                      the ops that take the first to the second
  rebase DOC THEIRS MINE [--mine]   rebase MINE (ops) over THEIRS; conflicts go to theirs, or to mine
  convert DOC OUT                   write it as lines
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
            let from = rest.first().map_or(Ok(None), |r| place(&s.rows, r, "row").map(Some))?;
            let count: usize = rest.get(1).map_or(Ok(20), |n| n.parse().map_err(|_| format!("Not a count: {n}")))?;
            let cols: Vec<Json> = s.cols.iter().map(|c| s.cols.id(c).into()).collect();
            let rows: Vec<Json> = from
                .into_iter()
                .chain(s.rows.iter_after(from))
                .take(count)
                .map(|r| vec![Json::from(s.rows.id(r)), s.cols.iter().map(|c| content(s, r, c)).collect::<Vec<_>>().into()].into())
                .collect();
            say(obj! {"cols": cols, "rows": rows});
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
        ["apply", doc, list, out @ ..] if out.len() <= 1 => {
            let mut d = read(doc)?;
            let back = apply::apply_all(&mut d, &ops(list)?).map_err(fail)?;
            if let [out] = out {
                write(&d, out)?;
            }
            say(Op::list_json(&back));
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
        [] | ["help" | "--help" | "-h"] => print!("{HELP}"),
        _ => return Err(format!("Not a command, or not its arguments: {}\n\n{HELP}", args.join(" "))),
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
