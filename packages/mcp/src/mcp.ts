// The MCP server (DESIGN §9.4): an LLM reads and edits a Sapwood project through it, on a
// server or in a local project file, like the CLI. On a server its edits go into your
// current task on the branch, as yours from the CLI do; it has no tools to land, merge
// or discard, so a person always lands what it did.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import { ApiError, SAPWOOD_VERSION, type IssuesQuery, type Patch, type ValidationJson } from "@thek42/sapwood-core";
import { LocalBackend, type Backend, type Written } from "@thek42/sapwood-cli/backend";
import { Client, configPath, enc, readConfig, RemoteBackend, serverUrl, ServerError, writeConfig, type Fetch, type TaskJson } from "@thek42/sapwood-cli/remote";
import { findProject, loadProjectFile, PROJECT_FILE } from "@thek42/sapwood-cli/store";
import { UsageError } from "@thek42/sapwood-cli/values";

/** The version the MCP server gives clients: Sapwood's own. */
export const MCP_VERSION = SAPWOOD_VERSION;

export interface ConnectOptions {
  /** A project file, or a folder holding one. */
  project?: string;
  /** A server you've logged in to with `sapwood login`. */
  server?: string;
  /** The branch (default: the one `sapwood branch switch` saved, else main). */
  branch?: string;
}

export interface McpIo {
  cwd: string;
  env: Record<string, string | undefined>;
  fetch?: Fetch;
}

/** Where the tools work. Each tool call looks again, so `sapwood branch switch` or a new login takes effect at once. */
export interface Connection {
  /** Said to the LLM: what it's working on. */
  readonly where: string;
  backend(): Backend;
  /** On a server: the client and branch, for the task tools. */
  remote?(): { client: Client; branch: string };
  /** On a server: work on another branch from now on. Saved for the CLI too, as `sapwood branch switch` does, when the branch comes from your saved login. */
  switchBranch?(name: string): { saved: boolean };
}

/** The same choice the CLI makes: `--project`, else `--server` (or `$SAPWOOD_SERVER`), else a project file here or above, else the server last logged in to. */
export function connect(opts: ConnectOptions, io: McpIo): Connection {
  const env = io.env;
  const local = (file: string): Connection => ({ where: `the project file ${file}`, backend: () => new LocalBackend(file, loadProjectFile(file)) });
  if (opts.project !== undefined) return local(findProject(io.cwd, opts.project));
  const given = opts.server ?? env.SAPWOOD_SERVER;
  if (given === undefined) {
    try {
      return local(findProject(io.cwd));
    } catch (e) {
      if (!(e instanceof UsageError)) throw e;
    }
  }
  const server = given !== undefined ? serverUrl(given) : readConfig(configPath(env)).default;
  if (server === undefined) throw new UsageError(`No ${PROJECT_FILE} here or in any folder above, and no server logged in to: run sapwood login --server <url>`);
  /** A branch switched to here, when it can't be saved: --branch or $SAPWOOD_BRANCH fixed it, or there's no saved login. */
  let switched: string | undefined;
  const remote = () => {
    const saved = readConfig(configPath(env)).servers[server];
    const token = env.SAPWOOD_TOKEN ?? saved?.token;
    if (token === undefined) throw new UsageError(`Not logged in to ${server}: run sapwood login --server ${server}`);
    return { client: new Client(server, token, io.fetch ?? fetch), branch: switched ?? opts.branch ?? env.SAPWOOD_BRANCH ?? saved?.branch ?? "main" };
  };
  remote(); // logged in, or say so now
  return {
    where: `the Sapwood server ${server}`,
    backend: () => {
      const r = remote();
      return new RemoteBackend(r.client, r.branch, { current: true });
    },
    remote,
    switchBranch: (name) => {
      const file = configPath(env);
      const config = readConfig(file);
      const saved = config.servers[server];
      if (switched === undefined && opts.branch === undefined && env.SAPWOOD_BRANCH === undefined && saved) {
        config.servers[server] = { ...saved, branch: name };
        writeConfig(file, config);
        return { saved: true };
      }
      switched = name;
      return { saved: false };
    },
  };
}

// ------------------------------------------------------------ the tools

const LIMIT = 100;
/** The most issues validate lists at once. */
const MAX_LIMIT = 1000;

const fields = z.record(z.string(), z.unknown()).describe('Field name to value. Null clears a field; {"$formula": "=…"} writes a formula.');
/** An entity by ID, or by ID and type where types share the ID. */
const ENTITY = z.union([z.string(), z.object({ id: z.string(), type: z.string() })]);
const ARM = 'Into this experiment arm ("priceTest/cheap"), not the base';
const PATCH = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("set"),
    id: z.string(),
    type: z.string().optional().describe("The entity's type, when entities of several types share the ID"),
    fields: fields.describe('Fields to change; the rest stay. "$id" renames the entity (mentions are rewritten), "$active": false comments it out. "name@fr" is a translation; "damage@ios" or "damage@ios clientVersion>=1.4" is an override; null takes it out. "$confirmed": ["name@fr", "damage@ios"] says stale ones still stand. "$where": "clientVersion>=1.4" makes it exist only there (null: everywhere).'),
    force: z.boolean().optional().describe("Overwrite a field backed by a formula"),
    arm: z.string().optional().describe(ARM),
  }),
  z.object({
    op: z.literal("create"),
    type: z.string(),
    fields: fields.describe('The new entity\'s fields, with its ID as "$id".'),
    sheet: z.string().optional().describe("The sheet to put it on (default: after the last entity of its type)"),
    pack: z.string().optional(),
    after: ENTITY.optional().describe("Put it right after this entity: its ID, or { id, type } when entities of several types share the ID"),
    arm: z.string().optional().describe(ARM + ": a new entity there, in the root pack"),
  }),
  z.object({ op: z.enum(["commentOut", "uncomment"]), id: z.string(), type: z.string().optional().describe("The entity's type, when entities of several types share the ID") }),
  z.object({
    op: z.literal("delete"),
    id: z.string(),
    type: z.string().optional().describe("The entity's type, when entities of several types share the ID"),
    arm: z.string().optional().describe(ARM + ": removed there (the base keeps it); for an entity the arm added, it's gone"),
  }),
  z.object({ op: z.literal("createExperiment"), name: z.string().describe("Its name, an identifier"), arms: z.array(z.string()).min(1).describe('Its arms besides control (the base): ["cheap", "pricey"]') }).describe(
    "Make an experiment, a draft: no schema edit needed. Fill its arms with set, create and delete with arm.",
  ),
  z.object({
    op: z.literal("setExperiment"),
    experiment: z.string(),
    state: z.enum(["draft", "live"]).optional().describe("live: its arms are exported as deltas, and checked against other live experiments' (two changing one field is an error)"),
    name: z.string().optional().describe("A new name"),
    arms: z.array(z.string()).min(1).optional().describe("Its arms now: new names are added; arms left out are removed with what they hold"),
  }),
  z.object({ op: z.literal("promoteArm"), experiment: z.string(), arm: z.string() }).describe(
    "Make an arm's changes the base, as one change: its fields set, its new entities made, its removals deleted. The experiment is gone after. Refused while the arm has validation errors.",
  ),
  z.object({ op: z.literal("discardExperiment"), experiment: z.string() }).describe("Remove an experiment and its arms; the base is untouched."),
  z.object({ op: z.literal("archiveExperiment"), experiment: z.string(), winner: z.string() }).describe(
    "Remediation for an experiment that has to keep running after its good side is known (not a usual ending: promoteArm or discardExperiment is). winner is the good side, an arm's name or control: it goes into the base; every other side, control included, keeps running for good as its players have it now. Show the user archive_preview first and have them confirm.",
  ),
  z.object({ op: z.literal("restoreInArm"), arm: z.string().describe('The arm ("priceTest/cheap")'), id: z.string(), type: z.string().optional() }).describe(
    "Take back an arm's removal of an entity (a delete with arm): the arm has it as the base does again.",
  ),
  z.object({
    op: z.literal("copyToArm"),
    arm: z.string().describe('The arm ("priceTest/cheap")'),
    id: z.string(),
    type: z.string().optional().describe("The entity's type, when entities of several types share the ID"),
    field: z.string().describe('The field ("price"), or an override ("price@ios")'),
  }).describe("Start changing a field in an arm: the field's base value is copied into the arm's row, to edit there. A set with arm does the same with a new value."),
  z.object({
    op: z.literal("setSingleton"),
    type: z.string().describe("The singleton's type: singletons have no ID"),
    fields,
    force: z.boolean().optional(),
  }),
  z.object({
    op: z.literal("createPack"),
    name: z.string().describe("A new pack's name, unique; content packs such as DLC hold their own sheets"),
    parent: z.string().optional().describe("The pack it goes in (default: root)"),
  }),
  z.object({
    op: z.literal("createSheet"),
    name: z.string().describe("A new sheet's name, unique in its pack"),
    pack: z.string().optional().describe("Its pack (default: root)"),
    kind: z.enum(["data", "scratch"]).optional().describe("data (the default) holds entities; scratch holds notes and working"),
  }),
  z.object({ op: z.literal("deleteSheet"), name: z.string(), pack: z.string().optional().describe("The pack it's in, if several have a sheet of that name") }).describe(
    "Delete a sheet with everything on it (undo brings it back). Refused while formulas on other sheets read it.",
  ),
  z.object({ op: z.literal("deletePack"), name: z.string() }).describe("Delete a pack with its sheets and packs (undo brings them back). Needs a Developer's token."),
  z.object({ op: z.literal("orderSheet"), name: z.string(), after: z.string().nullable().describe("The sheet of the same pack it goes after; null: first"), pack: z.string().optional() }),
  z.object({
    op: z.literal("importTranslations"),
    locale: z.string().describe("The locale the file translates into"),
    text: z.string().describe("A translator's file, as the CLI's translations export wrote it, translated"),
    format: z.enum(["csv", "xliff"]).optional().describe("csv or xliff (default: from the text)"),
  }).describe("Write a translator's file back in: what still matches its source text is written; the rest is listed, not applied"),
  z.object({ op: z.literal("renamePack"), name: z.string(), to: z.string().describe("Its new name") }).describe("Rename a pack. Needs a Developer's token."),
  z.object({ op: z.literal("movePack"), name: z.string(), parent: z.string().describe("The pack it goes in") }).describe(
    "Move a pack, with its sheets and packs, into another pack. Its entities may then refer to the new parent's and those above it; refs that won't reach are validation errors. Needs a Developer's token.",
  ),
  z.object({ op: z.literal("renameSheet"), name: z.string(), to: z.string().describe("Its new name, unique in its pack"), pack: z.string().optional().describe("The pack it's in, if several have a sheet of that name") }).describe(
    "Rename a sheet; formulas naming it follow.",
  ),
  z.object({ op: z.literal("moveSheet"), name: z.string(), to: z.string().describe("The pack it goes to"), pack: z.string().optional().describe("The pack it's in now, if several have a sheet of that name") }).describe(
    "Move a sheet, with its entities, to another pack. Refs that won't reach are validation errors.",
  ),
  z.object({ op: z.literal("orderPack"), name: z.string(), after: z.string().nullable().describe("The pack with the same parent it goes after; null: first") }),
  z.object({
    op: z.literal("moveEntities"),
    ids: z.array(ENTITY).min(1).describe("The entities to move; their override rows go with them"),
    pack: z.string().describe("The pack they go to"),
    sheet: z.string().optional().describe("The sheet there they go on (default: the pack's sheet for their type, made if there's none)"),
  }).describe("Move entities to another pack, with formulas following. Refs that wouldn't reach afterwards are validation errors: check with move_preview first, and move what it says along too"),
  z.object({ op: z.literal("addVariantValue"), dimension: z.string(), value: z.string() }).describe(
    "Add a value to a dimension (a platform, a locale, a client version: a version goes last). Nothing is copied: it sees the base values, and overrides from earlier versions on cover a new version. Needs a Developer's token.",
  ),
  z.object({
    op: z.literal("setVariantState"),
    dimension: z.string(),
    value: z.string(),
    state: z.enum(["active", "deprecated"]),
    retireAfter: z.string().nullable().optional().describe('For a deprecated value: the date after which it may be retired ("2027-03-01"); null clears it'),
  }).describe("Deprecate a value (still exported, for old clients; overrides only for it are warned of), or make it active again. Needs a Developer's token."),
  z.object({ op: z.literal("retireVariantValue"), dimension: z.string(), value: z.string() }).describe(
    "Retire a value: overrides and entities that hold only there are removed, and for the oldest client version, overrides from the next on become the base. Show the user variants_preview first. Needs a Developer's token.",
  ),
  z.object({
    op: z.literal("runWizard"),
    wizard: z.string().describe("The wizard's name, from the schema's wizards section"),
    params: z.record(z.string(), z.unknown()).describe("Its parameters by name; missing or blank ones take their defaults"),
    cursor: z
      .object({ sheet: z.string(), pack: z.string().optional(), row: z.number().int().positive() })
      .optional()
      .describe("For a wizard with position: cursor, the row it goes at (1-based)"),
  }),
]);

/** What a read's `variant` is, for the get and query tools. */
const VARIANT =
  'See it as one variant\'s players do, as the export has it: a value of every dimension other than locale, comma-separated, maybe with a locale ("ios,1.4" or "ios,1.4,fr"). Overrides are applied and gone; "$variant" says which';

/** For an LLM writing wizards: the YAML, briefly but completely (DESIGN §9.3). */
export const WIZARD_GUIDE = `Wizards are templates in the schema's wizards section, written by Developers and run by Editors as a form (or with patch's runWizard). A run makes its packs, sheets and entities as one change, all or nothing.

wizards:
  NewDLC:                          # its name; an id is added when the schema is applied
    title: "A DLC pack"            # shown on the form (optional)
    description: "…"               # optional
    params:                        # the form's fields, by name
      name:   { type: string, required: true, pattern: identifier, description: "…" }
      # pattern: identifier is the preset for anything that becomes an ID or a pack or sheet
      # name: a C-style identifier (a letter or _, then letters, digits or _), so camelCase,
      # PascalCase, snake_case and SCREAMING_SNAKE_CASE all pass. Use it rather than a regex of
      # your own; write a regex only when the user asks for a narrower rule.
      parent: { type: pack, default: root }      # pack: pick an existing pack
      size:   { type: int, default: 48 }
      tags:   { type: "list<string>", minItems: 1, maxItems: 5 }
      # any field type: string, int, float, bool, ref<T>, list<…>, struct<S>, enum<E>
    steps:                         # made first, each skipped if it's there
      - createPack: "{name}"
        parent: "{parent}"
        editors: true              # let Editors run it; otherwise making a pack needs a Developer
      - createSheet: Art
        pack: "{name}"
        when: name                 # steps and rows take when: param, !param, param == value, param != value
    sheet: { name: Ships, pack: "{name}", create: true }   # where rows go; create: make missing sheets
    position: end                  # end (default), afterLastGroup (after this wizard's last run there), cursor (at the row it's launched from)
    spacing: 1                     # blank rows above each run's rows on a sheet
    rows:                          # entities, in order; each sheet's rows are written together
      - type: Texture
        id: "tex_{name}"
        sheet: Art                 # this row's own sheet (templated); pack: too, else the wizard sheet's pack
        fields: { filename: "{name}.png", isPixelArt: TRUE }
      - type: Weapon
        id: "{name}Gun"
        fields:
          damage: "{size}"         # a placeholder alone keeps its value: a number, a list
          cooldown: "=1/{size}"    # starts with = : a formula
          projectiles: "{bolts.ids}"
      - name: bolts                # lets other rows use {bolts.ids}, the IDs this row makes
        forEach: tags              # one row per item of a list parameter
        as: t                      # the item: {t.field} for a struct, {t.value} for a plain value, {t.index} from 0
        type: Projectile
        id: "bolt_{name}_{t.index}"

Placeholders: {param}, {param.field}, the forEach item, and {rowName.ids}. In text they're written in; lists are joined with ", ". Text for a non-text field is read as typed (JSON, numbers, TRUE). A run is refused, saying why, when a parameter fails its checks or an ID it would make exists. apply_schema refuses a wizard that names an unknown type, field or placeholder, saying where. Check one with wizard_preview before running it.`;

const INSTRUCTIONS = `Sapwood holds a game's data: entities of types the schema defines, kept in spreadsheet sheets, with formulas and validation.

- Read the schema first (the schema tool) to know the types, their fields and the rules.
- Read with get and query. Entities come as JSON: "$type", "$id", "$pack", "$sheet", "$active", then fields. A field backed by a formula shows {"$value", "$formula"}.
- Change things with patch: a list of patches applied all or nothing, as one change. Prefer one patch call with several patches to many calls.
- Localized fields (the schema's locale dimension; a text field with varies: [locale], or with a translation column): the field holds the base locale's text, and each other locale's translation is "field@locale" ("displayName@fr"), read and set like a field. A list<string> field can be localized too: each locale's translation is a whole list ("words@ja": ["…"]). "$stale" lists translations made from text that has since changed: fix them, or confirm they still stand with "$confirmed": ["displayName@fr"] in a set. get and query take a locale to see the text as players of it do, fallbacks applied.
- Overrides (any field, by the schema's platform, clientVersion or other dimensions; no declaration needed): the field holds the base value, and "field@condition" its value where the condition holds, read and set like the field: "damage@ios", "damage@clientVersion>=1.4" (from 1.4 on), "damage@clientVersion<2.0", "damage@ios clientVersion>=1.4". The most specific that holds wins. Two that overlap with neither inside the other ("damage@ios" and "damage@clientVersion>=1.4") are an error until one for the overlap ("damage@ios clientVersion>=1.4") is added. {"$formula": "=BLANK()"} takes the value away where it holds; null removes the override. An override remembers the value it replaced: once that changes, it's listed in "$stale" (and validate warns); edit it, or confirm it still stands with "$confirmed": ["damage@ios"]. An entity can also exist only in some places: "$where" says where ("clientVersion>=1.4", "ios"), absent for everywhere; set it, or give it on create, to change that. get and query take a variant ("ios,1.4") to see the data as that variant's players do: overrides applied, only what exists there.
- The variants tool lists each dimension's values, their states and what depends on each. Adding a value, deprecating one (patch's addVariantValue, setVariantState) and retiring one (retireVariantValue, after variants_preview, shown to the user) need a Developer's token. Retire client versions oldest first.
- Experiments (A/B tests) change fields, add entities or remove them for some players, over the base, with no schema edit: patch's createExperiment makes one (a draft) with its arms; set, create and delete with "arm": "priceTest/cheap" fill an arm (set takes field@condition there too); get with arm shows an entity as the arm has it. setExperiment with state "live" exports its arms as deltas; two live experiments changing one field of one entity is an error. When it ends, promoteArm makes an arm the base, or discardExperiment drops it. The experiments tool lists them. An arm's change remembers the base value it replaced: once that moves, validate warns; edit it, or confirm with "$confirmed" in a set with arm.
- IDs are unique among every entity, unless the schema's idScope says within a type: then two types may share one. When they do, get and patches naming the entity by ID need its "type", and ENTITY("fire", "Item") says which in a formula.
- Types with ids: auto (array tables) have no IDs to give: create them without $id; each has a hidden $id ("~…") to get or set it by, which can't be renamed, and nothing may refer to it.
- Packs: entities in a pack may refer to entities in it and in the packs above it, not below. To add content in a new pack (a DLC), make the pack and a sheet in it (createPack, createSheet), then create entities with that sheet and pack. Making a pack needs a Developer's token.
- Before renaming, deleting or moving an entity, refs says where it's used.
- Moving entities to another pack (patch's moveEntities): see first what it would break with move_preview, and move along what it says the moved ones need, or what needs them. suggest_moves lists entities used only from a pack below theirs.
- Wizards (the schema's wizards section) make several entities, sheets or packs at once from a few parameters. Run one with patch's runWizard, after wizard_preview shows what it makes. To write or change one, read wizard_guide, then apply_schema.
- Errors come with a code in brackets ([not-found], [bad-value], [formula], …) and a message saying what to fix.
- After editing, check validate: a change with validation errors can't land.
- On a server, your edits go into the user's current task on the branch, alongside theirs. You can't land, merge or discard: the user reviews the task and lands it. undo takes back the last change in the task, yours or theirs.
- Work in the current task and branch unless the user asks otherwise. Start a task (task_new) or a branch (branch_create), or switch to another (task_switch, branch_switch), only when asked: a switch changes where the user's own edits go too.`;

const text = (t: string): CallToolResult => ({ content: [{ type: "text", text: t }] });
const json = (v: unknown): CallToolResult => text(JSON.stringify(v, null, 2));
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A refusal, as the LLM can act on it: the message, the code, and any conflicts or validation. */
function failed(e: unknown): CallToolResult {
  let t: string;
  if (e instanceof ApiError || e instanceof ServerError) {
    t = `${e.message} [${e.code}]`;
    const detail = e instanceof ServerError ? e.detail : {};
    if (detail.conflicts) t += `\nConflicts: ${JSON.stringify(detail.conflicts)}`;
    if (detail.validation) t += `\nValidation: ${JSON.stringify(trimmed(detail.validation as ValidationJson))}`;
  } else t = (e as Error).message ?? String(e);
  return { content: [{ type: "text", text: t }], isError: true };
}

/** A refusal's validation, its issues cut to LIMIT: the validate tool lists the rest. */
function trimmed(v: ValidationJson): ValidationJson & { shown?: string } {
  if (v.issues.length <= LIMIT) return v;
  return { ...v, issues: v.issues.slice(0, LIMIT), shown: `the first ${LIMIT} of ${v.total ?? v.issues.length} issues: validate lists the rest` };
}

/** Run a tool, turning a refusal into a tool error rather than a protocol one. */
const guard =
  <A>(fn: (a: A) => Promise<CallToolResult>) =>
  async (a: A): Promise<CallToolResult> => {
    try {
      return await fn(a);
    } catch (e) {
      return failed(e);
    }
  };

/** What a write did, and what it left to check. */
async function wrote(b: Backend, w: Written, what: string): Promise<CallToolResult> {
  const lines = [w.task === undefined ? what : `${what.replace(/\.$/, "")} (in task ${w.task}).`];
  if (w.formulas.length) lines.push(`Formulas that mention the old name, left as they are: ${w.formulas.map((a) => `${a.sheet}!${a.cell}`).join(", ")}`);
  const v = await b.validate({ limit: 0 });
  lines.push(`Validation now: ${plural(v.errors, "error")}, ${plural(v.warnings, "warning")}.`);
  return text(lines.join("\n"));
}

const READ = { readOnlyHint: true, openWorldHint: false } as const;
const EDIT = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;

export function createServer(conn: Connection): McpServer {
  const server = new McpServer(
    { name: "sapwood", version: MCP_VERSION },
    { instructions: `${INSTRUCTIONS}\n\nThis connection works on ${conn.where}.` },
  );

  server.registerTool(
    "get",
    {
      title: "Get an entity",
      description: "One entity by ID, as JSON. A singleton's type name stands in for an ID.",
      inputSchema: {
        id: z.string().describe("The entity's ID, or a singleton's type"),
        locale: z.string().optional().describe("See its localized fields as this locale's players do, fallbacks applied"),
        variant: z.string().optional().describe(VARIANT),
        type: z.string().optional().describe("The entity's type, when entities of several types share the ID"),
        arm: z.string().optional().describe('As this experiment arm has it ("priceTest/cheap"): "$changed" lists what the arm changes; "$new" marks one it adds'),
      },
      annotations: READ,
    },
    guard(async ({ id, locale, variant, type, arm }) => json(await conn.backend().get(id, { locale, variant, type, arm }))),
  );

  server.registerTool(
    "query",
    {
      title: "Find entities",
      description: `Entities of a type (or a trait), as JSON. At most ${LIMIT} unless limit says otherwise.`,
      inputSchema: {
        type: z.string().describe("A type or trait name"),
        where: z
          .array(z.string())
          .optional()
          .describe('Conditions that must all hold: field<op>value with =, !=, <, <=, >, >= or ~ (contains, ignoring case). "field=" matches a blank field; a list matches = when it has the value.'),
        pack: z.string().optional().describe("Only this content pack"),
        inactive: z.boolean().optional().describe("Include commented-out entities"),
        idsOnly: z.boolean().optional().describe("Just the IDs"),
        limit: z.number().int().positive().optional(),
        locale: z.string().optional().describe("See localized fields as this locale's players do, fallbacks applied (where conditions see them so too)"),
        variant: z.string().optional().describe(`${VARIANT}; only the entities that exist there, and where conditions see these values`),
      },
      annotations: READ,
    },
    guard(async ({ type, where, pack, inactive, idsOnly, limit, locale, variant }) => {
      const q: Parameters<Backend["query"]>[1] = { where: where ?? [] };
      if (pack !== undefined) q.pack = pack;
      if (inactive) q.inactive = true;
      if (locale !== undefined) q.locale = locale;
      if (variant !== undefined) q.variant = variant;
      const all = await conn.backend().query(type, q);
      const n = limit ?? LIMIT;
      const shown = idsOnly ? all.slice(0, n).map((e) => e.$id) : all.slice(0, n);
      return all.length > n ? json({ shown: `the first ${n} of ${all.length}`, entities: shown }) : json(shown);
    }),
  );

  server.registerTool(
    "schema",
    {
      title: "Read the schema",
      description: "The project's schema, as YAML: types, fields, traits, enums and validation rules.",
      annotations: READ,
    },
    guard(async () => text(await conn.backend().schemaYaml())),
  );

  server.registerTool(
    "validate",
    {
      title: "Validate",
      description: `Validation's counts of errors and warnings, and its issues, each with its sheet, cell and entity: ${LIMIT} at a time unless limit says otherwise (at most ${MAX_LIMIT}). "next", when there are more, is the offset to ask for them from. After a schema change a large project is validated in full, which can take a while: this waits for it.`,
      inputSchema: {
        level: z.enum(["error", "warning"]).optional().describe("Only errors, or only warnings"),
        sheet: z.string().optional().describe("Only issues on the sheet of this name"),
        offset: z.number().int().min(0).optional().describe("Skip this many issues (a previous answer's next)"),
        limit: z.number().int().min(0).max(MAX_LIMIT).optional().describe(`At most this many issues (default ${LIMIT})`),
      },
      annotations: READ,
    },
    guard(async ({ level, sheet, offset, limit }) => {
      const q: IssuesQuery = { limit: limit ?? LIMIT };
      if (level !== undefined) q.level = level;
      if (sheet !== undefined) q.sheet = sheet;
      if (offset !== undefined) q.offset = offset;
      return json(await conn.backend().validate(q));
    }),
  );

  server.registerTool(
    "patch",
    {
      title: "Edit entities",
      description:
        "Apply patches, all or nothing, as one change: set fields, create, comment out, uncomment, delete or move entities, set a singleton's fields, make, rename, move, order and delete packs and sheets, and run wizards. Values are checked as the cells would be read; a bad one refuses the whole call.",
      inputSchema: { patches: z.array(PATCH).min(1) },
      annotations: EDIT,
    },
    guard(async ({ patches }) => {
      const b = conn.backend();
      return wrote(b, await b.patch(patches as Patch[]), `Applied ${plural(patches.length, "patch", "patches")}.`);
    }),
  );

  server.registerTool(
    "wizard_guide",
    {
      title: "How to write wizards",
      description: "The YAML for the schema's wizards section, with every option: read it before writing or changing a wizard.",
      annotations: READ,
    },
    guard(async () => text(WIZARD_GUIDE)),
  );

  server.registerTool(
    "wizard_preview",
    {
      title: "Preview a wizard",
      description: "What running a wizard with these parameters would make: packs, sheets, entities and where, and the issues it would add. Changes nothing; a wizard that can't run says why.",
      inputSchema: {
        wizard: z.string(),
        params: z.record(z.string(), z.unknown()).optional(),
        cursor: z.object({ sheet: z.string(), pack: z.string().optional(), row: z.number().int().positive() }).optional(),
      },
      annotations: READ,
    },
    guard(async ({ wizard, params, cursor }) => json(await conn.backend().previewWizard(wizard, params ?? {}, cursor && { sheet: cursor.sheet, row: cursor.row, ...(cursor.pack !== undefined ? { pack: cursor.pack } : {}) }))),
  );

  server.registerTool(
    "move_preview",
    {
      title: "Preview moving entities",
      description:
        "What moving entities to another pack would do: where each goes, refs in them the pack couldn't reach (needs: move those along too), refs to them that wouldn't reach them there (breaks), formulas that can't follow, and the issues it would add. Changes nothing.",
      inputSchema: {
        ids: z.array(ENTITY).min(1).describe("The entities to move: IDs, or { id, type } where types share the ID"),
        pack: z.string(),
        sheet: z.string().optional(),
      },
      annotations: READ,
    },
    guard(async ({ ids, pack, sheet }) => json(await conn.backend().previewMove(ids, pack, sheet))),
  );

  server.registerTool(
    "refs",
    {
      title: "Find references",
      description:
        "Where an entity is defined and everywhere it's used: refs in other entities' fields (owner and field) and formulas that read it, each with its sheet and cell. Check it before renaming, deleting or moving an entity.",
      inputSchema: { id: z.string(), type: z.string().optional().describe("The entity's type, when entities of several types share the ID") },
      annotations: READ,
    },
    guard(async ({ id, type }) => json(await conn.backend().refs(id, type))),
  );

  server.registerTool(
    "variants",
    {
      title: "List the variants' dimensions",
      description:
        "Each dimension (locale, platform, clientVersion…) and its values: whether each is active or deprecated (with its retire-after date, and due: past it), how many overrides name it, how many entities exist only there, and for a locale its translations done, stale and missing; the values retired; how many variants the export writes and how many distinct files each pack comes to.",
      inputSchema: {},
      annotations: READ,
    },
    guard(async () => json(await conn.backend().variants())),
  );

  server.registerTool(
    "experiments",
    {
      title: "List the experiments",
      description:
        "Each experiment (§15.6): its state (draft, live, or archived: kept running for good after its good side was promoted), its arms besides control with how many entities each changes, adds and removes, and the errors and warnings on them (overlaps with other live experiments among them).",
      inputSchema: {},
      annotations: READ,
    },
    guard(async () => json(await conn.backend().experiments())),
  );

  server.registerTool(
    "archive_preview",
    {
      title: "Preview archiving an experiment",
      description:
        "What patch's archiveExperiment would do: the sides kept running for good and what each changes, entities moved to packs, and blocks, the fields no other experiment can change while it stands. Changes nothing: show it to the user before archiving.",
      inputSchema: { experiment: z.string(), winner: z.string() },
      annotations: READ,
    },
    guard(async ({ experiment, winner }) => json(await conn.backend().previewArchive(experiment, winner))),
  );

  server.registerTool(
    "variants_preview",
    {
      title: "Preview retiring a value",
      description:
        "What retiring a dimension's value would do (patch's retireVariantValue): override columns removed or folded into others, conditions rewritten, entities deleted, rows removed or rewritten, formulas that would read #REF!, and the issues it would add. Changes nothing: show it to the user before retiring.",
      inputSchema: { dimension: z.string(), value: z.string() },
      annotations: READ,
    },
    guard(async ({ dimension, value }) => json(await conn.backend().previewRetire(dimension, value))),
  );

  server.registerTool(
    "suggest_moves",
    {
      title: "Suggest moves down the tree",
      description:
        "Entities used only from a pack below theirs, which could move down to it (an entity marked $keepHere is left out). Move one with patch's moveEntities, after move_preview.",
      inputSchema: { pack: z.string().optional().describe("Only entities in this pack and the packs below it") },
      annotations: READ,
    },
    guard(async ({ pack }) => json(await conn.backend().suggestMoves(pack))),
  );

  server.registerTool(
    "apply_schema",
    {
      title: "Change the schema",
      description:
        "Replace the schema with this YAML, as one change: types, rules and wizards (see wizard_guide). Renames are found and carried into the data. Removing a field that has data needs force; its cells become scratch. Changing the schema needs a Developer.",
      inputSchema: { yaml: z.string().describe("The whole schema, edited from what the schema tool gave"), force: z.boolean().optional() },
      annotations: EDIT,
    },
    guard(async ({ yaml, force }) => {
      const b = conn.backend();
      const c = await b.applySchema(yaml, force === true);
      if (!c.changed) return text("The schema is unchanged.");
      const r = await wrote(b, c, "Schema updated.");
      const more: string[] = [];
      if (c.scratch.length) more.push(`Cells of removed fields, scratch now: ${c.scratch.map((a) => `${a.sheet}!${a.cell}`).join(", ")}`);
      if (c.rules.length) more.push(`Rules that mention an old name, left as they are: ${c.rules.join(", ")}`);
      for (const n of c.notes) more.push(`Note: ${n}.`);
      return more.length ? text(`${(r.content[0] as { text: string }).text}\n${more.join("\n")}`) : r;
    }),
  );

  if (conn.remote) {
    const remote = conn.remote.bind(conn);
    const current = async () => {
      const r = remote();
      return { ...r, task: await r.client.json<TaskJson | null>("GET", `/api/branches/${enc(r.branch)}/tasks/current`) };
    };

    server.registerTool(
      "task_status",
      {
        title: "The current task",
        description: "The user's current task on the branch, which edits go into: its changes, how far behind the branch it is, conflicts, and validation counts.",
        annotations: READ,
      },
      guard(async () => {
        const { client, branch, task } = await current();
        if (!task) return text(`There's no current task on ${branch} yet: the first edit starts one.`);
        return json(await client.json("GET", `/api/tasks/${task.id}`));
      }),
    );

    for (const which of ["undo", "redo"] as const) {
      server.registerTool(
        which,
        {
          title: which === "undo" ? "Undo" : "Redo",
          description: which === "undo" ? "Take back the last change in the current task (yours or the user's)." : "Make the last undone change in the current task again.",
          annotations: EDIT,
        },
        guard(async () => {
          const { client, branch, task } = await current();
          if (!task) return text(`There's no current task on ${branch}: nothing to ${which}.`);
          const r = await client.json<{ done: boolean; task: TaskJson }>("POST", `/api/tasks/${task.id}/${which}`);
          return text(r.done ? `${which === "undo" ? "Undid" : "Redid"} a change in task ${task.id}: ${plural(r.task.changes, "change")} now.` : `Nothing to ${which} in task ${task.id}.`);
        }),
      );
    }

    const brief = (t: TaskJson, current: number | undefined) => ({ id: t.id, name: t.name, owner: t.owner, state: t.state, changes: t.changes, ...(t.id === current ? { current: true } : {}) });
    const switchTo = (name: string) => {
      const { saved } = conn.switchBranch!(name);
      return saved ? `Now on branch ${name}, for the sapwood command too.` : `Now on branch ${name} here (the sapwood command keeps its own).`;
    };

    server.registerTool(
      "task_list",
      {
        title: "Tasks",
        description: "The open tasks on the branch, everyone's, with the user's current one marked.",
        inputSchema: { all: z.boolean().optional().describe("Landed and abandoned tasks too") },
        annotations: READ,
      },
      guard(async ({ all }) => {
        const { client, branch, task } = await current();
        const list = await client.json<TaskJson[]>("GET", `/api/branches/${enc(branch)}/tasks${all ? "" : "?state=open"}`);
        return json({ branch, tasks: list.map((t) => brief(t, task?.id)) });
      }),
    );

    server.registerTool(
      "task_new",
      {
        title: "Start a task",
        description: "Start a new task on the branch, from its head. It becomes the user's current task there, so later edits (theirs too) go into it. Only when the user asks.",
        inputSchema: { name: z.string().optional().describe("What the task is for") },
        annotations: EDIT,
      },
      guard(async ({ name }) => {
        const { client, branch } = remote();
        const t = await client.json<TaskJson>("POST", `/api/branches/${enc(branch)}/tasks`, name ? { name } : {});
        return text(`Started task ${t.id} on ${branch}; it's the current task there now.`);
      }),
    );

    server.registerTool(
      "task_switch",
      {
        title: "Switch tasks",
        description: "Make another open task of the user's their current one, so edits go into it. A task on another branch switches the branch too. Only when the user asks.",
        inputSchema: { id: z.number().int().positive().describe("The task's number") },
        annotations: EDIT,
      },
      guard(async ({ id }) => {
        const { client, branch } = remote();
        const t = await client.json<TaskJson>("POST", `/api/tasks/${id}/switch`);
        const lines = [`Task ${t.id} is now the current task on ${t.branch}.`];
        if (t.branch !== branch) lines.push(switchTo(t.branch));
        return text(lines.join("\n"));
      }),
    );

    server.registerTool(
      "task_name",
      {
        title: "Name the task",
        description: "Name the current task: what it's for.",
        inputSchema: { name: z.string() },
        annotations: EDIT,
      },
      guard(async ({ name }) => {
        const { client, branch, task } = await current();
        if (!task) return text(`There's no current task on ${branch} to name: the first edit starts one, or task_new.`);
        await client.json("PATCH", `/api/tasks/${task.id}`, { name });
        return text(`Named task ${task.id}.`);
      }),
    );

    interface BranchJson {
      name: string;
      head: string;
      parent: string | null;
      archived: boolean;
    }

    server.registerTool(
      "branch_list",
      {
        title: "Branches",
        description: "The branches, each with its parent, and the one being worked on marked.",
        annotations: READ,
      },
      guard(async () => {
        const { client, branch } = remote();
        const list = await client.json<BranchJson[]>("GET", "/api/branches");
        return json(list.map((b) => ({ name: b.name, parent: b.parent, head: b.head.slice(0, 8), ...(b.name === branch ? { current: true } : {}) })));
      }),
    );

    server.registerTool(
      "branch_create",
      {
        title: "Create a branch",
        description: "Create a branch from another's head (default: the current branch). Only when the user asks.",
        inputSchema: {
          name: z.string(),
          from: z.string().optional(),
          switch: z.boolean().optional().describe("Work on the new branch from now on"),
        },
        annotations: EDIT,
      },
      guard(async ({ name, from, switch: go }) => {
        const { client, branch } = remote();
        await client.json("POST", "/api/branches", { name, from: from ?? branch });
        const lines = [`Created branch ${name} from ${from ?? branch}.`];
        if (go) lines.push(switchTo(name));
        return text(lines.join("\n"));
      }),
    );

    server.registerTool(
      "branch_switch",
      {
        title: "Switch branches",
        description: "Work on another branch from now on: reads and edits go to the user's current task there. Only when the user asks.",
        inputSchema: { name: z.string() },
        annotations: EDIT,
      },
      guard(async ({ name }) => {
        const { client } = remote();
        const b = await client.json<BranchJson>("GET", `/api/branches/${enc(name)}`);
        if (b.archived) return { ...text(`Branch ${name} is discarded.`), isError: true };
        return text(switchTo(name));
      }),
    );

    server.registerTool(
      "log",
      {
        title: "History",
        description: "The branch's commits, newest first: ID, time, author and message.",
        inputSchema: { branch: z.string().optional().describe("Default: the branch edits go to"), count: z.number().int().positive().max(200).optional() },
        annotations: READ,
      },
      guard(async ({ branch, count }) => {
        const r = remote();
        return json(await r.client.json("GET", `/api/branches/${enc(branch ?? r.branch)}/commits?limit=${count ?? 20}`));
      }),
    );
  }

  return server;
}
