// Builds the Rust core: its Node binding, put at rust/sapwood.node, and the debug command line.
//
//   npm run rust            (needs Rust: https://rustup.rs)

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const here = import.meta.dirname;
const exe = process.platform === "win32" ? "cargo.exe" : "cargo";
const own = join(homedir(), ".cargo", "bin", exe); // rustup's, if it isn't on the PATH yet
execFileSync(existsSync(own) ? own : exe, ["build", "--release", "--workspace"], { cwd: here, stdio: "inherit" });
const lib = { win32: "sapwood_node.dll", darwin: "libsapwood_node.dylib" }[process.platform as string] ?? "libsapwood_node.so";
copyFileSync(join(here, "target", "release", lib), join(here, "sapwood.node"));
console.log("Built rust/sapwood.node");
