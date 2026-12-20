import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { RustSapwood, rustProjectDoc } from "@thek42/sapwood-core/node";
import { run } from "@thek42/sapwood-cli";
import { rustCore, saveProjectFile } from "@thek42/sapwood-cli/store";
import { Auth, createApp, Db, Repo } from "@thek42/sapwood-server";
import { connect, createServer, type ConnectOptions, type McpIo } from "./mcp.ts";

const SCHEMA = `
types:
  Weapon:
    fields:
      damage: float
      shots: "list<ref<Ammo>>"
  Ammo: { fields: { speed: float } }
  Config:
    singleton: true
    fields: { lives: int }
`;
/** A new project, by the Rust core, as `init` makes one. */
const load = (schema: string, def: string) => new RustSapwood(rustCore(), rustProjectDoc(rustCore(), schema, def));

const PROJECT = `
sheets:
  - name: Weapons
    layouts: { Weapon: [damage, shots] }
    rows:
      - [Weapon, w1, 10, '["a1"]']
      - [Weapon, w2, "=C1*2"]
  - name: Ammo
    rows:
      - [Ammo, a1, 900]
      - [Ammo, a2, 600]
      - [Config]
      - [.lives, 3]
`;
const URL = "http://sapwood.test:8417";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "sapwood-mcp-"));
  dirs.push(d);
  return d;
};

/** An LLM's side of the connection: call a tool, get its text back. */
async function llm(opts: ConnectOptions, io: McpIo) {
  const server = createServer(connect(opts, io));
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new McpClient({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    return { text: r.content.map((c) => c.text).join("\n"), error: r.isError === true };
  };
  const json = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await call(name, args);
    expect(r.error, r.text).toBe(false);
    return JSON.parse(r.text);
  };
  const tools = async () => (await client.listTools()).tools.map((t) => t.name).sort();
  return { client, call, json, tools, instructions: client.getInstructions() };
}

describe("the MCP server, on a local project file", () => {
  const local = async () => {
    const dir = tempDir();
    const file = join(dir, "sapwood.json");
    saveProjectFile(file, load(SCHEMA, PROJECT));
    // Found from a folder below, as the CLI finds it.
    return { file, ...(await llm({}, { cwd: dir, env: { SAPWOOD_CONFIG: join(dir, "none.json") } })) };
  };

  it("writes translations, confirms stale ones, and reads as a locale sees it", async () => {
    const dir = tempDir();
    const file = join(dir, "sapwood.json");
    const schema = `dimensions:\n  locale: { values: [en, fr, fr-CA], base: en, fallback: { fr-CA: fr } }\n${SCHEMA.replace("speed: float", "speed: float, label: { type: string, varies: [locale] }")}`;
    saveProjectFile(file, load(schema, PROJECT));
    const { call, json, instructions } = await llm({}, { cwd: dir, env: { SAPWOOD_CONFIG: join(dir, "none.json") } });
    expect(instructions).toContain('"displayName@fr"');
    expect((await call("patch", { patches: [{ op: "set", id: "a1", fields: { label: "Arrow", "label@fr": "Flèche" } }] })).error).toBe(false);
    expect((await call("patch", { patches: [{ op: "set", id: "a1", fields: { label: "Long arrow" } }] })).error).toBe(false);
    expect(await json("get", { id: "a1" })).toMatchObject({ "label@fr": "Flèche", $stale: ["label@fr"] });
    expect((await call("patch", { patches: [{ op: "set", id: "a1", fields: { $confirmed: ["label@fr"] } }] })).error).toBe(false);
    expect((await json("get", { id: "a1" })).$stale).toBeUndefined();
    expect(await json("get", { id: "a1", locale: "fr-CA" })).toMatchObject({ label: "Flèche", $locale: "fr-CA" });
    expect(await json("query", { type: "Ammo", locale: "fr", where: ["label=Flèche"], idsOnly: true })).toEqual(["a1"]);
    const back = load(schema, PROJECT);
    back.set("a1", { label: "Long arrow" });
    const returned = back.translations("fr", { todo: true }).replace(",Long arrow,,new,", ",Long arrow,Flèche longue,new,");
    expect((await call("patch", { patches: [{ op: "importTranslations", locale: "fr", text: returned }] })).error).toBe(false);
    expect((await json("get", { id: "a1" }))["label@fr"]).toBe("Flèche longue");
  });

  it("reads as a variant sees it", async () => {
    const dir = tempDir();
    const file = join(dir, "sapwood.json");
    saveProjectFile(file, load(`dimensions:\n  platform: { values: [ios, android] }\n${SCHEMA}`, PROJECT));
    const { call, json } = await llm({}, { cwd: dir, env: { SAPWOOD_CONFIG: join(dir, "none.json") } });
    expect((await call("patch", { patches: [{ op: "set", id: "a1", fields: { "speed@ios": 950 } }] })).error).toBe(false);
    expect(await json("get", { id: "a1", variant: "ios" })).toMatchObject({ speed: 950, $variant: { platform: "ios" } });
    expect((await json("get", { id: "a1", variant: "android" })).speed).toBe(900);
    // Stale once its base changes (§15.4), until confirmed.
    expect((await call("patch", { patches: [{ op: "set", id: "a1", fields: { speed: 910 } }] })).error).toBe(false);
    expect((await json("get", { id: "a1" })).$stale).toEqual(["speed@ios"]);
    expect((await call("patch", { patches: [{ op: "set", id: "a1", fields: { speed: 900, $confirmed: ["speed@ios"] } }] })).error).toBe(false);
    expect((await json("get", { id: "a1" })).$stale).toBeUndefined();
    expect(await json("query", { type: "Ammo", variant: "ios", where: ["speed>900"], idsOnly: true })).toEqual(["a1"]);
    expect((await call("get", { id: "a1", variant: "ios,1.4" })).text).toMatch(/"1.4" isn't a value of any dimension.*\[bad-value\]/);
    // The variants page's ops: add, deprecate, preview and retire.
    expect((await call("patch", { patches: [{ op: "addVariantValue", dimension: "platform", value: "switch" }, { op: "setVariantState", dimension: "platform", value: "ios", state: "deprecated" }] })).error).toBe(false);
    const v = await json("variants", {});
    expect(v.dimensions[0].values.map((x: { value: string; state: string; overrides: number }) => [x.value, x.state, x.overrides])).toEqual([["ios", "deprecated", 1], ["android", "active", 0], ["switch", "active", 0]]);
    expect(await json("variants_preview", { dimension: "platform", value: "ios" })).toMatchObject({ columns: [{ column: "speed@ios" }], deleted: [] });
    expect((await call("patch", { patches: [{ op: "retireVariantValue", dimension: "platform", value: "ios" }] })).error).toBe(false);
    expect((await json("get", { id: "a1" }))["speed@ios"]).toBeUndefined();
    expect((await json("variants", {})).dimensions[0].retired).toEqual(["ios"]);
  });

  it("reads, edits all or nothing, and says what to fix", async () => {
    const { file, call, json, tools, instructions } = await local();
    expect(await tools()).toEqual(["apply_schema", "archive_preview", "experiments", "get", "move_preview", "patch", "query", "refs", "schema", "suggest_moves", "validate", "variants", "variants_preview", "wizard_guide", "wizard_preview"]);
    expect(instructions).toContain(`This connection works on the project file ${file}.`);
    expect(await json("get", { id: "w2" })).toMatchObject({ $type: "Weapon", $id: "w2", damage: { $value: 20, $formula: "=C1*2" } });
    expect(await json("get", { id: "Config" })).toMatchObject({ $type: "Config", lives: 3 });
    expect(await json("query", { type: "Ammo", where: ["speed>700"], idsOnly: true })).toEqual(["a1"]);
    expect((await call("schema")).text).toContain("Weapon:");

    const r = await call("patch", {
      patches: [
        { op: "create", type: "Ammo", fields: { $id: "a3", speed: 300 } },
        { op: "set", id: "w1", fields: { shots: ["a1", "a3"] } },
      ],
    });
    expect(r).toEqual({ error: false, text: "Applied 2 patches.\nValidation now: 0 errors, 0 warnings." });
    expect(JSON.parse(readFileSync(file, "utf8").split("\n")[0]!)).toMatchObject({ format: "sapwood-doc", lines: true }); // saved, in lines
    expect(await json("get", { id: "w1" })).toMatchObject({ shots: ["a1", "a3"] });

    // A refusal comes back as a tool error with the API's code, and nothing is applied.
    const bad = await call("patch", {
      patches: [
        { op: "set", id: "a1", fields: { speed: 1 } },
        { op: "set", id: "nope", fields: { speed: 1 } },
      ],
    });
    expect(bad.error).toBe(true);
    expect(bad.text).toMatch(/\[not-found\]$/);
    expect(await json("get", { id: "a1" })).toMatchObject({ speed: 900 });
    const formula = await call("patch", { patches: [{ op: "set", id: "w2", fields: { damage: 5 } }] });
    expect(formula.text).toMatch(/\[formula\]$/);
    // The schema of the patch list is checked before anything runs.
    expect((await call("patch", { patches: [{ op: "explode", id: "w1" }] })).error).toBe(true);
    // A pack and its sheet, with an entity on it.
    const dlc = await call("patch", {
      patches: [
        { op: "createPack", name: "dlc" },
        { op: "createSheet", name: "DLC Ammo", pack: "dlc" },
        { op: "create", type: "Ammo", sheet: "DLC Ammo", pack: "dlc", fields: { $id: "a9", speed: 50 } },
      ],
    });
    expect(dlc.error).toBe(false);
    expect(await json("get", { id: "a9" })).toMatchObject({ $pack: "dlc", $sheet: "DLC Ammo" });
  });

  it("previews a move, then moves entities to another pack", async () => {
    const { call, json, instructions } = await local();
    expect(instructions).toContain("move_preview");
    expect((await call("patch", { patches: [{ op: "createPack", name: "dlc" }] })).error).toBe(false);
    const preview = await json("move_preview", { ids: ["a1"], pack: "dlc" });
    expect(preview).toMatchObject({ moved: [{ id: "a1", type: "Ammo", pack: "dlc" }], breaks: [{ from: "w1", field: "shots", to: "a1" }] });
    expect(await json("get", { id: "a1" })).toMatchObject({ $pack: "root" }); // only a preview
    // w2 (root) has =C1*2, w1's damage, which root can't read in dlc: an error to mend, not a refusal.
    expect((await call("patch", { patches: [{ op: "moveEntities", ids: ["a1", { id: "w1", type: "Weapon" }], pack: "dlc" }] })).text).toBe("Applied 1 patch.\nValidation now: 1 error, 0 warnings.");
    expect([(await json("get", { id: "a1" })).$pack, (await json("get", { id: "w1" })).$pack]).toEqual(["dlc", "dlc"]);
  });

  it("finds references, suggests moves, and renames and moves packs and sheets", async () => {
    const { call, json } = await local();
    const refs = await json("refs", { id: "a1" });
    expect(refs.map((r: { kind: string; owner: string | null; field: string | null }) => [r.kind, r.owner, r.field])).toEqual([["definition", "Ammo a1", null], ["field", "Weapon w1", "shots[0]"]]);
    expect(await json("refs", { id: "a1", type: "Weapon" })).toEqual([]);
    const ok = (patches: unknown[]) => call("patch", { patches }).then((r) => (expect(r.error, r.text).toBe(false), r));
    await ok([{ op: "createPack", name: "dlc" }, { op: "createSheet", name: "More", pack: "dlc" }, { op: "create", type: "Weapon", fields: { $id: "w3", shots: ["a2"] }, sheet: "More", pack: "dlc" }]);
    // a2 is used only from dlc now: it could go down.
    expect(await json("suggest_moves")).toMatchObject([{ id: "a2", type: "Ammo", to: "dlc" }]);
    expect(await json("suggest_moves", { pack: "dlc" })).toEqual([]);
    await ok([{ op: "renamePack", name: "dlc", to: "dlc1" }, { op: "renameSheet", name: "More", to: "Extra", pack: "dlc1" }]);
    expect(await json("get", { id: "w3" })).toMatchObject({ $pack: "dlc1", $sheet: "Extra" });
    await ok([{ op: "createPack", name: "base" }, { op: "movePack", name: "dlc1", parent: "base" }, { op: "moveSheet", name: "Ammo", to: "base" }]);
    expect(await json("get", { id: "a2" })).toMatchObject({ $pack: "base", $sheet: "Ammo" });
  });

  it("reports validation, and changes the schema", async () => {
    const { call, json } = await local();
    expect((await call("patch", { patches: [{ op: "set", id: "w1", fields: { shots: ["missing"] } }] })).text).toContain("Validation now: 1 error");
    const v = await json("validate");
    expect(v.errors).toBe(1);
    expect(v.issues[0]).toMatchObject({ level: "error", sheet: "Weapons", entity: { id: "w1" } });
    await call("patch", { patches: [{ op: "set", id: "w2", fields: { shots: ["missing2"] } }] });
    expect(await json("validate", { limit: 1 })).toMatchObject({ errors: 2, total: 2, offset: 0, next: 1, issues: [{ entity: { id: "w1" } }] });
    expect(await json("validate", { offset: 1 })).toMatchObject({ total: 2, offset: 1, issues: [{ entity: { id: "w2" } }] });
    expect((await json("validate", { level: "warning" })).total).toBe(0);
    const yaml = (await call("schema")).text.replace(/( +)speed: (.*)\n/, "$1speed: $2\n$1mass: float\n");
    expect((await call("apply_schema", { yaml })).text).toMatch(/^Schema updated\./);
    expect((await call("apply_schema", { yaml })).text).toBe("The schema is unchanged.");
  });

  it("writes a wizard with apply_schema, previews it and runs it", async () => {
    const { call, json } = await local();
    expect((await call("wizard_guide")).text).toContain("forEach");
    expect((await call("wizard_guide")).text).toContain("pattern: identifier");
    const wizard = `
wizards:
  Loadout:
    title: "A weapon and its ammo"
    params:
      key: { type: string, required: true, pattern: "^[a-z]+$" }
      speeds: { type: "list<float>", minItems: 1 }
    steps:
      - createPack: "kit_{key}"
        editors: true
    sheet: { name: Weapons, pack: "kit_{key}", create: true }
    rows:
      - { type: Weapon, id: "w_{key}", fields: { damage: 5, shots: "{ammo.ids}" } }
      - name: ammo
        forEach: speeds
        as: s
        type: Ammo
        id: "a_{key}_{s.index}"
        sheet: Ammo
        fields: { speed: "{s.value}" }
`;
    const typo = (await call("schema")).text + wizard.replace("{s.value}", "{s.valu}").replace("{ammo.ids}", "{amo.ids}");
    const refused = await call("apply_schema", { yaml: typo });
    expect(refused.error).toBe(true);
    expect(refused.text).toContain("{amo.ids} names no parameter");
    expect((await call("apply_schema", { yaml: (await call("schema")).text + wizard })).text).toMatch(/^Schema updated\./);
    expect((await call("schema")).text).toContain("Loadout:");

    const preview = await json("wizard_preview", { wizard: "Loadout", params: { key: "ice", speeds: [100, 200] } });
    expect(preview).toMatchObject({ packs: ["kit_ice"], sheets: ["Weapons", "Ammo"], issues: [] });
    expect(preview.made.map((m: { id: string; sheet: string }) => `${m.sheet} ${m.id}`)).toEqual(["Weapons w_ice", "Ammo a_ice_0", "Ammo a_ice_1"]);
    expect((await call("wizard_preview", { wizard: "Loadout", params: { key: "Ice" } })).text).toMatch(/key must match.*\[bad-value\]$/s);

    const ran = await call("patch", { patches: [{ op: "runWizard", wizard: "Loadout", params: { key: "ice", speeds: [100, 200] } }] });
    expect(ran).toEqual({ error: false, text: "Applied 1 patch.\nValidation now: 0 errors, 0 warnings." });
    expect(await json("get", { id: "w_ice" })).toMatchObject({ $pack: "kit_ice", shots: ["a_ice_0", "a_ice_1"] });
    expect(await json("get", { id: "a_ice_1" })).toMatchObject({ $sheet: "Ammo", speed: 200 });
  });
});

describe("the MCP server, on a server", () => {
  function setup() {
    const db = new Db(":memory:");
    const repo = new Repo(db);
    const auth = new Auth(db);
    auth.addUser("bob", "editor", "test");
    repo.init(load(SCHEMA, PROJECT).state, "bob");
    const app = createApp(repo, auth);
    const fetch = async (url: string, init?: RequestInit) => app.request(url, init);
    const dir = tempDir();
    const env = { SAPWOOD_CONFIG: join(dir, ".sapwood", "config.json") };
    const io = { cwd: dir, env, fetch };
    const sw = async (...argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await run(argv, { ...io, out: (l) => out.push(l), err: (l) => err.push(l) });
      return { code, out: out.join("\n"), err: err.join("\n") };
    };
    const token = (scopes = {}) => auth.createToken("bob", { name: "test", scopes }, "test").token;
    return { repo, io, sw, token };
  }

  it("uses your sapwood login, and edits go into your current task, where the CLI sees them", async () => {
    const { io, sw, token } = setup();
    expect((await sw("login", "--server", URL, "--token", token())).code).toBe(0);
    const { call, json, tools, instructions } = await llm({}, io);
    // No tools to land, merge or discard.
    expect(await tools()).toEqual([
      "apply_schema", "archive_preview", "branch_create", "branch_list", "branch_switch", "experiments", "get", "log", "move_preview", "patch", "query", "redo", "refs", "schema",
      "suggest_moves", "task_list", "task_name", "task_new", "task_status", "task_switch", "undo", "validate", "variants", "variants_preview", "wizard_guide", "wizard_preview",
    ]);
    expect(instructions).toContain(`This connection works on the Sapwood server ${URL}.`);
    expect((await call("task_status")).text).toBe("There's no current task on main yet: the first edit starts one.");

    expect((await call("patch", { patches: [{ op: "set", id: "a1", fields: { speed: 950 } }] })).text).toBe("Applied 1 patch (in task 1).\nValidation now: 0 errors, 0 warnings.");
    // bob edits the same task from the CLI, and each sees the other's edits.
    expect((await sw("set", "a2", "speed=650")).out).toBe("Set speed on a2 (task 1).");
    expect(await json("get", { id: "a2" })).toMatchObject({ speed: 650 });
    expect((await sw("get", "a1")).out).toContain('"speed": 950');
    // A move previewed through the server, an entity named with its type.
    expect(await json("move_preview", { ids: [{ id: "a1", type: "Ammo" }, "w1"], pack: "root" })).toMatchObject({ breaks: [], needs: [] });
    expect((await json("refs", { id: "a1" })).map((r: { owner: string }) => r.owner)).toEqual(["Ammo a1", "Weapon w1"]);
    expect(await json("suggest_moves")).toEqual([]);
    expect(await json("task_status")).toMatchObject({ task: { id: 1, changes: 2, owner: "bob" }, behind: 0, conflicts: [], validation: { errors: 0 } });

    expect((await call("undo")).text).toBe("Undid a change in task 1: 1 change now.");
    expect(await json("get", { id: "a2" })).toMatchObject({ speed: 600 });
    expect((await call("redo")).text).toBe("Redid a change in task 1: 2 changes now.");

    // A person lands it.
    expect((await sw("task", "land", "-m", "Faster ammo")).code).toBe(0);
    const log = await json("log");
    expect(log[0]).toMatchObject({ author: "bob", message: "Faster ammo" });
  });

  it("starts and switches tasks and branches when asked, and the CLI follows", async () => {
    const { io, sw, token } = setup();
    expect((await sw("login", "--server", URL, "--token", token())).code).toBe(0);
    const { call, json } = await llm({}, io);
    expect((await call("patch", { patches: [{ op: "set", id: "a1", fields: { speed: 1 } }] })).text).toContain("(in task 1)");

    // A new task becomes the current one, for the CLI too.
    expect((await call("task_new", { name: "Slower ammo" })).text).toBe("Started task 2 on main; it's the current task there now.");
    expect((await call("patch", { patches: [{ op: "set", id: "a2", fields: { speed: 2 } }] })).text).toContain("(in task 2)");
    expect((await sw("task")).out).toMatch(/^Task 2 "Slower ammo" on main/);
    expect((await call("task_name", { name: "Much slower ammo" })).text).toBe("Named task 2.");
    expect(await json("task_list")).toEqual({
      branch: "main",
      tasks: [
        { id: 1, name: null, owner: "bob", state: "open", changes: 1 },
        { id: 2, name: "Much slower ammo", owner: "bob", state: "open", changes: 1, current: true },
      ],
    });
    expect((await call("task_switch", { id: 1 })).text).toBe("Task 1 is now the current task on main.");
    expect(await json("get", { id: "a2" })).toMatchObject({ speed: 600 });

    // A branch, switched to: saved, so the CLI is on it too.
    expect((await call("branch_create", { name: "dev", switch: true })).text).toBe("Created branch dev from main.\nNow on branch dev, for the sapwood command too.");
    expect((await sw("branch")).out).toContain("* dev");
    expect((await call("patch", { patches: [{ op: "set", id: "a1", fields: { speed: 3 } }] })).text).toContain("(in task 3)");
    expect((await json("branch_list")).map((b: { name: string; current?: true }) => [b.name, b.current ?? false])).toEqual([["main", false], ["dev", true]]);
    // Switching to a task elsewhere moves to its branch.
    expect((await call("task_switch", { id: 2 })).text).toBe("Task 2 is now the current task on main.\nNow on branch main, for the sapwood command too.");
    expect((await sw("task")).out).toMatch(/^Task 2 /);
    expect((await call("branch_switch", { name: "nope" })).text).toMatch(/\[not-found\]$/);
  });

  it("keeps a branch switch to itself when --branch fixed the branch", async () => {
    const { io, sw, token } = setup();
    expect((await sw("login", "--server", URL, "--token", token())).code).toBe(0);
    expect((await sw("branch", "create", "dev")).code).toBe(0);
    expect((await sw("branch", "switch", "dev")).code).toBe(0);
    const { call } = await llm({ branch: "dev" }, io);
    expect((await call("branch_switch", { name: "main" })).text).toBe("Now on branch main here (the sapwood command keeps its own).");
    expect((await call("patch", { patches: [{ op: "set", id: "a1", fields: { speed: 3 } }] })).text).toContain("(in task 1)");
    expect((await sw("task", "status", "--branch", "main")).out).toMatch(/^Task 1 on main/);
    expect((await sw("whoami")).out).toContain("branch dev");
  });

  it("follows the branch you switch to, takes $SAPWOOD_TOKEN, and says when you aren't logged in", async () => {
    const { io, sw, token } = setup();
    expect(() => connect({ server: URL }, io)).toThrow(`Not logged in to ${URL}: run sapwood login --server ${URL}`);
    const { call } = await llm({ server: URL }, { ...io, env: { ...io.env, SAPWOOD_TOKEN: token({ noLand: true }) } });
    expect((await call("patch", { patches: [{ op: "set", id: "a1", fields: { speed: 1 } }] })).text).toContain("(in task 1)");

    expect((await sw("login", "--server", URL, "--token", token())).code).toBe(0);
    const saved = await llm({}, io);
    expect((await sw("branch", "create", "dev")).code).toBe(0);
    expect((await sw("branch", "switch", "dev")).code).toBe(0);
    expect((await saved.call("patch", { patches: [{ op: "set", id: "a2", fields: { speed: 1 } }] })).text).toContain("(in task 2)");
    expect((await sw("task")).out).toMatch(/^Task 2 on dev/);
    // Refusals carry the server's code.
    const r = await saved.call("get", { id: "nope" });
    expect([r.error, r.text]).toEqual([true, expect.stringMatching(/\[not-found\]$/)]);
  });
});
