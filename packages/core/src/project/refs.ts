// Find references and go to definition for entity IDs (DESIGN §9.2).
//
// A reference is a ref value that names the ID, in any entity's or singleton's field (inside
// lists and structs too, and whether typed or computed by a formula), or a formula that
// mentions the ID as text (`ENTITY("Blaster")`). IDs match as validation matches them,
// ignoring case. Commented-out rows count, marked inactive.

import type { Entity, Location } from "./project.ts";

export interface IdUse {
  at: Location;
  /** A ref in a field, or a formula naming the ID. */
  kind: "field" | "formula";
  /** The entity or singleton whose cell it is, if any. */
  owner: { type: string; id: string | null } | null;
  /** Where in the owner: `projectiles[0]`, `cost.item`. */
  field: string | null;
  active: boolean;
}

export interface IdUses {
  /** The rows defining the ID (more than one is a duplicate). */
  definitions: Entity[];
  references: IdUse[];
}
