// An Axis keeps its caches up to date from the first change on, not afresh after each: checked
// against a plain list of IDs and tombstones, through any mix of changes and reads.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Axis } from "./model.ts";

type Step =
  | { kind: "insertIds"; at: number; n: number }
  | { kind: "purge"; at: number; n: number }
  | { kind: "kill"; at: number }
  | { kind: "restore"; at: number }
  | { kind: "moveIds"; at: number; to: number }
  | { kind: "insert"; pos: number; n: number }
  | { kind: "delete"; pos: number; n: number }
  | { kind: "move"; pos: number; n: number; to: number }
  | { kind: "read"; at: number };

const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("insertIds" as const), at: fc.nat(), n: fc.integer({ min: 1, max: 3 }) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("purge" as const), at: fc.nat(), n: fc.integer({ min: 1, max: 20 }) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("kill" as const), at: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("restore" as const), at: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("moveIds" as const), at: fc.nat(), to: fc.nat() }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("insert" as const), pos: fc.integer({ min: 1, max: 40 }), n: fc.integer({ min: 1, max: 3 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("delete" as const), pos: fc.integer({ min: 1, max: 40 }), n: fc.integer({ min: 1, max: 3 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("move" as const), pos: fc.integer({ min: 1, max: 30 }), n: fc.integer({ min: 1, max: 3 }), to: fc.integer({ min: 1, max: 30 }) }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("read" as const), at: fc.nat() }) },
);

describe("Axis", () => {
  it("reads as a plain list would, through any changes", () => {
    fc.assert(
      fc.property(fc.array(step, { maxLength: 80 }), (steps) => {
        const a = new Axis("r");
        let ids: string[] = [];
        const dead = new Set<string>();
        let made = 0;
        const live = () => ids.filter((id) => !dead.has(id));
        const held: { list: readonly string[]; copy: string[] }[] = [];
        for (const s of steps) {
          const pick = (i: number) => ids[i % ids.length]!;
          switch (s.kind) {
            case "insertIds": {
              const after = ids.length && s.at % (ids.length + 1) ? pick(s.at % (ids.length + 1) - 1) : null;
              const fresh = Array.from({ length: s.n }, () => `x${++made}`);
              a.insertIds(after, fresh);
              ids.splice(after === null ? 0 : ids.indexOf(after) + 1, 0, ...fresh);
              break;
            }
            case "purge": {
              if (!ids.length) break;
              const gone = [...new Set(Array.from({ length: s.n }, (_, k) => pick(s.at + k * 7)))];
              a.purgeIds(gone);
              ids = ids.filter((id) => !gone.includes(id));
              for (const id of gone) dead.delete(id);
              break;
            }
            case "kill":
              if (ids.length) {
                a.killIds([pick(s.at)]);
                dead.add(pick(s.at));
              }
              break;
            case "restore":
              if (dead.size) {
                const id = [...dead][s.at % dead.size]!;
                a.restore([id]);
                dead.delete(id);
              }
              break;
            case "moveIds": {
              if (ids.length < 2) break;
              const id = pick(s.at);
              const rest = ids.filter((x) => x !== id);
              const after = s.to % (rest.length + 1) ? rest[(s.to % (rest.length + 1)) - 1]! : null;
              a.moveIds(after, [id]);
              rest.splice(after === null ? 0 : rest.indexOf(after) + 1, 0, id);
              ids = rest;
              break;
            }
            case "insert": {
              const fresh = a.insert(s.pos, s.n);
              // Positions past the end are made first (grids are unbounded).
              ids = [...a.order()];
              for (const id of fresh) expect(ids).toContain(id);
              break;
            }
            case "delete": {
              const l = live();
              if (s.pos > l.length) break;
              const gone = a.delete(s.pos, s.n);
              expect(gone).toEqual(l.slice(s.pos - 1, s.pos - 1 + s.n));
              for (const id of gone) dead.add(id);
              break;
            }
            case "move": {
              const l = live();
              if (s.pos + s.n - 1 > l.length || s.to > l.length - s.n + 1) break;
              a.move(s.pos, s.n, s.to);
              ids = [...a.order()];
              break;
            }
            case "read": {
              const list = a.liveIds();
              held.push({ list, copy: [...list] });
              break;
            }
          }
          // What it holds, as a list.
          expect([...a.order()]).toEqual(ids);
          const l = live();
          expect(a.length).toBe(l.length);
          if (ids.length) {
            const id = pick(s.kind === "read" ? s.at : made);
            expect(a.has(id)).toBe(true);
            expect(a.posOf(id)).toBe(dead.has(id) ? null : l.indexOf(id) + 1);
            const other = pick(made * 3 + 1);
            const [i, j] = [ids.indexOf(id), ids.indexOf(other)].sort((x, y) => x - y) as [number, number];
            const inside = ids.slice(i, j + 1).filter((x) => !dead.has(x));
            const span = a.span(id, other);
            expect(span && l.slice(span.from - 1, span.to)).toEqual(inside.length ? inside : null);
          }
          expect(a.has("nope")).toBe(false);
          if (l.length) expect(a.idAt(l.length)).toBe(l.at(-1));
        }
        expect([...a.liveIds()]).toEqual(live());
        // A list handed out stays as it was, whatever changed since.
        for (const h of held) expect([...h.list]).toEqual(h.copy);
      }),
      { numRuns: 300 },
    );
  });
});
