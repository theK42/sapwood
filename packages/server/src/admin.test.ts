import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runAdmin } from "./admin.ts";
import { Db, DB_VERSION } from "./db.ts";
import { Repo } from "./repo.ts";
import { PROJECT, SCHEMA } from "./fixtures.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "sapwood-server-"));
  dirs.push(dir);
  writeFileSync(join(dir, "schema.yaml"), SCHEMA);
  writeFileSync(join(dir, "project.yaml"), PROJECT);
  const runWith = (env: Record<string, string>, ...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const r = runAdmin(argv, { cwd: dir, env, out: (l) => out.push(l), err: (l) => err.push(l) });
    return { r, out: out.join("\n"), err: err.join("\n") };
  };
  const run = (...argv: string[]) => runWith({}, ...argv);
  return { dir, run, runWith };
}

describe("sapwood-server", () => {
  it("init --sample starts the KRBSG sample", () => {
    const { dir, run } = setup();
    expect(run("init", "--admin", "ada", "--sample", "--schema", "schema.yaml").r).toBe(2);
    expect(run("init", "--admin", "ada", "--sample").out).toMatch(/^Started the project on main/);
    const db = new Db(join(dir, "sapwood.sqlite"));
    try {
      expect(new Repo(db).head("main").get("Blaster").$sheet).toBe("Weapons");
    } finally {
      db.close();
    }
  });

  it("init refuses a schema with problems", () => {
    const { dir, run } = setup();
    writeFileSync(join(dir, "bad.yaml"), "rules:\n  - trait: Weapon\n    expr: =TRUE\n    message: m\n");
    const r = run("init", "--admin", "ada", "--schema", "bad.yaml");
    expect(r.r).toBe(1);
    expect(r.err).toContain('rules.0.trait: Unknown property "trait"');
    expect(run("init", "--admin", "ada", "--schema", "schema.yaml", "--from", "project.yaml").r).toBe(0); // nothing was started
  });

  it("refuses a database a newer Sapwood moved forward", () => {
    const { dir, run } = setup();
    expect(run("init", "--admin", "ada", "--schema", "schema.yaml", "--from", "project.yaml").r).toBe(0);
    const db = new Db(join(dir, "sapwood.sqlite"));
    db.setMeta("db_version", String(DB_VERSION + 1));
    db.close();
    const r = run("user", "add", "bob", "--role", "editor");
    expect(r.r).toBe(1);
    expect(r.err).toContain(`This database is at version ${DB_VERSION + 1}`);
  });

  it("init, users, tokens and serve", async () => {
    const { dir, run } = setup();
    expect(run("init", "--admin", "Ada", "--schema", "schema.yaml", "--from", "project.yaml").out).toMatch(/^Started the project on main \(commit [0-9a-f]+\), with ada as Admin/);
    expect(run("init", "--admin", "ada").r).toBe(1); // already started
    expect(run("user", "add", "bob", "--role", "editor").out).toBe("Added bob as editor.");
    expect(run("user", "add", "bob", "--role", "boss").r).toBe(2);
    const token = run("token", "bob", "--name", "laptop", "--no-land").out;
    expect(token).toMatch(/^swd_[\w-]+$/);
    expect(run("serve", "--web", "nowhere").r).toBe(2); // no web app there
    mkdirSync(join(dir, "web"));
    writeFileSync(join(dir, "web", "index.html"), "<!doctype html><title>Sapwood</title>");
    const port = 20000 + Math.floor(Math.random() * 20000);
    const s = run("serve", "--port", String(port), "--web", "web");
    expect(s.out).toBe(
      `Serving the Sapwood API on http://127.0.0.1:${port}/api\nThe web app is on http://127.0.0.1:${port}/\nGitHub sign-in is off ($SAPWOOD_GITHUB_CLIENT_ID isn't set): people need tokens from sapwood-server token.\nNo backups are set up: sapwood-server backup makes one, or the Docker image can replicate with Litestream (https://github.com/theK42/sapwood/blob/main/docs/HOSTING.md#backups). Set $SAPWOOD_BACKUP once they're in hand.`,
    );
    const server = s.r as { close(): void };
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/branches/main/entities/w1`, { headers: { authorization: `Bearer ${token}` } });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { damage: number }).damage).toBe(10);
      expect(await (await fetch(`http://127.0.0.1:${port}/branches/main`)).text()).toContain("<title>Sapwood");
    } finally {
      server.close();
    }
  });

  it("backup copies the database, checks the copy, and the copy serves", async () => {
    const { dir, run, runWith } = setup();
    run("init", "--admin", "ada", "--schema", "schema.yaml", "--from", "project.yaml");
    const token = run("token", "ada", "--name", "laptop").out;
    const b = run("backup", "copy.sqlite", "--verify");
    expect(b.r).toBe(0);
    const [backedUp, checked] = b.out.split("\n");
    expect(backedUp).toMatch(/^Backed up the database to .*copy\.sqlite \(\d+\.\d MB\)\.$/);
    expect(backedUp).toContain(join(dir, "copy.sqlite"));
    expect(checked).toBe("Checked the copy: it reads, and its branch matches the database (1 commits, 0 tasks, 1 users).");
    expect(run("backup", "copy.sqlite")).toMatchObject({ r: 1, err: expect.stringContaining("exists already: back up to a new file") });
    expect(run("backup").r).toBe(2);

    // Restored: the copy, served in the database's place, has the project and the token.
    const port = 20000 + Math.floor(Math.random() * 20000);
    const s = runWith({ SAPWOOD_BACKUP: "cron, nightly" }, "serve", "--port", String(port), "--db", "copy.sqlite");
    expect(s.out).toContain("Backups: cron, nightly.");
    expect(s.out).not.toContain("No backups are set up");
    const server = s.r as { close(): void };
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/branches/main/entities/w1`, { headers: { authorization: `Bearer ${token}` } });
      expect(res.status).toBe(200);
    } finally {
      server.close();
    }
  });

  it("serve turns GitHub sign-in on from the environment", async () => {
    const { run, runWith } = setup();
    run("init", "--admin", "ada", "--schema", "schema.yaml", "--from", "project.yaml");
    const port = 20000 + Math.floor(Math.random() * 20000);
    const s = runWith({ SAPWOOD_GITHUB_CLIENT_ID: "Iv1.abc", SAPWOOD_PUBLIC_URL: "https://sapwood.example" }, "serve", "--port", String(port));
    expect(s.out).toContain("GitHub sign-in is on: sapwood login (the web needs $SAPWOOD_GITHUB_CLIENT_SECRET too).");
    const server = s.r as { close(): void };
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      expect(await res.json()).toMatchObject({ github: true });
    } finally {
      server.close();
    }
    expect(runWith({ SAPWOOD_PUBLIC_URL: "nope" }, "serve").r).toBe(2);
  });

  it("on its first start in a container, starts the project from the environment, once", async () => {
    const { runWith } = setup();
    const env = { SAPWOOD_INIT_ADMIN: "Ada", SAPWOOD_INIT_PROJECT: "krbsg", SAPWOOD_HOST: "0.0.0.0" };
    expect(runWith({ ...env, SAPWOOD_INIT_PROJECT: "nope" }, "serve").r).toBe(2);
    const port = 20000 + Math.floor(Math.random() * 20000);
    const s = runWith(env, "serve", "--port", String(port));
    expect(s.out).toMatch(/^Started the project on main \(commit [0-9a-f]+, the KRBSG sample\), with ada as Admin\.\nServing the Sapwood API on http:\/\/0\.0\.0\.0:/);
    const first = s.r as { close(): void };
    try {
      expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
    } finally {
      first.close();
    }
    // Started already: the next start just serves it.
    const again = runWith(env, "serve", "--port", String(port + 1));
    expect(again.out).not.toContain("Started the project");
    (again.r as { close(): void }).close();
  });

  it("serves only a started project, and says what was typed wrong", () => {
    const { run } = setup();
    expect(run("serve").err).toContain("run sapwood-server init first");
    expect(run("init").r).toBe(2);
    expect(run("frobnicate").r).toBe(2);
    expect(run("help").out).toContain("Usage: sapwood-server");
    expect(run("--version")).toMatchObject({ r: 0, out: "dev" });
  });
});
