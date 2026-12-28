import { describe, expect, test } from "bun:test";

import {
  budgetFor,
  checkBudgets,
  FILE_MEASUREMENTS,
  KIB,
  lowRoomSummary,
  PAGE_GRAPHS,
  pageFiles,
  pageKeys,
  type Manifest,
} from "./web-bundle-budget";

const manifest: Manifest = {
  "index.html": {
    file: "assets/index.js",
    isEntry: true,
    imports: ["_shared.js"],
    css: ["assets/index.css"],
  },
  "_shared.js": { file: "assets/shared.js" },
  "src/routes/console/shell.tsx": { file: "assets/shell.js", imports: ["_shared.js", "_chat.js"] },
  "_chat.js": { file: "assets/chat.js", imports: ["_shared.js"] },
};

function measuredPages(scale = 1) {
  return new Map(
    PAGE_GRAPHS.map((page) => [
      page.name,
      {
        raw: Math.round(page.measured.raw * scale),
        gzip: Math.round(page.measured.gzip * scale),
        files: page.measured.files,
      },
    ]),
  );
}

const files = {
  firstLoadFileGzip: FILE_MEASUREMENTS.firstLoadFileGzip,
  lazyChunk: { raw: FILE_MEASUREMENTS.lazyChunkRaw, gzip: FILE_MEASUREMENTS.lazyChunkGzip },
  cssGzip: FILE_MEASUREMENTS.cssGzip,
};

describe("web bundle budget", () => {
  test("a budget is the measurement plus max(1%, 8 KiB), in whole KiB", () => {
    expect(budgetFor(100 * KIB)).toBe(108 * KIB);
    expect(budgetFor(100 * KIB + 1)).toBe(109 * KIB);
    expect(budgetFor(2_270_275)).toBe(2240 * KIB);
    expect(() => budgetFor(-1)).toThrow();
  });

  test("a page's graph follows static imports from the entry and its routes", () => {
    expect([...pageKeys(manifest, [])].sort()).toEqual(["_shared.js", "index.html"]);
    const consoleKeys = pageKeys(manifest, ["src/routes/console/shell.tsx"]);
    expect([...pageFiles(manifest, consoleKeys)].sort()).toEqual([
      "assets/chat.js",
      "assets/index.css",
      "assets/index.js",
      "assets/shared.js",
      "assets/shell.js",
      "index.html",
    ]);
    expect(() => pageKeys(manifest, ["src/routes/missing.tsx"])).toThrow("no route");
  });

  test("the measured build passes and the pre-round-19 build fails", () => {
    expect(checkBudgets({ pages: measuredPages(), ...files })).toEqual([]);
    // Main before this change: the first load carried YAML and the Console
    // carried the chat.
    const before = measuredPages();
    const firstLoad = PAGE_GRAPHS[0]!.measured;
    before.set("first load", {
      raw: firstLoad.raw + 39_249,
      gzip: firstLoad.gzip + 10_610,
      files: 53,
    });
    before.set("Console opened directly", { raw: 4_662_994, gzip: 1_349_443, files: 106 });
    const failures = checkBudgets({ pages: before, ...files });
    expect(failures.some((line) => line.startsWith("first load raw bytes"))).toBe(true);
    expect(failures.some((line) => line.startsWith("first load gzip bytes"))).toBe(true);
    expect(failures.some((line) => line.startsWith("Console opened directly raw bytes"))).toBe(
      true,
    );
    expect(failures.some((line) => line.startsWith("Console opened directly files"))).toBe(true);
  });

  test("2% growth on any page fails", () => {
    const failures = checkBudgets({ pages: measuredPages(1.02), ...files });
    expect(failures.filter((line) => line.includes("raw bytes"))).toHaveLength(PAGE_GRAPHS.length);
  });

  test("a build close to a limit is reported without failing", () => {
    expect(lowRoomSummary({ pages: measuredPages(), ...files })).toBeNull();
    const limit = budgetFor(FILE_MEASUREMENTS.firstLoadFileGzip);
    const near = (room: number) => ({
      pages: measuredPages(),
      ...files,
      firstLoadFileGzip: limit - room,
    });
    expect(lowRoomSummary(near(2 * KIB + 1))).toBeNull();
    expect(checkBudgets(near(512))).toEqual([]);
    expect(lowRoomSummary(near(512))).toContain(
      `| largest first-load file gzip | ${((limit - 512) / KIB).toFixed(1)} KiB | ${limit / KIB}.0 KiB | 0.5 KiB |`,
    );
    const pages = measuredPages();
    const first = PAGE_GRAPHS[0]!;
    pages.set(first.name, { ...first.measured, files: first.measured.files + 3 });
    expect(lowRoomSummary({ pages, ...files })).toContain(
      `| first load files | ${first.measured.files + 3} | ${first.measured.files + 3} | 0 |`,
    );
  });

  test("every page the eager-graph check gates has a byte budget with the same routes", async () => {
    const config = await Bun.file(new URL("../apps/web/vite.config.ts", import.meta.url)).text();
    const directRoutes = config.slice(config.indexOf("directRoutes"));
    const gated = [...directRoutes.matchAll(/name: "([^"]+)",\s*routes: \[([^\]]*)\]/g)].map(
      (match) => ({
        name: match[1]!,
        routes: [...match[2]!.matchAll(/"([^"]+)"/g)].map((route) => route[1]!),
      }),
    );
    expect(gated.length).toBeGreaterThanOrEqual(5);
    for (const page of gated) {
      const budget = PAGE_GRAPHS.find((graph) => graph.name === page.name);
      expect(budget?.routes).toEqual(page.routes);
    }
  });
});
