import { defineConfig } from "tsup";

// One entry per package.json export: rewrite-entry-points.ts swaps each
// `./src/<name>.ts` export target to `./dist/<name>.js` at publish time.
export default defineConfig({
  entry: {
    index: "src/index.ts",
    "jobs/index": "src/jobs/index.ts",
    operator: "src/operator.ts",
    "schedules/index": "src/schedules/index.ts",
    testing: "src/testing.ts",
  },
  format: ["esm"],
  target: "es2022",
  dts: true,
  sourcemap: true,
  clean: true,
  external: [/^@opengeni\//],
});
