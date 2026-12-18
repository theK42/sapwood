//! Patches (docs, MCP and the CLI's `set`, `create` and the rest): each by its `op`, in JSON.

use super::super::version::Answer;
use super::entity::Placement;
use super::{Change, Writer, bad};
use crate::json::{Json, Map, Str};

/// A patch's parts, as they're asked for.
struct Parts<'p>(&'p Json);
impl<'p> Parts<'p> {
    /// Text that has to be there.
    fn t(&self, k: &str) -> &'p str {
        self.0.text(k).map_or("undefined", |t| t)
    }
    /// Text that may be left out.
    fn o(&self, k: &str) -> Option<&'p Str> {
        self.0.text(k)
    }
    fn on(&self, k: &str) -> bool {
        matches!(self.0.get(k), Some(Json::Bool(true)))
    }
    fn fields(&self) -> Map {
        self.map("fields")
    }
    fn map(&self, k: &str) -> Map {
        self.0.get(k).and_then(Json::obj).cloned().unwrap_or_default()
    }
}

/// A translator's file: its `lines`, as JavaScript reads them from CSV or XLIFF; or why it doesn't read, `unread`.
pub(super) fn returned(j: &Json) -> Result<&[Json], &str> {
    j.text("unread").map_or_else(|| Ok(j.get("lines").and_then(Json::arr).map_or(&[][..], |l| l)), |e| Err(&**e))
}

impl Writer {
    /// Apply patches in order, all or nothing, as one change (one undo step).
    pub fn patch(&mut self, patches: &[Json]) -> Answer<Change> {
        self.together(patches.iter().map(|p| move |w: &mut Writer| w.patch_one(p)))
    }

    fn patch_one(&mut self, json: &Json) -> Answer<Change> {
        let p = Parts(json);
        let ty = p.o("type").map(|t| &**t);
        // With an arm (`priceTest/cheap`), a set, create or delete is the arm's (§15.6).
        let arm = p.o("arm");
        match p.t("op") {
            "set" if arm.is_some() => self.set_in_arm(p.t("arm"), p.t("id"), &p.fields(), p.on("force"), ty),
            "create" if arm.is_some() => self.create_in_arm(p.t("arm"), p.t("type"), &p.fields()),
            "delete" if arm.is_some() => self.remove_in_arm(p.t("arm"), p.t("id"), ty),
            "restoreInArm" => self.restore_in_arm(p.t("arm"), p.t("id"), ty),
            "copyToArm" => self.copy_to_arm(p.t("arm"), p.t("id"), p.t("field"), ty),
            "createExperiment" => self.create_experiment(p.t("name"), json.get("arms")),
            "setExperiment" => self.set_experiment(p.t("experiment"), json),
            "promoteArm" => self.promote_arm(p.t("experiment"), p.t("arm")),
            "discardExperiment" => self.discard_experiment(p.t("experiment")),
            "archiveExperiment" => self.archive_experiment(p.t("experiment"), p.t("winner")),
            "commentOut" | "uncomment" => {
                let active = p.t("op") == "uncomment";
                self.set(p.t("id"), &[(Str::from("$active"), active.into())].into_iter().collect(), false, ty)
            }
            "runWizard" => self.run_wizard(p.t("wizard"), &p.map("params"), json.get("cursor")),
            "moveEntities" => self.move_entities(json.get("ids").and_then(Json::arr).map_or(&[][..], |l| l), p.t("pack"), p.o("sheet")),
            "importTranslations" => self.import_translations(p.t("locale"), returned(json)),
            "set" => self.set(p.t("id"), &p.fields(), p.on("force"), ty),
            "create" => {
                let at = Placement { sheet: p.o("sheet").cloned(), pack: p.o("pack").cloned(), after: json.get("after").cloned() };
                self.create(p.t("type"), &p.fields(), &at)
            }
            "delete" => self.delete(p.t("id"), ty),
            "setSingleton" => self.set_singleton(p.t("type"), &p.fields(), p.on("force")),
            "createPack" => self.create_pack(p.t("name"), p.o("parent").map(|t| &**t)),
            "createSheet" => self.create_sheet(p.t("name"), p.o("pack"), p.o("kind").map(|t| &**t)),
            "renamePack" => self.rename_pack(p.t("name"), p.t("to")),
            "movePack" => self.move_pack(p.t("name"), p.t("parent")),
            "renameSheet" => self.rename_sheet(p.t("name"), p.t("to"), p.o("pack")),
            "moveSheet" => self.move_sheet(p.t("name"), p.t("to"), p.o("pack")),
            "deleteSheet" => self.delete_sheet(p.t("name"), p.o("pack")),
            "deletePack" => self.delete_pack(p.t("name")),
            "orderSheet" => self.order_sheet(p.t("name"), p.o("after").map(|t| &**t), p.o("pack")),
            "orderPack" => self.order_pack(p.t("name"), p.o("after").map(|t| &**t)),
            "sheet" => self.edit_sheet(p.t("sheet"), json.get("edit").unwrap_or(&Json::Null), p.o("pack")),
            "addVariantValue" => self.add_variant_value(p.t("dimension"), p.t("value")),
            "setVariantState" => self.set_variant_state(p.t("dimension"), p.t("value"), p.t("state"), json.get("retireAfter")),
            "retireVariantValue" => self.retire_variant_value(p.t("dimension"), p.t("value")),
            _ => bad(format!("Unknown patch op {}", json.get("op").map_or("undefined".into(), Json::to_string))),
        }
    }
}
