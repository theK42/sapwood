// Retiring a dimension's value (DESIGN §15.8): what goes from the data with it, as ops.
//
// - An unordered value (a platform): overrides naming it go, as do the rows of entities that
//   existed there, and so the entities that existed only there.
// - The oldest client version: what held only for it goes; a bound from the next version on
//   now holds for every version still shipped, so it's dropped (`ios clientVersion>=1.4` is now
//   `ios`), and an override that then holds everywhere becomes the base value.
// - A locale: its translation columns go.
//
// Where a condition, rewritten, is the same as another's, the rewritten one wins where it has
// something: it was the more specific of the two. The schema change is the caller's.

import type { Op } from "../ops/ops.ts";

export interface RetirePlan {
  ops: Op[];
  /** Override columns removed, as `field@condition` on a sheet; with `into`, folded into that one first. */
  columns: { sheet: string; type: string; column: string; into?: string }[];
  /** Override columns whose condition is rewritten, `from` → `to`. */
  rewritten: { sheet: string; type: string; from: string; to: string }[];
  /** Entities deleted: they existed only where the value held. */
  deleted: { type: string; id: string }[];
  /** Entities' rows removed or rewritten, by the ID as written: `s3@switch`; with `to`, rewritten. */
  rows: { type: string; id: string; from: string; to?: string }[];
}
