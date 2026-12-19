// Builds the npm package @thek42/sapwood into out/, as it's published (npm pack and npm publish
// take that folder): the three commands bundled from the workspace's source (core, CLI, server
// and MCP) into out/dist, with the libraries they use left as the package's dependencies, plus
// the built web app (dist/web) and the KRBSG sample (dist/sample). Its package.json is this
// folder's, made publishable, with the Rust core's package for each platform (native.ts) as its
// optional dependencies, at its version. They're added only here: a lockfile can't list packages
// before they're published, so the workspace's package.json doesn't have them.
//
//   node build.ts            builds the web app too
//   node build.ts --no-web   uses packages/web/dist as it is

import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "rolldown";
import { expectedOptional, sapwoodManifest } from "./native.ts";

const pkg = fileURLToPath(new URL(".", import.meta.url));
const root = join(pkg, "../..");
const out = join(pkg, "out");
const dist = join(out, "dist");

if (!process.argv.includes("--no-web")) {
  const r = spawnSync("npm run build:web", { cwd: root, stdio: "inherit", shell: true });
  if (r.status !== 0) process.exit(r.status ?? 1);
}
const web = join(root, "packages/web/dist");
if (!existsSync(join(web, "index.html"))) throw new Error(`No web app in ${web}: run npm run build:web`);

rmSync(out, { recursive: true, force: true });

const manifest = sapwoodManifest();
const { version } = manifest;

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
for (const f of ["README.md", "LICENSE"]) copyFileSync(join(root, f), join(out, f));
const { private: _, devDependencies: __, scripts: ___, ...published } = manifest;
writeFileSync(join(out, "package.json"), JSON.stringify({ ...published, files: ["dist"], optionalDependencies: expectedOptional(version) }, null, 2) + "\n");
console.log(`Built ${out}`);
