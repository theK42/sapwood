#!/usr/bin/env node
// sapwood-server, as the npm package runs it: the web app and the KRBSG sample are copied
// next to the bundle (dist/web, dist/sample), and the MCP host is bundled with it.

import { fileURLToPath } from "node:url";
import { runAdmin } from "@thek42/sapwood-server";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

const r = runAdmin(process.argv.slice(2), {
  cwd: process.cwd(),
  env: process.env,
  out: (l) => console.log(l),
  err: (l) => console.error(l),
  files: {
    web: here("./web"),
    sample: here("./sample"),
    mcp: () => import("@thek42/sapwood-mcp/http"),
  },
});
if (typeof r === "number") process.exitCode = r;
else for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => r.close());
