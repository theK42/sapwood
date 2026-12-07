// Loaded into a server the load test starts (node --import): every second, a line of its memory
// how long its event loop was held up, and the garbage collector's pauses that second (minor: the young
// objects; major: all of them), to the file SAPWOOD_MEMLOG names.

import { appendFileSync } from "node:fs";
import { monitorEventLoopDelay, PerformanceObserver } from "node:perf_hooks";

const file = process.env.SAPWOOD_MEMLOG;
if (file) {
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  let minor = 0, major = 0, gcMax = 0;
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      // kind 1 is a scavenge of the young objects; 2, 4 and 8 are the full collector's steps.
      if ((e.detail as { kind?: number } | undefined)?.kind === 1) minor += e.duration;
      else major += e.duration;
      gcMax = Math.max(gcMax, e.duration);
    }
  }).observe({ entryTypes: ["gc"] });
  setInterval(() => {
    const m = process.memoryUsage();
    appendFileSync(file, JSON.stringify({ t: Date.now(), heap: m.heapUsed, rss: m.rss, lagMax: delay.max / 1e6, lagP99: delay.percentile(99) / 1e6, minor, major, gcMax }) + "\n");
    delay.reset();
    minor = major = gcMax = 0;
  }, 1000).unref();
}

// SAPWOOD_PROFILE=<file>:<seconds>: a CPU profile of the server's first so many seconds, written to the file,
// or until a file of its name and ".stop" appears (the load test makes one at its end).
const profile = process.env.SAPWOOD_PROFILE;
if (profile) {
  const at = profile.lastIndexOf(":");
  const { Session } = await import("node:inspector");
  const { writeFileSync, existsSync } = await import("node:fs");
  const session = new Session();
  session.connect();
  session.post("Profiler.enable", () => session.post("Profiler.start"));
  const file = profile.slice(0, at);
  let done = false;
  const stop = () => {
    if (done) return;
    done = true;
    session.post("Profiler.stop", (err, r) => !err && writeFileSync(file, JSON.stringify(r.profile)));
  };
  setTimeout(stop, Number(profile.slice(at + 1)) * 1000).unref();
  const poll = setInterval(() => existsSync(file + ".stop") && (clearInterval(poll), stop()), 1000);
  poll.unref();
}
