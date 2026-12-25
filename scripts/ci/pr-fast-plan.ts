import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { BROWSER_ACCEPTANCE_TESTS, directTestWorkspaces, type ImpactPlan } from "./impact";
import { changedTextOfDiff, gitDiff, mentionScores } from "./diff-mentions";
import { MissingBlobsError } from "./git-blobs";
import {
  sourceMutatesSharedPostgresRole,
  sourceRequiresExclusiveSharedPostgres,
  sourceSaturatesCpu,
  sourceUsesExplicitTestConcurrency,
  sourceUsesWallClockPerformanceAssertion,
} from "./run-unit-shard";
import {
  changeDistances,
  createFileDependencyGraph,
  importClosure,
  TEST_FILE,
  type FileDependencyGraph,
} from "./test-dependency-graph";
import {
  createWorkspaceGraph,
  deterministicShards,
  discoverTestFiles,
  e2eShardWeights,
  unitTimeWeights,
  workspaceForPath,
  type WorkspaceGraph,
} from "./workspace";

/** Unit files PR CI samples beyond the PR's own tests and the pinned suites. */
export const PR_UNIT_FILE_CAP = 40;
/** At most half the sample goes to tests that mention the change by text. */
export const PR_UNIT_MENTION_CAP = PR_UNIT_FILE_CAP / 2;
/**
 * The PR's own added or changed unit files run in the fast checks, cheapest
 * first, up to this many files and estimated seconds, so the fast job keeps
 * its 15-minute timeout. The rest still run on the PR: first in the sharded
 * "PR shared-module tests" job (selectPrSharedTests), and only those past
 * its shards are deferred to Batch, with a warning. A few slow files (real
 * PostgreSQL suites that wait on timers) count for their measured time, not
 * their number.
 *
 * With the direct tests' and the sample's budgets, the estimate stays near
 * half the unit step's room, as for the E2E shards: a new file has no
 * measured time, and #8574's new PostgreSQL suites took twice to nine times
 * their source estimate (72 of them took the fast checks to 14m54s).
 */
export const PR_AUTHORED_UNIT_CAP = 120;
export const PR_AUTHORED_UNIT_SECONDS = 150;
/**
 * A changed file that at most this many unit test files depend on directly
 * (not counting the PR's own changed tests) is covered by those few tests:
 * they run beyond the ranked sample. A changed hub (the database client,
 * config, an access index) reaches hundreds of tests and stays with the
 * sample. Replaying 40 merges from December 2026 added about 4 files per PR
 * (median 2.5, at most 26).
 */
export const PR_DIRECT_TEST_FAN_IN = 5;
/**
 * At most this many such direct tests run, within this many estimated
 * seconds (as the sample is bounded, so the fast job keeps its 15-minute
 * timeout); the rest go to the sample.
 */
export const PR_DIRECT_UNIT_CAP = 40;
export const PR_DIRECT_UNIT_SECONDS = 120;
/**
 * A changed shared module, such as an access index or a route file, that
 * at most this many unchanged unit test files depend on directly has all of
 * them run in PR CI's sharded "PR shared-module tests" job, beside the fast
 * checks, unless the fast selection already runs them. In the fast job's
 * ranked sample they tie with the module's hundreds of indirect dependents,
 * so a broken direct test went unselected (#8591). The database client,
 * test settings and other mega-hubs (hundreds of direct tests) stay with
 * the sample and Batch.
 */
export const PR_SHARED_TEST_FAN_IN = 80;
/**
 * Estimated seconds (estimatedUnitSeconds) per shared-module shard, and at
 * most this many shards; tests over the cap are deferred to Batch, the most
 * widely shared module's first. Sized so a shard finishes before the fast
 * checks usually do.
 */
export const PR_SHARED_SHARD_SECONDS = 100;
export const PR_SHARED_SHARD_CAP = 6;
/**
 * Dependency patches. They reach tests through node_modules, which the
 * dependency graph does not follow, so a test that a patch breaks looked
 * unrelated and first failed a whole batch (#9399). A PR that changes one
 * runs every unit test, in as many shards as ci.yml's unit shards.
 */
export const PR_PATCH_DIRECTORY = "patches/";
export const PR_PATCH_SHARDS = 14;
/**
 * Estimated seconds one unit file adds to the fast job's unit step, by how
 * run-unit-shard.ts runs it. From Batch CI's per-file times (Batch CI run
 * 46811840630, 4,756 files): an ordinary file averaged 1.6–2.1 s and a real
 * PostgreSQL file 7.7–10.7 s, both in a pool of two processes on the PR
 * runner; a file that runs alone (CPU-saturating, wall-clock-sensitive,
 * exclusive-Postgres, role-mutating or explicitly concurrent) averaged 8.4 s
 * and holds the whole runner.
 */
export const PR_UNIT_SECONDS = { ordinary: 1, postgres: 5, alone: 8 } as const;
/**
 * Unit files the fast job's unit step runs at once (run-unit-shard.ts's
 * pool on the PR runner): a measured file outside the serial phases adds
 * this fraction of its own time.
 */
export const PR_UNIT_PROCESS_POOL = 2;
/**
 * The ranked sample's budget in estimated seconds, on top of the PR's own
 * tests and the pinned suites. A broad-impact PR (full mode: a migration,
 * `bun.lock`, a workflow or an unmapped path) usually has no E2E to hide the
 * fast job behind, so it samples less.
 */
export const PR_UNIT_SAMPLE_SECONDS = { focused: 60, full: 30 } as const;

/** How run-unit-shard.ts runs a unit file, which sets its estimate. */
export type UnitKind = keyof typeof PR_UNIT_SECONDS;

/** A unit file's kind from its source; null when the source is unreadable. */
export function unitKind(path: string, source: string | null): UnitKind | null {
  if (source === null) return null;
  if (
    sourceUsesExplicitTestConcurrency(source) ||
    sourceSaturatesCpu(source) ||
    sourceUsesWallClockPerformanceAssertion(source) ||
    sourceRequiresExclusiveSharedPostgres(source) ||
    sourceMutatesSharedPostgresRole(source)
  )
    return "alone";
  if (/postgres/i.test(path) || /\bacquire\w*TestDatabase\s*\(/.test(source)) return "postgres";
  return "ordinary";
}

/**
 * A unit file's estimated seconds in the fast job: from its measured time
 * (milliseconds of its own Bun process, unitTimeWeights) when the profile
 * has one, otherwise from its source.
 */
export function estimatedUnitSeconds(
  path: string,
  source: string | null,
  measuredMilliseconds?: number,
) {
  const kind = unitKind(path, source);
  if (measuredMilliseconds !== undefined && measuredMilliseconds > 0)
    return measuredMilliseconds / 1000 / (kind === "alone" ? 1 : PR_UNIT_PROCESS_POOL);
  return PR_UNIT_SECONDS[kind ?? "ordinary"];
}

/**
 * The median measured milliseconds of each kind of unit file in a profile.
 * The profile lists only files that took at least
 * UNIT_TIME_PROFILE_MINIMUM_MILLISECONDS, so this is the typical time of a
 * slow file of that kind.
 */
export function medianUnitMilliseconds(
  measured: ReadonlyMap<string, number>,
  read: (path: string) => string | null = readSource,
): Partial<Record<UnitKind, number>> {
  const byKind = new Map<UnitKind, number[]>();
  for (const [path, milliseconds] of measured) {
    const kind = unitKind(path, read(path));
    if (kind && milliseconds > 0) byKind.set(kind, [...(byKind.get(kind) ?? []), milliseconds]);
  }
  const medians: Partial<Record<UnitKind, number>> = {};
  for (const [kind, times] of byKind) {
    times.sort((left, right) => left - right);
    medians[kind] = times[Math.floor((times.length - 1) / 2)]!;
  }
  return medians;
}

/**
 * estimatedUnitSeconds with the measured times of a unit profile, if any.
 * A file in `unmeasured.paths` that the profile lacks (a PR's new test file)
 * counts as its kind's measured median instead of the source estimate: new
 * files written with a change run like the slow files already measured,
 * well above the fixed guesses.
 */
export function unitSecondsWithProfile(
  measured: ReadonlyMap<string, number> | null,
  read: (path: string) => string | null = readSource,
  unmeasured?: {
    paths: ReadonlySet<string>;
    medians: Partial<Record<UnitKind, number>>;
  },
): (path: string) => number {
  return (path) => {
    const source = read(path);
    const kind = unmeasured?.paths.has(path) ? unitKind(path, source) : null;
    return estimatedUnitSeconds(
      path,
      source,
      measured?.get(path) ?? (kind ? unmeasured?.medians[kind] : undefined),
    );
  };
}

function readSource(path: string) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/**
 * How a test relates to the change, beyond its workspace. Both come from the
 * PR head's tree; without them (unit tests of this module, or a graph that
 * failed to build) selection falls back to the directly touched packages.
 */
export type PrSelectionSignals = {
  /**
   * Dependency distance from a file to the nearest changed file
   * (test-dependency-graph.ts), following imports and files named by path;
   * undefined when it reaches none.
   */
  distance: (path: string) => number | undefined;
  /** How specifically a test mentions changed symbols or text (diff-mentions.ts); 0 if not. */
  mention: (path: string) => number;
  /**
   * Distance to the nearest changed test harness file (isHarnessFile), for
   * browser lanes; undefined when it reaches none.
   */
  harnessDistance?: (path: string) => number | undefined;
  /**
   * Whether the change edits the composed prompt itself: a module in the
   * import closure of PR_PROMPT_COMPOSITION (test-dependency-graph.ts
   * `importClosure`).
   */
  promptChanged?: boolean;
  /**
   * Distance to the nearest file a changed workspace package.json can change
   * (manifestReachRoots: its exports decide what importing the package
   * loads, and the graph does not link an import to the manifest); undefined
   * when it reaches none.
   */
  manifestDistance?: (path: string) => number | undefined;
  /**
   * The fewest unit test files that depend directly on any changed file this
   * test itself depends on directly (imports or names by path), not counting
   * changed tests; undefined when it depends on none directly.
   * PR_DIRECT_TEST_FAN_IN or fewer pins the test.
   */
  directTestFanIn?: (path: string) => number | undefined;
  /**
   * For each changed non-test file, the unchanged unit test files depending
   * on it directly (changedTestDependents), for the shared-module tests.
   */
  directTestDependents?: ReadonlyMap<string, readonly string[]>;
};

/**
 * A file that configures or supports tests rather than product code, such as
 * a lane's own `packages/react/test/*.vite.config.ts`. A product config such
 * as `apps/web/vite.config.ts` is not one: the E2E sample covers it by
 * distance, without running every lane that loads the app.
 */
export function isHarnessFile(path: string) {
  return isWorkspaceTestSupport(path);
}

/**
 * Suites that lock an aggregate of many modules, such as the composed system
 * prompt (every prompt module, tool family and setting feeds it). They run on
 * the PR, together, when the nearest of them is within
 * PR_CLOSURE_SUITE_DISTANCE of the change: prompt text, settings flags and
 * the packages they import. Each then runs if it reaches the change at all,
 * since one lock can be far from a change another is next to. Without a
 * graph, they run whenever a change touches `PR_CLOSURE_SUITE_FALLBACK_AREAS`.
 * A suite named by directory covers every test file directly in it.
 */
export const PR_CLOSURE_SUITES: readonly string[] = [
  "packages/runtime/test/agent-instructions/",
  "packages/runtime/test/knowledge-guidance.test.ts",
  "packages/runtime/test/skill-catalog.test.ts",
  "packages/runtime/test/project-skill.test.ts",
  "apps/worker/test/prompt-tool-availability.test.ts",
  "apps/worker/test/compaction-instructions.test.ts",
  "apps/worker/test/context-compaction-agent-instructions.test.ts",
  // Its golden fixture records the composed instructions of a new session.
  "apps/api/test/session-create-golden-postgres.test.ts",
];
/**
 * Where the composed prompt is built. A change to any module these import
 * (followed through imports only, not through a package barrel) is a prompt
 * edit and always runs the closure suites, however far the graph puts the
 * suites from it: a prompt module sits about 6 steps from the locks, as far
 * as unrelated code that only reaches them through a package index.
 */
export const PR_PROMPT_COMPOSITION = [
  "packages/runtime/src/agent-instructions/",
  "packages/runtime/src/operational-instructions.ts",
];
export const PR_CLOSURE_SUITE_FALLBACK_AREAS = [
  "packages/runtime/src/",
  "packages/contracts/src/",
  "packages/config/src/",
  "apps/worker/src/",
];
/**
 * How near (test-dependency-graph.ts distance) the nearest closure suite must
 * be. Over 30 recent main commits it was 0–2 for every change to prompts,
 * config, contracts or the worker, and 4.8–12.8 for the rest (deploy,
 * recordings, voice), which only reach the prompt through a string naming a
 * doc or a package index re-exporting hundreds of modules.
 */
export const PR_CLOSURE_SUITE_DISTANCE = 4;
/**
 * PR E2E budgets, in estimated serial seconds from the E2E shard profile.
 * Authored tests (changed, or importing a changed helper or fixture) may use
 * the whole budget; tests that only depend directly on a touched workspace
 * fill at most one shard. Batch still runs the complete impacted set.
 *
 * A shard's measured time has run up to about 1.6 times its profile estimate
 * (slower runners, timings measured on older trees), so the target is half
 * the shard deadline: a PR shard must not time out on estimate error alone.
 */
/** At most this many PR E2E shard jobs; Batch uses up to eight. */
export const PR_E2E_SHARD_CAP = 4;
/** The E2E shard deadline (ci-e2e-shards.yml `--timeout-seconds`). */
export const E2E_SHARD_DEADLINE_SECONDS = 720;
/** Target estimated seconds per PR E2E shard. */
export const PR_E2E_SHARD_TARGET_SECONDS = E2E_SHARD_DEADLINE_SECONDS / 2;
export const PR_E2E_BUDGET_SECONDS = PR_E2E_SHARD_CAP * PR_E2E_SHARD_TARGET_SECONDS;
export const PR_E2E_DIRECT_BUDGET_SECONDS = PR_E2E_SHARD_TARGET_SECONDS;
type Input = Pick<ImpactPlan, "schemaVersion" | "mode" | "changedFiles" | "unitTests" | "reasons"> &
  Partial<Pick<ImpactPlan, "affectedPackages">>;

function sourceTreeTests(areas: readonly string[], tests: readonly string[]) {
  return tests.map((test) => ({ test, areas }));
}

/**
 * Cross-package inventory tests that failed batches when a PR changed what
 * they enumerate without its own selection reaching them (another package,
 * past the cap, or broad impact). They run on the PR whenever a listed path
 * prefix changes, in addition to the capped direct-package units.
 */
export const PR_INVENTORY_TESTS: readonly { test: string; areas: readonly string[] }[] = [
  {
    test: "apps/api/test/organization-mcp.test.ts",
    areas: ["apps/api/src/", "packages/contracts/src/", "scripts/public-api/surface.gen.json"],
  },
  {
    test: "packages/sdk/test/client-coverage.test.ts",
    areas: ["packages/sdk/src/", "packages/contracts/src/", "scripts/public-api/surface.gen.json"],
  },
  {
    test: "packages/sdk/test/browser-client-surface.test.ts",
    areas: ["packages/sdk/src/", "packages/react/src/", "apps/web/src/"],
  },
  // Walks the native app's import graph across packages: one root import of
  // @opengeni/contracts anywhere on it loads every contract schema on device.
  {
    test: "packages/react-native/test/contracts-root-boundary.test.ts",
    areas: [
      "packages/contracts/src/",
      "packages/contracts/package.json",
      "packages/connect/src/",
      "packages/sdk/src/",
      "packages/react/src/",
      "packages/react-native/src/",
      "apps/mobile/",
    ],
  },
  {
    test: "scripts/workflow-execution-graph.test.ts",
    areas: [".github/", "scripts/workflow-execution-graph"],
  },
  {
    test: "scripts/check-migration-immutability.test.ts",
    areas: ["packages/db/drizzle/", "scripts/check-migration-immutability"],
  },
  // The committed WASM packages carry the hash of the kernel source. Batch rebuilds them byte for
  // byte; this only compares the hash.
  {
    test: "scripts/artifact-kernel-source-identity.test.ts",
    areas: [
      "packages/artifact-tool/kernel/",
      "packages/artifact-kernel-wasm-",
      "scripts/artifact-kernel-source-identity",
    ],
  },
  // Database performance budgets (docs/perf-budgets.md): every migration or
  // query change, including migration PRs whose other units Batch defers.
  {
    test: "packages/db/test/perf-budgets-postgres.test.ts",
    areas: ["packages/db/drizzle/", "packages/db/src/", "packages/db/test/perf-budgets"],
  },
  // Maintenance with nothing due, admin probes and limit reads must take no
  // row lock or transaction ID (they run in read-only transactions). A
  // migration redefines those SQL functions, which no import reaches, and
  // their many callers tie on diff mentions, so the sample can miss it.
  {
    test: "packages/db/test/read-only-subscription-admin-postgres.test.ts",
    areas: [
      "packages/db/drizzle/",
      "packages/db/src/usage-allowances",
      "packages/db/src/session-usage-limits",
    ],
  },
  // Judges the real 1283 migration by the real runtime-posture declarations,
  // and the CLI against a temporary git history.
  {
    test: "scripts/check-migration-previous-release.test.ts",
    areas: [
      "packages/db/src/runtime-posture",
      "packages/db/src/migration-sql",
      "scripts/migration-previous-release",
      "scripts/check-migration-previous-release",
      "scripts/migration-deployment-mode",
      "scripts/migration-rls-backfills",
      "scripts/runtime-posture-baseline",
      "packages/db/src/migration-phases",
    ],
  },
  // The expected test inventory: a new root e2e file must be registered.
  {
    test: "scripts/ci/impact.test.ts",
    areas: ["test/", "scripts/ci/impact", "scripts/run-browser-e2e.ts"],
  },
  {
    test: "scripts/catalog-curation.test.ts",
    areas: ["data/catalog/", "scripts/catalog-curation", "scripts/import-integrations-catalog"],
  },
  // These execute or inspect one production source file by its path.
  {
    test: "apps/worker/test/text-verbosity.test.ts",
    areas: ["apps/worker/src/activities/agent-turn/claim.ts"],
  },
  {
    test: "apps/api/test/channel-a-routes.test.ts",
    areas: ["apps/api/src/sandbox/channel-a.ts", "apps/api/src/sandbox/channel-a/"],
  },
  // Server-image contracts parse docker/opengeni.Dockerfile by stage; a PR
  // that also changes a workflow defers every unit to Batch, which once
  // ejected a Dockerfile change.
  ...[
    "scripts/workload-image-frozen-install.test.ts",
    "scripts/workload-image-system-packages-contract.test.ts",
    "scripts/release-image-workflow-contract.test.ts",
    "scripts/distrust-embedded-roots.test.ts",
    "scripts/server-runtime-image.test.ts",
    "scripts/workload-sidecar-runtime-image.test.ts",
    "scripts/fetch-shell-tools.test.ts",
    "scripts/image-layer-reuse-contract.test.ts",
  ].map((test) => ({ test, areas: ["docker/"] })),
];

/**
 * Tests that read the source tree itself: a folder's file list, a digest of a
 * file, a pattern no file may contain. No import leads from a new, moved or
 * edited file to them, so the graph can't select them. Each takes at most a
 * few seconds, except the session event writer audit (about 15). Pinned like
 * the inventory tests.
 */
export const PR_SOURCE_TREE_TESTS: readonly { test: string; areas: readonly string[] }[] = [
  ...sourceTreeTests(
    ["apps/worker/src/workflows"],
    [
      "apps/worker/test/orchestrator-session-workflow-pin.test.ts",
      "apps/worker/test/orchestrator-job-workflow-pin.test.ts",
      "apps/worker/test/maintenance-worker-loss-contract.test.ts",
    ],
  ),
  ...sourceTreeTests(
    [
      "packages/db/src/",
      "packages/observability/src/",
      "packages/storage/src/",
      "apps/api/src/",
      "apps/worker/src/activities/",
      "packages/runtime/src/compaction/",
      "packages/runtime/src/sandbox/selfhosted/",
    ],
    ["packages/observability/test/failure-diagnostic.test.ts"],
  ),
  // Checks that the areas above cover every file that test reads.
  ...sourceTreeTests(["packages/observability/src/"], ["scripts/ci/reviewed-source-pins.test.ts"]),
  ...sourceTreeTests(
    ["packages/db/src/"],
    [
      "packages/db/test/module-layout.test.ts",
      "packages/db/test/database-boundary.test.ts",
      "packages/db/test/mcp-account-binding-propagation.test.ts",
    ],
  ),
  ...sourceTreeTests(
    ["packages/db/src/sandbox", "apps/worker/src/", "apps/api/src/sandbox/", "packages/core/src/"],
    ["apps/worker/test/sandbox-reaper-timeout-contract.test.ts"],
  ),
  ...sourceTreeTests(
    ["apps/api/src/"],
    [
      "apps/api/test/connect-owner-state-surface.test.ts",
      "apps/api/test/sandbox-access-import-guard.test.ts",
      "apps/api/test/user-content-headers.test.ts",
    ],
  ),
  ...sourceTreeTests(
    ["packages/db/src/schema/", "packages/db/src/workspace-artifacts", "packages/contracts/src/"],
    ["apps/api/test/workspace-artifact-authority-contract.test.ts"],
  ),
  ...sourceTreeTests(
    ["packages/contracts/"],
    ["packages/contracts/test/entry-point-identity.test.ts"],
  ),
  ...sourceTreeTests(
    ["packages/orchestrator/src/", "apps/api/src/orchestrator", "apps/worker/src/orchestrator"],
    ["packages/orchestrator/test/log-attributes.test.ts"],
  ),
  ...sourceTreeTests(
    ["packages/subscriptions/src/"],
    ["packages/subscriptions/test/policy.test.ts"],
  ),
  // Checks that the deliberate mistakes in scripts/ still find their text.
  ...sourceTreeTests(
    [
      "packages/db/src/subscription-core/",
      "packages/db/test/subscription-core-",
      "packages/subscriptions/src/eligibility.ts",
      "packages/contracts/src/turn-serving-policy.ts",
      "packages/contracts/test/turn-serving-policy.test.ts",
      "packages/config/src/models/turn-execution-policy.ts",
      "packages/config/src/settings/model-serving-fields.ts",
      "packages/config/test/turn-serving-policy.test.ts",
      "apps/worker/src/activities/run-input.ts",
      "apps/worker/test/run-input-serving-policy.test.ts",
    ],
    ["test/subscription-mutations.test.ts"],
  ),
  ...sourceTreeTests(
    ["apps/web/src/", "packages/react/src/", "packages/react/styles/"],
    [
      "apps/web/src/dialog-width-contract.test.ts",
      "apps/web/src/sidebar-treatment-contract.test.ts",
      "apps/web/src/style-invalidation-contract.test.ts",
      "apps/web/src/window-bar-contract.test.ts",
      "apps/web/test/theme-class-guard.test.ts",
      "packages/react/src/app/lib/toast.test.tsx",
      "packages/react/test/no-decorative-gradients.test.ts",
      "packages/react/test/one-control-per-job.test.ts",
    ],
  ),
  ...sourceTreeTests(
    ["apps/web/src/", "packages/react/src/", "packages/react/styles/", "packages/react/demo/"],
    ["test/realtime-public-ownership.test.ts"],
  ),
  // It scans every package, app and script; these hold nearly all it lists.
  // The one other, scripts/dev-seed-design-preview.ts, already selects it.
  ...sourceTreeTests(
    ["packages/db/src/", "scripts/operator/"],
    ["packages/db/test/session-event-writer-audit.test.ts"],
  ),
  ...sourceTreeTests(
    ["apps/", "packages/"],
    [
      "scripts/brand-spelling.test.ts",
      "scripts/integration-definitions-source-contract.test.ts",
      "scripts/integration-facets-source-contract.test.ts",
      "scripts/runtime-skills-source-contract.test.ts",
      "scripts/sandbox-create-admission-boundaries.test.ts",
      "scripts/typed-array-copy.test.ts",
      "test/source-hygiene.test.ts",
    ],
  ),
];

/** Workspaces whose change can break the production web bundle Batch builds. */
export const PR_WEB_BUNDLE_PACKAGES = ["opengeni-web", "@opengeni/browser-extension"];
/** Files outside those packages whose change the production web bundle step checks. */
export const PR_WEB_BUNDLE_FILES = ["scripts/web-bundle-budget.ts"];

type LanePlan = Pick<ImpactPlan, "mode" | "changedFiles" | "e2eTests" | "browserAcceptanceLanes">;
type BrowserLane = ImpactPlan["browserAcceptanceLanes"][number];

/** The same lane-to-job expansion as ci.yml's `browser_lane_matrix`. */
export function browserLaneMatrix(
  lanes: readonly BrowserLane[],
): { lane: BrowserLane; engine: "chromium" | "firefox" | "webkit" }[] {
  return lanes.flatMap((lane) =>
    (lane === "accounts"
      ? (["chromium", "firefox", "webkit"] as const)
      : (["chromium"] as const)
    ).map((engine) => ({ lane, engine })),
  );
}

/** The same shard list shape as ci.yml's `e2e_matrix`. */
export function shardMatrix(total: number) {
  return Array.from({ length: total }, (_, index) => ({ index, number: index + 1, total }));
}

const SOURCE_EXTENSIONS = ["", ".ts", ".tsx", ".js", ".mjs", "/index.ts", "/index.tsx"];

/** Test-support files inside a workspace: its `test/` tree or a fixture. */
export function isWorkspaceTestSupport(path: string) {
  return /(^|\/)(test|tests|__tests__|fixtures?)\//.test(path) || /fixtures?\.[jt]sx?$/.test(path);
}

/**
 * Repository files outside every workspace (shared E2E helpers and fixtures)
 * that a test reaches through relative imports, followed transitively, plus
 * the workspace test-support files (fixtures under a package's `test/`) those
 * imports reach directly. Workspace files are not followed further: product
 * code is covered by workspace impact, not by authorship.
 */
export function repositoryHelperImports(
  test: string,
  graph: WorkspaceGraph,
  read: (path: string) => string | null = (path) => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return null; // Missing, or a directory.
    }
  },
): string[] {
  const seen = new Set<string>();
  const pending = [test];
  while (pending.length > 0) {
    const from = pending.pop()!;
    const source = read(from);
    if (source === null) continue;
    const loader = from.endsWith(".tsx") ? "tsx" : from.endsWith(".js") ? "js" : "ts";
    let specifiers: string[];
    try {
      specifiers = new Bun.Transpiler({ loader }).scanImports(source).map(({ path }) => path);
    } catch {
      continue; // Not a parseable module (for example JSON); nothing to follow.
    }
    for (const specifier of specifiers) {
      if (!specifier.startsWith(".")) continue;
      const base = normalize(join(dirname(from), specifier));
      const resolved = SOURCE_EXTENSIONS.map((ext) => `${base}${ext}`).find(
        (candidate) => read(candidate) !== null,
      );
      if (!resolved || seen.has(resolved)) continue;
      if (workspaceForPath(graph, resolved)) {
        if (isWorkspaceTestSupport(resolved)) seen.add(resolved);
        continue;
      }
      seen.add(resolved);
      pending.push(resolved);
    }
  }
  return [...seen].sort();
}

export type PrBrowserE2eContext = {
  /** Workspaces that own a changed file. */
  touchedWorkspaces: ReadonlySet<string>;
  /** A test's own or declared/imported workspaces; null when unmapped. */
  testWorkspaces: (test: string) => readonly string[] | null;
  /** Repository files outside workspaces (helpers, fixtures) a test imports. */
  testHelpers: (test: string) => readonly string[];
  /** Estimated serial seconds of one E2E file. */
  seconds: (test: string) => number;
  laneTests: Readonly<Record<BrowserLane, readonly string[]>>;
  /** Dependency distance and diff mentions; without them, workspaces only. */
  signals?: PrSelectionSignals | undefined;
};

/**
 * Files that define how a lane runs (its reusable job, its PR caller and its
 * runners). Changing one runs that lane on the PR even when no test changed,
 * so a broken lane definition fails the PR rather than a batch.
 */
export const PR_LANE_DEFINITIONS = {
  e2e: [
    ".github/workflows/ci-e2e-shards.yml",
    ".github/workflows/pr-ci.yml",
    ".github/actions/playwright-browsers/",
    "scripts/ci/run-test-shard.ts",
    "scripts/ci/profile-command.ts",
    "scripts/ci/workspace.ts",
    "scripts/ci/e2e-shard-profile.json",
    "scripts/run-browser-e2e.ts",
  ],
  browser: [
    ".github/workflows/ci-browser-acceptance.yml",
    ".github/workflows/pr-ci.yml",
    ".github/actions/playwright-browsers/",
    "scripts/run-browser-e2e.ts",
  ],
} as const;

/**
 * The E2E files and browser acceptance lanes PR CI runs, so a PR's own
 * deterministic browser failure is found before it can fail a batch of PRs.
 * Batch still runs the complete impacted set; this only runs part of it first.
 *
 * Batch impact is transitive, so most product changes select nearly every
 * browser test, too many to run on every PR push. The PR runs, from the
 * impacted set:
 * - authored tests: a changed test, or one importing a changed helper or
 *   fixture, in E2E and in the browser acceptance lanes;
 * - a sample within one shard's budget of the E2E tests of a touched
 *   workspace, or that mention the change or import or name a changed file:
 *   mentions first, then by dependency distance, then cheapest first;
 * - when a lane's own definition changes (PR_LANE_DEFINITIONS), that lane:
 *   every impacted browser lane, or the cheapest one-shard E2E sample.
 * A CI or toolchain fence does not hide either. Whatever does not fit is
 * listed as deferred to Batch.
 */
export function selectPrBrowserE2e(plan: LanePlan, context: PrBrowserE2eContext) {
  const changed = new Set(plan.changedFiles);
  const defines = (paths: readonly string[]) =>
    plan.changedFiles.some((file) =>
      paths.some((path) => file === path || (path.endsWith("/") && file.startsWith(path))),
    );
  const e2eDefinition = defines(PR_LANE_DEFINITIONS.e2e);
  const browserDefinition = defines(PR_LANE_DEFINITIONS.browser);
  const authored = (test: string) =>
    changed.has(test) || context.testHelpers(test).some((path) => changed.has(path));
  const distance = (test: string) => context.signals?.distance(test) ?? Number.POSITIVE_INFINITY;
  const mention = (test: string) => context.signals?.mention(test) ?? 0;
  // Candidates: tests of a touched workspace, and tests that mention the
  // change or import or name a changed file themselves. Reaching the change
  // further away only orders them: most product changes reach nearly every
  // browser test through the SDK, and the sample is one shard.
  const direct = (test: string) =>
    e2eDefinition ||
    mention(test) > 0 ||
    distance(test) <= 1 ||
    (context.testWorkspaces(test) ?? []).some((name) => context.touchedWorkspaces.has(name));
  const impacted = [...new Set(plan.e2eTests)];
  const cost = new Map(impacted.map((path) => [path, Math.max(0, context.seconds(path))]));
  const cheapest = (a: string, b: string) =>
    cost.get(a)! - cost.get(b)! || (a < b ? -1 : a > b ? 1 : 0);
  const authoredTests = impacted.filter(authored).sort(cheapest);
  // Tests that mention the change first, then the nearest by dependency
  // distance (a test reading the build output a changed config shapes is
  // one step away), then the cheapest: the one-shard budget goes to the tests
  // most likely to fail, not the most tests.
  const related = (a: string, b: string) =>
    mention(b) - mention(a) || distance(a) - distance(b) || cheapest(a, b);
  const directTests = impacted.filter((path) => !authored(path) && direct(path)).sort(related);
  const e2eTests: string[] = [];
  let estimatedSeconds = 0;
  const fill = (tests: readonly string[], budget: number) => {
    for (const path of tests) {
      if (estimatedSeconds + cost.get(path)! > budget) continue;
      e2eTests.push(path);
      estimatedSeconds += cost.get(path)!;
    }
  };
  fill(authoredTests, PR_E2E_BUDGET_SECONDS);
  fill(
    directTests,
    Math.min(PR_E2E_BUDGET_SECONDS, estimatedSeconds + PR_E2E_DIRECT_BUDGET_SECONDS),
  );
  e2eTests.sort();
  const selected = new Set(e2eTests);
  const deferred = (tests: readonly string[]) => tests.filter((path) => !selected.has(path)).sort();
  const e2eShards = prE2eShardCount(e2eTests, cost, estimatedSeconds);
  // A lane runs when one of its tests is authored, or reads or imports a
  // changed file directly (such as its own harness vite config).
  const browserAcceptanceLanes = plan.browserAcceptanceLanes.filter(
    (lane) =>
      browserDefinition ||
      (context.laneTests[lane] ?? []).some(
        (test) =>
          authored(test) ||
          (context.signals?.harnessDistance?.(test) ?? Number.POSITIVE_INFINITY) <= 1,
      ),
  );
  return {
    e2eTests,
    e2eShards,
    browserAcceptanceLanes,
    summary: {
      policy: context.signals
        ? "authored-plus-related-sample-v2"
        : "authored-plus-direct-sample-v1",
      e2eMentioned: directTests.filter((path) => mention(path) > 0).length,
      laneDefinitionsChanged: { e2e: e2eDefinition, browser: browserDefinition },
      e2eImpactedCount: impacted.length,
      e2eAuthored: authoredTests.length,
      e2eDirect: directTests.length,
      e2eSelectedCount: e2eTests.length,
      e2eEstimatedSeconds: Math.round(estimatedSeconds),
      e2eShards,
      e2eDeferredAuthored: deferred(authoredTests),
      e2eDeferredDirectCount: deferred(directTests).length,
      browserImpactedLanes: plan.browserAcceptanceLanes,
      browserAcceptanceLanes,
      browserJobCount: browserLaneMatrix(browserAcceptanceLanes).length,
    },
  };
}

/**
 * Enough shards for the estimated total, plus more (up to the cap) while the
 * busiest shard, packed exactly as run-test-shard.ts packs it, is over the
 * target. A single file over the target cannot be split, so it does not add
 * shards on its own.
 */
function prE2eShardCount(
  tests: readonly string[],
  cost: ReadonlyMap<string, number>,
  estimatedSeconds: number,
) {
  if (tests.length === 0) return 0;
  const limit = Math.min(PR_E2E_SHARD_CAP, tests.length);
  const largest = Math.max(...tests.map((path) => cost.get(path) ?? 0));
  const busiest = (count: number) =>
    Math.max(
      ...deterministicShards("", tests, count, cost).map((files) =>
        files.reduce((sum, path) => sum + (cost.get(path) ?? 0), 0),
      ),
    );
  let count = Math.min(
    limit,
    Math.max(1, Math.ceil(estimatedSeconds / PR_E2E_SHARD_TARGET_SECONDS)),
  );
  while (count < limit && busiest(count) > Math.max(PR_E2E_SHARD_TARGET_SECONDS, largest)) count++;
  return count;
}

/**
 * A GitHub warning annotation naming authored E2E tests that did not fit the
 * PR budget, so the author sees which of their own tests only Batch will run.
 */
export function deferredAuthoredWarning(deferred: readonly string[]) {
  if (deferred.length === 0) return null;
  const escape = (text: string) =>
    text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
  return `::warning title=Authored E2E tests deferred to Batch::${escape(
    `${deferred.length} changed or fixture-affected E2E test(s) exceed the PR budget and run only in Batch:\n${deferred.join("\n")}`,
  )}`;
}

/**
 * A GitHub warning naming the PR's own unit files that fit neither the fast
 * checks nor the shared-module shards, which only Batch runs.
 */
export function deferredAuthoredUnitWarning(deferred: readonly string[]) {
  if (deferred.length === 0) return null;
  const escape = (text: string) =>
    text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
  return `::warning title=Authored unit tests deferred to Batch::${escape(
    `${deferred.length} changed unit test file(s) fit neither the fast checks nor the shared-module shards and run only in Batch:\n${deferred.join("\n")}`,
  )}`;
}

/** Test files of the closure suites, from a list of candidate test paths. */
export function closureSuiteTests(tests: readonly string[]): string[] {
  return tests.filter((path) =>
    PR_CLOSURE_SUITES.some((suite) =>
      suite.endsWith("/")
        ? path.startsWith(suite) && !path.slice(suite.length).includes("/")
        : path === suite,
    ),
  );
}

/**
 * Admission sampling only; the original full Batch plan is never changed.
 *
 * PR CI runs, from the tests Batch would run:
 * - the PR's own added or changed unit files, in every mode but docs, so a
 *   workflow, root-file or patch change that makes Batch run everything no
 *   longer defers the PR's own tests: cheapest first, within
 *   PR_AUTHORED_UNIT_CAP files and PR_AUTHORED_UNIT_SECONDS; the rest are
 *   returned as `authoredOverflow` for the shared-module shards;
 * - pinned inventory tests (PR_INVENTORY_TESTS) and closure suites
 *   (PR_CLOSURE_SUITES);
 * - a sample of at most PR_UNIT_FILE_CAP files and PR_UNIT_SAMPLE_SECONDS
 *   estimated seconds: tests that mention changed symbols or text (at most
 *   PR_UNIT_MENTION_CAP), then tests by dependency distance to the change
 *   (imports and files named by path, such as a config a test reads), then
 *   the rest of the directly touched packages' tests. Ties go to tests in a
 *   touched workspace, then the cheapest; a file over the remaining budget is
 *   skipped for a cheaper one.
 */
export function selectPrFastPlan<T extends Input>(
  plan: T,
  packageDirectories: readonly string[],
  exists: (path: string) => boolean = existsSync,
  signals?: PrSelectionSignals | undefined,
  seconds: (path: string) => number = (path) => estimatedUnitSeconds(path, readSource(path)),
) {
  if (
    plan.schemaVersion !== 1 ||
    !["full", "focused", "docs"].includes(plan.mode) ||
    !Array.isArray(plan.changedFiles) ||
    !Array.isArray(plan.unitTests) ||
    !Array.isArray(plan.reasons) ||
    [...plan.changedFiles, ...plan.unitTests].some((path) => typeof path !== "string")
  )
    throw new Error("Invalid PR impact plan");
  const directories = [...packageDirectories].sort((a, b) => b.length - a.length);
  const owner = (path: string) =>
    directories.find((dir) => path === dir || path.startsWith(`${dir}/`));
  const touched = new Set(
    plan.changedFiles.map(owner).filter((dir): dir is string => Boolean(dir)),
  );
  const inventory = [...new Set(plan.unitTests)];
  const changed = new Set(plan.changedFiles);
  const docs = plan.mode === "docs";
  const byPath = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  // Costed lazily: a source is read only once the sample reaches its group of
  // equally related tests, not for each of thousands of candidates.
  const costs = new Map<string, number>();
  const cost = (path: string) => {
    let value = costs.get(path);
    if (value === undefined) costs.set(path, (value = Math.max(0, seconds(path))));
    return value;
  };
  const authoredAll = docs ? [] : inventory.filter((path) => changed.has(path)).sort(byPath);
  // Cheapest first, so a few slow files leave the fast checks to many quick
  // ones; the slow ones go to the shared-module shards, which run beside it.
  const authored: string[] = [];
  let authoredSeconds = 0;
  for (const path of [...authoredAll].sort((a, b) => cost(a) - cost(b) || byPath(a, b))) {
    if (authored.length >= PR_AUTHORED_UNIT_CAP) break;
    if (authoredSeconds + cost(path) > PR_AUTHORED_UNIT_SECONDS) break;
    authored.push(path);
    authoredSeconds += cost(path);
  }
  authored.sort(byPath);
  // Inventory tests read other packages' sources, so the impact plan may not
  // list them for a change in their area; they only need to exist.
  const pinnedInventory = [...PR_INVENTORY_TESTS, ...PR_SOURCE_TREE_TESTS]
    .filter(
      ({ test, areas }) =>
        !docs &&
        exists(test) &&
        plan.changedFiles.some((path) => areas.some((area) => path.startsWith(area))),
    )
    .map(({ test }) => test);
  const reachedSuites = docs
    ? []
    : closureSuiteTests(inventory).filter((test) =>
        signals
          ? signals.distance(test) !== undefined
          : plan.changedFiles.some((path) =>
              PR_CLOSURE_SUITE_FALLBACK_AREAS.some((area) => path.startsWith(area)),
            ),
      );
  const nearestSuite = Math.min(
    ...reachedSuites.map((test) => signals?.distance(test) ?? 0),
    Number.POSITIVE_INFINITY,
  );
  // A prompt edit runs every lock; another change runs those it reaches once
  // the nearest is close.
  const closureSuites = docs
    ? []
    : signals?.promptChanged
      ? closureSuiteTests(inventory)
      : nearestSuite <= PR_CLOSURE_SUITE_DISTANCE
        ? reachedSuites
        : [];
  const pinned = [...new Set([...pinnedInventory, ...closureSuites])].filter(
    (path) => !authored.includes(path),
  );
  // A changed pinned suite runs with the pins; nothing else leaves the PR.
  const authoredOverflow = authoredAll.filter(
    (path) => !authored.includes(path) && !pinned.includes(path),
  );
  // A changed module's own few tests, nearest first: those depending on the
  // least shared changed file. Any that do not fit go to the sample.
  const fanIn = (path: string) => signals?.directTestFanIn?.(path) ?? Number.POSITIVE_INFINITY;
  const directAll = docs
    ? []
    : inventory
        .filter(
          (path) =>
            !changed.has(path) && !pinned.includes(path) && fanIn(path) <= PR_DIRECT_TEST_FAN_IN,
        )
        .sort((a, b) => fanIn(a) - fanIn(b) || byPath(a, b));
  const direct: string[] = [];
  let directSeconds = 0;
  for (const path of directAll) {
    if (direct.length >= PR_DIRECT_UNIT_CAP) break;
    if (directSeconds + cost(path) > PR_DIRECT_UNIT_SECONDS) continue;
    direct.push(path);
    directSeconds += cost(path);
  }
  const taken = new Set([...authored, ...pinned, ...direct]);
  const candidates = docs ? [] : inventory.filter((path) => !taken.has(path) && !changed.has(path));
  const distance = (path: string) => signals?.distance(path) ?? Number.POSITIVE_INFINITY;
  const mention = (path: string) => signals?.mention(path) ?? 0;
  // Equally related tests: a touched workspace's own first, then the cheapest.
  // Path order alone always gave a central module's change (the database
  // client, contracts, config) the alphabetically first apps/api tests.
  const foreign = (path: string) => Number(!touched.has(owner(path) ?? ""));
  const mentionRank = (a: string, b: string) =>
    mention(b) - mention(a) || distance(a) - distance(b) || foreign(a) - foreign(b);
  const nearRank = (a: string, b: string) => distance(a) - distance(b) || foreign(a) - foreign(b);
  /** Sorted by rank; each group of equal rank cheapest first, costed when reached. */
  function* cheapestWithinRank(paths: string[], rank: (a: string, b: string) => number) {
    paths.sort((a, b) => rank(a, b) || byPath(a, b));
    for (let start = 0; start < paths.length;) {
      let end = start + 1;
      while (end < paths.length && rank(paths[start]!, paths[end]!) === 0) end += 1;
      yield* paths.slice(start, end).sort((a, b) => cost(a) - cost(b) || byPath(a, b));
      start = end;
    }
  }
  const mentioned: string[] = [];
  for (const path of cheapestWithinRank(
    candidates.filter((candidate) => mention(candidate) > 0),
    mentionRank,
  )) {
    if (mentioned.length >= PR_UNIT_MENTION_CAP) break;
    mentioned.push(path);
  }
  const mentionedSet = new Set(mentioned);
  const near = candidates
    .filter((path) => !mentionedSet.has(path))
    .filter((path) => Number.isFinite(distance(path)) || touched.has(owner(path) ?? ""));
  const budget =
    plan.mode === "full" ? PR_UNIT_SAMPLE_SECONDS.full : PR_UNIT_SAMPLE_SECONDS.focused;
  const sampled: string[] = [];
  let sampleSeconds = 0;
  const ranked = function* () {
    yield* mentioned;
    yield* cheapestWithinRank(near, nearRank);
  };
  for (const path of ranked()) {
    if (sampled.length >= PR_UNIT_FILE_CAP || sampleSeconds >= budget) break;
    if (sampleSeconds + cost(path) > budget) continue;
    sampled.push(path);
    sampleSeconds += cost(path);
  }
  const unitTests = [...authored, ...pinned, ...direct, ...sampled];
  const selected = new Set(unitTests);
  const reachable = mentioned.length + near.length;
  const estimatedSeconds = unitTests.reduce((sum, path) => sum + cost(path), 0);
  // Full impact lists every workspace as affected, so it builds the bundle too.
  const webBundle =
    plan.mode !== "docs" &&
    (plan.mode === "full" ||
      !Array.isArray(plan.affectedPackages) ||
      plan.affectedPackages.some((name) => PR_WEB_BUNDLE_PACKAGES.includes(name)) ||
      plan.changedFiles.some((path) => PR_WEB_BUNDLE_FILES.includes(path)));
  return {
    ...plan,
    unitTests,
    prWebBundle: webBundle,
    prAdmissionUnits: {
      policy: "authored-pinned-ranked-v4",
      reason: docs
        ? "docs-no-admission-units"
        : reachable === 0
          ? "no-related-units"
          : reachable > sampled.length
            ? "ranked-sample-cap"
            : "all-related-units",
      signals: signals ? "dependency-graph-and-diff-mentions" : "packages-only",
      cap: PR_UNIT_FILE_CAP,
      sampleBudgetSeconds: budget,
      originalCount: inventory.length,
      authoredCount: authored.length,
      authoredSeconds,
      authoredBudgetSeconds: PR_AUTHORED_UNIT_SECONDS,
      // Run by the shared-module shards (selectPrSharedTests), not deferred.
      authoredOverflow,
      inventoryTests: pinnedInventory,
      closureSuites,
      directCount: direct.length,
      directDeferredCount: directAll.length - direct.length,
      mentionedCount: mentioned.length,
      relatedCount: reachable,
      sampledCount: sampled.length,
      selectedCount: unitTests.length,
      estimatedSeconds,
      deferredCount: inventory.filter((path) => !selected.has(path)).length,
    },
  };
}

/**
 * The dependency-graph and diff-mention signals for a plan, from the working
 * tree (the PR head) and its diff. A failure leaves selection on packages
 * only, with a warning, rather than failing the PR.
 */
export function prSelectionSignals(
  plan: Pick<ImpactPlan, "changedFiles" | "unitTests" | "e2eTests" | "base" | "head">,
  diff?: string,
  context: { graph?: FileDependencyGraph; workspaces?: Pick<WorkspaceGraph, "byDirectory"> } = {},
): { signals?: PrSelectionSignals; warning?: string } {
  try {
    const graph = context.graph ?? createFileDependencyGraph();
    const distances = changeDistances(graph, plan.changedFiles);
    const harness = changeDistances(graph, plan.changedFiles.filter(isHarnessFile));
    const manifests = changedManifestWorkspaces(
      plan.changedFiles,
      context.workspaces ?? createWorkspaceGraph(),
    );
    const manifestOwned = changeDistances(graph, manifestReachRoots(graph, manifests));
    const composition = importClosure(graph, PR_PROMPT_COMPOSITION);
    const promptChanged = plan.changedFiles.some((path) => composition.has(path));
    const directTestDependents = changedTestDependents(
      graph,
      plan.changedFiles,
      discoverTestFiles().unit,
    );
    const directTestFanIn = changedTestFanIn(graph, directTestDependents);
    const text = diff ?? (plan.base && plan.head ? gitDiff(plan.base, plan.head) : "");
    const scores = mentionScores(
      [...plan.unitTests, ...plan.e2eTests],
      changedTextOfDiff(text),
      (path) => {
        try {
          return readFileSync(path, "utf8");
        } catch {
          return null;
        }
      },
    );
    return {
      signals: {
        distance: (path) => distances.get(path),
        mention: (path) => scores.get(path) ?? 0,
        harnessDistance: (path) => harness.get(path),
        promptChanged,
        manifestDistance: (path) => manifestOwned.get(path),
        directTestFanIn,
        directTestDependents,
      },
    };
  } catch (error) {
    // A failed download must fail the plan, not narrow the selection.
    if (error instanceof MissingBlobsError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    return {
      warning: `::warning title=PR test ranking unavailable::Selected by touched packages only: ${message.replaceAll("\n", " ")}`,
    };
  }
}

/**
 * For each changed non-test file, the unit test files (`unitTests`, the
 * repository's unit inventory) that depend on it directly, in path order.
 * Changed files are not counted, so a PR adding tests for a module does not
 * push its existing tests out.
 */
export function changedTestDependents(
  graph: Pick<FileDependencyGraph, "dependencies">,
  changedFiles: readonly string[],
  unitTests: readonly string[],
): Map<string, string[]> {
  const changed = new Set(changedFiles);
  const targets = new Set(changedFiles.filter((path) => !TEST_FILE.test(path)));
  const tests = new Map<string, string[]>();
  for (const from of [...new Set(unitTests)].sort()) {
    if (changed.has(from)) continue;
    for (const target of graph.dependencies.get(from) ?? []) {
      if (!targets.has(target)) continue;
      const list = tests.get(target);
      if (list) list.push(from);
      else tests.set(target, [from]);
    }
  }
  return tests;
}

/**
 * For each test, the fewest unit test files depending directly on any
 * changed file it depends on directly (changedTestDependents); undefined
 * when it depends on no changed file directly (signals.directTestFanIn).
 */
export function changedTestFanIn(
  graph: Pick<FileDependencyGraph, "dependencies">,
  dependents: ReadonlyMap<string, readonly string[]>,
): (path: string) => number | undefined {
  return (path) => {
    let fewest: number | undefined;
    for (const target of graph.dependencies.get(path) ?? []) {
      const count = dependents.get(target)?.length;
      if (count !== undefined && (fewest === undefined || count < fewest)) fewest = count;
    }
    return fewest;
  };
}

/**
 * PR CI's shared-module tests: first the PR's own unit files the fast checks
 * had no room for (selectPrFastPlan's `authoredOverflow`), then every
 * impacted unit test file depending directly on a changed file that at most
 * PR_SHARED_TEST_FAN_IN unchanged unit test files depend on directly, beyond
 * what the fast job already selects. The least shared module's tests go
 * first; tests past PR_SHARED_SHARD_CAP shards of PR_SHARED_SHARD_SECONDS are
 * deferred to Batch, which runs the whole impacted set anyway (authored ones
 * with deferredAuthoredUnitWarning). A PR that changes a dependency patch
 * defers nothing: every other impacted unit test runs, in PR_PATCH_SHARDS.
 */
export function selectPrSharedTests(
  plan: Pick<ImpactPlan, "mode" | "unitTests" | "changedFiles">,
  fastUnitTests: readonly string[],
  signals: Pick<PrSelectionSignals, "directTestDependents"> | undefined,
  seconds: (path: string) => number = (path) => estimatedUnitSeconds(path, readSource(path)),
  authoredOverflow: readonly string[] = [],
) {
  const inventory = new Set(plan.unitTests);
  const fast = new Set(fastUnitTests);
  const patched =
    plan.mode !== "docs" && plan.changedFiles.some((path) => path.startsWith(PR_PATCH_DIRECTORY));
  const modules =
    plan.mode === "docs"
      ? []
      : [...(signals?.directTestDependents ?? new Map<string, readonly string[]>())]
          .filter(([, tests]) => tests.length <= PR_SHARED_TEST_FAN_IN)
          .sort(([a, x], [b, y]) => x.length - y.length || (a < b ? -1 : a > b ? 1 : 0));
  const budget = patched ? Infinity : PR_SHARED_SHARD_CAP * PR_SHARED_SHARD_SECONDS;
  const unitTests: string[] = [];
  const seen = new Set<string>();
  const deferred: string[] = [];
  const authoredDeferred: string[] = [];
  let authoredCount = 0;
  let estimatedSeconds = 0;
  for (const path of [...new Set(authoredOverflow)].sort()) {
    if (fast.has(path) || !inventory.has(path)) continue;
    seen.add(path);
    const cost = Math.max(0, seconds(path));
    if (estimatedSeconds + cost > budget) {
      authoredDeferred.push(path);
      continue;
    }
    unitTests.push(path);
    authoredCount += 1;
    estimatedSeconds += cost;
  }
  for (const tests of patched ? [plan.unitTests] : modules.map((entry) => entry[1])) {
    for (const path of tests) {
      if (seen.has(path) || fast.has(path) || !inventory.has(path)) continue;
      seen.add(path);
      const cost = Math.max(0, seconds(path));
      if (estimatedSeconds + cost > budget) {
        deferred.push(path);
        continue;
      }
      unitTests.push(path);
      estimatedSeconds += cost;
    }
  }
  const shards =
    unitTests.length === 0
      ? 0
      : patched
        ? Math.min(PR_PATCH_SHARDS, unitTests.length)
        : Math.min(
            PR_SHARED_SHARD_CAP,
            Math.max(1, Math.ceil(estimatedSeconds / PR_SHARED_SHARD_SECONDS)),
          );
  return {
    unitTests: unitTests.sort(),
    matrix: shardMatrix(shards),
    summary: {
      dependencyPatch: patched,
      fanInCap: PR_SHARED_TEST_FAN_IN,
      authoredCount,
      authoredDeferred,
      modules: modules.map(([path, tests]) => ({ path, directTests: tests.length })),
      selectedCount: unitTests.length,
      estimatedSeconds,
      shards,
      deferred,
    },
  };
}

/**
 * Whether any React unit file reaches a changed file through what it imports
 * or names (the selection signals' dependency graph). PR CI runs Batch's
 * whole React warning-free gate when this holds or the impact plan selects a
 * React test: the impact plan follows only declared package dependencies,
 * and React tests also import workspace packages React does not declare
 * (such as @opengeni/events), which Batch's gate still runs.
 */
export function reactTestReachesChange(
  reactTests: readonly string[],
  signals: Pick<PrSelectionSignals, "distance" | "manifestDistance"> | undefined,
): boolean {
  return (
    !!signals &&
    reactTests.some(
      (path) =>
        signals.distance(path) !== undefined || signals.manifestDistance?.(path) !== undefined,
    )
  );
}

/** Workspaces whose own package.json the change edits. */
export function changedManifestWorkspaces(
  changedFiles: readonly string[],
  workspaces: Pick<WorkspaceGraph, "byDirectory">,
): { dir: string; name: string }[] {
  return changedFiles.flatMap((path) => {
    const dir = path.endsWith("/package.json") ? path.slice(0, -"/package.json".length) : null;
    const pkg = dir === null ? undefined : workspaces.byDirectory.get(dir);
    return dir !== null && pkg ? [{ dir, name: pkg.name }] : [];
  });
}

/**
 * The files changed workspace manifests can change: every file of those
 * workspaces, and every source file that imports one of them by package
 * name, which the file graph cannot link once a manifest's exports no longer
 * resolve.
 */
export function manifestReachRoots(
  graph: Pick<FileDependencyGraph, "files" | "dependencies">,
  manifests: readonly { dir: string; name: string }[],
  read: (path: string) => string | null = (path) => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return null;
    }
  },
): string[] {
  if (manifests.length === 0) return [];
  const names = manifests.map(({ name }) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const specifier = new RegExp(`["'](?:${names.join("|")})(?:/[^"'\\s]*)?["']`);
  return [...graph.files].filter(
    (path) =>
      manifests.some(({ dir }) => path.startsWith(`${dir}/`)) ||
      (graph.dependencies.has(path) && specifier.test(read(path) ?? "")),
  );
}

/** The unit files Batch's React warning-free gate runs (scripts/test-react-clean.ts). */
export function reactCleanUnitFiles(root = process.cwd()): string[] {
  return discoverTestFiles(root).unit.filter((path) => path.startsWith("packages/react/"));
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length !== 4 || args[0] !== "--plan" || args[2] !== "--output")
    throw new Error("usage: pr-fast-plan.ts --plan <impact.json> --output <pr-plan.json>");
  const plan = JSON.parse(readFileSync(args[1]!, "utf8")) as ImpactPlan;
  const graph = createWorkspaceGraph();
  // Replays (pr-ci-escapes.test.ts) pass a recorded diff; CI diffs base...head.
  const diffFile = process.env.OPENGENI_PR_DIFF_FILE;
  const { signals, warning: signalWarning } = prSelectionSignals(
    plan,
    diffFile ? readFileSync(diffFile, "utf8") : undefined,
    { workspaces: graph },
  );
  if (signalWarning) console.log(signalWarning);
  // The PR's own unit files count for their measured time where the profile
  // has one, and a new one for its kind's measured median; every other file
  // keeps its source estimate, which the direct, sample and shared-module
  // budgets are tuned to (escape replays in pr-ci-escapes.test.ts).
  const unitProfile = unitTimeWeights();
  console.log(`Unit time profile: ${unitProfile.mode} (${unitProfile.reason})`);
  const changed = new Set(plan.changedFiles);
  // Only for the heavy kinds: the profile holds about a third of the
  // PostgreSQL and run-alone files but about 1% of ordinary ones, whose
  // median there is not a typical ordinary file's time.
  const { postgres, alone } = unitProfile.weights
    ? medianUnitMilliseconds(unitProfile.weights)
    : {};
  const unitMedians = {
    ...(postgres ? { postgres } : {}),
    ...(alone ? { alone } : {}),
  };
  if (unitProfile.weights)
    console.log(`Unit time medians for new PR files (ms): ${JSON.stringify(unitMedians)}`);
  const unitSeconds = unitSecondsWithProfile(
    unitProfile.weights && new Map([...unitProfile.weights].filter(([path]) => changed.has(path))),
    readSource,
    { paths: changed, medians: unitMedians },
  );
  const selected = selectPrFastPlan(
    plan,
    graph.packages.map((pkg) => pkg.dir),
    existsSync,
    signals,
    unitSeconds,
  );
  const shared = selectPrSharedTests(
    plan,
    selected.unitTests,
    signals,
    unitSeconds,
    selected.prAdmissionUnits.authoredOverflow,
  );
  // Without a usable profile every file is assumed to take a minute.
  const { weights } = e2eShardWeights();
  const touchedWorkspaces = new Set(
    plan.changedFiles.flatMap((path) => workspaceForPath(graph, path)?.name ?? []),
  );
  const lanes = selectPrBrowserE2e(plan, {
    touchedWorkspaces,
    testWorkspaces: (test) => directTestWorkspaces(test, graph),
    testHelpers: (test) => repositoryHelperImports(test, graph),
    seconds: (path) => (weights?.get(path) ?? 60_000) / 1000,
    laneTests: BROWSER_ACCEPTANCE_TESTS,
    signals,
  });
  writeFileSync(
    args[3]!,
    JSON.stringify(
      {
        ...selected,
        // run-test-shard.ts reads e2eTests: the PR's selection, not Batch's.
        e2eTests: lanes.e2eTests,
        browserAcceptanceLanes: lanes.browserAcceptanceLanes,
        prBrowserE2e: lanes.summary,
        prE2eMatrix: shardMatrix(lanes.e2eShards),
        prBrowserLaneMatrix: browserLaneMatrix(lanes.browserAcceptanceLanes),
        prReactTestReachesChange: reactTestReachesChange(reactCleanUnitFiles(), signals),
        // The "PR shared-module tests" job runs these through run-unit-shard.ts.
        prSharedUnitTests: shared.unitTests,
        prSharedMatrix: shared.matrix,
        prSharedUnits: shared.summary,
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify(selected.prAdmissionUnits));
  console.log(JSON.stringify(shared.summary));
  console.log(JSON.stringify(lanes.summary));
  const warning = deferredAuthoredWarning(lanes.summary.e2eDeferredAuthored);
  if (warning) console.log(warning);
  const unitWarning = deferredAuthoredUnitWarning(shared.summary.authoredDeferred);
  if (unitWarning) console.log(unitWarning);
}
