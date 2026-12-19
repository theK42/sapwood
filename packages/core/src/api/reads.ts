// Reads by name. The server asks either core for one (DESIGN §12.4; docs/rust-core.md, step 4),
// and compares their answers.

import { type JsonValue } from "./sapwood.ts";

export type ReadArgs = { [k: string]: JsonValue | undefined };
export type ReadName =
  | "outline" | "rows" | "issueRows" | "validate" | "refs" | "idsAt" | "search" | "searchCells" | "rowPos" | "cell" | "formAt" | "form" | "formsAt"
  | "idSuggestions" | "entityList" | "typeView" | "typeRows" | "placing" | "get" | "query" | "singleton" | "translationLines"
  | "experiments" | "getInArm" | "armMarks" | "variants" | "suggestMoves";
