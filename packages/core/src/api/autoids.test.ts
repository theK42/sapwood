// `ids: auto` (DESIGN §5.2): array tables. Rows have no IDs to type, nothing refers to them, an
// array split over sheets is an error unless the type allows it, and they export as an array
// in sheet order.

import { describe, expect, it } from "vitest";
import { ApiError, Sapwood } from "../testing/sapwood.ts";
import { exportText, type ExportFile } from "../export/json.ts";
import type { TransformInput } from "../export/plugins.ts";

const schema = (split = "") => `
dimensions:
  locale: { values: [en, fr], base: en }
types:
  Song:
    fields:
      title: string
  Step:
    ids: auto${split ? `\n    split: ${split}` : ""}
    fields:
      label: { type: string, varies: [locale] }
      at: int
      song: ref<Song>
`;

const load = (split = "", steps2: unknown[][] = []) =>
  Sapwood.load(schema(split), {
    packs: [{ name: "dlc" }],
    sheets: [
      { name: "Songs", rows: [["Song", "intro", "Intro"]] },
      { name: "Steps", layouts: { Step: ["label", "at", "song", "label@fr"] }, rows: [["Step", "", "Go", 1, "intro", "Va"], ["Step", "", "Stop", 2, "intro"], ["#Step", "", "Off", 3]] },
      ...(steps2.length ? [{ name: "More steps", pack: "dlc", rows: steps2 }] : []),
    ],
  });

const issues = (s: Sapwood, code?: string) => s.validate().issues.filter((i) => code === undefined || i.code === code);
const json = (files: ExportFile[], path: string) => JSON.parse(exportText(files.find((f) => f.path === path)!));

describe("ids: auto", () => {
  it("making a sheet of one column, its type's, makes no column past it", () => {
    // Column A holds the type, and there's no ID column: reading what's in column B mustn't make one.
    const s = Sapwood.load("types:\n  Drop:\n    ids: auto\n    fields: { n: int }", { packs: [{ name: "dlc" }], sheets: [{ name: "Drops", rows: [["Drop", "", 1]] }] });
    s.create("Drop", {}, { pack: "dlc" });
    const sheet = () => [...s.doc.sheets.values()].find((x) => x.pack === "dlc")!;
    expect(sheet().cols.order).toHaveLength(1);
    // So the next column made there is the second ID, as a project read from the document makes it.
    s.set(s.query("Drop", { pack: "dlc" })[0]!.$id, { n: 4 });
    const fresh = Sapwood.fromDoc(s.state);
    fresh.set(fresh.query("Drop", { pack: "dlc" })[0]!.$id, { n: 5 });
    expect(sheet().cols.order).toEqual(fresh.doc.sheets.get(sheet().id)!.cols.order);
    expect(sheet().cols.order[1]).toBe(`${sheet().id}c2`);
  });

  it("is written and read back, and checked", () => {
    const yaml = load("sheets").schemaYaml();
    expect(yaml).toMatch(/\n  Step:\n    id: \w+\n    ids: auto\n    split: sheets\n/);
    expect(Sapwood.load(yaml, { sheets: [] }).schemaYaml()).toBe(yaml);
    const text = `types:
  A: { singleton: true, ids: auto, fields: { x: int } }
  B: { ids: auto, idPattern: identifier, fields: { x: int } }
  C: { ids: some, split: sheets, fields: { x: int } }
  D: { split: lots, fields: { a: ref<B>, b: "list<ref<B>>" } }`;
    // What doesn't read is refused as the text is read; what reads but doesn't fit, flagged on the project too.
    expect(() => Sapwood.loadChecked(text, { sheets: [] })).toThrow(/types\.C\.ids: "ids" is auto \(rows have no IDs to type\), or left out[\s\S]*types\.D\.split: "split" is sheets/);
    const bad = Sapwood.load(text, { sheets: [] });
    expect(issues(bad, "schema").map((i) => i.message)).toEqual([
      expect.stringMatching(/^types\.D\.fields\.a\.type: "B" has automatic IDs, and refs can't point at it/),
      expect.stringMatching(/^types\.D\.fields\.b\.type: "B" has automatic IDs/),
      "types.A.ids: A singleton has no ID",
      "types.B.idPattern: Its IDs are automatic: they have no pattern to match",
      "types.C.split: Only a type with ids: auto is an array that could be split",
    ]);
  });

  it("gives each row a hidden ID from its sheet and row, kept as rows come and go", () => {
    const s = load();
    expect(s.validate().errors).toBe(0);
    const steps = s.query("Step");
    expect(steps.map((e) => e.label)).toEqual(["Go", "Stop"]);
    expect(steps[0]!.$id).toMatch(/^~[^.]+\.[^.]+$/);
    expect(s.get(steps[1]!.$id)).toMatchObject({ label: "Stop", at: 2 });
    s.create("Step", { label: "First", at: 0 }, { sheet: "Steps" });
    expect(s.query("Step").map((e) => [e.$id, e.label]).slice(0, 2)).toEqual(steps.map((e) => [e.$id, e.label]));
  });

  it("is made without $id, and can't be given one, renamed or placed with $where", () => {
    const s = load();
    s.create("Step", { label: "New", at: 4 }, { sheet: "Steps" });
    const made = s.query("Step").at(-1)!;
    expect(made).toMatchObject({ label: "New", $sheet: "Steps" });
    expect(s.validate().errors).toBe(0);
    const fails = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        expect(e).toBeInstanceOf(ApiError);
        return (e as Error).message;
      }
      throw new Error("expected a refusal");
    };
    expect(fails(() => s.create("Step", { $id: "s1", at: 1 }))).toBe("Step IDs are automatic: create it without $id");
    expect(fails(() => s.set(made.$id, { $id: "named" }))).toBe("Step IDs are automatic: they can't be renamed");
    s.set(made.$id, { at: 5 });
    expect(s.get(made.$id).at).toBe(5);
  });

  it("refuses an ID typed in column B, and refs that reach one", () => {
    const s = Sapwood.load(schema() + "  Any:\n    fields:\n      to: ref<any>\n", {
      sheets: [{ name: "Steps", rows: [["Step", "step_1", "Go", 1]] }],
    });
    expect(issues(s, "id.auto").map((i) => i.message)).toEqual(["Step IDs are automatic: clear this cell (nothing can refer to a Step)"]);
    const id = s.query("Step")[0]!.$id;
    s.create("Any", { $id: "a", to: id });
    expect(issues(s, "ref.auto").map((i) => i.message)).toEqual([`to: "${id}" is a Step, whose IDs are automatic: nothing can refer to it`]);
  });

  it("is offered another pack than its own to move to", () => {
    const s = load();
    const id = s.query("Step")[0]!.$id;
    expect(s.reviewMove([id], null)).toMatchObject({ pack: "dlc", error: null });
  });

  it("is an error split over sheets, unless the type says it may be", () => {
    const more = [["Step", "", "More", 9]];
    expect(issues(load()).length).toBe(0);
    const split = issues(load("", more), "array.split");
    expect(split.map((i) => i.message)).toEqual(["Step's rows are on sheets Steps and More steps: keep them on one sheet, or say split: sheets (or packs) if they must be"]);
    expect(split[0]).toMatchObject({ sheet: "More steps", row: 1 });
    // Commented out rows elsewhere don't split it.
    expect(issues(load("", [["#Step", "", "Off", 9]]), "array.split")).toEqual([]);
    expect(issues(load("sheets", more), "array.split").map((i) => i.message)).toEqual(["Step's rows are in packs root and dlc: keep them in one pack, or say split: packs"]);
    expect(issues(load("packs", more), "array.split")).toEqual([]);
  });

  it("exports as an array in sheet order, its locale files lined up, its rows given to transforms", async () => {
    const s = load("packs", [["Step", "", "Later", 9]]);
    s.create("Step", { label: "Before", at: 0 }, { sheet: "Steps", after: s.query("Step")[0]!.$id });
    const files = s.export({ refs: "id" });
    expect(json(files, "root.json").types.Step).toEqual([
      { at: 1, song: "intro" },
      { at: 0 },
      { at: 2, song: "intro" },
    ]);
    expect(json(files, "dlc.json").types.Step).toEqual([{ at: 9 }]);
    expect(json(files, "root.fr.json").types.Step).toEqual([{ label: "Va" }, { label: "Before" }, { label: "Stop" }]);
    expect(json(files, "root.en.json").types.Step).toEqual([{ label: "Go" }, { label: "Before" }, { label: "Stop" }]);
    expect(json(files, "root.json").types.Song).toEqual({ intro: { title: "Intro" } });
    // Transforms see where each element's row is, and no hidden IDs.
    const seen: TransformInput[] = [];
    await Sapwood.load(schema("packs") + "export:\n  t: { transform: t }\n", { sheets: [{ name: "Steps", rows: [["Step", "", "A", 1], ["Step", "", "B", 2]] }] }).exportWith(async () => ({ transform: (i) => (seen.push(i), i.file) }));
    const root = seen.find((i) => i.pack === "root" && i.locale === null)!;
    expect(root.arrays.Step).toEqual([{ sheet: "Steps", row: 0, order: 0 }, { sheet: "Steps", row: 1, order: 1 }]);
    expect(root.rows.Step).toBeUndefined();
  });
});
