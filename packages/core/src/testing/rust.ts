// The Rust core for tests: its Node binding, or its WebAssembly as the web app runs it.

import { stableJson } from "../formula/content.ts";
import type { Doc } from "../ops/doc.ts";
import { docLines } from "../ops/doclines.ts";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadRustCore } from "../node.ts";
import { wasmCoreSync } from "../wasm.ts";
import type { RustCore, RustDoc } from "../rust.ts";

export type { Exported, Refusal, RustCore, RustDoc, RustEngine, RustHead, RustProject, RustReadable, RustVersion, RustWriter } from "../rust.ts";

/**
 * The Rust core, or null if it isn't built (`npm run rust`). With SAPWOOD_RUST=1, as in CI, that's
 * an error. With SAPWOOD_WASM=1, its WebAssembly (rust/sapwood.wasm), as the web app runs it:
 * what that doesn't have throws.
 */
export function loadRust(): RustCore | null {
  const rust = process.env.SAPWOOD_WASM === "1" ? wasmAtHand() : loadRustCore();
  if (!rust && process.env.SAPWOOD_RUST === "1") throw new Error("The Rust core isn't built: npm run rust");
  return rust;
}

/** The Rust core's WebAssembly, if built. */
export function wasmAtHand(): RustCore | null {
  const file = fileURLToPath(new URL("../../../../rust/sapwood.wasm", import.meta.url));
  return existsSync(file) ? wasmCoreSync(readFileSync(file)) : null;
}

/** Whether the core is the WebAssembly one: what's only for servers (history, rebasing) isn't there. */
export const isWasm = process.env.SAPWOOD_WASM === "1";

export const toRust = (rust: RustCore, doc: Doc): RustDoc => rust.Doc.fromLines([...docLines(doc)]);

/**
 * Lines as comparable text. Equal formats whose keys are in another order are one object here,
 * written as whichever came first; the Rust core keeps each as it was given.
 */
export const canonLines = (lines: Iterable<string>): string[] =>
  [...lines].map((l) => {
    const at = l.lastIndexOf(',"formats":[[');
    return at < 0 ? l : l.slice(0, at) + stableJson(JSON.parse(`{${l.slice(at + 1)}`));
  });
