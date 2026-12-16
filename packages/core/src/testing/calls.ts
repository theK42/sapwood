// Random calls of every function a formula can use, over a small sheet of every kind of value:
// for comparing the Rust core's formulas with this one's (rust.engine.test.ts).

import { LIBRARY_ARITY } from "../formula/library-arity.ts";
import { int, pick, type Gen } from "./edits.ts";

/** The sheet the calls read (D): numbers, text, dates, gaps, TRUE and FALSE, an error. */
export const CALL_ROWS: (string | number | boolean | null)[][] = [
  [1, 10, "apple", "2026-01-05", 0.1, true, 4, 100, "Name", "Count"],
  [2, 20, "Banana", "2026-02-14", 0.2, false, 9, 90, "apple", 3],
  [3, 25, "cherry pie", "2026-03-31", 0.25, true, 2, 80, "pear", 12],
  [4, 15, "apple", "2025-12-31", 0.15, null, 4, 80, "apricot", 7],
  [5, 40, "", "2024-02-29", 0.3, false, 7, 60, "apple", null],
  [null, -5, "12", "1h 30m", 0.05, true, 1, 50, "Apple tart", 1],
  ["x", 0, "é😀b", "45s", -0.5, true, 8, 40, "=apple", ">5"],
  ["=1/0", 3.7, "3.5", "2026-07-04T12:30:00Z", 1.5, false, 4, 30, null, "x"],
];

const NUMBERS = ["0", "1", "2", "3", "4", "5", "6", "10", "12", "36", "100", "255", "1000", "0.5", "0.25", "0.05", "0.9", "1.5", "2.7", "-1", "-2", "-0.5", "-3.7", "1E+3", "1E-9", "1E10", "123456.789"];
const DATES = ["D1", "D2", "D3", "D4", "D5", "D8", "DATE(2026,1,15)", "DATE(2024,2,29)", "DATE(2030,12,31)", "DATE(2000,6,1)", "46000", "45292.75", '"2026-05-05"', "D1:D4"];
const TEXTS = ['"apple"', '"a"', '""', '"Hello, World"', '"a,b;c,d"', '"12"', '"-3.5"', '"1,234.50"', '"50%"', '"é😀b"', '"APPLE*"', '"~*"', '"?a*"', '" two  words "', "C1", "C2", "C3", "C7", "I1"];
const RANGES = ["A1:A5", "A1:A8", "B1:B5", "B1:B8", "C1:C5", "C1:C8", "D1:D5", "E1:E5", "E1:E6", "F1:F5", "G1:G5", "G1:G8", "H1:H5", "A1:B5", "B1:E3", "A1:E1", "B2:E2", "I1:J8", "I1:J2", "I1:I8", "G1:H5", "A:A", "B1", "A6", "A8", "B:B"];
const ARRAYS = ["{1,2,3}", "{1;2;3}", "{3,1,2;6,5,4}", "{1,2;3,4}", "{2,1;1,3}", '{"a","b";"c","d"}', "{1,1,2,2}", "{TRUE,FALSE}", '{"x",1,TRUE}', "{0.1,0.2,0.7}", "{5}", "{1,#N/A,3}"];
const ODD = ["TRUE", "FALSE", "A6", "A8", "#N/A", "", '"x"', "30s", "Z99", "1/0", "Nope!A1", "A1:A5>2", "B1:B5*2"];
const GENERAL = [NUMBERS, NUMBERS, NUMBERS, TEXTS, RANGES, RANGES, ARRAYS, DATES, ODD];

const PROBABILITIES = ["0", "0.01", "0.05", "0.1", "0.25", "0.5", "0.75", "0.95", "0.999", "1", "1E-6", "1E-12"];
const SMALL = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "10", "15", "20", "30", "0.5", "1.5", "2.5", "50", "200"];
const FLAGS = ["TRUE", "FALSE", "0", "1", ""];
const LISTS = ["A1:A5", "B1:B5", "E1:E5", "G1:G5", "H1:H5", "G1:G8", "B1:B8", "{1,2,3,4,5}", "{2;4;4;7;9}", "{0.1;0.4;0.2;0.2;0.1}", "A1:B5", "G1:H5"];
const UNITS = ['"g"', '"lbm"', '"kg"', '"m"', '"km"', '"mi"', '"in"', '"ft"', '"C"', '"F"', '"K"', '"l"', '"gal"', '"m3"', '"cm2"', '"byte"', '"Mibyte"', '"bit"', '"hr"', '"sec"', '"J"', '"cal"', '"kWh"', '"HP"', '"T"', '"mph"', '"kn"', '"psi"', '"Pa"', '"xx"', '"ha"', '"Reau"'];
const FORMATS = ['"0.00"', '"#,##0"', '"0%"', '"yyyy-mm-dd"', '"d mmm yyyy h:mm AM/PM"', '"[h]:mm:ss"', '"0.00E+00"', '"#,##0.00;(#,##0.00);\\"zero\\""', '"@"', '"# ?/?"', '"000000"', '"mmmm"', '"dddd"', '"$#,##0"', '"#.##"', '"General"', '"s.000"'];
const PATTERNS = ['"[a-z]+"', '"a(p+)le"', '"\\d+"', '"^B"', '"(\\w)(\\w)"', '"e$"', '"[^,]+"', '"\\s"', '"("', '"."', '"é"', '"(?i)APPLE"', '"(?<n>p+)"'];
const DIGITS = ['"1010"', '"1111111111"', '"777"', '"7777777777"', '"FF"', '"FFFFFFFFFF"', '"0"', '"12"', '""', '"zz"', "101", "10", "77", "1010", "-5", "255", "511", "512", "-512"];
const COMPLEX = ['"3+4i"', '"1-2i"', '"i"', '"-i"', '"2.5"', "4", '"0"', '"1E3+2j"', '"j"', '"x"', '"-1.5-0.5i"', "COMPLEX(1,2)", '{"1+i","2"}', '"3+4j"'];
const CRITERIA = ['">2"', '"<>3"', '"apple"', '"a*"', '"*e"', '"=apple"', '"<=15"', "3", '""', '"<>"', '"~*"', '">b"', "TRUE", '"TRUE"', '"=#N/A"', '">=2026-02-01"', '"?????"', "A6", '"="'];
const LAMBDAS1 = ["LAMBDA(x,x+1)", "LAMBDA(x,x*x)", "LAMBDA(r,SUM(r))", "LAMBDA(r,MAX(r))", "LAMBDA(x,{1,2})", "LAMBDA(x,y)", "LAMBDA(x,IF(ISNUMBER(x),x,0))", "ABS", "1"];
const LAMBDAS2 = ["LAMBDA(a,b,a+b)", "LAMBDA(a,b,a&b)", "LAMBDA(a,b,MAX(a,b))", "LAMBDA(a,b,a*10+b)", "LAMBDA(a,a)", "LAMBDA(a,b,a-b)"];
const MONEY = ["100", "1000", "-1000", "20000", "99.5", "95", "0", "102.25", "-250"];
const RATES = ["0", "0.05", "0.1", "0.0075", "0.1/12", "-0.02", "1", "0.5"];
const BASES = ["", "0", "1", "2", "3", "4", "5"];
const FREQUENCIES = ["1", "2", "4", "3"];
const TIMES = ["12", "60", "360", "1", "10", "24", "5.5", "0", "-3"];
const FIELDS = ["2", "1", '"Count"', '"name"', '"x"', "", "3"];

/** Better arguments, by place, for functions whose random ones are nearly always refused. */
const ARGS: [RegExp, string[][]][] = [
  [/^(NORM|LOGNORM|LOGINV|NORMINV|CONFIDENCE)/, [[...PROBABILITIES, ...SMALL, "-3", "-9"], SMALL, SMALL, FLAGS]],
  [/^(BETA|GAMMA\.|GAMMAD|GAMMAI|WEIBULL|EXPON)/, [PROBABILITIES.concat(SMALL), SMALL, SMALL, FLAGS, ["", "0", "-1"], ["", "1", "2", "10"]]],
  [/^(BINOM|CRITBINOM|NEGBINOM|HYPGEOM|POISSON)/, [SMALL, [...SMALL, "0.3"], PROBABILITIES.concat(SMALL), [...PROBABILITIES, ...SMALL, ...FLAGS], FLAGS]],
  [/^(CHI|CHISQ|F\.|FDIST|FINV|T\.|TDIST|TINV)/, [[...PROBABILITIES, ...SMALL, "B1:B5"], [...SMALL, "G1:G5"], [...SMALL, ...FLAGS], FLAGS]],
  [/^(T\.TEST|TTEST|F\.TEST|FTEST|CHITEST|CHISQ\.TEST)$/, [LISTS, LISTS, ["1", "2", "3"], ["1", "2", "3"]]],
  [/^(CORREL|RSQ|PEARSON|COVAR|SLOPE|INTERCEPT|STEYX|SUMX|PROB$)/, [LISTS, LISTS, SMALL, SMALL]],
  [/^(LINEST|LOGEST|TREND|GROWTH)$/, [["B1:B5", "G1:G5", "{2,4,7}", "{2;4;7;9}", "A1:B5"], ["A1:A5", "G1:H5", "", "{1,2,3}", "{1;2;3;4}", "A1:B5", "{1,2,3;2,5,4}"], ["", "{6;7}", "{6,7}", "10", "TRUE", "FALSE", "{1;2}"], FLAGS]],
  [/^(FORECAST)/, [SMALL, LISTS, LISTS]],
  [/^(AVE|DEVSQ|GEOMEAN|HARMEAN|KURT|SKEW|MEDIAN|MODE|VAR|STDEV|LARGE|SMALL|PERCENT|QUARTILE|TRIMMEAN|Z|RANK|FREQUENCY)/, [[...LISTS, ...SMALL], [...SMALL, ...PROBABILITIES, ...LISTS], SMALL]],
  [/^D(SUM|PRODUCT|AVERAGE|MAX|MIN|COUNTA?|GET|VARP?|STDEVP?)$/, [["I1:J8", "I1:J8", "A1:B5", "B1"], FIELDS, ['{"Name";"apple"}', '{"Name";"a"}', '{"Count";">2"}', '{"Name","Count";"apple",">2";"pear",""}', '{"name";"=apple"}', '{"Nope";1}', '{"Nope";""}', "I1:J2", "I1:I8", "{1}", '{"Count";"<>3"}']]],
  [/^CONVERT$/, [[...SMALL, "-40", "98.6"], UNITS, UNITS]],
  [/^(BIN|OCT|HEX|DEC2|DECIMAL)/, [DIGITS, ["", "1", "4", "8", "10", "11", "16", "2"]]],
  [/^BIT/, [["1", "5", "13", "255", "281474976710655", "1E14", "-1"], ["0", "1", "3", "8", "40", "-2", "-45", "12"]]],
  [/^(BASE)$/, [["0", "15", "255", "1E10", "123456789"], ["2", "8", "16", "36", "37"], ["", "4", "12"]]],
  [/^ROMAN$/, [["0", "4", "9", "499", "1999", "3999", "45", "999", "3999.5", "4000"], ["", "0", "1", "2", "3", "4", "TRUE", "FALSE", "5"]]],
  [/^ARABIC$/, [['"MCMXCIX"', '"ID"', '"-XIV"', '"iv"', '""', '"IIX"', '"ABC"', '"-"']]],
  [/^IM|^COMPLEX/, [COMPLEX, [...COMPLEX, "2", "-1", "0.5"], COMPLEX]],
  [/^COMPLEX$/, [NUMBERS, NUMBERS, ['""', '"i"', '"j"', '"k"', ""]]],
  [/^(PV|FV|PMT|NPER|RATE|IPMT|PPMT|CUM)/, [RATES.concat(TIMES), [...TIMES, "-100"], [...MONEY, ...TIMES], [...MONEY, "1", "3"], [...MONEY, "1", "5", ""], ["", "0", "1"]]],
  [/^(CUMIPMT|CUMPRINC)$/, [RATES, TIMES, MONEY, ["1", "2", "5"], ["3", "12", "5"], ["0", "1", "1.5"]]],
  [/^(NPV|IRR|MIRR)$/, [["0.1", "{-100,30,40,50}", "B1:B5", "{-5;1;9}"], ["{-100,30,40,50}", "B1:B5", "0.1", "0.05", ""], ["0.1", "0.12", "50"]]],
  [/^X(NPV|IRR)$/, [["0.1", "{-100;30;40;50}"], ["{-100;30;40;50}", "D1:D4", "{-100;30;40}"], ["D1:D4", "0.2", ""]]],
  [/^(SLN|SYD|DB|DDB|VDB|RRI|PDURATION|ISPMT|EFFECT|NOMINAL|DOLLAR)/, [["1000", "10000", "0.05", "1.02", "5"], ["100", "0", "4", "16", "1000"], ["5", "10", "2000"], ["1", "2", "5", "0.5"], ["", "2", "6", "1.5"], ["", "2", "1.5"], FLAGS]],
  [/^(COUP)/, [["D1", "D2", "DATE(2026,2,15)"], ["DATE(2030,11,15)", "DATE(2027,8,31)", "D1"], FREQUENCIES, BASES]],
  [/^(PRICE|YIELD)$/, [["D1", "D2", "DATE(2026,2,15)"], ["DATE(2030,11,15)", "DATE(2026,8,31)", "D1"], RATES, ["0.06", "95", "101", "0"], ["100", "105"], FREQUENCIES, BASES]],
  [/^M?DURATION$/, [["D1", "D2"], ["DATE(2030,11,15)", "DATE(2026,8,31)"], RATES, RATES, FREQUENCIES, BASES]],
  [/^ACCRINT$/, [["D1", "D4"], ["D2", "D3"], ["D3", "DATE(2027,1,1)"], RATES, MONEY, FREQUENCIES, BASES, FLAGS]],
  [/^(ACCRINTM|DISC|INTRATE|RECEIVED|PRICEDISC|YIELDDISC)$/, [["D1", "D4"], ["D2", "DATE(2027,1,1)"], ["0.05", "97", "1000"], ["100", "0.04", "1020"], BASES]],
  [/^(PRICEMAT|YIELDMAT)$/, [["D2", "D3"], ["DATE(2027,1,1)", "DATE(2026,12,1)"], ["D1", "D4"], RATES, ["0.05", "99", "100"], BASES]],
  [/^TBILL/, [["D1", "D2"], ["D3", "DATE(2026,8,1)", "DATE(2028,1,1)"], ["0.05", "98", "0.09"]]],
  [/^(DATE|TIME)$/, [["2026", "1999", "0", "99", "1900", "23", "9999", "-1"], ["1", "12", "13", "0", "-5", "45"], ["1", "31", "0", "-40", "60.5"]]],
  [/^(DAYS|DATEDIF|NETWORKDAYS|WORKDAY|YEARFRAC|EDATE|EOMONTH|YEAR|MONTH|DAY|HOUR|MINUTE|SECOND|WEEK|ISOWEEK)/, [DATES, [...DATES, "1", "-1", "13", "2", "11", "21", "30"], ['"d"', '"m"', '"y"', '"ym"', '"md"', '"yd"', "0", "1", "2", "3", "4", "11", '"0000011"', "D1:D4", ""], ["D1:D4", "", "D2"]]],
  [/^(DATEVALUE|TIMEVALUE)$/, [['"2026-05-05"', '"12:30"', '"6:45 PM"', '"2026-05-05T06:00:00Z"', '"x"', "D1", '"1h"', '"23:59:59.5"']]],
  [/^TEXT$/, [["1234.567", "0", "-0.5", "D1", "D8", "D6", '"abc"', "TRUE", "0.126", "1E10", "-1234.5", "1.5"], FORMATS]],
  [/^(FIXED|DOLLAR|NUMBERVALUE)$/, [["1234.567", "-0.5", '"1.234,5"', '"1 234"', '"5%%"', "99999.995"], ["", "0", "1", "-2", "3", '","'], ["TRUE", "FALSE", '"."', ""]]],
  [/^REGEX/, [TEXTS, PATTERNS, ["", "0", "1", "2", '"<$1>"', '"-"'], ["", "0", "1", "-1", "2"], ["", "0", "1"]]],
  [/^TEXT(BEFORE|AFTER|SPLIT)$/, [TEXTS, ['","', '" "', '"p"', '{",",";"}', '""', '"P"'], ["", "1", "2", "-1", '";"'], ["", "0", "1"], ["", "0", "1"], ["", '"none"']]],
  [/^(FIND|SEARCH)B?$/, [['"a"', '"P"', '"p*e"', '"?"', '"~?"', '""', '"é"', '"b"'], TEXTS, ["1", "2", "3", "0"]]],
  [/^(SUBSTITUTE|REPLACE|MID|LEFT|RIGHT|REPT)/, [TEXTS, ["1", "2", "3", "0", "-1", '"p"', '"a"'], ["1", "2", "0", '"XY"', '""'], ["1", "2", '"new"', ""]]],
  [/^TEXTJOIN$/, [['", "', '""', '{"-","+"}'], FLAGS, TEXTS.concat(RANGES), TEXTS.concat(ARRAYS)]],
  [/^(UNICHAR|CHAR)$/, [["65", "128", "150", "255", "256", "8364", "128512", "55296", "0", "160"]]],
  [/^(SUMIF|AVERAGEIF|COUNTIF)$/, [RANGES, CRITERIA, RANGES]],
  [/^(COUNTIFS)$/, [LISTS.concat("C1:C5"), CRITERIA, LISTS.concat("C1:C5"), CRITERIA]],
  [/^(SUMIFS|AVERAGEIFS|MINIFS|MAXIFS)$/, [["B1:B5", "A1:A5", "G1:G5"], ["A1:A5", "C1:C5", "B1:B5", "F1:F5", "D1:D5"], CRITERIA, ["A1:A5", "C1:C5", "B1:B5"], CRITERIA]],
  [/^(VLOOKUP|HLOOKUP)$/, [["3", "2.5", '"apple"', '"a*"', "100", "A1:A3", "A8"], ["A1:E5", "I1:J8", "A1:E8", "{1,2,3;4,5,6}", "C1:E5"], ["1", "2", "3", "0", "9"], FLAGS]],
  [/^(XLOOKUP|XMATCH|MATCH|LOOKUP)$/, [["3", "2.5", '"apple"', '"a*"', "100", "A1:A3", "80"], ["A1:A5", "H1:H5", "C1:C8", "I1:I8", "{1,2,3}", "A1:E1"], ["B1:B5", "-1", "0", "1", "2", "", "A1:E5"], ['"none"', "", "-1", "1", "2"], ["0", "-1", "1", "2", "3"], ["1", "-1", "2", "-2", ""]]],
  [/^(INDEX|CHOOSEROWS|CHOOSECOLS|TAKE|DROP|EXPAND|OFFSET)$/, [["A1:E5", "{1,2;3,4}", "A1:A5", "A1:E1", "I1:J8"], ["1", "2", "-1", "0", "5", "", "9"], ["1", "2", "-1", "0", "", "7"], ["", "0", '"pad"', "1"]]],
  [/^(SORT)$/, [["A1:E5", "C1:C8", "A1:A8", "{3,1,2;6,5,4}", "I1:J8"], ["", "1", "2", "{1,2}", "9"], ["", "1", "-1", "{1,-1}", "0"], FLAGS]],
  [/^(SORTBY)$/, [["A1:B5", "C1:C8", "{3,1,2}"], ["G1:G5", "G1:G8", "{1,3,2}", "F1:F5", "C1:C5"], ["", "1", "-1", "2"], ["H1:H5", "A1:A5"], ["-1", "1", ""]]],
  [/^(FILTER)$/, [["A1:B5", "C1:C5", "{1,2,3}"], ["A1:A5>2", "F1:F5", "{TRUE,FALSE,TRUE}", "B1:B5>99", "C1:C5=\"apple\""], ["", '"none"', "0"]]],
  [/^(UNIQUE|TOCOL|TOROW)$/, [["C1:C8", "G1:H5", "F1:F8", "{1,1,2}", "A1:B8", "I1:J8"], ["", "TRUE", "0", "1", "2", "3"], ["", "TRUE", "FALSE"]]],
  [/^(MAP|BYROW|BYCOL)$/, [["A1:B5", "{1,2;3,4}", "5", "C1:C5"], LAMBDAS1, LAMBDAS2]],
  [/^(REDUCE|SCAN)$/, [["", "0", '""', "100"], ["A1:B5", "{1,2;3,4}", "C1:C3"], LAMBDAS2]],
  [/^MAKEARRAY$/, [["2", "3", "0"], ["2", "1"], LAMBDAS2]],
  [/^LET$/, [["x"], ["5", "A1:A3", "LAMBDA(a,a*2)"], ["x+1", "x(3)", "SUM(x)", "y", "x"], ["x*2", "y+x"], ["y"]]],
  [/^AGGREGATE$/, [["1", "4", "9", "12", "13", "14", "15", "16", "19", "20"], ["0", "2", "4", "6", "7", "8"], ["A1:A8", "A1:A5", "G1:G8", "{1,#N/A,3}"], ["1", "2", "0.5", "B1:B8"]]],
  [/^SUBTOTAL$/, [["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "109", "103", "12"], RANGES]],
  [/^(MDETERM|MINVERSE|MMULT|TRANSPOSE)$/, [["{1,2;3,4}", "{2,1;1,3}", "{2,0,1;1,3,2;1,1,1}", "G1:H5", "{1,2;2,4}", "4"], ["{1;2}", "{1,2;3,4}", "{1,0,0;0,1,0;0,0,1}"]]],
  [/^(MUNIT|SEQUENCE|RANDARRAY|RANDBETWEEN|RAND)$/, [["1", "2", "3", "5"], ["", "1", "4"], ["", "0", "10"], ["", "2", "-1", "20"], FLAGS]],
  [/^(ENTITY|ENTITIES)$/, [['"sword"', '"Weapon"', '"nope"', '"SWORD"', "A1"], ['"Weapon"', '"damage"', '"tier"', '"nope"', ""]]],
  [/^(BESSEL)/, [["0", "0.5", "1.5", "2.5", "10", "40", "-3"], ["0", "1", "2", "5", "20", "-1"]]],
  [/^(SWITCH)$/, [["1", "2", '"a"'], ["1", "2"], ['"one"', "10"], ["2", '"a"'], ['"two"', "20"], ['"else"']]],
  [/^(IFS)$/, [FLAGS, ["1", '"x"'], FLAGS, ["2", "A1:A3"]]],
];

const MORE_ARITY: Record<string, [number, number]> = {
  IF: [2, 3], IFS: [2, 4], SWITCH: [3, 6], CHOOSE: [2, 4], XLOOKUP: [3, 6], SUMIF: [2, 3], COUNTIF: [2, 2], COUNTIFS: [2, 4], SUMIFS: [3, 5], MINIFS: [3, 5], MAXIFS: [3, 5], AVERAGEIFS: [3, 5],
  ENTITY: [1, 2], ENTITIES: [1, 2], INDEX: [2, 3], MATCH: [2, 3], LOOKUP: [2, 3], VLOOKUP: [3, 4], TEXT: [2, 2], LAMBDA: [1, 2],
};

/** A call of a function, its arguments likely ones for their places most of the time. */
export function genCall(g: Gen, fn: string): string {
  const [lo, hi] = MORE_ARITY[fn] ?? LIBRARY_ARITY[fn] ?? [0, 4];
  const top = Math.min(hi, lo + 5);
  const n = int(g, 25) === 0 ? int(g, 5) : lo + int(g, top - lo);
  // The last that matches is the closest.
  const own = ARGS.findLast(([re]) => re.test(fn))?.[1];
  const arg = (i: number): string => {
    const pool = own && int(g, 11) > 0 ? own[Math.min(i, own.length - 1)]! : pick(g, GENERAL);
    return pick(g, pool);
  };
  return `${fn}(${Array.from({ length: n }, (_, i) => arg(i)).join(",")})`;
}
