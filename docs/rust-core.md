# The Rust core: plan

Status (2026-12-16): steps 0 ([S4](spikes/S4-rust-core.md)) to 4 are done. A server run from the repository can have Rust answer its reads of branches, or check them ([step 4](#step-4-reads-and-the-first-use)); it's off by default, and not in the packages or the image yet. Next: step 5, writes.

## Why

The load test at 2M rows works at the busy hour, but at twice that pace one thread is full:

- Searching cells is about half the busy time, and nearly all the stretches over a second.
- Garbage collection is 15 to 46 s of a 10-minute run, depending on how Node is tuned.
- Everything waits on one mutable project: a read can't run beside an edit, and a JavaScript heap can't be shared between threads.

Rust removes the collector and lets many threads read one project. It doesn't by itself make any algorithm better. What's slow because of how it's worked out is fixed in either language.

## What it has to be

- **The same behaviour.** The TypeScript core is the specification, quirks included, until the last step. A fault found on the way is fixed there first, then ported.
- **Versions, not one mutable project.** A project's cells, values and validation results are kept in shared, copy-on-write chunks, as `CellStore` keeps cells now. The writer makes the next version; a reader holds the version it started with, on any thread, and never waits. Open tasks can then be versions of their own, rather than one project taken back and forth between them. Only the writer needs the formula dependency graph.
- **Requests in, JSON out.** Callers never hold Rust objects cell by cell: crossing between JavaScript and Rust per cell would cost more than it saves. The boundary is the `Sapwood` API (DESIGN §9.4), which the server mostly keeps to already; its 30 or so uses of `project`, `wb` and `engine` directly become API calls first, in TypeScript.
- **No I/O and no need of threads** in the core crate, so that it can also be compiled to WebAssembly. Threads belong to the Node binding.
- **JavaScript stays around it:** the server, CLI, MCP, web, export plugins, and reading and writing the schema's YAML (Rust takes the parsed schema).
- **Legible to agents.** The crate has a debug command line from the start: load a project, print a cell, its formula, what it reads and who reads it, run a query, and compare with the TypeScript core.

## How it's shown to be the same

1. **The same tests.** The binding gives the same `Sapwood` API, so the API tests run against both cores.
2. **The two compared.** Random projects and edits go to both, and the document, every value, every issue, the inverse ops and the export's bytes must match. The property tests already make such edits.
3. **IronCalc** stays the third opinion on formula functions.
4. **The generated 2M-row project and KRBSG,** compared whole at each step.

Where a match is likeliest to fail, each needing a decision or a port of its own:

| JavaScript has | In Rust |
|---|---|
| Numbers as text: shortest form, `toPrecision`, `toFixed` | Written to JavaScript's rules, tested against it on random numbers |
| Text lengths and positions in UTF-16 units (`LEN`, `MID`, `FIND`) | Counted the same way, with a quick path for ASCII |
| Regular expressions, in schemas' `idPattern`, JSON schemas' `pattern`, and formulas | An ECMAScript engine, not Rust's usual one, which differs |
| `sin`, `pow`, `exp` and the like, which may differ in the last digit | One library for native and WebAssembly. Differences in the last digits are listed, and accepted or not, as they'd show in exports |
| formula.js and jStat, behind the long tail of functions | jStat ported. formula.js is gone from the TypeScript core too ([below](#formulajs-is-gone)) |
| `localeCompare`, in search's ties | A fixed order, changed in TypeScript first |

## Steps

Core is about 27,000 lines of TypeScript besides its tests. The order follows what depends on what, and the product runs on TypeScript until a step says otherwise.

**0. Spike: is it worth it?** **Done: yes** ([S4](spikes/S4-rust-core.md): a sixth of the memory, ready 10 times as fast, searches in about 80 ms. It missed on a letter nearly every cell holds, 315 ms, and on memory when no formula can be shared, 40%). Throwaway, with a written result as S1 to S3 had. The generated project at 2M rows, 20% formulas: read the document into a Rust store, and parse, bind and evaluate a small set of functions over it. Then search all its cells through the Node binding, on another thread, while edits go on. Measured against TypeScript on the same machine:

| | Go on if |
|---|---|
| Memory for the document and formulas | a third of TypeScript's, or less |
| Reading and calculating it all | 3 times as fast, or better |
| A cell search | under 300 ms, and the server isn't held up |
| An edit during a search | doesn't wait |
| The same crate as WebAssembly | runs, with its size and speed recorded |

If it misses these, the write-up says why, and worker threads in JavaScript are looked at again.

**1. The document and ops:** document lines, the cell store, the schema model, ops with their inverses, rebase and reconcile. **Done** ([below](#step-1-the-document-and-ops)).

**2. The formula engine:** a compact form for formulas that can't be shared (S4), parsing, references, recalculation, the function library, saved values. **Done** ([below](#step-2-the-formula-engine)).

**3. The project and validation:** layouts, entities, refs, overrides, experiments, rules. **Done** ([below](#step-3-the-project-and-validation)).

**4. Reads, and the first use.** Search, rows, forms, queries, export. The server can then keep a Rust copy of each branch's head beside the TypeScript one, fed the same ops, and answer reads from it off the main thread. Off by default, with a setting to answer from both and log any difference: real use becomes a test. Until step 5 it costs the memory of both. **Done** ([below](#step-4-reads-and-the-first-use)).

**5. Writes.** Patches, schema changes, wizards, moves, landing. The server drops the TypeScript project: this is where memory falls. **Done** ([below](#step-5-writes)).

**6. The CLI, MCP and the web,** and the TypeScript core is removed. In this order, each compared with TypeScript while it's still there:

1. **What's left on the server.** A new project from `project.yaml` or the rows form, built in Rust. Export plugins run on what the Rust core gives them (the files before any transform, and where each entity's row is), not on a TypeScript project. Old snapshots read without one.
2. **The CLI and MCP:** a local `sapwood.json` is held by the Rust core through the Node binding, as the server holds projects. MCP comes with it: it works through the CLI's backends.
3. **The web:** the same crate as WebAssembly, behind the same requests, for projects held in the browser (under 25k rows). The web stops holding a TypeScript `Project` for its outline: it reads the outline as JSON, from the server or from the WebAssembly core.
4. **The TypeScript core removed:** `Project`, the formula engine, validation and the `Sapwood` class. Core keeps what's around it: types, schema YAML, translators' files, export plugins, the facade. Its API tests run on the Rust core; the comparisons with TypeScript end, and the random edits check the Rust core against its own invariants instead.
5. **Shipping:** the Node binding built for Windows, macOS and Linux (x64 and ARM) in CI, as optional npm packages; the WebAssembly in the web build; the Docker image building its own. Publishing waits for the word, as releases do. **Done**, but for running in CI and publishing ([below](#step-6-the-cli-mcp-and-the-web)).

Cell search can't come sooner than step 2: it finds computed values as well as text, so it needs the engine.

## Step 1: the document and ops

`rust/` holds three crates: `core`, `node` (the binding) and `cli` (the debug command line).

```
npm run rust                                        # build all three; needs Rust (rustup.rs)
npx vitest run packages/core/src/testing/rust.test.ts   # the two cores on random edits; RUNS=40000 for longer
node --expose-gc --max-old-space-size=20000 packages/core/bench/rust.bench.ts 2000000
rust/target/release/sapwood-rust                    # look into a document, apply ops, compare two
```

Without Rust the tests are skipped. CI builds it and runs them all, on Linux.

**Compared with TypeScript:** every kind of op, applied and refused, with the same messages; inverses; rebases with every kind of conflict, settled at random; reconcile; KRBSG with every entity, type and field renamed; and the generated project at 2M rows (16M cells, 20% formulas). All the same, the documents' lines byte for byte. On that project, with 12 threads, beside TypeScript on the same machine:

| | TypeScript | Rust |
|---|---|---|
| Read the document | 18.3 s | 3.5 s |
| Memory for it | 1,574 MB | 472 MB |
| 5,000 edits | 2.3 s | 78 ms |
| Insert 100,000 rows | 1.1 s | 77 ms |
| Rename an ID | 1.9 s | 0.6 s |
| Rebase 3,000 edits over 3,000 | 57.5 s | 2.0 s |
| Reconcile | 176 s | 2.9 s |

One run of each. Rust's times include reading the ops from JSON and writing the inverse.

**Faults this found in the TypeScript core,** fixed there too:

- Removing a data sheet's column A or B (undoing its insert) while others came after it could not be undone. It's refused now; with every column after them they still go, and come back.
- Rebase crashed when one side discarded an experiment, the other changed a sheet of one of its arms, and the change was kept. The experiment, or its arm, comes back now.
- Reconcile, which restoring a branch to an earlier commit uses, looked through a sheet's whole row order for every row.

**Differences that stay,** as they say nothing about the document:

- The order in which a list of cells, formats or row flags comes, where TypeScript gives the order they happened to be written in. So too the order of cell conflicts, and which of several full cells a refused purge names.
- Equal formats with their keys in another order: TypeScript writes them all as the first it saw, Rust each as given.
- The wording of JSON errors.

**Limits of its own:**

- JSON nested more than 10,000 deep is refused, with room on the stack for all that's allowed.
- **Text with half a surrogate pair** (broken UTF-16, which JavaScript strings can hold and UTF-8 can't) becomes U+FFFD, "�", on the way in, in both cores (core's `text.ts`).

**Left for later steps:** the schema's own issues, and overrides (`field@condition`) in the resolved schema (both done in step 3); history, schema differences and change checks (`history.ts`, `schemaDiff.ts`, `check.ts`), with the reads and writes that use them.

**Agents** get the command line, whose output is JSON. The crates have no MCP server of their own: they aren't a program, and Sapwood's MCP server will run on them.

## Step 2: the formula engine

In `rust/core/src/formula/`: the parser and its compact form (`parse.rs`, `bind.rs`), recalculation, spills, references and saved values (`engine.rs`), evaluation (`cx.rs`), and all 479 functions. It's the engine alone: entities and layouts are in it as far as formulas read them, and the rest of the project is step 3.

```
npx vitest run packages/core/src/testing/rust           # all comparisons; RUNS=20000 for longer, FN=SUM,MAP for some functions
node --expose-gc --max-old-space-size=20000 packages/core/bench/rust.engine.bench.ts 2000000
rust/target/release/sapwood-rust value DOC SHEET ROW COL   # a cell's value, its formula, what that reads and who reads the cell
rust/target/release/sapwood-rust eval DOC '=ENTITY("sword").damage * 2'
```

`values` gives rows as worked out, and `formulas` counts a project's formulas and errors.

**Compared with TypeScript:**

- **Formulas as text:** parsed, bound and written back, with the same messages for those that don't read.
- **Every function,** on 4,800 random calls each, with arguments of the kinds it takes and of those it doesn't.
- **Projects edited at random,** by every kind of op, with formulas chosen to run into each other: spills, cycles, IDs that are formulas, deleted and returning sheets. Every value, error message, date or duration, and spill must match: after each edit, as worked out from nothing, and as restored from saved values. 120,000 projects of 12 edits each, without a difference.
- **KRBSG,** and the generated project at 2M rows, whole, and after edits.

On that project, with 12 threads, beside TypeScript on the same machine (one run of each):

| | TypeScript | Rust |
|---|---|---|
| Work out every formula | 29.3 s | 6.3 s |
| Memory, with the document | 4,320 MB | 1,225 MB |
| 1,000 edits, one by one | 32 ms | 28 ms |
| 1,000 edits at once | 23 ms | 12 ms |
| Delete 1,000 rows | 222 ms | 4 ms |

TypeScript's first row includes what else a project builds. Rust works formulas out on one thread so far.

**Saved values don't pay in Rust:** reading them back takes 9.6 s, more than working everything out. They're ported, so that a project saved by one core opens in the other, but a server on Rust wouldn't need them.

### formula.js is gone

Comparing with formula.js meant porting it, and it was wrong too often to be worth that. So the 215 functions that came from it are now written in Sapwood's TypeScript core, to Excel's documentation, and then ported. [excel.test.ts](../packages/core/src/formula/excel.test.ts) has Excel's documented examples, and IronCalc checks them as before. jStat's distributions are still used.

Some of what it gave was plainly wrong: the database functions (`DSUM`…) read their tables sideways, `SORT` sorted numbers as text, `T.TEST` ignored its tails and type, `BITAND` stopped at 32 bits, `SUBSTITUTE` ignored which instance, `CONVERT` had no temperatures, `TEXTJOIN` dropped 0 and FALSE, and small probabilities came out as 0.

### Faults this found in the TypeScript core

Fixed there too, with tests in [growth.test.ts](../packages/core/src/project/growth.test.ts) and excel.test.ts. `VALUES_VERSION` is 2, so values saved before are worked out again.

- **A sheet couldn't be removed** while a formula on another sheet read a range of it. And once the removal was undone, formulas reading ranges of it stayed `#REF!`.
- **Values that were different once the project was opened again:**
  - after typing past a sheet's end, for formulas reading whole columns, and arrays waiting for room;
  - `ENTITIES()` after sheets were put in another order;
  - `FORMULATEXT` after a sheet was renamed or rows moved;
  - an entity whose ID turned out to be on a cycle, which could still be found;
  - dates typed in a field whose type changed between text and another kind;
  - whether an ID may depend on `ENTITY()`, after the types or the formula it read changed.
- **False or missed cycles:** a list spilled over a type was on a cycle with a pack below that read it. A range read by a formula inside it was shared with others, which then missed that they were on a cycle. A formula that ended on one left its spilled cells behind.
- **Arrays in each other's way** could differ by the order they were worked out in. Less does now; which of two arrays wanting the same cells gets them is still whichever came first.
- `MAP` and `LOOKUP` gave `#N/A` for a blank cell. Dates before year 100 were read as 1900s. `IPMT` and `PPMT` lost their digits at high rates.
- **Formulas that could hang or crash the server:** very deep nesting (now at most 250 deep), `TEXT` with a fraction of many digits, and functions asked for billions of steps.

### Differences that stay

- `x^y` differs in the last digit about once in 3,000, and `SIN` and `COS` of angles past 823,549 about once in 1,000. V8's `pow` is the platform's own, so TypeScript differs between machines too.
- Half a surrogate pair made by a function (`LEFT("😀", 1)`) is U+FFFD.
- Of several cells in an array's way, the one an error names.

### Still to settle

**Naming a row far past a sheet's end** (`=CO9999999`) makes the sheet that long, in both cores: at 10 million rows, the most allowed, that takes gigabytes. A lower limit past the end would do, but an import may name rows of a sheet it hasn't read yet.

## Step 3: the project and validation

In `rust/core/src/project/`: rows read as entities and singletons (`read.rs`, `values.rs`), conditions and overrides (`condition.rs`, `overrides.rs`), validation (`validate.rs`, `json_schema.rs`), and where an ID is used (`refs.rs`). The schema's own issues are in `schema_issues.rs`.

```
npx vitest run packages/core/src/testing/rust.project.test.ts   # RUNS=20000 for longer
node --expose-gc --max-old-space-size=20000 packages/core/bench/rust.project.bench.ts 2000000
rust/target/release/sapwood-rust validate DOC [CODE]        # what's wrong
rust/target/release/sapwood-rust entity DOC ID [TYPE]       # an entity as read; also: entities, refs, layout
```

**What's kept between edits** is a small record of each row (its type, its ID, the IDs it refers to) and the issues found. Entities themselves aren't kept: a row is read again when it's wanted. Edits are followed as in TypeScript: the rows they reach are read again, with the entities sharing or referring to their IDs.

**Compared with TypeScript,** in order and to the letter:

- **Every issue, every entity and field as read, and the references to an ID,** on projects edited at random: after edits, and as read from nothing. The schema has every kind of field and constraint, dimensions, translations, overrides, experiments, automatic IDs and rules, and is edited too. Every code validation has comes up. 60,000 projects of 8 rounds of edits each, without a difference.
- **The schema's issues,** on 40,000 schemas with much wrong with them, which between them reach every message.
- **KRBSG,** and the generated project at 2M rows, whole and after edits.

On that project, with 12 threads, beside TypeScript on the same machine (one run of each):

| | TypeScript | Rust |
|---|---|---|
| Validate in full, formulas worked out | 21.4 s | 2.8 s |
| 2,000 cells changed at once, then validated | 189 ms | 68 ms |
| Delete 1,000 rows, then validate | 248 ms | 17 ms |
| Make a field required, then validate | 443 ms | 120 ms |
| Rename a sheet, then validate | 24.9 s | 2.9 s |
| Change an ID, then validate | 1 ms | 7 ms |

An ID's change is slower because nothing lists who refers to an ID: all the records are looked through, on every thread. Validation's records take about 750 MB more in the process, as measured just after making them, which counts what making them used.

**Saved checks** (`savedChecks`, `restoreChecks`) aren't ported, as validating in full takes less than 3 s.

**Faults this found in the TypeScript core,** fixed there too, with tests in validate.test.ts and validate.kept.test.ts:

- Once sheets or packs were put in another order, formulas no longer saw experiments' arms, until the project was opened again.
- Issues that stayed as they were until then, or said something else afterwards: on an arm's sheet whose columns came or went; about overrides in two rows that clash, which named a row by its number; about a type's own `idScope`; and where a message named one of several entities.
- A regular expression that can't be read in a field's `pattern`, and a formula's number past any date, stopped validation altogether.
- A number as a datetime's `min` or `max` was compared as if it were a date. It limits nothing now.
- The settings could be renamed as if they were a type.

**Differences that stay:** the wording of what's wrong with a regular expression, which is V8's.

Validation's records are in copy-on-write chunks since step 4, as readers need them.

## Step 4: reads, and the first use

In `rust/core/src/project/`: a version to read (`version.rs`), and its reads (`view.rs`, `search.rs`, `form.rs`, `entities.rs`, `api.rs`, `filter.rs`, `variants.rs`, `export.rs`), each asked for by name with a JSON object (`reads.rs`, which lists them). `readByName` in core answers the same names (`api/reads.ts`). In the server, `rustreads.ts`.

```
npx vitest run packages/server/src/rustreads.test.ts
SAPWOOD_RUST_READS=on npx vitest run packages/server/src/http.test.ts    # or check: every read of a branch, by Rust or by both
node --expose-gc --max-old-space-size=20000 packages/core/bench/rust.reads.bench.ts 2000000
node packages/server/bench/load.ts run DIR --rust check                  # or on
rust/target/release/sapwood-rust read DOC NAME [ARGS]                    # any read; help lists them
rust/target/release/sapwood-rust export DOC DIR
```

**To use it,** build it (`npm run rust`) and start the server with `--rust on` or `--rust check` (or `$SAPWOOD_RUST_READS`):

- **`on`:** Rust answers reads at branches' heads, on other threads. While it first reads a branch, when it fails, and for what it can't answer, TypeScript does.
- **`check`:** TypeScript answers, and Rust is asked the same afterwards. Differences go to the server's log, and to `GET /api/rust` (an Admin's), with the read, its arguments, and both answers where they part.

**How it works.** The writer makes versions: a version shares every chunk that hasn't changed with the one before, and any number of threads read it while the writer goes on. The server has a copy of each branch read, at most four besides the root, let go when idle. A copy starts from the branch's last snapshot and applies each commit's ops, one step at a time. A read waits until the copy has the commits landed before it was asked, so nobody misses their own landing. Rust always validates before giving a version, so it never answers "validating".

**Left in TypeScript,** for step 5: reads at tasks and at past commits, previews, the variants and experiments pages, an entity in an arm, translations' files, and exports through plugins. The server so still holds its own project of a branch that's written to.

**Compared with TypeScript:**

- **Every read,** the same JSON but for the order of its keys, and the export, byte for byte, on projects edited at random (as in step 3): after edits, and as read from nothing. 16,000 projects of 8 rounds of edits each, without a difference.
- **KRBSG,** and the generated project at 2M rows, whole and after edits.
- **The server's tests** of its HTTP API, with Rust answering and checking.
- **The load test** (below), checking.

On the project at 2M rows, beside TypeScript on the same machine (one run of each):

| | TypeScript | Rust |
|---|---|---|
| Export, 636 MB | 29.6 s | 2.2 s |
| Search cells for text there's none of, first and again | 4.4 s, 1.4 s | 0.33 s, 0.33 s |
| Search cells for one that many hold | 5.9 s | 0.65 s |
| A form | 37 to 47 ms | 0.1 ms |
| References to an ID | 36 to 47 ms | 12 ms |
| 100 rows | 1 to 4 ms | 1 to 2 ms |
| Search, for a start many IDs share, first and again | 370 ms, 129 ms | 390 ms, 368 ms |
| ID suggestions | 7 to 9 ms | 115 ms |
| A commit of one cell applied, validated and a version made | 0.3 ms | 0.3 ms |
| A commit of 2,000 cells | 181 ms | 168 ms |

The server's thread wasn't held up more than 17 ms by any of it. While a commit was applied, a form read from the version before took 0.1 ms, and 3.4 ms at most, while every formula was worked out again after a sheet's renaming (3.8 s).

ID suggestions and search by ID look through all the records, where TypeScript keeps each sheet's IDs as one text. They don't hold anything up, but it's worth keeping the same in Rust if step 5 makes pickers feel slow.

**The load test** at 2M rows, a team of 49 at twice the busy hour's pace, 5 minutes each (one run of each, so the slowest requests vary by chance):

| | Off, p50 | p99 | On, p50 | p99 |
|---|---|---|---|---|
| Search cells, at the head | 1.8 s | 6.0 s | 0.44 s | 4.0 s |
| Query a small type | 332 ms | 2.8 s | 30 ms | 1.1 s |
| References | 38 ms | 360 ms | 14 ms | 493 ms |
| Search names | 8 ms | 971 ms | 2 ms | 1.2 s |
| An entity | 1 ms | 613 ms | 1 ms | 1.1 s |
| Edit a cell, in a task | 6 ms | 1.1 s | 6 ms | 507 ms |
| The server's thread held up, at most | 1.7 s | | 1.0 s | |
| Memory in use, at most | 9.3 GB | | 14.1 GB | |

Typical reads of a branch are quicker, but the slowest ones aren't: every request still passes through Node's thread, which tasks' work holds up. That's step 5's to fix. With `--rust check`, 872 reads were compared in the same 5 minutes and none differed (the rest asked of a head that moved on first, or while a copy was being read, aren't compared).

The first such run was worse with Rust on (an entity's p99 6.9 s): reads waited behind a branch's copy being opened, as they shared its threads. So a writer has threads of its own, half as many, and what's asked for starts on others at once (`lines.rs`); the server opens one copy at a time. While a copy of the 2M rows was read (15 s), searches by name took 64 ms at most.

**Faults this found in the TypeScript core,** fixed there too, with tests:

- Reading a document lost its packs' order where one had been moved under a pack that comes after it.
- Search and ID suggestions missed an entity that exists only where a condition holds, and one on a sheet with only override rows of its type.
- An invalid export gave a text field whose default is a list as `TRUE`.
- Half a surrogate pair in a text was kept in TypeScript, and can't be in Rust: it becomes U+FFFD as it comes in. Search ordered names by the machine's language.

**Differences that stay:** the wording of what's wrong with a regular expression; the order an outline lists deleted columns in; and where many entities share an ID, which of them suggestions show past the first several.

## Step 5: writes

In `rust/core/src/project/write/`: a writer (`mod.rs`) that makes every change the API makes, each by name with a JSON object (`calls.rs` lists them: patches, raw ops, undo and redo, the schema, previews, translators' files), and gives back the ops, their inverse and its report, or a refusal, as Sapwood does. Beside it, what history and landing need of a document: the keys a commit touches, the commits that changed an entity or a cell, and the diff a commit's page shows (`history.rs`, `project/diff.rs`). In core, `api/served.ts`: what a server uses of a project (`Served`), which Sapwood is, and `RustSapwood`, the Rust core's project behind the same methods. In the server, `core.ts`: documents (`State`) and projects of either core, which the repo holds without minding which.

```
npx vitest run packages/core/src/testing/rust.writes.test.ts       # RUNS=8000 QUICK=1 for a long run
SAPWOOD_CORE=rust npx vitest run packages/server                    # the server's tests, the Rust core holding the projects
node packages/server/bench/load.ts run DIR --rust on
rust/target/release/sapwood-rust call DOC NAME [ARGS] [OUT]         # any change or preview; help lists them
```

**To use it,** start the server with `--rust on`: the Rust core holds every project, at heads, tasks and past commits, and reads them off Node's thread. `--rust check` is as in step 4. What's left to TypeScript in the server is what has no Rust in it: reading YAML (a schema's text is read in JavaScript and given to Rust as JSON), translators' CSV and XLIFF files both ways, and exports through plugins, which run on a TypeScript project made for them.

**Compared with TypeScript:**

- **Every change,** on projects edited at random: ten calls each, any patch, op, schema change, preview, undo or redo, with the same ops, inverse and report, or the same refusal, and the same document after; reads of the project between; and at the end, its history: the keys each step touched, the steps that changed entities and cells, and the diffs. Long runs found the faults below, one at a time; once they were fixed, a run of 9 minutes (about 4,000 projects) found no difference.
- **The server's tests,** all of them, with the Rust core holding the projects; those of TypeScript's own machinery (validation in the background, saved values, step 4's copies) are skipped.

**Faults this found in the TypeScript core,** fixed there too, with tests:

- A formula set through the API, or read from rows, didn't make the cells it names past a sheet's end.
- Archiving an experiment lost an arm's own translation where the winner had changed the same one.
- A translator's file wasn't previewed where a sheet had no column for its locale yet.
- Moving an array's row was offered its own pack.
- A diff didn't show an entity given an ID where it had none, or the other way round.
- Writing the type of a row on a sheet of one column made a second column in the workbook, not in the document, so the next column made there skipped an ID.

**And in the Rust core,** where TypeScript was right: confirming an arm's override, a duration read by name from a type with no rows, a schema's rule an op had left without its `=`, and a preview that changed the schema and back, which must leave it as it was, its keys in their order.

**The load test** at 2M rows, a team of 49, with the Rust core holding the projects: at twice the busy hour's pace for 5 minutes, beside step 4's runs at the same pace (one run of each).

| | TypeScript, p50 | p99 | Step 4, Rust reads, p50 | p99 | Step 5, `--rust on`, p50 | p99 |
|---|---|---|---|---|---|---|
| Search cells, at the head | 1.8 s | 6.0 s | 0.44 s | 4.0 s | 221 ms | 247 ms |
| Query a small type | 332 ms | 2.8 s | 30 ms | 1.1 s | 21 ms | 33 ms |
| References | 38 ms | 360 ms | 14 ms | 493 ms | 13 ms | 187 ms |
| Search names | 8 ms | 971 ms | 2 ms | 1.2 s | 4 ms | 168 ms |
| An entity | 1 ms | 613 ms | 1 ms | 1.1 s | 2 ms | 55 ms |
| Edit a cell, in a task | 6 ms | 1.1 s | 6 ms | 507 ms | 5 ms | 66 ms |
| The server's thread held up, at most | 1.7 s | | 1.0 s | | 237 ms | |
| Memory in use, at most | 9.3 GB | | 14.1 GB | | 2.8 GB | |

No request failed, and the server's thread was never held up for a second. Its JavaScript heap stayed at 1.1 GB, collected in 0.3 s over the 5 minutes (TypeScript's took 46 s in 10). At the busy hour's own pace for 10 minutes it was the same: held up 239 ms at most, 2.8 GB. Reading the 2M rows and validating them when the server starts takes 12 to 13 s, as it did.

## Step 6: the CLI, MCP and the web

**1. What was left on the server.** New projects are built in Rust (`project/load.rs`): from a definition, as `project.yaml` has it, and from the rows form, a line at a time. The schema's YAML and `project.yaml` are read in JavaScript and given to Rust as JSON (`rustProjectDoc` and `rustRowsDoc` in core's `api/served.ts`). Export plugins run in JavaScript over the export as the Rust core writes it without them (`export/transform.ts`): each pack's file is read back and transformed, and the files, their hashes and the manifests are written again, as they'd have been. The Rust core gives what plugins read besides the files: where each entity's row is (the `exportRows` read). TypeScript's export runs its plugins the same way now, so its plugin tests test this. `sapwood-server init`, and a container's first start, build the project in Rust where it's built.

**2. The CLI and MCP.** A local `sapwood.json` is read, held and saved by the Rust core where it's built (`$SAPWOOD_CORE=typescript` for this one), through the same backend; MCP works through it, so it's on Rust too.

```
npx vitest run packages/core/src/testing/rust.load.test.ts         # new projects, from definitions and the rows form
npx vitest run packages/core/src/testing/rust.plugins.test.ts      # exports that run plugins
SAPWOOD_CORE=typescript npx vitest run packages/cli packages/mcp   # the CLI and MCP on this core
```

**Compared with TypeScript:** new projects from 5,000 random definitions in each form, over two schemas (the sample's, and one with dimensions, locales, structs and arrays), and the 200k-row generated project in the rows form: the same documents, or the same refusal. Exports with plugins on 150 randomly edited projects with locales, variants and experiments, and the plugin path that replaced TypeScript's on 600, before the old one was removed: the same files. The CLI and MCP tests pass on both cores, and `init --sample` writes the same file.

**Differences that stay:** a line of the rows form that isn't JSON is refused at the same line, in words of its own (V8's are its own too).

**Speed:** building the 200k-row project from the rows form takes 2.3 s in Rust and 1.9 s in TypeScript. It's done once, when a project is imported.

**3. The web, on WebAssembly.** The same crate, built for the browser (`rust/wasm`, `npm run rust:web`, 3.7 MB and 1.2 MB as sent, compressed), behind the Node binding's classes (core's `wasm.ts`), so the browser holds a `RustSapwood` as the server does. A project held here (a head, or your task, under 25k rows) is read by the same named reads and previews the server's routes ask (`packages/web/src/local.ts`), and edited by the same patches, run here at once and then sent. The grid's own edits and the TypeScript reads went: every edit is a `sheet` patch, from either source. The page loads the core as it starts; copying and pasting formulas uses it too. A browser it doesn't load in reads every project through the server, as it does a large one. The server serves it as `application/wasm`, and the page's policy lets it be compiled (`'wasm-unsafe-eval'`). CI builds it for the web's tests and build, and the Docker image builds it in a stage of its own. What a browser has no use for isn't in it: files, threads, history and rebasing, a head moving on, the rows form.

```
npm run rust:web                                                  # rust/sapwood.wasm
SAPWOOD_WASM=1 npx vitest run packages/core/src/testing/rust.writes.test.ts   # the comparisons, on the WebAssembly
npx vitest run packages/web                                       # the web app's tests, on it
```

**Compared with TypeScript:** the write comparison (every change, read, export, on random projects) runs on the WebAssembly as on the Node binding, and so do the plugin and new-project comparisons. The web's tests compare a project held here, in WebAssembly, with the same project read through the server (a stand-in run by this core, and the real one), cell by cell and read by read. In a browser (Chromium, through the server with its policy), the core loads, compiles and answers.

**The outline's shape** (the schema, packs, sheets and layouts, without rows) is read from the document the outline read gives (`Shape`, core's `project/shape.ts`), not built as a TypeScript `Project`.

**If the core fails** partway through a call (a fault in it, or out of memory), WebAssembly stops it where it is: the page says so and must be loaded again (`WasmCoreFailed`). A Node binding catches a fault and goes on; WebAssembly can't yet.

**4. The TypeScript core removed.** `Project`, the formula engine and its function library, validation, the `Sapwood` class and the TypeScript side of `--rust` are gone, with their comparison tests and benches; the commands in the steps above record how each step was shown then. The server, the CLI and MCP need the Rust core built (`npm run rust`), and say so if it isn't. `Sapwood` is now the API's interface, which `RustSapwood` implements. Core keeps what's around the Rust core: the types, the schema's YAML, documents as lines and JSON, translators' files, export plugins, the Node and WebAssembly facades. Snapshots' saved values (`snapshot_values`) are no longer written or read; rows already there are left. The API's tests run on the Rust core (`testing/sapwood.ts`), and the TypeScript-only unit tests that had a Rust part to go to were ported to Rust's tests.

The random edits now hold the Rust core to its own invariants:

- **`testing/random.test.ts`:** random patches, previews, schema edits, raw ops, undo and redo, on a small project with most of what a schema can ask for. After each, its ops on the document before give the document after, its inverse gives the one before back, and the document reads back the same from its lines. Now and then and at the end, the project kept up reads the same as one built afresh from its document: issues, entities, references, every read, the export. At the end, undoing every change gives the first document back, and redoing them the last. It runs on the WebAssembly too, without what only a server has.
- **`testing/engine.random.test.ts`:** the engine kept up edit by edit comes to what an engine started afresh works out, cell by cell and spill by spill: every function on random arguments, random formulas, and projects edited at random.

```
npx vitest run packages/core/src/testing/random.test.ts           # RUNS=3000 QUICK=1 for a long run
SAPWOOD_WASM=1 npx vitest run packages/core/src/testing/random.test.ts
npx vitest run packages/core/src/testing/engine.random.test.ts    # RUNS=6000 -t "edited at random"
```

**Found by them:** undoing a sheet's move within its pack put it back next to the sheet it had followed, which isn't where it was when another pack's sheets were between them. A sheet's order within its pack now keeps the places its pack's sheets have among the others (`reorder`, in `apply.rs`), so its inverse is exact. The outline's validation counts by sheet came in no fixed order; they're by sheet ID now.

**Left out of them, as they are in both cores:** two formulas whose spills would land on the same cells: which spills is the one worked out first, and a project built afresh works them out in another order than the edits came in. And a formula for a row's type or ID that reads, through `ENTITIES`, the entities it makes: a loop that can settle one way kept up and another afresh.

**5. Shipping.** The npm package no longer carries a binding. The Rust core's Node binding is a package of its own for each platform, `@thek42/sapwood-<platform>` (`win32-x64`, `win32-arm64`, `darwin-x64`, `darwin-arm64`, `linux-x64-gnu`, `linux-arm64-gnu`), each one of `@thek42/sapwood`'s optional dependencies, at Sapwood's version, and npm installs only the one for the machine it's on (by `os`, `cpu` and `libc`), so installing Sapwood compiles nothing. The core is looked for beside the bundle, then where `npm run rust` builds it in a checkout, then in the platform's package (`loadRustCore`, core's `node.ts`); when there's none, the commands say which package is missing, or in a checkout to build it. There's none for Linux on musl (Alpine) yet: it says so.

- **CI** builds the binding on each platform's own runner (`native` in `ci.yml`, `npm run rust -- --node`), runs core's tests on it there, makes its package (`packages/sapwood/native.ts`) and keeps it as the run's artifact, `native-<platform>`. Linux's are built on Ubuntu 22.04, so they ask for glibc 2.35 or later; macOS's for macOS 11 or later. What's shipped has no debug information.
- **The package check** (`packages/sapwood/check.ts`) makes this machine's package from the binding built here and installs it beside Sapwood's tarball, after checking what the commands say without it.
- **Releasing** (`npm run release`, `packages/sapwood/release.ts`): for the commit checked out, pushed, with CI passed on it, it downloads that run's six packages and publishes them, then Sapwood. One already published at the version is skipped, so a release that stopped part way can be run again; `--dry-run` publishes nothing. The optional dependencies are added by the build (`packages/sapwood/build.ts`), which writes the package as published into `packages/sapwood/out`, with them at its version: a lockfile can't list packages before they're published, so the workspace's own `package.json` leaves them out (and is private, so it isn't published by mistake).
- **The web** has had its WebAssembly since sub-step 3 (Vite takes `rust/sapwood.wasm` into the build), and **the Docker image** builds the binding and the WebAssembly in a stage of its own.

Not yet shown: the six packages built in CI, until this is pushed; a release, which waits for the word.

## Shipping it

- **Server, CLI and MCP:** a native module, built for Windows, macOS and Linux (x64 and ARM) in CI, each an optional npm package, so `npx sapwood` still compiles nothing. The Docker image builds its own. Done in step 6 ([sub-step 5](#step-6-the-cli-mcp-and-the-web)).
- **Working on Sapwood** will need Rust installed from step 4 on.
- **The web** holds projects under 25k rows in the browser, with core. At step 6 it either runs the same crate as WebAssembly, or always reads through the server. The spike's figures favour WebAssembly: 189 KB gzipped for its part of the core, and quicker than TypeScript at 20k rows. DESIGN §12.2 decided against WebAssembly as a goal in itself; here it would only be how the browser runs the one core.

## Meanwhile

A change to core's behaviour is made in Rust (`rust/core`), with what the API's TypeScript types say of it, since step 6 (2026-12-18).
