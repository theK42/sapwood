import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { loadCore } from "./core.ts";
import "./app.css";

// Glide's cell editor, which it would load on the first key typed (vite.config.ts says why).
// @ts-expect-error: a path Glide doesn't export, aliased in vite.config.ts
void import("glide-overlay-editor");

// The core, as WebAssembly: a project held here runs on it, and copying and pasting formulas
// uses it. Loaded meanwhile; what needs it waits for it.
loadCore().catch((e: unknown) => console.error("The core didn't load", e));

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
