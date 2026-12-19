// Computed lists (DESIGN §6.5.1): a JSONLIST formula in a list field's JSON cell, such as a
// back-reference, read, checked and exported as the list it makes.

import { describe, expect, it } from "vitest";
import { Sapwood } from "../testing/sapwood.ts";

const SCHEMA = `
types:
  Weapon:
    fields:
      name: string
      ammo: ref<Ammo>
  Ammo:
    fields:
      users: list<ref<Weapon>>
      sizes: list<int>
`;
const USERS = (row: number) => `=JSONLIST(FILTER(ENTITIES("Weapon"), ENTITIES("Weapon", "ammo") = B${row}, ""))`;

const load = () =>
  Sapwood.load(SCHEMA, {
    sheets: [
      { name: "Weapons", layouts: { Weapon: ["name", "ammo"] }, rows: [["Weapon", "w1", "Sword", "a1"], ["Weapon", "w2", "Axe", "a1"], ["Weapon", "w3", "Bow", "a2"]] },
      { name: "Ammo", layouts: { Ammo: ["users", "sizes"] }, rows: [["Ammo", "a1", "", ""], ["Ammo", "a2", "", ""], ["Ammo", "a3", "", ""]] },
    ],
  });
const users = (s: Sapwood, id: string) => (s.get(id).users as { $value: unknown }).$value;
const codes = (s: Sapwood) => s.validate().issues.map((i) => `${i.code} ${i.message}`);

describe("JSONLIST in a list field", () => {
  it("computes back-references, recalculates, and exports them", () => {
    const s = load();
    for (const [id, row] of [["a1", 1], ["a2", 2], ["a3", 3]] as const) s.set(id, { users: { $formula: USERS(row) } });
    expect([users(s, "a1"), users(s, "a2"), users(s, "a3")]).toEqual([["w1", "w2"], ["w3"], []]);
    expect(codes(s)).toEqual([]);
    s.set("w1", { ammo: "a3" });
    expect([users(s, "a1"), users(s, "a2"), users(s, "a3")]).toEqual([["w2"], ["w3"], ["w1"]]);
    const root = JSON.parse(s.export().find((f) => f.path.endsWith("root.json"))!.parts.join("")) as { types: { Ammo: Record<string, { users?: unknown }> } };
    expect(root.types.Ammo.a1!.users).toEqual([{ type: "Weapon", id: "w2" }]);
    expect(root.types.Ammo.a3!.users).toEqual([{ type: "Weapon", id: "w1" }]);
  });

  it("keeps numbers as numbers, and checks each element", () => {
    const s = load();
    s.set("a1", { sizes: { $formula: "=JSONLIST(1, 2, 3)" }, users: { $formula: '=JSONLIST("w1", "nope")' } });
    expect((s.get("a1").sizes as { $value: unknown }).$value).toEqual([1, 2, 3]);
    expect(codes(s)).toEqual(['ref.missing users[1]: no entity "nope"']);
  });
});

describe("JSONLIST of entities", () => {
  it("lists an entity as its ID", () => {
    const s = load();
    s.set("a1", { users: { $formula: '=JSONLIST(ENTITY("w3"), "w1")' } });
    expect(users(s, "a1")).toEqual(["w3", "w1"]);
  });
});
