// Excel's documented examples for the functions written to replace formula.js's, and the limits
// that keep a formula from running for minutes. Arrays are read in full here.

import { describe, expect, it } from "vitest";
import { Engine } from "./engine.ts";
import { Workbook } from "./model.ts";
import { isArray, isErr, type Scalar } from "./values.ts";

const show = (v: Scalar) => (isErr(v) ? v.code : v);
/** A formula's value over cells (rows from A1): an array as its rows. */
function calc(formula: string, rows: (string | number)[][] = []): unknown {
  const wb = new Workbook();
  const s = wb.addSheet("Scratch", "root", "scratch");
  const e = new Engine(wb);
  e.batch(() => {
    rows.forEach((r, i) => r.forEach((x, j) => x !== "" && e.setAt(s, i + 1, j + 1, String(x))));
    e.set(s, "Z1", `=LET(x,${formula.slice(1)},IF(ROWS(x)*COLUMNS(x)>1,ARRAYTOTEXT(x,1),x))`);
  });
  const v = e.get(s, "Z1");
  return isArray(v) ? v.rows.map((r) => r.map(show)) : show(v as Scalar);
}
const down = (...xs: (string | number)[]) => xs.map((x) => [x]);
/** To as many digits as the example gives. */
const near = (got: unknown, want: number) => expect(Math.abs((got as number) / want - 1), `${got} for ${want}`).toBeLessThan(2e-6);

describe("database functions (Excel's example)", () => {
  const db = [
    ["Tree", "Height", "Age", "Yield", "Profit", "Height"], ["=\"=Apple\"", ">10", "", "", "", "<16"], ["=\"=Pear\"", ">12"], [],
    ["Tree", "Height", "Age", "Yield", "Profit"], ["Apple", 18, 20, 14, 105], ["Pear", 12, 12, 10, 96], ["Cherry", 13, 14, 9, 105],
    ["Apple", 14, 15, 10, 75], ["Pear", 9, 8, 8, 76.8], ["Apple", 8, 9, 6, 45],
  ];
  it.each([
    ['=DSUM(A5:E11,"Profit",A1:A2)', 225],
    ['=DSUM(A5:E11,"Profit",A1:F3)', 75],
    ['=DCOUNT(A5:E11,"Age",A1:F2)', 1],
    ['=DCOUNTA(A5:E11,"Profit",A1:F2)', 1],
    ['=DCOUNT(A5:E11,,A1:A2)', 3],
    ['=DMAX(A5:E11,"Profit",A1:A3)', 105],
    ['=DMIN(A5:E11,"Profit",A1:B2)', 75],
    ['=DPRODUCT(A5:E11,"Yield",A1:B2)', 140],
    ['=DAVERAGE(A5:E11,"Yield",A1:B2)', 12],
    ["=DAVERAGE(A5:E11,3,A5:E11)", 13],
    ['=DGET(A5:E11,"Yield",A1:A3)', "#NUM!"],
    ['=DGET(A5:E11,"Yield",A1:F2)', 10],
    ['=DGET(A5:E11,"Yield",A1:B1)', "#VALUE!"],
    ['=DSUM(A5:E11,"Nothing",A1:A2)', "#VALUE!"],
    ['=DSTDEV(A5:E11,"Yield",A1:A1)', "#VALUE!"],
  ])("%s", (f, want) => expect(calc(f, db)).toBe(want));
  it("deviations", () => {
    near(calc('=DSTDEV(A5:E11,"Yield",A1:A3)', db), 2.966479);
    near(calc('=DSTDEVP(A5:E11,"Yield",A1:A3)', db), 2.6532998);
    near(calc('=DVAR(A5:E11,"Yield",A1:A3)', db), 8.8);
    near(calc('=DVARP(A5:E11,"Yield",A1:A3)', db), 7.04);
  });
  it("plain text is what a cell starts with, as in Excel's criteria", () => {
    expect(calc('=DCOUNTA(A1:A4,1,C1:C2)', [["Name", "", "Name"], ["Pear", "", "Pe"], ["Peach"], ["Apple"]])).toBe(2);
  });
});

describe("numbers (Excel's examples)", () => {
  it.each<[string, number]>([
    ["=T.TEST({3,4,5,8,9,1,2,4,5},{6,19,3,2,14,4,5,17,1},2,1)", 0.196016],
    ["=KURT(3,4,5,2,3,4,5,6,4,7)", -0.151799637],
    ["=SKEW(3,4,5,2,3,4,5,6,4,7)", 0.359543071],
    ["=SKEW.P(3,4,5,2,3,4,5,6,4,7)", 0.303193339],
    ["=PROB({0,1,2,3},{0.2,0.3,0.1,0.4},2)", 0.1],
    ["=PROB({0,1,2,3},{0.2,0.3,0.1,0.4},1,3)", 0.8],
    ["=PERCENTRANK.EXC({1,2,3,6,6,6,7,8,9},7)", 0.7],
    ["=PERCENTRANK.EXC({1,2,3,6,6,6,7,8,9},5.43)", 0.381],
    ["=PERCENTRANK.EXC({1,2,3,6,6,6,7,8,9},5.43,1)", 0.3],
    ["=PERCENTRANK.INC({13,12,11,8,4,3,2,1,1,1},5)", 0.583],
    ["=GAMMA.DIST(10.00001131,9,2,TRUE)", 0.068094],
    ["=GAMMA.DIST(10.00001131,9,2,FALSE)", 0.032639130],
    ["=GAMMA.INV(0.068094,9,2)", 10.0000112],
    ["=BETA.DIST(2,8,10,TRUE,1,3)", 0.6854706],
    ["=BETA.DIST(2,8,10,FALSE,1,3)", 1.4837646],
    ["=BETA.INV(0.685470581,8,10,1,3)", 2],
    ["=BINOM.INV(6,0.5,0.75)", 4],
    ["=WEIBULL.DIST(105,20,100,TRUE)", 0.929581],
    ["=WEIBULL.DIST(105,20,100,FALSE)", 0.03558886],
    ["=EXPON.DIST(0.2,10,FALSE)", 1.35335283],
    ["=LOGNORM.DIST(4,3.5,1.2,TRUE)", 0.0390836],
    ["=CONFIDENCE.NORM(0.05,2.5,50)", 0.692951912],
    ["=CONFIDENCE.T(0.05,1,50)", 0.284196855],
    ["=STEYX({2,3,9,1,8,7,5},{6,5,11,7,5,4,4})", 3.305719],
    ["=SLOPE({2,3,9,1,8,7,5},{6,5,11,7,5,4,4})", 0.305556],
    ["=FORECAST(30,{6,7,9,15,21},{20,28,31,38,40})", 10.607253],
    ["=COVARIANCE.P({3,2,4,5,6},{9,7,12,15,17})", 5.2],
    ["=CORREL({3,2,4,5,6},{9,7,12,15,17})", 0.997054486],
    ["=DOLLARFR(1.125,32)", 1.04],
    ["=PDURATION(0.025,2000,2200)", 3.8598662],
    ["=RRI(96,10000,11000)", 0.000993307],
    ["=NOMINAL(0.053543,4)", 0.05250032],
    ["=ISPMT(0.1,1,3,8000000)", -533333.3333],
    ["=CONVERT(1,\"lbm\",\"kg\")", 0.45359237],
    ["=CONVERT(68,\"F\",\"C\")", 20],
    ["=CONVERT(CONVERT(100,\"ft\",\"m\"),\"ft\",\"m\")", 9.290304],
    ["=CONVERT(1,\"Mibyte\",\"bit\")", 8388608],
    ["=CONVERT(1,\"km2\",\"m2\")", 1e6],
    // A small probability keeps its digits.
    ["=NORM.S.DIST(-9,TRUE)", 1.12858841e-19],
    ["=CHISQ.DIST.RT(200,2)", 3.720075976e-44],
    ["=F.DIST.RT(10000,2,20)", 9.76562e-31 * (1 / (1 + 1 / 1000)) ** 10 * 1.024e0],
    ["=BITAND(2^40,2^40+1)", 2 ** 40],
    ["=BITLSHIFT(1,31)", 2 ** 31],
    ["=QUOTIENT(1E+21,1)", 1e21],
    ["=ASINH(-1E9)", -21.4164130175],
    ["=LOG(1000)", 3],
    ["=DECIMAL(\"zap\",36)", 45745],
    ["=ARABIC(\"mcmxii\")", 1912],
    ["=AGGREGATE(4,6,A1:A6)", 96],
    ["=AGGREGATE(14,6,A1:A6,3)", 72],
  ])("%s", (f, want) => near(calc(f, down("=1/0", 72, 30, 95, "=SQRT(-1)", 96)), want));
  it("AGGREGATE gives an error it isn't told to leave out", () => expect(calc("=AGGREGATE(4,4,A1:A2)", down("=1/0", 72))).toBe("#DIV/0!"));
  it("BITLSHIFT past 48 bits, and FACT of a negative number, are #NUM!", () => {
    expect(calc("=BITLSHIFT(2^47,1)")).toBe("#NUM!");
    expect(calc("=FACT(-1)")).toBe("#NUM!");
    expect(calc('=CONVERT(2.5,"ft","sec")')).toBe("#N/A");
  });
});

describe("text (Excel's examples)", () => {
  it.each([
    ["=ROMAN(499,0)", "CDXCIX"], ["=ROMAN(499,1)", "LDVLIV"], ["=ROMAN(499,2)", "XDIX"], ["=ROMAN(499,3)", "VDIV"], ["=ROMAN(499,4)", "ID"],
    ['=SUBSTITUTE("Quarter 1, 2011","1","2",3)', "Quarter 1, 2012"], ['=SUBSTITUTE("aba","a","X",1)', "Xba"],
    ['=SEARCH("e","Statements",6)', 7], ['=SEARCH("M?r","Profit Margin")', 8], ['=FIND("M","Miriam McGovern",3)', 8], ['=SEARCH("~*","2*3")', 2],
    ['=UNICODE("😀")', 128512], ["=UNICHAR(128512)", "😀"], ["=CHAR(128)", "€"], ['=CODE("€")', 128],
    ['=TEXTJOIN(",",TRUE,A1:A4)', "a,0,FALSE"], ['=TEXTJOIN(",",FALSE,A1:A4)', "a,,0,FALSE"],
    ["=BASE(15,2,10)", "0000001111"], ["=DEC2HEX(-54)", "FFFFFFFFCA"], ['=VALUE("$1,000")', 1000],
  ])("%s", (f, want) => expect(calc(f, down("a", "", 0, "=FALSE"))).toBe(want));
});

describe("arrays (Excel's examples)", () => {
  const at = [["c", 3, 1], ["a", 10, 2], ["b", 9, ""]];
  it.each([
    ["=SORT(A1:B3)", '{"a",10;"b",9;"c",3}'],
    ["=SORT(A1:B3,2)", '{"c",3;"b",9;"a",10}'],
    ["=SORT(A1:B3,2,-1)", '{"a",10;"b",9;"c",3}'],
    ["=SORT({3,1,2},,,TRUE)", "{1,2,3}"],
    ["=SORT({1,2;1,1;0,5},{1,2},{-1,1})", "{1,1;1,2;0,5}"],
    ["=SORT({TRUE;\"a\";1})", '{1;"a";TRUE}'],
    ["=MODE.MULT(1,2,3,4,3,2,1,2,3,5,6,1)", "{1;2;3}"],
    ["=TREND({1;3;5},{0;1;2},{3;4})", "{7;9}"],
    ["=TREND({1;3;5})", "{1;3;5}"],
    ["=TREND({6;8;13;15},{1,2;2,2;3,3;4,3},{5,4;1,1})", "{20;3}"],
    ["=HSTACK({1;2},3)", "{1,3;2,#N/A}"],
    ["=VSTACK({1,2},3)", "{1,2;3,#N/A}"],
    ["=TAKE({1,2;3,4;5,6},-2,1)", "{3;5}"],
    ["=DROP({1,2;3,4;5,6},1)", "{3,4;5,6}"],
    ["=DROP({1,2},1)", "#CALC!"],
    ["=EXPAND({1,2},2,3,0)", "{1,2,0;0,0,0}"],
    ["=MUNIT(2)", "{1,0;0,1}"],
    ["=TRANSPOSE({1,2;3,4})", "{1,3;2,4}"],
  ])("%s", (f, want) => expect(calc(f, at)).toBe(want));
  it("GROWTH", () => {
    const y = "{33100;47300;69000;102000;150000;220000}";
    near(calc(`=GROWTH(${y},{11;12;13;14;15;16},17)`), 320196.718);
    near(calc(`=INDEX(GROWTH(${y},{11;12;13;14;15;16},{17;18}),2)`), 468536.054);
  });
  it("LINEST loses no digits to x's as large as dates", () => expect(calc("=INDEX(LINEST({1;2;3;4},{45001;45002;45003;45004}),2)")).toBe(-45000));
});

describe("limits, so no formula runs for minutes or fills memory", () => {
  it.each([
    ["=BINOM.INV(1E+6,0.5,0.5)", 5e5], ["=ISNUMBER(BINOM.INV(1E+15,0.5,0.5))", true], ["=POISSON.DIST(1E+9,1E+9,TRUE)", "#NUM!"], ["=CUMIPMT(0.01,1E+12,1,1,1E+12,0)", "#NUM!"], ["=MUNIT(1E+6)", "#NUM!"],
    ["=FACTDOUBLE(1E+9)", "#NUM!"], ['=REPT("ab",1E+9)', "#VALUE!"], ["=LCM(1E+15,1E+15-1)", "#NUM!"], ["=WRAPROWS({1,2},1E+9)", "#NUM!"], ["=SEQUENCE(1E+6,1E+6)", "#NUM!"],
    ["=CHISQ.DIST.RT(1,1E+10)", "#NUM!"], ["=BESSELJ(1,1E+9)", "#NUM!"], ["=COMBIN(1E+9,5E+8)", "#NUM!"],
  ])("%s", (f, want) => {
    const t = performance.now();
    expect(calc(f)).toBe(want);
    expect(performance.now() - t).toBeLessThan(2000);
  });
});

describe("found by comparing with the Rust core", () => {
  const deep = (n: number) => `=${"(".repeat(n)}1${")".repeat(n)}`;
  it.each([
    // Parsing.
    ["=1E+999", "#ERROR!"], [deep(200), 1], [deep(300), "#ERROR!"], ["=1:99999999", "#ERROR!"],
    // Dates stay within 1899-12-30 and 9999-12-31; years below 100 aren't 1900s.
    ["=EDATE(2,-22000)", "#NUM!"], ["=DATE(9999,12,31)", 2958465], ["=DATE(9999,12,32)", "#NUM!"], ["=EDATE(DATE(9999,12,1),1)", "#NUM!"], ["=WORKDAY(DATE(9999,12,30),5)", "#NUM!"], ["=YEAR(3000000)", "#NUM!"],
    // A fraction of many digits.
    ['=TEXT(0.5,"# ????????????/????????????")', expect.stringContaining("1/2")],
    // Payments at rates so high that what's left to pay loses every digit.
    ["=IPMT(5.5,360,1000,100)", -550], ["=ROUND(PPMT(0.1/12,1,24,2000)+IPMT(0.1/12,1,24,2000)-PMT(0.1/12,24,2000),9)", 0], ["=IPMT(0,3,10,100)", 0], ["=IPMT(0.1,1,3,8000,0,1)", 0],
  ])("%s", (f, want) => {
    const wb = new Workbook();
    const s = wb.addSheet("Scratch", "root", "scratch");
    const e = new Engine(wb);
    e.set(s, "A1", f);
    expect(show(e.get(s, "A1"))).toEqual(want);
  });
  it("a blank cell in an array is a blank to MAP and LOOKUP, not past its edge", () => {
    const rows = [[1, 5], ["", ""], [3, ""]];
    expect(calc("=MAP(A1:A3,LAMBDA(x,N(x)))", rows)).toBe("{1;0;3}");
    expect(calc("=N(LOOKUP(3,A1:A3,B1:B3))", rows)).toBe(0);
  });
});
