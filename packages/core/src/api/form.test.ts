// Forms (api/form.ts): an entity's fields as the web app's form shows them, by row or by ID;
// and the IDs a ref may be, for pickers.
import { describe, expect, it } from "vitest";
import { Sapwood } from "../testing/sapwood.ts";
import type { IdTarget } from "./form.ts";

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
      { name: "Items", layouts: { Item: ["price.currency", "price.amount", "weight", "double", "tags"] }, rows: [["Coin", "gold"], ["Item", "sword", "gold", 3, 2.5, "=E2*2", "[\"gold\"]"], ["#Item", "old"], ["Item", "bad", "gold", "x"]] },
      { name: "More", rows: [["Item", "axe"], ["Item", "Sword"]] },
      { name: "Notes", pack: "dlc", rows: [["Coin", "gem"]] },
    ],
  });
/** A sheet's row's ID, by its place (1 for the first). */
const rowAt = (p: Sapwood, sheet: string, n: number) => p.book.rows(sheet)[n - 1] ?? "none";

describe("an entity as a form", () => {
  it("each field's value, with formulas and cells", () => {
    const p = project();
    const s = p.sheetId("Items");
    const f = p.formAt(s, rowAt(p, s, 2))!;
    expect(f).toMatchObject({ type: "Item", id: "sword", active: true, rowPos: 1, keepHere: false });
    const by = Object.fromEntries(f.fields.map((x) => [x.name, x]));
    expect(f.fields.map((x) => x.name)).toEqual(["price", "weight", "double", "tags"]);
    expect(by.price!.value).toEqual({ currency: "gold", amount: 3 });
    expect(by.price!.cell).toMatchObject({ rowPos: 1, colPos: 2 });
    expect(by.weight!.formula).toBeNull();
    expect(by.double).toMatchObject({ formula: "=E2*2", value: 5, cell: { rowPos: 1, colPos: 5 } });
    expect(by.tags!.value).toEqual(["gold"]);
    expect(p.formAt(s, rowAt(p, s, 3))).toMatchObject({ id: "old", active: false });
    expect(p.formAt(s, rowAt(p, s, 9))).toBeNull();
  });

  it("issues go to their field; what a cell holds that doesn't read", () => {
    const p = project();
    p.set("sword", { price: { currency: "silver", amount: 3 } });
    const s = p.sheetId("Items");
    const f = p.formAt(s, rowAt(p, s, 2))!;
    expect(f.fields.find((x) => x.name === "price")!.issues.length).toBe(1);
    expect(f.fields.find((x) => x.name === "weight")!.issues).toEqual([]);
    const bad = p.formAt(s, rowAt(p, s, 4))!.fields.find((x) => x.name === "price")!;
    expect(bad.value).toBeUndefined();
    expect(bad.issues.length).toBeGreaterThan(0);
  });

  it("by ID, any case: the first active one", () => {
    const p = project();
    expect(p.form("sword")).toMatchObject({ id: "sword", rowPos: 1 });
    expect(p.form("SWORD")).toMatchObject({ id: "sword" }); // the first, in document order
    expect(p.form("old")).toMatchObject({ id: "old", active: false });
    expect(() => p.form("nothing")).toThrow(/No entity/);
    expect(p.form("axe")).toMatchObject({ id: "axe" });
  });
});

describe("the IDs a ref may be", () => {
  it("of the types it takes, reachable, best first, each ID once", () => {
    const p = project();
    const root = p.book.root;
    const dlc = p.book.packId("dlc");
    expect(p.idSuggestions({ targets: ["Coin"], from: root }, "")!.items.map((c) => `${c.id} @${c.where}`)).toEqual(["gold @Items"]);
    expect(p.idSuggestions({ targets: ["Coin"], from: dlc }, "")!.items.map((c) => `${c.id} @${c.where}`)).toEqual(["gold @Items", "gem @dlc / Notes"]);
    expect(p.idSuggestions({ targets: ["Coin"], from: root, reach: "descendants" }, "g")!.items.map((c) => c.id)).toEqual(["gold", "gem"]);
    expect(p.idSuggestions({ targets: ["Item"], from: root }, "s")!.items.map((c) => c.id)).toEqual(["sword", "Sword"]); // commented out "old" isn't offered
    expect(p.idSuggestions({ targets: "any", from: root }, "gold")).toEqual({ items: [], exact: true });
  });

  it("gives what reading every entity gives, after edits too", () => {
    // Several sheets and packs, word breaks of each kind, commented-out rows, IDs in two cases.
    const words = ["gold", "GoldBar", "heavy_bolt", "heavyBolt", "bolt", "Silver.coin", "sword", "Sword", "axe", "boltGold"];
    const rows = (k: number) => Array.from({ length: 120 }, (_, i) => [i % 7 === 3 ? "#Item" : i % 3 ? "Item" : "Coin", `${words[(i + k) % words.length]}${i % 4 ? `_${k}${i}` : ""}`]);
    const s = Sapwood.load(schema, {
      packs: [{ name: "dlc" }, { name: "deep", parent: "dlc" }],
      sheets: [
        { name: "A", rows: rows(1) },
        { name: "B", pack: "dlc", rows: rows(2) },
        { name: "C", rows: rows(3) },
        { name: "D", pack: "deep", rows: rows(4) },
      ],
    } as never);
    // The old way: every entity read, ranked, the first `n` IDs once each.
    const naive = (t: IdTarget, prefix: string, n: number) => {
      const wb = s.book;
      const order = wb.order();
      const reachable = (to: string) => to === t.from || wb.canReach(t.from, to) || (t.reach === "descendants" && wb.canReach(to, t.from));
      const accepts = (type: string) => t.targets === "any" || t.targets.includes(type);
      const q = prefix.toLowerCase();
      let exact = false;
      const found: { id: string; type: string; s: number; o: number; r: number; where: string }[] = [];
      const entities = ["Coin", "Item"].flatMap((type) => (s.entityList(type, { limit: 5000 }) as { items: { id: string | null; at: { sheet: string }; rowPos: number; where: string; active: boolean }[] }).items.map((e) => ({ ...e, type, pack: wb.sheet(e.at.sheet).pack })));
      for (const e of entities) {
        if (!e.active || e.id === null || !accepts(e.type) || !reachable(e.pack)) continue;
        if (e.id === prefix) {
          exact = true;
          continue;
        }
        const at = e.id.toLowerCase().indexOf(q);
        if (at < 0) continue;
        const word = at > 0 && (/[^A-Za-z0-9]/.test(e.id[at - 1]!) || (/[A-Z]/.test(e.id[at]!) && /[a-z0-9]/.test(e.id[at - 1]!)));
        found.push({ id: e.id, type: e.type, s: at === 0 ? 0 : word ? 1 : 2, o: order.get(e.at.sheet)!, r: e.rowPos, where: e.where });
      }
      found.sort((a, b) => a.s - b.s || a.o - b.o || a.r - b.r);
      const seen = new Set<string>();
      const items = found.filter((f) => !seen.has(f.id) && seen.add(f.id)).slice(0, n).map(({ id, type, where }) => ({ id, type, where }));
      return { items, exact };
    };
    const root = s.book.root;
    const dlc = s.book.packId("dlc");
    const check = () => {
      for (const t of [{ targets: "any" as const, from: root }, { targets: ["Coin"], from: dlc }, { targets: ["Item"], from: root, reach: "descendants" as const }])
        for (const prefix of ["", "g", "gold", "Gold", "bolt", "bar", "b", "_1", "coin", "zzz", "sword", "heavyBolt"])
          for (const n of [1, 3, 8, 40]) expect([t, prefix, n, s.idSuggestions(t, prefix, n)]).toEqual([t, prefix, n, naive(t, prefix, n)]);
    };
    check();
    // Edits: the held IDs are followed (some passed over and given again apart), not read again.
    s.set("heavy_bolt_11", { $id: "goldenBolt" });
    s.create("Coin", { $id: "aGold" }, { sheet: "C" } as never);
    s.delete("sword_15");
    s.set("heavyBolt_12", { $id: "bolt_again" });
    check();
  });
});
