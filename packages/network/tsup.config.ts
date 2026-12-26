import { defineConfig } from "tsup";

export default defineConfig({
  entry: [
    "src/index.ts",
    "src/responses-websocket.ts",
    "src/responses-replay.ts",
    "src/stalled-read.ts",
    "src/stream-progress.ts",
    "src/azure-entra.ts",
    "src/google-service-account.ts",
  ],
  format: ["esm"],
  target: "es2022",
  dts: true,
  sourcemap: true,
  clean: true,
});
