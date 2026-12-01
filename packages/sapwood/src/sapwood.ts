#!/usr/bin/env node
// sapwood, as the npm package runs it: the KRBSG sample, for init --sample, is copied next to
// the bundle (dist/sample).

import { fileURLToPath } from "node:url";
import { run } from "@thek42/sapwood-cli";

process.exitCode = await run(process.argv.slice(2), {
  cwd: process.cwd(),
  out: (line) => process.stdout.write(line + "\n"),
  err: (line) => process.stderr.write(line + "\n"),
  sample: fileURLToPath(new URL("./sample/", import.meta.url)),
});
