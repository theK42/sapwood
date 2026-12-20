// Where IDs must be unique (DESIGN §5.2): among every entity by default, as always; with
// `idScope: type` (in the settings, or on a type) within a type, so types may share an ID;
// `idScope: trait` on a trait across its entities. A lookup by ID alone that finds several types
// asks which. Most of these tests share IDs, so their project says `idScope: type`.

import { describe, expect, it } from "vitest";
import { ApiError, Sapwood } from "../testing/sapwood.ts";
import { exportText, type ExportFile } from "../export/json.ts";

const TYPE = "settings:\n  idScope: type";
const schema = (extra = TYPE) => `${extra}
traits:
  Named:
    fields:
      title: string
types:
  Item:
    traits: [Named]
    fields:
      cost: int
  Spell:
    traits: [Named]
    fields:
      cost: int
      power: int
  Shop:
    fields:
      item: ref<Item>
      named: ref<Named>
      anything: ref<any>
      spells: list<ref<Spell>>
`;

const rows = [
  ["Item", "fire", "Fire jar", 5],
  ["Spell", "fire", "Fireball", 9, 3],
  ["Shop", "s1", "fire", "", "", '["fire"]'],
];
const load = (extra = TYPE, more: unknown[][] = []) => Sapwood.load(schema(extra), { sheets: [{ name: "S", rows: [...rows, ...more] }] });

const issues = (s: Sapwood, code?: string) => s.validate().issues.filter((i) => code === undefined || i.code === code);
const messages = (s: Sapwood, code?: string) => issues(s, code).map((i) => i.message);
const fails = (code: string, f: () => unknown, message?: RegExp) => {
  try {
    f();
  } catch (e) {
    expect((e as ApiError).code).toBe(code);
    if (message) expect((e as Error).message).toMatch(message);
    return;
  }
  throw new Error(`expected ${code}`);
};
const json = (files: ExportFile[], path: string) => JSON.parse(exportText(files.find((f) => f.path === path)!));

describe("ID scopes", () => {
  it("are written and read back, and checked", () => {
    const s = Sapwood.load(
      `settings:
  idScope: universal
traits:
  T: { idScope: trait, fields: { x: int } }
types:
  A: { idScope: type, traits: [T], fields: {} }`,
      { sheets: [] },
    );
    const yaml = s.schemaYaml();
    expect(yaml).toMatch(/^settings:\n  idScope: universal\n/);
    expect(yaml).toMatch(/\n  T:\n    id: \w+\n    idScope: trait\n/);
    expect(yaml).toMatch(/\n  A:\n    id: \w+\n    idScope: type\n/);
    expect(Sapwood.load(yaml, { sheets: [] }).schemaYaml()).toBe(yaml);
    const text = `settings:
  idScope: everywhere
traits:
  T: { idScope: universal, fields: { x: int } }
types:
  A: { idScope: pack, fields: { x: int } }
  B: { singleton: true, idScope: universal, fields: { x: int } }
  C: { ids: auto, idScope: universal, fields: { x: int } }`;
    // What doesn't read is refused as the text is read; what reads but doesn't fit, flagged on the project too.
    const read = [
      'settings.idScope: "idScope" is type (IDs unique among its own entities) or universal (among every entity)',
      'traits.T.idScope: "idScope" is trait (IDs unique among all its entities), or left out',
      'types.A.idScope: "idScope" is type (IDs unique among its own entities) or universal (among every entity)',
    ];
    const fit = ["types.B.idScope: A singleton has no ID", "types.C.idScope: Its IDs are automatic, and no other entity's are like them"];
    let refused = "";
    try {
      Sapwood.loadChecked(text, { sheets: [] });
    } catch (e) {
      refused = (e as Error).message;
    }
    for (const m of read) expect(refused).toContain(m);
    expect(messages(Sapwood.load(text, { sheets: [] }), "schema")).toEqual(fit);
  });

  it("by default, IDs are unique among every entity, as they always were", () => {
    expect(messages(load(""), "id.duplicate")).toEqual(['ID "fire" is also used by Spell on S', 'ID "fire" is also used by Item on S']);
  });

  it("type: IDs are unique within a type, regardless of case, and types may share one", () => {
    expect(messages(load())).toEqual([]);
    const s = load(TYPE, [["Item", "FIRE", "Big fire jar", 6]]);
    expect(messages(s, "id.duplicate")).toEqual([
      'ID "fire" is also used by Item on S (IDs are unique regardless of case)',
      'ID "FIRE" is also used by Item on S (IDs are unique regardless of case)',
    ]);
  });

  it("universal: a type's IDs, or every type's, are unique among every entity", () => {
    expect(messages(load("settings:\n  idScope: universal"), "id.duplicate")).toEqual(['ID "fire" is also used by Spell on S', 'ID "fire" is also used by Item on S']);
    const one = Sapwood.load(schema().replace("  Spell:\n", "  Spell:\n    idScope: universal\n"), { sheets: [{ name: "S", rows }] });
    expect(messages(one, "id.duplicate")).toEqual([
      'ID "fire" is also used by Spell on S (Spell IDs are unique among every entity)',
      'ID "fire" is also used by Item on S (Spell IDs are unique among every entity)',
    ]);
    // Types can keep to their own, whatever the settings say; one that doesn't still can't share.
    const back = (types: string[]) =>
      Sapwood.load(types.reduce((y, t) => y.replace(`  ${t}:\n`, `  ${t}:\n    idScope: type\n`), schema("")), { sheets: [{ name: "S", rows }] });
    expect(messages(back(["Item", "Spell"]), "id.duplicate")).toEqual([]);
    expect(messages(back(["Spell"]), "id.duplicate")).toEqual(['ID "fire" is also used by Spell on S', 'ID "fire" is also used by Item on S']);
  });

  it("trait: IDs are unique among the trait's entities, whatever their types", () => {
    const s = Sapwood.load(schema().replace("  Named:\n", "  Named:\n    idScope: trait\n") + "  Other: { fields: { x: int } }\n", {
      sheets: [{ name: "S", rows: [...rows, ["Other", "fire", 1]] }],
    });
    expect(messages(s, "id.duplicate")).toEqual([
      'ID "fire" is also used by Spell on S (Named IDs are unique among all of its entities)',
      'ID "fire" is also used by Item on S (Named IDs are unique among all of its entities)',
    ]); // the Other may share it
    expect(messages(s, "ref.ambiguous")).toEqual([]);
  });

  it("refs find the entity of a type they may point at", () => {
    const s = load();
    s.set("s1", { named: "fire" });
    expect(messages(s)).toEqual(['named: "fire" is the ID of a Item and a Spell, and the field may refer to either: narrow the ref\'s type, or give one of them another ID']);
    s.set("s1", { named: null, anything: "fire" });
    expect(issues(s).map((i) => i.code)).toEqual(["ref.ambiguous"]); // ref<any>: either
    s.set("s1", { anything: null });
    expect(issues(s)).toEqual([]); // ref<Item> and list<ref<Spell>>: one each
    s.set("s1", { item: "nothing" });
    expect(messages(s)).toEqual(['item: no entity "nothing"']);
  });

  it("the API asks which type when the ID alone doesn't say", () => {
    const s = load();
    fails("ambiguous", () => s.get("fire"), /"fire" is the ID of a Item and a Spell: say which type/);
    expect(s.get("fire", { type: "Spell" })).toMatchObject({ $type: "Spell", title: "Fireball" });
    fails("ambiguous", () => s.get("fire", { type: "Named" })); // both are Named
    fails("not-found", () => s.get("s1", { type: "Item" }), /No Item "s1": it's the ID of a Shop/);
    fails("unknown-type", () => s.get("fire", { type: "Nope" }));
    expect(s.get("s1").item).toBe("fire"); // one entity: no type needed
    s.set("fire", { cost: 6 }, { type: "Item" });
    s.apply([{ op: "set", id: "fire", type: "Spell", fields: { cost: 10 } }]);
    expect([s.get("fire", { type: "Item" }).cost, s.get("fire", { type: "Spell" }).cost]).toEqual([6, 10]);
    fails("ambiguous", () => s.set("fire", { cost: 1 }));
    s.apply([{ op: "commentOut", id: "fire", type: "Item" }]);
    expect(s.get("fire", { type: "Item" }).$active).toBe(false);
    s.delete("fire", { type: "Item" });
    expect(s.get("fire").$type).toBe("Spell");
  });

  it("a new ID is taken only by an entity it can't share it with", () => {
    const s = load();
    s.create("Shop", { $id: "Fire" }); // another type: fine
    fails("exists", () => s.create("Item", { $id: "FIRE" }), /taken by a Item on S \("fire": IDs are unique regardless of case\)/);
    const u = load("settings:\n  idScope: universal", []);
    fails("exists", () => u.create("Shop", { $id: "Fire" }));
  });

  it("renaming rewrites only the refs that may point at the renamed entity's type", () => {
    const s = load();
    s.set("fire", { $id: "flame" }, { type: "Spell" });
    expect(s.get("s1")).toMatchObject({ item: "fire", spells: ["flame"] });
    expect(s.get("fire").$type).toBe("Item");
    expect(s.get("flame").$type).toBe("Spell");
  });

  it("formulas say which type with ENTITY(id, type); entity values keep theirs", () => {
    const s = load();
    s.set("s1", { item: null, spells: [] });
    s.set("fire", { power: { $formula: '=ENTITY("fire", "Item").cost * 2' } }, { type: "Spell" });
    expect(s.get("fire", { type: "Spell" }).power).toMatchObject({ $value: 10 });
    s.set("fire", { power: { $formula: '=ENTITY("fire").cost' } }, { type: "Spell" });
    expect(s.get("fire", { type: "Spell" }).power).toMatchObject({ $value: null });
    s.set("fire", { power: { $formula: '=IF(ISERROR(ENTITY("fire").cost), -1, 0)' } }, { type: "Spell" });
    expect(s.get("fire", { type: "Spell" }).power).toMatchObject({ $value: -1 }); // which fire?
    s.set("fire", { power: { $formula: '=ENTITY("fire", "Named").cost' } }, { type: "Spell" });
    expect(s.get("fire", { type: "Spell" }).power).toMatchObject({ $value: null }); // both are Named
  });

  it("rules run for each entity of a type sharing its ID", () => {
    const s = Sapwood.load(schema() + 'rules:\n  - { type: Spell, expr: "=cost < power", message: "Too dear" }\n  - { type: Shop, expr: "=SUM(REFS(spells, \\"cost\\")) = 9", message: "Not the Fireball" }\n', {
      sheets: [{ name: "S", rows: [...rows.slice(0, 2), ["Shop", "s1", "", "", "", '["fire"]']] }],
    });
    expect(messages(s)).toEqual(["Too dear"]);
  });

  it("export says which type each ref points at", () => {
    const s = load();
    s.set("s1", { named: null });
    expect(json(s.export(), "root.json").types.Shop.s1).toEqual({ item: { type: "Item", id: "fire" }, spells: [{ type: "Spell", id: "fire" }] });
  });

  it("translator files say which type each line is for", () => {
    for (const format of ["csv", "xliff"] as const) {
      const s = Sapwood.load(`dimensions:\n  locale: { values: [en, fr], base: en }\n${schema().replace("      title: string", "      title: { type: string, varies: [locale] }")}`, { sheets: [{ name: "S", rows: rows.slice(0, 2) }] });
      const text = s.translations("fr", { format });
      if (format === "xliff") expect([...text.matchAll(/<unit id="([^"]*)"/g)].map((m) => m[1])).toEqual(["Item:fire/title", "Spell:fire/title"]);
      const filled = format === "csv" ? text.replace(/Fire jar,,/, "Fire jar,Pot de feu,").replace(/Fireball,,/, "Fireball,Boule de feu,") : text.replace(/<source>Fire jar<\/source>/, "<source>Fire jar</source><target>Pot de feu</target>").replace(/<source>Fireball<\/source>/, "<source>Fireball</source><target>Boule de feu</target>");
      expect(s.importTranslations("fr", filled).report).toMatchObject({ applied: 2, skippedCount: 0 });
      expect([s.get("fire", { type: "Item" })["title@fr"], s.get("fire", { type: "Spell" })["title@fr"]]).toEqual(["Pot de feu", "Boule de feu"]);
    }
  });

  it("moves and placements name an entity by ID and type", () => {
    const s = Sapwood.load(schema(), { packs: [{ name: "dlc" }], sheets: [{ name: "S", rows }, { name: "D", pack: "dlc", rows: [["Spell", "ice", "Ice", 1, 2]] }] });
    fails("ambiguous", () => s.moveEntities(["fire"], "dlc"));
    // The Spell's move would put it out of s1's reach (spells), but not the Item's (item): s1 is offered, not ticked.
    const r = s.reviewMove([{ id: "fire", type: "Spell" }], "dlc");
    expect(r).toMatchObject({ all: [{ id: "fire", type: "Spell" }], offers: [{ id: "s1", type: "Shop", key: "Shop:s1", start: false }], error: null });
    expect(r.report!.breaks).toEqual([{ from: "s1", fromType: "Shop", field: "spells", to: "fire", toType: "Spell" }]);
    expect(s.reviewMove([{ id: "fire", type: "Spell" }], "dlc", { choices: { "Shop:s1": true } }).all).toEqual([{ id: "fire", type: "Spell" }, { id: "s1", type: "Shop" }]);
    s.apply([{ op: "moveEntities", ids: [{ id: "fire", type: "Spell" }], pack: "dlc" }]);
    expect([s.get("fire", { type: "Spell" }).$pack, s.get("fire", { type: "Item" }).$pack]).toEqual(["dlc", "root"]);
    // After an entity: by ID and type when the ID alone doesn't say.
    fails("ambiguous", () => s.create("Item", { $id: "water" }, { after: "fire" }));
    s.apply([{ op: "create", type: "Item", fields: { $id: "water" }, after: { id: "fire", type: "Item" } }]);
    expect(s.get("water")).toMatchObject({ $sheet: "S" });
    s.apply([{ op: "create", type: "Spell", fields: { $id: "steam" }, after: { id: "fire", type: "Spell" } }]);
    expect(s.get("steam")).toMatchObject({ $sheet: "D", $pack: "dlc" });
  });

  it("find references, of one type's entity", () => {
    const s = load();
    s.validate();
    const refs = (type?: string) => (s.refs("fire", type) as { kind: string; owner: string | null; field: string | null }[]).map((r) => `${r.kind} ${r.owner} ${r.field ?? ""}`.trim());
    s.set("s1", { named: "fire" });
    expect(refs()).toEqual(["definition Item fire", "definition Spell fire", "field Shop s1 item", "field Shop s1 named", "field Shop s1 spells[0]"]);
    expect(refs("Spell")).toEqual(["definition Spell fire", "field Shop s1 named", "field Shop s1 spells[0]"]);
    // What a cell says the ID is: its row's type, or the type the ref means (none where it's ambiguous).
    const sheet = s.sheetId("S");
    expect(s.idsAt(sheet, 1, 1)).toEqual({ defines: "fire", names: [], types: { fire: "Spell" } });
    expect(s.idsAt(sheet, 2, 2).types).toEqual({ fire: "Item" });
    expect(s.idsAt(sheet, 2, 3).types).toEqual({});
    expect(s.idsAt(sheet, 2, 5).types).toEqual({ fire: "Spell" });
  });
});
