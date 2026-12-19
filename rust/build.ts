// Builds the Rust core: its Node binding, put at rust/sapwood.node, its WebAssembly for the web
// app, put at rust/sapwood.wasm, and the debug command line.
//
//   npm run rust            (needs Rust: https://rustup.rs)
//   npm run rust:web        the WebAssembly alone, which the web app's build and tests need
//                           (and WebAssembly's target: rustup target add wasm32-unknown-unknown)

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const here = import.meta.dirname;
const exe = process.platform === "win32" ? "cargo.exe" : "cargo";
const own = join(homedir(), ".cargo", "bin", exe); // rustup's, if it isn't on the PATH yet
const cargo = existsSync(own) ? own : exe;

/**
 * Copy a built file into place. On Windows a binding a running program has loaded can't be
 * written over, but it can be renamed: it's moved aside (to `.old`, removed by the next build
 * that can) and the new one put in its place, for programs started from now on.
 */
function put(from: string, to: string): void {
  try {
    rmSync(`${to}.old`, { force: true });
  } catch {}
  try {
    copyFileSync(from, to);
  } catch (e) {
    if ((e as { code?: string }).code !== "EBUSY" && (e as { code?: string }).code !== "EPERM") throw e;
    renameSync(to, `${to}.old`);
    copyFileSync(from, to);
    console.log(`${to} was in use: the one in use is now ${to}.old`);
  }
}

if (!process.argv.includes("--web")) {
  execFileSync(cargo, ["build", "--release", "--workspace", "--exclude", "sapwood-wasm"], { cwd: here, stdio: "inherit" });
  const lib = { win32: "sapwood_node.dll", darwin: "libsapwood_node.dylib" }[process.platform as string] ?? "libsapwood_node.so";
  put(join(here, "target", "release", lib), join(here, "sapwood.node"));
  console.log("Built rust/sapwood.node");
}

try {
  execFileSync(cargo, ["build", "--profile", "web", "-p", "sapwood-wasm", "--target", "wasm32-unknown-unknown"], { cwd: here, stdio: "inherit" });
} catch {
  throw new Error("WebAssembly's build failed: is its target installed? rustup target add wasm32-unknown-unknown");
}
put(join(here, "target", "wasm32-unknown-unknown", "web", "sapwood_wasm.wasm"), join(here, "sapwood.wasm"));
console.log("Built rust/sapwood.wasm");
