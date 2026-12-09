import {
  ModalImageSelector,
  ModalSandboxClient,
  type ModalSandboxSession,
  type ModalSandboxSessionState,
} from "@openai/agents-extensions/sandbox/modal";
import { imageOutputFromBytes } from "@openai/agents-core/sandbox/internal";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { effectiveModalIdleTimeoutSeconds, modalSandboxResourceBounds } from "@opengeni/config";
import type { Settings } from "@opengeni/config";
import {
  canonicalModalCheckpointProviderBinding,
  decodeNativeSnapshotRef,
  type ModalCheckpointProviderBinding,
} from "@opengeni/contracts";
import { CAPABILITY_DESCRIPTORS } from "../capabilities";
import { SandboxChannelAService, type ChannelASession } from "../channel-a";
import { installModalCommandSession } from "./modal-command-session";
import {
  installModalSynchronousCommandCollection,
  withNativeSynchronousCommandCollection,
} from "../native-synchronous-collection";
import { ModalCommandControl } from "./modal-command-control";
import {
  ModalCommandStartPreDispatchUnavailableError,
  ModalCommandStartNotDispatchedError,
} from "./modal-command-router-wire";
import {
  createModalSessionWithLifecycle,
  resumeModalSessionOnSharedClient,
  type ModalCreateLifecycle,
  type OpenGeniModalSandboxClientOptions,
} from "./modal-create-session";
import { isRoutingMutationOutcomeUnknownError } from "../routing/routing-session";
import type { ModalClient } from "modal";
import {
  hasModalCommandStartBoundary,
  hasModalCommandStartOutcomeUnknownBoundary,
  installModalCommandStartContext,
  installModalCommandStartRetention,
  modalCommandStartHasOwnAccessor,
  modalCommandStartOwnData,
} from "./modal-command-start-errors";
import { ModalProcessObservationUnavailableError, SandboxConfigError } from "../errors";
export { ModalProcessObservationUnavailableError } from "../errors";
import { markTypedExecHandleLoss } from "../exec-banner";
import { installModalWorkspaceTarStreams } from "./modal-workspace-tar-stream";
import {
  REPEATABLE_CONFIGURED_WORKSPACE_CAPTURE,
  providerWorkspacePersistence,
  type ProviderRegistration,
} from "./types";

export type { ModalCheckpointProviderBinding } from "@opengeni/contracts";

const MODAL_ORPHAN_SWEEP_LIMIT = 50;
const OPENGENI_MODAL_SDK_VERSION = "0.9.0";
const MODAL_LIST_DIR_MAX_ENTRIES = 20_000;
// A provider box is invisible to the lease until Modal create + manifest
// materialization returns and the creation callback records its instance id.
// Production baseline (2026-07-15, all 8 turn workers): 155/155 completed creates
// finished under 10s (154 under 2.5s). Two minutes is a 12x observed-max buffer,
// while avoiding the former 30-minute retention of boxes abandoned by a rolling
// worker restart. The live-instance guard below remains authoritative: once a box
// is recorded by any lease, age and missing/stale tags can never terminate it.
const MODAL_UNATTRIBUTED_ORPHAN_GRACE_MS = 2 * 60_000;

export type ModalSandboxAttribution = {
  leaseId: string;
  workspaceId: string;
  sandboxGroupId: string;
};

export type LiveModalSandboxLeaseAttribution = ModalSandboxAttribution & {
  instanceId: string | null;
  liveness?: string;
};

export type ModalOrphanSweepTermination = {
  sandboxId: string;
  reason: "stale_attribution" | "unattributed";
  tags: Record<string, string>;
};

export type ModalOrphanSweepResult = {
  examined: number;
  terminated: ModalOrphanSweepTermination[];
  skipped: number;
  /**
   * Provider/lease reconciliation observed by this pass, judged against the
   * live-lease snapshot passed in (read before the listing). `unterminated`
   * holds orphan candidates still running after the pass (termination skipped,
   * postponed, or failed); `missingLiveLeaseInstanceIds` names live-lease
   * instances absent from the listing. Both can include a lease transition that
   * raced the listing, so a caller re-reads durable ownership before reporting
   * them. Only meaningful when `complete` (the whole app listing was read; the
   * termination budget can cut a pass short).
   */
  inventory: {
    complete: boolean;
    running: number;
    unterminated: ModalOrphanSweepTermination[];
    missingLiveLeaseInstanceIds: string[];
  };
};

export type RevalidateModalOrphanTermination = (
  candidate: ModalOrphanSweepTermination,
) => Promise<boolean>;

export function modalSandboxAttributionEnvironment(
  input: ModalSandboxAttribution,
): Record<string, string> {
  return {
    OPENGENI_SANDBOX_LEASE_ID: input.leaseId,
    OPENGENI_SANDBOX_GROUP_ID: input.sandboxGroupId,
    OPENGENI_WORKSPACE_ID: input.workspaceId,
  };
}

export function modalSandboxAttributionTags(
  input: ModalSandboxAttribution,
): Record<string, string> {
  return {
    opengeni: "true",
    opengeni_lease_id: input.leaseId,
    opengeni_workspace_id: input.workspaceId,
    opengeni_sandbox_group_id: input.sandboxGroupId,
  };
}

type MutableModalSnapshotSandbox = {
  exec?: ConstructorParameters<typeof ModalSandboxSession>[0]["sandbox"]["exec"];
  terminate?: (options?: { wait?: boolean }) => Promise<unknown>;
  detach?: () => void;
  snapshotFilesystem?: (...args: unknown[]) => Promise<unknown>;
  snapshotDirectory?: (...args: unknown[]) => Promise<unknown>;
};

type ModalWorkspaceCaptureOptions = {
  requestId: string;
  /** Hard provider-side timeout for this one capture. A zero-holder drain
   * passes its own (longer) budget so the caller's wait never doubles as
   * Modal's deadline; other captures keep the session's configured value. */
  providerTimeoutMs?: number;
};

type MutableModalSandboxSession = {
  close?: () => Promise<void>;
  // Pinned Agents Extensions 0.14.3 uses this synchronous adapter-local map.
  activeProcesses?: unknown;
  modal?: {
    cpClient?: ModalClient["cpClient"];
    profile?: ModalClient["profile"];
    logger?: ModalClient["logger"];
    version?: () => string;
    sandboxes?: {
      fromId?: (sandboxId: string) => Promise<MutableModalSnapshotSandbox>;
    };
  };
  sandbox?: MutableModalSnapshotSandbox;
  state?: {
    sandboxId?: string;
    environment?: Record<string, string>;
    manifest?: { root?: string };
    workspacePersistence?: string;
    snapshotFilesystemTimeoutMs?: number;
  };
  hydrateWorkspace?: (data: Uint8Array, options?: unknown) => Promise<void>;
  execCommand?: ChannelASession["execCommand"];
  getSynchronousCommandOutput?: ChannelASession["getSynchronousCommandOutput"];
  cancelPendingExecCommand?: () => Promise<void>;
  readFile?: ChannelASession["readFile"];
  listDir?: ChannelASession["listDir"];
  viewImage?: (args: { path: string; runAs?: string }) => Promise<unknown>;
  // Pinned Agents Extensions 0.14.3: the adapter's own file read, the one its
  // viewImage and readFile use after path validation.
  readSandboxFile?: (path: string) => Promise<Uint8Array>;
  // Pinned Agents Extensions 0.14.3: the apply_patch host, and the path
  // validator its editor and pathExists call through `remotePathResolver`.
  createEditor?: (runAs?: string) => unknown;
  resolveRemotePath?: (path?: string, options?: unknown) => Promise<string>;
  persistWorkspace?: (options?: ModalWorkspaceCaptureOptions) => Promise<Uint8Array>;
  writeStdin?: (args: {
    sessionId: number;
    chars?: string;
    yieldTimeMs?: number;
    maxOutputTokens?: number;
  }) => Promise<string>;
};

const modalRetentionWrappedSessions = new WeakSet<object>();
const modalTerminationWrappedSandboxes = new WeakSet<object>();
const modalFilesystemRetentionWrappedSandboxes = new WeakSet<object>();
const modalDirectoryRetentionWrappedSandboxes = new WeakSet<object>();
const modalSnapshotRequestIds = new WeakMap<object, string>();
const modalDirectorySnapshotTimeouts = new WeakMap<object, number | undefined>();
const modalProviderSnapshotTimeouts = new WeakMap<object, number>();
const MODAL_TURN_SHELL_MARKER = "/tmp/opengeni-turn-shell/";

type ModalPendingExecStart = {
  sandbox: MutableModalSnapshotSandbox | null;
  cancellationRequested: boolean;
};

type ModalExecCancellationState = {
  pending: Set<ModalPendingExecStart>;
  cancellation: Promise<void> | null;
};

function modalWorkspaceRelativePath(path: string, workspaceRoot: string): string {
  if (!path.startsWith("/")) return path;
  const root = workspaceRoot.replace(/\/+$/, "") || "/";
  const normalized = path.replace(/\/+$/, "") || "/";
  if (normalized === root) return "";
  if (root === "/") return normalized.slice(1);
  if (normalized.startsWith(`${root}/`)) return normalized.slice(root.length + 1);
  throw new Error(`Modal listDir path is outside the workspace root: ${path}`);
}

function modalWorkspaceAbsolutePath(path: string, workspaceRoot: string): string {
  const root = workspaceRoot.replace(/\/+$/, "") || "/";
  if (!path) return root;
  return root === "/" ? `/${path}` : `${root}/${path}`;
}

function installModalListDirCompatibility(session: MutableModalSandboxSession): void {
  if (typeof session.listDir === "function") return;
  const execCommand = session.execCommand;
  const writeStdin = session.writeStdin?.bind(session);
  const getOutput = session.getSynchronousCommandOutput?.bind(session);
  if (typeof execCommand !== "function" || typeof session.readFile !== "function") return;
  const workspaceRoot = session.state?.manifest?.root;
  if (!workspaceRoot) {
    throw new Error("Modal listDir compatibility requires a manifest workspace root");
  }
  session.listDir = async (args, commandRunner) => {
    const absoluteResultPaths = args.path.startsWith("/");
    const relativePath = modalWorkspaceRelativePath(args.path, workspaceRoot);
    // This function is the provider's listDir compatibility surface. Do not
    // pass it back into Channel A as a native accelerator or fsList() recurses
    // into this shim instead of using Modal's command data plane.
    const service = new SandboxChannelAService({
      session: {
        execCommand: execCommand.bind(session),
        ...(writeStdin ? { writeStdin } : {}),
        ...(getOutput ? { getSynchronousCommandOutput: getOutput } : {}),
        ...(session.cancelPendingExecCommand
          ? { cancelPendingExecCommand: session.cancelPendingExecCommand.bind(session) }
          : {}),
      },
      ...(commandRunner ? { commandRunner } : {}),
      workspaceRoot,
      ...(args.runAs ? { runAs: args.runAs } : {}),
    });
    const listed = await withNativeSynchronousCommandCollection(session as ChannelASession, () =>
      service.fsList({
        path: relativePath,
        depth: 1,
        maxEntries: MODAL_LIST_DIR_MAX_ENTRIES,
        includeHidden: true,
      }),
    );
    if (listed.truncated || listed.root.truncated) {
      throw new Error(
        `Modal listDir exceeded the ${MODAL_LIST_DIR_MAX_ENTRIES}-entry safety bound`,
      );
    }
    return (listed.root.children ?? []).map((entry) => ({
      name: entry.name,
      path: absoluteResultPaths
        ? modalWorkspaceAbsolutePath(entry.path, workspaceRoot)
        : entry.path,
      type: entry.type === "file" || entry.type === "dir" ? entry.type : "other",
    }));
  };
}

/**
 * `view_image` reads whatever the agent's own shell can read in the box, as it
 * does on Connected Machine and compute sandboxes. The adapter's viewImage
 * first confines the path to the manifest root (or a manifest path grant, which
 * Modal create refuses), so an image the shell had just rendered to `/tmp` was
 * refused with SandboxInvalidManifestPathError although the same box reads it.
 * Resolve the path the way the shell does (absolute as given, relative from the
 * workspace root, the shell's working directory) and read it with the
 * adapter's own file read, which runs inside the box as the shell's user. That
 * also drops the adapter's separate validation command, one round trip per
 * image. A `runAs` read keeps the adapter's user-scoped path.
 */
function installModalShellPathViewImage(session: MutableModalSandboxSession): void {
  if (typeof session.viewImage !== "function" || typeof session.readSandboxFile !== "function") {
    return;
  }
  const viewImage = session.viewImage.bind(session);
  session.viewImage = async (args) => {
    const root = session.state?.manifest?.root;
    if (args.runAs || !root?.startsWith("/") || typeof session.readSandboxFile !== "function") {
      return await viewImage(args);
    }
    const path = posix.resolve(root, args.path.trim());
    return imageOutputFromBytes(args.path, await session.readSandboxFile(path));
  };
}

/**
 * `apply_patch` writes wherever the agent's own shell can write in the box, as
 * it does on Connected Machine and compute sandboxes. The adapter's editor
 * confines every path to the manifest root (or a manifest path grant, which
 * Modal create refuses), so a scratch script under `/tmp`, where the agent's
 * instructions put throwaway work, was refused with "escapes the workspace
 * root" although the same box's shell writes it. The editor here is the
 * adapter's own, built over a view of the session whose path resolver
 * resolves the way the shell does (absolute as given, relative from the
 * workspace root, the shell's working directory); its reads, writes, deletes
 * and existence probe stay the adapter's, inside the box as the shell's user.
 * That also drops the validator's remote command, one round trip per path. A
 * `runAs` editor keeps the adapter's user-scoped path.
 */
function installModalShellPathEditor(session: MutableModalSandboxSession): void {
  const createEditor = session.createEditor;
  if (typeof createEditor !== "function" || typeof session.resolveRemotePath !== "function") {
    return;
  }
  session.createEditor = (runAs) => {
    const root = session.state?.manifest?.root;
    if (runAs || !root?.startsWith("/")) return createEditor.call(session, runAs);
    const resolveLikeShell = async (path?: string): Promise<string> =>
      posix.resolve(root, (path ?? "").trim());
    // Everything else, including the live provider sandbox that a snapshot
    // hydration replaces, is read through the prototype from the session.
    const shellPathView = Object.create(session, {
      remotePathResolver: { value: resolveLikeShell },
      resolveRemotePath: { value: resolveLikeShell },
    }) as MutableModalSandboxSession;
    return createEditor.call(shellPathView, runAs);
  };
}

const MODAL_EXEC_STDIN_WRITE_PATH =
  "/modal.task_command_router.TaskCommandRouter/TaskExecStdinWrite";
const MODAL_EXEC_ALREADY_COMPLETED_DETAILS =
  /^Exec has already completed; stdin is no longer accepting writes(?: \(Error code: [A-Z0-9]+\))?$/;
const MODAL_TASK_EXEC_START_ERROR_MAX_DEPTH = 8;
const MODAL_TASK_EXEC_START_ERROR_MAX_NODES = 64;
const MODAL_TASK_EXEC_START_ERROR_MAX_AGGREGATE_ERRORS = 32;

function modalHttpStatus(value: unknown): number | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const status = Number(value);
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
}

function hasContradictoryModalHttpStatus(record: Record<string, unknown>): boolean {
  const keys = ["status", "statusCode", "httpStatus", "httpStatusCode"];
  const values = keys.map((key) => modalCommandStartOwnData(record, key));
  const response = modalCommandStartOwnData(record, "response");
  if (response && typeof response === "object") {
    values.push(...keys.map((key) => modalCommandStartOwnData(response, key)));
  }
  return values.some((value) => modalHttpStatus(value) !== null);
}

/**
 * Only the native client's pre-dispatch readiness gate proves Start was not
 * sent. Server-controlled gRPC/SDK status and DNS-looking details prove nothing.
 * Any retained or outcome-unknown routing boundary vetoes recovery even when
 * it contains a genuine pre-dispatch error among its causes.
 */
export function isModalTaskExecStartPreDispatchUnavailableError(error: unknown): boolean {
  const pending: Array<{ depth: number; value: unknown }> = [{ depth: 0, value: error }];
  const seen = new WeakSet<object>();
  let inspected = 0;
  let matchingLeaves = 0;

  while (pending.length > 0) {
    if (inspected >= MODAL_TASK_EXEC_START_ERROR_MAX_NODES) return false;
    const current = pending.shift()!;
    inspected += 1;
    if (!current.value || typeof current.value !== "object" || seen.has(current.value)) {
      return false;
    }
    if (current.depth > MODAL_TASK_EXEC_START_ERROR_MAX_DEPTH) return false;
    seen.add(current.value);

    let nested: unknown[];
    try {
      const record = current.value as Record<string, unknown>;
      if (
        [
          "cause",
          "error",
          "errors",
          "response",
          "status",
          "statusCode",
          "httpStatus",
          "httpStatusCode",
        ].some((key) => modalCommandStartHasOwnAccessor(record, key))
      )
        return false;
      if (isRoutingMutationOutcomeUnknownError(current.value)) return false;
      if (hasModalCommandStartBoundary(current.value, "outcome-unknown")) return false;
      if (current.value instanceof ModalCommandStartNotDispatchedError) return false;
      if (hasContradictoryModalHttpStatus(record)) return false;

      // This instance is created only by the client's readiness gate before
      // Start dispatch; an RPC's own status or details never enters this path.
      if (
        current.value instanceof ModalCommandStartPreDispatchUnavailableError ||
        hasModalCommandStartBoundary(current.value, "pre-dispatch-unavailable")
      ) {
        matchingLeaves += 1;
        continue;
      }

      nested = [];
      for (const key of ["cause", "error"] as const) {
        const value = modalCommandStartOwnData(record, key);
        if (value !== undefined) nested.push(value);
      }

      const errors = modalCommandStartOwnData(record, "errors");
      if (errors !== undefined) {
        if (
          !Array.isArray(errors) ||
          errors.length === 0 ||
          errors.length > MODAL_TASK_EXEC_START_ERROR_MAX_AGGREGATE_ERRORS
        ) {
          return false;
        }
        for (let index = 0; index < errors.length; index++)
          nested.push(modalCommandStartOwnData(errors, String(index)));
      }

      if (nested.length === 0) return false;
    } catch {
      return false;
    }

    if (current.depth >= MODAL_TASK_EXEC_START_ERROR_MAX_DEPTH) return false;
    for (const value of nested) {
      pending.push({ depth: current.depth + 1, value });
    }
  }

  return matchingLeaves > 0;
}

/** Any typed ambiguous Start in a bounded wrapper graph vetoes generic provider
 * retries. Its original IDs are observation authority, never replay authority. */
export function isModalCommandStartOutcomeUnknownError(error: unknown): boolean {
  return hasModalCommandStartOutcomeUnknownBoundary(error);
}

/**
 * Modal proves that the exact exec has already terminated with a typed
 * FAILED_PRECONDITION from its stdin-write RPC. Keep this deliberately
 * structural and exact: other FAILED_PRECONDITION errors are not process
 * lifetime authority.
 */
export function isModalExecAlreadyCompletedError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as {
    name?: unknown;
    path?: unknown;
    code?: unknown;
    details?: unknown;
  };
  return (
    record.name === "ClientError" &&
    record.path === MODAL_EXEC_STDIN_WRITE_PATH &&
    record.code === 9 &&
    typeof record.details === "string" &&
    MODAL_EXEC_ALREADY_COMPLETED_DETAILS.test(record.details)
  );
}

function assertPinnedModalSdk(session: MutableModalSandboxSession): void {
  const actualVersion = session.modal?.version?.();
  if (actualVersion !== OPENGENI_MODAL_SDK_VERSION) {
    throw new Error(
      `Opengeni Modal snapshot compatibility requires modal@${OPENGENI_MODAL_SDK_VERSION}; ` +
        `the active session reported ${actualVersion ?? "no version"}`,
    );
  }
}

async function confirmModalTermination(
  terminate: (options: { wait: true }) => Promise<unknown>,
): Promise<number> {
  // Modal 0.9 resolves terminate() once the stop request is accepted. Only
  // wait:true observes the provider's terminal result before releasing a lease.
  const exitCode = await terminate({ wait: true });
  if (typeof exitCode !== "number" || !Number.isInteger(exitCode)) {
    throw new Error("Modal termination did not confirm a terminal exit");
  }
  return exitCode;
}

function installModalTerminationConfirmation(session: MutableModalSandboxSession): void {
  if (typeof session.close !== "function") return;
  const close = session.close.bind(session);
  session.close = async () => {
    // Hydration/cancellation may replace this handle. Install at close time,
    // retaining the SDK's ownsSandbox check and process/hook cleanup ordering.
    const sandbox = session.sandbox;
    if (!sandbox || typeof sandbox.terminate !== "function") {
      throw new Error("Modal session does not expose provider termination");
    }
    if (!modalTerminationWrappedSandboxes.has(sandbox)) {
      const terminate = sandbox.terminate.bind(sandbox);
      sandbox.terminate = async () => confirmModalTermination(terminate);
      modalTerminationWrappedSandboxes.add(sandbox);
    }
    await close();
  };
}

function installModalNativeSnapshotRetention(session: MutableModalSandboxSession): void {
  const persistence = session.state?.workspacePersistence;
  if (persistence !== "snapshot_filesystem" && persistence !== "snapshot_directory") {
    return;
  }
  const sandbox = session.sandbox;
  if (!sandbox || typeof sandbox !== "object") {
    throw new Error(`Modal ${persistence} persistence has no active provider sandbox`);
  }

  if (persistence === "snapshot_filesystem") {
    if (modalFilesystemRetentionWrappedSandboxes.has(sandbox)) return;
    const snapshotFilesystem = sandbox.snapshotFilesystem;
    if (typeof snapshotFilesystem !== "function") {
      throw new Error("Modal snapshot_filesystem persistence is unavailable");
    }
    // Agents Extensions 0.13.x still invokes the Modal 0.7 positional timeout
    // signature. Modal 0.9 moved timeout into an options object and changed the
    // default Image retention from indefinite to 30 days. Translate at the
    // provider boundary and retain the Image until Opengeni's artifact ledger
    // proves it unreferenced and garbage-collects its exact provider id.
    sandbox.snapshotFilesystem = async (legacyParams?: unknown) => {
      if (legacyParams !== undefined && typeof legacyParams !== "number") {
        throw new Error("Unexpected Modal snapshot_filesystem adapter call shape");
      }
      const requestId = modalSnapshotRequestIds.get(session);
      if (!requestId) {
        throw new Error("Modal native workspace capture requires a durable request id");
      }
      const timeoutMs = modalProviderSnapshotTimeouts.get(session) ?? legacyParams;
      return await snapshotFilesystem.call(sandbox, {
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ttlMs: null,
        snapshotId: requestId,
      });
    };
    modalFilesystemRetentionWrappedSandboxes.add(sandbox);
    return;
  }

  if (modalDirectoryRetentionWrappedSandboxes.has(sandbox)) return;
  const snapshotDirectory = sandbox.snapshotDirectory;
  if (typeof snapshotDirectory !== "function") {
    throw new Error("Modal snapshot_directory persistence is unavailable");
  }
  sandbox.snapshotDirectory = async (path?: unknown, legacyParams?: unknown) => {
    if (typeof path !== "string" || legacyParams !== undefined) {
      throw new Error("Unexpected Modal snapshot_directory adapter call shape");
    }
    const requestId = modalSnapshotRequestIds.get(session);
    if (!requestId) {
      throw new Error("Modal native workspace capture requires a durable request id");
    }
    // Own both timeout and caller id at the provider boundary. The wrapper
    // around persistWorkspace temporarily disables Agents SDK 0.14.3's second,
    // outer timeout; otherwise an old timed-out caller can later delete the same
    // idempotent Image after a recovered caller has already published it.
    const timeoutMs = modalDirectorySnapshotTimeouts.get(session);
    return await snapshotDirectory.call(sandbox, path, {
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ttlMs: null,
      snapshotId: requestId,
    });
  };
  modalDirectoryRetentionWrappedSandboxes.add(sandbox);
}

function installModalExecCompletionRecovery(session: MutableModalSandboxSession): void {
  const writeStdin = session.writeStdin;
  if (typeof writeStdin !== "function") return;
  const observe = async (args: Parameters<typeof writeStdin>[0]) => {
    // The pinned SDK looks up this map before its first await. Check the same
    // handle synchronously, with no await before calling it: a missing entry
    // is observer-state loss, while a real command may print the exact missing
    // handle banner at ANY exit code. Never classify its output as authority.
    // An SDK shape change must fail closed rather than reintroduce that guess.
    if (!(session.activeProcesses instanceof Map)) {
      throw new ModalProcessObservationUnavailableError(args.sessionId, {
        reason: "unsupported_handle_map",
      });
    }
    if (!session.activeProcesses.has(args.sessionId)) {
      throw new ModalProcessObservationUnavailableError(args.sessionId, {
        reason: "missing_handle",
      });
    }
    return await writeStdin.call(session, args);
  };
  markTypedExecHandleLoss(session);
  session.writeStdin = async (args) => {
    try {
      return await observe(args);
    } catch (error) {
      if (
        !isModalExecAlreadyCompletedError(error) ||
        !Number.isSafeInteger(args.sessionId) ||
        args.sessionId <= 0
      ) {
        throw error;
      }
      // The process can finish between the SDK lookup and the provider stdin
      // write. An empty poll may recover its exact terminal result; never replay
      // stdin, and never turn failure to observe that result into loss proof.
      try {
        return await observe({ ...args, chars: "" });
      } catch (cause) {
        throw new ModalProcessObservationUnavailableError(args.sessionId, { cause });
      }
    }
  };
}

function installModalPendingExecCancellation(session: MutableModalSandboxSession): void {
  if (session.cancelPendingExecCommand) return;
  if (
    typeof session.execCommand !== "function" ||
    typeof session.sandbox?.detach !== "function" ||
    typeof session.modal?.sandboxes?.fromId !== "function" ||
    !session.state?.sandboxId
  ) {
    return;
  }
  const state: ModalExecCancellationState = {
    pending: new Set(),
    cancellation: null,
  };
  const execCommand = session.execCommand.bind(session);
  session.execCommand = async (args) => {
    const command =
      args && typeof args === "object" && typeof (args as { cmd?: unknown }).cmd === "string"
        ? (args as { cmd: string }).cmd
        : null;
    if (!command?.includes(MODAL_TURN_SHELL_MARKER)) {
      return await execCommand(args);
    }

    // A yielded ContainerProcess owns its command-router connection. Give each
    // turn-owned start a separate handle so aborting a stuck TaskExecStart can
    // never break stdin/control for an older, already-yielded command.
    const pending: ModalPendingExecStart = {
      sandbox: null,
      cancellationRequested: false,
    };
    state.pending.add(pending);
    try {
      const sandbox = await session.modal!.sandboxes!.fromId!(session.state!.sandboxId!);
      pending.sandbox = sandbox;
      if (pending.cancellationRequested) {
        sandbox.detach?.();
        throw new Error("Modal exec start was cancelled before provider yield");
      }
      session.sandbox = sandbox;
      return await execCommand(args);
    } finally {
      state.pending.delete(pending);
    }
  };

  session.cancelPendingExecCommand = async () => {
    if (!state.cancellation) {
      state.cancellation = (async () => {
        const pendingStarts = [...state.pending];
        const detached = new Set<MutableModalSnapshotSandbox>();
        for (const start of pendingStarts) {
          start.cancellationRequested = true;
          if (start.sandbox) {
            start.sandbox.detach?.();
            detached.add(start.sandbox);
          }
        }
        // Keep the session usable for the token/PGID proof helper. Handles for
        // already-yielded commands were removed from `pending` and stay open.
        if (session.sandbox && detached.has(session.sandbox)) {
          const replacement = await session.modal!.sandboxes!.fromId!(session.state!.sandboxId!);
          if (session.sandbox && detached.has(session.sandbox)) {
            session.sandbox = replacement;
            installModalNativeSnapshotRetention(session);
          } else {
            replacement.detach?.();
          }
        }
      })().finally(() => {
        state.cancellation = null;
      });
    }
    await state.cancellation;
  };
}

/**
 * Let a session that saves portable tars restore a directory snapshot. Modal
 * mounts a directory snapshot over the workspace of any live sandbox, but the
 * SDK accepts one only while the session's own saves are directory snapshots
 * too. A deployment that moved to tar persistence must still restore each
 * session's last native snapshot, so the session presents the snapshot's mode
 * for the mount alone: every later save is a tar of the mounted workspace.
 */
function installModalDirectorySnapshotHydrationForTar(session: MutableModalSandboxSession): void {
  if (typeof session.hydrateWorkspace !== "function") return;
  const hydrateWorkspace = session.hydrateWorkspace.bind(session);
  session.hydrateWorkspace = async (data: Uint8Array, options?: unknown) => {
    const state = session.state;
    if (
      state?.workspacePersistence !== "tar" ||
      decodeNativeSnapshotRef(data)?.provider !== "modal_snapshot_directory"
    ) {
      return await hydrateWorkspace(data, options);
    }
    state.workspacePersistence = "snapshot_directory";
    try {
      return await hydrateWorkspace(data, options);
    } finally {
      state.workspacePersistence = "tar";
    }
  };
}

/**
 * Bridge the pinned Agents Extensions Modal adapter to Modal 0.9's provider
 * contracts. The wrapper re-checks the private provider sandbox on every
 * capture because snapshot_filesystem hydration replaces that object.
 */
export function installOpenGeniModalSnapshotPolicy<T extends object>(session: T): T {
  const mutable = session as MutableModalSandboxSession;
  if (modalRetentionWrappedSessions.has(session)) return session;
  if (typeof mutable.persistWorkspace !== "function") {
    throw new Error("Modal session does not expose workspace persistence");
  }
  assertPinnedModalSdk(mutable);
  if (mutable.modal) installModalCommandStartContext(mutable.modal);
  installModalTerminationConfirmation(mutable);
  installModalNativeSnapshotRetention(mutable);
  installModalExecCompletionRecovery(mutable);
  installModalPendingExecCancellation(mutable);
  installModalSynchronousCommandCollection(mutable, () => mutable.sandbox);
  installModalListDirCompatibility(mutable);
  installModalShellPathViewImage(mutable);
  installModalShellPathEditor(mutable);
  if (
    mutable.modal?.cpClient &&
    mutable.modal.version &&
    mutable.state?.sandboxId &&
    mutable.state.manifest?.root
  ) {
    if (!mutable.modal.profile)
      throw new Error("Modal command control requires its original authenticated SDK profile");
    installModalCommandSession(
      mutable,
      ModalCommandControl.forSandbox(
        {
          cpClient: mutable.modal.cpClient,
          version: mutable.modal.version.bind(mutable.modal),
          profile: mutable.modal.profile,
          ...(mutable.modal.logger ? { logger: mutable.modal.logger } : {}),
        },
        () => {
          const sandboxId = mutable.state?.sandboxId;
          if (!sandboxId) throw new Error("Modal session sandbox identity is unavailable");
          return sandboxId;
        },
        mutable.state.manifest.root,
        () => mutable.state?.environment ?? {},
      ),
    );
  }
  installModalDirectorySnapshotHydrationForTar(mutable);
  const persistWorkspace = mutable.persistWorkspace.bind(session);
  mutable.persistWorkspace = async (options?: ModalWorkspaceCaptureOptions) => {
    assertPinnedModalSdk(mutable);
    installModalNativeSnapshotRetention(mutable);
    if (
      (mutable.state?.workspacePersistence === "snapshot_filesystem" ||
        mutable.state?.workspacePersistence === "snapshot_directory") &&
      (!options ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
          options.requestId,
        ))
    ) {
      throw new Error("Modal native workspace capture requires a valid UUID request id");
    }
    const nativePersistence =
      mutable.state?.workspacePersistence === "snapshot_filesystem" ||
      mutable.state?.workspacePersistence === "snapshot_directory";
    if (options && nativePersistence) {
      modalSnapshotRequestIds.set(session, options.requestId);
    }
    const providerTimeoutMs =
      options?.providerTimeoutMs !== undefined &&
      Number.isSafeInteger(options.providerTimeoutMs) &&
      options.providerTimeoutMs > 0
        ? options.providerTimeoutMs
        : undefined;
    if (providerTimeoutMs !== undefined && nativePersistence) {
      modalProviderSnapshotTimeouts.set(session, providerTimeoutMs);
    }
    const directoryTimeout =
      mutable.state?.workspacePersistence === "snapshot_directory"
        ? (providerTimeoutMs ?? mutable.state.snapshotFilesystemTimeoutMs)
        : undefined;
    const savedDirectoryTimeout = mutable.state?.snapshotFilesystemTimeoutMs;
    const directoryTimeoutWasPresent =
      mutable.state?.workspacePersistence === "snapshot_directory" &&
      Object.hasOwn(mutable.state, "snapshotFilesystemTimeoutMs");
    if (mutable.state?.workspacePersistence === "snapshot_directory") {
      modalDirectorySnapshotTimeouts.set(session, directoryTimeout);
      // The wrapped provider call above owns this exact timeout. Disable the
      // SDK's lossy late-result deletion race for the duration of this exclusive
      // capture, then restore the serialized session field byte-for-byte.
      delete mutable.state.snapshotFilesystemTimeoutMs;
    }
    try {
      return await persistWorkspace();
    } finally {
      modalSnapshotRequestIds.delete(session);
      modalProviderSnapshotTimeouts.delete(session);
      if (mutable.state?.workspacePersistence === "snapshot_directory") {
        if (directoryTimeoutWasPresent) {
          Reflect.set(mutable.state, "snapshotFilesystemTimeoutMs", savedDirectoryTimeout);
        } else {
          delete mutable.state.snapshotFilesystemTimeoutMs;
        }
        modalDirectorySnapshotTimeouts.delete(session);
      }
    }
  };
  installModalWorkspaceTarStreams(mutable);
  modalRetentionWrappedSessions.add(session);
  installModalCommandStartRetention(session);
  return session;
}

/** A create with no durable admission callback (cold starts from the viewer,
 * Channel A, rematerialization and rig verification) still takes the bounded
 * path; it simply records nothing before dispatch. */
const UNRECORDED_MODAL_CREATE: ModalCreateLifecycle = {
  beforeDispatch: async () => {},
  onCreated: async () => {},
};

export class OpenGeniModalSandboxClient extends ModalSandboxClient {
  readonly #snapshotFilesystemTimeoutMs: number | undefined;
  readonly #createOptions: OpenGeniModalSandboxClientOptions;

  constructor(options?: OpenGeniModalSandboxClientOptions) {
    super(options);
    this.#snapshotFilesystemTimeoutMs = options?.snapshotFilesystemTimeoutMs;
    this.#createOptions = { ...options };
  }

  /**
   * Every Modal box starts through Opengeni's own create. The pinned Agents
   * adapter's create builds its own Modal client: it sends only the CPU and
   * memory reservation, never the ceilings or egress allowlists, and it
   * bypasses the create boundary that refuses a SandboxCreate without
   * ceilings, so a box it started could use a whole host.
   */
  override async create(
    args?: Parameters<ModalSandboxClient["create"]>[0],
    manifestOptions?: Parameters<ModalSandboxClient["create"]>[1],
  ): Promise<ModalSandboxSession> {
    if (manifestOptions !== undefined) {
      throw new SandboxConfigError(
        "modal",
        "Modal create does not take positional manifest options",
      );
    }
    return await createModalSessionWithLifecycle(
      this.#createOptions,
      args,
      UNRECORDED_MODAL_CREATE,
      installOpenGeniModalSnapshotPolicy,
    );
  }

  async createWithLifecycle(
    args: Parameters<ModalSandboxClient["create"]>[0],
    lifecycle: ModalCreateLifecycle,
  ): Promise<ModalSandboxSession> {
    return await createModalSessionWithLifecycle(
      this.#createOptions,
      args,
      lifecycle,
      installOpenGeniModalSnapshotPolicy,
    );
  }

  override async resume(state: ModalSandboxSessionState): Promise<ModalSandboxSession> {
    // Snapshot timeout is an operator-controlled execution budget, not durable
    // provider identity. Older resume envelopes legitimately retain the value
    // that was current when the box was created; letting that stale value win
    // makes a later production increase ineffective exactly when a large
    // workspace needs it. Rebind only this operational field while preserving
    // every provider-identity and filesystem field byte-for-byte.
    const effectiveState =
      this.#snapshotFilesystemTimeoutMs === undefined ||
      state.snapshotFilesystemTimeoutMs === this.#snapshotFilesystemTimeoutMs
        ? state
        : {
            ...state,
            snapshotFilesystemTimeoutMs: this.#snapshotFilesystemTimeoutMs,
          };
    const session = await this.resumeOnSharedClient(effectiveState);
    return installOpenGeniModalSnapshotPolicy(session);
  }

  /** Reattach on the shared process-wide Modal client (see
   * resumeModalSessionOnSharedClient). Replaces the pinned adapter's resume,
   * which built a new client for every call. */
  async resumeOnSharedClient(state: ModalSandboxSessionState): Promise<ModalSandboxSession> {
    return await resumeModalSessionOnSharedClient(this.#createOptions, state);
  }
}

export const modalProvider: ProviderRegistration = {
  backend: "modal",
  exactResumeMode: "ordinary",
  instanceIdFields: ["sandboxId"],
  workspaceCapturePolicy(state) {
    const persistence = providerWorkspacePersistence(state);
    if (persistence === "snapshot_filesystem" || persistence === "snapshot_directory") {
      return {
        takeover: "same_request",
        strategy: "configured",
        liveInstance: "preserved",
      };
    }
    return REPEATABLE_CONFIGURED_WORKSPACE_CAPTURE;
  },
  async buildImmutableImage({ settings, session, requestId, timeoutMs }) {
    const mutable = session as MutableModalSandboxSession;
    const sandboxId = mutable.state?.sandboxId;
    const sandboxes = mutable.modal?.sandboxes;
    if (!sandboxId || typeof sandboxes?.fromId !== "function") {
      throw new Error("Modal provider image build requires an exact live sandbox identity");
    }
    const snapshotHandle = await sandboxes.fromId(sandboxId);
    try {
      if (typeof snapshotHandle.snapshotFilesystem !== "function") {
        throw new Error("Modal provider image build requires snapshotFilesystem support");
      }
      const image = (await snapshotHandle.snapshotFilesystem({
        snapshotId: requestId,
        timeoutMs,
        ttlMs: null,
      })) as { imageId?: unknown; objectId?: unknown };
      const imageId =
        typeof image.imageId === "string"
          ? image.imageId
          : typeof image.objectId === "string"
            ? image.objectId
            : null;
      if (!imageId) {
        throw new Error("Modal provider image snapshot returned no immutable image id");
      }
      const binding = await resolveModalCheckpointProviderBindingForSession(settings, session);
      return {
        provider: "modal",
        backend: "modal",
        imageId,
        imageDigest: null,
        providerBindingKey: binding.key,
        providerBinding: binding.binding,
      };
    } finally {
      snapshotHandle.detach?.();
    }
  },
  descriptor: CAPABILITY_DESCRIPTORS.modal,
  sessionSupportsPty: true,
  validateCredentials(settings) {
    // both-or-neither (preserves existing validation at config validateSettings).
    if (Boolean(settings.modalTokenId) !== Boolean(settings.modalTokenSecret)) {
      throw new SandboxConfigError(
        "modal",
        "OPENGENI_MODAL_TOKEN_ID and OPENGENI_MODAL_TOKEN_SECRET must both be set or both omitted",
      );
    }
    if (!settings.modalAppName) {
      throw new SandboxConfigError("modal", "OPENGENI_MODAL_APP_NAME is required");
    }
  },
  build({ settings, environment, exposedPorts }) {
    const options: OpenGeniModalSandboxClientOptions = {
      appName: settings.modalAppName,
      timeoutMs: settings.modalTimeoutSeconds * 1000,
      sandboxCreateTimeoutS: Math.ceil(settings.sandboxWarmingTimeoutMs / 1000),
      // The Agents Extensions session persists this value in its provider
      // state and passes it to persistWorkspace(). Keep it aligned with the
      // same current setting that bounds Opengeni's outer capture operation.
      snapshotFilesystemTimeoutMs: settings.sandboxSnapshotTimeoutMs,
      exposedPorts,
      env: environment,
      // A registry image's own CMD is not a sandbox keepalive contract (for
      // example, python:3.12-slim can exit immediately). Keep the provider's
      // control process alive so exec/resume remains available; Modal's hard
      // timeout and explicit Opengeni teardown still own the box lifetime.
      useSleepCmd: true,
    };
    // gap-fill (module 03 §4.1): these SDK options were previously unmapped.
    // ALWAYS pin idleTimeoutMs (sandbox-file-persistence): an UNSET idle timeout
    // lets the SDK send idleTimeoutSecs=undefined, so Modal applies its short
    // server-default idle-reap and kills an idle (between-turns) box LONG before
    // Opengeni's reaper can resume+snapshot it. effectiveModalIdleTimeoutSeconds
    // defaults this to the hard lifetime so the box survives its full warm window
    // and the reaper — not Modal's idle-reap — governs teardown (and snapshots
    // /workspace first).
    options.idleTimeoutMs = effectiveModalIdleTimeoutSeconds(settings) * 1000;
    // Every new box carries hard CPU and memory ceilings (and an unpaid
    // organization's box its lower ceilings and optional egress allowlists).
    // Missing or zero ceilings throw here, and the create boundary refuses a
    // SandboxCreate without them, so no box starts unbounded.
    let bounds: ReturnType<typeof modalSandboxResourceBounds>;
    try {
      bounds = modalSandboxResourceBounds(settings);
    } catch (error) {
      throw new SandboxConfigError(
        "modal",
        error instanceof Error ? error.message : "Modal sandbox ceilings are invalid",
      );
    }
    options.cpu = bounds.cpu;
    options.cpuLimit = bounds.cpuLimit;
    options.memoryMiB = bounds.memoryMiB;
    options.memoryLimitMiB = bounds.memoryLimitMiB;
    if (bounds.outboundCidrAllowlist || bounds.outboundDomainAllowlist) {
      options.outboundCidrAllowlist = bounds.outboundCidrAllowlist ?? [];
      options.outboundDomainAllowlist = bounds.outboundDomainAllowlist ?? [];
    }
    if (settings.modalRegions !== undefined) {
      options.regions = [...settings.modalRegions];
    }
    if (settings.modalWorkspacePersistence) {
      options.workspacePersistence = settings.modalWorkspacePersistence;
    }
    const imageSelector = resolveModalImageSelector(settings);
    if (imageSelector) {
      options.image = imageSelector;
    }
    if (settings.modalTokenId) {
      options.tokenId = settings.modalTokenId;
    }
    if (settings.modalTokenSecret) {
      options.tokenSecret = settings.modalTokenSecret;
    }
    if (settings.modalEnvironment) {
      options.environment = settings.modalEnvironment;
    }
    return new OpenGeniModalSandboxClient(options);
  },
};

type ModalModule = typeof import("modal");
type ModalClientLike = InstanceType<ModalModule["ModalClient"]>;

// --- Modal provider-native / private-registry image resolution --------------------
//
// OPENGENI_MODAL_IMAGE_ID is the preferred immutable provider-native path. The
// Agents extension resolves it with ModalImageSelector.fromId and serializes the
// actual imageId into the session state, while modalImageRef remains the logical
// digest persisted on the Opengeni lease.
//
// The Agents-extension Modal backend resolves `modalImageRef` via
// `Image.fromRegistry(tag)` with NO secret, so it can only pull PUBLIC images. To run
// a PRIVATE image we resolve the named Modal Secret and pre-build the authenticated
// `fromRegistry(tag, secret)` image ONCE per process, then hand the provider `build`
// a `ModalImageSelector.fromImage(...)`. `build` is synchronous and modal is imported
// lazily (never loaded for non-modal backends), so resolution can't happen inside
// `build`; the worker awaits `ensureModalRegistryImage` at boot for global refs and

// images are lazy, workspace-scoped definitions, so an image built by this module's
// client is usable by the ModalSandboxClient's own client.

/** Loader seam so unit tests can inject a fake modal module. */
export type ModalModuleLoader = () => Promise<Pick<ModalModule, "ModalClient">>;

const defaultModalLoader: ModalModuleLoader = () => import("modal");

/** Settled, synchronously-readable resolved images, keyed per config. */
const resolvedRegistryImages = new Map<string, unknown>();
/** In-flight resolutions, for cross-call de-duplication. */
const inFlightRegistryImages = new Map<string, Promise<void>>();
const MODAL_AUTHENTICATED_REGISTRY_LABEL = "LABEL io.opengeni.registry-import=authenticated";

function registryImageCacheKey(settings: Settings): string {
  return [
    settings.modalImageRef ?? "",
    settings.modalImageRegistrySecret ?? "",
    settings.modalEnvironment ?? "",
  ].join("|");
}

export async function ensureModalRegistryImage(
  settings: Settings,
  loadModal: ModalModuleLoader = defaultModalLoader,
): Promise<void> {
  // A provider-native immutable image ID bypasses registry import entirely.
  // ModalImageSelector.fromId resolves it during sandbox creation and the
  // provider session state records that exact ID.
  if (settings.modalImageId) {
    return;
  }
  if (!settings.modalImageRegistrySecret || !settings.modalImageRef) {
    return;
  }
  const key = registryImageCacheKey(settings);
  if (resolvedRegistryImages.has(key)) {
    return;
  }
  let pending = inFlightRegistryImages.get(key);
  if (!pending) {
    pending = (async () => {
      const modal = await loadModal();
      const client = new modal.ModalClient(modalClientOptions(settings));
      // Resolve the Secret via the AUTHENTICATED client (client.secrets.fromName),
      // NOT the static `modal.Secret.fromName`, which resolves against
      // `getDefaultClient()` — i.e. the standard MODAL_TOKEN_ID/MODAL_TOKEN_SECRET env
      // or ~/.modal.toml — and so would throw "Profile is missing token_id" in any host
      // that supplies the token only through Opengeni settings (OPENGENI_MODAL_TOKEN_ID).
      const secret = await client.secrets.fromName(
        settings.modalImageRegistrySecret!,
        settings.modalEnvironment ? { environment: settings.modalEnvironment } : undefined,
      );
      // fromRegistry is synchronous and returns a lazy image definition. Build it
      // here with the same authenticated client that resolved the registry Secret.
      // Passing the lazy definition into ModalSandboxClient crosses a ModalClient
      // boundary and makes every sandbox creation hydrate/import it again; registry
      // auth can then be lost and failed imports become sticky image builds. A built
      // provider-native Image is immutable, reusable, and contains no registry
      // credential boundary for the sandbox client to reconstruct.
      const app = await client.apps.fromName(settings.modalAppName, {
        ...(settings.modalEnvironment ? { environment: settings.modalEnvironment } : {}),
        createIfMissing: true,
      });
      const registryImage = (forceBuild: boolean) =>
        client.images
          .fromRegistry(settings.modalImageRef!, secret)
          .dockerfileCommands([MODAL_AUTHENTICATED_REGISTRY_LABEL], {
            ...(forceBuild ? { forceBuild: true } : {}),
          });
      let builtImage;
      try {
        builtImage = await registryImage(false).build(app);
      } catch {
        // Modal memoizes registry-import failures by image definition. A
        // corrected/rotated Secret would otherwise receive the same stale
        // failed Image forever. Retry exactly once with the same deterministic
        // definition and Modal's explicit force-build bit; successful imports
        // remain cached normally on later worker starts.
        builtImage = await registryImage(true).build(app);
      }
      resolvedRegistryImages.set(key, builtImage);
    })().finally(() => {
      inFlightRegistryImages.delete(key);
    });
    inFlightRegistryImages.set(key, pending);
  }
  await pending;
}

/** The resolved private-registry image for these settings, or undefined if none. */
function cachedModalRegistryImage(settings: Settings): unknown | undefined {
  if (!settings.modalImageRegistrySecret || !settings.modalImageRef) {
    return undefined;
  }
  return resolvedRegistryImages.get(registryImageCacheKey(settings));
}

/**
 * Choose the image selector for a Modal sandbox client from settings. Returns:
 *  - `fromId(modalImageId)` when a provider-native immutable ID is configured;
 *  - `fromImage(resolved)` when a private-registry secret is configured AND the
 *    image has been resolved (ensureModalRegistryImage ran before create);
 *  - `fromTag(modalImageRef)` for the public path (no secret, or cold cache — the
 *    resume/attach paths never pull an image so the tag branch is harmless there);
 *  - `undefined` when no image ref is set (Modal uses its default image).
 * Exported for unit tests.
 */
export function resolveModalImageSelector(settings: Settings): ModalImageSelector | undefined {
  if (settings.modalImageId) {
    return ModalImageSelector.fromId(settings.modalImageId);
  }
  if (!settings.modalImageRef) {
    return undefined;
  }
  const registryImage = cachedModalRegistryImage(settings);
  return registryImage
    ? ModalImageSelector.fromImage(
        registryImage as Parameters<typeof ModalImageSelector.fromImage>[0],
      )
    : ModalImageSelector.fromTag(settings.modalImageRef);
}

/** Test-only: clear the resolved/in-flight image caches. */
export function __resetModalRegistryImageCacheForTest(): void {
  resolvedRegistryImages.clear();
  inFlightRegistryImages.clear();
}

function modalClientOptions(
  settings: Settings,
): ConstructorParameters<ModalModule["ModalClient"]>[0] {
  return {
    ...(settings.modalTokenId ? { tokenId: settings.modalTokenId } : {}),
    ...(settings.modalTokenSecret ? { tokenSecret: settings.modalTokenSecret } : {}),
    ...(settings.modalEnvironment ? { environment: settings.modalEnvironment } : {}),
  };
}

async function createModalClient(settings: Settings): Promise<ModalClientLike> {
  const modal = await import("modal");
  return new modal.ModalClient(modalClientOptions(settings));
}

function isModalNotFoundError(error: unknown): boolean {
  const candidate = error as {
    name?: unknown;
    code?: unknown;
  };
  // The pinned Modal SDK normalizes image/sandbox NOT_FOUND and its documented
  // FAILED_PRECONDITION alias to NotFoundError. Numeric gRPC code 5 is retained
  // for narrow adapter/fake compatibility. Never classify message text: an auth,
  // workspace, DNS, or proxy error containing "not found" is not deletion proof.
  return candidate?.name === "NotFoundError" || candidate?.code === 5;
}

async function modalCheckpointProviderBindingForClient(
  settings: Settings,
  modal: ModalClientLike,
  callOptions?: { timeoutMs: number },
): Promise<ModalCheckpointProviderBinding> {
  const identity = callOptions
    ? await modal.cpClient.workspaceNameLookup({}, callOptions)
    : await modal.cpClient.workspaceNameLookup({});
  const workspaceName = identity.workspaceName || identity.username;
  if (!workspaceName) {
    throw new Error("Modal credential resolved no workspace identity");
  }
  const resolved = canonicalModalCheckpointProviderBinding({
    version: 1,
    serverUrl: modal.profile.serverUrl,
    workspaceName,
    // Resolve through the authenticated client, not the optional Opengeni
    // override alone. When the override is absent Modal may select a profile
    // environment; persisting "" would fail to fence a later profile change.
    environment: modal.environmentName(settings.modalEnvironment),
  });
  if (!resolved) {
    throw new Error("Modal credential resolved an invalid checkpoint provider identity");
  }
  return resolved.binding;
}

// Keyed by the authenticated client, not the session: every session on the
// shared process-wide client has the same identity, so it is looked up once.
const modalClientCheckpointBindings = new WeakMap<
  object,
  Map<string, Promise<{ key: string; binding: ModalCheckpointProviderBinding }>>
>();

/**
 * Resolve checkpoint ownership through the exact authenticated Modal client
 * embedded in the session that creates the snapshot. The field is private in
 * the pinned Agents extension, so this adapter is intentionally fail-closed:
 * an upstream shape change disables native publication instead of guessing
 * ownership from a newly-resolved ambient profile.
 */
export async function resolveModalCheckpointProviderBindingForSession(
  settings: Settings,
  session: unknown,
): Promise<{ key: string; binding: ModalCheckpointProviderBinding }> {
  if (!session || typeof session !== "object") {
    throw new Error("Modal checkpoint session identity is unavailable");
  }
  const modal = (session as { modal?: unknown }).modal as ModalClientLike | undefined;
  if (
    !modal ||
    typeof modal.cpClient?.workspaceNameLookup !== "function" ||
    typeof modal.profile?.serverUrl !== "string" ||
    typeof modal.environmentName !== "function"
  ) {
    throw new Error("Pinned Modal session no longer exposes its authenticated checkpoint identity");
  }
  let byEnvironment = modalClientCheckpointBindings.get(modal);
  if (!byEnvironment) modalClientCheckpointBindings.set(modal, (byEnvironment = new Map()));
  const environmentKey = settings.modalEnvironment ?? "";
  const cached = byEnvironment.get(environmentKey);
  if (cached) return await cached;
  const pending = modalCheckpointProviderBindingForClient(settings, modal).then(
    (binding) => canonicalModalCheckpointProviderBinding(binding)!,
  );
  byEnvironment.set(environmentKey, pending);
  try {
    return await pending;
  } catch (error) {
    if (byEnvironment.get(environmentKey) === pending) byEnvironment.delete(environmentKey);
    throw error;
  }
}

/** Compare a restore receipt against the exact authenticated Modal client
 * embedded in the created session. This deliberately does not resolve a second
 * ambient client: the session that will consume the snapshot is the authority. */
export async function modalSessionMatchesCheckpointProviderBinding(
  settings: Settings,
  session: unknown,
  expectedBindingKey: string,
): Promise<boolean> {
  const identity = await resolveModalCheckpointProviderBindingForSession(settings, session);
  return identity.key === expectedBindingKey;
}

/** Resolve the authoritative Modal workspace behind the configured credential.
 * Snapshot ids are workspace-scoped; persisting this non-secret binding lets GC
 * reject a credential rotation that points at a different workspace instead of
 * issuing a destructive call under ambient credentials. */
export async function resolveModalCheckpointProviderBinding(
  settings: Settings,
  createClient: (settings: Settings) => Promise<ModalClientLike> = createModalClient,
): Promise<{ key: string; binding: ModalCheckpointProviderBinding }> {
  return await resolveModalProviderBindingWithClient(settings, createClient);
}

async function resolveModalProviderBindingWithClient(
  settings: Settings,
  createClient: (settings: Settings) => Promise<ModalClientLike>,
  callOptions?: { timeoutMs: number },
): Promise<{ key: string; binding: ModalCheckpointProviderBinding }> {
  const modal = await createClient(settings);
  try {
    const binding = await modalCheckpointProviderBindingForClient(settings, modal, callOptions);
    return canonicalModalCheckpointProviderBinding(binding)!;
  } finally {
    modal.close();
  }
}

type ModalTurnBindingLookup = Promise<{ key: string; binding: ModalCheckpointProviderBinding }>;

const modalTurnBindings = new Map<string, ModalTurnBindingLookup>();
const failedModalTurnBindings = new Map<string, { at: number; error: unknown }>();

/** How long a turn's failed Modal identity lookup is remembered, so an
 * unreachable Modal API costs one lookup, not one per turn. */
export const MODAL_TURN_BINDING_FAILURE_CACHE_MS = 30_000;

/** A turn's lookup, including client setup and the SDK's own retries, ends
 * by this deadline: the result is shared by every later turn in the process,
 * so a stalled call must fail fast instead of holding them all. Pass only
 * `timeoutMs` to the SDK; Modal 0.9.0 drops the deadline when `retries: 0`
 * is also given. */
export const MODAL_TURN_BINDING_TIMEOUT_MS = 3_000;

async function withModalTurnDeadline<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Modal identity lookup timed out after ${timeoutMs} ms`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function modalTurnBindingCacheKey(settings: Settings): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        settings.modalTokenId ?? "",
        settings.modalTokenSecret ?? "",
        settings.modalEnvironment ?? "",
      ]),
    )
    .digest("hex");
}

/**
 * The Modal workspace behind the configured credential, for a turn's Rig
 * provider-image selection. Every turn of a Rig session with a ready Modal
 * image needs it before the session's settings load, so it is resolved once
 * per process and credential (a credential cannot move to another Modal
 * workspace) instead of opening a new client and calling Modal on every turn.
 * The lookup is bounded by `MODAL_TURN_BINDING_TIMEOUT_MS`. A failure or
 * timeout is remembered briefly; the turn then boots the plain image and runs
 * setup. A success is kept until the process restarts (a renamed Modal
 * workspace keeps selecting that same workspace's image until then).
 * Snapshot deletion, adoption and lease probes keep asking through
 * `resolveModalCheckpointProviderBinding`.
 */
export async function resolveModalTurnProviderBinding(
  settings: Settings,
  createClient: (settings: Settings) => Promise<ModalClientLike> = createModalClient,
  now: () => number = Date.now,
  timeoutMs: number = MODAL_TURN_BINDING_TIMEOUT_MS,
): Promise<{ key: string; binding: ModalCheckpointProviderBinding }> {
  const cacheKey = modalTurnBindingCacheKey(settings);
  const cached = modalTurnBindings.get(cacheKey);
  if (cached) return await cached;
  const failed = failedModalTurnBindings.get(cacheKey);
  if (failed && now() - failed.at < MODAL_TURN_BINDING_FAILURE_CACHE_MS) throw failed.error;
  const pending = withModalTurnDeadline(
    resolveModalProviderBindingWithClient(settings, createClient, { timeoutMs }),
    timeoutMs,
  ).then(({ key, binding }) => Object.freeze({ key, binding: Object.freeze({ ...binding }) }));
  modalTurnBindings.set(cacheKey, pending);
  try {
    const resolved = await pending;
    failedModalTurnBindings.delete(cacheKey);
    return resolved;
  } catch (error) {
    if (modalTurnBindings.get(cacheKey) === pending) {
      modalTurnBindings.delete(cacheKey);
      // Once per failed lookup, not per waiting turn: Rig turns on this
      // process use the plain image and setup for the next 30 s.
      console.warn("[modal] turn provider binding unavailable; using the plain image", {
        error: error instanceof Error ? error.message : String(error),
        retryAfterMs: MODAL_TURN_BINDING_FAILURE_CACHE_MS,
      });
    }
    failedModalTurnBindings.set(cacheKey, { at: now(), error });
    throw error;
  }
}

/** Test-only: forget every turn's resolved or failed Modal identity. */
export function __resetModalTurnProviderBindingsForTest(): void {
  modalTurnBindings.clear();
  failedModalTurnBindings.clear();
}

/** Positive discovery only. A missing/expired provider listing never proves
 * that a dispatched create did not happen, and never authorizes a retry. */
export async function findModalProviderCreateReceipt(
  settings: Settings,
  attempt: {
    operationId: string;
    providerBindingKey: string;
    appId: string;
    providerName: string;
    imageId: string | null;
  },
  createClient: (settings: Settings) => Promise<ModalClientLike> = createModalClient,
): Promise<string | null> {
  if (
    !attempt.imageId ||
    !attempt.appId ||
    attempt.providerName !== `opengeni-create-${attempt.operationId}`
  )
    throw new Error("Modal create recovery requires exact persisted provider identity");
  const modal = await createClient(settings);
  try {
    const binding = canonicalModalCheckpointProviderBinding(
      await modalCheckpointProviderBindingForClient(settings, modal),
    );
    if (binding?.key !== attempt.providerBindingKey)
      throw new Error("Modal create recovery refused a different authenticated namespace");
    let beforeTimestamp: number | undefined;
    const found = new Set<string>();
    // An operation normally has one result. Bound malformed/ambiguous provider
    // inventory without treating partial pagination as a unique receipt.
    for (let page = 0; page < 16; page++) {
      const response = await modal.cpClient.sandboxList({
        appId: attempt.appId,
        environmentName: modal.environmentName(settings.modalEnvironment),
        includeFinished: true,
        tags: [{ tagName: "opengeni_provider_create_operation_id", tagValue: attempt.operationId }],
        ...(beforeTimestamp === undefined ? {} : { beforeTimestamp }),
      });
      if (!response.sandboxes.length) return found.size === 1 ? [...found][0]! : null;
      for (const info of response.sandboxes) {
        if (
          !info.id.startsWith("sb-") ||
          info.appId !== attempt.appId ||
          info.name !== attempt.providerName ||
          info.imageId !== attempt.imageId ||
          info.tags.filter((tag) => tag.tagName === "opengeni_provider_create_operation_id")
            .length !== 1 ||
          !info.tags.some(
            (tag) =>
              tag.tagName === "opengeni_provider_create_operation_id" &&
              tag.tagValue === attempt.operationId,
          )
        )
          throw new Error("Modal create discovery returned inconsistent operation identity");
        found.add(info.id);
        if (found.size > 1) throw new Error("Modal create discovery is ambiguous; preserve fence");
      }
      const oldest = Math.min(...response.sandboxes.map((info) => info.createdAt));
      if (
        !Number.isFinite(oldest) ||
        oldest <= 0 ||
        (beforeTimestamp !== undefined && oldest >= beforeTimestamp)
      )
        throw new Error("Modal create discovery pagination did not advance");
      beforeTimestamp = oldest;
    }
    throw new Error("Modal create discovery exceeded its bounded inventory");
  } finally {
    modal.close();
  }
}

/** Prove a legacy lease's live sandbox is visible in the same Modal namespace
 * whose identity will own the adopted checkpoint row. */
export async function resolveModalCheckpointProviderBindingForLiveSandbox(
  settings: Settings,
  sandboxId: string,
  createClient: (settings: Settings) => Promise<ModalClientLike> = createModalClient,
): Promise<{ key: string; binding: ModalCheckpointProviderBinding }> {
  if (!sandboxId) throw new Error("Modal live-sandbox identity requires a sandbox id");
  const modal = await createClient(settings);
  try {
    const binding = await modalCheckpointProviderBindingForClient(settings, modal);
    const sandbox = await modal.sandboxes.fromId(sandboxId);
    const exitCode = await sandbox.poll();
    if (exitCode !== null) {
      throw new Error(`Modal sandbox ${sandboxId} is no longer running`);
    }
    return canonicalModalCheckpointProviderBinding(binding)!;
  } finally {
    modal.close();
  }
}

/**
 * Observe one exact historical Modal sandbox without consulting the current
 * lease or its (possibly successor-owned) resume envelope. This is deliberately
 * lifecycle-only: a running sandbox does not prove whether an individual
 * retained process is still running, while a terminal/missing sandbox proves
 * that none of its processes can still execute.
 */
export async function inspectModalSandboxLifecycle(
  settings: Settings,
  sandboxId: string,
  expectedBindingKey?: string | null,
  createClient: (settings: Settings) => Promise<ModalClientLike> = createModalClient,
): Promise<
  | {
      status: "running";
      providerBindingKey: string;
      providerBinding: ModalCheckpointProviderBinding;
    }
  | {
      status: "terminated";
      exitCode: number;
      providerBindingKey: string;
      providerBinding: ModalCheckpointProviderBinding;
    }
  | {
      status: "not_found";
      providerBindingKey: string;
      providerBinding: ModalCheckpointProviderBinding;
    }
> {
  if (!sandboxId) throw new Error("Modal lifecycle inspection requires a sandbox id");
  const modal = await createClient(settings);
  try {
    const binding = canonicalModalCheckpointProviderBinding(
      await modalCheckpointProviderBindingForClient(settings, modal),
    )!;
    if (expectedBindingKey && binding.key !== expectedBindingKey) {
      throw new Error(
        "Modal lifecycle inspection refused because the configured credential workspace changed",
      );
    }
    try {
      const sandbox = await modal.sandboxes.fromId(sandboxId);
      const exitCode = await sandbox.poll();
      return exitCode === null
        ? {
            status: "running",
            providerBindingKey: binding.key,
            providerBinding: binding.binding,
          }
        : {
            status: "terminated",
            exitCode,
            providerBindingKey: binding.key,
            providerBinding: binding.binding,
          };
    } catch (error) {
      if (isModalNotFoundError(error)) {
        return {
          status: "not_found",
          providerBindingKey: binding.key,
          providerBinding: binding.binding,
        };
      }
      throw error;
    }
  } finally {
    modal.close();
  }
}

/**
 * The exact refusal deleteModalCheckpointSnapshot raises when this
 * deployment's credential resolves to a different binding than the one the
 * checkpoint was made under. The checkpoint settle routine (migration 1934)
 * matches this text, also from binaries that predate the error class, to stop
 * retrying a checkpoint this deployment cannot delete; keep them identical.
 */
export const MODAL_CHECKPOINT_BINDING_FENCED_MESSAGE =
  "Modal checkpoint deletion refused because the configured credential workspace changed";

/** The configured credential does not own the checkpoint's Modal binding. */
export class ModalCheckpointBindingFencedError extends Error {
  constructor() {
    super(MODAL_CHECKPOINT_BINDING_FENCED_MESSAGE);
    this.name = "ModalCheckpointBindingFencedError";
  }
}

export async function deleteModalCheckpointSnapshot(
  settings: Settings,
  expectedBindingKey: string,
  snapshotId: string,
  createClient: (settings: Settings) => Promise<ModalClientLike> = createModalClient,
): Promise<"deleted" | "not_found"> {
  if (!snapshotId) throw new Error("Modal checkpoint deletion requires a snapshot id");
  // Resolve identity and delete through the same authenticated client. A cached
  // or separately-created identity probe could approve workspace A and then
  // issue the destructive call through a rotated ambient profile for workspace B.
  const modal = await createClient(settings);
  try {
    const binding = await modalCheckpointProviderBindingForClient(settings, modal);
    const identity = canonicalModalCheckpointProviderBinding(binding)!;
    if (expectedBindingKey !== identity.key) {
      throw new ModalCheckpointBindingFencedError();
    }
    try {
      await modal.images.delete(snapshotId);
      return "deleted";
    } catch (error) {
      if (isModalNotFoundError(error)) return "not_found";
      throw error;
    }
  } finally {
    modal.close();
  }
}

export async function tagModalSandbox(
  settings: Settings,
  sandboxId: string,
  attribution: ModalSandboxAttribution,
): Promise<boolean> {
  if (!sandboxId) {
    return false;
  }
  const modal = await createModalClient(settings);
  try {
    const sandbox = await modal.sandboxes.fromId(sandboxId);
    await sandbox.setTags(modalSandboxAttributionTags(attribution));
    return true;
  } finally {
    modal.close();
  }
}

export async function terminateModalSandboxById(
  settings: Settings,
  sandboxId: string,
  createClient: (settings: Settings) => Promise<ModalClientLike> = createModalClient,
  expectedProviderBindingKey?: string,
): Promise<boolean> {
  if (!sandboxId) {
    return true;
  }
  const modal = await createClient(settings);
  try {
    if (expectedProviderBindingKey) {
      const binding = canonicalModalCheckpointProviderBinding(
        await modalCheckpointProviderBindingForClient(settings, modal),
      );
      if (binding?.key !== expectedProviderBindingKey)
        throw new Error("Modal create cleanup refused a different authenticated namespace");
    }
    const sandbox = await modal.sandboxes.fromId(sandboxId);
    await confirmModalTermination(sandbox.terminate.bind(sandbox));
    return true;
  } finally {
    modal.close();
  }
}

type ModalSandboxInfo = {
  id: string;
  createdAt?: number;
  tags?: Array<{ tagName?: string; tagValue?: string }>;
};

type ModalCpListClient = ModalClientLike & {
  cpClient: {
    sandboxList(input: {
      appId?: string;
      beforeTimestamp?: number;
      environmentName?: string;
      includeFinished?: boolean;
      tags?: Array<{ tagName: string; tagValue: string }>;
    }): Promise<{ sandboxes?: ModalSandboxInfo[] }>;
  };
};

function tagsFromInfo(info: ModalSandboxInfo): Record<string, string> {
  const tags: Record<string, string> = {};
  for (const tag of info.tags ?? []) {
    if (typeof tag.tagName === "string" && typeof tag.tagValue === "string") {
      tags[tag.tagName] = tag.tagValue;
    }
  }
  return tags;
}

function sandboxCreatedAtMs(info: ModalSandboxInfo): number | null {
  if (
    typeof info.createdAt !== "number" ||
    !Number.isFinite(info.createdAt) ||
    info.createdAt <= 0
  ) {
    return null;
  }
  // Modal protobuf timestamps in this SDK are seconds as doubles.
  return info.createdAt < 10_000_000_000
    ? Math.floor(info.createdAt * 1000)
    : Math.floor(info.createdAt);
}

function attributionKey(
  input: Pick<ModalSandboxAttribution, "leaseId" | "workspaceId" | "sandboxGroupId">,
): string {
  return `${input.workspaceId}:${input.sandboxGroupId}:${input.leaseId}`;
}

/**
 * Whether the deployment's Modal app has any unfinished sandbox: the first
 * page of exactly the listing the orphan sweep walks. When it has none, the
 * sweep has nothing to terminate or attribute, and its inventory is empty. A
 * missing app is an empty inventory, as in the sweep.
 */
export async function modalAppHasRunningSandboxes(
  settings: Settings,
  options: { client?: ModalClientLike } = {},
): Promise<boolean> {
  const ownedClient = options.client ? null : await createModalClient(settings);
  const modal = (options.client ?? ownedClient)! as ModalCpListClient;
  try {
    let appId: string | undefined;
    try {
      appId = (
        await modal.apps.fromName(settings.modalAppName, {
          createIfMissing: false,
          ...(settings.modalEnvironment ? { environment: settings.modalEnvironment } : {}),
        })
      ).appId;
    } catch (error) {
      if (isModalNotFoundError(error)) return false;
      throw error;
    }
    if (!appId) return false;
    const response = await modal.cpClient.sandboxList({
      appId,
      includeFinished: false,
      ...(settings.modalEnvironment ? { environmentName: settings.modalEnvironment } : {}),
      tags: [],
    });
    return (response.sandboxes ?? []).length > 0;
  } finally {
    ownedClient?.close();
  }
}

export async function sweepModalOrphanSandboxes(
  settings: Settings,
  liveLeases: LiveModalSandboxLeaseAttribution[],
  options: {
    now?: Date;
    maxTerminations?: number;
    unattributedGraceMs?: number;
    client?: ModalClientLike;
    /** Re-read durable ownership immediately before provider termination. A
     * false result or callback failure skips the destructive action. */
    revalidateTermination?: RevalidateModalOrphanTermination;
  } = {},
): Promise<ModalOrphanSweepResult> {
  const nowMs = options.now?.getTime() ?? Date.now();
  const maxTerminations = options.maxTerminations ?? MODAL_ORPHAN_SWEEP_LIMIT;
  const unattributedGraceMs = options.unattributedGraceMs ?? MODAL_UNATTRIBUTED_ORPHAN_GRACE_MS;
  const liveByAttribution = new Map(liveLeases.map((lease) => [attributionKey(lease), lease]));
  // LIVE-INSTANCE GUARD: a box that any live lease's envelope points at is NEVER
  // an orphan, whatever its tags say. Tags are best-effort attribution (setTags
  // is a separate call after create and can fail or lag); the lease envelope is
  // the source of truth the turn path actually resumes by. Judging by tags alone
  // terminated a LIVE box mid-turn at exactly creation+30min (staging session
  // e644e8a8, 2026-07-06) — the box's unpushed work was unrecoverable because
  // nothing outside the reaper drain persists /workspace.
  const liveByInstanceId = new Map(
    liveLeases
      .filter((lease) => lease.instanceId)
      .map((lease) => [lease.instanceId as string, lease]),
  );
  const ownedClient = options.client ? null : await createModalClient(settings);
  const modal = (options.client ?? ownedClient)! as ModalCpListClient;
  try {
    let app: Awaited<ReturnType<typeof modal.apps.fromName>>;
    try {
      app = await modal.apps.fromName(settings.modalAppName, {
        createIfMissing: false,
        ...(settings.modalEnvironment ? { environment: settings.modalEnvironment } : {}),
      });
    } catch (error) {
      // A new deployment has no Modal app until its first sandbox is created.
      // That is an empty provider inventory, not a failed orphan sweep.
      if (isModalNotFoundError(error)) {
        return emptyModalOrphanSweepResult(liveLeases);
      }
      throw error;
    }
    const appId = app.appId;
    if (!appId) {
      return emptyModalOrphanSweepResult(liveLeases);
    }

    let examined = 0;
    let skipped = 0;
    const unterminated: ModalOrphanSweepTermination[] = [];
    let complete = false;
    const seenInstanceIds = new Set<string>();
    const terminated: ModalOrphanSweepTermination[] = [];
    let beforeTimestamp: number | undefined;
    while (terminated.length < maxTerminations) {
      const response = await modal.cpClient.sandboxList({
        appId,
        ...(beforeTimestamp !== undefined ? { beforeTimestamp } : {}),
        includeFinished: false,
        ...(settings.modalEnvironment ? { environmentName: settings.modalEnvironment } : {}),
        tags: [],
      });
      const sandboxes = response.sandboxes ?? [];
      if (sandboxes.length === 0) {
        complete = true;
        break;
      }
      for (const info of sandboxes) {
        examined += 1;
        if (info.id) {
          seenInstanceIds.add(info.id);
        }
        const tags = tagsFromInfo(info);
        const leaseId = tags.opengeni_lease_id;
        const workspaceId = tags.opengeni_workspace_id;
        const sandboxGroupId = tags.opengeni_sandbox_group_id;
        const liveByInstance = info.id ? liveByInstanceId.get(info.id) : undefined;
        if (liveByInstance) {
          // Live-instance guard (see above): a live lease resumes this exact box
          // by id — hard-skip it, and HEAL its attribution tags when they are
          // missing/stale so it stops looking sweep-eligible. Best-effort: a
          // failed re-tag must never fail the sweep (the guard, not the tags,
          // is what protects the box now).
          if (
            leaseId !== liveByInstance.leaseId ||
            workspaceId !== liveByInstance.workspaceId ||
            sandboxGroupId !== liveByInstance.sandboxGroupId
          ) {
            try {
              const sandbox = await modal.sandboxes.fromId(info.id);
              await sandbox.setTags(
                modalSandboxAttributionTags({
                  leaseId: liveByInstance.leaseId,
                  workspaceId: liveByInstance.workspaceId,
                  sandboxGroupId: liveByInstance.sandboxGroupId,
                }),
              );
            } catch {
              // Tag healing is opportunistic; the instance guard already
              // protects this box on every future sweep pass.
            }
          }
          skipped += 1;
          continue;
        }
        let reason: ModalOrphanSweepTermination["reason"] | null = null;
        if (leaseId && workspaceId && sandboxGroupId) {
          const live = liveByAttribution.get(
            attributionKey({ leaseId, workspaceId, sandboxGroupId }),
          );
          if (!live || (live.instanceId && live.instanceId !== info.id)) {
            reason = "stale_attribution";
          }
        } else {
          const createdAtMs = sandboxCreatedAtMs(info);
          if (createdAtMs !== null && nowMs - createdAtMs >= unattributedGraceMs) {
            reason = "unattributed";
          }
        }

        if (!reason) {
          skipped += 1;
          continue;
        }
        const candidate = { sandboxId: info.id, reason, tags };
        let sandbox: Awaited<ReturnType<typeof modal.sandboxes.fromId>>;
        try {
          sandbox = await modal.sandboxes.fromId(info.id);
        } catch {
          skipped += 1;
          unterminated.push(candidate);
          continue;
        }
        if (options.revalidateTermination) {
          try {
            if (!(await options.revalidateTermination(candidate))) {
              skipped += 1;
              unterminated.push(candidate);
              continue;
            }
          } catch {
            // Destructive provider cleanup fails closed when the fresh durable
            // ownership read is unavailable or otherwise inconclusive.
            skipped += 1;
            unterminated.push(candidate);
            continue;
          }
        }
        try {
          await confirmModalTermination(sandbox.terminate.bind(sandbox));
          terminated.push(candidate);
        } catch {
          skipped += 1;
          unterminated.push(candidate);
        }
        if (terminated.length >= maxTerminations) {
          break;
        }
      }
      beforeTimestamp = sandboxes[sandboxes.length - 1]?.createdAt;
      if (beforeTimestamp === undefined) {
        complete = true;
        break;
      }
    }
    return {
      examined,
      terminated,
      skipped,
      inventory: {
        complete,
        running: examined,
        unterminated,
        // The live-lease snapshot was read before the listing began, so an
        // instance id it names already existed and a complete listing of
        // running boxes contains it unless that box has stopped.
        missingLiveLeaseInstanceIds: complete
          ? liveLeases.flatMap((lease) =>
              lease.instanceId && !seenInstanceIds.has(lease.instanceId) ? [lease.instanceId] : [],
            )
          : [],
      },
    };
  } finally {
    ownedClient?.close();
  }
}

function emptyModalOrphanSweepResult(
  liveLeases: LiveModalSandboxLeaseAttribution[],
): ModalOrphanSweepResult {
  return {
    examined: 0,
    terminated: [],
    skipped: 0,
    inventory: {
      complete: true,
      running: 0,
      unterminated: [],
      missingLiveLeaseInstanceIds: liveLeases.flatMap((lease) =>
        lease.instanceId ? [lease.instanceId] : [],
      ),
    },
  };
}
