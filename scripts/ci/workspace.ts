import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

import {
  ALL_DEP_FIELDS,
  workspacePackages,
  type WorkspacePackage,
} from "../publishable-workspaces";
import { errorMessage } from "@opengeni/contracts/values";

export type WorkspaceGraph = {
  packages: WorkspacePackage[];
  byDirectory: Map<string, WorkspacePackage>;
  byName: Map<string, WorkspacePackage>;
  dependencies: Map<string, Set<string>>;
  dependents: Map<string, Set<string>>;
};

export const UNIT_TEST_PATTERN = /(?:^|\/)\S+\.test\.tsx?$/;
export const INTEGRATION_TEST_PATTERN = /(?:^|\/)\S+\.integration\.ts$/;
export const E2E_TEST_PATTERN = /(?:^|\/)\S+\.e2e\.ts$/;
export const INTEGRATION_SHARD_PROFILE = "scripts/ci/integration-shard-profile.json";
export const E2E_SHARD_PROFILE = "scripts/ci/e2e-shard-profile.json";
/** Measured unit file times for PR planning (unit-time-profile.ts). */
export const UNIT_TIME_PROFILE = "scripts/ci/unit-time-profile.json";
/**
 * Unit files measured faster than this are left out of UNIT_TIME_PROFILE:
 * the source estimate (pr-fast-plan.ts estimatedUnitSeconds) is within a few
 * seconds for them, and the profile stays small.
 */
export const UNIT_TIME_PROFILE_MINIMUM_MILLISECONDS = 10_000;
/** Measured unit file times for Batch unit shards (unit-shard-profile.ts). */
export const UNIT_SHARD_PROFILE = "scripts/ci/unit-shard-profile.gen.json";
const TEST_SOURCE_DIRECTORIES = ["apps", "examples", "packages", "scripts", "test"];

export type ShardWeightResolution = {
  mode: "profile" | "source-bytes";
  weights: ReadonlyMap<string, number> | null;
  reason: string;
  profileSha256: string | null;
};

export const OPT_IN_TESTS: Readonly<Record<string, string>> = {
  "apps/worker/test/skill-checkout-synchronous-live.e2e.ts":
    "is retained for explicitly pinned sandbox Skill checkout, execution, and publish acceptance using a deterministic adapter or existing Codex credentials",
  "apps/api/test/native-report-delivery.test.ts":
    "requires a verified native runtime and real PostgreSQL and is owned by the required package-contracts gate",
  "apps/api/test/native-spreadsheet-transaction-order.test.ts":
    "requires a verified native runtime and real PostgreSQL and is owned by the required package-contracts gate",
  "test/integration/workspace-capture.integration.ts":
    "requires an already-running real dev stack and is owned by the live workspace-capture gate",
  "test/e2e/secrets-gate.e2e.ts":
    "requires an already-running localstack (and Gateway credits for real-model scenarios) and is owned by the secrets full-stack gate",
  "test/e2e/artifact-spreadsheet-canvas.browser.e2e.ts":
    "requires cross-browser artifact evidence and is owned by the curated browser-acceptance gate",
  "test/e2e/artifact-spreadsheet-scroll.browser.e2e.ts":
    "requires artifact workbench setup and is owned by the curated browser-acceptance gate",
  "test/e2e/artifact-static-renderer.browser.e2e.ts":
    "requires artifact workbench setup and is owned by the curated browser-acceptance gate",
  "test/e2e/editable-artifacts.browser.e2e.ts":
    "requires native artifact setup and visual evidence and is owned by the curated browser-acceptance gate",
  "test/e2e/browser.e2e.ts": "is retained for the explicit full E2E command outside default CI",
  "test/e2e/capabilities.browser.e2e.ts":
    "is retained for dedicated capability acceptance outside default CI",
  "test/e2e/channel-a.e2e.ts":
    "requires dedicated channel and sandbox acceptance outside default CI",
  "test/e2e/codex-overview.e2e.ts":
    "requires dedicated entitlement evidence and is owned by the curated browser-acceptance gate",
  "test/e2e/custom-api-control-center.browser.e2e.ts":
    "requires dedicated capabilities evidence and is owned by the curated browser-acceptance gate",
  "test/e2e/fleet-policy.browser.e2e.ts":
    "is retained for dedicated fleet-policy acceptance outside default CI",
  "test/e2e/knowledge-surfaces.browser.e2e.ts":
    "requires dedicated responsive visual evidence and is owned by the curated browser-acceptance gate",
  "test/e2e/organization-onboarding-acceptance.e2e.ts":
    "requires a real FORCE-RLS PostgreSQL boundary and browser evidence and is owned by the curated onboarding gate",
  "test/e2e/browser-accounts-acceptance.e2e.ts":
    "requires actual Better Auth users, a real FORCE-RLS PostgreSQL boundary, and Chromium/Firefox/WebKit popup and cookie evidence in the account-acceptance lane",
  "test/e2e/browser-account-request-observation.browser.e2e.ts":
    "requires native Chromium request-header evidence and is owned by the Chromium account-acceptance lane",
  "test/e2e/queue-surface.browser.e2e.ts":
    "requires dedicated queue-surface evidence and is owned by the curated browser-acceptance gate",
  "test/e2e/react-demo-mobile.browser.e2e.ts":
    "is retained for dedicated deployed-demo acceptance outside default CI",
  "test/e2e/realtime-demo.browser.e2e.ts":
    "requires dedicated public-demo evidence and is owned by the curated browser-acceptance gate",
  "test/e2e/source-packages-control-center.browser.e2e.ts":
    "requires dedicated capabilities evidence and is owned by the curated browser-acceptance gate",
  "test/e2e/rig-setup.e2e.ts": "requires dedicated rig lifecycle acceptance outside default CI",
  "test/e2e/rig-verification.e2e.ts":
    "requires dedicated rig verification acceptance outside default CI",
  "test/e2e/sandbox.e2e.ts": "requires dedicated sandbox acceptance outside default CI",
  "test/e2e/session-header.browser.e2e.ts":
    "is retained for dedicated session-header acceptance outside default CI",
  "test/e2e/session-pins.browser.e2e.ts":
    "requires dedicated FORCE-RLS visual evidence and is owned by the curated browser-acceptance gate",
  "test/e2e/session-search.browser.e2e.ts":
    "requires real history-search API and responsive browser evidence and is owned by the curated interaction gate",
  "test/e2e/slack-oauth.browser.e2e.ts":
    "requires dedicated Slack OAuth acceptance outside default CI",
  "test/e2e/timeline-exchange-fold.browser.e2e.ts":
    "requires dedicated exchange-fold interaction acceptance and is owned by the curated browser-acceptance gate",
  "test/e2e/timeline-scroll.browser.e2e.ts":
    "requires dedicated timeline interaction acceptance and is owned by the curated browser-acceptance gate",
  "test/e2e/timeline-tip-follow.browser.e2e.ts":
    "requires dedicated timeline-tip interaction acceptance and is owned by the curated browser-acceptance gate",
  "test/e2e/transcription.browser.e2e.ts":
    "requires dedicated transcription evidence outside default CI",
  "test/e2e/user-message-disclosure.browser.e2e.ts":
    "requires dedicated disclosure acceptance and is owned by the curated browser-acceptance gate",
  "test/e2e/voice-recording-storage.browser.e2e.ts":
    "requires dedicated recording-storage acceptance outside default CI",
  "test/e2e/workbench.browser.e2e.ts":
    "requires dedicated workbench visual evidence and is owned by the curated browser-acceptance gate",
  "packages/runtime/test/codex-live.e2e.ts":
    "requires explicit live Codex credentials and is owned by the provider-live gate",
  "apps/worker/test/desktop-image.e2e.ts":
    "builds the full desktop image and is owned by the path-filtered weekly desktop-image workflow",
  "test/e2e/opstream-runner.e2e.ts":
    "requires an explicitly built real Rust runner plus nats-server and is owned by the agent op-stream conformance gate",
};

function normalizePath(path: string): string {
  return path.split(sep).join("/");
}

export function createWorkspaceGraph(): WorkspaceGraph {
  // The complete graph intentionally includes devDependencies and therefore has
  // legitimate test-helper cycles. Reachability is cycle-safe; only publish
  // builds require a DAG and use topologicallySortedPackages separately.
  const packages = workspacePackages();
  const byDirectory = new Map(packages.map((pkg) => [normalizePath(pkg.dir), pkg]));
  const byName = new Map(packages.map((pkg) => [pkg.name, pkg]));
  const dependencies = new Map<string, Set<string>>();
  const dependents = new Map<string, Set<string>>();

  for (const pkg of packages) {
    dependencies.set(pkg.name, new Set());
    dependents.set(pkg.name, new Set());
  }
  for (const pkg of packages) {
    for (const field of ALL_DEP_FIELDS) {
      const entries = pkg.packageJson[field] as Record<string, string> | undefined;
      for (const dependency of Object.keys(entries ?? {})) {
        if (!byName.has(dependency)) continue;
        dependencies.get(pkg.name)?.add(dependency);
        dependents.get(dependency)?.add(pkg.name);
      }
    }
  }

  return { packages, byDirectory, byName, dependencies, dependents };
}

export function workspaceForPath(
  graph: WorkspaceGraph,
  path: string,
): WorkspacePackage | undefined {
  const normalized = normalizePath(path);
  let best: WorkspacePackage | undefined;
  for (const [directory, pkg] of graph.byDirectory) {
    if (normalized === directory || normalized.startsWith(`${directory}/`)) {
      if (!best || directory.length > best.dir.length) best = pkg;
    }
  }
  return best;
}

export function transitiveDependents(graph: WorkspaceGraph, names: Iterable<string>): Set<string> {
  const result = new Set<string>();
  const pending = [...names].sort();
  while (pending.length > 0) {
    const name = pending.shift();
    if (!name || result.has(name)) continue;
    result.add(name);
    for (const dependent of [...(graph.dependents.get(name) ?? [])].sort()) {
      if (!result.has(dependent)) pending.push(dependent);
    }
  }
  return result;
}

export function transitiveDependencies(
  graph: WorkspaceGraph,
  names: Iterable<string>,
): Set<string> {
  const result = new Set<string>();
  const pending = [...names].sort();
  while (pending.length > 0) {
    const name = pending.shift();
    if (!name || result.has(name)) continue;
    result.add(name);
    for (const dependency of [...(graph.dependencies.get(name) ?? [])].sort()) {
      if (!result.has(dependency)) pending.push(dependency);
    }
  }
  return result;
}

export function typecheckProjects(graph = createWorkspaceGraph()): string[] {
  const projects = [
    "scripts/batcher",
    "scripts/ci",
    "scripts/operator",
    "scripts/public-api",
    "scripts/release",
    "scripts/agent-behavior-eval",
    "scripts/integration-eval",
    "scripts/reviewer-eval",
    "scripts/verify",
  ].filter((directory) => existsSync(join(directory, "tsconfig.json")));
  for (const pkg of graph.packages) {
    if (existsSync(join(pkg.dir, "tsconfig.json"))) projects.push(normalizePath(pkg.dir));
  }
  return projects;
}

function walkFiles(root: string, directory: string, files: string[]): void {
  if (!existsSync(directory)) return;
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) walkFiles(root, path, files);
    else if (entry.isFile()) files.push(normalizePath(relative(root, path)));
  }
}

export function discoverTestFiles(root = process.cwd()): {
  unit: string[];
  integration: string[];
  e2e: string[];
} {
  const files: string[] = [];
  for (const directory of TEST_SOURCE_DIRECTORIES) {
    walkFiles(root, join(root, directory), files);
  }
  return {
    unit: files.filter((path) => UNIT_TEST_PATTERN.test(path) && !OPT_IN_TESTS[path]).sort(),
    integration: files
      .filter((path) => INTEGRATION_TEST_PATTERN.test(path) && !OPT_IN_TESTS[path])
      .sort(),
    e2e: files.filter((path) => E2E_TEST_PATTERN.test(path) && !OPT_IN_TESTS[path]).sort(),
  };
}

export function assertTestTierMapComplete(root = process.cwd()): void {
  const files: string[] = [];
  for (const directory of TEST_SOURCE_DIRECTORIES) {
    walkFiles(root, join(root, directory), files);
  }
  for (const path of Object.keys(OPT_IN_TESTS)) {
    if (!files.includes(path)) throw new Error(`stale opt-in test mapping: ${path}`);
  }
  const discovered = discoverTestFiles(root);
  const selected = new Set([...discovered.unit, ...discovered.integration, ...discovered.e2e]);
  for (const path of files.filter(
    (candidate) =>
      UNIT_TEST_PATTERN.test(candidate) ||
      INTEGRATION_TEST_PATTERN.test(candidate) ||
      E2E_TEST_PATTERN.test(candidate),
  )) {
    if (!selected.has(path) && !OPT_IN_TESTS[path]) {
      throw new Error(`unmapped unit/integration/e2e test: ${path}`);
    }
  }
}

export function usesBrowserRunner(path: string): boolean {
  return (
    path === "test/e2e/browser.e2e.ts" ||
    path === "test/e2e/codex-overview.e2e.ts" ||
    path.endsWith(".browser.e2e.ts")
  );
}

export function deterministicShards(
  root: string,
  files: readonly string[],
  count: number,
  weights?: ReadonlyMap<string, number>,
): string[][] {
  if (!Number.isSafeInteger(count) || count < 1) throw new Error("shard count must be >= 1");
  const shards = Array.from({ length: count }, () => ({ weight: 0, files: [] as string[] }));
  const weighted = [...new Set(files)].map((path) => ({
    path,
    weight:
      weights?.get(path) ?? (existsSync(join(root, path)) ? statSync(join(root, path)).size : 0),
  }));
  weighted.sort((a, b) => b.weight - a.weight || a.path.localeCompare(b.path));
  for (const item of weighted) {
    const target = shards.reduce((best, shard, index) => {
      const bestShard = shards[best];
      if (!bestShard) return index;
      return shard.weight < bestShard.weight ? index : best;
    }, 0);
    const shard = shards[target];
    if (!shard) throw new Error(`missing deterministic shard ${target}`);
    shard.files.push(item.path);
    shard.weight += item.weight;
  }
  return shards.map((shard) => shard.files.sort());
}

export function integrationShardWeights(
  root = process.cwd(),
  profilePath = join(root, INTEGRATION_SHARD_PROFILE),
): ShardWeightResolution {
  return testShardWeights(root, "integration", profilePath);
}

export function e2eShardWeights(
  root = process.cwd(),
  profilePath = join(root, E2E_SHARD_PROFILE),
): ShardWeightResolution {
  return testShardWeights(root, "e2e", profilePath);
}

/**
 * Measured unit file times (milliseconds of one file's Bun process in a Batch
 * unit shard), fenced like the E2E profile. A file the profile does not list
 * (fast, or new) has no weight: callers estimate it from its source.
 */
export function unitTimeWeights(
  root = process.cwd(),
  profilePath = join(root, UNIT_TIME_PROFILE),
): ShardWeightResolution {
  return testShardWeights(root, "unit", profilePath, { estimateAdded: false });
}

export function unitShardWeights(
  root = process.cwd(),
  profilePath = join(root, UNIT_SHARD_PROFILE),
): ShardWeightResolution {
  return testShardWeights(root, "unit", profilePath);
}

function testShardWeights(
  root: string,
  tier: "integration" | "e2e" | "unit",
  profilePath: string,
  // False for a profile that lists only some files (UNIT_TIME_PROFILE): a file
  // it does not list keeps its caller's estimate rather than a size-based one.
  { estimateAdded = true }: { estimateAdded?: boolean } = {},
): ShardWeightResolution {
  try {
    const bytes = readFileSync(profilePath);
    const parsed = JSON.parse(bytes.toString("utf8")) as {
      schemaVersion?: unknown;
      tier?: unknown;
      units?: unknown;
      environment?: {
        platform?: unknown;
        architecture?: unknown;
        bunVersion?: unknown;
        bunVersionFileSha256?: unknown;
        serviceImagesPath?: unknown;
        serviceImagesSha256?: unknown;
        dependencyLockSha256?: unknown;
        browserRunnerSha256?: unknown;
      };
      entries?: Record<string, { sha256?: unknown; planningWeight?: unknown }>;
    };
    if (parsed.schemaVersion !== 1 || parsed.tier !== tier || parsed.units !== "milliseconds") {
      throw new Error("unsupported schema, tier, or units");
    }
    const environment = parsed.environment;
    if (
      !environment ||
      environment.platform !== process.platform ||
      environment.architecture !== process.arch ||
      typeof environment.bunVersion !== "string" ||
      typeof environment.bunVersionFileSha256 !== "string"
    ) {
      throw new Error("profile environment does not match this runner's platform");
    }
    const hashFile = (path: string): string =>
      createHash("sha256")
        .update(readFileSync(join(root, path)))
        .digest("hex");
    // A toolchain, dependency or runner change shifts file times a little. It
    // never makes them worse estimates than source size, and falling back to
    // source size puts the slowest suites together and overruns the shard
    // deadline. Plan with the measured times and report what drifted; a
    // refreshed profile restores exact evidence.
    const drift: string[] = [];
    if (environment.bunVersion !== Bun.version) drift.push("Bun runtime");
    if (hashFile(".bun-version") !== environment.bunVersionFileSha256) drift.push("Bun pin");
    if (tier === "integration") {
      if (
        typeof environment.serviceImagesPath !== "string" ||
        typeof environment.serviceImagesSha256 !== "string"
      ) {
        throw new Error("profile service-image fence is missing");
      }
      if (hashFile(environment.serviceImagesPath) !== environment.serviceImagesSha256) {
        drift.push("service images");
      }
    } else if (tier === "e2e") {
      if (
        typeof environment.dependencyLockSha256 !== "string" ||
        typeof environment.browserRunnerSha256 !== "string"
      ) {
        throw new Error("profile dependency or browser runner fence is missing");
      }
      if (hashFile("bun.lock") !== environment.dependencyLockSha256) drift.push("dependency lock");
      if (hashFile("scripts/run-browser-e2e.ts") !== environment.browserRunnerSha256) {
        drift.push("browser runner");
      }
    } else {
      if (typeof environment.dependencyLockSha256 !== "string") {
        throw new Error("profile dependency fence is missing");
      }
      if (hashFile("bun.lock") !== environment.dependencyLockSha256) drift.push("dependency lock");
    }
    if (!parsed.entries || Array.isArray(parsed.entries))
      throw new Error("entries must be an object");
    for (const [path, entry] of Object.entries(parsed.entries)) {
      if (!entry || typeof entry.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
        throw new Error(`invalid content hash for ${path}`);
      }
      if (!Number.isSafeInteger(entry.planningWeight) || Number(entry.planningWeight) < 1) {
        throw new Error(`invalid planning weight for ${path}`);
      }
    }
    // Ordinary test edits must not discard every other file's timing either. A
    // changed file keeps its last measured time (its closest estimate); a new
    // file is estimated from its size at the profile's median milliseconds per
    // byte.
    const discovered = discoverTestFiles(root)[tier];
    const sizeOf = (path: string) => Math.max(1, statSync(join(root, path)).size);
    const weights = new Map<string, number>();
    const changed: string[] = [];
    const added: string[] = [];
    const millisecondsPerByte: number[] = [];
    for (const path of discovered) {
      const entry = parsed.entries[path];
      if (!entry) {
        added.push(path);
        continue;
      }
      const actual = createHash("sha256")
        .update(readFileSync(join(root, path)))
        .digest("hex");
      const weight = Number(entry.planningWeight);
      if (actual === entry.sha256) millisecondsPerByte.push(weight / sizeOf(path));
      else changed.push(path);
      weights.set(path, weight);
    }
    if (discovered.length > 0 && weights.size === 0) {
      throw new Error(`profile has no entry for any discovered ${tier} test`);
    }
    if (added.length > 0 && estimateAdded) {
      if (millisecondsPerByte.length === 0) {
        throw new Error(`profile has no current entry to estimate new ${tier} tests from`);
      }
      millisecondsPerByte.sort((left, right) => left - right);
      const median = millisecondsPerByte[Math.floor((millisecondsPerByte.length - 1) / 2)]!;
      for (const path of added) weights.set(path, Math.max(1, Math.round(median * sizeOf(path))));
    }
    const estimated = !estimateAdded
      ? changed.length > 0
        ? `; estimated ${changed.length} changed file(s) from their last timing`
        : ""
      : changed.length + added.length > 0
        ? `; estimated ${changed.length} changed file(s) from their last timing and ${added.length} new file(s) from size`
        : "";
    const drifted = drift.length > 0 ? `; measured before a ${drift.join(", ")} change` : "";
    return {
      mode: "profile",
      weights,
      reason: `content-fenced ${tier} planning profile${estimated}${drifted}`,
      profileSha256: createHash("sha256").update(bytes).digest("hex"),
    };
  } catch (error) {
    return {
      mode: "source-bytes",
      weights: null,
      reason: errorMessage(error),
      profileSha256: null,
    };
  }
}

export function deterministicFileBatches(files: readonly string[], batchSize: number): string[][] {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new Error("unit batch size must be a positive integer");
  }
  const batches: string[][] = [];
  for (let index = 0; index < files.length; index += batchSize) {
    batches.push(files.slice(index, index + batchSize));
  }
  return batches;
}

export function fileUsesProcessGlobalTestState(root: string, path: string): boolean {
  if (path.endsWith(".tsx") || path.startsWith("apps/web/")) return true;
  if (!existsSync(join(root, path))) return true;
  const source = readFileSync(join(root, path), "utf8");
  return /\bmock\.module\s*\(|GlobalRegistrator\.(?:register|unregister)\s*\(|\bdelete\s+process\.env(?:\s*\[|\.)|process\.env(?:\s*\[[^\]]+\]|\.[A-Za-z_$][\w$]*)\s*=|Object\.assign\s*\(\s*process\.env\b/.test(
    source,
  );
}
