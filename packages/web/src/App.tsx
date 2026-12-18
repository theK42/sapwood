// The app's frame: signing in, then the workspace for one branch, with your current task.
// The branch is in the address (/branches/<name>), so a link or a reload keeps it.

import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError as RefusedError, colToNumber, OpError, type Op, type EntityName, type OutlineSentJson, type PackId, type Patch, type Project, type RowId, type SheetId, type WizardCursor } from "@thek42/sapwood-core";
import type { RustSapwood } from "@thek42/sapwood-core/wasm";
import { Api, ApiError, type BranchInfo, type CommitInfo, type Health, type Me, type TaskInfo } from "./api.ts";
import { listen } from "./events.ts";
import { loadCore } from "./core.ts";
import { HeadView, type Source } from "./head.ts";
import { knownShape, ServerSource, serverOutline, totalRows } from "./serverSource.ts";
import { LOCAL_MAX_ROWS } from "./view.ts";
import { ChangesPage, CommitPage, HistoryPage } from "./History.tsx";
import { routeFromPath, routePath, TABS, tabOf, tabTarget, type Route, type Tab } from "./routes.ts";
import { SearchBox } from "./SearchBox.tsx";
import { AccountPage, AdminPage } from "./Admin.tsx";
import type { CellHit, Hit } from "./search.ts";
import { IssuePanel } from "./IssuePanel.tsx";
import { RefsPanel } from "./RefsPanel.tsx";
import { ValuePanel, type PanelCell } from "./ValuePanel.tsx";
import { FormPanel, NewEntityPanel, type FormRow } from "./FormPanel.tsx";
import { EntitiesPage } from "./EntitiesPage.tsx";
import { MovePanel } from "./MovePanel.tsx";
import { SuggestPanel } from "./SuggestPanel.tsx";
import { SchemaPage } from "./SchemaPage.tsx";
import { VariantsPage } from "./Variants.tsx";
import { ExperimentsPage } from "./Experiments.tsx";
import { HistoryPanel, type HistoryOf } from "./HistoryPanel.tsx";
import { WizardPanel } from "./WizardPanel.tsx";
import { TypeView } from "./TypeView.tsx";
import { Home } from "./Home.tsx";
import { TaskSession } from "./session.ts";
import { SheetView } from "./SheetView.tsx";
import { TaskBar } from "./TaskBar.tsx";

const api = new Api();

export function App() {
  const [health, setHealth] = useState<Health | null>(null);
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);

  const check = useCallback(() => {
    api.me().then(setMe, (e: unknown) => (e instanceof ApiError && e.status === 401 ? setMe(null) : setError(String((e as Error).message))));
  }, []);
  useEffect(() => {
    api.health().then(setHealth, () => setError("Can't reach the Sapwood server"));
    check();
  }, [check]);

  if (error) return <Centered><p className="error">{error}</p></Centered>;
  if (me === undefined || health === null) return <Centered><p className="muted">Loading…</p></Centered>;
  if (me === null) return <SignIn health={health} signedIn={check} />;
  return <Workspace me={me} signedOut={() => setMe(null)} />;
}

function Centered({ children }: { children: React.ReactNode }) {
  return <main className="centered">{children}</main>;
}

// ------------------------------------------------------------ signing in

function SignIn({ health, signedIn }: { health: Health; signedIn(): void }) {
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const oidc = health.oidc ?? null;
  const any = health.github || oidc !== null;
  // Sent back from a sign-in that was refused, with why (and that access was asked for).
  const [said] = useState(() => new URLSearchParams(location.search).get("signin"));
  useEffect(() => {
    if (said !== null) history.replaceState(null, "", location.pathname);
  }, [said]);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.signInWithToken(token);
      setToken("");
      signedIn();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Centered>
      <div className="card signin">
        <h1>Sapwood</h1>
        {said && (
          <p className="signin-said" role="status">
            {said}
          </p>
        )}
        {oidc !== null && (
          <a className="button primary wide" href="/auth/oidc">
            Sign in with {oidc}
          </a>
        )}
        {health.github && (
          <a className={`button wide${oidc === null ? " primary" : ""}`} href="/auth/github">
            Sign in with GitHub
          </a>
        )}
        <form onSubmit={submit}>
          <label htmlFor="token">{any ? "Or sign in with a Sapwood token" : "Sign in with a Sapwood token"}</label>
          <input id="token" type="password" autoComplete="off" spellCheck={false} placeholder="swd_…" value={token} onChange={(e) => setToken(e.target.value)} />
          <button className="button wide" disabled={busy || token.trim() === ""}>
            Sign in
          </button>
          {error && <p className="error">{error}</p>}
        </form>
        {!any && <p className="muted small">This server has no GitHub sign-in or single sign-on. Ask its admin for a token.</p>}
      </div>
    </Centered>
  );
}

// ------------------------------------------------------------ the workspace

function branchFromPath(): string | null {
  const m = /^\/branches\/([^/]+)/.exec(location.pathname);
  return m ? decodeURIComponent(m[1]!) : null;
}

/** What's beside the page: the issues, the references to an ID, or a cell's value as a form. */
type Side =
  | { kind: "issues" }
  | { kind: "refs"; id: string; type?: string }
  | { kind: "value"; at: PanelCell }
  | { kind: "form"; at: FormRow }
  | { kind: "new"; type: string | null; pack: PackId | null; n: number }
  | { kind: "move"; ids: EntityName[]; n: number; pack?: string }
  | { kind: "suggest"; pack: string | null }
  | { kind: "history"; of: HistoryOf }
  | { kind: "wizard"; name: string; cursor?: WizardCursor; n: number }
  | null;

/** Whether the address asks for the server source whatever the project's size (`?source=server`): to try it on a small project. */
const serverWanted = (): boolean => {
  const asked = new URLSearchParams(location.search).get("source");
  if (asked) sessionStorage.setItem("sapwood.source", asked); // kept as the address changes
  return sessionStorage.getItem("sapwood.source") === "server";
};

/** Rows in a source's outline, for saying how large it is. */
const totalLabel = (s: Source): string => {
  let n = 0;
  for (const id of s.outline.project.wb.sheets.keys()) n += s.outline.rows(id);
  return n.toLocaleString();
};

function Workspace({ me, signedOut }: { me: Me; signedOut(): void }) {
  const [branches, setBranches] = useState<BranchInfo[]>([]);
  const [branch, setBranch] = useState<string>(branchFromPath() ?? "main");
  const [current, setCurrent] = useState<TaskInfo | null | undefined>(undefined);
  const [session, setSession] = useState<TaskSession | null>(null);
  const [head, setHead] = useState<HeadView | null>(null);
  const [tasks, setTasks] = useState<TaskInfo[]>([]);
  const [commits, setCommits] = useState<CommitInfo[]>([]);
  const [headTick, setHeadTick] = useState(0);
  const [route, setRoute] = useState<Route>(routeFromPath());
  const sheet = route.kind === "sheet" ? route.id : null;
  const [side, setSide] = useState<Side>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [jump, setJump] = useState<{ sheet: string; row: number; col: number | null; n: number } | null>(null);
  const starting = useRef<Promise<TaskSession> | null>(null);
  const canEdit = me.role !== "viewer" && me.scopes.readOnly !== true;

  const go = (b: string, r: Route = { kind: "home" }) => {
    history.pushState(null, "", routePath(b, r));
    setBranch(b);
    setRoute(r);
    setJump(null); // a sheet opened another way starts where it starts
    scrollTo(0, 0);
  };
  /** Another address for the page shown, without a new page in the history. */
  const show = (r: Route) => {
    history.replaceState(null, "", routePath(branch, r));
    setRoute(r);
  };
  useEffect(() => {
    const back = () => {
      setBranch(branchFromPath() ?? "main");
      setRoute(routeFromPath());
      setJump(null);
    };
    addEventListener("popstate", back);
    return () => removeEventListener("popstate", back);
  }, []);

  const loadBranches = useCallback(() => void api.branches().then(setBranches, () => {}), []);
  const loadCurrent = useCallback(() => void api.currentTask(branch).then(setCurrent, () => setCurrent(null)), [branch]);
  const loadTasks = useCallback(() => void api.tasks(branch).then(setTasks, () => {}), [branch]);
  const loadCommits = useCallback(() => void api.commits(branch).then(setCommits, () => {}), [branch]);
  useEffect(loadBranches, [loadBranches]);
  useEffect(() => {
    setCurrent(undefined);
    setHead(null); // another branch's
    setTasks([]);
    setCommits([]);
    loadCurrent();
    loadTasks();
    loadCommits();
  }, [loadCurrent, loadTasks, loadCommits]);

  // Your current task's session, or the head when you have none.
  // One session per task, however many ask for it: an edit that starts a task and the
  // task's own "created" event can both get here first.
  const opening = useRef(new Map<number, Promise<TaskSession>>());
  const openSession = (id: number): Promise<TaskSession> => {
    let p = opening.current.get(id);
    if (!p) {
      p = TaskSession.open(api, id);
      opening.current.set(id, p);
      p.catch(() => opening.current.delete(id));
    }
    return p;
  };
  // A large project is read through the server (DESIGN §12.4 step 5): its head's outline says
  // how large, before anything else is read. `?source=server` reads any project that way, and
  // so does a browser the core doesn't load in (it's what a project held here runs on).
  const [size, setSize] = useState<{ branch: string; large: boolean; outline: OutlineSentJson | null } | null>(null);
  useEffect(() => {
    let gone = false;
    setSize(null);
    const held = loadCore().then(
      () => true,
      () => false,
    );
    Promise.all([api.outline({ branch }, knownShape()), held]).then(
      ([o, canHold]) => {
        if (gone) return;
        const large = serverWanted() || !canHold || totalRows(o) > LOCAL_MAX_ROWS;
        // Its shape kept, so your task's outline, most often the same shape, comes without it.
        if (large) serverOutline(o);
        setSize({ branch, large, outline: o });
      },
      () => !gone && setSize({ branch, large: false, outline: null }),
    );
    return () => void (gone = true);
  }, [branch]);
  const large = size?.branch === branch ? size.large : undefined;
  const [remote, setRemote] = useState<ServerSource | null>(null);
  useEffect(() => {
    if (!large || current === undefined) return setRemote(null);
    let gone = false;
    let made: ServerSource | null = null;
    const first = !current && size?.outline ? size.outline : undefined;
    ServerSource.open(api, current ? { task: current.id } : { branch }, first).then(
      (x) => {
        made = x;
        if (gone) x.close();
        else setRemote(x);
      },
      () => {},
    );
    return () => {
      gone = true;
      made?.close();
    };
  }, [large, current?.id, branch]);

  useEffect(() => {
    if (!current || large !== false) return setSession(null);
    const id = current.id;
    let gone = false;
    openSession(id).then((x) => !gone && setSession(x), () => {});
    return () => {
      gone = true;
      const p = opening.current.get(id);
      opening.current.delete(id);
      void p?.then((x) => x.close(), () => {});
    };
  }, [current?.id, large]);
  // The head, while you have no task, and until your task's session is ready (so a sheet
  // stays open while the first edit starts a task).
  useEffect(() => {
    if (session || large !== false) return setHead(null);
    if (current !== null) return;
    let gone = false;
    void HeadView.open(api, branch).then((h) => !gone && setHead(h), () => {});
    return () => void (gone = true);
  }, [session === null, current === null, branch, large]);

  // Events: tasks moving on, heads moving, branches made and discarded.
  useEffect(
    () =>
      listen({
        message: (m) => {
          if (m.type === "task" && m.task.branch === branch) {
            session?.heard(m.task);
            if (remote && remote.task === m.task.id) {
              const seen = remote.rev ?? -1;
              remote.heard(m.task);
              // Not our own write's echo: that's read once its answer comes.
              if (m.task.rev > seen && remote.unsent === 0) void remote.reload();
            }
            loadTasks();
            if (m.task.owner === me.login && ["switched", "created", "landed", "abandoned", "reopened"].includes(m.change)) loadCurrent();
          }
          if (m.type === "head" && m.branch === branch) {
            loadCommits();
            void head?.reload();
            if (remote && "branch" in remote.at) void remote.reload();
            setHeadTick((n) => n + 1);
          }
          // A long validation's progress, or done: the counts and issues it gives.
          // (After an edit, the outline read again has the counts already.)
          if (m.type === "validation" && remote && m.branch === branch && ("task" in remote.at ? m.task === remote.at.task : m.task === undefined)) remote.validationHeard(m);
          if (m.type === "branch") loadBranches();
        },
        reconnected: () => {
          loadBranches();
          loadCurrent();
          loadTasks();
          loadCommits();
          void session?.reload();
          void head?.reload();
          void remote?.reload();
        },
        signedOut,
      }),
    [branch, session, head, remote, me.login, loadBranches, loadCurrent, loadTasks, loadCommits, signedOut],
  );

  /** Your task's session, starting a task if you have none: your first edit starts one (§8.3). */
  const ensureSession = (): Promise<TaskSession> => {
    if (session) return Promise.resolve(session);
    starting.current ??= (async () => {
      try {
        const t = await api.newTask(branch);
        setCurrent(t);
        loadTasks();
        return await openSession(t.id);
      } finally {
        starting.current = null;
      }
    })();
    return starting.current;
  };
  /**
   * A change, as patches (DESIGN §12.4 step 5): run by the core on your task's project here and
   * sent, as any edit is; or, for a project read through the server, sent for the server to
   * run, showing once it has. Your first edit starts your task. The reason, if refused.
   */
  const apply = async (patches: Patch[]): Promise<string | null> => {
    if (remote) return applyThere(remote, patches);
    let refused: string | null = null;
    const run = (held: RustSapwood) => {
      try {
        return held.apply(patches);
      } catch (e) {
        if (!(e instanceof RefusedError || e instanceof OpError)) throw e;
        refused = e.message;
        return { ops: [] };
      }
    };
    try {
      (session ?? (await ensureSession())).edit(run);
    } catch (e) {
      return (e as Error).message;
    }
    return refused;
  };
  /** A change whose refusal is said in the notice. */
  const applyOrSay = (patches: Patch[]) => void apply(patches).then((why) => why && setNotice(why));
  // At the head, through the server: the first edit starts your task, and goes into it before
  // the task is read (so it shows); edits made meanwhile follow it in order.
  const startingTask = useRef<{ branch: string; task: Promise<TaskInfo> } | null>(null);
  const headWrites = useRef<Promise<unknown>>(Promise.resolve());
  /**
   * Patches the server applies itself: the variants page's, which change the schema (the
   * server takes schema changes only as its own work, and says who may make them).
   */
  const applyOnServer = async (patches: Patch[]): Promise<string | null> => {
    if (remote) return applyThere(remote, patches);
    try {
      return await (session ?? (await ensureSession())).patch(patches);
    } catch (e) {
      return (e as Error).message;
    }
  };
  const applyThere = (r: ServerSource, patches: Patch[]): Promise<string | null> =>
    sendThere(r, () => r.write(patches), async (id) => (await api.patches(id, patches)).task);
  /** A write through the server: into the task read, or (at the head) into your task, started by the first. The reason, if refused. */
  const sendThere = async (r: ServerSource, inTask: () => Promise<unknown>, toTask: (id: number) => Promise<TaskInfo>): Promise<string | null> => {
    try {
      if (r.task !== null) await inTask();
      else {
        const job = headWrites.current.then(async () => {
          if (current) return void (await toTask(current.id));
          if (startingTask.current?.branch !== branch) {
            const task = api.newTask(branch);
            startingTask.current = { branch, task };
            task.catch(() => (startingTask.current = null));
          }
          const t = await startingTask.current!.task;
          setCurrent(await toTask(t.id));
          loadTasks();
        });
        headWrites.current = job.catch(() => {});
        await job;
      }
      return null;
    } catch (e) {
      return (e as Error).message;
    }
  };
  /** Undo or redo in your task: here, or on the server. */
  const step = (which: "undo" | "redo") => {
    if (!remote) return void session?.[which]();
    if (remote.task !== null) remote.step(which).catch((e: unknown) => setNotice((e as Error).message));
  };

  const signOut = async () => {
    await api.signOut();
    signedOut();
  };
  const mine = tasks.filter((t) => t.owner === me.login);
  const others = tasks.filter((t) => t.owner !== me.login);
  const source: Source | null = remote ?? session ?? head;
  const editHere = canEdit && (remote ? !current || current.state === "open" : session ? session.editable : true);
  // The Variants tab, once the schema has dimensions (§15.8).
  const shown = source?.outline.project.schema;
  const hasDimensions = !!shown && (shown.locale !== undefined || shown.dimensions.length > 0);
  // For Admins: how many are asking for access, on the Admin tab; looked at every minute.
  const [asking, setAsking] = useState(0);
  const countAsking = () => {
    if (me.role !== "admin") return;
    api.accessRequests().then((r) => setAsking(r.length), () => {});
  };
  useEffect(() => {
    countAsking();
    const t = setInterval(countAsking, 60_000);
    return () => clearInterval(t);
  }, [me.role]);

  /** Open a sheet at a cell (0-based; col null: the row). */
  const goTo = (sh: string, row: number, col: number | null) => {
    if (sh !== sheet) go(branch, { kind: "sheet", id: sh });
    setJump((j) => ({ sheet: sh, row, col, n: (j?.n ?? 0) + 1 }));
  };
  /** An experiment arm's row (§15.6), on its sheet. */
  const openArm = (sh: SheetId, row: RowId) => void source?.reads.rowPos(sh, row).then((pos) => pos !== null && goTo(sh, pos, null));
  const findRefs = (id: string, type?: string) => setSide(type ? { kind: "refs", id, type } : { kind: "refs", id });
  /** A search hit: an entity or a type on the entity page, a sheet, a cell on its sheet; or the other way (`other`). */
  const openHit = (h: Hit | CellHit, other: boolean) => {
    if (h.kind === "cell") {
      if (other && h.entity?.id) return go(branch, { kind: "entities", type: h.entity.type, id: h.entity.id });
      return goTo(h.sheet, h.rowPos, h.colPos);
    }
    if (h.kind === "sheet") return go(branch, { kind: "sheet", id: h.id });
    if (h.kind === "type") return go(branch, other ? { kind: "type", name: h.name } : { kind: "entities", type: h.name, id: null });
    // Read through the server, an entity is shown on its row (the entity page comes later).
    if (other || remote) return goTo(h.at.sheet, h.rowPos, null);
    go(branch, { kind: "entities", type: h.type, id: h.id });
  };
  const openPanel = (at: PanelCell) => setSide({ kind: "value", at });
  const openForm = (at: FormRow) => setSide({ kind: "form", at });
  const showHistory = (of: HistoryOf) => setSide({ kind: "history", of });
  const runWizard = (name: string, cursor?: WizardCursor) => setSide((x) => ({ kind: "wizard", name, ...(cursor ? { cursor } : {}), n: (x?.kind === "wizard" ? x.n : 0) + 1 }));
  /** Show a cell by its sheet's name and A1 address. */
  const goToCell = (sheetName: string, cell: string) => {
    if (!source) return;
    const s = [...source.outline.project.wb.sheets.values()].find((x) => x.name === sheetName);
    const m = /^([A-Z]+)(\d+)$/.exec(cell);
    if (s && m) goTo(s.id, Number(m[2]) - 1, colToNumber(m[1]!) - 1);
  };
  // Where you were in each tab, so a tab takes you back there; forgotten with the branch.
  const lastInTab = useRef<Partial<Record<Tab, Route>>>({});
  // Forgetting first: effects run in order, and on the first render both do.
  useEffect(() => {
    lastInTab.current = {};
  }, [branch]);
  useEffect(() => {
    lastInTab.current[tabOf(route)] = route;
  }, [route, branch]);
  const moveEntities = (ids: EntityName[]) => setSide((x) => ({ kind: "move", ids, n: (x?.kind === "move" ? x.n : 0) + 1 }));
  const newEntity = (type: string | null, pack: PackId | null) => setSide((x) => ({ kind: "new", type, pack, n: (x?.kind === "new" ? x.n : 0) + 1 }));
  /** While the panel or the form is open, it follows the selection to another cell or entity. */
  const selected = (at: PanelCell | null, panel: boolean, entity: boolean) =>
    setSide((x) => {
      if (!at) return x;
      if (x?.kind === "value" && panel && (x.at.sheet !== at.sheet || x.at.row !== at.row || x.at.col !== at.col)) return { kind: "value", at };
      if (x?.kind === "form" && (x.at.sheet !== at.sheet || x.at.row !== at.row) && entity) return { kind: "form", at: { sheet: at.sheet, row: at.row } };
      return x;
    });
  const goToDefinition = (id: string, type?: string) => {
    if (!source) return;
    source.reads.refs(id, type).then(
      (r) => {
        const defs = "validating" in r ? null : r.filter((x) => x.kind === "definition");
        if (defs?.length === 1) goTo(defs[0]!.sheet, defs[0]!.row, defs[0]!.col);
        else {
          findRefs(id, type); // none, a duplicate, or not known yet: the panel says which
          if (defs?.length === 0) setNotice(`No entity has the ID “${id}”.`);
        }
      },
      (e: unknown) => setNotice((e as Error).message),
    );
  };
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(t);
  }, [notice]);

  return (
    <div className="app">
      <header className="top">
        <a
          className="brand"
          href={routePath(branch, { kind: "home" })}
          onClick={(e) => {
            if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
            e.preventDefault();
            go(branch);
          }}
        >
          Sapwood
        </a>
        <label className="branch">
          <span className="muted">Branch</span>
          <select value={branch} onChange={(e) => go(e.target.value)}>
            {(branches.some((b) => b.name === branch) ? branches : [...branches, { name: branch } as BranchInfo]).map((b) => (
              <option key={b.name} value={b.name}>
                {b.name}
              </option>
            ))}
          </select>
        </label>
        <nav className="tabs-main" aria-label="Pages">
          {TABS.filter((t) => (t.tab !== "admin" || me.role === "admin") && (t.tab !== "variants" || hasDimensions || route.kind === "variants")).map((t) => {
            const to = tabTarget(t.tab, route, lastInTab.current);
            const on = tabOf(route) === t.tab;
            return (
              <a
                key={t.tab}
                href={routePath(branch, to)}
                className={on ? "on" : ""}
                aria-current={on ? "page" : undefined}
                title={on ? `${t.label}: back to its first page` : `${t.label}: back to where you were`}
                onClick={(e) => {
                  if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
                  e.preventDefault();
                  go(branch, to);
                }}
              >
                {t.label}
                {t.tab === "admin" && asking > 0 && (
                  <span className="badge warn" title={`${asking} asking for access`}>
                    {asking}
                  </span>
                )}
              </a>
            );
          })}
        </nav>
        {source && <SearchBox source={source} open={openHit} />}
        <span className="spacer" />
        <a
          className={route.kind === "account" ? "me on" : "me"}
          href={routePath(branch, { kind: "account" })}
          title="Your tokens: for the sapwood command, scripts and MCP"
          onClick={(e) => {
            if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
            e.preventDefault();
            go(branch, { kind: "account" });
          }}
        >
          {me.login} · {me.role}
        </a>
        <button className="button quiet" onClick={signOut}>
          Sign out
        </button>
      </header>
      <TaskBar
        api={api}
        branch={branch}
        me={me}
        current={current}
        session={session}
        remote={remote}
        mine={mine}
        headTick={headTick}
        setCurrent={(t) => {
          setCurrent(t);
          loadTasks();
        }}
        toggleIssues={() => setSide((x) => (x?.kind === "issues" ? null : { kind: "issues" }))}
        showChanges={(t) => go(branch, { kind: "changes", task: t })}
      />
      {remote && (
        <p className="large-note small muted" role="note">
          A large project ({totalLabel(remote)} rows): read through the server, the rows in view at a time. An edit shows once the server has it.
        </p>
      )}
      {notice && (
        <p className="toast" role="status">
          {notice}
        </p>
      )}
      <div className={side ? "work with-issues" : "work"}>
      {!source ? (
        <main className="body">
          <p className="muted">Loading…</p>
        </main>
      ) : sheet ? (
        <SheetView
          key={sheet}
          source={source}
          sheet={sheet}
          canEdit={editHere}
          apply={applyOrSay}
          undo={() => step("undo")}
          redo={() => step("redo")}
          back={() => go(branch)}
          jump={jump?.sheet === sheet ? jump : null}
          showIssues={() => setSide({ kind: "issues" })}
          findRefs={findRefs}
          goToDefinition={goToDefinition}
          openType={(t) => go(branch, { kind: "type", name: t })}
          openPanel={openPanel}
          selected={selected}
          openForm={openForm}
          newEntity={newEntity}
          moveEntities={moveEntities}
          history={showHistory}
          runWizard={runWizard}
          openArm={openArm}
          changeInArm={(sh, row, patch) =>
            void apply([patch]).then(async (why) => {
              if (why) return setNotice(why);
              const arm = (patch as { arm: string }).arm;
              const m = (await source.reads.armMarks(sh)).filter((x) => x.row === row).flatMap((x) => x.arms).find((a) => `${a.experiment}/${a.arm}` === arm);
              if (m) openArm(m.sheet, m.row);
            })
          }
          openExperiments={() => go(branch, { kind: "experiments" })}
        />
      ) : route.kind === "type" && source ? (
        <TypeView
          key={route.name}
          source={source}
          type={route.name}
          canEdit={editHere}
          apply={apply}
          undo={() => void session?.undo()}
          redo={() => void session?.redo()}
          back={() => go(branch)}
          goTo={(h) => goTo(h.sheet, h.row, h.col)}
          findRefs={findRefs}
          goToDefinition={goToDefinition}
          showIssues={() => setSide({ kind: "issues" })}
          openPanel={openPanel}
          selected={selected}
          openForm={openForm}
          newEntity={newEntity}
          moveEntities={moveEntities}
          history={showHistory}
        />
      ) : route.kind === "entities" && source ? (
        <EntitiesPage
          source={source}
          type={route.type}
          id={route.id}
          canEdit={editHere}
          apply={apply}
          openType={(t) => go(branch, { kind: "entities", type: t, id: null })}
          showId={(t, id) => (t === route.type ? show : (r: Route) => go(branch, r))({ kind: "entities", type: t, id })}
          openGrid={(t) => go(branch, { kind: "type", name: t })}
          goTo={goTo}
          moveEntities={moveEntities}
          history={(id) => showHistory({ kind: "entity", id })}
          runWizard={(name) => runWizard(name)}
        />
      ) : route.kind === "schema" ? (
        <SchemaPage
          source={source}
          canEdit={editHere && (me.role === "developer" || me.role === "admin")}
          apply={async (yaml, force) => {
            if (remote) return sendThere(remote, () => remote.applySchema(yaml, force), async (id) => (await api.applySchema(id, yaml, force)).task);
            try {
              return await (session ?? (await ensureSession())).applySchema(yaml, force);
            } catch (e) {
              return (e as Error).message;
            }
          }}
          back={() => go(branch)}
          openEntity={(type, id) => go(branch, { kind: "entities", type, id })}
          goTo={(sheetName, cell) => {
            const s = [...source.outline.project.wb.sheets.values()].find((x) => x.name === sheetName);
            const m = /^([A-Z]+)(\d+)$/.exec(cell);
            if (s && m) goTo(s.id, Number(m[2]) - 1, colToNumber(m[1]!) - 1);
          }}
        />
      ) : route.kind === "variants" ? (
        <VariantsPage source={source} canEdit={editHere && (me.role === "developer" || me.role === "admin")} apply={applyOnServer} back={() => go(branch)} openSchema={() => go(branch, { kind: "schema" })} />
      ) : route.kind === "experiments" ? (
        <ExperimentsPage source={source} canEdit={editHere} apply={apply} back={() => go(branch)} openSheet={(id) => go(branch, { kind: "sheet", id })} />
      ) : route.kind === "admin" ? (
        <AdminPage api={api} me={me} branch={branch} changed={countAsking} section={route.section} go={(section) => go(branch, { kind: "admin", section })} href={(section) => routePath(branch, { kind: "admin", section })} back={() => go(branch)} />
      ) : route.kind === "account" ? (
        <AccountPage api={api} me={me} back={() => go(branch)} origin={location.origin} />
      ) : route.kind === "history" ? (
        <HistoryPage api={api} branch={branch} tick={headTick} open={(id) => go(branch, { kind: "commit", id })} href={(id) => routePath(branch, { kind: "commit", id })} back={() => go(branch)} />
      ) : route.kind === "commit" ? (
        <CommitPage
          key={route.id}
          api={api}
          branch={branch}
          id={route.id}
          canEdit={canEdit}
          back={() => go(branch, { kind: "history" })}
          made={(t) => {
            setCurrent(t);
            loadTasks();
            go(branch, { kind: "changes", task: t.id });
          }}
        />
      ) : route.kind === "changes" ? (
        <ChangesPage
          key={route.task}
          api={api}
          task={route.task}
          live={session && session.task.id === route.task ? session : null}
          source={source}
          mine={(!!session && session.task.id === route.task) || (!!remote && "task" in remote.at && remote.at.task === route.task)}
          back={() => go(branch)}
          goTo={goTo}
        />
      ) : (
        <main className="body">
          <Home suggestMoves={(pack) => setSide({ kind: "suggest", pack })} source={source} atHead={remote ? "branch" in remote.at : source === head} commits={commits} others={others} canSheets={editHere} canPacks={editHere && (me.role === "developer" || me.role === "admin")} apply={apply} open={(id) => go(branch, { kind: "sheet", id })} href={(id) => routePath(branch, { kind: "sheet", id })} showIssues={() => setSide({ kind: "issues" })} openType={(t) => go(branch, { kind: "type", name: t })} typeHref={(t) => routePath(branch, { kind: "type", name: t })} go={(r) => go(branch, r)} routeHref={(r) => routePath(branch, r)} />
        </main>
      )}
      {side?.kind === "issues" && source && (
        <IssuePanel
          source={source}
          sheet={sheet}
          close={() => setSide(null)}
          jump={(x) => {
            if (x.sheet && x.row !== null) goTo(x.sheet.id, x.row, x.col);
          }}
        />
      )}
      {side?.kind === "value" && source && (
        <ValuePanel
          source={source}
          at={side.at}
          canEdit={editHere}
          apply={applyOrSay}
          goTo={goTo}
          close={() => setSide(null)}
        />
      )}
      {side?.kind === "form" && source && (
        <FormPanel
          source={source}
          at={side.at}
          canEdit={editHere}
          apply={apply}
          goTo={goTo}
          newEntity={newEntity}
          move={(id, type) => moveEntities([{ id, type }])}
          history={(id) => showHistory({ kind: "entity", id })}
          close={() => setSide(null)}
        />
      )}
      {side?.kind === "wizard" && source && (
        <WizardPanel
          key={side.n}
          source={source}
          name={side.name}
          cursor={side.cursor}
          canEdit={editHere}
          run={async (wizard, params, cursor) => {
            try {
              return await apply([{ op: "runWizard", wizard, params: params as never, ...(cursor ? { cursor } : {}) }]);
            } catch (e) {
              return (e as Error).message;
            }
          }}
          show={goToCell}
          close={() => setSide(null)}
        />
      )}
      {side?.kind === "history" && source && (
        <HistoryPanel
          key={JSON.stringify(side.of)}
          api={api}
          branch={branch}
          of={side.of}
          source={source}
          canEdit={editHere}
          apply={apply}
          openCommit={(id) => go(branch, { kind: "commit", id })}
          close={() => setSide(null)}
        />
      )}
      {side?.kind === "move" && source && (
        <MovePanel key={side.n} source={source} ids={side.ids} pack={side.pack} canEdit={editHere} apply={apply} close={() => setSide(null)} />
      )}
      {side?.kind === "suggest" && source && (
        <SuggestPanel
          key={side.pack ?? ""}
          source={source}
          pack={side.pack}
          canEdit={editHere}
          apply={apply}
          review={(ids, pack) => setSide((x) => ({ kind: "move", ids, pack, n: (x?.kind === "move" ? x.n : 0) + 1 }))}
          close={() => setSide(null)}
        />
      )}
      {side?.kind === "new" && source && (
        <NewEntityPanel
          key={side.n}
          source={source}
          type={side.type}
          pack={side.pack}
          canEdit={editHere}
          apply={apply}
          made={(at, row) => {
            setSide({ kind: "form", at });
            goTo(at.sheet, row, null);
          }}
          close={() => setSide(null)}
        />
      )}
      {side?.kind === "refs" && source && <RefsPanel key={`${side.type ?? ""}|${side.id}`} source={source} id={side.id} {...(side.type ? { type: side.type } : {})} close={() => setSide(null)} jump={(x) => goTo(x.sheet, x.row, x.col)} />}
      </div>
    </div>
  );
}
