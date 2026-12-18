// The Rust core for the web app's tests: its WebAssembly, from the file `npm run rust` builds.
import { readFileSync } from "node:fs";
import { wasmCoreSync } from "@thek42/sapwood-core/wasm";
import { coreFrom, loadCore } from "./core.ts";

coreFrom(() => Promise.resolve(wasmCoreSync(readFileSync(new URL("../../../rust/sapwood.wasm", import.meta.url)))));
await loadCore();
