// Export per variant (DESIGN §15.7): a variant is one value of each dimension other than
// locale, such as `ios 1.4`. Each pack's file for a variant holds what a client of it sees:
// fields with their overrides applied, and only the entities that exist there.
//
// A dimension's values are exhaustive (decided 2026-12-12): a player has one of each. A yes/no
// audience lists both sides (tutorial: [tutorialPending, tutorialDone]).

import { type Condition } from "../schema/condition.ts";

import { type Context } from "../project/overrides.ts";
import type { Entity } from "../project/project.ts";
import type { FieldValue } from "../project/values.ts";

export interface Variant {
  /** `ios+1.4`: the values in the schema's order of dimensions. */
  name: string;
  /** Each dimension's value. */
  values: Record<string, string>;
  ctx: Context;
}

/** One value of a field where a condition holds: from a row's cell, or an override column. */
export interface Layer {
  condition: Condition;
  /** Undefined where it's taken away (=BLANK()) or can't be read. */
  value?: FieldValue;
  /** From the main row's own cell for the field: the value as stored. */
  base?: boolean;
}

/**
 * An entity as its rows make it (§15.3): its main row, where it exists, and each field's
 * layers. Varies when it has override rows or override columns; else it's its main row
 * everywhere and `layers` is empty.
 */
export interface Layered {
  main: Entity;
  /** Where any of its rows holds; [EVERYWHERE] with a plain row. */
  where: Condition[];
  /** By field ID, its layers; only fields that some row or column fills in. */
  layers: Map<string, Layer[]>;
  varies: boolean;
}

/** The variant a text names, and a locale if it names one too. */
export interface NamedVariant {
  variant: Variant;
  locale?: string;
}
