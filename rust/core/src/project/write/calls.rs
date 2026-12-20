//! Changes asked for by name, with JSON arguments: what the server, the CLI and MCP ask with, and tests.

use super::super::version::{Answer, refuse};
use super::Writer;
use crate::json::Json;
use crate::op::Op;

/// What can be asked for.
pub const CALLS: &[&str] = &["patch", "ops", "undo", "redo", "applySchema", "previewSchema", "previewRetire", "checkRule", "previewMove", "reviewMove", "previewWizard", "previewArchive", "previewTranslations", "importTranslations"];

impl Writer {
    pub fn call(&mut self, name: &str, args: &Json) -> Answer<Json> {
        let list = |k: &str| args.get(k).and_then(Json::arr).map_or(&[][..], |l| l);
        let on = |k: &str| matches!(args.get(k), Some(Json::Bool(true)));
        let map = |k: &str| args.get(k).and_then(Json::obj).cloned().unwrap_or_default();
        let t = |k: &str| args.text(k).map_or("undefined", |t| &**t);
        match name {
            // `{patches}`
            "patch" => Ok(self.patch(list("patches"))?.to_json()),
            // `{ops}`
            "ops" => {
                let ops = Op::list(&list("ops").to_vec().into()).or_else(|m| refuse("error", m))?;
                Ok(self.apply_ops(ops)?.to_json())
            }
            "undo" => Ok(self.undo()?.into()),
            "redo" => Ok(self.redo()?.into()),
            // `{schema, force}`: an edited schema, read from YAML and checked
            "applySchema" => Ok(self.apply_schema(args.get("schema").unwrap_or(&Json::Null), on("force"))?.to_json()),
            // `{schema, issues}`: issues false for the plan alone
            "previewSchema" => self.preview_schema(args.get("schema").unwrap_or(&Json::Null), args.get("issues").is_none() || on("issues")),
            "previewRetire" => self.report_of(|w| w.retire_variant_value(t("dimension"), t("value"))),
            // `{rule, schema}`: the schema it would be in, if it's being edited
            "checkRule" => Ok(self.check_rule(args.get("rule").unwrap_or(&Json::Null), args.get("schema"))),
            // `{ids, pack, sheet}`: each an ID, or `{id, type}`
            "previewMove" => self.report_of(|w| w.move_entities(list("ids"), t("pack"), args.text("sheet"))),
            // `{ids, pack, sheet, choices}`: with no pack, the first they aren't all in
            "reviewMove" => Ok(self.review_move(list("ids"), args.text("pack").map(|p| &**p), args.text("sheet"), &map("choices"))),
            // `{wizard, params, cursor}`
            "previewWizard" => self.report_of(|w| w.run_wizard(t("wizard"), &map("params"), args.get("cursor"))),
            // `{experiment, winner}`
            "previewArchive" => self.preview_archive(t("experiment"), t("winner")),
            // `{locale, lines, unread}`: a change with its report
            "importTranslations" => Ok(self.import_translations(t("locale"), super::patch::returned(args))?.to_json()),
            // `{locale, lines, unread}`
            "previewTranslations" => self.preview_translations(t("locale"), super::patch::returned(args)),
            _ => refuse("bad-value", format!("No change called {name}: there are {}", CALLS.join(", "))),
        }
    }
}
