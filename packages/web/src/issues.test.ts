import { describe, expect, it } from "vitest";
import { loadProject, type IssueRowsJson, type Project } from "@thek42/sapwood-core";
import { issueGroups, issueItem } from "./issues.ts";
import { held, type Held } from "./testing.ts";

/** Every issue of a project held here, as the panel lists them. */
const issueList = async (h: Held) => ((await h.reads.issues({ limit: 1_000_000 })) as IssueRowsJson).items.map((x) => issueItem(x, h.outline.project));
const hold = (p: Project) => held(p);

const SCHEMA = `
types:
  Weapon: { fields: { damage: float, next: "ref<Weapon>" } }
  Config: { singleton: true, fields: { lives: { type: int, required: true } } }
`;

describe("the issues panel's list", () => {
  it("says where each issue is, in sheet order then down the sheet, with its entity", async () => {
    const { project: p } = loadProject(SCHEMA, {
      sheets: [
        { name: "B", rows: [["Weapon", "w2", "lots"], ["Weapon", "w3", 1, "nowhere"]] },
        { name: "A", rows: [["Weapon", "w1", 1], ["Nonsense", "x"]] },
      ],
    });
    const list = await issueList(hold(p));
    expect(list.map((x) => [x.sheet?.name ?? null, x.where, x.issue.level])).toEqual([
      [null, "", "error"], // the singleton's required field, on no sheet
      ["B", "C1", "error"],
      ["B", "D2", "error"],
      ["A", "A2", "error"],
    ]);
    expect(list[1]).toMatchObject({ row: 0, col: 2, entity: "Weapon w2" });
    expect(list[3]!.entity).toBe(null); // not an entity's row
  });

  it("are grouped by sheet, as many as shown", async () => {
    const { project: p } = loadProject(SCHEMA, {
      sheets: [
        { name: "B", rows: [["Weapon", "w2", "lots"], ["Weapon", "w3", 1, "nowhere"]] },
        { name: "A", rows: [["Weapon", "w1", 1], ["Nonsense", "x"]] },
      ],
    });
    const list = await issueList(hold(p));
    const names = (n: number) => issueGroups(list, n).map((g) => [g.name, g.items.length]);
    expect(names(99)).toEqual([["Not on a sheet", 1], ["B", 2], ["A", 1]]);
    expect(names(2)).toEqual([["Not on a sheet", 1], ["B", 1]]);
    expect(names(0)).toEqual([]);
  });

  it("follows rows as they move, and a row's own issue is the row", async () => {
    const { project: p } = loadProject(SCHEMA, { sheets: [{ name: "S", rows: [["Weapon", "w1", 1], ["Weapon", "w1", 2]] }] });
    const h = hold(p);
    const dup = (await issueList(h)).filter((x) => x.sheet);
    expect(dup.length).toBeGreaterThan(0);
    h.edit("S", { kind: "insert", axis: "row", at: 0, count: 2 });
    const after = (await issueList(h)).filter((x) => x.sheet);
    expect(after.map((x) => x.row)).toEqual(dup.map((x) => x.row! + 2));
    // On the grid: the row's issue shows on column A, and its number is marked.
    const g = h.grid("S");
    expect(g.issueCells()).toEqual([]); // among the rows read so far: none yet
    expect(g.rowLevel(0)).toBe(null); // reads the first rows
    const cells = g.issueCells();
    expect(cells.length).toBeGreaterThan(0);
    expect(cells.every((c) => c.row >= 2)).toBe(true);
    expect(g.rowLevel(cells[0]!.row)).toBe("error");
  });
});
