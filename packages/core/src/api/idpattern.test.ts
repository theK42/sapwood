// What IDs must match beyond the ID rule (DESIGN §5.2): the project's `settings.idPattern`,
// and a type's own `idPattern`, which replaces it (`any` for nothing more).

import { describe, expect, it } from "vitest";
import { Sapwood } from "../testing/sapwood.ts";

const SCHEMA = `
types:
  Item: { fields: { price: int } }
  Asset: { fields: { file: string } }
`;

const load = () =>
  Sapwood.load(SCHEMA, {
    sheets: [
      {
        name: "Things",
        rows: [
          ["Item", "sword", 3],
          ["Item", "1h_bow", 4],
          ["Asset", "c_Pumpkin-skin~2", "a.png"],
        ],
      },
    ],
  });

const invalid = (s: Sapwood) =>
  s.validate().issues.filter((i) => i.code === "id.invalid").map((i) => i.message);

describe("the project's ID pattern", () => {
  it("applies to every type, a type's own replaces it, and any asks for nothing", () => {
    const s = load();
    expect(invalid(s)).toEqual([]);
    const strict = `settings:\n  idPattern: identifier\n${SCHEMA}`;
    expect(s.previewSchema(strict).changes).toContain("settings: idPattern set to identifier");
    s.applySchema(strict);
    expect(invalid(s)).toEqual([
      '"1h_bow" isn\'t a valid Item ID: Item IDs must be an identifier: a letter or _, then letters, digits or _',
      '"c_Pumpkin-skin~2" isn\'t a valid Asset ID: Asset IDs must be an identifier: a letter or _, then letters, digits or _',
    ]);
    // The YAML keeps it, first.
    expect(s.schemaYaml().startsWith("settings:\n  idPattern: identifier\n")).toBe(true);

    s.applySchema(strict.replace("Asset: { fields", "Asset: { idPattern: any, fields"));
    expect(invalid(s)).toEqual(['"1h_bow" isn\'t a valid Item ID: Item IDs must be an identifier: a letter or _, then letters, digits or _']);
    s.applySchema(strict.replace("Item: { fields", 'Item: { idPattern: "^[a-z0-9_]+$", fields').replace("Asset: { fields", "Asset: { idPattern: any, fields"));
    expect(invalid(s)).toEqual([]);

    // Undo takes the setting back like any schema change.
    s.undo();
    s.undo();
    s.undo();
    expect(invalid(s)).toEqual([]);
    expect(s.schemaYaml()).not.toContain("settings:");
  });

  it("a broken pattern is a schema problem", () => {
    const s = load();
    expect(s.previewSchema(`settings:\n  idPattern: "(["\n${SCHEMA}`).problems.join("\n")).toMatch(/settings\.idPattern.*Not a valid regular expression/);
    expect(s.previewSchema(`settings:\n  colour: red\n${SCHEMA}`).problems.join("\n")).toMatch(/settings\.colour.*Unknown property/);
  });
});
