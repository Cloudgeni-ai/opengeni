import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { access, readlink, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative } from "node:path";

import type { VerifiedEditableArtifactProcessLauncher } from "./editable-artifact-materializer-subprocess";
import { describeChildFailure } from "./editable-artifact-materializer-subprocess";

const MAX_PROBE_BYTES = 16 * 1024;
const PROBE_TIMEOUT_MS = 5_000;
const MiB = 1024 * 1024;

/**
 * Address space of a sandboxed child.
 *
 * `prlimit --as` bounds address space, not memory, and the child is a compiled
 * Bun program whose runtime reserves large regions before it does any work.
 * Left to their defaults, those reservations size themselves from whatever
 * the limit leaves, from the CPU count and from thread timing:
 *
 * - JavaScriptCore's structure heap tries 4 GiB and halves until a reservation
 *   fits, keeping between a quarter and a half of what is left. What remains
 *   for everything after it is therefore a sawtooth in the limit: a higher
 *   limit can leave less room than a lower one.
 * - glibc gives each thread that calls malloc its own 64 MiB arena (needing a
 *   128 MiB mapping while it aligns it), up to eight per CPU. The native kernel
 *   allocates through glibc, so the number of arenas, and the room left for
 *   thread stacks, depends on the CPU count and on which thread wins a race.
 * - mimalloc reserves a 1 GiB arena up front. It holds the JavaScript heap, so
 *   counting it as runtime overhead let JavaScript use up to 1 GiB while native
 *   allocations, thread stacks and the native kernel's own mapping had to fit
 *   in what little the budget left.
 * - The executable image itself is mapped whole, and its size changes with the
 *   Bun release that compiled it.
 *
 * When a thread stack no longer fits, Bun aborts. So every one of these is
 * pinned in the child's environment to a fixed size, and the allowance below
 * is the sum of those sizes, the executable image measured from the file, and
 * a margin for thread stacks and shared libraries. The child's start-up
 * mappings are then the same on every run and every CPU count, the memory
 * budget is memory the codec's JavaScript and native code share, and the JIT
 * keeps a reservation that fits.
 */
export const EDITABLE_ARTIFACT_RUNTIME_RESERVATIONS = Object.freeze({
  /** JavaScriptCore's compiled-code region. Without a reservation that fits,
   * JavaScriptCore silently runs everything in its interpreter, tens of times
   * slower. */
  jitBytes: 128 * MiB,
  /** JavaScriptCore's structure heap. It is mapped at twice this size while it
   * is aligned, so the allowance counts it twice. */
  structureHeapBytes: 128 * MiB,
  /** mimalloc's first arena. Later arenas hold heap the budget pays for. */
  allocatorArenaBytes: 64 * MiB,
  /** Thread stacks (13 threads, about 25 MiB, at any CPU count from 8 up; the
   * helper-thread pool is capped), shared libraries, the native kernel's
   * mapping and the main stack: about 45 MiB measured, with room to spare. */
  threadsAndLibrariesBytes: 128 * MiB,
});

/**
 * Address space the child's runtime takes beyond its memory budget, for an
 * executable image of `executableBytes`.
 */
export function editableArtifactRuntimeAddressSpaceBytes(executableBytes: number): number {
  if (!Number.isSafeInteger(executableBytes) || executableBytes <= 0) {
    throw new Error("Artifact materializer executable size is invalid");
  }
  const reservations = EDITABLE_ARTIFACT_RUNTIME_RESERVATIONS;
  return (
    Math.ceil(executableBytes / MiB) * MiB +
    reservations.jitBytes +
    2 * reservations.structureHeapBytes +
    reservations.allocatorArenaBytes +
    reservations.threadsAndLibrariesBytes
  );
}

/** The `prlimit --as` value for a child whose memory budget is `memoryLimitBytes`. */
export function editableArtifactAddressSpaceLimitBytes(
  memoryLimitBytes: number,
  executableBytes: number,
): number {
  return memoryLimitBytes + editableArtifactRuntimeAddressSpaceBytes(executableBytes);
}

/**
 * The size of the largest executable a launcher runs under its limits: the
 * materializer and the runtime that runs the sandbox's own behavioral probe.
 */
export async function editableArtifactRuntimeExecutableBytes(
  executables: readonly string[],
): Promise<number> {
  let largest = 0;
  for (const executable of executables) {
    largest = Math.max(largest, (await stat(executable)).size);
  }
  return largest;
}

/**
 * Threads of a sandboxed child.
 *
 * Bun and JavaScriptCore size their thread pools from the CPU count they see
 * (the online CPUs, narrowed by the affinity mask and the cgroup's CPU
 * quota): Bun's work pool takes one thread per CPU, JavaScriptCore's GC
 * markers and JIT compilers take more as CPUs are added, up to a cap. Left to
 * their defaults, the identity probe alone created 6, 9 and 12 threads on 1, 4
 * and 16 CPUs, and a real document export up to 16 at 16 CPUs. Every one of
 * those pools is pinned here, so the child needs at most 10 tasks (with the
 * two of its sandbox) on any host: 6 on one CPU, where JavaScriptCore uses
 * fewer than pinned, and 8 to 10 from two CPUs up, measured from 1 to 16 CPUs
 * for the identity probe and a 3 MB document export. Throughput did not drop:
 * that export took 1.7 to 1.9 s pinned and 1.8 to 3.6 s unpinned at 16 CPUs.
 */
export const EDITABLE_ARTIFACT_RUNTIME_THREADS = Object.freeze({
  /** Bun's work pool (its maximum; it starts threads as work arrives). */
  workPool: 2,
  /** JavaScriptCore's parallel GC markers, the main thread included. */
  gcMarkers: 2,
  /** Each of JavaScriptCore's JIT tiers (baseline, DFG, FTL, WebAssembly). */
  compilersPerTier: 1,
});

/**
 * The most tasks a child with pinned thread pools needs at start-up, its two
 * sandbox tasks included, on any CPU count (measured: 6 to 9). The start-up
 * check fails when a child needs more. The codec itself starts no threads,
 * workers or processes.
 */
export const EDITABLE_ARTIFACT_CHILD_STARTUP_TASKS = 10;

/**
 * The smallest process limit a child can be given. A child that reaches its
 * limit does not reliably fail: when Bun 1.5's work pool cannot start a
 * thread, the work queued for it never runs and the child hangs until its wall
 * timeout. So the limit leaves the pinned runtime more than its measured need
 * (10 tasks for a real export) with room to spare, and only a codec that
 * started threads or processes of its own could reach it.
 */
export const EDITABLE_ARTIFACT_MIN_CHILD_PROCESSES = 2 * EDITABLE_ARTIFACT_CHILD_STARTUP_TASKS;

/**
 * The child's process limit is per child, applied inside its own user
 * namespace. `RLIMIT_NPROC` counts every task of the user, and the
 * materializer's own threads grow with the CPU count (6, 14 and 33 on 1, 4 and
 * 16 CPUs) and with its load, while concurrent children add theirs: a limit
 * set on the child before its namespace exists counts all of them, so starts
 * failed or hung on larger hosts and under concurrency, with every value small
 * enough to stop a fork bomb. Since Linux 5.14 a user namespace counts its own
 * tasks against the limit and checks its parent's count only against the
 * limit its creator had. bubblewrap creates the namespace unbounded, and the
 * limit is set inside it, so it counts exactly the child's own tasks. On older
 * kernels the count is still per user.
 */
export const EDITABLE_ARTIFACT_PROCESS_LIMIT_SCOPE = "per child, in its own user namespace";

/**
 * The environment a sandboxed child runs with: the caller's plus the pinned
 * runtime reservations and thread pools.
 */
export function linuxEditableArtifactChildEnvironment(
  environment: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  const reservations = EDITABLE_ARTIFACT_RUNTIME_RESERVATIONS;
  const threads = EDITABLE_ARTIFACT_RUNTIME_THREADS;
  return Object.freeze({
    ...environment,
    BUN_JSC_jitMemoryReservationSize: String(reservations.jitBytes),
    BUN_JSC_structureHeapSizeInKB: String(reservations.structureHeapBytes / 1024),
    MIMALLOC_ARENA_RESERVE: `${reservations.allocatorArenaBytes / MiB}MiB`,
    MALLOC_ARENA_MAX: "1",
    UV_THREADPOOL_SIZE: String(threads.workPool),
    BUN_JSC_numberOfGCMarkers: String(threads.gcMarkers),
    BUN_JSC_numberOfBaselineCompilerThreads: String(threads.compilersPerTier),
    BUN_JSC_numberOfDFGCompilerThreads: String(threads.compilersPerTier),
    BUN_JSC_numberOfFTLCompilerThreads: String(threads.compilersPerTier),
    BUN_JSC_numberOfWasmCompilerThreads: String(threads.compilersPerTier),
  });
}

export type LinuxEditableArtifactChildLimits = Readonly<{
  memoryLimitBytes: number;
  cpuTimeLimitMs: number;
  fileDescriptorLimit: number;
  processLimit: number;
  fileSizeLimitBytes: number;
}>;

/** The chart's and configuration's smallest child memory budget. */
export const EDITABLE_ARTIFACT_MIN_CHILD_MEMORY_BYTES = 64 * MiB;
export const EDITABLE_ARTIFACT_DEFAULT_CHILD_MEMORY_BYTES = 1024 * MiB;

/** Reads the child's resource limits from the materializer's environment. */
export function readLinuxEditableArtifactChildLimits(
  environment: NodeJS.ProcessEnv,
): LinuxEditableArtifactChildLimits {
  return Object.freeze({
    memoryLimitBytes: boundedInteger(
      environment,
      "OPENGENI_ARTIFACT_MATERIALIZER_MEMORY_BYTES",
      EDITABLE_ARTIFACT_DEFAULT_CHILD_MEMORY_BYTES,
      EDITABLE_ARTIFACT_MIN_CHILD_MEMORY_BYTES,
      8 * 1024 * MiB,
    ),
    cpuTimeLimitMs: boundedInteger(
      environment,
      "OPENGENI_ARTIFACT_MATERIALIZER_CPU_MS",
      60_000,
      1_000,
      3_600_000,
    ),
    fileDescriptorLimit: boundedInteger(
      environment,
      "OPENGENI_ARTIFACT_MATERIALIZER_OPEN_FILES",
      64,
      16,
      4_096,
    ),
    processLimit: boundedInteger(
      environment,
      "OPENGENI_ARTIFACT_MATERIALIZER_PROCESSES",
      64,
      EDITABLE_ARTIFACT_MIN_CHILD_PROCESSES,
      1_024,
    ),
    fileSizeLimitBytes: boundedInteger(
      environment,
      "OPENGENI_ARTIFACT_MATERIALIZER_FILE_BYTES",
      512 * MiB,
      MiB,
      8 * 1024 * MiB,
    ),
  });
}

function boundedInteger(
  environment: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const raw = environment[name];
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} is outside its allowed range`);
  }
  return value;
}

/**
 * The exact command, arguments and environment a child runs with. Production
 * always passes bubblewrap. Only the image build's start-up check, where the
 * build sandbox cannot create namespaces, omits it; prlimit's arguments and
 * the environment are the same either way, except the process limit: it is
 * set inside the child's user namespace, which only bubblewrap creates.
 * Outside one it would count every task of the user instead of the child's.
 */
export function linuxEditableArtifactChildCommand(
  input: Readonly<{
    prlimitExecutable: string;
    bubblewrapExecutable: string | null;
    runtimeRoot: string;
    executable: string;
    args: readonly string[];
    environment: Readonly<Record<string, string>>;
    limits: LinuxEditableArtifactChildLimits;
    runtimeExecutableBytes: number;
  }>,
): Readonly<{
  command: string;
  args: readonly string[];
  environment: Readonly<Record<string, string>>;
}> {
  if (!isAbsolute(input.executable)) throw new Error("Sandbox target must be absolute");
  const prlimitArguments = linuxEditableArtifactPrlimitArguments({
    memoryLimitBytes: input.limits.memoryLimitBytes,
    runtimeExecutableBytes: input.runtimeExecutableBytes,
    cpuSeconds: input.limits.cpuTimeLimitMs / 1_000,
    fileDescriptorLimit: input.limits.fileDescriptorLimit,
    fileSizeLimitBytes: input.limits.fileSizeLimitBytes,
  });
  const target =
    input.bubblewrapExecutable === null
      ? [input.executable, ...input.args]
      : [
          input.bubblewrapExecutable,
          ...linuxEditableArtifactSandboxArguments({
            executable: input.executable,
            args: input.args,
            runtimeRoot: input.runtimeRoot,
            scratchLimitBytes: input.limits.fileSizeLimitBytes,
            prlimitExecutable: input.prlimitExecutable,
            processLimit: input.limits.processLimit,
          }),
        ];
  return Object.freeze({
    command: input.prlimitExecutable,
    args: Object.freeze([...prlimitArguments, "--", ...target]),
    environment: linuxEditableArtifactChildEnvironment(input.environment),
  });
}

/** Names the limits a child ran under, for its failure messages. */
export function describeLinuxEditableArtifactChildLimits(
  limits: LinuxEditableArtifactChildLimits,
  runtimeExecutableBytes: number,
  sandboxed = true,
): string {
  const addressSpace = editableArtifactAddressSpaceLimitBytes(
    limits.memoryLimitBytes,
    runtimeExecutableBytes,
  );
  return (
    `prlimit --as=${addressSpace} (memory budget ${limits.memoryLimitBytes} + runtime allowance ` +
    `${addressSpace - limits.memoryLimitBytes} for a ${runtimeExecutableBytes}-byte executable), ` +
    `--cpu=${limits.cpuTimeLimitMs / 1_000} --nofile=${limits.fileDescriptorLimit} ` +
    `--fsize=${limits.fileSizeLimitBytes}, ` +
    (sandboxed
      ? `--nproc=${limits.processLimit} ${EDITABLE_ARTIFACT_PROCESS_LIMIT_SCOPE}`
      : "no process limit outside a user namespace")
  );
}

export type LinuxEditableArtifactLauncherOptions = Readonly<{
  materializerExecutable: string;
  bubblewrapExecutable: string;
  prlimitExecutable: string;
  runtimeRoot: string;
  memoryLimitBytes: number;
  cpuTimeLimitMs: number;
  fileDescriptorLimit: number;
  processLimit: number;
  fileSizeLimitBytes: number;
  probeExecutable?: string;
}>;

export type DevelopmentEditableArtifactLauncherOptions = Readonly<{
  materializerExecutable: string;
  explicitlyEnabled: boolean;
  nodeEnvironment: string | undefined;
}>;

/**
 * Current-host local development only. This deliberately reports that no OS
 * sandbox, network namespace, or process resource limit is enforced. The
 * caller must surface that degraded capability and can never select this path
 * in production.
 */
export async function createDevelopmentEditableArtifactProcessLauncher(
  options: DevelopmentEditableArtifactLauncherOptions,
): Promise<VerifiedEditableArtifactProcessLauncher> {
  if (!options.explicitlyEnabled || options.nodeEnvironment === "production") {
    throw new Error("Unsandboxed artifact materialization is forbidden outside development");
  }
  const configuredMaterializerExecutable = options.materializerExecutable;
  const materializerExecutable = await developmentExecutable(options.materializerExecutable);
  return Object.freeze({
    identity: Object.freeze({
      platform: `${process.platform}-${process.arch}-development-unsandboxed-v1`,
      isolation: "subprocess",
      network: "host",
      officeAutomation: false,
      sandboxEnforced: false,
      memoryLimitBytes: 0,
      cpuTimeLimitMs: 0,
      fileDescriptorLimit: 0,
      processLimit: 0,
      fileSizeLimitBytes: 0,
    }),
    spawn(input) {
      if (
        input.executable !== configuredMaterializerExecutable &&
        input.executable !== materializerExecutable
      ) {
        throw new Error("Development materializer differs from its verified executable");
      }
      return spawn(materializerExecutable, [...input.args], {
        cwd: "/",
        env: { ...input.environment },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    },
  });
}

/**
 * Concrete production launcher for Linux. Isolation facts are established by
 * a parent-run behavioral probe of the actual bwrap+prlimit command, never by
 * the untrusted codec child. macOS/Windows require their own native launcher
 * implementation and therefore fail closed in production today.
 */
export async function createLinuxEditableArtifactProcessLauncher(
  options: LinuxEditableArtifactLauncherOptions,
): Promise<VerifiedEditableArtifactProcessLauncher> {
  if (process.platform !== "linux") {
    throw new Error("Linux artifact materializer sandbox is unavailable on this platform");
  }
  if (
    !Number.isSafeInteger(options.memoryLimitBytes) ||
    options.memoryLimitBytes <= 0 ||
    !Number.isSafeInteger(options.cpuTimeLimitMs) ||
    options.cpuTimeLimitMs <= 0 ||
    options.cpuTimeLimitMs % 1_000 !== 0 ||
    !Number.isSafeInteger(options.fileDescriptorLimit) ||
    options.fileDescriptorLimit <= 0 ||
    !Number.isSafeInteger(options.processLimit) ||
    options.processLimit < EDITABLE_ARTIFACT_MIN_CHILD_PROCESSES ||
    !Number.isSafeInteger(options.fileSizeLimitBytes) ||
    options.fileSizeLimitBytes <= 0
  ) {
    throw new Error("Artifact materializer launcher limits are invalid");
  }
  const bubblewrap = await trustedExecutable(options.bubblewrapExecutable, "bwrap");
  const prlimit = await trustedExecutable(options.prlimitExecutable, "prlimit");
  const configuredMaterializerExecutable = options.materializerExecutable;
  const materializerExecutable = await trustedExecutable(
    options.materializerExecutable,
    basename(options.materializerExecutable),
  );
  const runtimeRoot = await trustedRuntimeRoot(options.runtimeRoot);
  const cpuSeconds = options.cpuTimeLimitMs / 1_000;
  const probeExecutable = await trustedExecutable(
    options.probeExecutable ?? process.execPath,
    basename(process.execPath),
  );
  const limits: LinuxEditableArtifactChildLimits = Object.freeze({
    memoryLimitBytes: options.memoryLimitBytes,
    cpuTimeLimitMs: options.cpuTimeLimitMs,
    fileDescriptorLimit: options.fileDescriptorLimit,
    processLimit: options.processLimit,
    fileSizeLimitBytes: options.fileSizeLimitBytes,
  });
  const runtimeExecutableBytes = await editableArtifactRuntimeExecutableBytes([
    materializerExecutable,
    probeExecutable,
  ]);

  const spawnIsolated = (input: {
    executable: string;
    args: readonly string[];
    environment: Readonly<Record<string, string>>;
  }): ChildProcessWithoutNullStreams => {
    const command = linuxEditableArtifactChildCommand({
      prlimitExecutable: prlimit,
      bubblewrapExecutable: bubblewrap,
      runtimeRoot,
      executable: input.executable,
      args: input.args,
      environment: input.environment,
      limits,
      runtimeExecutableBytes,
    });
    return spawn(command.command, [...command.args], {
      cwd: "/",
      env: { ...command.environment },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  };

  const spawnMaterializer = (input: {
    executable: string;
    args: readonly string[];
    environment: Readonly<Record<string, string>>;
  }): ChildProcessWithoutNullStreams => {
    if (
      input.executable !== configuredMaterializerExecutable &&
      input.executable !== materializerExecutable
    ) {
      throw new Error("Sandbox target differs from the verified materializer executable");
    }
    assertRuntimeEnvironmentConfined(input.environment, runtimeRoot);
    return spawnIsolated({ ...input, executable: materializerExecutable });
  };

  const parentNetworkNamespace = await readlink("/proc/self/ns/net");
  const parentUserNamespace = await readlink("/proc/self/ns/user");
  const probe = spawnIsolated({
    executable: probeExecutable,
    args: [
      "-e",
      [
        'const fs=require("node:fs")',
        'const net=fs.readlinkSync("/proc/self/ns/net")',
        'const user=fs.readlinkSync("/proc/self/ns/user")',
        'const limits=fs.readFileSync("/proc/self/limits","utf8")',
        'const rootEntries=fs.readdirSync("/").sort()',
        'let rootWritable=false;try{fs.writeFileSync("/opengeni-root-write-probe","x");rootWritable=true;fs.unlinkSync("/opengeni-root-write-probe")}catch{}',
        'let scratchWritable=false;try{fs.writeFileSync("/tmp/opengeni-scratch-write-probe","x");scratchWritable=true;fs.unlinkSync("/tmp/opengeni-scratch-write-probe")}catch{}',
        "process.stdout.write(JSON.stringify({net,user,limits,rootEntries,rootWritable,scratchWritable}))",
      ].join(";"),
    ],
    environment: Object.freeze({ LANG: "C", LC_ALL: "C", TZ: "UTC" }),
  });
  probe.stdin.end();
  const timeout = setTimeout(() => terminateChild(probe), PROBE_TIMEOUT_MS);
  timeout.unref?.();
  let stdout: Uint8Array;
  let stderr: Uint8Array;
  let status: { code: number | null; signal: NodeJS.Signals | null };
  try {
    [stdout, stderr, status] = await Promise.all([
      boundedStream(probe.stdout),
      boundedStream(probe.stderr),
      waitForExit(probe),
    ]);
  } finally {
    clearTimeout(timeout);
    terminateChild(probe);
  }
  if (status.code !== 0 || status.signal !== null || stderr.byteLength !== 0) {
    throw new Error(
      `Artifact materializer sandbox behavioral probe failed: ${describeChildFailure(status, stderr)}`,
    );
  }
  const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(stdout)) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Artifact materializer sandbox probe returned invalid evidence");
  }
  const evidence = parsed as Record<string, unknown>;
  const expectedRootEntries = linuxEditableArtifactSandboxRootEntries({
    executable: probeExecutable,
    runtimeRoot,
    prlimitExecutable: prlimit,
  });
  if (
    typeof evidence.net !== "string" ||
    evidence.net === parentNetworkNamespace ||
    // The process limit is per child only inside the child's own user namespace.
    typeof evidence.user !== "string" ||
    evidence.user === parentUserNamespace ||
    typeof evidence.limits !== "string" ||
    !hasResourceLimit(evidence.limits, "Max cpu time", String(cpuSeconds)) ||
    !hasResourceLimit(
      evidence.limits,
      "Max address space",
      String(
        editableArtifactAddressSpaceLimitBytes(options.memoryLimitBytes, runtimeExecutableBytes),
      ),
    ) ||
    !hasResourceLimit(evidence.limits, "Max open files", String(options.fileDescriptorLimit)) ||
    !hasResourceLimit(evidence.limits, "Max processes", String(options.processLimit)) ||
    !hasResourceLimit(evidence.limits, "Max file size", String(options.fileSizeLimitBytes)) ||
    !sameStringList(evidence.rootEntries, expectedRootEntries) ||
    evidence.rootWritable !== false ||
    evidence.scratchWritable !== true
  ) {
    throw new Error("Artifact materializer sandbox enforcement could not be proved");
  }

  return Object.freeze({
    identity: Object.freeze({
      platform: `linux-${process.arch}-bwrap-prlimit-v1`,
      isolation: "subprocess",
      network: "denied",
      officeAutomation: false,
      sandboxEnforced: true,
      memoryLimitBytes: options.memoryLimitBytes,
      cpuTimeLimitMs: options.cpuTimeLimitMs,
      fileDescriptorLimit: options.fileDescriptorLimit,
      processLimit: options.processLimit,
      fileSizeLimitBytes: options.fileSizeLimitBytes,
    }),
    limitsDescription: describeLinuxEditableArtifactChildLimits(limits, runtimeExecutableBytes),
    spawn: spawnMaterializer,
  });
}

export function linuxEditableArtifactSandboxArguments(
  input: Readonly<{
    executable: string;
    args: readonly string[];
    runtimeRoot: string;
    scratchLimitBytes: number;
    /** Sets the child's process limit once its user namespace exists. */
    prlimitExecutable: string;
    processLimit: number;
  }>,
): readonly string[] {
  if (
    !isAbsolute(input.executable) ||
    !isAbsolute(input.runtimeRoot) ||
    !isAbsolute(input.prlimitExecutable) ||
    !Number.isSafeInteger(input.scratchLimitBytes) ||
    input.scratchLimitBytes <= 0 ||
    !Number.isSafeInteger(input.processLimit) ||
    input.processLimit <= 0
  ) {
    throw new Error("Artifact materializer sandbox paths must be absolute");
  }
  const parentDirectories = sandboxParentDirectories([
    input.executable,
    input.runtimeRoot,
    input.prlimitExecutable,
  ]);
  return Object.freeze([
    "--die-with-parent",
    "--new-session",
    "--unshare-all",
    ...parentDirectories.flatMap((path) => ["--dir", path]),
    "--ro-bind",
    "/usr/lib",
    "/usr/lib",
    "--ro-bind-try",
    "/usr/lib64",
    "/usr/lib64",
    "--ro-bind-try",
    "/usr/share",
    "/usr/share",
    "--symlink",
    "usr/lib",
    "/lib",
    "--symlink",
    "usr/lib64",
    "/lib64",
    "--dir",
    "/etc",
    "--ro-bind-try",
    "/etc/ld.so.cache",
    "/etc/ld.so.cache",
    "--ro-bind-try",
    "/etc/ld.so.conf",
    "/etc/ld.so.conf",
    "--ro-bind-try",
    "/etc/ld.so.conf.d",
    "/etc/ld.so.conf.d",
    "--ro-bind",
    input.runtimeRoot,
    input.runtimeRoot,
    "--ro-bind",
    input.executable,
    input.executable,
    "--ro-bind",
    input.prlimitExecutable,
    input.prlimitExecutable,
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--size",
    String(input.scratchLimitBytes),
    "--tmpfs",
    "/tmp",
    "--remount-ro",
    "/",
    "--chdir",
    "/",
    "--",
    input.prlimitExecutable,
    `--nproc=${input.processLimit}`,
    "--",
    input.executable,
    ...input.args,
  ]);
}

/**
 * The limits set on the child before its sandbox starts. The process limit is
 * not one of them: the sandbox sets it inside the child's user namespace (see
 * {@link EDITABLE_ARTIFACT_PROCESS_LIMIT_SCOPE}).
 */
export function linuxEditableArtifactPrlimitArguments(
  input: Readonly<{
    memoryLimitBytes: number;
    runtimeExecutableBytes: number;
    cpuSeconds: number;
    fileDescriptorLimit: number;
    fileSizeLimitBytes: number;
  }>,
): readonly string[] {
  return Object.freeze([
    `--as=${editableArtifactAddressSpaceLimitBytes(input.memoryLimitBytes, input.runtimeExecutableBytes)}`,
    `--cpu=${input.cpuSeconds}`,
    `--nofile=${input.fileDescriptorLimit}`,
    `--fsize=${input.fileSizeLimitBytes}`,
  ]);
}

export function linuxEditableArtifactSandboxRootEntries(
  input: Readonly<{
    executable: string;
    runtimeRoot: string;
    prlimitExecutable: string;
  }>,
): readonly string[] {
  const entries = new Set(["dev", "etc", "lib", "lib64", "proc", "tmp", "usr"]);
  for (const path of [input.executable, input.runtimeRoot, input.prlimitExecutable]) {
    const topLevel = path.split("/").find((part) => part.length > 0);
    if (topLevel) entries.add(topLevel);
  }
  return Object.freeze([...entries].sort());
}

async function trustedExecutable(input: string, expectedBasename: string): Promise<string> {
  if (!isAbsolute(input) || basename(input) !== expectedBasename) {
    throw new Error(`Artifact materializer ${expectedBasename} path is invalid`);
  }
  const canonical = await realpath(input);
  const metadata = await stat(canonical);
  await access(canonical, 1);
  if (!metadata.isFile() || metadata.uid !== 0 || (metadata.mode & 0o022) !== 0) {
    throw new Error(`Artifact materializer ${expectedBasename} is not a trusted executable`);
  }
  return canonical;
}

async function trustedRuntimeRoot(input: string): Promise<string> {
  if (!isAbsolute(input) || broadRuntimeRoot(input)) {
    throw new Error("Artifact materializer runtime root is invalid");
  }
  const canonical = await realpath(input);
  const metadata = await stat(canonical);
  if (
    canonical !== input ||
    !metadata.isDirectory() ||
    metadata.uid !== 0 ||
    (metadata.mode & 0o022) !== 0
  ) {
    throw new Error("Artifact materializer runtime root is not a trusted directory");
  }
  return canonical;
}

function broadRuntimeRoot(input: string): boolean {
  if (input.split("/").filter(Boolean).length < 2) return true;
  return new Set([
    "/",
    "/app",
    "/bin",
    "/dev",
    "/etc",
    "/home",
    "/lib",
    "/lib64",
    "/media",
    "/mnt",
    "/opt",
    "/proc",
    "/root",
    "/run",
    "/sbin",
    "/srv",
    "/sys",
    "/tmp",
    "/usr",
    "/usr/local",
    "/var",
    "/workspace",
  ]).has(input);
}

function assertRuntimeEnvironmentConfined(
  environment: Readonly<Record<string, string>>,
  runtimeRoot: string,
): void {
  for (const name of [
    "OPENGENI_ARTIFACT_RUNTIME_MANIFEST",
    "OPENGENI_ARTIFACT_TOOL_ENTRY",
  ] as const) {
    const path = environment[name];
    if (!path || !isPathInside(runtimeRoot, path)) {
      throw new Error("Artifact materializer runtime environment escapes its verified root");
    }
  }
}

function isPathInside(root: string, path: string): boolean {
  if (!isAbsolute(path)) return false;
  const fromRoot = relative(root, path);
  return (
    fromRoot.length > 0 &&
    fromRoot !== ".." &&
    !fromRoot.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) &&
    !isAbsolute(fromRoot)
  );
}

function sandboxParentDirectories(paths: readonly string[]): readonly string[] {
  const directories = new Set<string>();
  for (const path of paths) {
    let parent = dirname(path);
    while (parent !== "/" && parent !== ".") {
      directories.add(parent);
      parent = dirname(parent);
    }
  }
  return [...directories].sort((left, right) => {
    const depth = left.split("/").length - right.split("/").length;
    return depth === 0 ? left.localeCompare(right) : depth;
  });
}

function sameStringList(value: unknown, expected: readonly string[]): boolean {
  return (
    Array.isArray(value) &&
    value.length === expected.length &&
    value.every((entry, index) => entry === expected[index])
  );
}

async function developmentExecutable(input: string): Promise<string> {
  if (!isAbsolute(input) || !/^opengeni-artifact-materializer(?:\.exe)?$/u.test(basename(input))) {
    throw new Error("Development artifact materializer path is invalid");
  }
  const canonical = await realpath(input);
  const metadata = await stat(canonical);
  await access(canonical, 1);
  if (!metadata.isFile()) throw new Error("Development artifact materializer is not executable");
  return canonical;
}

function hasResourceLimit(limits: string, name: string, expected: string): boolean {
  const line = limits.split("\n").find((candidate) => candidate.startsWith(name));
  if (!line) return false;
  const fields = line.trim().split(/\s{2,}/u);
  return fields[1] === expected && fields[2] === expected;
}

async function boundedStream(
  stream: NodeJS.ReadableStream & AsyncIterable<Buffer | string>,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const value of stream) {
    const chunk = typeof value === "string" ? Buffer.from(value) : value;
    total += chunk.byteLength;
    if (total > MAX_PROBE_BYTES) throw new Error("Artifact materializer sandbox probe overflowed");
    chunks.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength).slice());
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function waitForExit(
  child: ChildProcessWithoutNullStreams,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      child.removeListener("exit", onExit);
      reject(error);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      child.removeListener("error", onError);
      resolve({ code, signal });
    };
    child.once("error", onError);
    child.once("exit", onExit);
  });
}

function terminateChild(child: ChildProcessWithoutNullStreams): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.stdin.destroy();
  child.kill("SIGKILL");
}
