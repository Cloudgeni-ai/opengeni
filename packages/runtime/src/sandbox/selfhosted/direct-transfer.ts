// File transfers that run on the machine itself, straight between it and
// storage (agent/FILE-TRANSFERS.md). The control connection only starts, asks
// about and stops them, so they go on while it is away.

import {
  type ControlRequest,
  type ControlResponse,
  type FileFetch,
  FileFetchOutcome,
  type FileSend,
  type OpExit,
  OpState,
  type OpStatus,
} from "@opengeni/agent-proto";
import { agentErrorToControlError, SelfhostedControlError, timeoutAgentError } from "./control-rpc";
import { SELFHOSTED_DELIVERY_EXPIRED_FAILURE_CODE } from "./retry-policy";

export const DIRECT_TRANSFER_PREFIX = "xfer-";

/** `op` as the machine is asked for it. */
export type DirectTransferRequest =
  | { $case: "fileFetch"; fileFetch: FileFetch }
  | { $case: "fileSend"; fileSend: FileSend };

export type DirectTransferState =
  | { kind: "running"; transferredBytes: number }
  | { kind: "completed"; sizeBytes: number; sha256: string; outcome: FileFetchOutcome }
  | { kind: "failed"; code: string; message: string; httpStatus: number | null }
  | { kind: "cancelled" }
  /** The agent does not know the operation: never started, or it restarted. */
  | { kind: "unknown" };

/** Sends one request to the machine's live agent, under current authority. */
export type DirectTransferCall = (
  requestId: string,
  op: NonNullable<ControlRequest["op"]>,
) => Promise<ControlResponse>;

/** Why a transfer failed, for a person or a model. The machine's own words are
 * about a single attempt, so they mislead once new addresses failed too. */
export function directTransferFailureReason(
  failed: Extract<DirectTransferState, { kind: "failed" }>,
): string {
  if (failed.code === "TRANSFER_STORAGE_UNREACHABLE")
    return "the machine could not reach storage. Try again.";
  if (failed.code === "TRANSFER_ADDRESS_REFUSED")
    return `storage refused it${failed.httpStatus ? ` (status ${failed.httpStatus})` : ""}`;
  return failed.message;
}

/** How often one request is sent before its missing answer is reported. Every
 * request here may be repeated: a start joins the job that has its ID. */
const ATTEMPTS = 3;

function stateOf(status: OpStatus | undefined, opId: string): DirectTransferState {
  if (!status || status.opId !== opId)
    throw new Error("The machine answered for another file transfer.");
  if (status.state === OpState.OP_STATE_RUNNING)
    return { kind: "running", transferredBytes: Number(status.transferredBytes) };
  if (status.state === OpState.OP_STATE_LOST) return { kind: "unknown" };
  if (status.state !== OpState.OP_STATE_COMPLETE || !status.exit)
    throw new Error("The machine returned an invalid file-transfer status.");
  return ended(status.exit);
}

function ended(exit: OpExit): DirectTransferState {
  if (exit.cancelled) return { kind: "cancelled" };
  if (exit.failureCode) {
    const status = Number(exit.failureDetail.http_status);
    return {
      kind: "failed",
      code: exit.failureCode,
      message: exit.failureDetail.message ?? "",
      httpStatus: Number.isInteger(status) && status > 0 ? status : null,
    };
  }
  const sizeBytes = Number(exit.totals.content);
  const sha256 = exit.digests.sha256 ?? "";
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || !/^[0-9a-f]{64}$/u.test(sha256))
    throw new Error("The machine returned an invalid file-transfer result.");
  return { kind: "completed", sizeBytes, sha256, outcome: exit.fileFetchOutcome };
}

async function ask(
  call: DirectTransferCall,
  requestId: () => string,
  op: NonNullable<ControlRequest["op"]>,
): Promise<NonNullable<ControlResponse["result"]>> {
  for (let attempt = 1; ; attempt += 1) {
    const id = requestId();
    try {
      const reply = await call(id, op);
      if (reply.error) throw agentErrorToControlError(reply.error, id);
      if (!reply.result) throw new Error("The machine omitted the file-transfer result.");
      return reply.result;
    } catch (error) {
      const repeatable =
        error instanceof SelfhostedControlError &&
        (error.retryable || error.detail.failure_code === SELFHOSTED_DELIVERY_EXPIRED_FAILURE_CODE);
      if (attempt >= ATTEMPTS || !repeatable) throw error;
    }
  }
}

/** Start `opId`, or join it if the machine already runs or has ended it. */
export async function startDirectTransfer(
  call: DirectTransferCall,
  opId: string,
  op: DirectTransferRequest,
): Promise<DirectTransferState> {
  const result = await ask(call, () => opId, {
    $case: "opStart",
    opStart: { op, windowBytes: "0", deadlineMs: "0", originId: "", connectionGeneration: "0" },
  });
  if (result.$case !== "opStart") throw new Error("The machine did not start the file transfer.");
  return stateOf(result.opStart.status, opId);
}

export async function queryDirectTransfer(
  call: DirectTransferCall,
  opId: string,
): Promise<DirectTransferState> {
  const result = await ask(call, () => crypto.randomUUID(), {
    $case: "opQuery",
    opQuery: { opId },
  });
  if (result.$case !== "opStatus") throw new Error("The machine did not report the file transfer.");
  return stateOf(result.opStatus, opId);
}

/** Stop `opId`. The answer is still `running` when it was just finishing. */
export async function cancelDirectTransfer(
  call: DirectTransferCall,
  opId: string,
): Promise<DirectTransferState> {
  const result = await ask(call, () => crypto.randomUUID(), {
    $case: "opCancel",
    opCancel: { opId },
  });
  if (result.$case !== "opStatus") throw new Error("The machine did not stop the file transfer.");
  return stateOf(result.opStatus, opId);
}

/** Whether new signed addresses may help: storage refused these, or it was
 * never reached and they have expired meanwhile. Some storage answers an
 * expired address by resetting the connection. */
export function needsNewAddresses(
  state: DirectTransferState,
  expiresAt: number,
  now = Date.now(),
): boolean {
  if (state.kind !== "failed") return false;
  if (state.code === "TRANSFER_ADDRESS_REFUSED") return true;
  return state.code === "TRANSFER_STORAGE_UNREACHABLE" && now >= expiresAt;
}

/** The file transfers of one machine session. */
export type DirectFileTransfers = {
  directFileTransfers(): Promise<{ fetch: boolean; send: boolean }>;
  /** Whether `opId` may start now, or must wait its turn on this machine. */
  claimDirectFileTransfer(opId: string): Promise<boolean>;
  startDirectFileTransfer(opId: string, op: DirectTransferRequest): Promise<DirectTransferState>;
  queryDirectFileTransfer(opId: string): Promise<DirectTransferState>;
  cancelDirectFileTransfer(opId: string): Promise<DirectTransferState>;
};

/** Files moved at a time on one machine: its line is shared by everything the
 * person does on it. Counted by each server process for itself. */
const TRANSFERS_PER_MACHINE = 2;
/** A transfer nobody has asked about for this long no longer holds a place. */
const PLACE_KEPT_MS = 60_000;

/** The transfers under way on each machine, by operation ID. @internal */
export class MachineTransferPlaces {
  private readonly machines = new Map<string, Map<string, number>>();

  claim(machineId: string, opId: string, now = Date.now()): boolean {
    const held = this.machines.get(machineId) ?? new Map<string, number>();
    for (const [id, askedAt] of held) if (now - askedAt > PLACE_KEPT_MS) held.delete(id);
    if (!held.has(opId) && held.size >= TRANSFERS_PER_MACHINE) return false;
    held.set(opId, now);
    this.machines.set(machineId, held);
    return true;
  }

  observe(machineId: string, opId: string, state: DirectTransferState, now = Date.now()): void {
    const held = this.machines.get(machineId);
    if (!held?.has(opId)) return;
    if (state.kind === "running") held.set(opId, now);
    else held.delete(opId);
    if (held.size === 0) this.machines.delete(machineId);
  }

  /** Nobody waits for `opId` any more, so it holds no place, also when the
   * machine never confirms that it stopped. */
  release(machineId: string, opId: string): void {
    this.observe(machineId, opId, { kind: "cancelled" });
  }
}

export const machineTransferPlaces = new MachineTransferPlaces();

/** Since when the machine has left a batch of files unanswered, and the error it
 * was given up with. The batch's other files then end too, unless it answers. */
export type MachineContact = { silentSince?: number; lost?: unknown };

/** A signed address and when it stops working. */
export type DirectFetchSource = { url: string; expiresAt: number };

export class DirectTransferFailedError extends Error {
  readonly name = "DirectTransferFailedError";
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Signed addresses are renewed at most this often for one file. */
const ADDRESS_RENEWALS = 3;
/** How long the machine may be away before a transfer it runs is given up. */
const UNANSWERED_MS = 120_000;
/** How long someone who stops a transfer waits for the machine to confirm it. */
const STOP_ANSWER_MS = 3_000;
/** How long one question about a download is waited for before it is repeated.
 * A frozen connection answers nothing and reports no error either. */
const ANSWER_MS = 30_000;
const POLL_FIRST_MS = 100;
const POLL_MAX_MS = 1_000;

/** The machine did not answer: silent, offline, or its agent was replaced. A
 * transfer's requests may all be repeated, also when one did arrive. */
function unanswered(error: unknown): boolean {
  return error instanceof SelfhostedControlError && (error.retryable || error.agentOffline);
}

/** Wait, but no longer once `signal` aborts. */
export async function waitUnlessAborted(
  milliseconds: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (signal?.aborted) return;
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, milliseconds);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** The answer to one question, or `signal`'s reason as soon as it aborts. The
 * question itself cannot be taken back; its late answer is ignored. */
export async function answerUnlessAborted<T>(
  question: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return await question;
  void question.catch(() => undefined);
  signal.throwIfAborted();
  let onAbort = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([question, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** The answer, or the ordinary timeout once `milliseconds` have passed. */
async function answerWithin<T>(
  milliseconds: number,
  question: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(agentErrorToControlError(timeoutAgentError())), milliseconds);
  });
  try {
    return await answerUnlessAborted(Promise.race([question, late]), signal);
  } finally {
    clearTimeout(timer);
  }
}

/** Give the machine a few seconds to confirm a stop. One that is silent gets
 * the request when it answers again, and never holds up whoever stopped. */
export async function confirmStop(stopping: Promise<unknown>): Promise<void> {
  const patience = new AbortController();
  const confirmed = stopping.catch(() => undefined).then(() => patience.abort());
  await Promise.race([confirmed, waitUnlessAborted(STOP_ANSWER_MS, patience.signal)]);
}

/** Stop a transfer and wait until the machine says it has ended. */
export async function stopDirectTransfer(
  transfers: DirectFileTransfers,
  opId: string,
): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const state = await transfers.cancelDirectFileTransfer(opId);
    if (state.kind !== "running") return;
    await waitUnlessAborted(POLL_FIRST_MS, undefined);
  }
}

/**
 * Download one file to the machine and wait for its end. The machine works on
 * its own: a lost answer, a new connection or a restarted agent never loads the
 * file twice, and one that is already there is left alone. Aborting `signal`
 * stops the transfer on the machine and rejects with the signal's reason within
 * seconds, also when the machine is silent. Files of one batch share `contact`,
 * so a machine that stays away is waited for once.
 */
export async function fetchDirectly(
  transfers: DirectFileTransfers,
  file: Omit<FileFetch, "url">,
  source: DirectFetchSource,
  options: {
    renew?: () => Promise<DirectFetchSource>;
    signal?: AbortSignal;
    contact?: MachineContact;
  } = {},
): Promise<Extract<DirectTransferState, { kind: "completed" }>> {
  const { renew, signal, contact = {} } = options;
  /** Ask the machine, but not beyond the time a silent one is given. */
  const askMachine = async (question: () => Promise<DirectTransferState>) => {
    contact.silentSince ??= Date.now();
    const left = Math.max(0, contact.silentSince + UNANSWERED_MS - Date.now());
    const state = await answerWithin(Math.min(ANSWER_MS, left), question(), signal);
    delete contact.silentSince;
    delete contact.lost;
    return state;
  };
  let current = source;
  for (let renewals = 0; ; renewals += 1) {
    signal?.throwIfAborted();
    const opId = `${DIRECT_TRANSFER_PREFIX}${crypto.randomUUID()}`;
    const op: DirectTransferRequest = {
      $case: "fileFetch",
      fileFetch: { ...file, url: current.url },
    };
    let state: DirectTransferState = { kind: "unknown" };
    let asked = false;
    for (let pause = POLL_FIRST_MS; ; pause = Math.min(pause * 2, POLL_MAX_MS)) {
      try {
        signal?.throwIfAborted();
        if (contact.lost) throw contact.lost;
        // A machine that no longer knows the transfer has restarted.
        if (state.kind !== "unknown") {
          state = await askMachine(() => transfers.queryDirectFileTransfer(opId));
        } else if (await transfers.claimDirectFileTransfer(opId)) {
          asked = true;
          state = await askMachine(() => transfers.startDirectFileTransfer(opId, op));
        }
      } catch (error) {
        const away = !signal?.aborted && unanswered(error);
        if (!away) delete contact.silentSince;
        else if (contact.silentSince && Date.now() - contact.silentSince >= UNANSWERED_MS)
          contact.lost = error;
        if (!away || contact.lost) {
          // The start may have arrived although its answer did not.
          if (asked) await confirmStop(stopDirectTransfer(transfers, opId));
          signal?.throwIfAborted();
          throw error;
        }
      }
      if (state.kind !== "running" && state.kind !== "unknown") break;
      await waitUnlessAborted(pause, signal);
    }
    if (state.kind === "completed") return state;
    signal?.throwIfAborted();
    if (state.kind === "cancelled")
      throw new DirectTransferFailedError("CANCELLED", "The machine stopped the download.");
    if (!renew || renewals >= ADDRESS_RENEWALS || !needsNewAddresses(state, current.expiresAt))
      throw new DirectTransferFailedError(state.code, directTransferFailureReason(state));
    current = await renew();
  }
}
