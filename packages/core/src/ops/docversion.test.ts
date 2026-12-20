import { describe, expect, it } from "vitest";
import { Sapwood } from "../testing/sapwood.ts";
import { DOC_VERSION, docFromJson, docToJson, upgradeDocJson } from "./doc.ts";

const json = () => docToJson(Sapwood.load("types:\n  Item:\n    fields: { name: string }\n", { sheets: [] }).doc) as unknown as Record<string, unknown>;

describe("document versions", () => {
  it("writes and reads the current version", () => {
    expect(json().version).toBe(DOC_VERSION);
    expect(() => docFromJson(json())).not.toThrow();
  });

  it("refuses a newer document, saying what to do", () => {
    expect(() => docFromJson({ ...json(), version: DOC_VERSION + 1 })).toThrow(
      `This Sapwood document is version ${DOC_VERSION + 1}; this Sapwood reads up to version ${DOC_VERSION}. Use a newer Sapwood.`,
    );
  });

  it("refuses what isn't a document, or has no readable version", () => {
    expect(() => docFromJson({ format: "other" })).toThrow("Not a Sapwood document");
    expect(() => docFromJson({ ...json(), version: "1" })).toThrow("Unreadable Sapwood document version: 1");
    expect(() => docFromJson({ ...json(), version: 0 })).toThrow("Unreadable Sapwood document version: 0");
  });

  it("takes an older document through each step in turn", () => {
    // As if versions 2 and 3 had been released: 2 renamed packs to bundles, 3 renamed them back.
    const steps = {
      1: (j: Record<string, unknown>) => {
        const { packs, ...rest } = j;
        return { ...rest, bundles: packs };
      },
      2: (j: Record<string, unknown>) => {
        const { bundles, ...rest } = j;
        return { ...rest, packs: bundles };
      },
    };
    const v1 = { ...json(), version: 1 };
    expect(upgradeDocJson(v1, steps, 3)).toEqual({ ...v1, version: 3 });
    expect(upgradeDocJson({ ...v1, version: 3 }, steps, 3)).toEqual({ ...v1, version: 3 });
    expect(() => upgradeDocJson(v1, { 1: steps[1] }, 3)).toThrow("No step from Sapwood document version 2 to 3");
  });
});
