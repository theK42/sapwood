// Checks the npm package as someone would get it: builds and packs it (build.ts), installs the
// tarball into an empty folder, with the Rust core's package for this machine, and runs each
// command from there. Exits non-zero on the first thing that doesn't work.
//
//   node check.ts           packs, installs and checks, then removes the folder
//   node check.ts --keep    keeps the folder, to look around in

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hostTarget, makePackage, packageOf } from "./native.ts";

const pkg = fileURLToPath(new URL(".", import.meta.url));
const keep = process.argv.includes("--keep");
const { version } = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")) as { version: string };
const serverInfo = `"serverInfo":{"name":"sapwood","version":"${version}"}`;
const tmp = mkdtempSync(join(tmpdir(), "sapwood-check-"));
const app = join(tmp, "app");
const proj = join(app, "project");
const children: ChildProcess[] = [];

function step(what: string) {
  console.log(`\n== ${what}`);
}

function sh(cmd: string, cwd: string): string {
  const r = spawnSync(cmd, { cwd, shell: true, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${cmd} failed (${r.status}):\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
}

function check(ok: unknown, what: string) {
  if (!ok) throw new Error(`Check failed: ${what}`);
  console.log(`ok: ${what}`);
}

/** Runs one of the package's commands, as installed, through npm's own shim in node_modules/.bin. */
function run(bin: string, args: string, cwd = proj): string {
  return sh(`npx --no-install ${bin} ${args}`, cwd);
}

/** Starts a command that keeps running, by its script under node (so it can be stopped on every OS). */
function start(bin: string, args: string[], cwd = proj): ChildProcess {
  const manifest = JSON.parse(readFileSync(join(app, "node_modules/@thek42/sapwood/package.json"), "utf8")) as { bin: Record<string, string> };
  const script = join(app, "node_modules/@thek42/sapwood", manifest.bin[bin]!);
  const child = spawn(process.execPath, [script, ...args], { cwd, stdio: "pipe" });
  children.push(child);
  return child;
}

/** Waits for a line of a child's output to match. */
function waitFor(child: ChildProcess, stream: "stdout" | "stderr", match: RegExp, ms = 20000): Promise<string> {
  return new Promise((ok, fail) => {
    let text = "";
    const timer = setTimeout(() => fail(new Error(`Timed out waiting for ${match} in:\n${text}`)), ms);
    child[stream]!.on("data", (d: Buffer) => {
      text += d.toString();
      const m = text.match(match);
      if (m) {
        clearTimeout(timer);
        ok(m[0]);
      }
    });
    child.on("exit", (code) => fail(new Error(`Exited (${code}) before ${match}:\n${text}`)));
  });
}

try {
  step("Pack");
  const built = spawnSync(process.execPath, [join(pkg, "build.ts")], { stdio: "inherit" });
  if (built.status !== 0) throw new Error("build.ts failed");
  sh(`npm pack --pack-destination "${tmp}"`, join(pkg, "out"));
  const tarball = readdirSync(tmp).find((f) => f.endsWith(".tgz"));
  check(tarball, `packed ${tarball}`);

  // The Rust core's package for this machine, from the binding built here (npm run rust), as
  // CI makes each platform's (native.ts).
  const native = makePackage(join(pkg, "../../rust/sapwood.node"), join(tmp, "native"));
  check(existsSync(native), `packed ${packageOf(hostTarget())}`);

  step("Install into an empty folder");
  mkdirSync(proj, { recursive: true });
  sh("npm init -y", app);
  // First without the Rust core's package: what that says.
  sh(`npm install --no-audit --no-fund --omit=optional "${join(tmp, tarball!)}"`, app);
  const none = spawnSync("npx --no-install sapwood init --sample", { cwd: proj, shell: true, encoding: "utf8" });
  check(none.status !== 0 && none.stderr.includes(`${packageOf(hostTarget())}) isn't installed`), "without the Rust core's package, says it isn't installed");
  sh(`npm install --no-audit --no-fund "${native}"`, app);
  check(existsSync(join(app, "node_modules", packageOf(hostTarget()), "sapwood.node")), "the Rust core's package is installed");
  check(!existsSync(join(app, "node_modules/@thek42/sapwood/dist/sapwood.node")), "the Rust core isn't in Sapwood's own package");
  for (const bin of ["sapwood", "sapwood-server", "sapwood-mcp"]) {
    check(existsSync(join(app, "node_modules/.bin", bin)), `${bin} is linked`);
    check(run(bin, "--version", app).trim() === version, `${bin} --version gives ${version}`);
  }
  const installed = join(app, "node_modules/@thek42/sapwood/dist");
  cpSync(join(installed, "sample"), proj, { recursive: true });

  step("sapwood, on a project file");
  run("sapwood", "init --schema schema.yaml --from project.yaml");
  check(existsSync(join(proj, "sapwood.json")), "init made sapwood.json");
  run("sapwood", "validate");
  check(run("sapwood", "query Projectile").includes("\"$type\""), "query lists entities");
  run("sapwood", "export --out out");
  check(existsSync(join(proj, "out")) && readdirSync(join(proj, "out")).length > 0, "export wrote files");
  const sampled = join(app, "sampled");
  mkdirSync(sampled);
  check(run("sapwood", "init --sample", sampled).includes("38 entities, 0 errors"), "init --sample starts the KRBSG sample");

  step("sapwood-mcp, over stdio");
  const mcp = start("sapwood-mcp", ["--project", "sapwood.json"]);
  const initialized = waitFor(mcp, "stdout", /"serverInfo":\{[^}]*\}/);
  const listed = waitFor(mcp, "stdout", /\{"result":\{"tools":\[.*"id":2\}/);
  const send = (m: object) => mcp.stdin!.write(JSON.stringify(m) + "\n");
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "check", version: "0" } } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  check((await initialized) === serverInfo, `initialize gives version ${version}`);
  check((await listed).includes("\"query\""), "tools/list includes query");
  mcp.kill();

  step("sapwood-server");
  const db = "--db server.sqlite";
  run("sapwood-server", `init --admin checker --sample ${db}`);
  const token = run("sapwood-server", `token checker --name check ${db}`).trim().split(/\r?\n/).pop()!;
  check(token.length > 10, "token made");
  const port = 20000 + Math.floor(Math.random() * 20000);
  const server = start("sapwood-server", ["serve", "--port", String(port), "--host", "127.0.0.1", "--db", "server.sqlite"]);
  const webLine = await waitFor(server, "stdout", /The web app (is on|isn't built)[^\n]*/);
  check(webLine.startsWith("The web app is on"), `serve found the web app: ${webLine}`);
  const base = `http://127.0.0.1:${port}`;
  const page = await fetch(`${base}/`);
  check(page.ok && (await page.text()).includes("<div id=\"root\""), "GET / serves the web app");
  const me = await fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${token}` } });
  check(me.ok && ((await me.json()) as { login?: string }).login === "checker", "GET /api/me with the token");
  const init = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "check", version: "0" } } }),
  });
  check(init.ok && (await init.text()).includes(serverInfo), `POST /mcp initializes, with version ${version}`);
  server.kill();

  console.log("\nThe package works.");
} catch (e) {
  console.error(`\n${(e as Error).message}`);
  process.exitCode = 1;
} finally {
  for (const c of children) c.kill();
  if (keep) console.log(`Kept ${tmp}`);
  else rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
