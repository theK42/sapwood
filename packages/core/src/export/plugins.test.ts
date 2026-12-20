// Export plugins (DESIGN §10.4): transforms named in the schema's `export` section, run over
// each exported file with its ancestors' files and where each entity's row is.

import { describe, expect, it } from "vitest";
import { Sapwood } from "../testing/sapwood.ts";
import { exportText, type ExportFile } from "./json.ts";
import { ExportNeedsPlugins, ExportPluginError, type ExportTransform, type JsonMap, type TransformInput, type TransformLoader } from "./plugins.ts";

const SCHEMA = `
dimensions:
  locale: { values: [en, fr], base: en }
types:
  Song:
    fields:
      title: { type: string, varies: [locale] }
      length: int
  Step:
    fields:
      song: ref<Song>
      at: int
export:
  steps:
    description: Each pack's steps as an array, in sheet order
    transform: ./arrays.ts
    options: { type: Step, key: steps }
  stamp:
    transform: "@game/stamp"
`;

const load = () =>
  Sapwood.load(SCHEMA, {
    packs: [{ name: "dlc" }],
    sheets: [
      { name: "Songs", rows: [["Song", "intro", "Intro", 30], ["Song", "outro", "Outro", 40]] },
      // Steps whose IDs don't sort as the rows do: the array keeps row order.
      { name: "Steps", rows: [["Step", "s_10", "intro", 1], ["Step", "s_2", "outro", 2]] },
      { name: "More steps", pack: "dlc", rows: [["Step", "d_b", "outro", 3], ["Step", "d_a", "intro", 4]] },
    ],
  });

/** Steps of a type, as an array in row order, replacing the type's map. */
const arrays: ExportTransform = {
  transform(input: TransformInput): JsonMap {
    const { type, key } = input.options as { type: string; key: string };
    const types = input.file.types as Record<string, Record<string, JsonMap>>;
    const byId = types[type];
    if (!byId) return input.file;
    const rows = input.rows[type]!;
    const ids = Object.keys(byId).sort((a, b) => rows[a]!.order - rows[b]!.order);
    delete types[type];
    input.file[key] = ids.map((id) => ({ id, sheet: rows[id]!.sheet, ...byId[id] }));
    return input.file;
  },
};

const seen: TransformInput[] = [];
const stamp: ExportTransform = {
  async transform(input) {
    seen.push(input);
    return { ...input.file, stamped: input.ancestors.map((a) => a.pack) };
  },
};

const loader = (mods: Record<string, ExportTransform> = { "./arrays.ts": arrays, "@game/stamp": stamp }): TransformLoader => async (def) => {
  const m = mods[def.transform];
  if (!m) throw new Error(`no module ${def.transform}`);
  return m;
};

const json = (files: ExportFile[], path: string) => JSON.parse(exportText(files.find((f) => f.path === path)!));

describe("export plugins", () => {
  it("are named in the schema, read back and written as they are", () => {
    const s = load();
    expect(s.validate().errors).toBe(0);
    const yaml = s.schemaYaml();
    expect(yaml).toContain("export:\n  steps:\n");
    expect(yaml).toMatch(/\n    transform: "\.\/arrays\.ts"\n    options:\n      type: Step\n      key: steps\n/);
    expect(Sapwood.load(yaml, { sheets: [] }).schemaYaml()).toBe(yaml);
  });

  it("reshape each file, in order, the manifest saying which ran", async () => {
    seen.length = 0;
    const files = await load().exportWith(loader());
    const root = json(files, "root.json");
    expect(root.types.Step).toBeUndefined();
    expect(root.steps).toEqual([
      { id: "s_10", sheet: "Steps", song: { type: "Song", id: "intro" }, at: 1 },
      { id: "s_2", sheet: "Steps", song: { type: "Song", id: "outro" }, at: 2 },
    ]);
    expect(json(files, "dlc.json").steps.map((x: { id: string }) => x.id)).toEqual(["d_b", "d_a"]);
    expect(root.stamped).toEqual([]);
    expect(json(files, "dlc.json").stamped).toEqual(["root"]);
    expect(json(files, "manifest.json").plugins).toEqual(["steps", "stamp"]);
    // The manifest's hash is of the file as the plugins left it.
    const m = json(files, "manifest.json");
    expect(m.packs[1].sha256).toBe(files.find((f) => f.path === "dlc.json")!.sha256);
    // Locale files too: each sees its locale.
    expect(seen.map((i) => `${i.pack}.${i.locale}`)).toEqual(["root.null", "root.en", "root.fr", "dlc.null", "dlc.en", "dlc.fr"]);
    expect(json(files, "root.fr.json").types.Song.intro).toEqual({ title: "Intro" });
  });

  it("see their ancestors' files as Sapwood wrote them, read-only, and rows across the chain", async () => {
    seen.length = 0;
    await load().exportWith(loader());
    const dlc = seen.find((i) => i.pack === "dlc" && i.locale === null)!;
    expect(dlc.parent).toBe("root");
    const up = dlc.ancestors[0]!.file as { types: Record<string, unknown> };
    // Untransformed: the root's steps are still a map there.
    expect(Object.keys(up.types.Step as object)).toEqual(["s_10", "s_2"]);
    expect(Object.isFrozen(up)).toBe(true);
    expect(dlc.rows.Step).toMatchObject({ s_10: { sheet: "Steps", row: 0 }, d_b: { sheet: "More steps", row: 0 }, d_a: { sheet: "More steps", row: 1 } });
    expect(dlc.rows.Song!.outro!.row).toBe(1);
    expect(dlc.schema.export.map((x) => x.name)).toEqual(["steps", "stamp"]);
    expect(dlc.options).toEqual({});
  });

  it("run on each variant's files, with that variant's ancestors (§15.7)", async () => {
    const s = Sapwood.load(SCHEMA.replace("  locale: { values: [en, fr], base: en }", "  locale: { values: [en, fr], base: en }\n  platform: { values: [ios, android] }"), {
      packs: [{ name: "dlc" }],
      sheets: [
        { name: "Songs", rows: [["Song", "intro", "Intro", 30], ["Song", "intro@ios", "", 31], ["Song", "outro", "Outro", 40]] },
        { name: "Steps", rows: [["Step", "s_10", "intro", 1]] },
        { name: "More songs", pack: "dlc", rows: [["Song", "bonus@ios", "Bonus", 50]] },
        { name: "More steps", pack: "dlc", rows: [["Step", "d_b", "outro", 3]] },
      ],
    });
    seen.length = 0;
    const files = await s.exportWith(loader());
    const manifest = json(files, "manifest.json");
    expect(manifest.plugins).toEqual(["steps", "stamp"]);
    const packs = (v: string) => json(files, `variants/${v}.json`).packs as { name: string; file: string; locales: { fr: { file: string } } }[];
    const [rootIos, dlcIos] = packs("ios");
    const [rootAndroid, dlcAndroid] = packs("android");
    expect(json(files, rootIos!.file).types.Song.intro).toEqual({ length: 31 });
    expect(json(files, rootAndroid!.file).types.Song.intro).toEqual({ length: 30 });
    // Transformed, and stamped with the variant's own ancestors.
    expect(json(files, dlcIos!.file)).toMatchObject({ steps: [{ id: "d_b", sheet: "More steps" }], stamped: ["root"] });
    expect(json(files, dlcIos!.file).types.Song).toEqual({ bonus: { length: 50 } });
    expect(json(files, dlcAndroid!.file).types.Song).toBeUndefined();
    // A song only on iOS has its text only in iOS's locale files.
    expect(json(files, dlcIos!.locales.fr.file).types.Song).toEqual({ bonus: { title: "Bonus" } });
    expect(json(files, dlcAndroid!.locales.fr.file).types).toEqual({});
    const dlcSeen = seen.filter((i) => i.pack === "dlc" && i.locale === null);
    expect(dlcSeen.map((i) => (i.ancestors[0]!.file.types as { Song: { intro: { length: number } } }).Song.intro.length).sort()).toEqual([30, 31]);
    // The root's French file is the same for both: written once.
    expect(rootIos!.locales.fr.file).toBe(rootAndroid!.locales.fr.file);
  });

  it("are needed: a plain export refuses, unless told to skip them", async () => {
    const s = load();
    expect(() => s.export()).toThrow(ExportNeedsPlugins);
    const plain = s.export({ skipPlugins: true });
    expect(json(plain, "root.json").types.Step).toBeDefined();
    expect(json(plain, "manifest.json").plugins).toBeUndefined();
    expect((await s.exportWith(loader(), { skipPlugins: true })).map((f) => f.sha256)).toEqual(plain.map((f) => f.sha256));
  });

  it("say which plugin failed, and how", async () => {
    const s = load();
    const fail = async (mods: Record<string, ExportTransform>) => {
      try {
        await s.exportWith(loader({ "./arrays.ts": arrays, "@game/stamp": stamp, ...mods }));
      } catch (e) {
        expect(e).toBeInstanceOf(ExportPluginError);
        return (e as Error).message;
      }
      throw new Error("expected a failure");
    };
    expect(await fail({ "@game/stamp": { transform: () => { throw new Error("boom"); } } })).toBe("Export plugin stamp: failed on root.json: boom");
    expect(await fail({ "@game/stamp": { transform: () => [] as unknown as JsonMap } })).toMatch(/^Export plugin stamp: returned a list for root.json/);
    expect(await fail({ "@game/stamp": { transform: (i) => ({ ...i.file, when: new Date(0) }) } })).toMatch(/returned what isn't JSON for root.json: when is a Date/);
    expect(await fail({ "@game/stamp": { transform: (i) => ({ ...i.file, n: NaN }) } })).toMatch(/n is NaN/);
    // Ancestors are read-only.
    expect(await fail({ "@game/stamp": { transform: (i) => { if (i.ancestors[0]) (i.ancestors[0].file as JsonMap).x = 1; return i.file; } } })).toMatch(/^Export plugin stamp: failed on dlc.json: Cannot add property x/);
    try {
      await s.exportWith(async (def) => (def.name === "stamp" ? Promise.reject(new Error("not installed")) : arrays));
      throw new Error("expected a failure");
    } catch (e) {
      expect((e as Error).message).toBe("Export plugin stamp: couldn't be loaded: not installed");
    }
  });

  it("are refused when the schema names no module or gives odd options", () => {
    // Said as the YAML is read: a document keeps only the schema it gave.
    const yaml = "types: { A: { fields: { x: int } } }\nexport:\n  a: { options: [1] }\n  b: { transform: x, colour: red }\n";
    let said = "";
    try {
      Sapwood.loadChecked(yaml, { sheets: [] });
    } catch (e) {
      said = (e as Error).message;
    }
    expect(said.split("\n").slice(1)).toEqual([
      expect.stringMatching(/^- export\.a\.transform: Name the transform's module/),
      expect.stringMatching(/^- export\.a\.options: Options are a map/),
      expect.stringMatching(/^- export\.b\.colour: Unknown property "colour"/),
    ]);
  });
});
