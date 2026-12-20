import { describe, expect, it } from "vitest";
import { Sapwood } from "../testing/sapwood.ts";

// The checker's own tests are the Rust core's (project/json_schema.rs).
describe("JSON Schema for json fields", () => {
  it("validation reports them on the cell, after the field's name", () => {
    const schema = `types:
  Loot:
    fields:
      drop: { type: json, jsonSchema: { type: object, required: [item], properties: { item: { type: string } } } }
      free: { type: json }
`;
    const p = Sapwood.load(schema, { sheets: [{ name: "Loot", rows: [["Loot", "a", '{"item": 3}', '{"anything": true}'], ["Loot", "b", "{}"]] }] });
    expect(p.validate().issues.map((i) => `${i.code}: ${i.message}`)).toEqual(["field.schema: drop.item: must be text, not 3", "field.schema: drop.item is required"]);
  });
});
