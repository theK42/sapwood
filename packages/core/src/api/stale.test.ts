// Overrides that know what they override (DESIGN §15.4): set over one value, stale once it changes.

import { describe, expect, it } from "vitest";
import { Sapwood } from "../testing/sapwood.ts";

const SCHEMA = `
dimensions:
  platform: { values: [ios, android] }
  clientVersion: { ordered: true, values: ["1.0", "1.4"] }
types:
  Weapon:
    fields:
      damage: int
      name: string
`;

const load = () =>
  Sapwood.load(SCHEMA, {
    sheets: [
      {
        name: "Weapons",
        layouts: { Weapon: ["damage", "name"] },
        rows: [
          ["Weapon", "w1", 10, "Sword"],
          ["Weapon", "w2", 20, "Axe"],
        ],
      },
    ],
  });
const stale = (s: Sapwood) => s.validate().issues.filter((i) => i.code === "override.stale").map((i) => `${i.cell} ${i.message}`);

describe("stale overrides", () => {
  it("an override column goes stale when the value it overrides changes, and is confirmed or edited", () => {
    const s = load();
    s.set("w1", { "damage@ios": 12 });
    expect(stale(s)).toEqual([]);
    s.set("w1", { damage: 11 });
    expect(stale(s)).toEqual(["D1 damage@ios was set over another value of damage than it has now: check it, then edit it or confirm it still stands"]);
    expect(s.get("w1").$stale).toEqual(["damage@ios"]);
    // Changing it back: not stale.
    s.set("w1", { damage: 10 });
    expect(stale(s)).toEqual([]);
    s.set("w1", { damage: 11 });
    s.set("w1", { $confirmed: ["damage@ios"] });
    expect(stale(s)).toEqual([]);
    expect(s.get("w1").$stale).toBeUndefined();
    // Editing it marks it again; so does setting both at once.
    s.set("w1", { damage: 9 });
    s.set("w1", { "damage@ios": 13 });
    expect(stale(s)).toEqual([]);
    s.set("w1", { damage: 8, "damage@ios": 14 });
    expect(stale(s)).toEqual([]);
    // Undo takes the mark back with the value.
    s.undo();
    expect(stale(s)).toEqual([]);
    s.set("w1", { damage: 7 });
    s.undo();
    expect(stale(s)).toEqual([]);
    expect(() => s.set("w1", { $confirmed: ["damage@android"] })).toThrow("w1 has no damage@android to confirm");
  });

  it("a nested override replaces the next wider one, not the base", () => {
    const s = load();
    s.set("w1", { "damage@ios": 12 });
    s.set("w1", { "damage@ios clientVersion>=1.4": 15 });
    s.set("w1", { damage: 11 }); // ios's base: ios goes stale, not ios >=1.4
    expect(stale(s).map((x) => x.slice(0, 20))).toEqual(["D1 damage@ios was se"]);
    s.set("w1", { "damage@ios": 13 }); // what ios >=1.4 replaces
    expect(stale(s)).toEqual(["E1 damage@ios clientVersion>=1.4 was set over another value of damage@ios than it has now: check it, then edit it or confirm it still stands"]);
  });

  it("an override row's cells go stale when the entity's main row changes", () => {
    const s = Sapwood.load(SCHEMA, {
      sheets: [{ name: "Weapons", layouts: { Weapon: ["damage", "name"] }, rows: [["Weapon", "w1", 10, "Sword"], ["Weapon", "w2", 20, "Axe"], ["Weapon", "w1@ios", "", ""]] }],
    });
    s.set("w1", { "damage@ios": 12 }); // into its override row
    expect(s.get("w1")["damage@ios"]).toBe(12);
    expect(stale(s)).toEqual([]);
    s.set("w1", { damage: 11 });
    expect(stale(s)).toEqual(["C3 damage@ios was set over another value of damage than it has now: check it, then edit it or confirm it still stands"]);
    expect(s.get("w1").$stale).toEqual(["damage@ios"]);
    s.set("w1", { $confirmed: ["damage@ios"] });
    expect(stale(s)).toEqual([]);
  });

  it("grid edits mark what they write", () => {
    const s = load();
    s.set("w1", { "damage@ios": 12 });
    s.apply([{ op: "sheet", sheet: "Weapons", edit: { kind: "cells", cells: [{ row: 0, col: 2, input: "11" }] } }]);
    expect(stale(s)).toHaveLength(1);
    s.apply([{ op: "sheet", sheet: "Weapons", edit: { kind: "cells", cells: [{ row: 0, col: 3, input: "13" }] } }]);
    expect(stale(s)).toEqual([]);
  });

  it("moving an entity keeps its marks: a stale override stays stale", () => {
    const s = load();
    s.set("w1", { "damage@ios": 12 });
    s.set("w1", { damage: 11 });
    s.createPack("dlc");
    s.moveEntities(["w1"], "dlc");
    expect(s.get("w1")).toMatchObject({ $pack: "dlc", "damage@ios": 12, $stale: ["damage@ios"] });
    expect(stale(s)).toHaveLength(1);
  });

  it("only with dimensions: a plain set marks nothing", () => {
    const s = Sapwood.load(`types:\n  Weapon:\n    fields:\n      damage: int\n`, { sheets: [{ name: "W", rows: [["Weapon", "w1", 10]] }] });
    s.set("w1", { damage: 11 });
    expect(s.validate().issues).toEqual([]);
  });
});
