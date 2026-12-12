// boxd sandbox client: one boxd machine (a Linux microVM with a persistent
// disk) per sandbox, driven through `@boxd-sh/sdk`. The adapter owns no
// provider-native snapshot: Opengeni's portable tar archive is the workspace
// checkpoint, the same contract as OpenSandbox and Runloop.

import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile as readLocalFile, readdir } from "node:fs/promises";
import { posix } from "node:path";
import {
  Manifest,
  Permissions,
  SandboxArchiveError,
  SandboxConfigurationError,
  SandboxExposedPortUnavailableError,
  SandboxProviderError,
  SandboxUnsupportedFeatureError,
  SandboxWorkspaceReadNotFoundError,
  normalizeRelativePath,
  normalizeSandboxClientCreateArgs,
  recordExposedPortEndpoint,
  resolveSandboxArchiveLimits,
  validateSandboxArchiveLimits,
  type Entry,
  type ExecCommandArgs,
  type ExposedPortEndpoint,
  type MaterializeEntryArgs,
  type SandboxArchiveLimits,
  type SandboxClientCreateArgs,
  type SandboxClientResumeOptions,
  type SandboxDirectoryEntry,
  type SandboxExecResult,
  type SandboxSessionState,
  type ViewImageArgs,
  type WorkspaceArchiveData,
  type WorkspaceArchiveOptions,
} from "@openai/agents/sandbox";
import {
  deserializeManifest,
  elapsedSeconds,
  formatExecResponse,
  imageOutputFromBytes,
  mergeManifestDelta,
  mergeManifestEntryDelta,
  mergeMaterializedEnvironment,
  rehydratePersistedEnvironmentForRuntime,
  serializeManifestRecord,
  serializeRuntimeEnvironmentForPersistence,
  shellQuote,
  toUint8Array,
  truncateOutput,
} from "@openai/agents-core/sandbox/internal";
import { SandboxConfigError, SandboxExactResumeInstanceUnavailableError } from "../errors";
import {
  WORKSPACE_RESTORE_BACKUP_PREFIX,
  WORKSPACE_RESTORE_SCRATCH_GLOBS,
  WORKSPACE_RESTORE_STAGING_PREFIX,
  workspaceTarExcludeArgs,
} from "../workspace-tar-excludes";
import { archiveRestoreScript } from "./opensandbox-adapter";

const WORKSPACE_ROOT = "/workspace";
/** Private scratch for archive capture and restore, outside the workspace. */
const PRIVATE_ROOT = "/tmp/opengeni-private";
const BOXD_STATE_VERSION = 1;
const DEFAULT_NAME_PREFIX = "opengeni-";
const DEFAULT_READY_TIMEOUT_MS = 120_000;
/** boxd machine sizes: vCPU count and its fixed memory size. */
export const BOXD_MACHINE_SIZES: Readonly<Record<number, string>> = Object.freeze({
  1: "4G",
  2: "8G",
  4: "16G",
  8: "32G",
});
const MACHINE_NAME_PREFIX = /^[a-z][a-z0-9-]{0,39}$/u;
const UNAVAILABLE_STATUSES = new Set(["failed", "destroyed"]);
/** A command that prints nothing for this long writes a marker to stderr, so
 * its exec stream keeps carrying data during a long silent build. The marker
 * is removed from the output before anyone sees it. */
const KEEPALIVE_INTERVAL_SECONDS = 600;
const KEEPALIVE_TICK_SECONDS = 5;
/** Bound for Opengeni's own short commands (workspace root, file probes). */
const INTERNAL_COMMAND_TIMEOUT_MS = 120_000;
/** gRPC deadline for unary calls and file transfers, so a large workspace
 * archive has time to download. */
const REQUEST_TIMEOUT_MS = 300_000;

/** Run `command` in a small bash wrapper. While the command runs, a watcher
 * checks it every tick and writes `marker` to stderr once per interval; it
 * stops when the command exits, and the wrapper exits with the command's own
 * status. The watcher's short sleeps never hold the output pipes. */
export function boxdKeepaliveCommand(
  command: string,
  marker: string,
  intervalSeconds = KEEPALIVE_INTERVAL_SECONDS,
  tickSeconds = KEEPALIVE_TICK_SECONDS,
): string {
  const script = [
    "(",
    command,
    ") &",
    "child=$!",
    "(",
    `trap 'kill "$tick" 2>/dev/null; exit 0' TERM`,
    "elapsed=0",
    'while kill -0 "$child" 2>/dev/null; do',
    `  sleep ${tickSeconds} </dev/null >/dev/null 2>&1 &`,
    "  tick=$!",
    '  wait "$tick"',
    `  elapsed=$((elapsed + ${tickSeconds}))`,
    `  if [ "$elapsed" -ge ${intervalSeconds} ]; then elapsed=0; printf '%s' ${shellQuote(marker)} >&2; fi`,
    "done",
    ") &",
    "keepalive=$!",
    'wait "$child"',
    "status=$?",
    'kill "$keepalive" 2>/dev/null',
    'wait "$keepalive" 2>/dev/null',
    'exit "$status"',
  ].join("\n");
  return `/bin/bash -c ${shellQuote(script)}`;
}

export type BoxdApplyDiff = (input: string, diff: string, mode?: "default" | "create") => string;
let injectedApplyDiff: BoxdApplyDiff | undefined;

/** The runtime barrel injects the SDK's V4A `applyDiff` once at load. */
export function setBoxdApplyDiff(fn: BoxdApplyDiff): void {
  injectedApplyDiff = fn;
}

export interface BoxdEditor {
  createFile(
    operation: { path: string; diff: string },
    context?: unknown,
  ): Promise<{ output?: string } | void>;
  updateFile(
    operation: { path: string; diff: string; moveTo?: string },
    context?: unknown,
  ): Promise<{ output?: string } | void>;
  deleteFile(operation: { path: string }, context?: unknown): Promise<{ output?: string } | void>;
}

type RegionOption = { region?: string };

/** The subset of `@boxd-sh/sdk` this adapter calls. Tests pass a fake. */
export interface BoxdApi {
  machines: {
    create(params: {
      name: string;
      org?: string;
      region?: string;
      isolated: boolean;
      labels: Record<string, string>;
      config: { vcpu?: number; memory?: string; autoSuspendTimeout: number };
      fromSnapshot?: string;
    }): Promise<{ id: string; name: string; region?: string | null }>;
    get(id: string, opts?: RegionOption): Promise<{ id: string; status: string }>;
    delete(id: string, opts?: RegionOption): Promise<void>;
    start(id: string, opts?: RegionOption): Promise<void>;
    wake(id: string, opts?: RegionOption): Promise<void>;
    list(params: {
      org?: string;
      region?: string;
      labels?: Record<string, string>;
    }): Promise<Array<{ id: string; name: string; region?: string | null }>>;
    waitUntilReady(id: string, params?: RegionOption & { timeout?: number }): Promise<unknown>;
    exec(
      id: string,
      params: RegionOption & {
        command: string;
        env?: Record<string, string>;
        cwd?: string;
        timeout?: number;
      },
    ): Promise<{ stdout: string; stderr: string; exitCode: number }>;
    files: {
      upload(
        id: string,
        path: string,
        source: string | Uint8Array,
        opts?: RegionOption,
      ): Promise<number>;
      download(id: string, path: string, opts?: RegionOption): Promise<Uint8Array>;
      listDir(
        id: string,
        path: string,
        opts?: RegionOption,
      ): Promise<{
        entries: Array<{ name: string; isDir: boolean; permissions?: string }>;
        truncated?: boolean;
      }>;
    };
    fs: {
      read(
        id: string,
        path: string,
        opts?: RegionOption & { offset?: number; length?: number },
      ): Promise<Uint8Array>;
      write(
        id: string,
        path: string,
        data: string | Uint8Array,
        opts?: RegionOption & { mode?: number },
      ): Promise<unknown>;
    };
    proxies: {
      create(machine: string, name: string, port: number, opts?: RegionOption): Promise<unknown>;
      list(
        machine: string,
        opts?: RegionOption,
      ): Promise<Array<{ name: string | null; domain: string; port: number }>>;
    };
  };
}

export type BoxdClientOptions = {
  apiKey: string;
  org?: string;
  region?: string;
  /** Create every machine from this boxd snapshot (a prepared machine). A
   * snapshot keeps the size it was saved at, so it excludes `vcpu`. */
  fromSnapshot?: string;
  /** 1, 2, 4 or 8; memory follows (4 GiB per vCPU). Omitted: the org's default size. */
  vcpu?: number;
  namePrefix?: string;
  readyTimeoutMs?: number;
  environment?: Record<string, string>;
  exposedPorts?: number[];
  /** Test seam; production builds the client from `@boxd-sh/sdk`. */
  api?: BoxdApi;
};

export interface BoxdSandboxSessionState extends SandboxSessionState {
  stateVersion: typeof BOXD_STATE_VERSION;
  machineId: string;
  machineName: string;
  region: string | null;
  manifest: Manifest;
  environment: Record<string, string>;
  /** sha256 of the configured org (`OPENGENI_BOXD_ORG`). A deployment that
   * names a different org refuses to resume or delete this machine. */
  providerBindingHash: string;
  workspacePersistence: "tar";
  configuredExposedPorts: number[];
  workspaceReady: boolean;
}

const sharedApis = new Map<string, Promise<BoxdApi>>();

/** One gRPC client per credential and region, shared by every session. */
async function sharedBoxdApi(options: BoxdClientOptions): Promise<BoxdApi> {
  if (options.api) return options.api;
  const key = createHash("sha256")
    .update(`${options.apiKey}\0${options.region ?? ""}`)
    .digest("hex");
  let api = sharedApis.get(key);
  if (!api) {
    api = import("@boxd-sh/sdk").then(
      ({ Boxd }) =>
        new Boxd({
          apiKey: options.apiKey,
          timeout: REQUEST_TIMEOUT_MS,
          ...(options.region ? { region: options.region } : {}),
        }) as unknown as BoxdApi,
    );
    api.catch(() => sharedApis.delete(key));
    sharedApis.set(key, api);
  }
  return await api;
}

function providerBindingHash(org: string | undefined): string {
  return createHash("sha256")
    .update(`boxd\0${org ?? ""}`)
    .digest("hex");
}

function isBoxdError(error: unknown, name: string): boolean {
  // Match the SDK error class by name, so a fake API and the real SDK
  // classify the same way.
  if (!error || typeof error !== "object") return false;
  let prototype = Object.getPrototypeOf(error) as { constructor?: { name?: string } } | null;
  while (prototype) {
    if (prototype.constructor?.name === name) return true;
    prototype = Object.getPrototypeOf(prototype) as typeof prototype;
  }
  return false;
}

const isNotFound = (error: unknown) => isBoxdError(error, "NotFoundError");
/** A missing file or folder: the SDK reports it either way. */
const isPathNotFound = (error: unknown) =>
  isNotFound(error) ||
  isBoxdError(error, "MachineFileNotFoundError") ||
  (isBoxdError(error, "FilesystemError") && (error as { reason?: unknown }).reason === "not_found");
const isConflict = (error: unknown) => isBoxdError(error, "ConflictError");

function normalizeConfiguredPorts(ports: readonly number[] | undefined): number[] {
  return [
    ...new Set(
      (ports ?? []).filter((port) => Number.isInteger(port) && port > 0 && port <= 65_535),
    ),
  ].sort((left, right) => left - right);
}

function assertNoSnapshot(args: ReturnType<typeof normalizeSandboxClientCreateArgs>): void {
  if (args.snapshot && (args.snapshot as { type?: unknown }).type !== "noop") {
    throw new SandboxUnsupportedFeatureError(
      "boxd uses Opengeni portable workspace archives and does not accept SDK snapshot specs.",
    );
  }
}

function assertSupportedManifest(manifest: Manifest): void {
  if (
    manifest.users.length > 0 ||
    manifest.groups.length > 0 ||
    manifest.extraPathGrants.length > 0
  ) {
    throw new SandboxUnsupportedFeatureError(
      "boxd does not support manifest users, groups, or host path grants.",
    );
  }
}

function assertRunAsUnsupported(runAs: string | undefined): void {
  if (runAs?.trim()) {
    throw new SandboxUnsupportedFeatureError(
      `boxd runs every command as the machine's user; runAs="${runAs.trim()}" was not run.`,
    );
  }
}

/** Relative paths resolve under the workspace and may not leave it. Absolute
 * paths address the machine directly: the agent already has a shell there,
 * and Opengeni stages private files under /tmp. */
export function boxdPath(path: string): string {
  const raw = path.trim();
  if (raw.includes("\0") || raw.includes("\\")) {
    throw new SandboxConfigurationError(`Invalid boxd path: ${path}`);
  }
  if (raw.startsWith("/")) return posix.normalize(raw);
  const absolute = posix.join(WORKSPACE_ROOT, raw);
  if (absolute !== WORKSPACE_ROOT && !absolute.startsWith(`${WORKSPACE_ROOT}/`)) {
    throw new SandboxConfigurationError(`boxd relative path leaves ${WORKSPACE_ROOT}: ${path}`);
  }
  return absolute;
}

function logicalWorkspacePath(path: string): string {
  const absolute = boxdPath(path);
  if (absolute === WORKSPACE_ROOT) return "";
  if (!absolute.startsWith(`${WORKSPACE_ROOT}/`)) {
    throw new SandboxConfigurationError(
      `boxd manifest path must stay in ${WORKSPACE_ROOT}: ${path}`,
    );
  }
  return absolute.slice(WORKSPACE_ROOT.length + 1);
}

function commandForArgs(args: ExecCommandArgs): string {
  const shell = args.shell?.trim() || "/bin/bash";
  const login = args.shell?.trim() ? args.login !== false : args.login === true;
  return `${shellQuote(shell)}${login ? " -l" : ""} -c ${shellQuote(args.cmd)}`;
}

function archiveLimitArg(value: number | null): string {
  return value === null ? "-1" : String(value);
}

function parseStateString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new SandboxConfigError("boxd", `persisted boxd ${field} is invalid`);
  }
  return value;
}

function assertStateBoundToProvider(state: BoxdSandboxSessionState, options: BoxdClientOptions) {
  if (state.providerBindingHash !== providerBindingHash(options.org)) {
    throw new SandboxConfigError(
      "boxd",
      "persisted boxd machine belongs to another configured organization",
    );
  }
}

export class BoxdSandboxSession {
  readonly backendId = "boxd" as const;
  readonly state: BoxdSandboxSessionState;
  private readonly options: BoxdClientOptions;
  private archiveLimits: SandboxArchiveLimits | null | undefined;
  private readyPromise: Promise<BoxdApi> | null = null;

  constructor(args: {
    state: BoxdSandboxSessionState;
    options: BoxdClientOptions;
    archiveLimits?: SandboxArchiveLimits | null;
  }) {
    this.state = args.state;
    this.options = args.options;
    this.setArchiveLimits(args.archiveLimits);
  }

  setArchiveLimits(limits?: SandboxArchiveLimits | null): void {
    validateSandboxArchiveLimits(limits);
    this.archiveLimits = limits;
  }

  private regionOption(): RegionOption {
    return this.state.region ? { region: this.state.region } : {};
  }

  /** Wait for the machine, bring it up when it is stopped or hibernated, and
   * make sure the workspace root exists. Runs once per session; a failure
   * clears it. */
  private async ensureReady(): Promise<BoxdApi> {
    if (!this.readyPromise) {
      this.readyPromise = (async () => {
        const api = await sharedBoxdApi(this.options);
        const id = this.state.machineId;
        let machine: { status: string };
        try {
          machine = await api.machines.get(id, this.regionOption());
        } catch (error) {
          throw this.providerError("get", error);
        }
        if (UNAVAILABLE_STATUSES.has(machine.status)) {
          throw new SandboxExactResumeInstanceUnavailableError("boxd", id);
        }
        await this.bringUp(api, machine.status);
        const root = await this.rawExec(api, {
          command: `sudo -n mkdir -p ${shellQuote(WORKSPACE_ROOT)} && sudo -n chown "$(id -u):$(id -g)" ${shellQuote(WORKSPACE_ROOT)}`,
          cwd: "/",
          timeoutMs: INTERNAL_COMMAND_TIMEOUT_MS,
        });
        if (root.exitCode !== 0) {
          throw new SandboxProviderError("boxd could not prepare the workspace root", {
            machineId: id,
            exitCode: root.exitCode,
            stderr: root.stderr.slice(-500),
          });
        }
        return api;
      })().catch((error) => {
        this.readyPromise = null;
        throw error;
      });
    }
    return await this.readyPromise;
  }

  /** Make a machine in `status` ready for exec. A running or standby machine
   * needs nothing (standby wakes on the next exec); a hibernated one is woken
   * and a stopped one started; every other state waits for the first exec to
   * succeed. All waits share the ready timeout. */
  private async bringUp(api: BoxdApi, status: string): Promise<void> {
    if (status === "running" || status === "suspended") return;
    const id = this.state.machineId;
    const region = this.regionOption();
    const timeoutMs = this.options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    if (status === "hibernated") await api.machines.wake(id, region);
    if (status === "stopped") {
      await api.machines.start(id, region);
      // `start` returns before the status moves on; waiting from "stopped"
      // would read it as final.
      while ((await api.machines.get(id, region)).status === "stopped") {
        if (Date.now() >= deadline) {
          throw new SandboxProviderError("boxd machine did not start in time", {
            machineId: id,
            timeoutMs,
          });
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    await api.machines.waitUntilReady(id, {
      ...region,
      timeout: Math.max(1_000, deadline - Date.now()),
    });
  }

  /** One exec on the machine, inside the keepalive wrapper. boxd refuses an
   * exec on a stopped or hibernated machine with a conflict; the adapter then
   * brings the machine up and runs the command once more. */
  private async rawExec(
    api: BoxdApi,
    params: { command: string; cwd: string; env?: Record<string, string>; timeoutMs?: number },
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const id = this.state.machineId;
    const marker = `<opengeni-boxd-keepalive:${randomUUID()}>`;
    const request = {
      ...this.regionOption(),
      command: boxdKeepaliveCommand(params.command, marker),
      cwd: params.cwd,
      ...(params.env && Object.keys(params.env).length > 0 ? { env: params.env } : {}),
      ...(params.timeoutMs !== undefined ? { timeout: params.timeoutMs } : {}),
    };
    let result: { stdout: string; stderr: string; exitCode: number };
    try {
      result = await api.machines.exec(id, request);
    } catch (error) {
      if (!isConflict(error)) throw this.providerError("exec", error);
      let machine: { status: string };
      try {
        machine = await api.machines.get(id, this.regionOption());
      } catch (lookup) {
        throw this.providerError("get", lookup);
      }
      if (machine.status !== "stopped" && machine.status !== "hibernated") {
        throw this.providerError("exec", error);
      }
      await this.bringUp(api, machine.status);
      result = await api.machines.exec(id, request);
    }
    if (!Number.isInteger(result.exitCode) || result.exitCode < 0) {
      // The stream ended without an exit status: the command's outcome is unknown.
      throw new SandboxProviderError("boxd exec ended without an exit status", {
        machineId: id,
      });
    }
    return { ...result, stderr: result.stderr.split(marker).join("") };
  }

  private providerError(operation: string, error: unknown): Error {
    if (isNotFound(error)) {
      return new SandboxExactResumeInstanceUnavailableError("boxd", this.state.machineId);
    }
    return error instanceof Error
      ? error
      : new SandboxProviderError(`boxd ${operation} failed`, { machineId: this.state.machineId });
  }

  private async ensureInitialManifestMaterialized(): Promise<BoxdApi> {
    const api = await this.ensureReady();
    if (this.state.workspaceReady) return api;
    for (const [path, entry] of Object.entries(this.state.manifest.entries)) {
      await this.materialize(path, entry);
    }
    this.state.workspaceReady = true;
    return api;
  }

  async start(): Promise<void> {
    await this.ensureInitialManifestMaterialized();
  }

  async running(): Promise<boolean> {
    try {
      const api = await sharedBoxdApi(this.options);
      const machine = await api.machines.get(this.state.machineId, this.regionOption());
      return this.state.workspaceReady && machine.status === "running";
    } catch (error) {
      if (isNotFound(error)) return false;
      throw error;
    }
  }

  async delete(): Promise<void> {
    const api = await sharedBoxdApi(this.options);
    try {
      await api.machines.delete(this.state.machineId, this.regionOption());
    } catch (error) {
      if (!isNotFound(error)) throw error;
    } finally {
      await this.close();
    }
  }

  async close(): Promise<void> {
    // The gRPC client is shared by every session of this credential.
    this.readyPromise = null;
  }

  supportsPty(): boolean {
    return false;
  }

  /** Commands run with plain pipes. `tty` is accepted and ignored: Opengeni's
   * shell tool asks for a PTY by default, and `supportsPty()` is false, so no
   * `write_stdin` session is ever offered for one. */
  async exec(args: ExecCommandArgs): Promise<SandboxExecResult> {
    assertRunAsUnsupported(args.runAs);
    const cwd = args.workdir ? boxdPath(args.workdir) : WORKSPACE_ROOT;
    const api = await this.ensureInitialManifestMaterialized();
    const startedAt = Date.now();
    const result = await this.rawExec(api, {
      command: commandForArgs(args),
      cwd,
      env: this.state.environment,
    });
    const joined = [result.stdout, result.stderr].filter((part) => part.length > 0).join("");
    const output = truncateOutput(joined, args.maxOutputTokens);
    return {
      output: output.text,
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
      wallTimeSeconds: elapsedSeconds(startedAt),
      ...(output.originalTokenCount !== undefined
        ? { originalTokenCount: output.originalTokenCount }
        : {}),
    };
  }

  async execCommand(args: ExecCommandArgs): Promise<string> {
    const result = await this.exec(args);
    return formatExecResponse({
      output: result.output,
      wallTimeSeconds: result.wallTimeSeconds,
      exitCode: result.exitCode ?? null,
      ...(result.originalTokenCount !== undefined
        ? { originalTokenCount: result.originalTokenCount }
        : {}),
    });
  }

  /** Run an internal command to completion and fail on a nonzero exit. Short
   * commands are bounded; clones and archives are not. */
  private async run(command: string, action: string, bounded = true): Promise<string> {
    const api = await this.ensureReady();
    const result = await this.rawExec(api, {
      command,
      cwd: "/",
      ...(bounded ? { timeoutMs: INTERNAL_COMMAND_TIMEOUT_MS } : {}),
    });
    if (result.exitCode !== 0) {
      throw new SandboxProviderError(`boxd failed to ${action}`, {
        machineId: this.state.machineId,
        exitCode: result.exitCode,
        stderr: result.stderr.slice(-1_000),
      });
    }
    return result.stdout;
  }

  async readFile(args: { path: string; runAs?: string; maxBytes?: number }): Promise<Uint8Array> {
    assertRunAsUnsupported(args.runAs);
    const target = boxdPath(args.path);
    const api = await this.ensureInitialManifestMaterialized();
    let bytes: Uint8Array;
    try {
      bytes =
        typeof args.maxBytes === "number"
          ? await this.readPrefix(api, target, args.maxBytes)
          : await api.machines.files.download(this.state.machineId, target, this.regionOption());
    } catch (error) {
      return await this.rethrowFilesystemReadError(api, error, target);
    }
    return typeof args.maxBytes === "number" && bytes.byteLength > args.maxBytes
      ? bytes.subarray(0, args.maxBytes)
      : bytes;
  }

  /** The first `maxBytes` of a file, without downloading the rest. */
  private async readPrefix(api: BoxdApi, path: string, maxBytes: number): Promise<Uint8Array> {
    try {
      return await api.machines.fs.read(this.state.machineId, path, {
        ...this.regionOption(),
        offset: 0,
        length: maxBytes,
      });
    } catch (error) {
      // A machine restored from an older snapshot may lack ranged reads.
      if (!isBoxdError(error, "AgentOutdatedError")) throw error;
      return await api.machines.files.download(this.state.machineId, path, this.regionOption());
    }
  }

  /** A missing file and a missing machine both answer "not found": only the
   * file's absence while the exact machine still exists is a read miss. */
  private async rethrowFilesystemReadError(
    api: BoxdApi,
    error: unknown,
    path: string,
  ): Promise<never> {
    if (isPathNotFound(error)) {
      try {
        await api.machines.get(this.state.machineId, this.regionOption());
      } catch (lookup) {
        if (isNotFound(lookup)) {
          throw new SandboxExactResumeInstanceUnavailableError("boxd", this.state.machineId);
        }
        throw lookup;
      }
      throw new SandboxWorkspaceReadNotFoundError("boxd path not found", { path });
    }
    throw error;
  }

  async writeFile(args: {
    path: string;
    content: string | Uint8Array;
    createParents?: boolean;
    append?: boolean;
    runAs?: string;
  }): Promise<number> {
    assertRunAsUnsupported(args.runAs);
    if (args.append) {
      throw new SandboxUnsupportedFeatureError(
        "boxd raw file writes do not support append; use a shell command for append semantics.",
      );
    }
    const target = boxdPath(args.path);
    const api = await this.ensureReady();
    if (args.createParents === false) {
      await this.run(
        `test -d ${shellQuote(posix.dirname(target))}`,
        `find ${posix.dirname(target)}`,
      );
    }
    // Uploads create missing parent folders and replace the file atomically.
    await api.machines.files.upload(
      this.state.machineId,
      target,
      args.content,
      this.regionOption(),
    );
    return typeof args.content === "string"
      ? new TextEncoder().encode(args.content).byteLength
      : args.content.byteLength;
  }

  async pathExists(path: string, runAs?: string): Promise<boolean> {
    assertRunAsUnsupported(runAs);
    const target = boxdPath(path);
    const api = await this.ensureReady();
    const result = await this.rawExec(api, {
      command: `test -e ${shellQuote(target)} || test -L ${shellQuote(target)}`,
      cwd: "/",
      timeoutMs: INTERNAL_COMMAND_TIMEOUT_MS,
    });
    return result.exitCode === 0;
  }

  async listDir(args: { path: string; runAs?: string }): Promise<SandboxDirectoryEntry[]> {
    assertRunAsUnsupported(args.runAs);
    const target = boxdPath(args.path);
    const absoluteOutput = args.path.trim().startsWith("/");
    const api = await this.ensureInitialManifestMaterialized();
    let listing: Awaited<ReturnType<BoxdApi["machines"]["files"]["listDir"]>>;
    try {
      listing = await api.machines.files.listDir(this.state.machineId, target, this.regionOption());
    } catch (error) {
      return await this.rethrowFilesystemReadError(api, error, target);
    }
    // A listing the API cut short is never the whole folder: list it with
    // `find` instead.
    const entries = listing.truncated
      ? await this.listDirWithFind(api, target)
      : listing.entries.map((entry) => ({
          name: entry.name,
          type:
            entry.isDir === true
              ? ("dir" as const)
              : typeof entry.permissions === "string" && entry.permissions.startsWith("l")
                ? ("other" as const)
                : ("file" as const),
        }));
    return entries.map((entry) => {
      const entryPath = posix.join(target, entry.name);
      const relative =
        entryPath === WORKSPACE_ROOT
          ? ""
          : entryPath.startsWith(`${WORKSPACE_ROOT}/`)
            ? entryPath.slice(WORKSPACE_ROOT.length + 1)
            : entryPath;
      return { name: entry.name, path: absoluteOutput ? entryPath : relative, type: entry.type };
    });
  }

  private async listDirWithFind(
    api: BoxdApi,
    target: string,
  ): Promise<Array<{ name: string; type: SandboxDirectoryEntry["type"] }>> {
    const result = await this.rawExec(api, {
      command: `find ${shellQuote(target)} -mindepth 1 -maxdepth 1 -printf '%y\\t%f\\0'`,
      cwd: "/",
      timeoutMs: INTERNAL_COMMAND_TIMEOUT_MS,
    });
    if (result.exitCode !== 0) {
      throw new SandboxProviderError(`boxd failed to list ${target}`, {
        machineId: this.state.machineId,
        exitCode: result.exitCode,
        stderr: result.stderr.slice(-500),
      });
    }
    return result.stdout
      .split("\0")
      .filter((record) => record.length > 0)
      .map((record) => {
        const tab = record.indexOf("\t");
        const kind = record.slice(0, tab);
        return {
          name: record.slice(tab + 1),
          type: kind === "d" ? "dir" : kind === "f" ? "file" : "other",
        };
      });
  }

  /** Write a private file outside the workspace (Opengeni's secret files):
   * mode 0600 in a 0700 folder, sent over the file API, never in a command. */
  async writePlacementPrivate(args: {
    path: string;
    content: string | Uint8Array;
    createParents?: boolean;
    runAs?: string;
  }): Promise<number> {
    assertRunAsUnsupported(args.runAs);
    const target = boxdPath(args.path);
    const api = await this.ensureReady();
    if (args.createParents !== false) {
      const parent = posix.dirname(target);
      await this.run(
        `mkdir -p -- ${shellQuote(parent)} && chmod 700 -- ${shellQuote(parent)}`,
        `create ${parent}`,
      );
    }
    await api.machines.fs.write(this.state.machineId, target, args.content, {
      ...this.regionOption(),
      mode: 0o600,
    });
    return typeof args.content === "string"
      ? new TextEncoder().encode(args.content).byteLength
      : args.content.byteLength;
  }

  async deletePlacementPrivate(path: string, runAs?: string): Promise<void> {
    assertRunAsUnsupported(runAs);
    const target = boxdPath(path);
    await this.run(`rm -f -- ${shellQuote(target)}`, `delete ${target}`);
  }

  async viewImage(args: ViewImageArgs) {
    assertRunAsUnsupported(args.runAs);
    return imageOutputFromBytes(args.path, await this.readFile({ path: args.path }));
  }

  private async deletePath(path: string): Promise<void> {
    const target = boxdPath(path);
    await this.run(`rm -rf -- ${shellQuote(target)}`, `delete ${target}`);
  }

  createEditor(runAs?: string): BoxdEditor {
    assertRunAsUnsupported(runAs);
    const applyDiff = injectedApplyDiff;
    if (!applyDiff) {
      throw new Error(
        "boxd createEditor: applyDiff not injected (the runtime barrel must call setBoxdApplyDiff before an agent turn binds the filesystem capability)",
      );
    }
    const readText = async (path: string): Promise<string> =>
      new TextDecoder().decode(await this.readFile({ path }));
    return {
      createFile: async (operation) => {
        if (await this.pathExists(operation.path)) {
          throw new Error(`boxd createFile: file already exists: ${operation.path}`);
        }
        await this.writeFile({
          path: operation.path,
          content: applyDiff("", operation.diff, "create"),
        });
        return {};
      },
      updateFile: async (operation) => {
        const next = applyDiff(await readText(operation.path), operation.diff);
        const destination = operation.moveTo ?? operation.path;
        await this.writeFile({ path: destination, content: next });
        if (operation.moveTo && boxdPath(operation.moveTo) !== boxdPath(operation.path)) {
          await this.deletePath(operation.path);
        }
        return {};
      },
      deleteFile: async (operation) => {
        await this.deletePath(operation.path);
        return {};
      },
    };
  }

  private async applyPermissions(path: string, entry: Entry): Promise<void> {
    if (entry.group !== undefined) {
      throw new SandboxUnsupportedFeatureError("boxd does not materialize named manifest groups.");
    }
    if (entry.permissions === undefined) return;
    const mode = (new Permissions(entry.permissions).toMode() & 0o777).toString(8);
    await this.run(`chmod ${mode} -- ${shellQuote(path)}`, `set permissions on ${path}`);
  }

  private async copyLocalDirectory(source: string, destination: string): Promise<void> {
    const stats = await lstat(source);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new SandboxUnsupportedFeatureError(
        `boxd local_dir source must be a directory, not a symbolic link: ${source}`,
      );
    }
    await this.run(`mkdir -p -- ${shellQuote(destination)}`, `create ${destination}`);
    for (const entry of await readdir(source, { withFileTypes: true })) {
      const sourcePath = `${source.replace(/\/$/u, "")}/${entry.name}`;
      const destinationPath = posix.join(destination, entry.name);
      if (entry.isSymbolicLink()) {
        throw new SandboxUnsupportedFeatureError(
          `boxd local_dir source contains a symbolic link: ${sourcePath}`,
        );
      }
      if (entry.isDirectory()) {
        await this.copyLocalDirectory(sourcePath, destinationPath);
      } else if (entry.isFile()) {
        await this.writeFile({
          path: destinationPath,
          content: new Uint8Array(await readLocalFile(sourcePath)),
        });
      } else {
        throw new SandboxUnsupportedFeatureError(
          `boxd local_dir source contains an unsupported file type: ${sourcePath}`,
        );
      }
    }
  }

  private async materialize(path: string, entry: Entry): Promise<void> {
    const target = boxdPath(posix.join(WORKSPACE_ROOT, path));
    if (entry.type === "dir") {
      await this.run(`mkdir -p -- ${shellQuote(target)}`, `create ${target}`);
      for (const [childPath, child] of Object.entries(entry.children ?? {})) {
        await this.materialize(posix.join(path, childPath), child);
      }
      await this.applyPermissions(target, entry);
      return;
    }
    if (entry.type === "file") {
      await this.writeFile({ path: target, content: entry.content });
      await this.applyPermissions(target, entry);
      return;
    }
    if (entry.type === "local_file") {
      const stats = await lstat(entry.src);
      if (!stats.isFile() || stats.isSymbolicLink()) {
        throw new SandboxUnsupportedFeatureError(
          `boxd local_file source must be a regular non-symlink file: ${entry.src}`,
        );
      }
      await this.writeFile({
        path: target,
        content: new Uint8Array(await readLocalFile(entry.src)),
      });
      await this.applyPermissions(target, entry);
      return;
    }
    if (entry.type === "local_dir") {
      await this.copyLocalDirectory(entry.src, target);
      await this.applyPermissions(target, entry);
      return;
    }
    if (entry.type === "git_repo") {
      const temp = `/tmp/opengeni-git-${randomUUID()}`;
      const subpath = entry.subpath ? normalizeRelativePath(entry.subpath) : null;
      const script = [
        "set -eu",
        `rm -rf -- ${shellQuote(temp)} ${shellQuote(target)}`,
        `git clone --no-checkout --depth=1 ${shellQuote(entry.repo)} ${shellQuote(temp)}`,
        ...(entry.ref
          ? [
              `git -C ${shellQuote(temp)} fetch --depth=1 origin ${shellQuote(entry.ref)}`,
              `git -C ${shellQuote(temp)} checkout --detach FETCH_HEAD`,
            ]
          : [`git -C ${shellQuote(temp)} checkout --detach HEAD`]),
        subpath
          ? `mkdir -p -- ${shellQuote(target)} && cp -a -- ${shellQuote(`${temp}/${subpath}/.`)} ${shellQuote(target)}`
          : `mkdir -p -- ${shellQuote(posix.dirname(target))} && mv -- ${shellQuote(temp)} ${shellQuote(target)}`,
        subpath ? `rm -rf -- ${shellQuote(temp)}` : ":",
      ].join("\n");
      await this.run(`/bin/bash -c ${shellQuote(script)}`, `clone ${entry.repo}`, false);
      await this.applyPermissions(target, entry);
      return;
    }
    throw new SandboxUnsupportedFeatureError(
      `boxd does not support manifest mount entry type "${entry.type}".`,
    );
  }

  async materializeEntry(args: MaterializeEntryArgs): Promise<void> {
    assertRunAsUnsupported(args.runAs);
    await this.ensureReady();
    const logicalPath = logicalWorkspacePath(args.path);
    await this.materialize(logicalPath, args.entry);
    this.state.manifest = mergeManifestEntryDelta(this.state.manifest, logicalPath, args.entry);
  }

  async applyManifest(manifest: Manifest, runAs?: string): Promise<void> {
    assertRunAsUnsupported(runAs);
    await this.ensureInitialManifestMaterialized();
    if (manifest.root !== this.state.manifest.root) {
      throw new SandboxConfigurationError(
        `boxd manifest root must remain ${this.state.manifest.root}.`,
      );
    }
    assertSupportedManifest(manifest);
    for (const [path, entry] of Object.entries(manifest.entries)) {
      await this.materialize(path, entry);
    }
    const nextManifest = mergeManifestDelta(this.state.manifest, manifest);
    this.state.environment = await mergeMaterializedEnvironment(
      this.state.manifest,
      nextManifest,
      this.state.environment,
    );
    this.state.manifest = nextManifest;
  }

  private resolvedArchiveLimits(options?: WorkspaceArchiveOptions) {
    return resolveSandboxArchiveLimits(
      options?.archiveLimits === undefined ? this.archiveLimits : options.archiveLimits,
    );
  }

  /** Top-level globs the archive leaves out beyond the manifest's ephemeral
   * paths; the workspace fingerprint reads the same list. */
  workspaceArchiveExcludedGlobs(): readonly string[] {
    return WORKSPACE_RESTORE_SCRATCH_GLOBS;
  }

  async persistWorkspaceTar(): Promise<Uint8Array> {
    await this.ensureInitialManifestMaterialized();
    const archivePath = `${PRIVATE_ROOT}/capture-${randomUUID()}.tar`;
    const excludeArgs = workspaceTarExcludeArgs(
      [...this.state.manifest.ephemeralPersistencePaths()],
      this.workspaceArchiveExcludedGlobs(),
    );
    const script = String.raw`set -eu
mkdir -p ${shellQuote(PRIVATE_ROOT)}
cd ${shellQuote(WORKSPACE_ROOT)}
if find . -xdev -mindepth 1 \( -type p -o -type b -o -type c \) -print -quit | grep -q .; then
  printf 'workspace contains a non-portable fifo or device\n' >&2
  exit 65
fi
tar ${excludeArgs.join(" ")} --sort=name --mtime='@0' --owner=0 --group=0 --numeric-owner --hard-dereference --format=gnu -cf ${shellQuote(archivePath)} .`;
    try {
      const api = await this.ensureReady();
      const result = await this.rawExec(api, {
        command: `/bin/bash -c ${shellQuote(script)}`,
        cwd: "/",
      });
      if (result.exitCode !== 0) {
        throw new SandboxArchiveError("boxd workspace archive capture failed", {
          machineId: this.state.machineId,
          exitCode: result.exitCode,
          stderr: result.stderr.slice(-1_000),
        });
      }
      const bytes = await api.machines.files.download(
        this.state.machineId,
        archivePath,
        this.regionOption(),
      );
      const limits = this.resolvedArchiveLimits();
      if (limits && limits.maxInputBytes !== null && bytes.byteLength > limits.maxInputBytes) {
        throw new SandboxArchiveError("boxd workspace archive exceeds maxInputBytes", {
          archiveBytes: bytes.byteLength,
          maxInputBytes: limits.maxInputBytes,
        });
      }
      return bytes;
    } finally {
      await this.deletePath(archivePath).catch(() => undefined);
    }
  }

  async persistWorkspace(): Promise<Uint8Array> {
    return await this.persistWorkspaceTar();
  }

  async hydrateWorkspace(
    data: WorkspaceArchiveData,
    options: WorkspaceArchiveOptions = {},
  ): Promise<void> {
    const bytes = await toUint8Array(data);
    const limits = this.resolvedArchiveLimits(options);
    if (limits && limits.maxInputBytes !== null && bytes.byteLength > limits.maxInputBytes) {
      throw new SandboxArchiveError("boxd workspace archive exceeds maxInputBytes", {
        archiveBytes: bytes.byteLength,
        maxInputBytes: limits.maxInputBytes,
      });
    }
    const api = await this.ensureReady();
    const archivePath = `${PRIVATE_ROOT}/restore-${randomUUID()}.tar`;
    const stagingPath = `${WORKSPACE_ROOT}/${WORKSPACE_RESTORE_STAGING_PREFIX}${randomUUID()}`;
    const backupPath = `${WORKSPACE_ROOT}/${WORKSPACE_RESTORE_BACKUP_PREFIX}${randomUUID()}`;
    await api.machines.files.upload(this.state.machineId, archivePath, bytes, this.regionOption());
    const excluded = [...this.state.manifest.ephemeralPersistencePaths()].sort().join("\n");
    const command = [
      "python3",
      "-c",
      shellQuote(archiveRestoreScript()),
      shellQuote(archivePath),
      shellQuote(WORKSPACE_ROOT),
      shellQuote(stagingPath),
      shellQuote(backupPath),
      shellQuote(archiveLimitArg(limits?.maxMembers ?? null)),
      shellQuote(archiveLimitArg(limits?.maxExtractedBytes ?? null)),
      shellQuote(excluded),
    ].join(" ");
    try {
      const result = await this.rawExec(api, { command, cwd: "/" });
      if (result.exitCode !== 0) {
        throw new SandboxArchiveError("boxd workspace archive restore failed", {
          machineId: this.state.machineId,
          exitCode: result.exitCode,
          stderr: result.stderr.slice(-1_000),
        });
      }
      this.state.workspaceReady = true;
    } finally {
      await this.run(
        `rm -rf -- ${shellQuote(archivePath)} ${shellQuote(stagingPath)} ${shellQuote(backupPath)}`,
        "remove restore scratch",
      ).catch(() => undefined);
    }
  }

  /** A port is published through a named boxd proxy, `p<port>`, which serves
   * it over HTTPS on its own subdomain of the machine. */
  async resolveExposedPort(port: number): Promise<ExposedPortEndpoint> {
    if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
      throw new SandboxExposedPortUnavailableError(`Invalid boxd port: ${port}`);
    }
    const api = await this.ensureReady();
    const name = `p${port}`;
    const find = async () =>
      (await api.machines.proxies.list(this.state.machineId, this.regionOption())).find(
        (proxy) => proxy.name === name && proxy.port === port,
      );
    let proxy = await find();
    if (!proxy) {
      try {
        await api.machines.proxies.create(this.state.machineId, name, port, this.regionOption());
      } catch (error) {
        if (!isConflict(error) && !isBoxdError(error, "AlreadyExistsError")) throw error;
      }
      proxy = await find();
    }
    if (!proxy) {
      throw new SandboxExposedPortUnavailableError(`boxd could not publish port ${port}`);
    }
    const url = `https://${proxy.domain}/`;
    return recordExposedPortEndpoint(
      this.state,
      { host: proxy.domain, port: 443, tls: true, protocol: "https", url },
      port,
    );
  }
}

export class BoxdSandboxClient {
  readonly backendId = "boxd" as const;
  readonly supportsDefaultOptions = false;
  private readonly options: BoxdClientOptions;

  constructor(options: BoxdClientOptions) {
    const namePrefix = options.namePrefix ?? DEFAULT_NAME_PREFIX;
    if (!MACHINE_NAME_PREFIX.test(namePrefix)) {
      throw new SandboxConfigError(
        "boxd",
        "OPENGENI_BOXD_NAME_PREFIX must start with a lowercase letter and use only a-z, 0-9 and '-' (at most 40 characters)",
      );
    }
    if (options.vcpu !== undefined && BOXD_MACHINE_SIZES[options.vcpu] === undefined) {
      throw new SandboxConfigError("boxd", "OPENGENI_BOXD_VCPU must be 1, 2, 4 or 8");
    }
    if (options.vcpu !== undefined && options.fromSnapshot) {
      throw new SandboxConfigError(
        "boxd",
        "OPENGENI_BOXD_VCPU cannot be combined with OPENGENI_BOXD_SNAPSHOT: a machine made from a snapshot keeps the snapshot's size",
      );
    }
    this.options = {
      ...options,
      namePrefix,
      environment: { ...(options.environment ?? {}) },
      exposedPorts: normalizeConfiguredPorts(options.exposedPorts),
    };
  }

  /** Returns as soon as boxd accepted the machine, so the caller can record
   * its id before readiness and workspace setup run on first use. */
  async create(
    args?: SandboxClientCreateArgs,
    manifestOptions?: Record<string, unknown>,
  ): Promise<BoxdSandboxSession> {
    const normalized = normalizeSandboxClientCreateArgs(args as never, manifestOptions);
    assertNoSnapshot(normalized);
    const manifest = normalized.manifest;
    if (manifest.root !== WORKSPACE_ROOT) {
      throw new SandboxConfigurationError(`boxd manifest root must be ${WORKSPACE_ROOT}.`);
    }
    assertSupportedManifest(manifest);
    const environment = {
      ...(this.options.environment ?? {}),
      ...(await manifest.resolveEnvironment()),
    };
    const api = await sharedBoxdApi(this.options);
    const name = `${this.options.namePrefix}${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const created = await this.createMachine(api, name);
    const state: BoxdSandboxSessionState = {
      stateVersion: BOXD_STATE_VERSION,
      machineId: created.id,
      machineName: created.name,
      region: created.region ?? this.options.region ?? null,
      manifest,
      environment,
      providerBindingHash: providerBindingHash(this.options.org),
      workspacePersistence: "tar",
      configuredExposedPorts: normalizeConfiguredPorts(this.options.exposedPorts),
      workspaceReady: false,
    };
    return new BoxdSandboxSession({
      state,
      options: this.options,
      ...(normalized.archiveLimits !== undefined
        ? { archiveLimits: normalized.archiveLimits }
        : {}),
    });
  }

  /** Create the machine under its new unique name. If the request reached
   * boxd but its answer did not, a repeated request finds the name taken:
   * the machine with that exact name and label is then this request's own. */
  private async createMachine(
    api: BoxdApi,
    name: string,
  ): Promise<{ id: string; name: string; region?: string | null }> {
    const labels = { "managed-by": "opengeni" };
    try {
      return await this.createRequest(api, name, labels);
    } catch (error) {
      if (!isConflict(error)) throw error;
      const existing = (
        await api.machines.list({
          ...(this.options.org ? { org: this.options.org } : {}),
          ...(this.options.region ? { region: this.options.region } : {}),
          labels,
        })
      ).find((machine) => machine.name === name);
      if (!existing) throw error;
      return existing;
    }
  }

  private async createRequest(
    api: BoxdApi,
    name: string,
    labels: Record<string, string>,
  ): Promise<{ id: string; name: string; region?: string | null }> {
    return await api.machines.create({
      name,
      ...(this.options.org ? { org: this.options.org } : {}),
      ...(this.options.region ? { region: this.options.region } : {}),
      ...(this.options.fromSnapshot ? { fromSnapshot: this.options.fromSnapshot } : {}),
      // Agents run untrusted code: an isolated machine joins no private
      // network and holds no credentials of its own.
      isolated: true,
      labels,
      config: {
        ...(this.options.vcpu !== undefined
          ? { vcpu: this.options.vcpu, memory: BOXD_MACHINE_SIZES[this.options.vcpu] }
          : {}),
        // Opengeni decides when a sandbox is idle and drains it itself.
        autoSuspendTimeout: 0,
      },
    });
  }

  async resume(
    state: BoxdSandboxSessionState,
    options: SandboxClientResumeOptions = {},
  ): Promise<BoxdSandboxSession> {
    return await this.resumeExact(state, options);
  }

  /** Attach to the exact persisted machine. A missing or failed machine is
   * reported, never replaced. */
  async resumeExact(
    state: BoxdSandboxSessionState,
    options: SandboxClientResumeOptions = {},
  ): Promise<BoxdSandboxSession> {
    assertStateBoundToProvider(state, this.options);
    const api = await sharedBoxdApi(this.options);
    try {
      const machine = await api.machines.get(
        state.machineId,
        state.region ? { region: state.region } : {},
      );
      if (UNAVAILABLE_STATUSES.has(machine.status)) {
        throw new SandboxExactResumeInstanceUnavailableError("boxd", state.machineId);
      }
    } catch (error) {
      if (isNotFound(error)) {
        throw new SandboxExactResumeInstanceUnavailableError("boxd", state.machineId);
      }
      throw error;
    }
    return new BoxdSandboxSession({
      state,
      options: this.options,
      ...(options.archiveLimits !== undefined ? { archiveLimits: options.archiveLimits } : {}),
    });
  }

  async delete(state: BoxdSandboxSessionState): Promise<void> {
    assertStateBoundToProvider(state, this.options);
    const api = await sharedBoxdApi(this.options);
    try {
      await api.machines.delete(state.machineId, state.region ? { region: state.region } : {});
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }

  async canPersistOwnedSessionState(): Promise<boolean> {
    return true;
  }

  async canReusePreservedOwnedSession(): Promise<boolean> {
    return false;
  }

  async serializeSessionState(state: BoxdSandboxSessionState): Promise<Record<string, unknown>> {
    assertStateBoundToProvider(state, this.options);
    return {
      stateVersion: BOXD_STATE_VERSION,
      machineId: state.machineId,
      machineName: state.machineName,
      region: state.region,
      manifest: serializeManifestRecord(state.manifest),
      environment: serializeRuntimeEnvironmentForPersistence(state.manifest, state.environment),
      providerBindingHash: state.providerBindingHash,
      workspacePersistence: "tar",
      configuredExposedPorts: [...state.configuredExposedPorts],
      workspaceReady: state.workspaceReady,
      ...(state.exposedPorts ? { exposedPorts: structuredClone(state.exposedPorts) } : {}),
    };
  }

  async deserializeSessionState(value: Record<string, unknown>): Promise<BoxdSandboxSessionState> {
    if (value.stateVersion !== BOXD_STATE_VERSION) {
      throw new SandboxConfigError(
        "boxd",
        `unsupported persisted boxd state version: ${String(value.stateVersion)}`,
      );
    }
    const manifest = deserializeManifest(
      value.manifest && typeof value.manifest === "object" && !Array.isArray(value.manifest)
        ? (value.manifest as Record<string, unknown>)
        : undefined,
    );
    if (manifest.root !== WORKSPACE_ROOT) {
      throw new SandboxConfigError("boxd", `persisted manifest root must be ${WORKSPACE_ROOT}`);
    }
    const state: BoxdSandboxSessionState = {
      stateVersion: BOXD_STATE_VERSION,
      machineId: parseStateString(value.machineId, "machineId"),
      machineName: parseStateString(value.machineName, "machineName"),
      region: value.region === null ? null : parseStateString(value.region, "region"),
      manifest,
      environment: await rehydratePersistedEnvironmentForRuntime(
        manifest,
        value.environment &&
          typeof value.environment === "object" &&
          !Array.isArray(value.environment)
          ? (value.environment as Record<string, string>)
          : undefined,
        this.options.environment,
      ),
      providerBindingHash: parseStateString(value.providerBindingHash, "providerBindingHash"),
      workspacePersistence: "tar",
      configuredExposedPorts: Array.isArray(value.configuredExposedPorts)
        ? normalizeConfiguredPorts(
            value.configuredExposedPorts.filter(
              (entry): entry is number => typeof entry === "number",
            ),
          )
        : [],
      workspaceReady: value.workspaceReady === true,
      ...(value.exposedPorts &&
      typeof value.exposedPorts === "object" &&
      !Array.isArray(value.exposedPorts)
        ? {
            exposedPorts: structuredClone(
              value.exposedPorts as Record<string, ExposedPortEndpoint>,
            ),
          }
        : {}),
    };
    assertStateBoundToProvider(state, this.options);
    return state;
  }
}
