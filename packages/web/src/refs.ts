// Find references and go to definition, as the web app shows them (DESIGN §9.2): which IDs a
// cell names, and where an ID is defined and used, by position, for jumping to. Core works
// them out (api/view.ts), here for a project held whole, on the server for one read through it.

export { idsAt, placeOf, refItems as refList, type PlaceJson as Place, type RefItemJson as RefItem } from "@thek42/sapwood-core";
