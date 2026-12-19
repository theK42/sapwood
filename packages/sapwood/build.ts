// Builds the npm package @thek42/sapwood into dist/: the three commands bundled from the
// workspace's source (core, CLI, server and MCP), with the libraries they use left as the
// package's dependencies, plus the built web app (dist/web) and the KRBSG sample (dist/sample).
//
//   node build.ts            builds the web app too
//   node build.ts --no-web   uses packages/web/dist as it is

import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "rolldown";

const pkg = fileURLToPath(new URL(".", import.meta.url));
const root = join(pkg, "../..");
const dist = join(pkg, "dist");

if (!process.argv.includes("--no-web")) {
  const r = spawnSync("npm run build:web", { cwd: root, stdio: "inherit", shell: true });
  if (r.status !== 0) process.exit(r.status ?? 1);
}
const web = join(root, "packages/web/dist");
if (!existsSync(join(web, "index.html"))) throw new Error(`No web app in ${web}: run npm run build:web`);

rmSync(dist, { recursive: true, force: true });

const { version } = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")) as { version: string };

await build({
  input: {
    "sapwood": join(pkg, "src/sapwood.ts"),
    "sapwood-server": join(pkg, "src/server.ts"),
    "sapwood-mcp": join(root, "packages/mcp/src/main.ts"),
  },
  platform: "node",
  // Our own packages are bundled; everything else (node: modules and the libraries in
  // package.json's dependencies) is imported at run time.
  external: (id) => !id.startsWith(".") && !isAbsolute(id) && !id.startsWith("@thek42/"),
  // Core's SAPWOOD_VERSION, which the MCP server gives clients.
  transform: { define: { __SAPWOOD_VERSION__: JSON.stringify(version) } },
  output: {
    dir: dist,
    format: "esm",
    entryFileNames: "[name].js",
    chunkFileNames: "chunks/[name]-[hash].js",
    sourcemap: true,
  },
});

// The web app's source maps are left out: they'd more than double the package.
cpSync(web, join(dist, "web"), { recursive: true, filter: (f) => !f.endsWith(".map") });
mkdirSync(join(dist, "sample"));
for (const f of ["schema.yaml", "project.yaml"]) copyFileSync(join(root, "packages/core/fixtures/krbsg", f), join(dist, "sample", f));
for (const f of ["README.md", "LICENSE"]) copyFileSync(join(root, f), join(pkg, f));
// The Rust core's Node binding, as built here: for this platform alone, until a binding is
// built for each in CI (docs/rust-core.md, step 6's shipping).
const binding = join(root, "rust/sapwood.node");
if (!existsSync(binding)) throw new Error("The Rust core isn't built: npm run rust");
copyFileSync(binding, join(dist, "sapwood.node"));

console.log(`Built ${dist}`);
