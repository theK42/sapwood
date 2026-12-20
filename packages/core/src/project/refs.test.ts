import { describe, expect, it } from "vitest";
import type { RefItemJson } from "../api/view.ts";
import { Sapwood } from "../testing/sapwood.ts";

const SCHEMA = `
structs:
  Drop: { fields: { item: "ref<Weapon>", chance: float } }
types:
  Weapon: { fields: { damage: float, next: "ref<Weapon>", shots: "list<ref<Weapon>>" } }
  Enemy: { fields: { drops: "list<struct<Drop>>" } }
  Config: { singleton: true, fields: { starter: "ref<Weapon>" } }
`;

describe("find references", () => {
  it("finds refs in fields, lists and structs, formulas and singletons, and the definition", () => {
    const p = Sapwood.load(SCHEMA, {
      sheets: [
        {
          name: "W",
          rows: [
            ["Weapon", "blaster", 1],
            ["Weapon", "laser", 2, "Blaster", '["laser", "blaster"]'],
            ["#Weapon", "old", 3, "blaster"],
            ["Weapon", "calc", '=ENTITY("blaster").damage*2'],
            ["Config.starter", "blaster"],
          ],
        },
        { name: "E", rows: [["Enemy", "grunt", '[{"item": "blaster", "chance": 0.5}]'], ["Enemy", "boss", "[]"]] },
      ],
    });
    const u = p.refs("blaster") as RefItemJson[];
    expect(u.filter((x) => x.kind === "definition").map((d) => d.where)).toEqual(["B1"]);
    const where = (x: RefItemJson) => `${x.sheetName} ${x.owner} ${x.field ?? x.kind} ${x.active ? "" : "inactive"}`.trim();
    expect(u.filter((x) => x.kind !== "definition").map(where)).toEqual([
      "W Weapon laser next", // a different case still names it
      "W Weapon laser shots[1]",
      "W Weapon old next inactive",
      "E Enemy grunt drops[0].item",
      "W Config starter",
      "W Weapon calc formula",
    ]);
    // Each points at its own cell: laser's next (D2) and shots (E2) are two.
    expect(u.filter((x) => x.owner === "Weapon laser").map((x) => x.where)).toEqual(["D2", "E2"]);
    expect(p.refs("nothing")).toEqual([]);
  });
});

describe("find references, as validation goes", () => {
  it("finds the same before validation and after, and after edits too", () => {
    const p = Sapwood.load(SCHEMA, {
      sheets: [
        { name: "W", rows: [["Weapon", "blaster", 1], ["Weapon", "laser", 2, "Blaster", '["laser", "blaster"]'], ["#Weapon", "old", 3, "blaster"], ["Weapon", "calc", '=ENTITY("blaster").damage*2'], ["Config.starter", "blaster"]] },
        { name: "E", rows: [["Enemy", "grunt", '[{"item": "blaster", "chance": 0.5}]'], ["#Enemy", "ghost", '[{"item": "laser", "chance": 1}]']] },
        { name: "W2", rows: [["Weapon", "Blaster", 9, "laser"]] },
      ],
    });
    const before = ["blaster", "laser", "old", "nothing"].map((id) => p.refs(id) as RefItemJson[]);
    p.validate();
    expect(["blaster", "laser", "old", "nothing"].map((id) => p.refs(id))).toEqual(before);
    expect(before[1]!.map((r) => r.active)).toContain(false); // the commented-out ghost's
    // An edit: the references follow it.
    p.set("blaster", { next: "laser" });
    expect((p.refs("laser") as RefItemJson[]).length).toBe(before[1]!.length + 1);
  });
});
