// Open tasks shown over their branch's project (DESIGN §12.4): one project per branch, moved
// between its head and its tasks by their ops.
import { describe, expect, it } from "vitest";
import { Sapwood } from "@thek42/sapwood-core";
import { Db } from "./db.ts";
import { PROJECT, SCHEMA } from "./fixtures.ts";
import { Repo } from "./repo.ts";

function setup(opts: { overlayOps?: number } = {}) {
  const repo = new Repo(new Db(":memory:"), opts);
  repo.init(Sapwood.load(SCHEMA, PROJECT).doc, "ada");
  return repo;
}

const damage = (s: Sapwood, id = "w1") => s.get(id).damage;

describe("tasks over their branch's project", () => {
  it("each task reads as its own, however often they're switched between", () => {
    const repo = setup();
    const a = repo.createTask("main", "ada");
    const b = repo.createTask("main", "bob");
    repo.write(a.id, "ada", (s) => s.set("w1", { damage: 11 }));
    repo.write(b.id, "bob", (s) => s.set("w1", { damage: 22 }));
    repo.write(b.id, "bob", (s) => s.create("Ammo", { $id: "a3", speed: 3 }));
    for (let i = 0; i < 3; i++) {
      expect(damage(repo.view(a.id))).toBe(11);
      expect(repo.view(a.id).get("w2").damage).toEqual({ $value: 22, $formula: "=C1*2" });
      expect(() => repo.view(a.id).get("a3")).toThrow();
      expect(damage(repo.view(b.id))).toBe(22);
      expect(repo.view(b.id).get("a3").speed).toBe(3);
      expect(damage(repo.head("main"))).toBe(10);
      expect(repo.view(a.id).validate().errors).toBe(0);
    }
    // They share the branch's project: neither has one of its own.
    expect(repo.view(a.id)).toBe(repo.head("main"));
  });

  it("a landed task reads as its branch's head, which holds its work, with no project built for it", () => {
    const repo = setup();
    const a = repo.createTask("main", "ada");
    const b = repo.createTask("main", "bob");
    repo.write(a.id, "ada", (s) => s.set("w1", { damage: 11 }));
    repo.write(b.id, "bob", (s) => s.create("Ammo", { $id: "a3", speed: 3 }));
    repo.land(a.id, "ada");
    expect(repo.view(a.id)).toBe(repo.head("main"));
    repo.land(b.id, "bob");
    // Another landed since: still the head, with both.
    expect(repo.view(a.id)).toBe(repo.head("main"));
    expect(damage(repo.view(a.id))).toBe(11);
    expect(repo.view(a.id).get("a3").speed).toBe(3);
  });

  it("a past commit's project is built once for reads after reads", () => {
    const repo = setup();
    const first = repo.branch("main").head;
    const a = repo.createTask("main", "ada");
    repo.write(a.id, "ada", (s) => s.set("w1", { damage: 11 }));
    repo.land(a.id, "ada");
    const past = repo.at(first);
    expect(damage(past)).toBe(10);
    expect(repo.at(first)).toBe(past);
    expect(repo.at(repo.branch("main").head)).toBe(repo.head("main"));
  });

  it("undo and redo in one task, between reads of another", () => {
    const repo = setup();
    const a = repo.createTask("main", "ada");
    const b = repo.createTask("main", "bob");
    repo.write(a.id, "ada", (s) => s.set("w1", { damage: 11 }));
    repo.write(a.id, "ada", (s) => s.set("w1", { damage: 12 }));
    repo.write(b.id, "bob", (s) => s.set("a1", { speed: 1 }));
    repo.undo(a.id, "ada");
    expect(repo.view(b.id).get("a1").speed).toBe(1);
    expect(damage(repo.view(b.id))).toBe(10);
    expect(damage(repo.view(a.id))).toBe(11);
    repo.undo(a.id, "ada");
    expect(damage(repo.view(a.id))).toBe(10);
    repo.redo(a.id, "ada");
    repo.redo(a.id, "ada");
    expect(repo.view(b.id).get("a1").speed).toBe(1);
    expect(damage(repo.view(a.id))).toBe(12);
    expect(repo.view(a.id).get("a1").speed).toBe(900);
  });

  it("rows a task adds have IDs of its own, so two tasks' rows never meet", () => {
    const repo = setup();
    const a = repo.createTask("main", "ada");
    const b = repo.createTask("main", "bob");
    repo.write(a.id, "ada", (s) => s.create("Ammo", { $id: "a3", speed: 3 }));
    repo.write(b.id, "bob", (s) => s.create("Ammo", { $id: "a4", speed: 4 }));
    repo.land(a.id, "ada");
    repo.land(b.id, "bob");
    const h = repo.head("main");
    expect([h.get("a3").speed, h.get("a4").speed]).toEqual([3, 4]);
    expect(h.validate().errors).toBe(0);
  });

  it("a land moves the branch's project on, rather than building another", () => {
    const repo = setup();
    const head = repo.head("main");
    const a = repo.createTask("main", "ada");
    const b = repo.createTask("main", "bob");
    repo.write(a.id, "ada", (s) => s.set("w1", { damage: 11 }));
    repo.write(b.id, "bob", (s) => s.set("a1", { speed: 1 }));
    repo.land(a.id, "ada");
    expect(repo.head("main")).toBe(head);
    expect(damage(head)).toBe(11);
    // b is brought up to the new head when read, and shown over it.
    const v = repo.view(b.id);
    expect(v).toBe(head);
    expect([damage(v), v.get("a1").speed]).toEqual([11, 1]);
    repo.land(b.id, "bob");
    expect(repo.head("main")).toBe(head);
    expect([damage(head), head.get("a1").speed]).toEqual([11, 1]);
    // A commit read back from storage is the same as the project.
    expect(repo.at(repo.branch("main").head).get("a1").speed).toBe(1);
  });

  it("a refused land leaves the head as it was", () => {
    const repo = setup();
    const a = repo.createTask("main", "ada");
    repo.write(a.id, "ada", (s) => s.set("w1", { shots: ["nope"] }));
    expect(() => repo.land(a.id, "ada")).toThrow(/validation error/);
    expect(repo.head("main").get("w1").shots).toEqual(["a1"]);
    expect(repo.view(a.id).validate().errors).toBeGreaterThan(0);
  });

  it("a task past the limit gets a project of its own", () => {
    const repo = setup({ overlayOps: 1 });
    const a = repo.createTask("main", "ada");
    const b = repo.createTask("main", "bob");
    repo.write(a.id, "ada", (s) => s.set("w1", { damage: 11 }));
    repo.write(a.id, "ada", (s) => s.set("a1", { speed: 1 }));
    repo.write(b.id, "bob", (s) => s.set("w1", { damage: 22 }));
    expect(repo.view(a.id)).not.toBe(repo.head("main"));
    expect([damage(repo.view(a.id)), damage(repo.view(b.id)), damage(repo.head("main"))]).toEqual([11, 22, 10]);
    repo.land(a.id, "ada");
    expect(damage(repo.head("main"))).toBe(11);
    expect(repo.head("main").get("a1").speed).toBe(1);
  });
});
