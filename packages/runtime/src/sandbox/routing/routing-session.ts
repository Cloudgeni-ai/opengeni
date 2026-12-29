// `RoutingSandboxSession` — the per-session hot-swap routing proxy (M7).
//
// THE load-bearing SDK finding: when a box is injected
// NON-OWNED into a turn (`ownedSandbox.session`), the agent SDK's sandbox
// capabilities bind to that ONE session OBJECT ONCE and call ITS methods
// (`exec`/`execCommand`/`readFile`/`listDir`/`resolveExposedPort`/…) per tool
// call WITHOUT re-resolving the session. So to make the active sandbox flippable
// mid-turn we cannot swap the object the SDK holds — we must give the SDK ONE
// STABLE session-shaped object that, on EACH method call, re-reads the
// per-session active pointer `(active_sandbox_id, active_epoch)` and DISPATCHES
// to the CURRENTLY-active backend session (Modal or selfhosted).
//
// The contract:
//   - ONE stable object implementing the `SandboxSessionLike` structural surface.
//   - On EVERY op, re-read `(activeSandboxId, activeEpoch)` via `readPointer`.
//   - Cache the resolved backend session keyed by `activeEpoch`; when the epoch
//     changes mid-turn (a swap bumped it), re-resolve so the NEXT op hits the new
//     backend. Single active at a time (NOT parallel multi-attach).
//   - An in-flight op fenced by a STALE `active_epoch` (the backend rejects with a
//     fence error, OR the pointer moved under us between read and dispatch)
//     RETRIES against the new active sandbox — reusing the existing fenced-retry
//     role. Bounded retries so a pathological swap-storm can't loop forever.
//
// This module is agent-loop-free (it lives in the sandbox leaf). It depends ONLY
// on injected closures (`readPointer` + `resolveActiveBackend`), so the API
// (`withChannelA`) and the worker (`resumeBoxForTurn`/the turn) wire it to the
// real `readActiveSandbox` DAO + a backend resolver without coupling the leaf to
// `@opengeni/db`.
import { CAPABILITY_DESCRIPTORS, type SandboxBackend } from "@opengeni/contracts";
import {
  type ChannelAExecArgs,
  type ChannelARoutedWorkspaceImportBatchRequest,
  type ChannelARoutedWorkspaceImportRequest,
  type ChannelASession,
  type SynchronousCommandRunner,
  type WorkspaceFileImportReceipt,
  type WorkspaceTransferJobOptions,
  type WorkspaceTransferRunning,
} from "../channel-a/types";
import { ChannelAUnavailableError } from "../channel-a/errors";
import { SandboxChannelAService } from "../channel-a";
import { shareNativeSynchronousCollection } from "../native-synchronous-collection";
import {
  admittedProviderCommandHandle,
  withoutProviderCommandHandle,
} from "../provider-command-session";
import type {
  DirectFileTransfers,
  DirectTransferRequest,
  DirectTransferState,
} from "../selfhosted/direct-transfer";
import {
  isConnectedMachineAbsolutePath,
  resolveConnectedMachinePath,
} from "../selfhosted/workspace-path";
import type { ExposedPortEndpoint } from "../stream-port";
import { executeSynchronousCommand } from "../synchronous-command";
import { RoutingCommands } from "./routing-session/commands";
import { RoutingUnsupportedError } from "./routing-session/errors";
import { assertProviderCanSeeMaterializedPath } from "./routing-session/materialized-paths";
import {
  deletePlacementPrivateOnBackend,
  placementPrivatePath,
  placementPrivateWrite,
  withPlacementPrivateControl,
  writePlacementPrivateOnBackend,
} from "./routing-session/private-files";
import type { ResolvedActiveBackend, RoutableBackendSession } from "./routing-session/types";

/**
 * ONE stable session-shaped object the SDK binds to. Every method re-reads the
 * pointer, resolves the active backend (cached by epoch), and dispatches. A
 * stale-epoch fence (the pointer moved mid-op) re-resolves and retries.
 *
 * The proxy implements ALL of the consumed surface so the SDK (which binds method
 * presence ONCE) always sees `exec`/`readFile`/`resolveExposedPort`/… present. If
 * the CURRENTLY-active backend lacks a method, the proxy applies the natural
 * fallback (`exec`→`execCommand`) or throws `RoutingUnsupportedError` — degrade is
 * a value, not a crash.
 *
 * `state` is a STABLE getter so a consumer reading `session.state` (channel-a's
 * `readInstanceId`, the docker-network decoration) gets a coherent snapshot of the
 * currently-active backend without a method call.
 */
export class RoutingSandboxSession extends RoutingCommands implements RoutableBackendSession {
  async readFile(args: unknown): Promise<string | Uint8Array> {
    return this.dispatch("readFile", false, async (s) => {
      if (!s.readFile) {
        throw new RoutingUnsupportedError("readFile", this.cached?.kind ?? "unknown");
      }
      return s.readFile(args);
    });
  }

  /** Resolve the FileSystem root from the exact backend selected for this call.
   * Channel A uses this authority to validate canonical absolute paths without
   * teaching the renderer or host about provider-specific filesystem layouts. */
  async fileSystemAuthority(): Promise<{
    root: string;
    activeEpoch: number;
    backendKind: string;
  }> {
    const backend = await this.resolve();
    const state = backend.session.state as { manifest?: { root?: unknown } } | undefined;
    const manifestRoot = state?.manifest?.root;
    if (typeof manifestRoot === "string" && isConnectedMachineAbsolutePath(manifestRoot)) {
      return {
        root: resolveConnectedMachinePath(manifestRoot, undefined),
        activeEpoch: backend.activeEpoch ?? 0,
        backendKind: backend.kind,
      };
    }
    const descriptor =
      CAPABILITY_DESCRIPTORS[backend.kind as SandboxBackend] ??
      Object.values(CAPABILITY_DESCRIPTORS).find(
        (candidate) => candidate.backendId === backend.kind,
      );
    if (!descriptor) {
      throw new RoutingUnsupportedError("fileSystemRoot", backend.kind);
    }
    return {
      root: descriptor.workspaceRoot,
      activeEpoch: backend.activeEpoch ?? 0,
      backendKind: backend.kind,
    };
  }

  async fileSystemRoot(): Promise<string> {
    return (await this.fileSystemAuthority()).root;
  }

  async writeFile(args: unknown): Promise<unknown> {
    return this.dispatch("writeFile", true, async (s) => {
      if (!s.writeFile) {
        throw new RoutingUnsupportedError("writeFile", this.cached?.kind ?? "unknown");
      }
      return s.writeFile(args);
    });
  }

  /** Stage one bounded controller-owned file outside /workspace without
   * pretending that control-plane bookkeeping mutated the workspace. */
  async writePlacementPrivate(args: unknown): Promise<unknown> {
    const input = placementPrivateWrite(args);
    return this.dispatch("writePlacementPrivate", false, async (session, backend) => {
      return await withoutProviderCommandHandle(() =>
        writePlacementPrivateOnBackend(session, input, backend.kind),
      );
    });
  }

  /** Delete only an Opengeni placement-private staging file. This narrow
   * control operation cannot be repurposed into a generic mutation bypass. */
  async deletePlacementPrivate(path: string, runAs?: string): Promise<void> {
    const privatePath = placementPrivatePath(path);
    await this.dispatch("deletePlacementPrivate", false, async (session, backend) => {
      await withoutProviderCommandHandle(() =>
        deletePlacementPrivateOnBackend(session, privatePath, runAs, backend.kind),
      );
    });
  }

  /** Keep private download authority and its consuming import on one exact
   * backend. A pointer move during the callback is handled by the enclosing
   * mutation settlement; the operation is never replayed onto another route. */
  async importWorkspaceFileOnResolvedBackend(
    input: ChannelARoutedWorkspaceImportRequest,
  ): Promise<WorkspaceFileImportReceipt | WorkspaceTransferRunning> {
    return await this.dispatch("importWorkspaceFile", true, async (session, backend) => {
      const channel = new SandboxChannelAService({
        session: this.synchronousCompositeSession(session, backend),
        workspaceRoot: input.workspaceRoot,
        ...(backend.kind === "selfhosted"
          ? { providerPathMode: "workspace-relative" as const }
          : {}),
        revision: input.revision,
        ...(input.runAs ? { runAs: input.runAs } : {}),
      });
      // A download still moving after `waitMs` returns its progress; the next
      // call for the same operation joins it.
      const step = await channel.beginWorkspaceFileImport(input.request, {
        ...(input.waitMs !== undefined ? { waitMs: input.waitMs } : {}),
        ...(input.keepResult ? { keepResult: true } : {}),
        ...(input.alreadySaved ? { alreadySaved: input.alreadySaved } : {}),
      });
      if (input.waitMs === undefined && step.state !== "completed") {
        throw new ChannelAUnavailableError("Workspace file import did not finish.");
      }
      return step.state === "completed" ? step.receipt : step;
    });
  }

  /** Keep every exact file in one logical attachment envelope on the same
   * backend and under one mutation admission/settlement. A pointer move rejects
   * the complete batch output as outcome-unknown; no attachment is replayed on
   * the new route. */
  async importWorkspaceFilesOnResolvedBackend(
    input: ChannelARoutedWorkspaceImportBatchRequest,
  ): Promise<readonly WorkspaceFileImportReceipt[]> {
    return await this.dispatch("importWorkspaceFiles", true, async (session, backend) => {
      const channel = new SandboxChannelAService({
        session: this.synchronousCompositeSession(session, backend),
        workspaceRoot: input.workspaceRoot,
        ...(backend.kind === "selfhosted"
          ? { providerPathMode: "workspace-relative" as const }
          : {}),
        revision: input.revision,
        ...(input.runAs ? { runAs: input.runAs } : {}),
      });
      return await channel.importWorkspaceFiles(input.requests);
    });
  }

  /** What the active backend moves straight between it and storage itself. */
  async directFileTransfers(): Promise<{ fetch: boolean; send: boolean }> {
    return await this.dispatch("directFileTransfers", false, async (session) =>
      session.directFileTransfers
        ? await session.directFileTransfers()
        : { fetch: false, send: false },
    );
  }

  async claimDirectFileTransfer(opId: string): Promise<boolean> {
    return await this.onDirectBackend("claimFileTransfer", false, (s) =>
      s.claimDirectFileTransfer?.(opId),
    );
  }

  async startDirectFileTransfer(
    opId: string,
    op: DirectTransferRequest,
  ): Promise<DirectTransferState> {
    return await this.onDirectBackend("startFileTransfer", op.$case === "fileFetch", (s) =>
      s.startDirectFileTransfer?.(opId, op),
    );
  }

  async queryDirectFileTransfer(opId: string): Promise<DirectTransferState> {
    return await this.onDirectBackend("queryFileTransfer", false, (s) =>
      s.queryDirectFileTransfer?.(opId),
    );
  }

  async cancelDirectFileTransfer(opId: string): Promise<DirectTransferState> {
    return await this.onDirectBackend("cancelFileTransfer", false, (s) =>
      s.cancelDirectFileTransfer?.(opId),
    );
  }

  async statFile(args: { path: string; runAs?: string }) {
    return await this.onDirectBackend("statFile", false, (s) => s.statFile?.(args));
  }

  private async onDirectBackend<T>(
    op: string,
    mutates: boolean,
    ask: (session: RoutableBackendSession) => Promise<T> | undefined,
  ): Promise<T> {
    return await this.dispatch(op, mutates, async (session, backend) => {
      const answer = ask(session);
      if (!answer) throw new RoutingUnsupportedError(op, backend.kind);
      return await answer;
    });
  }

  /** Files the machine downloads itself, all on the one resolved backend and
   * under one mutation settlement. Null, with nothing done, on a backend whose
   * agent has no such transfers. */
  async withDirectFileFetches<T>(
    work: (transfers: DirectFileTransfers) => Promise<T>,
  ): Promise<{ result: T } | null> {
    const backend = await this.resolve();
    if (!backend.session.withDirectFileFetches) return null;
    return await this.dispatch("fetchFiles", true, async (session) =>
      session.withDirectFileFetches ? await session.withDirectFileFetches(work) : null,
    );
  }

  private synchronousCompositeSession(
    session: RoutableBackendSession,
    backend: ResolvedActiveBackend,
  ): ChannelASession {
    const privateSession = withPlacementPrivateControl(session, backend.kind);
    const admittedCompositeMutation = admittedProviderCommandHandle() !== undefined;
    const composite = new Proxy(privateSession, {
      get: (target, property) => {
        if (property === "execReadOnly")
          return (
            args: ChannelAExecArgs,
            runner: SynchronousCommandRunner = executeSynchronousCommand,
          ) => withoutProviderCommandHandle(() => runner(target, args));
        if (property === "execSynchronous" && admittedCompositeMutation)
          return (
            args: ChannelAExecArgs,
            runner: SynchronousCommandRunner = executeSynchronousCommand,
          ) => this.execSynchronousOnBackend(args, runner, backend);
        // A transfer job started inside an admitted composite import is
        // retained on the same exact backend, under its own child admission.
        if (property === "execRetainedJob" && admittedCompositeMutation)
          return (args: ChannelAExecArgs, options?: WorkspaceTransferJobOptions) =>
            this.execRetainedJobOnBackend(args, backend, options);
        // Outside one (a Connected Machine or compute backend never has a
        // provider command handle, so its composite is never "admitted"),
        // the physical session's own internal custody, which yields and never
        // waits for the transfer. Only a managed session lacks it, and its
        // native exec yields by itself (see launchWorkspaceTransferJob).
        if (property === "execRetainedJob") {
          const own = Reflect.get(target, property, target) as unknown;
          return typeof own === "function" ? own.bind(target) : undefined;
        }
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    // Runners receive this view, but provider output is collected on the
    // physical backend session it forwards to.
    return shareNativeSynchronousCollection(composite, session);
  }

  /** Inspect an exact-file envelope on one resolved backend without entering
   * mutation admission or staging private source authority. */
  async inspectWorkspaceFilesOnResolvedBackend(
    input: ChannelARoutedWorkspaceImportBatchRequest,
  ): Promise<readonly WorkspaceFileImportReceipt[] | null> {
    return await this.dispatch("inspectWorkspaceFiles", false, async (session, backend) => {
      const channel = new SandboxChannelAService({
        session: this.synchronousCompositeSession(session, backend),
        workspaceRoot: input.workspaceRoot,
        ...(backend.kind === "selfhosted"
          ? { providerPathMode: "workspace-relative" as const }
          : {}),
        revision: input.revision,
        ...(input.runAs ? { runAs: input.runAs } : {}),
      });
      return await channel.inspectWorkspaceFiles(input.requests);
    });
  }

  async listDir(args: unknown, runner?: SynchronousCommandRunner): Promise<unknown> {
    return this.dispatch("listDir", false, async (s) => {
      if (!s.listDir) {
        throw new RoutingUnsupportedError("listDir", this.cached?.kind ?? "unknown");
      }
      return await withoutProviderCommandHandle(() => s.listDir!(args, runner));
    });
  }

  async pathExists(path: string, runAs?: string): Promise<boolean> {
    return this.dispatch("pathExists", false, async (s) => {
      if (!s.pathExists) {
        throw new RoutingUnsupportedError("pathExists", this.cached?.kind ?? "unknown");
      }
      return s.pathExists(path, runAs);
    });
  }

  async viewImage(args: unknown): Promise<unknown> {
    return this.dispatch("viewImage", false, async (s) => {
      if (!s.viewImage) {
        throw new RoutingUnsupportedError("viewImage", this.cached?.kind ?? "unknown");
      }
      return s.viewImage(args);
    });
  }

  async materializeEntry(args: unknown): Promise<void> {
    return this.dispatch("materializeEntry", true, async (s, backend) => {
      if (!s.materializeEntry) {
        throw new RoutingUnsupportedError("materializeEntry", this.cached?.kind ?? "unknown");
      }
      await s.materializeEntry(args);

      // The local Docker SDK materializes through a host path and then bind-mounts
      // that path into the sandbox. A containerized worker using the host Docker
      // socket can otherwise write into its own container layer while the sandbox
      // sees a different, empty host directory. `pathExists()` and `readFile()` on
      // that SDK session inspect the worker-side path, so only a command executed
      // inside the actual sandbox proves the materialized path is usable by the
      // agent. Never report successful materialization on a split workspace.
      const path =
        args && typeof args === "object" && typeof (args as { path?: unknown }).path === "string"
          ? (args as { path: string }).path
          : null;
      // A connected machine intentionally treats manifest materialization as a
      // no-op: its filesystem is user-owned and is not a platform staging
      // target. Do not reinterpret that documented contract as a failed write.
      // Provider-managed sandboxes still need the in-provider visibility proof.
      if (path && backend.kind !== "selfhosted") {
        await assertProviderCanSeeMaterializedPath(s, path);
      }
    });
  }

  /** PTY support reflects the LAST-resolved backend (a synchronous probe; the SDK
   *  reads it to decide if the terminal is interactive). It cannot re-read the
   *  pointer (synchronous), so it answers from the last resolve — coherent with
   *  the resolve the surrounding op already performed. Defaults false before the
   *  first resolve. */
  supportsPty(): boolean {
    const s = (this.lastResolved ?? this.deps.defaultResolved)?.session;
    return Boolean(s?.supportsPty?.());
  }

  /** Resolve cancellation from the physical backend, not this proxy's
   * unconditional forwarding methods. Before a lazy first operation the proxy
   * exposes cancelExecCommand structurally and its synchronous PTY probe may be
   * only a binding-time hint; combining those two facts would misclassify Modal
   * as a connected-machine op stream and leave its process uncancellable. */
  async commandCancellationTransport(): Promise<"remote_operation" | "shell_session"> {
    const backend = await this.resolve();
    if (backend.session.commandCancellationTransport) {
      return await backend.session.commandCancellationTransport();
    }
    return typeof backend.session.cancelExecCommand === "function" &&
      backend.session.supportsPty?.() === false
      ? "remote_operation"
      : "shell_session";
  }

  /** A route proxy must wait for the exact command dispatch to bind its
   * provider session before sending remote cancellation or observation calls. */
  requiresPinnedRemoteOperationControl(): boolean {
    return true;
  }

  /** createEditor is a synchronous factory in the SDK surface. The SDK's filesystem
   *  capability calls it ONCE at tool-BIND time — `FilesystemCapability.tools()`,
   *  every turn, before any tool runs — and throws "Filesystem sandbox sessions must
   *  provide createEditor()" if it returns falsy. When a backend is already resolved
   *  (eager/selfhosted routing) we bind to its editor directly, byte-for-byte as
   *  before. But under LAZY provisioning the backend is not established yet
   *  (defaultResolved is the synthetic unprovisioned session with no editor), so a
   *  direct delegate returns undefined and every lazy turn would die at bind. Return a
   *  LAZY EDITOR PROXY instead: a non-null editor whose async ops resolve the active
   *  backend (establishing the box on first use, via `dispatch`) and delegate to its
   *  real editor — mirroring how this proxy defers exec/readFile. Even when an
   *  eager editor already exists, returning it directly would bypass per-edit
   *  route resolution and mutation-generation admission, so every editor is
   *  represented by this dispatching proxy. */
  createEditor(runAs?: string): unknown {
    const op =
      (name: "createFile" | "updateFile" | "deleteFile") =>
      (operation: unknown, context?: unknown): Promise<unknown> =>
        this.dispatch(`editor.${name}`, true, async (s) => {
          const editor = s.createEditor?.(runAs) as
            | Record<string, (operation: unknown, context?: unknown) => Promise<unknown>>
            | undefined;
          if (!editor?.[name]) {
            throw new RoutingUnsupportedError(`editor.${name}`, this.cached?.kind ?? "unknown");
          }
          return editor[name](operation, context);
        });
    return {
      createFile: op("createFile"),
      updateFile: op("updateFile"),
      deleteFile: op("deleteFile"),
    };
  }

  async resolveExposedPort(port: number): Promise<ExposedPortEndpoint> {
    return this.dispatch("resolveExposedPort", false, async (s) => {
      if (!s.resolveExposedPort) {
        throw new RoutingUnsupportedError("resolveExposedPort", this.cached?.kind ?? "unknown");
      }
      return s.resolveExposedPort(port);
    });
  }

  /** Serialize the active backend's session state. Used by the resume-by-id seam
   *  to fold the live box onto the lease. Dispatches to the active backend. */
  async serializeSessionState(): Promise<unknown> {
    return this.dispatch("serializeSessionState", false, async (s) => {
      if (!s.serializeSessionState) {
        // No-op for a backend with no serializable state (selfhosted state is
        // re-addressed, not snapshotted) — surface undefined, not an error.
        return undefined;
      }
      return s.serializeSessionState();
    });
  }

  /** Force a resolve (priming the proxy before the first op so `state`/`supportsPty`
   *  read a real backend). Optional — every op resolves lazily anyway. */
  async prime(): Promise<ResolvedActiveBackend> {
    return this.resolve();
  }
}
