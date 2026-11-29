// Every function a formula can call, against IronCalc (oracle.ts): seeded random calls
// with numbers, and none may give a wrong answer, or an error where IronCalc has a value,
// unless it's a known difference between IronCalc and Excel (disputed). A function that
// fails here is to be fixed, or held back (library.ts, NOT_YET).

import { Model } from "@ironcalc/nodejs";
import { describe, expect, it } from "vitest";
import { ARRAYS } from "./arrays.ts";
import { COMPLEX } from "./complex.ts";
import { DATES } from "./dates.ts";
import { FINANCE } from "./finance.ts";
import { disputed, runOracle } from "./oracle.ts";

describe("functions against IronCalc", () => {
  it("give the same answers for numbers", () => {
    const bad: string[] = [];
    for (const calls of runOracle({ per: 40, pool: "num", Model }).values())
      for (const c of calls) if ((c.kind === "wrong" || c.kind === "strict" || c.kind === "lenient") && !disputed(c)) bad.push(`${c.f}: ours ${c.ours}, IronCalc ${c.theirs}`);
    expect(bad).toEqual([]);
  }, 60_000);
  it("give the same answers with text, TRUE/FALSE and blank cells typed in (Excel's documented errors too)", () => {
    // Every function. Ranges where one value goes are left out: the oracle reads their first cell (see below).
    const bad: string[] = [];
    for (const calls of runOracle({ per: 40, pool: "any", Model }).values())
      for (const c of calls)
        if ((c.kind === "wrong" || c.kind === "strict" || c.kind === "lenient") && !c.f.includes(":") && !disputed(c)) bad.push(`${c.f}: ours ${c.ours}, IronCalc ${c.theirs}`);
    expect(bad).toEqual([]);
  }, 120_000);
  /** Calls in a pool that give a wrong answer, or an error where IronCalc has a value. */
  const bad = (pool: "date" | "complex" | "fin" | "any" | "lambda", only: string[]): string[] => {
    const out: string[] = [];
    for (const calls of runOracle({ per: 60, pool, Model, only }).values())
      for (const c of calls) if ((c.kind === "wrong" || c.kind === "strict") && !disputed(c)) out.push(`${c.f}: ours ${c.ours}, IronCalc ${c.theirs}`);
    return out;
  };
  it("give the same answers for dates", () => expect(bad("date", Object.keys(DATES))).toEqual([]), 60_000);
  it("give the same answers for complex numbers", () => expect(bad("complex", Object.keys(COMPLEX))).toEqual([]), 60_000);
  it("give the same answers for money", () => expect(bad("fin", Object.keys(FINANCE))).toEqual([]), 60_000);
  it("give the same answers for LAMBDAs", () => expect(bad("lambda", ["MAP", "REDUCE", "SCAN", "BYROW", "BYCOL", "MAKEARRAY"])).toEqual([]), 60_000);
  it("give the same answers for arrays and text, with ranges", () => expect(bad("any", Object.keys(ARRAYS))).toEqual([]), 60_000);
});
