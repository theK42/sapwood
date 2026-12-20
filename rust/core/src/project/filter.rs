//! Query conditions in text (core's api/where.ts): `field<op>value`, with `=`, `!=`, `<`, `<=`,
//! `>`, `>=`, and `~` (contains, ignoring case). A list matches when one of its items does, and
//! `field=` matches a blank field. Numbers compare as numbers, other values as text.

use super::version::{Answer, refuse};
use crate::formula::js;
use crate::json::Json;
use crate::text::{js_cmp, js_space, js_trim, name_char, name_start};
use std::cmp::Ordering;

#[derive(Clone, Copy)]
enum Op {
    Is,
    Not,
    Has,
    Less,
    AtMost,
    More,
    AtLeast,
}

pub struct Filter {
    path: Vec<String>,
    op: Op,
    text: String,
    num: Option<f64>,
}

impl Filter {
    pub fn parse(cond: &str) -> Answer<Filter> {
        let bad = || refuse("bad-value", format!("Expected field<op>value, with one of != <= >= = < > ~: got {cond}"));
        let t = cond.trim_start_matches(js_space);
        if !t.bytes().next().is_some_and(|c| name_start(c) || c == b'$') {
            return bad();
        }
        let n = 1 + t.bytes().skip(1).take_while(|&c| name_char(c) || c == b'.').count();
        let rest = t[n..].trim_start_matches(js_space);
        let ops = [("!=", Op::Not), ("<=", Op::AtMost), (">=", Op::AtLeast), ("=", Op::Is), ("<", Op::Less), (">", Op::More), ("~", Op::Has)];
        let Some((text, op)) = ops.iter().find_map(|(s, op)| Some((rest.strip_prefix(s)?, *op))) else { return bad() };
        if text.contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
            return bad(); // one line only
        }
        let text = js_trim(text).to_string();
        let num = Some(js::number(&text)).filter(|n| !text.is_empty() && n.is_finite());
        Ok(Filter { path: t[..n].split('.').map(String::from).collect(), op, text, num })
    }
    /// The value at the path, with formula fields read as their values.
    fn at<'a>(&self, e: &'a Json) -> Option<&'a Json> {
        let read = |v: &'a Json| if v.get("$formula").is_some() { v.get("$value") } else { Some(v) };
        let mut v = e;
        for k in &self.path {
            v = read(v)?.get(k)?;
        }
        read(v)
    }
    fn is(&self, v: Option<&Json>) -> bool {
        match v {
            None | Some(Json::Null) => self.text.is_empty(),
            Some(Json::Arr(l)) => l.iter().any(|x| self.is(Some(x))),
            Some(Json::Num(n)) => self.num == Some(*n),
            Some(Json::Bool(b)) => b.to_string() == self.text.to_lowercase(),
            Some(Json::Str(s)) => **s == *self.text,
            Some(v) => v.to_string() == self.text,
        }
    }
    fn has(&self, v: Option<&Json>) -> bool {
        match v {
            None | Some(Json::Null) => false,
            Some(Json::Arr(l)) => l.iter().any(|x| self.has(Some(x))),
            Some(v) => v.str().map_or_else(|| v.to_string(), |s| s.to_string()).to_lowercase().contains(&self.text.to_lowercase()),
        }
    }
    fn order(&self, v: Option<&Json>) -> Option<Ordering> {
        match (v?, self.num) {
            (Json::Num(v), Some(n)) => v.partial_cmp(&n),
            (Json::Str(s), _) => Some(js_cmp(s, &self.text)),
            (v @ (Json::Num(_) | Json::Bool(_)), _) => Some(js_cmp(&v.to_string(), &self.text)),
            _ => None,
        }
    }
    pub fn holds(&self, e: &Json) -> bool {
        let v = self.at(e);
        match self.op {
            Op::Is => self.is(v),
            Op::Not => !self.is(v),
            Op::Has => self.has(v),
            Op::Less => self.order(v).is_some_and(Ordering::is_lt),
            Op::AtMost => self.order(v).is_some_and(Ordering::is_le),
            Op::More => self.order(v).is_some_and(Ordering::is_gt),
            Op::AtLeast => self.order(v).is_some_and(Ordering::is_ge),
        }
    }
}
