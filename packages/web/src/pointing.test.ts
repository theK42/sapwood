import { describe, expect, it } from "vitest";
import { address, between, canPoint, colorRefs, point, refsIn } from "./pointing.ts";

describe("where a reference can go", () => {
  it("is after =, an open bracket, a comma, an operator or a colon", () => {
    for (const t of ["=", "=SUM(", "=SUM(A1,", "=A1+", "=A1 * ", "=A1:", "=2^", '="x"&'])
      expect(canPoint(t, t.length, null), t).toBe(true);
  });
  it("isn't after a value, in text that isn't a formula, or in a string", () => {
    for (const t of ["=A1", "=SUM(A1)", "=2", "SUM(", "", '="a,'])
      expect(canPoint(t, t.length, null), t).toBe(false);
  });
  it("isn't where it would run into what follows", () => {
    expect(canPoint("=SUM(A1)", 5, null)).toBe(false); // before A1
    expect(canPoint("=SUM()", 5, null)).toBe(true);
    expect(canPoint("=A1+", 3, null)).toBe(false);
  });
  it("is on the reference just put in", () => {
    expect(canPoint("=SUM(B2", 7, { start: 5, end: 7 })).toBe(true);
    expect(canPoint("=SUM(B2", 7, null)).toBe(false);
  });
});

describe("putting a reference in", () => {
  it("writes a cell or a range, either way round", () => {
    expect(address({ row: 1, col: 1, rows: 1, cols: 1 })).toBe("B2");
    expect(address(between([3, 8], [1, 1]))).toBe("B2:D9");
    expect(address(between([0, 0], [27, 0]))).toBe("A1:AB1");
  });
  it("goes in at the caret", () => {
    expect(point("=SUM()", 5, null, "B2")).toEqual({ text: "=SUM(B2)", caret: 7, pointed: { start: 5, end: 7 } });
  });
  it("replaces the one just put in, as a drag grows it", () => {
    const a = point("=SUM()", 5, null, "B2");
    const b = point(a.text, a.caret, a.pointed, "B2:C5");
    expect(b).toEqual({ text: "=SUM(B2:C5)", caret: 10, pointed: { start: 5, end: 10 } });
  });
});

describe("the references a formula has", () => {
  const refs = (t: string) => refsIn(t).map((r) => [t.slice(r.start, r.end), address(r.rect)]);
  it("finds cells and ranges, $ or not", () => {
    expect(refs("=SUM(A1:B3)+$C$4*d5")).toEqual([["A1:B3", "A1:B3"], ["$C$4", "C4"], ["d5", "D5"]]);
  });
  it("leaves out names, functions, strings, fields and other sheets", () => {
    expect(refs('=LOG10(A1)&"B2"&ENTITY("x").hp2&Other!C3&\'My Sheet\'!D4&AB')).toEqual([["A1", "A1"]]);
  });
  it("isn't for text that isn't a formula", () => {
    expect(refsIn("A1")).toEqual([]);
  });
  it("colors the same range the same", () => {
    const c = colorRefs(refsIn("=A1+B2+A1")).map((x) => x.color);
    expect(c[0]).toBe(c[2]);
    expect(c[0]).not.toBe(c[1]);
  });
});
