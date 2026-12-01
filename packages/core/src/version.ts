// Sapwood's version: the npm package's (packages/sapwood/package.json), put in by its build
// (packages/sapwood/build.ts) in place of __SAPWOOD_VERSION__. Run from the source, it's "dev".

declare const __SAPWOOD_VERSION__: string | undefined;

export const SAPWOOD_VERSION: string = typeof __SAPWOOD_VERSION__ === "string" ? __SAPWOOD_VERSION__ : "dev";
