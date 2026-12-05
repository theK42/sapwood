import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { canonDoc, cloneDoc } from "../ops/doc.ts";
import { loadProject } from "../project/load.ts";
import { largeDoc } from "../testing/large.ts";
import { longValidationDue, validationTuning } from "../project/validate.ts";
import { Sapwood } from "./sapwood.ts";

const fixture = (f: string) => readFileSync(new URL(`../../fixtures/krbsg/${f}`, import.meta.url), "utf8");
const krbsg = () => new Sapwood(loadProject(fixture("schema.yaml"), fixture("project.yaml")).project);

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
    const doc = canonDoc(cloneDoc(s.doc));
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
    expect(canonDoc(s.doc)).toEqual(doc);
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
    const doc = canonDoc(cloneDoc(s.doc));
    // A field the draft adds is read; on the project as it is, it isn't there.
    const yaml = s.schemaYaml().replace(/(\n(\s*)height:[^\n]*)/, "$1\n$2frames: { type: int }");
    const n = s.query("Sprite").length;
    expect(s.checkRule({ ...rule, expr: "=frames < 64" }, yaml)).toMatchObject({ invalid: null, checked: n, unchecked: 0, failed: 0 });
    expect(s.checkRule({ ...rule, expr: "=frames > 0" }, yaml)).toMatchObject({ invalid: null, unchecked: 0, failed: n });
    expect(s.checkRule({ ...rule, expr: "=frames < 64" })).toMatchObject({ unchecked: n, why: expect.stringMatching(/no field 'frames'/) });
    expect(canonDoc(s.doc)).toEqual(doc);
  });

  it("a draft changing only rules isn't applied (it changes no data); one that doesn't read, nor", () => {
    const s = krbsg();
    s.validate();
    const yaml = s.schemaYaml().replace(/\nrules:\n/, `\nrules:\n  - { type: Sprite, severity: error, expr: "=width > 0", message: "Zero" }\n`);
    expect(yaml).not.toBe(s.schemaYaml());
    expect(s.checkRule(rule, yaml).invalid).toBeNull();
    expect(longValidationDue(s.project)).toBe(false);
    expect(s.checkRule(rule, "types: [").invalid).toBeNull();
    expect(longValidationDue(s.project)).toBe(false);
  });
});

describe("validation kept across a schema preview (DESIGN §12.4 step 5)", () => {
  /** Validation of the same document, from nothing. */
  const fresh = (s: Sapwood) => Sapwood.fromDoc(cloneDoc(s.doc)).validate({ limit: 10_000 });

  it("isn't due again after it, and stays right through later edits", () => {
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
      expect(longValidationDue(s.project)).toBe(false);
      expect(s.validate({ limit: 10_000 })).toEqual(fresh(s));
    }
    // Edits after: validated by what they change, as right as from nothing.
    s.set(sprite, { width: 3 });
    expect(longValidationDue(s.project)).toBe(false);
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
    const changes = s.project.changes;
    for (const y of edits) {
      const plan = s.previewSchema(y, { issues: false });
      const { issues, added, fixed, checked, ...rest } = s.previewSchema(y);
      expect(plan).toEqual({ ...rest, issues: [], added: 0, fixed: 0, checked: rest.problems.length > 0 || rest.same });
      void [issues, added, fixed, checked];
    }
    // Nothing was applied for the plans: the trials apply and take back, the plans don't.
    expect(s.project.changes).toBeGreaterThan(changes);
    const at = s.project.changes;
    for (const y of edits) s.previewSchema(y, { issues: false });
    expect(s.project.changes).toBe(at);
  });
});

describe("the preview and a rule check a step at a time (DESIGN §12.4 step 5)", () => {
  // A project large enough for validation and the rule to pause more than once (validation
  // by what changed pauses past validationTuning.slicedFrom rows to read again).
  const large = () => Sapwood.fromDoc(largeDoc({ rows: 12_000, formulas: 0.2 }));
  const slicedFrom = validationTuning.slicedFrom;
  beforeAll(() => void (validationTuning.slicedFrom = 1000));
  afterAll(() => void (validationTuning.slicedFrom = slicedFrom));
  // A required field for every type: every row is read again, and every entity has an issue.
  const grade = (s: Sapwood) => s.schemaYaml().replace(/(\n(\s*)fields:\n)/g, "$1$2  grade: { type: int, required: true }\n");
  const entities = (s: Sapwood) => ["Character", "Item", "Line", "Event", "Str"].reduce((n, t) => n + s.query(t).length, 0);
  const rule = { id: "r", type: "Item", severity: "warning" as const, expr: "=value < 50", message: "Cheap" };
  const steps = <R,>(g: Generator<void, R, void>) => {
    let n = 0;
    for (;;) {
      const r = g.next();
      if (r.done) return { n, value: r.value };
      n++;
    }
  };

  it("pause, and come to what the whole does", () => {
    const s = large();
    s.validate();
    const yaml = grade(s);
    expect(yaml).not.toBe(s.schemaYaml());
    const preview = steps(s.previewSchemaSteps(yaml));
    expect(preview.n).toBeGreaterThan(1);
    expect(preview.value.added).toBe(entities(s));
    expect(preview.value).toEqual(s.previewSchema(yaml));
    const check = steps(s.checkRuleSteps(rule, yaml));
    expect(check.n).toBeGreaterThan(1);
    expect(check.value).toEqual(s.checkRule(rule, yaml));
    expect(check.value.checked).toBe(s.query("Item").length);
  }, 60_000);

  it("stopped part way, leave the project, its undo and its validation as they were", () => {
    const s = large();
    const item = s.query("Item")[0]!.$id;
    s.set(item, { value: 7 });
    const v = s.validate({ limit: 10_000 });
    const doc = canonDoc(cloneDoc(s.doc));
    const yaml = grade(s);
    const runs: (() => Generator<void, unknown, void>)[] = [() => s.previewSchemaSteps(yaml), () => s.checkRuleSteps(rule, yaml), () => s.checkRuleSteps(rule)];
    for (const run of runs)
      for (const at of [1, 3]) {
        const g = run();
        // (Validation's steps are timed, so how many there are varies: stopped at the end, if it comes first.)
        expect(g.next().done).toBe(false);
        for (let i = 1; i < at; i++) if (g.next().done) break;
        g.return(undefined);
        expect(canonDoc(s.doc)).toEqual(doc);
        expect(longValidationDue(s.project)).toBe(false);
        expect(s.validate({ limit: 10_000 })).toEqual(v);
      }
    expect(s.undo()).toBe(true);
    expect(s.undo()).toBe(false);
  }, 60_000);
});
