import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import viteReact from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const demoRoot = resolve(import.meta.dirname, "../demo");

/** Stable, non-watching fixture server for deterministic browser assertions. */
export default defineConfig({
  root: demoRoot,
  plugins: [viteReact(), tailwindcss()],
  server: {
    cors: true,
    hmr: false,
    watch: { ignored: ["**/*"] },
  },
  optimizeDeps: {
    // Also scan the demo index: the scroll test loads "/", whose demo app
    // imports dependencies the fixtures do not. Without it Vite found them
    // only while serving the test and re-ran its optimizer under the page
    // ("error loading dynamically imported module .vite/deps/...").
    entries: [
      resolve(demoRoot, "index.html"),
      resolve(demoRoot, "artifact-spreadsheet-scroll-fixture.tsx"),
      resolve(demoRoot, "artifact-spreadsheet-ux-fixture.tsx"),
      resolve(demoRoot, "artifact-document-newline-fixture.tsx"),
    ],
  },
});
