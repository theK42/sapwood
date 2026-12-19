import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { largeDoc } from "../testing/large.ts";
import { Sapwood } from "../testing/sapwood.ts";
import { issuesMinus } from "./schemaPreview.ts";
import type { Issue } from "../project/project.ts";
import fc from "fast-check";

const fixture = (f: string) => readFileSync(new URL(`../../fixtures/krbsg/${f}`, import.meta.url), "utf8");
const krbsg = () => Sapwood.load(fixture("schema.yaml"), fixture("project.yaml"));

describe("the schema editor's preview (DESIGN §5.8), as a trial", () => {
  it("the same text changes nothing", () => {
    const s = krbsg();
    expect(s.previewSchema(s.schemaYaml())).toMatchObject({ same: true, problems: [] });
  });

  it("text that doesn't parse or resolve: each problem", () => {
    const s = krbsg();
    const r = s.previewSchema(s.schemaYaml().replace('type: "ref<Shader>"', 'type: "ref<Nope>"'));
    expect(r.problems.length).toBe(1);
    expect(r.problems[0]).toMatch(/Nope/);
  });

  it("a removed field's data, renames, and new issues; the project and its undo left as they were", () => {
    const s = krbsg();
    s.set(s.query("Weapon")[0]!.$id, { cooldown: 0.5 });
    const before = s.schemaYaml();
    const doc = s.state.lines();
    // Weapon's cooldown goes; Sprite gains a required field every Sprite lacks. (The DLC wizard stops setting cooldown too.)
    const yaml = before.replace(/\n\s*cooldown:[^\n]*/, "").replace(/, cooldown: "\{cooldown\}"/, "").replace(/(\n(\s*)height:[^\n]*)/, "$1\n$2frames: { type: int, required: true }");
    const r = s.previewSchema(yaml);
    expect(r.problems).toEqual([]);
    expect(r.scratch.map((c) => c.sheet)).toContain("Weapons");
    // Each Sprite lacks frames; the rule reading cooldown can't be checked.
    expect(r.added).toBe(s.query("Sprite").length + 1);
    expect(r.issues.length).toBe(r.added);
    expect(r.issues.filter((i) => i.message.includes("frames") && i.sheet !== undefined && i.entity?.type === "Sprite").length).toBe(s.query("Sprite").length);
    expect(r.issues.at(-1)!.message).toMatch(/cooldown/);
    expect(s.schemaYaml()).toBe(before);
    expect(s.state.lines()).toEqual(doc);
    expect(s.undo()).toBe(true); // the set, not the trial
    expect(s.undo()).toBe(false);
  });

  it("says what it changes", () => {
    const s = krbsg();
    const yaml = s.schemaYaml().replace("x: { id: f40", "px: { id: f40").replace("width:   { id: f5, type: int, min: 1 }", "width:   { id: f5, type: float, min: 1 }");
    expect(s.previewSchema(yaml).changes).toEqual(["field Vec2.x renamed to px", "Sprite.width: type set to float"]);
  });

  it("issues it clears", () => {
    const s = krbsg();
    const id = s.query("Sprite")[0]!.$id;
    s.set(id, { width: 0 }); // below its min
    const r = s.previewSchema(s.schemaYaml().replace("width:   { id: f5, type: int, min: 1 }", "width:   { id: f5, type: int, min: 0 }"));
    expect([r.added, r.fixed]).toEqual([0, 1]);
  });
});

describe("a rule checked (DESIGN §5.7)", () => {
  const rule = { id: "r9", type: "Sprite", severity: "warning" as const, expr: "=width < 64", message: "Small" };

  it("on the project as it is: what it checks and flags", () => {
    const s = krbsg();
    const all = s.query("Sprite");
    const big = all.filter((e) => (e.width as number) >= 64).map((e) => e.$id);
    const r = s.checkRule(rule);
    expect(r).toMatchObject({ invalid: null, checked: all.length, failed: big.length, unchecked: 0 });
    expect(r.flagged.map((f) => f.id)).toEqual(big);
    expect(r.flagged.every((f) => f.type === "Sprite")).toBe(true);
    expect(s.checkRule({ ...rule, expr: "=nope(" }).invalid).toMatch(/./);
    expect(s.checkRule({ id: "r8", severity: "warning", message: "Many", expr: '=COUNTA(ENTITIES("Sprite")) > 1000' })).toMatchObject({ failed: 1, flagged: [{ type: "", id: null }] });
  });

  it("on the project as an edited schema would leave it, taken back after", () => {
    const s = krbsg();
    const doc = s.state.lines();
    // A field the draft adds is read; on the project as it is, it isn't there.
    const yaml = s.schemaYaml().replace(/(\n(\s*)height:[^\n]*)/, "$1\n$2frames: { type: int }");
    const n = s.query("Sprite").length;
    expect(s.checkRule({ ...rule, expr: "=frames < 64" }, yaml)).toMatchObject({ invalid: null, checked: n, unchecked: 0, failed: 0 });
    expect(s.checkRule({ ...rule, expr: "=frames > 0" }, yaml)).toMatchObject({ invalid: null, unchecked: 0, failed: n });
    expect(s.checkRule({ ...rule, expr: "=frames < 64" })).toMatchObject({ unchecked: n, why: expect.stringMatching(/no field 'frames'/) });
    expect(s.state.lines()).toEqual(doc);
  });

  it("a draft changing only rules isn't applied (it changes no data); one that doesn't read, nor", () => {
    const s = krbsg();
    s.validate();
    const yaml = s.schemaYaml().replace(/\nrules:\n/, `\nrules:\n  - { type: Sprite, severity: error, expr: "=width > 0", message: "Zero" }\n`);
    expect(yaml).not.toBe(s.schemaYaml());
    const before = s.state.lines().join("\n");
    expect(s.checkRule(rule, yaml).invalid).toBeNull();
    expect(s.checkRule(rule, "types: [").invalid).toBeNull();
    expect(s.state.lines().join("\n")).toBe(before);
  });
});

describe("validation kept across a schema preview (DESIGN §12.4 step 5)", () => {
  /** Validation of the same document, from nothing. */
  const fresh = (s: Sapwood) => Sapwood.fromDoc(s.state).validate({ limit: 10_000 });

  it("stays right through it, and through later edits", () => {
    const s = krbsg();
    const sprite = s.query("Sprite")[0]!.$id;
    s.set(sprite, { width: 0 });
    s.validate();
    const yaml = s.schemaYaml();
    const edits = [
      yaml.replace("width:   { id: f5, type: int, min: 1 }", "width:   { id: f5, type: int, min: 0 }"),
      yaml.replace(/(\n(\s*)height:[^\n]*)/, "$1\n$2frames: { type: int, required: true }"),
      yaml.replace("width:   { id: f5,", "breadth: { id: f5,"),
      yaml.replace('type: "ref<Shader>"', 'type: "ref<Nope>"'), // doesn't apply
    ];
    for (const y of edits) {
      s.previewSchema(y);
      s.checkRule({ id: "r9", type: "Sprite", severity: "warning", expr: "=width < 64", message: "Small" }, y);
      expect(s.validate({ limit: 10_000 })).toEqual(fresh(s));
    }
    // Edits after: validated by what they change, as right as from nothing.
    s.set(sprite, { width: 3 });
    expect(s.validate({ limit: 10_000 })).toEqual(fresh(s));
    s.undo();
    s.undo();
    expect(s.validate({ limit: 10_000 })).toEqual(fresh(s));
    // A schema really applied is still validated afresh.
    s.applySchema(edits[1]!);
    expect(s.validate({ limit: 10_000 })).toEqual(fresh(s));
    expect(s.validate().errors).toBeGreaterThan(0);
  });
});

describe("the schema preview's plan alone (issues not worked out: no trial)", () => {
  it("says the same as the whole preview, but for issues", () => {
    const s = krbsg();
    s.set(s.query("Weapon")[0]!.$id, { cooldown: 0.5 });
    const yaml = s.schemaYaml();
    const edits = [
      yaml,
      yaml.replace('type: "ref<Shader>"', 'type: "ref<Nope>"'),
      yaml.replace(/\n\s*cooldown:[^\n]*/, "").replace(/, cooldown: "\{cooldown\}"/, ""),
      yaml.replace("x: { id: f40", "px: { id: f40").replace("width:   { id: f5, type: int, min: 1 }", "width:   { id: f5, type: float, min: 1 }"),
      yaml.replace(/(\n(\s*)height:[^\n]*)/, "$1\n$2frames: { type: int, required: true }"),
    ];

    for (const y of edits) {
      const plan = s.previewSchema(y, { issues: false });
      const { issues, added, fixed, checked, ...rest } = s.previewSchema(y);
      expect(plan).toEqual({ ...rest, issues: [], added: 0, fixed: 0, checked: rest.problems.length > 0 || rest.same });
      void [issues, added, fixed, checked];
    }
    // Nothing was applied.
    const at = s.state.lines().join("\n");
    for (const y of edits) s.previewSchema(y, { issues: false });
    expect(s.state.lines().join("\n")).toBe(at);
  });
});

describe("the preview and a rule check a step at a time (DESIGN §12.4 step 5)", () => {
  // The Rust core does each in one go, off the server's thread: as steps, there's one.
  const large = () => Sapwood.fromDoc(largeDoc({ rows: 12_000, formulas: 0.2 }));
  // A required field for every type: every row is read again, and every entity has an issue.
  const grade = (s: Sapwood) => s.schemaYaml().replace(/(\n(\s*)fields:\n)/g, "$1$2  grade: { type: int, required: true }\n");
  const entities = (s: Sapwood) => ["Character", "Item", "Line", "Event", "Str"].reduce((n, t) => n + s.query(t).length, 0);
  const rule = { id: "r", type: "Item", severity: "warning" as const, expr: "=value < 50", message: "Cheap" };
  const steps = <R,>(g: Generator<void, R, void>) => {
    for (;;) {
      const r = g.next();
      if (r.done) return r.value;
    }
  };

  it("come to what the whole does, leaving the project as it was", () => {
    const s = large();
    const item = s.query("Item")[0]!.$id;
    s.set(item, { value: 7 });
    const v = s.validate({ limit: 10_000 });
    const doc = s.state.lines();
    const yaml = grade(s);
    expect(yaml).not.toBe(s.schemaYaml());
    const preview = steps(s.previewSchemaSteps(yaml));
    expect(preview.added).toBe(entities(s));
    expect(preview).toEqual(s.previewSchema(yaml));
    const check = steps(s.checkRuleSteps(rule, yaml));
    expect(check).toEqual(s.checkRule(rule, yaml));
    expect(check.checked).toBe(s.query("Item").length);
    expect(s.state.lines()).toEqual(doc);
    expect(s.validate({ limit: 10_000 })).toEqual(v);
    expect(s.undo()).toBe(true);
    expect(s.undo()).toBe(false);
  }, 60_000);
});

describe("issues one side has that the other hasn't", () => {
  // As counted afresh: an issue matches one in the other list with the same code, message and
  // place, as many times as it's there (issuesMinus only makes the keys of messages on both sides).
  const naive = (a: readonly Issue[], b: readonly Issue[]): Issue[] => {
    const key = (i: Issue) => JSON.stringify([i.code, i.message, i.at?.sheet ?? "", i.at?.row ?? "", i.at?.col ?? ""]);
    const left = b.map(key);
    return a.filter((i) => {
      const at = left.indexOf(key(i));
      if (at >= 0) left.splice(at, 1);
      return at < 0;
    });
  };
  const issue = fc.record({
    level: fc.constant("error" as const),
    code: fc.constantFrom("a", "b"),
    message: fc.constantFrom("m1", "m2", "m3", "m4"),
    at: fc.record({ sheet: fc.constantFrom("s1", "s2"), row: fc.constantFrom("r1", "r2"), col: fc.constantFrom("c1", "c2") }),
  }, { requiredKeys: ["level", "code", "message"] });

  it("are as counted afresh, whichever side is longer", () => {
    fc.assert(
      fc.property(fc.array(issue, { maxLength: 12 }), fc.array(issue, { maxLength: 12 }), (a, b) => {
        expect(issuesMinus(a, b)).toEqual(naive(a, b));
        expect(issuesMinus(b, a)).toEqual(naive(b, a));
      }),
      { numRuns: 2000 },
    );
  });
});
