import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { docFromJson, docLines, type Sapwood } from "@thek42/sapwood-core";
import { Auth, type Scopes } from "./auth.ts";
import { Db } from "./db.ts";
import { createApp } from "./http.ts";
import { Repo, type RepoOptions } from "./repo.ts";
import { RustSapwood, transformLoader } from "@thek42/sapwood-core/node";
import { load, PROJECT, rust, sameDoc, SCHEMA } from "./fixtures.ts";

function setup(opts: RepoOptions = {}) {
  const db = new Db(":memory:");
  const repo = new Repo(db, opts);
  const auth = new Auth(db);
  auth.addUser("Ada", "admin", "test");
  auth.addUser("bob", "editor", "test");
  auth.addUser("vic", "viewer", "test");
  repo.init(load(SCHEMA, PROJECT).state, "ada");
  const app = createApp(repo, auth);
  const tokenFor = (login: string, scopes: Scopes = {}) => auth.createToken(login, { name: "test", scopes }, "test").token;
  /** A client for one token: `call("POST /api/…", body)` gives the status and the JSON (or text) back. */
  const as = (token: string) => async (route: string, body?: unknown, headers: Record<string, string> = {}) => {
    const [method, path] = route.split(" ") as [string, string];
    const init: RequestInit = { method, headers: { authorization: `Bearer ${token}`, ...headers } };
    if (body !== undefined) init.body = JSON.stringify(body);
    const res = await app.request(path, init);
    const text = await res.text();
    let json: any = text;
    try {
      json = JSON.parse(text);
    } catch {
      // YAML or empty
    }
    return { status: res.status, json, headers: res.headers };
  };
  return { db, repo, auth, app, tokenFor, as, ada: as(tokenFor("ada")), bob: as(tokenFor("bob")), vic: as(tokenFor("vic")) };
}

describe("the HTTP API", () => {
  it("needs a token", async () => {
    const { app, as } = setup();
    const r = await app.request("/api/branches");
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain("Bearer");
    expect((await as("swd_nope")("GET /api/me")).status).toBe(401);
    expect((await app.request("/healthz")).status).toBe(200);
  });

  it("reads at a branch head", async () => {
    const { vic } = setup();
    expect((await vic("GET /api/me")).json).toEqual({ login: "vic", role: "viewer", scopes: {}, token: expect.any(Number) });
    expect((await vic("GET /api/branches")).json.map((b: { name: string }) => b.name)).toEqual(["main"]);
    expect((await vic("GET /api/branches/main/entities/w1")).json).toMatchObject({ $type: "Weapon", damage: 10, shots: ["a1"] });
    expect((await vic("GET /api/branches/main/entities/nope")).json.error.code).toBe("not-found");
    expect((await vic("GET /api/branches/main/singletons/Config")).json.lives).toBe(3);
    const q = await vic("GET /api/branches/main/query/Ammo?where=speed%3E700");
    expect(q.json.map((e: { $id: string }) => e.$id)).toEqual(["a1"]);
    expect((await vic("GET /api/branches/main/query/Ammo?where=nonsense")).status).toBe(400);
    expect((await vic("GET /api/branches/main/schema")).json).toContain("Weapon:");
    expect((await vic("GET /api/branches/main/validate")).json).toEqual({ errors: 0, warnings: 0, total: 0, offset: 0, issues: [] });
    expect((await vic("GET /api/branches/main/validate?offset=3&limit=10&level=error&sheet=Weapons")).json).toEqual({ errors: 0, warnings: 0, total: 0, offset: 3, issues: [] });
    expect((await vic("GET /api/branches/main/validate?limit=x")).status).toBe(400);
    expect((await vic("GET /api/branches/main/validate?level=bad")).status).toBe(400);
    expect((await vic("GET /api/branches/main/validate?sheet=Nowhere")).status).toBe(404);
    expect((await vic("GET /api/branches/main/commits")).json).toHaveLength(1);
  });

  it("edits go into the caller's current task, and land", async () => {
    const { bob, vic } = setup();
    const w = await bob("POST /api/branches/main/patches", [{ op: "set", id: "w1", fields: { damage: 15 } }]);
    expect(w.status).toBe(200);
    const id = w.json.task.id;
    expect(w.json.task).toMatchObject({ owner: "bob", state: "open", changes: 1 });
    expect((await bob("GET /api/branches/main/tasks/current")).json.id).toBe(id);
    expect((await bob(`GET /api/tasks/${id}/entities/w2`)).json.damage.$value).toBe(30);
    expect((await vic("GET /api/branches/main/entities/w1")).json.damage).toBe(10); // not landed yet
    expect((await vic(`GET /api/tasks/${id}`)).json).toMatchObject({ behind: 0, conflicts: [], validation: { errors: 0 } });
    expect((await vic(`GET /api/tasks/${id}/ops`)).json).toHaveLength(1);
    expect((await vic(`GET /api/tasks/${id}/diff`)).json.sheets).toMatchObject([{ name: "Weapons", entities: [{ id: "w1", fields: [{ before: "10", after: "15" }] }] }]);
    expect((await bob(`POST /api/tasks/${id}/undo`)).json.done).toBe(true);
    expect((await bob(`POST /api/tasks/${id}/redo`)).json.done).toBe(true);
    const land = await bob(`POST /api/tasks/${id}/land`, { message: "Buff w1" });
    expect(land.status).toBe(201);
    expect((await vic("GET /api/branches/main/entities/w1")).json.damage).toBe(15);
    const log = (await vic("GET /api/branches/main/commits")).json;
    expect(log[0]).toMatchObject({ message: "Buff w1", author: "bob", task: id });
    expect((await vic(`GET /api/commits/${log[1].id}/entities/w1`)).json.damage).toBe(10);
    expect((await vic(`GET /api/commits/${log[0].id}`)).json.ops).toHaveLength(1);
    expect((await vic(`GET /api/commits/${log[0].id}/diff`)).json.sheets).toMatchObject([{ name: "Weapons", entities: [{ id: "w1" }] }]);
    expect((await vic(`GET /api/commits/${log[1].id}/diff?limit=1`)).json.sheets[0]).toMatchObject({ status: "added", more: expect.any(Number) });
    expect((await vic(`GET /api/commits/${log[0].id}/diff?limit=x`)).status).toBe(400);
  });

  it("says each experiment's state as landed on the branch, so going live can be taken back only before it lands", async () => {
    const { bob } = setup();
    const w = await bob("POST /api/branches/main/patches", [{ op: "createExperiment", name: "t", arms: ["b"] }, { op: "setExperiment", experiment: "t", state: "live" }]);
    const id = w.json.task.id;
    const at = async (place: string) => (await bob(`GET ${place}/experiments?wait=1`)).json.experiments.map((x: { state: string; landed: string | null }) => [x.state, x.landed]);
    expect(await at(`/api/tasks/${id}`)).toEqual([["live", null]]);
    expect((await bob(`POST /api/tasks/${id}/land`, { message: "t live" })).status).toBe(201);
    expect(await at("/api/branches/main")).toEqual([["live", "live"]]);
    const next = (await bob("POST /api/branches/main/patches", [{ op: "setExperiment", experiment: "t", arms: ["b", "c"] }])).json.task.id;
    expect(await at(`/api/tasks/${next}`)).toEqual([["live", "live"]]);
  });

  it("refusals carry a code and status", async () => {
    const { bob, vic } = setup();
    expect((await vic("POST /api/branches/main/patches", [{ op: "set", id: "w1", fields: { damage: 1 } }])).status).toBe(403);
    const f = await bob("POST /api/branches/main/patches", [{ op: "set", id: "w2", fields: { damage: 1 } }]);
    expect([f.status, f.json.error.code]).toEqual([409, "formula"]);
    const bad = await bob("POST /api/branches/main/patches", [{ op: "set", id: "w1", fields: { damage: "lots" } }]);
    expect([bad.status, bad.json.error.code]).toEqual([400, "bad-value"]);
    expect((await bob("POST /api/branches/main/patches", { nope: 1 })).status).toBe(400);
    expect((await bob("POST /api/branches/main/schema", { yaml: "types: {}" })).status).toBe(403); // a Developer's
    const t = (await bob("POST /api/branches/main/tasks", { name: "Broken" })).json;
    await bob(`POST /api/tasks/${t.id}/patches`, [{ op: "set", id: "w1", fields: { shots: ["nope"] } }]);
    const land = await bob(`POST /api/tasks/${t.id}/land`);
    expect([land.status, land.json.error.code, land.json.error.validation.errors]).toEqual([422, "invalid", 1]);
    expect((await vic("GET /api/nothing")).status).toBe(404);
  });

  it("conflicts come back with IDs to resolve them by", async () => {
    const { ada, bob } = setup();
    const a = (await ada("POST /api/branches/main/tasks", {})).json.id;
    const b = (await bob("POST /api/branches/main/tasks", {})).json.id;
    await ada(`POST /api/tasks/${a}/patches`, [{ op: "set", id: "a1", fields: { speed: 1 } }]);
    await bob(`POST /api/tasks/${b}/patches`, [{ op: "set", id: "a1", fields: { speed: 2 } }]);
    await ada(`POST /api/tasks/${a}/land`);
    const st = (await bob(`GET /api/tasks/${b}`)).json;
    expect(st.conflicts).toHaveLength(1);
    expect(st.conflicts[0].where).toEqual({ sheet: "Ammo", cell: "C1" });
    const refused = await bob(`POST /api/tasks/${b}/land`);
    expect([refused.status, refused.json.error.code, refused.json.error.conflicts.length]).toEqual([409, "conflict", 1]);
    expect((await bob(`POST /api/tasks/${b}/land`, { resolutions: { [st.conflicts[0].id]: "mine" } })).status).toBe(201);
    expect((await bob("GET /api/branches/main/entities/a1")).json.speed).toBe(2);
  });

  it("schema apply, by a Developer", async () => {
    const { ada } = setup();
    const yaml = (await ada("GET /api/branches/main/schema")).json as string;
    const r = await ada("POST /api/branches/main/schema", { yaml: yaml.replace("speed:", "velocity:") });
    expect(r.status).toBe(200);
    await ada(`POST /api/tasks/${r.json.task.id}/land`);
    expect((await ada("GET /api/branches/main/entities/a1")).json.velocity).toBe(900);
  });

  it("exports with the schema's export plugins, from its plugins folder only", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sapwood-plugins-"));
    const plugins = join(dir, "plugins");
    mkdirSync(join(plugins, "node_modules", "@game", "tag"), { recursive: true });
    writeFileSync(join(plugins, "node_modules", "@game", "tag", "package.json"), JSON.stringify({ name: "@game/tag", main: "index.js", type: "module" }));
    writeFileSync(join(plugins, "node_modules", "@game", "tag", "index.js"), "export default (input) => ({ ...input.file, tag: input.options.tag });\n");
    writeFileSync(join(plugins, "local.mjs"), "export default (input) => ({ ...input.file, local: true });\n");
    writeFileSync(join(dir, "outside.mjs"), "export default (input) => input.file;\n");
    const withPlugins = async (ada: ReturnType<typeof setup>["ada"], list: string) => {
      const yaml = (await ada("GET /api/branches/main/schema")).json as string;
      const r = await ada("POST /api/branches/main/schema", { yaml: `${yaml.split("\nexport:")[0]}\nexport:\n${list}` });
      expect(r.status).toBe(200);
      expect((await ada(`POST /api/tasks/${r.json.task.id}/land`)).status).toBe(201);
    };
    const { ada, vic } = setup({ plugins: transformLoader(plugins, { confined: true }) });
    await withPlugins(ada, '  tag: { transform: "@game/tag", options: { tag: hi } }\n  local: { transform: ./local.mjs }\n');
    const root = (await vic("GET /api/branches/main/export/root.json")).json;
    expect([root.tag, root.local]).toEqual(["hi", true]);
    expect((await vic("GET /api/branches/main/export/manifest.json")).json.plugins).toEqual(["tag", "local"]);
    expect((await vic("GET /api/branches/main/export/root.json?skipPlugins=1")).json.tag).toBeUndefined();
    // Nothing outside the folder: no paths out of it, no absolute paths.
    await withPlugins(ada, "  out: { transform: ../outside.mjs }\n");
    expect((await vic("GET /api/branches/main/export")).json.error).toMatchObject({ code: "plugin", message: "Export plugin out: ../outside.mjs is outside this server's plugins folder" });
    await withPlugins(ada, `  out: { transform: ${JSON.stringify(join(dir, "outside.mjs"))} }\n`);
    expect((await vic("GET /api/branches/main/export")).json.error.message).toMatch(/name a package, or a path inside this server's plugins folder/);
    // A server with no plugins folder: refused, unless skipped.
    const other = setup();
    await withPlugins(other.ada, '  tag: { transform: "@game/tag" }\n');
    const r = await other.vic("GET /api/branches/main/export");
    expect([r.status, r.json.error.code, r.json.error.plugins]).toEqual([422, "plugins", ["tag"]]);
    expect((await other.vic("GET /api/branches/main/export?skipPlugins=1")).status).toBe(200);
  });

  it("exports with ETags", async () => {
    const { bob, vic } = setup();
    const list = (await vic("GET /api/branches/main/export")).json.files;
    expect(list.map((f: { path: string }) => f.path).sort()).toEqual(["manifest.json", "root.json"]);
    const root = list.find((f: { path: string }) => f.path === "root.json");
    const r = await vic("GET /api/branches/main/export/root.json");
    expect(r.headers.get("etag")).toBe(root.etag);
    expect(r.json.singletons).toEqual({ Config: { lives: 3 } });
    expect((await vic("GET /api/branches/main/export/root.json", undefined, { "if-none-match": root.etag })).status).toBe(304);
    const t = (await bob("POST /api/branches/main/patches", [{ op: "setSingleton", type: "Config", fields: { lives: 4 } }])).json.task.id;
    await bob(`POST /api/tasks/${t}/land`);
    const after = await vic("GET /api/branches/main/export/root.json", undefined, { "if-none-match": root.etag });
    expect(after.status).toBe(200);
    expect(after.json.singletons.Config.lives).toBe(4);
    expect((await vic("GET /api/branches/main/export/nope.json")).status).toBe(404);
  });

  it("tokens can be read-only, no-land, or for some branches", async () => {
    const { as, tokenFor, bob, ada } = setup();
    const ro = as(tokenFor("bob", { readOnly: true }));
    expect((await ro("GET /api/branches/main/entities/w1")).status).toBe(200);
    expect((await ro("POST /api/branches/main/patches", [{ op: "set", id: "w1", fields: { damage: 1 } }])).json.error.message).toContain("read-only");
    const llm = as(tokenFor("bob", { noLand: true }));
    const id = (await llm("POST /api/branches/main/patches", [{ op: "set", id: "w1", fields: { damage: 1 } }])).json.task.id;
    expect((await llm(`POST /api/tasks/${id}/land`)).status).toBe(403);
    expect((await bob(`POST /api/tasks/${id}/land`)).status).toBe(201); // a person lands it
    await ada("POST /api/branches", { name: "staging" });
    const st = as(tokenFor("bob", { branches: ["staging"] }));
    expect((await st("GET /api/branches")).json.map((b: { name: string }) => b.name)).toEqual(["staging"]);
    expect((await st("GET /api/branches/main/entities/w1")).status).toBe(403);
    expect((await st("POST /api/branches/staging/patches", [{ op: "set", id: "w1", fields: { damage: 2 } }])).status).toBe(200);
    const capped = as(tokenFor("ada", { role: "viewer" }));
    expect((await capped("GET /api/me")).json.role).toBe("viewer");
    // A token can only make tokens as limited as itself.
    const made = (await ro("POST /api/tokens", { name: "more", scopes: { readOnly: false } })).status;
    expect(made).toBe(403); // a read-only token can't write, and making a token is a write
    const fromLlm = (await llm("POST /api/tokens", { name: "more", scopes: {} })).json;
    expect(fromLlm.info.scopes).toEqual({ noLand: true });
  });

  it("users and roles are an Admin's", async () => {
    const { ada, bob, as, auth } = setup();
    expect((await bob("GET /api/users")).status).toBe(403);
    expect((await ada("POST /api/users", { login: "Cy", role: "developer" })).json).toMatchObject({ login: "cy", role: "developer" });
    expect((await ada("POST /api/users", { login: "cy", role: "editor" })).status).toBe(409);
    expect((await ada("PATCH /api/users/bob", { role: "viewer" })).json.role).toBe("viewer");
    expect((await bob("POST /api/branches/main/patches", [{ op: "set", id: "w1", fields: { damage: 1 } }])).status).toBe(403); // the role is read per request
    expect((await ada("PATCH /api/users/ada", { role: "editor" })).status).toBe(409); // the last Admin
    const { token, info } = auth.createToken("cy", { name: "x" }, "test");
    expect((await as(token)("GET /api/me")).status).toBe(200);
    expect((await ada(`DELETE /api/tokens/${info.id}`)).json.revoked).toBe(true);
    expect((await as(token)("GET /api/me")).status).toBe(401);
  });

  it("the admin page: everyone's tokens with when last used, removing users, the audit log, discarded branches back", async () => {
    const { ada, bob, as, auth } = setup();
    const cy = auth.createToken("bob", { name: "laptop" }, "test");
    await as(cy.token)("GET /api/me");
    expect((await bob("GET /api/tokens?all=1")).status).toBe(403);
    const all = (await ada("GET /api/tokens?all=1")).json as { user: string; name: string; lastUsed: string | null }[];
    expect(all.find((t) => t.user === "bob" && t.name === "laptop")!.lastUsed).not.toBeNull();
    expect(new Set(all.map((t) => t.user))).toEqual(new Set(["ada", "bob", "vic"]));
    expect((await ada("GET /api/me")).json.token).toEqual(expect.any(Number));
    // Removing: not yourself, nor by a non-Admin; the removed user's tokens stop working.
    expect((await ada("DELETE /api/users/ada")).status).toBe(409);
    expect((await bob("DELETE /api/users/vic")).status).toBe(403);
    expect((await ada("DELETE /api/users/bob")).json).toMatchObject({ login: "bob" });
    expect((await as(cy.token)("GET /api/me")).status).toBe(401);
    expect((await ada("GET /api/users")).json.map((u: { login: string }) => u.login)).toEqual(["ada", "vic"]);
    expect(((await ada("GET /api/tokens?all=1")).json as { user: string; revoked: boolean }[]).filter((t) => t.user === "bob").every((t) => t.revoked)).toBe(true);
    // The audit log, newest first, and paged.
    const log = (await ada("GET /api/audit?limit=2")).json as { id: number; action: string; actor: string }[];
    expect(log[0]).toMatchObject({ action: "user.remove", actor: "ada" });
    expect(log).toHaveLength(2);
    expect(((await ada(`GET /api/audit?limit=1&before=${log[1]!.id}`)).json as { id: number }[])[0]!.id).toBeLessThan(log[1]!.id);
    expect((await bob("GET /api/audit")).status).toBe(401); // bob's gone
    // A discarded branch comes back.
    await ada("POST /api/branches", { name: "old", from: "main" });
    await ada("DELETE /api/branches/old");
    expect((await ada("POST /api/branches/old/undiscard")).json).toMatchObject({ name: "old", archived: false });
    expect((await ada("POST /api/branches/old/undiscard")).status).toBe(409);
  });

  it("merge and sync", async () => {
    const { bob, vic, as, tokenFor } = setup();
    await bob("POST /api/branches", { name: "dev" });
    let t = (await bob("POST /api/branches/dev/patches", [{ op: "set", id: "a1", fields: { speed: 1 } }])).json.task.id;
    await bob(`POST /api/tasks/${t}/land`);
    t = (await bob("POST /api/branches/main/patches", [{ op: "set", id: "a1", fields: { speed: 2 } }])).json.task.id;
    await bob(`POST /api/tasks/${t}/land`);
    const cmp = (await vic("GET /api/branches/dev/compare")).json;
    expect(cmp).toMatchObject({ behind: 1, ahead: 1 });
    expect(cmp.conflicts[0].where).toEqual({ sheet: "Ammo", cell: "C1" });
    expect((await vic("POST /api/branches/dev/sync")).status).toBe(403);
    expect((await as(tokenFor("bob", { noLand: true }))("POST /api/branches/dev/merge")).status).toBe(403);
    const refused = await bob("POST /api/branches/dev/merge");
    expect([refused.status, refused.json.error.code]).toEqual([409, "conflict"]);
    const m = await bob("POST /api/branches/dev/merge", { message: "Ship dev", resolutions: { [cmp.conflicts[0].id]: "mine" } });
    expect(m.status).toBe(201);
    expect(m.json.sync).not.toBeNull();
    expect(m.json.merge).toMatchObject({ branch: "main", message: "Ship dev" });
    expect((await vic("GET /api/branches/main/entities/a1")).json.speed).toBe(1);
    expect((await vic("POST /api/branches/main/sync", {})).status).toBe(403);
    expect((await bob("POST /api/branches/main/sync", {})).json.error.code).toBe("bad-request");
  });

  it("revert and restore", async () => {
    const { bob, vic } = setup();
    const point = (await vic("GET /api/branches/main/commits")).json[0].id as string;
    let t = (await bob("POST /api/branches/main/patches", [{ op: "set", id: "a1", fields: { speed: 1 } }])).json.task.id;
    const c = (await bob(`POST /api/tasks/${t}/land`)).json.commit;
    expect((await vic(`GET /api/commits/${c.id.slice(0, 6)}`)).json.id).toBe(c.id); // a start of the ID will do
    expect((await vic(`POST /api/commits/${c.id}/revert`)).status).toBe(403);
    const r = await bob(`POST /api/commits/${c.id.slice(0, 8)}/revert`);
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ task: { branch: "main", owner: "bob", state: "open" }, conflicts: [] });
    expect((await bob(`GET /api/tasks/${r.json.task.id}/entities/a1`)).json.speed).toBe(900);
    await bob(`POST /api/tasks/${r.json.task.id}/land`);
    expect((await vic("GET /api/branches/main/entities/a1")).json.speed).toBe(900);
    t = (await bob("POST /api/branches/main/patches", [{ op: "delete", id: "a2" }])).json.task.id;
    await bob(`POST /api/tasks/${t}/land`);
    const back = await bob("POST /api/branches/main/restore", { commit: point });
    expect(back.status).toBe(201);
    await bob(`POST /api/tasks/${back.json.task.id}/land`);
    expect((await vic("GET /api/branches/main/entities/a2")).json.speed).toBe(600);
    expect((await bob("POST /api/branches/main/restore", {})).status).toBe(400);
    expect((await bob("POST /api/commits/zzzz/revert")).status).toBe(404);
  });

  it("branches", async () => {
    const { bob, vic } = setup();
    expect((await bob("POST /api/branches", { name: "qa/build-7" })).status).toBe(201);
    const enc = encodeURIComponent("qa/build-7");
    const id = (await bob(`POST /api/branches/${enc}/patches`, [{ op: "set", id: "a2", fields: { speed: 5 } }])).json.task.id;
    await bob(`POST /api/tasks/${id}/land`);
    expect((await vic(`GET /api/branches/${enc}/entities/a2`)).json.speed).toBe(5);
    expect((await vic("GET /api/branches/main/entities/a2")).json.speed).toBe(600);
    expect((await vic(`DELETE /api/branches/${enc}`)).status).toBe(403);
    expect((await bob(`DELETE /api/branches/${enc}`)).json.archived).toBe(true);
    expect((await vic("GET /api/branches?archived=1")).json).toHaveLength(2);
  });

  it("a client keeps its own copy of a task, writes ops into it, and is told when it's behind", async () => {
    const { bob, ada, vic, tokenFor, as } = setup();
    const id = (await bob("POST /api/branches/main/tasks", {})).json.id;
    // The client builds its project from the task's document, with the task's ID salt.
    const load = async () => {
      const r = (await bob(`GET /api/tasks/${id}/doc`)).json;
      const p = new RustSapwood(rust(), rust().Doc.fromLines([...docLines(docFromJson(r.doc))]), `${id}_`);
      return { p, rev: r.task.rev as number };
    };
    let { p, rev } = await load();
    const same = async () => sameDoc(docFromJson((await bob(`GET /api/tasks/${id}/doc`)).json.doc), p);
    const weapons = [...p.doc.sheets.values()].find((s) => s.name === "Weapons")!.id;
    /** What's typed in a cell, by its row and column from 0. */
    const type = (row: number, col: number, input: string) => p.editSheet("Weapons", { kind: "cells", cells: [{ row, col, input }] });
    // Edits made here, then sent: the server ends up with the same document.
    for (const e of [type(0, 2, "12"), p.editSheet("Weapons", { kind: "insert", axis: "row", at: 2, count: 1 }), type(2, 0, "Weapon"), type(2, 1, "w3"), type(2, 2, "=C1+1")]) {
      const w = await bob(`POST /api/tasks/${id}/ops`, { ops: e.ops, rev });
      expect(w.status).toBe(200);
      expect(w.json.task.rev).toBe(rev + 1);
      rev = w.json.task.rev;
    }
    expect(await same()).toBe(true);
    expect((await bob(`GET /api/tasks/${id}/entities/w3`)).json.damage.$value).toBe(13);
    // Undo and redo answer with the ops they applied, for the client to apply too.
    const u = await bob(`POST /api/tasks/${id}/undo`, { rev });
    expect(u.json.done).toBe(true);
    p.advance(u.json.ops);
    rev = u.json.task.rev;
    expect(await same()).toBe(true);
    const r = await bob(`POST /api/tasks/${id}/redo`, { rev });
    p.advance(r.json.ops);
    rev = r.json.task.rev;
    expect(await same()).toBe(true);
    // Something else writes into the task (the CLI, an LLM): the client's next write is refused.
    await bob(`POST /api/tasks/${id}/patches`, [{ op: "set", id: "w1", fields: { damage: 20 } }]);
    const stale = await bob(`POST /api/tasks/${id}/ops`, { ops: type(0, 2, "99").ops, rev });
    expect(stale.status).toBe(409);
    expect(stale.json.error).toMatchObject({ code: "stale", rev: rev + 1 });
    expect((await bob(`POST /api/tasks/${id}/undo`, { rev })).json.error.code).toBe("stale");
    ({ p, rev } = await load());
    expect(p.get("w1")["damage"]).toBe(20);
    // Another task lands: the next read rebases this one, and its revision moves on.
    const other = (await ada("POST /api/branches/main/patches", [{ op: "set", id: "a2", fields: { speed: 650 } }])).json.task.id;
    await ada(`POST /api/tasks/${other}/land`, {});
    const after = (await bob(`GET /api/tasks/${id}/doc`)).json;
    expect(after.task.rev).toBeGreaterThan(rev);
    expect(after.task.base).toBe((await vic("GET /api/branches/main")).json.head);
    // A head, or a commit, gives its document too.
    expect(docFromJson((await vic("GET /api/branches/main/doc")).json.doc).sheets.size).toBe(2);
    // Refused: a Viewer, a malformed op, an op that doesn't apply, a pack by an Editor, a landed task.
    expect((await vic(`POST /api/tasks/${id}/ops`, { ops: [] })).status).toBe(403);
    const bad = await bob(`POST /api/tasks/${id}/ops`, { ops: [{ kind: "setCell", sheet: weapons }] });
    expect(bad.status).toBe(422);
    expect(bad.json.error).toMatchObject({ code: "bad-op", message: "ops[0].row: expected a non-empty string" });
    expect((await bob(`POST /api/tasks/${id}/ops`, { ops: [{ kind: "setCell", sheet: "nowhere", row: "r1", col: "c1", content: null }] })).json.error.code).toBe("bad-op");
    expect((await bob(`POST /api/tasks/${id}/ops`, { ops: [{ kind: "createPack", pack: "px", name: "dlc", parent: "root" }] })).status).toBe(403);
    expect((await bob(`POST /api/tasks/${id}/ops`, { ops: [{ kind: "setSchema", id: "t1", key: "name", value: "X" }] })).json.error.message).toContain("YAML");
    await bob(`POST /api/tasks/${id}/land`, {});
    expect((await bob(`POST /api/tasks/${id}/ops`, { ops: type(1, 2, "1").ops })).json.error.code).toBe("state");
    // A Developer may make a pack.
    const dev = as(tokenFor("ada", { role: "developer" }));
    const t2 = (await dev("POST /api/branches/main/tasks", {})).json.id;
    expect((await dev(`POST /api/tasks/${t2}/ops`, { ops: [{ kind: "createPack", pack: "px", name: "dlc", parent: "root" }] })).status).toBe(200);
  });

  it("signs a browser in with a token, as a session no more able than the token", async () => {
    const { app, tokenFor, auth } = setup();
    const post = (body: unknown, headers: Record<string, string> = { "x-sapwood-request": "1" }) =>
      app.request("/auth/token", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    expect((await post({ token: tokenFor("bob") }, {})).status).toBe(403); // no write header: a form on another site
    expect((await post({ token: "swd_nope" })).status).toBe(401);
    const r = await post({ token: tokenFor("ada", { readOnly: true }) });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ login: "ada", role: "admin" });
    const cookie = /sapwood_session=([^;]+)/.exec(r.headers.get("set-cookie") ?? "")![1]!;
    expect(r.headers.get("set-cookie")).toContain("HttpOnly");
    const me = await app.request("/api/me", { headers: { cookie: `sapwood_session=${cookie}` } });
    expect(((await me.json()) as { scopes: unknown }).scopes).toEqual({ readOnly: true });
    expect(auth.tokens("ada").at(-1)).toMatchObject({ name: "Web sign-in", scopes: { readOnly: true } });
  });

  it("serves the web app, with index.html for its own routes", async () => {
    const base = mkdtempSync(join(tmpdir(), "sapwood-web-"));
    const dir = join(base, "dist");
    mkdirSync(join(dir, "assets"), { recursive: true });
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>Sapwood</title>");
    writeFileSync(join(dir, "assets", "app-abc123.js"), "console.log(1)");
    writeFileSync(join(base, "secret.txt"), "no");
    const db = new Db(":memory:");
    const repo = new Repo(db);
    repo.init(load(SCHEMA, PROJECT).state, "ada");
    const app = createApp(repo, new Auth(db), { web: dir });
    const page = await app.request("/");
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(page.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(page.headers.get("content-security-policy")).toContain("script-src 'self' 'wasm-unsafe-eval'"); // the core, as WebAssembly
    expect(await (await app.request("/branches/main/sheets/Weapons")).text()).toContain("<title>Sapwood");
    const js = await app.request("/assets/app-abc123.js");
    expect(js.headers.get("content-type")).toContain("text/javascript");
    expect(js.headers.get("cache-control")).toContain("immutable");
    expect((await app.request("/assets/missing.js")).status).toBe(404);
    expect((await app.request("/..%2fsecret.txt")).status).toBe(404);
    expect((await app.request("/api/branches")).status).toBe(401); // the API is still the API
    expect((await app.request("/api/nope")).status).toBe(401);
  });

  it("a wizard that makes packs is a Developer's to run, unless its step allows Editors", async () => {
    const { ada, bob } = setup();
    const wizards = `
wizards:
  Event:
    params: { key: { type: string, required: true } }
    steps: [{ createPack: "ev_{key}" }]
    sheet: { pack: "ev_{key}", name: Ammo, create: true }
    rows: [{ type: Ammo, id: "a_{key}", fields: { speed: 1 } }]
  OpenEvent:
    params: { key: { type: string, required: true } }
    steps: [{ createPack: "open_{key}", editors: true }]
    sheet: { pack: "open_{key}", name: Ammo, create: true }
    rows: [{ type: Ammo, id: "o_{key}", fields: { speed: 1 } }]
`;
    const put = await ada("POST /api/branches/main/schema", { yaml: SCHEMA + wizards });
    expect(put.status).toBe(200);
    expect((await ada(`POST /api/tasks/${put.json.task.id}/land`, { message: "Wizards" })).status).toBe(201);
    expect((await bob("POST /api/branches/main/patches", [{ op: "runWizard", wizard: "Event", params: { key: "x" } }])).status).toBe(403);
    const ok = await bob("POST /api/branches/main/patches", [{ op: "runWizard", wizard: "OpenEvent", params: { key: "x" } }]);
    expect(ok.status).toBe(200);
    expect((await bob(`GET /api/tasks/${ok.json.task.id}/entities/o_x`)).json).toMatchObject({ $pack: "open_x" });
    const preview = await bob("GET /api/branches/main/wizard-preview?wizard=OpenEvent&params=" + encodeURIComponent('{"key":"y"}'));
    expect(preview.json).toMatchObject({ packs: ["open_y"], made: [{ id: "o_y", sheet: "Ammo", cell: "A1" }] });
  });

  it("an Editor makes sheets, and only a Developer makes packs", async () => {
    const { ada, bob } = setup();
    expect((await bob("POST /api/branches/main/patches", [{ op: "createPack", name: "dlc" }])).status).toBe(403);
    expect((await ada("POST /api/branches/main/patches", [{ op: "createPack", name: "dlc" }])).status).toBe(200);
    const w = await bob("POST /api/branches/main/patches", [{ op: "createSheet", name: "More" }, { op: "create", type: "Ammo", sheet: "More", fields: { $id: "a3", speed: 5 } }]);
    expect(w.status).toBe(200);
    expect((await bob(`GET /api/tasks/${w.json.task.id}/entities/a3`)).json).toMatchObject({ $sheet: "More", speed: 5 });
    // Renaming and moving: sheets an Editor's, packs a Developer's, as patches and as ops.
    expect((await bob("POST /api/branches/main/patches", [{ op: "renameSheet", name: "More", to: "Extra" }])).status).toBe(200);
    expect((await bob("POST /api/branches/main/patches", [{ op: "renamePack", name: "dlc", to: "season1" }])).status).toBe(403);
    expect((await bob("POST /api/branches/main/patches", [{ op: "movePack", name: "dlc", parent: "root" }])).status).toBe(403);
    expect((await bob(`POST /api/tasks/${w.json.task.id}/ops`, { ops: [{ kind: "setPackParent", pack: "dlc", parent: "root" }] })).status).toBe(403);
    expect((await ada("POST /api/branches/main/patches", [{ op: "renamePack", name: "dlc", to: "season1" }])).status).toBe(200);
    // Ordering and deleting likewise; a sheet read by formulas elsewhere isn't deleted.
    expect((await bob("POST /api/branches/main/patches", [{ op: "orderSheet", name: "Extra", after: null }])).status).toBe(200);
    expect((await bob("POST /api/branches/main/patches", [{ op: "orderPack", name: "season1", after: null }])).status).toBe(403);
    expect((await bob(`POST /api/tasks/${w.json.task.id}/ops`, { ops: [{ kind: "orderPack", pack: "dlc", after: null }] })).status).toBe(403);
    expect((await bob("POST /api/branches/main/patches", [{ op: "deletePack", name: "season1" }])).status).toBe(403);
    await bob("POST /api/branches/main/patches", [{ op: "set", id: "a3", fields: { speed: { $formula: "=Ammo!C1" } } }]);
    const used = await bob("POST /api/branches/main/patches", [{ op: "deleteSheet", name: "Ammo" }]);
    expect([used.status, used.json.error.code]).toEqual([409, "in-use"]);
    expect((await bob("POST /api/branches/main/patches", [{ op: "deleteSheet", name: "Extra" }])).status).toBe(200);
    expect((await ada("POST /api/branches/main/patches", [{ op: "deletePack", name: "season1" }])).status).toBe(200);
  });
});

describe("a large project's edits, by position (DESIGN §12.4 step 5)", () => {
  it("go in as sheet patches, refused as stale when the task moved on since what was read", async () => {
    const { bob } = setup();
    const id = (await bob("POST /api/branches/main/patches", [{ op: "set", id: "w1", fields: { damage: 11 } }])).json.task.id as number;
    const o = await bob(`GET /api/tasks/${id}/outline`);
    expect(o.json.task).toMatchObject({ id, rev: expect.any(Number) });
    const rev = o.json.task.rev as number;
    const typed = { op: "sheet", sheet: "Weapons", edit: { kind: "cells", cells: [{ row: 0, col: 2, input: "=7*2" }] } };
    const w = await bob(`POST /api/tasks/${id}/patches`, { patches: [typed], rev });
    expect(w.status).toBe(200);
    expect(w.json.task.rev).toBe(rev + 1);
    expect((await bob(`GET /api/tasks/${id}/entities/w1`)).json.damage).toEqual({ $value: 14, $formula: "=7*2" });
    // Made on what was read before that write: refused, and nothing changes.
    const stale = await bob(`POST /api/tasks/${id}/patches`, { patches: [{ ...typed, edit: { kind: "insert", axis: "row", at: 0, count: 1 } }], rev });
    expect(stale.status).toBe(409);
    expect(stale.json.error.code).toBe("stale");
    expect((await bob(`GET /api/tasks/${id}/sheets/${Object.keys(o.json.rows as object)[0]}/rows?from=0&count=1`)).json.rows[0].cells[1].input).toBe("w1");
    // Undone on the server, without a revision.
    expect((await bob(`POST /api/tasks/${id}/undo`)).json.done).toBe(true);
    expect((await bob(`GET /api/tasks/${id}/entities/w1`)).json.damage).toBe(11);
  });
});
