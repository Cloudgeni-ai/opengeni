// Provider-agnostic structured sandbox services, called API-direct.
//
// THE NON-PIXEL SURFACE: file tree + read/write (the Pierre tree), git
// status/diff hunks (the Pierre diff), and a terminal exec + interactive PTY.
// Served client -> API -> box IN-PROCESS: the API resumes the box by id, builds
// ONE service around the live `session` handle for the call's lifetime, runs the
// op, returns inline JSON, and drops the handle. There is NO ownership/singleton
// here — the live handle is whatever the caller resumed; it is non-owned and
// dropped when the call returns. The same module is importable by the worker's
// agent turn for the fs.changed side effect it produces in-process.
//
// Built on `session.exec(args): Promise<SandboxExecResult>`, which
// returns RAW {stdout,stderr,exitCode} on the agents-core local/docker sessions
// (and Modal/the extensions providers expose the equivalent). `execCommand`
// returns a BANNER-DECORATED string (formatExecResponse). Structured reads use
// it only with bounded, explicit framing and strip the banner before parsing;
// raw `exec` remains preferred. `readFile` returns string|Uint8Array
// (binary-safe). Writes go
// through `exec` (a base64 heredoc — raw + binary capable, unlike createEditor's
// apply-patch-only path which cannot do binary, C4), falling back to
// `createEditor` for text when `exec` is absent.

import { createHash } from "node:crypto";
import { gitCommandCapture } from "./git-command-capture";
import {
  GIT_UNTRACKED_CAPTURE_FRAME,
  CAPTURE_STATUS_EXTRA_MAX_BYTES,
  newPrivateGitIndexName,
  captureStatusCommand,
  parseCaptureStatus,
  parsePrivateGitIndexClose,
  privateGitIndexCloseCommand,
  privateGitIndexEnvironment,
  untrackedSnapshotReaderInvocation,
  type PrivateGitIndexLocation,
  type PrivateGitIndexReport,
  type PrivateGitIndexSkipReason,
} from "./git-capture-reads";
import { confinedFileReadCommand, parseConfinedFileRead } from "./confined-file-read";
import { constants as zlibConstants, createGunzip } from "node:zlib";
import type {
  FileSystemRouteIdentity,
  FsChangedPayload,
  FsDeleteRequest,
  FsDeleteResponse,
  FsListRequest,
  FsListResponse,
  FsMkdirRequest,
  FsMkdirResponse,
  FsMoveRequest,
  FsMoveResponse,
  FsReadRequest,
  FsReadResponse,
  FsTreeNode,
  FsWriteRequest,
  FsWriteResponse,
  GitChangedPayload,
  GitCommit,
  GitDiffHunk,
  GitDiffRequest,
  GitDiffResponse,
  GitFileDiff,
  GitFileStatus,
  GitFileStatusCode,
  GitLogRequest,
  GitLogResponse,
  GitShowRequest,
  GitShowResponse,
  GitStatusRequest,
  GitStatusResponse,
  PtyCloseRequest,
  PtyOpenRequest,
  PtyOpenResponse,
  PtyResizeRequest,
  PtyWriteRequest,
  SessionEventType,
  SessionStructuredCapabilities,
  TerminalExecRequest,
  TerminalExecResponse,
} from "@opengeni/contracts";
import { CODE_SEARCH_CREDENTIAL_DIRS } from "@opengeni/contracts/code-search";
import { MAC_FOLDERS_ALLOWED_ENV } from "@opengeni/sdk/this-computer";
import type { ProviderCommandSession } from "./provider-command-session";
import type { RemoteOperationObservation } from "./op-correlation";
import {
  connectedMachinePathWithinRoot,
  connectedMachineWorkspaceRootsEqual,
  isConnectedMachineAbsolutePath,
  isWindowsConnectedMachinePath,
  relativeConnectedMachinePath,
  resolveConnectedMachinePath,
} from "./selfhosted/workspace-path";
import { ModalProcessObservationUnavailableError } from "./errors";
import {
  executeSynchronousCommand,
  SynchronousCommandOutcomeUnknownError,
  type SynchronousCommandResult,
  type SynchronousCommandPage,
} from "./synchronous-command";
import {
  isRoutingMutationOutcomeUnknownError,
  isRoutingMutationOutputRejectedError,
} from "./routing/routing-session";
import {
  directoryCheckFragment,
  directoryCreateFragment,
  fileCheckFragment,
  filePutFragment,
  parseWriteFilesOutput,
  quotedByteLength,
  WRITE_FILES_COMMAND_MAX_BYTES,
  writeFilesPrelude,
  writeFilesScript,
  type WriteFilesOutput,
  type WriteFilesScriptDirectory,
  type WriteFilesScriptFile,
} from "./write-files-script";
import {
  hasTypedExecHandleLoss,
  isExecSessionLostBanner,
  parseExecBannerExitCode,
  parseExecBannerSessionId,
} from "./exec-banner";
import {
  createTurnToolCancellationController,
  TurnSandboxCommandCancelledError,
} from "./turn-tool-cancellation";
import { SelfhostedControlError } from "./selfhosted/control-rpc";
import {
  WORKSPACE_TRANSFER_ROOT,
  meteredBytesExpression,
  meteredCopyStage,
  parseWorkspaceTransferMeta,
  parseWorkspaceTransferPoll,
  type WorkspaceTransferState,
  workspaceTransferDirectory,
  workspaceTransferFrame,
  workspaceTransferJobScript,
  workspaceTransferLaunchSteps,
  workspaceTransferPollScript,
  workspaceTransferRemoveScript,
  workspaceImportReceiptLine,
  FILE_FINGERPRINT_FUNCTION,
} from "./workspace-transfer-job";

export {
  isExecSessionLostBanner,
  parseExecBannerExitCode,
  parseExecBannerSessionId,
} from "./exec-banner";

// ── The minimal session surface Channel A consumes (a structural subset of the
// SDK's SandboxSession, all optional — capability-probed before use). ─────────
export type ChannelAExecResult = {
  output?: string;
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  sessionId?: number;
  /** A Connected Machine or compute exec that yielded into durable custody
   * (a session background command, or an internal job's record). */
  backgroundCommandId?: string;
  wallTimeSeconds?: number;
};
export type ChannelAExecArgs = {
  cmd: string;
  workdir?: string | undefined;
  shell?: string | undefined;
  login?: boolean | undefined;
  tty?: boolean | undefined;
  yieldTimeMs?: number | undefined;
  maxOutputTokens?: number | undefined;
  runAs?: string | undefined;
};
export type ChannelAEditor = {
  createFile?(op: unknown): Promise<unknown>;
  updateFile?(op: unknown): Promise<unknown>;
  deleteFile?(op: unknown): Promise<unknown>;
};
export type ChannelASession = ProviderCommandSession & {
  /** Trusted native SDK stream capture; never inferred from presentation text. */
  getSynchronousCommandOutput?(result: unknown): SynchronousCommandPage | null;
  /** Commit a provider output page only after durable capture succeeds. */
  acknowledgeCommandOutput?(result: string): Promise<void>;
  exec?(args: ChannelAExecArgs): Promise<ChannelAExecResult>;
  /** Internal only. Start a job that outlives its request (a workspace file
   * transfer) as a retained process that is not a model-visible background
   * command. Routing sessions retain it under its own process holder, and
   * Connected Machine and compute sessions under internal custody; the
   * reconciler settles either. Only a raw managed provider session lacks it,
   * and its native exec yields by itself. */
  execRetainedJob?(
    args: ChannelAExecArgs,
    options?: WorkspaceTransferJobOptions,
  ): Promise<ChannelAExecResult>;
  /** Internal control-plane read. Routing sessions can bypass mutation
   * admission without leaking private marker fields into provider arguments. */
  execReadOnly?(
    args: ChannelAExecArgs,
    runner?: SynchronousCommandRunner,
  ): Promise<ChannelAExecResult>;
  /** Internal only. Promote/capture the raw start receipt before observing the
   * same retained process; never force public shell or PTY calls to finish. */
  execSynchronous?(
    args: ChannelAExecArgs,
    runner?: SynchronousCommandRunner,
  ): Promise<SynchronousCommandResult>;
  /** Observe an exact remote op without starting it or acknowledging its output. */
  observeExecCommand?(opId: string): Promise<RemoteOperationObservation>;
  execCommand?(args: ChannelAExecArgs): Promise<string>;
  readFile?(args: {
    path: string;
    runAs?: string;
    maxBytes?: number;
  }): Promise<string | Uint8Array>;
  writeFile?(args: {
    path: string;
    content: string | Uint8Array;
    createParents?: boolean;
    runAs?: string;
  }): Promise<unknown>;
  /** Narrow control-plane staging outside /workspace. Routing sessions forward
   * this without advancing the workspace mutation generation. */
  writePlacementPrivate?(args: {
    path: string;
    content: string | Uint8Array;
    createParents?: boolean;
    runAs?: string;
  }): Promise<unknown>;
  deletePlacementPrivate?(path: string, runAs?: string): Promise<void>;
  /** Routing-only composite. Resolves one backend and keeps private staging,
   * exact-byte import, and cleanup on that backend under one mutation fence. */
  importWorkspaceFileOnResolvedBackend?(
    input: ChannelARoutedWorkspaceImportRequest,
  ): Promise<WorkspaceFileImportReceipt | WorkspaceTransferRunning>;
  /** Routing-only composite for one logical attachment envelope. Every exact
   * import stays on one resolved backend under one mutation settlement. */
  importWorkspaceFilesOnResolvedBackend?(
    input: ChannelARoutedWorkspaceImportBatchRequest,
  ): Promise<readonly WorkspaceFileImportReceipt[]>;
  /** Routing-only read-only composite. Exact replay inspection stays on one
   * resolved backend and never crosses workspace mutation admission. */
  inspectWorkspaceFilesOnResolvedBackend?(
    input: ChannelARoutedWorkspaceImportBatchRequest,
  ): Promise<readonly WorkspaceFileImportReceipt[] | null>;
  writeStdin?(args: {
    sessionId: number;
    chars?: string;
    yieldTimeMs?: number;
    maxOutputTokens?: number;
    signal?: AbortSignal;
  }): Promise<string>;
  writeStdinForProcessMutation?(args: {
    sessionId: number;
    chars?: string;
    yieldTimeMs?: number;
    maxOutputTokens?: number;
  }): Promise<string>;
  writeStdinForProcessControl?(args: {
    sessionId: number;
    chars?: string;
    yieldTimeMs?: number;
    maxOutputTokens?: number;
    signal?: AbortSignal;
  }): Promise<string>;
  cancelExecCommand?(opId: string): Promise<boolean>;
  commandCancellationTransport?(): Promise<"remote_operation" | "shell_session">;
  hasRetainedProcess?(providerSessionId: number): boolean;
  /** Cleanup only: forget the local route after exact durable terminal proof. */
  reconcileRetainedProcess?(providerSessionId: number): Promise<boolean>;
  retainedProcessHasTypedHandleLoss?(providerSessionId: number): boolean;
  execCommandForProcessControl?(providerSessionId: number, args: ChannelAExecArgs): Promise<string>;
  createEditor?(runAs?: string): ChannelAEditor;
  supportsPty?(): boolean;
  /** Provider-native directory listing. Channel A uses this for depth-1 Files
   *  trees when present so a slow exec data plane cannot stall the dock. */
  listDir?(
    args: {
      path: string;
      runAs?: string;
    },
    runner?: SynchronousCommandRunner,
  ): Promise<Array<{ name: string; path: string; type: "file" | "dir" | "other" }>>;
};

export type SynchronousCommandRunner = (
  session: ChannelASession,
  args: ChannelAExecArgs,
) => Promise<SynchronousCommandResult>;

export type WorkspaceFileImportRequest = {
  operationId: string;
  destinationPath: string;
  overwrite: boolean;
  /** True only for the request that durably crossed the save dispatch fence. */
  mayReplaceExisting: boolean;
  /** Build missing destination directories inside the exact import operation. */
  createParents?: boolean;
  sizeBytes: number;
  sha256: string;
  source: {
    url: string;
    expiresAt: string;
  };
};

export type WorkspaceFileImportReceipt = {
  destinationPath: string;
  sizeBytes: number;
  sha256: string;
  replayed: boolean;
  revision: number;
};

/** Size and SHA-256 of one workspace file, computed where the file lives. */
export type WorkspaceFileDigest = {
  path: string;
  sizeBytes: number;
  sha256: string;
};

/** A digest still being read (with the bytes read so far, and the file's size
 * once known), or the finished digest with the file's fingerprint (size,
 * inode, modification and change time) from when it was read. */
export type WorkspaceFileDigestStep =
  | { state: "running"; transferredBytes: number; sizeBytes: number | null }
  | { state: "completed"; digest: WorkspaceFileDigest & { fingerprint: string } };

/** How a file operation resolves its path. `workspace` (the default) keeps the
 * service's own path scope. `shell` resolves a path the way the session's shell
 * does, absolute as given and relative from the workspace root, and reaches it
 * with the shell's own access, so any file that shell can read is readable.
 * Only a caller that can run that shell asks for it. */
export type SandboxFilePathScope = "workspace" | "shell";
export type SandboxFilePathOptions = { pathScope?: SandboxFilePathScope };

/** Upload one exact workspace file to a signed PUT URL from the box itself, so
 * its bytes never cross the control plane. The file must still have `sizeBytes`
 * and `sha256` before and after the upload. */
export type WorkspaceFileExportRequest = {
  path: string;
  sizeBytes: number;
  sha256: string;
  /** One signed PUT, or signed parts covering the file in order (an object
   * larger than one PUT accepts, or one a failed part can resume). */
  upload:
    | {
        url: string;
        requiredHeaders: Readonly<Record<string, string>>;
        expiresAt: string;
      }
    | {
        parts: readonly {
          partNumber: number;
          offset: number;
          sizeBytes: number;
          url: string;
          requiredHeaders: Readonly<Record<string, string>>;
        }[];
        expiresAt: string;
      };
};

export type ChannelARoutedWorkspaceImportRequest = {
  request: WorkspaceFileImportRequest;
  workspaceRoot: string;
  revision: number;
  runAs?: string;
} & WorkspaceFileImportOptions;

/** How a caller follows an import. See
 * {@link SandboxChannelAService.beginWorkspaceFileImport}. */
export type WorkspaceFileImportOptions = {
  /** Return `running` once this passes instead of waiting for the end. */
  waitMs?: number;
  /** Keep the finished job (its receipt) after reading it, until the caller
   * has recorded the result and calls `finishWorkspaceFileImport`. */
  keepResult?: boolean;
  /** Whether the caller already recorded this import's result (for example
   * from the job's receipt, by the reconciler), checked when its job is
   * gone, before the destination is checked again. */
  alreadySaved?: () => Promise<boolean>;
};

/** A file transfer that is still moving, with the bytes moved so far. */
export type WorkspaceTransferRunning = {
  state: "running";
  transferredBytes: number;
  sizeBytes: number;
};

/** What the custody of a workspace transfer job records about it. */
export type WorkspaceTransferJobOptions = {
  /** An import's partial file in the workspace (an absolute path in the
   * box). Losing the box's private directory loses the job's own record of
   * it, so the reconciler that settles the job removes it from this one. */
  transferPartialPath?: string;
};

export type WorkspaceFileImportStep =
  | { state: "completed"; receipt: WorkspaceFileImportReceipt }
  | WorkspaceTransferRunning;

export type WorkspaceFileExportStep =
  | { state: "completed"; digest: WorkspaceFileDigest }
  | WorkspaceTransferRunning;

export type ChannelARoutedWorkspaceImportBatchRequest = {
  requests: readonly WorkspaceFileImportRequest[];
  workspaceRoot: string;
  revision: number;
  runAs?: string;
};

/** Create a directory's missing files without replacing anything. */
export type FsWriteFilesRequest = {
  /** Workspace-relative directory; created with its parents when missing. */
  directory: string;
  /** Paths are relative to `directory`. */
  files: readonly { path: string; content: string; encoding?: "utf8" | "base64" }[];
  route?: FileSystemRouteIdentity;
};

export type FsWriteFilesResponse = {
  directory: string;
  /** Request paths this call created, in request order. */
  written: string[];
  /** Request paths that already held exactly these bytes. */
  unchanged: string[];
  /** Whether this call created `directory` itself. */
  createdDirectory: boolean;
  revision: number;
};

// ── Errors mapped to HTTP status at the route. ───────────────────────────────
export class ChannelAValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChannelAValidationError";
  }
}
/** The requested path itself is a symbolic link, which the confined file API
 * refuses because it cannot prove the target stays inside the workspace. */
export class ChannelASymlinkPathError extends ChannelAValidationError {}
/** A structurally valid Channel-A request could not be completed because the
 * sandbox/provider control plane was temporarily unavailable. Callers may retry
 * this class; it must never be presented as a bad user path. */
export class ChannelAUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChannelAUnavailableError";
  }
}
/** A file transfer job is gone (`absent`) or was lost: its sandbox restarted
 * or its process ended before it finished. A caller that joined a running
 * job checks whether another request already made the result durable before
 * it reports this, since only then is it certain that nothing was saved. */
export class WorkspaceTransferGoneError extends ChannelAUnavailableError {
  constructor(readonly found: "absent" | "lost") {
    super(WORKSPACE_TRANSFER_LOST_MESSAGE);
    this.name = "WorkspaceTransferGoneError";
  }
}
export class ChannelAConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChannelAConflictError";
  }
}
/** A caller used a filesystem identity negotiated for a different active route
 * or effective root. This is retryable after refreshing capabilities; it must
 * never be downgraded to a bad-path response. */
export class ChannelAFileSystemRouteChangedError extends Error {
  readonly retryable = true;

  constructor(
    public readonly expected: FileSystemRouteIdentity,
    public readonly actual: FileSystemRouteIdentity,
  ) {
    super("filesystem route changed; refresh capabilities and retry");
    this.name = "ChannelAFileSystemRouteChangedError";
  }
}
export class ChannelANotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChannelANotFoundError";
  }
}
export class ChannelAUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChannelAUnsupportedError";
  }
}

/** A logical batch failed after at least one exact workspace mutation was
 * already known to have committed. Callers must settle the physical mutation
 * as applied and must not automatically retry the complete batch. */
export class ChannelAPartialMutationError extends Error {
  readonly retryable = false;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ChannelAPartialMutationError";
  }
}

export type ChannelAEmitter = (
  events: { type: SessionEventType; payload: unknown }[],
) => Promise<void>;

export type SandboxChannelAServiceOptions = {
  session: ChannelASession;
  /** Worker lifecycle registration/cancellation, without model background adoption. */
  commandRunner?: SynchronousCommandRunner;
  /** Stop admitting new Git reads; already-started reads retain collection/cleanup ownership. */
  signal?: AbortSignal;
  /** The owning direct request gave up on this operation (provider-failure
   * budget or deadline). Terminal cleanup loops stop retrying instead of
   * waiting for exit proof, and leave the command to durable reconciliation. */
  abandonSignal?: AbortSignal;
  /** Ask the owning direct request for at least this much more time before
   * its hard deadline. Called before a step whose own bound is longer, such
   * as a large file transfer. */
  extendDeadline?: (minimumRemainingMs: number) => void;
  /** A workspace file transfer that moves less than a byte a second for this
   * long fails as stalled. Defaults to two minutes; there is no total limit. */
  transferStallSeconds?: number;
  /** How long a transfer tries to reach storage before it gives up (tests
   * shorten it). Defaults to {@link WORKSPACE_TRANSFER_CONNECT_TIMEOUT_SECONDS}. */
  transferConnectSeconds?: number;
  /** How long starting a transfer job waits before the job carries on in the
   * background. Defaults to ten seconds; tests shorten it. */
  transferLaunchYieldMs?: number;
  // Canonical filesystem root advertised by the selected target. Relative paths
  // resolve beneath it; already-canonical absolute paths stay byte-for-byte paths
  // after validation against the operation's path scope.
  workspaceRoot?: string;
  // Connected Machine providers already resolve relative paths against their
  // exact host root. Keep provider commands relative while preserving the
  // canonical host-native root as the public FileSystem namespace.
  providerPathMode?: "canonical" | "workspace-relative";
  // Selected Connected Machines can read host-absolute paths outside their cwd.
  // This is server-derived; managed providers retain workspace confinement.
  fileReadScope?: "workspace" | "machine";
  // The lease epoch the box was resumed under (paired with `revision` for cache
  // invalidation — H3). 0 when ownership is off / no lease.
  leaseEpoch?: number;
  // The starting FS revision (monotonic; the caller may seed it from a prior
  // value so it doesn't reset to 0 mid-session — H3). Defaults to 0.
  revision?: number;
  // A1 emitter — appendAndPublishEvents bound to the caller's db+bus. Optional:
  // a pure read (fsList/fsRead/gitDiff) needs no emitter; only the mutating /
  // PTY paths emit. When absent the notification is silently skipped.
  emit?: ChannelAEmitter;
  // runAs is omitted unless the backend supports it (modal/daytona/cloudflare);
  // e2b/runloop/blaxel/vercel throw on runAs (SDK survey). Default off — the
  // local/docker test backends are single-user.
  runAs?: string;
  /** Which reader captures untracked files. `auto` (default) uses the
   * single-process reader where the runtime interpreter runs and the portable
   * shell loop elsewhere; `shell` always uses the shell loop (tests). */
  untrackedSnapshotReader?: "auto" | "shell";
};

export const REPOSITORY_DISCOVERY_LIMIT = 256;
export type RepositoryDiscoveryDegradedReason =
  | "command_failed"
  | "command_timed_out"
  | "result_limit_exceeded";
export type RepositoryDiscoveryResult = {
  repos: string[];
  complete: boolean;
  degradedReason: RepositoryDiscoveryDegradedReason | null;
  /** Box load when discovery started, when requested and readable. */
  hostPressure?: HostPressure | null;
};

/** Content-free box load: Linux pressure stall averages (percent of time),
 * available memory and load averages. Absent fields were not readable (for
 * example on macOS or where /proc/pressure is not exposed). */
export type HostPressure = {
  cpuSome10?: number;
  cpuSome60?: number;
  ioSome10?: number;
  ioSome60?: number;
  ioFull10?: number;
  memorySome10?: number;
  memoryFull10?: number;
  memAvailableMiB?: number;
  load1?: number;
  load5?: number;
  cpus?: number;
};

/** A repository's private, refreshed copy of its index for one capture read,
 * issued by {@link SandboxChannelAService.gitCaptureStatus}. */
export type PrivateGitIndex = { readonly location: PrivateGitIndexLocation };
/** The capture's status of one repository. `index` says which index status
 * read: the user's (no other Git process held its lock), a private copy (the
 * diffs must then use `privateIndex` and close it), or why no copy was made
 * while the lock was held. */
export type GitCaptureStatusResult = {
  status: GitStatusResponse;
  privateIndex: PrivateGitIndex | null;
  index: "private" | "user" | PrivateGitIndexSkipReason;
  report: PrivateGitIndexReport | null;
};
export type { PrivateGitIndexReport, PrivateGitIndexSkipReason };
/** Options for one capture read of a repository. */
export type GitCaptureReadOptions = { privateIndex?: PrivateGitIndex | null };

const REPOSITORY_DISCOVERY_TRUNCATED_SENTINEL = "__OPENGENI_REPOSITORY_DISCOVERY_TRUNCATED__";

/** Raw ripgrep stdout kept on the box before encoding. */
export const CODE_SEARCH_RG_MAX_BYTES = 64 * 1024 * 1024;
// Providers retain about 1 MiB per output stream. Like Git capture, compressed
// ripgrep output travels as 512 KiB chunks (~683 KiB base64) with room to spare.
const CODE_SEARCH_RG_CHUNK_BYTES = 512 * 1024;
/** How long starting a transfer job waits before the job carries on as a
 * retained background process. Longer than the launch's check of a lost
 * earlier job (one heartbeat), so the launch has printed whether it started
 * or joined a job by then; a small transfer may finish at once. Every caller
 * waits longer than this for a transfer anyway. */
const WORKSPACE_TRANSFER_LAUNCH_YIELD_MS = 10_000;
/** How long one check of a running transfer waits in the box for its end. */
const WORKSPACE_TRANSFER_POLL_SECONDS = 15;
/** What a transfer that moved nothing for `stallSeconds` (the configured
 * stall time) and was ended reports. */
export function workspaceTransferStalledMessage(stallSeconds: number): string {
  const minutes = stallSeconds / 60;
  const span = Number.isInteger(minutes)
    ? `${minutes} minute${minutes === 1 ? "" : "s"}`
    : `${stallSeconds} second${stallSeconds === 1 ? "" : "s"}`;
  return `The file transfer in the sandbox moved no data for ${span} and was ended; nothing was saved. Try again.`;
}
/** How long the sandbox tries to reach storage before a file transfer gives
 * up (curl's connect timeout). */
export const WORKSPACE_TRANSFER_CONNECT_TIMEOUT_SECONDS = 30;
/** The failure of a transfer whose sandbox never reached storage. */
export function workspaceTransferUnreachableMessage(
  connectSeconds: number = WORKSPACE_TRANSFER_CONNECT_TIMEOUT_SECONDS,
): string {
  return `The sandbox could not reach storage within ${connectSeconds} second${connectSeconds === 1 ? "" : "s"}, so the file transfer was ended; nothing was saved. Try again.`;
}
export const WORKSPACE_TRANSFER_LOST_MESSAGE =
  "The file transfer in the sandbox stopped before it finished, because the sandbox restarted or the transfer's process ended; nothing was saved. Try again.";
/** Time a direct request keeps after a file transfer's own limit, for its
 * verification and cleanup. */
export const WORKSPACE_TRANSFER_DEADLINE_MARGIN_MS = 2 * 60_000;
const CODE_SEARCH_RG_FRAME_CHARS = 768 * 1024;
/** Compressed bytes fetched per call at most; the rest is reported as a cut. */
const CODE_SEARCH_RG_MAX_TRANSFER_BYTES = 8 * 1024 * 1024;
const CODE_SEARCH_RG_TOKEN = /^opengeni-code-search\.[A-Za-z0-9]+$/;
const CODE_SEARCH_RG_BEGIN = "__OPENGENI_CODE_SEARCH_RG_BEGIN__";
const CODE_SEARCH_RG_END = "__OPENGENI_CODE_SEARCH_RG_END__";
// Search: status:timedOut:compressedSize:token:rawSize:stored. A box without
// ripgrep sends only `127:0`, and a chunk fetch sends `0:0:0:-` or `0:0:0:missing`.
const CODE_SEARCH_RG_TRAILER = new RegExp(
  `${CODE_SEARCH_RG_END}(\\d+):([01])(?::(\\d+):([A-Za-z0-9._-]+)(?::(\\d+):([01]))?)?__`,
);
const CODE_SEARCH_RG_STORE_FAILED =
  "code search could not store its output on this machine; its temporary directory may be full";
const CODE_SEARCH_KINDS_BEGIN = "__OPENGENI_CODE_SEARCH_KINDS_BEGIN__";
const CODE_SEARCH_KINDS_END = "__OPENGENI_CODE_SEARCH_KINDS_END__";

/** ripgrep excludes for the credential directories; appended last, so they win over any engine glob. */
const CODE_SEARCH_CREDENTIAL_EXCLUDES = CODE_SEARCH_CREDENTIAL_DIRS.flatMap((dir) => [
  "-g",
  `!**/${dir.join("/")}/**`,
]);

/**
 * Folders of a macOS home folder that macOS guards with a privacy prompt:
 * Desktop, Documents and Downloads (Files and Folders), Pictures (Photos),
 * Music and Movies (Apple Music and the media library), Library (Contacts,
 * Calendars, Reminders, Mail, Messages, iCloud Drive and other apps' data)
 * and the Trash. A Connected Mac's agent works from the owner's home folder
 * and runs as the Opengeni app, so the first read of each one shows the owner
 * a prompt in the app's name. Automatic whole-workspace walks therefore skip
 * them there; a path the agent names explicitly is still read.
 */
export const MAC_HOME_PRIVACY_GUARDED_DIRS: readonly string[] = [
  "Desktop",
  "Documents",
  "Downloads",
  "Library",
  "Movies",
  "Music",
  "Pictures",
  ".Trash",
];

/**
 * The guarded folders the desktop app's own setup asks macOS about ("Desktop,
 * Documents and Downloads"). Each one the owner allowed opens without a
 * prompt, so whole-workspace walks include it again: the app's hosted agent
 * has `MAC_FOLDERS_ALLOWED_ENV` naming a directory with a file of that name.
 */
export const MAC_HOME_FILES_DIRS: readonly string[] = ["Desktop", "Documents", "Downloads"];

/** The guarded folders no setup step asks about, skipped always. */
const MAC_HOME_ALWAYS_SKIPPED = MAC_HOME_PRIVACY_GUARDED_DIRS.filter(
  (dir) => !MAC_HOME_FILES_DIRS.includes(dir),
);

/**
 * Bash that sets `mac_home_guarded=1` when the command runs from a macOS home
 * folder: the user's `$HOME`, or a direct child of `/Users`. It reads only
 * `uname` and the working directory's own path, so it never touches a guarded
 * folder itself, and is `0` on every other box. `mac_home_skip` then lists the
 * guarded folders to leave out: all of them, less each of Desktop, Documents
 * and Downloads the owner has allowed the app to open.
 */
const MAC_HOME_GUARD_DETECT = [
  "mac_home_guarded=0",
  "mac_home_skip=()",
  'if [ "$(uname -s 2>/dev/null)" = Darwin ]; then',
  "mac_home_here=$(pwd -P 2>/dev/null)",
  'mac_home_user=$(cd "${HOME:-/nonexistent}" 2>/dev/null && pwd -P)',
  'if [ -n "$mac_home_here" ] && [ "$mac_home_here" = "$mac_home_user" ]; then mac_home_guarded=1; fi',
  'case "$mac_home_here" in /Users/*/*) ;; /Users/?*) mac_home_guarded=1 ;; esac',
  "fi",
  'if [ "$mac_home_guarded" = 1 ]; then',
  `mac_home_skip=(${MAC_HOME_ALWAYS_SKIPPED.map(shellQuote).join(" ")})`,
  `for mac_home_dir in ${MAC_HOME_FILES_DIRS.map(shellQuote).join(" ")}; do`,
  `if [ -z "\${${MAC_FOLDERS_ALLOWED_ENV}:-}" ] || [ ! -e "\$${MAC_FOLDERS_ALLOWED_ENV}/$mac_home_dir" ]; then mac_home_skip+=("$mac_home_dir"); fi`,
  "done",
  "fi",
].join("\n");

/** Whether a relative path names a credential directory (or something inside one), in any case. */
function isCodeSearchCredentialPath(path: string): boolean {
  // `a/./b` and `a//b` name `a/b`
  const segs = path
    .toLowerCase()
    .split("/")
    .filter((seg) => seg !== "" && seg !== ".");
  return CODE_SEARCH_CREDENTIAL_DIRS.some((dir) =>
    segs.some((_, i) => dir.every((d, j) => segs[i + j] === d)),
  );
}

/** `case` pattern matching a lowercased `/path/` inside a credential directory. */
const CODE_SEARCH_CREDENTIAL_CASE = CODE_SEARCH_CREDENTIAL_DIRS.map(
  (dir) => `*/${dir.join("/")}/*`,
).join("|");

export type CodeSearchRipgrepOutcome = {
  /** False when ripgrep is not installed on the box. */
  available: boolean;
  stdout: string;
  /** rg exit status (0 matches, 1 none, 2 error); null after a timeout. */
  exitCode: number | null;
  /** Output hit the byte cap and was cut at a line boundary. */
  truncated: boolean;
  timedOut: boolean;
};

const CODE_SEARCH_RG_FLAGS: ReadonlySet<string> = new Set([
  "--files",
  "--null",
  "--line-number",
  "--with-filename",
  "--no-heading",
  "-i",
  "-w",
  "--no-require-git",
  "--hidden",
]);
const CODE_SEARCH_RG_VALUE_FLAGS: ReadonlyMap<string, (value: string) => boolean> = new Map([
  ["--color", (value: string) => value === "never"],
  ["-m", (value: string) => /^[1-9]\d{0,5}$/.test(value)],
  ["--max-columns", (value: string) => /^[1-9]\d{0,6}$/.test(value)],
  ["--max-filesize", (value: string) => /^[1-9]\d{0,9}$/.test(value)],
  ["-g", (value: string) => value.length > 0 && value.length <= 512],
  ["-e", (value: string) => value.length > 0 && value.length <= 16_384],
]);

/**
 * Accept only the ripgrep arguments `code_search` needs. Flags that run a
 * program (`--pre`, `-z`) or read other files, and paths that leave the
 * workspace, are rejected before a command is built. `--no-config` stops a
 * `RIPGREP_CONFIG_PATH` on the box from adding flags.
 * From a Mac's home folder the search command adds globs for the folders
 * macOS guards after these (see `MAC_HOME_GUARD_DETECT`), so they win over a
 * `-g` naming one of those folders; only a path naming it is searched.
 */
export function validateCodeSearchRipgrepArgs(
  args: readonly string[],
  workspaceRoot = "",
): string[] {
  const out: string[] = [];
  let index = 0;
  for (; index < args.length; index++) {
    const arg = args[index]!;
    if (arg.includes(NUL)) throw new ChannelAValidationError("ripgrep argument contains NUL");
    if (arg === "--") break;
    if (CODE_SEARCH_RG_FLAGS.has(arg)) {
      out.push(arg);
      continue;
    }
    const valid = CODE_SEARCH_RG_VALUE_FLAGS.get(arg);
    const value = args[index + 1];
    if (!valid || value === undefined || value.includes(NUL) || !valid(value)) {
      throw new ChannelAValidationError(`ripgrep argument is not allowed: ${arg}`);
    }
    out.push(arg, value);
    index++;
  }
  const paths = args.slice(index + 1);
  if (index >= args.length || paths.length === 0) {
    throw new ChannelAValidationError("ripgrep arguments must end with -- and paths");
  }
  // ripgrep searches an explicitly named path even when a glob excludes it
  out.push(...CODE_SEARCH_CREDENTIAL_EXCLUDES, "--");
  for (const path of paths) {
    if (path.includes(NUL) || path.startsWith("-") || path.startsWith("/")) {
      throw new ChannelAValidationError(`ripgrep path is not allowed: ${path}`);
    }
    const safe = assertSafeRelPathOrRoot(path, workspaceRoot) || ".";
    if (isCodeSearchCredentialPath(safe)) {
      throw new ChannelAValidationError(`ripgrep path is not allowed: ${path}`);
    }
    out.push(safe);
  }
  return ["--no-config", ...out];
}

/** The base64 body between the begin marker and the trailer at `trailerIndex`. */
function decodeCodeSearchChunk(stdout: string, trailerIndex: number): Buffer {
  const begin = stdout.indexOf(CODE_SEARCH_RG_BEGIN);
  if (begin < 0 || begin > trailerIndex) {
    throw new ChannelAUnavailableError("code search output frame is missing");
  }
  const encoded = stdout
    .slice(begin + CODE_SEARCH_RG_BEGIN.length, trailerIndex)
    .replace(/\s+/g, "");
  // A frame longer than one chunk can only come from a broken or hostile box.
  if (encoded.length > Math.ceil(CODE_SEARCH_RG_CHUNK_BYTES / 3) * 4) {
    throw new ChannelAUnavailableError("code search output frame is malformed");
  }
  return Buffer.from(encoded, "base64");
}

/**
 * Inflate at most `limit` bytes of box-controlled gzip. A sync flush decodes a
 * cut stream as a prefix, and reading stops once `limit` is reached, so a
 * small hostile frame cannot inflate to hundreds of megabytes in the worker.
 */
async function gunzipCodeSearchPrefix(input: Buffer, limit: number): Promise<Buffer> {
  const gunzip = createGunzip({ finishFlush: zlibConstants.Z_SYNC_FLUSH, chunkSize: 64 * 1024 });
  gunzip.end(input);
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of gunzip as AsyncIterable<Buffer>) {
      chunks.push(chunk);
      size += chunk.length;
      // Leaving the loop destroys the stream before it inflates further.
      if (size >= limit) break;
    }
  } catch {
    throw new ChannelAUnavailableError("code search output could not be decoded");
  }
  return Buffer.concat(chunks, size).subarray(0, limit);
}

const REPOSITORY_DISCOVERY_STATUS_PREFIX = "__OPENGENI_REPOSITORY_DISCOVERY_STATUS__:";

const NUL = String.fromCharCode(0); // \0 NUL — find/porcelain/numstat -z separator
const FS_LIST_TRUNCATED_MARKER = "__OPENGENI_FS_LIST_TRUNCATED__";
// Both the local and Modal SDK sessions retain at most 1 MiB per active output
// stream. Leave ample framing/translation headroom and emit an explicit marker
// instead of allowing the SDK to drop the tree's leading parent records.
const FS_LIST_MAX_OUTPUT_BYTES = 768 * 1024;
// Modal and the local SDK retain at most 1 MiB of command output and discard
// the prefix when that limit is crossed. Git's NUL-delimited metadata and
// unified patches therefore travel as bounded base64 chunks. 512 KiB of raw
// data expands to ~683 KiB, leaving room for confinement/provider framing.
const GIT_COMMAND_CHUNK_BYTES = 512 * 1024;
// Fast-path a normal review as one bounded capture per data family. Large
// workspaces fall back to the per-file reader below, preserving the existing
// per-file truncation contract without making every small Modal diff pay a
// second control-plane round trip.
const GIT_COMBINED_DIFF_MAX_BYTES = 32 * 1024 * 1024;
const GIT_METADATA_MAX_BYTES = 2 * 1024 * 1024;
const GIT_MEASURE_FRAME = "__OPENGENI_GIT_MEASURE_V1__";
const GIT_CHUNK_FRAME = "__OPENGENI_GIT_CHUNK_V1__";
const GIT_CHUNK_FRAME_END = "__OPENGENI_GIT_CHUNK_END_V1__";
const GIT_STATUS_REPO_FRAME = "__OPENGENI_GIT_STATUS_REPO_V1__";
const GIT_STATUS_COMMAND = `if [ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" = true ]; then printf '${GIT_STATUS_REPO_FRAME}\\0'; git status --porcelain=v2 --branch -z; else printf '${GIT_STATUS_REPO_FRAME}not-repo\\0'; fi`;
// Keep Channel-A's remote hashing aligned with the existing git-credential
// wrapper portability contract: GNU coreutils on managed Linux boxes, stock
// shasum on macOS/BSD Connected Machines, then OpenSSL as the final common
// fallback. Missing or failing implementations remain a typed unavailable read.
const PORTABLE_SHA256_FILE_FUNCTION = [
  "opengeni_sha256_file() {",
  '  if command -v sha256sum >/dev/null 2>&1 && digest=$(sha256sum -- "$1" 2>/dev/null); then printf "%s\\n" "$digest" | awk \'{print $1}\'; return; fi',
  '  if command -v shasum >/dev/null 2>&1 && digest=$(shasum -a 256 "$1" 2>/dev/null); then printf "%s\\n" "$digest" | awk \'{print $1}\'; return; fi',
  '  if command -v openssl >/dev/null 2>&1 && digest=$(openssl dgst -sha256 "$1" 2>/dev/null); then printf "%s\\n" "$digest" | sed \'s/^.*= //\'; return; fi',
  "  return 127",
  "}",
].join("\n");
// The same hash of standard input, read as it is (never reopened by path: a
// FIFO reopened after its writer finished would wait for another writer). The
// tool is chosen before reading, since input read once cannot be read again.
const PORTABLE_SHA256_STDIN_FUNCTION = [
  "opengeni_sha256_stdin() {",
  '  if command -v sha256sum >/dev/null 2>&1; then digest=$(sha256sum 2>/dev/null) || return 1; printf "%s\\n" "$digest" | awk \'{print $1}\'; return; fi',
  '  if command -v shasum >/dev/null 2>&1; then digest=$(shasum -a 256 2>/dev/null) || return 1; printf "%s\\n" "$digest" | awk \'{print $1}\'; return; fi',
  '  if command -v openssl >/dev/null 2>&1; then digest=$(openssl dgst -sha256 2>/dev/null) || return 1; printf "%s\\n" "$digest" | sed \'s/^.*= //\'; return; fi',
  "  return 127",
  "}",
].join("\n");
// Descriptor confinement does not discover descriptor paths. That would require
// `lsof` on stock macOS, where it can block for many seconds on network-backed
// filesystems. Instead, every command opens the descriptor first, resolves the
// current path inside the physical root, then proves the resolved path and the
// already-open descriptor name the same inode before reading bytes. A swap
// before resolution fails the root/identity checks; a later swap cannot redirect
// the descriptor. Linux uses procfs + GNU stat and macOS uses devfs + BSD stat.
const PORTABLE_DESCRIPTOR_FUNCTIONS = [
  "opengeni_fd_identity() {",
  '  fd="$1"',
  '  if identity=$(stat -Lc "%d:%i" -- "/proc/$$/fd/$fd" 2>/dev/null); then printf "%s" "$identity"; return; fi',
  // BSD exposes /dev/fd through devfs, so its device id differs from the
  // opened file even though the inode is preserved. The resolved descriptor
  // path is already root-confined; compare the portable inode on this branch.
  '  if identity=$(stat -f "%i" "/dev/fd/$fd" 2>/dev/null) && [[ "$identity" =~ ^[0-9]+$ ]]; then printf "%s" "$identity"; return; fi',
  '  if [ -x /usr/bin/stat ] && identity=$(/usr/bin/stat -f "%i" "/dev/fd/$fd" 2>/dev/null) && [[ "$identity" =~ ^[0-9]+$ ]]; then printf "%s" "$identity"; return; fi',
  "  return 1",
  "}",
  "opengeni_path_identity() {",
  '  if [ -e "/proc/$$/fd/3" ] && identity=$(stat -c "%d:%i" -- "$1" 2>/dev/null); then printf "%s" "$identity"; return; fi',
  '  if identity=$(stat -f "%i" "$1" 2>/dev/null) && [[ "$identity" =~ ^[0-9]+$ ]]; then printf "%s" "$identity"; return; fi',
  '  if [ -x /usr/bin/stat ] && identity=$(/usr/bin/stat -f "%i" "$1" 2>/dev/null) && [[ "$identity" =~ ^[0-9]+$ ]]; then printf "%s" "$identity"; return; fi',
  "  return 1",
  "}",
  "opengeni_fd_size() {",
  '  fd="$1"',
  '  if size=$(stat -Lc "%s" -- "/proc/$$/fd/$fd" 2>/dev/null); then printf "%s" "$size"; return; fi',
  '  if size=$(stat -f "%z" "/dev/fd/$fd" 2>/dev/null) && [[ "$size" =~ ^[0-9]+$ ]]; then printf "%s" "$size"; return; fi',
  '  if [ -x /usr/bin/stat ] && size=$(/usr/bin/stat -f "%z" "/dev/fd/$fd" 2>/dev/null) && [[ "$size" =~ ^[0-9]+$ ]]; then printf "%s" "$size"; return; fi',
  "  return 1",
  "}",
].join("\n");
const US = String.fromCharCode(0x1f); // \x1f unit sep — git-log field separator
const RS = String.fromCharCode(0x1e); // \x1e record sep — git-log record separator

/**
 * Preserve Promise.all's ordered values and failure propagation without
 * allowing one rejected provider read to return while already-started siblings
 * are still running. A caller may release sandbox ownership as soon as its
 * method settles, so every concurrent read layer must join all of its children.
 */
async function settleConcurrentReads<const T extends readonly unknown[]>(reads: {
  readonly [K in keyof T]: Promise<T[K]>;
}): Promise<T> {
  const settled = await Promise.allSettled(reads);
  const rejected = settled.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (rejected) throw rejected.reason;
  return settled.map((result) => (result as PromiseFulfilledResult<unknown>).value) as unknown as T;
}

/** Large Git captures fall back to individual files. Admit those reads lazily:
 * eager Promise construction dispatches one physical command per file before
 * any cancellation or failure can be observed. Preserve every file and its
 * ordering, but join dispatched reads and stop admitting work after failure. */
async function readGitFiles<T, R>(
  files: readonly T[],
  read: (file: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(files.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < files.length) {
      const index = next++;
      try {
        results[index] = await read(files[index]!);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await settleConcurrentReads(Array.from({ length: Math.min(4, files.length) }, worker));
  return results;
}

function isNonReplayableCommandFault(error: unknown): boolean {
  return (
    error instanceof SynchronousCommandOutcomeUnknownError ||
    isRoutingMutationOutcomeUnknownError(error) ||
    isRoutingMutationOutputRejectedError(error) ||
    error instanceof TurnSandboxCommandCancelledError
  );
}

/** Runs commands for one workspace and keeps every path inside it. @internal */
class ChannelACommands {
  protected readonly session: ChannelASession;
  protected readonly commandRunner: SynchronousCommandRunner | undefined;
  protected readonly signal: AbortSignal | undefined;
  protected readonly abandonSignal: AbortSignal | undefined;
  protected readonly extendDeadline: ((minimumRemainingMs: number) => void) | undefined;
  protected readonly transferStallSeconds: number;
  protected readonly transferConnectSeconds: number;
  protected get transferTiming(): WorkspaceTransferTiming {
    return { stallSeconds: this.transferStallSeconds, connectSeconds: this.transferConnectSeconds };
  }
  protected readonly transferLaunchYieldMs: number;
  protected readonly workspaceRoot: string;
  private readonly providerPathMode: "canonical" | "workspace-relative";
  protected readonly fileReadScope: "workspace" | "machine";
  protected readonly leaseEpoch: number;
  protected revision: number;
  private readonly emit?: ChannelAEmitter | undefined;
  protected readonly runAs?: string | undefined;
  protected readonly untrackedSnapshotReader: "auto" | "shell";
  // Only indexes this service opened may steer its Git commands or be removed.
  /** Issued private indexes and the repository each was opened in, where its
   * close runs too (the temporary directory may be relative). */
  protected readonly privateIndexes = new WeakMap<PrivateGitIndex, string>();

  constructor(opts: SandboxChannelAServiceOptions) {
    this.session = opts.session;
    this.commandRunner = opts.commandRunner;
    this.signal = opts.signal;
    this.abandonSignal = opts.abandonSignal;
    this.extendDeadline = opts.extendDeadline;
    this.transferStallSeconds =
      opts.transferStallSeconds !== undefined &&
      Number.isSafeInteger(opts.transferStallSeconds) &&
      opts.transferStallSeconds > 0
        ? opts.transferStallSeconds
        : WORKSPACE_TRANSFER_STALL_SECONDS;
    this.transferConnectSeconds =
      opts.transferConnectSeconds !== undefined &&
      Number.isSafeInteger(opts.transferConnectSeconds) &&
      opts.transferConnectSeconds > 0
        ? opts.transferConnectSeconds
        : WORKSPACE_TRANSFER_CONNECT_TIMEOUT_SECONDS;
    this.transferLaunchYieldMs =
      opts.transferLaunchYieldMs !== undefined &&
      Number.isSafeInteger(opts.transferLaunchYieldMs) &&
      opts.transferLaunchYieldMs > 0
        ? opts.transferLaunchYieldMs
        : WORKSPACE_TRANSFER_LAUNCH_YIELD_MS;
    const workspaceRoot = opts.workspaceRoot ?? "";
    this.workspaceRoot = isConnectedMachineAbsolutePath(workspaceRoot)
      ? resolveConnectedMachinePath(workspaceRoot, undefined)
      : workspaceRoot === "."
        ? ""
        : workspaceRoot.replace(/\/+$/, "");
    this.providerPathMode = opts.providerPathMode ?? "canonical";
    this.fileReadScope = opts.fileReadScope ?? "workspace";
    this.leaseEpoch = opts.leaseEpoch ?? 0;
    this.revision = opts.revision ?? 0;
    this.emit = opts.emit;
    this.runAs = opts.runAs;
    this.untrackedSnapshotReader = opts.untrackedSnapshotReader ?? "auto";
  }

  protected assertFileSystemRoute(route: FileSystemRouteIdentity | undefined): void {
    if (!route) return;
    const actual = { epoch: this.leaseEpoch, root: this.workspaceRoot };
    if (
      route.epoch !== actual.epoch ||
      !connectedMachineWorkspaceRootsEqual(route.root, actual.root)
    ) {
      throw new ChannelAFileSystemRouteChangedError(route, actual);
    }
  }

  // ════════════════════════════ exec primitive ══════════════════════════════
  // RAW exec — returns {stdout, stderr, exitCode}. Uses session.exec when present
  // (the local/docker sessions return raw output); falls back to execCommand +
  // a banner strip. Callers that parse output must independently bound/frame it
  // because provider retained-output truncation drops command prefixes. Throws
  // ChannelAUnsupportedError when neither exists.
  protected async run(args: ChannelAExecArgs): Promise<{
    stdout: string;
    stderr: string;
    exitCode: number | null;
    sessionId?: number;
    wallTimeSeconds: number;
  }> {
    const withRunAs = this.runAs ? { ...args, runAs: this.runAs } : args;
    if (this.session.exec) {
      const r = await this.session.exec(withRunAs);
      return {
        stdout: r.stdout ?? r.output ?? "",
        stderr: r.stderr ?? "",
        exitCode: r.exitCode ?? null,
        ...(typeof r.sessionId === "number" ? { sessionId: r.sessionId } : {}),
        wallTimeSeconds: r.wallTimeSeconds ?? 0,
      };
    }
    if (this.session.execCommand) {
      const raw = await this.session.execCommand(withRunAs);
      // The SDK's execCommand returns the formatExecResponse BANNER string. When a
      // command stays running (an interactive `bash` opened with tty:true), the
      // banner carries a `Process running with session ID <N>` line — the numeric
      // exec-session id writeStdin() needs to drive that PTY. The exec() fast-path
      // above surfaces sessionId structurally; this fallback must recover it from
      // the banner or the PTY appears non-interactive (execSessionId=null ->
      // pty/write 409) even on backends (Modal) whose only exec surface is
      // execCommand. We DON'T close over the banner for stdout (that is stripped).
      const sessionId = parseExecBannerSessionId(raw);
      return {
        stdout: stripExecBanner(raw),
        stderr: "",
        exitCode: parseExecBannerExitCode(raw),
        ...(sessionId !== null ? { sessionId } : {}),
        wallTimeSeconds: 0,
      };
    }
    throw new ChannelAUnsupportedError("the box does not support command execution");
  }

  /** Run a command that is proven read-only. Routing sessions expose an
   * explicit internal path that skips durable mutation admission; direct
   * provider sessions safely use the ordinary exec path. */
  protected async runReadOnly(args: ChannelAExecArgs): ReturnType<SandboxChannelAService["run"]> {
    if (!this.session.execReadOnly) {
      return await this.runSynchronous(args);
    }
    const withRunAs = this.runAs ? { ...args, runAs: this.runAs } : args;
    const result = await this.session.execReadOnly(withRunAs, this.commandRunner);
    if (result.sessionId !== undefined || result.exitCode == null)
      throw new SynchronousCommandOutcomeUnknownError(result.sessionId ?? null, {
        stdout: result.stdout ?? result.output ?? "",
        stderr: result.stderr ?? "",
      });
    return {
      stdout: result.stdout ?? result.output ?? "",
      stderr: result.stderr ?? "",
      exitCode: result.exitCode ?? null,
      ...(typeof result.sessionId === "number" ? { sessionId: result.sessionId } : {}),
      wallTimeSeconds: result.wallTimeSeconds ?? 0,
    };
  }

  protected async runSynchronous(args: ChannelAExecArgs): Promise<SynchronousCommandResult> {
    const withRunAs = this.runAs ? { ...args, runAs: this.runAs } : args;
    if (!this.session.exec && !this.session.execCommand && !this.session.execSynchronous)
      throw new ChannelAUnsupportedError("the box does not support command execution");
    if (this.session.execSynchronous)
      return await this.session.execSynchronous(withRunAs, this.commandRunner);
    return await (this.commandRunner ?? executeSynchronousCommand)(this.session, withRunAs);
  }

  /** The path the session's shell would open for `value`: absolute as given,
   * relative from the workspace root (the shell's working directory). */
  protected shellFilePath(value: string): string {
    try {
      if (!isConnectedMachineAbsolutePath(this.workspaceRoot)) throw new Error("no root");
      return resolveConnectedMachinePath(this.workspaceRoot, value.trim());
    } catch {
      throw new ChannelAValidationError(`file path is invalid: ${value}`);
    }
  }

  protected async assertConfinedExistingDirectory(path: string): Promise<void> {
    const root = this.providerWorkspaceRoot();
    const abs = this.joinRoot(path);
    const rejectLink = path
      ? `test ! -L ${shellQuote(abs)} || { printf '__OPENGENI_FS_SYMLINK__'; exit 68; }`
      : ":";
    const script = [
      PORTABLE_REALPATH_EXISTING_FUNCTION,
      `root=$(opengeni_realpath_existing ${shellQuote(root)}) || { printf '__OPENGENI_FS_NOT_FOUND__'; exit 66; }`,
      rejectLink,
      `target=$(opengeni_realpath_existing ${shellQuote(abs)}) || { printf '__OPENGENI_FS_NOT_FOUND__'; exit 66; }`,
      `case "$target" in "$root"|"\${root%/}/"*) ;; *) printf '__OPENGENI_FS_ESCAPE__'; exit 67 ;; esac`,
      `test -d "$target" || { printf '__OPENGENI_FS_NOT_FOUND__'; exit 66; }`,
      `printf '__OPENGENI_FS_CONFINED_OK__'`,
    ].join("; ");
    const result = await this.runReadOnly({ cmd: internalBashCommand(script) });
    this.assertConfinementResult(result, path || ".", "directory");
  }

  protected async assertConfinedMutationParent(
    path: string,
    options: { allowMissingParents: boolean; rejectFinalSymlink: boolean },
  ): Promise<void> {
    const root = this.providerWorkspaceRoot();
    const abs = this.joinRoot(path);
    const rejectLink = options.rejectFinalSymlink
      ? `test ! -L ${shellQuote(abs)} || { printf '__OPENGENI_FS_SYMLINK__'; exit 68; }`
      : ":";
    const locateParent = options.allowMissingParents
      ? 'probe="$parent"; while [ ! -e "$probe" ] && [ ! -L "$probe" ]; do next=$(dirname -- "$probe"); [ "$next" != "$probe" ] || break; probe="$next"; done'
      : 'probe="$parent"';
    const requireParent = options.allowMissingParents
      ? ":"
      : 'test -d "$parent" || { printf "__OPENGENI_FS_NOT_FOUND__"; exit 66; }';
    const script = [
      PORTABLE_REALPATH_EXISTING_FUNCTION,
      `root=$(opengeni_realpath_existing ${shellQuote(root)}) || { printf '__OPENGENI_FS_NOT_FOUND__'; exit 66; }`,
      rejectLink,
      `parent=$(dirname -- ${shellQuote(abs)})`,
      locateParent,
      `target=$(opengeni_realpath_existing "$probe") || { printf '__OPENGENI_FS_NOT_FOUND__'; exit 66; }`,
      `case "$target" in "$root"|"\${root%/}/"*) ;; *) printf '__OPENGENI_FS_ESCAPE__'; exit 67 ;; esac`,
      requireParent,
      `printf '__OPENGENI_FS_CONFINED_OK__'`,
    ].join("; ");
    const result = await this.runReadOnly({ cmd: internalBashCommand(script) });
    this.assertConfinementResult(result, path, "mutation");
  }

  private assertConfinementResult(
    result: { stdout: string; exitCode: number | null; sessionId?: number },
    path: string,
    kind: "directory" | "mutation",
  ): void {
    if (result.sessionId !== undefined) {
      throw new ChannelAUnavailableError(
        "Workspace files are temporarily unavailable. Retry the operation.",
      );
    }
    if (result.exitCode === 0 && result.stdout.includes("__OPENGENI_FS_CONFINED_OK__")) return;
    if (result.stdout.includes("__OPENGENI_FS_ESCAPE__") || result.exitCode === 67) {
      throw new ChannelAValidationError(`path resolves outside workspace: ${path}`);
    }
    if (result.stdout.includes("__OPENGENI_FS_SYMLINK__") || result.exitCode === 68) {
      throw new ChannelASymlinkPathError(`${kind} path must not be a symbolic link: ${path}`);
    }
    if (result.stdout.includes("__OPENGENI_FS_NOT_FOUND__") || result.exitCode === 66) {
      throw new ChannelANotFoundError(`${kind} path not found: ${path}`);
    }
    throw new ChannelAUnavailableError(
      "Workspace files are temporarily unavailable. Retry the operation.",
    );
  }

  // ════════════════════════════ Git (A2, read-only) ═════════════════════════

  /** Measure one Git command without returning its potentially large or
   * NUL-bearing output through the provider's text transport. */
  private async measureConfinedCommandBytes(
    repo: string,
    command: string,
  ): Promise<{ sizeBytes: number; sha256: string }> {
    const measured = await this.runInConfinedDirectory(repo, {
      cmd: [
        PORTABLE_SHA256_FILE_FUNCTION,
        "tmp=$(mktemp) || exit 70",
        "trap 'rm -f \"$tmp\"' EXIT",
        `/bin/bash --noprofile --norc -c ${shellQuote(command)} >"$tmp" 2>/dev/null`,
        "producer_status=$?",
        `bytes=$(wc -c <"$tmp" | tr -d ' \\n')`,
        `sha256=$(opengeni_sha256_file "$tmp") || exit 71`,
        `printf '${GIT_MEASURE_FRAME}\\t%s\\t%s\\t%s' "$producer_status" "$bytes" "$sha256"`,
      ].join("; "),
      maxOutputTokens: 1_024,
    });
    const match = measured.stdout.match(
      new RegExp(`^${GIT_MEASURE_FRAME}\\t(\\d+)\\t(\\d+)\\t([0-9a-f]{64})$`),
    );
    if (!match || measured.exitCode !== 0 || Number(match[1]) !== 0) {
      throw new ChannelAUnavailableError(
        "Workspace Git data is temporarily unavailable. Retry the operation.",
      );
    }
    const size = Number(match[2]);
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new ChannelAUnavailableError(
        "Workspace Git data is temporarily unavailable. Retry the operation.",
      );
    }
    return { sizeBytes: size, sha256: match[3]! };
  }

  /** Read the sealed producer output in bounded transport chunks. Replaying
   * Git for each chunk makes a large branch diff quadratic in output size. */
  private async readConfinedCommandPrefix(
    repo: string,
    spool: { name: string; identity: string },
    measurement: { sizeBytes: number; sha256: string },
    prefixByteLength = measurement.sizeBytes,
    initialBytes: Buffer = Buffer.alloc(0),
  ): Promise<Buffer> {
    if (
      !Number.isSafeInteger(prefixByteLength) ||
      prefixByteLength < 0 ||
      prefixByteLength > measurement.sizeBytes
    ) {
      throw new ChannelAUnavailableError(
        "Workspace Git data is temporarily unavailable. Retry the operation.",
      );
    }
    if (
      initialBytes.byteLength > prefixByteLength ||
      (initialBytes.byteLength > 0 &&
        initialBytes.byteLength !== Math.min(GIT_COMMAND_CHUNK_BYTES, prefixByteLength))
    ) {
      throw new ChannelAUnavailableError(
        "Workspace Git data is temporarily unavailable. Retry the operation.",
      );
    }

    const chunks: Buffer[] = initialBytes.byteLength > 0 ? [initialBytes] : [];
    for (
      let offset = initialBytes.byteLength;
      offset < prefixByteLength;
      offset += GIT_COMMAND_CHUNK_BYTES
    ) {
      const expected = Math.min(GIT_COMMAND_CHUNK_BYTES, prefixByteLength - offset);
      const chunk = await this.runInConfinedDirectory(repo, {
        cmd: gitCommandCapture({
          ...spool,
          action: "read",
          chunkBytes: GIT_COMMAND_CHUNK_BYTES,
          sizeBytes: measurement.sizeBytes,
          sha256: measurement.sha256,
          offset,
          expected,
        }),
        maxOutputTokens: Math.ceil((GIT_COMMAND_CHUNK_BYTES * 4) / 3) + 1_024,
      });
      if (chunk.exitCode !== 0) {
        throw new ChannelAUnavailableError(
          "Workspace Git data is temporarily unavailable. Retry the operation.",
        );
      }
      const parsed = parseGitChunkCapture(chunk.stdout);
      if (
        !parsed ||
        parsed.producerStatus !== "0" ||
        parsed.sizeBytes !== String(measurement.sizeBytes) ||
        parsed.sha256 !== measurement.sha256 ||
        parsed.offset !== String(offset) ||
        parsed.capturedBytes !== String(expected)
      ) {
        throw new ChannelAUnavailableError(
          parsed
            ? "Workspace Git data changed during capture. Retry the operation."
            : "Workspace Git data is temporarily unavailable. Retry the operation.",
        );
      }
      const encoded = parsed.encoded;
      const bytes = Buffer.from(encoded, "base64");
      if (bytes.byteLength !== expected || bytes.toString("base64") !== encoded) {
        throw new ChannelAUnavailableError(
          "Workspace Git data is temporarily unavailable. Retry the operation.",
        );
      }
      chunks.push(bytes);
    }
    const bytes = Buffer.concat(chunks, prefixByteLength);
    if (createHash("sha256").update(bytes).digest("hex") !== measurement.sha256) {
      throw new ChannelAUnavailableError(
        "Workspace Git data changed during capture. Retry the operation.",
      );
    }
    return bytes;
  }

  protected async readConfinedCommandBytes(
    repo: string,
    command: string,
    maxBytes: number,
  ): Promise<{ bytes: Buffer; sizeBytes: number; truncated: boolean }> {
    // A cancelled review must not start the next queued file. Finish collection
    // and exact spool cleanup for reads already dispatched; cancellation alone
    // is neither provider exit proof nor permission to abandon their output.
    if (this.signal?.aborted) throw new TurnSandboxCommandCancelledError(this.signal.reason);
    // A private, unpredictable spool belongs to this read only. Small results
    // are removed by the producer; multi-chunk results live until the finally.
    const name = `opengeni-git-capture-${crypto.randomUUID()}`;
    let identity: string | undefined;
    let needsCleanup = false;
    try {
      // Measure and return the first safe chunk in one provider operation. The
      // previous measure-then-read protocol reran every Git command even when its
      // complete output fit in one chunk, doubling latency on remote sandboxes.
      const captured = await this.runInConfinedDirectory(repo, {
        cmd: gitCommandCapture({
          name,
          action: "capture",
          command,
          maxBytes,
          chunkBytes: GIT_COMMAND_CHUNK_BYTES,
        }),
        maxOutputTokens: Math.ceil((GIT_COMMAND_CHUNK_BYTES * 4) / 3) + 1_024,
      });
      identity = /__OPENGENI_GIT_SPOOL__(\d+:\d+)/.exec(captured.stdout)?.[1];
      needsCleanup = identity !== undefined;
      if (captured.exitCode !== 0) {
        throw new ChannelAUnavailableError(
          "Workspace Git data is temporarily unavailable. Retry the operation.",
        );
      }
      const parsed = parseGitChunkCapture(captured.stdout);
      const sizeBytes = parsed ? Number(parsed.sizeBytes) : Number.NaN;
      const capturedBytes = parsed ? Number(parsed.capturedBytes) : Number.NaN;
      if (
        !parsed ||
        parsed.producerStatus !== "0" ||
        !Number.isSafeInteger(sizeBytes) ||
        sizeBytes < 0 ||
        parsed.offset !== "0" ||
        !Number.isSafeInteger(capturedBytes) ||
        capturedBytes < 0 ||
        capturedBytes !== (sizeBytes > maxBytes ? 0 : Math.min(sizeBytes, GIT_COMMAND_CHUNK_BYTES))
      ) {
        throw new ChannelAUnavailableError(
          "Workspace Git data is temporarily unavailable. Retry the operation.",
        );
      }
      needsCleanup = sizeBytes > GIT_COMMAND_CHUNK_BYTES && sizeBytes <= maxBytes;
      const encoded = parsed.encoded;
      const initialBytes = Buffer.from(encoded, "base64");
      if (
        initialBytes.byteLength !== capturedBytes ||
        initialBytes.toString("base64") !== encoded
      ) {
        throw new ChannelAUnavailableError(
          "Workspace Git data is temporarily unavailable. Retry the operation.",
        );
      }
      if (sizeBytes > maxBytes) {
        return { bytes: Buffer.alloc(0), sizeBytes, truncated: true };
      }
      if (needsCleanup && !identity)
        throw new ChannelAUnavailableError("Workspace Git capture identity is unavailable.");
      const measurement = { sizeBytes, sha256: parsed.sha256 };
      return {
        bytes: await this.readConfinedCommandPrefix(
          repo,
          { name, identity: identity ?? "" },
          measurement,
          sizeBytes,
          initialBytes,
        ),
        sizeBytes,
        truncated: false,
      };
    } finally {
      // Only these two exact owned entries are removable, never a recursive
      // directory or an arbitrary provider-returned path. The helper bounds
      // cleanup in-process. A lost initial receipt or killed worker can leave
      // a private temporary spool; never guess its identity or delete broadly.
      if (needsCleanup && identity)
        await this.runInConfinedDirectory(repo, {
          cmd: gitCommandCapture({
            name,
            identity: identity!,
            action: "cleanup",
            chunkBytes: GIT_COMMAND_CHUNK_BYTES,
          }),
          maxOutputTokens: 1_024,
        }).catch(() => undefined);
    }
  }

  // ──────────────────────────── helpers ──────────────────────────────────────

  /** The current FS revision (for the caller to persist/seed). */
  currentRevision(): number {
    return this.revision;
  }

  protected fileReadPath(path: string): string {
    if (this.fileReadScope === "machine" && isConnectedMachineAbsolutePath(path)) return path;
    return this.joinRoot(path);
  }

  protected joinRoot(rel: string): string {
    if (this.providerPathMode === "workspace-relative") {
      if (isConnectedMachineAbsolutePath(rel)) {
        const relative = relativeConnectedMachinePath(this.workspaceRoot, rel);
        if (relative === null) {
          throw new ChannelAValidationError(`absolute path is outside the workspace root: ${rel}`);
        }
        return relative || ".";
      }
      return rel === "" ? "." : rel;
    }
    if (isConnectedMachineAbsolutePath(rel)) return rel;
    if (!this.workspaceRoot) return rel === "" ? "." : rel;
    if (rel === "") return this.workspaceRoot;
    return this.workspaceRoot === "/" ? `/${rel}` : `${this.workspaceRoot}/${rel}`;
  }

  protected providerWorkspaceRoot(): string {
    return this.providerPathMode === "workspace-relative" ? "." : this.workspaceRoot || ".";
  }

  /** Validate and enter an FS/Git directory in the same remote command that
   * performs the operation. This preserves confinement without adding a full
   * provider round-trip to every tree expansion or Git query. */
  protected async runInConfinedDirectory(
    rel: string,
    args: ChannelAExecArgs,
  ): Promise<{
    stdout: string;
    stderr: string;
    exitCode: number | null;
    sessionId?: number;
    wallTimeSeconds: number;
  }> {
    const safe = assertSafeRelPathOrRoot(rel, this.workspaceRoot);
    const root = this.providerWorkspaceRoot();
    const abs = this.joinRoot(safe);
    const rejectLink = safe
      ? `test ! -L ${shellQuote(abs)} || { printf '__OPENGENI_FS_SYMLINK__'; exit 68; }`
      : ":";
    for (let attempt = 0; attempt < 2; attempt += 1) {
      // A fresh nonce on each transport attempt prevents a delayed/replayed
      // response from an earlier attempt from satisfying this attempt's frame.
      const frameId = crypto.randomUUID().replaceAll("-", "");
      const successPrefix = `__OPENGENI_FS_CONFINED_${frameId}_OK__\n`;
      const successSuffixPrefix = `__OPENGENI_FS_CONFINED_${frameId}_END__:`;
      const successSuffixTerminator = "__";
      const script = [
        PORTABLE_REALPATH_EXISTING_FUNCTION,
        `root=$(opengeni_realpath_existing ${shellQuote(root)}) || { printf '__OPENGENI_FS_NOT_FOUND__'; exit 66; }`,
        rejectLink,
        `target=$(opengeni_realpath_existing ${shellQuote(abs)}) || { printf '__OPENGENI_FS_NOT_FOUND__'; exit 66; }`,
        `case "$target" in "$root"|"\${root%/}/"*) ;; *) printf '__OPENGENI_FS_ESCAPE__'; exit 67 ;; esac`,
        `test -d "$target" || { printf '__OPENGENI_FS_NOT_FOUND__'; exit 66; }`,
        `cd -P -- "$target"`,
        `printf ${shellQuote(successPrefix)}`,
        // Keep an operation-level `exit` inside the subshell so the trusted end
        // frame is emitted for every completed command.
        `( ${args.cmd} )`,
        `operation_status=$?`,
        `printf ${shellQuote(`${successSuffixPrefix}%s${successSuffixTerminator}`)} "$operation_status"`,
        `exit "$operation_status"`,
      ].join("; ");
      let result: Awaited<ReturnType<SandboxChannelAService["run"]>>;
      try {
        result = await this.runReadOnly({
          ...args,
          cmd: internalBashCommand(script),
          workdir: undefined,
        });
      } catch (error) {
        if (error instanceof ChannelAUnsupportedError || isNonReplayableCommandFault(error))
          throw error;
        if (attempt === 0) continue;
        throw new ChannelAUnavailableError(
          "Workspace files are temporarily unavailable. Retry the operation.",
        );
      }
      if (result.sessionId !== undefined) {
        throw new ChannelAUnavailableError(
          "Workspace files are temporarily unavailable. Retry after the current file operation finishes.",
        );
      }
      const framed = parseConfinedCommandStdout(result.stdout, frameId);
      if (framed) {
        if (framed.exitCode > 255) continue;
        if (result.exitCode !== framed.exitCode)
          throw new ChannelAUnavailableError(
            "Confined command status disagrees with its provider terminal receipt.",
          );
        return {
          ...result,
          stdout: framed.payload,
          exitCode: framed.exitCode,
        };
      }
      if (result.stdout.includes("__OPENGENI_FS_ESCAPE__") || result.exitCode === 67) {
        throw new ChannelAValidationError(`path resolves outside workspace: ${safe || "."}`);
      }
      if (result.stdout.includes("__OPENGENI_FS_SYMLINK__") || result.exitCode === 68) {
        throw new ChannelASymlinkPathError(`directory path must not be a symbolic link: ${safe}`);
      }
      if (result.stdout.includes("__OPENGENI_FS_NOT_FOUND__") || result.exitCode === 66) {
        throw new ChannelANotFoundError(`directory path not found: ${safe || "."}`);
      }
      // Every operation using this helper is read-only. A completed result with
      // no trusted marker can be retried once, but is never downgraded into a
      // user-input error.
      if (attempt === 0) continue;
    }
    throw new ChannelAUnavailableError(
      "Workspace files are temporarily unavailable. Retry the operation.",
    );
  }

  protected async emitEvents(
    events: { type: SessionEventType; payload: unknown }[],
  ): Promise<void> {
    if (!this.emit || events.length === 0) return;
    try {
      await this.emit(events);
    } catch {
      /* durable spine retries; not fatal */
    }
  }

  protected async emitFsChanged(
    changes: FsChangedPayload["changes"],
    source: FsChangedPayload["source"],
  ): Promise<void> {
    const payload: FsChangedPayload = {
      changes,
      source,
      revision: this.revision,
      leaseEpoch: this.leaseEpoch,
    };
    await this.emitEvents([{ type: "fs.changed", payload }]);
  }
}

/** Lists, reads, writes, moves and deletes files of the workspace. @internal */
class ChannelAFiles extends ChannelACommands {
  // ════════════════════════════ FileSystem (A2) ═════════════════════════════

  async fsList(req: FsListRequest): Promise<FsListResponse> {
    return await this.fsListInternal(req, []);
  }

  /**
   * Worker-only fast path for a bounded whole-workspace index. Matching
   * directory nodes are emitted but pruned by `find` before descent, so residue
   * such as node_modules cannot consume the result budget. The public fs/list
   * wire remains unchanged; interactive callers still expand every directory
   * they explicitly request.
   */
  async fsListPruned(
    req: FsListRequest,
    pruneDirectoryNames: readonly string[],
  ): Promise<FsListResponse> {
    return await this.fsListInternal(req, pruneDirectoryNames);
  }

  private async fsListInternal(
    req: FsListRequest,
    pruneDirectoryNames: readonly string[],
  ): Promise<FsListResponse> {
    this.assertFileSystemRoute(req.route);
    const root = assertSafeRelPathOrRoot(req.path, this.workspaceRoot);
    const pruneNames = [...new Set(pruneDirectoryNames)].map(assertSafePruneDirectoryName);
    if (pruneNames.length === 0 && this.session.listDir && Math.max(req.depth, 1) === 1) {
      try {
        return await this.fsListFromNativeListDir(req);
      } catch (error) {
        if (isNonReplayableCommandFault(error)) throw error;
        // Native listing is an accelerator. The find/exec path remains the
        // authoritative Channel-A contract when the provider listing fails.
      }
    }
    // A single bounded command (NUL-delimited) builds the whole subtree in one
    // round-trip. Prefer GNU find's -printf on the Ubuntu-based images; on
    // macOS/BSD, use a depth-bounded Bash glob walker because their find has no
    // -mindepth/-maxdepth/-printf contract.
    const findRoot = ".";
    const depthArg = Math.max(1, req.depth);
    const maxCommandEntries = req.maxEntries + 1;
    const gnuPrint = `-printf '%y\\t%s\\t%T@\\t%m\\t%p\\0'`;
    const gnuSelector = pruneNames.length
      ? `\\( -type d \\( ${pruneNames.map((name) => `-name ${shellQuote(name)}`).join(" -o ")} \\) ${gnuPrint} -prune \\) -o ${gnuPrint}`
      : gnuPrint;
    const gnuVisibleSelector = req.includeHidden
      ? gnuSelector
      : `\\( -path '*/.*' -prune \\) -o \\( ${gnuSelector} \\)`;
    const gnuFind = `find ${findRoot} -mindepth 1 -maxdepth ${depthArg} \\( ${gnuVisibleSelector} \\) 2>/dev/null`;
    const portableHiddenGuard = req.includeHidden
      ? ""
      : `if [[ "$base" == .* ]]; then continue; fi;`;
    const portablePruneCase = pruneNames.length
      ? `case "$base" in ${pruneNames.map(shellQuote).join("|")}) pruned=1 ;; *) pruned=0 ;; esac;`
      : "pruned=0;";
    // Whole-workspace capture deliberately omits optional metadata on the
    // portable branch: stock macOS/BSD would otherwise fork wc/date/stat for
    // every entry. Interactive depth-1 browsing retains the historical
    // metadata because its bounded directory fan-out is small.
    const portableTypeAndMetadata = pruneNames.length
      ? [
          `if [ -L "$p" ]; then t=l; elif [ -d "$p" ]; then t=d; elif [ -f "$p" ]; then t=f; else t=o; fi;`,
          `printf '%s\\t\\t\\t\\t%s\\0' "$t" "$p";`,
        ]
      : [
          `if [ -L "$p" ]; then t=l; size=0; elif [ -d "$p" ]; then t=d; size=0; elif [ -f "$p" ]; then t=f; size=$(wc -c < "$p" | tr -d ' '); else t=o; size=0; fi;`,
          `mtime=$(date -r "$p" +%s 2>/dev/null || stat -c %Y "$p" 2>/dev/null || echo 0);`,
          `mode=$(stat -f %Lp "$p" 2>/dev/null || stat -c %a "$p" 2>/dev/null || echo 0);`,
          `printf '%s\\t%s\\t%s\\t%s\\t%s\\0' "$t" "$size" "$mtime" "$mode" "$p";`,
        ];
    const portableWalk = [
      "shopt -s nullglob dotglob; count=0; stop=0;",
      'walk() { local dir="$1" level="$2" p base t size mtime mode pruned;',
      'for p in "$dir"/*; do [ "$stop" -eq 1 ] && return; base=${p##*/};',
      portableHiddenGuard,
      ...portableTypeAndMetadata,
      `count=$((count + 1)); if [ "$count" -ge ${maxCommandEntries} ]; then stop=1; return; fi;`,
      portablePruneCase,
      `if [ "$t" = d ] && [ "$pruned" -eq 0 ] && [ "$level" -lt ${depthArg} ]; then walk "$p" $((level + 1)); fi;`,
      "done; }; walk . 1",
    ].join(" ");
    // Capability selection lives inside the confined command. Even a BSD/macOS
    // box therefore pays exactly one provider round-trip, and an empty GNU
    // listing cannot be mistaken for a failed capability probe.
    const rawFindCommand = [
      `if find --version >/dev/null 2>&1 && head -z -n 0 </dev/null >/dev/null 2>&1; then`,
      `${gnuFind};`,
      "else",
      `${portableWalk};`,
      "fi",
    ].join(" ");
    const boundedOutput = [
      "LC_ALL=C; bytes=0; records=0; truncated=0;",
      "while IFS= read -r -d '' record; do",
      "record_bytes=${#record};",
      `if [ "$records" -ge ${req.maxEntries} ] || [ $((bytes + record_bytes + 1)) -gt ${FS_LIST_MAX_OUTPUT_BYTES} ]; then truncated=1; break; fi;`,
      "printf '%s\\0' \"$record\"; bytes=$((bytes + record_bytes + 1)); records=$((records + 1));",
      "done;",
      `if [ "$truncated" -eq 1 ]; then printf '%s\\0' ${shellQuote(FS_LIST_TRUNCATED_MARKER)}; fi`,
    ].join(" ");
    const findCommand = [
      `{ ${rawFindCommand}; } | { ${boundedOutput}; };`,
      "producer_status=${PIPESTATUS[0]};",
      `if [ "$producer_status" -ne 0 ] && [ "$producer_status" -ne 141 ]; then printf '%s\\0' ${shellQuote(FS_LIST_TRUNCATED_MARKER)}; fi`,
    ].join(" ");
    const { stdout, exitCode } = await this.runInConfinedDirectory(root, {
      cmd: internalBashCommand(findCommand),
      yieldTimeMs: 10_000,
      maxOutputTokens: Math.ceil(FS_LIST_MAX_OUTPUT_BYTES / 4) + 1_024,
    });
    if (exitCode !== 0) {
      throw new ChannelAUnavailableError(
        "Workspace files are temporarily unavailable. Retry the file list.",
      );
    }

    const entries = stdout.split(NUL).filter((s) => s.length > 0);
    const transportTruncated = entries.at(-1) === FS_LIST_TRUNCATED_MARKER;
    if (transportTruncated) entries.pop();
    const rootNode: FsTreeNode = {
      name: basename(root) || (root === "" ? "" : root),
      path: root,
      type: "dir",
      sizeBytes: null,
      mtimeMs: null,
      mode: null,
      children: [],
      truncated: false,
    };
    // Index nodes by path for O(1) parent attach.
    const byPath = new Map<string, FsTreeNode>();
    byPath.set(root, rootNode);
    let count = 0;
    let truncated = transportTruncated;
    for (const entry of entries) {
      if (count >= req.maxEntries) {
        truncated = true;
        break;
      }
      const parts = entry.split("\t");
      if (parts.length < 5) continue;
      const [typeChar, sizeStr, mtimeStr, modeStr, ...pathParts] = parts;
      const rawPath = pathParts.join("\t");
      const relPath = stripDotSlash(rawPath, root, this.workspaceRoot);
      const node: FsTreeNode = {
        name: basename(relPath),
        path: relPath,
        type: findTypeToNode(typeChar ?? ""),
        sizeBytes: typeChar === "d" ? null : safeInt(sizeStr),
        mtimeMs: mtimeToMs(mtimeStr),
        mode: safeOctal(modeStr),
        ...(typeChar === "d" ? { children: [] as FsTreeNode[] } : {}),
        truncated: false,
      };
      byPath.set(relPath, node);
      count++;
    }
    // Second pass: attach each node to its parent (parents always present
    // because find emits ancestors before descendants at increasing depth).
    for (const [path, node] of byPath) {
      if (path === root) continue;
      const parentPath = dirnameRel(path, root);
      const parent = byPath.get(parentPath) ?? rootNode;
      (parent.children ??= []).push(node);
    }
    sortTree(rootNode);
    return { root: rootNode, revision: this.revision, truncated };
  }

  async fsRead(req: FsReadRequest, options: SandboxFilePathOptions = {}): Promise<FsReadResponse> {
    this.assertFileSystemRoute(req.route);
    if (options.pathScope === "shell" && !req.workspaceOnly) {
      const path = this.shellFilePath(req.path);
      // A Connected Machine reads host paths natively. A managed box's native
      // read confines to the workspace, so read through its shell instead.
      return this.fileReadScope === "machine"
        ? await this.readFileAt(path, req)
        : await this.fsReadViaExec(path, req, { confine: false });
    }
    if (req.workspaceOnly) {
      const canonical = assertSafeRelPath(req.path, this.workspaceRoot);
      const relative = isConnectedMachineAbsolutePath(canonical)
        ? relativeConnectedMachinePath(this.workspaceRoot, canonical)
        : canonical;
      if (!relative || /[\u0000-\u001f\u007f\\]/u.test(relative)) {
        throw new ChannelAValidationError("invalid workspace file path");
      }
      const result = await this.runReadOnly({
        cmd: confinedFileReadCommand(this.workspaceRoot, relative, req.maxBytes),
        login: false,
        maxOutputTokens: Math.ceil((req.maxBytes * 4) / 3) + 1024,
      });
      if (result.exitCode === 66) throw new ChannelANotFoundError("workspace file not found");
      if (result.exitCode === 67) {
        throw new ChannelAValidationError("workspace file path must not contain symlinks");
      }
      const bytes =
        result.sessionId === undefined && result.exitCode === 0
          ? parseConfinedFileRead(result.stdout, req.maxBytes)
          : null;
      if (!bytes)
        throw new ChannelAUnavailableError(
          "Confined workspace reads are unavailable on this provider.",
        );
      return this.shapeRead(canonical, Buffer.from(bytes), req);
    }
    const path =
      this.fileReadScope === "machine" && isConnectedMachineAbsolutePath(req.path)
        ? resolveConnectedMachinePath(this.workspaceRoot, req.path)
        : assertSafeRelPath(req.path, this.workspaceRoot);
    return await this.readFileAt(path, req);
  }

  private async readFileAt(path: string, req: FsReadRequest): Promise<FsReadResponse> {
    if (!this.session.readFile) {
      // No native readFile: read an exact descriptor through exec, retaining
      // workspace confinement for managed providers.
      return await this.fsReadViaExec(path, req);
    }
    let raw: string | Uint8Array;
    try {
      raw = await this.session.readFile({
        path: this.fileReadPath(path),
        maxBytes: req.maxBytes,
        ...(this.runAs ? { runAs: this.runAs } : {}),
      });
    } catch (error) {
      if (isNonReplayableCommandFault(error)) throw error;
      // A provider guard is the final race-safe check after our preflight. Never
      // bypass it through exec: that would turn an in-workspace symlink into an
      // arbitrary read outside the workspace root.
      if (isWorkspaceEscapeError(error)) {
        throw new ChannelAValidationError(`path resolves outside workspace: ${path}`);
      }
      if (isDefinitePathNotFoundError(error)) {
        throw new ChannelANotFoundError(`file not found: ${path}`);
      }
      // A native provider read can fail while exec on the same live box remains
      // healthy. The descriptor path below uses the same scope and is binary-safe,
      // so use it as a single recovery path. Unknown provider failures must never
      // be downgraded into a false 404.
      if (this.session.exec || this.session.execCommand) {
        return await this.fsReadViaExec(path, req);
      }
      throw new ChannelAUnavailableError(
        "Workspace files are temporarily unavailable. Retry the file read.",
      );
    }
    const bytes = typeof raw === "string" ? Buffer.from(raw, "utf8") : Buffer.from(raw);
    return this.shapeRead(path, bytes, req);
  }

  /** Binary-safe fallback for sessions without native reads. Match the resolved
   * path to the open descriptor's inode before reading; managed providers also
   * require that path to remain beneath the workspace. */
  private async fsReadViaExec(
    path: string,
    req: FsReadRequest,
    { confine = this.fileReadScope === "workspace" }: { confine?: boolean } = {},
  ): Promise<FsReadResponse> {
    const root = this.providerWorkspaceRoot();
    const abs = !confine && isConnectedMachineAbsolutePath(path) ? path : this.fileReadPath(path);
    const script = [
      PORTABLE_REALPATH_EXISTING_FUNCTION,
      PORTABLE_DESCRIPTOR_FUNCTIONS,
      ...(confine
        ? [
            `root=$(opengeni_realpath_existing ${shellQuote(root)}) || { printf '__OPENGENI_FS_NOT_FOUND__'; exit 66; }`,
          ]
        : []),
      `exec 3<${shellQuote(abs)} || { printf '__OPENGENI_FS_NOT_FOUND__'; exit 66; }`,
      `target=$(opengeni_realpath_existing ${shellQuote(abs)}) || { printf '__OPENGENI_FS_NOT_FOUND__'; exit 66; }`,
      ...(confine
        ? [
            `case "$target" in "$root"|"\${root%/}/"*) ;; *) printf '__OPENGENI_FS_ESCAPE__'; exit 67 ;; esac`,
          ]
        : []),
      `test -f "$target" || { printf '__OPENGENI_FS_NOT_FOUND__'; exit 66; }`,
      `opened_identity=$(opengeni_fd_identity 3) || { printf '__OPENGENI_FS_NOT_FOUND__'; exit 66; }`,
      `target_identity=$(opengeni_path_identity "$target") || { printf '__OPENGENI_FS_NOT_FOUND__'; exit 66; }`,
      `test "$opened_identity" = "$target_identity" || { printf '__OPENGENI_FS_NOT_FOUND__'; exit 66; }`,
      `printf '__OPENGENI_FS_READ_OK__\\n'`,
      `head -c ${req.maxBytes} <&3 | base64 | tr -d '\\n'`,
    ].join("; ");
    let result: Awaited<ReturnType<SandboxChannelAService["run"]>>;
    try {
      result = await this.runReadOnly({
        cmd: internalBashCommand(script),
        maxOutputTokens: Math.ceil((req.maxBytes * 4) / 3) + 1_024,
      });
    } catch (error) {
      if (error instanceof ChannelAUnsupportedError || isNonReplayableCommandFault(error))
        throw error;
      throw new ChannelAUnavailableError(
        "Workspace files are temporarily unavailable. Retry the file read.",
      );
    }
    const { stdout, exitCode, sessionId } = result;
    if (sessionId !== undefined) {
      throw new ChannelAUnavailableError(
        "Workspace files are temporarily unavailable. Retry the file read.",
      );
    }
    if (stdout.includes("__OPENGENI_FS_ESCAPE__") || exitCode === 67) {
      throw new ChannelAValidationError(`path resolves outside workspace: ${path}`);
    }
    if (stdout.includes("__OPENGENI_FS_NOT_FOUND__") || exitCode === 66) {
      throw new ChannelANotFoundError(`file not found: ${path}`);
    }
    const prefix = "__OPENGENI_FS_READ_OK__\n";
    const successIndex = stdout.indexOf(prefix);
    if (successIndex < 0 || exitCode !== 0) {
      throw new ChannelAUnavailableError(
        "Workspace files are temporarily unavailable. Retry the file read.",
      );
    }
    const bytes = Buffer.from(
      stdout.slice(successIndex + prefix.length).replace(/\n/g, ""),
      "base64",
    );
    return this.shapeRead(path, bytes, req);
  }

  private shapeRead(path: string, bytes: Buffer, req: FsReadRequest): FsReadResponse {
    bytes = bytes.subarray(0, req.maxBytes);
    const truncated = bytes.byteLength >= req.maxBytes;
    const isBinary = sniffBinary(bytes);
    const encoding = req.encoding === "base64" || isBinary ? "base64" : "utf8";
    const content = encoding === "base64" ? bytes.toString("base64") : bytes.toString("utf8");
    return {
      path,
      encoding,
      content,
      sizeBytes: bytes.byteLength,
      truncated,
      isBinary,
      revision: this.revision,
    };
  }

  async fsWrite(req: FsWriteRequest): Promise<FsWriteResponse> {
    this.assertFileSystemRoute(req.route);
    const path = assertSafeRelPath(req.path, this.workspaceRoot);
    const abs = this.joinRoot(path);
    const bytes =
      req.encoding === "base64"
        ? Buffer.from(req.content, "base64")
        : Buffer.from(req.content, "utf8");

    await this.assertConfinedMutationParent(path, {
      allowMissingParents: req.createParents,
      rejectFinalSymlink: true,
    });

    if (!req.overwrite) {
      const { exitCode } = await this.runReadOnly({
        cmd: `test -e ${shellQuote(abs)} || test -L ${shellQuote(abs)}`,
      });
      if (exitCode === 0) {
        throw new ChannelAConflictError(`path exists and overwrite is false: ${path}`);
      }
      if (exitCode !== 1)
        throw new ChannelAUnavailableError("Workspace path existence could not be established.");
    }
    if (req.createParents) {
      const dir = dirnameAbs(abs);
      if (dir) {
        const result = await this.runSynchronous({ cmd: `mkdir -p ${shellQuote(dir)}` });
        if (result.exitCode !== 0)
          throw new ChannelAValidationError(
            `failed to create parent directory: ${result.stderr || result.exitCode}`,
          );
      }
      await this.assertConfinedMutationParent(path, {
        allowMissingParents: false,
        rejectFinalSymlink: true,
      });
    }
    // Large payloads must not become a shell argument. Provider writes carry
    // bytes out of band; native agents use a verified chunked transaction.
    // A failed mutation is never replayed through a second write path.
    if (bytes.byteLength > 64 * 1024 && !this.runAs && this.session.writeFile) {
      await this.session.writeFile({ path: abs, content: bytes, createParents: req.createParents });
    } else {
      // base64-decode heredoc — raw + binary capable, single round-trip, last-
      // writer-wins (the I4 default; no read-modify-write race because we write
      // the whole file). A non-existent parent with createParents:false surfaces a
      // non-zero exit -> 400.
      const b64 = bytes.toString("base64");
      const { exitCode, stderr } = await this.runSynchronous({
        cmd: `printf %s ${shellQuote(b64)} | base64 -d > ${shellQuote(abs)}`,
      });
      if (exitCode !== 0) {
        // A failed shell write can already have changed bytes. Never replay it
        // through the editor (nor use observation loss to select another path).
        throw new ChannelAValidationError(
          `failed to write ${path}: ${stderr || `exit ${exitCode}`}`,
        );
      }
    }
    this.revision++;
    await this.emitFsChanged(
      [{ path, kind: "modified", isDir: false, sizeBytes: bytes.byteLength }],
      "write",
    );
    return { path, sizeBytes: bytes.byteLength, revision: this.revision };
  }

  /**
   * Create every missing file beneath one workspace-relative directory in as
   * few provider commands as possible, normally one. Nothing is replaced: an
   * existing regular file with the same bytes is reported unchanged, while any
   * other entry at a file path, a symbolic link on the directory path, or a
   * path resolving outside the workspace fails before anything is written.
   * A failed write can leave earlier files of the request in place (a later
   * batch of a large request, or a later file of one batch); it then fails
   * with ChannelAPartialMutationError. Repeating a request after any failure
   * is safe because files it already wrote are reported unchanged.
   */
  async fsWriteFiles(req: FsWriteFilesRequest): Promise<FsWriteFilesResponse> {
    this.assertFileSystemRoute(req.route);
    const plan = this.planWriteFiles(req);
    const prelude = writeFilesPrelude({
      root: this.providerWorkspaceRoot(),
      realpathFunction: PORTABLE_REALPATH_EXISTING_FUNCTION,
      sha256Function: PORTABLE_SHA256_FILE_FUNCTION,
    });
    // A runAs wrapper quotes the command twice more, multiplying each quote.
    const budget = this.runAs
      ? Math.floor(WRITE_FILES_COMMAND_MAX_BYTES / 4)
      : WRITE_FILES_COMMAND_MAX_BYTES;
    // Prelude, the bash -c wrapper, and the trailing marker.
    const fixedCost = prelude.reduce((total, line) => total + quotedByteLength(line), 0) + 256;
    const written = new Set<number>();
    const unchanged = new Set<number>();
    const createdDirectories = new Set<number>();
    const emittedSeparately = new Set<number>();
    const scriptFile = (file: PlannedWriteFile, withContent: boolean): WriteFilesScriptFile => ({
      index: file.index,
      providerPath: file.providerPath,
      sizeBytes: file.sizeBytes,
      sha256: file.sha256,
      ...(withContent ? { base64: file.base64 } : {}),
    });
    // "directories" packs only the files' parent directories into write
    // commands, leaving the files themselves out of the batches.
    const pack = (files: readonly PlannedWriteFile[], mode: "check" | "write" | "directories") => {
      const batches: { files: PlannedWriteFile[]; directories: Set<number> }[] = [];
      const oversize: PlannedWriteFile[] = [];
      let current: { files: PlannedWriteFile[]; directories: Set<number> } | null = null;
      let cost = 0;
      const directoryCost = (index: number) => {
        const directory = plan.directories[index]!;
        return (
          quotedByteLength(directoryCheckFragment(directory)) +
          (mode === "check" ? 0 : quotedByteLength(directoryCreateFragment(directory)))
        );
      };
      for (const file of files) {
        const fileCost =
          mode === "directories"
            ? 0
            : quotedByteLength(fileCheckFragment(scriptFile(file, false), mode)) +
              (mode === "write" ? quotedByteLength(filePutFragment(scriptFile(file, true))) : 0);
        const standalone =
          fixedCost +
          fileCost +
          file.chain.reduce((total, index) => total + directoryCost(index), 0);
        if (standalone > budget) {
          oversize.push(file);
          continue;
        }
        const added = file.chain
          .filter((index) => !current?.directories.has(index))
          .reduce((total, index) => total + directoryCost(index), 0);
        if (current && cost + fileCost + added > budget) {
          batches.push(current);
          current = null;
        }
        if (!current) {
          current = { files: [], directories: new Set() };
          cost = fixedCost;
        }
        for (const index of file.chain) {
          if (current.directories.has(index)) continue;
          current.directories.add(index);
          cost += directoryCost(index);
        }
        if (mode !== "directories") current.files.push(file);
        cost += fileCost;
      }
      if (current) batches.push(current);
      return { batches, oversize };
    };
    const command = (
      mode: "check" | "write",
      batch: { files: PlannedWriteFile[]; directories: Set<number> },
    ): string => {
      const cmd = internalBashCommand(
        writeFilesScript({
          prelude,
          mode,
          directories: [...batch.directories]
            .sort((left, right) => left - right)
            .map((index) => plan.directories[index]!),
          files: batch.files.map((file) => scriptFile(file, mode === "write")),
        }),
      );
      if (Buffer.byteLength(cmd, "utf8") > budget) {
        throw new Error("workspace file batch exceeded its command budget");
      }
      return cmd;
    };
    const execute = async (
      mode: "check" | "write",
      batch: { files: PlannedWriteFile[]; directories: Set<number> },
    ): Promise<WriteFilesOutput> => {
      const cmd = command(mode, batch);
      const result =
        mode === "check" ? await this.runReadOnly({ cmd }) : await this.runSynchronous({ cmd });
      const output = parseWriteFilesOutput(result.stdout);
      for (const index of output.written) written.add(index);
      for (const index of output.same) unchanged.add(index);
      for (const index of output.createdDirectories) createdDirectories.add(index);
      const reported = new Set([...output.same, ...output.missing, ...output.written]);
      if (
        output.failure ||
        !output.complete ||
        result.exitCode !== 0 ||
        batch.files.some((file) => !reported.has(file.index))
      ) {
        throw this.writeFilesError(plan, output, result.stderr);
      }
      return output;
    };

    try {
      const whole = pack(plan.files, "write");
      if (whole.oversize.length === 0 && whole.batches.length === 1) {
        await execute("write", whole.batches[0]!);
      } else {
        // Too large for one command: prove every path first with read-only
        // checks, then create only the missing files.
        const checks = pack(plan.files, "check");
        // A path whose directory chain alone overflows a command could never
        // be proven or written; refuse the request instead of skipping it.
        const unverifiable = checks.oversize[0];
        if (unverifiable) {
          throw new ChannelAValidationError(
            `path is too deep to verify in one command: ${unverifiable.workspacePath}`,
          );
        }
        const missing = new Set<number>();
        for (const batch of checks.batches) {
          for (const index of (await execute("check", batch)).missing) missing.add(index);
        }
        const remaining = pack(
          plan.files.filter((file) => missing.has(file.index)),
          "write",
        );
        for (const batch of remaining.batches) await execute("write", batch);
        // A large file's directories are created by the checked script too, so
        // they are confined, announced, and count toward createdDirectory.
        // A chain too long even for that is left to the single-file path.
        for (const batch of pack(remaining.oversize, "directories").batches) {
          await execute("write", batch);
        }
        // A file too large to inline takes the single-file path, which moves
        // bytes out of band when the provider can. It emits its own change.
        for (const file of remaining.oversize) {
          await this.fsWrite({
            path: file.workspacePath,
            content: file.base64,
            encoding: "base64",
            overwrite: false,
            createParents: true,
          });
          written.add(file.index);
          emittedSeparately.add(file.index);
        }
      }
    } catch (error) {
      await this.emitWriteFilesChanges(plan, written, createdDirectories, emittedSeparately).catch(
        () => undefined,
      );
      if (isNonReplayableCommandFault(error)) throw error;
      if (written.size > 0 && !(error instanceof ChannelAPartialMutationError)) {
        throw new ChannelAPartialMutationError(
          "Workspace file batch failed after some files were written; inspect the applied files before further changes",
          { cause: error },
        );
      }
      throw error;
    }
    await this.emitWriteFilesChanges(plan, written, createdDirectories, emittedSeparately);
    return {
      directory: plan.directory,
      written: plan.files.filter((file) => written.has(file.index)).map((file) => file.requestPath),
      unchanged: plan.files
        .filter((file) => unchanged.has(file.index) && !written.has(file.index))
        .map((file) => file.requestPath),
      createdDirectory: createdDirectories.has(plan.directoryIndex),
      revision: this.revision,
    };
  }

  private planWriteFiles(req: FsWriteFilesRequest): WriteFilesPlan {
    const directory = strictWorkspaceRelativePath(req.directory, "directory");
    if (req.files.length === 0) throw new ChannelAValidationError("files are required");
    const directoryPaths = new Map<string, number>();
    const directorySegments = directory.split("/");
    const ancestors: string[] = [];
    for (let depth = 1; depth <= directorySegments.length; depth += 1) {
      ancestors.push(directorySegments.slice(0, depth).join("/"));
    }
    const filePaths = new Set<string>();
    const prepared = req.files.map((file) => {
      const requestPath = strictWorkspaceRelativePath(file.path, "file");
      const workspacePath = `${directory}/${requestPath}`;
      if (filePaths.has(workspacePath)) {
        throw new ChannelAValidationError(`duplicate file path: ${requestPath}`);
      }
      filePaths.add(workspacePath);
      const bytes =
        file.encoding === "base64"
          ? Buffer.from(file.content, "base64")
          : Buffer.from(file.content, "utf8");
      const segments = workspacePath.split("/");
      const parents: string[] = [];
      for (let depth = 1; depth < segments.length; depth += 1) {
        parents.push(segments.slice(0, depth).join("/"));
      }
      return { requestPath, workspacePath, bytes, parents };
    });
    const allDirectories = new Set<string>(ancestors);
    for (const file of prepared) for (const parent of file.parents) allDirectories.add(parent);
    for (const path of allDirectories) {
      if (filePaths.has(path)) {
        throw new ChannelAValidationError(`path is both a file and a directory: ${path}`);
      }
    }
    // Parents precede children, so creation runs shallowest first.
    const ordered = [...allDirectories].sort(
      (left, right) => left.split("/").length - right.split("/").length || (left < right ? -1 : 1),
    );
    const directories = ordered.map((workspacePath, index) => {
      directoryPaths.set(workspacePath, index);
      return { index, workspacePath, providerPath: this.joinRoot(workspacePath) };
    });
    const files = prepared.map((file, index) => ({
      index,
      requestPath: file.requestPath,
      workspacePath: file.workspacePath,
      providerPath: this.joinRoot(file.workspacePath),
      sizeBytes: file.bytes.byteLength,
      sha256: createHash("sha256").update(file.bytes).digest("hex"),
      base64: file.bytes.toString("base64"),
      chain: file.parents.map((parent) => directoryPaths.get(parent)!),
    }));
    return { directory, directories, files, directoryIndex: directoryPaths.get(directory)! };
  }

  private writeFilesError(plan: WriteFilesPlan, output: WriteFilesOutput, stderr: string): Error {
    const failure = output.failure;
    const target = failure?.target
      ? failure.target.kind === "file"
        ? plan.files[failure.target.index]?.workspacePath
        : plan.directories[failure.target.index]?.workspacePath
      : undefined;
    const detail = stderr.trim() ? `: ${stderr.trim().slice(0, 500)}` : "";
    switch (failure?.code) {
      case "CONFLICT":
        return new ChannelAConflictError(
          `path exists with different content and was not overwritten: ${target ?? "unknown"}`,
        );
      case "UNVERIFIED":
        return new ChannelAConflictError(
          `path exists and could not be compared, so it was not overwritten: ${target ?? "unknown"}`,
        );
      case "NOT_DIR":
        return new ChannelAConflictError(
          `path exists and is not a directory: ${target ?? "unknown"}`,
        );
      case "SYMLINK":
        return new ChannelAValidationError(
          `directory path must not be a symbolic link: ${target ?? "unknown"}`,
        );
      case "ESCAPE":
        return new ChannelAValidationError(
          `path resolves outside workspace: ${target ?? "unknown"}`,
        );
      case "WRITE_FAILED":
        return new ChannelAValidationError(`failed to write ${target ?? "unknown"}${detail}`);
      case "NOT_FOUND":
        if (!target) return new ChannelANotFoundError("workspace root not found");
        break;
      default:
        break;
    }
    return new ChannelAUnavailableError(
      "Workspace files are temporarily unavailable. Retry the operation.",
    );
  }

  private async emitWriteFilesChanges(
    plan: WriteFilesPlan,
    written: ReadonlySet<number>,
    createdDirectories: ReadonlySet<number>,
    emittedSeparately: ReadonlySet<number>,
  ): Promise<void> {
    const changes: FsChangedPayload["changes"] = [
      ...plan.directories
        .filter((directory) => createdDirectories.has(directory.index))
        .map((directory) => ({
          path: directory.workspacePath,
          kind: "created" as const,
          isDir: true,
          sizeBytes: null,
        })),
      ...plan.files
        .filter((file) => written.has(file.index) && !emittedSeparately.has(file.index))
        .map((file) => ({
          path: file.workspacePath,
          kind: "created" as const,
          isDir: false,
          sizeBytes: file.sizeBytes,
        })),
    ];
    if (changes.length === 0) return;
    this.revision++;
    await this.emitFsChanged(changes, "write");
  }

  protected async writePlacementPrivate(path: string, content: string): Promise<void> {
    const write =
      this.session.writePlacementPrivate?.bind(this.session) ??
      this.session.writeFile?.bind(this.session);
    if (!write) {
      throw new ChannelAUnsupportedError("the box cannot stage private workspace-import authority");
    }
    try {
      await write({
        path,
        content,
        createParents: true,
        ...(this.runAs ? { runAs: this.runAs } : {}),
      });
    } catch (error) {
      if (isNonReplayableCommandFault(error)) throw error;
      throw new ChannelAUnavailableError("Workspace file import could not be staged.");
    }
  }

  async fsDelete(req: FsDeleteRequest): Promise<FsDeleteResponse> {
    this.assertFileSystemRoute(req.route);
    const path = assertSafeRelPath(req.path, this.workspaceRoot);
    const abs = this.joinRoot(path);
    await this.assertConfinedMutationParent(path, {
      allowMissingParents: false,
      rejectFinalSymlink: false,
    });
    const flag = req.recursive ? "-rf" : "-f";
    const { exitCode, stderr } = await this.runSynchronous({
      cmd: `rm ${flag} ${shellQuote(abs)}`,
    });
    if (exitCode !== 0) {
      throw new ChannelAValidationError(
        `failed to delete ${path}: ${stderr || `exit ${exitCode}`}`,
      );
    }
    this.revision++;
    await this.emitFsChanged([{ path, kind: "deleted", isDir: false, sizeBytes: null }], "write");
    return { revision: this.revision };
  }

  async fsMove(req: FsMoveRequest): Promise<FsMoveResponse> {
    this.assertFileSystemRoute(req.route);
    const path = assertSafeRelPath(req.path, this.workspaceRoot);
    const newPath = assertSafeRelPath(req.newPath, this.workspaceRoot);
    const abs = this.joinRoot(path);
    const newAbs = this.joinRoot(newPath);

    await this.assertConfinedMutationParent(path, {
      allowMissingParents: false,
      rejectFinalSymlink: false,
    });
    await this.assertConfinedMutationParent(newPath, {
      allowMissingParents: req.createParents,
      rejectFinalSymlink: true,
    });

    if (!req.overwrite) {
      const { exitCode } = await this.runReadOnly({
        cmd: `test -e ${shellQuote(newAbs)} || test -L ${shellQuote(newAbs)}`,
      });
      if (exitCode === 0) {
        throw new ChannelAConflictError(`destination exists and overwrite is false: ${newPath}`);
      }
      if (exitCode !== 1)
        throw new ChannelAUnavailableError(
          "Workspace destination existence could not be established.",
        );
    }
    if (req.createParents) {
      const dir = dirnameAbs(newAbs);
      if (dir) {
        const result = await this.runSynchronous({ cmd: `mkdir -p ${shellQuote(dir)}` });
        if (result.exitCode !== 0)
          throw new ChannelAValidationError(
            `failed to create parent directory: ${result.stderr || result.exitCode}`,
          );
      }
      await this.assertConfinedMutationParent(newPath, {
        allowMissingParents: false,
        rejectFinalSymlink: true,
      });
    }
    // -f only when overwrite — otherwise a clobber would silently succeed past
    // the guard above on a race. A missing source surfaces a non-zero exit -> 400.
    const flag = req.overwrite ? "-f " : "";
    const { exitCode, stderr } = await this.runSynchronous({
      cmd: `mv ${flag}${shellQuote(abs)} ${shellQuote(newAbs)}`,
    });
    if (exitCode !== 0) {
      throw new ChannelAValidationError(
        `failed to move ${path} -> ${newPath}: ${stderr || `exit ${exitCode}`}`,
      );
    }
    this.revision++;
    await this.emitFsChanged(
      [
        { path, kind: "deleted", isDir: false, sizeBytes: null },
        { path: newPath, kind: "created", isDir: false, sizeBytes: null },
      ],
      "write",
    );
    return { path, newPath, revision: this.revision };
  }

  async fsMkdir(req: FsMkdirRequest): Promise<FsMkdirResponse> {
    this.assertFileSystemRoute(req.route);
    const path = assertSafeRelPath(req.path, this.workspaceRoot);
    const abs = this.joinRoot(path);
    await this.assertConfinedMutationParent(path, {
      allowMissingParents: req.recursive,
      rejectFinalSymlink: true,
    });
    // A plain mkdir on an existing path returns non-zero -> 400, matching the
    // write-on-existing semantics; -p makes the create idempotent + builds parents.
    const flag = req.recursive ? "-p " : "";
    const { exitCode, stderr } = await this.runSynchronous({
      cmd: `mkdir ${flag}${shellQuote(abs)}`,
    });
    if (exitCode !== 0) {
      throw new ChannelAValidationError(`failed to mkdir ${path}: ${stderr || `exit ${exitCode}`}`);
    }
    await this.assertConfinedExistingDirectory(path);
    this.revision++;
    await this.emitFsChanged([{ path, kind: "created", isDir: true, sizeBytes: null }], "write");
    return { path, revision: this.revision };
  }

  private async fsListFromNativeListDir(req: FsListRequest): Promise<FsListResponse> {
    const listDir = this.session.listDir;
    if (!listDir) {
      throw new ChannelAUnavailableError(
        "Workspace files are temporarily unavailable. Retry the file list.",
      );
    }
    const root = assertSafeRelPathOrRoot(req.path, this.workspaceRoot);
    const listed = await listDir(
      {
        path: this.joinRoot(root),
        ...(this.runAs ? { runAs: this.runAs } : {}),
      },
      this.commandRunner,
    );
    const children: FsTreeNode[] = [];
    let truncated = false;
    for (const entry of listed) {
      const relPath = stripDotSlash(entry.path, root, this.workspaceRoot);
      const name = entry.name || basename(relPath);
      if (!req.includeHidden && name.startsWith(".")) continue;
      if (children.length >= req.maxEntries) {
        truncated = true;
        break;
      }
      const type: FsTreeNode["type"] =
        entry.type === "dir" ? "dir" : entry.type === "file" ? "file" : "other";
      children.push({
        name,
        path: relPath || name,
        type,
        sizeBytes: null,
        mtimeMs: null,
        mode: null,
        ...(type === "dir" ? { children: [] as FsTreeNode[] } : {}),
        truncated: false,
      });
    }
    const rootNode: FsTreeNode = {
      name: basename(root) || (root === "" ? "" : root),
      path: root,
      type: "dir",
      sizeBytes: null,
      mtimeMs: null,
      mode: null,
      children,
      truncated,
    };
    sortTree(rootNode);
    return { root: rootNode, revision: this.revision, truncated };
  }
}

/** Moves whole files between the workspace and file storage, in steps that survive a lost connection. @internal */
class ChannelATransfers extends ChannelAFiles {
  /** Start a workspace transfer job's launch script. The script prints its
   * launch marker and then becomes the job, which keeps running after the
   * launch yields; a small transfer may finish before that. */
  private async launchWorkspaceTransferJob(
    script: string,
    options?: WorkspaceTransferJobOptions,
  ): Promise<{
    stdout: string;
    exitCode: number | null;
    running: boolean;
  }> {
    const args = {
      cmd: internalBashCommand(script),
      yieldTimeMs: this.transferLaunchYieldMs,
      maxOutputTokens: 2_048,
    };
    if (this.session.execRetainedJob) {
      const result = await this.session.execRetainedJob(
        this.runAs ? { ...args, runAs: this.runAs } : args,
        options,
      );
      return {
        stdout: result.stdout ?? result.output ?? "",
        exitCode: result.exitCode ?? null,
        running:
          typeof result.sessionId === "number" || typeof result.backgroundCommandId === "string",
      };
    }
    // Only a raw managed provider session (a direct local, Docker or Modal
    // session, as the worker uses for connector imports when routing is off)
    // gets here: every Connected Machine and compute session has
    // execRetainedJob, which refuses rather than block. A managed native
    // exec yields after yieldTimeMs with its provider session id.
    const result = await this.run(args);
    return {
      stdout: result.stdout,
      exitCode: result.exitCode,
      running: typeof result.sessionId === "number",
    };
  }

  /** Import one logical batch of exact signed objects. A routing session keeps
   * the complete batch on one resolved backend and emits URL-free file events
   * only after the enclosing mutation settlement succeeds. */
  async importWorkspaceFiles(
    requests: readonly WorkspaceFileImportRequest[],
  ): Promise<readonly WorkspaceFileImportReceipt[]> {
    if (requests.length === 0) return [];
    const routedBatch = this.session.importWorkspaceFilesOnResolvedBackend?.bind(this.session);
    if (
      routedBatch &&
      requests.every((request) => !request.overwrite && !request.mayReplaceExisting)
    ) {
      const receipts = await routedBatch({
        requests,
        workspaceRoot: this.workspaceRoot,
        revision: this.revision,
        ...(this.runAs ? { runAs: this.runAs } : {}),
      });
      if (receipts.length !== requests.length) {
        throw new ChannelAUnavailableError("Workspace file imports returned invalid receipts.");
      }
      let revision = this.revision;
      const changes: FsChangedPayload["changes"] = [];
      for (const [index, request] of requests.entries()) {
        const receipt = receipts[index];
        if (!receipt) {
          throw new ChannelAUnavailableError("Workspace file imports returned invalid receipts.");
        }
        const expectedRevision = revision + (receipt.replayed ? 0 : 1);
        if (
          receipt.destinationPath !== request.destinationPath ||
          receipt.sizeBytes !== request.sizeBytes ||
          receipt.sha256 !== request.sha256 ||
          receipt.revision !== expectedRevision
        ) {
          throw new ChannelAUnavailableError("Workspace file imports returned invalid receipts.");
        }
        revision = receipt.revision;
        if (!receipt.replayed) {
          changes.push({
            path: receipt.destinationPath,
            kind: "created",
            isDir: false,
            sizeBytes: receipt.sizeBytes,
          });
        }
      }
      this.revision = revision;
      if (changes.length > 0) await this.emitFsChanged(changes, "write");
      return receipts;
    }

    const receipts: WorkspaceFileImportReceipt[] = [];
    let mutated = false;
    for (const request of requests) {
      try {
        const receipt = await this.importWorkspaceFile(request);
        receipts.push(receipt);
        if (!receipt.replayed) mutated = true;
      } catch (error) {
        if (isNonReplayableCommandFault(error)) throw error;
        if (mutated) {
          throw new ChannelAPartialMutationError(
            "Workspace file import batch failed after an earlier file was applied",
            { cause: error },
          );
        }
        throw error;
      }
    }
    return receipts;
  }

  /** Inspect whether every exact target in a logical batch already exists.
   * This path validates the complete request but never stages source authority,
   * creates parents, advances revision, or emits fs.changed. */
  async inspectWorkspaceFiles(
    requests: readonly WorkspaceFileImportRequest[],
  ): Promise<readonly WorkspaceFileImportReceipt[] | null> {
    if (requests.length === 0) return [];
    const routedInspect = this.session.inspectWorkspaceFilesOnResolvedBackend?.bind(this.session);
    if (
      routedInspect &&
      requests.every((request) => !request.overwrite && !request.mayReplaceExisting)
    ) {
      const receipts = await routedInspect({
        requests,
        workspaceRoot: this.workspaceRoot,
        revision: this.revision,
        ...(this.runAs ? { runAs: this.runAs } : {}),
      });
      if (receipts === null) return null;
      if (receipts.length !== requests.length) {
        throw new ChannelAUnavailableError("Workspace file inspection returned invalid receipts.");
      }
      for (const [index, request] of requests.entries()) {
        const receipt = receipts[index];
        if (
          !receipt ||
          receipt.destinationPath !== request.destinationPath ||
          receipt.sizeBytes !== request.sizeBytes ||
          receipt.sha256 !== request.sha256 ||
          !receipt.replayed ||
          receipt.revision !== this.revision
        ) {
          throw new ChannelAUnavailableError(
            "Workspace file inspection returned invalid receipts.",
          );
        }
      }
      return receipts;
    }

    const receipts: WorkspaceFileImportReceipt[] = [];
    for (const request of requests) {
      const receipt = await this.inspectWorkspaceFile(request);
      if (receipt === null) return null;
      receipts.push(receipt);
    }
    return receipts;
  }

  private async inspectWorkspaceFile(
    req: WorkspaceFileImportRequest,
  ): Promise<WorkspaceFileImportReceipt | null> {
    workspaceImportOperationId(req.operationId);
    const destinationPath = assertPortableWorkspaceFilePath(req.destinationPath);
    if (typeof req.overwrite !== "boolean" || typeof req.mayReplaceExisting !== "boolean") {
      throw new ChannelAValidationError("workspace import overwrite policy is invalid");
    }
    if (req.createParents !== undefined && typeof req.createParents !== "boolean") {
      throw new ChannelAValidationError("workspace import parent policy is invalid");
    }
    if (req.mayReplaceExisting && !req.overwrite) {
      throw new ChannelAValidationError("workspace import replacement authority is invalid");
    }
    if (!Number.isSafeInteger(req.sizeBytes) || req.sizeBytes < 0) {
      throw new ChannelAValidationError("workspace import size is invalid");
    }
    const expectedSha256 = workspaceImportSha256(req.sha256);
    workspaceImportSource(req.source);
    const destination = this.workspaceRoot
      ? this.joinRoot(destinationPath)
      : `./${destinationPath}`;
    const root = this.providerWorkspaceRoot();
    const frame = crypto.randomUUID().replaceAll("-", "");
    const replayMarker = `__OPENGENI_WORKSPACE_INSPECT_${frame}_REPLAY__`;
    const absentMarker = `__OPENGENI_WORKSPACE_INSPECT_${frame}_ABSENT__`;
    const escapeMarker = `__OPENGENI_WORKSPACE_INSPECT_${frame}_ESCAPE__`;
    const unavailableMarker = `__OPENGENI_WORKSPACE_INSPECT_${frame}_UNAVAILABLE__`;
    const script = [
      "set +e",
      PORTABLE_REALPATH_EXISTING_FUNCTION,
      PORTABLE_SHA256_FILE_FUNCTION,
      `root=$(opengeni_realpath_existing ${shellQuote(root)}) || { printf %s ${shellQuote(unavailableMarker)}; exit 70; }`,
      `destination=${shellQuote(destination)}`,
      `if test ! -e "$destination" && test ! -L "$destination"; then printf %s ${shellQuote(absentMarker)}; exit 0; fi`,
      `test -f "$destination" && test ! -L "$destination" || { printf %s ${shellQuote(escapeMarker)}; exit 68; }`,
      `target=$(opengeni_realpath_existing "$destination") || { printf %s ${shellQuote(unavailableMarker)}; exit 70; }`,
      `case "$target" in "$root"|"\${root%/}/"*) ;; *) printf %s ${shellQuote(escapeMarker)}; exit 67 ;; esac`,
      `bytes=$(wc -c <"$target" | tr -d ' \\n') || { printf %s ${shellQuote(unavailableMarker)}; exit 70; }`,
      `digest=$(opengeni_sha256_file "$target") || { printf %s ${shellQuote(unavailableMarker)}; exit 70; }`,
      `if test "$bytes" != ${shellQuote(String(req.sizeBytes))} || test "$digest" != ${shellQuote(expectedSha256)}; then printf %s ${shellQuote(absentMarker)}; exit 0; fi`,
      `printf %s ${shellQuote(replayMarker)}`,
    ].join("; ");
    const result = await this.runReadOnly({ cmd: internalBashCommand(script) });
    if (result.sessionId !== undefined) {
      throw new ChannelAUnavailableError("Workspace file inspection did not settle; retry it.");
    }
    if (result.stdout.includes(escapeMarker) || result.exitCode === 67 || result.exitCode === 68) {
      throw new ChannelAValidationError(
        `destination resolves outside workspace: ${destinationPath}`,
      );
    }
    if (result.exitCode === 0 && result.stdout.includes(absentMarker)) return null;
    if (
      !result.stdout.includes(replayMarker) ||
      result.exitCode !== 0 ||
      result.stdout.includes(unavailableMarker)
    ) {
      throw new ChannelAUnavailableError("Workspace file inspection is temporarily unavailable.");
    }
    return {
      destinationPath,
      sizeBytes: req.sizeBytes,
      sha256: expectedSha256,
      replayed: true,
      revision: this.revision,
    };
  }

  /**
   * Size and SHA-256 of one regular workspace file, computed where the file
   * lives, by a job keyed by `transferKey` (see workspace-transfer-job): a
   * call that finds it running joins it, and with `waitMs` this returns
   * `running` (with the bytes read so far) once that time passes. The digest
   * carries the file's `fingerprint` (size, inode, modification and change
   * time) from when it was read, and the read fails when the file changed
   * while it was read, so an upload can later prove it sends exactly the
   * bytes that were hashed without reading the file a third time. A finished
   * digest stays until {@link finishWorkspaceFileExport}; one whose file has
   * changed since is read again.
   */
  async beginWorkspaceFileDigest(
    req: { transferKey: string; path: string },
    options: SandboxFilePathOptions & { waitMs?: number } = {},
  ): Promise<WorkspaceFileDigestStep> {
    const shell = options.pathScope === "shell";
    const path = shell
      ? this.shellFilePath(req.path)
      : assertSafeRelPath(req.path, this.workspaceRoot);
    let dir: string;
    try {
      dir = workspaceTransferDirectory("digest", req.transferKey);
    } catch {
      throw new ChannelAValidationError("workspace digest transfer key is invalid");
    }
    const frame = workspaceTransferFrame(req.transferKey);
    const markers = workspaceFileMarkers("DIGEST", frame);
    const launchedMarker = `__OPENGENI_WORKSPACE_DIGEST_${frame}_LAUNCHED__`;
    const progress = meteredBytesExpression('"$dir/meter"');
    const waitDeadline = options.waitMs === undefined ? undefined : Date.now() + options.waitMs;
    const resolve = [
      PORTABLE_REALPATH_EXISTING_FUNCTION,
      FILE_FINGERPRINT_FUNCTION,
      ...this.workspaceFileScript(path, markers, shell),
    ];
    const follow = async () =>
      await this.followWorkspaceTransfer({
        dir,
        frame,
        progress,
        ...(waitDeadline !== undefined ? { waitMs: Math.max(0, waitDeadline - Date.now()) } : {}),
      });
    const read = (stdout: string): (WorkspaceFileDigest & { fingerprint: string }) | null => {
      const prefix = `${markers.ok}\t`;
      const index = stdout.indexOf(prefix);
      if (index < 0) return null;
      const line = stdout.slice(index + prefix.length).split("\n")[0] ?? "";
      const [bytes, digest, ...fingerprint] = line.split("\t");
      const sizeBytes = Number(bytes);
      if (
        !Number.isSafeInteger(sizeBytes) ||
        sizeBytes < 0 ||
        !digest ||
        !/^[0-9a-f]{64}$/u.test(digest) ||
        fingerprint.join("\t").trim() === ""
      )
        return null;
      return { path, sizeBytes, sha256: digest, fingerprint: fingerprint.join("\t").trim() };
    };

    for (let attempt = 0; ; attempt += 1) {
      let followed = await follow().catch((error: unknown) => {
        // Nothing reads this file yet: start reading it.
        if (error instanceof WorkspaceTransferGoneError) return null;
        throw error;
      });
      if (followed === null) {
        const jobBody = [
          ...resolve,
          PORTABLE_SHA256_FILE_FUNCTION,
          `before=$(opengeni_fingerprint "$target") || { printf %s ${shellQuote(markers.unavailable)}; exit 70; }`,
          // Its size, for a joining request's progress.
          'printf %s "${before%% *}" >"$dir/meta"',
          // Read once, through a meter, so a joining request sees how far it got.
          `digest=$( ${meteredCopyStage('"$dir/meter"')} <"$target" | opengeni_sha256_file /dev/stdin ) || { printf %s ${shellQuote(markers.unavailable)}; exit 70; }`,
          `after=$(opengeni_fingerprint "$target") || { printf %s ${shellQuote(markers.unavailable)}; exit 70; }`,
          `test "$before" = "$after" || { printf %s ${shellQuote(markers.integrity)}; exit 74; }`,
          `printf '%s\\t%s\\t%s\\t%s\\n' ${shellQuote(markers.ok)} "\${before%% *}" "$digest" "$before"`,
        ].join("; ");
        const launch = [
          "set +e",
          "umask 077",
          'staged=""',
          `dir=${shellQuote(dir)}`,
          ...workspaceTransferLaunchSteps({
            launchedMarker,
            unavailableMarker: markers.unavailable,
            jobScript: workspaceTransferJobScript(dir, jobBody),
            withConfig: false,
          }),
        ].join("; ");
        const launched = await this.launchWorkspaceTransferJob(launch);
        if (!launched.running && !launched.stdout.includes(`${launchedMarker}\t`)) {
          throw new ChannelAUnavailableError("Workspace file digest is temporarily unavailable.");
        }
        followed = await follow();
      }
      if (followed.kind === "running") {
        const size = Number(followed.meta);
        return {
          state: "running",
          transferredBytes: followed.transferredBytes,
          sizeBytes: followed.meta && Number.isSafeInteger(size) && size >= 0 ? size : null,
        };
      }
      throwWorkspaceFileMarkerError(followed, markers, path, "read");
      const digest = followed.exitCode === 0 ? read(followed.stdout) : null;
      if (!digest) {
        await this.removeWorkspaceTransfer(dir);
        throw new ChannelAUnavailableError("Workspace file digest is temporarily unavailable.");
      }
      // A digest kept from an earlier call is used only while the file is
      // still exactly the one it read (a quick check of its metadata).
      if ((await this.workspaceFileFingerprint(path, markers, shell)) === digest.fingerprint) {
        return { state: "completed", digest };
      }
      await this.removeWorkspaceTransfer(dir);
      if (attempt >= 1) {
        throw new ChannelAConflictError(
          `file changed while it was being read: ${path}; publish it again once it stops changing`,
        );
      }
    }
  }

  /** The current fingerprint (size, inode, modification and change time) of
   * the regular file at the resolved `path`: a quick metadata check, no read. */
  private async workspaceFileFingerprint(
    path: string,
    markers: WorkspaceFileMarkers,
    shell: boolean,
  ): Promise<string | null> {
    const check = await this.runReadOnly({
      cmd: internalBashCommand(
        [
          "set +e",
          PORTABLE_REALPATH_EXISTING_FUNCTION,
          FILE_FINGERPRINT_FUNCTION,
          ...this.workspaceFileScript(path, markers, shell),
          `printf '%s\\t%s\\n' ${shellQuote(markers.ok)} "$(opengeni_fingerprint "$target")"`,
        ].join("; "),
      ),
      yieldTimeMs: 30_000,
      maxOutputTokens: 2_048,
    });
    throwWorkspaceFileMarkerError(check, markers, path, "read");
    if (check.exitCode !== 0) return null;
    return check.stdout.split(`${markers.ok}\t`)[1]?.split("\n")[0]?.trim() || null;
  }

  /** Size, SHA-256 and fingerprint of one regular workspace file, read to the
   * end however long it takes, keeping nothing in the box afterwards. See
   * {@link beginWorkspaceFileDigest}. */
  async digestWorkspaceFile(
    path: string,
    options: SandboxFilePathOptions = {},
  ): Promise<WorkspaceFileDigest & { fingerprint: string }> {
    const transferKey = crypto.randomUUID();
    try {
      const step = await this.beginWorkspaceFileDigest({ transferKey, path }, options);
      if (step.state !== "completed") {
        throw new ChannelAUnavailableError("Workspace file digest did not finish.");
      }
      return step.digest;
    } finally {
      await this.finishWorkspaceFileExport(transferKey).catch(() => undefined);
    }
  }

  /** Upload one exact workspace file and wait for it, however long it takes,
   * then remove its finished job. See {@link beginWorkspaceFileExport}. */
  async exportWorkspaceFile(
    req: WorkspaceFileExportRequest & { transferKey?: string; fingerprint: string },
    options: SandboxFilePathOptions = {},
  ): Promise<WorkspaceFileDigest> {
    const { upload, transferKey = crypto.randomUUID(), ...file } = req;
    const step = await this.beginWorkspaceFileExport(
      { ...file, transferKey, upload: async () => upload },
      options,
    );
    if (step.state !== "completed") {
      throw new ChannelAUnavailableError("Workspace file upload did not finish.");
    }
    await this.finishWorkspaceFileExport(transferKey);
    return step.digest;
  }

  /**
   * Upload one exact workspace file to signed PUT URLs from the box. Like an
   * import, the signed URLs and headers are staged outside the workspace and
   * never enter argv, environment, stdout or events. The upload reads the
   * file once: it is checked against the `fingerprint` of the digest before
   * and after the upload, so a file changed since it was hashed, or during
   * the upload, is reported instead of published.
   *
   * The upload runs in the box as a job keyed by `transferKey` (see
   * workspace-transfer-job). `upload` is asked for the signed target only
   * when a new job starts; a call that finds the job running joins it, and one
   * that finds it finished reads its result. With `waitMs`, this returns
   * `running` (with the bytes sent so far) once that time passes; without it,
   * it waits for the end. A finished upload stays recorded in the box until
   * the caller has made it durable and calls
   * {@link finishWorkspaceFileExport}, so every request that joins it in the
   * meantime reads the same result.
   */
  async beginWorkspaceFileExport(
    req: {
      transferKey: string;
      path: string;
      sizeBytes: number;
      sha256: string;
      fingerprint: string;
      upload: () => Promise<WorkspaceFileExportRequest["upload"]>;
    },
    options: SandboxFilePathOptions & { waitMs?: number } = {},
  ): Promise<WorkspaceFileExportStep> {
    const shell = options.pathScope === "shell";
    const path = shell
      ? this.shellFilePath(req.path)
      : assertSafeRelPath(req.path, this.workspaceRoot);
    if (!Number.isSafeInteger(req.sizeBytes) || req.sizeBytes < 0) {
      throw new ChannelAValidationError("workspace export size is invalid");
    }
    const expectedSha256 = workspaceImportSha256(req.sha256);
    const fingerprint = req.fingerprint.trim();
    if (!fingerprint || fingerprint.length > 256 || /[\n\r]/u.test(fingerprint)) {
      throw new ChannelAValidationError("workspace export fingerprint is invalid");
    }
    let dir: string;
    try {
      dir = workspaceTransferDirectory("export", req.transferKey);
    } catch {
      throw new ChannelAValidationError("workspace export transfer key is invalid");
    }
    const frame = workspaceTransferFrame(req.transferKey);
    const markers = workspaceFileMarkers("EXPORT", frame);
    const launchedMarker = `__OPENGENI_WORKSPACE_EXPORT_${frame}_LAUNCHED__`;
    const stalledMarker = `__OPENGENI_WORKSPACE_EXPORT_${frame}_STALLED__`;
    const unreachableMarker = `__OPENGENI_WORKSPACE_EXPORT_${frame}_UNREACHABLE__`;
    const progress = workspaceExportProgress;
    const waitDeadline = options.waitMs === undefined ? undefined : Date.now() + options.waitMs;
    const follow = async () =>
      await this.followWorkspaceTransfer({
        dir,
        frame,
        progress,
        ...(waitDeadline !== undefined ? { waitMs: Math.max(0, waitDeadline - Date.now()) } : {}),
      });

    // A job for this upload that runs or has finished is joined; only a new
    // job asks for a signed target. A job for other contents of the same file
    // is not this upload.
    const found = await this.inspectWorkspaceExport(dir, frame, progress);
    let join =
      found.state.kind === "running" ||
      found.state.kind === "starting" ||
      found.state.kind === "done";
    if (
      join &&
      found.meta &&
      (found.meta.sizeBytes !== req.sizeBytes || found.meta.sha256 !== expectedSha256)
    ) {
      if (found.state.kind !== "done") {
        throw new ChannelAConflictError(
          `an earlier version of ${path} is still uploading; publish it again once that upload ends`,
        );
      }
      await this.removeWorkspaceTransfer(dir);
      join = false;
    }
    let followed: Awaited<ReturnType<typeof follow>>;
    if (join) {
      followed = await follow();
    } else {
      const upload = await req.upload();
      const config =
        "parts" in upload
          ? workspaceExportPartsConfig(upload, req.sizeBytes, this.transferTiming)
          : workspaceExportCurlConfig(upload, upload.expiresAt, this.transferTiming);
      // The file must still be exactly the one that was hashed, before and
      // after it is sent; its metadata proves that without reading it again.
      // Metadata alone misses a change that keeps it (a write through a
      // memory mapping, or a filesystem with coarse timestamps), so the bytes
      // actually sent are hashed as they stream out and must be the bytes
      // that were hashed: each part's first attempt feeds one whole-file
      // hash, and a retried part must send exactly what its first attempt
      // sent. Nothing reads the file an extra time for it.
      const unchanged = (when: string) =>
        `now=$(opengeni_fingerprint "$target") || { printf %s ${shellQuote(markers.unavailable)}; exit 70; }; if test "$now" != ${shellQuote(fingerprint)}; then printf '%s\\t%s' ${shellQuote(markers.integrity)} ${when}; exit 74; fi`;
      const changedWhileSent = `{ printf '%s\\t%s' ${shellQuote(markers.integrity)} sent; exit 74; }`;
      const hashUnavailable = `{ printf %s ${shellQuote(markers.unavailable)}; exit 73; }`;
      const sentFail = `if test "$sent" != 0; then if test "$sent" = 28; then ${workspaceTransferTimeoutSteps({ stalledMarker, unreachableMarker })}; fi; printf %s ${shellQuote(markers.unavailable)}; exit 73; fi`;
      const hasher = (fifo: string, out: string) =>
        `( opengeni_sha256_stdin <"$dir/${fifo}" >"$dir/${out}" 2>/dev/null ) &`;
      const sendRange = `tail -c +$((offset + 1)) "$target" | head -c "$length"`;
      const partCurl = `curl --config "$part_config" -H "Transfer-Encoding:" -H "Content-Length: $length" --upload-file - -o /dev/null ${CURL_TIMING_OUTPUT}`;
      const jobBody = [
        PORTABLE_REALPATH_EXISTING_FUNCTION,
        FILE_FINGERPRINT_FUNCTION,
        PORTABLE_SHA256_STDIN_FUNCTION,
        ...this.workspaceFileScript(path, markers, shell),
        // Whether a hasher's output is a whole sha256 (64 hex digits).
        `opengeni_hash_ok() { case "$1" in ''|*[!0-9a-f]*) return 1 ;; esac; test \${#1} = 64; }`,
        unchanged("before"),
        `opengeni_sha256_stdin </dev/null >/dev/null 2>&1 || { printf %s ${shellQuote(markers.unavailable)}; exit 70; }`,
        `rm -f "$dir/whole.fifo" "$dir/part.fifo"; mkfifo "$dir/whole.fifo" "$dir/part.fifo" || { printf %s ${shellQuote(markers.unavailable)}; exit 70; }`,
        `${hasher("whole.fifo", "whole.sha")} whole_hasher=$!`,
        ...("parts" in upload
          ? [
              // Each part is its byte range of the file, read in place and
              // sent with its exact length (never chunked), tried three times
              // with a growing, jittered pause. Its first attempt also feeds
              // the whole-file hash, all of it even when the attempt fails
              // midway; a retry is hashed on its own.
              'part_config="$dir/part.curl"',
              "done_bytes=0",
              'exec 5>"$dir/whole.fifo"',
              `while read -r _ number offset length; do awk -v n="$number" '$1 == "#part" { current = $2; next } current == n' "$config" >"$part_config" || exit 73; ${hasher("part.fifo", "part.sha")} part_hasher=$!; ${sendRange} | tee "$dir/part.fifo" "$dir/whole.fifo" | ${meteredCopyStage('"$dir/meter"')} | { ${partCurl}; c=$?; cat >/dev/null; exit $c; }; sent=$?; wait "$part_hasher"; first=$(cat "$dir/part.sha" 2>/dev/null); opengeni_hash_ok "$first" || ${hashUnavailable}; attempt=1; until test "$sent" = 0; do if test "$attempt" -ge 3; then ${sentFail}; fi; sleep $((attempt * 2 + RANDOM % (attempt * 2 + 1))); attempt=$((attempt + 1)); rm -f "$dir/meter"; ${hasher("part.fifo", "part.sha")} part_hasher=$!; ${sendRange} | tee "$dir/part.fifo" | ${meteredCopyStage('"$dir/meter"')} | ${partCurl}; sent=$?; wait "$part_hasher"; if test "$sent" = 0; then again=$(cat "$dir/part.sha" 2>/dev/null); opengeni_hash_ok "$again" || ${hashUnavailable}; test "$again" = "$first" || ${changedWhileSent}; fi; done; rm -f "$dir/meter"; done_bytes=$((done_bytes + length)); printf %s "$done_bytes" >"$dir/done"; done < <(grep '^#part ' "$config")`,
              'rm -f "$part_config"',
              "exec 5>&-",
            ]
          : [
              `${meteredCopyStage('"$dir/meter"')} <"$target" | tee "$dir/whole.fifo" | curl --config "$config" -H "Transfer-Encoding:" -H ${shellQuote(`Content-Length: ${req.sizeBytes}`)} --upload-file - -o /dev/null ${CURL_TIMING_OUTPUT}; sent=$?`,
              sentFail,
            ]),
        'wait "$whole_hasher"',
        // A hash that was never written whole (the hasher failed, or the
        // private directory is full) says nothing about the file.
        'whole=$(cat "$dir/whole.sha" 2>/dev/null)',
        `opengeni_hash_ok "$whole" || ${hashUnavailable}`,
        `test "$whole" = ${shellQuote(expectedSha256)} || ${changedWhileSent}`,
        unchanged("after"),
        `printf %s ${shellQuote(markers.ok)}`,
      ].join("; ");
      const staged = `${WORKSPACE_TRANSFER_ROOT}/staged-${crypto.randomUUID()}.curl`;
      const launch = [
        "set +e",
        "umask 077",
        `staged=${shellQuote(staged)}`,
        `dir=${shellQuote(dir)}`,
        ...workspaceTransferLaunchSteps({
          launchedMarker,
          unavailableMarker: markers.unavailable,
          jobScript: workspaceTransferJobScript(dir, jobBody),
          // What it uploads, so a later request can join it without hashing
          // the file again.
          claimFiles: [
            `printf '%s %s %s' ${shellQuote(String(req.sizeBytes))} ${shellQuote(expectedSha256)} ${shellQuote(fingerprint)} >"$dir/meta"`,
          ],
        }),
      ].join("; ");
      let launched: Awaited<ReturnType<SandboxChannelAService["launchWorkspaceTransferJob"]>>;
      let unsettled = false;
      let stillLaunching = false;
      try {
        await this.writePlacementPrivate(staged, config);
        launched = await this.launchWorkspaceTransferJob(launch);
        stillLaunching = launched.running;
      } catch (error) {
        unsettled = isNonReplayableCommandFault(error);
        throw error;
      } finally {
        // A launch that ended moved or removed the staged authority, and one
        // that never ran left it. One still running (replacing a lost job,
        // say) moves it itself; removing it now would take it from under it.
        if (!unsettled && !stillLaunching) {
          await this.session.deletePlacementPrivate?.(staged, this.runAs);
        }
      }
      // A launch still running became the job (or, on a very slow box, is
      // about to start or join it); a poll reports it as starting until then.
      if (!launched.running && !launched.stdout.includes(`${launchedMarker}\t`)) {
        throw new ChannelAUnavailableError("Workspace file upload is temporarily unavailable.");
      }
      followed = await follow();
    }
    if (followed.kind === "running") {
      return {
        state: "running",
        transferredBytes: Math.min(followed.transferredBytes, req.sizeBytes),
        sizeBytes: req.sizeBytes,
      };
    }
    throwWorkspaceFileMarkerError(followed, markers, path, "upload");
    if (followed.stdout.includes(unreachableMarker) || followed.exitCode === 76) {
      throw new ChannelAUnavailableError(
        workspaceTransferUnreachableMessage(this.transferConnectSeconds),
      );
    }
    if (followed.stdout.includes(stalledMarker) || followed.exitCode === 75) {
      throw new ChannelAUnavailableError(
        workspaceTransferStalledMessage(this.transferStallSeconds),
      );
    }
    if (followed.exitCode !== 0 || !followed.stdout.includes(markers.ok)) {
      throw new ChannelAUnavailableError("Workspace file upload is temporarily unavailable.");
    }
    return {
      state: "completed",
      digest: { path, sizeBytes: req.sizeBytes, sha256: expectedSha256 },
    };
  }

  /** Remove the finished upload job `transferKey` names, and its digest,
   * once the caller has made the upload durable. Removing an absent job is a
   * no-op; a job still running is stopped. */
  async finishWorkspaceFileExport(transferKey: string): Promise<void> {
    let exportDir: string;
    let digestDir: string;
    try {
      exportDir = workspaceTransferDirectory("export", transferKey);
      digestDir = workspaceTransferDirectory("digest", transferKey);
    } catch {
      throw new ChannelAValidationError("workspace export transfer key is invalid");
    }
    // One command for both: the finished upload and the digest it came from.
    await this.removeWorkspaceTransfer([exportDir, digestDir]);
  }

  /**
   * The upload job `transferKey` names, if one runs or has finished: what it
   * uploads and how far it got. A caller that knows the key (for example one
   * derived from the file's path) can join it with
   * {@link beginWorkspaceFileExport} without hashing the file again.
   * Given the file it uploads, a finished upload whose file has changed
   * since (by its fingerprint) is removed and reported as none, so a kept
   * result never stands for different bytes.
   */
  async peekWorkspaceFileExport(
    transferKey: string,
    file?: { path: string } & SandboxFilePathOptions,
  ): Promise<{
    state: "running" | "done";
    sizeBytes: number;
    sha256: string;
    fingerprint: string;
    transferredBytes: number;
  } | null> {
    let dir: string;
    try {
      dir = workspaceTransferDirectory("export", transferKey);
    } catch {
      throw new ChannelAValidationError("workspace export transfer key is invalid");
    }
    const frame = workspaceTransferFrame(transferKey);
    const found = await this.inspectWorkspaceExport(dir, frame, workspaceExportProgress);
    if (!found.meta) return null;
    if (found.state.kind === "running" || found.state.kind === "starting") {
      return {
        state: "running",
        ...found.meta,
        transferredBytes:
          found.state.kind === "running"
            ? Math.min(found.state.transferredBytes, found.meta.sizeBytes)
            : 0,
      };
    }
    if (found.state.kind === "done") {
      if (file) {
        const shell = file.pathScope === "shell";
        const path = shell
          ? this.shellFilePath(file.path)
          : assertSafeRelPath(file.path, this.workspaceRoot);
        const now = await this.workspaceFileFingerprint(
          path,
          workspaceFileMarkers("EXPORT", frame),
          shell,
        ).catch(() => null);
        if (now !== found.meta.fingerprint) {
          await this.finishWorkspaceFileExport(transferKey);
          return null;
        }
      }
      return { state: "done", ...found.meta, transferredBytes: found.meta.sizeBytes };
    }
    return null;
  }

  private async inspectWorkspaceExport(
    dir: string,
    frame: string,
    progress: string,
  ): Promise<{
    state: WorkspaceTransferState;
    meta: { sizeBytes: number; sha256: string; fingerprint: string } | null;
  }> {
    const peek = await this.runReadOnly({
      cmd: internalBashCommand(
        workspaceTransferPollScript({ dir, frame, waitSeconds: 0, progress }),
      ),
      yieldTimeMs: 30_000,
      maxOutputTokens: 2_048,
    });
    const state =
      peek.sessionId === undefined && peek.exitCode === 0
        ? parseWorkspaceTransferPoll(peek.stdout, frame)
        : null;
    if (!state) {
      throw new ChannelAUnavailableError("Workspace file transfer status is unavailable.");
    }
    const [size, sha256, ...fingerprint] = (
      parseWorkspaceTransferMeta(peek.stdout, frame) ?? ""
    ).split(" ");
    const sizeBytes = Number(size);
    const meta =
      Number.isSafeInteger(sizeBytes) &&
      sizeBytes >= 0 &&
      /^[0-9a-f]{64}$/u.test(sha256 ?? "") &&
      fingerprint.length > 0
        ? { sizeBytes, sha256: sha256!, fingerprint: fingerprint.join(" ") }
        : null;
    return { state, meta };
  }

  /** Shell steps that set `$target` to the resolved regular file at `path`,
   * failing with the frame's markers when it is missing or escapes the root.
   * A shell-scoped `path` is already the absolute path the shell opens and is
   * not confined to the root. */
  private workspaceFileScript(
    path: string,
    markers: WorkspaceFileMarkers,
    shell = false,
  ): string[] {
    if (shell) {
      return [
        `target=$(opengeni_realpath_existing ${shellQuote(path)}) || { printf %s ${shellQuote(markers.missing)}; exit 66; }`,
        `test -f "$target" || { printf %s ${shellQuote(markers.notFile)}; exit 65; }`,
      ];
    }
    const file = this.workspaceRoot ? this.joinRoot(path) : `./${path}`;
    return [
      `root=$(opengeni_realpath_existing ${shellQuote(this.providerWorkspaceRoot())}) || { printf %s ${shellQuote(markers.unavailable)}; exit 70; }`,
      `file=${shellQuote(file)}`,
      `target=$(opengeni_realpath_existing "$file") || { printf %s ${shellQuote(markers.missing)}; exit 66; }`,
      `case "$target" in "\${root%/}/"*) ;; *) printf %s ${shellQuote(markers.escape)}; exit 67 ;; esac`,
      `test -f "$target" || { printf %s ${shellQuote(markers.notFile)}; exit 65; }`,
    ];
  }

  /** Import one exact signed object into /workspace and wait for it, however
   * long the download takes. See {@link beginWorkspaceFileImport}. */
  async importWorkspaceFile(req: WorkspaceFileImportRequest): Promise<WorkspaceFileImportReceipt> {
    const step = await this.beginWorkspaceFileImport(req);
    if (step.state !== "completed") {
      throw new ChannelAUnavailableError("Workspace file import did not finish.");
    }
    return step.receipt;
  }

  /**
   * Import one exact signed object into /workspace. The signed URL is staged
   * outside the workspace and never enters argv, environment, stdout, events,
   * or the public receipt. The download runs in the box as a job keyed by the
   * operation (see workspace-transfer-job), into a hidden file beside the
   * destination, and is verified there. The job then puts it in place itself,
   * with the replacement authority of the request that started it, and
   * records a receipt of what it did as its result; every request that reads
   * the result only reads that receipt, so two requests that both find it
   * finished both report the same saved file, and a finished import nobody
   * reads still leaves its file in place (the reconciler reads its receipt).
   * With `waitMs`, this returns `running` (with the bytes received so far)
   * once that time passes; calling again with the same operation joins the
   * same download. Without it, it waits for the end. Target hashing makes
   * response-loss retries safe.
   */
  async beginWorkspaceFileImport(
    req: WorkspaceFileImportRequest,
    options: WorkspaceFileImportOptions = {},
  ): Promise<WorkspaceFileImportStep> {
    const routedImport = this.session.importWorkspaceFileOnResolvedBackend?.bind(this.session);
    // The routed composite currently returns the existing public receipt, which
    // distinguishes replay from mutation but not create from replace. Use it
    // only for non-replacing imports so fs.changed remains exact; replacement
    // callers retain the existing per-operation path until the receipt grows an
    // internal outcome field.
    if (routedImport && !req.overwrite && !req.mayReplaceExisting) {
      const result = await routedImport({
        request: req,
        workspaceRoot: this.workspaceRoot,
        revision: this.revision,
        ...(this.runAs ? { runAs: this.runAs } : {}),
        ...(options.waitMs !== undefined ? { waitMs: options.waitMs } : {}),
        ...(options.keepResult ? { keepResult: true } : {}),
        ...(options.alreadySaved ? { alreadySaved: options.alreadySaved } : {}),
      });
      if ("state" in result) {
        if (result.state !== "running" || result.sizeBytes !== req.sizeBytes) {
          throw new ChannelAUnavailableError("Workspace file import returned an invalid receipt.");
        }
        return result;
      }
      const receipt = result;
      const expectedRevision = this.revision + (receipt.replayed ? 0 : 1);
      if (
        receipt.destinationPath !== req.destinationPath ||
        receipt.sizeBytes !== req.sizeBytes ||
        receipt.sha256 !== req.sha256 ||
        receipt.revision !== expectedRevision
      ) {
        throw new ChannelAUnavailableError("Workspace file import returned an invalid receipt.");
      }
      this.revision = receipt.revision;
      if (!receipt.replayed) {
        await this.emitFsChanged(
          [
            {
              path: receipt.destinationPath,
              kind: "created",
              isDir: false,
              sizeBytes: receipt.sizeBytes,
            },
          ],
          "write",
        );
      }
      return { state: "completed", receipt };
    }

    const waitDeadline = options.waitMs === undefined ? undefined : Date.now() + options.waitMs;
    const operationId = workspaceImportOperationId(req.operationId).toLowerCase();
    const destinationPath = assertPortableWorkspaceFilePath(req.destinationPath);
    if (typeof req.overwrite !== "boolean" || typeof req.mayReplaceExisting !== "boolean") {
      throw new ChannelAValidationError("workspace import overwrite policy is invalid");
    }
    if (req.createParents !== undefined && typeof req.createParents !== "boolean") {
      throw new ChannelAValidationError("workspace import parent policy is invalid");
    }
    if (req.mayReplaceExisting && !req.overwrite) {
      throw new ChannelAValidationError("workspace import replacement authority is invalid");
    }
    if (!Number.isSafeInteger(req.sizeBytes) || req.sizeBytes < 0) {
      throw new ChannelAValidationError("workspace import size is invalid");
    }
    const expectedSha256 = workspaceImportSha256(req.sha256);
    const source = workspaceImportSource(req.source);
    const destination = this.workspaceRoot
      ? this.joinRoot(destinationPath)
      : `./${destinationPath}`;
    await this.assertConfinedMutationParent(destinationPath, {
      allowMissingParents: req.createParents === true,
      rejectFinalSymlink: true,
    });
    const dir = workspaceTransferDirectory("import", operationId);
    const frame = workspaceTransferFrame(operationId);
    const marker = (name: string) => `__OPENGENI_WORKSPACE_IMPORT_${frame}_${name}__`;
    const okMarker = marker("OK");
    const launchedMarker = marker("LAUNCHED");
    const conflictMarker = marker("CONFLICT");
    const missingMarker = marker("MISSING_PARENT");
    const escapeMarker = marker("ESCAPE");
    const unavailableMarker = marker("UNAVAILABLE");
    const integrityMarker = marker("INTEGRITY");
    const stalledMarker = marker("STALLED");
    const unreachableMarker = marker("UNREACHABLE");
    const goneMarker = marker("GONE");
    const appearedMarker = marker("APPEARED");
    const root = this.providerWorkspaceRoot();
    const tempName = `.opengeni-download-${operationId}.tmp`;
    // Where the partial file is, for the job's custody to remove it if the
    // job is lost together with its private directory (only an absolute
    // destination names it outside the job).
    const transferPartialPath = destination.startsWith("/")
      ? `${destination.slice(0, destination.lastIndexOf("/"))}/${tempName}`
      : undefined;
    const allowReplace = req.overwrite && req.mayReplaceExisting;
    const sized = shellQuote(String(req.sizeBytes));
    const fail = (markerText: string, code: number, cleanup = "") =>
      `{ ${cleanup}printf %s ${shellQuote(markerText)}; exit ${code}; }`;
    // Resolves `$parent_real`, the destination's confined parent, and `$target`.
    const resolveDestination = [
      PORTABLE_REALPATH_EXISTING_FUNCTION,
      `dir=${shellQuote(dir)}`,
      `root=$(opengeni_realpath_existing ${shellQuote(root)}) || ${fail(unavailableMarker, 70)}`,
      `destination=${shellQuote(destination)}`,
      'parent=$(dirname "$destination")',
      'name=$(basename "$destination")',
      'target="./$name"',
      ...(req.createParents ? [`mkdir -p -- "$parent" || ${fail(unavailableMarker, 70)}`] : []),
      `test -d "$parent" || ${fail(missingMarker, 66)}`,
      `test ! -L "$destination" || ${fail(escapeMarker, 68)}`,
      `cd -P -- "$parent" || ${fail(missingMarker, 66)}`,
      "parent_real=$(pwd -P)",
      `case "$parent_real" in "$root"|"\${root%/}/"*) ;; *) printf %s ${shellQuote(escapeMarker)}; exit 67 ;; esac`,
    ];
    const receipt = workspaceImportReceiptLine({
      operationId,
      destinationPath,
      sizeBytes: req.sizeBytes,
      sha256: expectedSha256,
    });
    // The job first checks a file already at the destination (hashing it,
    // through a meter, only when its size matches), so a retry of an import
    // that already finished reports it as replayed and a different file is a
    // conflict unless it may be replaced. In `download` mode it then
    // downloads into the hidden file beside the destination (the same
    // filesystem, so putting it in place is a rename), verifies it and puts
    // it in place; in `check` mode it only reports whether the destination
    // holds the file.
    const targetCheck = [
      PORTABLE_SHA256_FILE_FUNCTION,
      FILE_FINGERPRINT_FUNCTION,
      'target=$(cat "$dir/target") || exit 70',
      'allow=$(cat "$dir/replace" 2>/dev/null)',
      `if test -e "$target" || test -L "$target"; then if test -f "$target" && test ! -L "$target" && test "$(opengeni_size "$target")" = ${sized}; then digest=$( ${meteredCopyStage('"$dir/meter"')} <"$target" | opengeni_sha256_file /dev/stdin ); rm -f "$dir/meter"; if test "$digest" = ${shellQuote(expectedSha256)}; then ${receipt("replayed")}; printf '%s\\t%s' ${shellQuote(okMarker)} replayed; exit 0; fi; fi; if test "$(cat "$dir/mode" 2>/dev/null)" = check; then printf %s ${shellQuote(goneMarker)}; exit 71; fi; test "$allow" = 1 || { printf %s ${shellQuote(conflictMarker)}; exit 72; }; fi`,
      `if test "$(cat "$dir/mode" 2>/dev/null)" = check; then printf %s ${shellQuote(goneMarker)}; exit 71; fi`,
    ];
    const jobBody = [
      ...targetCheck,
      'temp=$(cat "$dir/temp") || exit 70',
      'rm -f "$temp"',
      // Whatever ends this job before its file is in place leaves no partial
      // file (once in place, there is none left to remove).
      `trap 'rm -f -- "$temp"' EXIT`,
      `curl --config "$config" --output "$temp" ${CURL_TIMING_OUTPUT}; fetched=$?; if test "$fetched" != 0; then if test "$fetched" = 28; then ${workspaceTransferTimeoutSteps({ stalledMarker, unreachableMarker })}; fi; printf %s ${shellQuote(unavailableMarker)}; exit 73; fi`,
      `bytes=$(wc -c <"$temp" | tr -d ' \\n') || ${fail(unavailableMarker, 70)}`,
      `digest=$(opengeni_sha256_file "$temp") || ${fail(unavailableMarker, 70)}`,
      `if test "$bytes" != ${sized} || test "$digest" != ${shellQuote(expectedSha256)}; then printf %s ${shellQuote(integrityMarker)}; exit 74; fi`,
      `chmod 0644 "$temp" || ${fail(unavailableMarker, 70)}`,
      // Put the verified download in place, with the replacement authority
      // recorded when it started. The destination is resolved again (its
      // parent must still be confined to the workspace), and nothing here
      // reads the file: the job already checked what was at the destination,
      // so a file that appeared there since is reported, never hashed.
      ...resolveDestination,
      `test "$temp" = "\${parent_real%/}/"${shellQuote(tempName)} || ${fail(unavailableMarker, 70)}`,
      `test -f "$temp" && test ! -L "$temp" && test "$(opengeni_size "$temp")" = ${sized} || ${fail(integrityMarker, 74)}`,
      `existed=0; if test -e "$target" || test -L "$target"; then existed=1; test "$allow" = 1 || ${fail(appearedMarker, 77)}; fi`,
      `if test "$allow" = 1; then mv -f -- "$temp" "$target" || ${fail(unavailableMarker, 70)}; else ln -- "$temp" "$target" 2>/dev/null || ${fail(appearedMarker, 77)}; rm -f -- "$temp"; fi`,
      `if test "$existed" = 1; then outcome=replaced; else outcome=created; fi`,
      receipt('"$outcome"'),
      `printf '%s\\t%s' ${shellQuote(okMarker)} "$outcome"`,
    ].join("; ");
    // The partial download, named for this operation beside the destination.
    // A job directory lost with its sandbox's /tmp no longer records it, so
    // its known name is removed too; a parent that resolves outside the
    // workspace is left alone.
    const removeTemp = [
      'temp=$(cat "$dir/temp" 2>/dev/null); test -n "$temp" && rm -f -- "$temp"',
      `(${[
        PORTABLE_REALPATH_EXISTING_FUNCTION,
        `root=$(opengeni_realpath_existing ${shellQuote(root)}) || exit 0`,
        `cd -P -- "$(dirname ${shellQuote(destination)})" 2>/dev/null || exit 0`,
        "here=$(pwd -P)",
        `case "$here" in "$root"|"\${root%/}/"*) rm -f -- ${shellQuote(tempName)} ;; esac`,
      ].join("; ")})`,
    ].join("; ");
    const throwPlacementError = (result: { stdout: string; exitCode: number | null }) => {
      if (result.stdout.includes(appearedMarker) || result.exitCode === 77) {
        throw new ChannelAConflictError(
          `destination was created by something else while this download ran: ${destinationPath}`,
        );
      }
      if (result.stdout.includes(conflictMarker) || result.exitCode === 72) {
        throw new ChannelAConflictError(
          `destination differs from this download: ${destinationPath}`,
        );
      }
      if (result.stdout.includes(missingMarker) || result.exitCode === 66) {
        throw new ChannelANotFoundError(`destination parent not found: ${destinationPath}`);
      }
      if (
        result.stdout.includes(escapeMarker) ||
        result.exitCode === 67 ||
        result.exitCode === 68
      ) {
        throw new ChannelAValidationError(
          `destination resolves outside workspace: ${destinationPath}`,
        );
      }
    };
    const replayedReceipt = {
      state: "completed" as const,
      receipt: {
        destinationPath,
        sizeBytes: req.sizeBytes,
        sha256: expectedSha256,
        replayed: true,
        revision: this.revision,
      },
    };
    const progress =
      'if test -f "$dir/meter"; then ' +
      meteredBytesExpression('"$dir/meter"') +
      '; else t=$(cat "$dir/temp" 2>/dev/null) && test -f "$t" && wc -c <"$t" | tr -d " \\n"; fi';
    // Start the job for this operation (or join the one already there). In
    // `check` mode a newly started job only checks the destination.
    const launchJob = async (mode: "download" | "check") => {
      const staged = `${WORKSPACE_TRANSFER_ROOT}/staged-${crypto.randomUUID()}.curl`;
      const launch = [
        "set +e",
        "umask 077",
        `staged=${shellQuote(staged)}`,
        ...resolveDestination,
        ...workspaceTransferLaunchSteps({
          launchedMarker,
          unavailableMarker,
          // A stopped download removes its partial file itself, so one that
          // idle containment ends leaves nothing in the workspace.
          jobScript: workspaceTransferJobScript(dir, jobBody, {
            onStop: 'temp=$(cat "$dir/temp" 2>/dev/null); test -n "$temp" && rm -f -- "$temp"',
          }),
          lostJobCleanup: removeTemp,
          claimFiles: [
            // The replacement authority of the request that started the
            // download is the one its result is put in place with.
            `printf %s ${allowReplace ? "1" : "0"} >"$dir/replace"`,
            `printf %s ${mode} >"$dir/mode"`,
            `printf '%s' "\${parent_real%/}/$name" >"$dir/target"`,
            `printf '%s' "\${parent_real%/}/"${shellQuote(tempName)} >"$dir/temp"`,
          ],
        }),
      ].join("; ");
      let launched: Awaited<ReturnType<SandboxChannelAService["launchWorkspaceTransferJob"]>>;
      let unsettled = false;
      let stillLaunching = false;
      try {
        await this.writePlacementPrivate(
          staged,
          workspaceImportCurlConfig(source.url, this.transferTiming),
        );
        launched = await this.launchWorkspaceTransferJob(
          launch,
          mode === "download" && transferPartialPath ? { transferPartialPath } : undefined,
        );
        stillLaunching = launched.running;
      } catch (error) {
        unsettled = isNonReplayableCommandFault(error);
        throw error;
      } finally {
        // A launch that ended moved or removed the staged authority; one that
        // never ran leaves it. Observation loss cannot authorize removing it,
        // and neither can a launch still running (replacing a lost job, say),
        // which moves it itself; a launch lost before that leaves a staged
        // file the next launch sweeps after an hour, long after it expired.
        if (!unsettled && !stillLaunching) {
          await this.session.deletePlacementPrivate?.(staged, this.runAs);
        }
      }
      throwPlacementError(launched);
      // A launch still running became the job (or, on a very slow box, is
      // about to start or join it); a poll reports it as starting until then.
      if (!launched.running && !launched.stdout.includes(`${launchedMarker}\t`)) {
        throw new ChannelAUnavailableError("Workspace file import is temporarily unavailable.");
      }
    };
    const follow = async () =>
      await this.followWorkspaceTransfer({
        dir,
        frame,
        progress,
        cleanup: removeTemp,
        ...(waitDeadline !== undefined ? { waitMs: Math.max(0, waitDeadline - Date.now()) } : {}),
      });

    await launchJob("download");
    let followed: Awaited<ReturnType<typeof follow>>;
    try {
      followed = await follow();
    } catch (error) {
      if (!(error instanceof WorkspaceTransferGoneError)) throw error;
      // The job is gone: it may have been lost, or it finished and its
      // result was recorded and removed. The caller's record tells first;
      // otherwise only the destination tells, so a job is started that only
      // checks it.
      if (await options.alreadySaved?.()) return replayedReceipt;
      await launchJob("check");
      followed = await follow();
    }
    if (followed.kind === "running") {
      return {
        state: "running",
        transferredBytes: Math.min(followed.transferredBytes, req.sizeBytes),
        sizeBytes: req.sizeBytes,
      };
    }
    throwPlacementError(followed);
    if (followed.stdout.includes(goneMarker) || followed.exitCode === 71) {
      throw new WorkspaceTransferGoneError("lost");
    }
    if (followed.stdout.includes(unreachableMarker) || followed.exitCode === 76) {
      throw new ChannelAUnavailableError(
        workspaceTransferUnreachableMessage(this.transferConnectSeconds),
      );
    }
    if (followed.stdout.includes(stalledMarker) || followed.exitCode === 75) {
      throw new ChannelAUnavailableError(
        workspaceTransferStalledMessage(this.transferStallSeconds),
      );
    }
    if (followed.stdout.includes(integrityMarker) || followed.exitCode === 74) {
      throw new ChannelAUnavailableError("Workspace file source failed integrity verification.");
    }
    const prefix = `${okMarker}\t`;
    const markerIndex = followed.stdout.indexOf(prefix);
    if (followed.exitCode !== 0 || markerIndex < 0) {
      throw new ChannelAUnavailableError("Workspace file import is temporarily unavailable.");
    }
    // The job put the file in place (or found it there) and recorded what it
    // did; every reader reports exactly that.
    const outcome = followed.stdout
      .slice(markerIndex + prefix.length)
      .split("\n")[0]
      ?.trim();
    if (outcome !== "created" && outcome !== "replaced" && outcome !== "replayed") {
      throw new ChannelAUnavailableError("Workspace file import returned an invalid receipt.");
    }
    if (!options.keepResult) await this.removeWorkspaceTransfer(dir);
    if (outcome === "replayed") return replayedReceipt;
    this.revision++;
    await this.emitFsChanged(
      [
        {
          path: destinationPath,
          kind: outcome === "created" ? "created" : "modified",
          isDir: false,
          sizeBytes: req.sizeBytes,
        },
      ],
      "write",
    );
    return {
      state: "completed",
      receipt: {
        destinationPath,
        sizeBytes: req.sizeBytes,
        sha256: expectedSha256,
        replayed: false,
        revision: this.revision,
      },
    };
  }

  /** Remove the finished import job of `operationId` (see the `keepResult`
   * option of {@link beginWorkspaceFileImport}), once its result is
   * recorded. Removing an absent job is a no-op; one still running is
   * stopped. */
  async finishWorkspaceFileImport(operationId: string): Promise<void> {
    let dir: string;
    try {
      dir = workspaceTransferDirectory("import", workspaceImportOperationId(operationId));
    } catch {
      throw new ChannelAValidationError("workspace import operation id is invalid");
    }
    await this.removeWorkspaceTransfer(dir);
  }

  /**
   * Follow the transfer job in `dir` until it ends, or until `waitMs` passes
   * (then `running`, with the job's `meta` line). A launch that has not
   * claimed its directory yet counts as running. A job that is gone or was
   * lost (its sandbox restarted or its process ended) ends here with a
   * {@link WorkspaceTransferGoneError}: it is removed, with `cleanup`, so
   * trying again starts afresh. A job that is gone may also have finished and
   * been removed by another request after it made the result durable, so a
   * caller that joined a running job checks that before reporting it lost. A
   * failed job is removed here; a successful one stays until its caller has
   * made the result durable and removes it.
   */
  private async followWorkspaceTransfer(input: {
    dir: string;
    frame: string;
    progress: string;
    cleanup?: string;
    waitMs?: number;
  }): Promise<
    | { kind: "running"; transferredBytes: number; meta: string | null }
    | { kind: "done"; exitCode: number; stdout: string }
  > {
    const deadline = input.waitMs === undefined ? Infinity : Date.now() + input.waitMs;
    for (;;) {
      const waitSeconds = Math.max(
        0,
        Math.min(WORKSPACE_TRANSFER_POLL_SECONDS, Math.floor((deadline - Date.now()) / 1_000)),
      );
      // A request that follows a transfer keeps going while it moves.
      this.extendDeadline?.((waitSeconds + 60) * 1_000 + WORKSPACE_TRANSFER_DEADLINE_MARGIN_MS);
      const result = await this.runReadOnly({
        cmd: internalBashCommand(
          workspaceTransferPollScript({
            dir: input.dir,
            frame: input.frame,
            waitSeconds,
            progress: input.progress,
          }),
        ),
        yieldTimeMs: (waitSeconds + 30) * 1_000,
        maxOutputTokens: 2_048,
      });
      const state =
        result.sessionId === undefined && result.exitCode === 0
          ? parseWorkspaceTransferPoll(result.stdout, input.frame)
          : null;
      if (!state) {
        throw new ChannelAUnavailableError("Workspace file transfer status is unavailable.");
      }
      if (state.kind === "done") {
        if (state.exitCode !== 0) await this.removeWorkspaceTransfer(input.dir, input.cleanup);
        return state;
      }
      if (state.kind === "absent" || state.kind === "lost") {
        await this.removeWorkspaceTransfer(input.dir, input.cleanup);
        throw new WorkspaceTransferGoneError(state.kind);
      }
      if (Date.now() >= deadline) {
        return {
          kind: "running",
          transferredBytes: state.kind === "running" ? state.transferredBytes : 0,
          meta: parseWorkspaceTransferMeta(result.stdout, input.frame),
        };
      }
    }
  }

  /** Stop a transfer job if it still runs and remove it, with `cleanup`. */
  private async removeWorkspaceTransfer(
    dir: string | readonly string[],
    cleanup?: string,
  ): Promise<void> {
    try {
      await this.runSynchronous({
        cmd: internalBashCommand(workspaceTransferRemoveScript(dir, cleanup)),
        maxOutputTokens: 256,
      });
    } catch (error) {
      if (isNonReplayableCommandFault(error)) throw error;
      // A job left behind is replaced by the next launch for its operation.
    }
  }
}

/** Reads the state of the workspace's repositories. @internal */
class ChannelAGit extends ChannelATransfers {
  /** Bind untracked regular-file descriptors to their repository root and lstat
   * identity before producing bytes. The final producer reads an already-open
   * descriptor rather than reopening the path, so a check→read symlink swap
   * cannot disclose a target outside the repository (or substitute another
   * in-repository inode). */
  private confinedUntrackedRegularFileCommand(target: string, body: string): string {
    const fileArg = target.startsWith("./") ? target : `./${target}`;
    return [
      PORTABLE_REALPATH_EXISTING_FUNCTION,
      PORTABLE_DESCRIPTOR_FUNCTIONS,
      `file=${shellQuote(fileArg)}`,
      'exec 3<"$file" || exit 66',
      'exec 4<"$file" || exit 66',
      'exec 5<"$file" || exit 66',
      "root=$(pwd -P) || exit 66",
      'target=$(opengeni_realpath_existing "$file") || exit 66',
      'case "$target" in "$root"|"${root%/}/"*) ;; *) exit 67 ;; esac',
      'test ! -L "$file" && test -f "$file" || exit 66',
      "opened3_identity=$(opengeni_fd_identity 3) || exit 66",
      "opened4_identity=$(opengeni_fd_identity 4) || exit 66",
      "opened5_identity=$(opengeni_fd_identity 5) || exit 66",
      'path_identity=$(opengeni_path_identity "$target") || exit 66',
      'test "$opened3_identity" = "$opened4_identity" || exit 66',
      'test "$opened3_identity" = "$opened5_identity" || exit 66',
      'test "$opened3_identity" = "$path_identity" || exit 66',
      body,
    ].join("; ");
  }

  /** The capture read's private index steers the read's diffs. */
  private gitReadCommand(command: string, options: GitCaptureReadOptions | undefined): string {
    const index = options?.privateIndex;
    if (!index) return command;
    if (!this.privateIndexes.has(index)) {
      throw new ChannelAValidationError("unknown private Git index");
    }
    return `${privateGitIndexEnvironment(index.location)}; ${command}`;
  }

  /**
   * The capture's status of one repository, in one provider operation. When
   * another Git process holds the repository's index lock, status could not
   * save its refresh and every diff would refresh the whole repository again,
   * so status then refreshes a private copy of the index that the diffs reuse
   * (the user's index and lock are never written); the caller must
   * {@link closePrivateGitIndex} a returned `privateIndex` on every path.
   * Without a lock, status reads and refreshes the user's index as
   * {@link gitStatus} does. Also returns Git's content-free status timings.
   */
  async gitCaptureStatus(path: string): Promise<GitCaptureStatusResult> {
    const repo = assertSafeRelPathOrRoot(path, this.workspaceRoot);
    if (this.signal?.aborted) throw new TurnSandboxCommandCancelledError(this.signal.reason);
    // The name is chosen here, so a transport retry reuses the same directory
    // and anything the operation may have left can be removed by name.
    const name = newPrivateGitIndexName();
    let parsed: ReturnType<typeof parseCaptureStatus> = null;
    try {
      const read = await this.readConfinedCommandBytes(
        repo,
        captureStatusCommand(name, GIT_STATUS_COMMAND),
        GIT_METADATA_MAX_BYTES + CAPTURE_STATUS_EXTRA_MAX_BYTES,
      );
      parsed = read.truncated ? null : parseCaptureStatus(read.bytes, name);
      // Status itself keeps the same limit as gitStatus.
      if (read.truncated || (parsed && parsed.status.byteLength > GIT_METADATA_MAX_BYTES)) {
        throw new ChannelAUnavailableError(
          "Workspace Git metadata exceeded the safe capture limit. Retry with a narrower path.",
        );
      }
      if (!parsed) {
        throw new ChannelAUnavailableError(
          "Workspace Git data is temporarily unavailable. Retry the operation.",
        );
      }
      const status = this.parseGitStatusBytes(parsed.status);
      if (typeof parsed.index === "string") {
        // A copy Git used that cannot be named here is removed by name.
        if (parsed.unnamed) await this.discardPrivateGitIndex(repo, name);
        return { status, privateIndex: null, index: parsed.index, report: parsed.report };
      }
      const privateIndex: PrivateGitIndex = Object.freeze({
        location: Object.freeze({ ...parsed.index }),
      });
      this.privateIndexes.set(privateIndex, repo);
      return { status, privateIndex, index: "private", report: parsed.report };
    } catch (error) {
      await this.discardPrivateGitIndex(repo, name);
      throw error;
    }
  }

  /** Best-effort removal of whatever a failed read may have left under its
   * name. Never throws. */
  private async discardPrivateGitIndex(repo: string, name: string): Promise<void> {
    try {
      await this.runInConfinedDirectory(repo, {
        cmd: privateGitIndexCloseCommand(name, null),
        maxOutputTokens: 1_024,
      });
    } catch {
      // Nothing more can be done without a reachable sandbox.
    }
  }

  /** Remove a private index. Runs even after the read was cancelled: cleanup
   * is not new work. Returns whether removal was confirmed. */
  async closePrivateGitIndex(index: PrivateGitIndex): Promise<boolean> {
    const repo = this.privateIndexes.get(index);
    if (repo === undefined) {
      throw new ChannelAValidationError("unknown private Git index");
    }
    this.privateIndexes.delete(index);
    const result = await this.runInConfinedDirectory(repo, {
      cmd: privateGitIndexCloseCommand(index.location.name, index.location.identity),
      maxOutputTokens: 1_024,
    });
    return result.exitCode === 0 && parsePrivateGitIndexClose(result.stdout);
  }

  async gitStatus(req: GitStatusRequest): Promise<GitStatusResponse> {
    const repo = assertSafeRelPathOrRoot(req.path, this.workspaceRoot);
    const status = await this.readConfinedCommandBytes(
      repo,
      GIT_STATUS_COMMAND,
      GIT_METADATA_MAX_BYTES,
    );
    if (status.truncated) {
      throw new ChannelAUnavailableError(
        "Workspace Git metadata exceeded the safe capture limit. Retry with a narrower path.",
      );
    }
    return this.parseGitStatusBytes(status.bytes);
  }

  private parseGitStatusBytes(bytes: Buffer): GitStatusResponse {
    const repoFrame = Buffer.from(`${GIT_STATUS_REPO_FRAME}${NUL}`);
    const notRepoFrame = Buffer.from(`${GIT_STATUS_REPO_FRAME}not-repo${NUL}`);
    if (bytes.equals(notRepoFrame)) {
      return {
        isRepo: false,
        head: null,
        headOid: null,
        detached: false,
        upstream: null,
        ahead: 0,
        behind: 0,
        files: [],
        revision: this.revision,
      };
    }
    if (!bytes.subarray(0, repoFrame.byteLength).equals(repoFrame)) {
      throw new ChannelAUnavailableError(
        "Workspace Git data is temporarily unavailable. Retry the operation.",
      );
    }
    return {
      ...parsePorcelainV2(decodeGitMetadataUtf8(bytes.subarray(repoFrame.byteLength))),
      revision: this.revision,
    };
  }

  async gitDiff(req: GitDiffRequest, options?: GitCaptureReadOptions): Promise<GitDiffResponse> {
    const repo = assertSafeRelPathOrRoot(req.path, this.workspaceRoot);
    // Validate a private index once before starting any provider operation.
    const scoped = (command: string) => this.gitReadCommand(command, options);
    scoped(":");
    const ctx = req.contextLines;
    // Selector precedence: refs > staged > worktree.
    let range = "";
    let rangeSetup = "";
    if (req.fromRef && req.mergeBase) {
      // Resolve the merge base in the same provider operation as the diff. A
      // missing ref or unrelated history fails the read, like any bad ref.
      const tip = req.toRef ? shellQuote(req.toRef) : "HEAD";
      rangeSetup = `opengeni_git_base="$(git merge-base ${shellQuote(req.fromRef)} ${tip})" || exit 128; `;
      range = req.toRef ? `"$opengeni_git_base" ${tip}` : '"$opengeni_git_base"';
    } else if (req.fromRef && req.toRef)
      range = `${shellQuote(req.fromRef)} ${shellQuote(req.toRef)}`;
    else if (req.fromRef) {
      if (req.fromRef === "HEAD") {
        // An unborn repository has no HEAD tree. `--cached` compares its index
        // to Git's empty tree and preserves staged additions. Resolve this in
        // the same provider operation as the diff instead of paying a dedicated
        // Modal round trip merely to probe HEAD.
        rangeSetup =
          "if git rev-parse --verify --quiet HEAD >/dev/null; then opengeni_git_range=HEAD; else opengeni_git_range=--cached; fi; ";
        range = '"$opengeni_git_range"';
      } else {
        range = shellQuote(req.fromRef);
      }
    } else if (req.staged) range = "--cached";
    const pathspec = req.pathspec.length ? ` -- ${req.pathspec.map(shellQuote).join(" ")}` : "";
    const gitCommand = (command: string) => scoped(`${rangeSetup}${command}`);

    // Capture tracked metadata, the complete ordinary patch, and all untracked
    // after-images concurrently. A normal review now completes in one provider
    // round; oversized captures retain the exact per-file fallback below.
    const [numstat, combinedPatch, combinedUntracked] = await settleConcurrentReads([
      this.readConfinedCommandBytes(
        repo,
        gitCommand(
          `git -c core.quotePath=false diff --no-color -z --numstat ${range}${pathspec}`.trim(),
        ),
        GIT_METADATA_MAX_BYTES,
      ),
      this.readConfinedCommandBytes(
        repo,
        gitCommand(
          `git -c core.quotePath=false diff --no-color -U${ctx} ${range}${pathspec}`.trim(),
        ),
        GIT_COMBINED_DIFF_MAX_BYTES,
      ),
      req.includeUntracked
        ? this.readConfinedCommandBytes(
            repo,
            scoped(
              untrackedSnapshotCommand(pathspec, req.maxBytesPerFile, this.untrackedSnapshotReader),
            ),
            GIT_COMBINED_DIFF_MAX_BYTES,
          )
        : Promise.resolve(null),
    ]);
    if (numstat.truncated) {
      throw new ChannelAUnavailableError(
        "Workspace Git metadata exceeded the safe capture limit. Retry with a narrower path.",
      );
    }
    const stats = parseNumstatZ(decodeGitMetadataUtf8(numstat.bytes));

    const readTrackedFile = async (stat: NumstatEntry): Promise<GitFileDiff> => {
      const target = stat.newPath;
      if (stat.binary) {
        return {
          path: target,
          oldPath: stat.oldPath,
          status: "modified",
          isBinary: true,
          isImage: isImagePath(target),
          additions: 0,
          deletions: 0,
          hunks: [],
          truncated: false,
        };
      }
      const patch = await this.readConfinedCommandBytes(
        repo,
        gitCommand(
          `git -c core.quotePath=false diff --no-color -U${ctx} ${range} -- ${shellQuote(target)}`.trim(),
        ),
        req.maxBytesPerFile,
      );
      const parsed = patch.truncated
        ? { hunks: [] as GitDiffHunk[], status: "modified" as GitFileStatusCode }
        : parseUnifiedPatch(patch.bytes.toString("utf8"));
      return {
        path: target,
        oldPath: stat.oldPath,
        status: parsed.status,
        isBinary: false,
        isImage: isImagePath(target),
        additions: stat.additions,
        deletions: stat.deletions,
        hunks: parsed.hunks,
        truncated: patch.truncated,
      };
    };

    const combinedSections = combinedPatch.truncated
      ? null
      : splitUnifiedPatchFiles(combinedPatch.bytes.toString("utf8"));
    const trackedFilesPromise: Promise<GitFileDiff[]> =
      combinedSections && combinedSections.length === stats.length
        ? Promise.resolve(
            stats.map((stat, index): GitFileDiff => {
              const target = stat.newPath;
              if (stat.binary) {
                return {
                  path: target,
                  oldPath: stat.oldPath,
                  status: "modified",
                  isBinary: true,
                  isImage: isImagePath(target),
                  additions: 0,
                  deletions: 0,
                  hunks: [],
                  truncated: false,
                };
              }
              const section = combinedSections[index] ?? "";
              const truncated = Buffer.byteLength(section, "utf8") > req.maxBytesPerFile;
              const parsed = truncated
                ? { hunks: [] as GitDiffHunk[], status: "modified" as GitFileStatusCode }
                : parseUnifiedPatch(section);
              return {
                path: target,
                oldPath: stat.oldPath,
                status: parsed.status,
                isBinary: false,
                isImage: isImagePath(target),
                additions: stat.additions,
                deletions: stat.deletions,
                hunks: parsed.hunks,
                truncated,
              };
            }),
          )
        : readGitFiles(stats, readTrackedFile);

    const shapeUntrackedSnapshot = (snapshot: CombinedUntrackedSnapshot): GitFileDiff => {
      let { sampled, sizeBytes, lineCount } = snapshot;
      if (snapshot.kind === "L") {
        if (sizeBytes !== sampled.length) {
          throw new ChannelAUnavailableError(
            "Workspace Git data changed during capture. Retry the operation.",
          );
        }
        lineCount = addedLines(sampled).length;
      } else {
        const expectedSampleSize =
          sizeBytes > req.maxBytesPerFile ? Math.min(sizeBytes, 8_192) : sizeBytes;
        if (sampled.length !== expectedSampleSize) {
          throw new ChannelAUnavailableError(
            "Workspace Git data changed during capture. Retry the operation.",
          );
        }
      }
      const truncated = sizeBytes > req.maxBytesPerFile || sampled.length > req.maxBytesPerFile;
      const bytes = truncated ? sampled.subarray(0, req.maxBytesPerFile) : sampled;
      const isBinary = sniffBinary(bytes);
      const hunkLines = !isBinary && !truncated ? addedLines(bytes) : [];
      return {
        path: snapshot.target,
        oldPath: null,
        status: "untracked",
        isBinary,
        isImage: isImagePath(snapshot.target),
        additions: isBinary ? 0 : lineCount,
        deletions: 0,
        hunks:
          hunkLines.length > 0
            ? [
                {
                  oldStart: 0,
                  oldLines: 0,
                  newStart: 1,
                  newLines: hunkLines.length,
                  header: `@@ -0,0 +1,${hunkLines.length} @@`,
                  lines: hunkLines,
                },
              ]
            : [],
        truncated,
      };
    };

    const readUntrackedFile = async (target: string): Promise<GitFileDiff> => {
      const fileArg = target.startsWith("./") ? target : `./${target}`;
      const regularBody = [
        "size=$(opengeni_fd_size 3) || exit 66",
        "line_count=$(wc -l <&3) || exit 66",
        'if [ "$size" -gt 0 ]; then last_byte=$(tail -c 1 <&4 | od -An -tu1 | tr -d " \\n") || exit 66; if [ "$last_byte" != "10" ]; then line_count=$((line_count + 1)); fi; fi',
        `capture_bytes="$size"; if [ "$size" -gt ${req.maxBytesPerFile} ]; then capture_bytes=8192; if [ "$size" -lt "$capture_bytes" ]; then capture_bytes="$size"; fi; fi`,
        'printf "F\\0%s\\0%s\\0" "$size" "$line_count"',
        'head -c "$capture_bytes" <&5',
      ].join("; ");
      const captured = await this.readConfinedCommandBytes(
        repo,
        [
          `file=${shellQuote(fileArg)}`,
          'if [ -L "$file" ]; then printf "L\\0"; readlink -n "$file" || exit 66',
          `elif [ -f "$file" ]; then ${this.confinedUntrackedRegularFileCommand(target, regularBody)}`,
          "else exit 66",
          "fi",
        ].join("; "),
        Math.max(req.maxBytesPerFile, 8_192) + 128,
      );
      if (captured.truncated || captured.bytes[1] !== 0) {
        throw new ChannelAUnavailableError(
          "Workspace Git data is temporarily unavailable. Retry the operation.",
        );
      }
      if (captured.bytes[0] === 0x4c) {
        const sampled = captured.bytes.subarray(2);
        return shapeUntrackedSnapshot({
          target,
          kind: "L",
          sizeBytes: sampled.length,
          lineCount: 0,
          sampled,
        });
      }
      if (captured.bytes[0] !== 0x46) {
        throw new ChannelAUnavailableError(
          "Workspace Git data is temporarily unavailable. Retry the operation.",
        );
      }
      const sizeEnd = captured.bytes.indexOf(0, 2);
      const lineCountEnd = captured.bytes.indexOf(0, sizeEnd + 1);
      const sizeBytes = safeInt(
        sizeEnd > 2 ? captured.bytes.toString("ascii", 2, sizeEnd) : undefined,
      );
      const lineCount = safeInt(
        lineCountEnd > sizeEnd + 1
          ? captured.bytes.toString("ascii", sizeEnd + 1, lineCountEnd)
          : undefined,
      );
      if (sizeBytes === null || lineCount === null) {
        throw new ChannelAUnavailableError(
          "Workspace Git data is temporarily unavailable. Retry the operation.",
        );
      }
      return shapeUntrackedSnapshot({
        target,
        kind: "F",
        sizeBytes,
        lineCount,
        sampled: captured.bytes.subarray(lineCountEnd + 1),
      });
    };

    let untrackedFilesPromise: Promise<GitFileDiff[]> = Promise.resolve([]);
    if (combinedUntracked) {
      if (!combinedUntracked.truncated) {
        untrackedFilesPromise = Promise.resolve(
          parseCombinedUntrackedSnapshots(combinedUntracked.bytes).map(shapeUntrackedSnapshot),
        );
      } else {
        untrackedFilesPromise = (async () => {
          const listing = await this.readConfinedCommandBytes(
            repo,
            scoped(
              `git -c core.quotePath=false ls-files --others --exclude-standard -z${pathspec}`,
            ),
            GIT_METADATA_MAX_BYTES,
          );
          if (listing.truncated) {
            throw new ChannelAUnavailableError(
              "Workspace Git metadata exceeded the safe capture limit. Retry with a narrower path.",
            );
          }
          return readGitFiles(
            decodeGitMetadataUtf8(listing.bytes).split(NUL).filter(Boolean),
            readUntrackedFile,
          );
        })();
      }
    }

    const [files, untrackedFiles] = await settleConcurrentReads([
      trackedFilesPromise,
      untrackedFilesPromise,
    ]);
    files.push(...untrackedFiles);
    return { files, revision: this.revision };
  }

  async gitLog(req: GitLogRequest): Promise<GitLogResponse> {
    const repo = assertSafeRelPathOrRoot(req.path, this.workspaceRoot);
    const fmt = `%H${US}%h${US}%P${US}%an${US}%ae${US}%at${US}%cn${US}%ce${US}%ct${US}%s${US}%b${RS}`;
    const pathspec = req.pathspec.length ? ` -- ${req.pathspec.map(shellQuote).join(" ")}` : "";
    const { stdout, exitCode } = await this.runInConfinedDirectory(repo, {
      cmd: `git log --format=${shellQuote(fmt)} -n${req.maxCount + 1} --skip=${req.skip} ${shellQuote(req.ref)}${pathspec}`,
    });
    if (exitCode !== null && exitCode !== 0) {
      return { commits: [], hasMore: false };
    }
    const records = stdout
      .split(RS)
      .map((r) => r.replace(/^\n/, ""))
      .filter((r) => r.trim().length > 0);
    const commits: GitCommit[] = [];
    for (const rec of records.slice(0, req.maxCount)) {
      const f = rec.split(US);
      if (f.length < 11) continue;
      commits.push({
        sha: f[0]!,
        shortSha: f[1]!,
        parents: (f[2] ?? "").trim() ? f[2]!.trim().split(" ") : [],
        author: { name: f[3]!, email: f[4]!, timestamp: safeInt(f[5]) ?? 0 },
        committer: { name: f[6]!, email: f[7]!, timestamp: safeInt(f[8]) ?? 0 },
        subject: f[9]!,
        body: f.slice(10).join(US),
        refs: [],
      });
    }
    return { commits, hasMore: records.length > req.maxCount };
  }

  async gitShow(req: GitShowRequest): Promise<GitShowResponse> {
    const repo = assertSafeRelPathOrRoot(req.path, this.workspaceRoot);
    if (req.filePath) {
      // Raw blob mode: ref:filePath -> bytes.
      const { stdout, exitCode } = await this.runInConfinedDirectory(repo, {
        cmd: `git cat-file blob ${shellQuote(`${req.ref}:${req.filePath}`)} 2>/dev/null | base64`,
      });
      if (exitCode !== null && exitCode !== 0 && stdout.trim() === "") {
        throw new ChannelANotFoundError(`blob not found: ${req.ref}:${req.filePath}`);
      }
      const bytes = Buffer.from(stdout.replace(/\n/g, ""), "base64");
      const truncated = bytes.byteLength > req.maxBytesPerFile;
      const clamped = truncated ? bytes.subarray(0, req.maxBytesPerFile) : bytes;
      const isBinary = sniffBinary(clamped);
      const encoding = req.encoding === "base64" || isBinary ? "base64" : "utf8";
      return {
        commit: null,
        files: [],
        blob: {
          content: encoding === "base64" ? clamped.toString("base64") : clamped.toString("utf8"),
          encoding,
          sizeBytes: clamped.byteLength,
          truncated,
        },
        revision: this.revision,
      };
    }
    // Commit mode: metadata + diff vs first parent.
    const log = await this.gitLog({
      path: req.path,
      ref: req.ref,
      maxCount: 1,
      skip: 0,
      pathspec: [],
    });
    const commit = log.commits[0] ?? null;
    const diff = await this.gitDiff({
      path: req.path,
      staged: false,
      includeUntracked: false,
      fromRef: `${req.ref}^`,
      toRef: req.ref,
      mergeBase: false,
      pathspec: [],
      contextLines: 3,
      maxBytesPerFile: req.maxBytesPerFile,
    });
    return { commit, files: diff.files, blob: null, revision: this.revision };
  }

  /**
   * Detect repo roots within every supported workspace layout.
   *
   * The platform normally seeds repositories at
   * `repos/<encoded-host>/<owner>/<repo>`, while explicit mount paths and
   * connected-machine layouts can be deeper. Do not reintroduce a fixed
   * maxdepth here. Traversal is
   * bounded instead by pruning known machine/build residue, a wall-clock
   * timeout, and a result limit. `.git` may be either a directory (ordinary
   * clone/submodule) or a file (linked worktree).
   *
   * Callers that persist an authoritative snapshot must use this detailed
   * result and surface an incomplete discovery. The compact `detectRepos()`
   * wrapper remains for capability negotiation, where the best available list
   * is preferable to failing the whole capabilities document.
   */
  async detectReposDetailed(options?: {
    /** Also report box load when discovery starts (content-free numbers). */
    hostPressure?: boolean;
  }): Promise<RepositoryDiscoveryResult> {
    const withPressure = options?.hostPressure === true;
    try {
      const discovery = [
        "find . -xdev",
        "\\( -name .git \\( -type d -o -type f \\) -print -prune \\)",
        "-o \\( -type d \\( -name node_modules -o -name .cache -o -name .local",
        "-o -name dist -o -name build -o -name target -o -name .venv",
        "-o -name __pycache__ -o -name .next \\) -prune \\)",
        // From a Mac's home folder, never enter the privacy-guarded folders
        // (see MAC_HOME_PRIVACY_GUARDED_DIRS).
        '${mac_home_prune[@]+"${mac_home_prune[@]}"}',
        "2>/dev/null",
      ].join(" ");
      // The status trailer is necessary for providers whose only structural
      // surface is `execCommand`: that fallback has stdout but no numeric exit
      // code. Without the trailer a timed-out discovery could look like a
      // successful authoritative zero-repo result.
      //
      // Do not use GNU `timeout` here. Connected Machines include macOS, whose
      // stock userland does not provide it. The watchdog kills `find` directly
      // after the wall-clock budget and records whether that kill won the race.
      // Its stdio is detached so cancelling a fast discovery cannot leave the
      // watchdog's `sleep` holding the provider output pipe open.
      const command = [
        ...(withPressure ? [HOST_PRESSURE_READ] : []),
        'results_file=$(mktemp "${TMPDIR:-/tmp}/opengeni-repository-discovery.XXXXXX") || exit 70',
        'timeout_file="${results_file}.timed-out"',
        "discovery_pid=",
        "watchdog_pid=",
        'cleanup() { if [ -n "$discovery_pid" ]; then kill "$discovery_pid" 2>/dev/null || true; fi; if [ -n "$watchdog_pid" ]; then kill "$watchdog_pid" 2>/dev/null || true; fi; rm -f "$results_file" "$timeout_file"; }',
        "abort() { trap - EXIT; cleanup; exit 143; }",
        "trap cleanup EXIT",
        "trap abort HUP INT TERM",
        MAC_HOME_GUARD_DETECT,
        "mac_home_prune=()",
        // `find` primaries (from `.`) that prune each skipped folder.
        'for mac_home_dir in ${mac_home_skip[@]+"${mac_home_skip[@]}"}; do mac_home_prune+=(-o -path "./$mac_home_dir" -prune); done',
        `${discovery} > "$results_file" &`,
        "discovery_pid=$!",
        // The watchdog must not inherit this shell's traps: stopped before it
        // resets them, it would run `cleanup` and delete the results.
        "trap - EXIT HUP INT TERM",
        '(sleeper_pid=; stop_watchdog() { if [ -n "$sleeper_pid" ]; then kill "$sleeper_pid" 2>/dev/null || true; wait "$sleeper_pid" 2>/dev/null || true; fi; exit 0; }; trap stop_watchdog HUP INT TERM; sleep 15 & sleeper_pid=$!; wait "$sleeper_pid"; sleeper_pid=; if kill -TERM "$discovery_pid" 2>/dev/null; then : > "$timeout_file"; fi) </dev/null >/dev/null 2>&1 &',
        "watchdog_pid=$!",
        "trap cleanup EXIT",
        "trap abort HUP INT TERM",
        'wait "$discovery_pid"',
        "status=$?",
        "discovery_pid=",
        'kill "$watchdog_pid" 2>/dev/null || true',
        'wait "$watchdog_pid" 2>/dev/null || true',
        "watchdog_pid=",
        'if [ "$status" -ne 0 ] && [ -f "$timeout_file" ]; then status=124; fi',
        `if [ "$status" -eq 0 ]; then awk 'NR <= ${REPOSITORY_DISCOVERY_LIMIT} { print } NR == ${
          REPOSITORY_DISCOVERY_LIMIT + 1
        } { print "${REPOSITORY_DISCOVERY_TRUNCATED_SENTINEL}" }' "$results_file"; fi`,
        ...(withPressure ? [`printf '\\n${HOST_PRESSURE_PREFIX}%s\\n' "$host_pressure"`] : []),
        `printf '\\n${REPOSITORY_DISCOVERY_STATUS_PREFIX}%s\\n' "$status"`,
        'exit "$status"',
      ].join("\n");
      const { stdout, exitCode } = await this.runReadOnly({
        cmd: internalBashCommand(command),
        workdir: this.providerWorkspaceRoot(),
        yieldTimeMs: 20_000,
        // At most 256 Unix paths (PATH_MAX each) plus the status trailer. This
        // prevents a provider's ordinary output cap from dropping the trailer
        // and making a partial list look complete.
        maxOutputTokens: 300_000,
      });
      const statusLine = stdout
        .split("\n")
        .find((line) => line.startsWith(REPOSITORY_DISCOVERY_STATUS_PREFIX));
      const embeddedStatus = statusLine
        ? Number.parseInt(statusLine.slice(REPOSITORY_DISCOVERY_STATUS_PREFIX.length), 10)
        : null;
      // The command always prints this trailer after discovery settles. Missing
      // means provider-side output truncation or an outer-shell failure, neither
      // of which is authoritative discovery even if exec reports exit 0.
      const status =
        Number.isInteger(embeddedStatus) && embeddedStatus === exitCode ? embeddedStatus : null;
      const pressureLine = withPressure
        ? stdout.split("\n").find((line) => line.startsWith(HOST_PRESSURE_PREFIX))
        : undefined;
      const hostPressure = withPressure
        ? {
            hostPressure: pressureLine
              ? parseHostPressure(pressureLine.slice(HOST_PRESSURE_PREFIX.length))
              : null,
          }
        : {};
      if (status === 124) {
        return { repos: [], complete: false, degradedReason: "command_timed_out", ...hostPressure };
      }
      if (status !== 0) {
        return { repos: [], complete: false, degradedReason: "command_failed", ...hostPressure };
      }
      const lines = stdout
        .split("\n")
        .map((l) => l.trim())
        .filter(
          (line) =>
            Boolean(line) &&
            !line.startsWith(REPOSITORY_DISCOVERY_STATUS_PREFIX) &&
            !(withPressure && line.startsWith(HOST_PRESSURE_PREFIX)),
        );
      const truncated = lines.includes(REPOSITORY_DISCOVERY_TRUNCATED_SENTINEL);
      const repos = [
        ...new Set(
          lines
            .filter((line) => line !== REPOSITORY_DISCOVERY_TRUNCATED_SENTINEL)
            .map((gitMarker) => dirnameAbs(stripDotSlash(gitMarker, "")) || ""),
        ),
      ].sort();
      return {
        repos,
        complete: !truncated,
        degradedReason: truncated ? "result_limit_exceeded" : null,
        ...hostPressure,
      };
    } catch {
      return {
        repos: [],
        complete: false,
        degradedReason: "command_failed",
        ...(withPressure ? { hostPressure: null } : {}),
      };
    }
  }

  /** Detect repo roots within the workspace (for the Git.repos capability). */
  async detectRepos(): Promise<string[]> {
    return (await this.detectReposDetailed()).repos;
  }

  protected repoWorkdir(rel: string): string | undefined {
    const safe = assertSafeRelPathOrRoot(rel, this.workspaceRoot);
    const joined = this.joinRoot(safe);
    return joined === "." ? this.workspaceRoot || undefined : joined;
  }

  /** Re-probe git after a mutation and emit git.changed (best-effort, used by the
   *  worker agent-turn side after FS-mutating tools). */
  async emitGitChanged(repoPath: string, reason: GitChangedPayload["reason"]): Promise<void> {
    try {
      const status = await this.gitStatus({ path: repoPath });
      const payload: GitChangedPayload = {
        head: status.head,
        dirty: status.files.length > 0,
        ahead: status.ahead,
        behind: status.behind,
        changedFileCount: status.files.length,
        reason,
        revision: this.revision,
        leaseEpoch: this.leaseEpoch,
      };
      await this.emitEvents([{ type: "git.changed", payload }]);
    } catch {
      // non-repo / git absent — no notification.
    }
  }
}

/** Searches the workspace's text with ripgrep. @internal */
class ChannelACodeSearch extends ChannelAGit {
  // ═════════════════════════ Code search (worker-only) ═══════════════════════

  /**
   * Run ripgrep read-only in the workspace root for the Jev `code_search` tool.
   * Arguments are checked against a closed allowlist (no `--pre`, `-z` or other
   * flags that run programs), so the command is provably read-only and skips
   * durable mutation admission. stdout is capped at `maxBytes`, gzip+base64
   * framed so providers that drop newlines or retain limited output cannot
   * corrupt it, and bounded by a wall-clock watchdog (not GNU `timeout`, which
   * stock macOS lacks). Resolves `available: false` when `rg` is not installed,
   * and throws when the box could not store the output whole (a full
   * temporary directory) rather than returning a prefix as complete.
   */
  async codeSearchRipgrep(
    args: readonly string[],
    options: { timeoutMs: number; maxBytes: number; maxTransferBytes?: number },
  ): Promise<CodeSearchRipgrepOutcome> {
    const argv = validateCodeSearchRipgrepArgs(args, this.workspaceRoot);
    // Paths cannot start with "-", so the last "--" separates options from paths.
    const separator = argv.lastIndexOf("--");
    const rgOptions = argv.slice(0, separator).map(shellQuote).join(" ");
    const rgPaths = argv.slice(separator).map(shellQuote).join(" ");
    const maxBytes = Math.max(1, Math.min(CODE_SEARCH_RG_MAX_BYTES, Math.floor(options.maxBytes)));
    const maxTransferBytes = Math.max(
      CODE_SEARCH_RG_CHUNK_BYTES,
      Math.min(
        CODE_SEARCH_RG_MAX_TRANSFER_BYTES,
        Math.floor(options.maxTransferBytes ?? CODE_SEARCH_RG_MAX_TRANSFER_BYTES),
      ),
    );
    const seconds = Math.max(1, Math.min(120, Math.ceil(options.timeoutMs / 1_000)));
    const script = [
      // Remove output a previous call could not fetch (worker gone mid-transfer).
      // The trailing slash makes find enter a symlinked /tmp, as on macOS.
      `find "\${TMPDIR:-/tmp}/" -maxdepth 1 -name 'opengeni-code-search.*' -mmin +15 -exec rm -f {} + 2>/dev/null`,
      'gz_file=$(mktemp "${TMPDIR:-/tmp}/opengeni-code-search.XXXXXX") || exit 70',
      'status_file="${gz_file}.status"',
      'timeout_file="${gz_file}.timed-out"',
      "keep_gz=",
      "search_pid=",
      "watchdog_pid=",
      'cleanup() { if [ -n "$search_pid" ]; then kill -TERM -- "-$search_pid" 2>/dev/null || kill "$search_pid" 2>/dev/null || true; fi; if [ -n "$watchdog_pid" ]; then kill "$watchdog_pid" 2>/dev/null || true; fi; rm -f "$status_file" "$timeout_file"; [ -n "$keep_gz" ] || rm -f "$gz_file"; }',
      "abort() { trap - EXIT; keep_gz=; cleanup; exit 143; }",
      "trap cleanup EXIT",
      "trap abort HUP INT TERM",
      `if ! command -v rg >/dev/null 2>&1; then printf '${CODE_SEARCH_RG_END}127:0__'; exit 0; fi`,
      // From a Mac's home folder, skip the privacy-guarded folders unless the
      // engine names them (see MAC_HOME_PRIVACY_GUARDED_DIRS).
      MAC_HOME_GUARD_DETECT,
      "mac_home_excludes=()",
      // ripgrep globs, anchored at the search's working directory. They come
      // after the engine's own globs, so they win over a glob naming one of
      // these folders; only a path naming it is searched.
      'for mac_home_dir in ${mac_home_skip[@]+"${mac_home_skip[@]}"}; do mac_home_excludes+=(-g "!/$mac_home_dir"); done',
      // Job control gives the pipeline its own process group, so the watchdog
      // and cleanup stop ripgrep itself rather than only the subshell. Output is
      // compressed once, straight into the kept file: providers retain only
      // about 1 MiB per output stream, and later chunks are fetched by name.
      // That TERM stops only ripgrep and head. The subshell and gzip ignore it
      // (bash 3.2 runs a trap before the pipeline ends), so a stopped search
      // still stores a whole member and records every stage's status.
      "set -m",
      `( trap '' TERM; ( trap - TERM; exec rg ${rgOptions} \${mac_home_excludes[@]+"\${mac_home_excludes[@]}"} ${rgPaths} ) 2>/dev/null | ( trap - TERM; exec head -c ${maxBytes + 1} ) | gzip -c > "$gz_file"; printf '%s %s %s' "\${PIPESTATUS[0]}" "\${PIPESTATUS[1]}" "\${PIPESTATUS[2]}" > "$status_file" ) </dev/null >/dev/null 2>&1 &`,
      "search_pid=$!",
      // The watchdog must not inherit this shell's traps: stopped before it
      // resets them, it would run `cleanup` and delete the results.
      "trap - EXIT HUP INT TERM",
      `(sleeper_pid=; stop_watchdog() { if [ -n "$sleeper_pid" ]; then kill "$sleeper_pid" 2>/dev/null || true; wait "$sleeper_pid" 2>/dev/null || true; fi; exit 0; }; trap stop_watchdog HUP INT TERM; sleep ${seconds} & sleeper_pid=$!; wait "$sleeper_pid"; sleeper_pid=; if kill -TERM -- "-$search_pid" 2>/dev/null; then : > "$timeout_file"; fi) </dev/null >/dev/null 2>&1 &`,
      "watchdog_pid=$!",
      "trap cleanup EXIT",
      "trap abort HUP INT TERM",
      'wait "$search_pid" 2>/dev/null',
      "search_pid=",
      'kill "$watchdog_pid" 2>/dev/null || true',
      'wait "$watchdog_pid" 2>/dev/null || true',
      "watchdog_pid=",
      "set +m",
      "rg_status= head_status= gzip_status=",
      'if [ -f "$status_file" ]; then read -r rg_status head_status gzip_status < "$status_file"; fi',
      '[ -n "$rg_status" ] || rg_status=125',
      "timed_out=0",
      'if [ -f "$timeout_file" ]; then timed_out=1; fi',
      // A full temporary directory cuts the member without a word, so decode it
      // end to end: that yields the raw size and fails on a cut or corrupt member.
      "stored=0",
      'if raw_size=$(set -o pipefail; gzip -dc < "$gz_file" 2>/dev/null | wc -c | tr -d \' \') && [ "$head_status" = 0 ] && [ "$gzip_status" = 0 ]; then stored=1; fi',
      '[ -n "$raw_size" ] || raw_size=0',
      "gz_size=$(wc -c < \"$gz_file\" | tr -d ' ')",
      '[ -n "$gz_size" ] || gz_size=0',
      "token=-",
      // The worker fails an unstored search that did not time out, so only
      // keep output it will fetch.
      `if [ "$gz_size" -gt ${CODE_SEARCH_RG_CHUNK_BYTES} ] && { [ "$stored" = 1 ] || [ "$timed_out" = 1 ]; }; then keep_gz=1; token=$(basename "$gz_file"); fi`,
      `printf '${CODE_SEARCH_RG_BEGIN}'`,
      `head -c ${CODE_SEARCH_RG_CHUNK_BYTES} "$gz_file" | base64 | tr -d '\\r\\n'`,
      `printf '${CODE_SEARCH_RG_END}%s:%s:%s:%s:%s:%s__' "$rg_status" "$timed_out" "$gz_size" "$token" "$raw_size" "$stored"`,
    ].join("\n");
    const { stdout, exitCode: providerExitCode } = await this.runReadOnly({
      cmd: internalBashCommand(script),
      workdir: this.providerWorkspaceRoot(),
      yieldTimeMs: (seconds + 15) * 1_000,
      maxOutputTokens: CODE_SEARCH_RG_FRAME_CHARS,
    });
    const trailer = CODE_SEARCH_RG_TRAILER.exec(stdout);
    if (providerExitCode !== 0 || !trailer) {
      throw new ChannelAUnavailableError("code search did not complete in this workspace");
    }
    const exitCode = Number.parseInt(trailer[1]!, 10);
    if (exitCode === 127) {
      return { available: false, stdout: "", exitCode: null, truncated: false, timedOut: false };
    }
    if (trailer[3] === undefined || trailer[5] === undefined) {
      throw new ChannelAUnavailableError("code search output trailer is malformed");
    }
    const timedOut = trailer[2] === "1";
    // A stopped search keeps the whole lines it stored. Otherwise a lost
    // status or a failed or corrupt store must not pass as complete output.
    if (!timedOut && exitCode === 125) {
      throw new ChannelAUnavailableError(
        "code search did not record its status on this machine; its temporary directory may be full",
      );
    }
    if (!timedOut && trailer[6] !== "1") {
      throw new ChannelAUnavailableError(CODE_SEARCH_RG_STORE_FAILED);
    }
    const first = decodeCodeSearchChunk(stdout, trailer.index);
    const reportedSize = Number.parseInt(trailer[3], 10);
    const rawSize = Number.parseInt(trailer[5], 10);
    const token = trailer[4] === "-" ? null : trailer[4]!;
    const parts = [first];
    let fetched = first.length;
    if (token !== null && reportedSize > fetched) {
      if (!CODE_SEARCH_RG_TOKEN.test(token)) {
        throw new ChannelAUnavailableError("code search output frame is malformed");
      }
      // A box that lies about its size never gets more than the transfer cap
      // fetched from it, nor more calls than that cap needs.
      const target = Math.min(reportedSize, maxTransferBytes);
      const maxCalls = Math.ceil(maxTransferBytes / CODE_SEARCH_RG_CHUNK_BYTES);
      for (let call = 0; call < maxCalls && fetched < target; call++) {
        const length = Math.min(CODE_SEARCH_RG_CHUNK_BYTES, target - fetched);
        const chunk = await this.codeSearchRipgrepChunk(
          token,
          fetched,
          length,
          fetched + length >= target,
        );
        if (chunk === null) break;
        parts.push(chunk);
        fetched += chunk.length;
        // A real box returns every byte asked for; a short chunk ends the
        // transfer and is reported as a cut.
        if (chunk.length < length) break;
      }
    }
    const transferCut = fetched < reportedSize;
    // The box already cut stdout at maxBytes + 1, so more decoded bytes than
    // that come from a broken or hostile box and are dropped as a cut.
    const compressed = Buffer.concat(parts);
    const raw = compressed.length
      ? await gunzipCodeSearchPrefix(compressed, maxBytes + 1)
      : Buffer.alloc(0);
    const rawCut = raw.length > maxBytes;
    // With nothing cut, the output must be exactly what the box verified.
    const sizeMismatch = !rawCut && !transferCut && !timedOut && raw.length !== rawSize;
    const truncated = rawCut || transferCut || sizeMismatch;
    let text = (rawCut ? raw.subarray(0, maxBytes) : raw).toString("utf8");
    if (truncated || timedOut) {
      // Drop the last partial line so every returned record is whole.
      const lastNewline = text.lastIndexOf("\n");
      text = lastNewline >= 0 ? text.slice(0, lastNewline + 1) : "";
    }
    return {
      available: true,
      stdout: text,
      exitCode: timedOut ? null : exitCode,
      truncated,
      timedOut,
    };
  }

  /**
   * Fetch one chunk of compressed ripgrep output kept on the box by a previous
   * codeSearchRipgrep call. The last fetch deletes the file. Null when the
   * file is gone.
   */
  private async codeSearchRipgrepChunk(
    token: string,
    offset: number,
    length: number,
    last: boolean,
  ): Promise<Buffer | null> {
    const script = [
      'f="${TMPDIR:-/tmp}/$1"',
      `if [ ! -f "$f" ]; then printf '${CODE_SEARCH_RG_END}0:0:0:missing__'; exit 0; fi`,
      `printf '${CODE_SEARCH_RG_BEGIN}'`,
      'tail -c +"$2" "$f" | head -c "$3" | base64 | tr -d \'\\r\\n\'',
      `printf '${CODE_SEARCH_RG_END}0:0:0:-__'`,
      'if [ "$4" = 1 ]; then rm -f "$f"; fi',
    ].join("\n");
    const { stdout, exitCode } = await this.runReadOnly({
      cmd: `${internalBashCommand(script)} opengeni-code-search ${shellQuote(token)} ${offset + 1} ${length} ${last ? 1 : 0}`,
      workdir: this.providerWorkspaceRoot(),
      yieldTimeMs: 30_000,
      maxOutputTokens: CODE_SEARCH_RG_FRAME_CHARS,
    });
    const trailer = CODE_SEARCH_RG_TRAILER.exec(stdout);
    if (exitCode !== 0 || !trailer) {
      throw new ChannelAUnavailableError("code search did not complete in this workspace");
    }
    if (trailer[4] === "missing") return null;
    const chunk = decodeCodeSearchChunk(stdout, trailer.index);
    if (chunk.length > length) {
      throw new ChannelAUnavailableError("code search output frame is malformed");
    }
    return chunk;
  }

  /** Classify workspace-relative paths for `code_search` path filters. */
  async codeSearchPathKinds(
    paths: readonly string[],
  ): Promise<Record<string, "file" | "directory" | "missing">> {
    const checked = paths.map((path) => {
      if (path.startsWith("-")) throw new ChannelAValidationError(`invalid path: ${path}`);
      return assertSafeRelPathOrRoot(path, this.workspaceRoot) || ".";
    });
    if (checked.length === 0) return {};
    // A path that resolves, through any symlink, into a credential directory is
    // reported missing: ripgrep follows a symlink named as a search root, so the
    // engine's own checks on the relative path cannot see it. `phys` fails when
    // it cannot resolve a path safely: without `realpath` (macOS before 13) a
    // directory is resolved with `pwd -P` and a symlinked file is refused.
    const script = [
      "phys() {",
      '  if command -v realpath >/dev/null 2>&1; then realpath "$1" 2>/dev/null; return 0; fi',
      '  if [ -d "$1" ]; then (cd "$1" 2>/dev/null && pwd -P); return 0; fi',
      '  if [ -L "$1" ]; then return 1; fi',
      '  d=$(cd "$(dirname "$1")" 2>/dev/null && pwd -P) && printf %s "$d/$(basename "$1")"',
      "  return 0",
      "}",
      "denied() {",
      '  r=$(phys "$1") || return 0',
      '  for c in "/$1/" "$r/"; do',
      "    c=$(printf %s \"$c\" | tr '[:upper:]' '[:lower:]')",
      `    case "$c" in ${CODE_SEARCH_CREDENTIAL_CASE}) return 0 ;; esac`,
      "  done",
      "  return 1",
      "}",
      `printf '${CODE_SEARCH_KINDS_BEGIN}'`,
      'for p in "$@"; do if denied "$p"; then printf m; elif [ -d "$p" ]; then printf d; elif [ -e "$p" ]; then printf f; else printf m; fi; done',
      `printf '${CODE_SEARCH_KINDS_END}'`,
    ].join("\n");
    const { stdout, exitCode } = await this.runReadOnly({
      cmd: `${internalBashCommand(script)} opengeni-code-search ${checked.map(shellQuote).join(" ")}`,
      workdir: this.providerWorkspaceRoot(),
      yieldTimeMs: 20_000,
      maxOutputTokens: 4_096,
    });
    const match = new RegExp(`${CODE_SEARCH_KINDS_BEGIN}([dfm]*)${CODE_SEARCH_KINDS_END}`).exec(
      stdout,
    );
    if (exitCode !== 0 || !match || match[1]!.length !== checked.length) {
      throw new ChannelAUnavailableError("code search path check did not complete");
    }
    const kinds: Record<string, "file" | "directory" | "missing"> = {};
    paths.forEach((path, index) => {
      const code = match[1]![index];
      kinds[path] = code === "d" ? "directory" : code === "f" ? "file" : "missing";
    });
    return kinds;
  }
}

export class SandboxChannelAService extends ChannelACodeSearch {
  /** Capability probe — the compact Channel-A projection. */
  capabilities(repos: string[] = []): SessionStructuredCapabilities {
    const s = this.session;
    const hasExec = Boolean(s.exec || s.execCommand);
    const hasFs = Boolean(s.readFile && (s.exec || s.execCommand || s.createEditor));
    return {
      FileSystem: {
        available: hasFs,
        readOnly: !(s.exec || s.createEditor),
        root: this.workspaceRoot,
      },
      Terminal: {
        events: hasExec,
        exec: hasExec,
        pty: { available: Boolean(s.supportsPty?.() && s.writeStdin) },
      },
      Git: { available: hasExec, repos },
    };
  }

  // ════════════════════════ Terminal exec + PTY (A2) ════════════════════════

  /** Run a bounded command to physical completion and return buffered output.
   *  A deadline cancels the exact provider operation, proves its process group
   *  absent, and settles any retained-process admission before returning 124.
   *  124 says the deadline ended the command, so it is returned only with that
   *  proof. A machine agent's failure past the deadline means the command's end
   *  was not proven (its agent was replaced or stopped answering and the
   *  command was handed to the session's ledger, or it never reached an agent):
   *  that failure is thrown as it is, since its message says what is known. */
  async terminalExec(req: TerminalExecRequest): Promise<TerminalExecResponse> {
    const abort = new AbortController();
    const abandonSignal = this.abandonSignal;
    const controller = createTurnToolCancellationController(
      abort.signal,
      abandonSignal ? { abandonSignal } : {},
    );
    const timeoutReason = new Error(`Terminal command exceeded ${req.timeoutMs}ms`);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      abort.abort(timeoutReason);
    }, req.timeoutMs);
    // An abandoned request cancels its command at once (a Connected Machine
    // command gets its OpCancel), instead of waiting for the command's own
    // timeout.
    const onAbandon = (): void => abort.abort(abandonSignal!.reason);
    abandonSignal?.addEventListener("abort", onAbandon, { once: true });
    if (abandonSignal?.aborted) onAbandon();
    const terminalWorkdir = this.terminalWorkdir(req.cwd);
    let r: Awaited<ReturnType<typeof controller.runSandboxCommandStructured>>;
    try {
      r = await controller.runSandboxCommandStructured(this.session, {
        cmd: req.command,
        ...(terminalWorkdir ? { workdir: terminalWorkdir } : {}),
        ...(this.runAs ? { runAs: this.runAs } : {}),
        yieldTimeMs: req.timeoutMs,
      });
      if (timedOut) {
        await controller.waitForQuiescence();
        r = {
          stdout: "",
          stderr: timeoutReason.message,
          exitCode: 124,
          wallTimeSeconds: req.timeoutMs / 1_000,
        };
      }
    } catch (error) {
      controller.cancel(error);
      await controller.waitForQuiescence();
      abandonSignal?.throwIfAborted();
      if (timedOut && error instanceof SelfhostedControlError) throw error;
      if (!timedOut && !(error instanceof TurnSandboxCommandCancelledError)) throw error;
      r = {
        stdout: "",
        stderr: timeoutReason.message,
        exitCode: 124,
        wallTimeSeconds: req.timeoutMs / 1_000,
      };
    } finally {
      clearTimeout(timer);
      abandonSignal?.removeEventListener("abort", onAbandon);
    }
    if (req.emitStream && (r.stdout || r.stderr)) {
      const events: { type: SessionEventType; payload: unknown }[] = [];
      const commandId = crypto.randomUUID();
      if (r.stdout)
        events.push({
          type: "sandbox.command.output.delta",
          payload: { stream: "stdout", chunk: r.stdout, commandId, seq: 0 },
        });
      if (r.stderr)
        events.push({
          type: "sandbox.command.output.delta",
          payload: { stream: "stderr", chunk: r.stderr, commandId, seq: 1 },
        });
      await this.emitEvents(events);
    }
    return {
      stdout: r.stdout,
      stderr: r.stderr,
      exitCode: r.exitCode,
      running: false,
      wallTimeSeconds: r.wallTimeSeconds,
    };
  }

  /** Open an interactive PTY: exec the shell with tty:true, yielding the numeric
   *  exec-session id the caller persists (ptyId<->execSessionId) so subsequent
   *  writeStdin can drive it. Returns the supportsInput gate (false when the
   *  backend has no writeStdin). The caller emits terminal.pty.started after it
   *  persists the row. */
  async ptyOpen(
    req: PtyOpenRequest,
    ptyId: string,
  ): Promise<{
    response: PtyOpenResponse;
    execSessionId: number | null;
    shell: string;
    initialOutput: string;
  }> {
    const supportsInput = Boolean(this.session.supportsPty?.() && this.session.writeStdin);
    const shell = req.shell ?? "/bin/bash";
    const r = await this.run({
      cmd: shell,
      workdir: this.terminalWorkdir(req.cwd),
      tty: true,
      login: true,
      yieldTimeMs: 250,
    });
    return {
      response: { ptyId, streamVia: "sse-events", supportsInput },
      execSessionId: typeof r.sessionId === "number" ? r.sessionId : null,
      shell,
      initialOutput: r.stdout,
    };
  }

  /** Drive an open PTY's stdin. Returns the drained output (the caller publishes
   *  it as terminal.pty.output.delta). Throws ChannelAUnsupportedError when the
   *  backend has no writeStdin. */
  async ptyWrite(_req: PtyWriteRequest, execSessionId: number, data: string): Promise<string> {
    const write =
      this.session.writeStdinForProcessMutation?.bind(this.session) ??
      this.session.writeStdin?.bind(this.session);
    if (!write) {
      throw new ChannelAUnsupportedError("interactive terminal unsupported on this backend");
    }
    // Capture the pinned source contract before the write settles and removes
    // its retained route. Guarded adapters throw on handle loss; their returned
    // output may legitimately contain the same text as a legacy loss banner.
    const typedHandleLoss = hasTypedExecHandleLoss(this.session, execSessionId);
    const out = await this.withPtyHandleConflict("write", () =>
      write({ sessionId: execSessionId, chars: data, yieldTimeMs: 250 }),
    );
    // The Modal exec surface reports a vanished exec-session as a NON-throwing
    // string ("write_stdin failed: session not found: N") that we used to stream
    // verbatim into the terminal. That happens when the persisted exec-session no
    // longer exists on the live box — historically the box-mismatch (resume_state
    // pointing at a rival box; fixed at the lease layer), or a genuine box
    // rollover after the PTY opened. Surface it as a typed CONFLICT so the route
    // returns 409 and the client cleanly RE-OPENS the PTY against the live box,
    // instead of writing a raw "session not found: 1" into the user's xterm.
    if (!typedHandleLoss && isExecSessionLostBanner(out, execSessionId)) {
      throw new ChannelAConflictError("pty session lost on the live box; reopen the terminal");
    }
    return stripExecBanner(out);
  }

  /** Resize an open PTY (SIGWINCH via stty against the exec-session). The SDK has
   *  no resize method; stty in the same tty session updates the geometry. */
  async ptyResize(req: PtyResizeRequest, execSessionId: number): Promise<void> {
    const write =
      this.session.writeStdinForProcessControl?.bind(this.session) ??
      this.session.writeStdin?.bind(this.session);
    if (!write) return;
    // Send a stty in-band on the same pty session.
    await this.withPtyHandleConflict("resize", () =>
      write({
        sessionId: execSessionId,
        chars: `stty cols ${req.cols} rows ${req.rows}\n`,
        yieldTimeMs: 50,
      }),
    );
  }

  /** Ask an open PTY to exit and return the exact provider banner. The routing
   * session settles durable process authority only when that banner proves this
   * locator exited or was lost; callers must keep metadata open otherwise. */
  async ptyClose(_req: PtyCloseRequest, execSessionId: number | null): Promise<string> {
    const write =
      this.session.writeStdinForProcessControl?.bind(this.session) ??
      this.session.writeStdin?.bind(this.session);
    if (execSessionId === null || !write) return "";
    return await this.withPtyHandleConflict(
      "close",
      () => write({ sessionId: execSessionId, chars: "\u0004", yieldTimeMs: 250 }), // EOF
    );
  }

  private async withPtyHandleConflict<T>(
    operation: "write" | "resize" | "close",
    run: () => Promise<T>,
  ): Promise<T> {
    try {
      return await run();
    } catch (error) {
      // A terminal handle conflict is not retained-command loss or exit proof.
      // In particular, failed close must not mark metadata closed or reopen it.
      if (
        error instanceof ModalProcessObservationUnavailableError &&
        error.reason === "missing_handle"
      ) {
        throw new ChannelAConflictError(
          operation === "close"
            ? "pty handle unavailable; close cannot be confirmed without provider exit proof"
            : "pty handle unavailable; reopen the terminal without replaying input",
        );
      }
      throw error;
    }
  }

  private terminalWorkdir(cwd: string): string | undefined {
    return this.repoWorkdir(cwd);
  }
}

// ════════════════════════════ pure parsers/helpers ══════════════════════════

// Strip the formatExecResponse banner (Chunk ID / Wall time / Process … / Output:)
// — only used when exec() is absent and we fall back to execCommand's string.
export function stripExecBanner(raw: string): string {
  const marker = raw.indexOf("\nOutput:\n");
  if (marker >= 0) return raw.slice(marker + "\nOutput:\n".length);
  if (raw.startsWith("Output:\n")) return raw.slice("Output:\n".length);
  return raw;
}

// Detect the provider's native-readFile workspace-escape rejection — a symlink
// whose target resolves outside the sandbox root. Modal phrases it "Sandbox path
// failed remote validation: workspace escape: <target>"; we match loosely so a
// wording tweak still classifies it. The caller must preserve the rejection;
// it must never fall back to a path that follows the escaping link.
function isWorkspaceEscapeError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? "");
  const lower = msg.toLowerCase();
  return (
    lower.includes("workspace escape") ||
    lower.includes("escapes the workspace") ||
    lower.includes("outside workspace") ||
    (lower.includes("remote validation") && lower.includes("escape"))
  );
}

/** Classify only provider errors that carry an explicit path-miss fact. Generic
 * 404s and "not found" text are unsafe here because they can describe the box or
 * session disappearing rather than the requested file. */
export function isDefinitePathNotFoundError(error: unknown): boolean {
  if (error instanceof ChannelANotFoundError) return true;
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; errno?: unknown; osNotFound?: unknown };
  return (
    candidate.osNotFound === true ||
    candidate.code === "ENOENT" ||
    candidate.errno === "ENOENT" ||
    candidate.errno === -2
  );
}

function sniffBinary(bytes: Buffer): boolean {
  const n = Math.min(bytes.byteLength, 8192);
  for (let i = 0; i < n; i++) if (bytes[i] === 0) return true;
  return false;
}

/** Git's -z metadata is byte-oriented. JavaScript's ordinary UTF-8 decode
 * replaces malformed bytes with U+FFFD; reissuing that replacement as a Git
 * pathspec would read a different path while claiming authority. Preserve only
 * byte-round-trippable UTF-8 and make every other path set unavailable. */
function decodeGitMetadataUtf8(bytes: Buffer): string {
  const decoded = bytes.toString("utf8");
  if (!Buffer.from(decoded, "utf8").equals(bytes)) {
    throw new ChannelAUnavailableError(
      "Workspace Git paths are not valid UTF-8 and cannot be captured authoritatively.",
    );
  }
  return decoded;
}

function addedLines(bytes: Buffer): GitDiffHunk["lines"] {
  if (bytes.length === 0) return [];
  const lines = bytes.toString("utf8").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((text, index) => ({
    type: "add",
    oldNo: null,
    newNo: index + 1,
    text,
  }));
}

type PlannedWriteFile = {
  index: number;
  requestPath: string;
  workspacePath: string;
  providerPath: string;
  sizeBytes: number;
  sha256: string;
  base64: string;
  /** Directory indexes from the shallowest ancestor to the file's parent. */
  chain: number[];
};

type WriteFilesPlan = {
  directory: string;
  directories: (WriteFilesScriptDirectory & { workspacePath: string })[];
  files: PlannedWriteFile[];
  directoryIndex: number;
};

/** Batch writes accept only plain relative segments: no absolute paths, dot
 * segments, backslashes, or control characters. */
function strictWorkspaceRelativePath(path: string, kind: "directory" | "file"): string {
  if (
    typeof path !== "string" ||
    !path ||
    path.length > 4_096 ||
    path.includes("\\") ||
    /[\u0000-\u001f\u007f]/u.test(path) ||
    path.split("/").some((segment) => !segment || segment === "." || segment === "..")
  ) {
    throw new ChannelAValidationError(`${kind} path must be a plain relative path: ${path}`);
  }
  return path;
}

function normalizeRelPath(p: string): string {
  const trimmed = (p ?? "").replace(/^\/+/, "").replace(/\/+$/, "");
  return trimmed;
}

function assertSafeRelPathOrRoot(p: string, workspaceRoot = ""): string {
  const portable = isWindowsConnectedMachinePath(workspaceRoot) ? p.replaceAll("\\", "/") : p;
  const segments = portable.split("/");
  if (segments.some((segment) => segment === "..")) {
    throw new ChannelAValidationError(`path traversal is not allowed: ${p}`);
  }
  if (!isConnectedMachineAbsolutePath(portable)) return normalizeRelPath(portable);

  if (!workspaceRoot || !connectedMachinePathWithinRoot(workspaceRoot, portable)) {
    throw new ChannelAValidationError(`absolute path is outside the workspace root: ${p}`);
  }
  return resolveConnectedMachinePath(workspaceRoot, portable);
}

// Relative paths remain supported for compatibility. An absolute path is valid
// only when the service has an absolute workspace root and the path stays under
// that root; the exact path is then forwarded to the selected target unchanged.
export function assertSafeRelPath(p: string, workspaceRoot = ""): string {
  const norm = assertSafeRelPathOrRoot(p, workspaceRoot);
  if (norm === "") throw new ChannelAValidationError("path is required");
  return norm;
}

function assertPortableWorkspaceFilePath(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 4_096 ||
    value !== value.trim() ||
    value.startsWith("/") ||
    /^[A-Za-z]:[\\/]/u.test(value) ||
    value.includes("\\") ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new ChannelAValidationError("workspace import destination path is invalid");
  }
  const segments = value.split("/");
  if (
    segments.some(
      (segment) =>
        segment.length < 1 ||
        segment === "." ||
        segment === ".." ||
        /[<>:"|?*]/u.test(segment) ||
        /[ .]$/u.test(segment) ||
        /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(segment),
    )
  ) {
    throw new ChannelAValidationError("workspace import destination path is invalid");
  }
  return value;
}

function workspaceImportOperationId(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)
  ) {
    throw new ChannelAValidationError("workspace import operation id is invalid");
  }
  return value;
}

function workspaceImportSha256(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/u.test(value)) {
    throw new ChannelAValidationError("workspace import checksum is invalid");
  }
  return value;
}

function workspaceImportSource(value: unknown): { url: string; expiresAt: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ChannelAValidationError("workspace import source is invalid");
  }
  const input = value as { url?: unknown; expiresAt?: unknown };
  if (
    typeof input.url !== "string" ||
    Buffer.byteLength(input.url) > 32 * 1_024 ||
    typeof input.expiresAt !== "string"
  ) {
    throw new ChannelAValidationError("workspace import source is invalid");
  }
  let url: URL;
  try {
    url = new URL(input.url);
  } catch {
    throw new ChannelAValidationError("workspace import source URL is invalid");
  }
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw new ChannelAValidationError("workspace import source URL is invalid");
  }
  const expiresAtMs = Date.parse(input.expiresAt);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
    throw new ChannelAUnavailableError("Workspace file source authority has expired.");
  }
  return { url: url.toString(), expiresAt: new Date(expiresAtMs).toISOString() };
}

/** How long a transfer may try to reach storage, and stop moving. */
type WorkspaceTransferTiming = { stallSeconds: number; connectSeconds: number };

function workspaceImportCurlConfig(url: string, timing: WorkspaceTransferTiming): string {
  const quoted = url.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  return [
    `url = "${quoted}"`,
    "location",
    "fail",
    "silent",
    "show-error",
    'proto = "=http,https"',
    'proto-redir = "=http,https"',
    `connect-timeout = ${timing.connectSeconds}`,
    // No total limit: a large file on a slow connection takes as long as it
    // takes. A transfer that stops moving fails.
    ...workspaceTransferStallCurlConfig(timing.stallSeconds),
  ].join("\n");
}

type WorkspaceFileMarkers = {
  ok: string;
  missing: string;
  notFile: string;
  escape: string;
  integrity: string;
  unavailable: string;
};

function workspaceFileMarkers(kind: "DIGEST" | "EXPORT", frame: string): WorkspaceFileMarkers {
  const marker = (name: string) => `__OPENGENI_WORKSPACE_${kind}_${frame}_${name}__`;
  return {
    ok: marker("OK"),
    missing: marker("MISSING"),
    notFile: marker("NOT_FILE"),
    escape: marker("ESCAPE"),
    integrity: marker("INTEGRITY"),
    unavailable: marker("UNAVAILABLE"),
  };
}

function throwWorkspaceFileMarkerError(
  result: { stdout: string; exitCode: number | null },
  markers: WorkspaceFileMarkers,
  path: string,
  action: "read" | "upload" = "upload",
): void {
  if (result.stdout.includes(markers.missing) || result.exitCode === 66) {
    throw new ChannelANotFoundError(`file not found: ${path}`);
  }
  if (result.stdout.includes(markers.escape) || result.exitCode === 67) {
    throw new ChannelAValidationError(`path resolves outside workspace: ${path}`);
  }
  if (result.stdout.includes(markers.notFile) || result.exitCode === 65) {
    throw new ChannelAValidationError(`path is not a regular file: ${path}`);
  }
  if (result.stdout.includes(markers.integrity) || result.exitCode === 74) {
    throw new ChannelAConflictError(
      workspaceFileChangedMessage(
        path,
        action === "read"
          ? "reading"
          : // The upload checks the file before, while (by hashing what it
            // sends) and after it sends it. Only the last check proves the
            // change happened during the upload.
            result.stdout.includes(`${markers.integrity}\tafter`)
            ? "uploading"
            : "after_read",
      ),
    );
  }
}

/** What a transfer reports when the file changed under it. `after_read` is a
 * change found between reading (hashing) the file and sending it. */
export function workspaceFileChangedMessage(
  path: string,
  when: "reading" | "uploading" | "after_read",
): string {
  const phase =
    when === "reading"
      ? "while it was being read"
      : when === "uploading"
        ? "while it was being uploaded"
        : "after it was read";
  return `file changed ${phase}: ${path}; publish it again once it stops changing`;
}

/** Bytes an upload job has sent: the parts it finished and the one moving. */
const workspaceExportProgress =
  `d=$(cat "$dir/done" 2>/dev/null); m=$( ${meteredBytesExpression('"$dir/meter"')} ); ` +
  "echo $(( ${d:-0} + ${m:-0} ))";

/** curl fails a transfer that moves less than a byte a second for this long
 * (by default two minutes); there is no total time limit. */
export const WORKSPACE_TRANSFER_STALL_SECONDS = 120;

/** Shell steps, after a curl run that wrote `-w '%{time_pretransfer}'` to
 * `$dir/curl.w` and exited 28 (a timeout): a transfer that never began timed
 * out reaching storage (the connect timeout), one that began stopped moving
 * (the stall timeout). Each prints its marker and exits. */
function workspaceTransferTimeoutSteps(input: {
  stalledMarker: string;
  unreachableMarker: string;
  cleanup?: string;
}): string {
  const cleanup = input.cleanup ?? "";
  return `case "$(cat "$dir/curl.w" 2>/dev/null)" in ''|*[1-9]*) ${cleanup}printf %s ${shellQuote(input.stalledMarker)}; exit 75 ;; *) ${cleanup}printf %s ${shellQuote(input.unreachableMarker)}; exit 76 ;; esac`;
}

/** curl options that record when its transfer began, for
 * {@link workspaceTransferTimeoutSteps}. */
const CURL_TIMING_OUTPUT = `-w '%{time_pretransfer}' >"$dir/curl.w" 2>/dev/null`;

function workspaceTransferStallCurlConfig(seconds: number): string[] {
  return ["speed-limit = 1", `speed-time = ${seconds}`];
}

function workspaceExportCurlConfig(
  target: { url: string; requiredHeaders?: Readonly<Record<string, string>> },
  expiresAt: string,
  timing: WorkspaceTransferTiming,
): string {
  const source = workspaceImportSource({ url: target.url, expiresAt });
  const quote = (value: string) => value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  const headers = Object.entries(target.requiredHeaders ?? {}).map(([name, value]) => {
    if (
      !/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/u.test(name) ||
      typeof value !== "string" ||
      value.length > 4_096 ||
      /[\u0000-\u001f\u007f]/u.test(value)
    ) {
      throw new ChannelAValidationError("workspace export upload header is invalid");
    }
    return `header = "${quote(`${name}: ${value}`)}"`;
  });
  return [
    `url = "${quote(source.url)}"`,
    ...headers,
    "fail",
    "silent",
    "show-error",
    'proto = "=http,https"',
    `connect-timeout = ${timing.connectSeconds}`,
    ...workspaceTransferStallCurlConfig(timing.stallSeconds),
  ].join("\n");
}

/** The private file a part upload reads: each part's curl configuration
 * after a `#part <number> <offset> <length>` line. */
function workspaceExportPartsConfig(
  upload: Extract<WorkspaceFileExportRequest["upload"], { parts: unknown }>,
  sizeBytes: number,
  timing: WorkspaceTransferTiming,
): string {
  let next = 0;
  const blocks = upload.parts.map((part, index) => {
    if (
      part.partNumber !== index + 1 ||
      part.offset !== next ||
      !Number.isSafeInteger(part.sizeBytes) ||
      part.sizeBytes <= 0
    ) {
      throw new ChannelAValidationError("workspace export upload parts are invalid");
    }
    next += part.sizeBytes;
    return [
      `#part ${part.partNumber} ${part.offset} ${part.sizeBytes}`,
      workspaceExportCurlConfig(part, upload.expiresAt, timing),
    ].join("\n");
  });
  if (blocks.length === 0 || next !== sizeBytes) {
    throw new ChannelAValidationError("workspace export upload parts do not cover the file");
  }
  return `${blocks.join("\n")}\n`;
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

// GNU realpath's `-e --` is not accepted by stock macOS. Require the candidate
// to exist ourselves, prefix relative option-like paths, and then use the
// common realpath invocation on both GNU and BSD implementations.
const PORTABLE_REALPATH_EXISTING_FUNCTION = [
  'opengeni_realpath_existing() { local candidate="$1"',
  'case "$candidate" in /*) ;; *) candidate="./$candidate" ;; esac',
  '[ -e "$candidate" ] || [ -L "$candidate" ] || return 1',
  'realpath "$candidate"',
  "}",
].join("; ");

/** Run control-plane-generated Bash without user/provider startup files. The
 * marker protocol is private control data; profile output must not corrupt it. */
function internalBashCommand(script: string): string {
  return `env -u BASH_ENV bash --noprofile --norc -c ${shellQuote(script)}`;
}

/**
 * Capture every untracked after-image in one provider operation. The frame is
 * length-delimited, so arbitrary file bytes cannot be mistaken for control
 * data. Regular files keep descriptor/inode confinement; symlinks expose only
 * their link text.
 *
 * `auto` reads all files in one interpreter process; the shell loop below
 * starts about twenty programs per file and is kept, byte-identical, where
 * that interpreter cannot run (and as `shell` for tests).
 */
export function untrackedSnapshotCommand(
  pathspec: string,
  maxBytesPerFile: number,
  reader: "auto" | "shell" = "auto",
): string {
  return [
    PORTABLE_REALPATH_EXISTING_FUNCTION,
    PORTABLE_DESCRIPTOR_FUNCTIONS,
    'list=$(mktemp "${TMPDIR:-/tmp}/opengeni-untracked-list.XXXXXX") || exit 70',
    'snap=""',
    'cleanup_untracked() { rm -f "$list"; if [ -n "$snap" ]; then rm -f "$snap"; fi; }',
    "trap cleanup_untracked EXIT",
    `git -c core.quotePath=false ls-files --others --exclude-standard -z${pathspec} >"$list" || exit 66`,
    ...(reader === "auto" ? untrackedSnapshotReaderInvocation(maxBytesPerFile) : []),
    `printf '${GIT_UNTRACKED_CAPTURE_FRAME}\\0'`,
    'while IFS= read -r -d "" target; do',
    '  file="./$target"',
    '  snap=$(mktemp "${TMPDIR:-/tmp}/opengeni-untracked-snapshot.XXXXXX") || exit 70',
    '  if [ -L "$file" ]; then',
    "    kind=L",
    '    readlink -n "$file" >"$snap" || exit 66',
    '    size=$(wc -c <"$snap" | tr -d " \\n")',
    "    line_count=0",
    '  elif [ -f "$file" ]; then',
    "    kind=F",
    '    exec 3<"$file" || exit 66',
    '    exec 4<"$file" || exit 66',
    '    exec 5<"$file" || exit 66',
    "    root=$(pwd -P) || exit 66",
    '    target_path=$(opengeni_realpath_existing "$file") || exit 66',
    '    case "$target_path" in "$root"|"${root%/}/"*) ;; *) exit 67 ;; esac',
    '    test ! -L "$file" && test -f "$file" || exit 66',
    "    opened3_identity=$(opengeni_fd_identity 3) || exit 66",
    "    opened4_identity=$(opengeni_fd_identity 4) || exit 66",
    "    opened5_identity=$(opengeni_fd_identity 5) || exit 66",
    '    path_identity=$(opengeni_path_identity "$target_path") || exit 66',
    '    test "$opened3_identity" = "$opened4_identity" || exit 66',
    '    test "$opened3_identity" = "$opened5_identity" || exit 66',
    '    test "$opened3_identity" = "$path_identity" || exit 66',
    "    size=$(opengeni_fd_size 3) || exit 66",
    "    line_count=$(wc -l <&3) || exit 66",
    '    if [ "$size" -gt 0 ]; then last_byte=$(tail -c 1 <&4 | od -An -tu1 | tr -d " \\n") || exit 66; if [ "$last_byte" != "10" ]; then line_count=$((line_count + 1)); fi; fi',
    `    capture_bytes="$size"; if [ "$size" -gt ${maxBytesPerFile} ]; then capture_bytes=8192; if [ "$size" -lt "$capture_bytes" ]; then capture_bytes="$size"; fi; fi`,
    '    if [ "$capture_bytes" -gt 0 ]; then head -c "$capture_bytes" <&5 >"$snap" || exit 66; else : >"$snap"; fi',
    "    exec 3<&- 4<&- 5<&-",
    "  else",
    "    exit 66",
    "  fi",
    '  body_bytes=$(wc -c <"$snap" | tr -d " \\n")',
    '  printf "%s\\0%s\\0%s\\0%s\\0%s\\0" "$kind" "$target" "$size" "$line_count" "$body_bytes"',
    '  cat "$snap"',
    '  rm -f "$snap"',
    '  snap=""',
    'done <"$list"',
    'printf "E\\0"',
  ].join("\n");
}

const HOST_PRESSURE_PREFIX = "__OPENGENI_HOST_PRESSURE__:";

/** Read box load into "$host_pressure" without starting a program per file:
 * only shell builtins over /proc, plus one `getconf`. Missing files are
 * skipped, so macOS and restricted containers report nothing. */
const HOST_PRESSURE_READ = [
  "host_pressure=",
  "for host_kind in cpu io memory; do",
  '  if [ -r "/proc/pressure/$host_kind" ]; then',
  '    while read -r host_scope host_rest; do host_pressure="$host_pressure $host_kind.$host_scope $host_rest;"; done < "/proc/pressure/$host_kind"',
  "  fi",
  "done",
  "if [ -r /proc/meminfo ]; then",
  '  while read -r host_key host_value host_rest; do if [ "$host_key" = "MemAvailable:" ]; then host_pressure="$host_pressure memavailable_kb=$host_value;"; fi; done < /proc/meminfo',
  "fi",
  'if [ -r /proc/loadavg ]; then read -r host_l1 host_l5 host_rest < /proc/loadavg; host_pressure="$host_pressure load1=$host_l1 load5=$host_l5;"; fi',
  'host_cpus=$(getconf _NPROCESSORS_ONLN 2>/dev/null) && host_pressure="$host_pressure cpus=$host_cpus;"',
].join("\n");

/** Keep only known numeric fields; anything else is dropped. */
export function parseHostPressure(line: string): HostPressure | null {
  const pressure: HostPressure = {};
  const number = (text: string | undefined): number | undefined => {
    if (text === undefined || !/^\d{1,12}(?:\.\d{1,4})?$/.test(text)) return undefined;
    const value = Number(text);
    return Number.isFinite(value) ? value : undefined;
  };
  for (const part of line.split(";")) {
    const trimmed = part.trim();
    const psi = /^(cpu|io|memory)\.(some|full) avg10=(\S+) avg60=(\S+)/.exec(trimmed);
    if (psi) {
      const [, kind, scope, avg10, avg60] = psi;
      const ten = number(avg10);
      const sixty = number(avg60);
      if (kind === "cpu" && scope === "some") {
        if (ten !== undefined) pressure.cpuSome10 = ten;
        if (sixty !== undefined) pressure.cpuSome60 = sixty;
      } else if (kind === "io" && scope === "some") {
        if (ten !== undefined) pressure.ioSome10 = ten;
        if (sixty !== undefined) pressure.ioSome60 = sixty;
      } else if (kind === "io" && scope === "full") {
        if (ten !== undefined) pressure.ioFull10 = ten;
      } else if (kind === "memory" && scope === "some") {
        if (ten !== undefined) pressure.memorySome10 = ten;
      } else if (kind === "memory" && scope === "full") {
        if (ten !== undefined) pressure.memoryFull10 = ten;
      }
      continue;
    }
    for (const field of trimmed.split(" ")) {
      const [key, text] = field.split("=");
      const value = number(text);
      if (value === undefined) continue;
      if (key === "memavailable_kb") pressure.memAvailableMiB = Math.round(value / 1024);
      else if (key === "load1") pressure.load1 = value;
      else if (key === "load5") pressure.load5 = value;
      else if (key === "cpus") pressure.cpus = value;
    }
  }
  return Object.keys(pressure).length > 0 ? pressure : null;
}

/** Some provider exec streams drop newline bytes. Header, base64 body, and
 * trailer remain authoritative without the `printf` separators. */
function parseGitChunkCapture(stdout: string): {
  producerStatus: string;
  sizeBytes: string;
  sha256: string;
  offset: string;
  capturedBytes: string;
  encoded: string;
} | null {
  const start = stdout.indexOf(GIT_CHUNK_FRAME);
  const end = stdout.lastIndexOf(GIT_CHUNK_FRAME_END);
  if (start < 0 || end < 0 || start >= end) return null;
  let body = stdout.slice(start, end);
  if (body.endsWith("\r\n")) body = body.slice(0, -2);
  else if (body.endsWith("\n")) body = body.slice(0, -1);
  const header = new RegExp(
    `^${GIT_CHUNK_FRAME}\\t(\\d+)\\t(\\d+)\\t([0-9a-f]{64})\\t(\\d+)\\t(\\d+)(?:\\r?\\n)?`,
  ).exec(body);
  if (!header) return null;
  return {
    producerStatus: header[1]!,
    sizeBytes: header[2]!,
    sha256: header[3]!,
    offset: header[4]!,
    capturedBytes: header[5]!,
    encoded: body.slice(header[0].length),
  };
}

/** Some provider exec streams drop newline bytes. The OK marker is still
 * authoritative without the trailing newline from `printf`. */
function parseConfinedCommandStdout(
  stdout: string,
  frameId: string,
): { payload: string; exitCode: number } | null {
  const marker = `__OPENGENI_FS_CONFINED_${frameId}_OK__`;
  const successIndex = stdout.indexOf(marker);
  if (successIndex < 0) return null;
  let payloadStart = successIndex + marker.length;
  if (stdout.startsWith("\r\n", payloadStart)) payloadStart += 2;
  else if (stdout.startsWith("\n", payloadStart)) payloadStart += 1;
  const suffixPrefix = `__OPENGENI_FS_CONFINED_${frameId}_END__:`;
  const suffixTerminator = "__";
  const suffixIndex = stdout.lastIndexOf(suffixPrefix);
  if (suffixIndex < payloadStart) return null;
  const suffixEnd = stdout.indexOf(suffixTerminator, suffixIndex + suffixPrefix.length);
  if (suffixEnd < 0) return null;
  const statusText = stdout.slice(suffixIndex + suffixPrefix.length, suffixEnd);
  if (!/^(?:0|[1-9][0-9]{0,2})$/.test(statusText)) return null;
  const exitCode = Number(statusText);
  if (exitCode > 255) return null;
  return { payload: stdout.slice(payloadStart, suffixIndex), exitCode };
}

function assertSafePruneDirectoryName(name: string): string {
  if (name.length > 255 || !/^[A-Za-z0-9._@+-]+$/.test(name) || name === "." || name === "..") {
    throw new ChannelAValidationError(`invalid directory prune name: ${JSON.stringify(name)}`);
  }
  return name;
}

function basename(p: string): string {
  const parts = p.split("/").filter(Boolean);
  return parts.length ? parts[parts.length - 1]! : "";
}

function dirnameAbs(p: string): string {
  const idx = p.lastIndexOf("/");
  return idx > 0 ? p.slice(0, idx) : "";
}

function dirnameRel(p: string, root: string): string {
  const idx = p.lastIndexOf("/");
  if (idx <= 0) return root;
  return p.slice(0, idx);
}

function stripDotSlash(rawPath: string, root: string, workspaceRoot = ""): string {
  const windows = isWindowsConnectedMachinePath(workspaceRoot);
  let p = windows ? rawPath.replaceAll("\\", "/") : rawPath;
  p = p.startsWith("./") ? p.slice(2) : p;
  if (isConnectedMachineAbsolutePath(p)) {
    const containmentRoot = isConnectedMachineAbsolutePath(root) ? root : workspaceRoot;
    if (!containmentRoot || !connectedMachinePathWithinRoot(containmentRoot, p)) {
      throw new ChannelAValidationError(
        `listed path is outside the ${isConnectedMachineAbsolutePath(root) ? "requested" : "workspace"} root: ${p}`,
      );
    }
    const absolute = resolveConnectedMachinePath(containmentRoot, p);
    if (isConnectedMachineAbsolutePath(root)) return absolute;
    const relative = relativeConnectedMachinePath(workspaceRoot, absolute);
    if (relative === null) {
      throw new ChannelAValidationError(`listed path is outside the workspace root: ${p}`);
    }
    p = relative;
  }

  if (isConnectedMachineAbsolutePath(root)) {
    const canonicalWorkspaceRoot = workspaceRoot || root;
    const rootRelative = relativeConnectedMachinePath(canonicalWorkspaceRoot, root) ?? "";
    if (rootRelative && (p === rootRelative || p.startsWith(`${rootRelative}/`))) {
      return resolveConnectedMachinePath(canonicalWorkspaceRoot, p);
    }
    return resolveConnectedMachinePath(root, p);
  }

  // find run with workdir=root and findRoot="." gives paths relative to root,
  // but if root is non-empty the relPath should still be workspace-relative.
  if (root && !p.startsWith(`${root}/`) && p !== root) {
    return root ? `${root}/${p}` : p;
  }
  return p;
}

function findTypeToNode(t: string): FsTreeNode["type"] {
  if (t === "d") return "dir";
  if (t === "f") return "file";
  if (t === "l") return "symlink";
  return "other";
}

function safeInt(s: string | undefined): number | null {
  if (s === undefined) return null;
  const n = Number.parseInt(s, 10);
  return Number.isFinite(n) ? n : null;
}

function safeOctal(s: string | undefined): number | null {
  if (s === undefined) return null;
  const n = Number.parseInt(s, 8);
  return Number.isFinite(n) ? n : null;
}

function mtimeToMs(s: string | undefined): number | null {
  if (s === undefined) return null;
  const f = Number.parseFloat(s);
  return Number.isFinite(f) ? Math.round(f * 1000) : null;
}

function sortTree(node: FsTreeNode): void {
  if (!node.children) return;
  node.children.sort((a, b) => {
    if (a.type === "dir" && b.type !== "dir") return -1;
    if (a.type !== "dir" && b.type === "dir") return 1;
    return a.name.localeCompare(b.name);
  });
  for (const child of node.children) sortTree(child);
}

function isImagePath(p: string): boolean {
  return /\.(png|jpe?g|gif|webp|bmp|ico|svg|tiff?)$/i.test(p);
}

// ── git status --porcelain=v2 --branch -z parser ────────────────────────────
export function parsePorcelainV2(z: string): Omit<GitStatusResponse, "revision"> {
  const records = z.split(NUL);
  let head: string | null = null;
  let headOid: string | null = null;
  let upstream: string | null = null;
  let detached = false;
  let ahead = 0;
  let behind = 0;
  const files: GitFileStatus[] = [];
  for (let i = 0; i < records.length; i++) {
    const rec = records[i]!;
    if (rec === "") continue;
    if (rec.startsWith("# branch.oid ")) {
      const v = rec.slice("# branch.oid ".length);
      headOid = v === "(initial)" ? null : v;
    } else if (rec.startsWith("# branch.head ")) {
      const v = rec.slice("# branch.head ".length);
      if (v === "(detached)") {
        detached = true;
        head = null;
      } else head = v;
    } else if (rec.startsWith("# branch.upstream ")) {
      upstream = rec.slice("# branch.upstream ".length);
    } else if (rec.startsWith("# branch.ab ")) {
      const m = rec.slice("# branch.ab ".length).match(/\+(\d+)\s+-(\d+)/);
      if (m) {
        ahead = Number(m[1]);
        behind = Number(m[2]);
      }
    } else if (rec.startsWith("1 ")) {
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      const fields = rec.split(" ");
      const xy = fields[1] ?? "..";
      const path = fields.slice(8).join(" ");
      files.push(statusFromXY(xy, path, null));
    } else if (rec.startsWith("2 ")) {
      // 2 <XY> ... <Xscore> <path>\0<origPath>  — the origPath is the NEXT NUL rec
      const fields = rec.split(" ");
      const xy = fields[1] ?? "..";
      const path = fields.slice(9).join(" ");
      const oldPath = records[i + 1] ?? null;
      i++; // consume the origPath record
      files.push(statusFromXY(xy, path, oldPath));
    } else if (rec.startsWith("u ")) {
      const fields = rec.split(" ");
      const path = fields.slice(10).join(" ");
      files.push({
        path,
        oldPath: null,
        index: "conflicted",
        worktree: "conflicted",
        isConflicted: true,
      });
    } else if (rec.startsWith("? ")) {
      files.push({
        path: rec.slice(2),
        oldPath: null,
        index: null,
        worktree: "untracked",
        isConflicted: false,
      });
    } else if (rec.startsWith("! ")) {
      files.push({
        path: rec.slice(2),
        oldPath: null,
        index: null,
        worktree: "ignored",
        isConflicted: false,
      });
    }
  }
  return { isRepo: true, head, headOid, detached, upstream, ahead, behind, files };
}

function xyCode(c: string): GitFileStatusCode | null {
  switch (c) {
    case "A":
      return "added";
    case "M":
      return "modified";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    case "C":
      return "copied";
    case "T":
      return "typechange";
    case "U":
      return "conflicted";
    case ".":
      return null;
    default:
      return null;
  }
}

function statusFromXY(xy: string, path: string, oldPath: string | null): GitFileStatus {
  const x = xy[0] ?? ".";
  const y = xy[1] ?? ".";
  return {
    path,
    oldPath,
    index: xyCode(x),
    worktree: xyCode(y),
    isConflicted: x === "U" || y === "U",
  };
}

// ── numstat -z parser (additions/deletions/binary + rename old\0new) ─────────
export type NumstatEntry = {
  additions: number;
  deletions: number;
  binary: boolean;
  oldPath: string | null;
  newPath: string;
};
export function parseNumstatZ(z: string): NumstatEntry[] {
  const fields = z.split(NUL);
  const out: NumstatEntry[] = [];
  let i = 0;
  while (i < fields.length) {
    const head = fields[i]!;
    if (head === "") {
      i++;
      continue;
    }
    // "<add>\t<del>\t<path>" OR for a rename "<add>\t<del>\t" then old\0new follow.
    const m = head.match(/^(\d+|-)\t(\d+|-)\t(.*)$/s);
    if (!m) {
      i++;
      continue;
    }
    const addStr = m[1]!;
    const delStr = m[2]!;
    const pathPart = m[3]!;
    const binary = addStr === "-" && delStr === "-";
    if (pathPart === "") {
      // rename: the next two NUL fields are old, new
      const oldPath = fields[i + 1] ?? null;
      const newPath = fields[i + 2] ?? "";
      out.push({
        additions: binary ? 0 : Number(addStr),
        deletions: binary ? 0 : Number(delStr),
        binary,
        oldPath,
        newPath,
      });
      i += 3;
    } else {
      out.push({
        additions: binary ? 0 : Number(addStr),
        deletions: binary ? 0 : Number(delStr),
        binary,
        oldPath: null,
        newPath: pathPart,
      });
      i++;
    }
  }
  return out;
}

type CombinedUntrackedSnapshot = {
  target: string;
  kind: "F" | "L";
  sizeBytes: number;
  lineCount: number;
  sampled: Buffer;
};

function readNulFrameField(bytes: Buffer, cursor: number): { value: Buffer; cursor: number } {
  const end = bytes.indexOf(0, cursor);
  if (end < 0) {
    throw new ChannelAUnavailableError(
      "Workspace Git data is temporarily unavailable. Retry the operation.",
    );
  }
  return { value: bytes.subarray(cursor, end), cursor: end + 1 };
}

function parseCombinedUntrackedSnapshots(bytes: Buffer): CombinedUntrackedSnapshot[] {
  const prefix = Buffer.from(`${GIT_UNTRACKED_CAPTURE_FRAME}${NUL}`);
  if (!bytes.subarray(0, prefix.byteLength).equals(prefix)) {
    throw new ChannelAUnavailableError(
      "Workspace Git data is temporarily unavailable. Retry the operation.",
    );
  }
  const snapshots: CombinedUntrackedSnapshot[] = [];
  let cursor = prefix.byteLength;
  while (cursor < bytes.byteLength) {
    const kindField = readNulFrameField(bytes, cursor);
    cursor = kindField.cursor;
    const kind = kindField.value.toString("ascii");
    if (kind === "E") {
      if (cursor !== bytes.byteLength) {
        throw new ChannelAUnavailableError(
          "Workspace Git data is temporarily unavailable. Retry the operation.",
        );
      }
      return snapshots;
    }
    if (kind !== "F" && kind !== "L") {
      throw new ChannelAUnavailableError(
        "Workspace Git data is temporarily unavailable. Retry the operation.",
      );
    }
    const targetField = readNulFrameField(bytes, cursor);
    const sizeField = readNulFrameField(bytes, targetField.cursor);
    const lineCountField = readNulFrameField(bytes, sizeField.cursor);
    const bodyBytesField = readNulFrameField(bytes, lineCountField.cursor);
    cursor = bodyBytesField.cursor;
    const target = decodeGitMetadataUtf8(targetField.value);
    const sizeBytes = safeInt(sizeField.value.toString("ascii"));
    const lineCount = safeInt(lineCountField.value.toString("ascii"));
    const bodyBytes = safeInt(bodyBytesField.value.toString("ascii"));
    if (
      !target ||
      sizeBytes === null ||
      lineCount === null ||
      bodyBytes === null ||
      cursor + bodyBytes > bytes.byteLength
    ) {
      throw new ChannelAUnavailableError(
        "Workspace Git data is temporarily unavailable. Retry the operation.",
      );
    }
    const sampled = bytes.subarray(cursor, cursor + bodyBytes);
    cursor += bodyBytes;
    snapshots.push({ target, kind, sizeBytes, lineCount, sampled });
  }
  throw new ChannelAUnavailableError(
    "Workspace Git data is temporarily unavailable. Retry the operation.",
  );
}

/** Split Git's ordinary multi-file patch at structural file headers. A hunk
 * payload cannot collide: content lines always begin with ` `, `+`, or `-`. */
function splitUnifiedPatchFiles(patch: string): string[] {
  const starts: number[] = [];
  const pattern = /^diff --git /gm;
  for (let match = pattern.exec(patch); match; match = pattern.exec(patch)) {
    starts.push(match.index);
  }
  return starts.map((start, index) => patch.slice(start, starts[index + 1] ?? patch.length));
}

// ── unified-diff parser -> GitDiffHunk[] (the Pierre-diff shape) ─────────────
export function parseUnifiedPatch(patch: string): {
  hunks: GitDiffHunk[];
  status: GitFileStatusCode;
} {
  const lines = patch.split("\n");
  const hunks: GitDiffHunk[] = [];
  let status: GitFileStatusCode = "modified";
  let current: GitDiffHunk | null = null;
  let oldNo = 0;
  let newNo = 0;
  for (const line of lines) {
    if (line.startsWith("new file mode")) status = "added";
    else if (line.startsWith("deleted file mode")) status = "deleted";
    else if (line.startsWith("rename from") || line.startsWith("rename to")) status = "renamed";
    if (line.startsWith("@@")) {
      const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/);
      if (m) {
        const oldStart = Number(m[1]);
        const oldLines = m[2] !== undefined ? Number(m[2]) : 1;
        const newStart = Number(m[3]);
        const newLines = m[4] !== undefined ? Number(m[4]) : 1;
        current = {
          oldStart,
          oldLines,
          newStart,
          newLines,
          header: (m[5] ?? "").trim(),
          lines: [],
        };
        hunks.push(current);
        oldNo = oldStart;
        newNo = newStart;
      }
      continue;
    }
    if (!current) continue;
    if (line.startsWith("\\")) continue; // "\ No newline at end of file"
    const marker = line[0];
    const text = line.slice(1);
    if (marker === "+") {
      current.lines.push({ type: "add", oldNo: null, newNo, text });
      newNo++;
    } else if (marker === "-") {
      current.lines.push({ type: "del", oldNo, newNo: null, text });
      oldNo++;
    } else if (marker === " ") {
      current.lines.push({ type: "context", oldNo, newNo, text });
      oldNo++;
      newNo++;
    }
  }
  return { hunks, status };
}
