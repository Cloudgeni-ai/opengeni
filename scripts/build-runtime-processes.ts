#!/usr/bin/env bun

import { cp, mkdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeManagedCodemodeClient } from "./build-managed-codemode-client";
import { writeManagedShellTools } from "./build-managed-shell-tools";

type ProcessTarget = "api" | "worker" | "artifact-materializer" | "artifact-outbox";

export const RUNTIME_SKILL_ASSET_DIRECTORY_NAMES = [
  "curated_skill_library",
  "bundled_default_skills",
  "bundled_artifact_skills",
  "bundled_project_skills",
  "bundled_schedule_skills",
  "bundled_site_skills",
  "bundled_secret_skills",
  "bundled_video_skills",
  "bundled_agent_skills",
  "bundled_management_skills",
] as const;

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const requested = process.argv.slice(2);
const targets: ProcessTarget[] =
  requested.length === 0
    ? ["api", "worker", "artifact-materializer", "artifact-outbox"]
    : requested.map((target) => {
        if (
          target !== "api" &&
          target !== "worker" &&
          target !== "artifact-materializer" &&
          target !== "artifact-outbox"
        ) {
          throw new Error(`Unknown runtime process target: ${target}`);
        }
        return target;
      });

async function checkedBuild(options: BuildConfig): Promise<void> {
  const result = await Bun.build(options);
  if (result.success) return;
  for (const log of result.logs) console.error(log);
  throw new Error(`Runtime process bundle failed for ${options.entrypoints.join(", ")}`);
}

async function copyDirectory(source: string, destination: string): Promise<void> {
  await mkdir(dirname(destination), { recursive: true });
  await cp(source, destination, { recursive: true, force: true });
}

export async function copyRuntimeSkillAssets(root: string, outdir: string): Promise<void> {
  await Promise.all(
    RUNTIME_SKILL_ASSET_DIRECTORY_NAMES.map((directoryName) =>
      copyDirectory(
        join(root, "packages/runtime/src", directoryName),
        join(outdir, "assets/runtime", directoryName),
      ),
    ),
  );
}

const sharedBuild = {
  target: "bun" as const,
  format: "esm" as const,
  splitting: true,
  minify: { syntax: true, whitespace: true, identifiers: false },
  // Bun retains linked source maps in-process for stack remapping. Production
  // bundles preserve symbol names instead; shipping detached maps would add a
  // large permanent RSS tax to every API/worker replica.
  sourcemap: "none" as const,
};

// LiteParse and Sharp must resolve from the workload package's node_modules at
// runtime. Both load platform-specific native packages dynamically, so bundling
// either one detaches those bindings from their installed dependency graph.
const nativeRuntimeExternals = ["@llamaindex/liteparse", "sharp"];

// Packages that read a file next to their own module at load time. Bundling
// freezes that location to the build machine's path, so the asset is missing
// at runtime: the 1Password SDK core reads `core_bg.wasm` from its __dirname,
// and the Keeper adapter reads (and hash-checks) the installed KSM SDK's
// CommonJS build to evaluate a fresh copy per operation.
// The Postgres orchestrator's job engine loads node-postgres as DBOS Transact
// resolves it (`createRequire(import.meta.resolve("@dbos-inc/dbos-sdk"))`),
// so the SDK must be an installed package beside the bundle, not inlined.
// The API and worker load them from their runtime closure instead.
export const PACKAGE_ASSET_RUNTIME_EXTERNALS = [
  "@1password/sdk",
  "@1password/sdk-core",
  "@keeper-security/secrets-manager-core",
  "@dbos-inc/dbos-sdk",
];

// DBOS Transact (the Postgres orchestrator's job engine) requires Winston and
// its transport base only when OTLP export is enabled (`telemetry/logs.js`,
// lazily, inside the logger constructor). Opengeni never enables OTLP and does
// not install either package, so bundles leave those requires unresolved
// instead of failing to build; they are never evaluated at runtime.
export const UNLOADED_OPTIONAL_EXTERNALS = ["winston", "winston-transport"];

async function buildApi(): Promise<void> {
  const outdir = join(repositoryRoot, "apps/api/dist/process");
  await rm(outdir, { recursive: true, force: true });
  await checkedBuild({
    ...sharedBuild,
    // The native artifact kernel runs on worker threads loaded from a sibling
    // entrypoint (see apps/api/src/editable-artifact-kernel-pool.ts).
    entrypoints: [
      join(repositoryRoot, "apps/api/src/index.ts"),
      join(repositoryRoot, "apps/api/src/editable-artifact-kernel-thread-entry.ts"),
    ],
    outdir,
    external: [
      ...nativeRuntimeExternals,
      ...PACKAGE_ASSET_RUNTIME_EXTERNALS,
      ...UNLOADED_OPTIONAL_EXTERNALS,
      "better-auth",
      "better-auth/*",
      "@better-auth/*",
    ],
  });
  await copyDirectory(join(repositoryRoot, "agent/install"), join(outdir, "assets/agent-install"));
  // The agent release of this source tree, served by /agent/latest when no
  // stable version is configured (apps/api/src/sandbox/agent-release.ts).
  await copyDirectory(
    join(repositoryRoot, "agent/Cargo.toml"),
    join(outdir, "assets/agent/Cargo.toml"),
  );
  await copyDirectory(
    join(repositoryRoot, "apps/desktop/install"),
    join(outdir, "assets/desktop-install"),
  );
  await copyRuntimeSkillAssets(repositoryRoot, outdir);
}

async function buildWorker(): Promise<void> {
  const outdir = join(repositoryRoot, "apps/worker/dist/process");
  await rm(outdir, { recursive: true, force: true });
  await checkedBuild({
    ...sharedBuild,
    entrypoints: [join(repositoryRoot, "apps/worker/src/index.ts")],
    outdir,
    external: [
      ...nativeRuntimeExternals,
      ...PACKAGE_ASSET_RUNTIME_EXTERNALS,
      ...UNLOADED_OPTIONAL_EXTERNALS,
      "@temporalio/*",
    ],
  });

  // Generate with the worker package's own Temporal dependency, then colocate
  // the deterministic artifact where the bundled entrypoint expects it.
  const workflowBuild = Bun.spawn({
    cmd: ["bun", "scripts/build-workflow-bundle.ts"],
    cwd: join(repositoryRoot, "apps/worker"),
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
  if ((await workflowBuild.exited) !== 0) {
    throw new Error("Temporal workflow bundle generation failed");
  }
  await cp(
    join(repositoryRoot, "apps/worker/dist/workflow-bundle.js"),
    join(outdir, "workflow-bundle.js"),
  );
  await copyRuntimeSkillAssets(repositoryRoot, outdir);
  await writeManagedCodemodeClient(repositoryRoot, join(outdir, "assets/codemode-client.json"));
  await writeManagedShellTools(
    join(outdir, "assets/shell-tools"),
    process.env.OPENGENI_SHELL_TOOLS_DIR,
  );
}

async function buildArtifactSidecar(
  target: "artifact-materializer" | "artifact-outbox",
): Promise<void> {
  const entrypoint =
    target === "artifact-materializer"
      ? "artifact-materializer-entry.ts"
      : "artifact-outbox-entry.ts";
  const outdir = join(repositoryRoot, `apps/worker/dist/process/${target}`);
  await rm(outdir, { recursive: true, force: true });
  await checkedBuild({
    ...sharedBuild,
    // Each sidecar is shipped in a different image. Keep its dependency graph
    // self-contained so it never loads source maps, TypeScript, Temporal, or a
    // shared worker chunk at runtime.
    splitting: false,
    entrypoints: [join(repositoryRoot, `apps/worker/src/${entrypoint}`)],
    outdir,
  });
}

if (import.meta.main) {
  for (const target of targets) {
    if (target === "api") await buildApi();
    else if (target === "worker") await buildWorker();
    else await buildArtifactSidecar(target);
    process.stdout.write(`[runtime-process] built ${target}\n`);
  }
}
