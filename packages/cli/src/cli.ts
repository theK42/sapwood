// The sapwood command (DESIGN §9.4). The data, schema, validation and export commands go
// through a Backend: a local project file (sapwood.json, store.ts) or a Sapwood server
// (remote.ts). Login, branches, tasks and tokens are the server's.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ApiError, MAX_ISSUES_PAGE, Sapwood, SAPWOOD_VERSION, type CellAddress, type EntityName, type IssuesQuery, type JsonValue, type MoveReport, type Patch, type RetireReport, type VariantsJson, type ExperimentsJson, type ValidationJson } from "@thek42/sapwood-core";
import { loadDefinitionFile, rustDefinitionFileDoc, rustProjectDoc, RustSapwood, writeTextSync, type Served } from "@thek42/sapwood-core/node";
import { LocalBackend, type Backend, type Written } from "./backend.ts";
import { Client, configPath, enc, readConfig, RemoteBackend, ServerError, serverUrl, writeConfig, type Config, type Fetch, type ReadAt, type TaskJson } from "./remote.ts";
import { findProject, loadProjectFile, PROJECT_FILE, rustCore, saveProjectFile } from "./store.ts";
import { assignments, UsageError } from "./values.ts";

export interface Io {
  cwd: string;
  out(line: string): void;
  err(line: string): void;
  /** Environment variables: SAPWOOD_CONFIG, SAPWOOD_SERVER, SAPWOOD_TOKEN, SAPWOOD_BRANCH (default: the process's). */
  env?: Record<string, string | undefined>;
  /** For talking to the server (default: the global fetch). */
  fetch?: Fetch;
  /** For waiting between sign-in polls (default: a timer). */
  sleep?: (ms: number) => Promise<void>;
  /**
   * The KRBSG sample's folder (schema.yaml and project.yaml), for init --sample. Default: the
   * one in the source (packages/core/fixtures/krbsg); the npm package gives its own copy.
   */
  sample?: string;
}

const SOURCE_SAMPLE = () => fileURLToPath(new URL("../../core/fixtures/krbsg/", import.meta.url));

const HELP = `Usage: sapwood <command> [options]

Working with a server
  login --server <url> [--name <token name>]   Sign in with GitHub or single sign-on: enter the code it shows there
  login --server <url> --token <token>         Or log in with a token (from sapwood-server token)
  logout  |  whoami
  branch [list]  |  branch create <name> [--from <b>]  |  branch switch <name>  |  branch discard <name>
  branch status [<name>]          Commits to merge, commits to sync, and conflicts
  branch sync [<name>] [--resolve <n>=mine|theirs]…            Bring in the parent's changes
  branch merge [<name>] [-m <message>] [--resolve <n>=mine|theirs]…   Into the parent
  task [status [<id>]]            Your current task: changes, how far behind, conflicts
  task new [<name>]  |  task list [--all]  |  task switch <id>  |  task name <name>
  task rebase [--resolve <n>=mine|theirs]…
  task land [-m <message>] [--resolve <n>=mine|theirs]…
  task abandon [<id>]  |  task reopen <id>
  undo  |  redo                   In your current task
  log [<branch>] [-n <count>]     Commits, newest first
  revert <commit>                 A new task that undoes the commit, to check and land
  restore <commit>                A new task that takes the branch back to that commit's state
  token create --name <n> [--read-only] [--no-land] [--only-branch <b>]… [--role <r>] [--expires <date>]

A local project file
  init [--schema <file>] [--from <project.yaml or rows file>] [--force]
                                  Start a project in ${PROJECT_FILE} here
  init --sample [--force]         Start one from the KRBSG sample: a small space shooter's
                                  data, with traits, unions, rules and a wizard, to explore
Data (on a server: reads show your current task, writes go into it)
  get <id> [--locale <l>] [--variant <v>] [--type <t>] [--arm <experiment/arm>]
                                  An entity, or a singleton by type name, as JSON; with
                                  --locale, its text as that locale sees it; with --variant
                                  (ios,1.4 or ios,1.4,fr), as that variant's export has it;
                                  with --arm, as that experiment arm has it;
                                  --type says which when several types share the ID
  query <type|trait> [--where <field><op><value>]… [--pack <p>] [--inactive] [--ids] [--locale <l>] [--variant <v>]
                                  Entities as JSON lines; ops = != < <= > >= ~
  set <id> <field>=<value>… [--force]
                                  Set fields; blank clears, =… is a formula,
                                  $id=… renames, $active=false comments out,
                                  name@fr=… is a translation, and
                                  $confirmed=name@fr,damage@ios,… says stale ones still stand;
                                  damage@ios=…, "damage@ios clientVersion>=1.4=…" an override,
                                  =BLANK() one taking the value away;
                                  "$where=>=1.4" where it exists ($where= everywhere)
  create <type> <id> [<field>=<value>…] [--sheet <s>] [--pack <p>] [--after <id> [--after-type <t>]]
                                  In root unless --pack; on the only sheet there with
                                  the type, else on the sheet named after the type
  comment-out <id>  |  uncomment <id>  |  delete <id>
  set, create and delete take --arm <experiment/arm>: into that experiment arm, not the base
  move <id>… --to <pack> [--sheet <s>] [--type <t>] [--dry-run]
                                  To another pack, with formulas following; says
                                  what it would put out of reach first; --type says
                                  which when entities of several types share the IDs
  wizard list                     The schema's wizards and their parameters
  wizard run <name> [<param>=<value>…] [--sheet <s> --row <n>] [--dry-run]
                                  Make what the wizard makes, after showing it; values
                                  are JSON where they read as JSON ([…], {…}, 3), text
                                  otherwise; --sheet and --row place a cursor wizard
  suggest-moves [--pack <p>]      Entities used only from a pack below theirs, and
                                  where they could go (set $keepHere=true to stop one)
  apply <patch.jsonl>             Patches, one JSON object per line, all or nothing
Packs and sheets
  pack create <name> [--parent <p>]   A pack, under root unless --parent (a Developer's)
  pack rename <name> <new name>       (a Developer's)
  pack move <name> <parent>           Into another pack, with its sheets (a Developer's)
  pack order <name> (--after <p> | --first)   Among its parent's packs (a Developer's)
  pack delete <name>                  With its sheets and packs; undo brings them back (a Developer's)
  sheet create <name> [--pack <p>] [--scratch]
                                  An empty data sheet, or a scratch one, in root unless --pack
  sheet rename <name> <new name> [--pack <p>]
  sheet move <name> <pack> [--pack <p>]   Into another pack; --pack says which it's in now
  sheet order <name> (--after <s> | --first) [--pack <p>]   Among its pack's sheets
  sheet delete <name> [--pack <p>]    With everything on it; undo brings it back. Refused
                                      while formulas on other sheets read it
Translations (the schema's locale dimension)
  translations export <locale> [--format csv|xliff] [--todo] [--out <file>]
                                  Each localized field's source text and translation, for
                                  translators; --todo for only what's new or stale
  translations import <locale> <file> [--format csv|xliff]
                                  Their file back in, as one change: translations of source
                                  text that has changed since are listed, not written
Variants (the schema's dimensions: locale, platform, clientVersion…)
  variants [--json]               Each dimension's values, their states, and what depends on each
  variants add <dimension> <value>    A new value; a client version goes last
  variants deprecate <dimension> <value> [--retire-after <YYYY-MM-DD>]
                                  Still exported, for old clients; shown greyed
  variants undeprecate <dimension> <value>
  variants retire <dimension> <value> [--preview]
                                  Remove what holds only there, as one change: client versions
                                  oldest first. --preview says what it would do
Experiments (§15.6: arms that change, add or remove entities over the base)
  experiments [--json]            Each experiment, its state, its arms and what they change
  experiments new <name> <arm>…   A draft experiment with these arms (control is the base)
  experiments live <name>  |  experiments draft <name>
                                  Exported as deltas while live; checked for overlaps
  experiments arms <name> <arm>…  Its arms now: new ones added, missing ones removed
  experiments promote <experiment/arm>
                                  The arm's changes into the base, as one change; the
                                  experiment is gone after
  experiments discard <name>      The experiment and its arms, as one change
  experiments archive <name> <good-side> [--preview | --yes]
                                  Remediation for one that can't end: the good side (an
                                  arm, or control) into the base, the others kept running
                                  for good. Says what it keeps and blocks; --yes does it
Schema
  schema get                      The schema as YAML
  schema apply <file> [--force]   Apply an edited schema file
Validation and export
  validate [--json] [--errors | --warnings] [--sheet <name>] [--offset <n>] [--limit <n> | --all]
                                  Issues 500 at a time, from --offset. Exit status 1 when there are errors
  export --out <dir> [--allow-invalid] [--skip-plugins]   (on a server: the branch head, unless --task or --commit)

Options for every command
  --project <path>                A local project file, or a folder holding one
                                  (default: the nearest ${PROJECT_FILE} at or above here)
  --server <url>                  A server you've logged in to (default: the last one)
  --branch <name>                 The branch (default: the one you switched to, else main)
On a server, reads also take --head, --task <id> or --commit <id>, and writes --task <id>.

sapwood --version gives Sapwood's version.`;

type Options = NonNullable<Parameters<typeof parseArgs>[0]>["options"];
type Parsed = { values: Record<string, string | boolean | string[] | undefined>; positionals: string[] };

const READ = { head: { type: "boolean" }, task: { type: "string" }, commit: { type: "string" } } as const;

function parse(args: string[], options: Options = {}): Parsed {
  try {
    return parseArgs({ args, options: { project: { type: "string" }, server: { type: "string" }, branch: { type: "string" }, ...options }, allowPositionals: true, strict: true }) as Parsed;
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
}

function positionals(p: { positionals: string[] }, names: string[], rest = false): string[] {
  if (p.positionals.length < names.length) throw new UsageError(`Expected ${names.map((n) => `<${n}>`).join(" ")}`);
  if (!rest && p.positionals.length > names.length) throw new UsageError(`Unexpected ${p.positionals.slice(names.length).join(" ")}`);
  return p.positionals;
}

const where = (a: CellAddress) => `${a.sheet}!${a.cell}`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Run one command. Resolves to the exit status: 0 done, 1 failed or invalid, 2 typed wrong. */
export async function run(argv: string[], io: Io): Promise<number> {
  try {
    return await command(argv, io);
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(`sapwood: ${e.message}`);
      io.err("Run sapwood help for the commands.");
      return 2;
    }
    if (e instanceof ApiError) {
      io.err(`sapwood: ${e.message} [${e.code}]`);
      return 1;
    }
    if (e instanceof ServerError) {
      io.err(`sapwood: ${e.message} [${e.code}]`);
      if (e.status === 401) io.err("Log in again: sapwood login --server <url> --token <token>");
      const conflicts = e.detail.conflicts as ConflictJson[] | undefined;
      if (conflicts) for (const line of conflictLines(conflicts)) io.err(line);
      const validation = e.detail.validation as ValidationJson | undefined;
      if (validation) for (const line of issueLines(validation)) io.err(line);
      return 1;
    }
    io.err(`sapwood: ${(e as Error).message ?? String(e)}`);
    return 1;
  }
}

// ------------------------------------------------------------ where commands go

interface Remote {
  client: Client;
  server: string;
  branch: string;
  config: Config;
  configFile: string;
}

const envOf = (io: Io) => io.env ?? process.env;

function remote(p: Parsed, io: Io): Remote {
  const env = envOf(io);
  const configFile = configPath(env);
  const config = readConfig(configFile);
  const given = (p.values.server as string | undefined) ?? env.SAPWOOD_SERVER;
  const server = given !== undefined ? serverUrl(given) : config.default;
  if (server === undefined) throw new UsageError("Not logged in to a server: run sapwood login --server <url> --token <token>");
  const token = env.SAPWOOD_TOKEN ?? config.servers[server]?.token;
  if (token === undefined) throw new UsageError(`Not logged in to ${server}: run sapwood login --server ${server} --token <token>`);
  const branch = (p.values.branch as string | undefined) ?? env.SAPWOOD_BRANCH ?? config.servers[server]?.branch ?? "main";
  return { client: new Client(server, token, io.fetch ?? fetch), server, branch, config, configFile };
}

/** A local project file when one is given or found here, else the server you're logged in to. */
function backend(p: Parsed, io: Io, defaultAt: ReadAt = { current: true }): { b: Backend; r?: Remote } {
  const env = envOf(io);
  const local = (file: string) => {
    for (const k of ["head", "task", "commit"]) if (p.values[k] !== undefined) throw new UsageError(`--${k} needs a server; this is a local project file (${file})`);
    return { b: new LocalBackend(file, loadProjectFile(file)) };
  };
  if (p.values.project !== undefined) return local(findProject(io.cwd, p.values.project as string));
  if (p.values.server === undefined && env.SAPWOOD_SERVER === undefined) {
    let file: string | undefined;
    try {
      file = findProject(io.cwd);
    } catch (e) {
      if (!(e instanceof UsageError)) throw e;
    }
    if (file !== undefined) return local(file);
    if (readConfig(configPath(env)).default === undefined)
      throw new UsageError(`No ${PROJECT_FILE} here or in any folder above, and no server logged in to: run sapwood init, or sapwood login`);
  }
  const r = remote(p, io);
  const task = p.values.task === undefined ? undefined : taskId(p.values.task as string);
  const at: ReadAt = p.values.commit !== undefined ? { commit: p.values.commit as string } : task !== undefined ? { task } : p.values.head ? { head: true } : defaultAt;
  const b = new RemoteBackend(r.client, r.branch, at, task);
  b.onValidating = (v) => io.err(`Validating (${percent(v)})…`);
  if (io.sleep) b.sleep = io.sleep;
  return { b, r };
}

function taskId(text: string): number {
  const n = Number(text);
  if (!Number.isInteger(n) || n <= 0) throw new UsageError(`Not a task number: ${text}`);
  return n;
}

async function command(argv: string[], io: Io): Promise<number> {
  const [cmd, ...args] = argv;
  /** Report a write, and what it left for the user to check. */
  const wrote = (w: Written, what: string): number => {
    io.out(w.task === undefined ? what : what.replace(/\.$/, ` (task ${w.task}).`));
    if (w.formulas.length) io.out(`Formulas that mention the old name, left as they are: ${w.formulas.map(where).join(", ")}`);
    return 0;
  };

  switch (cmd) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      io.out(HELP);
      return 0;

    case "--version":
    case "-v":
      io.out(SAPWOOD_VERSION);
      return 0;

    case "init": {
      const p = parse(args, { schema: { type: "string" }, from: { type: "string" }, sample: { type: "boolean" }, force: { type: "boolean" } });
      positionals(p, []);
      if (p.values.sample && (p.values.schema !== undefined || p.values.from !== undefined)) throw new UsageError("Pass --sample, or --schema and --from, not both");
      const dir = resolve(io.cwd, (p.values.project as string | undefined) ?? ".");
      const file = dir.endsWith(".json") ? dir : join(dir, PROJECT_FILE);
      if (existsSync(file) && !p.values.force) throw new UsageError(`${file} exists: pass --force to replace it`);
      const read = (f: unknown) => readFileSync(resolve(io.cwd, f as string), "utf8");
      const sample = io.sample ?? SOURCE_SAMPLE();
      const schemaText = p.values.sample ? read(join(sample, "schema.yaml")) : p.values.schema === undefined ? "" : read(p.values.schema);
      const from = p.values.sample ? join(sample, "project.yaml") : p.values.from === undefined ? null : resolve(io.cwd, p.values.from as string);
      const s: Served = rustCore
        ? new RustSapwood(rustCore, from === null ? rustProjectDoc(rustCore, schemaText, { sheets: [] }, { checked: true }) : rustDefinitionFileDoc(rustCore, schemaText, from))
        : from === null
        ? Sapwood.loadChecked(schemaText, { sheets: [] })
        : loadDefinitionFile(schemaText, from);
      mkdirSync(dirname(file), { recursive: true });
      saveProjectFile(file, s);
      const v = s.validate({ limit: 0 });
      // Entities: rows of a type in column A of a data sheet, singletons aside.
      const entities = Object.entries(s.outline().types).reduce((n, [t, k]) => (s.resolved.types.get(t)?.def.singleton ? n : n + k), 0);
      io.out(`Started a project in ${file}: ${entities} entities, ${v.errors} errors, ${v.warnings} warnings.`);
      return 0;
    }

    case "get": {
      const p = parse(args, { ...READ, locale: { type: "string" }, variant: { type: "string" }, type: { type: "string" }, arm: { type: "string" } });
      const [id] = positionals(p, ["id"]);
      io.out(JSON.stringify(await backend(p, io).b.get(id!, { locale: p.values.locale as string | undefined, variant: p.values.variant as string | undefined, type: p.values.type as string | undefined, arm: p.values.arm as string | undefined }), null, 2));
      return 0;
    }

    case "translations": {
      const [sub, ...rest] = args;
      const format = (p: Parsed): "csv" | "xliff" | undefined => {
        const f = p.values.format as string | undefined;
        if (f !== undefined && f !== "csv" && f !== "xliff") throw new UsageError("--format is csv or xliff");
        return f;
      };
      if (sub === "export") {
        const p = parse(rest, { ...READ, format: { type: "string" }, todo: { type: "boolean" }, out: { type: "string" } });
        const [locale] = positionals(p, ["locale"]);
        const text = await backend(p, io).b.translations(locale!, format(p) ?? "csv", p.values.todo === true);
        if (p.values.out === undefined) io.out(text.trimEnd()); // the last line ends the file
        else {
          const file = resolve(io.cwd, p.values.out as string);
          writeTextSync(file, [text]);
          io.out(`Wrote ${locale}'s text for translators to ${file}.`);
        }
        return 0;
      }
      if (sub === "import") {
        const p = parse(rest, { task: { type: "string" }, format: { type: "string" } });
        const [locale, file] = positionals(p, ["locale", "file"]);
        const text = readFileSync(resolve(io.cwd, file!), "utf8");
        const w = await backend(p, io).b.importTranslations(locale!, text, format(p));
        const r = w.report;
        const parts = [`${r.applied} written`, `${r.unchanged} as they were`];
        if (r.empty) parts.push(`${r.empty} not translated`);
        wrote(w, `Imported ${locale}: ${parts.join(", ")}.`);
        if (r.sourceChangedCount) {
          io.out(`${r.sourceChangedCount} translated from source text that has changed since, not written (export again for them):`);
          for (const x of r.sourceChanged) io.out(`  ${x.id}.${x.field} (${x.where})`);
          if (r.sourceChangedCount > r.sourceChanged.length) io.out(`  … and ${r.sourceChangedCount - r.sourceChanged.length} more`);
        }
        if (r.skippedCount) {
          io.out(`${r.skippedCount} skipped:`);
          for (const x of r.skipped) io.out(`  ${x.where}: ${x.why}`);
          if (r.skippedCount > r.skipped.length) io.out(`  … and ${r.skippedCount - r.skipped.length} more`);
        }
        return 0;
      }
      throw new UsageError("Expected translations export or translations import");
    }

    case "variants": {
      const [sub, ...rest] = args;
      if (sub === undefined || sub.startsWith("-")) {
        const p = parse(args, { ...READ, json: { type: "boolean" } });
        positionals(p, []);
        const v = await backend(p, io).b.variants();
        if (p.values.json) io.out(JSON.stringify(v, null, 2));
        else for (const line of variantLines(v)) io.out(line);
        return 0;
      }
      if (sub === "add") {
        const p = parse(rest, { task: { type: "string" } });
        const [dimension, value] = positionals(p, ["dimension", "value"]);
        return wrote(await backend(p, io).b.patch([{ op: "addVariantValue", dimension: dimension!, value: value! }]), `Added ${value} to ${dimension}.`);
      }
      if (sub === "deprecate" || sub === "undeprecate") {
        const p = parse(rest, sub === "deprecate" ? { task: { type: "string" }, "retire-after": { type: "string" } } : { task: { type: "string" } });
        const [dimension, value] = positionals(p, ["dimension", "value"]);
        const at = p.values["retire-after"] as string | undefined;
        const patch: Patch = { op: "setVariantState", dimension: dimension!, value: value!, state: sub === "deprecate" ? "deprecated" : "active", ...(at === undefined ? {} : { retireAfter: at }) };
        return wrote(await backend(p, io).b.patch([patch]), sub === "deprecate" ? `Deprecated ${dimension} ${value}${at === undefined ? "" : `, to retire after ${at}`}.` : `${dimension} ${value} is active again.`);
      }
      if (sub === "retire") {
        const p = parse(rest, { task: { type: "string" }, preview: { type: "boolean" } });
        const [dimension, value] = positionals(p, ["dimension", "value"]);
        const b = backend(p, io).b;
        const r = await b.previewRetire(dimension!, value!);
        const dry = p.values.preview === true;
        for (const line of retireLines(r, dry)) io.out(line);
        if (dry) return 0;
        return wrote(await b.patch([{ op: "retireVariantValue", dimension: dimension!, value: value! }]), `Retired ${dimension} ${value}.`);
      }
      throw new UsageError("Expected variants, or variants add, deprecate, undeprecate or retire");
    }

    case "experiments": {
      const [sub, ...rest] = args;
      if (sub === undefined || sub.startsWith("-")) {
        const p = parse(args, { ...READ, json: { type: "boolean" } });
        positionals(p, []);
        const x = await backend(p, io).b.experiments();
        if (p.values.json) io.out(JSON.stringify(x, null, 2));
        else for (const line of experimentLines(x)) io.out(line);
        return 0;
      }
      if (sub === "archive") {
        // Remediation (§15.6): the good side into the base, the others kept running for good.
        const p = parse(rest, { task: { type: "string" }, preview: { type: "boolean" }, yes: { type: "boolean" } });
        const [name, winner] = positionals(p, ["name", "good-side"]);
        const { b } = backend(p, io);
        const r = await b.previewArchive(name!, winner!);
        io.out(`Archiving ${r.experiment}: ${r.winner === "control" ? "the base stays as it is" : `${r.winner} goes into the base`}, and ${r.sides.map((x) => x.name).join(", ")} keep${r.sides.length === 1 ? "s" : ""} running for good, as their players have them now.`);
        for (const x of r.sides) io.out(`  ${x.name}: ${x.changed} changed, ${x.added} added, ${x.removed} removed`);
        if (r.moved.length) io.out(`  Moved to packs: ${r.moved.map((m) => `${m.id} to ${m.pack}`).join(", ")}`);
        io.out(`While it stands, no other experiment can change ${r.blocks.length} field${r.blocks.length === 1 ? "" : "s"}${r.blocks.length ? `: ${r.blocks.slice(0, 20).join(", ")}${r.blocks.length > 20 ? `, and ${r.blocks.length - 20} more` : ""}` : ""}.`);
        io.out("This is for an experiment that can't end; promote or discard is the usual ending.");
        if (p.values.preview) return 0;
        if (!p.values.yes) throw new UsageError("Add --yes to archive it, or --preview to only see this");
        return wrote(await b.patch([{ op: "archiveExperiment", experiment: name!, winner: winner! }]), `Archived ${r.experiment}.`);
      }
      const p = parse(rest, { task: { type: "string" } });
      if (sub === "new" || sub === "arms") {
        const [name, ...arms] = positionals(p, ["name", "arm"], true);
        const patch: Patch = sub === "new" ? { op: "createExperiment", name: name!, arms } : { op: "setExperiment", experiment: name!, arms };
        return wrote(await backend(p, io).b.patch([patch]), sub === "new" ? `Made experiment ${name}, a draft, with arms ${arms.join(", ")}.` : `${name}'s arms are now ${arms.join(", ")}.`);
      }
      if (sub === "live" || sub === "draft") {
        const [name] = positionals(p, ["name"]);
        return wrote(await backend(p, io).b.patch([{ op: "setExperiment", experiment: name!, state: sub }]), sub === "live" ? `${name} is live: its arms are exported.` : `${name} is a draft again.`);
      }
      if (sub === "promote") {
        const [spec] = positionals(p, ["experiment/arm"]);
        const cut = spec!.indexOf("/");
        if (cut < 0) throw new UsageError("Expected experiment/arm, as in priceTest/cheap");
        return wrote(await backend(p, io).b.patch([{ op: "promoteArm", experiment: spec!.slice(0, cut), arm: spec!.slice(cut + 1) }]), `Promoted ${spec} into the base.`);
      }
      if (sub === "discard") {
        const [name] = positionals(p, ["name"]);
        return wrote(await backend(p, io).b.patch([{ op: "discardExperiment", experiment: name! }]), `Discarded ${name}.`);
      }
      throw new UsageError("Expected experiments, or experiments new, live, draft, arms, promote, discard or archive");
    }

    case "query": {
      const p = parse(args, { ...READ, where: { type: "string", multiple: true }, pack: { type: "string" }, inactive: { type: "boolean" }, ids: { type: "boolean" }, locale: { type: "string" }, variant: { type: "string" } });
      const [type] = positionals(p, ["type"]);
      const q: Parameters<Backend["query"]>[1] = { where: (p.values.where as string[] | undefined) ?? [] };
      if (p.values.pack !== undefined) q.pack = p.values.pack as string;
      if (p.values.locale !== undefined) q.locale = p.values.locale as string;
      if (p.values.variant !== undefined) q.variant = p.values.variant as string;
      if (p.values.inactive) q.inactive = true;
      for (const e of await backend(p, io).b.query(type!, q)) io.out(p.values.ids ? e.$id : JSON.stringify(e));
      return 0;
    }

    case "set": {
      const p = parse(args, { task: { type: "string" }, force: { type: "boolean" }, arm: { type: "string" } });
      const [id, ...rest] = positionals(p, ["id", "field=value"], true);
      const { b } = backend(p, io);
      const arm = p.values.arm as string | undefined;
      const current = await b.get(id!, { arm });
      const fields = assignments(await b.schema(), current.$type, rest, current);
      const force = p.values.force === true;
      const patch: Patch = "$id" in current && current.$id !== undefined ? { op: "set", id: id!, fields, force, ...(arm === undefined ? {} : { arm }) } : { op: "setSingleton", type: id!, fields, force };
      const renamed = typeof fields.$id === "string" && fields.$id !== id ? ` (now ${fields.$id})` : "";
      return wrote(await b.patch([patch]), `Set ${Object.keys(fields).join(", ")} on ${id}${renamed}.`);
    }

    case "create": {
      const p = parse(args, { task: { type: "string" }, sheet: { type: "string" }, pack: { type: "string" }, after: { type: "string" }, "after-type": { type: "string" }, arm: { type: "string" } });
      const [type, id, ...rest] = positionals(p, ["type", "id"], true);
      const { b } = backend(p, io);
      const patch: Patch = { op: "create", type: type!, fields: { ...assignments(await b.schema(), type!, rest), $id: id! } };
      for (const k of ["sheet", "pack", "arm"] as const) if (p.values[k] !== undefined) patch[k] = p.values[k] as string;
      if (patch.arm !== undefined) return wrote(await b.patch([patch]), `Created ${type} ${id} in ${patch.arm}.`);
      const after = p.values.after as string | undefined, afterType = p.values["after-type"] as string | undefined;
      if (afterType !== undefined && after === undefined) throw new UsageError("--after-type goes with --after: the entity to go after, and its type");
      if (after !== undefined) patch.after = afterType === undefined ? after : { id: after, type: afterType };
      const w = await b.patch([patch]);
      const e = await b.get(id!).catch(() => null);
      return wrote(w, `Created ${type} ${id}${e && "$sheet" in e ? ` on ${e.$sheet}` : ""}.`);
    }

    case "move": {
      const p = parse(args, { task: { type: "string" }, to: { type: "string" }, sheet: { type: "string" }, type: { type: "string" }, "dry-run": { type: "boolean" } });
      const type = p.values.type as string | undefined;
      // With --type, each is that type's entity: types may share an ID.
      const ids: EntityName[] = type === undefined ? p.positionals : p.positionals.map((id) => ({ id, type }));
      if (!ids.length) throw new UsageError("Say which entities to move: sapwood move <id>… --to <pack>");
      const to = p.values.to as string | undefined;
      if (to === undefined) throw new UsageError("Say which pack to move them to: --to <pack>");
      const sheet = p.values.sheet as string | undefined;
      const b = backend(p, io).b;
      const r = await b.previewMove(ids, to, sheet);
      const dry = p.values["dry-run"] === true;
      for (const line of moveLines(r, dry)) io.out(line);
      if (dry || !r.moved.length) return 0;
      const patch: Patch = { op: "moveEntities", ids, pack: to, ...(sheet === undefined ? {} : { sheet }) };
      return wrote(await b.patch([patch]), `Moved ${plural(r.moved.length, "entity", "entities")}.`);
    }

    case "wizard": {
      const [sub, ...rest] = args;
      if (sub === "list") {
        const p = parse(rest, READ);
        positionals(p, []);
        const ws = (await backend(p, io).b.schema()).schema.wizards;
        if (!ws.length) io.out("No wizards: Developers write them in the schema (wizards:).");
        for (const w of ws) {
          io.out(`${w.name}${w.title ? ` — ${w.title}` : ""}`);
          for (const [n, d] of Object.entries(w.params)) io.out(`  ${n}: ${d.type}${d.required ? " (required)" : ""}${d.default !== undefined ? ` = ${JSON.stringify(d.default)}` : ""}`);
        }
        return 0;
      }
      if (sub !== "run") throw new UsageError("Try sapwood wizard list, or wizard run <name> <param>=<value>…");
      const p = parse(rest, { task: { type: "string" }, sheet: { type: "string" }, pack: { type: "string" }, row: { type: "string" }, "dry-run": { type: "boolean" } });
      const [name, ...pairs] = p.positionals;
      if (!name) throw new UsageError("Say which wizard: sapwood wizard run <name> <param>=<value>…");
      const params: Record<string, unknown> = {};
      for (const pair of pairs) {
        const eq = pair.indexOf("=");
        if (eq < 1) throw new UsageError(`Write parameters as name=value (got ${pair})`);
        const text = pair.slice(eq + 1);
        let v: unknown = text;
        if (/^\s*[[{\-\d"]|^(true|false|null)$/.test(text))
          try {
            v = JSON.parse(text);
          } catch {
            v = text;
          }
        params[pair.slice(0, eq)] = v;
      }
      const cursor = p.values.sheet !== undefined ? { sheet: p.values.sheet as string, row: Number(p.values.row ?? 1), ...(p.values.pack !== undefined ? { pack: p.values.pack as string } : {}) } : undefined;
      const b = backend(p, io).b;
      const r = await b.previewWizard(name, params, cursor);
      const dry = p.values["dry-run"] === true;
      for (const s of r.packs) io.out(`${dry ? "Would make" : "Making"} pack ${s}`);
      for (const s of r.sheets) io.out(`${dry ? "Would make" : "Making"} sheet ${s}`);
      for (const m of r.made) io.out(`${dry ? "Would make" : "Making"} ${m.type} ${m.id} at ${m.sheet}!${m.cell}`);
      if (r.issues.length) io.out(`  ${plural(r.issues.length, "new issue")}: ${r.issues.slice(0, 5).map((i) => i.message).join("; ")}${r.issues.length > 5 ? "; …" : ""}`);
      if (dry) return 0;
      const patch: Patch = { op: "runWizard", wizard: name, params: params as Record<string, JsonValue>, ...(cursor ? { cursor } : {}) };
      return wrote(await b.patch([patch]), `Made ${plural(r.made.length, "entity", "entities")}.`);
    }

    case "suggest-moves": {
      const p = parse(args, { task: { type: "string" }, pack: { type: "string" } });
      positionals(p, []);
      const list = await backend(p, io).b.suggestMoves(p.values.pack as string | undefined);
      if (!list.length) io.out("No suggestions: nothing is used only from below where it is.");
      for (const s of list) io.out(`${s.id} (${s.type}): ${s.from} → ${s.to}, used by ${s.usedBy.join(", ")}${s.uses > s.usedBy.length ? ` and ${s.uses - s.usedBy.length} more` : ""}`);
      if (list.length) io.out(`Move one with: sapwood move <id> --to <pack>`);
      return 0;
    }

    case "comment-out":
    case "uncomment":
    case "delete": {
      const p = parse(args, cmd === "delete" ? { task: { type: "string" }, arm: { type: "string" } } : { task: { type: "string" } });
      const [id] = positionals(p, ["id"]);
      const arm = p.values.arm as string | undefined;
      if (arm !== undefined) return wrote(await backend(p, io).b.patch([{ op: "delete", id: id!, arm }]), `Removed ${id} in ${arm}.`);
      const op = cmd === "delete" ? "delete" : cmd === "uncomment" ? "uncomment" : "commentOut";
      const w = await backend(p, io).b.patch([{ op, id: id! }]);
      return wrote(w, `${cmd === "delete" ? "Deleted" : cmd === "uncomment" ? "Uncommented" : "Commented out"} ${id}.`);
    }

    case "apply": {
      const p = parse(args, { task: { type: "string" } });
      const [path] = positionals(p, ["patch.jsonl"]);
      const patches: Patch[] = [];
      for (const [i, line] of readFileSync(resolve(io.cwd, path!), "utf8").split(/\r?\n/).entries()) {
        if (line.trim() === "") continue;
        try {
          patches.push(JSON.parse(line) as Patch);
        } catch (e) {
          throw new UsageError(`${path} line ${i + 1}: ${(e as Error).message}`);
        }
      }
      const w = await backend(p, io).b.patch(patches);
      return wrote(w, `Applied ${plural(patches.length, "patch", "patches")}.`);
    }

    case "pack":
    case "sheet": {
      const [sub, ...rest] = args;
      if (sub === "rename" || sub === "move") {
        const p = parse(rest, cmd === "pack" ? { task: { type: "string" } } : { task: { type: "string" }, pack: { type: "string" } });
        const [name, to] = positionals(p, sub === "rename" ? ["name", "new name"] : ["name", cmd === "pack" ? "parent" : "pack"]);
        const pack = p.values.pack as string | undefined;
        const patch: Patch =
          cmd === "pack" ? (sub === "rename" ? { op: "renamePack", name: name!, to: to! } : { op: "movePack", name: name!, parent: to! })
          : { op: sub === "rename" ? "renameSheet" : "moveSheet", name: name!, to: to!, ...(pack === undefined ? {} : { pack }) };
        const what = cmd === "pack" ? `pack ${name}` : `sheet ${name}`;
        return wrote(await backend(p, io).b.patch([patch]), sub === "rename" ? `Renamed ${what} to ${to}.` : `Moved ${what} into ${to}.`);
      }
      if (sub === "delete") {
        const p = parse(rest, cmd === "pack" ? { task: { type: "string" } } : { task: { type: "string" }, pack: { type: "string" } });
        const [name] = positionals(p, ["name"]);
        const pack = p.values.pack as string | undefined;
        const patch: Patch = cmd === "pack" ? { op: "deletePack", name: name! } : { op: "deleteSheet", name: name!, ...(pack === undefined ? {} : { pack }) };
        return wrote(await backend(p, io).b.patch([patch]), `Deleted ${cmd} ${name}${cmd === "pack" ? ", with its sheets and packs" : ""} (sapwood undo brings it back).`);
      }
      if (sub === "order") {
        const p = parse(rest, { task: { type: "string" }, after: { type: "string" }, first: { type: "boolean" }, ...(cmd === "sheet" ? { pack: { type: "string" } } : {}) });
        const [name] = positionals(p, ["name"]);
        const after = p.values.after as string | undefined;
        if ((after === undefined) === (p.values.first !== true)) throw new UsageError(`Say where: sapwood ${cmd} order <name> --after <${cmd}> or --first`);
        const pack = p.values.pack as string | undefined;
        const patch: Patch = cmd === "pack" ? { op: "orderPack", name: name!, after: after ?? null } : { op: "orderSheet", name: name!, after: after ?? null, ...(pack === undefined ? {} : { pack }) };
        return wrote(await backend(p, io).b.patch([patch]), after === undefined ? `Put ${cmd} ${name} first.` : `Put ${cmd} ${name} after ${after}.`);
      }
      if (sub !== "create") throw new UsageError(`Try sapwood ${cmd} create, rename, move, order or delete`);
      const p = parse(rest, cmd === "pack" ? { task: { type: "string" }, parent: { type: "string" } } : { task: { type: "string" }, pack: { type: "string" }, scratch: { type: "boolean" } });
      const [name] = positionals(p, ["name"]);
      const b = backend(p, io).b;
      if (cmd === "pack") {
        const patch: Patch = { op: "createPack", name: name! };
        if (p.values.parent !== undefined) patch.parent = p.values.parent as string;
        return wrote(await b.patch([patch]), `Made pack ${name}${patch.parent ? ` in ${patch.parent}` : ""}.`);
      }
      const patch: Patch = { op: "createSheet", name: name! };
      if (p.values.pack !== undefined) patch.pack = p.values.pack as string;
      if (p.values.scratch === true) patch.kind = "scratch";
      return wrote(await b.patch([patch]), `Made ${p.values.scratch ? "scratch sheet" : "sheet"} ${name}${patch.pack ? ` in pack ${patch.pack}` : ""}.`);
    }

    case "schema": {
      const [sub, ...rest] = args;
      if (sub === "get") {
        const p = parse(rest, READ);
        positionals(p, []);
        io.out((await backend(p, io).b.schemaYaml()).trimEnd());
        return 0;
      }
      if (sub === "apply") {
        const p = parse(rest, { task: { type: "string" }, force: { type: "boolean" } });
        const [path] = positionals(p, ["file"]);
        const text = readFileSync(resolve(io.cwd, path!), "utf8");
        const c = await backend(p, io).b.applySchema(text, p.values.force === true);
        if (!c.changed) io.out("The schema is unchanged.");
        else wrote(c, "Schema updated.");
        if (c.scratch.length) io.out(`Cells of removed fields, scratch now: ${c.scratch.map(where).join(", ")}`);
        if (c.rules.length) io.out(`Rules that mention an old name, left as they are: ${c.rules.join(", ")}`);
        for (const n of c.notes) io.out(`Note: ${n}.`);
        return 0;
      }
      throw new UsageError(sub === undefined ? "Expected schema get or schema apply <file>" : `Unknown command schema ${sub}`);
    }

    case "validate": {
      const p = parse(args, {
        ...READ, json: { type: "boolean" }, errors: { type: "boolean" }, warnings: { type: "boolean" }, sheet: { type: "string" },
        offset: { type: "string" }, limit: { type: "string" }, all: { type: "boolean" },
      });
      positionals(p, []);
      if (p.values.errors && p.values.warnings) throw new UsageError("Pass --errors or --warnings, not both");
      if (p.values.all && p.values.limit !== undefined) throw new UsageError("Pass --limit or --all, not both");
      const count = (name: "offset" | "limit"): number | undefined => {
        const v = p.values[name] as string | undefined;
        if (v === undefined) return undefined;
        if (!/^\d+$/.test(v)) throw new UsageError(`--${name} takes a whole number: got ${v}`);
        return Number(v);
      };
      const q: IssuesQuery = {};
      if (p.values.errors) q.level = "error";
      if (p.values.warnings) q.level = "warning";
      if (p.values.sheet !== undefined) q.sheet = p.values.sheet as string;
      const offset = count("offset");
      if (offset !== undefined) q.offset = offset;
      const limit = count("limit");
      if (limit !== undefined) q.limit = limit;
      const b = backend(p, io).b;
      let v = await b.validate(p.values.all ? { ...q, limit: MAX_ISSUES_PAGE } : q);
      // --all: page after page, as one list.
      while (p.values.all && v.next !== undefined) {
        const more = await b.validate({ ...q, offset: v.next, limit: MAX_ISSUES_PAGE });
        v = { ...more, offset: v.offset, issues: [...v.issues, ...more.issues] };
      }
      if (p.values.json) io.out(JSON.stringify(v, null, 2));
      else for (const line of issueLines(v, true)) io.out(line);
      return v.errors ? 1 : 0;
    }

    case "export": {
      const p = parse(args, { ...READ, out: { type: "string" }, "allow-invalid": { type: "boolean" }, "skip-plugins": { type: "boolean" } });
      positionals(p, []);
      if (p.values.out === undefined) throw new UsageError("Expected --out <dir>");
      const files = await backend(p, io, { head: true }).b.export(p.values["allow-invalid"] === true, p.values["skip-plugins"] === true);
      const out = resolve(io.cwd, p.values.out as string);
      for (const f of files) {
        const path = join(out, f.path);
        mkdirSync(dirname(path), { recursive: true });
        writeTextSync(path, f.parts);
      }
      io.out(`Exported ${plural(files.length, "file")} to ${out}.`);
      return 0;
    }

    case "login":
      return login(args, io);
    case "logout": {
      const p = parse(args);
      positionals(p, []);
      const file = configPath(envOf(io));
      const config = readConfig(file);
      const server = p.values.server !== undefined ? serverUrl(p.values.server as string) : config.default;
      if (server === undefined || !config.servers[server]) throw new UsageError("Not logged in to a server");
      delete config.servers[server];
      if (config.default === server) delete config.default;
      writeConfig(file, config);
      io.out(`Logged out of ${server}.`);
      return 0;
    }
    case "whoami": {
      const p = parse(args);
      positionals(p, []);
      const r = remote(p, io);
      const me = await r.client.json<{ login: string; role: string; scopes: Record<string, unknown> }>("GET", "/api/me");
      const limits = Object.entries(me.scopes).map(([k, v]) => (v === true ? k : `${k} ${Array.isArray(v) ? v.join(",") : String(v)}`));
      io.out(`${me.login} (${me.role}) on ${r.server}, branch ${r.branch}${limits.length ? `; this token: ${limits.join(", ")}` : ""}.`);
      return 0;
    }
    case "branch":
      return branch(args, io);
    case "task":
      return task(args, io);
    case "log": {
      const p = parse(args, { count: { type: "string", short: "n" } });
      positionals(p, [], true);
      const r = remote(p, io);
      const name = p.positionals[0] ?? r.branch;
      const n = p.values.count === undefined ? 20 : Number(p.values.count);
      if (!Number.isInteger(n) || n < 1) throw new UsageError("-n takes a whole number of commits");
      for (const c of await r.client.json<CommitJson[]>("GET", `/api/branches/${enc(name)}/commits?limit=${n}`))
        io.out(`${c.id.slice(0, 8)}  ${c.at.slice(0, 16).replace("T", " ")}  ${c.author}  ${c.message}${c.parents.length > 1 ? "  (two parents)" : ""}`);
      return 0;
    }
    case "revert":
    case "restore": {
      const p = parse(args);
      const [commit] = positionals(p, ["commit"]);
      const r = remote(p, io);
      const s =
        cmd === "revert"
          ? await r.client.json<StatusJson>("POST", `/api/commits/${enc(commit!)}/revert`, { branch: r.branch })
          : await r.client.json<StatusJson>("POST", `/api/branches/${enc(r.branch)}/restore`, { commit });
      const t = s.task;
      io.out(`Task ${t.id}: ${t.name}. It's now your current task on ${t.branch}.`);
      if (s.conflicts.length) {
        io.out(`Later changes conflict with it; settle them with --resolve <n>=mine|theirs on task land (mine is the ${cmd}):`);
        for (const line of conflictLines(s.conflicts)) io.out(line);
      } else if ("errors" in s.validation && s.validation.errors) io.out(`It would leave ${plural(s.validation.errors, "validation error")}; fix them in the task, then land it.`);
      else io.out("Check it with sapwood task status, then land it with sapwood task land.");
      return 0;
    }
    case "undo":
    case "redo": {
      const p = parse(args, { task: { type: "string" } });
      positionals(p, []);
      const r = remote(p, io);
      const t = p.values.task !== undefined ? taskId(p.values.task as string) : (await currentTask(r)).id;
      const res = await r.client.json<{ done: boolean; task: TaskJson }>("POST", `/api/tasks/${t}/${cmd}`);
      io.out(res.done ? `${cmd === "undo" ? "Undid" : "Redid"} a change in task ${t}: ${plural(res.task.changes, "change")} now.` : `Nothing to ${cmd} in task ${t}.`);
      return 0;
    }
    case "token": {
      const [sub, ...rest] = args;
      if (sub !== "create") throw new UsageError("Expected token create --name <name>");
      const p = parse(rest, { name: { type: "string" }, role: { type: "string" }, "read-only": { type: "boolean" }, "no-land": { type: "boolean" }, "only-branch": { type: "string", multiple: true }, expires: { type: "string" } });
      positionals(p, []);
      if (p.values.name === undefined) throw new UsageError("Expected --name <name>");
      const scopes: Record<string, unknown> = {};
      if (p.values.role !== undefined) scopes.role = p.values.role;
      if (p.values["read-only"]) scopes.readOnly = true;
      if (p.values["no-land"]) scopes.noLand = true;
      if (p.values["only-branch"]) scopes.branches = p.values["only-branch"];
      const r = remote(p, io);
      const made = await r.client.json<{ token: string }>("POST", "/api/tokens", { name: p.values.name, scopes, expires: p.values.expires });
      io.out(made.token);
      return 0;
    }

    default:
      throw new UsageError(`Unknown command ${cmd}`);
  }
}

// ------------------------------------------------------------ server commands

interface DeviceJson {
  device: string;
  userCode: string;
  verificationUri: string;
  interval: number;
  expiresIn: number;
  /** Who the code is entered at: GitHub, or the server's single sign-on (from servers since 2026-12). */
  provider?: string;
}

/** Sign in with GitHub's or single sign-on's device flow: a code to enter at GitHub, then a token from the server. */
async function deviceLogin(server: string, name: string, io: Io): Promise<string> {
  const anon = new Client(server, "", io.fetch ?? fetch);
  const sleep = io.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const d = await anon.json<DeviceJson>("POST", "/auth/device");
  io.out(`To sign in, open ${d.verificationUri} and enter the code ${d.userCode}`);
  io.out(`Waiting for ${d.provider ?? "GitHub"}…`);
  let interval = d.interval;
  const until = Date.now() + d.expiresIn * 1000;
  for (;;) {
    await sleep(interval * 1000);
    const r = await anon.json<{ token?: string; pending?: boolean; interval?: number | null }>("POST", "/auth/device/token", { device: d.device, name });
    if (r.token) return r.token;
    if (r.interval) interval = r.interval;
    if (Date.now() > until) throw new UsageError("The code expired before it was entered: run sapwood login again");
  }
}

async function login(args: string[], io: Io): Promise<number> {
  const p = parse(args, { token: { type: "string" }, name: { type: "string" } });
  positionals(p, []);
  const env = envOf(io);
  const given = (p.values.server as string | undefined) ?? env.SAPWOOD_SERVER;
  if (given === undefined) throw new UsageError("Expected --server <url>");
  const server = serverUrl(given);
  const token =
    (p.values.token as string | undefined) ?? env.SAPWOOD_TOKEN ?? (await deviceLogin(server, (p.values.name as string | undefined) ?? `sapwood login on ${hostname()}`, io));
  const me = await new Client(server, token, io.fetch ?? fetch).json<{ login: string; role: string }>("GET", "/api/me");
  const file = configPath(env);
  const config = readConfig(file);
  const login: Config["servers"][string] = { ...config.servers[server], token };
  if (p.values.branch !== undefined) login.branch = p.values.branch as string;
  config.servers[server] = login;
  config.default = server;
  writeConfig(file, config);
  io.out(`Logged in to ${server} as ${me.login} (${me.role}).`);
  return 0;
}

interface BranchJson {
  name: string;
  head: string;
  parent: string | null;
  archived: boolean;
}

async function branch(args: string[], io: Io): Promise<number> {
  const [sub = "list", ...rest] = args;
  const b = (name: string) => `/api/branches/${enc(name)}`;
  switch (sub) {
    case "list": {
      const p = parse(rest, { all: { type: "boolean" } });
      positionals(p, []);
      const r = remote(p, io);
      for (const x of await r.client.json<BranchJson[]>("GET", `/api/branches${p.values.all ? "?archived=1" : ""}`))
        io.out(`${x.name === r.branch ? "*" : " "} ${x.name}  head ${x.head.slice(0, 8)}${x.parent ? `  from ${x.parent}` : ""}${x.archived ? "  (discarded)" : ""}`);
      return 0;
    }
    case "create": {
      const p = parse(rest, { from: { type: "string" } });
      const [name] = positionals(p, ["name"]);
      const r = remote(p, io);
      const from = (p.values.from as string | undefined) ?? r.branch;
      await r.client.json("POST", "/api/branches", { name, from });
      io.out(`Created branch ${name} from ${from}. Work on it with sapwood branch switch ${name}.`);
      return 0;
    }
    case "switch": {
      const p = parse(rest);
      const [name] = positionals(p, ["name"]);
      const r = remote(p, io);
      const x = await r.client.json<BranchJson>("GET", b(name!));
      if (x.archived) throw new UsageError(`Branch ${name} is discarded`);
      r.config.servers[r.server] = { ...r.config.servers[r.server]!, branch: name! };
      writeConfig(r.configFile, r.config);
      io.out(`Now on branch ${name}.`);
      return 0;
    }
    case "status": {
      const p = parse(rest);
      positionals(p, [], true);
      const r = remote(p, io);
      const name = p.positionals[0] ?? r.branch;
      const s = await r.client.json<{ branch: BranchJson; behind: number; ahead: number; conflicts: ConflictJson[] }>("GET", `${b(name)}/compare`);
      if (s.branch.parent === null) {
        io.out(`${name} has no parent: it's the root branch.`);
        return 0;
      }
      io.out(`${name}: ${plural(s.ahead, "commit")} to merge into ${s.branch.parent}, ${plural(s.behind, "commit")} of ${s.branch.parent}'s to sync.`);
      if (s.conflicts.length) {
        io.out(`Conflicts a sync would have (mine is ${name}), to settle with --resolve <n>=mine|theirs on branch sync or branch merge:`);
        for (const line of conflictLines(s.conflicts)) io.out(line);
      }
      return 0;
    }
    case "sync":
    case "merge": {
      const p = parse(rest, { resolve: { type: "string", multiple: true }, message: { type: "string", short: "m" } });
      positionals(p, [], true);
      const r = remote(p, io);
      const name = p.positionals[0] ?? r.branch;
      const asked = (p.values.resolve as string[] | undefined) ?? [];
      const body: Record<string, unknown> = {};
      if (asked.length) body.resolutions = resolveArgs(asked, (await r.client.json<{ conflicts: ConflictJson[] }>("GET", `${b(name)}/compare`)).conflicts, name);
      if (sub === "sync") {
        const res = await r.client.json<{ commit: { id: string } | null; dropped: ConflictJson[] }>("POST", `${b(name)}/sync`, body);
        io.out(res.commit ? `Synced ${name} from its parent as commit ${res.commit.id}.` : `${name} is up to date with its parent.`);
        for (const d of res.dropped) io.out(`Dropped, no longer applies: ${d.id}`);
      } else {
        if (p.values.message !== undefined) body.message = p.values.message;
        const res = await r.client.json<{ sync: { id: string } | null; merge: { id: string; branch: string }; dropped: ConflictJson[] }>("POST", `${b(name)}/merge`, body);
        if (res.sync) io.out(`Synced ${name} first, as commit ${res.sync.id}.`);
        io.out(`Merged ${name} into ${res.merge.branch} as commit ${res.merge.id}.`);
        for (const d of res.dropped) io.out(`Dropped, no longer applies: ${d.id}`);
      }
      return 0;
    }
    case "discard": {
      const p = parse(rest);
      const [name] = positionals(p, ["name"]);
      const r = remote(p, io);
      await r.client.json("DELETE", b(name!));
      io.out(`Discarded branch ${name}; it is kept, and can still be read.`);
      return 0;
    }
    default:
      throw new UsageError(`Unknown command branch ${sub}`);
  }
}

interface CommitJson {
  id: string;
  parents: string[];
  author: string;
  message: string;
  at: string;
}

interface ConflictJson {
  id: string;
  where?: CellAddress;
  conflict: { kind: string; mine?: unknown; theirs?: unknown };
}

interface StatusJson {
  task: TaskJson;
  behind: number;
  conflicts: ConflictJson[];
  /** The counts, or how far a full validation in the background has got. */
  validation: { errors: number; warnings: number } | { validating: { done: number; total: number } };
}

/** How far a full validation has got, as a percentage. */
const percent = (v: { done: number; total: number }): string => `${v.total ? Math.floor((100 * v.done) / v.total) : 0}%`;

interface CarriedJson {
  task: TaskJson | null;
  redo: number;
  dropped: ConflictJson[];
}

/** What became of the task's undone changes after a land (into a new task) or a rebase (kept). */
function carriedLines(c: CarriedJson, landed: boolean, current = true): string[] {
  const out: string[] = [];
  const redo = `(${plural(c.redo, "change")})`;
  if (c.task && c.redo)
    out.push(
      !landed
        ? `Kept what you'd undone: sapwood redo goes on ${redo}.`
        : current
          ? `What you'd undone is in task ${c.task.id}, your current task now: sapwood redo goes on from there ${redo}.`
          : `What you'd undone is in task ${c.task.id} ${redo}: sapwood task switch ${c.task.id}, then sapwood redo.`,
    );
  else out.push("What you'd undone no longer applies: there's nothing to redo.");
  if (c.dropped.length) {
    out.push("Undone changes the head's changes now stand in the way of, dropped:");
    out.push(...conflictLines(c.dropped));
  }
  return out;
}

async function currentTask(r: Remote): Promise<TaskJson> {
  const t = await r.client.json<TaskJson | null>("GET", `/api/branches/${enc(r.branch)}/tasks/current`);
  if (!t) throw new UsageError(`You have no current task on ${r.branch}: your first edit starts one, or run sapwood task new`);
  return t;
}

async function task(args: string[], io: Io): Promise<number> {
  const [sub = "status", ...rest] = args;
  const RESOLVE = { resolve: { type: "string", multiple: true } } as const;
  /** The task named by a positional ID, else your current one. */
  const which = async (p: Parsed, r: Remote): Promise<number> => (p.positionals[0] !== undefined ? taskId(p.positionals[0]) : (await currentTask(r)).id);
  const status = (r: Remote, id: number) => r.client.json<StatusJson>("GET", `/api/tasks/${id}`);
  /** `--resolve 2=mine`, `--resolve all=theirs`, or by conflict ID: `--resolve "cell s1/r1|c3=mine"`. */
  const resolutions = async (p: Parsed, r: Remote, id: number): Promise<Record<string, string>> => {
    const asked = (p.values.resolve as string[] | undefined) ?? [];
    return asked.length ? resolveArgs(asked, (await status(r, id)).conflicts, `Task ${id}`) : {};
  };

  switch (sub) {
    case "status": {
      const p = parse(rest);
      positionals(p, [], true);
      const r = remote(p, io);
      const s = await status(r, await which(p, r));
      const t = s.task;
      io.out(`Task ${t.id}${t.name ? ` "${t.name}"` : ""} on ${t.branch}, ${t.state}, ${t.owner}'s: ${plural(t.changes, "change")}${t.canRedo ? ", some undone" : ""}.`);
      if (t.state === "open") {
        io.out(s.behind ? `${plural(s.behind, "commit")} behind ${t.branch}.` : `Up to date with ${t.branch}.`);
        const v = s.validation;
        io.out("validating" in v ? `Validation: under way (${percent(v.validating)}); sapwood validate waits for it.` : `Validation: ${plural(v.errors, "error")}, ${plural(v.warnings, "warning")}.`);
      }
      if (s.conflicts.length) {
        io.out(`Conflicts, to settle with --resolve <n>=mine|theirs on task rebase or task land:`);
        for (const line of conflictLines(s.conflicts)) io.out(line);
      }
      return 0;
    }
    case "new": {
      const p = parse(rest);
      const name = p.positionals.join(" ");
      const r = remote(p, io);
      const t = await r.client.json<TaskJson>("POST", `/api/branches/${enc(r.branch)}/tasks`, name ? { name } : {});
      io.out(`Started task ${t.id} on ${t.branch}; it's your current task there.`);
      return 0;
    }
    case "list": {
      const p = parse(rest, { all: { type: "boolean" } });
      positionals(p, []);
      const r = remote(p, io);
      const mine = await r.client.json<TaskJson | null>("GET", `/api/branches/${enc(r.branch)}/tasks/current`);
      const list = await r.client.json<TaskJson[]>("GET", `/api/branches/${enc(r.branch)}/tasks${p.values.all ? "" : "?state=open"}`);
      for (const t of list) io.out(`${t.id === mine?.id ? "*" : " "} ${t.id}  ${t.state}  ${t.owner}  ${plural(t.changes, "change")}${t.name ? `  ${t.name}` : ""}`);
      return 0;
    }
    case "switch": {
      const p = parse(rest);
      const [id] = positionals(p, ["id"]);
      const r = remote(p, io);
      const t = await r.client.json<TaskJson>("POST", `/api/tasks/${taskId(id!)}/switch`);
      io.out(`Task ${t.id} is now your current task on ${t.branch}.`);
      return 0;
    }
    case "name": {
      const p = parse(rest, { task: { type: "string" } });
      positionals(p, ["name"], true);
      const r = remote(p, io);
      const id = p.values.task !== undefined ? taskId(p.values.task as string) : (await currentTask(r)).id;
      await r.client.json("PATCH", `/api/tasks/${id}`, { name: p.positionals.join(" ") });
      io.out(`Named task ${id}.`);
      return 0;
    }
    case "rebase": {
      const p = parse(rest, RESOLVE);
      positionals(p, [], true);
      const r = remote(p, io);
      const id = await which(p, r);
      const res = await r.client.json<{ task: TaskJson; dropped: ConflictJson[]; carried?: CarriedJson }>("POST", `/api/tasks/${id}/rebase`, { resolutions: await resolutions(p, r, id) });
      io.out(`Task ${id} is up to date with ${res.task.branch}: ${plural(res.task.changes, "change")}.`);
      for (const d of res.dropped) io.out(`Dropped, no longer applies: ${d.id}`);
      if (res.carried) carriedLines(res.carried, false).forEach((l) => io.out(l));
      return 0;
    }
    case "land": {
      const p = parse(rest, { ...RESOLVE, message: { type: "string", short: "m" } });
      positionals(p, [], true);
      const r = remote(p, io);
      const id = await which(p, r);
      const body: Record<string, unknown> = { resolutions: await resolutions(p, r, id) };
      if (p.values.message !== undefined) body.message = p.values.message;
      const res = await r.client.json<{ commit: { id: string; branch: string }; dropped: ConflictJson[]; carried?: CarriedJson }>("POST", `/api/tasks/${id}/land`, body);
      io.out(`Landed task ${id} on ${res.commit.branch} as commit ${res.commit.id}.`);
      for (const d of res.dropped) io.out(`Dropped, no longer applies: ${d.id}`);
      if (res.carried) {
        const now = res.carried.task ? await r.client.json<TaskJson | null>("GET", `/api/branches/${enc(res.commit.branch)}/tasks/current`) : null;
        carriedLines(res.carried, true, now?.id === res.carried.task?.id).forEach((l) => io.out(l));
      }
      return 0;
    }
    case "abandon":
    case "reopen": {
      const p = parse(rest);
      positionals(p, [], true);
      const r = remote(p, io);
      if (sub === "reopen" && p.positionals[0] === undefined) throw new UsageError("Expected task reopen <id>");
      const id = await which(p, r);
      await r.client.json("POST", `/api/tasks/${id}/${sub}`);
      io.out(sub === "abandon" ? `Abandoned task ${id}; task reopen ${id} brings it back.` : `Reopened task ${id}; it's your current task.`);
      return 0;
    }
    default:
      throw new UsageError(`Unknown command task ${sub}`);
  }
}

/** `--resolve 2=mine`, `--resolve all=theirs`, or by conflict ID: `--resolve "cell s1/r1|c3=mine"`. */
function resolveArgs(asked: string[], conflicts: ConflictJson[], what: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const a of asked) {
    const i = a.lastIndexOf("=");
    const key = a.slice(0, i);
    const side = a.slice(i + 1);
    if (i < 0 || (side !== "mine" && side !== "theirs")) throw new UsageError(`Expected --resolve <n>=mine or <n>=theirs: got ${a}`);
    if (key === "all") for (const c of conflicts) out[c.id] ??= side;
    else if (/^\d+$/.test(key)) {
      const c = conflicts[Number(key) - 1];
      if (!c) throw new UsageError(`${what} has ${plural(conflicts.length, "conflict")}: no conflict ${key}`);
      out[c.id] = side;
    } else out[key] = side;
  }
  return out;
}

// ------------------------------------------------------------ output

/** Issues as lines, then the counts, and which of them are shown when not all are (`asked`: by `validate`, which can show more). */
function issueLines(v: ValidationJson, asked = false): string[] {
  const out = v.issues.map((i) => {
    const place = i.sheet === undefined ? "" : ` ${i.sheet}!${i.cell ?? i.row ?? ""}`;
    const who = i.entity?.id ? ` (${i.entity.id})` : "";
    return `${i.level}${place}${who} ${i.code}: ${i.message}`;
  });
  out.push(`${plural(v.errors, "error")}, ${plural(v.warnings, "warning")}.`);
  const total = v.total ?? v.issues.length;
  const offset = v.offset ?? 0;
  if (v.issues.length < total) {
    const shown = v.issues.length ? `Issues ${offset + 1}–${offset + v.issues.length} of ${total}` : `None of ${plural(total, "issue")} shown`;
    const more = v.next === undefined ? "" : asked ? `: --offset ${v.next} for the next, or --all` : ": sapwood validate lists them all";
    out.push(`${shown}${more}.`);
  }
  return out;
}

/** A cell's content as typed: a value, or that it's a formula. */
function shown(c: unknown): string {
  if (c === null || c === undefined) return "(blank)";
  if (typeof c === "object" && "v" in c) return JSON.stringify((c as { v: unknown }).v);
  if (typeof c === "object" && "bad" in c) return String((c as { bad: unknown }).bad);
  return typeof c === "object" && "f" in c ? "a formula" : JSON.stringify(c);
}

function conflictLines(cs: ConflictJson[]): string[] {
  return cs.map((c, i) => {
    const k = c.conflict;
    const detail = k.kind === "cell" && c.where ? `${c.where.sheet}!${c.where.cell}: mine ${shown(k.mine)}, theirs ${shown(k.theirs)}` : c.id;
    return `  ${i + 1}. ${detail}`;
  });
}
/** A move's report, as lines: where each goes, then what it would break. */
function experimentLines(x: ExperimentsJson): string[] {
  if (!x.experiments.length) return ["No experiments: make one with sapwood experiments new <name> <arm>…"];
  const out: string[] = [];
  for (const e of x.experiments) {
    const issues = [e.errors ? plural(e.errors, "error") : "", e.warnings ? plural(e.warnings, "warning") : ""].filter(Boolean).join(", ");
    out.push(`${e.name} (${e.state})${issues ? `: ${issues}` : ""}`);
    for (const a of e.arms) {
      const what = [a.changed ? `${a.changed} changed` : "", a.added ? `${a.added} added` : "", a.removed ? `${a.removed} removed` : ""].filter(Boolean).join(", ");
      out.push(`  ${a.name}: ${what || "no changes yet"}`);
    }
  }
  return out;
}

function variantLines(v: VariantsJson): string[] {
  const out: string[] = [];
  if (!v.dimensions.length) return ["No dimensions: the schema's dimensions section declares them (locale, platform, clientVersion…)."];
  for (const d of v.dimensions) {
    out.push(`${d.name}${d.ordered ? " (ordered, oldest first)" : ""}${d.base === undefined ? "" : ` (base ${d.base})`}`);
    for (const x of d.values) {
      const parts: string[] = [];
      if (x.state === "deprecated") parts.push(`deprecated${x.retireAfter === undefined ? "" : `, retire after ${x.retireAfter}${x.due ? " (due)" : ""}`}`);
      if (x.overrides) parts.push(plural(x.overrides, "override"));
      if (x.onlyHere) parts.push(`${plural(x.onlyHere, "entity", "entities")} only here`);
      if (x.translations) parts.push(`translations ${x.translations.done} done, ${x.translations.stale} stale, ${x.translations.missing} missing`);
      out.push(`  ${x.value}${parts.length ? `: ${parts.join("; ")}` : ""}`);
    }
    if (d.retired.length) out.push(`  retired: ${d.retired.join(", ")}`);
  }
  if (v.variants) out.push(`Export: ${plural(v.variants, "variant")}; files per pack: ${v.files.map((f) => `${f.pack} ${f.files}`).join(", ")}`);
  return out;
}

function retireLines(r: RetireReport, dry: boolean): string[] {
  const out: string[] = [`${dry ? "Retiring" : "Retires"} ${r.dimension} ${r.value}${dry ? " would" : ""}:`];
  const before = out.length;
  for (const c of r.columns) out.push(c.into === undefined ? `  remove ${c.column} on ${c.sheet}` : `  fold ${c.column} into ${c.into} on ${c.sheet}`);
  for (const c of r.rewritten) out.push(`  rewrite ${c.from} as ${c.to} on ${c.sheet}`);
  for (const e of r.deleted) out.push(`  delete ${e.type} ${e.id}: it exists only there`);
  for (const x of r.rows) out.push(x.to === undefined ? `  remove the row ${x.from}` : `  rewrite the row ${x.from} as ${x.to}`);
  if (out.length === before) out.push("  remove nothing from the data: no override names it");
  for (const f of r.formulas) out.push(`  Formula ${f.sheet}!${f.cell} would read #REF!: ${f.message}`);
  const rest = r.issues.filter((i) => !i.message.includes("#REF!")); // the formulas, listed above
  if (rest.length) out.push(`  ${plural(rest.length, "new issue")}: ${rest.slice(0, 5).map((i) => i.message).join("; ")}${rest.length > 5 ? "; …" : ""}`);
  return out;
}

function moveLines(r: MoveReport, dry: boolean): string[] {
  const at = (c: CellAddress) => `${c.sheet}!${c.cell}`;
  const out: string[] = [];
  if (!r.moved.length) out.push("Nothing to move: they're there already.");
  for (const m of r.moved) out.push(`${dry ? "Would move" : "Moving"} ${m.id} to ${m.pack} (${m.sheet})`);
  for (const n of r.needs) out.push(`  ${n.from}.${n.field} names ${n.to}, which ${r.moved[0]?.pack ?? "the pack"} can't reach: move ${n.to} too to mend it`);
  for (const n of r.breaks) out.push(`  ${n.from}.${n.field} names ${n.to}, and won't reach it there: move ${n.from} too to mend it`);
  for (const f of r.formulas) out.push(`  Formula ${at(f.cell)}: ${f.why}`);
  if (r.lost.length) out.push(`  Left behind, with the old rows: ${r.lost.map(at).join(", ")}`);
  if (r.issues.length) out.push(`  ${plural(r.issues.length, "new issue")}: ${r.issues.slice(0, 5).map((i) => i.message).join("; ")}${r.issues.length > 5 ? "; …" : ""}`);
  return out;
}
