import { describe, expect, it } from "vitest";
import type { Content } from "../formula/content.ts";
import { CellStore } from "./cellstore.ts";
import { differingKeys } from "./cowmap.ts";

const v = (x: string | number | boolean): Content => ({ v: x });
const sorted = (s: CellStore) => [...s].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

describe("CellStore", () => {
  it("is a map of row|col keys", () => {
    const s = new CellStore();
    s.set("r1|a", v("x")).set("r2|a", v(2)).set("r1|b", { f: { k: "num", v: 1 } as never });
    expect(s.size).toBe(3);
    expect(s.get("r1|a")).toEqual(v("x"));
    expect(s.get("r2|a")).toEqual(v(2));
    expect(s.get("r1|b")).toEqual({ f: { k: "num", v: 1 } });
    expect(s.get("r3|a")).toBeUndefined();
    expect(s.has("r2|a")).toBe(true);
    s.set("r2|a", v(false));
    expect(s.size).toBe(3);
    expect(s.get("r2|a")).toEqual(v(false));
    expect(s.delete("r2|a")).toBe(true);
    expect(s.delete("r2|a")).toBe(false);
    expect(s.size).toBe(2);
    expect(sorted(s)).toEqual([["r1|a", v("x")], ["r1|b", { f: { k: "num", v: 1 } }]]);
    const each: string[] = [];
    s.forEachCell((r, c) => each.push(`${r}|${c}`));
    expect(each.sort()).toEqual(["r1|a", "r1|b"]);
  });

  it("finds a cell on given rows or columns", () => {
    const s = new CellStore([["r1|a", v(1)], ["r2|b", v(2)], ["r3|c", null]]);
    expect(s.cellOn(1, new Set(["a"]))).toBe("r1|a");
    expect(s.cellOn(1, new Set(["x", "c"]))).toBe("r3|c"); // an empty-content cell is a cell
    expect(s.cellOn(1, new Set(["x"]))).toBeUndefined();
    expect(s.cellOn(0, new Set(["r2"]))).toBe("r2|b");
    expect(s.cellOn(0, new Set(["r9", "r3"]))).toBe("r3|c");
    s.delete("r1|a");
    expect(s.cellOn(1, new Set(["a"]))).toBeUndefined();
    expect(s.cellOn(0, new Set(["r1"]))).toBeUndefined();
    // On a copy, by what the copy holds.
    const c = s.fork();
    c.set("r1|a", v(5));
    expect(c.cellOn(0, new Set(["r1"]))).toBe("r1|a");
    expect(s.cellOn(0, new Set(["r1"]))).toBeUndefined();
  });

  it("copies write apart, both ways", () => {
    const a = new CellStore([["r1|a", v(1)], ["r2|a", v(2)]]);
    const b = a.fork();
    b.set("r1|a", v(10));
    b.set("r9|a", v(9)); // a row the original never had
    a.set("r2|a", v(20));
    a.delete("r1|a");
    expect(sorted(a)).toEqual([["r2|a", v(20)]]);
    expect(sorted(b)).toEqual([["r1|a", v(10)], ["r2|a", v(2)], ["r9|a", v(9)]]);
    expect([a.size, b.size]).toEqual([1, 3]);
    const c = b.fork();
    c.set("r9|a", v(99));
    expect(b.get("r9|a")).toEqual(v(9));
    expect(a.get("r9|a")).toBeUndefined();
  });

  it("keeps columns of many rows in chunks, each copied on its own", () => {
    const n = 10_000; // over two chunks
    const a = new CellStore();
    for (let i = 0; i < n; i++) a.set(`r${i}|a`, v(i));
    a.set(`r${n - 1}|b`, v("last"));
    const b = a.fork();
    b.set("r5000|a", v("b's"));
    b.delete("r9000|a");
    a.set("r100|a", v("a's"));
    expect([a.get("r5000|a"), a.get("r9000|a"), a.get("r100|a")]).toEqual([v(5000), v(9000), v("a's")]);
    expect([b.get("r5000|a"), b.get("r9000|a"), b.get("r100|a")]).toEqual([v("b's"), undefined, v(100)]);
    expect([a.size, b.size]).toEqual([n + 1, n]);
    const rows: string[] = [];
    b.eachInColumn("b", (r) => rows.push(r));
    expect(rows).toEqual([`r${n - 1}`]);
    let seen = 0;
    b.forEachCell(() => seen++);
    expect(seen).toBe(n);
  });

  it("tells where copies may differ, or that it can't", () => {
    const a = new CellStore([["r1|a", v(1)], ["r2|a", v(2)]]);
    const b = a.fork();
    expect([...differingKeys(a, b)!]).toEqual([]);
    b.set("r1|a", v(3));
    a.set("r2|b", v(4));
    expect([...differingKeys(a, b)!].sort()).toEqual(["r1|a", "r2|b"]);
    expect(differingKeys(a, new CellStore(a))).toBeNull();
    // Past many writes it stops listing them.
    for (let i = 0; i < 3000; i++) b.set(`x${i}|a`, v(i));
    expect(differingKeys(a, b)).toBeNull();
  });
});
