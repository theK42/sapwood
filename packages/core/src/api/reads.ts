// Reads by name. The server asks either core for one (DESIGN §12.4; docs/rust-core.md, step 4),
// and compares their answers.

import { stableJson } from "../formula/content.ts";
import { ApiError, type JsonValue, type Sapwood } from "./sapwood.ts";
import { whereFilter } from "./where.ts";

export type ReadArgs = { [k: string]: JsonValue | undefined };
export type ReadName =
  | "outline" | "rows" | "issueRows" | "validate" | "refs" | "idsAt" | "search" | "searchCells" | "rowPos" | "cell" | "formAt" | "form" | "formsAt"
  | "idSuggestions" | "entityList" | "typeView" | "typeRows" | "placing" | "get" | "query" | "singleton" | "translationLines"
  | "experiments" | "getInArm" | "armMarks" | "variants" | "suggestMoves";

/**
 * A read by its name, its arguments a JSON object: what both cores can answer (the Rust core's
 * are in rust/core/src/project/reads.rs, which lists their arguments), as this one's API does.
 */
export function readByName(s: Sapwood, name: ReadName, a: ReadArgs): unknown {
  const text = (k: string) => a[k] as string;
  const num = (k: string) => a[k] as number;
  const opt = <K extends string>(...keys: K[]) => Object.fromEntries(keys.filter((k) => a[k] !== undefined).map((k) => [k, a[k]])) as Record<K, never>;
  switch (name) {
    case "outline": return s.outline();
    case "rows": return s.rows(text("sheet"), num("from"), num("count"));
    case "issueRows": return s.issueRows(a);
    case "validate": return s.validate(a);
    case "refs": return s.refs(text("id"), a.type as string | undefined, { wait: a.wait === true });
    case "idsAt": return s.idsAt(text("sheet"), num("row"), num("col"));
    case "search": return s.search(text("query"), opt("types", "sheets", "entities"));
    case "searchCells": return s.searchCells(text("query"), a.limit as number | undefined);
    case "rowPos": return s.rowPos(text("sheet"), text("row"));
    case "cell": return s.cell(text("sheet"), text("row"), text("col"));
    case "formAt": return s.formAt(text("sheet"), text("row"));
    case "form": return s.form(text("id"), a.type as string | undefined);
    case "formsAt": return s.formsAt(a.rows as { sheet: string; row: string }[]);
    case "idSuggestions": {
      const from = (a.from as string | undefined) ?? s.project.wb.root;
      if (!s.project.wb.packs.has(from)) throw new ApiError("not-found", `No pack ${from}`);
      return s.idSuggestions({ targets: (a.targets as string[] | undefined) ?? "any", from, ...(a.reach ? { reach: "descendants" } : {}) }, (a.prefix as string | undefined) ?? "", a.limit as number | undefined);
    }
    case "entityList": return s.entityList(text("type"), opt("search", "offset", "limit"));
    case "typeView": return s.typeView(text("type"));
    case "typeRows": return s.typeRows(text("type"), num("from"), num("count"));
    case "placing": return s.placing(text("type"), (a.pack as string | undefined) ?? s.project.wb.root);
    case "get": return s.get(text("id"), opt("type", "locale", "variant"));
    case "query": {
      const all = ((a.where as string[] | undefined) ?? []).map(whereFilter);
      return s.query(text("type"), { ...opt("pack", "inactive", "locale", "variant"), ...(all.length ? { where: (e) => all.every((f) => f(e)) } : {}) });
    }
    case "singleton": return s.singleton(text("type"));
    case "translationLines": return s.translationLines(text("locale"), opt("todo"));
    case "experiments": return s.experiments();
    case "getInArm": return s.getInArm(text("arm"), text("id"), opt("type"));
    case "armMarks": return s.armMarks(text("sheet"));
    case "variants": return s.variants({ today: text("today") });
    case "suggestMoves": return s.suggestMoves(opt("pack"));
  }
}

/**
 * An answer's JSON as comparable text: the order of its keys, which deleted columns an outline
 * lists first, and how each core says what's wrong with a regular expression mean nothing.
 */
export function comparable(name: string, text: string): string {
  const of = (k: string, v: unknown): unknown => {
    if (k === "message" && typeof v === "string") return v.replace(/(Invalid regular expression: \/.*\/u): .*/s, "$1").toWellFormed();
    return name === "outline" && k === "dead" && Array.isArray(v) ? [...(v as string[])].sort() : v;
  };
  return stableJson(JSON.parse(text, of));
}
