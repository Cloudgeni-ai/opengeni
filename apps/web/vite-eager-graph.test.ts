import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { build, type Plugin } from "vite";

import {
  describeEagerGraphOverflow,
  type EagerGraphChunk,
  eagerGraphPlugin,
  measureEagerGraphs,
} from "./vite-eager-graph";

const imports: Record<string, readonly string[]> = {
  "/app/main.js": ["/app/needed.js"],
  "/app/needed.js": [],
  "/app/route.js": ["/app/heavy.js", "/app/needed.js"],
  "/app/heavy.js": [],
  "/app/elsewhere.js": [],
  "/app/settings-row.js": ["/app/settings-select.js"],
  "/app/settings-select.js": [],
};
const staticImports = (id: string) => imports[id] ?? [];

describe("eager graph measurement", () => {
  test("counts loaded modules that the graph never imports", () => {
    const chunks: EagerGraphChunk[] = [
      {
        fileName: "main.js",
        isEntry: true,
        imports: ["shared.js"],
        modules: { "/app/main.js": 50 },
      },
      {
        fileName: "shared.js",
        isEntry: false,
        imports: [],
        modules: { "/app/needed.js": 20, "/app/heavy.js": 900 },
      },
      {
        fileName: "route.js",
        isEntry: false,
        imports: ["shared.js"],
        modules: { "/app/route.js": 30 },
      },
      { fileName: "other.js", isEntry: false, imports: [], modules: { "/app/elsewhere.js": 400 } },
    ];
    const [initial, direct] = measureEagerGraphs(chunks, staticImports, [
      { name: "initial load", roots: ["/app/main.js"] },
      { name: "direct route", roots: ["/app/main.js", "/app/route.js"] },
    ]);
    expect(initial).toEqual({
      name: "initial load",
      files: 2,
      unusedBytes: 900,
      chunks: [
        {
          fileName: "shared.js",
          unusedBytes: 900,
          unusedModules: [{ id: "/app/heavy.js", bytes: 900 }],
          neededModules: ["/app/needed.js"],
          importedVia: [{ from: "/app/main.js", to: "/app/needed.js" }],
        },
      ],
    });
    // The route imports the heavy module itself, so loading it is not waste.
    expect(direct).toMatchObject({ name: "direct route", files: 3, unusedBytes: 0, chunks: [] });
    const message = describeEagerGraphOverflow([initial!], 100, "/app");
    expect(message).toContain("- initial load: 900 unused bytes across 2 files");
    expect(message).toContain("shared.js: 900 unused, e.g. heavy.js (900)");
    expect(message).toContain("    loaded for needed.js");
  });

  test("names the unused import that pulls in a chunk nothing uses", () => {
    // A settings-only row merged into a chunk the page needs, importing a
    // primitive from a large settings-only chunk.
    const chunks: EagerGraphChunk[] = [
      {
        fileName: "main.js",
        isEntry: true,
        imports: ["shared.js"],
        modules: { "/app/main.js": 50 },
      },
      {
        fileName: "shared.js",
        isEntry: false,
        imports: ["settings.js"],
        modules: { "/app/needed.js": 20, "/app/settings-row.js": 10 },
      },
      {
        fileName: "settings.js",
        isEntry: false,
        imports: [],
        modules: { "/app/settings-select.js": 900, "/app/heavy.js": 300 },
      },
    ];
    const [initial] = measureEagerGraphs(chunks, staticImports, [
      { name: "initial load", roots: ["/app/main.js"] },
    ]);
    expect(initial?.chunks.find((chunk) => chunk.fileName === "settings.js")).toEqual({
      fileName: "settings.js",
      unusedBytes: 1_200,
      unusedModules: [
        { id: "/app/settings-select.js", bytes: 900 },
        { id: "/app/heavy.js", bytes: 300 },
      ],
      neededModules: [],
      importedVia: [{ from: "/app/settings-row.js", to: "/app/settings-select.js" }],
    });
    expect(describeEagerGraphOverflow([initial!], 100, "/app")).toContain(
      "    nothing in it is used; loaded through settings-row.js -> settings-select.js",
    );
  });
});

const heavyBody = Array.from(
  { length: 40 },
  (_, index) => `"lazy-only row ${index} ${"x".repeat(40)}"`,
).join(",");
const fixtureSources: Record<string, string> = {
  "main.js": `import { needed } from "./needed.js";\nglobalThis.out = needed();\nglobalThis.open = () => import("./route.js").then((module) => module.view());\n`,
  "needed.js": `export function needed() { return "needed"; }\n`,
  "route.js": `import { rows } from "./heavy.js";\nimport { needed } from "./needed.js";\nexport const view = () => [needed(), rows.length];\n`,
  "heavy.js": `export const rows = [${heavyBody}];\n`,
};

async function buildFixture(groupNeededWithHeavy: boolean, plugin: Plugin) {
  const root = await mkdtemp(path.join(os.tmpdir(), "eager-graph-"));
  try {
    for (const [name, source] of Object.entries(fixtureSources)) {
      await writeFile(path.join(root, name), source);
    }
    await build({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [plugin],
      build: {
        outDir: path.join(root, "dist"),
        emptyOutDir: true,
        write: false,
        modulePreload: false,
        minify: false,
        rolldownOptions: {
          input: path.join(root, "main.js"),
          output: {
            format: "es",
            codeSplitting: {
              // Like a group rule that pins a lazy feature together with a
              // helper an eager page also imports.
              groups: groupNeededWithHeavy
                ? [
                    {
                      name: "feature",
                      test: /(needed|heavy)\.js$/,
                      includeDependenciesRecursively: false,
                    },
                  ]
                : [],
            },
          },
        },
      },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("eager graph build check", () => {
  test("rejects a bundle whose initial load carries lazy-only code", async () => {
    await expect(
      buildFixture(true, eagerGraphPlugin({ directRoutes: [], allowanceBytes: 256 })),
    ).rejects.toThrow(/initial load: \d+ unused bytes across 2 files[\s\S]*heavy\.js/);
  });

  test("accepts the same code when the lazy module stays behind its route", async () => {
    await buildFixture(false, eagerGraphPlugin({ directRoutes: [], allowanceBytes: 256 }));
  });

  test("does not count code a directly opened route imports itself", async () => {
    // The direct route graph needs heavy.js, but the initial load still does not.
    await expect(
      buildFixture(true, eagerGraphPlugin({ directRoutes: ["route.js"], allowanceBytes: 256 })),
    ).rejects.toThrow(/- initial load: /);
    await expect(
      buildFixture(true, eagerGraphPlugin({ directRoutes: ["route.js"], allowanceBytes: 256 })),
    ).rejects.not.toThrow(/- direct route\.js: /);
  });

  test("fails when a configured direct route does not exist", async () => {
    await expect(
      buildFixture(false, eagerGraphPlugin({ directRoutes: ["missing.js"], allowanceBytes: 256 })),
    ).rejects.toThrow(/no module matches the direct route missing\.js/);
  });

  test("holds a named page of several routes to its own allowance", async () => {
    // The default allowance lets the initial load through; the page's own does not.
    await expect(
      buildFixture(
        true,
        eagerGraphPlugin({
          directRoutes: [{ name: "helper page", routes: ["needed.js"], allowanceBytes: 256 }],
          allowanceBytes: 1024 * 1024,
        }),
      ),
    ).rejects.toThrow(/- helper page: \d+ unused bytes across \d+ files \(allowance 256\)/);
    // A page whose routes import the heavy module itself stays within it.
    await buildFixture(
      true,
      eagerGraphPlugin({
        directRoutes: [
          { name: "route page", routes: ["needed.js", "route.js"], allowanceBytes: 256 },
        ],
        allowanceBytes: 1024 * 1024,
      }),
    );
  });
});

describe("web build configuration", () => {
  test("checks the initial load, direct chat, new chat and sign-in loads", async () => {
    const source = await Bun.file(path.join(import.meta.dir, "vite.config.ts")).text();
    expect(source).toContain(
      'routes: ["src/routes/workspace.tsx", "src/routes/session-route.tsx"]',
    );
    expect(source).toMatch(
      /name: "new chat in a workspace",\s*routes: \[\s*"src\/routes\/workspace\.tsx",\s*"packages\/react\/src\/app\/routes\/sessions-index\.tsx",\s*"src\/routes\/session-route\.tsx",\s*\],\s*allowanceBytes: 128 \* 1024,/,
    );
    expect(source).toContain('routes: ["src/components/signed-out-page.tsx"]');
    // Icons stay in one leaf so the entry-aware groups cannot merge them into chat-only code.
    expect(source).toContain('name: "lucide-icons"');
    // …but only icons no other group pins, so explicit pins keep theirs.
    expect(source).toContain("test: unpinnedIcon,");
    // Sign-in stays small: its allowance is far below the chat's code.
    expect(source).toContain("allowanceBytes: 48 * 1024");
  });

  test("checks Console pages opened directly and keeps their shared code in leaves", async () => {
    const source = await Bun.file(path.join(import.meta.dir, "vite.config.ts")).text();
    for (const page of [
      "overview",
      "api-keys",
      "session-detail",
      "agent-detail",
      "organization-pages",
    ]) {
      expect(source).toContain(
        `routes: ["src/routes/console/shell.tsx", "src/routes/console/${page}.tsx"]`,
      );
    }
    for (const leaf of [
      "console-shared-leaves",
      "credit-balance-events",
      "model-marks",
      "rail-surface",
      "conversation-hooks",
    ]) {
      expect(source).toContain(`name: "${leaf}"`);
    }
  });
});
