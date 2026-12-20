import { dirname } from "node:path";

import {
  EDITABLE_ARTIFACT_MATERIALIZER_MAX_OUTPUT_BYTES,
  EDITABLE_ARTIFACT_MATERIALIZER_MAX_SOURCE_BYTES,
} from "./editable-artifact-materializer";
import {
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
 *   limits are the same.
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
      described = describeLinuxEditableArtifactChildLimits(limits, runtimeExecutableBytes);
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
    await Promise.all(Array.from({ length: Math.min(options.parallelism, options.runs) }, worker));
    const result = Object.freeze({
      memoryLimitBytes,
      limits: described,
      runs: options.runs,
      failures: failureMessages.length,
      failureMessages: Object.freeze([...new Set(failureMessages)].slice(0, 5)),
    });
    options.log?.(
      `${options.isolation} start-up check, memory budget ${memoryLimitBytes}: ` +
        `${options.runs - result.failures}/${options.runs} started under ${described}`,
    );
    results.push(result);
  }
  return Object.freeze(results);
}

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
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).bytes(),
    child.exited,
  ]);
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
