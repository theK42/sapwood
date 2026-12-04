// The validation panel's list (DESIGN §9.2): every issue in the task or at the head, each with
// where it is (sheet, cell or row, as the grid counts) and the entity its row makes, in the
// order of the pack tree, then down each sheet. Issues on no sheet come first.

import { issueRows, numberToCol, validate, type Issue, type IssueRowJson, type Project } from "@thek42/sapwood-core";

export interface IssueItem {
  issue: Pick<Issue, "level" | "code" | "message">;
  /** The sheet's ID and name, or null for an issue on no sheet. */
  sheet: { id: string; name: string } | null;
  /** 0-based, as the grid counts; col is null for an issue about the whole row. */
  row: number | null;
  col: number | null;
  /** "D4", "Row 5", or "" for an issue on no sheet. */
  where: string;
  /** "Weapon blaster", when the row is an entity's. */
  entity: string | null;
}

/** Issues the panel shows at first, and more each time it's asked (an import can have hundreds of thousands). */
export const ISSUE_PAGE = 200;

export interface IssueGroup {
  /** The sheet's ID, or "" for issues on no sheet. */
  key: string;
  name: string;
  items: IssueItem[];
}

/** The first `shown` items, grouped by sheet in the list's order. */
export function issueGroups(items: readonly IssueItem[], shown: number): IssueGroup[] {
  const groups: IssueGroup[] = [];
  for (const x of items.slice(0, shown)) {
    const key = x.sheet?.id ?? "";
    let g = groups.at(-1);
    if (g?.key !== key) groups.push((g = { key, name: x.sheet?.name ?? "Not on a sheet", items: [] }));
    g.items.push(x);
  }
  return groups;
}

/** An issue as the server or core lists it, with its sheet's name for showing. */
export function issueItem(r: IssueRowJson, project: Project): IssueItem {
  const sheet = r.sheet !== null && project.wb.sheets.has(r.sheet) ? { id: r.sheet, name: project.wb.sheet(r.sheet).name } : null;
  const where = sheet === null || r.row === null ? "" : r.col === null ? `Row ${r.row + 1}` : `${numberToCol(r.col + 1)}${r.row + 1}`;
  return { issue: { level: r.level, code: r.code, message: r.message }, sheet, row: sheet ? r.row : null, col: sheet ? r.col : null, where, entity: r.entity };
}

/** Every issue of a project held here, as the panel lists them (core's issueRows). */
export function issueList(project: Project): IssueItem[] {
  validate(project);
  const r = issueRows(project, { limit: Number.MAX_SAFE_INTEGER })!;
  return r.items.map((x) => issueItem(x, project));
}
