// The CLI against a Sapwood server: the saved login, an HTTP client, and the backend the
// data commands use. Reads come from your current task on the branch (your edits so
// far), or the branch head when you have none; writes go into your current task.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  exportFileOf, issuesSearch, parseSchema, resolveSchema,
  type EntityJson, type ExportFile, type EntityName, type MoveReport, type RetireReport, type ArchiveReport, type VariantsJson, type ExperimentsJson, type MoveSuggestion, type RefItemJson, type Patch, type WizardCursor, type WizardReport, type ResolvedSchema, type ValidatingJson, type ValidationJson, type ValidationProgress, type IssuesQuery, type TranslationImport, type TranslatorFormat,
} from "@thek42/sapwood-core";
import type { Backend, GetArgs, QueryArgs, Readable, SchemaWritten, Written } from "./backend.ts";
import { saveFile } from "./fsutil.ts";
import { UsageError } from "./values.ts";

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

// ------------------------------------------------------------ the saved login

export interface ServerLogin {
  token: string;
  /** The branch commands work on, set by `branch switch` (default main). */
  branch?: string;
}

export interface Config {
  /** The server used when none is given. */
  default?: string;
  servers: Record<string, ServerLogin>;
}

export function configPath(env: Record<string, string | undefined>): string {
  return env.SAPWOOD_CONFIG ?? join(env.HOME ?? env.USERPROFILE ?? homedir(), ".sapwood", "config.json");
}

export function readConfig(path: string): Config {
  if (!existsSync(path)) return { servers: {} };
  try {
    const c = JSON.parse(readFileSync(path, "utf8")) as Config;
    return { ...c, servers: c.servers ?? {} };
  } catch (e) {
    throw new UsageError(`Can't read ${path}: ${(e as Error).message}`);
  }
}

/** Saved readable by you only: it holds tokens. */
export function writeConfig(path: string, c: Config): void {
  mkdirSync(dirname(path), { recursive: true });
  saveFile(path, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
}

/** `host:8417`, `http://host:8417/`, `http://host:8417/api` all mean http://host:8417. */
export function serverUrl(text: string): string {
  let t = text.trim().replace(/\/+$/, "").replace(/\/api$/, "");
  if (!/^https?:\/\//.test(t)) t = `http://${t}`;
  try {
    return new URL(t).origin;
  } catch {
    throw new UsageError(`Not a server address: ${text}`);
  }
}

// ------------------------------------------------------------ the client

/** The server refused a request. */
export class ServerError extends Error {
  override name = "ServerError";
  readonly status: number;
  readonly code: string;
  readonly detail: Record<string, unknown>;
  constructor(status: number, code: string, message: string, detail: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

export class Client {
  readonly server: string;
  private readonly token: string;
  private readonly fetch: Fetch;

  constructor(server: string, token: string, fetch: Fetch) {
    this.server = server;
    this.token = token;
    this.fetch = fetch;
  }

  async json<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const text = await this.text(method, path, body);
    return (text === "" ? null : JSON.parse(text)) as T;
  }

  async text(method: string, path: string, body?: unknown): Promise<string> {
    const res = await this.send(method, path, body);
    const text = await res.text();
    if (res.ok) return text;
    return this.fail(res, text);
  }

  /** A response's text in parts of about a megabyte, for a body that may be past the size one string can be (a large export). */
  async parts(method: string, path: string): Promise<string[]> {
    const res = await this.send(method, path);
    if (!res.ok || !res.body) return this.fail(res, await res.text());
    const dec = new TextDecoder();
    const parts: string[] = [];
    let cur: string[] = [];
    let size = 0;
    for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
      const s = dec.decode(chunk, { stream: true });
      cur.push(s);
      size += s.length;
      if (size >= 1 << 20) {
        parts.push(cur.join(""));
        cur = [];
        size = 0;
      }
    }
    cur.push(dec.decode());
    parts.push(cur.join(""));
    return parts;
  }

  private async send(method: string, path: string, body?: unknown): Promise<Response> {
    // No token: the sign-in routes, before there is one.
    const init: RequestInit = { method, headers: { ...(this.token ? { authorization: `Bearer ${this.token}` } : {}), "content-type": "application/json" } };
    if (body !== undefined) init.body = JSON.stringify(body);
    try {
      return await this.fetch(`${this.server}${path}`, init);
    } catch (e) {
      throw new Error(`Can't reach ${this.server}: ${(e as Error).message}`);
    }
  }

  private fail(res: Response, text: string): never {
    let err: { code?: string; message?: string } & Record<string, unknown> = {};
    try {
      err = (JSON.parse(text) as { error?: typeof err }).error ?? {};
    } catch {
      // not JSON
    }
    const { code = `http-${res.status}`, message = `${res.status} ${res.statusText}`, ...detail } = err;
    throw new ServerError(res.status, code, message, detail);
  }
}

export const enc = encodeURIComponent;

// ------------------------------------------------------------ the backend

export interface TaskJson {
  id: number;
  branch: string;
  owner: string;
  name: string | null;
  base: string;
  state: string;
  landedCommit: string | null;
  changes: number;
  canUndo: boolean;
  canRedo: boolean;
}

/** Where reads come from. */
export type ReadAt = { current: true } | { head: true } | { task: number } | { commit: string };

export class RemoteBackend implements Backend {
  readonly client: Client;
  readonly branch: string;
  private readonly at: ReadAt;
  private readonly writeTask: number | undefined;
  private place: string | undefined;
  private resolved: ResolvedSchema | undefined;
  /** Hears how a full validation on the server is getting on, while validate waits for it. */
  onValidating?: (at: ValidationProgress) => void;
  /** How validate waits between asking (for tests). */
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms));

  constructor(client: Client, branch: string, at: ReadAt, writeTask?: number) {
    this.client = client;
    this.branch = branch;
    this.at = at;
    this.writeTask = writeTask;
  }

  /** The path prefix reads go to. */
  private async readPlace(): Promise<string> {
    if (this.place !== undefined) return this.place;
    const b = `/api/branches/${enc(this.branch)}`;
    if ("task" in this.at) this.place = `/api/tasks/${this.at.task}`;
    else if ("commit" in this.at) this.place = `/api/commits/${enc(this.at.commit)}`;
    else if ("head" in this.at) this.place = b;
    else {
      const t = await this.client.json<TaskJson | null>("GET", `${b}/tasks/current`);
      this.place = t ? `/api/tasks/${t.id}` : b;
    }
    return this.place;
  }

  private writePlace(): string {
    return this.writeTask === undefined ? `/api/branches/${enc(this.branch)}` : `/api/tasks/${this.writeTask}`;
  }

  /** Reads of your current task now find the one the write went into (it may be new). */
  private wroteTo(task: number): void {
    if ("current" in this.at) this.place = `/api/tasks/${task}`;
    this.resolved = undefined;
  }

  async get(id: string, opts: GetArgs = {}): Promise<Readable> {
    const p = await this.readPlace();
    const q = (["locale", "type", "variant", "arm"] as const).filter((k) => opts[k] !== undefined).map((k) => `${k}=${enc(opts[k]!)}`);
    try {
      return await this.client.json<EntityJson>("GET", `${p}/entities/${enc(id)}${q.length ? `?${q.join("&")}` : ""}`);
    } catch (e) {
      if (e instanceof ServerError && e.code === "singleton") return this.client.json("GET", `${p}/singletons/${enc(id)}`);
      throw e;
    }
  }

  async query(type: string, q: QueryArgs): Promise<EntityJson[]> {
    const params = new URLSearchParams();
    for (const w of q.where) params.append("where", w);
    if (q.pack !== undefined) params.set("pack", q.pack);
    if (q.inactive) params.set("inactive", "1");
    if (q.locale !== undefined) params.set("locale", q.locale);
    if (q.variant !== undefined) params.set("variant", q.variant);
    const qs = params.toString();
    return this.client.json("GET", `${await this.readPlace()}/query/${enc(type)}${qs ? `?${qs}` : ""}`);
  }

  async schema(): Promise<ResolvedSchema> {
    if (!this.resolved) this.resolved = resolveSchema(parseSchema(await this.schemaYaml()).schema);
    return this.resolved;
  }

  async schemaYaml(): Promise<string> {
    return this.client.text("GET", `${await this.readPlace()}/schema`);
  }

  async patch(patches: Patch[]): Promise<Written> {
    const r = await this.client.json<{ task: TaskJson; formulas: Written["formulas"] }>("POST", `${this.writePlace()}/patches`, patches);
    this.wroteTo(r.task.id);
    return { formulas: r.formulas, task: r.task.id };
  }

  async applySchema(yaml: string, force: boolean): Promise<SchemaWritten> {
    const r = await this.client.json<{ task: TaskJson; ops: number } & Omit<SchemaWritten, "changed" | "task">>("POST", `${this.writePlace()}/schema`, { yaml, force });
    this.wroteTo(r.task.id);
    return { changed: r.ops > 0, formulas: r.formulas, rules: r.rules, scratch: r.scratch, notes: r.notes, task: r.task.id };
  }

  /** Validation; while a full one runs on the server, asked again every second until it's done. */
  async validate(q: IssuesQuery = {}): Promise<ValidationJson> {
    const path = `${await this.readPlace()}/validate${issuesSearch(q)}`;
    for (;;) {
      const v = await this.client.json<ValidationJson | ValidatingJson>("GET", path);
      if (!("validating" in v)) return v;
      this.onValidating?.(v.validating);
      await this.sleep(1000);
    }
  }

  async previewMove(ids: EntityName[], pack: string, sheet?: string): Promise<MoveReport> {
    const params = new URLSearchParams();
    // With a type, `Type:id` (types may share an ID); then the rest `:id`.
    const typed = ids.some((n) => typeof n !== "string");
    for (const n of ids) params.append("ids", typeof n !== "string" ? `${n.type}:${n.id}` : typed ? `:${n}` : n);
    if (typed) params.set("typed", "1");
    params.set("pack", pack);
    if (sheet !== undefined) params.set("sheet", sheet);
    params.set("wait", "1"); // its issues wait on a full validation that's due
    return this.client.json("GET", `${await this.readPlace()}/move-preview?${params}`);
  }

  async previewWizard(name: string, params: Record<string, unknown>, cursor?: WizardCursor): Promise<WizardReport> {
    const q = new URLSearchParams({ wizard: name, params: JSON.stringify(params), wait: "1" });
    if (cursor) {
      q.set("sheet", cursor.sheet);
      q.set("row", String(cursor.row));
      if (cursor.pack !== undefined) q.set("pack", cursor.pack);
    }
    return this.client.json("GET", `${await this.readPlace()}/wizard-preview?${q}`);
  }

  async variants(): Promise<VariantsJson> {
    return this.client.json("GET", `${await this.readPlace()}/variants?wait=1`);
  }

  async experiments(): Promise<ExperimentsJson> {
    return this.client.json("GET", `${await this.readPlace()}/experiments?wait=1`);
  }

  async previewArchive(experiment: string, winner: string): Promise<ArchiveReport> {
    return this.client.json("GET", `${await this.readPlace()}/experiments/archive-preview?wait=1&experiment=${enc(experiment)}&winner=${enc(winner)}`);
  }

  async previewRetire(dimension: string, value: string): Promise<RetireReport> {
    return this.client.json("GET", `${await this.readPlace()}/variants/retire-preview?wait=1&dimension=${enc(dimension)}&value=${enc(value)}`);
  }

  async refs(id: string, type?: string): Promise<RefItemJson[]> {
    return this.client.json("GET", `${await this.readPlace()}/refs/${enc(id)}?wait=1${type === undefined ? "" : `&type=${enc(type)}`}`);
  }

  async suggestMoves(pack?: string): Promise<MoveSuggestion[]> {
    return this.client.json("GET", `${await this.readPlace()}/move-suggestions?wait=1${pack === undefined ? "" : `&pack=${enc(pack)}`}`);
  }

  async translations(locale: string, format: TranslatorFormat, todo: boolean): Promise<string> {
    return this.client.text("GET", `${await this.readPlace()}/translations/${enc(locale)}?format=${format}${todo ? "&todo=1" : ""}`);
  }

  async importTranslations(locale: string, text: string, format?: TranslatorFormat): Promise<Written & { report: TranslationImport }> {
    const r = await this.client.json<{ task: TaskJson; report: TranslationImport }>("POST", `${this.writePlace()}/translations/${enc(locale)}`, format === undefined ? { text } : { text, format });
    this.wroteTo(r.task.id);
    return { formulas: [], task: r.task.id, report: r.report };
  }

  async export(allowInvalid: boolean, skipPlugins = false): Promise<ExportFile[]> {
    const p = await this.readPlace();
    const q = [allowInvalid ? "allowInvalid=1" : "", skipPlugins ? "skipPlugins=1" : ""].filter(Boolean).join("&").replace(/^(?=.)/, "?");
    const list = await this.client.json<{ files: { path: string }[] }>("GET", `${p}/export${q}`);
    const out: ExportFile[] = [];
    for (const f of list.files) out.push(exportFileOf(f.path, await this.client.parts("GET", `${p}/export/${f.path.split("/").map(enc).join("/")}${q}`)));
    return out;
  }
}
