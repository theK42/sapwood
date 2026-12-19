// The Rust core's Node binding, as npm packages: one for each platform, each an optional
// dependency of @thek42/sapwood, of which npm installs the one for the machine it's on, so
// installing Sapwood compiles nothing (docs/rust-core.md, shipping). CI builds the binding on
// each platform and makes its package with this; the release publishes them before Sapwood.
//
//   node native.ts <binding> <folder>             the package for this machine, from its binding
//   node native.ts <binding> <folder> <target>    the same, refused unless this machine is target
//
// It's put in <folder>/<target>, and packed there (npm pack) into <folder>.

import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { nativePackage } from "@thek42/sapwood-core/node";

const pkg = fileURLToPath(new URL(".", import.meta.url));

/** The platforms a binding is built for, by the end of its package's name, with what npm picks it by. */
export const TARGETS: Record<string, { os: string; cpu: string; libc?: string }> = {
  "win32-x64": { os: "win32", cpu: "x64" },
  "win32-arm64": { os: "win32", cpu: "arm64" },
  "darwin-x64": { os: "darwin", cpu: "x64" },
  "darwin-arm64": { os: "darwin", cpu: "arm64" },
  "linux-x64-gnu": { os: "linux", cpu: "x64", libc: "glibc" },
  "linux-arm64-gnu": { os: "linux", cpu: "arm64", libc: "glibc" },
};

/** The platform package's name for a target. */
export function packageOf(target: string): string {
  const t = TARGETS[target];
  if (!t) throw new Error(`No target ${target}: ${Object.keys(TARGETS).join(", ")}`);
  return nativePackage(t.os, t.cpu, t.libc !== undefined && t.libc !== "glibc");
}

/** This machine's target. */
export function hostTarget(): string {
  const name = nativePackage();
  const target = Object.keys(TARGETS).find((t) => packageOf(t) === name);
  if (!target) throw new Error(`No binding is built for this platform (${name})`);
  return target;
}

/** Sapwood's package.json, as in the workspace: its version is each platform package's too. */
export function sapwoodManifest(): { version: string } & Record<string, unknown> {
  return JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
}

/** The optional dependencies Sapwood's published package.json has: every target's package, at its version. */
export function expectedOptional(version: string): Record<string, string> {
  return Object.fromEntries(Object.keys(TARGETS).map((t) => [packageOf(t), version]));
}

/** Makes a target's package from a binding, in folder/target, and packs it into folder: the tarball's path. */
export function makePackage(binding: string, folder: string, target = hostTarget()): string {
  const { version } = sapwoodManifest();
  const name = packageOf(target);
  const { os, cpu, libc } = TARGETS[target]!;
  const dir = join(resolve(folder), target);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  copyFileSync(binding, join(dir, "sapwood.node"));
  copyFileSync(join(pkg, "../../LICENSE"), join(dir, "LICENSE"));
  writeFileSync(
    join(dir, "README.md"),
    `# ${name}\n\nThe Rust core of [Sapwood](https://github.com/theK42/sapwood) for ${os} on ${cpu}${libc ? ` (${libc})` : ""}, as a Node binding. It's installed with \`@thek42/sapwood\`, which loads it; there's no need to install it on its own.\n`,
  );
  const manifest = {
    name,
    version,
    license: "MIT",
    description: `The Rust core of Sapwood for ${os}-${cpu}${libc ? ` (${libc})` : ""}: installed with @thek42/sapwood.`,
    homepage: "https://github.com/theK42/sapwood#readme",
    repository: { type: "git", url: "git+https://github.com/theK42/sapwood.git" },
    os: [os],
    cpu: [cpu],
    ...(libc ? { libc: [libc] } : {}),
    main: "sapwood.node",
    files: ["sapwood.node"],
    engines: { node: ">=24" },
  };
  writeFileSync(join(dir, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
  const r = spawnSync(`npm pack --pack-destination "${resolve(folder)}"`, { cwd: dir, shell: true, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`npm pack failed for ${name}:\n${r.stdout}\n${r.stderr}`);
  return join(resolve(folder), r.stdout.trim().split(/\r?\n/).pop()!);
}

if (process.argv[1] && basename(process.argv[1]) === "native.ts") {
  const [binding, folder, target] = process.argv.slice(2);
  if (!binding || !folder) {
    console.error("node native.ts <binding> <folder> [target]");
    process.exit(2);
  }
  if (target !== undefined && target !== hostTarget()) {
    console.error(`This machine is ${hostTarget()}, not ${target}`);
    process.exit(1);
  }
  console.log(`Packed ${makePackage(binding, folder, target)}`);
}
