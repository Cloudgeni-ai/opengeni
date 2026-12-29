import type { DirectFileTransfers } from "../selfhosted/direct-transfer";
import type { FileSystemRouteIdentity, SessionEventType } from "@opengeni/contracts";
import type { RemoteOperationObservation } from "../op-correlation";
import type { ProviderCommandSession } from "../provider-command-session";
import type { SynchronousCommandPage, SynchronousCommandResult } from "../synchronous-command";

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
  /** Files a Connected Machine moves straight between it and storage, once its
   * live agent says it can. Absent or false on every other backend. */
  directFileTransfers?: DirectFileTransfers["directFileTransfers"];
  claimDirectFileTransfer?: DirectFileTransfers["claimDirectFileTransfer"];
  startDirectFileTransfer?: DirectFileTransfers["startDirectFileTransfer"];
  queryDirectFileTransfer?: DirectFileTransfers["queryDirectFileTransfer"];
  cancelDirectFileTransfer?: DirectFileTransfers["cancelDirectFileTransfer"];
  statFile?(args: { path: string; runAs?: string }): Promise<{
    exists: boolean;
    /** Of a link itself, not of the file it leads to. */
    entry?: { size: number; modifiedMs: number; isLink?: boolean } | undefined;
  }>;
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
    /** Sign a new address once this one has expired. */
    renew?: () => Promise<{ url: string; expiresAt: string }>;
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

/** How a request follows a file on its way from the workspace to storage. */
export type WorkspaceFilePublishOptions = SandboxFilePathOptions & {
  /** Return the progress after this long instead of waiting for the end. */
  waitMs?: number;
  /** Aborted when the work the file is published for was stopped: a machine
   * that moves the file itself then stops too. */
  stopSignal?: AbortSignal | undefined;
};
