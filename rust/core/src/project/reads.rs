//! Reads by name, as the server and the command line ask for them: arguments as a JSON object,
//! the answer as JSON text, the same as core's API gives. One place, so each read is there for both.

use super::api::Query;
use super::export::Options;
use super::version::{Answer, Version, refuse};
use super::view::IssuesQuery;
use crate::json::{Json, Map, Str};
use crate::formula::book::root;
use crate::obj;
use sha2::{Digest, Sha256};

/// Every read, with its arguments, for help.
pub const READS: &str = "outline {shape?}      with shape, the doc named by a hash, and left out if shape is it
rows {sheet, from, count}
issueRows {offset?, limit?, level?, sheet?}
validate {offset?, limit?, level?, sheet?}      sheet is a name
refs {id, type?}
idsAt {sheet, row, col}
search {query, types?, sheets?, entities?}
searchCells {query, limit?}
rowPos {sheet, row}
cell {sheet, row, col}      by IDs: {sheet, cell, input, shown}, sheet a name and cell A1; null where it isn't
formAt {sheet, row}
form {id, type?}
formsAt {rows: [{sheet, row}]}
idSuggestions {targets?, reach?, from?, prefix?, limit?}
entityList {type, search?, offset?, limit?}
typeView {type}
typeRows {type, from, count}
placing {type, pack?}
get {id, type?, locale?, variant?}
query {type, where?, pack?, inactive?, locale?, variant?}
singleton {type}
translationLines {locale, todo?}
exportRows {}      where each exported entity's row is, for export plugins
experiments
getInArm {arm, id, type?}      an entity as an arm has it: arm is priceTest/cheap
armMarks {sheet}      the cells experiments' arms change
variants {today}      each dimension's values and what depends on them; today is YYYY-MM-DD
suggestMoves {pack?}      entities used only from one branch below them
export {branch?, commit?, schemaVersion?, exportedAt?, refs?, allowInvalid?, skipPlugins?, text?}      text: with each file's text, whole";

struct Args<'a>(&'a Json);
impl<'a> Args<'a> {
    fn text(&self, k: &str) -> Option<&'a Str> {
        self.0.text(k)
    }
    fn need(&self, k: &str) -> Answer<&'a Str> {
        self.text(k).map_or_else(|| refuse("bad-value", format!("{k} is needed, as text")), Ok)
    }
    /// A whole number from 0, as core reads one: below 0, or no number, is 0.
    fn count(&self, k: &str, unless: usize) -> usize {
        match self.0.get(k) {
            Some(Json::Num(n)) => n.max(0.0) as usize,
            _ => unless,
        }
    }
    fn num(&self, k: &str) -> f64 {
        if let Some(Json::Num(n)) = self.0.get(k) { *n } else { f64::NAN }
    }
    fn yes(&self, k: &str) -> bool {
        matches!(self.0.get(k), Some(Json::Bool(true)))
    }
    fn texts(&self, k: &str) -> Option<Vec<Str>> {
        self.0.get(k)?.arr().map(|l| l.iter().filter_map(|x| x.str().cloned()).collect())
    }
    fn issues(&self) -> IssuesQuery {
        IssuesQuery { offset: self.count("offset", 0), limit: self.count("limit", 500), level: self.text("level").cloned(), sheet: self.text("sheet").cloned() }
    }
    pub fn export(&self) -> Options {
        let text = |k| self.text(k).cloned();
        Options {
            branch: text("branch"),
            commit: text("commit"),
            schema_version: text("schemaVersion"),
            exported_at: text("exportedAt"),
            bare_refs: self.text("refs").is_some_and(|r| **r == *"id"),
            allow_invalid: self.yes("allowInvalid"),
            skip_plugins: self.yes("skipPlugins"),
        }
    }
}

pub fn export_options(args: &Json) -> Options {
    Args(args).export()
}

/// The first 22 characters of a text's SHA-256 in base64url, as the server names a project's shape.
fn short_hash(text: &str) -> String {
    let h = Sha256::digest(text.as_bytes());
    let bit = |i: usize| h[i / 8] >> (7 - i % 8) & 1;
    (0..22).map(|c| (0..6).fold(0, |n, i| n << 1 | bit(c * 6 + i) as usize)).map(|n| b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"[n] as char).collect()
}

/// A read's answer, as JSON text.
pub fn read(v: &Version, name: &str, args: &Json) -> Answer<String> {
    let (r, a) = (v.read(), Args(args));
    let at = |j: &Json| -> Answer<_> {
        let n = r.sheet(j.text("sheet").map_or("", |s| s))?;
        let row = j.text("row").and_then(|id| r.s(n).rows.ids.find(id)).filter(|&x| r.rows(n).pos(x).is_some());
        Ok(row.map(|row| (n, row)))
    };
    let text = |j: Json| Ok(j.to_string());
    match name {
        "outline" => match a.text("shape") {
            None => text(r.outline()),
            Some(had) => {
                let Json::Obj(o) = r.outline() else { unreachable!("an object") };
                let mut o = Map::clone(&o);
                let doc = o.get("doc").expect("its doc").to_string();
                let shape = short_hash(&doc);
                if shape == **had {
                    o.remove("doc");
                }
                o.set("shape", shape.into());
                text(o.into())
            }
        },
        "rows" => text(r.sheet_rows(r.sheet(a.need("sheet")?)?, a.count("from", 0), a.count("count", 0))),
        "issueRows" => text(r.issue_rows(&a.issues())?),
        "validate" => text(r.validation(&a.issues())?),
        "refs" => text(r.refs(a.need("id")?, a.text("type").map(|t| &**t))),
        "idsAt" => text(r.ids_at(r.sheet(a.need("sheet")?)?, a.num("row"), a.num("col"))),
        "search" => text(r.search(a.need("query")?, a.count("types", 5), a.count("sheets", 5), a.count("entities", 12))),
        "searchCells" => text(r.search_cells(a.need("query")?, a.count("limit", 50))),
        "rowPos" => text(at(args)?.and_then(|p| r.rows(p.0).pos(p.1)).map(|p| p - 1).into()),
        "cell" => {
            let s = &v.sheets;
            let k = s.key(a.need("sheet")?, a.need("row")?, a.need("col")?);
            let found = k.and_then(|k| Some((k, r.rows(k.sheet()).pos(k.row())?, r.cols(k.sheet()).pos(k.col())?)));
            text(found.map_or(Json::Null, |(k, row, col)| {
                let shown = super::version::display(&s.value(k));
                let input = s.formula_text(k).unwrap_or_else(|| shown.to_string());
                obj! {"sheet": &s.book.sheet(&s.doc, k.sheet()).name, "cell": format!("{}{row}", crate::formula::parse::number_to_col(col)), "input": input, "shown": shown}
            }))
        }
        "formAt" => text(at(args)?.and_then(|p| r.form_at(p)).into()),
        "form" => text(r.form(a.need("id")?, a.text("type").map(|t| &**t))?),
        "formsAt" => {
            let rows = args.get("rows").and_then(Json::arr).map_or(&[][..], |l| l);
            if rows.len() > super::view::ROWS_PAGE {
                return refuse("bad-value", format!("At most {} rows at once", super::view::ROWS_PAGE));
            }
            // A row on a sheet that isn't there is no entity's.
            text(rows.iter().map(|j| Json::from(at(j).ok().flatten().and_then(|p| r.form_at(p)))).collect::<Vec<_>>().into())
        }
        "idSuggestions" => {
            let prefix = a.text("prefix").map_or("", |p| p);
            let home = root(&v.sheets.doc);
            let from = a.text("from").unwrap_or(&home);
            if !v.sheets.doc.packs.contains_key(from) && v.sheets.doc.arm_of(from).is_none() {
                return refuse("not-found", format!("No pack {from}"));
            }
            text(r.id_suggestions(&a.texts("targets"), a.text("reach").is_some(), from, prefix, a.count("limit", 8))?)
        }
        "entityList" => text(r.entity_list(a.need("type")?, a.text("search").map_or("", |s| s), a.count("offset", 0), a.count("limit", 500))?),
        "typeView" => text(r.type_view(a.need("type")?)?),
        "typeRows" => text(r.type_rows(a.need("type")?, a.count("from", 0), a.count("count", 0))?),
        "placing" => text(r.placing(a.need("type")?, a.text("pack").unwrap_or(&root(&v.sheets.doc)))?),
        "get" => text(r.get(a.need("id")?, a.text("type").map(|t| &**t), a.text("locale"), a.text("variant"))?),
        "query" => {
            let q = Query { conditions: a.texts("where").unwrap_or_default(), pack: a.text("pack").cloned(), inactive: a.yes("inactive"), locale: a.text("locale").cloned(), variant: a.text("variant").cloned() };
            r.query(a.need("type")?, &q)
        }
        "singleton" => text(r.singleton(a.need("type")?)?),
        "translationLines" => text(r.translation_lines(a.need("locale")?, a.yes("todo"))?),
        "exportRows" => text(r.export_rows()),
        "experiments" => text(r.experiments()),
        "getInArm" => text(r.get_in_arm(a.need("arm")?, a.need("id")?, a.text("type").map(|t| &**t))?),
        "armMarks" => text(r.arm_marks(r.sheet(a.need("sheet")?)?)),
        "variants" => text(r.dimensions(a.need("today")?)),
        "suggestMoves" => {
            let within = a.text("pack").map(|p| crate::formula::book::pack_by_name(&v.sheets.doc, p).map_or_else(|| refuse("not-found", format!("No pack called {p}")), Ok)).transpose()?;
            text(r.suggestions(within.as_deref()).iter().map(|s| s.to_json(&v.sheets.doc)).collect::<Vec<_>>().into())
        }
        // Its files, without their text: that's for the caller to write or send (Reads::export).
        "export" => {
            let files = r.export(&a.export())?;
            // `text`: with each file's text, whole
            let whole = a.yes("text");
            text(files
                .iter()
                .map(|f| {
                    let o = obj! {"path": f.path.as_str(), "bytes": f.bytes, "sha256": f.sha256.as_str()};
                    if !whole {
                        return o;
                    }
                    let mut m = o.obj().cloned().unwrap_or_default();
                    m.set("text", Json::from(f.parts.iter().map(|p| p.as_str()).collect::<String>().as_str()));
                    m.into()
                })
                .collect::<Vec<_>>()
                .into())
        }
        _ => {
            let known: Map = READS.lines().filter_map(|l| l.split_once(' ')).map(|(k, v)| (Str::from(k), v.trim().into())).collect();
            refuse("bad-value", format!("No read called {name}: {}", Json::from(known)))
        }
    }
}
