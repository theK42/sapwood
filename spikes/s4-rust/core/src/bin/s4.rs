//! s4 check <doc.jsonl> <values.jsonl>: every formula's value and text against TypeScript's, and
//! each formula's text parsed again, against how it's stored.
use s4_core::{calc, expr, load, search, state::*};
use std::io::{BufRead, BufReader};
use std::time::Instant;

fn main() {
    let a: Vec<String> = std::env::args().collect();
    let share = a.get(4).is_none_or(|x| x != "apart");
    let t = Instant::now();
    let (mut st, mut w) = load::read(BufReader::with_capacity(1 << 20, std::fs::File::open(&a[2]).unwrap()), share).unwrap();
    println!("read: {:?}", t.elapsed());
    let t = Instant::now();
    let n = load::finish(&mut st, &mut w);
    println!("{n} formulas ({} kept) worked out: {:?}", st.formulas.len(), t.elapsed());
    // The edits zz-rust-base.ts makes before it lists the values.
    for (s, c, v) in [("Items1", "D1", "123"), ("Characters1", "E1", "123"), ("Characters1", "F2", "4.5")] {
        println!("{s}!{c}: {} worked out again", calc::set(&mut st, &mut w, s, c, v).unwrap());
    }
    let (mut same, mut bad) = (0u64, 0);
    let mut f = String::new();
    let mut texts = vec![];
    for line in BufReader::new(std::fs::File::open(&a[3]).unwrap()).lines() {
        let line = line.unwrap();
        if line.is_empty() { continue }
        let (sheet, row, col, value, formula): (String, String, String, serde_json::Value, String) = serde_json::from_str(&line).unwrap();
        let si = st.sheets.iter().position(|s| s.id == sheet).unwrap();
        let s = &st.sheets[si];
        let (r, c) = (s.rows.find(&row).unwrap(), s.cols.iter().position(|x| *x == col).unwrap());
        f.clear();
        let fx = s.formula(c, r);
        expr::render(&st, &st.formulas[fx as usize - 1].expr, si as u16, r, &mut f);
        let ok = match (s.cell(c, r), &value) {
            (Cell::Str(a), serde_json::Value::String(b)) => a == b,
            (Cell::Num(a), serde_json::Value::Number(b)) => a.to_bits() == b.as_f64().unwrap().to_bits(),
            (Cell::Bool(a), serde_json::Value::Bool(b)) => a == *b,
            (Cell::Empty, serde_json::Value::Null) => true,
            _ => false,
        };
        if ok && f == formula { same += 1 } else {
            bad += 1;
            if bad < 6 { println!("differs: {sheet} {row} {col}: {:?} {f}, not {value} {formula}", s.cell(c, r)) }
        }
        texts.push((si as u16, r, fx, formula));
    }
    println!("{same} the same, {bad} differ");
    let t = Instant::now();
    let parsed: Vec<_> = texts.iter().map(|(s, r, _, f)| expr::parse(&st, &f[1..], *s, *r).unwrap()).collect();
    println!("parsed from text and bound, one thread: {:?}", t.elapsed());
    if share {
        println!("{} not as stored", texts.iter().zip(&parsed).filter(|(t, p)| st.formulas[t.2 as usize - 1].expr != **p).count());
    }
    let t = Instant::now();
    println!("{}", search::search(&st, "against", 1)["more"]);
    println!("a search: {:?}", t.elapsed());
}
