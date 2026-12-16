// Validation by what changed (DESIGN §12.4 step 4): after each edit, validating a project that
// kept its checks says exactly what validating a project built from the same document does.
import { beforeAll, describe, expect, it } from "vitest";
import { cloneDoc } from "../ops/doc.ts";
import type { Op } from "../ops/ops.ts";
import type { PackId, SheetId } from "../formula/model.ts";
import { loadProject } from "./load.ts";
import { Project } from "./project.ts";
import { largeDoc } from "../testing/large.ts";
import { checksEpoch, longValidationDue, restoreChecks, savedChecks, validate, validationProgress, validationSlice, type ValidationProgress } from "./validate.ts";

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

    it("follows what its messages name: rows that clash, a type's own ID rule, and an arm's columns", () => {
      const p = loadProject(
        `settings: { idScope: type }
dimensions:
  platform: { values: [ios, android] }
  clientVersion: { values: ["1.0", "2.0"], ordered: true }
types:
  W: { fields: { damage: int } }
  A: { fields: { n: int } }
`,
        { sheets: [{ name: "W", rows: [["W", "w", 1], ["W", "w@ios", 2], ["W", "w@clientVersion>=2.0", 3]] }, { name: "A", rows: [["A", "w", 1]] }] },
      ).project;
      p.apply([
        { kind: "createExperiment", experiment: "x1", name: "test", arms: [{ id: "x1a", name: "more" }], state: "live", after: null } as never,
        { kind: "createSheet", sheet: "xs", name: "W", pack: "x1a", sheetKind: "arm", after: null } as never,
      ]);
      p.setRows("xs" as never, [["W", "w", "x"]], 1);
      const w = p.sheetId("W");
      const scope = (id: string, value?: string): Op => ({ kind: "setSchema", id: p.doc.schema.types.find((t) => t.name === id)!.id, key: "idScope", ...(value ? { value } : {}) }) as Op;
      steps(
        p,
        (p) => p.insert(w, "row", 1, 1),
        (p) => p.apply([scope("W", "universal")]),
        (p) => p.apply([{ kind: "setSchema", id: "$settings", key: "idScope", value: "universal" } as Op]),
        (p) => p.apply([scope("W")]),
        (p) => p.insert("xs" as SheetId, "col", 1, 1),
        (p) => p.apply([{ kind: "orderSheet", sheet: w, after: p.sheetId("A") }]),
      );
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

    it("follows sheets and packs made and removed, reading again only what they held", () => {
      const p = start();
      const done: Op[][] = [];
      const did = (inverse: Op[]) => void done.push(inverse);
      const undo = (p: Project) => void p.apply(done.pop()!);
      const pack = "pk-more" as PackId;
      const sheet = "sh-late" as SheetId;
      /** After the edit, before validating: no full validation due. */
      const quick = (edit: (p: Project) => void) => (p: Project) => (edit(p), expect(longValidationDue(p)).toBe(false));
      steps(
        p,
        quick((p) => did(p.apply([{ kind: "createPack", pack, name: "more", parent: p.wb.sheet(p.sheetId("Extra", "dlc")).pack }]))),
        quick((p) => did(p.apply([{ kind: "createSheet", sheet, name: "Late", pack, sheetKind: "data", after: null }]))),
        quick((p) => did(p.setRows(sheet, [["Ammo", "a1", "5"], ["Weapon", "w8", "1", "a9"]], 1).inverse)), // a duplicate a1; a9 within reach
        quick(undo),
        (p) => p.set(p.sheetId("Weapons"), "C1", '=ENTITY("a2").speed - 25'), // w1's damage looks a2 up: -5, under its min
        quick((p) => did(p.apply([{ kind: "removeSheet", sheet: p.sheetId("Ammo") }, { kind: "removeSheet", sheet: p.sheetId("Extra", "dlc") }]))), // w1..w3's ammo gone, and a2 with it: an error for w1's damage instead
        quick(undo), // back, with their rows, where they were
        quick(undo),
        quick(undo),
      );
    });

    it("follows how widely IDs are unique, and a type's traits", () => {
      const p = loadProject(
        `settings: { idScope: type }
traits:
  Hit: { fields: {} }
types:
  A: { traits: [Hit], fields: { n: int } }
  B: { traits: [Hit], fields: { to: "ref<Hit>" } }
  C: { fields: { n: int } }
`,
        { sheets: [{ name: "A", rows: [["A", "a1", 1], ["A", "a2", 1]] }, { name: "B", rows: [["B", "a1", "a2"]] }, { name: "C", rows: [["C", "a2", 1]] }] },
      ).project;
      const s = p.doc.schema;
      const set = (id: string, key: string, value: unknown) => (p: Project) => void p.apply([{ kind: "setSchema", id, key, value }]);
      steps(
        p,
        set(s.traits[0]!.id, "idScope", "trait"), // a1 twice among the Hits
        set(s.traits[0]!.id, "idScope", undefined),
        set(s.types[2]!.id, "idScope", "universal"), // C's a2 clashes with A's
        set(s.types[2]!.id, "idScope", undefined),
        set(s.types[0]!.id, "traits", []), // a2 is no Hit: B's ref to it has the wrong type
        set(s.types[0]!.id, "traits", ["Hit"]),
        set("$settings", "idScope", "universal"),
        set("$settings", "idScope", "type"),
      );
      expect(said(p)).toEqual([]);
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

describe("a full validation, a slice at a time", () => {
  const big = () => Project.fromDoc(largeDoc({ rows: 9000, formulas: 0.1 }));
  const items = (p: Project) => [...p.wb.sheets.values()].find((x) => x.name === "Items1")!.id;

  it("goes on through edits between slices, and ends where a fresh validation does", () => {
    const p = big();
    const sheet = items(p);
    const edits = [
      () => p.set(sheet, "B2", "dupe"),
      () => p.set(sheet, "B3", "dupe"), // a duplicate ID
      () => p.remove(sheet, "row", 5),
      () => p.set(sheet, "A4", "#Item"), // commented out
      () => p.insert(sheet, "row", 1),
      () => p.setRows(sheet, [["Item", "dupe", "new"]], 1),
    ];
    expect(longValidationDue(p)).toBe(true);
    const seen: ValidationProgress[] = [];
    for (let n = 0; ; n++) {
      const at = validationSlice(p, 0);
      if (!at) break;
      seen.push(at);
      edits[n]?.();
    }
    expect(seen.length).toBeGreaterThan(edits.length);
    for (let i = 1; i < seen.length; i++) expect(seen[i]!.done).toBeGreaterThan(seen[i - 1]!.done);
    for (const x of seen) expect(x.done).toBeLessThanOrEqual(x.total);
    expect(longValidationDue(p)).toBe(false);
    expect(said(p)).toEqual(said(Project.fromDoc(cloneDoc(p.doc))));
    expect(said(p).some((l) => l.includes("id.duplicate"))).toBe(true);
  });

  it("is finished by validating, and started over by a change that has everything read again", () => {
    const p = big();
    const sheet = items(p);
    validationSlice(p, 0);
    validationSlice(p, 0);
    const before = validationProgress(p)!.done;
    p.apply([{ kind: "renameSheet", sheet, name: "Renamed" }]);
    expect(validationSlice(p, 0)!.done).toBeLessThan(before); // started over
    p.set(sheet, "B2", "x");
    expect(said(p)).toEqual(said(Project.fromDoc(cloneDoc(p.doc))));
    expect(validationProgress(p)).toBe(null);
    expect(validationSlice(p, 0)).toBe(null); // nothing due
  });
});
