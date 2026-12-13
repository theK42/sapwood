// The server's HTTP API (DESIGN §9.4), as the web app uses it. Requests go to the page's own
// origin with the session cookie; writes carry the header the server asks of cookie writes.
// The shapes here mirror the server's (packages/server/src/repo.ts), which the app doesn't
// import: that code runs on Node.

import type { ArchiveReport, ArmMarkJson, ExperimentsJson, EntityName, RetireReport, VariantsJson, TranslationImport, TranslatorFormat, CellSearchJson, Conflict, DocDiff, DocJson, MoveReview, MoveSuggestion, RuleCheckJson, RuleDef, SchemaPreview, WizardCursor, WizardReport, EntityJson, EntityListJson, EntityListQuery, FormJson, PlacingJson, TypeRowsJson, TypeViewJson, IdSuggestionsJson, IdTarget, IdsAtJson, IssueRowsJson, RefItemJson, IssueRowsQuery, Op, OutlineSentJson, Patch, RowsJson, SearchJson, ValidationProgress } from "@thek42/sapwood-core";

export type Role = "viewer" | "editor" | "developer" | "admin";
export type TaskState = "open" | "landed" | "abandoned";

export interface Me {
  login: string;
  role: Role;
  scopes: Scopes;
  /** The token this session signed in with. */
  token?: number;
}

/** What a token may do, beyond its user's role (DESIGN §11.3). */
export interface Scopes {
  role?: Role;
  readOnly?: boolean;
  noLand?: boolean;
  branches?: string[];
}

export interface User {
  login: string;
  role: Role;
  createdAt: string;
}

export interface TokenInfo {
  id: number;
  user: string;
  name: string;
  scopes: Scopes;
  expires: string | null;
  revoked: boolean;
  createdAt: string;
  lastUsed: string | null;
}

/** Someone who signed in with GitHub but isn't a user: asking for access. */
export interface AccessRequest {
  login: string;
  firstAt: string;
  lastAt: string;
  tries: number;
}

export interface AuditEntry {
  id: number;
  at: string;
  actor: string;
  action: string;
  detail: Record<string, unknown>;
}

export interface BranchInfo {
  name: string;
  parent: string | null;
  forkCommit: string | null;
  head: string;
  archived: boolean;
  createdBy: string;
  createdAt: string;
}

/** One commit in an entity's history: it before and after (null: not there). */
export interface EntityChange {
  commit: CommitInfo;
  before: EntityJson | null;
  after: EntityJson | null;
}

/** What a cell held at a commit: as typed, as shown, and where. */
export interface CellState {
  input: string;
  shown: string;
  cell: string;
}

export interface CellChange {
  commit: CommitInfo;
  before: CellState | null;
  after: CellState | null;
}

/**
 * A history, newest first: the changes read, and how many commits further back may have changed
 * it but weren't read (they're slow to read on a large project): ask again from `next` for them.
 */
export interface History<T> {
  changes: T[];
  older: number;
  next: string | null;
}

export interface CommitInfo {
  id: string;
  branch: string;
  parents: string[];
  task: number | null;
  author: string;
  message: string;
  at: string;
}

export interface TaskInfo {
  id: number;
  branch: string;
  owner: string;
  name: string | null;
  base: string;
  state: TaskState;
  landedCommit: string | null;
  changes: number;
  canUndo: boolean;
  canRedo: boolean;
  rev: number;
  createdAt: string;
  updatedAt: string;
}

/** A conflict with the head, to settle as mine or theirs by its ID. */
export interface ConflictJson {
  id: string;
  /** A cell's place on the head, by sheet name and A1 address. */
  where?: { sheet: string; cell: string };
  conflict: Conflict;
}

export type Resolutions = Record<string, "mine" | "theirs">;

export interface TaskStatus {
  task: TaskInfo;
  behind: number;
  conflicts: ConflictJson[];
  validation: { errors: number; warnings: number };
}

export interface Landed {
  commit: CommitInfo;
  dropped: ConflictJson[];
  carried?: { task: TaskInfo | null; redo: number; dropped: ConflictJson[] };
}

export interface Health {
  ok: boolean;
  initialized: boolean;
  github: boolean;
  /** Single sign-on's name (Okta…), if the server has it. */
  oidc?: string | null;
}

/** What the server refused, with its error code (`stale`, `bad-op`, `invalid`…) and any detail. */
export class ApiError extends Error {
  override name = "ApiError";
  readonly status: number;
  readonly code: string;
  readonly detail: Record<string, unknown>;
  constructor(status: number, code: string, message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

/** A branch's head, or a task. */
export type Place = { branch: string } | { task: number };
const placePath = (at: Place): string => ("task" in at ? `/api/tasks/${at.task}` : `/api/branches/${encodeURIComponent(at.branch)}`);

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

const seg = encodeURIComponent;

export class Api {
  private readonly fetch: Fetch;
  constructor(fetch: Fetch = (i, init) => globalThis.fetch(i, init)) {
    this.fetch = fetch;
  }

  /** `raw`: the answer is text (a file), not JSON, unless refused. */
  private async call<T>(method: string, path: string, body?: unknown, raw = false): Promise<T> {
    const init: RequestInit = { method, credentials: "same-origin", headers: { "x-sapwood-request": "1" } };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      (init.headers as Record<string, string>)["content-type"] = "application/json";
    }
    const res = await this.fetch(path, init);
    const text = await res.text();
    if (raw && res.ok) return text as T;
    let json: unknown = null;
    try {
      json = text === "" ? null : JSON.parse(text);
    } catch {
      throw new ApiError(res.status, "not-json", `The server answered ${res.status} with something that isn't JSON`);
    }
    if (!res.ok) {
      const e = (json as { error?: { code?: string; message?: string } } | null)?.error ?? {};
      const { code, message, ...detail } = e as Record<string, unknown>;
      throw new ApiError(res.status, String(code ?? res.status), String(message ?? `The server answered ${res.status}`), detail);
    }
    return json as T;
  }

  health = () => this.call<Health>("GET", "/healthz");
  me = () => this.call<Me>("GET", "/api/me");
  signInWithToken = (token: string) => this.call<{ login: string; role: Role }>("POST", "/auth/token", { token });
  signOut = () => this.call<{ signedOut: boolean }>("POST", "/auth/logout");

  branches = (archived = false) => this.call<BranchInfo[]>("GET", `/api/branches${archived ? "?archived=1" : ""}`);
  discardBranch = (b: string) => this.call<BranchInfo>("DELETE", `/api/branches/${seg(b)}`);
  undiscardBranch = (b: string) => this.call<BranchInfo>("POST", `/api/branches/${seg(b)}/undiscard`);

  users = () => this.call<User[]>("GET", "/api/users");
  addUser = (login: string, role: Role) => this.call<User>("POST", "/api/users", { login, role });
  setRole = (login: string, role: Role) => this.call<User>("PATCH", `/api/users/${seg(login)}`, { role });
  removeUser = (login: string) => this.call<User>("DELETE", `/api/users/${seg(login)}`);
  accessRequests = () => this.call<AccessRequest[]>("GET", "/api/access-requests");
  dismissRequest = (login: string) => this.call<{ dismissed: boolean }>("DELETE", `/api/access-requests/${seg(login)}`);
  /** Your tokens; everyone's with `all` (an Admin's). */
  tokens = (all = false) => this.call<TokenInfo[]>("GET", `/api/tokens${all ? "?all=1" : ""}`);
  /** A new token for yourself: the token is in the answer, and only there. */
  makeToken = (name: string, scopes: Scopes, expires: string | null) => this.call<{ token: string; info: TokenInfo }>("POST", "/api/tokens", { name, scopes, expires });
  revokeToken = (id: number) => this.call<TokenInfo>("DELETE", `/api/tokens/${id}`);
  auditLog = (limit = 100, before?: number) => this.call<AuditEntry[]>("GET", `/api/audit?limit=${limit}${before === undefined ? "" : `&before=${before}`}`);
  branch = (b: string) => this.call<BranchInfo>("GET", `/api/branches/${seg(b)}`);
  commits = (b: string, limit = 50) => this.call<CommitInfo[]>("GET", `/api/branches/${seg(b)}/commits?limit=${limit}`);
  commit = (id: string) => this.call<CommitInfo>("GET", `/api/commits/${seg(id)}`);
  /** An entity's history on a branch, newest first (DESIGN §8.7); `from` a previous answer's `next`, for older changes. */
  entityHistory = (b: string, id: string, from?: string) =>
    this.call<History<EntityChange>>("GET", `/api/branches/${seg(b)}/history/entities/${seg(id)}${from ? `?from=${encodeURIComponent(from)}` : ""}`);
  /** A cell's history on a branch, by stable IDs; `from` as entityHistory's. */
  cellHistory = (b: string, sheet: string, row: string, col: string, from?: string) =>
    this.call<History<CellChange>>(
      "GET",
      `/api/branches/${seg(b)}/history/cell?sheet=${encodeURIComponent(sheet)}&row=${encodeURIComponent(row)}&col=${encodeURIComponent(col)}${from ? `&from=${encodeURIComponent(from)}` : ""}`,
    );
  commitDoc = (id: string) => this.call<{ doc: DocJson }>("GET", `/api/commits/${seg(id)}/doc`);
  /** What a commit changed against its first parent: only the sheets it touched, at most `limit` entities and cells per sheet. */
  commitDiff = (id: string) => this.call<DocDiff>("GET", `/api/commits/${seg(id)}/diff`);
  /** What a task changes against the commit it's based on, as commitDiff. */
  taskDiff = (id: number) => this.call<DocDiff>("GET", `/api/tasks/${id}/diff`);
  /** A new task, your current one, undoing the commit. */
  revert = (id: string) => this.call<TaskStatus>("POST", `/api/commits/${seg(id)}/revert`, {});
  /** A new task, your current one, taking the branch back to the commit's state. */
  restore = (b: string, commit: string) => this.call<TaskStatus>("POST", `/api/branches/${seg(b)}/restore`, { commit });
  headDoc = (b: string) => this.call<{ doc: DocJson }>("GET", `/api/branches/${seg(b)}/doc`);
  /** A head's or a task's outline: the project without its rows, with counts (DESIGN §12.4 step 5). */
  outline = (at: Place, shape?: string) => this.call<OutlineSentJson & { task?: TaskInfo }>("GET", `${placePath(at)}/outline${shape ? `?shape=${encodeURIComponent(shape)}` : ""}`);
  /** Rows of a sheet, a window at a time, as the grid shows them. */
  /** A page of the issues, as the issues panel lists them (DESIGN §12.4 step 5). */
  issueRows = (at: Place, q: IssueRowsQuery) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v !== undefined) p.set(k, String(v));
    return this.call<IssueRowsJson | { validating: ValidationProgress }>("GET", `${placePath(at)}/issue-rows?${p}`);
  };
  refs = (at: Place, id: string, type?: string) =>
    this.call<RefItemJson[] | { validating: ValidationProgress }>("GET", `${placePath(at)}/refs/${seg(id)}${type ? `?type=${encodeURIComponent(type)}` : ""}`);
  search = (at: Place, q: string) => this.call<SearchJson | { validating: ValidationProgress }>("GET", `${placePath(at)}/search?q=${encodeURIComponent(q)}`);
  searchCells = (at: Place, q: string) => this.call<CellSearchJson>("GET", `${placePath(at)}/search-cells?q=${encodeURIComponent(q)}`);
  form = (at: Place, sheet: string, row: string) => this.call<FormJson | null>("GET", `${placePath(at)}/sheets/${seg(sheet)}/rows/${seg(row)}/form`);
  formById = (at: Place, id: string) => this.call<FormJson | { validating: ValidationProgress }>("GET", `${placePath(at)}/forms/${seg(id)}`);
  idSuggestions = (at: Place, t: IdTarget, q: string, limit?: number) => {
    const s = new URLSearchParams({ targets: t.targets === "any" ? "any" : t.targets.join(","), from: t.from, q });
    if (t.reach) s.set("reach", t.reach);
    if (limit !== undefined) s.set("limit", String(limit));
    return this.call<IdSuggestionsJson | { validating: ValidationProgress }>("GET", `${placePath(at)}/id-suggestions?${s}`);
  };
  forms = (at: Place, rows: readonly { sheet: string; row: string }[]) => this.call<(FormJson | null)[]>("POST", `${placePath(at)}/forms`, { rows });
  entityList = (at: Place, type: string, q: EntityListQuery) => {
    const s = new URLSearchParams({ search: q.search ?? "" });
    if (q.offset !== undefined) s.set("offset", String(q.offset));
    if (q.limit !== undefined) s.set("limit", String(q.limit));
    return this.call<EntityListJson | { validating: ValidationProgress }>("GET", `${placePath(at)}/types/${seg(type)}/entities?${s}`);
  };
  typeView = (at: Place, type: string) => this.call<TypeViewJson | { validating: ValidationProgress }>("GET", `${placePath(at)}/types/${seg(type)}/view`);
  typeRows = (at: Place, type: string, from: number, count: number) => this.call<TypeRowsJson | { validating: ValidationProgress }>("GET", `${placePath(at)}/types/${seg(type)}/rows?from=${from}&count=${count}`);
  wizardPreview = (at: Place, name: string, params: Record<string, unknown>, cursor?: WizardCursor) => {
    const q = new URLSearchParams({ wizard: name, params: JSON.stringify(params) });
    if (cursor) {
      q.set("sheet", cursor.sheet);
      q.set("row", String(cursor.row));
      if (cursor.pack !== undefined) q.set("pack", cursor.pack);
    }
    return this.call<WizardReport | { validating: ValidationProgress }>("GET", `${placePath(at)}/wizard-preview?${q}`);
  };
  moveReview = (at: Place, ids: readonly EntityName[], pack: string | null, opts: { sheet?: string; choices?: Record<string, boolean> }) =>
    this.call<MoveReview | { validating: ValidationProgress }>("POST", `${placePath(at)}/move-review`, { ids, pack, ...opts });
  /** The experiments page (DESIGN §15.6), and what arms change on a sheet. */
  experiments = (at: Place) => this.call<ExperimentsJson | { validating: ValidationProgress }>("GET", `${placePath(at)}/experiments`);
  armMarks = (at: Place, sheet: string) => this.call<ArmMarkJson[]>("GET", `${placePath(at)}/sheets/${encodeURIComponent(sheet)}/arm-marks`);
  /** The variants page (DESIGN §15.8). */
  variants = (at: Place) => this.call<VariantsJson | { validating: ValidationProgress }>("GET", `${placePath(at)}/variants`);
  archivePreview = (at: Place, experiment: string, winner: string) =>
    this.call<ArchiveReport | { validating: ValidationProgress }>("GET", `${placePath(at)}/experiments/archive-preview?experiment=${encodeURIComponent(experiment)}&winner=${encodeURIComponent(winner)}`);
  retirePreview = (at: Place, dimension: string, value: string) =>
    this.call<RetireReport | { validating: ValidationProgress }>("GET", `${placePath(at)}/variants/retire-preview?dimension=${encodeURIComponent(dimension)}&value=${encodeURIComponent(value)}`);
  schemaPreview = (at: Place, yaml: string, issues: boolean) => this.call<SchemaPreview | { validating: ValidationProgress }>("POST", `${placePath(at)}/schema-preview`, { yaml, issues });
  /** A locale's text for translators, as a file (DESIGN §15.5). */
  translations = (at: Place, locale: string, format: TranslatorFormat, todo: boolean) =>
    this.call<string>("GET", `${placePath(at)}/translations/${seg(locale)}?format=${format}${todo ? "&todo=1" : ""}`, undefined, true);
  /** What importing a translator's file would do, changing nothing. */
  translationsPreview = (at: Place, locale: string, text: string, format?: TranslatorFormat) =>
    this.call<TranslationImport>("POST", `${placePath(at)}/translations-preview/${seg(locale)}`, format === undefined ? { text } : { text, format });
  ruleCheck = (at: Place, rule: RuleDef, yaml?: string) => this.call<RuleCheckJson>("POST", `${placePath(at)}/rule-check`, yaml === undefined ? { rule } : { rule, yaml });
  rowPos = (at: Place, sheet: string, row: string) => this.call<{ row: number | null }>("GET", `${placePath(at)}/sheets/${seg(sheet)}/rows/${seg(row)}/pos`).then((r) => r.row);
  moveSuggestions = (at: Place, pack: string | null) =>
    this.call<MoveSuggestion[] | { validating: ValidationProgress }>("GET", `${placePath(at)}/move-suggestions${pack === null ? "" : `?pack=${encodeURIComponent(pack)}`}`);
  placing = (at: Place, type: string, pack: string) => this.call<PlacingJson | { validating: ValidationProgress }>("GET", `${placePath(at)}/types/${seg(type)}/placing?pack=${encodeURIComponent(pack)}`);
  idsAt = (at: Place, sheet: string, row: number, col: number) => this.call<IdsAtJson>("GET", `${placePath(at)}/sheets/${seg(sheet)}/ids-at?row=${row}&col=${col}`);
  rows = (at: Place, sheet: string, from: number, count: number) => this.call<RowsJson>("GET", `${placePath(at)}/sheets/${seg(sheet)}/rows?from=${from}&count=${count}`);

  tasks = (b: string, state: TaskState = "open") => this.call<TaskInfo[]>("GET", `/api/branches/${seg(b)}/tasks?state=${state}`);
  currentTask = (b: string) => this.call<TaskInfo | null>("GET", `/api/branches/${seg(b)}/tasks/current`);
  newTask = (b: string, name: string | null = null) => this.call<TaskInfo>("POST", `/api/branches/${seg(b)}/tasks`, name === null ? {} : { name });
  switchTask = (id: number) => this.call<TaskInfo>("POST", `/api/tasks/${id}/switch`);
  renameTask = (id: number, name: string | null) => this.call<TaskInfo>("PATCH", `/api/tasks/${id}`, { name });
  taskStatus = (id: number) => this.call<TaskStatus>("GET", `/api/tasks/${id}`);
  taskDoc = (id: number) => this.call<{ doc: DocJson; task: TaskInfo }>("GET", `/api/tasks/${id}/doc`);
  /** A schema change as YAML (DESIGN §5.8), into a task: a Developer's. `force` lets data cells become scratch. */
  applySchema = (id: number, yaml: string, force: boolean) =>
    this.call<{ task: TaskInfo; ops: number; scratch: { sheet: string; cell: string }[]; notes: string[] }>("POST", `/api/tasks/${id}/schema`, { yaml, force });
  /** Patches into a task, applied by the server (DESIGN §9.4): for what the server decides, such as a wizard's run. */
  /** With `rev`, refused as stale if the task changed since (edits by position). */
  patches = (id: number, patches: Patch[], rev?: number) => this.call<{ task: TaskInfo; ops: number }>("POST", `/api/tasks/${id}/patches`, rev === undefined ? patches : { patches, rev });
  writeOps = (id: number, ops: Op[], rev: number) => this.call<{ task: TaskInfo; ops: number }>("POST", `/api/tasks/${id}/ops`, { ops, rev });
  undo = (id: number, rev?: number) => this.call<{ done: boolean; ops: Op[]; task: TaskInfo }>("POST", `/api/tasks/${id}/undo`, { rev });
  redo = (id: number, rev?: number) => this.call<{ done: boolean; ops: Op[]; task: TaskInfo }>("POST", `/api/tasks/${id}/redo`, { rev });
  land = (id: number, opts: { message?: string; resolutions?: Resolutions } = {}) => this.call<Landed>("POST", `/api/tasks/${id}/land`, opts);
  rebase = (id: number, resolutions: Resolutions) => this.call<{ task: TaskInfo; dropped: ConflictJson[] }>("POST", `/api/tasks/${id}/rebase`, { resolutions });
  abandon = (id: number) => this.call<TaskInfo>("POST", `/api/tasks/${id}/abandon`);
}
