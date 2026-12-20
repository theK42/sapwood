// Publishes Sapwood to npm (`npm run release`): first the Rust core's package for each platform,
// as CI built and tested them for this commit (the native job's artifacts, native.ts), then
// @thek42/sapwood itself, built here (build.ts, into out/), which depends on them at its
// version. Needs the GitHub CLI (gh) and npm signed in; npm asks for its second factor as it
// publishes.
//
//   node release.ts             publishes
//   node release.ts --dry-run   everything but publishing: npm publish --dry-run
//
// The commit must be pushed and CI must have passed on it. A package already published at this
// version is skipped, so a release that stopped part way can be run again.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { packageOf, sapwoodManifest, TARGETS } from "./native.ts";

const pkg = fileURLToPath(new URL(".", import.meta.url));
const root = join(pkg, "../..");
const dry = process.argv.includes("--dry-run");

function out(cmd: string, cwd = root): string {
  const r = spawnSync(cmd, { cwd, shell: true, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${cmd} failed (${r.status}):\n${r.stdout}\n${r.stderr}`);
  return r.stdout.trim();
}
/** Runs a command where its prompts (npm's second factor) reach the terminal. */
function run(cmd: string, cwd = root): void {
  const r = spawnSync(cmd, { cwd, shell: true, stdio: "inherit" });
  if (r.status !== 0) throw new Error(`${cmd} failed (${r.status})`);
}
function published(name: string, version: string): boolean {
  return spawnSync(`npm view ${name}@${version} version`, { shell: true, encoding: "utf8" }).stdout.trim() === version;
}

const { version } = sapwoodManifest();
if (out("git status --porcelain --untracked-files=no") !== "") throw new Error("There are uncommitted changes");
const sha = out("git rev-parse HEAD");

const runs = JSON.parse(out(`gh run list --workflow ci.yml --commit ${sha} --json databaseId,status,conclusion`)) as {
  databaseId: number;
  status: string;
  conclusion: string;
}[];
const passed = runs.find((r) => r.status === "completed" && r.conclusion === "success");
if (!passed) {
  const state = runs.length === 0 ? "no CI run (is it pushed?)" : runs.map((r) => r.conclusion || r.status).join(", ");
  throw new Error(`CI hasn't passed on ${sha.slice(0, 7)}: ${state}`);
}

const dir = mkdtempSync(join(tmpdir(), "sapwood-release-"));
try {
  console.log(`The Rust core's packages from CI run ${passed.databaseId}`);
  run(`gh run download ${passed.databaseId} --pattern "native-*" --dir "${dir}"`);
  const tarballs = new Map<string, string>();
  for (const target of Object.keys(TARGETS)) {
    const folder = join(dir, `native-${target}`);
    const name = packageOf(target);
    const file = `${name.slice(1).replace("/", "-")}-${version}.tgz`;
    if (!readdirSync(folder).includes(file)) throw new Error(`CI's native-${target} has no ${file}: ${readdirSync(folder).join(", ")}`);
    tarballs.set(name, join(folder, file));
  }

  const flags = `--access public${dry ? " --dry-run" : ""}`;
  for (const [name, file] of tarballs) {
    if (published(name, version)) console.log(`${name}@${version} is already published`);
    else run(`npm publish "${file}" ${flags}`);
  }
  if (published("@thek42/sapwood", version)) console.log(`@thek42/sapwood@${version} is already published`);
  else {
    run(`node "${join(pkg, "build.ts")}"`);
    run(`npm publish ${flags}`, join(pkg, "out"));
  }
  console.log(dry ? "Dry run: nothing published" : `Published Sapwood ${version}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
