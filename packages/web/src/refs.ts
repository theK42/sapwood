// Find references and go to definition, as the web app shows them (DESIGN §9.2): which IDs a
// cell names, and where an ID is defined and used, by position, for jumping to. The Rust
// core works them out, here for a project held whole, on the server for one read through it.

export type { PlaceJson as Place, RefItemJson as RefItem } from "@thek42/sapwood-core";
