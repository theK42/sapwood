import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { Db } from "./db.ts";
import { readState, writeSnapshot } from "./snapshots.ts";
import { defaultCore, type State } from "./core.ts";
import { load, sameDoc } from "./fixtures.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function db(): Db {
  const dir = mkdtempSync(join(tmpdir(), "sapwood-snap-"));
  dirs.push(dir);
  return new Db(join(dir, "sapwood.sqlite"));
}

function twoSheets(): State {
  return defaultCore().fromRust(load("types:\n  Item:\n    fields: { name: string }\n", {
    sheets: [
      { name: "Items", rows: [["Item", "a", "Apple"], ["Item", "b", "=C1&\"!\""]] },
      { name: "More", rows: [["Item", "c", "Cherry"]] },
    ],
  }).state);
}

const hashes = (d: Db, commit: string) => d.all<{ hash: string }>("SELECT hash FROM snapshot_pieces WHERE commit_id = ? ORDER BY seq", commit).map((r) => r.hash);
const read = (d: Db, commit: string) => readState(d, commit, defaultCore())!;

/** Set a cell of a sheet, in place, as the server's head state is changed. */
function edit(doc: State, name: string, text: string): void {
  const s = [...doc.doc().sheets.values()].find((x) => x.name === name)!;
  doc.apply([{ kind: "setCell", sheet: s.id, row: s.rows.order[0]!, col: s.cols.order[2]!, content: { v: text } }]);
}

it("a sheet changed since the last snapshot is written again; one unchanged keeps its pieces", () => {
  const d = db();
  const doc = twoSheets();
  writeSnapshot(d, "c1", doc);
  const before = doc.fork();
  edit(doc, "Items", "Avocado"); // in place, after the snapshot
  writeSnapshot(d, "c2", doc);
  expect(sameDoc(read(d, "c1"), before)).toBe(true);
  expect(sameDoc(read(d, "c2"), doc)).toBe(true);
  const [a, b] = [hashes(d, "c1"), hashes(d, "c2")];
  expect(a.length).toBe(b.length);
  expect(a.filter((h, i) => h !== b[i]).length).toBe(1); // the piece of Items with the cell

  edit(doc, "More", "Coconut");
  edit(doc, "Items", "Apricot"); // a sheet changed in place before, and again after a snapshot
  writeSnapshot(d, "c3", doc);
  expect(sameDoc(read(d, "c3"), doc)).toBe(true);
  writeSnapshot(d, "c4", doc); // nothing changed
  expect(hashes(d, "c4")).toEqual(hashes(d, "c3"));
  d.close();
});

it("each database stores its own pieces, whatever another was given", () => {
  const doc = twoSheets();
  const [x, y] = [db(), db()];
  writeSnapshot(x, "c1", doc);
  writeSnapshot(y, "c1", doc);
  expect(sameDoc(read(y, "c1"), doc)).toBe(true);
  x.close();
  y.close();
});
