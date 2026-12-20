// Override columns (DESIGN §15.2): a field's value where a condition holds, each in a column of
// its own on the entity's sheet (`damage@ios`, `next@clientVersion>=1.4`, layout.ts).
//
// A blank cell is no override: the base holds there. An override that takes the value away is
// written =BLANK(), a formula, so it's visible and deliberate. Where several overrides of a
// field hold, the most specific wins: `ios clientVersion>=1.4` beats `ios`. Two that overlap with neither
// inside the other leave the overlap unsettled until an override for it is added; validation
// reports that (validate.ts), and `valueIn` says so rather than pick one.

import type { ColId } from "../formula/model.ts";
import { type Condition } from "../schema/condition.ts";
import type { FieldDef } from "../schema/model.ts";

import type { Location } from "./project.ts";
import { type FieldValue } from "./values.ts";

export interface Override {
  field: FieldDef;
  /** As written: `ios clientVersion>=1.4`. */
  text: string;
  condition: Condition;
  col: ColId;
  /** The value, or undefined where it's taken away (=BLANK()) or can't be read (`error`). */
  value?: FieldValue;
  /** Written =BLANK(): the field has no value where it holds. */
  clears: boolean;
  /** Why the cell can't be read as the field's value. */
  error?: string;
  formula: boolean;
  /** On an override row (§15.3): the cell it's in, on that row rather than the entity's. */
  at?: Location;
  /** A hash of the value it replaced when it was written or last confirmed (§15.4); null if not known. */
  basis: string | null;
}

/**
 * Where a player is: a value of each unordered dimension (`{ platform: "ios" }`), and a place
 * in each ordered one's values (`{ clientVersion: 1 }`). A dimension left out matches only
 * overrides that don't name it.
 */
export interface Context {
  is: Record<string, string>;
  at?: Record<string, number>;
}
