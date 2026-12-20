// The Rust core, as WebAssembly (docs/rust-core.md, step 6): what a project held here runs on,
// as the server's does. It's loaded once, when first wanted; tests give it from the file.

import { wasmCore, type WasmCore } from "@thek42/sapwood-core/wasm";
import wasmUrl from "../../../rust/sapwood.wasm?url";

let from: () => Promise<WasmCore> = () => wasmCore(fetch(wasmUrl));
let loading: Promise<WasmCore> | null = null;
let loaded: WasmCore | null = null;

/** The core, loaded if it isn't yet. */
export function loadCore(): Promise<WasmCore> {
  return (loading ??= from().then(
    (c) => (loaded = c),
    (e: unknown) => {
      loading = null; // to try again
      throw e;
    },
  ));
}

/** The core, once loaded (`loadCore`): a project held here has it. */
export function core(): WasmCore {
  if (!loaded) throw new Error("The core isn't loaded yet");
  return loaded;
}

/** Where the core comes from (tests: the file, in Node). */
export function coreFrom(f: () => Promise<WasmCore>): void {
  from = f;
  loading = null;
  loaded = null;
}
