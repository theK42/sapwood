// The schema editor's preview (DESIGN §5.8): what applying an edited schema would do, and a
// rule checked on the project as the edited schema would leave it. Worked out by Sapwood as
// a trial on the project itself (applied and taken back), so the same code runs here and on
// a server holding a large project (§12.4 step 5).

import type { CellAddress, IssueJson } from "./sapwood.ts";

export interface SchemaPreview {
  /** The text doesn't parse or resolve: why, one problem each. Then nothing else is set. */
  problems: string[];
  /** It's the schema as it is. */
  same: boolean;
  /** What it changes, said plainly: "Vec2.x renamed to px", "3 cells rewritten". */
  changes: string[];
  /** Data cells it turns into scratch (§5.9): applying needs a yes. */
  scratch: CellAddress[];
  /** Formulas mentioning a renamed name, left as they are. */
  formulas: CellAddress[];
  /** Rules mentioning a renamed name, left as they are. */
  rules: string[];
  /** What the text asks for that isn't applied, such as reordering. */
  notes: string[];
  /** Issues it adds: the first PREVIEW_ISSUES. */
  issues: IssueJson[];
  /** Issues it adds, in all. */
  added: number;
  /** Issues it clears. */
  fixed: number;
  /** Whether issues were worked out (added, fixed): applying it as a trial, seconds on a large project. */
  checked: boolean;
}

/** A rule checked (the rule form, DESIGN §5.7). */
export interface RuleCheckJson {
  /** Why the expression doesn't work, or null. */
  invalid: string | null;
  /** Active entities it checks (0 for a whole-project rule). */
  checked: number;
  /** The entities it flags: the first RULE_FLAGGED (a whole-project rule's failure, with no entity: type "" and ID null). */
  flagged: { type: string; id: string | null }[];
  /** Flagged in all. */
  failed: number;
  /** Entities it couldn't be checked on, and why the first. */
  unchecked: number;
  why: string | null;
}

export const NO_PREVIEW: SchemaPreview = { problems: [], same: false, changes: [], scratch: [], formulas: [], rules: [], notes: [], issues: [], added: 0, fixed: 0, checked: true };
