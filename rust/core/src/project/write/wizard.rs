//! Wizards (DESIGN §9.3, core's api/wizard.ts): a run's plan, from a wizard and its parameters, and
//! its packs, sheets and rows made as one change. Parameters are checked (required, pattern, list
//! lengths); each row is repeated for `forEach` and kept or skipped by `when`; then `{…}` is filled
//! in its ID and fields.
//!
//! Templates: `{param}`, `{param.field}`, the row's item `{r}`, `{r.field}` and `{r.index}`, and a
//! named row's IDs `{rewardRows.ids}`. A value that's a placeholder alone keeps what it names as it
//! is; otherwise it's written into the text. A field value that starts with `=` is a formula.
//!
//! And translators' files back in (§15.5): their lines, which JavaScript reads from CSV or XLIFF.

use super::super::overrides::{basis_of, source_text};
use super::super::values::with_pattern;
use super::super::version::{Answer, refuse};
use super::{Change, Planned, Who, Writer, bad, set_cell, text};
use crate::doc::{AxisKind, Kind};
use crate::formula::book::SheetN;
use crate::formula::js;
use crate::json::{Json, Map, Str};
use crate::obj;
use crate::op::Op;
use crate::resolve::FieldType;
use crate::text::{js_space, js_trim};
use indexmap::IndexMap;
use std::collections::{HashMap, HashSet};

/// What names stand for: None, JavaScript's undefined, isn't kept.
type Scope = HashMap<Str, Json>;

struct PlannedRow {
    ty: Str,
    id: String,
    fields: Map,
    /// The sheet it goes on, by name, and its pack by name.
    sheet: (String, String),
}
struct Plan {
    sheet: (String, String),
    /// Sheets that aren't there are made, rows' own too.
    create: bool,
    /// Made first by the steps, unless they're there: each pack's name and parent, and sheet's name and pack.
    packs: Vec<(String, String)>,
    sheets: Vec<(String, String)>,
    rows: Vec<PlannedRow>,
}

/// As JavaScript's String says it.
fn string(v: Option<&Json>) -> String {
    match v {
        None => "undefined".into(),
        Some(Json::Null) => "null".into(),
        Some(Json::Str(t)) => t.to_string(),
        Some(Json::Arr(l)) => join(l, ","),
        Some(Json::Obj(_)) => "[object Object]".into(),
        Some(v) => v.to_string(),
    }
}
fn join(l: &[Json], with: &str) -> String {
    l.iter().map(|x| if matches!(x, Json::Null) { String::new() } else { string(Some(x)) }).collect::<Vec<_>>().join(with)
}
fn word(s: &str) -> usize {
    s.bytes().take_while(|b| b.is_ascii_alphanumeric() || *b == b'_').count()
}
fn name_len(s: &str) -> usize {
    if s.starts_with(|c: char| c.is_ascii_digit()) { 0 } else { word(s) }
}

/// A placeholder at the start of a text: what it names, and how long it is.
fn placeholder(t: &str) -> Option<(&str, usize)> {
    let inner = t.strip_prefix('{')?;
    let mut n = Some(name_len(inner)).filter(|n| *n > 0)?;
    while inner[n..].starts_with('.') {
        n += 1 + Some(word(&inner[n + 1..])).filter(|n| *n > 0)?;
    }
    inner[n..].starts_with('}').then_some((&inner[..n], n + 2))
}
fn lookup(scope: &Scope, path: &str) -> Option<Json> {
    let mut parts = path.split('.');
    let mut v = scope.get(parts.next()?)?.clone();
    for k in parts {
        v = match &v {
            Json::Arr(l) if k == "length" => l.len().into(),
            Json::Arr(l) => l.get(k.parse::<usize>().ok().filter(|i| i.to_string() == k)?)?.clone(),
            v => v.get(k)?.clone(),
        };
    }
    Some(v)
}

/// A template filled: a placeholder alone keeps its value; text gets them written in.
fn fill(t: &Json, scope: &Scope) -> Option<Json> {
    Some(match t {
        Json::Str(t) => {
            if let Some((path, n)) = placeholder(t)
                && n == t.len()
            {
                return lookup(scope, path);
            }
            let (mut out, mut rest) = (String::new(), &**t);
            while let Some(i) = rest.find('{') {
                out.push_str(&rest[..i]);
                rest = &rest[i..];
                let Some((path, n)) = placeholder(rest) else {
                    out.push('{');
                    rest = &rest[1..];
                    continue;
                };
                match lookup(scope, path) {
                    None | Some(Json::Null) => {}
                    Some(Json::Arr(l)) => out.push_str(&join(&l, ", ")),
                    Some(v @ Json::Obj(_)) => out.push_str(&v.to_string()),
                    v => out.push_str(&string(v.as_ref())),
                }
                rest = &rest[n..];
            }
            out.push_str(rest);
            out.as_str().into()
        }
        Json::Arr(l) => l.iter().map(|x| fill(x, scope).unwrap_or(Json::Null)).collect::<Vec<_>>().into(),
        Json::Obj(o) => o.iter().filter_map(|(k, v)| Some((k.clone(), fill(v, scope)?))).collect::<Map>().into(),
        t => t.clone(),
    })
}
/// A template as trimmed text.
fn filled(t: Option<&Json>, scope: &Scope) -> String {
    match t.and_then(|t| fill(t, scope)) {
        None | Some(Json::Null) => String::new(),
        v => js_trim(&string(v.as_ref())).into(),
    }
}

/// `param`, `!param`, or `param == value` (`!=` too).
fn holds(when: &str, scope: &Scope) -> bool {
    let t = when.trim_matches(js_space);
    let n = name_len(t);
    let rest = t[n..].trim_start_matches(js_space);
    if let Some(is) = ["==", "!="].into_iter().find(|op| n > 0 && rest.starts_with(op)) {
        let to = rest[2..].trim_start_matches(js_space);
        if !to.contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
            let quote = |c: char| c == '"' || c == '\'';
            let to = to.strip_prefix(quote).unwrap_or(to);
            let to = to.strip_suffix(quote).unwrap_or(to);
            let v = scope.get(&t[..n]).filter(|v| !matches!(v, Json::Null)).map_or(String::new(), |v| string(Some(v)));
            return (v == *to) == (is == "==");
        }
    }
    let (not, name) = t.strip_prefix('!').map_or((false, t), |t| (true, t));
    let truthy = match scope.get(name.trim_matches(js_space)) {
        None | Some(Json::Null | Json::Bool(false)) => false,
        Some(Json::Str(t)) => !t.is_empty(),
        Some(Json::Num(n)) => *n != 0.0,
        Some(Json::Arr(l)) => !l.is_empty(),
        _ => true,
    };
    not != truthy
}

/// The plan for a run, or the problems that stop it. `given` is by name; a missing or blank one takes its default.
fn plan(w: &Json, given: &Map) -> Result<Plan, Vec<String>> {
    let empty = Map::new();
    let params = w.get("params").and_then(Json::obj).unwrap_or(&empty);
    let mut problems = Vec::new();
    let mut scope = Scope::new();
    for (name, d) in params.iter() {
        let ty = d.text("type").map_or("", |t| t);
        let there = |v: &&Json| !matches!(v, Json::Null) && !matches!(v, Json::Str(t) if js_trim(t).is_empty());
        // Left blank, it takes its default: a required one with a default is never missing.
        let mut v = given.get(name).filter(there).cloned();
        v = v.or_else(|| d.get("default").filter(|v| !matches!(v, Json::Null)).cloned()).or_else(|| (ty == "pack").then(|| "root".into()));
        if let Some(Json::Str(t)) = &v
            && matches!(ty, "int" | "float")
            && !js_trim(t).is_empty()
            && js::number(t).is_finite()
        {
            v = Some(js::number(t).into());
        }
        let items = v.as_ref().and_then(Json::arr).map(|l| l.len() as f64);
        let blank = v.is_none() || items == Some(0.0) || matches!(&v, Some(Json::Str(t)) if t.is_empty());
        if blank && matches!(d.get("required"), Some(Json::Bool(true))) {
            problems.push(format!("{name} is required"));
        }
        if let (Some(Json::Str(t)), Some(p)) = (&v, d.text("pattern").filter(|p| !p.is_empty()))
            && !t.is_empty()
        {
            problems.extend(with_pattern(p, |p| (!p.test(t)).then(|| format!("{name} must {}", p.says))).flatten());
        }
        let count = |k: &str| if let Some(Json::Num(n)) = d.get(k) { Some(*n) } else { None };
        if let Some(min) = count("minItems").filter(|min| items.is_none_or(|n| n < *min)) {
            problems.push(format!("{name} needs at least {} {}", js::show(min), if min == 1.0 { "item" } else { "items" }));
        }
        if let Some(max) = count("maxItems").filter(|max| items.is_some_and(|n| n > *max)) {
            problems.push(format!("{name} takes at most {} items", js::show(max)));
        }
        if ty.starts_with("list<") && v.is_some() && items.is_none() {
            problems.push(format!("{name} is a list"));
        }
        scope.extend(v.map(|v| (name.clone(), v)));
    }
    let called = w.text("name").map_or("", |n| n);
    problems.extend(given.iter().filter(|(k, _)| !params.has(k)).map(|(k, _)| format!("{called} has no parameter {k}")));
    if !problems.is_empty() {
        return Err(problems);
    }

    // Rows as they'll be: repeated and kept or skipped, each with its scope; then the named rows' IDs.
    let list = |k: &str| w.get(k).and_then(Json::arr).map_or(&[][..], |l| l);
    let on = |x: &Json| x.get("when").is_none_or(|t| holds(&string(Some(t)), &scope));
    let mut all: Vec<(&Json, Scope)> = Vec::new();
    for row in list("rows").iter().filter(|r| on(r)) {
        let Some(each) = row.text("forEach") else {
            all.push((row, scope.clone()));
            continue;
        };
        for (i, item) in scope.get(each).and_then(Json::arr).into_iter().flatten().enumerate() {
            let item = if item.obj().is_some() { item.clone() } else { obj! {"value": item.clone()} };
            let mut s = scope.clone();
            s.insert(row.text("as").cloned().unwrap_or_else(|| "item".into()), item.with("index", i.into()));
            all.push((row, s));
        }
    }
    let ids: Vec<String> = all.iter().map(|(r, s)| filled(r.get("id"), s)).collect();
    let mut named: IndexMap<Str, Vec<Json>> = IndexMap::new();
    let name = |r: &Json| r.text("name").filter(|n| !n.is_empty()).cloned();
    all.iter().zip(&ids).for_each(|((r, _), id)| name(r).into_iter().for_each(|n| named.entry(n).or_default().push(id.as_str().into())));
    for n in list("rows").iter().filter_map(name) {
        named.entry(n).or_default();
    }

    let pack = |x: &Json, s: &Scope| Some(filled(x.get("pack"), s)).filter(|p| !p.is_empty()).unwrap_or_else(|| "root".into());
    let home = w.get("sheet").unwrap_or(&Json::Null);
    let sheet = (filled(home.get("name"), &scope), pack(home, &scope));
    let mut rows = Vec::new();
    for ((r, s), id) in all.into_iter().zip(ids) {
        let pack = if r.get("pack").is_some() { pack(r, &s) } else { sheet.1.clone() };
        let own = Some(filled(r.get("sheet"), &s)).filter(|n| !n.is_empty()).unwrap_or_else(|| sheet.0.clone());
        let mut full = s;
        full.extend(named.iter().map(|(n, ids)| (n.clone(), obj! {"ids": ids.clone()})));
        let mut fields = Map::new();
        for (k, t) in r.get("fields").and_then(Json::obj).into_iter().flat_map(Map::iter) {
            let v = match fill(t, &full) {
                None | Some(Json::Null) => continue,
                Some(Json::Str(t)) if t.is_empty() => continue,
                Some(Json::Str(t)) if t.starts_with('=') => obj! {"$formula": &t},
                Some(v) => v,
            };
            fields.set(k.clone(), v);
        }
        rows.push(PlannedRow { ty: r.text("type").cloned().unwrap_or_default(), id, fields, sheet: (own, pack) });
    }
    let mut seen: HashSet<String> = HashSet::new();
    for r in &rows {
        let first = seen.insert(r.id.to_lowercase());
        if r.id.is_empty() {
            problems.push(format!("A {} row's ID came out blank", r.ty));
        } else if !first {
            problems.push(format!("Two rows would both be {}", r.id));
        }
    }
    if !problems.is_empty() {
        return Err(problems);
    }
    let (mut packs, mut sheets) = (Vec::new(), Vec::new());
    for st in list("steps").iter().filter(|s| on(s)) {
        if st.get("createPack").is_some() {
            let parent = Some(filled(st.get("parent"), &scope)).filter(|p| !p.is_empty()).unwrap_or_else(|| "root".into());
            packs.push((filled(st.get("createPack"), &scope), parent));
        } else if st.get("createSheet").is_some() {
            sheets.push((filled(st.get("createSheet"), &scope), pack(st, &scope)));
        }
    }
    Ok(Plan { sheet, create: matches!(home.get("create"), Some(Json::Bool(true))), packs, sheets, rows })
}

/// What a run made, for its report.
#[derive(Default)]
struct Ran {
    rows: Vec<(SheetN, Str, Str, Str)>,
    packs: Vec<Json>,
    sheets: Vec<Json>,
}

impl Writer {
    /// Run a wizard: its packs and sheets made, then its rows, as one change. `cursor`
    /// (`{sheet, pack, row}`) is where a wizard that goes at the cursor puts them.
    pub fn run_wizard(&mut self, name: &str, params: &Map, cursor: Option<&Json>) -> Answer<Change> {
        let before = self.issue_counts();
        let mut ran = Ran::default();
        let mut change = self.write(false, false, |w| Ok(Planned { ops: w.wizard_ops(name, params, cursor, &mut ran)?, formulas: Some(Vec::new()), ..Planned::default() }))?;
        let made = |(n, row, id, ty): &(SheetN, Str, Str, Str)| {
            let s = self.s(*n);
            let at = self.address((*n, s.rows.ids.find(row).expect("just made")), self.cols(*n)[0]);
            obj! {"id": id, "type": ty, "sheet": &s.name, "cell": at.get("cell").cloned().expect("a cell")}
        };
        let made: Vec<Json> = ran.rows.iter().map(made).collect();
        let issues = self.new_issues(before);
        change.more.set("report", obj! {"made": made, "sheets": ran.sheets, "packs": ran.packs, "issues": issues});
        Ok(change)
    }

    fn wizard_ops(&mut self, name: &str, params: &Map, cursor: Option<&Json>, ran: &mut Ran) -> Answer<Vec<Op>> {
        let schema = self.schema();
        let Some(w) = schema.section("wizards").iter().find(|w| w.text("name").is_some_and(|n| **n == *name)) else { return refuse("not-found", format!("No wizard called {name}")) };
        let plan = plan(w, params).or_else(|p| bad(format!("{} can't run: {}", w.text("title").map_or(name, |t| t), p.join("; "))))?;
        // The steps: packs, then sheets, each only if it isn't there.
        for (name, parent) in &plan.packs {
            if self.doc().packs.values().any(|p| *p.name == **name) {
                continue;
            }
            if name.is_empty() || name.contains('/') {
                return bad(format!("A pack's name is non-empty text without a / (got \"{name}\")"));
            }
            let parent = self.pack(parent)?;
            self.stage(Op::CreatePack { pack: self.fresh_pack(name), name: name.as_str().into(), parent, after: None })?;
            ran.packs.push(name.as_str().into());
        }
        for (name, pack) in &plan.sheets {
            let pack = self.pack(pack)?;
            if self.p.eng.book.find_sheet(self.doc(), &pack, name).is_some() {
                continue;
            }
            let sheet = self.fresh_sheet();
            self.stage(Op::CreateSheet { sheet, name: name.as_str().into(), pack, kind: Kind::Data, after: None, contents: None })?;
            ran.sheets.push(name.as_str().into());
        }
        // Where the rows go: each sheet's together, in template order. The wizard's own sheet takes
        // the cursor; other sheets (and it, with no cursor) the wizard's position.
        let mut groups: IndexMap<&(String, String), Vec<&PlannedRow>> = IndexMap::new();
        plan.rows.iter().for_each(|r| groups.entry(&r.sheet).or_default().push(r));
        let flag: Str = format!("wizard:{name}").into();
        let position = w.text("position").map_or("", |p| p);
        let mut ops = Vec::new();
        for (at, rows) in groups {
            let mut spacing = if let Some(Json::Num(n)) = w.get("spacing") { *n as usize } else { 0 };
            let (sheet, after) = if let Some(cursor) = cursor.filter(|_| position == "cursor" && *at == plan.sheet) {
                spacing = 0;
                let name = cursor.text("sheet").map_or("undefined", |s| s);
                let sheet = self.any_sheet(name, cursor.text("pack"))?;
                if self.s(sheet).kind != Kind::Data {
                    return bad(format!("{name} is a scratch sheet: it has no layouts"));
                }
                let row = if let Some(Json::Num(n)) = cursor.get("row") { *n } else { 0.0 };
                if row < 1.0 || row.fract() != 0.0 {
                    return bad("The cursor is a row number, from 1");
                }
                let (row, live) = (row as usize, self.rows(sheet));
                let after = if row > 1 { live.get(row.min(live.len() + 1) - 2).copied() } else { None };
                if row > live.len() + 1 {
                    self.grow(sheet, AxisKind::Row, row - 1)?;
                }
                (sheet, after)
            } else {
                let pack = self.pack(&at.1)?;
                let sheet = match self.p.eng.book.find_sheet(self.doc(), &pack, &at.0) {
                    Some(n) if self.s(n).kind != Kind::Data => return bad(format!("{} is a scratch sheet: entities live on data sheets", at.0)),
                    Some(n) => n,
                    None if !plan.create => return refuse("not-found", format!("No sheet called {} in pack {}: the wizard doesn't make it", at.0, at.1)),
                    None => {
                        ran.sheets.push(at.0.as_str().into());
                        self.new_sheet(&at.0, &pack)?
                    }
                };
                let s = self.s(sheet);
                let last = || self.rows(sheet).iter().rev().copied().find(|r| s.flags.get(r).is_some_and(|l| l.contains(&flag)));
                (sheet, if position == "afterLastGroup" { last() } else { None }.or_else(|| self.last_used_row(sheet)))
            };
            if after.is_none() {
                spacing = 0;
            }
            self.grow_cols(sheet, 2)?;
            let to = self.sheet_id(sheet);
            let ids = self.fresh(sheet, AxisKind::Row, spacing + rows.len());
            let after = after.map(|r| self.row_id((sheet, r)));
            self.stage(Op::Insert { sheet: to.clone(), axis: AxisKind::Row, after, ids: ids.clone() })?;
            for (r, row) in rows.into_iter().zip(&ids[spacing..]) {
                let Some(t) = schema.resolved().types.get(&r.ty).filter(|t| !t.singleton) else { return refuse("unknown-type", format!("No entity type called {}", r.ty)) };
                let id = self.new_id(Some(&r.id.as_str().into()), &r.ty, None)?;
                let (a, b) = (self.col_at(sheet, 1)?, self.col_at(sheet, 2)?);
                ops.push(set_cell(&to, row, &a, text(r.ty.clone())));
                ops.push(set_cell(&to, row, &b, text(id.clone())));
                ops.push(Op::SetRowFlag { sheet: to.clone(), row: row.clone(), flag: flag.clone(), on: true });
                let e = Who { ty: r.ty.clone(), id: Some(id.clone()), cond: None, active: true, sheet, row: self.s(sheet).rows.ids.find(row), row_id: row.clone() };
                for (k, v) in r.fields.iter() {
                    // Text for a field that isn't text is read as it would be typed: JSON, a number, TRUE.
                    let ty = t.named(k).map(|f| &f.ty);
                    let typed = ty.is_some_and(|t| matches!(t, FieldType::List(_) | FieldType::Struct(_) | FieldType::Union(_)) || ["json", "int", "float", "bool"].iter().any(|k| t.is(k)));
                    let value = v.str().filter(|_| typed).and_then(|v| Json::parse(&if ty.is_some_and(|t| t.is("bool")) { v.to_lowercase() } else { v.to_string() }).ok());
                    // Left as text if it doesn't read: the field says what's wrong.
                    ops.extend(self.field_ops(&e, k, value.as_ref().unwrap_or(v), false)?);
                }
                ran.rows.push((sheet, row.clone(), id, r.ty.clone()));
            }
        }
        Ok(ops)
    }

    /// A translator's file back in, as one change, by its lines (`{id, type, field, hash, target,
    /// done, where}`), or why it doesn't read: each translation whose source is still the base text's is written, with that text
    /// as its basis. One made from text that has changed since is listed, not applied; so are
    /// lines naming no entity or field.
    pub fn import_translations(&mut self, locale: &str, lines: Result<&[Json], &str>) -> Answer<Change> {
        self.write(false, false, |w| {
            let (ops, report) = w.import_ops(locale, lines)?;
            let mut p = Planned::from(ops);
            p.more.set("report", report);
            Ok(p)
        })
    }
    /// What import_translations would do, changing nothing.
    pub fn preview_translations(&mut self, locale: &str, lines: Result<&[Json], &str>) -> Answer<Json> {
        self.report_of(|w| w.import_translations(locale, lines))
    }
    fn import_ops(&mut self, locale: &str, lines: Result<&[Json], &str>) -> Answer<(Vec<Op>, Json)> {
        /// The most listed of what wasn't applied.
        const LIST: usize = 200;
        let schema = self.schema();
        let schema = schema.resolved();
        let Some(loc) = &schema.locale else { return bad("The schema declares no locales") };
        if !loc.others.iter().any(|l| **l == *locale) {
            let all = loc.values.iter().map(|l| &**l).collect::<Vec<_>>().join(", ");
            return bad(if *loc.base == *locale { format!("{locale} is the base locale: it's the source text") } else { format!("\"{locale}\" isn't one of the schema's locales ({all})") });
        }
        let lines = lines.or_else(|e| bad(format!("The file doesn't read: {e}")))?;
        let [mut applied, mut unchanged, mut empty] = [0; 3];
        let (mut changed, mut skipped): (Vec<Json>, Vec<Json>) = Default::default();
        let (mut changed_count, mut skipped_count) = (0, 0);
        let mut by: IndexMap<(Str, Str), (Who, Map)> = IndexMap::new();
        let mut localized: HashMap<Str, Vec<bool>> = HashMap::new();
        for l in lines {
            let t = |k: &str| l.text(k).map_or("", |t| t);
            let (id, field, hash, target) = (t("id"), t("field"), t("hash"), t("target"));
            let at = || obj! {"id": id, "field": field, "where": t("where")};
            let mut skip = |why: String| {
                if skipped_count < LIST {
                    skipped.push(at().with("why", why.as_str().into()));
                }
                skipped_count += 1;
            };
            if target.is_empty() {
                empty += 1;
                continue;
            }
            let e = match self.find(id, l.text("type").map(|t| &**t).filter(|t| schema.types.contains_key(*t))) {
                Ok(e) => e,
                Err(e) => {
                    skip(if e.code == "ambiguous" { format!("{id} is the ID of entities of several types, and the line doesn't say which") } else { format!("no entity {id}") });
                    continue;
                }
            };
            let r = self.p.reads();
            let ty = &schema.types[&e.ty];
            let Some(i) = ty.fields.iter().position(|f| *f.name == *field) else {
                skip(format!("{} has no field {field}", e.ty));
                continue;
            };
            if !localized.entry(e.ty.clone()).or_insert_with(|| r.localized(&e.ty))[i] {
                skip(format!("{}.{field} isn't localized", e.ty));
                continue;
            }
            let x = r.entity(e.place()).expect("its entity");
            if *hash != *basis_of(&source_text(x.fields[i].value.as_ref())) {
                if changed_count < LIST {
                    changed.push(at());
                }
                changed_count += 1;
                continue;
            }
            // The same text: already so, or stale and left as it was, unless the translator marked it done.
            let done = matches!(l.get("done"), Some(Json::Bool(true)));
            let reader = r.v.reader(e.sheet).expect("its sheet");
            let tr = reader.translations(x.row, x.shape).find(|t| t.of.def.id == ty.fields[i].id && *t.of.locale == *locale);
            if tr.is_some_and(|t| t.text.as_deref() == Some(target) && !t.formula && (!done || t.basis.as_deref().is_none_or(|b| *b == *hash))) {
                unchanged += 1;
                continue;
            }
            let k = (e.ty.clone(), Str::from(e.name()));
            by.entry(k).or_insert_with(|| (e, Map::new())).1.set(format!("{field}@{locale}"), target.into());
            applied += 1;
        }
        let mut ops = Vec::new();
        for (e, fields) in by.values() {
            for (spec, v) in fields.iter() {
                ops.extend(self.translation_ops(e, spec, v, fields, true)?);
            }
        }
        let report = obj! {
            "locale": locale, "applied": applied, "unchanged": unchanged, "empty": empty,
            "sourceChanged": changed, "sourceChangedCount": changed_count, "skipped": skipped, "skippedCount": skipped_count,
        };
        Ok((ops, report))
    }
}
