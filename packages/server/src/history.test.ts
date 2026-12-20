import { describe, expect, it } from "vitest";
import { liveIds } from "@thek42/sapwood-core";
import type { Served } from "@thek42/sapwood-core/node";
import { Db } from "./db.ts";
import { load, PROJECT, SCHEMA } from "./fixtures.ts";
import { indexAllCommits } from "./historyIndex.ts";
import { defaultCore } from "./core.ts";
import { Repo } from "./repo.ts";

/** A project with a few commits landed: w1's damage set twice, w1 renamed, a2 changed. */
function project() {
  const repo = new Repo(new Db(":memory:"), { snapshotEvery: 2 });
  repo.init(load(SCHEMA, PROJECT).state, "ada");
  const land = (message: string, fn: (s: Served) => { ops: unknown[] }) => {
    const t = repo.createTask("main", "ada");
    repo.write(t.id, "ada", fn as never);
    repo.land(t.id, "ada", { message });
  };
  land("Harder", (s) => s.set("w1", { damage: 12 }));
  land("Slower ammo", (s) => s.set("a2", { speed: 500 }));
  land("Harder still", (s) => s.set("w1", { damage: 15 }));
  land("Name it", (s) => s.set("w1", { $id: "blaster" }));
  return repo;
}

/** A sheet's ID at a branch's head, by its name, and a cell's row and column IDs by position (1-based, live ones). */
function cells(repo: Repo, branch: string, name: string) {
  const sh = [...repo.stateAt(repo.branch(branch).head).sheets.values()].find((x) => x.name === name)!;
  return { sheet: sh.id, at: (r: number, c: number): [string, string] => [liveIds(sh.rows)[r - 1]!, liveIds(sh.cols)[c - 1]!] };
}

describe("history of one entity or cell (§8.7)", () => {
  it("an entity: each commit that changed it, before and after, through a rename", () => {
    const h = project().entityHistory("main", "blaster").changes;
    expect(h.map((x) => x.commit.message)).toEqual(["Name it", "Harder still", "Harder", "Start the project"]);
    expect(h[0]).toMatchObject({ before: { $id: "w1", damage: 15 }, after: { $id: "blaster", damage: 15 } });
    expect(h[1]).toMatchObject({ before: { damage: 12 }, after: { damage: 15 } });
    expect(h[3]).toMatchObject({ before: null, after: { $id: "w1", damage: 10 } });
  });

  it("a cell: each commit that changed it, as typed and as shown", () => {
    const repo = project();
    const { sheet, at } = cells(repo, "main", "Weapons");
    const [row, col] = at(1, 3); // w1's damage, C1
    const h = repo.cellHistory("main", sheet, row, col).changes;
    expect(h.map((x) => [x.commit.message, x.before?.input ?? null, x.after?.input ?? null])).toEqual([
      ["Harder still", "12", "15"],
      ["Harder", "10", "12"],
      ["Start the project", null, "10"],
    ]);
    expect(h[0]!.after!.cell).toBe("Weapons!C1");
    // w2's damage is a formula: as typed, and as shown.
    const f = repo.cellHistory("main", sheet, at(2, 3)[0], col).changes;
    expect(f.at(-1)!.after).toMatchObject({ input: "=C1*2", shown: "20" });
  });
});

describe("history read on the branch's project, by the index (§8.7)", () => {
  /** Lands on a branch: edits, a new entity, a rename, a deletion. */
  function busy(repo: Repo, branch: string, tag: string, a2 = "a2") {
    const land = (fn: (s: Served) => unknown) => {
      const t = repo.createTask(branch, "ada");
      repo.write(t.id, "ada", fn as never);
      repo.land(t.id, "ada", { message: `${tag} ${repo.log(branch, 1000).length}` });
    };
    land((s) => s.set("w1", { damage: 20 }));
    land((s) => s.create("Ammo", { $id: `n${tag}`, speed: 1 }));
    land((s) => s.set(a2, { speed: 650 }));
    land((s) => s.set(`n${tag}`, { speed: 2 }));
    land((s) => s.set(a2, { $id: `a2${tag}` }));
    land((s) => s.set("w1", { damage: 25 }));
    land((s) => s.delete(`n${tag}`));
    land((s) => s.set(`a2${tag}`, { speed: 700 }));
  }
  const plain = (h: { changes: { commit: { id: string }; before: unknown; after: unknown }[] }) => h.changes.map((c) => [c.commit.id, c.before, c.after]);

  it("gives what reading every commit gives: entities and cells, through renames and deletions, on a branch too", () => {
    const repo = new Repo(new Db(":memory:"), { snapshotEvery: 3 });
    repo.init(load(SCHEMA, PROJECT).state, "ada");
    busy(repo, "main", "m");
    repo.createBranch("feat", "main", "ada");
    busy(repo, "feat", "f", "a2m");
    for (const branch of ["main", "feat"]) {
      const head = repo.branch(branch).head;
      for (const id of ["w1", "w2", "a1", `a2${branch === "main" ? "m" : "f"}`, "nm", "nf"]) {
        const fast = repo.entityHistory(branch, id);
        expect(fast.older).toBe(0);
        expect(plain(fast)).toEqual(plain(repo.entityHistory(branch, id, 50, head)));
      }
      const { sheet, at } = cells(repo, branch, "Weapons");
      for (const [r, c] of [[1, 3], [2, 3], [1, 4]] as const) {
        const [row, col] = at(r, c);
        expect(plain(repo.cellHistory(branch, sheet, row, col))).toEqual(plain(repo.cellHistory(branch, sheet, row, col, 50, head)));
      }
    }
    // The branch's project is back at its head afterwards.
    expect(repo.head("main").get("w1").damage).toBe(25);
  });

  it("past HISTORY_OPS back, says how many older commits may have changed it, and reads them on request", () => {
    const repo = new Repo(new Db(":memory:"), { historyOps: 3 });
    repo.init(load(SCHEMA, PROJECT).state, "ada");
    busy(repo, "main", "m");
    const near = repo.entityHistory("main", "w1");
    expect(near.changes.map((c) => c.commit.message)).toEqual(["m 6"]);
    expect(near.older).toBe(2); // "m 1" and the first commit
    const far = repo.entityHistory("main", "w1", 50, near.next!);
    expect(far.older).toBe(0);
    const all = new Repo(repo.db).entityHistory("main", "w1");
    expect([...plain(near), ...plain(far)]).toEqual(plain(all));
    // A limit, the slow way: where to go on from.
    const one = repo.entityHistory("main", "w1", 1, near.next!);
    expect(one).toMatchObject({ older: 1, changes: [{ commit: { message: "m 1" } }] });
    expect(plain(repo.entityHistory("main", "w1", 50, one.next!))).toEqual(plain(all).slice(-1));
  });

  it("indexes the commits from before the index as it indexes new ones", () => {
    const db = new Db(":memory:");
    const repo = new Repo(db, { snapshotEvery: 3 });
    repo.init(load(SCHEMA, PROJECT).state, "ada");
    busy(repo, "main", "m");
    repo.createBranch("feat", "main", "ada");
    busy(repo, "feat", "f", "a2m");
    const keys = () => db.all<{ key: string; commit_id: string }>("SELECT key, commit_id FROM commit_keys ORDER BY commit_id, key");
    const inverses = () => db.all("SELECT commit_id, ops FROM commit_inverses ORDER BY commit_id");
    const [k, inv] = [keys(), inverses()];
    expect(k.length).toBeGreaterThan(30);
    db.run("DELETE FROM commit_keys");
    db.run("DELETE FROM commit_inverses");
    indexAllCommits(db, defaultCore());
    expect(keys()).toEqual(k);
    expect(inverses()).toEqual(inv);
  });
});

describe("diffs (§8.7), worked out on the server", () => {
  it("a commit's against its parent, and a task's against its base", () => {
    const repo = project();
    const log = repo.log("main", 10);
    const named = repo.commitDiff(log[0]!.id);
    expect(named.sheets.map((x) => [x.name, x.entities.map((e) => [e.id, e.renamedFrom])])).toEqual([["Weapons", [["blaster", "w1"]]]]);
    // The first commit: everything, against nothing.
    const first = repo.commitDiff(log.at(-1)!.id);
    expect(first.sheets.map((x) => x.status)).toEqual(["added", "added"]);
    expect(repo.commitDiff(log.at(-1)!.id, 1).sheets[0]).toMatchObject({ entities: { length: 1 }, more: expect.any(Number) });

    const t = repo.createTask("main", "ada");
    repo.write(t.id, "ada", (s) => s.set("a2", { speed: 600 }));
    const d = repo.taskDiff(t.id);
    expect(d.sheets.map((x) => [x.name, x.entities.map((e) => [e.id, e.fields.map((f) => [f.before, f.after])])])).toEqual([["Ammo", [["a2", [["500", "600"]]]]]]);
    repo.land(t.id, "ada", { message: "Faster ammo" });
    expect(repo.taskDiff(t.id)).toEqual(d); // landed: its commit's
  });
});
