import {
  type ControlRequest,
  type ControlResponse,
  ErrorCode,
  FsEntryKind,
} from "@opengeni/agent-proto";
import {
  SelfhostedControlError,
  agentErrorToControlError,
  connectionReplacedAgentError,
} from "../control-rpc";
import { selfhostedFaultClass } from "../fault-rendering";
import {
  SELFHOSTED_FILE_CHUNK_BYTES,
  fileContentDigest,
  transferEditorFile,
} from "../file-transfer";
import {
  type DirectFileTransfers,
  type DirectTransferRequest,
  type DirectTransferState,
  cancelDirectTransfer,
  machineTransferPlaces,
  queryDirectTransfer,
  startDirectTransfer,
} from "../direct-transfer";
import type { SelfhostedSession } from "../session";
import {
  isConnectedMachineAbsolutePath,
  isWindowsConnectedMachinePath,
  relativeConnectedMachinePath,
  resolveConnectedMachinePath,
} from "../workspace-path";
import { injectedApplyDiff } from "./apply-diff";
import { SelfhostedCalls } from "./calls";
import {
  SELFHOSTED_FS_READ_CHUNK_BYTES,
  SELFHOSTED_PLACEMENT_PRIVATE_FILE_MAX_BYTES,
  type SelfhostedImageOutput,
  decoder,
  encoder,
} from "./constants";
import { sniffImageMediaType } from "./media-types";
import { safeWireSize, selfhostedPlacementPrivatePath } from "./paths";
import { requestedRunAs, runAsUnsupportedError, writesFiles } from "./run-as";
import type { SelfhostedEditor } from "./types";

/** Reads, writes and transfers files on the machine. @internal */
export class SelfhostedFiles extends SelfhostedCalls {
  /** SDK filesystem capability `view_image`: read the image bytes off the machine
   *  and wrap them in the tool-output image shape (magic-byte sniff + path fallback,
   *  mirroring the SDK's `imageOutputFromBytes`). */
  async viewImage(args: { path: string; runAs?: string }): Promise<SelfhostedImageOutput> {
    const bytes = await this.readFile({
      path: args.path,
      ...(args.runAs ? { runAs: args.runAs } : {}),
    });
    const mediaType = sniffImageMediaType(bytes, args.path);
    if (!mediaType) {
      throw new Error(`selfhosted view_image: unsupported image format for ${args.path}`);
    }
    return {
      type: "image",
      image: { data: new Uint8Array(bytes), mediaType },
    };
  }

  /** SDK skills/filesystem `pathExists`: whether a path exists on the machine. */
  async pathExists(path: string, runAs?: string): Promise<boolean> {
    const { exists } = await this.statFile({ path, ...(runAs ? { runAs } : {}) });
    return exists;
  }

  /** SDK skills `listDir`: list a directory as `{name, path, type}[]`. Like the
   *  other providers, an entry's `path` is absolute when the listed path was and
   *  workspace-relative otherwise, so it can be passed straight back to
   *  `readFile`/`listDir`; the machine reports it relative to the listed
   *  directory, which is only the bare name. */
  async listDir(args: {
    path: string;
    runAs?: string;
  }): Promise<Array<{ name: string; path: string; type: "file" | "dir" | "other" }>> {
    const result = await this.listFiles({
      path: args.path,
      ...(args.runAs ? { runAs: args.runAs } : {}),
    });
    const directory = resolveConnectedMachinePath(this.workspaceRoot, args.path);
    const windows = isWindowsConnectedMachinePath(this.workspaceRoot);
    const base = isConnectedMachineAbsolutePath(args.path)
      ? directory
      : (relativeConnectedMachinePath(this.workspaceRoot, directory) ?? directory);
    // Join literally: a POSIX name may contain a backslash or other bytes the
    // path normalizers reject, and the machine never reports `.` or `..`.
    const entryPath = (reported: string) => {
      const relative = windows ? reported.replaceAll("\\", "/") : reported;
      if (windows ? isConnectedMachineAbsolutePath(relative) : relative.startsWith("/")) {
        return relative;
      }
      if (!base) return relative;
      return `${base.endsWith("/") ? base : `${base}/`}${relative}`;
    };
    return result.fsList.entries.map((entry) => ({
      name: entry.name,
      path: entryPath(entry.path),
      type:
        entry.kind === FsEntryKind.FS_ENTRY_KIND_DIRECTORY
          ? ("dir" as const)
          : entry.kind === FsEntryKind.FS_ENTRY_KIND_FILE
            ? ("file" as const)
            : ("other" as const),
    }));
  }

  /** SDK manifest-delta `materializeEntry`: a NO-OP for selfhosted. Source
   *  materialization (cloning repos / staging files into the box) is how cloud
   *  providers prepare a fresh box; a bring-your-own machine already owns its
   *  filesystem and is prepared by the agent itself, so there is nothing to stage.
   *  Present (not absent) so the SDK's provided-session manifest apply path — which
   *  requires `applyManifest()` OR `materializeEntry()` when the agent declares
   *  entries — is satisfied without error. A session swapped from a managed
   *  sandbox can still present managed-only manifest entries here; they remain
   *  intentionally unstaged on the user-owned machine. */
  async materializeEntry(_args: { path: string; entry: unknown; runAs?: string }): Promise<void> {
    // There is deliberately no provider write for BYO compute, but the model's
    // materialization operation must still fail closed when a cached personal
    // route lost its exact-attempt authority.
    await this.admitOperation(false);
    return;
  }

  /** SDK filesystem capability `createEditor`: the apply_patch host. Applies V4A
   *  diffs over the NATS fs ops (read → applyDiff → write). `applyDiff` is the SDK's
   *  own parser, injected by the runtime barrel (the leaf cannot import it). */
  createEditor(runAs?: string): SelfhostedEditor {
    const applyDiff = injectedApplyDiff;
    if (!applyDiff) {
      throw new Error(
        "selfhosted createEditor: applyDiff not injected (the runtime barrel must call setSelfhostedApplyDiff before an agent turn binds the filesystem capability)",
      );
    }
    const pathExists = (path: string): Promise<boolean> => this.pathExists(path, runAs);
    const readText = async (path: string): Promise<string> =>
      decoder.decode(await this.readFile({ path, ...(runAs ? { runAs } : {}) }));
    // Direct writes carry the user only to a runner that honors it; older
    // runners keep their existing behavior.
    // A session that requires run-as always sends the user, so writeFile refuses
    // it on a runner without run-as instead of writing as the runner's account.
    const directWriteUser = async (): Promise<{ runAs?: string }> =>
      runAs && (this.runAsRequired || (await this.admitOperation(false)).runAsSupported)
        ? { runAs }
        : {};
    const writeText = async (
      path: string,
      content: string,
      base?: string | (() => Promise<string | undefined>),
    ): Promise<((source: string, sourceBase: string) => Promise<void>) | undefined> => {
      const bytes = encoder.encode(content);
      // Atomic publication and exact base checks matter for small edits too:
      // a direct fsWrite can be interrupted after truncating the destination.
      // Preserve legacy small moves into write-only destinations: their lazy
      // base reader would introduce a new destination-read requirement.
      if (bytes.byteLength <= SELFHOSTED_FILE_CHUNK_BYTES && typeof base === "function") {
        await this.writeFile({ path, content, createParents: true, ...(await directWriteUser()) });
        return;
      }
      const initial = await this.admitOperation(false);
      if (!this.supportsFileTransfer(initial)) {
        // Preserve small legacy writes. writeFile preflights an old transactional
        // agent's missing machine scope; agents with no transactional support
        // retain their existing single-message transport budget.
        await this.writeFile({ path, content, createParents: true, ...(await directWriteUser()) });
        return;
      }
      if (runAs && !initial.runAsSupported) {
        throw new SelfhostedControlError({
          code: ErrorCode.ERROR_CODE_UNSUPPORTED,
          message:
            "Transactional file editing does not support runAs impersonation; no file was written.",
          reason: null,
          retryable: false,
        });
      }
      const requestTransfer = this.fileTransferRequest(initial);
      const resolvedBase = typeof base === "function" ? await base() : base;
      const transferStartedAt = Date.now();
      try {
        const result = await transferEditorFile({
          path: resolveConnectedMachinePath(this.workspaceRoot, path),
          content: bytes,
          ...(resolvedBase === undefined ? {} : { baseContent: encoder.encode(resolvedBase) }),
          runAs: runAs ?? "",
          request: requestTransfer,
        });
        // Unlike physical request observations, this is a verified file outcome.
        this.emitOp({
          op: "fsWrite",
          outcome: "ok",
          healed: result.recovered,
          retries: 0,
          durationMs: Date.now() - transferStartedAt,
          machineId: this.agentId,
        });
      } catch (error) {
        this.emitOp({
          op: "fsWrite",
          outcome: "failed",
          healed: false,
          retries: 0,
          durationMs: Date.now() - transferStartedAt,
          machineId: this.agentId,
        });
        throw error;
      }
      return async (source, sourceBase) => {
        // A move is verified destination replacement followed by source cleanup,
        // not an atomic rename. Never retarget cleanup after a runner change.
        // The source check and deletion are not CAS against unrelated writers.
        try {
          const sourcePath = resolveConnectedMachinePath(this.workspaceRoot, source);
          const sourceBytes: Uint8Array[] = [];
          let offset = 0;
          let total = Infinity;
          while (offset < total) {
            const reply = await requestTransfer(crypto.randomUUID(), {
              $case: "fsRead",
              fsRead: {
                path: sourcePath,
                offset: String(offset),
                length: String(SELFHOSTED_FILE_CHUNK_BYTES),
                runAs: runAs ?? "",
              },
            });
            if (reply.error) throw agentErrorToControlError(reply.error);
            if (reply.result?.$case !== "fsRead")
              throw new Error("Source verification response missing");
            const part = reply.result.fsRead;
            total = safeWireSize(part.totalSize, "source file size");
            if (!part.content.length && offset < total)
              throw new Error("Source verification was incomplete");
            sourceBytes.push(part.content);
            offset += part.content.length;
          }
          const actual = new Uint8Array(offset);
          let cursor = 0;
          for (const chunk of sourceBytes) {
            actual.set(chunk, cursor);
            cursor += chunk.length;
          }
          if (fileContentDigest(actual) !== fileContentDigest(encoder.encode(sourceBase)))
            throw new Error("Source changed before move cleanup");
          const reply = await requestTransfer(crypto.randomUUID(), {
            $case: "fsRemove",
            fsRemove: { path: sourcePath, recursive: false, runAs: runAs ?? "" },
          });
          if (reply.error) throw agentErrorToControlError(reply.error);
          if (reply.result?.$case !== "fsRemove")
            throw new Error("Source cleanup response missing");
        } catch (cause) {
          throw new Error(
            "The destination edit was verified, but source cleanup was not verified. The move was not replayed; inspect both paths.",
            { cause },
          );
        }
      };
    };
    const deletePath = async (path: string): Promise<void> => {
      const result = await this.call({
        $case: "fsRemove",
        fsRemove: {
          path: resolveConnectedMachinePath(this.workspaceRoot, path),
          recursive: true,
          runAs: runAs ?? "",
        },
      });
      if (result.$case !== "fsRemove") {
        throw new Error(`selfhosted deleteFile: unexpected result ${result.$case}`);
      }
    };
    return {
      async createFile(operation) {
        if (await pathExists(operation.path)) {
          throw Object.assign(
            new Error(`selfhosted createFile: file already exists: ${operation.path}`),
            { code: "file_already_exists" },
          );
        }
        await writeText(operation.path, applyDiff("", operation.diff, "create"));
        return {};
      },
      async updateFile(operation) {
        const current = await readText(operation.path);
        const next = applyDiff(current, operation.diff);
        const destination = operation.moveTo ?? operation.path;
        const destinationBase =
          destination === operation.path
            ? current
            : async () =>
                (await pathExists(destination)) ? await readText(destination) : undefined;
        const cleanup = await writeText(destination, next, destinationBase);
        if (operation.moveTo && destination !== operation.path) {
          if (cleanup) await cleanup(operation.path, current);
          else await deletePath(operation.path);
        }
        return {};
      },
      async deleteFile(operation) {
        await deletePath(operation.path);
        return {};
      },
    };
  }

  /** Channel-A `readFile`: read a file off the machine (binary-safe). */
  async readFile(args: { path: string; runAs?: string; maxBytes?: number }): Promise<Uint8Array> {
    const path = resolveConnectedMachinePath(this.workspaceRoot, args.path);
    const requestedBytes = args.maxBytes ?? Number.POSITIVE_INFINITY;
    const chunks: Uint8Array[] = [];
    let offset = 0;
    let totalSize = Number.POSITIVE_INFINITY;

    while (offset < requestedBytes && offset < totalSize) {
      const remaining = Math.min(requestedBytes - offset, SELFHOSTED_FS_READ_CHUNK_BYTES);
      const result = await this.call({
        $case: "fsRead",
        fsRead: {
          path,
          offset: String(offset),
          length: String(remaining),
          runAs: args.runAs ?? "",
        },
      });
      if (result.$case !== "fsRead") {
        throw new Error(`selfhosted readFile: unexpected result ${result.$case}`);
      }
      totalSize = safeWireSize(result.fsRead.totalSize, "selfhosted file size");
      if (result.fsRead.content.byteLength === 0) break;
      chunks.push(result.fsRead.content);
      offset += result.fsRead.content.byteLength;
    }

    const content = new Uint8Array(offset);
    let cursor = 0;
    for (const chunk of chunks) {
      content.set(chunk, cursor);
      cursor += chunk.byteLength;
    }
    return content;
  }

  private fileTransferRequest(initial: Awaited<ReturnType<SelfhostedSession["admitOperation"]>>) {
    return async (
      requestId: string,
      op: NonNullable<ControlRequest["op"]>,
    ): Promise<ControlResponse> => {
      const startedAt = Date.now();
      try {
        const current = await this.admitOperation(false);
        // The same machine's agent on a new connection (it restarted, or a
        // compute box's agent reconnected through its host): this request was
        // not sent. Typed as that replacement, as a request the transport
        // finds replaced is, so sandbox setup retries it as agent liveness.
        if (
          this.supportsFileTransfer(current) &&
          current.controlWorkspaceId === initial.controlWorkspaceId &&
          current.connectionInstanceId !== initial.connectionInstanceId
        ) {
          throw agentErrorToControlError(connectionReplacedAgentError(true), requestId);
        }
        if (
          !this.supportsFileTransfer(current) ||
          current.subject !== initial.subject ||
          current.connectionInstanceId !== initial.connectionInstanceId
        ) {
          throw new Error(
            "The authorized machine connection changed during the file transfer; the operation was not replayed.",
          );
        }
        // The exact admission this request is dispatched with decides run-as:
        // a transfer that asks for a user is refused, never sent without it.
        if (requestedRunAs(op) !== "" && !current.runAsSupported) {
          throw runAsUnsupportedError(writesFiles(op));
        }
        const connectionCurrent = this.connectionCurrentFor(current);
        const response = await this.controlRpc.request(
          current.subject,
          {
            requestId,
            epoch: this.epoch,
            op,
            resourcePolicy: undefined,
          },
          { timeoutMs: this.timeoutMs, ...(connectionCurrent ? { connectionCurrent } : {}) },
        );
        if (response.requestId !== requestId)
          throw new Error("The machine returned a mismatched file-transfer response identity.");
        const error = response.error
          ? agentErrorToControlError(response.error, requestId)
          : undefined;
        this.emitOp({
          op: op.$case,
          outcome: error || !response.result ? "failed" : "ok",
          healed: false,
          retries: 0,
          durationMs: Date.now() - startedAt,
          machineId: this.agentId,
          ...(error
            ? { code: error.code, reason: error.reason, faultClass: selfhostedFaultClass(error) }
            : {}),
        });
        return response;
      } catch (error) {
        this.emitOp({
          op: op.$case,
          outcome: "failed",
          healed: false,
          retries: 0,
          durationMs: Date.now() - startedAt,
          machineId: this.agentId,
          ...(error instanceof SelfhostedControlError
            ? { code: error.code, reason: error.reason, faultClass: selfhostedFaultClass(error) }
            : {}),
        });
        throw error;
      }
    };
  }

  /** Which file transfers the live agent runs itself, straight between the
   * machine and storage. Neither for an agent before 0.1.185. */
  async directFileTransfers(): Promise<{ fetch: boolean; send: boolean }> {
    const live = await this.admitOperation(false);
    return { fetch: live.fileFetchSupported, send: live.fileSendSupported };
  }

  /** See RoutingSandboxSession.withDirectFileFetches. */
  async withDirectFileFetches<T>(
    work: (transfers: DirectFileTransfers) => Promise<T>,
  ): Promise<{ result: T } | null> {
    if (!(await this.directFileTransfers()).fetch) return null;
    return { result: await work(this) };
  }

  /** Start a file transfer on the machine, or join the one with this ID. */
  async startDirectFileTransfer(
    opId: string,
    op: DirectTransferRequest,
  ): Promise<DirectTransferState> {
    return this.observed(opId, await startDirectTransfer(this.directTransferCall, opId, op));
  }

  async queryDirectFileTransfer(opId: string): Promise<DirectTransferState> {
    return this.observed(opId, await queryDirectTransfer(this.directTransferCall, opId));
  }

  async claimDirectFileTransfer(opId: string): Promise<boolean> {
    return machineTransferPlaces.claim(this.agentId, opId);
  }

  private observed(opId: string, state: DirectTransferState): DirectTransferState {
    machineTransferPlaces.observe(this.agentId, opId, state);
    return state;
  }

  async cancelDirectFileTransfer(opId: string): Promise<DirectTransferState> {
    machineTransferPlaces.release(this.agentId, opId);
    return this.observed(opId, await cancelDirectTransfer(this.directTransferCall, opId));
  }

  /** Every request is admitted to the agent's current connection. A transfer
   * outlives the connection it was started on, so asking about it on the next
   * one of the same machine is right; the session's own checks still refuse
   * another machine, workspace root or authority. */
  private readonly directTransferCall = async (
    requestId: string,
    op: NonNullable<ControlRequest["op"]>,
  ): Promise<ControlResponse> => {
    const startedAt = Date.now();
    const observed = (error?: SelfhostedControlError) =>
      this.emitOp({
        op: op.$case,
        outcome: error ? "failed" : "ok",
        healed: false,
        retries: 0,
        durationMs: Date.now() - startedAt,
        machineId: this.agentId,
        ...(error
          ? { code: error.code, reason: error.reason, faultClass: selfhostedFaultClass(error) }
          : {}),
      });
    const current = await this.admitOperation(false);
    if (requestedRunAs(op) !== "" && !current.runAsSupported)
      throw runAsUnsupportedError(writesFiles(op));
    const connectionCurrent = this.connectionCurrentFor(current);
    const response = await this.controlRpc.request(
      current.subject,
      { requestId, epoch: this.epoch, op, resourcePolicy: undefined },
      { timeoutMs: this.timeoutMs, ...(connectionCurrent ? { connectionCurrent } : {}) },
    );
    if (response.requestId !== requestId)
      throw new Error("The machine returned a mismatched file-transfer response identity.");
    observed(response.error ? agentErrorToControlError(response.error, requestId) : undefined);
    return response;
  };

  private supportsFileTransfer(
    admission: Awaited<ReturnType<SelfhostedSession["admitOperation"]>>,
  ): boolean {
    return (
      admission.transactionalFsWriteSupported &&
      (this.epoch !== 0 || admission.transactionalFsWriteMachineSupported)
    );
  }

  /** Write a file onto the machine (the fs surface the descriptor advertises). */
  async writeFile(args: {
    path: string;
    content: string | Uint8Array;
    createParents?: boolean;
    append?: boolean;
    runAs?: string;
  }): Promise<number> {
    const content = typeof args.content === "string" ? encoder.encode(args.content) : args.content;
    const runAs = args.runAs ?? "";
    // One admission decides run-as support and carries the write: a reconnect
    // between a separate check and the dispatch could otherwise reach a runner
    // that never advertised run-as.
    const initial = await this.admitOperation(false);
    if (runAs && !initial.runAsSupported) throw runAsUnsupportedError(true);
    if (content.byteLength > SELFHOSTED_FILE_CHUNK_BYTES && !args.append) {
      if (initial.transactionalFsWriteSupported && !this.supportsFileTransfer(initial)) {
        throw new SelfhostedControlError({
          code: ErrorCode.ERROR_CODE_UNSUPPORTED,
          message:
            "This Connected Machine's agent requires a session route epoch for transactional writes. Machine-addressed writes are limited to 262144 bytes (256 KiB) until the agent is updated; no file was written.",
          reason: null,
          retryable: false,
        });
      }
      if (initial.transactionalFsWriteSupported) {
        const asUser = runAs ? { runAs } : {};
        const baseContent = (await this.pathExists(args.path, runAs || undefined))
          ? await this.readFile({ path: args.path, ...asUser })
          : undefined;
        await transferEditorFile({
          path: resolveConnectedMachinePath(this.workspaceRoot, args.path),
          content,
          ...(baseContent === undefined ? {} : { baseContent }),
          createParents: args.createParents ?? true,
          runAs,
          request: this.fileTransferRequest(initial),
        });
        return content.byteLength;
      }
    }
    const result = await this.call(
      {
        $case: "fsWrite",
        fsWrite: {
          path: resolveConnectedMachinePath(this.workspaceRoot, args.path),
          content,
          createParents: args.createParents ?? true,
          append: args.append ?? false,
          mode: 0,
          runAs,
        },
      },
      this.timeoutMs,
      initial,
    );
    if (result.$case !== "fsWrite") {
      throw new Error(`selfhosted writeFile: unexpected result ${result.$case}`);
    }
    return Number(result.fsWrite.bytesWritten);
  }

  /** Stage one bounded controller-owned authority file outside the workspace.
   * The exact private path is deliberately narrower than the ordinary fs
   * surface, and the explicit wire mode keeps the file private even when the
   * Connected Machine agent was launched under a permissive umask. */
  async writePlacementPrivate(args: {
    path: string;
    content: string | Uint8Array;
    createParents?: boolean;
    runAs?: string;
  }): Promise<number> {
    const path = selfhostedPlacementPrivatePath(args.path);
    const content = typeof args.content === "string" ? encoder.encode(args.content) : args.content;
    if (content.byteLength > SELFHOSTED_PLACEMENT_PRIVATE_FILE_MAX_BYTES) {
      throw new TypeError("selfhosted placement-private content is invalid");
    }
    const result = await this.call({
      $case: "fsWrite",
      fsWrite: {
        path,
        content,
        createParents: args.createParents ?? true,
        append: false,
        mode: 0o600,
        // Controller-owned authority stays the agent's.
        runAs: "",
      },
    });
    if (result.$case !== "fsWrite") {
      throw new Error(`selfhosted writePlacementPrivate: unexpected result ${result.$case}`);
    }
    return Number(result.fsWrite.bytesWritten);
  }

  /** Idempotently remove only an Opengeni placement-private authority file.
   * This uses the filesystem control op rather than exec, so cleanup still
   * runs when the consuming command fails before a child process starts. */
  async deletePlacementPrivate(path: string, _runAs?: string): Promise<void> {
    const privatePath = selfhostedPlacementPrivatePath(path);
    try {
      const result = await this.call({
        $case: "fsRemove",
        fsRemove: { path: privatePath, recursive: false, runAs: "" },
      });
      if (result.$case !== "fsRemove") {
        throw new Error(`selfhosted deletePlacementPrivate: unexpected result ${result.$case}`);
      }
    } catch (error) {
      if (error instanceof SelfhostedControlError && error.osNotFound) return;
      throw error;
    }
  }

  /** List a directory on the machine. */
  async listFiles(args: {
    path: string;
    recursive?: boolean;
    runAs?: string;
  }): Promise<NonNullable<ControlResponse["result"]> & { $case: "fsList" }> {
    const result = await this.call({
      $case: "fsList",
      fsList: {
        path: resolveConnectedMachinePath(this.workspaceRoot, args.path),
        recursive: args.recursive ?? false,
        runAs: args.runAs ?? "",
      },
    });
    if (result.$case !== "fsList") {
      throw new Error(`selfhosted listFiles: unexpected result ${result.$case}`);
    }
    return result;
  }

  /** Stat a path on the machine. */
  async statFile(args: { path: string; runAs?: string }): Promise<{
    exists: boolean;
    entry?: { size: number; modifiedMs: number; isLink: boolean };
  }> {
    const result = await this.call({
      $case: "fsStat",
      fsStat: {
        path: resolveConnectedMachinePath(this.workspaceRoot, args.path),
        runAs: args.runAs ?? "",
      },
    });
    if (result.$case !== "fsStat") {
      throw new Error(`selfhosted statFile: unexpected result ${result.$case}`);
    }
    const { exists, entry } = result.fsStat;
    return {
      exists,
      ...(exists && entry
        ? {
            entry: {
              size: Number(entry.size),
              modifiedMs: Number(entry.modifiedMs),
              isLink: entry.kind === FsEntryKind.FS_ENTRY_KIND_SYMLINK,
            },
          }
        : {}),
    };
  }
}
