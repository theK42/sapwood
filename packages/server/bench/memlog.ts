// Loaded into a server the load test starts (node --import): every second, a line of its memory
// and of how long its event loop was held up, to the file SAPWOOD_MEMLOG names.

import { appendFileSync } from "node:fs";
import { monitorEventLoopDelay } from "node:perf_hooks";

const file = process.env.SAPWOOD_MEMLOG;
if (file) {
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  setInterval(() => {
    const m = process.memoryUsage();
    appendFileSync(file, JSON.stringify({ t: Date.now(), heap: m.heapUsed, rss: m.rss, lagMax: delay.max / 1e6, lagP99: delay.percentile(99) / 1e6 }) + "\n");
    delay.reset();
  }, 1000).unref();
}

// SAPWOOD_PROFILE=<file>:<seconds>: a CPU profile of the server's first so many seconds, written to the file.
const profile = process.env.SAPWOOD_PROFILE;
if (profile) {
  const at = profile.lastIndexOf(":");
  const { Session } = await import("node:inspector");
  const { writeFileSync } = await import("node:fs");
  const session = new Session();
  session.connect();
  session.post("Profiler.enable", () => session.post("Profiler.start"));
  setTimeout(() => session.post("Profiler.stop", (err, r) => !err && writeFileSync(profile.slice(0, at), JSON.stringify(r.profile))), Number(profile.slice(at + 1)) * 1000).unref();
}
