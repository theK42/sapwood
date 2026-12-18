// The Rust core's copies of branches' heads (docs/rust-core.md, step 4): they follow commits,
// answer as this core does, and nothing depends on them. Skipped if it isn't built (npm run rust).
import { afterEach, describe, expect, it } from "vitest";
import { Sapwood, type Patch } from "@thek42/sapwood-core";
import type { Served } from "@thek42/sapwood-core/node";
import { loadRustCore, type RustCore, type RustHead, type RustVersion } from "@thek42/sapwood-core/node";
import { Auth } from "./auth.ts";
import { Db } from "./db.ts";
import { PROJECT, SCHEMA } from "./fixtures.ts";
import { createApp } from "./http.ts";
import { Repo } from "./repo.ts";
import { RustReads, type RustOptions } from "./rustreads.ts";

const core = loadRustCore();
if (!core && process.env.SAPWOOD_RUST === "1") throw new Error("The Rust core isn't built: npm run rust");

/** This core's own machinery: with $SAPWOOD_CORE=rust the Rust core holds the projects, and has none of it. */
const rustHolds = process.env.SAPWOOD_CORE === "rust";

describe.skipIf(!core || rustHolds)("reads by the Rust core", () => {
  const open: Db[] = [];
  afterEach(() => open.splice(0).forEach((d) => d.close()));
  function setup(opts: Partial<RustOptions> = {}) {
    const db = new Db(":memory:");
    open.push(db);
    const repo = new Repo(db);
    const auth = new Auth(db);
    auth.addUser("ada", "admin", "test");
    repo.init(Sapwood.load(SCHEMA, PROJECT).doc, "ada");
    const said: string[] = [];
    const rust = new RustReads(repo, { mode: "on", core: core!, wait: true, log: (l) => said.push(l), ...opts });
    const token = auth.createToken("ada", { name: "test" }, "test").token;
    const by = (app: ReturnType<typeof createApp>) => async (path: string, body?: unknown) => {
      const res = await app.request(path, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${token}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const text = await res.text();
      return { status: res.status, body: text ? (JSON.parse(text) as any) : null };
    };
    const call = by(createApp(repo, auth, { rust })), plain = by(createApp(repo, auth));
    const land = async (patches: Patch[], branch = "main") => {
      const t = (await call(`/api/branches/${branch}/patches`, patches)).body.task.id as number;
      const r = await call(`/api/tasks/${t}/land`, { message: "x" });
      expect(r.status).toBe(201);
    };
    /** Read both ways: the same, and how many Rust answered. */
    const same = async (branch = "main") => {
      const before = rust.status().answered;
      const sheet = [...(repo.head(branch) as Sapwood).project.wb.sheets.values()][0]!.id;
      const paths = ["outline", `sheets/${sheet}/rows`, "issue-rows", "validate", "refs/a1", "search?q=w", "cell-search?q=1", "forms/w1", "id-suggestions", "types/Weapon/entities", "types/Weapon/view", "types/Weapon/rows", "types/Weapon/placing", "entities/w1", "entities/nope", "query/Ammo?where=speed%3E700", "query/Ammo?where=x", "singletons/Config", "export", "export/nope.json", "types/Nope/view"];
      for (const p of paths) {
        const at = `/api/branches/${branch}/${p}`;
        expect({ at, ...(await call(at)) }).toEqual({ at, ...(await plain(at)) });
      }
      const ref = `/api/branches/${branch}/export/`;
      for (const f of (await plain(`/api/branches/${branch}/export`)).body.files as { path: string }[]) expect(await call(ref + f.path)).toEqual(await plain(ref + f.path));
      return rust.status().answered - before;
    };
    return { repo, rust, call, plain, land, same, said };
  }

  it("answers for a branch, following its commits", async () => {
    const { repo, rust, call, land, same, said } = setup();
    expect(await same()).toBeGreaterThan(15);
    await land([{ op: "set", id: "w1", fields: { damage: 15 } }]);
    await land([{ op: "create", type: "Ammo", fields: { $id: "a3", speed: 5 } }]);
    expect((await call("/api/branches/main/entities/w2")).body.damage.$value).toBe(30);
    await same();
    repo.createBranch("dev", "main", "ada");
    await same("dev");
    await land([{ op: "set", id: "w1", fields: { damage: 99 } }], "dev");
    await land([{ op: "set", id: "a2", fields: { speed: 1 } }]);
    await same("dev");
    repo.sync("dev", "ada");
    await same("dev");
    repo.merge("dev", "ada");
    await same();
    expect((await call("/api/branches/main/entities/w1")).body.damage).toBe(99);
    const first = repo.log("main").at(-1)!;
    const t = repo.restore("main", first.id, "ada");
    expect((await call(`/api/tasks/${t.task.id}/land`, { message: "back" })).status).toBe(201);
    await same();
    expect(rust.status()).toMatchObject({ mode: "on", failed: 0, copies: [{ branch: "main", commit: repo.branch("main").head, moving: false }, { branch: "dev" }] });
    expect(said).toEqual([]);
  });

  it("gives a read as of a landing that came before it, however many are under way", async () => {
    const { call, land } = setup();
    await call("/api/branches/main/entities/w1");
    for (let i = 1; i <= 10; i++) {
      const before = call("/api/branches/main/entities/w1");
      await land([{ op: "set", id: "w1", fields: { damage: 100 + i } }]);
      const after = await Promise.all([call("/api/branches/main/entities/w1"), call("/api/branches/main/entities/w1")]);
      expect(after.map((r) => r.body.damage)).toEqual([100 + i, 100 + i]);
      expect((await before).status).toBe(200);
    }
  });

  it("is read here until the copy is ready, and keeps only so many branches' copies", async () => {
    const { repo, rust, call } = setup({ wait: false, branches: 1 });
    expect((await call("/api/branches/main/entities/w1")).body.damage).toBe(10);
    expect(rust.status().answered).toBe(0);
    await rust.idle();
    expect((await call("/api/branches/main/entities/w1")).body.damage).toBe(10);
    expect(rust.status().answered).toBe(1);
    for (const b of ["b1", "b2"]) {
      repo.createBranch(b, "main", "ada");
      expect((await call(`/api/branches/${b}/entities/w1`)).status).toBe(200);
      await rust.idle();
    }
    expect(rust.status().copies.map((c) => c.branch)).toEqual(["main", "b1"]); // b2 has to wait
    expect(rust.evictIdle()).toBe(0);
    expect(rust.evictIdle(Date.now() + 3 * 60_000)).toBe(1);
    await call("/api/branches/b2/entities/w1");
    await rust.idle();
    expect(rust.status().copies.map((c) => c.branch)).toEqual(["main", "b2"]);
    repo.discardBranch("b2", "ada");
    expect(rust.status().copies.map((c) => c.branch)).toEqual(["main"]);
    expect((await call("/api/branches/nope/entities/w1")).status).toBe(404);
  });

  it("checks: answers are this core's, and Rust's are compared", async () => {
    const { rust, call, land, same, said } = setup({ mode: "check" });
    await same();
    await rust.idle(); // what's asked of a head that has moved on since isn't compared
    await land([{ op: "set", id: "w1", fields: { damage: 15 } }]);
    await same();
    await rust.idle();
    expect(said).toEqual([]);
    expect(rust.status()).toMatchObject({ mode: "check", differed: 0, failed: 0 });
    expect(rust.status().checked).toBeGreaterThan(30);
    expect((await call("/api/rust")).body).toMatchObject({ mode: "check", differences: [] });
  });

  /** The core, its versions changed. */
  const changed = (f: (v: RustVersion) => Partial<RustVersion>): RustCore => {
    const of = async (p: Promise<RustVersion>): Promise<RustVersion> => {
      const v = await p;
      return { read: (n, a) => v.read(n, a), ask: (n, a) => v.ask(n, a), export: (o) => v.export(o), count: () => v.count(), ...f(v) } as RustVersion;
    };
    const Head = class implements RustHead {
      private readonly h = new core!.Head();
      add(lines: string[]) {
        this.h.add(lines);
      }
      open() {
        return of(this.h.open());
      }
      apply(ops: string[]) {
        return of(this.h.apply(ops));
      }
    };
    return { Head } as unknown as RustCore;
  };

  it("says where the two differ", async () => {
    const wrong = changed((v) => ({ ask: (n, a) => v.ask(n, a.replace("w1", "w2")) }));
    const { repo, rust, call, said } = setup({ mode: "check", core: wrong });
    expect((await call("/api/branches/main/entities/w1")).body.$id).toBe("w1");
    await rust.idle();
    expect(said).toHaveLength(1);
    const d = (await call("/api/rust")).body.differences;
    expect(d).toEqual([{ branch: "main", commit: repo.branch("main").head, read: "get", args: { id: "w1" }, typescript: expect.stringContaining('"w1"'), rust: expect.stringContaining('"w2"') }]);
  });

  it("answers here if Rust fails", async () => {
    const fails = changed(() => ({ ask: () => Promise.reject(new Error("broken")), export: () => Promise.reject(new Error("broken")) }));
    const { rust, same, said } = setup({ core: fails });
    expect(await same()).toBe(0);
    expect(rust.status().failed).toBeGreaterThan(15);
    expect(said[0]).toContain("broken");
    const never = { Head: class { add = () => {}; open = () => Promise.reject(new Error("no")); apply = this.open; } } as unknown as RustCore;
    const two = setup({ core: never });
    expect(await two.same()).toBe(0);
    expect(two.rust.status().copies).toEqual([]);
  });

  it("says it's off to an Admin", async () => {
    const { plain } = setup();
    expect((await plain("/api/rust")).body).toEqual({ mode: "off" });
  });
});
