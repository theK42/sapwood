import { describe, expect, it } from "vitest";
import type { RustDoc } from "../rust.ts";
import { Sapwood } from "../testing/sapwood.ts";
import type { Op } from "./ops.ts";

type HistoryStep = { commit: string; ops: Op[] };
/** The commits that changed an entity, by its ID now: each with its ID before and after. */
const entityTouches = (start: RustDoc, steps: HistoryStep[], id: string) =>
  (JSON.parse(start.entityTouches(steps.map((s) => JSON.stringify(s.ops)), id)) as { index: number; idBefore: string; idAfter: string }[]).map((t) => ({ ...t, commit: steps[t.index]!.commit }));
/** The commits that changed a cell, or took its row or column away. */
const cellTouches = (start: RustDoc, steps: HistoryStep[], sheet: string, row: string, col: string) =>
  start.cellTouches(steps.map((s) => JSON.stringify(s.ops)), sheet, row, col).map((index) => ({ index, commit: steps[index]!.commit }));

const SCHEMA = `types:\n  Weapon: { fields: { damage: float } }\n`;

/** A project and a run of changes to it, each as a "commit": its ops. */
function run() {
  const s = Sapwood.load(SCHEMA, { packs: [{ name: "dlc" }], sheets: [{ name: "W", rows: [["Weapon", "w1", 10], ["Weapon", "w2", 5]] }] });
  const start = s.state;
  const steps: HistoryStep[] = [];
  const step = (name: string, f: () => { ops: HistoryStep["ops"] }) => steps.push({ commit: name, ops: f().ops });
  step("c1", () => s.set("w2", { damage: 6 })); // not w1
  step("c2", () => s.set("w1", { damage: 12 }));
  step("c3", () => s.set("w1", { $id: "blaster" })); // a rename
  step("c4", () => s.moveEntities(["blaster"], "dlc")); // a move
  step("c5", () => s.set("blaster", { $active: false }));
  return { s, start, steps };
}

describe("history of one entity or cell (§8.7)", () => {
  it("an entity: the commits that changed it, through a rename and a move", () => {
    const { start, steps } = run();
    expect(entityTouches(start, steps, "blaster").map((t) => [t.commit, t.idBefore, t.idAfter])).toEqual([
      ["c2", "w1", "w1"],
      ["c3", "w1", "blaster"],
      ["c4", "blaster", "blaster"],
      ["c5", "blaster", "blaster"],
    ]);
    expect(entityTouches(start, steps, "w2").map((t) => t.commit)).toEqual(["c1"]);
  });

  it("a cell: the commits that changed it, and the one that took its row away", () => {
    const { s, start, steps } = run();
    const sheet = s.sheetId("W");
    const w = s.book.sheet(sheet);
    const [r1] = w.rows.order;
    const damage = w.cols.order[2]!;
    expect(cellTouches(start, steps, sheet, r1!, damage).map((t) => t.commit)).toEqual(["c2", "c4"]); // set, then the row moved away
  });
});
