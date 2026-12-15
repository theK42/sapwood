# The Rust core: plan

Status (2026-12-14): step 0 is done and says go on ([S4](spikes/S4-rust-core.md)). Next: step 1.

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
| formula.js and jStat, behind the long tail of functions | Ported function by function; a project using one not yet ported is refused by name, never worked out wrongly |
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

**1. The document and ops:** document lines, the cell store, the schema model, ops with their inverses, rebase and reconcile.

**2. The formula engine:** a compact form for formulas that can't be shared (S4), parsing, references, recalculation, the function library, saved values.

**3. The project and validation:** layouts, entities, refs, overrides, experiments, rules.

**4. Reads, and the first use.** Search, rows, forms, queries, export. The server can then keep a Rust copy of each branch's head beside the TypeScript one, fed the same ops, and answer reads from it off the main thread. Off by default, with a setting to answer from both and log any difference: real use becomes a test. Until step 5 it costs the memory of both.

**5. Writes.** Patches, schema changes, wizards, moves, landing. The server drops the TypeScript project: this is where memory falls.

**6. The CLI, MCP and the web,** and the TypeScript core is removed.

Cell search can't come sooner than step 2: it finds computed values as well as text, so it needs the engine.

## Shipping it

- **Server, CLI and MCP:** a native module, built for Windows, macOS and Linux (x64 and ARM) in CI, each an optional npm package, so `npx sapwood` still compiles nothing. The Docker image builds its own.
- **Working on Sapwood** will need Rust installed from step 4 on.
- **The web** holds projects under 25k rows in the browser, with core. At step 6 it either runs the same crate as WebAssembly, or always reads through the server. The spike's figures favour WebAssembly: 189 KB gzipped for its part of the core, and quicker than TypeScript at 20k rows. DESIGN §12.2 decided against WebAssembly as a goal in itself; here it would only be how the browser runs the one core.

## Meanwhile

Until step 6, a change to core's behaviour is made in TypeScript, and then in Rust if that part is ported. Large new features in core are best landed before step 3, or held until step 5.
