// This core's patches (the Rust core's are tested through testing/sapwood.ts).
import { describe, expect, it } from "vitest";
import { Sapwood } from "./sapwood.ts";

describe("a lone patch", () => {
  it("gives what its method does, report and all; several, the change alone", () => {
    const s = Sapwood.load("types:\n  T: { fields: { n: int } }\n", { packs: [{ name: "dlc" }], sheets: [{ name: "S", rows: [["T", "a", 1], ["T", "b", 2]] }] });
    const c = s.apply([{ op: "moveEntities", ids: ["a"], pack: "dlc" }]) as ReturnType<Sapwood["moveEntities"]>;
    expect(c.report.moved).toEqual([{ id: "a", type: "T", sheet: "T", pack: "dlc" }]);
    const both = s.apply([{ op: "moveEntities", ids: ["b"], pack: "dlc" }, { op: "set", id: "a", fields: { n: 3 } }]);
    expect(Object.keys(both).sort()).toEqual(["formulas", "inverse", "ops"]);
  });
});
