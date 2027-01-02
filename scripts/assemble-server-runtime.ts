#!/usr/bin/env bun

import {
  chmod,
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { COMMAND_ENTRIES_MANIFEST } from "./check-image-commands";
import { copyRuntimeDependencies } from "./copy-runtime-dependencies";

// The standalone API always queues Documents parsing through Temporal. Keep
// LiteParse's native closure only in the worker image. The API npm package still
// declares it for embedded createApp compositions that use inline indexing.
// The 1Password SDK stays a real package in both images: its core loads a WASM
// file from beside its own module, which a bundle cannot carry. The Keeper
// SDK does too: its adapter reads the installed, hash-pinned build at run time.
// `ws` is loaded through its installed package file (see @opengeni/network's
// nodeWebSocketFactory) to bypass Bun's built-in shim, so the bundle never
// contains it and both images must carry the real package.
export const API_RUNTIME_EXTERNALS = [
  "sharp",
  "better-auth",
  "@1password/sdk",
  "@keeper-security/secrets-manager-core",
  "ws",
];
export const WORKER_RUNTIME_EXTERNALS = [
  "@hyzyla/pdfium",
  "@llamaindex/liteparse",
  "sharp",
  "@1password/sdk",
  "@keeper-security/secrets-manager-core",
  "ws",
  "@temporalio/activity",
  "@temporalio/client",
  "@temporalio/worker",
  "@temporalio/workflow",
];

/**
 * Worker dependencies that production never loads. @temporalio/worker needs
 * webpack, SWC and their loaders only to compile workflow source
 * (bundleWorkflowCode, or Worker.create with workflowsPath). The published
 * worker runs the prebuilt workflow-bundle.js beside its entry
 * (resolveOpenGeniWorkflowDefinition), and our @temporalio/worker patch loads
 * the bundler only when it is called, so these are never required there.
 */
export const WORKER_UNLOADED_DEPENDENCIES: Readonly<Record<string, readonly string[]>> = {
  "@temporalio/worker": [
    "@swc/core",
    "swc-loader",
    "webpack",
    "source-map-loader",
    "memfs",
    "unionfs",
  ],
};

/**
 * LiteParse ships an x64 glibc native build (and its PDFium) in its main
 * package as a fallback, alongside the per-platform package its loader tries
 * first. Keep the platform package's copy, the one it resolves; the fallback is
 * never reached there, and on arm64 it is the wrong architecture anyway.
 */
export const WORKER_UNLOADED_FILES: Readonly<Record<string, (path: string) => boolean>> = {
  "@llamaindex/liteparse": (path) => !path.includes("/") && /\.(?:node|so(?:\.\d+)*)$/u.test(path),
  // Its builds for browsers, and two that carry the WebAssembly file inside.
  "@hyzyla/pdfium": (path) => /^dist\/(?:index\.esm\.|pdfium\.wasm\.|worker\/)/u.test(path),
};

/**
 * ExcelJS ships four browser bundles directly in dist/, most of its size. Its
 * main entry (excel.js) loads lib/; dist/es5, its build for old runtimes,
 * stays because the package documents importing it.
 */
export const API_UNLOADED_FILES: Readonly<Record<string, (path: string) => boolean>> = {
  exceljs: (path) => /^dist\/[^/]+\.js$/u.test(path),
};

const databaseCommands = [
  "migrate",
  "provision-roles",
  "runtime-posture-cli",
  "lifecycle-fact-backfill",
  "connection-oauth-client-backfill",
  "session-content-compaction",
  "pooler-agent",
] as const;

/**
 * Commands whose module is also imported through the DB barrel. With code
 * splitting, their body moves into a shared chunk where `import.meta.main` is
 * false, so the bundled entry must call the exported runner explicitly.
 */
export const DATABASE_COMMAND_RUNNERS: Readonly<Record<string, string>> = {
  migrate: "runMigrateCli",
  "provision-roles": "runProvisionRolesCli",
  "lifecycle-fact-backfill": "runLifecycleFactBackfillCli",
  "connection-oauth-client-backfill": "runConnectionOAuthClientBackfillCli",
  "session-content-compaction": "runSessionContentCompactionCli",
};

/**
 * Make a bundled command entry run when executed. Every command source runs
 * only as the main module (`import.meta.main`), so the image build can import
 * each one to prove it loads without running it. The guard either survives in
 * the entry's own output, or the entry calls a registered runner; anything
 * else would silently no-op.
 */
export function finalizeCommandEntry(input: {
  command: string;
  source: string;
  output: string;
  runner?: string;
}): string {
  // Comments are ignored, so a commented-out guard doesn't count.
  const code = input.source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
  if (!/\bif\s*\(\s*import\.meta\.main\s*\)/.test(code)) {
    throw new Error(
      `Command ${input.command} must run only as the main module (import.meta.main): the image build imports every command`,
    );
  }
  if (input.output.includes("import.meta.main")) return input.output;
  if (!input.runner) {
    throw new Error(
      `Bundled command ${input.command} lost its import.meta.main entry; register an exported runner`,
    );
  }
  const imported = new RegExp(`import\\s*\\{[^}]*\\b${input.runner}\\b[^}]*\\}`);
  if (!imported.test(input.output)) {
    throw new Error(`Bundled command ${input.command} does not import its runner ${input.runner}`);
  }
  // Keep the source's entry-point guard: importing the bundled module (tests,
  // image smoke checks, other tools) must never run the command itself.
  return `${input.output.trimEnd()}\nif (import.meta.main) await ${input.runner}();\n`;
}

const operatorCommands = [
  "inventory-tenancy",
  "check-tenancy-parity",
  "backfill-session-ownership",
  "backfill-organization-memberships",
  "backfill-connection-authority",
  "verify-resource-classification",
  "admission-settings",
] as const;

/**
 * Root package scripts that run a bundled `scripts/*.ts` entry under their own
 * name. Ops workflows and Helm Jobs call these with `bun run <script>` from /app.
 */
export const API_RUNTIME_SCRIPT_COMMANDS = [
  // The stock Helm catalog-import Job.
  { script: "catalog:import", path: "scripts/import-integrations-catalog.ts" },
  // The opengeni-ops Update Model Catalog workflow.
  { script: "model-catalog:upsert", path: "scripts/upsert-model-catalog.ts" },
  // Workspace archive retirement (docs/workspace-archive-storage.md), run by
  // an operator from /app in an API pod before and while enabling it.
  {
    script: "operator:sandbox-archive-retirement-dry-run",
    path: "scripts/operator/sandbox-archive-retirement-dry-run.ts",
  },
  {
    script: "operator:sandbox-archive-retirement-summary",
    path: "scripts/operator/sandbox-archive-retirement-summary.ts",
  },
  // Workspace capture objects no reader can reach
  // (docs/workspace-capture-storage.md), run by an operator from /app.
  {
    script: "operator:workspace-capture-storage-sweep",
    path: "scripts/operator/workspace-capture-storage-sweep.ts",
  },
  // Technical events that moved to files, back in the database
  // (docs/session-storage-lifecycle.md), run by an operator from /app.
  {
    script: "operator:restore-technical-events",
    path: "scripts/operator/restore-technical-events.ts",
  },
] as const;

/**
 * Commands that load the API's own module graph (managed auth, and through it
 * the runtime's native image library). They live under apps/api and keep the
 * API process's externals, so `sharp`, Better Auth and the asset-reading SDKs
 * resolve from the API runtime closure exactly as they do for the API process.
 */
export const API_PROCESS_SCRIPT_COMMANDS = [
  // Run by hand during a Better Auth secret rotation (docs/deployment.md).
  { script: "auth:reencrypt-tokens", path: "apps/api/src/reencrypt-managed-auth-tokens.ts" },
  // Removes retained organization data (docs/organization-tenancy.md); it
  // drops app SQL databases through the API's own site-sql module.
  {
    script: "db:sweep-organization-retention",
    path: "apps/api/src/sweep-organization-retention.ts",
  },
] as const;

/**
 * The API process build's externals (scripts/build-runtime-processes.ts) that
 * the API image ships. The worker-only document parser is left out: the API
 * image never carries it, so a command must not depend on it.
 */
export const API_PROCESS_COMMAND_EXTERNALS = [
  ...API_RUNTIME_EXTERNALS,
  "better-auth/*",
  "@better-auth/*",
  "@1password/sdk-core",
];

/** Every script kept in the slim API root package.json. */
export const API_RUNTIME_PACKAGE_SCRIPTS = [
  "db:migrate",
  "db:migrate-plan",
  "db:provision-roles",
  "db:assert-runtime-posture",
  "db:backfill-lifecycle-facts",
  "db:backfill-connection-oauth-clients",
  // admission-settings is run by path (`bun scripts/admission-settings.ts`); it has no root script.
  ...operatorCommands
    .filter((command) => command !== "admission-settings")
    .map((command) => `db:${command}`),
  ...API_RUNTIME_SCRIPT_COMMANDS.map(({ script }) => script),
  ...API_PROCESS_SCRIPT_COMMANDS.map(({ script }) => script),
];

/** Source files bundled as runnable command entries into the API image. */
export const API_RUNTIME_COMMAND_ENTRIES: readonly (readonly [command: string, path: string])[] = [
  ...databaseCommands.map((name) => [name, `packages/db/src/${name}.ts`] as const),
  ...operatorCommands.map((name) => [name, `scripts/${name}.ts`] as const),
  ...API_RUNTIME_SCRIPT_COMMANDS.map(({ script, path }) => [script, path] as const),
];

/**
 * Every bundled command in the API image, written to `/app/command-entries.json`.
 * The image build imports each one on the shipped base
 * (scripts/check-image-commands.ts), so a command that can't load (a missing
 * native package, a bundling regression) fails the build instead of the first
 * operator who runs it.
 */
export const API_COMMAND_ENTRIES_MANIFEST = COMMAND_ENTRIES_MANIFEST;
export const API_IMAGE_COMMAND_ENTRIES: readonly (readonly [command: string, path: string])[] = [
  ...API_RUNTIME_COMMAND_ENTRIES,
  ...API_PROCESS_SCRIPT_COMMANDS.map(({ script, path }) => [script, path] as const),
];

/** Where the API bundle carries the agents baked into the image (apps/api/src/routes/install.ts). */
export const BAKED_AGENT_DIRECTORY = "apps/api/dist/process/assets/agent-install/baked";

/**
 * Moves the baked agents and their checksums out of the API runtime into
 * `<root>/.release/agent-bake`, at the same path below it, which the API image
 * copies as a layer of its own. Their modes and timestamps are fixed, so the
 * layer's bytes are those of the agents alone: a bake reused for unchanged
 * agent inputs (scripts/bake-agent.sh) yields the same layer in every image.
 * Signatures stay behind; every signing step writes them anew.
 */
export async function separateBakedAgents(root: string, runtime: string): Promise<string> {
  const layer = join(root, ".release/agent-bake");
  await rm(layer, { recursive: true, force: true });
  const target = join(layer, BAKED_AGENT_DIRECTORY);
  await mkdir(target, { recursive: true });
  const source = join(runtime, BAKED_AGENT_DIRECTORY);
  const names = await readdir(source).catch(() => [] as string[]);
  for (const name of names.sort()) {
    if (!name.startsWith("opengeni-agent-") || name.endsWith(".minisig")) continue;
    if (!(await lstat(join(source, name))).isFile()) {
      throw new Error(`baked agent file ${name} is not a regular file`);
    }
    await rename(join(source, name), join(target, name));
    await chmod(join(target, name), name.endsWith(".sha256") ? 0o644 : 0o755);
  }
  // Deepest first: placing an entry changes its directory's timestamp.
  const directories = [layer];
  for (let path = target; path !== layer; path = resolve(path, "..")) directories.push(path);
  for (const name of await readdir(target)) await utimes(join(target, name), 0, 0);
  for (const directory of directories.sort((a, b) => b.length - a.length)) {
    await chmod(directory, 0o755);
    await utimes(directory, 0, 0);
  }
  return layer;
}

export async function assembleServerRuntime(root: string, role: "api" | "worker") {
  const destination = join(root, ".release/server-runtime", role);
  await rm(destination, { recursive: true, force: true });
  await mkdir(destination, { recursive: true });
  const packages = await copyRuntimeDependencies(
    root,
    destination,
    `apps/${role}`,
    role === "api" ? API_RUNTIME_EXTERNALS : WORKER_RUNTIME_EXTERNALS,
    role === "worker"
      ? { unloadedDependencies: WORKER_UNLOADED_DEPENDENCIES, unloadedFiles: WORKER_UNLOADED_FILES }
      : { unloadedFiles: API_UNLOADED_FILES },
  );
  if (role === "api") {
    // The byte-verified native bootstrap uses bare package imports at runtime.
    // Its package graph must remain resolvable independently of the API bundle.
    packages.push(
      ...(await copyRuntimeDependencies(root, destination, ".", ["@opengeni/artifact-tool"], {
        unloadedFiles: API_UNLOADED_FILES,
      })),
    );
  }
  const processDirectory = join(root, `apps/${role}/dist/process`);
  await cp(processDirectory, join(destination, `apps/${role}/dist/process`), {
    recursive: true,
    filter: (source) =>
      role !== "worker" ||
      !["artifact-materializer", "artifact-outbox"].includes(
        relative(processDirectory, source).split(sep)[0]!,
      ),
  });

  // Helm uses the API image for migration/role/posture Jobs. Keep the public
  // command paths and SQL bytes intact, but bundle their source dependency graph.
  if (role === "api") {
    const doctor = await Bun.build({
      entrypoints: [join(root, "packages/artifact-tool/src/runtime-cli-entry.ts")],
      target: "bun",
      format: "esm",
      minify: true,
      sourcemap: "none",
    });
    if (!doctor.success || doctor.outputs.length !== 1) {
      throw new Error(`Artifact runtime doctor build failed: ${doctor.logs.join("\n")}`);
    }
    await writeFile(
      join(destination, "artifact-runtime-doctor.js"),
      new Uint8Array(await doctor.outputs[0]!.arrayBuffer()),
    );
    const commands = await Bun.build({
      entrypoints: API_RUNTIME_COMMAND_ENTRIES.map(([, path]) => join(root, path)),
      root,
      outdir: destination,
      naming: {
        entry: "[dir]/[name].ts",
        // The DB barrel exports migrate(), so its shared chunk must keep the
        // migrator's relative SQL-ledger lookup beside the original entrypoint.
        chunk: "packages/db/src/runtime-[hash].js",
      },
      splitting: true,
      target: "bun",
      format: "esm",
      minify: { syntax: true, whitespace: true, identifiers: false },
      sourcemap: "none",
    });
    if (!commands.success) {
      throw new Error(`Operator runtime build failed: ${commands.logs.join("\n")}`);
    }
    for (const [command, relativePath] of API_RUNTIME_COMMAND_ENTRIES) {
      const builtPath = join(destination, relativePath);
      await writeFile(
        builtPath,
        finalizeCommandEntry({
          command,
          source: await readFile(join(root, relativePath), "utf8"),
          output: await readFile(builtPath, "utf8"),
          ...(DATABASE_COMMAND_RUNNERS[command]
            ? { runner: DATABASE_COMMAND_RUNNERS[command] }
            : {}),
        }),
      );
    }
    const processCommands = await Bun.build({
      entrypoints: API_PROCESS_SCRIPT_COMMANDS.map(({ path }) => join(root, path)),
      root,
      outdir: destination,
      naming: { entry: "[dir]/[name].ts", chunk: "apps/api/src/command-runtime-[hash].js" },
      splitting: true,
      external: API_PROCESS_COMMAND_EXTERNALS,
      target: "bun",
      format: "esm",
      minify: { syntax: true, whitespace: true, identifiers: false },
      sourcemap: "none",
    });
    if (!processCommands.success) {
      throw new Error(`API operator command build failed: ${processCommands.logs.join("\n")}`);
    }
    for (const { script, path } of API_PROCESS_SCRIPT_COMMANDS) {
      const builtPath = join(destination, path);
      await writeFile(
        builtPath,
        finalizeCommandEntry({
          command: script,
          source: await readFile(join(root, path), "utf8"),
          output: await readFile(builtPath, "utf8"),
        }),
      );
    }
    await cp(join(root, "packages/db/drizzle"), join(destination, "packages/db/drizzle"), {
      recursive: true,
    });
    await cp(join(root, "packages/db/package.json"), join(destination, "packages/db/package.json"));
    // The stock Helm catalog-import Job uses the API/migration image too.
    // Its reviewed snapshot and vendored logos stay local; never refetch them.
    await cp(join(root, "data/catalog"), join(destination, "data/catalog"), { recursive: true });
    const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
    // The root is only a runtime command dispatcher, not an install workspace.
    await writeFile(
      join(destination, "package.json"),
      JSON.stringify({
        name: manifest.name,
        type: "module",
        scripts: Object.fromEntries(
          API_RUNTIME_PACKAGE_SCRIPTS.map((command) => [command, manifest.scripts[command]]),
        ),
      }),
    );
    await writeFile(
      join(destination, API_COMMAND_ENTRIES_MANIFEST),
      JSON.stringify(API_IMAGE_COMMAND_ENTRIES.map(([command, path]) => ({ command, path }))),
    );
    await separateBakedAgents(root, destination);
  }
  await writeFile(
    join(destination, "runtime-dependencies.json"),
    JSON.stringify({ role, packages }),
  );
  return destination;
}

if (import.meta.main) {
  const role = process.argv[2];
  if (role !== "api" && role !== "worker") throw new Error("Expected api or worker runtime role");
  console.log(await assembleServerRuntime(resolve(import.meta.dir, ".."), role));
}
