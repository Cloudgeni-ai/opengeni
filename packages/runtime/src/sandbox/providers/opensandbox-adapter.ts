import {
  ConnectionConfig,
  Sandbox as ProviderSandbox,
  SandboxApiException,
  createDefaultAdapterFactory,
  type AdapterFactory,
  type ConnectionConfigOptions,
  type CreateSandboxRequest,
  type Endpoint,
  type Sandboxes,
} from "@alibaba-group/opensandbox";
import { confinedFileReadCommand, parseConfinedFileRead } from "../confined-file-read";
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
  type WriteStdinArgs,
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
import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile as readLocalFile, readdir } from "node:fs/promises";
import { posix } from "node:path";
import { SandboxConfigError, SandboxExactResumeInstanceUnavailableError } from "../errors";
import {
  WORKSPACE_RESTORE_BACKUP_PREFIX,
  WORKSPACE_RESTORE_SCRATCH_GLOBS,
  WORKSPACE_RESTORE_STAGING_PREFIX,
  workspaceTarExcludeArgs,
} from "../workspace-tar-excludes";
import {
  nextDurableOpId,
  notifyRemoteOperationNotDispatched,
  notifyRemoteOperationTransportSelected,
  type RemoteOperationObservation,
} from "../op-correlation";
import { isSecretEnvFilePath } from "../secret-delivery";
import { parseOpenSandboxSignedUriPath, redactOpenSandboxSignedUriPath } from "../stream-port";
import type { RuntimeMetricsHooks } from "../../metrics";
import {
  SynchronousCommandOutcomeUnknownError,
  type SynchronousCommandPage,
} from "../synchronous-command";
import {
  OpenSandboxCommandStreamError,
  OpenSandboxCommandDispatchError,
  withOpenSandboxCommandDispatchProof,
  withOpenSandboxCommandStreamProof,
} from "./opensandbox-command-stream";
import { errorMessage } from "@opengeni/contracts/values";

const WORKSPACE_ROOT = "/workspace";
const PRIVATE_ROOT = "/tmp/opengeni-private";
const BROWSERD_ROOT = "/tmp/opengeni-browserd";
const ALLOWED_PRIVATE_ROOTS = [PRIVATE_ROOT, BROWSERD_ROOT] as const;
/** execd reads the decimal digits of a permission mode as octal: 700 is
 * `rwx------`. These are never JavaScript octal literals. */
const EXECD_PRIVATE_DIRECTORY_MODE = 700;
const EXECD_PRIVATE_FILE_MODE = 600;
/** execd keeps an upload in memory up to 32 MiB and spools anything larger to
 * its temporary directory. A secret file stays well below that. */
const SECRET_FILE_MAX_BYTES = 16 * 1024 * 1024;
const DELIVERED_SECRET_FILES_MAX = 1_024;
const DEFAULT_EXEC_YIELD_TIME_MS = 10_000;
/** Lifecycle `commands.run` often spends ~10s on the control plane even for
 * `echo`. Channel-A file/git reads use a 10–20s yield and must not be
 * classified as retained processes just because that round-trip is slow. */
const COMMAND_API_SETTLE_GRACE_MS = 30_000;
const DEFAULT_WRITE_STDIN_YIELD_TIME_MS = 250;
const OPENSANDBOX_STATE_VERSION = 1;

export type OpenSandboxApplyDiff = (
  input: string,
  diff: string,
  mode?: "default" | "create",
) => string;
let injectedApplyDiff: OpenSandboxApplyDiff | undefined;

export function setOpenSandboxApplyDiff(fn: OpenSandboxApplyDiff): void {
  injectedApplyDiff = fn;
}

export interface OpenSandboxEditor {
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

export type OpenSandboxClientOptions = {
  baseUrl: string;
  apiKey: string;
  image: string;
  ttlSeconds: number;
  useServerProxy: boolean;
  /** OSEP-0011 signed URI-mode Channel B. Independent of `useServerProxy`. */
  signedEndpoints?: boolean;
  signedEndpointTtlSeconds?: number;
  /** Laptop/port-forward rewrite for Channel B only. Preserves the signed path. */
  channelBPublicBaseUrl?: string;
  poolRef?: string;
  readyTimeoutSeconds: number;
  resourceLimits: Record<string, string>;
  resourceRequests: Record<string, string>;
  environment?: Record<string, string>;
  exposedPorts?: number[];
  adapterFactory?: AdapterFactory;
  metrics?: RuntimeMetricsHooks;
};

export interface OpenSandboxSessionState extends SandboxSessionState {
  stateVersion: typeof OPENSANDBOX_STATE_VERSION;
  sandboxId: string;
  manifest: Manifest;
  environment: Record<string, string>;
  image: string;
  poolRef: string | null;
  providerBindingHash: string;
  workspacePersistence: "tar";
  configuredExposedPorts: number[];
  workspaceReady: boolean;
  expiresAt: string | null;
}

type ProcessEvent = { stream: "stdout" | "stderr"; text: string; commandOutput?: false };
type ProcessOutcome = {
  exitCode: number | null;
  error?: unknown;
  uncertain?: boolean;
};
type RetainedProcess = {
  opId: string;
  sessionId: number | null;
  /** The launch client, never a later reconnect or active route. */
  provider: ProviderSandbox | null;
  /** Physical terminal proof survives native alias retirement. It neither
   * consumes output nor proves that the event stream was complete. */
  physicalOutcome: { exitCode: number; error?: unknown } | null;
  failureCause?: unknown;
  startedAt: number;
  events: ProcessEvent[];
  cursor: number;
  executionId: string | null;
  executionIdReady: Promise<string | null>;
  resolveExecutionId: (value: string | null) => void;
  completed: Promise<ProcessOutcome>;
  settled: boolean;
  transportUncertain: boolean;
  /** Status can prove physical exit, never reconstruct a lost event stream. */
  outputUnavailable: boolean;
  outputCursor: { stdout: number; stderr: number };
};

function canonicalBaseUrl(value: string): string {
  const url = new URL(value);
  url.hash = "";
  url.search = "";
  url.pathname = url.pathname.replace(/\/+$/u, "");
  return url.toString().replace(/\/$/u, "");
}

function providerBindingHash(baseUrl: string): string {
  return createHash("sha256").update(canonicalBaseUrl(baseUrl)).digest("hex");
}

function connectionOptions(input: OpenSandboxClientOptions): ConnectionConfigOptions {
  return {
    domain: canonicalBaseUrl(input.baseUrl),
    apiKey: input.apiKey,
    requestTimeoutSeconds: input.readyTimeoutSeconds,
    useServerProxy: input.useServerProxy,
    disableMetrics: true,
  };
}

async function withLifecycle<T>(
  options: OpenSandboxClientOptions,
  fn: (sandboxes: Sandboxes) => Promise<T>,
): Promise<T> {
  const connection = new ConnectionConfig(connectionOptions(options)).withTransportIfMissing();
  try {
    const factory = options.adapterFactory ?? createDefaultAdapterFactory();
    const stack = factory.createLifecycleStack({
      connectionConfig: connection,
      lifecycleBaseUrl: connection.getBaseUrl(),
    });
    return await fn(stack.sandboxes);
  } finally {
    await connection.closeTransport();
  }
}

function isNotFound(error: unknown): boolean {
  return error instanceof SandboxApiException && error.statusCode === 404;
}

/** One path's file info, or null when execd reports it missing. Any other
 * failure throws: it says nothing about whether the path exists. */
async function fileInfoOrNull(
  provider: ProviderSandbox,
  path: string,
): Promise<{ type?: string; size?: number } | null> {
  try {
    return (await provider.files.getFileInfo([path]))[path] ?? null;
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

function assertSupportedProviderState(
  info: { status?: { state?: unknown } },
  sandboxId: string,
): void {
  const state = info.status?.state;
  if (state !== "Running" && state !== "Creating") {
    throw new SandboxExactResumeInstanceUnavailableError("opensandbox", sandboxId);
  }
}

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
      "OpenSandbox v1 uses Opengeni portable workspace archives and does not accept SDK snapshot specs.",
    );
  }
}

function recordSignedEndpointMetric(
  metrics: RuntimeMetricsHooks | undefined,
  input: { outcome: "minted" | "mint_failed" | "host_fetch_unauthorized"; port: number },
): void {
  try {
    metrics?.onOpenSandboxSignedEndpoint?.(input);
  } catch {
    /* metrics must not affect Channel B */
  }
}

function createRequest(
  options: OpenSandboxClientOptions,
  environment: Record<string, string>,
): CreateSandboxRequest {
  const common: CreateSandboxRequest = {
    timeout: options.ttlSeconds,
    env: environment,
    metadata: { opengeni: "true", backend: "opensandbox" },
    resourceLimits: options.resourceLimits,
    resourceRequests: options.resourceRequests,
    ...(options.signedEndpoints ? { secureAccess: true } : {}),
  };
  if (options.poolRef) {
    return {
      ...common,
      extensions: { poolRef: options.poolRef },
    };
  }
  return {
    ...common,
    image: { uri: options.image },
    entrypoint: ["tail", "-f", "/dev/null"],
  };
}

function parseStateString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new SandboxConfigError("opensandbox", `persisted OpenSandbox ${field} is invalid`);
  }
  return value;
}

function parseOptionalString(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  return parseStateString(value, field);
}

/** An existing sandbox belongs to the OpenSandbox server that created it; that
 * binding is the only configuration a persisted sandbox must still match.
 * Image and pool are creation inputs recorded in the state: a deployment that
 * changes them affects new sandboxes only. A live sandbox created under the
 * previous values must stay resumable, serializable and deletable, otherwise
 * an upgrade strands it. The session verifies the provider-reported image and
 * pool against these recorded values, not against the current configuration. */
function assertStateBoundToProvider(
  state: OpenSandboxSessionState,
  options: OpenSandboxClientOptions,
): void {
  if (state.providerBindingHash !== providerBindingHash(options.baseUrl)) {
    throw new SandboxConfigError(
      "opensandbox",
      "persisted OpenSandbox provider binding does not match the configured base URL",
    );
  }
}

function isAllowedPrivatePath(absolute: string): boolean {
  return ALLOWED_PRIVATE_ROOTS.some((root) => absolute === root || absolute.startsWith(`${root}/`));
}

function workspacePath(path: string, options: { allowPrivate?: boolean } = {}): string {
  const raw = path.trim();
  if (raw.includes("\0") || raw.includes("\\")) {
    throw new SandboxConfigurationError(`Invalid OpenSandbox path: ${path}`);
  }
  const absolute = raw.startsWith("/") ? posix.normalize(raw) : posix.join(WORKSPACE_ROOT, raw);
  const allowed =
    absolute === WORKSPACE_ROOT ||
    absolute.startsWith(`${WORKSPACE_ROOT}/`) ||
    (options.allowPrivate === true && isAllowedPrivatePath(absolute));
  if (!allowed) {
    throw new SandboxConfigurationError(
      `OpenSandbox path must stay within ${WORKSPACE_ROOT}${options.allowPrivate ? ` or ${ALLOWED_PRIVATE_ROOTS.join(" or ")}` : ""}: ${path}`,
    );
  }
  return absolute;
}

/** A secret file lives strictly below the private root, never in the
 * workspace (which is archived) and never at a path that needs normalizing. */
function secretFilePath(path: string): string {
  if (
    typeof path !== "string" ||
    path.includes("\0") ||
    path.includes("\\") ||
    posix.normalize(path) !== path ||
    !path.startsWith(`${PRIVATE_ROOT}/`) ||
    posix.dirname(path) === PRIVATE_ROOT
  ) {
    throw new SandboxConfigurationError(
      `OpenSandbox secret files must be written below a directory of ${PRIVATE_ROOT}`,
    );
  }
  return path;
}

/** `/tmp`, `/tmp/opengeni-private`, `/tmp/opengeni-private/a`, … down to
 * `directory`: every directory a secret file's path passes through. */
function privateDirectoryLevels(directory: string): string[] {
  const levels: string[] = [];
  for (let level = directory; level !== PRIVATE_ROOT; level = posix.dirname(level)) {
    levels.unshift(level);
  }
  return [posix.dirname(PRIVATE_ROOT), PRIVATE_ROOT, ...levels];
}

/** execd follows symbolic links in every directory of a path it creates,
 * uploads to, renames into or changes the mode of, and offers no way to
 * refuse them. A secret file is therefore written only through directories
 * that execd's own `lstat` reports as directories, so a level the sandbox
 * replaced with a link (into `/workspace`, which is archived) is refused
 * before a byte is sent. */
function redirectedSecretDirectory(level: string): SandboxConfigurationError {
  return new SandboxConfigurationError(
    `OpenSandbox secret file not written: ${level} is not a directory (a symbolic link or another file is in its place)`,
  );
}

function logicalWorkspacePath(path: string): string {
  const absolute = workspacePath(path);
  return absolute === WORKSPACE_ROOT ? "" : absolute.slice(WORKSPACE_ROOT.length + 1);
}

function assertRunAsUnsupported(runAs: string | undefined): void {
  if (runAs?.trim()) {
    throw new SandboxUnsupportedFeatureError(
      `OpenSandbox v1 cannot prove the uid/gid mapping for runAs="${runAs.trim()}"; the operation was not run.`,
    );
  }
}

function commandForArgs(args: ExecCommandArgs): string {
  const requestedShell = args.shell?.trim();
  if (!requestedShell) return args.cmd;
  return `${shellQuote(requestedShell)}${args.login === false ? "" : " -l"} -c ${shellQuote(args.cmd)}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function consumeProcessOutput(process: RetainedProcess): {
  output: string;
  stdout: string;
  stderr: string;
  commandStdout: string;
  commandStderr: string;
  outputCursor: {
    expected: { stdout: number; stderr: number };
    next: { stdout: number; stderr: number };
  };
} {
  const events = process.events.slice(process.cursor);
  process.cursor = process.events.length;
  const commandStdout = events
    .filter((entry) => entry.stream === "stdout" && entry.commandOutput !== false)
    .map((entry) => entry.text)
    .join("");
  const commandStderr = events
    .filter((entry) => entry.stream === "stderr" && entry.commandOutput !== false)
    .map((entry) => entry.text)
    .join("");
  const expected = { ...process.outputCursor };
  process.outputCursor.stdout += Buffer.byteLength(commandStdout);
  process.outputCursor.stderr += Buffer.byteLength(commandStderr);
  return {
    output: events.map((entry) => entry.text).join(""),
    stdout: events
      .filter((entry) => entry.stream === "stdout")
      .map((entry) => entry.text)
      .join(""),
    stderr: events
      .filter((entry) => entry.stream === "stderr")
      .map((entry) => entry.text)
      .join(""),
    commandStdout,
    commandStderr,
    outputCursor: { expected, next: { ...process.outputCursor } },
  };
}

function archiveLimitArg(value: number | null): string {
  return value === null ? "-1" : String(value);
}

export function archiveRestoreScript(): string {
  return String.raw`
import errno, os, shutil, sys, tarfile
archive, root, staging, backup, max_members, max_bytes, excluded_raw = sys.argv[1:]
max_members = int(max_members)
max_bytes = int(max_bytes)
excluded = [p for p in excluded_raw.split("\n") if p]
reserved_prefixes = (${JSON.stringify(WORKSPACE_RESTORE_STAGING_PREFIX)}, ${JSON.stringify(WORKSPACE_RESTORE_BACKUP_PREFIX)})

def logical(name):
    name = name.replace("\\", "/")
    while name.startswith("./"):
        name = name[2:]
    if name in ("", "."):
        return ""
    if name.startswith("/"):
        raise ValueError("absolute archive member")
    normalized = os.path.normpath(name).replace("\\", "/")
    if normalized == ".." or normalized.startswith("../"):
        raise ValueError("escaping archive member")
    return normalized

def protected(name):
    return any(name == p or name.startswith(p + "/") for p in excluded)

def reserved(name):
    first = name.split("/", 1)[0]
    return any(first.startswith(prefix) for prefix in reserved_prefixes)

def workspace_child(path, prefix):
    root_abs = os.path.abspath(root)
    path_abs = os.path.abspath(path)
    if os.path.dirname(path_abs) != root_abs:
        raise ValueError("restore workspace path escaped root")
    if not os.path.basename(path_abs).startswith(prefix):
        raise ValueError("restore workspace path has an invalid prefix")
    return path_abs

def exists(path):
    return os.path.lexists(path)

def is_tree(path):
    return os.path.isdir(path) and not os.path.islink(path)

def remove(path):
    if is_tree(path):
        shutil.rmtree(path)
    elif exists(path):
        os.unlink(path)

class IncompleteMoveError(Exception):
    pass

def move(src, dst):
    # Overlayfs refuses to rename a directory that comes from a lower image
    # layer (EXDEV), so such an entry is copied and then removed. A failed
    # copy removes what it wrote and leaves src as it was. A failed removal
    # raises IncompleteMoveError: dst holds the full copy, src what is left of it.
    try:
        os.replace(src, dst)
        return
    except OSError as error:
        if error.errno != errno.EXDEV:
            raise
    if exists(dst):
        raise FileExistsError(errno.EEXIST, "restore destination already exists", dst)
    try:
        if is_tree(src):
            shutil.copytree(src, dst, symlinks=True)
        else:
            shutil.copy2(src, dst, follow_symlinks=False)
    except BaseException:
        try:
            remove(dst)
        except Exception:
            pass
        raise
    try:
        remove(src)
    except Exception as error:
        raise IncompleteMoveError("could not remove the source of a copied entry: " + str(error)) from error

def swap(src, dst, name, moved, incomplete):
    try:
        move(src, dst)
    except IncompleteMoveError:
        moved.append(name)
        incomplete.add(name)
        raise
    moved.append(name)

def put_back(src, dst, name, incomplete):
    # An incompletely moved entry left a part of itself at dst; src is whole.
    if name in incomplete and exists(src):
        remove(dst)
    if exists(src):
        move(src, dst)

with tarfile.open(archive, "r:*") as tf:
    members = tf.getmembers()
    if max_members >= 0 and len(members) > max_members:
        raise ValueError("archive member limit exceeded")
    total = 0
    checked = []
    for member in members:
        name = logical(member.name)
        if protected(name):
            raise ValueError("archive contains an ephemeral path")
        if reserved(name):
            raise ValueError("archive contains a reserved restore path")
        if not (member.isdir() or member.isreg()):
            raise ValueError("archive contains a non-file member")
        if member.isreg():
            total += member.size
            if max_bytes >= 0 and total > max_bytes:
                raise ValueError("archive extracted-byte limit exceeded")
        checked.append((member, name))
    shutil.rmtree(staging, ignore_errors=True)
    os.makedirs(staging, mode=0o700, exist_ok=False)
    for member, name in checked:
        target = os.path.join(staging, name)
        if member.isdir():
            os.makedirs(target, exist_ok=True)
            os.chmod(target, member.mode & 0o777)
            continue
        os.makedirs(os.path.dirname(target), exist_ok=True)
        source = tf.extractfile(member)
        if source is None:
            raise ValueError("archive file has no content")
        with source, open(target, "wb") as dest:
            shutil.copyfileobj(source, dest)
        os.chmod(target, member.mode & 0o777)

if not os.path.isdir(root):
    raise ValueError("workspace root does not exist")
staging = workspace_child(staging, ${JSON.stringify(WORKSPACE_RESTORE_STAGING_PREFIX)})
backup = workspace_child(backup, ${JSON.stringify(WORKSPACE_RESTORE_BACKUP_PREFIX)})
shutil.rmtree(backup, ignore_errors=True)
os.makedirs(backup, mode=0o700, exist_ok=False)
moved_old = []
moved_new = []
incomplete_old = set()
incomplete_new = set()
try:
    for name in sorted(os.listdir(root)):
        if name in (os.path.basename(staging), os.path.basename(backup)):
            continue
        swap(os.path.join(root, name), os.path.join(backup, name), name, moved_old, incomplete_old)
    for name in sorted(os.listdir(staging)):
        swap(os.path.join(staging, name), os.path.join(root, name), name, moved_new, incomplete_new)
except Exception as swap_error:
    rollback_errors = []
    for name in reversed(moved_new):
        try:
            put_back(os.path.join(root, name), os.path.join(staging, name), name, incomplete_new)
        except Exception as error:
            rollback_errors.append(str(error))
    for name in reversed(moved_old):
        try:
            put_back(os.path.join(backup, name), os.path.join(root, name), name, incomplete_old)
        except Exception as error:
            rollback_errors.append(str(error))
    if rollback_errors:
        raise RuntimeError("workspace restore rollback failed: " + "; ".join(rollback_errors)) from swap_error
    raise
shutil.rmtree(backup)
shutil.rmtree(staging)
`;
}

export class OpenSandboxSession {
  readonly backendId = "opensandbox" as const;
  readonly state: OpenSandboxSessionState;
  private readonly options: OpenSandboxClientOptions;
  get requireHostFetchController(): boolean {
    return this.options.signedEndpoints === true;
  }
  get runtimeMetrics(): RuntimeMetricsHooks | undefined {
    return this.options.metrics;
  }
  private provider: ProviderSandbox | null = null;
  private startPromise: Promise<ProviderSandbox> | null = null;
  private archiveLimits: SandboxArchiveLimits | null | undefined;
  private nextSessionId = 1;
  private readonly processesBySession = new Map<number, RetainedProcess>();
  private readonly processesByOpId = new Map<string, RetainedProcess>();
  private readonly synchronousResults = new WeakMap<object, SynchronousCommandPage>();
  private readonly commandFailureCauses = new WeakMap<object, unknown>();
  private readonly synchronousBanners = new Map<string, SynchronousCommandPage>();
  /** Private directories this session created or found, re-checked on use. */
  private readonly privateDirectories = new Set<string>();
  /** Digest and size of each secret file this session put in place. Never
   * the value: it only lets an identical redelivery keep the file. */
  private readonly deliveredSecretFiles = new Map<string, { digest: string; size: number }>();
  private readonly secretFileWrites = new Map<string, Promise<void>>();

  constructor(args: {
    state: OpenSandboxSessionState;
    options: OpenSandboxClientOptions;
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

  private async ensureStarted(): Promise<ProviderSandbox> {
    if (this.provider) return this.provider;
    if (!this.startPromise) {
      this.startPromise = ProviderSandbox.connect({
        connectionConfig: connectionOptions(this.options),
        sandboxId: this.state.sandboxId,
        readyTimeoutSeconds: this.options.readyTimeoutSeconds,
        adapterFactory: withOpenSandboxCommandStreamProof(
          this.options.adapterFactory ?? createDefaultAdapterFactory(),
        ),
      })
        .then(async (provider) => {
          const info = await provider.getInfo();
          assertSupportedProviderState(info, this.state.sandboxId);
          if (info.id !== this.state.sandboxId) {
            await provider.close().catch(() => undefined);
            throw new SandboxProviderError("OpenSandbox connected to an unexpected sandbox ID", {
              expectedSandboxId: this.state.sandboxId,
              actualSandboxId: info.id,
            });
          }
          const image = info.image?.uri;
          // Pool-backed BatchSandbox GET responses use "unknown" because the CR records a
          // poolRef instead of an inline Pod template. Keep direct-image verification strict.
          const providerReportedImage =
            image && (this.state.poolRef === null || image !== "unknown") ? image : null;
          if (providerReportedImage && providerReportedImage !== this.state.image) {
            await provider.close().catch(() => undefined);
            throw new SandboxProviderError("OpenSandbox image changed for the persisted sandbox", {
              sandboxId: this.state.sandboxId,
            });
          }
          const poolRef =
            info.extensions && typeof info.extensions.poolRef === "string"
              ? info.extensions.poolRef
              : null;
          if (poolRef !== null && poolRef !== this.state.poolRef) {
            await provider.close().catch(() => undefined);
            throw new SandboxProviderError("OpenSandbox pool changed for the persisted sandbox", {
              sandboxId: this.state.sandboxId,
            });
          }
          this.provider = provider;
          this.state.expiresAt = info.expiresAt?.toISOString() ?? this.state.expiresAt;
          return provider;
        })
        .catch((error) => {
          this.startPromise = null;
          if (isNotFound(error)) {
            throw new SandboxExactResumeInstanceUnavailableError(
              "opensandbox",
              this.state.sandboxId,
            );
          }
          throw error;
        });
    }
    return await this.startPromise;
  }

  async start(): Promise<void> {
    await this.ensureInitialManifestMaterialized();
  }

  async running(): Promise<boolean> {
    try {
      return await withLifecycle(this.options, async (sandboxes) => {
        const info = await sandboxes.getSandbox(this.state.sandboxId);
        return this.state.workspaceReady && info.status.state === "Running";
      });
    } catch (error) {
      if (isNotFound(error)) return false;
      throw error;
    }
  }

  async renewExpiration(): Promise<string | null> {
    const expiresAt = new Date(Date.now() + this.options.ttlSeconds * 1000).toISOString();
    const response = await withLifecycle(
      this.options,
      async (sandboxes) =>
        await sandboxes.renewSandboxExpiration(this.state.sandboxId, {
          expiresAt,
        }),
    );
    this.state.expiresAt = response.expiresAt?.toISOString() ?? expiresAt;
    return this.state.expiresAt;
  }

  async delete(): Promise<void> {
    try {
      await withLifecycle(this.options, async (sandboxes) => {
        await sandboxes.deleteSandbox(this.state.sandboxId);
      });
    } catch (error) {
      if (!isNotFound(error)) throw error;
    } finally {
      await this.close();
    }
  }

  async close(): Promise<void> {
    const provider = this.provider;
    this.provider = null;
    this.startPromise = null;
    if (provider) await provider.close();
  }

  supportsPty(): boolean {
    return false;
  }

  async commandCancellationTransport(): Promise<"remote_operation"> {
    return "remote_operation";
  }

  /** Adapter-owned event pages, never projections of the presentation banner.
   * Reading a receipt does not acknowledge or release its output custody. */
  getSynchronousCommandOutput(result: unknown): SynchronousCommandPage | null {
    return typeof result === "string"
      ? (this.synchronousBanners.get(result) ?? null)
      : result && typeof result === "object"
        ? (this.synchronousResults.get(result) ?? null)
        : null;
  }

  async acknowledgeCommandOutput(result: string): Promise<void> {
    const page = this.synchronousBanners.get(result);
    if (page && !page.collectionUnavailable) this.synchronousBanners.delete(result);
  }

  private commandResult(
    process: RetainedProcess,
    consumed: ReturnType<typeof consumeProcessOutput>,
    result: SandboxExecResult,
  ): SandboxExecResult {
    if ("failureCause" in process) this.commandFailureCauses.set(result, process.failureCause);
    this.synchronousResults.set(result, {
      stdout: consumed.commandStdout,
      stderr: consumed.commandStderr,
      exitCode: Number.isSafeInteger(result.exitCode) ? result.exitCode! : null,
      ...(result.sessionId !== undefined ? { sessionId: result.sessionId } : {}),
      wallTimeSeconds: result.wallTimeSeconds,
      ...(process.outputUnavailable ? { collectionUnavailable: true } : {}),
      outputCursor: {
        identity: JSON.stringify([this.state.sandboxId, process.opId]),
        ...consumed.outputCursor,
      },
    });
    return result;
  }

  private commandBanner(result: SandboxExecResult): string {
    let banner = formatExecResponse(result);
    const page = this.synchronousResults.get(result);
    if (page) {
      // The SDK chooses the opaque Chunk ID. Do not rebind a still-owned
      // receipt on a collision; formatting again performs no provider action.
      while (this.synchronousBanners.has(banner)) banner = formatExecResponse(result);
      this.synchronousBanners.set(banner, page);
    }
    return banner;
  }

  private async ensureInitialManifestMaterialized(): Promise<void> {
    const provider = await this.ensureStarted();
    if (this.state.workspaceReady) return;
    await provider.files.createDirectories([{ path: WORKSPACE_ROOT }]);
    for (const [path, entry] of Object.entries(this.state.manifest.entries)) {
      await this.materialize(path, entry);
    }
    this.state.workspaceReady = true;
  }
  private beginCommand(args: ExecCommandArgs): RetainedProcess {
    const opId = nextDurableOpId() ?? `anon_${randomUUID()}`;
    let resolveExecutionId!: (value: string | null) => void;
    const executionIdReady = new Promise<string | null>((resolve) => {
      resolveExecutionId = resolve;
    });
    const process: RetainedProcess = {
      opId,
      sessionId: null,
      provider: null,
      physicalOutcome: null,
      startedAt: Date.now(),
      events: [],
      cursor: 0,
      executionId: null,
      executionIdReady,
      resolveExecutionId,
      completed: Promise.resolve({ exitCode: 1 }),
      settled: false,
      transportUncertain: false,
      outputUnavailable: false,
      outputCursor: { stdout: 0, stderr: 0 },
    };
    let commandInvoked = false;
    this.processesByOpId.set(opId, process);
    // Joined turn cleanup outlives provider/routing alias retirement. Capture
    // this exact process and its launch transport, not a mutable map lookup.
    notifyRemoteOperationTransportSelected({
      cancelExecCommand: async (requestedOpId) => {
        this.assertOperationIdentity(process, requestedOpId);
        return await this.cancelRetainedProcess(process);
      },
      observeExecCommand: async (requestedOpId) => {
        this.assertOperationIdentity(process, requestedOpId);
        return await this.observeRetainedProcess(process);
      },
    });
    process.completed = this.ensureInitialManifestMaterialized()
      .then(async () => {
        const provider = await this.ensureStarted();
        process.provider = provider;
        commandInvoked = true;
        const execution = await withOpenSandboxCommandDispatchProof(provider.commands, () =>
          provider.commands.run(
            commandForArgs(args),
            {
              workingDirectory: args.workdir ? workspacePath(args.workdir) : WORKSPACE_ROOT,
              envs: this.state.environment,
            },
            {
              onInit: (init) => {
                this.bindExecutionIdentity(process, init.id);
              },
              onEvent: (event) => {
                if (!event || typeof event !== "object") return;
                const fields = event as Record<string, unknown>;
                if (fields.type === "init") this.bindExecutionIdentity(process, fields.text);
                for (const field of ["id", "execution_id", "executionId"] as const) {
                  if (fields[field] !== undefined && fields[field] !== process.executionId)
                    throw new SandboxProviderError("OpenSandbox command event identity mismatch");
                }
              },
              onStdout: (message) => {
                process.events.push({ stream: "stdout", text: message.text });
              },
              onStderr: (message) => {
                process.events.push({ stream: "stderr", text: message.text });
              },
            },
          ),
        );
        this.bindExecutionIdentity(process, execution.id);
        const exitCode = execution.exitCode;
        if (!execution.complete || !Number.isSafeInteger(exitCode)) {
          // A resolved transport without its completion envelope is not stream
          // EOF or exit proof. Keep the original execution for status/control.
          process.outputUnavailable = true;
          process.transportUncertain = true;
          return { exitCode: null, uncertain: true };
        }
        const outcome = {
          exitCode: exitCode!,
          ...(execution.error ? { error: execution.error } : {}),
        };
        process.physicalOutcome = outcome;
        return outcome;
      })
      .catch((error) => {
        const notDispatched =
          error instanceof OpenSandboxCommandDispatchError && error.notDispatched;
        const cause = error instanceof OpenSandboxCommandDispatchError ? error.cause : error;
        process.failureCause = cause;
        process.events.push({
          stream: "stderr",
          text: `${errorMessage(cause)}\n`,
          commandOutput: false,
        });
        if (
          process.executionId ||
          cause instanceof OpenSandboxCommandStreamError ||
          (commandInvoked && !notDispatched)
        ) {
          process.transportUncertain = true;
          process.outputUnavailable = true;
          process.resolveExecutionId(process.executionId);
          // Keep the genuine original transport/SDK cause with the retained
          // invocation. No first authenticated ID means control stays unknown.
          return { exitCode: null, error: cause, uncertain: true };
        }
        if (notDispatched) notifyRemoteOperationNotDispatched(opId);
        process.resolveExecutionId(null);
        return { exitCode: 1, error: cause };
      })
      .finally(() => {
        if (!process.transportUncertain) {
          process.settled = true;
          this.processesByOpId.delete(opId);
        }
      });
    return process;
  }

  private bindExecutionIdentity(process: RetainedProcess, id: unknown): void {
    if (typeof id !== "string" || !id.trim())
      throw new OpenSandboxCommandStreamError("command execution identity is missing");
    if (process.executionId !== null && process.executionId !== id)
      throw new OpenSandboxCommandStreamError("command execution identity mismatch");
    if (process.executionId === null) {
      process.executionId = id;
      process.resolveExecutionId(id);
    }
  }

  private assertStatusIdentity(statusId: unknown, executionId: string): void {
    if (statusId !== executionId)
      throw new SandboxProviderError("OpenSandbox command status identity mismatch");
  }

  private assertOperationIdentity(process: RetainedProcess, opId: string): void {
    if (opId !== process.opId)
      throw new SandboxProviderError("OpenSandbox operation identity mismatch");
  }

  private launchProvider(process: RetainedProcess): ProviderSandbox {
    if (!process.provider)
      throw new SandboxProviderError("OpenSandbox command launch transport is unavailable");
    return process.provider;
  }

  private async cancelRetainedProcess(process: RetainedProcess): Promise<boolean> {
    if (process.physicalOutcome) return true;
    const executionId = process.executionId ?? (await process.executionIdReady);
    if (!executionId) return process.settled;
    await this.launchProvider(process).commands.interrupt(executionId);
    // Request delivery is advisory; only observeRetainedProcess proves exit.
    return true;
  }

  private async observeRetainedProcess(
    process: RetainedProcess,
  ): Promise<RemoteOperationObservation> {
    if (!process.physicalOutcome) {
      const executionId = process.executionId;
      if (!executionId) return { status: "running" };
      const status = await this.launchProvider(process).commands.getCommandStatus(executionId);
      this.assertStatusIdentity(status.id, executionId);
      if (status.running !== false || !Number.isSafeInteger(status.exitCode))
        return { status: "running" };
      process.physicalOutcome = { exitCode: status.exitCode! };
    }
    return {
      status: "completed",
      result: { exitCode: process.physicalOutcome.exitCode },
      // This control-only observer deliberately cannot recover command output.
      // Never substitute its proof for a lossless FS/model result, acknowledge
      // a receipt, advance cursors, or remove the native/routed output holder.
      failure: new SynchronousCommandOutcomeUnknownError(
        process.sessionId,
        { stdout: "", stderr: "" },
        new Error("Physical completion observed without consuming retained command output"),
      ),
    };
  }

  async observeExecCommand(opId: string): Promise<RemoteOperationObservation> {
    const process = this.processesByOpId.get(opId);
    if (!process) throw new SandboxProviderError("OpenSandbox operation is not retained");
    return await this.observeRetainedProcess(process);
  }

  private async settleTransportUncertainProcess(process: RetainedProcess): Promise<ProcessOutcome> {
    const executionId = process.executionId ?? (await process.executionIdReady);
    if (!executionId) {
      throw new SandboxProviderError(
        "OpenSandbox internal command lost its provider execution identity",
      );
    }
    const provider = this.launchProvider(process);
    while (true) {
      try {
        const status = await provider.commands.getCommandStatus(executionId);
        this.assertStatusIdentity(status.id, executionId);
        if (status.running === false && Number.isSafeInteger(status.exitCode)) {
          if (status.error) {
            process.events.push({
              stream: "stderr",
              text: `${status.error}\n`,
              commandOutput: false,
            });
          }
          process.settled = true;
          process.transportUncertain = false;
          process.physicalOutcome = {
            exitCode: status.exitCode!,
            ...(status.error ? { error: status.error } : {}),
          };
          this.processesByOpId.delete(process.opId);
          return process.physicalOutcome;
        }
      } catch {
        // The provider accepted this exact execution before transport loss. Keep
        // polling its immutable execution ID instead of replaying or cleaning
        // paths that the still-running command may be mutating.
      }
      await delay(DEFAULT_WRITE_STDIN_YIELD_TIME_MS);
    }
  }

  private async execToCompletion(args: ExecCommandArgs): Promise<SandboxExecResult> {
    if (args.tty) {
      throw new SandboxUnsupportedFeatureError(
        "OpenSandbox v1 does not expose a bidirectional PTY; run the command with tty=false.",
      );
    }
    assertRunAsUnsupported(args.runAs);
    if (args.workdir) workspacePath(args.workdir);
    const process = this.beginCommand(args);
    let outcome = await process.completed;
    if (outcome.uncertain) {
      outcome = await this.settleTransportUncertainProcess(process);
    }
    const consumed = consumeProcessOutput(process);
    const output = truncateOutput(consumed.output, args.maxOutputTokens);
    if (outcome.error && !process.executionId) throw outcome.error;
    return this.commandResult(process, consumed, {
      output: output.text,
      stdout: consumed.stdout,
      stderr: consumed.stderr,
      wallTimeSeconds: elapsedSeconds(process.startedAt),
      exitCode: outcome.exitCode,
      ...(output.originalTokenCount !== undefined
        ? { originalTokenCount: output.originalTokenCount }
        : {}),
    });
  }

  async exec(args: ExecCommandArgs): Promise<SandboxExecResult> {
    if (args.tty) {
      throw new SandboxUnsupportedFeatureError(
        "OpenSandbox v1 does not expose a bidirectional PTY; run the command with tty=false.",
      );
    }
    assertRunAsUnsupported(args.runAs);
    if (args.workdir) workspacePath(args.workdir);
    const process = this.beginCommand(args);
    const requestedYieldMs = args.yieldTimeMs ?? DEFAULT_EXEC_YIELD_TIME_MS;
    const yieldTimeMs =
      requestedYieldMs >= DEFAULT_EXEC_YIELD_TIME_MS
        ? requestedYieldMs + COMMAND_API_SETTLE_GRACE_MS
        : requestedYieldMs;
    const outcome = await Promise.race([
      process.completed.then((value) => ({ done: true as const, value })),
      delay(yieldTimeMs).then(() => ({ done: false as const })),
    ]);
    const consumed = consumeProcessOutput(process);
    const output = truncateOutput(consumed.output, args.maxOutputTokens);
    if (outcome.done) {
      if (outcome.value.uncertain) {
        const sessionId = this.nextSessionId++;
        process.sessionId = sessionId;
        this.processesBySession.set(sessionId, process);
        return this.commandResult(process, consumed, {
          output: output.text,
          stdout: consumed.stdout,
          stderr: consumed.stderr,
          wallTimeSeconds: elapsedSeconds(process.startedAt),
          sessionId,
          ...(output.originalTokenCount !== undefined
            ? { originalTokenCount: output.originalTokenCount }
            : {}),
        });
      }
      if (outcome.value.error && !process.executionId) throw outcome.value.error;
      return this.commandResult(process, consumed, {
        output: output.text,
        stdout: consumed.stdout,
        stderr: consumed.stderr,
        wallTimeSeconds: elapsedSeconds(process.startedAt),
        exitCode: outcome.value.exitCode,
        ...(output.originalTokenCount !== undefined
          ? { originalTokenCount: output.originalTokenCount }
          : {}),
      });
    }
    const sessionId = this.nextSessionId++;
    process.sessionId = sessionId;
    this.processesBySession.set(sessionId, process);
    return this.commandResult(process, consumed, {
      output: output.text,
      stdout: consumed.stdout,
      stderr: consumed.stderr,
      wallTimeSeconds: elapsedSeconds(process.startedAt),
      sessionId,
      ...(output.originalTokenCount !== undefined
        ? { originalTokenCount: output.originalTokenCount }
        : {}),
    });
  }

  async execCommand(args: ExecCommandArgs): Promise<string> {
    return this.commandBanner(await this.exec(args));
  }

  hasRetainedProcess(providerSessionId: number): boolean {
    return this.processesBySession.has(providerSessionId);
  }

  async cancelExecCommand(opId: string): Promise<boolean> {
    const process = this.processesByOpId.get(opId);
    if (!process) return false;
    return await this.cancelRetainedProcess(process);
  }

  async writeStdin(args: WriteStdinArgs): Promise<string> {
    const process = this.processesBySession.get(args.sessionId);
    if (!process) {
      return formatExecResponse({
        output: `write_stdin failed: session not found: ${args.sessionId}`,
        wallTimeSeconds: 0,
        exitCode: 1,
      });
    }
    const chars = args.chars ?? "";
    const unsupportedChars = chars.replaceAll("\u0003", "");
    if (unsupportedChars.length > 0) {
      throw new SandboxUnsupportedFeatureError(
        "OpenSandbox v1 retained commands support polling and Ctrl-C interrupt, not arbitrary stdin.",
      );
    }
    const startedAt = Date.now();
    if (chars.includes("\u0003")) {
      const executionId = process.executionId ?? (await process.executionIdReady);
      if (executionId) {
        const provider = this.launchProvider(process);
        await provider.commands.interrupt(executionId);
      }
    }
    if (process.transportUncertain) {
      const executionId = process.executionId;
      if (!executionId) {
        throw new SandboxProviderError(
          "OpenSandbox retained command lost its provider execution identity",
        );
      }
      const provider = this.launchProvider(process);
      const status = await provider.commands.getCommandStatus(executionId);
      this.assertStatusIdentity(status.id, executionId);
      if (status.error) {
        process.events.push({ stream: "stderr", text: `${status.error}\n`, commandOutput: false });
      }
      const consumed = consumeProcessOutput(process);
      const output = truncateOutput(consumed.output, args.maxOutputTokens);
      if (status.running !== false || !Number.isSafeInteger(status.exitCode)) {
        return this.commandBanner(
          this.commandResult(process, consumed, {
            output: output.text,
            stdout: consumed.stdout,
            stderr: consumed.stderr,
            wallTimeSeconds: elapsedSeconds(startedAt),
            sessionId: args.sessionId,
            ...(output.originalTokenCount !== undefined
              ? { originalTokenCount: output.originalTokenCount }
              : {}),
          }),
        );
      }
      process.settled = true;
      process.physicalOutcome = { exitCode: status.exitCode! };
      this.processesBySession.delete(args.sessionId);
      this.processesByOpId.delete(process.opId);
      return this.commandBanner(
        this.commandResult(process, consumed, {
          output: output.text,
          stdout: consumed.stdout,
          stderr: consumed.stderr,
          wallTimeSeconds: elapsedSeconds(startedAt),
          exitCode: status.exitCode!,
          ...(output.originalTokenCount !== undefined
            ? { originalTokenCount: output.originalTokenCount }
            : {}),
        }),
      );
    }
    const outcome = await Promise.race([
      process.completed.then((value) => ({ done: true as const, value })),
      delay(args.yieldTimeMs ?? DEFAULT_WRITE_STDIN_YIELD_TIME_MS).then(() => ({
        done: false as const,
      })),
    ]);
    const consumed = consumeProcessOutput(process);
    const output = truncateOutput(consumed.output, args.maxOutputTokens);
    if (outcome.done) {
      // Loss can arrive while this read awaits completion, not only before it.
      // The same alias remains available for exact status/control observation.
      if (!outcome.value.uncertain) this.processesBySession.delete(args.sessionId);
      return this.commandBanner(
        this.commandResult(process, consumed, {
          output: output.text,
          stdout: consumed.stdout,
          stderr: consumed.stderr,
          wallTimeSeconds: elapsedSeconds(startedAt),
          ...(outcome.value.uncertain
            ? { sessionId: args.sessionId }
            : { exitCode: outcome.value.exitCode }),
          ...(output.originalTokenCount !== undefined
            ? { originalTokenCount: output.originalTokenCount }
            : {}),
        }),
      );
    }
    return this.commandBanner(
      this.commandResult(process, consumed, {
        output: output.text,
        stdout: consumed.stdout,
        stderr: consumed.stderr,
        wallTimeSeconds: elapsedSeconds(startedAt),
        sessionId: args.sessionId,
        ...(output.originalTokenCount !== undefined
          ? { originalTokenCount: output.originalTokenCount }
          : {}),
      }),
    );
  }

  async writeStdinForProcessControl(args: WriteStdinArgs): Promise<string> {
    return await this.writeStdin(args);
  }

  async readFile(args: { path: string; runAs?: string; maxBytes?: number }): Promise<Uint8Array> {
    assertRunAsUnsupported(args.runAs);
    const absolute = workspacePath(args.path, { allowPrivate: true });
    const root = [WORKSPACE_ROOT, ...ALLOWED_PRIVATE_ROOTS].find(
      (candidate) => absolute === candidate || absolute.startsWith(`${candidate}/`),
    )!;
    const maxBytes = args.maxBytes ?? 512 * 1024 * 1024;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 512 * 1024 * 1024) {
      throw new SandboxConfigurationError("Invalid OpenSandbox read byte limit");
    }
    const result = await this.exec({
      cmd: confinedFileReadCommand(root, absolute.slice(root.length + 1), maxBytes),
      login: false,
      yieldTimeMs: 30_000,
      maxOutputTokens: Math.ceil((maxBytes * 4) / 3) + 1024,
    });
    if (result.exitCode === 66) {
      throw new SandboxWorkspaceReadNotFoundError("OpenSandbox workspace path not found");
    }
    if (result.exitCode === 67) {
      throw new SandboxConfigurationError("path resolves outside workspace or contains a symlink");
    }
    const bytes =
      result.sessionId === undefined && result.exitCode === 0
        ? parseConfinedFileRead(result.stdout, maxBytes)
        : null;
    if (!bytes) {
      // Preserve the native cause without treating it as terminal/no-dispatch
      // proof. The original uncertain command and output remain retained.
      if (this.commandFailureCauses.has(result)) throw this.commandFailureCauses.get(result);
      throw new SandboxProviderError("OpenSandbox confined file read unavailable");
    }
    return bytes;
  }

  private async rethrowFilesystemReadError(
    provider: ProviderSandbox,
    error: unknown,
  ): Promise<never> {
    if (isNotFound(error)) {
      // A filesystem 404 is optional-path absence only while the exact provider
      // still exists. Provider loss and lifecycle failures must reach recovery.
      const info = await provider.getInfo();
      assertSupportedProviderState(info, this.state.sandboxId);
      if (info.id === this.state.sandboxId) {
        throw new SandboxWorkspaceReadNotFoundError("OpenSandbox workspace path not found");
      }
    }
    throw error;
  }

  async writeFile(args: {
    path: string;
    content: string | Uint8Array;
    createParents?: boolean;
    append?: boolean;
  }): Promise<number> {
    if (args.append) {
      throw new SandboxUnsupportedFeatureError(
        "OpenSandbox v1 raw file writes do not support append; use a shell command for append semantics.",
      );
    }
    const provider = await this.ensureStarted();
    const target = workspacePath(args.path, { allowPrivate: true });
    if (args.createParents ?? true) {
      await provider.files.createDirectories([{ path: posix.dirname(target) }]);
    }
    await provider.files.writeFiles([{ path: target, data: args.content }]);
    return typeof args.content === "string"
      ? new TextEncoder().encode(args.content).byteLength
      : args.content.byteLength;
  }

  /**
   * Write one secret file (docs/secrets.md): a 0600 file in a 0700 directory
   * below the private root, outside the archived workspace. The bytes travel
   * in the body of execd's upload request. They are never part of a command,
   * its arguments or its environment (execd logs command text), and this
   * method runs no command: a helper command here would take the durable
   * operation identity of the tool call that is about to be dispatched.
   *
   * execd creates an uploaded file with the process umask and applies the
   * requested mode afterwards, so the directory is made private first and the
   * bytes land under a temporary name that is then renamed into place.
   */
  async writeSecretFile(file: { path: string; content: Uint8Array }): Promise<void> {
    const target = secretFilePath(file.path);
    if (!(file.content instanceof Uint8Array)) {
      throw new SandboxConfigurationError("OpenSandbox secret file content must be bytes");
    }
    if (file.content.byteLength > SECRET_FILE_MAX_BYTES) {
      throw new SandboxConfigurationError(
        `OpenSandbox secret files are limited to ${SECRET_FILE_MAX_BYTES} bytes`,
      );
    }
    // One write per path at a time: parallel tool calls that use the same
    // `{{secretfile:…}}` reference must not replace each other's file.
    const earlier = this.secretFileWrites.get(target) ?? Promise.resolve();
    const write = earlier
      .catch(() => undefined)
      .then(() => this.putSecretFile(target, file.content));
    this.secretFileWrites.set(target, write);
    try {
      await write;
    } finally {
      if (this.secretFileWrites.get(target) === write) this.secretFileWrites.delete(target);
    }
  }

  private async putSecretFile(target: string, content: Uint8Array): Promise<void> {
    const provider = await this.ensureStarted();
    await this.ensurePrivateDirectory(provider, posix.dirname(target));
    const delivered = {
      digest: createHash("sha256").update(content).digest("hex"),
      size: content.byteLength,
    };
    if (await this.secretFileStillDelivered(provider, target, delivered)) return;
    this.deliveredSecretFiles.delete(target);
    const partial = `${target}.partial-${randomUUID()}`;
    try {
      await provider.files.writeFiles([
        { path: partial, data: content, mode: EXECD_PRIVATE_FILE_MODE },
      ]);
      const refused = await this.moveSecretFile(provider, partial, target, delivered.size);
      if (refused) {
        // execd refuses to rename over an existing file. The earlier file is
        // this attempt's own delivery of the same reference with other bytes
        // (a rotated value, a new one-time code): remove it, then rename.
        await provider.files.deleteFiles([target]);
        const again = await this.moveSecretFile(provider, partial, target, delivered.size);
        if (again) throw again;
      }
    } catch (error) {
      await provider.files.deleteFiles([partial]).catch(() => undefined);
      throw error;
    }
    await this.assertSecretFileConfined(provider, target);
    // A per-command env file is never written twice, so remembering it would
    // only push out the `{{secretfile:…}}` entries this cache is for.
    if (isSecretEnvFilePath(target)) return;
    if (this.deliveredSecretFiles.size >= DELIVERED_SECRET_FILES_MAX) {
      this.deliveredSecretFiles.delete(this.deliveredSecretFiles.keys().next().value!);
    }
    this.deliveredSecretFiles.set(target, delivered);
  }

  /** Rename the uploaded temporary file into place. Returns the move's error
   * when it failed with the temporary file still in place and a file already
   * at `target`, the only case in which execd refuses a rename, and null once
   * the file is in place. A failed move with nothing at `target` throws, so a
   * request that never reached execd cannot lead the caller to delete a file.
   * A failed move whose temporary file is gone was committed by execd with
   * its response lost: it counts as done when a file of the uploaded size is
   * at `target`, and throws otherwise. The target is never removed here, so a
   * lost response cannot delete the file it just put in place. */
  private async moveSecretFile(
    provider: ProviderSandbox,
    partial: string,
    target: string,
    size: number,
  ): Promise<unknown> {
    try {
      await provider.files.moveFiles([{ src: partial, dest: target }]);
      return null;
    } catch (error) {
      const placed = await fileInfoOrNull(provider, target);
      if (await fileInfoOrNull(provider, partial)) {
        if (placed?.type === "file") return error;
        throw error;
      }
      if (placed?.type === "file" && placed.size === size) return null;
      throw error;
    }
  }

  /** Create missing levels as 0700 and force the directory itself to 0700,
   * refusing any level that is not a directory (see
   * `redirectedSecretDirectory`). Each level is its own request: execd
   * applies a mode only to a directory it creates, and walks the entries of
   * one request in no fixed order. */
  private async ensurePrivateDirectory(
    provider: ProviderSandbox,
    directory: string,
  ): Promise<void> {
    const levels = privateDirectoryLevels(directory);
    const makePrivate = async () =>
      await provider.files.setPermissions([
        { path: directory, mode: EXECD_PRIVATE_DIRECTORY_MODE },
      ]);
    if (this.privateDirectories.has(directory)) {
      try {
        // Proves every level is still a directory before any byte is sent.
        const info = await provider.files.getFileInfo(levels);
        if (levels.every((level) => info[level]?.type === "directory")) {
          await makePrivate();
          return;
        }
      } catch {
        // A missing level: walk them below.
      }
      this.privateDirectories.delete(directory);
    }
    for (const level of levels) {
      let info = await fileInfoOrNull(provider, level);
      if (info === null) {
        await provider.files.createDirectories([
          level === posix.dirname(PRIVATE_ROOT)
            ? { path: level }
            : { path: level, mode: EXECD_PRIVATE_DIRECTORY_MODE },
        ]);
        info = await fileInfoOrNull(provider, level);
      }
      if (info?.type !== "directory") throw redirectedSecretDirectory(level);
    }
    await makePrivate();
    this.privateDirectories.add(directory);
  }

  /** After the rename: every level is still a directory and the target a
   * regular file. A level swapped for a link while the file was on its way
   * may have taken the bytes elsewhere; the file is removed through the same
   * path (which reaches wherever it landed) and the write fails. */
  private async assertSecretFileConfined(provider: ProviderSandbox, target: string): Promise<void> {
    const levels = privateDirectoryLevels(posix.dirname(target));
    let failure: unknown;
    try {
      const info = await provider.files.getFileInfo([...levels, target]);
      const redirected = levels.find((level) => info[level]?.type !== "directory");
      if (redirected === undefined && info[target]?.type === "file") return;
      failure =
        redirected === undefined
          ? new SandboxConfigurationError(
              "OpenSandbox secret file not written: the delivered file is not a regular file",
            )
          : redirectedSecretDirectory(redirected);
    } catch (error) {
      failure = error;
    }
    this.privateDirectories.delete(posix.dirname(target));
    await provider.files.deleteFiles([target]).catch(() => undefined);
    throw failure;
  }

  /** True when this session already put exactly these bytes at `target` and a
   * regular file of that size is still there. The file is then left in place,
   * so a command that is reading it never sees it missing or half-written.
   * A same-size edit by the sandbox's own commands is not detected. */
  private async secretFileStillDelivered(
    provider: ProviderSandbox,
    target: string,
    delivered: { digest: string; size: number },
  ): Promise<boolean> {
    const previous = this.deliveredSecretFiles.get(target);
    if (!previous || previous.digest !== delivered.digest || previous.size !== delivered.size) {
      return false;
    }
    try {
      const info = (await provider.files.getFileInfo([target]))[target];
      if (info?.type !== "file" || info.size !== delivered.size) return false;
      await provider.files.setPermissions([{ path: target, mode: EXECD_PRIVATE_FILE_MODE }]);
      return true;
    } catch {
      return false;
    }
  }

  async pathExists(path: string, runAs?: string): Promise<boolean> {
    assertRunAsUnsupported(runAs);
    const provider = await this.ensureStarted();
    const target = workspacePath(path, { allowPrivate: true });
    try {
      const info = await provider.files.getFileInfo([target]);
      return Boolean(info[target]);
    } catch (error) {
      if (isNotFound(error)) return false;
      throw error;
    }
  }

  async listDir(args: { path: string; runAs?: string }): Promise<SandboxDirectoryEntry[]> {
    assertRunAsUnsupported(args.runAs);
    const provider = await this.ensureStarted();
    const absolute = workspacePath(args.path);
    const absoluteOutput = args.path.trim().startsWith("/");
    const entries = await provider.files
      .listDirectory({
        path: absolute,
        depth: 1,
      })
      .catch((error) => this.rethrowFilesystemReadError(provider, error));
    return entries.map((entry) => {
      const entryPath = workspacePath(entry.path);
      return {
        name: posix.basename(entryPath),
        path: absoluteOutput
          ? entryPath
          : entryPath === WORKSPACE_ROOT
            ? ""
            : entryPath.slice(WORKSPACE_ROOT.length + 1),
        type: entry.type === "directory" ? "dir" : entry.type === "file" ? "file" : "other",
      };
    });
  }

  async viewImage(args: ViewImageArgs) {
    assertRunAsUnsupported(args.runAs);
    const bytes = await this.readFile({ path: args.path });
    return imageOutputFromBytes(args.path, bytes);
  }

  private async deletePath(path: string): Promise<void> {
    const provider = await this.ensureStarted();
    const target = workspacePath(path, { allowPrivate: true });
    const info = await provider.files.getFileInfo([target]);
    const entry = info[target];
    if (!entry) return;
    if (entry.type === "directory") await provider.files.deleteDirectories([target]);
    else await provider.files.deleteFiles([target]);
  }

  createEditor(runAs?: string): OpenSandboxEditor {
    assertRunAsUnsupported(runAs);
    const applyDiff = injectedApplyDiff;
    if (!applyDiff) {
      throw new Error(
        "opensandbox createEditor: applyDiff not injected (the runtime barrel must call setOpenSandboxApplyDiff before an agent turn binds the filesystem capability)",
      );
    }
    const readText = async (path: string): Promise<string> =>
      new TextDecoder().decode(await this.readFile({ path }));
    return {
      createFile: async (operation) => {
        if (await this.pathExists(operation.path)) {
          throw new Error(`opensandbox createFile: file already exists: ${operation.path}`);
        }
        await this.writeFile({
          path: operation.path,
          content: applyDiff("", operation.diff, "create"),
          createParents: true,
        });
        return {};
      },
      updateFile: async (operation) => {
        const next = applyDiff(await readText(operation.path), operation.diff);
        const destination = operation.moveTo ?? operation.path;
        await this.writeFile({
          path: destination,
          content: next,
          createParents: true,
        });
        if (operation.moveTo && operation.moveTo !== operation.path) {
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
      throw new SandboxUnsupportedFeatureError(
        "OpenSandbox v1 does not materialize named manifest groups.",
      );
    }
    if (entry.permissions === undefined) return;
    const provider = await this.ensureStarted();
    await provider.files.setPermissions([
      { path, mode: new Permissions(entry.permissions).toMode() & 0o777 },
    ]);
  }

  private async copyLocalDirectory(source: string, destination: string): Promise<void> {
    const stats = await lstat(source);
    if (stats.isSymbolicLink()) {
      throw new SandboxUnsupportedFeatureError(
        `OpenSandbox local_dir source contains a symbolic link: ${source}`,
      );
    }
    if (!stats.isDirectory()) {
      throw new SandboxConfigurationError(
        `OpenSandbox local_dir source is not a directory: ${source}`,
      );
    }
    const provider = await this.ensureStarted();
    await provider.files.createDirectories([{ path: destination }]);
    const entries = await readdir(source, { withFileTypes: true });
    for (const entry of entries) {
      const sourcePath = `${source.replace(/\/$/u, "")}/${entry.name}`;
      const destinationPath = posix.join(destination, entry.name);
      if (entry.isSymbolicLink()) {
        throw new SandboxUnsupportedFeatureError(
          `OpenSandbox local_dir source contains a symbolic link: ${sourcePath}`,
        );
      }
      if (entry.isDirectory()) {
        await this.copyLocalDirectory(sourcePath, destinationPath);
      } else if (entry.isFile()) {
        await provider.files.writeFiles([
          {
            path: destinationPath,
            data: new Uint8Array(await readLocalFile(sourcePath)),
          },
        ]);
      } else {
        throw new SandboxUnsupportedFeatureError(
          `OpenSandbox local_dir source contains an unsupported file type: ${sourcePath}`,
        );
      }
    }
  }

  private async materialize(path: string, entry: Entry): Promise<void> {
    const target = workspacePath(path);
    const provider = await this.ensureStarted();
    if (entry.type === "dir") {
      await provider.files.createDirectories([{ path: target }]);
      for (const [childPath, child] of Object.entries(entry.children ?? {})) {
        await this.materialize(posix.join(path, childPath), child);
      }
      await this.applyPermissions(target, entry);
      return;
    }
    if (entry.type === "file") {
      await provider.files.createDirectories([{ path: posix.dirname(target) }]);
      await provider.files.writeFiles([{ path: target, data: entry.content }]);
      await this.applyPermissions(target, entry);
      return;
    }
    if (entry.type === "local_file") {
      const stats = await lstat(entry.src);
      if (!stats.isFile() || stats.isSymbolicLink()) {
        throw new SandboxUnsupportedFeatureError(
          `OpenSandbox local_file source must be a regular non-symlink file: ${entry.src}`,
        );
      }
      await provider.files.createDirectories([{ path: posix.dirname(target) }]);
      await provider.files.writeFiles([
        { path: target, data: new Uint8Array(await readLocalFile(entry.src)) },
      ]);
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
          : `mv -- ${shellQuote(temp)} ${shellQuote(target)}`,
        subpath ? `rm -rf -- ${shellQuote(temp)}` : ":",
      ].join("\n");
      const result = await this.execToCompletion({
        cmd: script,
        maxOutputTokens: 2_000,
      });
      if (typeof result.exitCode !== "number" || result.exitCode !== 0) {
        throw new SandboxProviderError("OpenSandbox git repository materialization failed", {
          path,
          exitCode: result.exitCode ?? null,
        });
      }
      await this.applyPermissions(target, entry);
      return;
    }
    throw new SandboxUnsupportedFeatureError(
      `OpenSandbox v1 does not support manifest mount entry type "${entry.type}".`,
    );
  }

  async materializeEntry(args: MaterializeEntryArgs): Promise<void> {
    assertRunAsUnsupported(args.runAs);
    const logicalPath = logicalWorkspacePath(args.path);
    await this.materialize(logicalPath, args.entry);
    this.state.manifest = mergeManifestEntryDelta(this.state.manifest, logicalPath, args.entry);
  }

  async applyManifest(manifest: Manifest, runAs?: string): Promise<void> {
    assertRunAsUnsupported(runAs);
    await this.ensureInitialManifestMaterialized();
    if (manifest.root !== this.state.manifest.root) {
      throw new SandboxConfigurationError(
        `OpenSandbox manifest root must remain ${this.state.manifest.root}.`,
      );
    }
    if (
      manifest.users.length > 0 ||
      manifest.groups.length > 0 ||
      manifest.extraPathGrants.length > 0
    ) {
      throw new SandboxUnsupportedFeatureError(
        "OpenSandbox v1 does not support manifest users, groups, or host path grants.",
      );
    }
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

  /** Top-level globs this session's workspace archive leaves out beyond the
   * manifest's ephemeral paths. The workspace fingerprint reads the same list,
   * so what the archive skips and what verification covers never diverge. */
  workspaceArchiveExcludedGlobs(): readonly string[] {
    return WORKSPACE_RESTORE_SCRATCH_GLOBS;
  }

  async persistWorkspaceTar(): Promise<Uint8Array> {
    const archivePath = `${PRIVATE_ROOT}/capture-${randomUUID()}.tar`;
    // The same anchored, escaped exclusions as the workspace fingerprint, so
    // a restore of this tar verifies; the restore's own staging and backup
    // folders are top-level globs.
    const excludeArgs = workspaceTarExcludeArgs(
      [...this.state.manifest.ephemeralPersistencePaths()],
      this.workspaceArchiveExcludedGlobs(),
    );
    const script = String.raw`set -eu
mkdir -p ${shellQuote(PRIVATE_ROOT)}
cd ${shellQuote(WORKSPACE_ROOT)}
# Sockets (gpg-agent) and symlinks are normal in a live /workspace. GNU tar
# ignores sockets (exit 0) and --hard-dereference stores symlink targets as
# files. Fifos/devices are not portable archive members and can hang tar.
if find . -xdev -mindepth 1 \( -type p -o -type b -o -type c \) -print -quit | grep -q .; then
  printf 'workspace contains a non-portable fifo or device\n' >&2
  exit 65
fi
tar ${excludeArgs.join(" ")} --sort=name --mtime='@0' --owner=0 --group=0 --numeric-owner --hard-dereference --format=gnu -cf ${shellQuote(archivePath)} .`;
    try {
      const result = await this.execToCompletion({
        cmd: script,
        maxOutputTokens: 1_000,
      });
      if (result.exitCode !== 0) {
        throw new SandboxArchiveError("OpenSandbox workspace archive capture failed", {
          sandboxId: this.state.sandboxId,
          exitCode: result.exitCode ?? null,
        });
      }
      const bytes = await this.readFile({ path: archivePath });
      const limits = this.resolvedArchiveLimits();
      if (limits && limits.maxInputBytes !== null && bytes.byteLength > limits.maxInputBytes) {
        throw new SandboxArchiveError("OpenSandbox workspace archive exceeds maxInputBytes", {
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
      throw new SandboxArchiveError("OpenSandbox workspace archive exceeds maxInputBytes", {
        archiveBytes: bytes.byteLength,
        maxInputBytes: limits.maxInputBytes,
      });
    }
    const archivePath = `${PRIVATE_ROOT}/restore-${randomUUID()}.tar`;
    const stagingPath = `${WORKSPACE_ROOT}/${WORKSPACE_RESTORE_STAGING_PREFIX}${randomUUID()}`;
    const backupPath = `${WORKSPACE_ROOT}/${WORKSPACE_RESTORE_BACKUP_PREFIX}${randomUUID()}`;
    await this.writeFile({
      path: archivePath,
      content: bytes,
      createParents: true,
    });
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
      const result = await this.execToCompletion({
        cmd: command,
        maxOutputTokens: 2_000,
      });
      if (result.exitCode !== 0) {
        throw new SandboxArchiveError("OpenSandbox workspace archive restore failed", {
          sandboxId: this.state.sandboxId,
          exitCode: result.exitCode ?? null,
          stderr: result.stderr.slice(-1_000),
        });
      }
      this.state.workspaceReady = true;
    } finally {
      await this.deletePath(archivePath).catch(() => undefined);
      await this.deletePath(stagingPath).catch(() => undefined);
      await this.deletePath(backupPath).catch(() => undefined);
    }
  }

  async resolveExposedPort(port: number): Promise<ExposedPortEndpoint> {
    if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
      throw new SandboxExposedPortUnavailableError(`Invalid OpenSandbox port: ${port}`);
    }
    const signed = this.options.signedEndpoints === true;
    try {
      const endpoint = await withLifecycle(this.options, async (sandboxes) => {
        if (signed) {
          const expires =
            Math.floor(Date.now() / 1000) + (this.options.signedEndpointTtlSeconds ?? 600);
          return await sandboxes.getSignedEndpoint(this.state.sandboxId, port, expires);
        }
        return await sandboxes.getSandboxEndpoint(
          this.state.sandboxId,
          port,
          this.options.useServerProxy,
        );
      });
      const rewrite = channelBRewriteTarget(this.options);
      const resolved = recordExposedPortEndpoint(
        this.state,
        withOpenSandboxDesktopViewerPath(
          endpointToExposedPort(endpoint, rewrite.baseUrl, rewrite.rewriteToBaseUrl),
          port,
          signed,
        ),
        port,
      );
      const parsed = signed
        ? parseOpenSandboxSignedUriPath(typeof resolved.path === "string" ? resolved.path : "")
        : null;
      console.info("opensandbox channel-b resolve", {
        mode: signed ? "signed" : "server-proxy",
        sandboxId: this.state.sandboxId,
        port,
        expiresAtSeconds: parsed?.expiresAtSeconds ?? null,
        path:
          typeof resolved.path === "string" ? redactOpenSandboxSignedUriPath(resolved.path) : null,
      });
      if (signed) {
        recordSignedEndpointMetric(this.options.metrics, { outcome: "minted", port });
      }
      return resolved;
    } catch (error) {
      if (signed) {
        recordSignedEndpointMetric(this.options.metrics, { outcome: "mint_failed", port });
      }
      throw error;
    }
  }
}

/** noVNC on the OpenSandbox lifecycle proxy serves HTML at the port root
 * (`…/proxy/6080`). The RFB socket is `…/websockify`. Mint `vnc.html` so the
 * existing SDK `desktopSocketUrl` rewrite dials that socket. Signed URI-mode
 * ingress is a reverse proxy to the box port and does not need that HTML
 * viewer path. Modal/Daytona edges at `/` stay untouched. */
const OPENSANDBOX_DESKTOP_STREAM_PORT = 6080;

function channelBRewriteTarget(options: OpenSandboxClientOptions): {
  baseUrl: string;
  rewriteToBaseUrl: boolean;
} {
  if (options.signedEndpoints) {
    if (options.channelBPublicBaseUrl) {
      return { baseUrl: options.channelBPublicBaseUrl, rewriteToBaseUrl: true };
    }
    return { baseUrl: options.baseUrl, rewriteToBaseUrl: false };
  }
  return { baseUrl: options.baseUrl, rewriteToBaseUrl: options.useServerProxy };
}

function withOpenSandboxDesktopViewerPath(
  endpoint: ExposedPortEndpoint,
  port: number,
  signedEndpoints: boolean,
): ExposedPortEndpoint {
  if (signedEndpoints) return endpoint;
  if (port !== OPENSANDBOX_DESKTOP_STREAM_PORT) return endpoint;
  const rawPath =
    typeof endpoint.path === "string" && endpoint.path.length > 0 ? endpoint.path : "/";
  const prefix = (rawPath.startsWith("/") ? rawPath : `/${rawPath}`).replace(/\/+$/u, "");
  if (prefix.length === 0) return endpoint;
  if (/\/vnc(_lite)?\.html$/u.test(prefix) || prefix.endsWith("/websockify")) {
    return endpoint;
  }
  const path = `${prefix}/vnc.html`;
  const url =
    typeof endpoint.url === "string" && endpoint.url.length > 0
      ? `${endpoint.url.replace(/\/+$/u, "")}/vnc.html`
      : endpoint.url;
  return { ...endpoint, path, ...(url ? { url } : {}) };
}

function endpointToExposedPort(
  endpoint: Endpoint,
  baseUrl: string,
  rewriteToBaseUrl: boolean,
): ExposedPortEndpoint {
  const base = new URL(baseUrl);
  const reported = new URL(`${base.protocol}//${endpoint.endpoint}`);
  // Channel B is browser → provider-tunnel direct. When we use the lifecycle
  // server proxy, rewrite the advertised host to the configured base URL so a
  // local port-forward (or in-cluster DNS) is what the viewer actually opens.
  const url = rewriteToBaseUrl ? new URL(`${reported.pathname}${reported.search}`, base) : reported;
  const tls = url.protocol === "https:" || url.protocol === "wss:";
  return {
    host: url.hostname,
    port: url.port ? Number(url.port) : tls ? 443 : 80,
    tls,
    ...(url.pathname && url.pathname !== "/" ? { path: url.pathname } : {}),
    ...(url.search.length > 1 ? { query: url.search.slice(1) } : {}),
    protocol: url.protocol.replace(/:$/u, ""),
    url: url.toString(),
    ...(endpoint.headers ? { headers: { ...endpoint.headers } } : {}),
  };
}

export class OpenSandboxClient {
  readonly backendId = "opensandbox" as const;
  readonly supportsDefaultOptions = false;
  private readonly options: OpenSandboxClientOptions;

  constructor(options: OpenSandboxClientOptions) {
    this.options = {
      ...options,
      baseUrl: canonicalBaseUrl(options.baseUrl),
      environment: { ...(options.environment ?? {}) },
      exposedPorts: normalizeConfiguredPorts(options.exposedPorts),
      resourceLimits: { ...options.resourceLimits },
      resourceRequests: { ...options.resourceRequests },
    };
  }

  async create(
    args?: SandboxClientCreateArgs,
    manifestOptions?: Record<string, unknown>,
  ): Promise<OpenSandboxSession> {
    const normalized = normalizeSandboxClientCreateArgs(args as never, manifestOptions);
    assertNoSnapshot(normalized);
    const manifest = normalized.manifest;
    if (manifest.root !== WORKSPACE_ROOT) {
      throw new SandboxConfigurationError(`OpenSandbox manifest root must be ${WORKSPACE_ROOT}.`);
    }
    if (
      manifest.users.length > 0 ||
      manifest.groups.length > 0 ||
      manifest.extraPathGrants.length > 0
    ) {
      throw new SandboxUnsupportedFeatureError(
        "OpenSandbox v1 does not support manifest users, groups, or host path grants.",
      );
    }
    const environment = {
      ...(this.options.environment ?? {}),
      ...(await manifest.resolveEnvironment()),
    };
    const created = await withLifecycle(
      this.options,
      async (sandboxes) => await sandboxes.createSandbox(createRequest(this.options, environment)),
    );
    const state: OpenSandboxSessionState = {
      stateVersion: OPENSANDBOX_STATE_VERSION,
      sandboxId: created.id,
      manifest,
      environment,
      image: this.options.image,
      poolRef: this.options.poolRef ?? null,
      providerBindingHash: providerBindingHash(this.options.baseUrl),
      workspacePersistence: "tar",
      configuredExposedPorts: normalizeConfiguredPorts(this.options.exposedPorts),
      workspaceReady: false,
      expiresAt: created.expiresAt?.toISOString() ?? null,
    };
    return new OpenSandboxSession({
      state,
      options: this.options,
      ...(normalized.archiveLimits !== undefined
        ? { archiveLimits: normalized.archiveLimits }
        : {}),
    });
  }

  async resume(
    state: OpenSandboxSessionState,
    options: SandboxClientResumeOptions = {},
  ): Promise<OpenSandboxSession> {
    return await this.resumeExact(state, options);
  }

  async resumeExact(
    state: OpenSandboxSessionState,
    options: SandboxClientResumeOptions = {},
  ): Promise<OpenSandboxSession> {
    assertStateBoundToProvider(state, this.options);
    try {
      await withLifecycle(this.options, async (sandboxes) => {
        const info = await sandboxes.getSandbox(state.sandboxId);
        assertSupportedProviderState(info, state.sandboxId);
      });
    } catch (error) {
      if (error instanceof SandboxExactResumeInstanceUnavailableError || isNotFound(error)) {
        throw new SandboxExactResumeInstanceUnavailableError("opensandbox", state.sandboxId);
      }
      throw error;
    }
    return new OpenSandboxSession({
      state,
      options: this.options,
      ...(options.archiveLimits !== undefined ? { archiveLimits: options.archiveLimits } : {}),
    });
  }

  async delete(state: OpenSandboxSessionState): Promise<void> {
    assertStateBoundToProvider(state, this.options);
    try {
      await withLifecycle(this.options, async (sandboxes) => {
        await sandboxes.deleteSandbox(state.sandboxId);
      });
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }

  async renewExpiration(sandboxId: string): Promise<string> {
    const expiresAt = new Date(Date.now() + this.options.ttlSeconds * 1000).toISOString();
    const response = await withLifecycle(
      this.options,
      async (sandboxes) => await sandboxes.renewSandboxExpiration(sandboxId, { expiresAt }),
    );
    return response.expiresAt?.toISOString() ?? expiresAt;
  }

  async canPersistOwnedSessionState(): Promise<boolean> {
    return true;
  }

  async canReusePreservedOwnedSession(): Promise<boolean> {
    return false;
  }

  async serializeSessionState(state: OpenSandboxSessionState): Promise<Record<string, unknown>> {
    assertStateBoundToProvider(state, this.options);
    return {
      stateVersion: OPENSANDBOX_STATE_VERSION,
      sandboxId: state.sandboxId,
      manifest: serializeManifestRecord(state.manifest),
      environment: serializeRuntimeEnvironmentForPersistence(state.manifest, state.environment),
      image: state.image,
      poolRef: state.poolRef,
      providerBindingHash: state.providerBindingHash,
      workspacePersistence: "tar",
      configuredExposedPorts: [...state.configuredExposedPorts],
      workspaceReady: state.workspaceReady,
      expiresAt: state.expiresAt,
      ...(this.options.signedEndpoints
        ? {}
        : state.exposedPorts
          ? { exposedPorts: structuredClone(state.exposedPorts) }
          : {}),
    };
  }

  async deserializeSessionState(value: Record<string, unknown>): Promise<OpenSandboxSessionState> {
    if (value.stateVersion !== OPENSANDBOX_STATE_VERSION) {
      throw new SandboxConfigError(
        "opensandbox",
        `unsupported persisted OpenSandbox state version: ${String(value.stateVersion)}`,
      );
    }
    const manifest = deserializeManifest(
      value.manifest && typeof value.manifest === "object" && !Array.isArray(value.manifest)
        ? (value.manifest as Record<string, unknown>)
        : undefined,
    );
    if (manifest.root !== WORKSPACE_ROOT) {
      throw new SandboxConfigError(
        "opensandbox",
        `persisted manifest root must be ${WORKSPACE_ROOT}`,
      );
    }
    const state: OpenSandboxSessionState = {
      stateVersion: OPENSANDBOX_STATE_VERSION,
      sandboxId: parseStateString(value.sandboxId, "sandboxId"),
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
      image: parseStateString(value.image, "image"),
      poolRef: parseOptionalString(value.poolRef, "poolRef"),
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
      expiresAt: parseOptionalString(value.expiresAt, "expiresAt"),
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
