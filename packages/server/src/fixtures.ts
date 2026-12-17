// A small project for the server's tests, and the Rust core to read it with.

import { loadRustCore } from "@thek42/sapwood-core/node";
import type { Repo } from "./repo.ts";
import { RustReads, type RustMode } from "./rustreads.ts";

export const SCHEMA = `
types:
  Weapon:
    fields:
      damage: float
      shots: "list<ref<Ammo>>"
  Ammo: { fields: { speed: float } }
  Config:
    singleton: true
    fields: { lives: int }
`;
export const PROJECT = `
sheets:
  - name: Weapons
    layouts: { Weapon: [damage, shots] }
    rows:
      - [Weapon, w1, 10, '["a1"]']
      - [Weapon, w2, "=C1*2"]
  - name: Ammo
    rows:
      - [Ammo, a1, 900]
      - [Ammo, a2, 600]
      - [Config]
      - [.lives, 3]
`;

/**
 * The Rust core's reads for an app under test, if $SAPWOOD_RUST_READS asks for them, as CI's
 * Rust job does: `on`, it answers them all; `check`, a difference fails the test run.
 */
export function rustReads(repo: Repo): { rust?: RustReads } {
  const mode = process.env.SAPWOOD_RUST_READS as RustMode | undefined;
  if (!mode) return {};
  const core = loadRustCore();
  if (!core) throw new Error("The Rust core isn't built: npm run rust");
  const log = (line: string): void => {
    throw new Error(line);
  };
  return { rust: new RustReads(repo, { mode, core, wait: true, log }) };
}
