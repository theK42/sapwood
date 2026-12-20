import { describe, expect, it } from "vitest";
import { Sapwood } from "../testing/sapwood.ts";

const p = () =>
  Sapwood.load(`types:\n  Weapon: { fields: { cooldown: float } }\n  Ammo: { fields: { speed: float } }\n`, {
    sheets: [{ name: "W", rows: [["Weapon", "w1", 0.4], ["Weapon", "w2", 0.9], ["#Weapon", "w3", 0], ["Ammo", "a1", 5]] }],
  });

describe("checking one rule (§5.7)", () => {
  it("a per-entity rule: which active entities of its type it flags", () => {
    const r = p().checkRule({ id: "x", type: "Weapon", severity: "warning", expr: "=cooldown >= 0.5", message: "too fast" });
    expect(r).toMatchObject({ invalid: null, checked: 2, failed: 1, unchecked: 0 });
    expect(r.flagged).toEqual([{ type: "Weapon", id: "w1" }]);
  });

  it("a global rule runs once", () => {
    expect(p().checkRule({ id: "g", severity: "error", expr: '=COUNTA(ENTITIES("Weapon")) < 2', message: "too many" })).toMatchObject({ checked: 1, failed: 1, flagged: [{ type: "", id: null }] });
  });

  it("an expression that doesn't read, or can't be checked, says why", () => {
    expect(p().checkRule({ id: "b", type: "Weapon", severity: "error", expr: "=cooldown >=", message: "m" }).invalid).toBeTruthy();
    const r = p().checkRule({ id: "c", type: "Weapon", severity: "error", expr: "=nope > 1", message: "m" });
    expect(r.invalid !== null || (r.unchecked === 2 && r.why !== null)).toBe(true);
  });
});
