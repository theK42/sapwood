// Snapshots' saved formula values and checks (DESIGN §12.4 steps 3 and 4): a server building a
// branch's project starts from the values and checks saved with the nearest snapshot, and gets
// the same project, validating the same.
import { describe, expect, it, vi } from "vitest";
import { Sapwood, VALUES_VERSION } from "@thek42/sapwood-core";
import type { Served } from "@thek42/sapwood-core/node";
import { Db } from "./db.ts";
import { PROJECT, SCHEMA } from "./fixtures.ts";
import { Repo } from "./repo.ts";
import { hasChecks, hasValues, readValues, writeValues } from "./snapshots.ts";

const everything = (s: Sapwood) => Object.fromEntries([...s.project.wb.sheets.values()].map((x) => [x.name, s.project.engine.dump(x.id)]));

function landEdit(repo: Repo, damage: number) {
  const t = repo.createTask("main", "ada");
  repo.write(t.id, "ada", (s) => s.set("w1", { damage }));
  return repo.land(t.id, "ada").commit;
}

/** This core's own machinery: with $SAPWOOD_CORE=rust the Rust core holds the projects, and has none of it. */
const rustHolds = process.env.SAPWOOD_CORE === "rust";

describe.skipIf(rustHolds)("saved values", () => {
  it("are saved when a snapshot's project is first built, and used by the next server", () => {
    const db = new Db(":memory:");
    const first = new Repo(db).init(Sapwood.load(SCHEMA, PROJECT).doc, "ada");
    expect(hasValues(db, first.id)).toBe(false);
    const built = new Repo(db).head("main") as Sapwood;
    expect(hasValues(db, first.id)).toBe(true);
    expect(built.project.engine.lastEvaluations).toBeGreaterThan(0);
    const again = new Repo(db).head("main") as Sapwood;
    expect(again.project.engine.lastEvaluations).toBe(0);
    expect(everything(again)).toEqual(everything(built));
    expect(again.get("w2").damage).toEqual({ $value: 20, $formula: "=C1*2" });
  });

  it("with the commits since the snapshot applied over them", () => {
    const db = new Db(":memory:");
    const repo = new Repo(db, { snapshotEvery: 3 });
    repo.init(Sapwood.load(SCHEMA, PROJECT).doc, "ada");
    for (const d of [11, 12, 13, 14]) landEdit(repo, d); // a snapshot at the third, with its values
    const at3 = db.one<{ id: string }>("SELECT id FROM commits WHERE depth = 3")!.id;
    expect(hasValues(db, at3)).toBe(true);
    const fresh = new Repo(db, { snapshotEvery: 3 }).head("main") as Sapwood;
    expect(fresh.get("w2").damage).toEqual({ $value: 28, $formula: "=C1*2" });
    expect(everything(fresh)).toEqual(everything(Sapwood.fromDoc(repo.head("main").doc)));
  });

  it("of another engine version are worked out again", () => {
    const db = new Db(":memory:");
    const first = new Repo(db).init(Sapwood.load(SCHEMA, PROJECT).doc, "ada");
    new Repo(db).head("main");
    const header = db.one<{ hash: string }>("SELECT hash FROM snapshot_values WHERE commit_id = ? AND seq = 0", first.id)!.hash;
    db.run("UPDATE doc_pieces SET data = ? WHERE hash = ?", JSON.stringify({ version: -1 }), header);
    expect(readValues(db, first.id)).toBeUndefined();
    const again = new Repo(db).head("main") as Sapwood;
    expect(again.project.engine.lastEvaluations).toBeGreaterThan(0);
    expect(again.get("w2").damage).toEqual({ $value: 20, $formula: "=C1*2" });
  });

  it("aren't taken as stored when the transaction they were written in is rolled back", () => {
    const db = new Db(":memory:");
    const repo = new Repo(db);
    const first = repo.init(Sapwood.load(SCHEMA, PROJECT).doc, "ada");
    const p = Sapwood.load(SCHEMA, PROJECT).project;
    expect(() =>
      db.tx(() => {
        writeValues(db, first.id, p);
        throw new Error("no");
      }),
    ).toThrow("no");
    expect(hasValues(db, first.id)).toBe(false);
    writeValues(db, first.id, p); // the same project, unchanged: its lines must be stored again
    const sheets = [...p.wb.sheets.keys()];
    const back = readValues(db, first.id)!;
    expect(sheets.map((id) => back.values(id)?.length ?? 0)).toEqual(sheets.map((id) => p.engine.savedValues(id).length));
  });
});

const said = (s: Served) => s.validate().issues.map((i) => JSON.stringify(i));

describe.skipIf(rustHolds)("saved checks", () => {
  it("are used by the next server, which reads no rows to validate", () => {
    const db = new Db(":memory:");
    const repo = new Repo(db, { snapshotEvery: 3 });
    repo.init(Sapwood.load(SCHEMA, PROJECT).doc, "ada");
    for (const d of [11, 12, 13, 14]) landEdit(repo, d);
    const proto = Object.getPrototypeOf((repo.head("main") as Sapwood).project) as { rowView: (...a: unknown[]) => unknown };
    const reads = vi.spyOn(proto, "rowView");
    try {
      const fresh = new Repo(db, { snapshotEvery: 3 }).head("main") as Sapwood;
      const read = reads.mock.calls.length;
      const issues = said(fresh);
      // Only the rows the commit since the snapshot changed: w1's damage, and w2's, worked out from it.
      expect(reads.mock.calls.length - read).toBe(2);
      expect(issues).toEqual(said(Sapwood.fromDoc(repo.head("main").doc)));
    } finally {
      reads.mockRestore();
    }
  });

  it("are saved once a head built without them is validated in the background", async () => {
    const db = new Db(":memory:");
    const first = new Repo(db).init(Sapwood.load(SCHEMA, PROJECT).doc, "ada");
    const repo = new Repo(db);
    repo.head("main");
    expect(hasValues(db, first.id)).toBe(true);
    expect(hasChecks(db, first.id)).toBe(false); // the values at once; the checks once validated
    await repo.background.idle();
    expect(hasChecks(db, first.id)).toBe(true);
  });

  it("of another version are made again, the values still used", async () => {
    const db = new Db(":memory:");
    const first = new Repo(db).init(Sapwood.load(SCHEMA, PROJECT).doc, "ada");
    const one = new Repo(db);
    one.head("main");
    await one.background.idle();
    // A header saying checks of another version (pieces are by hash: a new piece).
    db.run("INSERT INTO doc_pieces (hash, data) VALUES ('old-checks', ?)", JSON.stringify({ version: VALUES_VERSION, checks: -1 }));
    db.run("UPDATE snapshot_values SET hash = 'old-checks' WHERE commit_id = ? AND seq = 0", first.id);
    expect(readValues(db, first.id)!.checks).toBeUndefined();
    const two = new Repo(db);
    const again = two.head("main") as Sapwood;
    expect(again.project.engine.lastEvaluations).toBe(0);
    await two.background.idle();
    expect(readValues(db, first.id)!.checks).toBeDefined(); // saved again
    expect(said(again)).toEqual(said(Sapwood.load(SCHEMA, PROJECT)));
  });
});
