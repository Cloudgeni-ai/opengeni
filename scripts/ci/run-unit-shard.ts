#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { TEST_TOOL_VARIABLES } from "../../deploy/helm/opengeni/test/queue-demand-tooling";
import type { ImpactPlan } from "./impact";
import {
  describeTestConcurrencyBudget,
  testConcurrencyBudget,
  type TestConcurrencyBudget,
} from "./resource-budget";
import {
  deterministicFileBatches,
  deterministicShards,
  discoverTestFiles,
  fileUsesProcessGlobalTestState,
  unitShardWeights,
  type ShardWeightResolution,
} from "./workspace";
import { explicitBunTestPath } from "./run-test-shard";

export type UnitTestProcess = {
  files: string[];
  isolated: boolean;
};

export type UnitTestProcessPlan = {
  parallel: UnitTestProcess[];
  explicitConcurrency: UnitTestProcess[];
  cpuSaturating: UnitTestProcess[];
  wallClockSensitive: UnitTestProcess[];
  sharedPostgresExclusive: UnitTestProcess[];
  clusterRoleSensitive: UnitTestProcess[];
};

export function explicitUnitTestPaths(files: readonly string[]): string[] {
  return files.map(explicitBunTestPath);
}

export function sanitizedTestEnvironment(
  source: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const environment = Object.fromEntries(
    Object.entries(source).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  const requireRealDatabase = environment.OPENGENI_REQUIRE_REAL_DB === "1";
  const nativePostgresUrl = environment.OPENGENI_TEST_PG_URL;
  const installedTestTools = TEST_TOOL_VARIABLES.flatMap((name) => {
    const path = environment[name]?.trim();
    return path ? [[name, path] as const] : [];
  });
  for (const name of Object.keys(environment)) {
    if (name.startsWith("OPENGENI_")) delete environment[name];
  }
  environment.NODE_ENV = "test";
  environment.OPENGENI_TEST_HERMETIC = "1";
  // The pinned test tools CI installed up front (.github/actions/test-tools)
  // are not ambient state: tests on a runner refuse to download them, so their
  // paths must reach the test processes.
  for (const [name, path] of installedTestTools) environment[name] = path;
  // CI sets this parent flag for the full unit shard because package-local
  // PostgreSQL/FORCE-RLS tests use the unit filename convention. Preserve only
  // the exact fail-closed boolean and its explicitly selected native PostgreSQL
  // fixture; all other ambient Opengeni state stays scrubbed. Local focused
  // checks remain infrastructure-free unless their caller deliberately requires
  // the real database boundary.
  if (requireRealDatabase) {
    environment.OPENGENI_REQUIRE_REAL_DB = "1";
    if (nativePostgresUrl?.trim()) environment.OPENGENI_TEST_PG_URL = nativePostgresUrl;
  }
  return environment;
}

export function sourceUsesExplicitTestConcurrency(source: string): boolean {
  return (
    /\.\s*concurrent\b|\[\s*["']concurrent["']\s*\]/.test(source) ||
    /\{[^}]*\bconcurrent\b[^}]*\}\s*=\s*(?:test|it|describe)\b/.test(source)
  );
}

const UPPER_BOUND = /\.toBeLessThan(?:OrEqual)?\s*\(/g;

/** The index after the bracket that closes the one at `open`, or -1. Skips strings. */
function afterClosingBracket(source: string, open: number): number {
  let depth = 0;
  for (let index = open; index < source.length; index++) {
    const character = source[index]!;
    if (character === '"' || character === "'" || character === "`") {
      index += 1;
      while (index < source.length && source[index] !== character) {
        index += source[index] === "\\" ? 2 : 1;
      }
    } else if (character === "(" || character === "[" || character === "{") {
      depth += 1;
    } else if (character === ")" || character === "]" || character === "}") {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return -1;
}

/** An expression with everything inside its brackets removed: `f(a, b).c` is `f().c`. */
function outsideBrackets(expression: string): string {
  let outline = "";
  for (let index = 0; index < expression.length; index++) {
    const character = expression[index]!;
    if (character !== "(" && character !== "[") {
      outline += character;
      continue;
    }
    const end = afterClosingBracket(expression, index);
    if (end < 0) return "";
    outline += character === "(" ? "()" : "[]";
    index = end - 1;
  }
  return outline;
}

/**
 * Upper bounds whose subject cannot be a duration: a response status, a byte
 * length, or a position in a string or list. The subject must be that one
 * member or call; arithmetic or any other form is not counted.
 */
function structuralUpperBounds(source: string): number {
  let bounds = 0;
  for (const match of source.matchAll(/\bexpect\s*\(/g)) {
    const open = match.index + match[0].length - 1;
    const end = afterClosingBracket(source, open);
    if (end < 0 || !/^\s*\.toBeLessThan(?:OrEqual)?\s*\(/.test(source.slice(end, end + 200))) {
      continue;
    }
    const argument = source.slice(open + 1, end - 1);
    // A quote inside a regular expression literal can hide a bracket and make
    // two assertions look like one. Then nothing is known about either.
    if (argument.includes(".toBeLessThan")) continue;
    const subject = outsideBrackets(argument)
      .split(",")[0]!
      .replace(/\s*(\??\.)\s*/g, "$1")
      .trim()
      .replace(/^await\s+/, "");
    if (/^[\w$.!?()[\]]+\.(?:status|byteLength(?:\(\))?|(?:lastI|i)ndexOf\(\))!?$/.test(subject)) {
      bounds += 1;
    }
  }
  return bounds;
}

export function sourceUsesWallClockPerformanceAssertion(source: string): boolean {
  // Timing that the source pattern below cannot see, such as a sampling
  // profiler whose sampler thread starves when other test processes share the
  // CPUs, declares itself explicitly.
  if (/opengeni:test-wall-clock-sensitive/u.test(source)) return true;
  if (!/\b(?:Bun\.nanoseconds|performance\.now|Date\.now)\s*\(/.test(source)) return false;
  const bounds = source.match(UPPER_BOUND)?.length ?? 0;
  if (bounds === 0) return false;
  // A file says so when its remaining bounds hold while other test processes
  // share the CPUs: they are counts or sizes, or far above any time measured in
  // the parallel phase. Whoever adds a tighter one must remove the marker.
  if (/opengeni:test-bounds-tolerate-load:[ \t]*\S/u.test(source)) return false;
  return structuralUpperBounds(source) < bounds;
}

export function sourceRequiresExclusiveSharedPostgres(source: string): boolean {
  return /opengeni:test-shared-postgres-exclusive/u.test(source);
}

// A file whose test drives a multi-core build or tool (for example a native
// `cargo test`) uses every CPU on the runner by itself. Ordinary sibling files
// each assume one CPU slot of the shared budget, so running beside it starves
// them past their own timeouts. Such a file declares itself and runs alone.
export function sourceSaturatesCpu(source: string): boolean {
  return /opengeni:test-saturates-cpu/u.test(source);
}

function sourceProvisionsRolesOnSharedDatabase(source: string): boolean {
  for (const match of source.matchAll(
    /\b([A-Za-z_$][\w$]*)\s*=\s*await\s+acquireSharedTestDatabase\s*\(/g,
  )) {
    const sharedDatabase = match[1]!;
    if (
      new RegExp(`\\bprovisionRoles\\s*\\(\\s*${sharedDatabase}(?:\\s*!\\s*)?\\.adminUrl\\b`).test(
        source,
      )
    ) {
      return true;
    }
  }
  return false;
}

export function sourceMutatesSharedPostgresRole(source: string): boolean {
  return (
    /\b(?:create|alter|drop)\s+role\b/i.test(source) ||
    // This fixture creates a cluster-wide owner role and drops it on release.
    // A concurrent migration can still hold the role in a catalog snapshot.
    /\bacquireOwnerMigratedTestDatabase\s*\(/.test(source) ||
    (/\bacquireBlankTestDatabase\b/.test(source) && /\bprovisionRoles\s*\(/.test(source)) ||
    sourceProvisionsRolesOnSharedDatabase(source)
  );
}

export function planUnitTestProcesses(
  root: string,
  batch: readonly string[],
  isolated: readonly string[],
  batchSize: number,
): UnitTestProcessPlan {
  const sources = new Map(
    [...batch, ...isolated].map((path) => [path, readFileSync(join(root, path), "utf8")] as const),
  );
  const explicitConcurrency = new Set(
    [...sources]
      .filter(([, source]) => sourceUsesExplicitTestConcurrency(source))
      .map(([path]) => path),
  );
  const cpuSaturating = new Set(
    [...sources]
      .filter(([path, source]) => !explicitConcurrency.has(path) && sourceSaturatesCpu(source))
      .map(([path]) => path),
  );
  const wallClockSensitive = new Set(
    [...sources]
      .filter(
        ([path, source]) =>
          !explicitConcurrency.has(path) &&
          !cpuSaturating.has(path) &&
          sourceUsesWallClockPerformanceAssertion(source),
      )
      .map(([path]) => path),
  );
  const sharedPostgresExclusive = new Set(
    [...sources]
      .filter(
        ([path, source]) =>
          !explicitConcurrency.has(path) &&
          !cpuSaturating.has(path) &&
          !wallClockSensitive.has(path) &&
          sourceRequiresExclusiveSharedPostgres(source),
      )
      .map(([path]) => path),
  );
  const clusterRoleSensitive = new Set(
    [...sources]
      .filter(
        ([path, source]) =>
          !explicitConcurrency.has(path) &&
          !cpuSaturating.has(path) &&
          !wallClockSensitive.has(path) &&
          !sharedPostgresExclusive.has(path) &&
          sourceMutatesSharedPostgresRole(source),
      )
      .map(([path]) => path),
  );
  const usesExplicitConcurrency = (path: string): boolean => explicitConcurrency.has(path);
  const saturatesCpu = (path: string): boolean => cpuSaturating.has(path);
  const usesWallClock = (path: string): boolean => wallClockSensitive.has(path);
  const requiresExclusiveSharedPostgres = (path: string): boolean =>
    sharedPostgresExclusive.has(path);
  const mutatesClusterRole = (path: string): boolean => clusterRoleSensitive.has(path);
  const parallelBatch = batch.filter(
    (path) =>
      !usesExplicitConcurrency(path) &&
      !saturatesCpu(path) &&
      !usesWallClock(path) &&
      !requiresExclusiveSharedPostgres(path) &&
      !mutatesClusterRole(path),
  );
  const concurrentBatch = batch.filter(usesExplicitConcurrency);
  const cpuSaturatingBatch = batch.filter(saturatesCpu);
  const wallClockBatch = batch.filter(usesWallClock);
  const sharedPostgresBatch = batch.filter(requiresExclusiveSharedPostgres);
  const clusterRoleBatch = batch.filter(mutatesClusterRole);
  const parallelIsolated = isolated.filter(
    (path) =>
      !usesExplicitConcurrency(path) &&
      !saturatesCpu(path) &&
      !usesWallClock(path) &&
      !requiresExclusiveSharedPostgres(path) &&
      !mutatesClusterRole(path),
  );
  const concurrentIsolated = isolated.filter(usesExplicitConcurrency);
  const cpuSaturatingIsolated = isolated.filter(saturatesCpu);
  const wallClockIsolated = isolated.filter(usesWallClock);
  const sharedPostgresIsolated = isolated.filter(requiresExclusiveSharedPostgres);
  const clusterRoleIsolated = isolated.filter(mutatesClusterRole);
  return {
    parallel: [
      ...deterministicFileBatches(parallelBatch, batchSize).map((files) => ({
        files,
        isolated: false,
      })),
      ...parallelIsolated.map((path) => ({ files: [path], isolated: true })),
    ],
    // Explicitly concurrent tests retain the complete inner Bun concurrency
    // budget and therefore run one process at a time. Ordinary files have no
    // authored concurrent tests, so separate processes may safely share that
    // same total budget with inner concurrency fixed to one.
    explicitConcurrency: [
      ...concurrentBatch.map((path) => ({ files: [path], isolated: false })),
      ...concurrentIsolated.map((path) => ({ files: [path], isolated: true })),
    ],
    // A file that drives a multi-core build already uses the whole runner, so
    // it runs alone after the parallel pool instead of starving its siblings.
    cpuSaturating: [
      ...cpuSaturatingBatch.map((path) => ({ files: [path], isolated: false })),
      ...cpuSaturatingIsolated.map((path) => ({ files: [path], isolated: true })),
    ],
    // Wall-clock assertions measure the tested operation, not unrelated CPU
    // contention from sibling files. Keep their existing limits unchanged and
    // run those files alone with ordinary serial Bun semantics.
    wallClockSensitive: [
      ...wallClockBatch.map((path) => ({ files: [path], isolated: false })),
      ...wallClockIsolated.map((path) => ({ files: [path], isolated: true })),
    ],
    // A small number of large FORCE-RLS/pgvector suites hold several pools and
    // perform long authority transitions against the shared PostgreSQL fixture.
    // Their explicit marker keeps them off the parallel acquisition path and
    // runs them only after every ordinary sibling process has settled.
    sharedPostgresExclusive: [
      ...sharedPostgresBatch.map((path) => ({ files: [path], isolated: false })),
      ...sharedPostgresIsolated.map((path) => ({ files: [path], isolated: true })),
    ],
    // PostgreSQL roles are cluster-global even when every test file owns a
    // distinct database. Role-password/DDL mutation tests run one at a time,
    // either on a server of their own (`rolesGetOwnPostgres`) or last and
    // alone, after every shared app-role connection has closed. Each
    // blank-database acquisition then resets the canonical role before its own
    // mutation.
    clusterRoleSensitive: [
      ...clusterRoleBatch.map((path) => ({ files: [path], isolated: false })),
      ...clusterRoleIsolated.map((path) => ({ files: [path], isolated: true })),
    ],
  };
}

/** Tasks that must run one at a time, though other tasks may run beside them. */
export type TestProcessStream<T> = {
  tasks: readonly T[];
  execute: (task: T) => Promise<number>;
};

/**
 * Runs the tasks in a pool. A `stream` takes one of the pool's workers until
 * its tasks are done, so the pool never runs more processes than its bound.
 */
export async function runBoundedTestProcesses<T>(
  tasks: readonly T[],
  concurrency: number,
  execute: (task: T, index: number) => Promise<number>,
  options: { keepGoing?: boolean; stream?: TestProcessStream<T> } = {},
): Promise<number> {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new Error("unit process concurrency must be a positive integer");
  }
  const keepGoing = options.keepGoing === true;
  const streamed = options.stream?.tasks ?? [];
  let next = 0;
  let failure = 0;
  const workerCount = Math.min(concurrency, tasks.length + (streamed.length > 0 ? 1 : 0));
  const workers = Array.from({ length: workerCount }, async (_, worker) => {
    // Fail-fast (the default, and what CI uses) stops admitting new work after
    // the first failure. Keep-going admits every task and reports the first
    // failing status once all of them have settled.
    for (const task of worker === 0 ? streamed : []) {
      if (failure !== 0 && !keepGoing) return;
      const status = await options.stream!.execute(task);
      if (status !== 0 && failure === 0) failure = status;
    }
    while (next < tasks.length) {
      if (failure !== 0 && !keepGoing) return;
      const index = next;
      next += 1;
      const task = tasks[index]!;
      const status = await execute(task, index);
      if (status !== 0 && failure === 0) failure = status;
    }
  });
  await Promise.all(workers);
  return failure;
}

export type UnitTestPhase = {
  name: string;
  processes: readonly UnitTestProcess[];
  concurrency: number;
  execute: (task: UnitTestProcess) => Promise<number>;
  stream?: TestProcessStream<UnitTestProcess>;
};

export type UnitTestRunResult = {
  status: number;
  plannedFiles: number;
  ranFiles: number;
  // Failures are known per Bun process. With the default of one file per
  // process each entry names exactly the failing file; a larger batch names
  // every file that shared the failing process.
  failedProcesses: string[][];
  // The phase whose failure ended a fail-fast run.
  stoppedInPhase?: string;
};

/**
 * Runs the unit phases in order and accounts for every planned file. Without
 * keepGoing the first failing phase ends the run, exactly as before; with it
 * every phase and file runs and the first failing status is returned.
 */
export async function runUnitTestPhases(
  phases: readonly UnitTestPhase[],
  options: { keepGoing?: boolean } = {},
): Promise<UnitTestRunResult> {
  const keepGoing = options.keepGoing === true;
  const plannedFiles = phases
    .flatMap((phase) => [...phase.processes, ...(phase.stream?.tasks ?? [])])
    .reduce((total, task) => total + task.files.length, 0);
  let ranFiles = 0;
  const failedProcesses: string[][] = [];
  let status = 0;
  let stoppedInPhase: string | undefined;
  for (const phase of phases) {
    const accounted = (execute: UnitTestPhase["execute"]) => async (task: UnitTestProcess) => {
      const exitCode = await execute(task);
      ranFiles += task.files.length;
      if (exitCode !== 0) failedProcesses.push([...task.files]);
      return exitCode;
    };
    const phaseStatus = await runBoundedTestProcesses(
      phase.processes,
      phase.concurrency,
      accounted(phase.execute),
      {
        keepGoing,
        ...(phase.stream
          ? { stream: { tasks: phase.stream.tasks, execute: accounted(phase.stream.execute) } }
          : {}),
      },
    );
    if (phaseStatus !== 0 && status === 0) status = phaseStatus;
    if (status !== 0 && !keepGoing) {
      stoppedInPhase = phase.name;
      break;
    }
  }
  failedProcesses.sort((left, right) => left.join("\0").localeCompare(right.join("\0")));
  return {
    status,
    plannedFiles,
    ranFiles,
    failedProcesses,
    ...(stoppedInPhase === undefined ? {} : { stoppedInPhase }),
  };
}

export function describeUnitTestRun(
  result: UnitTestRunResult,
  options: { keepGoing: boolean; shard: string },
): string {
  const { status, plannedFiles, ranFiles, failedProcesses } = result;
  const skipped = plannedFiles - ranFiles;
  if (status === 0 && skipped === 0) {
    return `[unit-shard] shard ${options.shard} passed (${plannedFiles} files)\n`;
  }
  const batched = failedProcesses.some((files) => files.length > 1);
  const failureCount = batched
    ? `${failedProcesses.length} failing test process(es); files that shared a process are listed together`
    : `${failedProcesses.length} failing file(s)`;
  const lines = [
    "",
    "[unit-shard] ================================================================",
    `[unit-shard] FAILED: ${failureCount}; ran ${ranFiles} of ${plannedFiles} planned files.`,
    ...failedProcesses.map((files) => `[unit-shard]   failed: ${files.join(", ")}`),
  ];
  if (skipped > 0) {
    const where = result.stoppedInPhase ? ` (in the ${result.stoppedInPhase} phase)` : "";
    lines.push(
      `[unit-shard] INCOMPLETE RUN: ${skipped} of ${plannedFiles} planned files were SKIPPED because the run stops at the first failure${where}.`,
      "[unit-shard] This is NOT full coverage. To run every file locally: bun run test:unit:all (or append --keep-going).",
    );
  } else if (options.keepGoing) {
    lines.push("[unit-shard] Keep-going run: every planned file ran.");
  }
  lines.push("[unit-shard] ================================================================", "");
  return lines.join("\n");
}

async function run(
  task: UnitTestProcess,
  budget: TestConcurrencyBudget,
  processConcurrency: number,
  innerConcurrency: number,
  extraEnvironment: Readonly<Record<string, string>> = {},
): Promise<number> {
  const { files, isolated } = task;
  if (files.length === 0) return 0;
  // One file worker per runner prevents Bun's CPU-count default from launching
  // the whole repository at once. A fresh global per file contains mock.module,
  // Happy DOM, fake timers, and process-global teardown. Tests within one file
  // remain bounded as well; individual tests are still serial unless authored
  // with test.concurrent.
  const concurrencyArgument =
    innerConcurrency === budget.concurrency
      ? `--max-concurrency=${budget.concurrency}`
      : `--max-concurrency=${innerConcurrency}`;
  const args = [
    "bun",
    "--no-env-file",
    "test",
    "--no-orphans",
    "--timeout=30000",
    concurrencyArgument,
    ...explicitUnitTestPaths(files),
  ];
  process.stdout.write(
    `[unit-shard] ${isolated ? "isolated" : "batch"}: ${describeTestConcurrencyBudget(budget)} processPool=${processConcurrency} innerConcurrency=${innerConcurrency} files=${files.join(", ")}\n`,
  );
  const startedAt = performance.now();
  const child = Bun.spawn(args, {
    cwd: process.cwd(),
    env: { ...sanitizedTestEnvironment(), ...extraEnvironment },
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  const exitCode = await child.exited;
  process.stdout.write(unitTestFinishedRecord(files, exitCode, performance.now() - startedAt));
  if (exitCode !== 0) {
    process.stderr.write(`[unit-shard] failed: exitCode=${exitCode} files=${files.join(", ")}\n`);
  }
  return exitCode;
}

/**
 * The line a shard log gets when a test process ends: its exact files and
 * elapsed time, which unit-shard-profile.ts reads to time each file.
 */
export function unitTestFinishedRecord(
  files: readonly string[],
  exitCode: number,
  elapsedMs: number,
): string {
  return `[unit-shard] finished: exitCode=${exitCode} elapsedMs=${Math.round(elapsedMs)} files=${files.join(", ")}\n`;
}

// The parallel phase's slots on CI's unit shard runners (`concurrency=4` in a
// shard log). It only estimates a shard's time for planning, and it is a
// constant because every shard must compute the same plan.
const PLANNED_PARALLEL_SLOTS = 4;

// The shared test PostgreSQL server that a shard's role-changing files get for
// themselves. Outside Linux's ephemeral range and unused by any other test.
const ROLE_POSTGRES_PORT = 61450;

/**
 * Whether role-changing files run beside the ordinary ones, on a PostgreSQL
 * server of their own. Roles belong to a whole server, so on the shared one
 * these files must run alone, after everything else. A second server costs a
 * start and a template build, which only a CI shard with a full pool earns
 * back; a caller that names its own server has just that one.
 */
export function rolesGetOwnPostgres(input: {
  planned: boolean;
  concurrency: number;
  postgresUrl: string | undefined;
}): boolean {
  return input.planned && input.concurrency >= PLANNED_PARALLEL_SLOTS && !input.postgresUrl?.trim();
}

/**
 * Packs files by measured time, heaviest first, into the shard whose estimated
 * time grows least. A shard's estimate is its parallel phase plus its serial
 * phases, which run one file at a time. The parallel phase starts its longest
 * file first (`longestFirst`) and runs the role-changing files one after
 * another in one slot (`rolesGetOwnPostgres`), so it takes the longest file's
 * time, those files' time, or the whole spread over the slots, whichever is
 * most.
 */
function measuredUnitTestShards(
  processes: UnitTestProcessPlan,
  count: number,
  weights: ReadonlyMap<string, number>,
): string[][] {
  const shards = Array.from({ length: count }, () => ({
    files: [] as string[],
    parallelTotal: 0,
    parallelLongest: 0,
    roles: 0,
    serial: 0,
  }));
  type Load = Omit<(typeof shards)[number], "files">;
  const estimate = (load: Load) =>
    Math.max(load.parallelLongest, load.roles, load.parallelTotal / PLANNED_PARALLEL_SLOTS) +
    load.serial;
  const work = (load: Load) => load.parallelTotal + load.serial;
  const adding = (load: Load, category: string, weight: number): Load => ({
    parallelTotal:
      load.parallelTotal +
      (category === "parallel" || category === "clusterRoleSensitive" ? weight : 0),
    parallelLongest:
      category === "parallel" ? Math.max(load.parallelLongest, weight) : load.parallelLongest,
    roles: load.roles + (category === "clusterRoleSensitive" ? weight : 0),
    serial:
      load.serial + (category === "parallel" || category === "clusterRoleSensitive" ? 0 : weight),
  });
  const items = Object.entries(processes)
    .flatMap(([category, tasks]) =>
      (tasks as UnitTestProcess[]).flatMap((task) =>
        task.files.map((path) => ({ path, category, weight: weights.get(path) ?? 1 })),
      ),
    )
    .sort((left, right) => right.weight - left.weight || left.path.localeCompare(right.path));
  for (const item of items) {
    let best = 0;
    let bestEstimate = Number.POSITIVE_INFINITY;
    shards.forEach((shard, index) => {
      const next = estimate(adding(shard, item.category, item.weight));
      // Behind a shard's longest file more work is free up to a point; between
      // equal estimates, take the shard with the least work.
      if (next < bestEstimate || (next === bestEstimate && work(shard) < work(shards[best]!))) {
        best = index;
        bestEstimate = next;
      }
    });
    const shard = shards[best]!;
    shard.files.push(item.path);
    Object.assign(shard, adding(shard, item.category, item.weight));
  }
  return shards.map((shard) => shard.files.sort());
}

/**
 * The parallel phase's start order: longest first, so a slow file never starts
 * when its siblings have already finished. Without measured times the given
 * order stays.
 */
export function longestFirst(
  processes: readonly UnitTestProcess[],
  weights: ReadonlyMap<string, number> | null,
): UnitTestProcess[] {
  if (!weights) return [...processes];
  const time = (task: UnitTestProcess) =>
    task.files.reduce((total, path) => total + (weights.get(path) ?? 1), 0);
  return [...processes].sort((left, right) => time(right) - time(left));
}

export function deterministicUnitTestShards(
  root: string,
  files: readonly string[],
  count: number,
  planning: ShardWeightResolution = unitShardWeights(root),
): string[][] {
  const batch: string[] = [];
  const isolated: string[] = [];
  for (const path of new Set(files)) {
    (fileUsesProcessGlobalTestState(root, path) ? isolated : batch).push(path);
  }
  const processes = planUnitTestProcesses(root, batch, isolated, 1);
  // With measured times, pack every category together by each shard's
  // estimated time: source size, packed per category, puts the slowest suites
  // of every category in the same shard and overruns the shard deadline.
  if (planning.weights) return measuredUnitTestShards(processes, count, planning.weights);
  // Without them, balance each execution category independently: changing
  // ordinary file sizes must not repack the serialized PostgreSQL or
  // wall-clock queues.
  const categories = Object.values(processes).map((category) =>
    deterministicShards(
      root,
      category.flatMap((process) => process.files),
      count,
    ),
  );
  return Array.from({ length: count }, (_, index) =>
    categories.flatMap((shards) => shards[index]!).sort(),
  );
}

export function resolveUnitTestSelection(
  root: string,
  args: readonly string[],
): { selected: string[]; index: number; count: number; keepGoing: boolean } {
  // --keep-going is an opt-in local mode; it never changes which files run.
  const keepGoing = args.includes("--keep-going");
  args = args.filter((argument) => argument !== "--keep-going");
  if (args.includes("--all")) {
    if (args.length !== 1) throw new Error("--all cannot be combined with shard arguments");
    return { selected: discoverTestFiles(root).unit, index: 0, count: 1, keepGoing };
  }
  const planIndex = args.indexOf("--plan");
  const shardIndex = args.indexOf("--shard");
  const countIndex = args.indexOf("--shards");
  if (planIndex < 0 || shardIndex < 0 || countIndex < 0) {
    throw new Error(
      "usage: run-unit-shard.ts [--keep-going] --all | --plan <json> --shard <index> --shards <count>",
    );
  }
  const planPath = args[planIndex + 1];
  const index = Number(args[shardIndex + 1]);
  const count = Number(args[countIndex + 1]);
  if (
    !planPath ||
    !Number.isSafeInteger(index) ||
    !Number.isSafeInteger(count) ||
    index < 0 ||
    index >= count
  ) {
    throw new Error("invalid unit shard arguments");
  }
  const plan = JSON.parse(readFileSync(planPath, "utf8")) as ImpactPlan;
  if (plan.schemaVersion !== 1 || !Array.isArray(plan.unitTests)) {
    throw new Error("unsupported or malformed impact plan");
  }
  const selected = deterministicUnitTestShards(root, plan.unitTests, count)[index] ?? [];
  return { selected, index, count, keepGoing };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const { selected, index, count, keepGoing } = resolveUnitTestSelection(process.cwd(), args);
  const planning = unitShardWeights(process.cwd());
  if (args.includes("--plan")) {
    process.stdout.write(`[unit-shard] planning: ${planning.mode} (${planning.reason})\n`);
  }
  const batch = selected.filter((path) => !fileUsesProcessGlobalTestState(process.cwd(), path));
  const isolated = selected.filter((path) => fileUsesProcessGlobalTestState(process.cwd(), path));
  // One file per Bun process is the measured safe default: larger batches keep
  // process-global test state and heap pages alive across files and raise the
  // full-suite cgroup peak substantially. Measured larger runners may opt into
  // a higher, still deterministic batch size explicitly.
  const configuredBatchSize = Number(process.env.OPENGENI_TEST_FILES_PER_PROCESS ?? "1");
  const budget = testConcurrencyBudget();
  const processes = planUnitTestProcesses(process.cwd(), batch, isolated, configuredBatchSize);
  process.stdout.write(
    `[unit-shard] process plan: ${describeTestConcurrencyBudget(budget)} parallel=${processes.parallel.length} explicitConcurrency=${processes.explicitConcurrency.length} cpuSaturating=${processes.cpuSaturating.length} wallClockSensitive=${processes.wallClockSensitive.length} sharedPostgresExclusive=${processes.sharedPostgresExclusive.length} clusterRoleSensitive=${processes.clusterRoleSensitive.length} mode=${keepGoing ? "keep-going" : "fail-fast"}\n`,
  );
  const serial = (task: UnitTestProcess): Promise<number> => run(task, budget, 1, 1);
  const ownRolePostgres = rolesGetOwnPostgres({
    planned: args.includes("--plan"),
    concurrency: budget.concurrency,
    postgresUrl: sanitizedTestEnvironment().OPENGENI_TEST_PG_URL,
  });
  if (ownRolePostgres && processes.clusterRoleSensitive.length > 0) {
    process.stdout.write(
      `[unit-shard] role-changing files run one at a time beside the parallel phase, on their own PostgreSQL (port ${ROLE_POSTGRES_PORT})\n`,
    );
  }
  const result = await runUnitTestPhases(
    [
      {
        name: "parallel",
        processes: longestFirst(processes.parallel, planning.weights),
        concurrency: budget.concurrency,
        execute: (task) => run(task, budget, budget.concurrency, 1),
        ...(ownRolePostgres
          ? {
              stream: {
                tasks: processes.clusterRoleSensitive,
                execute: (task: UnitTestProcess) =>
                  run(task, budget, budget.concurrency, 1, {
                    OPENGENI_TEST_PG_PORT: String(ROLE_POSTGRES_PORT),
                  }),
              },
            }
          : {}),
      },
      {
        name: "explicitConcurrency",
        processes: processes.explicitConcurrency,
        concurrency: 1,
        execute: (task) => run(task, budget, 1, budget.concurrency),
      },
      {
        name: "cpuSaturating",
        processes: processes.cpuSaturating,
        concurrency: 1,
        execute: serial,
      },
      {
        name: "wallClockSensitive",
        processes: processes.wallClockSensitive,
        concurrency: 1,
        execute: serial,
      },
      {
        name: "sharedPostgresExclusive",
        processes: processes.sharedPostgresExclusive,
        concurrency: 1,
        execute: serial,
      },
      {
        name: "clusterRoleSensitive",
        processes: ownRolePostgres ? [] : processes.clusterRoleSensitive,
        concurrency: 1,
        execute: serial,
      },
    ],
    { keepGoing },
  );
  const summary = describeUnitTestRun(result, { keepGoing, shard: `${index + 1}/${count}` });
  if (result.status !== 0) {
    process.stderr.write(summary);
    process.exit(result.status);
  }
  process.stdout.write(summary);
}

if (import.meta.main) await main();
