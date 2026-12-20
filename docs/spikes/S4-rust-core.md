# Spike S4: a core in Rust

Status: **done** (2026-12-14). Code: [`spikes/s4-rust`](../../spikes/s4-rust).

## Decision

**Go on with the Rust core** ([rust-core.md](../rust-core.md)). On the generated project at 2M rows it takes about a sixth of the memory, is ready in a tenth of the time, and searches every cell in about 80 ms beside Node's thread, with the same answers as TypeScript. Two things fell short, both below: formulas that can't be shared, and a search that nearly every cell matches.

## What was built

About 1,300 lines of Rust, and a Node binding and a WebAssembly build of the same crate. It reads a document's lines, keeps its cells, works out its formulas and searches, and takes edits.

- **A chunk is 4,096 rows of a column:** a tag and 8 bytes for each cell, and the chunk's text in one block. So a cell has no object of its own, and a search reads text that lies together.
- **Versions.** Everything hangs off shared pointers. An edit copies the chunks it changes and publishes a new version; a search keeps the one it started with.
- **Shared formulas.** Formulas that differ only in their own row are kept once: 335 of them for 3.3M cells here.

## Results

2M rows, 60-odd sheets, 3,286,404 formulas. Ryzen 9 3900X (12 cores, 24 threads), 32 GB; Node 26.13.1, Rust 1.100.1. Rust on 12 threads.

| | TypeScript | Rust | Target | |
|---|---|---|---|---|
| Process memory, document and formulas | 4,813 MB | 814 MB | a third | met: 17% |
| Read it and work everything out | 44.8 s | 4.5 s | 3 times as fast | met: 10 times |
| Cell search, 15 of the 17 tried | 1.2 to 2.1 s | 69 to 128 ms | under 300 ms | met |
| … `str`, in many IDs and words | 3.5 s | 126 ms | | met |
| … `e`, in nearly every cell | 8.6 s | 315 ms | | just missed |
| Node's thread while searching | held, in slices | free | not held up | met |
| An edit during a search | waits its turn | doesn't wait | doesn't wait | met; see below |
| WebAssembly | | runs; 476 KB, 189 KB gzipped | runs | met |

**The same answers.** Every formula's value (to the bit) and text, at 20k and 2M rows, after three edits that recalculate others; each formula's text parsed and bound again gives what was stored; and 17 searches' whole results, natively and as WebAssembly.

**Edits,** with four searches always running:

| Edit | Alone, p50 / p99 | With searches, p50 / p99 |
|---|---|---|
| An item's value | 0.1 / 0.2 ms | 0.3 / 1.1 ms |
| A string | 0.4 / 0.8 ms | 0.8 / 2.3 ms |
| A character's HP, read by about 30 formulas on other sheets | 0.8 / 1.2 ms | 5 / 14 ms |

No edit waits for a search to end, but it copies each chunk it touches, and the copying competes with searches for memory. In 20 searches with an edit made during each, none saw the edit, and the next search always did.

**WebAssembly** has one thread. At 20k rows, about the most the browser holds, it's ready in 0.14 s and searches in 11 to 22 ms, with 38 MB (TypeScript in Node: 0.34 s, 13 to 76 ms). It ran at 2M rows too: 21 s, 865 MB, searches 0.7 to 1.6 s.

## What was learned

- **Use one thread per core, not two.** With 24 threads searches took about twice as long as with 12, and edits beside them were 2 to 4 times slower: scanning is bound by memory, not arithmetic.
- **Keep only what will be shown.** Gathering every match and then picking 50 made `e` take 848 ms.
- **Sharing formulas is worth a lot, and can't be counted on.** With each kept apart, as they must be when they read other rows, it takes 1,941 MB (40% of TypeScript's, past the target of a third), 9.7 s to be ready, 176 ms for a usual search and 723 ms for `e`. Formulas kept apart are plain trees of boxes here. Step 2 needs a compact form for them.
- **Smaller chunks, or text apart from values,** are worth trying in step 1, for edits that touch many chunks.

## What this doesn't show

- **The generated project suits it.** Every formula reads its own row or an entity by ID. Formulas over ranges and other sheets' cells weren't built, and the real large project has no formulas at all.
- **TypeScript does more in its 44.8 s and 4.8 GB:** layouts, formats, dates in literals, names in packs, spills. Rust will have to as well, so the gap will narrow.
- **Not touched:** validation, inserting and moving rows, schema changes, undo, rebase, export, and all but six functions (`LEN`, `ENTITY` with its fields, `IF`, `SUM`, `MIN`, `MAX`). The comparison with TypeScript says nothing about these.
- The risk named in the plan, matching the long tail of functions and last digits, is as it was: no formula here uses `sin` or `pow`.
