// Full validations in the background (DESIGN §12.4 step 4): run a slice at a time between
// requests, through edits, ending where a validation from scratch does; HTTP answers 202 with
// how far one has got, and the event stream sends progress, then the counts.
import { describe, expect, it } from "vitest";
import { Sapwood, type Doc, type ValidationProgress } from "@thek42/sapwood-core";
import { Auth } from "./auth.ts";
import { Background } from "./background.ts";
import { Db } from "./db.ts";
import { Events, type EventMessage } from "./events.ts";
import { createApp } from "./http.ts";
import { Repo } from "./repo.ts";

const SCHEMA = `types:
  Item: { fields: { value: int, next: "ref<Item>" } }
`;
/** Big enough that a full validation takes many slices: items, each referring to the next, on a few sheets. */
const big = (): Doc =>
  Sapwood.load(SCHEMA, {
    sheets: Array.from({ length: 5 }, (_, n) => ({
      name: `Items${n + 1}`,
      rows: Array.from({ length: 6000 }, (_, i) => ["Item", `i${n * 6000 + i}`, i, `i${n * 6000 + i + 1}`]),
    })),
  }).doc;
const said = (s: Sapwood) => s.validate({ limit: Infinity }).issues.map((i) => JSON.stringify(i));
const itemsSheet = (s: Sapwood) => [...s.project.wb.sheets.values()].find((x) => x.name === "Items1")!.name;

/** This core's own machinery: with $SAPWOOD_CORE=rust the Rust core holds the projects, and has none of it. */
const rustHolds = process.env.SAPWOOD_CORE === "rust";

describe.skipIf(rustHolds)("the background", () => {
  it("validates a slice at a time, through edits, and ends where a fresh validation does", async () => {
    const s = Sapwood.fromDoc(big());
    const bg = new Background({ sliceMs: 1, progressEvery: 0 });
    const seen: ValidationProgress[] = [];
    let done = false;
    const sheet = s.project.sheetId(itemsSheet(s));
    bg.want(s, {
      progress: (at) => {
        seen.push(at);
        if (seen.length === 2) s.project.set(sheet, "B2", "dupe");
        if (seen.length === 3) s.project.set(sheet, "B3", "dupe");
      },
      done: () => (done = true),
    });
    expect(bg.size).toBe(1);
    await bg.idle();
    expect(done).toBe(true);
    expect(seen.length).toBeGreaterThan(3);
    expect(s.validationDue()).toBe(false);
    expect(said(s)).toEqual(said(Sapwood.fromDoc(s.doc)));
    expect(said(s).some((l) => l.includes("id.duplicate"))).toBe(true);
  });

  it("is done at once with nothing due", () => {
    const s = Sapwood.fromDoc(big());
    s.validate();
    let done = false;
    new Background().want(s, { done: () => (done = true) });
    expect(done).toBe(true);
  });
});

describe.skipIf(rustHolds)("a server with a full validation under way", () => {
  function setup() {
    const db = new Db(":memory:");
    const repo = new Repo(db, { background: new Background({ sliceMs: 5, progressEvery: 0 }) });
    const auth = new Auth(db);
    auth.addUser("ada", "admin", "test");
    repo.init(big(), "ada");
    const token = auth.createToken("ada", { name: "test" }, "test").token;
    const app = createApp(repo, auth);
    const get = async (path: string) => {
      const res = await app.request(path, { headers: { authorization: `Bearer ${token}` } });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };
    const post = async (path: string, body: unknown) => {
      const res = await app.request(path, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: res.status, json: (await res.json()) as unknown };
    };
    return { repo, auth, token, app, get, post };
  }

  it("answers validate with how far it has got, then with the counts", async () => {
    const { repo, get } = setup();
    const first = await get("/api/branches/main/validate");
    expect(first.status).toBe(202);
    expect(first.json.validating).toMatchObject({ done: expect.any(Number), total: expect.any(Number) });
    expect(repo.background.size).toBe(1);
    await repo.background.idle();
    expect(await get("/api/branches/main/validate?limit=0")).toEqual({ status: 200, json: { errors: 1, warnings: 0, total: 1, offset: 0, issues: [] } }); // the last item's next
  });

  it("starts it when a change makes one due, as a task's schema change does", async () => {
    const { repo, get } = setup();
    await get("/api/branches/main/validate"); // the head's first read, and its validation
    await repo.background.idle();
    const t = repo.createTask("main", "ada");
    // A type no row has: nothing to read again, so validated at once.
    repo.write(t.id, "ada", (s) => s.applySchema(`${SCHEMA}  Extra: { fields: { a: int } }\n`));
    expect((await get(`/api/tasks/${t.id}/validate?limit=0`)).json).toMatchObject({ errors: 1 });
    expect(repo.background.size).toBe(0);
    // A field every item has: its 30,000 rows read again, a slice at a time.
    repo.write(t.id, "ada", (s) => s.applySchema(`types:\n  Item: { fields: { value: int, next: "ref<Item>", grade: { type: int, required: true } } }\n  Extra: { fields: { a: int } }\n`));
    expect((await get(`/api/tasks/${t.id}/validate`)).status).toBe(202);
    expect(repo.background.size).toBe(1);
    await repo.background.idle();
    expect((await get(`/api/tasks/${t.id}/validate?limit=0`)).json).toMatchObject({ errors: 30_001 });
  });

  it("has the outline and rows say how far it has got, then give the counts and issues", async () => {
    const { repo, get } = setup();
    const o = await get("/api/branches/main/outline");
    expect(o.status).toBe(200);
    expect(o.json.validation).toMatchObject({ validating: expect.any(Object) });
    expect(repo.background.size).toBe(1);
    const sheet = Object.keys(o.json.rows as object)[0]!;
    expect((o.json.rows as Record<string, number>)[sheet]).toBe(6000);
    const r = await get(`/api/branches/main/sheets/${sheet}/rows?from=10&count=5`);
    expect(r.json).toMatchObject({ from: 10, total: 6000, validating: expect.any(Object) });
    expect((r.json.rows as unknown[]).length).toBe(5);
    await repo.background.idle();
    expect((await get("/api/branches/main/outline")).json.validation).toMatchObject({ errors: 1, warnings: 0 });
    const last = Object.keys(o.json.rows as object).at(-1)!;
    const end = await get(`/api/branches/main/sheets/${last}/rows?from=5999&count=5`);
    expect(end.json.validating).toBeUndefined();
    expect(end.json.rows).toEqual([expect.objectContaining({ issues: [expect.objectContaining({ col: 3, level: "error" })] })]); // the last item's next
    expect((await get("/api/branches/main/sheets/nope/rows")).status).toBe(404);
  });

  it("has the issues panel's pages say how far it has got, then list the issues where the grid has them", async () => {
    const { repo, get } = setup();
    const first = await get("/api/branches/main/issue-rows?limit=5");
    expect(first.json).toMatchObject({ validating: expect.any(Object) });
    await repo.background.idle();
    const r = await get("/api/branches/main/issue-rows?limit=5&level=error");
    expect(r.json).toMatchObject({ errors: 1, total: 1, offset: 0 });
    expect(r.json.items).toEqual([expect.objectContaining({ level: "error", row: 5999, col: 3, entity: expect.any(String) })]);
    expect((await get("/api/branches/main/issue-rows?sheet=nope")).status).toBe(404);
    expect((await get("/api/branches/main/issue-rows?limit=x")).status).toBe(400);
  });

  it("has references say how far validation has got, then where an ID is defined and used", async () => {
    const { repo, get } = setup();
    expect((await get("/api/branches/main/refs/i5")).json).toMatchObject({ validating: expect.any(Object) });
    await repo.background.idle();
    const r = await get("/api/branches/main/refs/i5");
    expect(r.json).toEqual([
      expect.objectContaining({ kind: "definition", sheetName: "Items1", where: "B6", owner: "Item i5" }),
      expect.objectContaining({ kind: "field", sheetName: "Items1", where: "D5", owner: "Item i4", field: "next" }),
    ]);
    const sheet = ((await get("/api/branches/main/outline")).json as { doc: { sheets: { id: string }[] } }).doc.sheets[0]!.id;
    expect((await get(`/api/branches/main/sheets/${sheet}/ids-at?row=4&col=3`)).json).toEqual({ defines: null, names: ["i5"], types: { i5: "Item" } });
    expect((await get(`/api/branches/main/sheets/${sheet}/ids-at?row=5&col=1`)).json).toEqual({ defines: "i5", names: [], types: { i5: "Item" } });
    expect((await get("/api/branches/main/sheets/nope/ids-at?row=0&col=0")).status).toBe(404);
    expect((await get(`/api/branches/main/sheets/${sheet}/ids-at?row=x&col=0`)).status).toBe(400);
  });

  it("has search say how far validation has got, then find entities by ID; cells it finds at once", async () => {
    const { repo, get } = setup();
    expect((await get("/api/branches/main/search?q=i5")).json).toMatchObject({ validating: expect.any(Object) });
    const cells = await get("/api/branches/main/search-cells?q=i29999&limit=5");
    expect(cells.json).toEqual({ hits: [expect.objectContaining({ address: "Items5!D5999", entity: { id: "i29998", type: "Item", field: "next" } }), expect.objectContaining({ address: "Items5!B6000", text: "i29999", entity: { id: "i29999", type: "Item", field: "$id" } })], more: 0 });
    await repo.background.idle();
    const r = await get("/api/branches/main/search?q=i29999&entities=3");
    expect(r.json).toEqual({ hits: [expect.objectContaining({ kind: "entity", id: "i29999", type: "Item", where: "Items5", rowPos: 5999 })], moreEntities: 0 });
    expect((await get("/api/branches/main/search?q=i1&entities=3")).json).toMatchObject({ moreEntities: expect.any(Number) });
    expect((await get("/api/branches/main/search?q=items&types=0")).json).toMatchObject({ hits: [{ kind: "sheet", name: "Items1", rows: 6000 }, {}, {}, {}, {}] });
    expect((await get("/api/branches/main/search?q=i&entities=x")).status).toBe(400);
    expect((await get("/api/branches/main/search-cells?q=i&limit=-1")).status).toBe(400);
  });

  it("answers other requests while it searches inside every cell", async () => {
    const { get } = setup();
    const order: string[] = [];
    const cells = get("/api/branches/main/search-cells?q=i").then((r) => (order.push("cells"), r));
    const outline = get("/api/branches/main/outline").then((r) => (order.push("outline"), r));
    expect((await cells).json).toMatchObject({ hits: { length: 50 }, more: 5 * 6000 * 3 - 50 }); // each row's type, ID and next
    expect((await outline).status).toBe(200);
    expect(order).toEqual(["outline", "cells"]);
  });

  it("has forms by ID and ID suggestions say how far validation has got, then answer; a form by row at once", async () => {
    const { repo, get } = setup();
    expect((await get("/api/branches/main/forms/i5")).json).toMatchObject({ validating: expect.any(Object) });
    expect((await get("/api/branches/main/id-suggestions?targets=Item&q=i5")).json).toMatchObject({ validating: expect.any(Object) });
    const sheet = ((await get("/api/branches/main/outline")).json as { doc: { sheets: { id: string }[] } }).doc.sheets[0]!.id;
    const rows = (await get(`/api/branches/main/sheets/${sheet}/rows?from=5&count=1`)).json as { rows: { id: string }[] };
    const byRow = await get(`/api/branches/main/sheets/${sheet}/rows/${rows.rows[0]!.id}/form`);
    expect(byRow.json).toMatchObject({ type: "Item", id: "i5", rowPos: 5, fields: [{ name: "value", value: 5 }, { name: "next", value: "i6" }], validating: expect.any(Object) });
    await repo.background.idle();
    expect((await get("/api/branches/main/forms/I5")).json).toMatchObject({ id: "i5", rowPos: 5, rowIssues: [] });
    expect((await get("/api/branches/main/forms/nothing")).status).toBe(404);
    expect((await get("/api/branches/main/id-suggestions?targets=Item&q=i2999&limit=3")).json).toEqual({ items: [{ id: "i29990", type: "Item", where: "Items5" }, { id: "i29991", type: "Item", where: "Items5" }, { id: "i29992", type: "Item", where: "Items5" }], exact: true }); // i2999 itself, typed in full, isn't offered
    expect((await get("/api/branches/main/id-suggestions?targets=any&q=i5")).json).toMatchObject({ exact: true });
    expect((await get("/api/branches/main/id-suggestions?from=nope")).status).toBe(404);
    expect((await get("/api/branches/main/id-suggestions?reach=up")).status).toBe(400);
    expect((await get(`/api/branches/main/sheets/${sheet}/rows/nope/form`)).json).toBeNull();
  });

  it("has the entity page and type view say how far validation has got, then answer a page at a time", async () => {
    const { repo, get, post } = setup();
    const t = "/api/branches/main/types/Item";
    expect((await get(`${t}/entities`)).json).toMatchObject({ validating: expect.any(Object) });
    expect((await get(`${t}/view`)).json).toMatchObject({ validating: expect.any(Object) });
    expect((await get(`${t}/rows?from=0&count=2`)).json).toMatchObject({ validating: expect.any(Object) });
    expect((await get(`${t}/placing`)).json).toMatchObject({ validating: expect.any(Object) });
    // Several forms, by row, at once.
    const sheet = ((await get("/api/branches/main/outline")).json as { doc: { sheets: { id: string }[] } }).doc.sheets[0]!.id;
    const rows = (await get(`/api/branches/main/sheets/${sheet}/rows?from=5&count=2`)).json as { rows: { id: string }[] };
    const forms = await post("/api/branches/main/forms", { rows: [...rows.rows.map((r) => ({ sheet, row: r.id })), { sheet, row: "nope" }] });
    expect(forms.json).toMatchObject([{ id: "i5" }, { id: "i6" }, null]);
    expect((await post("/api/branches/main/forms", { rows: [{ sheet }] })).status).toBe(400);
    await repo.background.idle();
    expect((await get(`${t}/entities?limit=2`)).json).toEqual({
      total: 30000, offset: 0,
      items: [expect.objectContaining({ id: "i0", where: "Items1", rowPos: 0, active: true, errors: 0 }), expect.objectContaining({ id: "i1", rowPos: 1 })],
    });
    expect((await get(`${t}/entities?search=i2999&offset=1&limit=2`)).json).toMatchObject({ total: 11, offset: 1, items: [{ id: "i29990" }, { id: "i29991" }] });
    expect((await get(`${t}/view`)).json).toMatchObject({ type: "Item", specs: ["value", "next"], total: 30000, errors: 1, sheets: { length: 5 } });
    const page = (await get(`${t}/rows?from=5999&count=2`)).json as { from: number; total: number; rows: { rowPos: number; row: { cells: { input: string }[] } }[] };
    expect(page).toMatchObject({ from: 5999, total: 30000 });
    expect(page.rows.map((r) => [r.rowPos, r.row.cells[1]!.input])).toEqual([[5999, "i5999"], [0, "i6000"]]); // across sheets
    expect((await get(`${t}/placing`)).json).toMatchObject({ pick: true, default: "Item", sheets: { length: 5 } });
    expect((await get("/api/branches/main/types/Nope/view")).status).toBe(404);
    expect((await get(`${t}/placing?pack=nope`)).status).toBe(404);
    expect((await get(`${t}/rows?from=-1`)).status).toBe(400);
    expect((await get(`${t}/entities?limit=x`)).status).toBe(400);
  });

  it("has the wizard and move previews say how far validation has got, unless asked to wait", async () => {
    const { repo, get, post } = setup();
    const b = "/api/branches/main";
    expect((await get(`${b}/wizard-preview?wizard=Nope`)).json).toMatchObject({ validating: expect.any(Object) });
    expect((await get(`${b}/move-suggestions`)).json).toMatchObject({ validating: expect.any(Object) });
    expect((await get(`${b}/move-preview?ids=i5&pack=root`)).json).toMatchObject({ validating: expect.any(Object) });
    expect((await post(`${b}/move-review`, { ids: ["i5"] })).json).toMatchObject({ validating: expect.any(Object) });
    expect((await post(`${b}/move-review`, { ids: "i5" })).status).toBe(400);
    expect((await post(`${b}/move-review`, { ids: ["i5"], choices: { i6: "yes" } })).status).toBe(400);
    // Asked to wait: the answer itself.
    expect((await get(`${b}/move-suggestions?wait=1`)).json).toEqual([]);
    await repo.background.idle();
    expect((await post(`${b}/move-review`, { ids: ["i5"], pack: "root" })).json).toMatchObject({ pack: "root", all: [{ id: "i5", type: "Item" }], offers: [], error: null, report: { moved: [{ id: "i5" }] } });
    // Named with their types (types may share an ID): `Type:id`, or `:id` for by ID alone.
    expect((await post(`${b}/move-review`, { ids: [{ id: "i5", type: "Item" }], pack: "root" })).json).toMatchObject({ all: [{ id: "i5", type: "Item" }], error: null });
    expect((await post(`${b}/move-review`, { ids: [{ id: "i5" }], pack: "root" })).status).toBe(400);
    expect((await get(`${b}/move-preview?typed=1&ids=Item:i5&ids=:i6&pack=root&wait=1`)).json).toMatchObject({ moved: [{ id: "i5", type: "Item" }, { id: "i6", type: "Item" }] });
    expect((await get(`${b}/move-preview?typed=1&ids=Nope:i5&pack=root&wait=1`)).status).toBe(400); // no such type
    // Previews leave no full validation due (they take back what they make, sheets too).
    expect((await get(`${b}/wizard-preview?wizard=Nope`)).status).toBe(404);
  });

  it("has the schema preview say so too; it and the rule check leave no full validation due", async () => {
    const { repo, get, post } = setup();
    const b = "/api/branches/main";
    const yaml = `${SCHEMA}  Extra: { fields: { a: int } }\n`;
    expect((await post(`${b}/schema-preview`, { yaml })).json).toMatchObject({ validating: expect.any(Object) });
    expect((await post(`${b}/schema-preview`, { yaml: 3 })).status).toBe(400);
    expect((await post(`${b}/rule-check`, { rule: { expr: "=value >= 0" } })).status).toBe(400);
    await repo.background.idle();
    expect((await post(`${b}/schema-preview`, { yaml })).json).toMatchObject({ problems: [], changes: ["type Extra added"], added: 0 });
    const rule = { type: "Item", severity: "warning", expr: "=value < 5990", message: "Big" };
    expect((await post(`${b}/rule-check`, { rule, yaml })).json).toMatchObject({ invalid: null, checked: 30_000, failed: 50, flagged: expect.arrayContaining([{ type: "Item", id: "i5995" }]) });
    // A schema changed and changed back keeps validation as it was: no full one is due.
    expect((await get(`${b}/wizard-preview?wizard=Nope`)).status).toBe(404);
  });

  it("works a schema preview and a rule check out a step at a time, with the project to themselves", async () => {
    const { repo, token, app, get, post } = setup();
    const b = "/api/branches/main";
    await get(`${b}/validate?wait=1&limit=0`);
    // Every Item lacks the field: 30,000 issues, worked out over many slices.
    const yaml = SCHEMA.replace('next: "ref<Item>"', 'next: "ref<Item>", grade: { type: int, required: true }');
    const order: string[] = [];
    const preview = post(`${b}/schema-preview`, { yaml }).then((r) => (order.push("preview"), r));
    await new Promise((go) => setImmediate(go));
    expect(repo.background.held).toBe(true);
    // Meanwhile: a project's reads and writes wait, and don't see the schema it's trying; the rest is answered.
    const outline = get(`${b}/outline`).then((r) => (order.push("outline"), r));
    const write = post(`${b}/tasks`, {}).then((r) => (order.push("task"), r));
    const me = get("/api/me").then((r) => (order.push("me"), r));
    expect((await preview).json).toMatchObject({ problems: [], added: 30_000, fixed: 0, checked: true });
    expect((await outline).json.validation).toMatchObject({ errors: 1, warnings: 0 });
    expect((await write).status).toBe(201);
    await me;
    expect(order).toEqual(["me", "preview", "outline", "task"]);
    expect(repo.background.held).toBe(false);
    // A rule on the project as the draft leaves it, the same way.
    const rule = { type: "Item", severity: "warning", expr: "=ISBLANK(grade)", message: "Graded" };
    expect((await post(`${b}/rule-check`, { rule, yaml })).json).toMatchObject({ invalid: null, checked: 30_000, failed: 0, unchecked: 0 });
    // The client gone part way: taken back, and a 204.
    const stop = new AbortController();
    const gone = app.request(`${b}/schema-preview`, { method: "POST", signal: stop.signal, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ yaml }) });
    await new Promise((go) => setImmediate(go));
    stop.abort();
    expect((await gone).status).toBe(204);
    expect(repo.background.held).toBe(false);
    expect(repo.head("main").schemaYaml()).not.toContain("grade");
    expect((await get(`${b}/outline`)).json.validation).toMatchObject({ errors: 1, warnings: 0 });
  });

  it("waits for it when asked", async () => {
    const { get } = setup();
    expect((await get("/api/branches/main/validate?wait=1&limit=0")).status).toBe(200);
  });

  it("sends its progress on the event stream, then the counts", async () => {
    const { repo, auth, token } = setup();
    const events = new Events(repo, auth, { validateAfter: 1 });
    const got: EventMessage[] = [];
    events.add({ token, principal: auth.authenticate(token)!, branches: null, send: (t) => got.push(JSON.parse(t) as EventMessage), close: () => {} });
    try {
      // A schema change has the task's project validated in full.
      const t = repo.createTask("main", "ada");
      repo.write(t.id, "ada", (s) => s.applySchema(`${SCHEMA}  Extra: { fields: { a: int } }\n`));
      const counts = await new Promise<EventMessage>((done, fail) => {
        const timer = setTimeout(() => fail(new Error(`no counts; got ${JSON.stringify(got)}`)), 20_000);
        const look = () => {
          const m = got.find((m) => m.type === "validation" && "errors" in m);
          if (m) (clearTimeout(timer), done(m));
          else setTimeout(look, 10);
        };
        look();
      });
      const validating = got.filter((m) => m.type === "validation" && "validating" in m);
      expect(validating.length).toBeGreaterThan(1);
      expect(got.indexOf(validating.at(-1)!)).toBeLessThan(got.indexOf(counts));
      expect(counts).toMatchObject({ type: "validation", task: t.id, errors: 1, warnings: 0 });
    } finally {
      events.stop();
    }
  });

  it("says on the event stream when a validation a read found due at a task is done, with no change to set it off", async () => {
    const { repo, auth, token } = setup();
    const events = new Events(repo, auth, { validateAfter: 1 });
    const app = createApp(repo, auth, { events });
    const got: EventMessage[] = [];
    events.add({ token, principal: auth.authenticate(token)!, branches: null, send: (t) => got.push(JSON.parse(t) as EventMessage), close: () => {} });
    try {
      const t = repo.createTask("main", "ada");
      const res = await app.request(`/api/tasks/${t.id}/outline`, { headers: { authorization: `Bearer ${token}` } });
      expect(((await res.json()) as { validation: object }).validation).toMatchObject({ validating: expect.any(Object) });
      const counts = await new Promise<EventMessage>((done, fail) => {
        const timer = setTimeout(() => fail(new Error(`no counts; got ${JSON.stringify(got)}`)), 20_000);
        const look = () => {
          const m = got.find((m) => m.type === "validation" && "errors" in m);
          if (m) (clearTimeout(timer), done(m));
          else setTimeout(look, 10);
        };
        look();
      });
      expect(counts).toMatchObject({ type: "validation", branch: "main", task: t.id, errors: 1, warnings: 0 });
    } finally {
      events.stop();
    }
  });
});
