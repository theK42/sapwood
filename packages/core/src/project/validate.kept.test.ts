// Validation by what changed (DESIGN §12.4 step 4): after each edit, validating a project that
// kept its checks says exactly what validating a project built from the same document does.
import { beforeAll, describe, expect, it } from "vitest";
import { cloneDoc } from "../ops/doc.ts";
import type { Op } from "../ops/ops.ts";
import { loadProject } from "./load.ts";
import { Project } from "./project.ts";
import { checksEpoch, restoreChecks, savedChecks, validate } from "./validate.ts";

const SCHEMA = `types:
  Config: { singleton: true, fields: { lives: { type: int, required: true, min: 1 }, start: "ref<Weapon>" } }
  Weapon: { fields: { damage: { type: float, min: 0 }, ammo: "ref<Ammo>", alt: "list<ref<Weapon>>" } }
  Ammo: { fields: { speed: float } }
`;

const start = () =>
  loadProject(SCHEMA, {
    packs: [{ name: "dlc" }],
    sheets: [
      { name: "Settings", rows: [["Config"], [".lives", 3], [".start", "w1"]] },
      { name: "Weapons", rows: [["Weapon", "w1", 1, "a1", "w2"], ["Weapon", "w2", 2, "a1"], ["Weapon", "w3", 3, "a2", "w1"]] },
      { name: "Ammo", rows: [["Ammo", "a1", 10], ["Ammo", "a2", 20]] },
      { name: "Extra", pack: "dlc", rows: [["Ammo", "a9", 1]] },
    ],
  }).project;

const said = (p: Project) => validate(p).issues.map((i) => `${i.level} ${i.code} ${i.message} ${JSON.stringify(i.at ?? null)}`);

/** A project of the same document, its checks restored from what `p` saved. */
function restored(p: Project): Project {
  validate(p);
  const again = Project.fromDoc(cloneDoc(p.doc));
  restoreChecks(again, (sheet) => savedChecks(p, sheet));
  return again;
}

/** Each case is run as kept from the start, and as restored from saved checks then kept. */
let restoring = false;

/** Validate after each step, and check it against a project built afresh. */
function steps(p: Project, ...edits: ((p: Project) => void)[]) {
  if (restoring) p = restored(p);
  else said(p);
  edits.forEach((edit, n) => {
    edit(p);
    expect({ step: n, issues: said(p) }).toEqual({ step: n, issues: said(Project.fromDoc(cloneDoc(p.doc))) });
  });
}

for (const from of ["kept between edits", "restored from saved checks, then kept"])
  describe(`validation, ${from}`, () => {
    beforeAll(() => {
      restoring = from.startsWith("restored");
    });

    it("follows IDs and the references to them", () => {
      const p = start();
      const w = p.sheetId("Weapons");
      const a = p.sheetId("Ammo");
      steps(
        p,
        (p) => p.set(a, "B1", "a1x"), // w1's and w2's ammo now missing
        (p) => p.set(a, "B2", "a1"), // a2 takes a1's old ID: they're back, w3's goes missing
        (p) => p.set(a, "B1", "A1"), // the same ID but for case: a duplicate
        (p) => p.set(a, "A2", "#Ammo"), // a1 (row 2) commented out: references to it say so
        (p) => p.set(a, "A2", "Ammo"),
        (p) => p.set(w, "B3", "w1"), // w3 becomes w1: a duplicate; references to w1 go to the first
        (p) => p.set(w, "A1", "Ammo"), // w1 (row 1) is an Ammo now: references to it have the wrong type
        (p) => p.set(w, "D2", "a9"), // out of reach, in dlc
        (p) => p.set(w, "C2", "-1"),
      );
    });

    it("follows rows deleted, moved and brought back", () => {
      const p = start();
      const w = p.sheetId("Weapons");
      const a = p.sheetId("Ammo");
      const done: Op[][] = [];
      const did = (e: { inverse: Op[] }) => done.push(e.inverse);
      const undo = (p: Project) => p.apply(done.pop()!);
      steps(
        p,
        (p) => did(p.remove(a, "row", 1)), // a1 gone
        (p) => did(p.insert(w, "row", 1)),
        (p) => did(p.setRows(w, [["Weapon", "w2", "5"]], 1)), // a second w2, above the first
        (p) => did(p.move(w, "row", 1, 1, 5)), // and below it
        undo,
        undo,
        undo,
        undo,
      );
    });

    it("follows singletons, sheets and packs", () => {
      const p = start();
      const s = p.sheetId("Settings");
      steps(
        p,
        (p) => p.set(s, "B2", "0"),
        (p) => p.set(s, "A3", "Config.start"),
        (p) => p.set(s, "A1", "# no header"), // .lives and .start lose their block
        (p) => p.apply([{ kind: "renameSheet", sheet: p.sheetId("Ammo"), name: "Bullets" }]),
        (p) => p.setRows(p.sheetId("Weapons"), [["Weapon", "w9", "1", "a9"]], 4), // a9 is out of reach
        (p) => p.apply([{ kind: "setSheetPack", sheet: p.sheetId("Extra", "dlc"), pack: p.wb.root }]), // and now in it
      );
    });
  });

describe("saved checks", () => {
  it("restore without reading rows", () => {
    const p = start();
    p.set(p.sheetId("Ammo"), "A1", "#Ammo"); // a1 commented out: references to it say so
    validate(p);
    const again = Project.fromDoc(cloneDoc(p.doc));
    let reads = 0;
    const rowView = again.rowView.bind(again);
    again.rowView = (sheet, row) => (reads++, rowView(sheet, row));
    restoreChecks(again, (sheet) => savedChecks(p, sheet));
    expect(said(again)).toEqual(said(p));
    expect(reads).toBe(0);
  });

  it("read a sheet that has none saved", () => {
    const p = start();
    const w = p.sheetId("Weapons");
    p.set(w, "C2", "-1");
    validate(p);
    const again = Project.fromDoc(cloneDoc(p.doc));
    restoreChecks(again, (sheet) => (sheet === w ? undefined : savedChecks(p, sheet)));
    expect(said(again)).toEqual(said(p));
  });

  it("have an epoch that stays while nothing changes, and changes on the sheets an edit reaches", () => {
    const p = start();
    const [w, a] = [p.sheetId("Weapons"), p.sheetId("Ammo")];
    const [ew, ea] = [checksEpoch(p, w), checksEpoch(p, a)];
    validate(p);
    expect([checksEpoch(p, w), checksEpoch(p, a)]).toEqual([ew, ea]);
    p.set(a, "C1", "11");
    expect(checksEpoch(p, a)).not.toBe(ea);
    expect(checksEpoch(p, w)).toBe(ew);
  });
});
