import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { rank, score } from "../testing/rank.ts";
import { Sapwood } from "../testing/sapwood.ts";
import type { SearchJson } from "./search.ts";

const fixture = (f: string) => readFileSync(new URL(`../../fixtures/krbsg/${f}`, import.meta.url), "utf8");
const search = (p: Sapwood, q: string, limits?: { types: number; sheets: number; entities: number }) => p.search(q, limits) as SearchJson;
const searchCells = (p: Sapwood, q: string, limit?: number) => p.searchCells(q, limit);

const krbsg = () => Sapwood.load(fixture("schema.yaml"), fixture("project.yaml"));
const names = (hits: ReturnType<typeof search>["hits"]) => hits.map((h) => `${h.kind} ${h.kind === "entity" ? h.id : h.name}`);

describe("search", () => {
  it("ranks the whole name, its start, a word's start, then anywhere", () => {
    expect(rank("Sprite", "sprite")).toBe(0);
    expect(rank("spr_star1", "spr")).toBe(1);
    expect(rank("spr_star1", "star")).toBe(2);
    expect(rank("IonBolt", "bolt")).toBe(2);
    expect(rank("spr_star1", "1")).toBe(2);
    expect(rank("Projectile", "ject")).toBe(3);
    expect(rank("Projectile", "xyz")).toBeNull();
    // Every word must match; the worst one counts.
    expect(score("spr_star3", "star 3")).toBe(2);
    expect(score("spr_star3", "star 4")).toBeNull();
    expect(score("anything", "  ")).toBeNull();
  });

  it("finds types, sheets and entities, best first", () => {
    const p = krbsg();
    expect(names(search(p, "sprite").hits)).toEqual(["type Sprite", "sheet Sprites"]);
    const star = search(p, "star").hits;
    expect(names(star).slice(0, 3)).toEqual(["type StarfieldLayer", "sheet Starfield", "entity spr_star1"]);
    expect(star.filter((h) => h.kind === "entity").every((h) => h.kind === "entity" && /star/i.test(h.id))).toBe(true);
    const bolt = search(p, "bolt").hits.find((h) => h.kind === "entity" && h.id === "bolt");
    expect(bolt).toMatchObject({ kind: "entity", type: "CollisionShape", where: "CollisionShapes", active: true });
    expect(search(p, "").hits).toEqual([]);
    // An exact ID beats types and sheets that only start with it.
    expect(names(search(p, "Textured").hits)[0]).toBe("entity Textured");
    expect(names(search(p, "texture").hits).slice(0, 2)).toEqual(["type Texture", "sheet Textures"]);
  });

  it("cuts long lists, counting the rest; commented-out entities after live ones", () => {
    const p = krbsg();
    const r = search(p, "s", { types: 5, sheets: 5, entities: 3 });
    expect(r.hits.filter((h) => h.kind === "entity").length).toBe(3);
    expect(r.moreEntities).toBeGreaterThan(0);
    p.commentOut("tex_star1");
    const after = names(search(p, "tex_star").hits).filter((x) => x.startsWith("entity"));
    expect(after.at(-1)).toBe("entity tex_star1");
  });

  it("a short list is the long one's start, and counts the rest, whatever the limit", () => {
    const p = krbsg();
    for (const q of ["s", "star", "e", "bolt", "1", "tex s"]) {
      const all = search(p, q, { types: 0, sheets: 0, entities: 200 });
      const ids = all.hits.map((h) => (h.kind === "entity" ? h.id : ""));
      for (const k of [0, 1, 2, 5]) {
        const few = search(p, q, { types: 0, sheets: 0, entities: k });
        const exact = ids[0] !== undefined && ids[0].toLowerCase() === q && k === 0 ? 1 : 0;
        expect(few.hits.map((h) => (h.kind === "entity" ? h.id : ""))).toEqual(ids.slice(0, Math.max(k, exact)));
        expect(few.moreEntities).toBe(Math.max(0, ids.length + all.moreEntities - k));
      }
    }
  });

  it("finds every entity the scoring would, ranked as it ranks them", () => {
    const p = krbsg();
    const ids = p.schema.types.flatMap((t) => p.query(t.name, { inactive: true }).map((e) => e.$id)).filter((id): id is string => typeof id === "string");
    for (const q of ["s", "star", "e", "bolt", "1", "tex s", "Star", "x", "_", "spr_"]) {
      const r = search(p, q, { types: 0, sheets: 0, entities: 200 });
      const got = r.hits.map((h) => (h.kind === "entity" ? h.id : ""));
      const want = ids.filter((id) => score(id, q) !== null);
      expect(got.length + r.moreEntities).toBe(want.length);
      expect(new Set(got)).toEqual(new Set(want.slice(0, 200).length === want.length ? want : got));
      const s = got.map((id) => score(id, q)!);
      expect(s.slice(got[0]?.toLowerCase() === q.toLowerCase() ? 1 : 0)).toEqual([...s.slice(got[0]?.toLowerCase() === q.toLowerCase() ? 1 : 0)].sort((a, b) => a - b));
    }
  });

  it("inside cells: part of a string, a token's uses, formulas, and what each cell holds", () => {
    const p = krbsg();
    const lua = searchCells(p, ".lua");
    expect(lua.hits.map((h) => h.text).sort()).toEqual(["Flyoff.lua", "blaster.lua", "blaster_bolt.lua", "enemyShip.lua"]);
    expect(lua.hits[0]).toMatchObject({ kind: "cell", text: "enemyShip.lua", entity: { id: "basic_enemy", type: "Enemy", field: "script" } });
    // Sheets in the pack tree's order: the root's first.
    p.apply([{ op: "createPack", name: "level1" }, { op: "createSheet", name: "Extra", pack: "level1" }, { op: "create", type: "Enemy", sheet: "Extra", pack: "level1", fields: { $id: "e_late", sprite: "spr_ship", script: "late.lua", collider: "house" } }]);
    const tree = searchCells(p, ".lua").hits.map((h) => h.address);
    expect(tree.at(-1)).toBe("level1 / Extra!D1");
    // A token: the cells that are exactly it first (its uses, and its own ID), then those that contain it.
    const tex = searchCells(p, "Textured");
    expect(tex.hits[0]!.text).toBe("Textured");
    expect(tex.hits.every((h) => /textured/i.test(h.text))).toBe(true);
    expect(tex.hits.some((h) => h.entity?.field === "shader")).toBe(true);
    expect(tex.hits.some((h) => h.entity?.field === "$id" && h.entity.type === "Shader")).toBe(true);
    // Every word must be there; the limit cuts the list and counts the rest.
    expect(searchCells(p, "blaster lua").hits.map((h) => h.text)).toEqual(["blaster.lua", "blaster_bolt.lua"]);
    const few = searchCells(p, "spr_", 2);
    expect([few.hits.length, few.more > 0]).toEqual([2, true]);
  });

  it("finds a formula by its text, and its value by what it shows", () => {
    const p = Sapwood.load("types:\n  T: { fields: { n: float } }\n", { sheets: [{ name: "S", rows: [["T", "a", 4], ["T", "b", "=C1*2.5"]] }] });
    expect(searchCells(p, "C1*2").hits).toMatchObject([{ text: "10", formula: "=C1*2.5", entity: { id: "b", field: "n" } }]);
    expect(searchCells(p, "10").hits.map((h) => h.address)).toEqual(["S!C2"]);
  });

  it("follows entities as they change: the same names and counts as a project read afresh", () => {
    const s = krbsg();
    const p = s;
    const same = () => {
      const fresh = Sapwood.fromDoc(p.state);
      for (const q of ["tex", "star", "s", "new", "spr_", "x"]) expect(search(p, q, { types: 5, sheets: 5, entities: 500 })).toEqual(search(fresh, q, { types: 5, sheets: 5, entities: 500 }));
      expect(p.outline().types).toEqual(fresh.outline().types);
    };
    same(); // what's kept is made now, and followed from here
    s.create("Texture", { $id: "tex_new1", filename: "a.png" });
    same();
    s.create("Texture", { $id: "tex_new2", filename: "b.png" });
    s.commentOut("tex_star1");
    same();
    s.set("tex_new1", { $id: "tex_renamed" });
    s.delete("tex_new2");
    same();
    s.uncomment("tex_star1");
    s.undo();
    s.undo();
    same();
    // Many more.
    for (let i = 0; i < 40; i++) s.create("Texture", { $id: `tex_many${i}`, filename: "m.png" });
    same();
  });

  it("finds a formula by its text as it is now, after rows, sheets and formulas change", () => {
    const s = Sapwood.load("types:\n  T: { fields: { n: float } }\n", { sheets: [{ name: "S", rows: [["T", "a", 4], ["T", "b", "=C1*2.5"], ["T", "c", "=S!C2+1"]] }] });
    const p = s;
    const sheet = s.book.sheets[0]!.id;
    const formulas = (q: string) => searchCells(p, q).hits.map((h) => `${h.address} ${h.formula}`);
    expect(formulas("2.5")).toEqual(["S!C2 =C1*2.5"]);
    // A row added above: every address below moves down.
    p.advance([{ kind: "insert", sheet, axis: "row", after: null, ids: ["r_top"] }]);
    expect(formulas("2.5")).toEqual(["S!C3 =C2*2.5"]);
    expect(formulas("+1")).toEqual(["S!C4 =S!C3+1"]);
    expect(formulas("c1")).toEqual([]);
    // One added at the end moves nothing.
    p.advance([{ kind: "insert", sheet, axis: "row", after: s.book.rows(sheet).at(-1)!, ids: ["r_end"] }]);
    expect(formulas("2.5")).toEqual(["S!C3 =C2*2.5"]);
    // Deleted, it moves back up.
    p.advance([{ kind: "delete", sheet, axis: "row", ids: ["r_top"] }]);
    expect(formulas("2.5")).toEqual(["S!C2 =C1*2.5"]);
    // The sheet renamed: a formula that names it says the new name.
    s.renameSheet("S", "Stats");
    expect(formulas("+1")).toEqual(["Stats!C3 =Stats!C2+1"]);
    // The formula changed, then the change undone.
    s.set("b", { n: { $formula: "=C1*3.5" } }, { force: true });
    expect(formulas("2.5")).toEqual([]);
    expect(formulas("3.5")).toEqual(["Stats!C2 =C1*3.5"]);
    s.undo();
    expect(formulas("*2.5")).toEqual(["Stats!C2 =C1*2.5"]);
  });

});
