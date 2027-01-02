import { describe, expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  API_COMMAND_ENTRIES_MANIFEST,
  API_RUNTIME_EXTERNALS,
  API_RUNTIME_COMMAND_ENTRIES,
  API_RUNTIME_PACKAGE_SCRIPTS,
  API_IMAGE_COMMAND_ENTRIES,
  API_PROCESS_COMMAND_EXTERNALS,
  API_PROCESS_SCRIPT_COMMANDS,
  API_UNLOADED_FILES,
  BAKED_AGENT_DIRECTORY,
  WORKER_RUNTIME_EXTERNALS,
  WORKER_UNLOADED_DEPENDENCIES,
  WORKER_UNLOADED_FILES,
  DATABASE_COMMAND_RUNNERS,
  finalizeCommandEntry,
  separateBakedAgents,
} from "./assemble-server-runtime";
import { PACKAGE_ASSET_RUNTIME_EXTERNALS } from "./build-runtime-processes";

const repositoryRoot = resolve(import.meta.dir, "..");

const guardedSource =
  "export async function runMigrateCli() {}\nif (import.meta.main) await runMigrateCli();\n";

test("the API image keeps the model catalog upsert command the ops workflow runs", () => {
  expect(API_RUNTIME_PACKAGE_SCRIPTS).toContain("model-catalog:upsert");
  expect(API_RUNTIME_COMMAND_ENTRIES.map(([, path]) => path)).toContain(
    "scripts/upsert-model-catalog.ts",
  );
});

test("the API image ships the archive retirement dry run and summary", async () => {
  const manifest = JSON.parse(await Bun.file(resolve(repositoryRoot, "package.json")).text()) as {
    scripts: Record<string, string>;
  };
  for (const [script, path] of [
    [
      "operator:sandbox-archive-retirement-dry-run",
      "scripts/operator/sandbox-archive-retirement-dry-run.ts",
    ],
    [
      "operator:sandbox-archive-retirement-summary",
      "scripts/operator/sandbox-archive-retirement-summary.ts",
    ],
    [
      "operator:workspace-capture-storage-sweep",
      "scripts/operator/workspace-capture-storage-sweep.ts",
    ],
    ["operator:restore-technical-events", "scripts/operator/restore-technical-events.ts"],
  ] as const) {
    expect(API_RUNTIME_PACKAGE_SCRIPTS).toContain(script);
    expect(manifest.scripts[script]).toContain(`bun ${path}`);
    expect(API_RUNTIME_COMMAND_ENTRIES).toContainEqual([script, path]);
  }
});

test("the Better Auth re-encryption command builds like the API process", async () => {
  expect(API_RUNTIME_PACKAGE_SCRIPTS).toContain("auth:reencrypt-tokens");
  const command = API_PROCESS_SCRIPT_COMMANDS.find(
    ({ script }) => script === "auth:reencrypt-tokens",
  );
  // Under apps/api, so its externals resolve from the API runtime closure.
  expect(command?.path).toBe("apps/api/src/reencrypt-managed-auth-tokens.ts");
  const manifest = JSON.parse(await readFile(join(repositoryRoot, "package.json"), "utf8"));
  expect(manifest.scripts["auth:reencrypt-tokens"]).toBe(`bun ${command?.path}`);
  expect(API_RUNTIME_COMMAND_ENTRIES.map(([, path]) => path)).not.toContain(command?.path);
  for (const name of ["sharp", "better-auth", "better-auth/*", "@better-auth/*", "ws"]) {
    expect(API_PROCESS_COMMAND_EXTERNALS).toContain(name);
  }
  for (const name of PACKAGE_ASSET_RUNTIME_EXTERNALS) {
    expect(API_PROCESS_COMMAND_EXTERNALS).toContain(name);
  }
});

test("the retention sweep builds like the API process, which ships sharp", async () => {
  // It drops app SQL databases through apps/api's site-sql module, whose
  // graph needs the API runtime's native image library.
  const command = API_PROCESS_SCRIPT_COMMANDS.find(
    ({ script }) => script === "db:sweep-organization-retention",
  );
  expect(command?.path).toBe("apps/api/src/sweep-organization-retention.ts");
  expect(API_RUNTIME_PACKAGE_SCRIPTS).toContain("db:sweep-organization-retention");
  const manifest = JSON.parse(await readFile(join(repositoryRoot, "package.json"), "utf8"));
  expect(manifest.scripts["db:sweep-organization-retention"]).toEndWith(`bun ${command?.path}`);
  expect(API_RUNTIME_COMMAND_ENTRIES.map(([, path]) => path)).not.toContain(
    "scripts/sweep-organization-retention.ts",
  );
});

test("the image checks every bundled command, and every command is import-safe", async () => {
  const entries = API_IMAGE_COMMAND_ENTRIES.map((entry) => entry[1]);
  expect(new Set(entries).size).toBe(entries.length);
  for (const commandPath of [
    ...API_RUNTIME_COMMAND_ENTRIES.map((entry) => entry[1]),
    ...API_PROCESS_SCRIPT_COMMANDS.map((command) => command.path),
  ]) {
    expect(entries).toContain(commandPath);
  }
  // A command runs only as the main module, so importing it (as the image
  // build does) never starts it.
  for (const [command, path] of API_IMAGE_COMMAND_ENTRIES) {
    expect([command, await readFile(join(repositoryRoot, path), "utf8")]).toEqual([
      command,
      expect.stringContaining("import.meta.main"),
    ]);
  }
  const dockerfile = await readFile(join(repositoryRoot, "docker/opengeni.Dockerfile"), "utf8");
  expect(dockerfile).toContain("bun /opt/opengeni-checks/check-image-commands.ts /app");
  expect(API_COMMAND_ENTRIES_MANIFEST).toBe("command-entries.json");
});

describe("separateBakedAgents", () => {
  test("sets the agents and checksums apart with fixed metadata; signatures stay", async () => {
    const root = await mkdtemp(join(tmpdir(), "opengeni-agent-layer-"));
    try {
      const runtime = join(root, ".release/server-runtime/api");
      const baked = join(runtime, BAKED_AGENT_DIRECTORY);
      await mkdir(baked, { recursive: true });
      const files: Record<string, string> = {
        ".gitkeep": "",
        ".gitignore": "*\n",
        "opengeni-agent-x86_64-unknown-linux-musl": "x86 agent",
        "opengeni-agent-x86_64-unknown-linux-musl.sha256": "aa  opengeni-agent-x86_64\n",
        "opengeni-agent-x86_64-unknown-linux-musl.minisig": "signature",
        "opengeni-agent-aarch64-unknown-linux-musl": "arm agent",
        "opengeni-agent-aarch64-unknown-linux-musl.sha256": "bb  opengeni-agent-aarch64\n",
      };
      for (const [name, body] of Object.entries(files)) await writeFile(join(baked, name), body);
      // A stale layer from an earlier assembly must not survive.
      await mkdir(join(root, ".release/agent-bake"), { recursive: true });
      await writeFile(join(root, ".release/agent-bake/stale"), "old");

      const layer = await separateBakedAgents(root, runtime);

      expect(layer).toBe(join(root, ".release/agent-bake"));
      expect((await readdir(baked)).sort()).toEqual([
        ".gitignore",
        ".gitkeep",
        "opengeni-agent-x86_64-unknown-linux-musl.minisig",
      ]);
      const moved = join(layer, BAKED_AGENT_DIRECTORY);
      expect((await readdir(moved)).sort()).toEqual([
        "opengeni-agent-aarch64-unknown-linux-musl",
        "opengeni-agent-aarch64-unknown-linux-musl.sha256",
        "opengeni-agent-x86_64-unknown-linux-musl",
        "opengeni-agent-x86_64-unknown-linux-musl.sha256",
      ]);
      expect(await readFile(join(moved, "opengeni-agent-x86_64-unknown-linux-musl"), "utf8")).toBe(
        "x86 agent",
      );
      for (const name of await readdir(moved)) {
        const stat = await lstat(join(moved, name));
        expect(stat.mode & 0o777, name).toBe(name.endsWith(".sha256") ? 0o644 : 0o755);
        expect(stat.mtimeMs, name).toBe(0);
      }
      // Every directory the layer carries, from its root down, is fixed too.
      let directory = moved;
      for (;;) {
        const stat = await lstat(directory);
        expect(stat.mode & 0o777, directory).toBe(0o755);
        expect(stat.mtimeMs, directory).toBe(0);
        if (directory === layer) break;
        directory = resolve(directory, "..");
      }
      expect(await readdir(layer)).toEqual(["apps"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("an unbaked runtime yields an empty layer", async () => {
    const root = await mkdtemp(join(tmpdir(), "opengeni-agent-layer-"));
    try {
      const runtime = join(root, ".release/server-runtime/api");
      await mkdir(join(runtime, BAKED_AGENT_DIRECTORY), { recursive: true });
      await writeFile(join(runtime, BAKED_AGENT_DIRECTORY, ".gitkeep"), "");
      const layer = await separateBakedAgents(root, runtime);
      expect(await readdir(join(layer, BAKED_AGENT_DIRECTORY))).toEqual([]);
      expect(await readdir(join(runtime, BAKED_AGENT_DIRECTORY))).toEqual([".gitkeep"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

test("every kept API root script resolves to a file the image bundles", async () => {
  const manifest = JSON.parse(await readFile(join(repositoryRoot, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  const bundled = new Set(API_RUNTIME_COMMAND_ENTRIES.map(([, path]) => path));
  for (const script of API_RUNTIME_PACKAGE_SCRIPTS) {
    const command = manifest.scripts[script];
    expect(command, script).toBeString();
    // A root script that runs a repository script directly needs that script
    // bundled at the same path, or `bun run <script>` fails in the image.
    for (const [, path] of command!.matchAll(/\bbun (scripts\/[\w.-]+\.ts)\b/g)) {
      expect(bundled.has(path!), `${script} runs ${path}`).toBe(true);
    }
  }
});

test("only the worker image retains the native Documents parser", () => {
  expect(API_RUNTIME_EXTERNALS).not.toContain("@llamaindex/liteparse");
  expect(WORKER_RUNTIME_EXTERNALS).toContain("@llamaindex/liteparse");
  expect(API_RUNTIME_EXTERNALS).not.toContain("@hyzyla/pdfium");
  expect(WORKER_RUNTIME_EXTERNALS).toContain("@hyzyla/pdfium");
  expect(API_RUNTIME_EXTERNALS).toContain("sharp");
  expect(API_RUNTIME_EXTERNALS).toContain("ws");
  expect(WORKER_RUNTIME_EXTERNALS).toContain("ws");
});

test("the worker closure leaves out only the workflow compiler and parser builds that never load", async () => {
  // Production loads the prebuilt workflow bundle; the patched SDK requires
  // its bundler (the only user of these packages) only when it is called.
  expect(WORKER_UNLOADED_DEPENDENCIES).toEqual({
    "@temporalio/worker": [
      "@swc/core",
      "swc-loader",
      "webpack",
      "source-map-loader",
      "memfs",
      "unionfs",
    ],
  });
  const patch = await readFile(
    join(repositoryRoot, "patches/@temporalio%2Fworker@1.22.0.patch"),
    "utf8",
  );
  expect(patch).toContain('-var bundler_1 = require("./workflow/bundler");');
  expect(patch).toContain('-const bundler_1 = require("./workflow/bundler");');
  const index = await readFile(join(repositoryRoot, "apps/worker/src/index.ts"), "utf8");
  expect(index).toContain('new URL("./workflow-bundle.js", moduleUrl)');

  const unloaded = WORKER_UNLOADED_FILES["@llamaindex/liteparse"]!;
  expect(unloaded("liteparse.linux-x64-gnu.node")).toBe(true);
  expect(unloaded("libpdfium.so")).toBe(true);
  expect(unloaded("dist/lib.js")).toBe(false);
  expect(unloaded("package.json")).toBe(false);
  // The per-platform package, whose build the loader resolves first, is kept whole.
  expect(Object.keys(WORKER_UNLOADED_FILES)).toEqual(["@llamaindex/liteparse", "@hyzyla/pdfium"]);
  // PDFium keeps the build that require() resolves, its WebAssembly file and its licences.
  const pdfium = WORKER_UNLOADED_FILES["@hyzyla/pdfium"]!;
  expect(pdfium("dist/index.esm.base64.js")).toBe(true);
  expect(pdfium("dist/pdfium.wasm.base64-B7PS-qOK.js")).toBe(true);
  for (const kept of ["dist/index.cjs", "dist/pdfium.wasm", "LICENSE.md", "THIRD_PARTY_NOTICES.md"])
    expect(pdfium(kept)).toBe(false);
});

test("the API closure leaves out only ExcelJS's browser bundles", async () => {
  expect(Object.keys(API_UNLOADED_FILES)).toEqual(["exceljs"]);
  const unloaded = API_UNLOADED_FILES.exceljs!;
  expect(unloaded("dist/exceljs.js")).toBe(true);
  expect(unloaded("dist/exceljs.bare.min.js")).toBe(true);
  expect(unloaded("dist/es5/index.js")).toBe(false);
  expect(unloaded("lib/exceljs.nodejs.js")).toBe(false);
  // The server entry must never point into what is left out.
  const manifest = JSON.parse(
    await readFile(
      join(repositoryRoot, "packages/artifact-tool/node_modules/exceljs/package.json"),
      "utf8",
    ),
  );
  expect(manifest.main).toBe("./excel.js");
});

test("both images ship the 1Password SDK as a package, so its WASM core travels with it", () => {
  // The bundles leave it external; the closures must then carry it.
  expect(PACKAGE_ASSET_RUNTIME_EXTERNALS).toContain("@1password/sdk");
  expect(API_RUNTIME_EXTERNALS).toContain("@1password/sdk");
  expect(WORKER_RUNTIME_EXTERNALS).toContain("@1password/sdk");
});

test("both images ship the Keeper SDK as a package; its adapter reads the installed build", () => {
  expect(PACKAGE_ASSET_RUNTIME_EXTERNALS).toContain("@keeper-security/secrets-manager-core");
  expect(API_RUNTIME_EXTERNALS).toContain("@keeper-security/secrets-manager-core");
  expect(WORKER_RUNTIME_EXTERNALS).toContain("@keeper-security/secrets-manager-core");
});

describe("finalizeCommandEntry", () => {
  test("keeps an entry whose own output still carries its guard", () => {
    const output = 'import"./runtime-a.js";if(import.meta.main)await main();\n';
    expect(
      finalizeCommandEntry({ command: "inventory-tenancy", source: guardedSource, output }),
    ).toBe(output);
  });

  test("calls the registered runner when splitting moved the guard into a shared chunk", () => {
    const output =
      'import{migrate,runMigrateCli}from"./runtime-a.js";export{migrate,runMigrateCli};\n';
    const finalized = finalizeCommandEntry({
      command: "migrate",
      source: guardedSource,
      output,
      runner: DATABASE_COMMAND_RUNNERS.migrate!,
    });
    expect(finalized.endsWith("\nif (import.meta.main) await runMigrateCli();\n")).toBe(true);
  });

  test("runs the command when executed, never when imported", async () => {
    const directory = await mkdtemp(join(tmpdir(), "finalize-command-entry-"));
    try {
      await writeFile(
        join(directory, "runtime-a.js"),
        'export async function runMigrateCli() { console.log("COMMAND RAN"); }\n',
      );
      const entry = join(directory, "migrate.js");
      await writeFile(
        entry,
        finalizeCommandEntry({
          command: "migrate",
          source: guardedSource,
          output: 'import{runMigrateCli}from"./runtime-a.js";export{runMigrateCli};\n',
          runner: "runMigrateCli",
        }),
      );
      const executed = Bun.spawnSync([process.execPath, entry], { cwd: directory });
      expect(executed.exitCode).toBe(0);
      expect(executed.stdout.toString()).toBe("COMMAND RAN\n");
      const imported = Bun.spawnSync(
        [
          process.execPath,
          "-e",
          `const m = await import(${JSON.stringify(entry)}); console.log(typeof m.runMigrateCli);`,
        ],
        { cwd: directory },
      );
      expect(imported.exitCode).toBe(0);
      expect(imported.stdout.toString()).toBe("function\n");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("refuses an entry that would silently do nothing", () => {
    const output = 'import{migrate}from"./runtime-a.js";export{migrate};\n';
    expect(() =>
      finalizeCommandEntry({ command: "migrate", source: guardedSource, output }),
    ).toThrow(/lost its import.meta.main entry/);
    expect(() =>
      finalizeCommandEntry({
        command: "migrate",
        source: guardedSource,
        output,
        runner: "runMigrateCli",
      }),
    ).toThrow(/does not import its runner/);
  });

  test("refuses a command that would run when imported", () => {
    expect(() =>
      finalizeCommandEntry({
        command: "x",
        source: "await main();\n",
        output: "await main();\n",
      }),
    ).toThrow(/must run only as the main module/);
    const mentionedOnly = "// runs only when import.meta.main\nawait main();\n";
    expect(() =>
      finalizeCommandEntry({ command: "x", source: mentionedOnly, output: mentionedOnly }),
    ).toThrow(/must run only as the main module/);
    const commentedOut = "// if (import.meta.main) await main();\nawait main();\n";
    expect(() =>
      finalizeCommandEntry({ command: "x", source: commentedOut, output: commentedOut }),
    ).toThrow(/must run only as the main module/);
  });
});
