// Every function a formula can call, against IronCalc (oracle.ts): seeded random calls
// with numbers, and none may give a wrong answer, or an error where IronCalc has a value,
// unless it's a known difference between IronCalc and Excel (disputed). A function that
// fails here is to be fixed, or held back (library.ts, NOT_YET).

import { Model } from "@ironcalc/nodejs";
import { describe, expect, it } from "vitest";
import { DATES } from "./dates.ts";
import { disputed, runOracle } from "./oracle.ts";

describe("functions against IronCalc", () => {
  it("give the same answers for numbers", () => {
    const bad: string[] = [];
    for (const calls of runOracle({ per: 40, pool: "num", Model }).values())
      for (const c of calls) if ((c.kind === "wrong" || c.kind === "strict") && !disputed(c)) bad.push(`${c.f}: ours ${c.ours}, IronCalc ${c.theirs}`);
    expect(bad).toEqual([]);
  }, 60_000);
  it("give the same answers for dates", () => {
    const bad: string[] = [];
    for (const calls of runOracle({ per: 60, pool: "date", Model, only: Object.keys(DATES) }).values())
      for (const c of calls) if ((c.kind === "wrong" || c.kind === "strict") && !disputed(c)) bad.push(`${c.f}: ours ${c.ours}, IronCalc ${c.theirs}`);
    expect(bad).toEqual([]);
  }, 60_000);
});
