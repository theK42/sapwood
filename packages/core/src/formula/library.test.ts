// The function library (functions.ts, maths.ts, stats.ts and the rest) and the functions.ts fixes that came with it.
// Expected values are Excel's own: most are the examples in its documentation. The oracle
// test (library.oracle.test.ts) covers the breadth; these pin down what matters most.

import { describe, expect, it } from "vitest";
import { Engine, Workbook, isErr } from "../testing/engine.ts";
import { rust } from "../testing/sapwood.ts";

const moveFormula = (input: string, rows: number, cols: number) => rust().moveFormula(input, rows, cols);
const functionNames = () => rust().functionNames();

/** The value of a formula over some cells (A1-style address: input). */
function calc(formula: string, cells: Record<string, string> = {}): unknown {
  const wb = new Workbook();
  const s = wb.addSheet("Scratch", "root", "scratch");
  const e = new Engine(wb);
  e.spills = false; // an array shows its top-left value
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
    ['=TEXTJOIN(",",TRUE,{1,2},1/0)', "#DIV/0!"], // an error joined is the result, not text
    ['=TEXTJOIN(",",TRUE,FILTER({1,2},{FALSE,FALSE}))', "#CALC!"],
    ['=IFERROR(TEXTJOIN(",",TRUE,FILTER({1,2},{FALSE,FALSE})),"none")', "none"],
    ["=CONCAT({1,2},1/0)", "#DIV/0!"],
    ['=JSONLIST({"a","b";"c",""})', '["a","b","c"]'], // row by row, blanks skipped
    ['=JSONLIST(1,TRUE,"x\\y ""q""")', '[1,true,"x\\\\y \\"q\\""]'], // numbers, booleans, escaped text
    ['=JSONLIST(FILTER({"a","b"},{FALSE,FALSE},""))', "[]"],
    ['=JSONLIST("a",1/0)', "#DIV/0!"],
    ["=JSONLIST()", "#VALUE!"],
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
  it("leaves out volatile functions and names that aren't Excel's", () => {
    for (const f of ["=TODAY()", "=NOW()", "=STDEVS(1,2)"]) expect(calc(f)).toBe("#NAME?");
    expect(typeof calc("=RAND()")).toBe("number"); // seeded by its cell (engine.test.ts)
  });
  it("offers hundreds", () => {
    expect(functionNames().length).toBeGreaterThan(300);
  });
});

describe("complex numbers (Excel's examples)", () => {
  it.each([
    ['=IMSUM("3+4i","5-3i")', "8+i"],
    ['=IMPRODUCT("3+4i","5-3i")', "27+11i"],
    ['=IMDIV("-238+240i","10+24i")', "5+12i"],
    ['=IMSUB("13+4i","5+3i")', "8+i"],
    ['=IMCONJUGATE("3+4i")', "3-4i"],
    ['=IMSQRT("1+i")', "1.09868411346781+0.455089860562227i"],
    ['=IMLN("3+4i")', "1.6094379124341+0.927295218001612i"],
    ['=IMEXP("1+i")', "1.46869393991589+2.28735528717884i"],
    ["=COMPLEX(3,4)", "3+4i"],
    ['=COMPLEX(3,4,"j")', "3+4j"],
    ["=COMPLEX(0,1)", "i"],
    ["=COMPLEX(1,-1)", "1-i"],
    ['=IMSUM("1+j","2j")', "1+3j"],
    ['=IMSUM("1+j","1+i")', "#VALUE!"],
    ['=IMREAL("6-9i")', 6],
    ['=IMAGINARY("3+4i")', 4],
    ['=IMABS("5+12i")', 13],
    ['=IMSUM("x")', "#NUM!"],
  ])("%s", (f, want) => expect(calc(f)).toBe(want));
  it("IMPOWER keeps Excel's 15 digits", () => {
    const [re, im] = (calc('=IMPOWER("2+3i",3)') as string).replace(/i$/, "").split(/(?=[+-])/).map(Number);
    expect(re).toBeCloseTo(-46, 12);
    expect(im).toBeCloseTo(9, 12);
  });
});

describe("money (Excel's examples)", () => {
  it.each([
    ["=DB(1000000,100000,6,1,7)", 186083.33],
    ["=DB(1000000,100000,6,2,7)", 259639.42],
    ["=DB(1000000,100000,6,7,7)", 15845.1],
    ["=DDB(2400,300,10*365,1)", 1.32],
    ["=DDB(2400,300,10,1,2)", 480],
    ["=DDB(2400,300,10,10)", 22.12],
    ["=SYD(30000,7500,10,1)", 4090.91],
    ["=SYD(30000,7500,10,10)", 409.09],
    ["=DOLLARDE(1.02,16)", 1.125],
    ["=DOLLARDE(1.1,32)", 1.3125],
    ["=PRICEDISC(DATE(2008,2,16),DATE(2008,3,1),0.0525,100,2)", 99.79583],
    ["=DISC(DATE(2018,7,1),DATE(2048,1,1),97.975,100,1)", 0.000682],
    ["=TBILLEQ(DATE(2008,3,31),DATE(2008,6,1),0.0914)", 0.094151],
    ["=TBILLPRICE(DATE(2008,3,31),DATE(2008,6,1),0.09)", 98.45],
    // ACCRINT: Excel's examples, then period by period on actual/actual with month-end coupons.
    ["=ACCRINT(39508,39691,39569,0.1,1000,2,0)", 16.666666667],
    ["=ACCRINT(DATE(2008,3,5),39691,39569,0.1,1000,2,0,FALSE)", 15.555555556],
    ["=ACCRINT(DATE(2008,4,5),39691,39569,0.1,1000,2,0,TRUE)", 7.222222222],
    ["=ACCRINT(DATE(2000,1,1),DATE(2000,7,1),DATE(2002,3,1),0.1,1000,2,0)", 216.666666667],
    ["=ACCRINT(DATE(2000,1,31),DATE(2000,8,31),DATE(2001,3,15),0.1,1000,2,1,TRUE)", 112.043119924],
    ["=ACCRINT(DATE(2000,1,31),DATE(2000,8,31),DATE(2001,3,15),0.1,1000,2,1,FALSE)", 111.227902532],
    // 50 * (142/182 for the period issue falls in + 3 whole periods + 59/181 to settlement)
    ["=ACCRINT(DATE(2000,2,10),DATE(2000,7,1),DATE(2002,3,1),0.1,1000,2,1)", 205.309331552],
    ["=TBILLYIELD(DATE(2008,3,31),DATE(2008,6,1),98.45)", 0.091417],
    ["=COUPDAYS(DATE(2011,1,25),DATE(2011,11,15),2,1)", 181],
  ])("%s", (f, want) => expect(calc(f)).toBeCloseTo(want, 2));
  it("cash flows", () => {
    const irr = column("A", [-70000, 12000, 15000, 18000, 21000, 26000]);
    expect(calc("=IRR(A1:A5)", irr)).toBeCloseTo(-0.0212, 4);
    expect(calc("=IRR(A1:A6)", irr)).toBeCloseTo(0.0866, 4);
    expect(calc("=MIRR(A1:A6,0.1,0.12)", column("A", [-120000, 39000, 30000, 21000, 37000, 46000]))).toBeCloseTo(0.1261, 4);
    expect(calc("=FVSCHEDULE(1,A1:A3)", column("A", [0.09, 0.11, 0.1]))).toBeCloseTo(1.33089, 7);
    const x = { ...column("A", [-10000, 2750, 4250, 3250, 2750]), ...column("B", ["2008-01-01", "2008-03-01", "2008-10-30", "2009-02-15", "2009-04-01"]) };
    expect(calc("=XNPV(0.09,A1:A5,B1:B5)", x)).toBeCloseTo(2086.65, 2);
    expect(calc("=XIRR(A1:A5,B1:B5)", x)).toBeCloseTo(0.373362535, 7);
  });
});

describe("more statistics (Excel's examples)", () => {
  it.each([
    ["=COMBINA(4,3)", 20],
    ["=COMBINA(10,3)", 220],
    ["=MULTINOMIAL(2,3,4)", 1260],
    ["=BINOM.DIST.RANGE(60,0.75,48)", 0.083974967],
    ["=BINOM.DIST.RANGE(60,0.75,45,50)", 0.523629793],
    ["=BETADIST(2,8,10,1,3)", 0.6854706],
    ["=HYPGEOM.DIST(1,4,8,20,TRUE)", 0.4654],
    ["=HYPGEOM.DIST(1,4,8,20,FALSE)", 0.3633],
    ["=HYPGEOMDIST(1,4,8,20)", 0.3633],
    ["=BESSELI(1.5,1)", 0.981666428],
  ])("%s", (f, want) => expect(calc(f)).toBeCloseTo(want, 4));
  it("on ranges", () => {
    expect(calc("=SERIESSUM(PI()/4,0,2,A1:A4)", column("A", [1, -1 / 2, 1 / 24, -1 / 720]))).toBeCloseTo(0.70710321, 8);
    expect(calc("=F.TEST(A1:A5,B1:B5)", { ...column("A", [6, 7, 9, 15, 21]), ...column("B", [20, 28, 31, 38, 40]) })).toBeCloseTo(0.64831785, 8);
    const z = column("A", [3, 6, 7, 8, 6, 5, 4, 2, 1, 9]);
    expect(calc("=Z.TEST(A1:A10,4)", z)).toBeCloseTo(0.090574, 6);
    expect(calc("=Z.TEST(A1:A10,6)", z)).toBeCloseTo(0.863043, 6);
  });
});

describe("arrays and text (Excel's examples)", () => {
  it("MMULT, FREQUENCY, CHOOSECOLS and UNIQUE give arrays, to read with INDEX", () => {
    const m = { A1: "1", B1: "3", A2: "7", B2: "2", C1: "2", D1: "0", C2: "0", D2: "2" };
    expect([calc("=INDEX(MMULT(A1:B2,C1:D2),1,2)", m), calc("=INDEX(MMULT(A1:B2,C1:D2),2,1)", m), calc("=ROWS(MMULT(A1:B2,C1:D2))", m)]).toEqual([6, 14, 2]);
    const f = { ...column("A", [79, 85, 78, 85, 50, 81, 95, 88, 97]), ...column("B", [70, 79, 89]) };
    expect([1, 2, 3, 4].map((i) => calc(`=INDEX(FREQUENCY(A1:A9,B1:B3),${i})`, f))).toEqual([1, 2, 4, 2]);
    expect(calc("=INDEX(CHOOSECOLS(A1:B2,-1),2)", m)).toBe(2);
    expect(calc("=ROWS(UNIQUE(A1:A4))", column("A", ["a", "b", "A", "c"]))).toBe(3);
    expect(calc("=ROWS(UNIQUE(A1:A4,FALSE,TRUE))", column("A", ["a", "b", "A", "c"]))).toBe(2);
  });
  it("LINEST and LOGEST fit lines and curves", () => {
    const d = { ...column("A", [1, 9, 5, 7]), ...column("B", [0, 4, 2, 3]) };
    expect(calc("=INDEX(LINEST(A1:A4,B1:B4),1)", d)).toBeCloseTo(2, 12);
    expect(calc("=INDEX(LINEST(A1:A4,B1:B4),2)", d)).toBeCloseTo(1, 12);
    expect(calc("=INDEX(LINEST(A1:A4,B1:B4,TRUE,TRUE),3,1)", d)).toBeCloseTo(1, 12); // r squared
    const g = { ...column("A", [33100, 47300, 69000, 102000, 150000, 220000]), ...column("B", [11, 12, 13, 14, 15, 16]) };
    expect(calc("=INDEX(LOGEST(A1:A6,B1:B6),1)", g)).toBeCloseTo(1.463275628, 8);
    expect(calc("=INDEX(LOGEST(A1:A6,B1:B6),2)", g)).toBeCloseTo(495.3047702, 6);
  });
  it.each([
    ["=DOLLAR(1234.567,2)", "$1,234.57"],
    ["=DOLLAR(-1234.567,-2)", "($1,200)"],
    ["=DOLLAR(-0.123,4)", "($0.1230)"],
    ["=FIXED(1234.567,1)", "1,234.6"],
    ["=FIXED(1234.567,-1)", "1,230"],
    ["=FIXED(-1234.567,-1,TRUE)", "-1230"],
    ["=FIXED(44.332)", "44.33"],
    ["=FIXED(2.675,2)", "2.68"],
    ['=NUMBERVALUE("2.500,27",",",".")', 2500.27],
    ['=NUMBERVALUE("3.5%")', 0.035],
    ["=ERROR.TYPE(1/0)", 2],
    ["=ERROR.TYPE(NA())", 7],
    ["=ERROR.TYPE(1)", "#N/A"],
  ])("%s", (f, want) => expect(calc(f)).toBe(want));
});

describe("bonds and depreciation (Excel's examples)", () => {
  const cp = "DATE(2011,1,25),DATE(2011,11,15),2,1";
  it.each([
    [`=COUPDAYBS(${cp})`, 71], [`=COUPDAYS(${cp})`, 181], [`=COUPDAYSNC(${cp})`, 110], [`=COUPNCD(${cp})`, 40678],
    [`=COUPNUM(${cp})`, 2], [`=COUPPCD(${cp})`, 40497],
    ["=PRICE(DATE(2008,2,15),DATE(2017,11,15),0.0575,0.065,100,2,0)", 94.63436162],
    ["=YIELD(DATE(2008,2,15),DATE(2016,11,15),0.0575,95.04287,100,2,0)", 0.0650000069],
    ["=DURATION(DATE(2018,7,1),DATE(2048,1,1),0.08,0.09,2,1)", 10.9191453],
    ["=MDURATION(DATE(2008,1,1),DATE(2016,1,1),0.08,0.09,2,1)", 5.73566981],
    ["=ACCRINTM(DATE(2008,4,1),DATE(2008,6,15),0.1,1000,3)", 20.54794521],
    ["=INTRATE(DATE(2008,2,15),DATE(2008,5,15),1000000,1014420,2)", 0.05768],
    ["=RECEIVED(DATE(2008,2,15),DATE(2008,5,15),1000000,0.0575,2)", 1014584.654],
    ["=YIELDDISC(DATE(2008,2,16),DATE(2008,3,1),99.795,100,2)", 0.052823],
    ["=PRICEMAT(DATE(2008,2,15),DATE(2008,4,13),DATE(2007,11,11),0.061,0.061,0)", 99.98449888],
    ["=YIELDMAT(DATE(2008,3,15),DATE(2008,11,3),DATE(2007,11,8),0.0625,100.0123,0)", 0.060954],
    ["=VDB(2400,300,10*365,0,1)", 1.32], ["=VDB(2400,300,10*12,0,1)", 40], ["=VDB(2400,300,10,0,1)", 480],
    ["=VDB(2400,300,10*12,6,18)", 396.31], ["=VDB(2400,300,10*12,6,18,1.5)", 311.81], ["=VDB(2400,300,10,0,0.875,1.5)", 315],
  ])("%s", (f, want) => {
    const v = calc(f) as number;
    // Excel's examples are rounded to the digits shown.
    const digits = String(want).split(".")[1]?.length ?? 0;
    expect(Math.abs(v - want)).toBeLessThanOrEqual(0.5 * 10 ** -Math.max(digits, 2) + 1e-12);
  });
  it("rejects what Excel does", () => {
    expect(calc("=PRICE(DATE(2017,1,1),DATE(2008,1,1),0.05,0.06,100,2)")).toBe("#NUM!"); // settlement after maturity
    expect(calc("=COUPNUM(DATE(2011,1,25),DATE(2011,11,15),3)")).toBe("#NUM!"); // frequency 1, 2 or 4
    expect(calc("=VDB(2400,300,10,5,3)")).toBe("#NUM!"); // start after end
    expect(calc("=YIELD(DATE(2008,2,15),DATE(2016,11,15),0.0575,-1,100,2)")).toBe("#NUM!");
  });
});

describe("TEXT's formats", () => {
  it.each([
    // Excel's documentation of TEXT
    ['=TEXT(1234.567,"$#,##0.00")', "$1,234.57"], ['=TEXT(0.285,"0.0%")', "28.5%"], ['=TEXT(4.34,"# ?/?")', "4 1/3"],
    ['=TRIM(TEXT(0.34,"# ?/?"))', "1/3"], ['=TEXT(12200000,"0.00E+00")', "1.22E+07"], ['=TEXT(1234,"0000000")', "0001234"],
    ['=TEXT(1234567898,"[<=9999999]###-####;(###) ###-####")', "(123) 456-7898"], ['=TEXT(123456,"##0° 00\' 00\'\'")', "12° 34' 56''"],
    // numbers
    ['=TEXT(1234.5,"$#,##0")', "$1,235"], ['=TEXT(-5,"0;(0)")', "(5)"], ['=TEXT(0,"0;-0;""zero""")', "zero"], ['=TEXT(12,"000")', "012"],
    ['=TEXT(3.14159,"0.##")', "3.14"], ['=TEXT(3,"0.##")', "3."], ['=TEXT(0.5,"#.##")', ".5"], ['=TEXT(0,"#")', ""],
    ['=TEXT(1.005,"0.00")', "1.01"], ['=TEXT(-0.5,"0%")', "-50%"], ['=TEXT(5,"0 ""units""")', "5 units"], ['=TEXT(5,"0\\x")', "5x"],
    ['=TEXT(1234567,"#,##0,")', "1,235"], ['=TEXT(1234567,"0.0,,")', "1.2"], ['=TEXT(1234.5678,"#,##0.00")', "1,234.57"],
    ['=TEXT(-1234.5,"#,##0.00;[Red]-#,##0.00")', "-1,234.50"], ['=TEXT(1E+15,"0")', "1000000000000000"],
    ['=TEXT(123.456,"0.0000000000")', "123.4560000000"], ['=TEXT(150,"[>100]""big"";""small""")', "big"], ['=TEXT(50,"[>100]""big"";""small""")', "small"],
    ['=TEXT(1.5,"General")', "1.5"], ['=TEXT(1/3,"General")', "0.333333333"], ['=TEXT(123456789012,"General")', "1.23457E+11"],
    // scientific and fractions
    ['=TEXT(0.000123,"0.00E+00")', "1.23E-04"], ['=TEXT(12345,"##0.0E+0")', "12.3E+3"], ['=TEXT(0.5,"?/8")', "4/8"],
    ['=TEXT(1.75,"# ??/??")', "1  3/4 "], ['=TEXT(1.5,"# ?/?")', "1 1/2"], ['=TEXT(3,"# ?/?")', "3    "],
    // dates and times
    ['=TEXT(45000,"yyyy-mm-dd")', "2023-03-15"], ['=TEXT(45000,"dddd")', "Wednesday"], ['=TEXT(45000,"mmmm d, yyyy")', "March 15, 2023"],
    ['=TEXT(45000,"ddd, mmm d")', "Wed, Mar 15"], ['=TEXT(45000,"yy/m/d")', "23/3/15"], ['=TEXT(45000,"mmmmm")', "M"],
    ['=TEXT(45000.75,"h:mm AM/PM")', "6:00 PM"], ['=TEXT(45000.5,"hh:mm:ss")', "12:00:00"], ['=TEXT(1.25,"[h]:mm")', "30:00"],
    ['=TEXT(0.5,"[h]:mm")', "12:00"], ['=TEXT(45000.123456,"hh:mm:ss.00")', "02:57:46.60"], ['=TEXT(0.99999,"h:mm")', "23:59"],
    ['=TEXT(0.25,"h:mm a/p")', "6:00 a"], ['=TEXT(45000,"d-mmm-yy")', "15-Mar-23"], ['=TEXT(-1,"yyyy")', "#VALUE!"],
    // text
    ['=TEXT("abc","@")', "abc"], ['=TEXT("abc",";;;""x""@")', "xabc"], ['=TEXT("abc","0.0")', "abc"], ['=TEXT("12.5","0.00")', "12.50"],
    ['=TEXT(TRUE,"0")', "TRUE"],
  ])("%s", (f, want) => expect(calc(f)).toBe(want));
});

describe("inputs Excel rejects", () => {
  it.each([
    ["=NORM.INV(1.5,0,1)", "#NUM!"], ["=NORM.S.INV(0)", "#NUM!"], ["=NORM.DIST(1,0,0,TRUE)", "#NUM!"], ["=LOGNORM.DIST(0,0,1,TRUE)", "#NUM!"],
    ["=BETA.DIST(1.5,2,3,TRUE)", "#NUM!"], ["=BETA.DIST(2,8,10,TRUE,1,3)", 0.6854705810546875], ["=EXPON.DIST(-1,1,TRUE)", "#NUM!"],
    ["=WEIBULL.DIST(1,0,1,TRUE)", "#NUM!"], ["=BINOM.DIST(6,5,0.5,TRUE)", "#NUM!"], ["=CONFIDENCE.NORM(1.5,1,10)", "#NUM!"],
    ["=GAMMA.INV(1,2,3)", "#NUM!"], ["=HARMEAN(1,-1)", "#NUM!"], ["=GEOMEAN(2,0)", "#NUM!"], ["=GCD(-4,2)", "#NUM!"],
    ["=BITAND(0.5,1)", "#NUM!"], ["=BITLSHIFT(1,54)", "#NUM!"], ["=CHAR(0)", "#VALUE!"], ["=CHAR(256)", "#VALUE!"],
    ["=ROMAN(4000)", "#VALUE!"], ['=REPT("a",-1)', "#VALUE!"], ['=REPLACE("abc",0,1,"x")', "#VALUE!"], ["=BASE(-1,2)", "#NUM!"],
    ['=DECIMAL("19",8)', "#NUM!"], ["=PPMT(0.1,5,4,100)", "#NUM!"], ["=CUMIPMT(0.1,10,100,5,3,0)", "#NUM!"],
    ["=MODE.MULT(1,2,3)", "#N/A"], ["=PERCENTRANK.INC({1,2,3},5)", "#N/A"], ["=PROB({1,2},{0.5,0.6},1)", "#NUM!"],
    ["=VAR.S(5)", "#DIV/0!"], ["=STDEV.P()", "#VALUE!"], ['=VALUE(">2")', "#VALUE!"], ["=RANK.EQ(9,{1,2,3})", "#N/A"],
    ['=ISEVEN("x")', "#VALUE!"], ["=ISEVEN(TRUE)", "#VALUE!"], ["=QUOTIENT(TRUE,1)", "#VALUE!"], ["=ABS(TRUE)", 1],
    ['=NORM.S.DIST(1,"x")', "#VALUE!"], ['=AND("x")', "#VALUE!"], ['=AND("true",1)', true], ['=XOR("10")', "#VALUE!"],
    ["=IFS(TRUE,1,FALSE)", "#VALUE!"], ["=COUNTIF(3,3)", "#VALUE!"], ["=SUMIFS(1,2,3)", "#VALUE!"], ["=MATCH(1,{1,2;3,4},0)", "#N/A"],
    ["=T.TEST({1,2,3},{2,3,4},3,1)", "#NUM!"], ["=MUNIT(2000)", "#NUM!"], ['=REPT("ab",20000)', "#VALUE!"],
    ["=IMPRODUCT(2)", "2"], ['=IMSUM("1+i","2","3i")', "3+4i"], ["=IMLOG2(100)", "6.64385618977472"],
  ])("%s", (f, want) => {
    const v = calc(f);
    if (typeof want === "number") expect(v).toBeCloseTo(want, 12);
    else expect(v).toBe(want);
  });
  it("nested ToolPak calls evaluate each argument once (not 2^depth times)", () => {
    const f = Array.from({ length: 20 }).reduce<string>((x) => `QUOTIENT(${x}+7,1)`, "1");
    const t = performance.now();
    expect(calc(`=${f}`)).toBe(141);
    expect(performance.now() - t).toBeLessThan(500); // twice per level was about a second at this depth
  });
  it("COUNTIFS and the rest test cells as COUNTIF does", () => {
    const d = { ...column("A", [1, 2.5, 3, 4, 10, -2]), B1: "3", B3: "x", B4: "TRUE", B5: "7", B6: "1" };
    expect(calc('=COUNTIFS(B1:B6,"<5")', d)).toBe(2); // not TRUE, not the blank
    expect(calc('=COUNTIFS(B1:B6,"")', d)).toBe(1);
    expect(calc('=SUMIFS(A1:A6,B1:B6,"")', d)).toBe(2.5);
    expect(calc('=AVERAGEIFS(A1:A6,B1:B6,"<>x")', d)).toBeCloseTo(3.1, 12);
    expect(calc('=MAXIFS(A1:A6,B1:B6,"<8")', d)).toBe(10);
    expect(calc('=COUNTIFS(A1:A6,">1",B1:B6,"<5")', d)).toBe(0);
    expect(calc('=COUNTIFS(A1:A6,">1",B1:B3,"<5")', d)).toBe("#VALUE!"); // not the same size
    expect(calc('=CONCATENATE("a",A1:A2)', d)).toBe("a1"); // one value an argument: the range's first cell here
  });
  it("to full precision", () => {
    expect(calc("=GAMMA(1.5)")).toBeCloseTo(Math.sqrt(Math.PI) / 2, 14);
    expect(calc("=T.DIST(0,5,TRUE)")).toBeCloseTo(0.5, 14); // was 0.5000000028
    expect(calc("=BESSELJ(1,0)")).toBeCloseTo(0.7651976865579666, 15);
    expect(calc("=BESSELY(2.5,1)")).toBeCloseTo(0.1459181379667858, 14);
    expect(calc("=F.INV(0.01,6,4)")).toBeCloseTo(0.10930991412457844, 14);
    // BESSELI and BESSELK as Excel's approximations give them: its examples, to the 9 digits shown.
    expect(calc("=BESSELK(1.5,1)")).toBeCloseTo(0.277387804, 9);
    expect(calc("=BESSELI(1.5,1)")).toBeCloseTo(0.981666428, 9);
  });
});

describe("functions in array mode, cell by cell (worked out as Excel does it)", () => {
  // As the oracle's sheet: numbers, a blank, text and TRUE; text keys; dates.
  const d = {
    ...column("A", [1, 2.5, 3, 4, 10, -2]),
    ...column("C", [2, 4, 6, 8, 10, 12]),
    ...column("D", ["a", "b", "c", "a", "b", "c"]),
    ...column("E", [0.1, 0.2, 0.3, 0.25, 0.15, 0.05]),
    B1: "3", B3: "x", B4: "TRUE", B5: "7", B6: "1",
  };
  it.each([
    ["=SUMPRODUCT(ISNUMBER(B1:B6)*1)", 3],
    ["=SUMPRODUCT(ISTEXT(B1:B6)*1)", 1],
    ["=SUMPRODUCT(ISBLANK(B1:B6)*1)", 1],
    ["=SUMPRODUCT(--NOT(ISNUMBER(B1:B6)))", 3],
    ["=SUMPRODUCT(--ISERROR(B1:B6*1))", 1],
    ["=SUMPRODUCT(IF(ISNUMBER(B1:B6),B1:B6,0))", 11],
    ["=SUMPRODUCT(IF(A1:A6>{2,3},1,0))", 6], // 6 by 2
    ["=SUMPRODUCT(ROUND(E1:E6*10,0))", 12],
    ["=SUMPRODUCT(MOD(C1:C6,4))", 6],
    ['=SUMPRODUCT(--(TEXT(A1:A6,"0")="3"))', 2],
    ["=SUMPRODUCT(N(+A1:A6))", 18.5],
    ['=SUMPRODUCT(ISNUMBER(SEARCH("b",D1:D6))*1)', 2],
    ['=SUMPRODUCT(SWITCH(D1:D6,"a",1,"b",2,0))', 6],
    ["=SUMPRODUCT(IFS(A1:A6>3,1,TRUE,0))", 2],
    ["=SUMPRODUCT(COUNTIF(D1:D6,D1:D6))", 12],
    ["=SUMPRODUCT(1/COUNTIF(D1:D6,D1:D6))", 3], // how many different
    ["=SUMPRODUCT(VLOOKUP(D1:D3,D1:E6,2,FALSE))", 0.6],
    ["=SUMPRODUCT(MATCH(D1:D6,D1:D6,0))", 12],
    ["=SUMPRODUCT(XLOOKUP(D1:D3,D1:D6,C1:C6))", 12],
    ["=SUMPRODUCT(INDEX(C1:C6,{1,3,5}))", 18],
    ["=SUMPRODUCT(CHOOSE({1,2},A1:A6,C1:C6))", 60.5], // A beside C
    ["=SUMPRODUCT(MAX(A1:A6))", 10], // a range where a range goes: as it was
    ["=SUMPRODUCT(AND(A1:A6>0))", 0],
    ["=ROWS(FILTER(A1:A6,ISNUMBER(B1:B6)))", 3],
    ["=SUM(FILTER(C1:C6,ISODD(C1:C6/2)))", 18],
    ["=SUM(BYROW(A1:C2,LAMBDA(r,SUM(ISNUMBER(r)*1))))", 5], // 3 numbers, then 2 (B2 is blank)
    ["=SUM(ARRAYFORMULA(LEN(D1:D6)&\"\"))", 0], // SUM skips text
    ["=ROWS(ARRAYFORMULA(ISNUMBER(B1:B6)))", 6],
    ["=INDEX(ARRAYFORMULA(ISNUMBER(B1:B6)),3,1)", false],
    ["=INDEX(ARRAYFORMULA(IF({1,0;0,1},\"y\",\"n\")),2,2)", "y"],
    ["=INDEX(ARRAYFORMULA(MID(\"abc\",{1;2;3},1)),3,1)", "c"],
    ['=INDEX(ARRAYFORMULA(MID("abcd",{1;2;3},{1;2})),2,1)', "bc"],
    ['=INDEX(ARRAYFORMULA(MID("abcd",{1;2;3},{1;2})),3,1)', "#N/A"], // past the shorter one's edge
  ])("%s", (f, want) => {
    const v = calc(f, d);
    if (typeof want === "number") expect(v).toBeCloseTo(want, 9);
    else expect(v).toBe(want);
  });
  it("outside array mode, a range where one value goes still reads one cell", () => {
    expect(calc("=ISNUMBER(B3:B4)", d)).toBe(false); // B3 is "x": the first cell, on a scratch sheet here
    expect(calc("=SUMPRODUCT(ISNUMBER(B1:B6))", d)).toBe(0); // TRUE/FALSE aren't summed, as in Excel
  });
});

describe("LET and LAMBDA", () => {
  it.each([
    ["=LET(x,5,SUM(x,1))", 6],
    ["=LET(x,1,y,x+1,x*10+y)", 12], // a value can use the names before it
    ['=LET(filterCriteria,"Fred",filterCriteria&"!")', "Fred!"],
    ["=LET(x,2,LET(x,3,x)+x)", 5], // the inner x shadows the outer
    ["=LET(X,4,x)", 4], // names ignore case
    ["=LET(x,1)", "#VALUE!"],
    ["=LET(A1,1,A1)", "#NAME?"],
    ["=LAMBDA(x,y,x*y)(3,4)", 12],
    ["=LAMBDA(x,x)", "#CALC!"], // uncalled
    ["=LAMBDA(temp,(5/9)*(temp-32))(104)", 40],
    ["=LET(f,LAMBDA(x,x*2),f(21))", 42],
    ["=LET(n,10,add,LAMBDA(x,x+n),LET(n,1,add(1)))", 11], // n where the LAMBDA was made
    ["=LAMBDA(x,y,IF(ISOMITTED(y),x,x+y))(5)", 5],
    ["=LAMBDA(x,y,IF(ISOMITTED(y),x,x+y))(5,)", 5],
    ["=LAMBDA(x,y,IF(ISOMITTED(y),x,x+y))(5,2)", 7],
    ["=LAMBDA(x,x)(1,2)", "#VALUE!"],
    ["=LAMBDA(x,x,x)(1)", "#VALUE!"],
    ["=ISOMITTED(1)", false],
    ["=LET(f,5,f(1))", "#NAME?"], // not a LAMBDA, and no function F
    ["=LET(sum,5,SUM(sum,1))", 6], // a name may share a function's
    // Recursion by passing a LAMBDA to itself.
    ["=LET(fact,LAMBDA(self,n,IF(n<=1,1,n*self(self,n-1))),fact(fact,5))", 120],
    ["=LET(loop,LAMBDA(self,self(self)),loop(loop))", "#NUM!"],
    // The functions that take a LAMBDA.
    ["=SUM(MAP({1,2;3,4},LAMBDA(x,x*x)))", 30],
    ["=INDEX(MAP({1,2,3},{10,20,30},LAMBDA(a,b,a+b)),1,3)", 33],
    ["=MAP({1,2},LAMBDA(a,b,a))", "#VALUE!"], // two parameters, one array
    ["=REDUCE(0,{1,2,3,4},LAMBDA(acc,v,acc+v*v))", 30],
    ["=REDUCE(,{1,2,3},LAMBDA(a,v,a+v))", 6],
    ['=REDUCE("",{"a","b"},LAMBDA(a,v,a&v))', "ab"],
    ["=INDEX(SCAN(0,{1,2,3},LAMBDA(a,v,a+v)),1,3)", 6],
    ['=INDEX(SCAN("",{"a","b","c"},LAMBDA(a,v,a&v)),1,2)', "ab"],
    ["=INDEX(BYROW({1,2;3,4},LAMBDA(r,SUM(r))),2,1)", 7],
    ["=INDEX(BYCOL({1,2;3,4},LAMBDA(c,MAX(c))),1,2)", 4],
    ["=BYROW({1,2;3,4},LAMBDA(r,r))", "#CALC!"], // an array where one value goes
    ["=INDEX(MAKEARRAY(3,3,LAMBDA(r,c,r*c)),2,3)", 6],
    ["=ROWS(MAKEARRAY(4,2,LAMBDA(r,c,0)))", 4],
    ["=MAKEARRAY(0,2,LAMBDA(r,c,0))", "#VALUE!"],
  ])("%s", (f, want) => {
    const v = calc(f);
    if (typeof want === "number") expect(v).toBeCloseTo(want, 9);
    else expect(v).toBe(want);
  });
  it("a name for a range stays a reference, read from the cells", () => {
    const d = column("A", [1, 2, 3]);
    expect(calc("=LET(r,A1:A3,SUM(r)*ROWS(r))", d)).toBe(18);
    expect(calc("=LET(r,A2,ROW(r))", d)).toBe(2);
    expect(calc("=LAMBDA(r,COUNTIF(r,\">1\"))(A1:A3)", d)).toBe(2);
    expect(calc("=SUM(MAP(A1:A3,LAMBDA(x,x*10)))", d)).toBe(60);
    expect(calc("=SUM(MAP(A1:A3*2,LAMBDA(x,x)))", d)).toBe(12); // in array mode
  });
  it("formulas with them render as typed", () => {
    expect(moveFormula("=LAMBDA(x, x+1)(5)", 0, 0)).toBe("=LAMBDA(x, x+1)(5)");
    expect(moveFormula("=LET(f, LAMBDA(x, x*2), f(A1))", 1, 0)).toBe("=LET(f, LAMBDA(x, x*2), F(A2))"); // calls are written upper case
    expect(moveFormula("=(A1)(2)", 0, 0)).toBe("=(A1)(2)");
  });
});

describe("text, arrays and lookups (Excel's examples)", () => {
  const hood = "Red riding hood's, red hood";
  it.each([
    [`=TEXTBEFORE("${hood}","hood")`, "Red riding "],
    [`=TEXTBEFORE("${hood}","red",2,1)`, "Red riding hood's, "], // match_mode 1: any case
    [`=TEXTBEFORE("${hood}","")`, ""],
    [`=TEXTAFTER("${hood}","hood")`, "'s, red hood"],
    [`=TEXTAFTER("${hood}","HOOD",,1)`, "'s, red hood"],
    [`=TEXTAFTER("${hood}","red",2,1)`, " hood"],
    [`=TEXTAFTER("${hood}","basket",,,,"none")`, "none"],
    [`=TEXTAFTER("${hood}","basket")`, "#N/A"],
    [`=TEXTBEFORE("a-b","-",2,,1)`, "a-b"], // match_end: the end counts as one more
    ['=REGEXTEST("Alpha","^[A-Z]")', true],
    ['=REGEXTEST("alpha","^[A-Z]")', false],
    ['=REGEXTEST("alpha","^[A-Z]",1)', true],
    ['=REGEXREPLACE("Sonia Bryant","([A-Z][a-z]+) ([A-Z][a-z]+)","$2, $1")', "Bryant, Sonia"],
    ['=REGEXREPLACE("a1b2c3","[0-9]","#",2)', "a1b#c3"],
    ['=REGEXREPLACE("a1b2c3","[0-9]","#",-1)', "a1b2c#"],
    ['=REGEXEXTRACT("DylanWilliams","[A-Z][a-z]+")', "Dylan"],
    ['=INDEX(REGEXEXTRACT("DylanWilliams","[A-Z][a-z]+",1),1,2)', "Williams"],
    ['=REGEXEXTRACT("abc","[0-9]")', "#N/A"],
    ['=VALUETOTEXT("abc",1)', '"abc"'],
    ['=VALUETOTEXT(12.5)', "12.5"],
    ['=ENCODEURL("http://contoso.sharepoint.com/Finance/Profit and Loss Statement.xlsx")', "http%3A%2F%2Fcontoso.sharepoint.com%2FFinance%2FProfit%20and%20Loss%20Statement.xlsx"],
    ['=HYPERLINK("http://example.com","Example")', "Example"],
    ["=ADDRESS(2,3)", "$C$2"],
    ["=ADDRESS(2,3,2)", "C$2"],
    ["=ADDRESS(2,3,2,FALSE)", "R2C[3]"],
    ['=ADDRESS(2,3,1,FALSE,"[Book1]Sheet1")', "'[Book1]Sheet1'!R2C3"],
    ['=ADDRESS(2,3,1,FALSE,"EXCEL SHEET")', "'EXCEL SHEET'!R2C3"],
    ["=MDETERM({1,3,8,5;1,3,6,1;1,1,1,0;7,3,10,2})", 88],
    ["=ERFC.PRECISE(1)", 0.157299207],
  ])("%s", (f, want) => {
    const v = calc(f);
    if (typeof want === "number") expect(v).toBeCloseTo(want, 6);
    else expect(v).toBe(want);
  });
  it("TEXTSPLIT into rows and columns, padding short rows", () => {
    expect(calc('=COLUMNS(TEXTSPLIT("Dakota Lennon Sanchez"," "))')).toBe(3);
    expect(calc('=INDEX(TEXTSPLIT("1,2,3;4,5,6",",",";"),2,3)')).toBe("6");
    expect(calc('=INDEX(TEXTSPLIT("a,b;c",",",";"),2,2)')).toBe("#N/A");
    expect(calc('=INDEX(TEXTSPLIT("a,b;c",",",";",,,"-"),2,2)')).toBe("-");
    expect(calc('=COLUMNS(TEXTSPLIT("a,,b",","))')).toBe(3);
    expect(calc('=COLUMNS(TEXTSPLIT("a,,b",",",,TRUE))')).toBe(2);
    expect(calc('=COLUMNS(TEXTSPLIT("a,b-c",{",","-"}))')).toBe(3); // any of several delimiters
  });
  it("wildcards in criteria and exact lookups", () => {
    const d = column("D", ["apple", "banana", "blueberry", "*star", "cherry"]);
    expect(calc('=COUNTIF(D1:D5,"b*")', d)).toBe(2);
    expect(calc('=COUNTIF(D1:D5,"?pple")', d)).toBe(1);
    expect(calc('=COUNTIF(D1:D5,"<>b*")', d)).toBe(3);
    expect(calc('=COUNTIF(D1:D5,"~**")', d)).toBe(1);
    expect(calc('=MATCH("bl*",D1:D5,0)', d)).toBe(3);
    expect(calc('=VLOOKUP("ch?rry",D1:D5,1,FALSE)', d)).toBe("cherry");
    expect(calc('=XMATCH("bl*",D1:D5)', d)).toBe("#N/A"); // XMATCH wants match_mode 2 for wildcards
    expect(calc('=XMATCH("bl*",D1:D5,2)', d)).toBe(3);
  });
  it("XLOOKUP and XMATCH: next smaller and larger, from the end, whole rows", () => {
    const d = { ...column("A", [10, 20, 30, 20]), ...column("B", ["a", "b", "c", "d"]), ...column("C", [1, 2, 3, 4]) };
    expect(calc("=XLOOKUP(25,A1:A4,B1:B4,,-1)", d)).toBe("b");
    expect(calc("=XLOOKUP(25,A1:A4,B1:B4,,1)", d)).toBe("c");
    expect(calc("=XLOOKUP(20,A1:A4,B1:B4,,0,-1)", d)).toBe("d");
    expect(calc("=XLOOKUP(99,A1:A4,B1:B4)", d)).toBe("#N/A");
    expect(calc("=INDEX(XLOOKUP(30,A1:A4,B1:C4),1,2)", d)).toBe(3); // the row: B3:C3
    expect(calc("=XMATCH(20,A1:A4,0,-1)", d)).toBe(4);
  });
  it("SORTBY, TOCOL, WRAPROWS, MINVERSE, PERCENTOF, TRIMRANGE", () => {
    const d = { ...column("A", ["x", "y", "z", "w"]), ...column("B", [3, 1, 2, 1]) };
    expect(calc("=INDEX(SORTBY(A1:A4,B1:B4),1,1)", d)).toBe("y"); // ties keep their order
    expect(calc("=INDEX(SORTBY(A1:A4,B1:B4),2,1)", d)).toBe("w");
    expect(calc("=INDEX(SORTBY(A1:A4,B1:B4,-1),1,1)", d)).toBe("x");
    expect(calc("=INDEX(TOCOL(A1:B2),2,1)", d)).toBe(3);
    expect(calc("=INDEX(TOCOL(A1:B2,,TRUE),2,1)", d)).toBe("y");
    expect(calc("=COLUMNS(TOROW(A1:B4))", d)).toBe(8);
    expect(calc("=ROWS(WRAPROWS(A1:A4,3))", d)).toBe(2);
    expect(calc("=INDEX(WRAPROWS(A1:A4,3),2,2)", d)).toBe("#N/A");
    expect(calc("=INDEX(WRAPCOLS(A1:A4,3),1,2)", d)).toBe("w");
    expect(calc("=INDEX(MINVERSE({4,-1;2,0}),1,2)")).toBeCloseTo(0.5, 12);
    expect(calc("=INDEX(MINVERSE({4,-1;2,0}),2,2)")).toBeCloseTo(2, 12);
    expect(calc("=MINVERSE({1,2;2,4})")).toBe("#NUM!");
    expect(calc("=PERCENTOF(B1:B2,B1:B4)", d)).toBeCloseTo(4 / 7, 12);
    expect(calc("=ROWS(TRIMRANGE(A1:B9))", d)).toBe(4);
  });
  it("SUMIF reads a smaller sum range in the criteria range's shape, from its top-left cell", () => {
    const d = { ...column("A", [1, 5, 9]), ...column("C", [10, 20, 30]) };
    expect(calc('=SUMIF(A1:A3,">2",C1)', d)).toBe(50);
    expect(calc('=AVERAGEIF(A1:A3,">2",C1:C2)', d)).toBe(25);
  });
  it("the newer names", () => {
    const d = { ...column("A", [6, 7, 9, 15, 21]), ...column("B", [20, 28, 31, 38, 40]) };
    expect(calc("=FORECAST.LINEAR(30,A1:A5,B1:B5)", d)).toBeCloseTo(10.60725309, 7);
    expect(calc("=PERCENTRANK(A1:A5,9)", d)).toBe(0.5);
  });
});

describe("arguments left out between commas", () => {
  const d = { ...column("A", [1, 9, 5, 7]), ...column("B", [0, 4, 2, 3]), ...column("C", [30, 10, 20, 40]) };
  it.each([
    // Most functions read one as a blank: 0, FALSE or "".
    ["=VLOOKUP(5,A1:A4,1,)", 5], // FALSE: an exact match
    ["=MATCH(7,A1:A4,)", 4], // 0: an exact match
    ["=PV(0.1,10,-100,,1)", 675.9023816],
    ['=CONCATENATE("a",,"b")', "ab"],
    ["=ROUND(2.5,)", 3],
    ["=COUNT(1,,2)", 3],
    ["=SUMSQ(,)", 0],
    ["=AND(TRUE,)", false],
    ["=OR(FALSE,,TRUE)", true],
    // The newer functions take their defaults.
    ["=INDEX(SEQUENCE(3,,10),3,1)", 12],
    ["=INDEX(LINEST(A1:A4,B1:B4,,TRUE),3,1)", 1], // const TRUE, then the statistics: r squared
    ["=INDEX(SORT(C1:C4,,-1),1,1)", 40],
    ["=ROWS(TAKE(A1:B4,,1))", 4],
    ["=COLUMNS(TAKE(A1:B4,,1))", 1],
    ["=NETWORKDAYS.INTL(DATE(2026,11,2),DATE(2026,11,13),,)", 10],
    ['=XLOOKUP(99,A1:A4,C1:C4,)', "#N/A"],
    ["=CEILING.MATH(4.5,,)", 5],
  ])("%s", (f, want) => {
    const v = calc(f, d);
    if (typeof want === "number") expect(v).toBeCloseTo(want, 6);
    else expect(v).toBe(want);
  });
});

describe("what the range checks found", () => {
  const grid = { A1: "1", B1: "3", C1: "2", A2: "2.5", C2: "4", A3: "3", B3: "x", C3: "6" };
  it.each([
    ["=COUNTIF(A1:C3,2)", 1], // every column of the range, not just the first
    ['=COUNTIF(A1:C3,">2")', 5],
    ["=SUMIF(A1:C3,\">2\")", 18.5],
    ["=AVERAGEIF(A1:C3,\">2\")", 3.7],
    ["=AVERAGEIF(A1:A3,\">2\",C1:C3)", 5],
    ["=INDEX(A1:C3,2,0)", 2.5], // a whole row: its first cell shows
    ["=SUM(INDEX(A1:C3,0,3))", 12], // a whole column
    ["=INDEX(A1:A3,3,0)", 3],
    ["=SUBTOTAL(1,A1:C3)", 21.5 / 7],
    ["=SUBTOTAL(9,A1:C3)", 21.5],
    ["=SUBTOTAL(109,A1:C3)", 21.5],
    ["=RATE(4*12,-200,8000)", 0.00770147],
    ['=GAMMALN.PRECISE("4.5")', 2.453736571],
  ])("%s", (f, want) => expect(calc(f, grid)).toBeCloseTo(want, 6));
  it.each([
    ['=PROPER("this is a TITLE")', "This Is A Title"],
    ['=PROPER("2-way street")', "2-Way Street"],
    ['=PROPER("1+i")', "1+I"],
    ['=REPT("ab","2.5")', "abab"],
    ["=BIN2DEC(Z8)", 0], // a blank
  ])("%s", (f, want) => expect(calc(f)).toBe(want));
  it("CHISQ.TEST, Excel's example", () => {
    const cells = { A1: "58", B1: "35", A2: "11", B2: "25", A3: "10", B3: "23", C1: "45.35", D1: "47.65", C2: "17.56", D2: "18.44", C3: "16.09", D3: "16.91" };
    expect(calc("=CHISQ.TEST(A1:B3,C1:D3)", cells)).toBeCloseTo(0.0003082, 7);
  });
});
