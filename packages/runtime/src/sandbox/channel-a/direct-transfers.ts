import { createHash } from "node:crypto";
import {
  DIRECT_TRANSFER_PREFIX,
  type DirectFileTransfers,
  type DirectTransferRequest,
  type DirectTransferState,
  answerUnlessAborted,
  confirmStop,
  directTransferFailureReason,
  stopDirectTransfer,
  waitUnlessAborted,
} from "../selfhosted/direct-transfer";
import { resolveConnectedMachinePath } from "../selfhosted/workspace-path";
import { TurnSandboxCommandCancelledError } from "../turn-tool-cancellation/types";
import {
  ChannelAConflictError,
  ChannelANotFoundError,
  ChannelAUnavailableError,
  ChannelAValidationError,
  WorkspaceTransferGoneError,
} from "./errors";
import { ChannelAFiles } from "./files";
import { WORKSPACE_TRANSFER_DEADLINE_MARGIN_MS } from "./transfer-messages";
import { workspaceFileChangedMessage } from "./transfer-scripts";
import type {
  ChannelASession,
  WorkspaceFileDigestStep,
  WorkspaceFileExportRequest,
  WorkspaceFileExportStep,
  WorkspaceFileImportOptions,
  WorkspaceFileImportRequest,
  WorkspaceTransferRunning,
} from "./types";

const FINGERPRINT_PREFIX = "direct:";
/** New signed addresses for one transfer after storage refused the last ones. */
const RENEWALS = 3;
const POLL_FIRST_MS = 50;
const POLL_MAX_MS = 1_000;

type Machine = DirectFileTransfers & Pick<Required<ChannelASession>, "statFile">;

/** One try at moving a file. The machine remembers how each operation ended for
 * a day and never runs an ended one again, so what follows a finished or failed
 * try gets the next generation, with operation IDs of its own. */
type Generation = { base: string; number: number };

const operationId = ({ base, number }: Generation, kind: string) =>
  `${DIRECT_TRANSFER_PREFIX}${base}-${number}${kind}`;

function transferBase(...parts: string[]): string {
  return createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 32);
}

const importBase = (id: string) => transferBase("import", id.toLowerCase());

const renewalKind = (kind: string, renewal: number) => (renewal === 0 ? kind : `${kind}${renewal}`);

export function isDirectFingerprint(fingerprint: string): boolean {
  return fingerprint.startsWith(FINGERPRINT_PREFIX);
}

/** Files a Connected Machine moves itself, straight between it and storage
 * (agent/FILE-TRANSFERS.md). The machine keeps all state: every request that
 * derives the same operation IDs joins the same transfer. @internal */
export class ChannelADirectTransfers extends ChannelAFiles {
  /** Whether a file can go from the workspace to storage without passing
   * through here. */
  async uploadsFilesDirectly(): Promise<boolean> {
    return (await this.directMachine("send")) !== null;
  }

  /** The machine, when its live agent moves files this way itself. */
  protected async directMachine(direction: "fetch" | "send"): Promise<Machine | null> {
    const session = this.session;
    if (!this.workspaceRoot || !session.directFileTransfers || !session.statFile) return null;
    return (await session.directFileTransfers())[direction] ? (session as Machine) : null;
  }

  private machinePath(path: string): string {
    return resolveConnectedMachinePath(this.workspaceRoot, path);
  }

  /** The first generation that has not been closed. */
  private async openGeneration(machine: Machine, base: string): Promise<Generation> {
    const closed = async (number: number) =>
      (await machine.queryDirectFileTransfer(operationId({ base, number }, "x"))).kind ===
      "cancelled";
    if (!(await closed(0))) return { base, number: 0 };
    let last = 0;
    let open = 1;
    while (await closed(open)) {
      last = open;
      open *= 2;
    }
    while (open - last > 1) {
      const middle = Math.floor((last + open) / 2);
      if (await closed(middle)) last = middle;
      else open = middle;
    }
    return { base, number: open };
  }

  /** Close a generation: the machine remembers an ID that was cancelled before
   * it was ever started. */
  private async closeGeneration(machine: Machine, generation: Generation): Promise<void> {
    await machine.cancelDirectFileTransfer(operationId(generation, "x"));
  }

  /** Start or join a transfer and follow it to its end or `deadline`. Aborting
   * `stopSignal` stops it on the machine; when only the request itself is gone,
   * it goes on and the next one joins it. */
  private async runDirect(
    machine: Machine,
    generation: Generation,
    kind: string,
    deadline: number,
    request: (renewal: number) => Promise<DirectTransferRequest>,
    renews: (state: DirectTransferState & { kind: "failed" }, renewal: number) => boolean = () =>
      false,
    stopSignal?: AbortSignal,
  ): Promise<DirectTransferState> {
    const signal = this.stoppedBy(stopSignal);
    let opId = "";
    try {
      for (let renewal = 0; ; renewal += 1) {
        opId = operationId(generation, renewalKind(kind, renewal));
        let state = await answerUnlessAborted(machine.queryDirectFileTransfer(opId), signal);
        for (let pause = POLL_FIRST_MS; ; pause = Math.min(pause * 2, POLL_MAX_MS)) {
          if (state.kind === "running" || state.kind === "unknown") signal.throwIfAborted();
          this.extendDeadline?.(60_000 + WORKSPACE_TRANSFER_DEADLINE_MARGIN_MS);
          // Never started, or forgotten by a restarted agent.
          if (state.kind === "unknown") {
            if (await machine.claimDirectFileTransfer(opId)) {
              const asked = await request(renewal);
              signal.throwIfAborted();
              state = await answerUnlessAborted(
                machine.startDirectFileTransfer(opId, asked),
                signal,
              );
            } else state = { kind: "running", transferredBytes: 0 };
          }
          if (state.kind !== "running" && state.kind !== "unknown") break;
          const left = deadline - Date.now();
          if (left <= 0) return { ...state, kind: "running", transferredBytes: transferred(state) };
          await waitUnlessAborted(Math.min(pause, left), signal);
          state = await answerUnlessAborted(machine.queryDirectFileTransfer(opId), signal);
        }
        if (state.kind === "failed" && renews(state, renewal)) continue;
        return state;
      }
    } catch (error) {
      if (!signal.aborted) throw error;
      if (stopSignal?.aborted)
        // Closed first: a repeat then starts anew instead of joining this one.
        await confirmStop(
          this.closeGeneration(machine, generation).then(() => stopDirectTransfer(machine, opId)),
        );
      throw new TurnSandboxCommandCancelledError(signal.reason);
    }
  }

  private stoppedBy(stopSignal: AbortSignal | undefined): AbortSignal {
    return AbortSignal.any([this.signal, stopSignal].filter((signal) => signal !== undefined));
  }

  /** What tells one content of the file from the next: the machine keeps the
   * reading of a publication nobody followed to its end. A link's own size and
   * time stay the same when its file changes, so that file is asked about. */
  private async fileVersion(
    machine: Machine,
    path: string,
    target: string,
    linkedFile: () => Promise<string | null>,
  ): Promise<{ version: string[]; sizeBytes: number | null }> {
    const { entry } = await machine.statFile({
      path: target,
      ...(this.runAs ? { runAs: this.runAs } : {}),
    });
    if (!entry) throw new ChannelANotFoundError(`file not found: ${path}`);
    // An unknown file behind a link is read anew each time.
    if (entry.isLink)
      return { version: ["link", (await linkedFile()) ?? crypto.randomUUID()], sizeBytes: null };
    return {
      version: [String(entry.size), String(entry.modifiedMs)],
      sizeBytes: entry.size,
    };
  }

  protected async directDigest(
    machine: Machine,
    transferKey: string,
    path: string,
    shell: boolean,
    linkedFile: () => Promise<string | null>,
    waitMs?: number,
    stopSignal?: AbortSignal,
  ): Promise<WorkspaceFileDigestStep> {
    const target = this.machinePath(path);
    const signal = this.stoppedBy(stopSignal);
    const locate = async () => {
      const found = await this.fileVersion(machine, path, target, linkedFile);
      const base = transferBase("export", transferKey, target, ...found.version);
      return { file: found, generation: await this.openGeneration(machine, base) };
    };
    const { file, generation } = await answerUnlessAborted(locate(), signal).catch(
      (error: unknown) => {
        throw signal.aborted ? new TurnSandboxCommandCancelledError(signal.reason) : error;
      },
    );
    const state = await this.runDirect(
      machine,
      generation,
      "d",
      deadlineOf(waitMs),
      async () => this.sendRequest(target, shell),
      undefined,
      stopSignal,
    );
    if (state.kind === "completed") {
      const { sizeBytes, sha256 } = state;
      return {
        state: "completed",
        digest: {
          path,
          sizeBytes,
          sha256,
          fingerprint: `${FINGERPRINT_PREFIX}${generation.base}:${generation.number}`,
        },
      };
    }
    if (state.kind === "running") {
      const { transferredBytes } = state;
      return { state: "running", transferredBytes, sizeBytes: file.sizeBytes };
    }
    await this.closeGeneration(machine, generation);
    throw exportError(state, path, "read");
  }

  protected async directExport(
    machine: Machine,
    req: {
      transferKey: string;
      path: string;
      sizeBytes: number;
      sha256: string;
      fingerprint: string;
      upload: () => Promise<WorkspaceFileExportRequest["upload"]>;
    },
    shell: boolean,
    waitMs?: number,
    stopSignal?: AbortSignal,
  ): Promise<WorkspaceFileExportStep> {
    const generation = this.fingerprintGeneration(req.fingerprint);
    const target = this.machinePath(req.path);
    const state = await this.runDirect(
      machine,
      generation,
      // Another object for the same file is another upload.
      `s${transferBase(req.transferKey, req.sha256).slice(0, 16)}-`,
      deadlineOf(waitMs),
      async () => this.sendRequest(target, shell, req),
      needsRenewal,
      stopSignal,
    );
    if (state.kind === "completed") {
      if (state.sizeBytes !== req.sizeBytes || state.sha256 !== req.sha256)
        throw new ChannelAUnavailableError("Workspace file upload returned an invalid receipt.");
      const { sizeBytes, sha256 } = req;
      return { state: "completed", digest: { path: req.path, sizeBytes, sha256 } };
    }
    if (state.kind === "running") return running(state, req.sizeBytes);
    // The next publication reads the file again.
    await this.closeGeneration(machine, generation);
    throw exportError(state, req.path, "upload");
  }

  /** The file has been published: the next publication reads it again. */
  protected async finishDirectExport(machine: Machine, fingerprint: string): Promise<void> {
    await this.closeGeneration(machine, this.fingerprintGeneration(fingerprint));
  }

  private fingerprintGeneration(fingerprint: string): Generation {
    const match = /^direct:([0-9a-f]{32}):(\d{1,9})$/u.exec(fingerprint);
    if (!match) throw new ChannelAValidationError("workspace export fingerprint is invalid");
    return { base: match[1]!, number: Number(match[2]) };
  }

  private sendRequest(
    path: string,
    shell: boolean,
    upload?: { sizeBytes: number; sha256: string; upload: () => Promise<SignedUpload> },
  ): Promise<DirectTransferRequest> {
    return (async () => ({
      $case: "fileSend" as const,
      fileSend: {
        path,
        within: shell ? "" : this.workspaceRoot,
        runAs: this.runAs ?? "",
        upload: upload
          ? {
              size: String(upload.sizeBytes),
              sha256: upload.sha256,
              parts: uploadParts(await upload.upload(), upload.sizeBytes),
            }
          : undefined,
      },
    }))();
  }

  /** The import's outcome, or its progress. The caller has validated `req`. */
  protected async directImport(
    machine: Machine,
    req: WorkspaceFileImportRequest,
    options: WorkspaceFileImportOptions,
  ): Promise<"created" | "replaced" | "replayed" | WorkspaceTransferRunning> {
    const generation = await this.openGeneration(machine, importBase(req.operationId));
    const state = await this.runDirect(
      machine,
      generation,
      "f",
      deadlineOf(options.waitMs),
      async (renewal) => ({
        $case: "fileFetch",
        fileFetch: {
          url: (renewal > 0 && req.source.renew ? await req.source.renew() : req.source).url,
          path: this.machinePath(req.destinationPath),
          size: String(req.sizeBytes),
          sha256: req.sha256,
          replace: req.overwrite && req.mayReplaceExisting,
          createParents: req.createParents === true,
          within: this.workspaceRoot,
          runAs: this.runAs ?? "",
        },
      }),
      // An earlier request may have started it with an address that has
      // expired since; this one can sign a new one, or brought its own.
      (failed, renewal) =>
        (req.source.renew !== undefined ||
          (renewal < 1 && Date.now() < Date.parse(req.source.expiresAt))) &&
        needsRenewal(failed, renewal),
    );
    if (state.kind === "running") return running(state, req.sizeBytes);
    if (state.kind === "completed") {
      const outcome = FETCH_OUTCOMES[state.outcome];
      if (!outcome)
        throw new ChannelAUnavailableError("Workspace file import returned an invalid receipt.");
      // A repeat looks at the file that is there then, and downloads nothing
      // while it is still this one.
      if (!options.keepResult) await this.closeGeneration(machine, generation);
      return outcome;
    }
    await this.closeGeneration(machine, generation);
    throw importError(state, req.destinationPath);
  }

  /** Forget the kept result of an import, and stop one still running. */
  protected async finishDirectImport(machine: Machine, id: string): Promise<void> {
    const generation = await this.openGeneration(machine, importBase(id));
    for (let renewal = 0; renewal <= RENEWALS; renewal += 1) {
      const opId = operationId(generation, renewalKind("f", renewal));
      const state = await machine.queryDirectFileTransfer(opId);
      if (state.kind === "unknown") {
        if (renewal === 0) return;
        break;
      }
      if (state.kind === "running") await machine.cancelDirectFileTransfer(opId);
    }
    await this.closeGeneration(machine, generation);
  }
}

/** Whether new signed addresses may help. Storage may also answer an expired
 * address by resetting the connection, and a joined transfer's addresses are
 * not known here, so unreachable storage gets new ones once. */
function needsRenewal(failed: DirectTransferState & { kind: "failed" }, renewal: number): boolean {
  if (failed.code === "TRANSFER_ADDRESS_REFUSED") return renewal < RENEWALS;
  return failed.code === "TRANSFER_STORAGE_UNREACHABLE" && renewal < 1;
}

type SignedUpload = WorkspaceFileExportRequest["upload"];

// FileFetchOutcome: created, replaced, already present.
const FETCH_OUTCOMES: Readonly<Record<number, "created" | "replaced" | "replayed">> = {
  1: "created",
  2: "replaced",
  3: "replayed",
};

function uploadParts(upload: SignedUpload, sizeBytes: number) {
  const parts = "parts" in upload ? upload.parts : [{ ...upload, sizeBytes }];
  return parts.map((part) => ({
    url: part.url,
    headers: { ...part.requiredHeaders },
    size: String(part.sizeBytes),
  }));
}

function deadlineOf(waitMs: number | undefined): number {
  return waitMs === undefined ? Infinity : Date.now() + waitMs;
}

function transferred(state: DirectTransferState): number {
  return state.kind === "running" ? state.transferredBytes : 0;
}

function running(state: DirectTransferState, sizeBytes: number): WorkspaceTransferRunning {
  return {
    state: "running",
    transferredBytes: Math.min(transferred(state), sizeBytes),
    sizeBytes,
  };
}

function exportError(state: DirectTransferState, path: string, action: "read" | "upload"): Error {
  if (state.kind !== "failed") return new WorkspaceTransferGoneError("lost");
  switch (state.code) {
    case "TRANSFER_NOT_FOUND":
    case "TRANSFER_NO_FOLDER":
      return new ChannelANotFoundError(`file not found: ${path}`);
    case "TRANSFER_OUTSIDE":
      return new ChannelAValidationError(`path resolves outside workspace: ${path}`);
    case "TRANSFER_NOT_A_FILE":
      return new ChannelAValidationError(`path is not a regular file: ${path}`);
    case "TRANSFER_CHANGED":
      return new ChannelAConflictError(
        workspaceFileChangedMessage(path, action === "read" ? "reading" : "after_read"),
      );
    default:
      return new ChannelAUnavailableError(
        `The file could not be ${action === "read" ? "read" : "uploaded"}: ${directTransferFailureReason(state)}`,
      );
  }
}

function importError(state: DirectTransferState, path: string): Error {
  if (state.kind !== "failed") return new WorkspaceTransferGoneError("lost");
  switch (state.code) {
    case "TRANSFER_EXISTS":
      return new ChannelAConflictError(`destination differs from this download: ${path}`);
    case "TRANSFER_NO_FOLDER":
      return new ChannelANotFoundError(`destination parent not found: ${path}`);
    case "TRANSFER_OUTSIDE":
    case "TRANSFER_NOT_A_FILE":
      return new ChannelAValidationError(`destination resolves outside workspace: ${path}`);
    case "TRANSFER_CONTENT":
      return new ChannelAUnavailableError("Workspace file source failed integrity verification.");
    default:
      return new ChannelAUnavailableError(
        `The file could not be saved: ${directTransferFailureReason(state)}`,
      );
  }
}
