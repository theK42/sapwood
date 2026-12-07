import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { docsEqual, rebase, Sapwood, type Op, type Patch } from "@thek42/sapwood-core";
import { Db } from "./db.ts";
import { PROJECT, SCHEMA } from "./fixtures.ts";
import { Repo, RepoError } from "./repo.ts";

function setup(opts: { snapshotEvery?: number } = {}) {
  const db = new Db(":memory:");
  const repo = new Repo(db, opts);
  repo.init(Sapwood.load(SCHEMA, PROJECT).doc, "ada");
  return { db, repo };
}

const set = (id: string, fields: Patch extends infer P ? P extends { op: "set"; fields: infer F } ? F : never : never): Patch => ({ op: "set", id, fields });
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    if (e instanceof RepoError) return e.code;
    throw e;
  }
  return "ok";
};

describe("the repo", () => {
  it("takes a later document back by the commits' inverses, rather than reading a snapshot", () => {
    const db = new Db(":memory:");
    const repo = new Repo(db, { snapshotEvery: 1000 });
    repo.init(Sapwood.load(SCHEMA, PROJECT).doc, "ada");
    repo.head("main"); // its document kept, so the first commit's inverse is stored too
    const at: { id: string; doc: ReturnType<Repo["stateAt"]> }[] = [];
    for (let i = 0; i < 6; i++) {
      const t = repo.createTask("main", "ada", `Edit ${i}`);
      repo.write(t.id, "ada", (s) => s.set("w1", { damage: 30 + i }));
      repo.write(t.id, "ada", (s) => s.create("Ammo", { $id: `n${i}`, speed: i }));
      const { commit } = repo.land(t.id, "ada");
      at.push({ id: commit.id, doc: repo.stateAt(commit.id) });
    }
    const first = repo.log("main").at(-1)!.id;
    // Nothing kept but the head, and no snapshot to read: only the inverses can give these.
    const docs = (repo as unknown as { docs: Map<string, unknown> }).docs;
    for (const k of [...docs.keys()]) if (k !== at.at(-1)!.id) docs.delete(k);
    db.run("DELETE FROM snapshot_pieces");
    for (const { id, doc } of at.slice(0, -1).reverse()) expect(docsEqual(repo.stateAt(id), doc)).toBe(true);
    expect(docsEqual(repo.stateAt(first), Sapwood.load(SCHEMA, PROJECT).doc)).toBe(true);
  });

  it("keeps the documents open tasks are based on, however many lands go by", () => {
    const { repo } = setup();
    const behind = repo.createTask("main", "ben", "Behind");
    repo.write(behind.id, "ben", (s) => s.set("a1", { speed: 950 }));
    const base = repo.task(behind.id).base;
    const lands = (n: number, from: number) => {
      for (let i = 0; i < n; i++) {
        const t = repo.createTask("main", "ada", `Edit ${from + i}`);
        repo.write(t.id, "ada", (s) => s.set("w1", { damage: from + i }));
        repo.land(t.id, "ada");
      }
    };
    lands(40, 20);
    const docs = (repo as unknown as { docs: Map<string, unknown> }).docs;
    expect(docs.has(base)).toBe(true);
    expect(docs.size).toBeLessThanOrEqual(17);
    // Once the task moves on, its old base goes like any other.
    repo.rebaseTask(behind.id, "ben");
    lands(20, 80);
    expect(docs.has(base)).toBe(false);
  });

  it("keeps no more than docsKept, bases or not, and takes a base let go back when it's needed", () => {
    const db = new Db(":memory:");
    const repo = new Repo(db, { docsKept: 20 });
    repo.init(Sapwood.load(SCHEMA, PROJECT).doc, "ada");
    repo.head("main");
    const behind: { id: number; base: string }[] = [];
    for (let i = 0; i < 25; i++) {
      const b = repo.createTask("main", "ben", `Behind ${i}`);
      repo.write(b.id, "ben", (s) => s.set("a1", { speed: 900 + i }));
      behind.push({ id: b.id, base: repo.task(b.id).base });
      const t = repo.createTask("main", "ada", `Edit ${i}`);
      repo.write(t.id, "ada", (s) => s.set("w1", { damage: 40 + i }));
      repo.land(t.id, "ada");
    }
    const docs = (repo as unknown as { docs: Map<string, unknown> }).docs;
    expect(docs.size).toBeLessThanOrEqual(20);
    expect(docs.has(behind[0]!.base)).toBe(false); // the least recently used base
    expect(docs.has(behind[24]!.base)).toBe(true);
    db.run("DELETE FROM snapshot_pieces WHERE commit_id <> (SELECT id FROM commits WHERE parent IS NULL)");
    repo.rebaseTask(behind[0]!.id, "ben");
    const v = repo.view(behind[0]!.id);
    expect(v.get("a1").speed).toBe(900);
    expect(v.get("w1").damage).toBe(64);
  });

  it("keeps no more than wholeKept documents read from a snapshot", () => {
    const db = new Db(":memory:");
    const repo = new Repo(db, { snapshotEvery: 2, wholeKept: 1 });
    repo.init(Sapwood.load(SCHEMA, PROJECT).doc, "ada");
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const t = repo.createTask("main", "ada", `Edit ${i}`);
      repo.write(t.id, "ada", (s) => s.set("w1", { damage: 40 + i }));
      ids.push(repo.land(t.id, "ada").commit.id);
    }
    const r = repo as unknown as { docs: Map<string, unknown>; whole: Set<string> };
    r.docs.clear();
    r.whole.clear();
    db.run("DELETE FROM commit_inverses");
    repo.stateAt(ids[0]!);
    repo.stateAt(ids[1]!);
    expect([...r.whole]).toEqual([ids[1]]);
    expect(r.docs.has(ids[0]!)).toBe(false);
    // One worked out from a kept one isn't read from a snapshot: it doesn't count.
    expect(repo.stateAt(ids[2]!)).toBeDefined();
    expect([...r.whole]).toEqual([ids[1]]);
  });

  it("starts on main, and a landed task moves the head", () => {
    const { repo } = setup();
    expect(repo.branches().map((b) => b.name)).toEqual(["main"]);
    expect(repo.head("main").get("w1").damage).toBe(10);
    const t = repo.createTask("main", "ada", "Buff");
    repo.write(t.id, "ada", (s) => s.set("w1", { damage: 12 }));
    expect(repo.view(t.id).get("w2").damage).toEqual({ $value: 24, $formula: "=C1*2" });
    expect(repo.head("main").get("w1").damage).toBe(10);
    const { commit } = repo.land(t.id, "ada");
    expect(commit).toMatchObject({ branch: "main", task: t.id, author: "ada", message: "Buff" });
    expect(repo.head("main").get("w1").damage).toBe(12);
    expect(repo.log("main").map((c) => c.message)).toEqual(["Buff", "Start the project"]);
    expect(repo.task(t.id)).toMatchObject({ state: "landed", landedCommit: commit.id });
    expect(code(() => repo.write(t.id, "ada", (s) => s.set("w1", { damage: 1 })))).toBe("state");
  });

  it("each user has a current task per branch, made on first use", () => {
    const { repo } = setup();
    const a = repo.currentTask("main", "ada")!;
    expect(repo.currentTask("main", "ada")!.id).toBe(a.id);
    expect(repo.currentTask("main", "bob", false)).toBeNull();
    const b = repo.createTask("main", "ada", "Second");
    expect(repo.currentTask("main", "ada")!.id).toBe(b.id);
    repo.switchTask(a.id, "ada");
    expect(repo.currentTask("main", "ada")!.id).toBe(a.id);
    expect(code(() => repo.write(a.id, "bob", (s) => s.set("w1", { damage: 1 })))).toBe("forbidden");
    repo.write(a.id, "ada", (s) => s.set("w1", { damage: 1 }));
    repo.land(a.id, "bob"); // any Editor may land
    expect(repo.currentTask("main", "ada", false)).toBeNull();
  });

  it("undo and redo within a task, kept across a restart", () => {
    const { db, repo } = setup();
    const t = repo.createTask("main", "ada");
    repo.write(t.id, "ada", (s) => s.set("w1", { damage: 1 }));
    repo.write(t.id, "ada", (s) => s.set("w1", { damage: 2 }));
    expect(repo.undo(t.id, "ada")).toBe(true);
    expect(repo.view(t.id).get("w1").damage).toBe(1);
    const again = new Repo(db);
    expect(again.view(t.id).get("w1").damage).toBe(1);
    expect(again.task(t.id)).toMatchObject({ changes: 1, canUndo: true, canRedo: true });
    expect(again.redo(t.id, "ada")).toBe(true);
    expect(again.view(t.id).get("w1").damage).toBe(2);
    again.undo(t.id, "ada");
    again.write(t.id, "ada", (s) => s.set("w1", { damage: 3 })); // a new change drops the redo
    expect(again.task(t.id).canRedo).toBe(false);
    expect(again.undo(t.id, "ada") && again.undo(t.id, "ada")).toBe(true);
    expect(again.undo(t.id, "ada")).toBe(false);
    expect(again.view(t.id).get("w1").damage).toBe(10);
  });

  it("a task behind the head is rebased when that has no conflicts", () => {
    const { repo } = setup();
    const a = repo.createTask("main", "ada");
    const b = repo.createTask("main", "bob");
    repo.write(a.id, "ada", (s) => s.set("w1", { damage: 20 }));
    repo.write(b.id, "bob", (s) => s.set("a2", { speed: 1 }));
    repo.land(a.id, "ada");
    expect(repo.status(b.id)).toMatchObject({ behind: 0, conflicts: [] }); // reading it brought it up to the head
    expect(repo.view(b.id).get("w1").damage).toBe(20);
    expect(repo.task(b.id).base).toBe(repo.branch("main").head);
    repo.land(b.id, "bob");
    expect(repo.head("main").get("w1").damage).toBe(20);
    expect(repo.head("main").get("a2").speed).toBe(1);
  });

  it("a rebase keeps each change as its own undo step", () => {
    const { repo } = setup();
    const a = repo.createTask("main", "ada");
    const b = repo.createTask("main", "bob");
    repo.write(b.id, "bob", (s) => s.set("a1", { speed: 1 }));
    repo.write(b.id, "bob", (s) => s.create("Ammo", { $id: "a3", speed: 3 }));
    repo.write(b.id, "bob", (s) => s.set("a2", { speed: 2 }));
    repo.write(a.id, "ada", (s) => s.set("w1", { damage: 20 }));
    repo.land(a.id, "ada");
    const read = () => {
      const v = repo.view(b.id);
      return [v.get("w1").damage, ...v.query("Ammo").map((e) => `${e.$id}:${e.speed}`)];
    };
    expect(read()).toEqual([20, "a1:1", "a2:2", "a3:3"]);
    expect(repo.task(b.id)).toMatchObject({ base: repo.branch("main").head, changes: 3 });
    repo.undo(b.id, "bob");
    expect(read()).toEqual([20, "a1:1", "a2:600", "a3:3"]);
    repo.undo(b.id, "bob");
    expect(read()).toEqual([20, "a1:1", "a2:600"]);
    repo.undo(b.id, "bob");
    expect(read()).toEqual([20, "a1:900", "a2:600"]);
    expect(repo.undo(b.id, "bob")).toBe(false);
    repo.redo(b.id, "bob");
    expect(read()).toEqual([20, "a1:1", "a2:600"]);
  });

  it("resolving a conflict is a step of its own", () => {
    const { repo } = setup();
    const a = repo.createTask("main", "ada");
    const b = repo.createTask("main", "bob");
    repo.write(b.id, "bob", (s) => s.set("a1", { speed: 1 }));
    repo.write(b.id, "bob", (s) => s.set("w1", { damage: 30 }));
    repo.write(a.id, "ada", (s) => s.set("w1", { damage: 20 }));
    repo.land(a.id, "ada");
    const [c] = repo.status(b.id).conflicts;
    repo.rebaseTask(b.id, "bob", { [c!.id]: "mine" });
    const v = () => repo.view(b.id);
    expect(repo.task(b.id).changes).toBe(2); // a1's change, and the resolution (w1's change lost all it did to it)
    expect([v().get("w1").damage, v().get("a1").speed]).toEqual([30, 1]);
    repo.undo(b.id, "bob");
    expect([v().get("w1").damage, v().get("a1").speed]).toEqual([20, 1]);
    repo.undo(b.id, "bob");
    expect([v().get("w1").damage, v().get("a1").speed]).toEqual([20, 900]);
  });

  it("a task with something to redo is rebased on read, and keeps it", () => {
    const { repo } = setup();
    const a = repo.createTask("main", "ada");
    const b = repo.createTask("main", "bob");
    repo.write(b.id, "bob", (s) => s.set("a1", { speed: 1 }));
    repo.write(b.id, "bob", (s) => s.set("a2", { speed: 2 }));
    repo.undo(b.id, "bob");
    repo.write(a.id, "ada", (s) => s.set("w1", { damage: 20 }));
    repo.land(a.id, "ada");
    expect(repo.status(b.id)).toMatchObject({ behind: 0, conflicts: [] });
    expect(repo.view(b.id).get("w1").damage).toBe(20);
    expect(repo.task(b.id)).toMatchObject({ changes: 1, canRedo: true });
    repo.redo(b.id, "bob");
    expect(repo.view(b.id).get("a2").speed).toBe(2);
    expect(repo.task(b.id).changes).toBe(2);
  });

  it("waits to rebase on read when that would lose something to redo", () => {
    const { repo } = setup();
    const a = repo.createTask("main", "ada");
    const b = repo.createTask("main", "bob");
    repo.write(b.id, "bob", (s) => s.set("a1", { speed: 1 }));
    repo.write(b.id, "bob", (s) => s.set("a2", { speed: 2 }));
    repo.undo(b.id, "bob");
    // ada deletes the row bob's undone change wrote to.
    repo.write(a.id, "ada", (s) => s.apply([{ op: "delete", id: "a2" }]));
    repo.land(a.id, "ada");
    expect(repo.status(b.id)).toMatchObject({ behind: 1, conflicts: [] });
    expect(repo.task(b.id).canRedo).toBe(true);
    // Asked to, it rebases, and says what of the redo no longer applies.
    const r = repo.rebaseTask(b.id, "bob");
    expect(r.carried).toMatchObject({ task: { id: b.id, canRedo: false }, redo: 0 });
    expect(r.carried!.dropped.length).toBeGreaterThan(0);
  });

  it("carries what was undone into a new task when a task lands", () => {
    const { repo } = setup();
    const b = repo.createTask("main", "bob");
    repo.write(b.id, "bob", (s) => s.set("a1", { speed: 1 }));
    repo.write(b.id, "bob", (s) => s.set("a2", { speed: 2 }));
    repo.write(b.id, "bob", (s) => s.create("Ammo", { $id: "a9", speed: 9 }));
    repo.undo(b.id, "bob");
    repo.undo(b.id, "bob");
    const landed = repo.land(b.id, "bob", { message: "Slow a1" });
    expect(landed.carried).toMatchObject({ task: { owner: "bob", base: landed.commit.id, changes: 0, canRedo: true }, redo: 2, dropped: [] });
    const next = landed.carried!.task!;
    // It's bob's current task now, and redo goes on where it left off, exactly.
    expect(repo.currentTask("main", "bob", false)!.id).toBe(next.id);
    expect(repo.redo(next.id, "bob")).toBe(true);
    expect(repo.view(next.id).get("a2").speed).toBe(2);
    expect(repo.redo(next.id, "bob")).toBe(true);
    expect(repo.view(next.id).get("a9").speed).toBe(9);
    expect(repo.redo(next.id, "bob")).toBe(false);
    expect(repo.undo(next.id, "bob")).toBe(true);
    expect(() => repo.view(next.id).get("a9")).toThrow();
    repo.redo(next.id, "bob");
    // A land with nothing undone makes no new task.
    expect(repo.land(next.id, "bob").carried).toBeUndefined();
  });

  it("rebases what was undone over what landed since, when a land rebases", () => {
    const { repo } = setup();
    const a = repo.createTask("main", "ada");
    const b = repo.createTask("main", "bob");
    repo.write(b.id, "bob", (s) => s.set("a1", { speed: 1 }));
    repo.write(b.id, "bob", (s) => s.set("a2", { speed: 2 }));
    repo.write(b.id, "bob", (s) => s.set("w1", { damage: 30 }));
    repo.undo(b.id, "bob");
    repo.undo(b.id, "bob");
    // ada changes a2 too, and lands first: her change stands, that part of bob's redo goes.
    repo.write(a.id, "ada", (s) => s.set("a2", { speed: 5 }));
    repo.land(a.id, "ada");
    const landed = repo.land(b.id, "bob");
    expect(landed.carried).toMatchObject({ redo: 1 });
    expect(landed.carried!.dropped.map((d) => d.where?.cell)).toEqual([expect.any(String)]);
    const next = landed.carried!.task!.id;
    repo.redo(next, "bob");
    expect(repo.view(next).get("w1").damage).toBe(30);
    expect(repo.view(next).get("a2").speed).toBe(5);
  });

  it("conflicts block a land until resolved", () => {
    const { repo } = setup();
    const a = repo.createTask("main", "ada");
    const b = repo.createTask("main", "bob");
    repo.write(a.id, "ada", (s) => s.set("w1", { damage: 20 }));
    repo.write(b.id, "bob", (s) => s.set("w1", { damage: 30 }));
    repo.land(a.id, "ada");
    const st = repo.status(b.id);
    expect(st.behind).toBe(1);
    expect(st.conflicts).toHaveLength(1);
    expect(st.conflicts[0]!.conflict).toMatchObject({ kind: "cell", mine: { v: 30 }, theirs: { v: 20 } });
    expect(st.conflicts[0]!.where).toEqual({ sheet: "Weapons", cell: "C1" });
    expect(repo.view(b.id).get("w1").damage).toBe(30); // still on its own base
    expect(code(() => repo.land(b.id, "bob"))).toBe("conflict");
    repo.land(b.id, "bob", { resolutions: { [st.conflicts[0]!.id]: "mine" } });
    expect(repo.head("main").get("w1").damage).toBe(30);
  });

  it("refuses a land that leaves validation errors", () => {
    const { repo } = setup();
    const a = repo.createTask("main", "ada");
    const b = repo.createTask("main", "bob");
    repo.write(a.id, "ada", (s) => s.create("Ammo", { $id: "a3", speed: 1 }));
    repo.write(b.id, "bob", (s) => s.create("Ammo", { $id: "a3", speed: 2 }));
    repo.land(a.id, "ada");
    let err: RepoError | undefined;
    try {
      repo.land(b.id, "bob");
    } catch (e) {
      err = e as RepoError;
    }
    expect(err?.code).toBe("invalid");
    expect((err?.detail as { validation: { errors: number } }).validation.errors).toBeGreaterThan(0);
    expect(repo.task(b.id).state).toBe("open");
    expect(repo.log("main")).toHaveLength(2);
    repo.abandon(b.id, "bob");
    expect(repo.task(b.id).state).toBe("abandoned");
    repo.reopen(b.id, "bob");
    expect(repo.view(b.id).query("Ammo").map((e) => e.$id)).toEqual(["a1", "a2", "a3", "a3"]); // rebased: both rows
    repo.undo(b.id, "bob");
    repo.write(b.id, "bob", (s) => s.create("Ammo", { $id: "a4", speed: 2 }));
    repo.land(b.id, "bob");
    expect(repo.head("main").query("Ammo").map((e) => e.$id)).toEqual(["a1", "a2", "a3", "a4"]);
  });

  it("branches fork from a head and are discarded, not deleted", () => {
    const { repo } = setup();
    repo.createBranch("staging", "main", "ada");
    const t = repo.createTask("staging", "ada");
    repo.write(t.id, "ada", (s) => s.setSingleton("Config", { lives: 9 }));
    repo.land(t.id, "ada");
    expect(repo.head("staging").singleton("Config").lives).toBe(9);
    expect(repo.head("main").singleton("Config").lives).toBe(3);
    expect(repo.branch("staging")).toMatchObject({ parent: "main", forkCommit: repo.branch("main").head });
    expect(code(() => repo.createBranch("staging", "main", "ada"))).toBe("exists");
    expect(code(() => repo.createBranch("-x", "main", "ada"))).toBe("bad-request");
    repo.discardBranch("staging");
    expect(repo.branches().map((b) => b.name)).toEqual(["main"]);
    expect(code(() => repo.createTask("staging", "ada"))).toBe("state");
    expect(code(() => repo.discardBranch("main"))).toBe("bad-request");
    expect(repo.at(repo.branch("staging").head).singleton("Config").lives).toBe(9);
  });

  it("any commit can be read back, through snapshots and ops", () => {
    const { db, repo } = setup({ snapshotEvery: 3 });
    for (let i = 1; i <= 8; i++) {
      const t = repo.createTask("main", "ada");
      repo.write(t.id, "ada", (s) => s.set("w1", { damage: i }));
      repo.land(t.id, "ada");
    }
    expect(db.one<{ n: number }>("SELECT COUNT(DISTINCT commit_id) AS n FROM snapshot_pieces")!.n).toBe(3); // the start, 3 and 6
    const fresh = new Repo(db);
    const log = fresh.log("main");
    expect(log).toHaveLength(9);
    expect(fresh.at(log[0]!.id).get("w1").damage).toBe(8);
    expect(fresh.at(log[4]!.id).get("w1").damage).toBe(4);
    expect(docsEqual(fresh.head("main").doc, repo.head("main").doc)).toBe(true);
  });
});

describe("the repo, at random", () => {
  it("after a rebase, undoing back to any change gives what rebasing up to it gives", () => {
    const edit = fc.oneof(
      fc.record({ id: fc.constantFrom("w1", "a1", "a2"), n: fc.integer({ min: 0, max: 3 }) }).map(({ id, n }): Patch => ({ op: "set", id, fields: id === "w1" ? { damage: n } : { speed: n } })),
      fc.constantFrom<Patch>({ op: "create", type: "Ammo", fields: { $id: "a3", speed: 5 } }, { op: "delete", id: "a2" }, { op: "setSingleton", type: "Config", fields: { lives: 7 } }),
    );
    const runs = Number(process.env.SAPWOOD_RUNS ?? 100);
    let rebased = 0;
    let checked = 0;
    fc.assert(
      fc.property(fc.array(edit, { minLength: 1, maxLength: 4 }), fc.array(edit, { minLength: 1, maxLength: 6 }), (theirs, mine) => {
        const { repo } = setup();
        const base = repo.branch("main").head;
        const b = repo.createTask("main", "bob");
        const a = repo.createTask("main", "ada");
        const changes: Op[][] = [];
        for (const p of mine)
          try {
            changes.push(repo.write(b.id, "bob", (s) => s.apply([p])).ops);
          } catch {
            /* refused */
          }
        for (const p of theirs)
          try {
            repo.write(a.id, "ada", (s) => s.apply([p]));
          } catch {
            /* refused */
          }
        if (repo.task(a.id).changes === 0 || changes.length === 0) return;
        repo.land(a.id, "ada");
        const head = repo.branch("main").head;
        repo.view(b.id);
        if (repo.task(b.id).base !== head) return; // conflicts: not rebased
        const theirsOps = repo.commitOps(head);
        const n = repo.task(b.id).changes;
        for (let m = changes.length; m >= 0; m--) {
          const r = rebase(repo.stateAt(base), theirsOps, changes.slice(0, m).flat(), () => "theirs");
          if (n === changes.length && r.conflicts.length === 0) {
            expect(docsEqual(repo.view(b.id).doc, r.state)).toBe(true);
            checked++;
          }
          if (m > 0) repo.undo(b.id, "bob");
        }
        expect(docsEqual(repo.view(b.id).doc, repo.head("main").doc)).toBe(true);
        rebased++;
      }),
      { numRuns: runs },
    );
    expect(rebased).toBeGreaterThan(runs / 3); // most runs get as far as a rebase
    expect(checked).toBeGreaterThan(runs / 2); // and compare states at several undo points
  }, 600_000);

  it("lands random concurrent tasks, and a restarted server reads the same", () => {
    const patch = fc.oneof(
      fc.record({ op: fc.constant("set" as const), id: fc.constantFrom("w1", "w2", "a1"), n: fc.integer({ min: 0, max: 3 }) }),
      fc.record({ op: fc.constant("create" as const), id: fc.constantFrom("a3", "a4"), n: fc.integer({ min: 0, max: 3 }) }),
      fc.record({ op: fc.constant("lives" as const), id: fc.constant(""), n: fc.integer({ min: 0, max: 3 }) }),
      fc.record({ op: fc.constant("delete" as const), id: fc.constantFrom("a2", "a3"), n: fc.constant(0) }),
    );
    const step = fc.oneof(
      { weight: 5, arbitrary: fc.record({ kind: fc.constant("write" as const), who: fc.nat(2), p: patch }) },
      { weight: 2, arbitrary: fc.record({ kind: fc.constant("land" as const), who: fc.nat(2), mine: fc.boolean() }) },
      { weight: 1, arbitrary: fc.record({ kind: fc.constant("undo" as const), who: fc.nat(2) }) },
    );
    fc.assert(
      fc.property(fc.array(step, { minLength: 8, maxLength: 40 }), (steps) => {
        const { db, repo } = setup({ snapshotEvery: 2 });
        const users = ["ada", "bob", "cy"];
        for (const st of steps) {
          const who = users[st.who]!;
          const t = repo.currentTask("main", who)!;
          if (st.kind === "write") {
            const { p } = st;
            const fields: Record<string, number> = p.op === "set" ? (p.id.startsWith("w") ? { damage: p.n } : { speed: p.n }) : { speed: p.n };
            const patches: Patch[] =
              p.op === "set" ? [{ op: "set", id: p.id, fields, force: true }]
              : p.op === "create" ? [{ op: "create", type: "Ammo", fields: { ...fields, $id: p.id } }]
              : p.op === "lives" ? [{ op: "setSingleton", type: "Config", fields: { lives: p.n } }]
              : [{ op: "delete", id: p.id }];
            try {
              repo.write(t.id, who, (s) => s.apply(patches));
            } catch {
              // refused by the API (a taken ID, a missing entity): nothing changed
            }
          } else if (st.kind === "undo") repo.undo(t.id, who);
          else {
            if (repo.task(t.id).changes === 0) continue;
            const status = repo.status(t.id);
            const resolutions = Object.fromEntries(status.conflicts.map((c) => [c.id, st.mine ? "mine" : "theirs"] as const));
            const before = repo.branch("main").head;
            try {
              repo.land(t.id, who, { resolutions });
            } catch (e) {
              if (!(e instanceof RepoError) || !["invalid", "state"].includes(e.code)) throw e;
              expect(repo.branch("main").head).toBe(before);
              repo.abandon(t.id, who);
            }
          }
          const fresh = new Repo(db);
          expect(docsEqual(fresh.head("main").doc, repo.head("main").doc)).toBe(true);
          const v = repo.view(t.id);
          if (repo.task(t.id).state === "open") expect(docsEqual(fresh.view(t.id).doc, v.doc)).toBe(true);
        }
        expect(repo.head("main").validate().errors).toBe(0);
      }),
      { numRuns: Number(process.env.SAPWOOD_RUNS ?? 60) },
    );
  }, 600_000);
});
