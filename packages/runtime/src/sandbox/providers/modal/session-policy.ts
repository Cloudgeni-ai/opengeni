import { imageOutputFromBytes } from "@openai/agents-core/sandbox/internal";
import type { ModalSandboxSession } from "@openai/agents-extensions/sandbox/modal";
import { decodeNativeSnapshotRef } from "@opengeni/contracts";
import type { ModalClient } from "modal";
import { posix } from "node:path";
import { type ChannelASession } from "../../channel-a/types";
import { SandboxChannelAService } from "../../channel-a";
import { ModalProcessObservationUnavailableError } from "../../errors";
import { markTypedExecHandleLoss } from "../../exec-banner";
import {
  installModalSynchronousCommandCollection,
  withNativeSynchronousCommandCollection,
} from "../../native-synchronous-collection";
import { ModalCommandControl } from "../modal-command-control";
import { installModalCommandSession } from "../modal-command-session";
import {
  installModalCommandStartContext,
  installModalCommandStartRetention,
} from "../modal-command-start-errors";
import { installModalWorkspaceTarStreams } from "../modal-workspace-tar-stream";
import { isModalExecAlreadyCompletedError } from "./exec-errors";

const OPENGENI_MODAL_SDK_VERSION = "0.9.0";

const MODAL_LIST_DIR_MAX_ENTRIES = 20_000;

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

export type MutableModalSandboxSession = {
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

function assertPinnedModalSdk(session: MutableModalSandboxSession): void {
  const actualVersion = session.modal?.version?.();
  if (actualVersion !== OPENGENI_MODAL_SDK_VERSION) {
    throw new Error(
      `Opengeni Modal snapshot compatibility requires modal@${OPENGENI_MODAL_SDK_VERSION}; ` +
        `the active session reported ${actualVersion ?? "no version"}`,
    );
  }
}

export async function confirmModalTermination(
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
