// The function library (library.ts, stats.ts) and the functions.ts fixes that came with it.
// Expected values are Excel's own: most are the examples in its documentation. The oracle
// test (library.oracle.test.ts) covers the breadth; these pin down what matters most.

import { describe, expect, it } from "vitest";
import { Engine } from "./engine.ts";
import { functionNames } from "./functions.ts";
import { Workbook } from "./model.ts";
import { isErr } from "./values.ts";

/** The value of a formula over some cells (A1-style address: input). */
function calc(formula: string, cells: Record<string, string> = {}): unknown {
  const wb = new Workbook();
  const s = wb.addSheet("Scratch", "root", "scratch");
  const e = new Engine(wb);
  e.batch(() => {
    for (const [a, v] of Object.entries(cells)) e.set(s, a, v);
    e.set(s, "Z1", formula);
  });
  const v = e.get(s, "Z1");
  return isErr(v) ? v.code : v;
}

/** Cells down a column from row 1. */
const column = (col: string, values: (string | number)[]) => Object.fromEntries(values.map((v, i) => [`${col}${i + 1}`, String(v)]));

describe("financial", () => {
  it.each([
    ["=RATE(10,-100,800)", 0.0427749780],
    ["=CUMIPMT(0.09/12,30*12,125000,13,24,0)", -11135.23213],
    ["=CUMPRINC(0.09/12,360,125000,13,24,0)", -934.1071234],
    ["=PMT(0.08/12,10,10000)", -1037.032089],
    ["=FV(0.06/12,10,-200,-500,1)", 2581.403374],
    ["=PV(0.08/12,12*20,500)", -59777.14585], // Excel's example has PV(..., 500, , 0): an argument left out isn't parsed yet
    ["=NPV(0.1,-10000,3000,4200,6800)", 1188.443412],
    ["=NPER(0.12/12,-100,-1000,10000,1)", 59.6738657],
    ["=IPMT(0.1/12,1,3*12,8000)", -66.66666667],
    ["=EFFECT(0.0525,4)", 0.0535426673],
  ])("%s", (f, want) => expect(Math.abs((calc(f) as number) / want - 1)).toBeLessThan(1e-8)); // Excel's examples are rounded
  it("PMT's type is any number, nonzero meaning the start of the period", () => {
    expect(calc("=PMT(0.1,5,1000,0,1)")).toBeCloseTo(calc("=PMT(0.1,5,1000,0,7)") as number, 9);
  });
});

describe("statistics, as Excel reads ranges", () => {
  // A1:A7 has a blank and text: from a range, they're skipped.
  const data = { ...column("A", [2, 4, "", "x", 4, 5, "TRUE"]) };
  it.each([
    ["=MEDIAN(A1:A7)", 4],
    ["=STDEV.S(A1:A7)", 1.2583057392],
    ["=VAR.P(A1:A7)", 1.1875],
    ["=AVEDEV(4,5,6,7,5,4,3)", 1.020408163],
    ["=GEOMEAN(A1:A7)", 3.5565588200],
    ["=LARGE(A1:A7,2)", 4],
    ["=SMALL(A1:A7,1)", 2],
    ["=SUMSQ(A1:A7)", 61],
    // Typed in, TRUE and text that reads as a number count (Excel's documented rule).
    ["=STDEV.S(2,4,\"4\",5,TRUE)", 1.6431676725],
    ["=COUNT(TRUE,\"10\",A1:A7)", 6],
    // The "A" functions: from a range, text is 0 and TRUE is 1; blanks are skipped.
    ["=MINA(A1:A7)", 0],
    ["=AVERAGEA(A1:A7)", 16 / 6],
  ])("%s", (f, want) => expect(calc(f, data)).toBeCloseTo(want, 8));
  it("CORREL skips pairs where either isn't a number", () => {
    expect(calc("=CORREL(A1:A4,B1:B4)", { ...column("A", [1, 2, "x", 4]), ...column("B", [2, 4, 6, 8]) })).toBeCloseTo(1, 9);
  });
});

describe("percentiles, modes and means", () => {
  it.each([
    ["=PERCENTILE.INC(A1:A4,0.3)", column("A", [1, 3, 2, 4]), 1.9],
    ["=QUARTILE.INC(A1:A8,1)", column("A", [1, 2, 4, 7, 8, 9, 10, 12]), 3.5],
    ["=QUARTILE.INC(A1:A8,4)", column("A", [1, 2, 4, 7, 8, 9, 10, 12]), 12],
    ["=PERCENTILE.EXC(A1:A9,0.25)", column("A", [1, 2, 3, 6, 6, 6, 7, 8, 9]), 2.5],
    ["=QUARTILE.EXC(A1:A11,1)", column("A", [6, 7, 15, 36, 39, 40, 41, 42, 43, 47, 49]), 15],
    ["=MODE.SNGL(A1:A6)", column("A", [5.6, 4, 4, 3, 2, 4]), 4],
    ["=TRIMMEAN(A1:A11,0.2)", column("A", [4, 5, 6, 7, 2, 3, 4, 5, 1, 2, 3]), 3.777777778],
  ])("%s", (f, cells, want) => expect(calc(f, cells)).toBeCloseTo(want, 8));
  it("MODE.SNGL is #N/A when nothing repeats, and takes the first of a tie", () => {
    expect(calc("=MODE.SNGL(1,2,3)")).toBe("#N/A");
    expect(calc("=MODE.SNGL(3,1,1,3)")).toBe(3);
  });
});

describe("distributions", () => {
  it.each([
    ["=NORM.DIST(42,40,1.5,TRUE)", 0.9087887803],
    ["=NORM.S.DIST(1.333333,TRUE)", 0.9087887803],
    ["=NORMSDIST(1.333333)", 0.9087887803],
    ["=NORM.INV(0.908789,40,1.5)", 42.000002],
    ["=T.DIST(60,1,TRUE)", 0.9946953],
    ["=T.DIST.2T(1.959999998,60)", 0.054644930],
    ["=T.DIST.RT(-1,4)", 0.8130495168],
    ["=T.INV(0.75,2)", 0.8164966],
    ["=T.INV.2T(0.546449,60)", 0.606533],
    ["=TINV(0.546449,60)", 0.606533],
    ["=CHISQ.DIST(0.5,1,TRUE)", 0.52049988],
    ["=CHISQ.DIST.RT(18.307,10)", 0.0500006],
    ["=CHIDIST(18.307,10)", 0.0500006],
    ["=F.DIST(15.2069,6,4,TRUE)", 0.99],
    ["=F.INV(0.01,6,4)", 0.10930991],
    ["=POISSON.DIST(2,5,TRUE)", 0.124652],
    ["=POISSON.DIST(2,5,FALSE)", 0.084224],
    ["=POISSON.DIST(1000,7,TRUE)", 1],
    ["=BINOM.DIST(6,10,0.5,FALSE)", 0.2050781],
    ["=NEGBINOM.DIST(10,5,0.25,TRUE)", 0.3135141],
    ["=EXPON.DIST(0.2,10,TRUE)", 0.86466472],
    ["=ERF(1,2)", 0.1526214720],
  ])("%s", (f, want) => expect(calc(f)).toBeCloseTo(want, 5));
  it("are #NUM! outside their ranges", () => {
    for (const f of ["=T.DIST(1,0,TRUE)", "=CHISQ.DIST(-1,2,TRUE)", "=T.INV(1.5,2)", "=POISSON.DIST(-1,2,TRUE)"]) expect(calc(f)).toBe("#NUM!");
  });
});

describe("math and text", () => {
  it.each([
    ["=ATAN2(1,1)", Math.PI / 4],
    ["=ATAN2(-1,-1)", -2.35619449],
    ["=ACOT(-1)", (3 * Math.PI) / 4],
    ["=TANH(1000)", 1],
    ["=COMBIN(1000,2)", 499500],
    ["=COMBIN(4,1.5)", 4],
    ["=PERMUT(100,3)", 970200],
    ["=GCD(24.9,36)", 12],
    ["=LCM(24,36)", 72],
    ["=SUMPRODUCT(A1:B3,C1:D3)", 156],
    ["=SUMPRODUCT(2,7)", 14],
    ["=ROUND(0.5,1000)", 0.5],
    ["=TRUNC(-1.99,1000)", -1.99],
    ["=TRUNC(-1.99)", -1],
    ["=LOG(8,2)", 3],
    ["=MROUND(10,3)", 9],
    ["=SIGN(-4)", -1],
    ["=SQRTPI(1)", Math.sqrt(Math.PI)],
  ])("%s", (f, want) => {
    const cells = { A1: "3", B1: "4", A2: "8", B2: "6", A3: "1", B3: "9", C1: "2", D1: "7", C2: "6", D2: "7", C3: "5", D3: "3" };
    expect(calc(f, cells)).toBeCloseTo(want, 8);
  });
  it.each([
    ['=TEXT(1234.5,"#,##0.00")', "1,234.50"],
    ['=TEXT(TRUE,"0")', "TRUE"],
    ["=CODE(5)", 53],
    ['=SUBSTITUTE(12321,2,"x")', "1x3x1"],
    ['=TEXTJOIN(", ",TRUE,"a","","b")', "a, b"],
    ['=PROPER("hello world")', "Hello World"],
    ['=REPT("ab",2.9)', "abab"],
    ['=RIGHT("abc",1.9)', "c"],
    ['=LEFT("abc",-1)', "#VALUE!"],
    ['=MID("sapwood",2.5,3.9)', "apw"],
    ["=DEC2HEX(255)", "FF"],
    ['=HEX2DEC("FF")', 255],
    ["=ROMAN(1999)", "MCMXCIX"],
    ["=PRODUCT(A1)", 0], // nothing but a blank: 0, as in Excel
    ["=TYPE(A1)", 1],
    ['=TYPE("a")', 2],
    ["=TYPE(TRUE)", 4],
    ["=TYPE(1/0)", 16],
  ])("%s", (f, want) => expect(calc(f)).toBe(want));
});

describe("lookups and choices", () => {
  const cells = { ...column("A", [1, 2.5, 3]), ...column("B", ["b", "x", "y"]), ...column("C", [2, 4, 6]), ...column("D", [10, 8, 5, 3]) };
  it.each([
    ["=LOOKUP(2.7,A1:A3,B1:B3)", "x"],
    ["=LOOKUP(2.7,A1:C3)", 4], // square: the first column, and the last
    ["=LOOKUP(0,A1:A3,B1:B3)", "#N/A"],
    ["=MATCH(5,D1:D4,-1)", 3],
    ['=CHOOSE(2,1/0,"b")', "b"], // only the chosen one is evaluated
    ["=CHOOSE(4,1,2)", "#VALUE!"],
    ['=SWITCH(2,1,"a",2,"b")', "b"],
    ['=SWITCH(3,1,"a","z")', "z"],
    ['=SWITCH(3,1,"a")', "#N/A"],
    ['=SWITCH(Z9,0,"blank is 0")', "blank is 0"],
    ['=HLOOKUP(4,A1:C3,2,FALSE)', "#N/A"],
  ])("%s", (f, want) => expect(calc(f, cells)).toBe(want));
});

describe("names and argument counts", () => {
  it("takes Excel's dotted names, and its older ones", () => {
    expect(calc("=STDEV.S(1,2,3)")).toBe(1);
    expect(calc("=STDEV(1,2,3)")).toBe(1);
    expect(calc("=T.DIST.2T(1,3)")).toBeCloseTo(0.3910022190, 9);
    expect(calc("=t.dist.2t(1,3)")).toBeCloseTo(0.3910022190, 9);
  });
  it("is #VALUE! for too few or too many arguments", () => {
    for (const f of ["=SUM()", "=COUNT()", "=PI(1)", "=REPT()", "=CEILING()", "=ROWS()", "=COLUMNS()", "=ISBLANK()"]) expect(calc(f)).toBe("#VALUE!");
  });
  it("leaves out volatile functions, financial ones with dates, and those held back", () => {
    for (const f of ["=TODAY()", "=RAND()", "=XNPV(0.1,1,1)", '=IMSUM("1","2")', "=MMULT(1,1)", "=STDEVS(1,2)"]) expect(calc(f)).toBe("#NAME?");
  });
  it("offers hundreds", () => {
    expect(functionNames().length).toBeGreaterThan(300);
  });
});
