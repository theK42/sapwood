// The schema editor's preview (DESIGN §5.8): what applying an edited schema would do, and a
// rule checked on the project as the edited schema would leave it. Worked out by Sapwood as
// a trial on the project itself (applied and taken back), so the same code runs here and on
// a server holding a large project (§12.4 step 5).

import { isSection, schemaNodes } from "../ops/schema.ts";
import type { Op } from "../ops/ops.ts";
import { formatType, type FieldType, type Schema } from "../schema/model.ts";
import type { Issue } from "../project/project.ts";
import type { CellAddress, IssueJson } from "./sapwood.ts";

/** Added issues given at most: the count says how many in all. */
export const PREVIEW_ISSUES = 100;
/** Entities a rule flags, given at most. */
export const RULE_FLAGGED = 50;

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

/** A change's schema ops, said plainly, and how many cells it rewrote (renames, enum members). */
export function describeSchemaOps(old: Schema, now: Schema, ops: readonly Op[]): string[] {
  const before = schemaNodes(old);
  const after = schemaNodes(now);
  const name = (id: string, nodes = before): string => {
    const n = nodes.get(id) ?? after.get(id) ?? before.get(id);
    if (!n) return id;
    const own = String(n.def.name ?? (n.parent === "settings" ? "settings" : n.id));
    return isSection(n.parent) ? own : `${name(n.parent, nodes)}.${own}`;
  };
  const kind = (id: string) => {
    const n = after.get(id) ?? before.get(id);
    if (!n) return "";
    return isSection(n.parent) ? { types: "type", traits: "trait", structs: "struct", unions: "union", enums: "enum", rules: "rule" }[n.parent as string] ?? "" : "field";
  };
  const out: string[] = [];
  let cells = 0;
  for (const op of ops)
    switch (op.kind) {
      case "renameType":
      case "renameField":
        out.push(`${kind(op.id)} ${name(op.id)} renamed to ${op.name}`);
        break;
      case "renameEnumMember":
        out.push(`enum ${name(op.enum)}: member ${op.from} renamed to ${op.to}`);
        break;
      case "addSchema":
        out.push(`${kind(op.def.id)} ${name(op.def.id, after)} added`);
        break;
      case "removeSchema":
        out.push(`${kind(op.id)} ${name(op.id)} removed`);
        break;
      case "setSchema": {
        const shown = op.key === "type" && typeof op.value === "object" && op.value !== null ? formatType(op.value as FieldType) : typeof op.value === "object" ? JSON.stringify(op.value) : String(op.value);
        const v = op.value === undefined ? "removed" : `set to ${shown}`;
        out.push(`${name(op.id, after)}: ${op.key} ${v}`);
        break;
      }
      case "moveSchema":
        out.push(`${kind(op.id)} ${name(op.id, after)} moved ${op.after === null ? "first" : `after ${name(op.after, after)}`}`);
        break;
      case "setCell":
        cells++;
        break;
      default:
        break;
    }
  if (cells) out.push(`${cells} ${cells === 1 ? "cell" : "cells"} rewritten to match`);
  // Columns its declarations make (§15.2): the translation and override columns new here.
  const made = new Set(ops.flatMap((op) => (op.kind === "insert" && op.axis === "col" ? op.ids : [])));
  const sheets = new Map<string, Set<string>>(); // spec → sheets
  for (const op of ops)
    if (op.kind === "setLayout")
      for (const c of op.layout ?? [])
        if (made.has(c.col) && (c.locale !== undefined || c.condition !== undefined)) {
          const spec = `${name(c.field, after).split(".").at(-1)}@${c.locale ?? c.condition}`;
          (sheets.get(spec) ?? sheets.set(spec, new Set()).get(spec)!).add(op.sheet);
        }
  if (sheets.size) {
    const on = new Set([...sheets.values()].flatMap((x) => [...x])).size;
    out.push(`${sheets.size === 1 ? "a column" : "columns"} added for ${[...sheets.keys()].join(", ")}${on > 1 ? ` on ${on} sheets` : ""}`);
  }
  return out;
}

/** A rule check's result (validate's checkRule), as the rule form shows it. */
export function ruleCheckJson(r: { issues: readonly Issue[]; checked: number; entities: readonly ({ type: string; id: string | null } | null)[] }): RuleCheckJson {
  const invalid = r.issues.find((i) => i.code === "rule.invalid");
  const of = (code: string) => r.issues.flatMap((i, n) => (i.code === code ? [{ i, e: r.entities[n] ?? null }] : []));
  const flagged = of("rule");
  const unchecked = of("rule.error");
  return {
    invalid: invalid?.message ?? null,
    checked: r.checked,
    flagged: flagged.slice(0, RULE_FLAGGED).map(({ e }) => ({ type: e?.type ?? "", id: e?.id ?? null })),
    failed: flagged.length,
    unchecked: unchecked.length,
    why: unchecked[0]?.i.message ?? null,
  };
}

const issueKey = (i: Issue) => `${i.code}|${i.message}|${i.at?.sheet ?? ""}|${i.at?.row ?? ""}|${i.at?.col ?? ""}`;

/** Issues in `a` that `b` hasn't (as many times). */
export function issuesMinus(a: readonly Issue[], b: readonly Issue[]): Issue[] {
  // Only issues whose message is on both sides can match: their keys alone are made (a schema
  // change may add hundreds of thousands of issues to a few, or take them away).
  const small = a.length < b.length ? a : b;
  const messages = new Set<string>();
  for (const i of small) messages.add(i.message);
  const n = new Map<string, number>();
  for (const i of b)
    if (messages.has(i.message)) {
      const k = issueKey(i);
      n.set(k, (n.get(k) ?? 0) + 1);
    }
  return a.filter((i) => {
    if (!n.size || !messages.has(i.message)) return true;
    const key = issueKey(i);
    const k = n.get(key) ?? 0;
    if (k > 0) n.set(key, k - 1);
    return k === 0;
  });
}
