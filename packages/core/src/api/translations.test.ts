// Translations through the API (DESIGN §15.4, §15.5): columns per locale, read and written as
// `field@locale`, checked, and marked stale when the base text changes.

import { describe, expect, it } from "vitest";
import { docFromJson, docToJson, docsEqual } from "../ops/doc.ts";
import { ApiError, Sapwood, type ApiErrorCode } from "./sapwood.ts";
import { basisOf } from "../project/translations.ts";

const SCHEMA = `
dimensions:
  locale: { values: [en, fr, de, pt, pt-BR], base: en, fallback: { pt-BR: pt } }
types:
  Weapon:
    fields:
      displayName: { type: string, varies: [locale], required: true, maxLength: 12 }
      damage: int
  Ammo:
    fields:
      label: { type: string, varies: [locale] }
      speed: int
      weight: int
`;

const load = () =>
  Sapwood.load(SCHEMA, {
    sheets: [
      {
        name: "Weapons",
        layouts: { Weapon: ["displayName", "damage", "displayName@fr"] },
        rows: [
          ["Weapon", "sword", "Sword", 10, "Épée"],
          ["Weapon", "bow", "Bow", 4, ""],
        ],
      },
      {
        name: "Mixed",
        rows: [
          ["Ammo", "arrow", "Arrow", 3, 1],
          ["Weapon", "axe", "Axe", 12],
        ],
      },
    ],
  });

function fails(code: ApiErrorCode, fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).code).toBe(code);
    return (e as ApiError).message;
  }
  throw new Error(`expected ${code}`);
}

const issues = (s: Sapwood, code?: string) => s.validate().issues.filter((i) => code === undefined || i.code === code);

describe("translation columns", () => {
  it("read as field@locale, apart from the field's own value", () => {
    const s = load();
    expect(s.get("sword")).toMatchObject({ displayName: "Sword", "displayName@fr": "Épée", damage: 10 });
    expect(s.get("bow")).not.toHaveProperty("displayName@fr");
    expect(s.validate().errors).toBe(0);
  });

  it("are refused for the base locale, an unknown one, or a field that isn't text", () => {
    expect(() => Sapwood.load(SCHEMA, { sheets: [{ name: "W", layouts: { Weapon: ["displayName", "displayName@en"] }, rows: [] }] })).toThrow(/base locale/);
    const s = load();
    expect(fails("bad-value", () => s.set("sword", { "displayName@es": "Espada" }))).toMatch(/"es" isn't one of the schema's locales/);
    expect(fails("bad-value", () => s.set("sword", { "damage@fr": "10" }))).toMatch(/Only text and lists of text are translated/);
    expect(fails("unknown-field", () => s.set("sword", { "nom@fr": "x" }))).toMatch(/no field nom/);
    expect(fails("bad-value", () => s.set("sword", { "displayName@fr": 3 }))).toMatch(/is text/);
  });

  it("are added by a set, after the sheet's last column, shifting no other type's fields", () => {
    const s = load();
    s.set("axe", { "displayName@de": "Axt" });
    s.set("arrow", { "label@fr": "Flèche" });
    expect(s.get("axe")).toMatchObject({ displayName: "Axe", damage: 12, "displayName@de": "Axt" });
    expect(s.get("arrow")).toMatchObject({ label: "Arrow", speed: 3, weight: 1, "label@fr": "Flèche" });
    // A new Ammo field goes after every column of the type, translations too.
    s.applySchema(s.schemaYaml().replace(/( +)weight: .*\n/, (line, pad: string) => `${line}${pad}rarity: int\n`));
    s.set("arrow", { rarity: 2 });
    expect(s.get("arrow")).toMatchObject({ label: "Arrow", weight: 1, rarity: 2, "label@fr": "Flèche" });
    expect(s.get("axe")).toMatchObject({ displayName: "Axe", damage: 12, "displayName@de": "Axt" });
  });

  it("are written by create too, and cleared with null", () => {
    const s = load();
    s.create("Weapon", { $id: "spear", displayName: "Spear", "displayName@fr": "Lance" }, { sheet: "Weapons" });
    expect(s.get("spear")).toMatchObject({ "displayName@fr": "Lance" });
    expect(s.get("spear").$stale).toBeUndefined();
    s.set("spear", { "displayName@fr": null });
    expect(s.get("spear")).not.toHaveProperty("displayName@fr");
  });

  it("are checked as the field's text is, bar presence", () => {
    const s = load();
    s.set("sword", { "displayName@fr": "Épée très longue" });
    const [i] = issues(s, "field.constraint");
    expect(i).toMatchObject({ level: "error", message: "displayName@fr: must be at most 12 characters" });
    expect(i).toMatchObject({ sheet: "Weapons", cell: "E1" });
  });

  it("go out of use when their locale leaves the schema, and come back with it", () => {
    const s = load();
    const yaml = s.schemaYaml();
    s.applySchema(yaml.replace("values: [en, fr, de, pt, pt-BR]", "values: [en, de, pt, pt-BR]"));
    expect(s.get("sword")).not.toHaveProperty("displayName@fr");
    s.applySchema(yaml);
    expect(s.get("sword")).toMatchObject({ "displayName@fr": "Épée" });
  });
});

describe("stale translations", () => {
  const written = () => {
    const s = load();
    s.set("sword", { "displayName@fr": "Épée" }); // written through the API: it has a basis
    return s;
  };

  it("are marked when the base text changes, and not before", () => {
    const s = written();
    expect(s.get("sword").$stale).toBeUndefined();
    expect(issues(s, "translation.stale")).toEqual([]);
    s.set("sword", { displayName: "Long sword" });
    expect(s.get("sword").$stale).toEqual(["displayName@fr"]);
    const [w] = issues(s, "translation.stale");
    expect(w).toMatchObject({ level: "warning", sheet: "Weapons", cell: "E1" });
    expect(w!.message).toMatch(/displayName@fr was translated from other text/);
  });

  it("are cleared by confirming, by editing, or by the base changing back", () => {
    const s = written();
    s.set("sword", { displayName: "Long sword" });
    s.set("sword", { $confirmed: ["displayName@fr"] });
    expect(s.get("sword").$stale).toBeUndefined();
    s.set("sword", { displayName: "Sword" });
    expect(s.get("sword").$stale).toEqual(["displayName@fr"]);
    s.set("sword", { "displayName@fr": "Épée longue" });
    expect(s.get("sword").$stale).toBeUndefined();
    s.set("sword", { displayName: "Blade" });
    s.set("sword", { displayName: "Sword" });
    expect(s.get("sword").$stale).toBeUndefined();
  });

  it("take the new base when it's written in the same set", () => {
    const s = written();
    s.set("sword", { displayName: "Long sword", "displayName@fr": "Épée longue" });
    expect(s.get("sword").$stale).toBeUndefined();
    s.set("sword", { displayName: "Blade", $confirmed: ["displayName@fr"] });
    expect(s.get("sword").$stale).toBeUndefined();
  });

  it("come back with undo", () => {
    const s = written();
    s.set("sword", { displayName: "Long sword" });
    s.set("sword", { $confirmed: ["displayName@fr"] });
    s.undo();
    expect(s.get("sword").$stale).toEqual(["displayName@fr"]);
  });

  it("can't confirm what isn't there", () => {
    const s = written();
    expect(fails("bad-value", () => s.set("bow", { $confirmed: ["displayName@fr"] }))).toMatch(/no displayName@fr to confirm/);
    expect(fails("bad-value", () => s.set("bow", { $confirmed: "displayName@fr" }))).toMatch(/list of translations/);
  });

  it("aren't marked without a basis (text pasted in from elsewhere)", () => {
    const s = load();
    s.set("sword", { displayName: "Long sword" });
    expect(s.get("sword").$stale).toBeUndefined();
  });

  it("keep their basis through the document's stored form", () => {
    const s = written();
    s.set("sword", { displayName: "Long sword" });
    const doc = docFromJson(JSON.parse(JSON.stringify(docToJson(s.doc))));
    expect(docsEqual(doc, s.doc)).toBe(true);
    expect(Sapwood.fromDoc(doc).get("sword").$stale).toEqual(["displayName@fr"]);
  });
});

describe("export per locale", () => {
  it("leaves localized fields out of the pack's file, and writes a file per locale, resolved through the fallbacks", () => {
    const s = load();
    s.set("sword", { "displayName@pt": "Espada" });
    s.set("axe", { "displayName@pt-BR": "Machado" });
    const files = new Map(s.export({ refs: "id" }).map((f) => [f.path, JSON.parse(f.parts.join(""))]));
    expect([...files.keys()]).toEqual(["manifest.json", "root.json", "root.en.json", "root.fr.json", "root.de.json", "root.pt.json", "root.pt-BR.json"]);
    expect(files.get("root.json").types.Weapon.sword).toEqual({ damage: 10 });
    expect(files.get("root.en.json")).toEqual({
      pack: "root",
      locale: "en",
      types: { Ammo: { arrow: { label: "Arrow" } }, Weapon: { axe: { displayName: "Axe" }, bow: { displayName: "Bow" }, sword: { displayName: "Sword" } } },
    });
    const name = (l: string, id: string) => files.get(`root.${l}.json`).types.Weapon[id].displayName;
    expect([name("fr", "sword"), name("fr", "bow"), name("de", "sword")]).toEqual(["Épée", "Bow", "Sword"]);
    expect([name("pt-BR", "sword"), name("pt-BR", "axe"), name("pt", "axe")]).toEqual(["Espada", "Machado", "Axe"]);
    const m = files.get("manifest.json");
    expect(m.locales).toEqual({ base: "en", values: ["en", "fr", "de", "pt", "pt-BR"] });
    expect(m.packs[0].locales.fr).toEqual({ file: "root.fr.json", sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });

  it("is as before for a schema with no locales", () => {
    const s = Sapwood.load("types: { A: { fields: { x: string } } }", { sheets: [{ name: "A", rows: [["A", "a", "hi"]] }] });
    expect(s.export().map((f) => f.path)).toEqual(["manifest.json", "root.json"]);
  });
});

describe("translations typed in the grid", () => {
  it("take the row's base text as their basis, and keep it through clearing formats", () => {
    const s = load();
    // Weapons: A type, B id, C displayName, D damage, E displayName@fr; bow is the second row.
    s.editSheet("Weapons", { kind: "cells", cells: [{ row: 1, col: 4, input: "Arc" }] });
    expect(s.get("bow")).toMatchObject({ "displayName@fr": "Arc" });
    s.editSheet("Weapons", { kind: "format", range: { row: 1, col: 4, rows: 1, cols: 1 }, change: { bold: true, $basis: "x" } });
    s.editSheet("Weapons", { kind: "format", range: { row: 1, col: 4, rows: 1, cols: 1 }, change: null });
    expect(s.get("bow").$stale).toBeUndefined();
    s.editSheet("Weapons", { kind: "cells", cells: [{ row: 1, col: 2, input: "Longbow" }] });
    expect(s.get("bow").$stale).toEqual(["displayName@fr"]);
    // Written with its base in one paste: made from the new text.
    s.editSheet("Weapons", { kind: "cells", cells: [{ row: 1, col: 2, input: "Bow" }, { row: 1, col: 4, input: "Arc" }] });
    expect(s.get("bow").$stale).toBeUndefined();
  });
});

describe("reading as a locale sees it", () => {
  it("resolves each localized field through the fallbacks, without the translations", () => {
    const s = load();
    s.set("sword", { "displayName@pt": "Espada", displayName: "Long sword" });
    expect(s.get("sword", { locale: "fr" })).toEqual({ $type: "Weapon", $id: "sword", $pack: "root", $sheet: "Weapons", $active: true, displayName: "Épée", damage: 10, $locale: "fr" });
    expect(s.get("sword", { locale: "pt-BR" }).displayName).toBe("Espada");
    expect(s.get("sword", { locale: "en" }).displayName).toBe("Long sword");
    expect(s.query("Weapon", { locale: "fr" }).map((e) => e.displayName)).toEqual(["Épée", "Bow", "Axe"]);
    expect(fails("bad-value", () => s.get("sword", { locale: "es" }))).toMatch(/isn't one of the schema's locales/);
  });
});

describe("stale marks' hash", () => {
  it("is fixed: other implementations must compute the same", () => {
    expect([basisOf(""), basisOf("Sword"), basisOf("Épée 🗡")]).toEqual(["488bdcb81aee8d83", "adb98379131d71b8", "19d67c12a983825f"]);
  });
});

describe("forms", () => {
  it("show each localized field's translations, one per other locale, stale ones marked", () => {
    const s = load();
    s.set("sword", { "displayName@fr": "Épée" });
    s.set("sword", { displayName: "Long sword" });
    s.validate(); // forms read their rows from validation
    const f = (s.form("sword") as { fields: { name: string; translations?: unknown[] }[] }).fields;
    expect(f.find((x) => x.name === "damage")).not.toHaveProperty("translations");
    const tr = f.find((x) => x.name === "displayName")!.translations as { locale: string; text: string | null; stale: boolean; cell: { colPos: number } | null; issues: { code: string }[] }[];
    expect(tr.map((t) => [t.locale, t.text, t.stale])).toEqual([
      ["fr", "Épée", true],
      ["de", null, false],
      ["pt", null, false],
      ["pt-BR", null, false],
    ]);
    expect(tr[0]!.cell?.colPos).toBe(4);
    expect(tr[0]!.issues.map((i) => i.code)).toEqual(["translation.stale"]);
  });
});

describe("files for translators", () => {
  const ready = () => {
    const s = load();
    s.set("sword", { "displayName@fr": "Épée" });
    s.set("arrow", { "label@fr": "Flèche" });
    s.set("arrow", { label: "Arrow, long" }); // its French is now stale
    return s;
  };

  it("list each localized field with source text, its translation and state", () => {
    const lines = ready().translationLines("fr");
    expect(lines.map((l) => [l.type, l.id, l.field, l.source, l.target, l.state])).toEqual([
      ["Ammo", "arrow", "label", "Arrow, long", "Flèche", "stale"],
      ["Weapon", "axe", "displayName", "Axe", "", "new"],
      ["Weapon", "bow", "displayName", "Bow", "", "new"],
      ["Weapon", "sword", "displayName", "Sword", "Épée", "done"],
    ]);
    expect(ready().translationLines("fr", { todo: true }).map((l) => l.id)).toEqual(["arrow", "axe", "bow"]);
    expect(fails("bad-value", () => ready().translationLines("en"))).toMatch(/base locale/);
  });

  for (const format of ["csv", "xliff"] as const)
    it(`come back in from ${format}: what still matches its source is written, the rest listed`, () => {
      const s = ready();
      let text = s.translations("fr", { format });
      if (format === "csv") {
        expect(text.split("\r\n")[0]).toBe("type,id,field,source,translation,state,source_hash,note");
        expect(text).toContain('"Arrow, long"');
        text = text.replace(/(Weapon,bow,displayName,Bow,)/, "$1Arc").replace(/(Weapon,axe,displayName,Axe,)/, '$1"Hache ""lourde"""');
      } else {
        expect(text).toContain('<xliff xmlns="urn:oasis:names:tc:xliff:document:2.0" version="2.0" srcLang="en" trgLang="fr">');
        text = text
          .replace(/(<source>Bow<\/source>)/, "$1\n        <target>Arc</target>")
          .replace(/(<source>Axe<\/source>)/, '$1<target>Hache &quot;lourde&quot; <ph id="1"/></target>');
      }
      // The source of the bow's name changes after the file went out: its translation isn't applied.
      s.set("bow", { displayName: "Short bow" });
      const r = s.importTranslations("fr", text).report;
      expect(r).toMatchObject({ applied: 1, unchanged: 2, empty: 0, sourceChangedCount: 1, skippedCount: 0 });
      expect(r.sourceChanged[0]).toMatchObject({ id: "bow", field: "displayName" });
      expect(s.get("axe")["displayName@fr"]).toBe(format === "csv" ? 'Hache "lourde"' : 'Hache "lourde" ');
      expect(s.get("bow")).not.toHaveProperty("displayName@fr");
      // The stale arrow, sent back as it was and not marked done: still stale.
      expect(s.get("arrow").$stale).toEqual(["label@fr"]);
      s.undo();
      expect(s.get("axe")).not.toHaveProperty("displayName@fr");
      // Marked done: confirmed against the source as it is now.
      const done = format === "csv" ? text.replace(/Flèche,stale/, "Flèche,done") : text.replace(/<segment state="initial">(\s*<source>Arrow, long)/, '<segment state="reviewed">$1');
      expect(s.importTranslations("fr", done).report.applied).toBe(2);
      expect(s.get("arrow").$stale).toBeUndefined();
    });

  it("are previewed without writing: the same report as the import's", () => {
    const s = ready();
    const text = s.translations("fr").replace(/(Weapon,bow,displayName,Bow,)/, "$1Arc");
    const before = docToJson(s.project.doc);
    const preview = s.previewTranslations("fr", text);
    expect(docsEqual(docFromJson(before), s.project.doc)).toBe(true);
    expect(preview).toEqual(s.importTranslations("fr", text).report);
    expect(preview.applied).toBe(1);
  });

  it("are previewed into a locale that has no column yet", () => {
    const s = ready();
    const text = s.translations("de").replace(/(Weapon,bow,displayName,Bow,)/, "$1Bogen");
    const before = docToJson(s.project.doc);
    expect(s.previewTranslations("de", text).applied).toBe(1);
    expect(docsEqual(docFromJson(before), s.project.doc)).toBe(true);
  });

  it("skip lines naming no entity or a field that isn't localized", () => {
    const s = ready();
    const csv = "id,field,source_hash,translation\r\nnope,displayName,x,Rien\r\nsword,damage,x,10\r\n";
    const r = s.importTranslations("fr", csv).report;
    expect(r.skipped.map((x) => x.why)).toEqual(["no entity nope", "Weapon.damage isn't localized"]);
    expect(fails("bad-value", () => s.importTranslations("fr", "id,field\r\n"))).toMatch(/no "source_hash" column/);
  });

  it("cover text with a translation column, declared localized or not", () => {
    const s = load();
    s.set("arrow", { "label@fr": "Flèche" });
    expect(s.translationLines("fr").some((l) => l.field === "speed")).toBe(false);
    const plain = SCHEMA.replace("      damage: int\n", "      damage: int\n      note: string\n");
    s.applySchema(plain);
    s.set("sword", { note: "Sharp", "note@fr": "Tranchant" });
    expect(s.get("sword", { locale: "fr" })).toMatchObject({ note: "Tranchant" });
    expect(s.translationLines("fr").filter((l) => l.field === "note").map((l) => [l.id, l.target])).toEqual([["sword", "Tranchant"]]);
  });
});

describe("lists of text", () => {
  // A word list per locale: each locale's list whole, as JSON in its column.
  const LISTS = `
dimensions:
  locale: { values: [en, fr, ja, pt, pt-BR], base: en, fallback: { pt-BR: pt } }
types:
  WordList:
    fields:
      words: { type: list<string>, varies: [locale], maxItems: 3 }
`;
  const load = () =>
    Sapwood.load(LISTS, {
      sheets: [
        {
          name: "Words",
          layouts: { WordList: ["words", "words@ja"] },
          rows: [["WordList", "banned", '["alpha", "beta"]', '["アルファ"]']],
        },
      ],
    });

  it("can vary by locale; other lists can't", () => {
    expect(issues(Sapwood.load(LISTS, { sheets: [] }), "schema")).toEqual([]);
    const bad = Sapwood.load("dimensions: { locale: { values: [en, fr], base: en } }\ntypes: { A: { fields: { n: { type: list<int>, varies: [locale] } } } }", { sheets: [] });
    expect(issues(bad, "schema").map((i) => i.message)).toEqual([expect.stringMatching(/Only string and list<string> fields can be localized, not list<int>/)]);
  });

  it("read and write as lists, checked as the field's own list is", () => {
    const s = load();
    expect(s.get("banned")).toMatchObject({ words: ["alpha", "beta"], "words@ja": ["アルファ"] });
    expect(s.validate().errors).toBe(0);
    s.set("banned", { "words@fr": ["alpha", "bêta"] });
    expect(s.get("banned")["words@fr"]).toEqual(["alpha", "bêta"]);
    // Its JSON, as a cell or a translator's file holds it, is a list too.
    s.set("banned", { "words@pt": '["alfa"]' });
    expect(s.get("banned")["words@pt"]).toEqual(["alfa"]);
    expect(fails("bad-value", () => s.set("banned", { "words@fr": "alpha" }))).toMatch(/is a list of text, such as/);
    expect(fails("bad-value", () => s.set("banned", { "words@fr": [1] }))).toMatch(/Expected text/);
    s.set("banned", { "words@fr": ["a", "b", "c", "d"] });
    expect(issues(s, "field.constraint").map((i) => i.message)).toEqual([expect.stringMatching(/^words@fr/)]);
  });

  it("tell a cell that isn't a list of text", () => {
    const s = Sapwood.load(LISTS, { sheets: [{ name: "Words", layouts: { WordList: ["words", "words@ja"] }, rows: [["WordList", "banned", '["a"]', "アルファ"]] }] });
    expect(s.get("banned")["words@ja"]).toEqual({ $invalid: "アルファ" });
    expect(issues(s, "field.parse").map((i) => i.message)).toEqual([expect.stringMatching(/^words@ja: words is a list of text, so its translation is too/)]);
  });

  it("go stale when the base list changes", () => {
    const s = load();
    s.set("banned", { "words@fr": ["alpha"] });
    s.set("banned", { words: ["alpha", "beta", "gamma"] });
    expect(s.get("banned").$stale).toEqual(["words@fr"]);
    s.set("banned", { $confirmed: ["words@fr"] });
    expect(s.get("banned").$stale).toBeUndefined();
  });

  it("resolve through the fallbacks, as a locale reads them and in its export file", () => {
    const s = load();
    s.set("banned", { "words@pt": ["alfa"] });
    expect(s.get("banned", { locale: "ja" }).words).toEqual(["アルファ"]);
    expect(s.get("banned", { locale: "pt-BR" }).words).toEqual(["alfa"]);
    expect(s.get("banned", { locale: "fr" }).words).toEqual(["alpha", "beta"]);
    const files = new Map(s.export().map((f) => [f.path, JSON.parse(f.parts.join(""))]));
    const words = (l: string) => files.get(`root.${l}.json`).types.WordList.banned.words;
    expect([words("en"), words("ja"), words("pt-BR"), words("fr")]).toEqual([["alpha", "beta"], ["アルファ"], ["alfa"], ["alpha", "beta"]]);
  });

  it("go to translators as JSON, and come back in", () => {
    const s = load();
    expect(s.translationLines("fr").map((l) => [l.source, l.target, l.state])).toEqual([['["alpha","beta"]', "", "new"]]);
    const text = s.translations("fr").replace(/("\[""alpha"",""beta""\]",)/, '$1"[""alpha"",""bêta""]"');
    expect(s.importTranslations("fr", text).report.applied).toBe(1);
    expect(s.get("banned")["words@fr"]).toEqual(["alpha", "bêta"]);
    expect(s.get("banned").$stale).toBeUndefined();
  });
});
