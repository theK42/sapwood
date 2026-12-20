// Dates and durations in formulas (time.ts, dates.ts, DESIGN §5.3): duration literals, how
// cells read, Excel's date functions (their documented examples), and how results show.

import { describe, expect, it } from "vitest";
import { Engine, Workbook, isErr } from "../testing/engine.ts";
import { Sapwood } from "../testing/sapwood.ts";

/** Numbers as a cell shows them, worked out as a date (days) or a duration (`=d*1s`). */
const shown = (formulas: string[]) => Sapwood.load("", { sheets: [{ name: "T", kind: "scratch", rows: [formulas] }] } as never).sheetCells("T", { shown: true })[0];
const showDate = (days: number) => shown([`=DATE(2000,1,1)-36526+${days}`])![0];
const showDuration = (days: number) => shown([`=${days}*1d`])![0];

const S = (s: number) => s / 86_400; // seconds as days

function sheet(cells: Record<string, string>) {
  const wb = new Workbook();
  const s = wb.addSheet("Scratch", "root", "scratch");
  const e = new Engine(wb);
  e.batch(() => {
    for (const [a, v] of Object.entries(cells)) e.set(s, a, v);
  });
  const get = (a: string) => {
    const v = e.get(s, a);
    return isErr(v) ? v.code : v;
  };
  const kind = (a: string) => {
    const m = /^([A-Z])(\d+)$/.exec(a)!;
    const sh = wb.sheet(s);
    return e.timeKind(s, sh.rows.idAt(Number(m[2])), sh.cols.idAt(m[1]!.charCodeAt(0) - 64));
  };
  return { e, s, get, kind };
}
const calc = (f: string, cells: Record<string, string> = {}) => sheet({ ...cells, Z9: f }).get("Z9");

describe("duration literals", () => {
  it.each([
    ["=30s", S(30)],
    ["=1h 5m 30s", S(3930)],
    ["=1h5m30s", S(3930)],
    ["=1.5h", S(5400)],
    ["=250ms", S(0.25)],
    ["=2w", 14],
    ["=1d", 1],
    ["=1h + 30m", S(5400)],
    ["=SUM(1h, 2h)", S(10800)],
    ["=-5m", -S(300)],
    ["=1h / 1s", 3600], // seconds in an hour
    ["=1d - 1", 0], // a plain number is days
  ])("%s", (f, want) => expect(calc(f)).toBeCloseTo(want, 12));

  it("compare and do arithmetic with cells", () => {
    const cells = { A1: "1h 5m 30s", A2: "45s" };
    expect(calc("=A1 > 30s", cells)).toBe(true);
    expect(calc("=A2 > 1m", cells)).toBe(false);
    expect(calc("=A1 * 2", cells)).toBeCloseTo(S(7860), 12);
    expect(calc("=A1 / 1s", cells)).toBeCloseTo(3930, 9);
    expect(calc("=10s + 20s = 30s")).toBe(true);
    expect(calc("=0.1 + 0.2 = 0.3")).toBe(true); // as Excel: equal to 15 significant digits
  });

  it("aren't anything else that's written with a number and letters", () => {
    expect(calc("=1e3")).toBe(1000);
    for (const f of ["=5min", "=1h 5", "=2 m", "=1x"]) expect(calc(f)).toBe("#ERROR!");
  });

  it("keep what was typed in the formula", () => {
    const { e, s } = sheet({ A1: "=1h5m30s + 30s" });
    expect(e.formula(s, "A1")).toBe("=1h5m30s+30s");
  });
});

describe("cells, as formulas read them", () => {
  it("a date or a duration typed in an untyped cell is a number to formulas, and stays as typed", () => {
    const { get } = sheet({ A1: "2026-11-14", A2: "2026-11-14 18:00", A3: "90s", B1: "=A1 + 7", B2: "=A2 - A1", B3: "=A3 * 2" });
    expect(get("A1")).toBe("2026-11-14");
    expect(get("B1")).toBe(46340 + 7);
    expect(get("B2")).toBeCloseTo(0.75, 12);
    expect(get("B3")).toBeCloseTo(S(180), 12);
  });
  it("date text reads as a date in arithmetic, as in Excel", () => {
    expect(calc('="2026-11-14" + 1')).toBe(46341);
    expect(calc('=YEAR("2026-11-14")')).toBe(2026);
    expect(calc('="1h" * 2')).toBe("#VALUE!"); // no quoted durations: write 1h
  });
  it("other text stays text", () => {
    expect(calc('=A1 & "x"', { A1: "sword" })).toBe("swordx");
    expect(calc("=A1 * 2", { A1: "5 minutes" })).toBe("#VALUE!");
  });
});

describe("date functions (Excel's examples)", () => {
  it.each([
    ["=DATE(2008,1,1)", 39448],
    ["=DATE(108,1,2)", 39449],
    ["=DATE(2008,14,2)", 39846],
    ['=DATEVALUE("2008-08-22")', 39682],
    ["=TIME(12,0,0)", 0.5],
    ["=TIME(16,48,10)", 0.700115741],
    ['=TIMEVALUE("18:00")', 0.75],
    ["=YEAR(39448)", 2008],
    ["=MONTH(DATE(2011,4,15))", 4],
    ["=DAY(DATE(2011,4,15))", 15],
    ["=HOUR(0.75)", 18],
    ["=MINUTE(TIME(12,45,0))", 45],
    ["=SECOND(TIME(16,48,18))", 18],
    ["=WEEKDAY(DATE(2008,2,14))", 5],
    ["=WEEKDAY(DATE(2008,2,14),2)", 4],
    ["=WEEKDAY(DATE(2008,2,14),3)", 3],
    ["=WEEKNUM(DATE(2012,3,9))", 10],
    ["=WEEKNUM(DATE(2012,3,9),2)", 11],
    ["=ISOWEEKNUM(DATE(2012,3,9))", 10],
    ["=EDATE(DATE(2011,1,15),1)", 40589],
    ["=EDATE(DATE(2011,1,31),1)", 40602], // to the month's end
    ["=EOMONTH(DATE(2011,1,1),1)", 40602],
    ["=EOMONTH(DATE(2011,1,1),-3)", 40482],
    ["=DAYS(DATE(2021,3,15),DATE(2021,2,1))", 42],
    ["=DAYS360(DATE(2011,1,30),DATE(2011,12,31))", 330],
    ['=DATEDIF(DATE(2001,1,1),DATE(2003,1,1),"Y")', 2],
    ['=DATEDIF(DATE(2001,6,1),DATE(2002,8,15),"D")', 440],
    ['=DATEDIF(DATE(2001,6,1),DATE(2002,8,15),"YD")', 75],
    ["=YEARFRAC(DATE(2012,1,1),DATE(2012,7,30))", 0.580555556],
    ["=YEARFRAC(DATE(2012,1,1),DATE(2012,7,30),1)", 0.57650273],
    ["=YEARFRAC(DATE(2012,1,1),DATE(2012,7,30),3)", 0.57808219],
    ["=NETWORKDAYS(DATE(2012,10,1),DATE(2013,3,1))", 110],
    ["=NETWORKDAYS(DATE(2012,10,1),DATE(2013,3,1),DATE(2012,11,22))", 109],
    ['=NETWORKDAYS.INTL(DATE(2006,1,1),DATE(2006,2,1),"0000011")', 23],
    ["=NETWORKDAYS.INTL(DATE(2006,1,1),DATE(2006,1,31),11)", 26], // Sundays off
    ["=WORKDAY(DATE(2008,10,1),151)", 39933],
    ["=WORKDAY(DATE(2008,10,1),-5)", 39715],
    ['=WORKDAY.INTL(DATE(2012,1,1),30,"0000000")', 40939],
  ])("%s", (f, want) => expect(calc(f)).toBeCloseTo(want, 7));
  it("take dates from cells, as typed", () => {
    expect(calc("=NETWORKDAYS(A1,A2,A3:A4)", { A1: "2012-10-01", A2: "2013-03-01", A3: "2012-11-22", A4: "2012-12-25" })).toBe(108);
  });
  it("are errors where Excel says", () => {
    for (const f of ["=DATE(10000,1,1)", "=YEAR(-1)", '=DATEDIF(DATE(2002,1,1),DATE(2001,1,1),"Y")', "=WEEKDAY(1,9)", "=YEARFRAC(1,2,5)"]) expect(calc(f)).toBe("#NUM!");
    expect(calc('=DATEVALUE("soon")')).toBe("#VALUE!");
  });
});

describe("how results show", () => {
  it("a date or a duration made by a formula shows as one", () => {
    const { kind } = sheet({
      A1: "2026-11-14", A2: "2026-11-20", A3: "90s", A4: "1h",
      B1: "=A1 + 7", B2: "=A2 - A1", B3: "=A3 * 2", B4: "=SUM(A3:A4)", B5: "=DATE(2026,1,1)", B6: "=TIME(1,30,0)",
      B7: "=A3 > 30s", B8: "=A3 / 1s", B9: "=IF(TRUE, A1, 0)", C1: "=B1 + 1d", C2: "=MAX(A3, A4)", C3: "=A3", C4: "=42", C5: "=30s",
    });
    expect([kind("B1"), kind("B2"), kind("B3"), kind("B4"), kind("B5"), kind("B6")]).toEqual(["date", "duration", "duration", "duration", "date", "duration"]);
    expect([kind("B7"), kind("B8"), kind("C4")]).toEqual([null, null, null]);
    expect([kind("B9"), kind("C1"), kind("C2"), kind("C3"), kind("C5")]).toEqual(["date", "date", "duration", "duration", "duration"]);
  });
  it("as text", () => {
    expect(showDate(46340)).toBe("2026-11-14");
    expect(showDate(46340.75)).toBe("2026-11-14 18:00");
    expect(showDate(46340 + S(3661))).toBe("2026-11-14 01:01:01");
    expect(showDuration(S(3930))).toBe("1h 5m 30s");
    expect(showDuration(1 + S(7200))).toBe("1d 2h");
    expect(showDuration(S(0.25))).toBe("250ms");
    expect(showDuration(-S(300))).toBe("-5m");
    expect(showDuration(0)).toBe("0s");
  });
});

describe("typed fields", () => {
  const SCHEMA = `
types:
  Ability:
    fields: { cooldown: duration, starts: datetime, label: string, double: duration, ends: datetime, quick: bool }
`;
  const load = (rows: unknown[][]) => Sapwood.load(SCHEMA, { sheets: [{ name: "S", rows, layouts: { Ability: ["cooldown", "starts", "label", "double", "ends", "quick"] } }] } as never);
  const value = (s: Sapwood, id: string, field: string) => {
    const v = s.get(id)[field] as unknown;
    return v !== null && typeof v === "object" && "$value" in v ? v.$value : v;
  };

  it("read as numbers in formulas, and export as they're written", () => {
    const s = load([["Ability", "dash", "1h 5m 30s", "2026-11-14", "2d", "=C1 * 2", "=D1 + 7", "=C1 > 30s"]]);
    expect(value(s, "dash", "cooldown")).toBe(3930);
    expect(value(s, "dash", "double")).toBe(7860); // seconds
    expect(value(s, "dash", "ends")).toBe("2026-11-21T00:00:00Z");
    expect(value(s, "dash", "quick")).toBe(true);
    expect(value(s, "dash", "label")).toBe("2d");
    expect(s.validate().issues).toEqual([]);
  });
  it("text fields stay text, even when they look like a duration", () => {
    const s = load([["Ability", "dash", "", "", "2d"]]);
    s.editSheet("S", { kind: "cells", cells: [{ row: 0, col: 9, input: '=E1 & "_mode"' }] });
    expect(s.at("S", "J1")!.shown).toBe("2d_mode");
  });
  it("show formula results as the field's type", () => {
    const wb = new Workbook(SCHEMA);
    const s = wb.addSheet("S");
    const e = new Engine(wb);
    e.setLayout(s, "Ability", ["cooldown", "starts", "label", "double", "ends", "quick"]);
    ["Ability", "dash", "1h", "2026-11-14", "", "=C1 * 2", "=D1 + 7"].forEach((v, i) => v && e.setAt(s, 1, i + 1, v));
    const sh = wb.sheet(s);
    const k = (col: number) => e.timeKind(s, sh.rows.idAt(1), sh.cols.idAt(col));
    expect([k(6), k(7)]).toEqual(["duration", "date"]);
  });
});
