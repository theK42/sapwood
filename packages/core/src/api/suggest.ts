// Suggested moves down the pack tree (DESIGN §7.4): entities used only from one branch of
// the tree could live lower, in the lowest pack every user still reaches. A user is an entity
// whose ref names it, or a formula that reads its row, names it with ENTITY("id"), or reads
// its type with ENTITIES("Type") (moving it down would change what that sees). Entities
// nothing uses aren't suggested, nor ones whose row is marked "don't suggest moving".

export interface MoveSuggestion {
  id: string;
  type: string;
  /** Pack names. */
  from: string;
  to: string;
  /** Who uses it: entity IDs, and formula cells as `Sheet!A1`, a few of each. */
  usedBy: string[];
  /** How many uses in all. */
  uses: number;
}
