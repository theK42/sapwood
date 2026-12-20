import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { Db, DB_VERSION, DbVersionError, MIGRATIONS, type Migration } from "./db.ts";
import { load, sameDoc } from "./fixtures.ts";
import { readState } from "./snapshots.ts";
import { defaultCore } from "./core.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function file(): string {
  const dir = mkdtempSync(join(tmpdir(), "sapwood-db-"));
  dirs.push(dir);
  return join(dir, "sapwood.sqlite");
}

const columns = (db: Db, table: string) => db.all<{ name: string }>(`PRAGMA table_info(${table})`).map((c) => c.name);

/** A step past this Sapwood's version, adding a table, for a database to be moved to. */
const next = (up: Migration["up"] = (db) => db.sql.exec("CREATE TABLE later (x TEXT)")): Migration[] => [...MIGRATIONS, { to: DB_VERSION + 1, what: "a later table", up }];

describe("database versions", () => {
  it("a new database starts at the latest version", () => {
    const db = new Db(":memory:");
    expect(db.migrated).toEqual({ from: 0, to: DB_VERSION, steps: MIGRATIONS.map((m) => m.what) });
    expect(db.meta("db_version")).toBe(String(DB_VERSION));
    expect(db.meta("db_version_by")).toBe("dev");
    db.close();
  });

  it("a database at the latest version opens as it is", () => {
    const path = file();
    new Db(path).close();
    const db = new Db(path);
    expect(db.migrated).toBeUndefined();
    db.close();
  });

  it("a database from before versions were kept gets its missing columns and a version, in place", () => {
    const path = file();
    const old = new Db(path, MIGRATIONS.slice(0, 1)); // the tables as they were then
    old.run("INSERT INTO users (login, role, created_at) VALUES ('ada', 'admin', 'then')");
    old.sql.exec("DELETE FROM meta; DROP INDEX users_github_id; ALTER TABLE users DROP COLUMN github_id; ALTER TABLE tasks DROP COLUMN rev; ALTER TABLE tokens DROP COLUMN last_used;");
    old.close();

    const db = new Db(path);
    expect(db.migrated).toMatchObject({ from: 0, to: DB_VERSION });
    expect(db.migrated?.backup).toBeUndefined();
    expect(columns(db, "users")).toContain("github_id");
    expect(columns(db, "tasks")).toContain("rev");
    expect(columns(db, "tokens")).toContain("last_used");
    expect(db.one("SELECT login FROM users")).toEqual({ login: "ada" });
    expect(db.meta("db_version")).toBe(String(DB_VERSION));
    db.close();
  });

  it("a database a newer Sapwood moved forward is refused, and left alone", () => {
    const path = file();
    const newer = new Db(path, next());
    newer.setMeta("db_version_by", "2.0.0");
    newer.close();

    expect(() => new Db(path)).toThrow(DbVersionError);
    expect(() => new Db(path)).toThrow(`This database is at version ${DB_VERSION + 1}, from Sapwood 2.0.0; this Sapwood (dev) reads up to version ${DB_VERSION}. Use a newer Sapwood.`);
    const raw = new DatabaseSync(path);
    expect(raw.prepare("SELECT value FROM meta WHERE key = 'db_version'").get()).toEqual({ value: String(DB_VERSION + 1) });
    raw.close();
  });

  it("an older database is copied, then moved forward", () => {
    const path = file();
    const old = new Db(path);
    old.run("INSERT INTO users (login, role, created_at) VALUES ('ada', 'admin', 'then')");
    old.close();

    const db = new Db(path, next());
    expect(db.migrated).toEqual({ from: DB_VERSION, to: DB_VERSION + 1, steps: ["a later table"], backup: `${path}.v${DB_VERSION}.bak` });
    expect(columns(db, "later")).toEqual(["x"]);
    expect(db.meta("db_version")).toBe(String(DB_VERSION + 1));
    db.close();

    // The copy is the database as it was: its version, its data, without the step's table.
    const copy = new Db(`${path}.v${DB_VERSION}.bak`);
    expect(copy.migrated).toBeUndefined();
    expect(copy.one("SELECT login FROM users")).toEqual({ login: "ada" });
    expect(columns(copy, "later")).toEqual([]);
    copy.close();
  });

  it("a step that fails leaves the database as it was", () => {
    const path = file();
    new Db(path).close();
    const failing = next((db) => {
      db.sql.exec("CREATE TABLE later (x TEXT)");
      throw new Error("the step failed");
    });
    expect(() => new Db(path, failing)).toThrow("the step failed");

    const db = new Db(path);
    expect(db.migrated).toBeUndefined();
    expect(db.meta("db_version")).toBe(String(DB_VERSION));
    expect(columns(db, "later")).toEqual([]);
    db.close();
    expect(existsSync(`${path}.v${DB_VERSION}.bak`)).toBe(true);

    // Trying again keeps the first copy and makes another.
    const later = new Db(path, next());
    expect(later.migrated?.backup).toBe(`${path}.v${DB_VERSION}-2.bak`);
    later.close();
  });

  it("2: whole-document snapshots become pieces", () => {
    const path = file();
    const v1 = new Db(path, MIGRATIONS.slice(0, 1));
    const doc = load("types:\n  Item:\n    fields: { name: string }\n", { sheets: [{ name: "Items", rows: [["Item", "a", "Apple"], ["Item", "b", "=C1&\"!\""]] }] }).state;
    v1.run("INSERT INTO snapshots (commit_id, doc) VALUES (?, ?)", "c1", JSON.stringify({ ...JSON.parse(doc.json()), version: 1 }));
    v1.close();
    const db = new Db(path);
    expect(db.migrated).toMatchObject({ from: 1, to: DB_VERSION });
    expect(sameDoc(readState(db, "c1", defaultCore())!, doc)).toBe(true);
    expect(readState(db, "c2", defaultCore())).toBeUndefined();
    expect(db.one("SELECT 1 FROM sqlite_master WHERE name = 'snapshots'")).toBeUndefined();
    db.close();
  });

  it("migrations are numbered one after another", () => {
    expect(MIGRATIONS.map((m) => m.to)).toEqual(MIGRATIONS.map((_, i) => i + 1));
  });
});
