// Open tasks shown over their branch's project (DESIGN §12.4): one project per branch, moved
// between its head and its tasks by their ops.
import { describe, expect, it } from "vitest";
import { docsEqual, Sapwood } from "@thek42/sapwood-core";
import type { Served } from "@thek42/sapwood-core/node";
import { Db } from "./db.ts";
import { PROJECT, SCHEMA } from "./fixtures.ts";
import { Repo } from "./repo.ts";

function setup(opts: { overlayOps?: number } = {}) {
  const repo = new Repo(new Db(":memory:"), opts);
  repo.init(Sapwood.load(SCHEMA, PROJECT).doc, "ada");
  return repo;
}

const damage = (s: Served, id = "w1") => s.get(id).damage;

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
  it("a task in conflict with the head is shown on the branch's project, back at its base", () => {
    const repo = setup();
    const a = repo.createTask("main", "ada");
    const b = repo.createTask("main", "bob");
    repo.write(a.id, "ada", (s) => s.set("w1", { damage: 11 }));
    repo.write(b.id, "bob", (s) => s.set("w1", { damage: 22 }));
    repo.write(b.id, "bob", (s) => s.create("Ammo", { $id: "a3", speed: 3 }));
    repo.land(a.id, "ada");
    const head = repo.head("main");
    for (let i = 0; i < 3; i++) {
      // b can't be brought up to the head (both set w1's damage): it stays on its base.
      const v = repo.view(b.id);
      expect(v).toBe(head);
      expect([damage(v), v.get("a3").speed]).toEqual([22, 3]);
      expect(repo.task(b.id).base).not.toBe(repo.branch("main").head);
      expect(damage(repo.head("main"))).toBe(11);
      expect(() => repo.head("main").get("a3")).toThrow();
    }
    // Written to there, and its state is the base's plus its ops.
    repo.write(b.id, "bob", (s) => s.set("a1", { speed: 9 }));
    const mine = repo.stateAt(repo.task(b.id).base);
    const ops = repo.taskOps(b.id);
    const own = Sapwood.fromDoc(mine);
    own.project.wb.idSalt = `${b.id}_`;
    own.project.apply(ops);
    expect(docsEqual(repo.view(b.id).doc, own.doc)).toBe(true);
    expect(damage(repo.head("main"))).toBe(11);
    expect(repo.head("main").get("a1").speed).not.toBe(9);
    // Settled, it lands on the head's project.
    const st = repo.status(b.id);
    const resolutions = Object.fromEntries(st.conflicts.map((c) => [c.id, "mine" as const]));
    repo.land(b.id, "bob", { resolutions });
    expect(repo.head("main")).toBe(head);
    expect([damage(head), head.get("a3").speed, head.get("a1").speed]).toEqual([22, 3, 9]);
  });

  it("a branch is shown on its parent's project, by its changes since it forked", () => {
    const repo = setup();
    const main = repo.head("main");
    repo.createBranch("eng", "main", "ada");
    expect(repo.head("eng")).toBe(main);
    const e = repo.createTask("eng", "ada");
    repo.write(e.id, "ada", (s) => s.create("Ammo", { $id: "t1", speed: 7 }));
    repo.land(e.id, "ada");
    const m = repo.createTask("main", "bob");
    repo.write(m.id, "bob", (s) => s.set("w1", { damage: 11 }));
    repo.land(m.id, "bob");
    for (let i = 0; i < 3; i++) {
      expect(repo.head("eng")).toBe(main);
      expect(repo.head("eng").get("t1").speed).toBe(7);
      expect(damage(repo.head("eng"))).toBe(10);
      expect(damage(repo.head("main"))).toBe(11);
      expect(() => repo.head("main").get("t1")).toThrow();
    }
    expect(docsEqual(repo.head("eng").doc, repo.stateAt(repo.branch("eng").head))).toBe(true);
    // A task on it, over it.
    const e2 = repo.createTask("eng", "ada");
    repo.write(e2.id, "ada", (s) => s.set("t1", { speed: 8 }));
    expect(repo.view(e2.id)).toBe(main);
    expect([repo.view(e2.id).get("t1").speed, repo.head("eng").get("t1").speed, damage(repo.head("main"))]).toEqual([8, 7, 11]);
    repo.land(e2.id, "ada");
    expect(repo.head("eng").get("t1").speed).toBe(8);
    expect(docsEqual(repo.head("eng").doc, repo.stateAt(repo.branch("eng").head))).toBe(true);
    // Synced, then merged.
    repo.sync("eng", "ada");
    expect([damage(repo.head("eng")), repo.head("eng").get("t1").speed]).toEqual([11, 8]);
    expect(docsEqual(repo.head("eng").doc, repo.stateAt(repo.branch("eng").head))).toBe(true);
    expect(() => repo.head("main").get("t1")).toThrow();
    repo.merge("eng", "ada");
    expect(repo.head("main")).toBe(main);
    expect(repo.head("main").get("t1").speed).toBe(8);
    expect(repo.head("eng")).toBe(main);
    expect(docsEqual(repo.head("eng").doc, repo.stateAt(repo.branch("eng").head))).toBe(true);
    expect(repo.at(repo.branch("eng").head)).toBe(main);
  });

  it("a branch changed past the limit gets a project of its own", () => {
    const repo = setup({ overlayOps: 1 });
    repo.createBranch("eng", "main", "ada");
    const e = repo.createTask("eng", "ada");
    repo.write(e.id, "ada", (s) => s.set("w1", { damage: 11 }));
    repo.land(e.id, "ada");
    expect(repo.head("eng")).toBe(repo.head("main")); // one op: still shown on main's
    const e2 = repo.createTask("eng", "ada");
    repo.write(e2.id, "ada", (s) => s.set("a1", { speed: 1 }));
    repo.land(e2.id, "ada");
    expect(repo.head("eng")).not.toBe(repo.head("main"));
    expect([damage(repo.head("eng")), repo.head("eng").get("a1").speed, damage(repo.head("main"))]).toEqual([11, 1, 10]);
  });
  it("projects of branches' and tasks' own are let go once idle, and built again from what's stored", async () => {
    const repo = setup({ overlayOps: 1 });
    const main = repo.head("main");
    repo.createBranch("eng", "main", "ada");
    for (const [i, change] of [(s: Served) => s.set("w1", { damage: 11 }), (s: Served) => s.set("a1", { speed: 1 })].entries()) {
      const e = repo.createTask("eng", "ada");
      repo.write(e.id, "ada", change);
      repo.land(e.id, "ada", { message: `eng ${i}` });
    }
    const eng = repo.head("eng");
    expect(eng).not.toBe(main);
    const t = repo.createTask("main", "bob");
    repo.write(t.id, "bob", (s) => s.set("w1", { damage: 22 }));
    repo.write(t.id, "bob", (s) => s.set("a1", { speed: 2 }));
    repo.head("main"); // leaving it: past the limit, it's read on a project of its own
    const own = repo.view(t.id);
    expect(own).not.toBe(main);
    await repo.background.idle(); // (one being validated is kept)
    // Read just now: kept.
    expect(repo.evictIdle()).toBe(0);
    // Kept a minute for each second it took to build, from 2 minutes to an hour: built in a
    // moment, both go after 2 minutes, unless one took long (say 30 s: kept 30 minutes).
    (repo as unknown as { heads: Map<string, { cost: number }> }).heads.get("eng")!.cost = 30_000;
    expect(repo.evictIdle(Date.now() + 3 * 60_000)).toBe(1);
    expect(repo.evictIdle(Date.now() + 29 * 60_000)).toBe(0);
    // Main's head, which the rest are shown on, is always kept.
    expect(repo.evictIdle(Date.now() + 31 * 60_000)).toBe(1);
    expect(repo.head("main")).toBe(main);
    // Read again: built again, as they were.
    expect(repo.head("eng")).not.toBe(eng);
    expect([damage(repo.head("eng")), repo.head("eng").get("a1").speed]).toEqual([11, 1]);
    expect(repo.view(t.id)).not.toBe(own);
    expect([damage(repo.view(t.id)), repo.view(t.id).get("a1").speed]).toEqual([22, 2]);
    repo.write(t.id, "bob", (s) => s.set("a1", { speed: 3 }));
    repo.land(t.id, "bob");
    expect([damage(repo.head("main")), repo.head("main").get("a1").speed]).toEqual([22, 3]);
  });
});
