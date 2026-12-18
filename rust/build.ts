// Builds the Rust core: its Node binding, put at rust/sapwood.node, its WebAssembly for the web
// app, put at rust/sapwood.wasm, and the debug command line.
//
//   npm run rust            (needs Rust: https://rustup.rs)
//   npm run rust:web        the WebAssembly alone, which the web app's build and tests need
//                           (and WebAssembly's target: rustup target add wasm32-unknown-unknown)

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const here = import.meta.dirname;
const exe = process.platform === "win32" ? "cargo.exe" : "cargo";
const own = join(homedir(), ".cargo", "bin", exe); // rustup's, if it isn't on the PATH yet
const cargo = existsSync(own) ? own : exe;

if (!process.argv.includes("--web")) {
  execFileSync(cargo, ["build", "--release", "--workspace", "--exclude", "sapwood-wasm"], { cwd: here, stdio: "inherit" });
  const lib = { win32: "sapwood_node.dll", darwin: "libsapwood_node.dylib" }[process.platform as string] ?? "libsapwood_node.so";
  copyFileSync(join(here, "target", "release", lib), join(here, "sapwood.node"));
  console.log("Built rust/sapwood.node");
}

try {
  execFileSync(cargo, ["build", "--profile", "web", "-p", "sapwood-wasm", "--target", "wasm32-unknown-unknown"], { cwd: here, stdio: "inherit" });
} catch {
  throw new Error("WebAssembly's build failed: is its target installed? rustup target add wasm32-unknown-unknown");
}
copyFileSync(join(here, "target", "wasm32-unknown-unknown", "web", "sapwood_wasm.wasm"), join(here, "sapwood.wasm"));
console.log("Built rust/sapwood.wasm");
