import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SAPWOOD_VERSION } from "./index.ts";

describe("core", () => {
  it("is version dev when run from the source", () => {
    expect(SAPWOOD_VERSION).toBe("dev");
  });

  // Core runs in the browser and on the server (DESIGN §4.2). Node types are on for the
  // tests' sake, so this keeps the library itself free of Node APIs.
  it("has no Node imports outside tests", () => {
    const dir = new URL(".", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
    // node.ts is the Node-only entry (`@thek42/sapwood-core/node`), which the browser never imports;
    // testing/rust.ts loads the Rust core's binding, for tests and benches only.
    const own = ["node.ts", join("testing", "rust.ts")];
    const files = (readdirSync(dir, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !own.includes(f));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect(readFileSync(join(dir, f), "utf8"), f).not.toMatch(/from\s+["']node:|require\(|\bprocess\./);
  });
});
