// A type's entities (api/entities.ts): the entity page's list, the type view's columns and
// rows, where a new entity goes, and several forms at once.
import { describe, expect, it } from "vitest";
import { Sapwood } from "../testing/sapwood.ts";

const schema = `structs:
  Cost: { fields: { currency: { type: "ref<Coin>" }, amount: { type: int } } }
types:
  Coin: { fields: {} }
  Item:
    fields:
      price: { type: "struct<Cost>" }
      weight: { type: float }
      double: { type: float }
      tags: { type: "list<ref<Coin>>" }
`;

const project = () =>
  Sapwood.load(schema, {
    packs: [{ name: "dlc" }],
    sheets: [
      { name: "Items", layouts: { Item: ["price.currency", "price.amount", "weight", "double", "tags"] }, rows: [["Coin", "gold"], ["Item", "sword", "gold", 3, 2.5, "=E2*2", "[\"gold\"]"], ["#Item", "old"]] },
      { name: "More", layouts: { Item: ["weight"] }, rows: [["Item", "axe", "heavy"]] },
      { name: "Notes", pack: "dlc", rows: [["Coin", "gem"]] },
    ],
  });

describe("the entity page's list", () => {
  it("a type's entities, with where they are, issues, and a search", () => {
    const p = project();
    const all = p.entityList("Item")!;
    expect(all.total).toBe(3);
    expect(all.items.map((e) => [e.id, e.where, e.active, e.errors, e.rowPos])).toEqual([
      ["sword", "Items", true, 0, 1],
      ["old", "Items", false, 0, 2],
      ["axe", "More", true, 1, 0],
    ]);
    expect(p.entityList("Item", { search: "AX" })!.items.map((e) => e.id)).toEqual(["axe"]);
    expect(p.entityList("Item", { search: "more" })!.items.map((e) => e.id)).toEqual(["axe"]); // by sheet too
    expect(p.entityList("Coin")!.items.map((e) => e.where)).toEqual(["Items", "dlc / Notes"]);
  });

  it("a page at a time, with how many match", () => {
    const p = project();
    const page = p.entityList("Item", { offset: 1, limit: 1 })!;
    expect(page).toMatchObject({ total: 3, offset: 1 });
    expect(page.items.map((e) => e.id)).toEqual(["old"]);
  });

  it("follows edits: a new one, a deleted one", () => {
    const p = project();
    p.apply([{ op: "create", type: "Item", fields: { $id: "bow" }, sheet: "More" }]);
    p.apply([{ op: "delete", id: "sword" }]);
    expect(p.entityList("Item")!.items.map((e) => e.id)).toEqual(["old", "axe", "bow"]);
  });
});

describe("the type view", () => {
  it("the type's columns, and each sheet's", () => {
    const v = project().typeView("Item")!;
    expect(v).toMatchObject({ total: 3, errors: 1, warnings: 0 }); // axe's weight isn't a number
    // The type's fields as the default layout names them, then the split columns a sheet has.
    expect(v.specs).toEqual(["price", "weight", "double", "tags", "price.currency", "price.amount"]);
    expect(v.sheets.map((s) => [s.count, s.cols.weight])).toEqual([
      [2, 4],
      [1, 2],
    ]);
    expect(v.sheets[1]!.cols["price.amount"]).toBeUndefined();
  });

  it("rows a window at a time, across sheets", () => {
    const p = project();
    const r = p.typeRows("Item", 1, 5)!;
    expect(r).toMatchObject({ from: 1, total: 3 });
    expect(r.rows.map((x) => [x.rowPos, x.active, (x.row.cells[1] || null)?.input])).toEqual([
      [2, false, "old"],
      [0, true, "axe"],
    ]);
    expect(r.rows[1]!.sheet).toBe(p.sheetId("More"));
    expect(p.typeRows("Item", 9, 5)!.rows).toEqual([]);
  });
});

describe("where a new entity goes (§9.3)", () => {
  it("the only sheet with the type, a pick of several, or the type-named sheet", () => {
    const p = project();
    const root = p.book.root;
    const dlc = p.book.packId("dlc");
    const items = p.placing("Item", root)!;
    expect(items.sheets.map((s) => s.name)).toEqual(["Items", "More"]);
    expect(items).toMatchObject({ pick: true, default: "Item", typeNamed: { exists: false } });
    expect(p.placing("Coin", root)).toMatchObject({ pick: false, default: "Items" });
    // No sheet in the pack has one: the sheet named after it, made new.
    expect(p.placing("Item", dlc)).toMatchObject({ sheets: [], pick: false, default: "Item", typeNamed: { exists: false } });
  });
});

it("several rows' forms at once: null for a row that isn't an entity's", () => {
  const p = project();
  const s = p.sheetId("Items");
  const rows = p.book.rows(s);
  const forms = p.formsAt([
    { sheet: s, row: rows[1]! },
    { sheet: s, row: rows[2]! },
    { sheet: s, row: "nope" },
  ]);
  expect(forms.map((f) => f?.id ?? null)).toEqual(["sword", "old", null]);
});
