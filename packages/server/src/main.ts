#!/usr/bin/env node
import { mainAdmin } from "./admin.ts";

await mainAdmin(process.argv.slice(2), {
  cwd: process.cwd(),
  env: process.env,
  out: (l) => console.log(l),
  err: (l) => console.error(l),
});
