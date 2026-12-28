import {
  ErrorCode,
  type OpExit,
  OpLostReason,
  OpState,
  type OpStatus,
} from "@opengeni/agent-proto";
import {
  NEVER_SENT_DETAIL_KEY,
  SelfhostedControlError,
  agentErrorToControlError,
  commandOutcomeUnknownAfterReplacementAgentError,
} from "../control-rpc";
import type { OpStreamExecOutcome } from "./types";

export function protocolError(message: string): SelfhostedControlError {
  return new SelfhostedControlError({
    message,
    code: ErrorCode.ERROR_CODE_PROTOCOL,
    reason: null,
    retryable: false,
  });
}

/** A definitive `lost` status → a typed op-level failure. The result was
 *  bounded-retention collateral (LRU eviction / a runner restart predating the
 *  persistence milestone) — honest, never silent. */
export function lostToControlError(status: Pick<OpStatus, "lostReason">): SelfhostedControlError {
  const reason =
    status.lostReason === OpLostReason.OP_LOST_REASON_EVICTED
      ? "its retained result was evicted before collection"
      : status.lostReason === OpLostReason.OP_LOST_REASON_AGENT_RESTARTED
        ? "the machine agent restarted and the op did not survive"
        : status.lostReason === OpLostReason.OP_LOST_REASON_MACHINE_RESTARTED
          ? "the machine or sandbox restarted, and the op's process ended with it"
          : "the runner reported it lost";
  return new SelfhostedControlError({
    message:
      `The command's result is no longer available on the machine (${reason}). ` +
      "Check whether its effects already took place before re-running it.",
    code: ErrorCode.ERROR_CODE_STREAM,
    reason: null,
    retryable: false,
    detail: { lost_reason: String(status.lostReason) },
  });
}

/** Whether a read failed only because Opengeni already released the op's
 *  output. A runner releases output only after Opengeni durably stored all of
 *  it, so the stored command record holds the result, not the runner. */
export function isReleasedOpError(error: unknown): boolean {
  return (
    error instanceof SelfhostedControlError &&
    error.detail.lost_reason === String(OpLostReason.OP_LOST_REASON_RELEASED)
  );
}

/** The runner's answer for op `opId` cancelled before it ever began (its
 *  tombstone): complete and cancelled, with no frame ever sent and no output
 *  record. A real exit always declares its output totals and digests and
 *  follows at least one frame, so nothing else matches. It proves the op never
 *  ran on that connection and never can, so a status for any other op (or
 *  with no identity) is never taken as this proof. */
export function isOpTombstone(status: OpStatus, opId: string): boolean {
  const exit = status.exit;
  return (
    opId !== "" &&
    status.opId === opId &&
    status.state === OpState.OP_STATE_COMPLETE &&
    status.lostReason === OpLostReason.OP_LOST_REASON_UNSPECIFIED &&
    exit?.cancelled === true &&
    !exit.failureCode &&
    !exit.timedOut &&
    BigInt(status.nextSeq || "0") === 0n &&
    Object.keys(exit.totals ?? {}).length === 0 &&
    Object.keys(exit.digests ?? {}).length === 0
  );
}

/** A start, attach or read met the op's tombstone (see isOpTombstone). For a
 *  caller that ran the command it reads as the start refusal it is. */
export class OpTombstonedError extends SelfhostedControlError {
  constructor(readonly exit: OpExit) {
    super({
      message: "The command was cancelled before the machine admitted it.",
      code: ErrorCode.ERROR_CODE_TIMEOUT,
      reason: null,
      retryable: false,
      detail: { cancelled: "true" },
    });
  }
}

/** The outcome a read reports for a tombstoned op: the runner's own record,
 *  with no output. */
export function tombstonedOutcome(exit: OpExit): OpStreamExecOutcome {
  return {
    terminalExit: exit,
    response: {
      exitCode: exit.exitCode,
      stdout: new Uint8Array(0),
      stderr: new Uint8Array(0),
      timedOut: exit.timedOut,
      durationMs: exit.durationMs,
      backgroundChildrenStopped: exit.backgroundChildrenStopped,
    },
    heals: 0,
    startRetries: 0,
    replyBytes: 0,
  };
}

/** The op's agent connection was replaced by a new one while the op existed
 *  or may have. That does not prove the old process is gone (an expired claim
 *  can be taken over while it still runs), so the outcome is unknown.
 *  `startConfirmed`: the agent had accepted the start. Marked
 *  connection-replaced so the session hands the op to its command ledger with
 *  a stop request bound to the old connection; the session adds that a stop
 *  was requested only once one is recorded. */
export function agentReplacedOutcomeUnknownError(startConfirmed: boolean): SelfhostedControlError {
  return agentErrorToControlError(
    commandOutcomeUnknownAfterReplacementAgentError({ startConfirmed, stopRequested: false }),
  );
}

/** A failure once the op exists (its start was accepted, may have been, or it
 *  was already known) never says it did not run: after a replaced connection
 *  its outcome is unknown, and any other never-sent failure proves only that this one request was
 *  not delivered. */
export function startedOpError(error: unknown, startConfirmed: boolean): unknown {
  if (!(error instanceof SelfhostedControlError)) return error;
  if (error.connectionReplaced) return agentReplacedOutcomeUnknownError(startConfirmed);
  return withoutNeverSent(error);
}

/** The same error without its never-sent mark. */
export function withoutNeverSent(error: SelfhostedControlError): SelfhostedControlError {
  if (!error.neverSent) return error;
  return new SelfhostedControlError({
    message: error.message,
    code: error.code,
    reason: error.reason,
    retryable: error.retryable,
    fenced: error.fenced,
    draining: error.draining,
    agentOffline: error.agentOffline,
    osNotFound: error.osNotFound,
    payloadTooLarge: error.payloadTooLarge,
    controlRequestId: error.controlRequestId,
    detail: Object.fromEntries(
      Object.entries(error.detail).filter(([key]) => key !== NEVER_SENT_DETAIL_KEY),
    ),
  });
}

/**
 * A runner-typed terminal failure (OpExit.failure_code — OP_OVERFLOW /
 * OP_SPOOL_IO / OP_PIPE_IO; never an exit-code sentinel). OP_OVERFLOW maps to
 * the PAYLOAD_TOO_LARGE taxonomy: the semantics differ (retention quota vs
 * reply size) but the model's correct next action is identical — bound the
 * output, redirect to a file, read it back in ranges — so it gets the same
 * actionable rendering, with the runner's exact counters in the detail.
 */
export function runnerFailureToControlError(
  exit: Pick<OpExit, "failureCode" | "failureDetail">,
): SelfhostedControlError {
  if (exit.failureCode === "OP_OVERFLOW") {
    return new SelfhostedControlError({
      message:
        "The command produced more output than the machine link can retain for delivery. " +
        "Redirect the command's output to a file (for example `<command> > /tmp/out.log 2>&1`) " +
        "and then read that file back in ranges or chunks instead of returning it all at once.",
      code: ErrorCode.ERROR_CODE_PAYLOAD_TOO_LARGE,
      reason: null,
      retryable: false,
      payloadTooLarge: true,
      // failure_code lets the fault renderer distinguish the retention-ceiling
      // overflow (command TERMINATED at the ceiling) from the legacy reply-size
      // wall (command ran to completion) — the four fields must tell the truth.
      detail: { ...exit.failureDetail, failure_code: exit.failureCode },
    });
  }
  return new SelfhostedControlError({
    message:
      `The command failed on the machine's streaming transport (${exit.failureCode}). ` +
      "The machine kept running it, but its output could not be captured intact.",
    code: ErrorCode.ERROR_CODE_STREAM,
    reason: null,
    retryable: false,
    detail: { ...exit.failureDetail, failure_code: exit.failureCode },
  });
}
