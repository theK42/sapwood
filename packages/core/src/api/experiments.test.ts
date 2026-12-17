// Experiments through the API (DESIGN §15.6): arms that change, add and remove entities,
// checked over the base; live ones apart; promoted or discarded.

import { describe, expect, it } from "vitest";
import { Sapwood } from "./sapwood.ts";
import { formById } from "./form.ts";

const SCHEMA = `
dimensions:
  platform: { values: [ios, android] }
types:
  Weapon:
    fields:
      damage: int
      name: { type: string, required: true }
      ammo: ref<Ammo>
  Ammo:
    fields:
      size: int
`;

const load = () =>
  Sapwood.load(SCHEMA, {
    sheets: [
      { name: "Weapons", layouts: { Weapon: ["damage", "name", "ammo"] }, rows: [["Weapon", "w1", 10, "Sword", ""], ["Weapon", "w2", 20, "Axe", "a1"]] },
      { name: "Ammo", layouts: { Ammo: ["size"] }, rows: [["Ammo", "a1", 1], ["Ammo", "a2", 2]] },
    ],
  });
const codes = (s: Sapwood) => s.validate().issues.map((i) => `${i.code} ${i.message}`);

describe("experiments", () => {
  it("are made as drafts, changed in an arm, and read as the arm has them; the base is untouched", () => {
    const s = load();
    s.createExperiment("priceTest", ["cheap", "pricey"]);
    s.setInArm("priceTest/cheap", "w1", { damage: 5 });
    s.setInArm("priceTest/cheap", "w1", { "damage@ios": 4 });
    expect(s.get("w1").damage).toBe(10);
    const j = s.getInArm("priceTest/cheap", "w1");
    expect(j).toMatchObject({ damage: 5, "damage@ios": 4, name: "Sword", $arm: "priceTest/cheap" });
    expect(j.$changed).toEqual(["damage", "damage@ios"]);
    expect(s.getInArm("priceTest/pricey", "w1").damage).toBe(10);
    expect(s.experiments().experiments).toEqual([
      { name: "priceTest", state: "draft", arms: [{ name: "cheap", changed: 1, added: 0, removed: 0, sheets: [{ id: expect.any(String), name: "Weapons" }] }, { name: "pricey", changed: 0, added: 0, removed: 0, sheets: [] }], errors: 0, warnings: 0 },
    ]);
    expect(codes(s)).toEqual([]);
    // null takes a change back.
    s.setInArm("priceTest/cheap", "w1", { damage: null });
    expect(s.getInArm("priceTest/cheap", "w1").damage).toBe(10);
  });

  it("adds entities in the root pack, removes them, and checks both", () => {
    const s = load();
    s.createExperiment("t", ["b"]);
    s.createInArm("t/b", "Weapon", { $id: "w9", damage: 1 });
    expect(codes(s)).toEqual(["field.required name is required"]);
    s.setInArm("t/b", "w9", { name: "Bow", ammo: "a2" });
    expect(codes(s)).toEqual([]);
    expect(s.getInArm("t/b", "w9")).toMatchObject({ $id: "w9", name: "Bow", $new: true, $pack: "root" });
    expect(() => s.get("w9")).toThrow(/No entity/);
    // Removing a2 in the arm breaks the arm's own ref to it; removing a1 breaks the base's.
    s.removeInArm("t/b", "a2");
    expect(codes(s)).toEqual(['ref.removed ammo: t/b removes "a2"']);
    s.removeInArm("t/b", "a1");
    expect(codes(s)).toContain("arm.removed-referred t/b removes a1, but w2 refers to it in the base");
    expect(() => s.getInArm("t/b", "a1")).toThrow(/removes "a1"/);
    // An ID new in an arm is new everywhere: the base can't give it to another entity, nor can another arm.
    s.create("Ammo", { $id: "w9" });
    expect(codes(s)).toContain('id.duplicate t/b adds Weapon "w9", but the base has a Ammo "w9"');
    s.createExperiment("u", ["c"]);
    s.createInArm("u/c", "Weapon", { $id: "w8", name: "x" });
    s.createInArm("t/b", "Weapon", { $id: "w8", name: "y" });
    expect(codes(s).filter((c) => c.includes('"w8" is added by'))).toHaveLength(2);
  });

  it("refuses two live experiments changing one field where both can hold", () => {
    const s = load();
    s.createExperiment("a", ["x"]);
    s.createExperiment("b", ["y"]);
    s.setInArm("a/x", "w1", { "damage@ios": 1 });
    s.setInArm("b/y", "w1", { "damage@android": 2 });
    s.setExperiment("a", { state: "live" });
    s.setExperiment("b", { state: "live" });
    expect(codes(s)).toEqual([]); // ios and android never both hold
    s.setInArm("b/y", "w1", { damage: 3 });
    expect(codes(s).filter((c) => c.startsWith("experiment.overlap"))).toHaveLength(2);
    s.setExperiment("b", { state: "draft" });
    expect(codes(s)).toEqual([]);
  });

  it("promotes an arm into the base as one change, or discards it", () => {
    const s = load();
    s.createExperiment("t", ["b", "c"]);
    s.setInArm("t/b", "w1", { damage: 5, "damage@ios": 4 });
    s.createInArm("t/b", "Ammo", { $id: "a3", size: 3 });
    s.setInArm("t/b", "w1", { ammo: "a3" });
    s.removeInArm("t/b", "a2");
    s.setInArm("t/c", "w2", { damage: 1 });
    s.promoteArm("t", "b");
    expect(s.get("w1")).toMatchObject({ damage: 5, "damage@ios": 4, ammo: "a3" });
    expect(s.get("a3").$pack).toBe("root");
    expect(() => s.get("a2")).toThrow(/No entity/);
    expect(s.get("w2").damage).toBe(20); // the other arm went
    expect(s.experiments().experiments).toEqual([]);
    expect(codes(s)).toEqual([]);
    s.undo();
    expect(s.get("w1").damage).toBe(10);
    expect(s.experiments().experiments).toHaveLength(1);
    s.discardExperiment("t");
    expect(s.experiments().experiments).toEqual([]);
    expect(s.get("w1").damage).toBe(10);
  });

  it("names arms with their experiment, and says what's wrong", () => {
    const s = load();
    s.createExperiment("t", ["b"]);
    expect(() => s.setInArm("t", "w1", { damage: 1 })).toThrow(/as priceTest\/cheap/);
    expect(() => s.setInArm("t/control", "w1", { damage: 1 })).toThrow(/control is the base/);
    expect(() => s.setInArm("u/b", "w1", { damage: 1 })).toThrow(/No experiment called u: there's t/);
    expect(() => s.setInArm("t/b", "nope", { damage: 1 })).toThrow(/add one to the arm with create/);
    expect(() => s.createExperiment("t", ["x"])).toThrow(/already an experiment called t/);
    // A -Weapon row outside an arm is an error.
    s.apply([{ op: "sheet", sheet: "Weapons", edit: { kind: "cells", cells: [{ row: 0, col: 0, input: "-Weapon" }] } }]);
    expect(codes(s)[0]).toMatch(/^row.removed -Weapon removes an entity in an experiment's arm/);
  });
});

describe("exporting experiments", () => {
  const files = (s: Sapwood) => new Map(s.export().map((f) => [f.path, JSON.parse(f.parts.join("")) as Record<string, unknown>]));

  it("writes each live arm as a delta outside the packs, all locales in it", () => {
    const s = Sapwood.load(`
dimensions:
  locale: { values: [en, fr], base: en }
types:
  Weapon:
    fields:
      damage: int
      name: { type: string, varies: [locale] }
`, { sheets: [{ name: "Weapons", layouts: { Weapon: ["damage", "name"] }, rows: [["Weapon", "w1", 10, "Sword"], ["Weapon", "w2", 20, "Axe"]] }] });
    s.createExperiment("t", ["b"]);
    s.setInArm("t/b", "w1", { damage: 5 });
    s.setInArm("t/b", "w2", { name: "Big axe", "name@fr": "Grande hache" });
    s.createInArm("t/b", "Weapon", { $id: "w3", name: "Bow" });
    s.removeInArm("t/b", "w1");
    expect(files(s).has("experiments/t/b.json")).toBe(false); // a draft isn't exported
    s.setExperiment("t", { state: "live" });
    const f = files(s);
    expect(f.get("experiments/t/b.json")).toEqual({
      experiment: "t", arm: "b",
      types: { Weapon: { w3: {} } },
      removed: { Weapon: ["w1"] },
      locales: { en: { Weapon: { w2: { name: "Big axe" }, w3: { name: "Bow" } } }, fr: { Weapon: { w2: { name: "Grande hache" }, w3: { name: "Bow" } } } },
    });
    expect((f.get("manifest.json") as { experiments: unknown }).experiments).toEqual({ t: { b: { file: "experiments/t/b.json", sha256: expect.any(String) } } });
    // The pack file is the base's.
    expect((f.get("root.json") as { types: { Weapon: Record<string, unknown> } }).types.Weapon.w1).toEqual({ damage: 10 });
  });

  it("with variants, an arm's delta per variant, by hash, named in each variant's manifest", () => {
    const s = load();
    s.createExperiment("t", ["b"]);
    s.setInArm("t/b", "w1", { damage: 5, "damage@ios": 4 });
    s.setExperiment("t", { state: "live" });
    const f = files(s);
    const ios = f.get("variants/ios.json") as { experiments: { t: { b: { file: string } } } };
    const android = f.get("variants/android.json") as { experiments: { t: { b: { file: string } } } };
    expect((f.get(ios.experiments.t.b.file) as { types: unknown }).types).toEqual({ Weapon: { w1: { damage: 4 } } });
    expect((f.get(android.experiments.t.b.file) as { types: unknown }).types).toEqual({ Weapon: { w1: { damage: 5 } } });
    expect(ios.experiments.t.b.file).toMatch(/^experiments\/t\/b\.[0-9a-f]{16}\.json$/);
  });
});

describe("stale arm changes", () => {
  it("warn once the base moves under them, until edited or confirmed", () => {
    const s = Sapwood.load("types:\n  Weapon:\n    fields:\n      damage: int\n", { sheets: [{ name: "W", layouts: { Weapon: ["damage"] }, rows: [["Weapon", "w1", 10]] }] });
    s.createExperiment("t", ["b"]);
    s.setInArm("t/b", "w1", { damage: 5 });
    expect(codes(s)).toEqual([]);
    s.set("w1", { damage: 11 });
    expect(codes(s)).toEqual(["arm.stale damage of w1 was changed in t/b over another value than the base has now: check it, then edit it or confirm it still stands"]);
    s.setInArm("t/b", "w1", { $confirmed: ["damage"] });
    expect(codes(s)).toEqual([]);
    s.set("w1", { damage: 12 });
    s.setInArm("t/b", "w1", { damage: 6 });
    expect(codes(s)).toEqual([]);
    expect(() => s.setInArm("t/b", "w1", { $confirmed: ["damage@ios"] })).toThrow(/doesn't change damage@ios/);
  });
});

describe("arm marks", () => {
  it("say which base cells an arm changes, and which rows it removes", () => {
    const s = load();
    s.createExperiment("t", ["b"]);
    s.setInArm("t/b", "w1", { damage: 5 });
    s.removeInArm("t/b", "a1");
    const weapons = [...s.project.wb.sheets.values()].find((x) => x.name === "Weapons")!;
    const ammo = [...s.project.wb.sheets.values()].find((x) => x.name === "Ammo")!;
    const [m] = s.armMarks(weapons.id);
    expect(m).toMatchObject({ row: weapons.rows.idAt(1), col: weapons.cols.idAt(3), arms: [{ experiment: "t", arm: "b", state: "draft" }] });
    expect(s.armMarks(ammo.id)).toMatchObject([{ col: ammo.cols.idAt(2), arms: [{ removed: true }] }]);
  });
});

describe("copying a field into an arm", () => {
  it("starts the arm's row with the base's value, or the row alone for a blank field", () => {
    const s = load();
    s.createExperiment("t", ["b"]);
    s.apply([{ op: "copyToArm", arm: "t/b", id: "w1", field: "damage" }]);
    expect(s.getInArm("t/b", "w1")).toMatchObject({ damage: 10, $changed: ["damage"] });
    s.apply([{ op: "copyToArm", arm: "t/b", id: "w1", field: "ammo" }]);
    expect(s.getInArm("t/b", "w1")).toMatchObject({ $changed: ["damage"] }); // blank: the row is there, ammo not changed
    expect(() => s.apply([{ op: "copyToArm", arm: "t/b", id: "w1", field: "nope" }])).toThrow(/no field nope/);
  });
});

describe("restoring in an arm", () => {
  it("takes back a removal", () => {
    const s = load();
    s.createExperiment("t", ["b"]);
    s.apply([{ op: "delete", arm: "t/b", id: "a2" }]);
    expect(() => s.getInArm("t/b", "a2")).toThrow(/removes/);
    s.apply([{ op: "restoreInArm", arm: "t/b", id: "a2" }]);
    expect(s.getInArm("t/b", "a2")).toMatchObject({ size: 2 });
    expect(() => s.apply([{ op: "restoreInArm", arm: "t/b", id: "a2" }])).toThrow(/doesn't remove/);
  });
});

describe("arm marks on an arm's sheet", () => {
  it("mark new IDs and point the rest at the base", () => {
    const s = load();
    s.createExperiment("t", ["b"]);
    s.setInArm("t/b", "w1", { damage: 5 });
    s.createInArm("t/b", "Weapon", { $id: "w9", name: "New" });
    const armSheet = [...s.project.doc.sheets.values()].find((d) => d.kind === "arm")!;
    const marks = s.armMarks(armSheet.id).map((m) => m.arms[0]);
    expect(marks.map((a) => !!a!.new)).toEqual([false, true]);
    expect(s.project.wb.sheet(marks[0]!.sheet).name).toBe("Weapons");
  });
});

describe("the form", () => {
  it("lists each arm's values under the field, and the arms touching the entity", () => {
    const s = load();
    s.createExperiment("t", ["b", "c"]);
    s.setInArm("t/b", "w1", { damage: 5, "damage@ios": 4 });
    s.removeInArm("t/c", "w1");
    s.validate();
    const f = formById(s.project, "w1")!;
    expect(f.fields.find((x) => x.name === "damage")!.arms).toMatchObject([{ arm: "b", value: 5 }, { arm: "b", condition: "ios", value: 4 }]);
    expect(f.experiments!.map((x) => `${x.arm}${x.removed ? " removes" : ""}${x.condition ? `@${x.condition}` : ""}`)).toEqual(["b", "b@ios", "c removes"]);
  });
});

describe("promoting new entities", () => {
  it("moves one used only from a pack below root down to it, in the same change", () => {
    const s = Sapwood.load(SCHEMA, {
      packs: [{ name: "dlc", parent: "root" }],
      sheets: [
        { name: "Ammo", layouts: { Ammo: ["size"] }, rows: [["Ammo", "a1", 1]] },
        { name: "Weapons", pack: "dlc", layouts: { Weapon: ["damage", "name", "ammo"] }, rows: [["Weapon", "w5", 10, "Gun", "a1"]] },
      ],
    });
    s.createExperiment("t", ["b"]);
    s.createInArm("t/b", "Ammo", { $id: "a7", size: 7 });
    s.createInArm("t/b", "Ammo", { $id: "a8", size: 8 });
    s.setInArm("t/b", "w5", { ammo: "a7" });
    const r = s.promoteArm("t", "b");
    expect(r.moved).toEqual([{ id: "a7", type: "Ammo", pack: "dlc" }]);
    expect(s.get("a7").$pack).toBe("dlc");
    expect(s.get("a8").$pack).toBe("root"); // used by nothing: stays
    expect(s.get("w5").ammo).toBe("a7");
    expect(codes(s)).toEqual([]);
  });
});

describe("promote and archive", () => {
  const sides = ["control", "cheap", "pricey"];
  const ids = ["w1", "w2", "w3", "w9", "a1", "a2"];
  /** Every entity as one side's players get it: fields, overrides, where. */
  const seen = (s: Sapwood, side: string, archived: boolean) => {
    const out: Record<string, unknown> = {};
    for (const id of ids) {
      try {
        const j = side === "control" && !archived ? s.get(id) : s.getInArm(`priceTest/${side}`, id);
        out[id] = Object.fromEntries(Object.entries(j).filter(([k]) => !k.startsWith("$") || k === "$where"));
      } catch {
        out[id] = null;
      }
    }
    return out;
  };
  const setUp = () => {
    const s = load();
    s.set("w1", { "damage@ios": 8 });
    s.createExperiment("priceTest", ["cheap", "pricey"]);
    s.setExperiment("priceTest", { state: "live" });
    s.setInArm("priceTest/cheap", "w1", { damage: 5, "damage@ios": 4 });
    s.setInArm("priceTest/cheap", "w2", { name: "Big axe" });
    s.removeInArm("priceTest/cheap", "a2");
    s.createInArm("priceTest/cheap", "Weapon", { $id: "w9", name: "Bow", damage: 3 });
    s.setInArm("priceTest/pricey", "w1", { damage: 15 });
    s.setInArm("priceTest/pricey", "w2", { damage: 30 });
    expect(codes(s)).toEqual([]);
    return s;
  };

  it("lands the good arm as the base and keeps every other side, control too, as its players had it", () => {
    const s = setUp();
    const before = Object.fromEntries(sides.map((x) => [x, seen(s, x, false)]));
    s.archiveExperiment("priceTest", "cheap");
    expect(s.get("w1")).toMatchObject({ damage: 5, "damage@ios": 4 });
    expect(s.get("w9").name).toBe("Bow");
    expect(() => s.get("a2")).toThrow(/No entity/);
    const after = { control: seen(s, "control", true), cheap: seen(s, "control", false), pricey: seen(s, "pricey", true) };
    expect(after).toEqual(before);
    expect(s.experiments().experiments).toMatchObject([{ name: "priceTest", state: "archived", arms: [{ name: "pricey" }, { name: "control" }] }]);
    expect(codes(s)).toEqual([]);
    // It exports as a live one does, marked.
    const f = new Map(s.export().map((x) => [x.path, JSON.parse(x.parts.join("")) as Record<string, unknown>]));
    const ios = (f.get("variants/ios.json") as { experiments: Record<string, Record<string, { file: string; archived?: true }>> }).experiments.priceTest!;
    expect(ios.pricey).toMatchObject({ archived: true });
    expect(f.get(ios.control!.file)).toMatchObject({ experiment: "priceTest", arm: "control", archived: true, removed: { Weapon: ["w9"] }, types: { Weapon: { w1: { damage: 8 } } } });
  });

  it("with control the good side, archives with the base and the arms as they are", () => {
    const s = setUp();
    const before = Object.fromEntries(sides.map((x) => [x, seen(s, x, false)]));
    s.archiveExperiment("priceTest", "control");
    expect(Object.fromEntries(sides.map((x) => [x, seen(s, x, false)]))).toEqual(before);
    expect(s.experiments().experiments[0]).toMatchObject({ state: "archived", arms: [{ name: "cheap" }, { name: "pricey" }] });
    // It stays archived until it's ended the usual way.
    expect(() => s.setExperiment("priceTest", { state: "live" })).toThrow(/archived/);
    expect(() => s.archiveExperiment("priceTest", "cheap")).toThrow(/archived already/);
    s.discardExperiment("priceTest");
    expect(s.experiments().experiments).toEqual([]);
  });

  it("blocks its fields for other experiments, naming itself as the cause", () => {
    const s = setUp();
    s.archiveExperiment("priceTest", "cheap");
    s.createExperiment("later", ["b"]);
    s.setExperiment("later", { state: "live" });
    s.setInArm("later/b", "w2", { damage: 1 });
    expect(codes(s).filter((c) => c.startsWith("experiment.overlap")).join("\n")).toMatch(/priceTest, archived to run on for good/);
  });

  it("copies only what the winner changes, not the base's override rows for the entity", () => {
    const s = Sapwood.load(SCHEMA, {
      sheets: [{ name: "Weapons", layouts: { Weapon: ["damage", "name", "ammo"] }, rows: [["Weapon", "w1", 10, "Sword", ""], ["Weapon", "w1@ios", 8, "iSword", ""]] }],
    });
    s.createExperiment("t", ["b"]);
    s.setExperiment("t", { state: "live" });
    s.setInArm("t/b", "w1", { damage: 5 });
    const r = s.previewArchive("t", "b");
    expect(r.blocks).toEqual(["Weapon w1.damage"]);
    expect(r.sides).toEqual([{ name: "control", changed: 1, added: 0, removed: 0 }]);
    s.archiveExperiment("t", "b");
    expect(s.getInArm("t/control", "w1")).toMatchObject({ damage: 10, "damage@ios": 8, name: "Sword", "name@ios": "iSword", $changed: ["damage"] });
    expect(s.get("w1")).toMatchObject({ damage: 5, "damage@ios": 8 });
  });

  it("keeps a side's own translation where the winner changed the same one", () => {
    const s = Sapwood.load(SCHEMA.replace("dimensions:\n", "dimensions:\n  locale: { base: en, values: [en, fr] }\n"), {
      sheets: [{ name: "Weapons", layouts: { Weapon: ["damage", "name", "ammo", "name@fr"] }, rows: [["Weapon", "w1", 10, "Sword", "", "Épée"]] }],
    });
    s.createExperiment("t", ["b", "c"]);
    s.setExperiment("t", { state: "live" });
    s.setInArm("t/b", "w1", { "name@fr": "Glaive" });
    s.setInArm("t/c", "w1", { "name@fr": "Sabre" });
    s.archiveExperiment("t", "b");
    expect(s.get("w1")["name@fr"]).toBe("Glaive");
    expect(s.getInArm("t/c", "w1")["name@fr"]).toBe("Sabre");
    expect(s.getInArm("t/control", "w1")["name@fr"]).toBe("Épée");
  });

  it("warns when the base moves under a kept side", () => {
    const s = setUp();
    s.archiveExperiment("priceTest", "cheap");
    s.set("w1", { damage: 6 });
    expect(codes(s).some((c) => c.startsWith("arm.stale"))).toBe(true);
  });
});
