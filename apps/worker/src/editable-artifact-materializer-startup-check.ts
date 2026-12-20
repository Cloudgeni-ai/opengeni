import { readFileSync } from "node:fs";
import { dirname } from "node:path";

import {
  EDITABLE_ARTIFACT_MATERIALIZER_MAX_OUTPUT_BYTES,
  EDITABLE_ARTIFACT_MATERIALIZER_MAX_SOURCE_BYTES,
} from "./editable-artifact-materializer";
import {
  EDITABLE_ARTIFACT_CHILD_STARTUP_TASKS,
  EDITABLE_ARTIFACT_MIN_CHILD_MEMORY_BYTES,
  createLinuxEditableArtifactProcessLauncher,
  describeLinuxEditableArtifactChildLimits,
  editableArtifactRuntimeExecutableBytes,
  linuxEditableArtifactChildCommand,
  readLinuxEditableArtifactChildLimits,
  type LinuxEditableArtifactChildLimits,
} from "./editable-artifact-materializer-launcher";
import {
  EDITABLE_ARTIFACT_MATERIALIZER_IDENTITY_ARGUMENT,
  createNativeEditableArtifactSubprocessPort,
  describeChildFailure,
  nativeEditableArtifactChildEnvironment,
} from "./editable-artifact-materializer-subprocess";

/**
 * How the start-up check runs the codec child:
 *
 * - `sandbox`: the production launcher itself (bubblewrap and prlimit, its
 *   behavioral probe, the identity probe and its validation). Needs a host
 *   that can create namespaces.
 * - `limits-only`: the same prlimit arguments, environment and executable
 *   without bubblewrap, for an image build whose sandbox cannot create
 *   namespaces. bubblewrap execs the child, so the child's address space and
 *   limits are the same, except the process limit, which only applies inside
 *   the child's own user namespace.
 */
export type EditableArtifactStartupCheckIsolation = "sandbox" | "limits-only";

export type EditableArtifactStartupCheckOptions = Readonly<{
  environment: NodeJS.ProcessEnv;
  isolation: EditableArtifactStartupCheckIsolation;
  /** Identity probes per memory budget. */
  runs: number;
  /** Probes running at once, as concurrent materializations would. */
  parallelism: number;
  /** Defaults to the configured budget and the smallest allowed one. */
  memoryBudgetsBytes?: readonly number[];
  log?: (line: string) => void;
}>;

export type EditableArtifactStartupCheckResult = Readonly<{
  memoryLimitBytes: number;
  limits: string;
  runs: number;
  failures: number;
  failureMessages: readonly string[];
}>;

/**
 * Starts the codec child the way production does, many times, under the
 * production limits for each memory budget, and reports every start that
 * failed. A start-up that only fails sometimes (an address-space layout that
 * depends on the CPU count or on thread timing) shows up as a failure count.
 *
 * In sandbox mode the user also runs as many other tasks as the child's
 * process limit allows while the children start, as a busy materializer and
 * its concurrent children would: a process limit that counted the user's
 * tasks instead of the child's own fails every start.
 */
export async function checkEditableArtifactMaterializerStartup(
  options: EditableArtifactStartupCheckOptions,
): Promise<readonly EditableArtifactStartupCheckResult[]> {
  if (!Number.isSafeInteger(options.runs) || options.runs <= 0) {
    throw new Error("Start-up check runs must be a positive integer");
  }
  if (!Number.isSafeInteger(options.parallelism) || options.parallelism <= 0) {
    throw new Error("Start-up check parallelism must be a positive integer");
  }
  const environment = options.environment;
  const executable = requiredEnvironment(environment, "OPENGENI_ARTIFACT_MATERIALIZER_EXECUTABLE");
  const prlimit = requiredEnvironment(environment, "OPENGENI_ARTIFACT_MATERIALIZER_PRLIMIT");
  const manifest = requiredEnvironment(environment, "OPENGENI_ARTIFACT_RUNTIME_MANIFEST");
  const toolEntry = requiredEnvironment(environment, "OPENGENI_ARTIFACT_TOOL_ENTRY");
  const runtimeRoot = dirname(manifest);
  const childEnvironment = Object.freeze({
    OPENGENI_ARTIFACT_RUNTIME_MANIFEST: manifest,
    OPENGENI_ARTIFACT_TOOL_ENTRY: toolEntry,
  });
  const configured = readLinuxEditableArtifactChildLimits(environment);
  const budgets = [
    ...new Set(
      options.memoryBudgetsBytes ?? [
        configured.memoryLimitBytes,
        EDITABLE_ARTIFACT_MIN_CHILD_MEMORY_BYTES,
      ],
    ),
  ];
  const results: EditableArtifactStartupCheckResult[] = [];
  for (const memoryLimitBytes of budgets) {
    const limits: LinuxEditableArtifactChildLimits = Object.freeze({
      ...configured,
      memoryLimitBytes,
    });
    let start: () => Promise<void>;
    let described: string;
    if (options.isolation === "sandbox") {
      const launcher = await createLinuxEditableArtifactProcessLauncher({
        materializerExecutable: executable,
        bubblewrapExecutable: requiredEnvironment(
          environment,
          "OPENGENI_ARTIFACT_MATERIALIZER_BWRAP",
        ),
        prlimitExecutable: prlimit,
        runtimeRoot,
        ...limits,
      });
      described = launcher.limitsDescription ?? "the production launcher";
      start = async () => {
        await createNativeEditableArtifactSubprocessPort({
          executable,
          launcher,
          childEnvironment,
          wallTimeoutMs: 120_000,
          maxSourceBytes: EDITABLE_ARTIFACT_MATERIALIZER_MAX_SOURCE_BYTES,
          maxOutputBytes: EDITABLE_ARTIFACT_MATERIALIZER_MAX_OUTPUT_BYTES,
        });
      };
    } else {
      const runtimeExecutableBytes = await editableArtifactRuntimeExecutableBytes([
        executable,
        process.execPath,
      ]);
      const command = linuxEditableArtifactChildCommand({
        prlimitExecutable: prlimit,
        bubblewrapExecutable: null,
        runtimeRoot,
        executable,
        args: [EDITABLE_ARTIFACT_MATERIALIZER_IDENTITY_ARGUMENT],
        environment: nativeEditableArtifactChildEnvironment(childEnvironment),
        limits,
        runtimeExecutableBytes,
      });
      described = describeLinuxEditableArtifactChildLimits(limits, runtimeExecutableBytes, false);
      start = async () => await startWithLimitsOnly(command);
    }
    const failureMessages: string[] = [];
    let next = 0;
    const worker = async () => {
      while (next < options.runs) {
        next += 1;
        try {
          await start();
        } catch (error) {
          failureMessages.push(error instanceof Error ? error.message : String(error));
        }
      }
    };
    const startAll = async () => {
      await Promise.all(
        Array.from({ length: Math.min(options.parallelism, options.runs) }, worker),
      );
    };
    if (options.isolation === "sandbox") {
      await withOtherUserTasks(limits.processLimit, startAll);
    } else {
      await startAll();
    }
    const result = Object.freeze({
      memoryLimitBytes,
      limits: described,
      runs: options.runs,
      failures: failureMessages.length,
      failureMessages: Object.freeze([...new Set(failureMessages)].slice(0, 5)),
    });
    options.log?.(
      `${options.isolation} start-up check, memory budget ${memoryLimitBytes}: ` +
        `${options.runs - result.failures}/${options.runs} started, ${options.parallelism} at a time, under ${described}` +
        (options.isolation === "sandbox"
          ? `, while the user ran ${limits.processLimit} other tasks`
          : ""),
    );
    results.push(result);
  }
  return Object.freeze(results);
}

/**
 * The default number of starts at once: twice the materializer's configured
 * concurrency, and at least 4.
 */
export function defaultEditableArtifactStartupCheckParallelism(
  environment: NodeJS.ProcessEnv,
): number {
  const raw = environment.OPENGENI_ARTIFACT_MATERIALIZER_CONCURRENCY;
  const concurrency = raw === undefined ? 2 : Number(raw);
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 64) {
    throw new Error("OPENGENI_ARTIFACT_MATERIALIZER_CONCURRENCY is outside its allowed range");
  }
  return Math.max(4, 2 * concurrency);
}

export type EditableArtifactChildTaskMeasurement = Readonly<{
  /** The CPUs the child could run on, as a CPU list. */
  cpus: string;
  cpuCount: number;
  /** The smallest process limit the child started under every time, or null. */
  tasks: number | null;
}>;

/**
 * Measures how many tasks the sandboxed codec child needs to start, on one
 * CPU, on two and on every CPU this process may use: the smallest process
 * limit under which it starts `consecutive` times in a row. Its thread pools
 * are pinned, so the count must not grow with the CPUs and must stay within
 * {@link EDITABLE_ARTIFACT_CHILD_STARTUP_TASKS}, far below the smallest
 * process limit a child can be given. Returns the measurements and every
 * problem found.
 */
export async function measureEditableArtifactChildStartupTasks(
  options: Readonly<{
    environment: NodeJS.ProcessEnv;
    consecutive?: number;
    log?: (line: string) => void;
  }>,
): Promise<
  Readonly<{
    measurements: readonly EditableArtifactChildTaskMeasurement[];
    problems: readonly string[];
  }>
> {
  const environment = options.environment;
  const consecutive = options.consecutive ?? 10;
  const executable = requiredEnvironment(environment, "OPENGENI_ARTIFACT_MATERIALIZER_EXECUTABLE");
  const prlimit = requiredEnvironment(environment, "OPENGENI_ARTIFACT_MATERIALIZER_PRLIMIT");
  const bubblewrap = requiredEnvironment(environment, "OPENGENI_ARTIFACT_MATERIALIZER_BWRAP");
  const manifest = requiredEnvironment(environment, "OPENGENI_ARTIFACT_RUNTIME_MANIFEST");
  const toolEntry = requiredEnvironment(environment, "OPENGENI_ARTIFACT_TOOL_ENTRY");
  const taskset = Bun.which("taskset");
  if (!taskset) throw new Error("taskset is required to measure the child's tasks per CPU count");
  const configured = readLinuxEditableArtifactChildLimits(environment);
  const runtimeExecutableBytes = await editableArtifactRuntimeExecutableBytes([
    executable,
    process.execPath,
  ]);
  const childEnvironment = nativeEditableArtifactChildEnvironment(
    Object.freeze({
      OPENGENI_ARTIFACT_RUNTIME_MANIFEST: manifest,
      OPENGENI_ARTIFACT_TOOL_ENTRY: toolEntry,
    }),
  );
  const allowed = allowedCpus();
  const cpuSets = [allowed.slice(0, 1), allowed.slice(0, 2), allowed].filter(
    (set, index, sets) => sets.findIndex((other) => other.length === set.length) === index,
  );
  const measurements: EditableArtifactChildTaskMeasurement[] = [];
  const problems: string[] = [];
  await withOtherUserTasks(configured.processLimit, async () => {
    for (const cpuSet of cpuSets) {
      const cpus = cpuSet.join(",");
      const outcomes = { aborted: 0, hung: 0 };
      const startsEveryTime = async (processLimit: number): Promise<boolean> => {
        const command = linuxEditableArtifactChildCommand({
          prlimitExecutable: prlimit,
          bubblewrapExecutable: bubblewrap,
          runtimeRoot: dirname(manifest),
          executable,
          args: [EDITABLE_ARTIFACT_MATERIALIZER_IDENTITY_ARGUMENT],
          environment: childEnvironment,
          limits: Object.freeze({ ...configured, processLimit }),
          runtimeExecutableBytes,
        });
        for (let run = 0; run < consecutive; run += 1) {
          const outcome = await startIdentity(
            { ...command, command: taskset, args: ["-c", cpus, command.command, ...command.args] },
            CHILD_TASK_START_TIMEOUT_MS,
          );
          if (outcome === "started") continue;
          outcomes[outcome === "hung" ? "hung" : "aborted"] += 1;
          return false;
        }
        return true;
      };
      // Starting needs more tasks than any smaller limit allows, so the
      // smallest limit it starts under is found by bisection.
      let tasks: number | null = null;
      if (await startsEveryTime(configured.processLimit)) {
        let refused = 0;
        let started = configured.processLimit;
        while (started - refused > 1) {
          const middle = Math.floor((refused + started) / 2);
          if (await startsEveryTime(middle)) started = middle;
          else refused = middle;
        }
        tasks = started;
      }
      measurements.push(Object.freeze({ cpus, cpuCount: cpuSet.length, tasks }));
      options.log?.(
        `child on ${cpuSet.length} CPU${cpuSet.length === 1 ? "" : "s"} (${cpus}): ` +
          (tasks === null
            ? `did not start ${consecutive} times in a row under its process limit ${configured.processLimit}`
            : `starts ${consecutive} times in a row with ${tasks} tasks`) +
          ` (under smaller limits ${outcomes.aborted} starts aborted and ${outcomes.hung} hung)`,
      );
    }
  });
  for (const measurement of measurements) {
    if (measurement.tasks === null) {
      problems.push(`the child did not start on CPUs ${measurement.cpus}`);
    } else if (measurement.tasks > EDITABLE_ARTIFACT_CHILD_STARTUP_TASKS) {
      problems.push(
        `the child needs ${measurement.tasks} tasks on CPUs ${measurement.cpus}, more than its ${EDITABLE_ARTIFACT_CHILD_STARTUP_TASKS}`,
      );
    }
  }
  const twoCpus = measurements.find((measurement) => measurement.cpuCount === 2)?.tasks;
  const mostCpus = measurements.at(-1);
  if (
    typeof twoCpus === "number" &&
    mostCpus !== undefined &&
    mostCpus.cpuCount > 2 &&
    mostCpus.tasks !== null &&
    mostCpus.tasks > twoCpus + 1
  ) {
    problems.push(
      `the child's tasks grow with the CPU count: ${twoCpus} on 2 CPUs, ${mostCpus.tasks} on ${mostCpus.cpuCount}`,
    );
  }
  return Object.freeze({
    measurements: Object.freeze(measurements),
    problems: Object.freeze(problems),
  });
}

/**
 * Below the tasks it needs, Bun 1.5 sometimes hangs instead of exiting: when
 * its work pool cannot start a thread, the work queued for it never runs. A
 * start that has not finished by then counts as refused.
 */
const CHILD_TASK_START_TIMEOUT_MS = 3_000;

/** The CPUs this process may run on, from its affinity mask. */
function allowedCpus(): readonly number[] {
  const line = readFileSync("/proc/self/status", "utf8")
    .split("\n")
    .find((candidate) => candidate.startsWith("Cpus_allowed_list:"));
  if (!line) throw new Error("This process's CPU affinity is unknown");
  const cpus: number[] = [];
  for (const range of line.slice("Cpus_allowed_list:".length).trim().split(",")) {
    const [first, last = first] = range.split("-").map(Number);
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) {
      throw new Error("This process's CPU affinity is invalid");
    }
    for (let cpu = first!; cpu <= last!; cpu += 1) cpus.push(cpu);
  }
  return cpus;
}

/**
 * Runs `work` while the user runs `count` other idle tasks, as the
 * materializer's own threads and its other children would.
 */
async function withOtherUserTasks(count: number, work: () => Promise<void>): Promise<void> {
  const sleep = Bun.which("sleep");
  if (!sleep) throw new Error("sleep is required to start other tasks of the user");
  const others = Array.from({ length: count }, () =>
    Bun.spawn([sleep, "infinity"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }),
  );
  try {
    await work();
  } finally {
    for (const other of others) other.kill("SIGKILL");
    await Promise.all(others.map((other) => other.exited));
  }
}

/** Starts one identity probe and reports whether it started, failed or hung. */
async function startIdentity(
  command: Readonly<{
    command: string;
    args: readonly string[];
    environment: Readonly<Record<string, string>>;
  }>,
  timeoutMs: number,
): Promise<"started" | "failed" | "hung"> {
  const child = Bun.spawn([command.command, ...command.args], {
    cwd: "/",
    env: { ...command.environment },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  let hung = false;
  const timeout = setTimeout(() => {
    hung = true;
    child.kill("SIGKILL");
  }, timeoutMs);
  try {
    const [stdout] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    if (hung) return "hung";
    if (child.exitCode !== 0) return "failed";
    try {
      return (JSON.parse(stdout) as { protocol?: unknown }).protocol === "OGAMC001"
        ? "started"
        : "failed";
    } catch {
      return "failed";
    }
  } finally {
    clearTimeout(timeout);
  }
}

/** As long as production's identity probe waits for a child, all retries included. */
const LIMITS_ONLY_START_TIMEOUT_MS = 65_000;

async function startWithLimitsOnly(
  command: Readonly<{
    command: string;
    args: readonly string[];
    environment: Readonly<Record<string, string>>;
  }>,
): Promise<void> {
  const child = Bun.spawn([command.command, ...command.args], {
    cwd: "/",
    env: { ...command.environment },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  // A child that hangs fails the check instead of holding up the build.
  let hung = false;
  const timeout = setTimeout(() => {
    hung = true;
    child.kill("SIGKILL");
  }, LIMITS_ONLY_START_TIMEOUT_MS);
  let stdout: string;
  let stderr: Uint8Array;
  try {
    [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).bytes(),
      child.exited,
    ]);
  } finally {
    clearTimeout(timeout);
  }
  if (hung) {
    throw new Error(
      `native materializer identity probe hung for ${LIMITS_ONLY_START_TIMEOUT_MS} ms`,
    );
  }
  const code = child.exitCode;
  const signal = (child.signalCode as NodeJS.Signals | null) ?? null;
  if (code !== 0 || signal !== null) {
    throw new Error(
      `native materializer identity probe failed: ${describeChildFailure({ code, signal }, stderr)}`,
    );
  }
  const identity = JSON.parse(stdout) as { protocol?: unknown };
  if (identity.protocol !== "OGAMC001") {
    throw new Error("native materializer identity is invalid");
  }
}

function requiredEnvironment(environment: NodeJS.ProcessEnv, name: string): string {
  const value = environment[name]?.trim();
  if (!value) throw new Error(`${name} is required for the materializer start-up check`);
  return value;
}
