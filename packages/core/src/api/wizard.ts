// Wizards (DESIGN §9.3): a run's plan, from a wizard and its parameters. The parameters are
// checked (required, pattern, list lengths); each row is repeated for `forEach` and kept or
// skipped by `when:`; then `{…}` is filled in its ID and fields. Sapwood.runWizard makes the
// plan: the packs and sheets, then the rows, as one change.
//
// Templates: `{param}`, `{param.field}`, the row's item `{r}`, `{r.field}` and `{r.index}`, and
// a named row's IDs `{rewardRows.ids}`. A value that's a placeholder alone keeps what it names as
// it is (a number, a list, a struct); otherwise it's written into the text. A field value that
// starts with `=` is a formula.

import type { JsonValue } from "./sapwood.ts";
import { type WizardDef } from "../schema/model.ts";

export interface PlannedRow {
  type: string;
  id: string;
  /** Field values as the API takes them: a formula as `{ $formula }`. Blank ones left out. */
  fields: Record<string, JsonValue>;
  /** The sheet it goes on, by name, in a pack by name. */
  sheet: { name: string; pack: string };
}

export interface WizardPlan {
  /** The sheet its rows go on unless they say, by name, in a pack by name; made if `create` and it isn't there (rows' own sheets too). */
  sheet: { name: string; pack: string; create: boolean };
  /** Packs and sheets the steps make first (skipped if there already). */
  packs: { name: string; parent: string; editors: boolean }[];
  sheets: { name: string; pack: string }[];
  rows: PlannedRow[];
}

/** Whether running it makes a pack that only a Developer may make (DESIGN §11.2). */
export function needsDeveloper(w: WizardDef): boolean {
  return (w.steps ?? []).some((s) => "createPack" in s && s.editors !== true);
}
