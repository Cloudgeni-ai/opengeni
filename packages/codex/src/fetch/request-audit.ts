import {
  type ModelRequestTransport,
  snapshotModelRequestTransport,
} from "@opengeni/network/responses-websocket";
import type {
  CodexModelRequestEvent,
  CodexProviderRequestSettlement,
  CodexRequestContext,
  CodexResponseTimeoutPolicy,
} from "../request-context";
import type { CodexResponseTimeoutError } from "../response-timeout";
import { CodexStreamingTerminalError } from "./sse-failure";

export type RequestAudit = {
  transport?: ModelRequestTransport;
  dispatchDelayMs?: number;
  nextTransportAttempt: () => number;
  ctx: CodexRequestContext;
  requestId: string;
  transportAttempt: number;
  model?: string;
  logicalStartedAt: number;
  attemptStartedAtMonotonic: number;
  policy: CodexResponseTimeoutPolicy;
  terminalOutcome: RequestTerminalOutcome | null;
  admitted: boolean;
  settlement: Promise<void> | null;
};

type RequestTerminalOutcome = "completed" | "failed" | "timed_out";

export function settleProviderRequest(
  audit: RequestAudit,
  outcome: CodexProviderRequestSettlement["outcome"],
): Promise<void> {
  if (!audit.admitted) return Promise.resolve();
  if (!audit.settlement) {
    audit.settlement = (async () => {
      await audit.ctx.onProviderRequestSettled?.({
        requestId: audit.requestId,
        transportAttempt: audit.transportAttempt,
        outcome,
      });
    })();
    // Semantic response observation is synchronous, before bytes reach the
    // SDK. Its observer is joined by the terminal path, independently of audit.
    void audit.settlement.catch(() => undefined);
  }
  return audit.settlement;
}

export type SemanticTerminalState = {
  phase: "completed" | "failed" | null;
  meaningfulOutput?: boolean;
};

export function markSemanticTerminal(
  state: SemanticTerminalState,
  phase: "completed" | "failed",
): void {
  if (state.phase === null) {
    state.phase = phase;
  }
}

/** EOF and post-terminal cleanup must preserve the same recovery evidence. */
export function semanticCompletionEvidence(state: SemanticTerminalState | undefined): {
  meaningfulOutput?: boolean;
} {
  return state?.phase === "completed" ? { meaningfulOutput: state.meaningfulOutput === true } : {};
}

function terminalOutcomeForPhase(
  phase: CodexModelRequestEvent["phase"],
): RequestTerminalOutcome | null {
  if (phase === "completed" || phase === "failed" || phase === "timed_out") {
    return phase;
  }
  return null;
}

export function requestFailureCause(
  kind: NonNullable<CodexModelRequestEvent["failureCause"]>["kind"],
  error?: unknown,
  abortReason?: unknown,
): NonNullable<CodexModelRequestEvent["failureCause"]> {
  const field = (value: unknown, key: "name" | "code"): string | undefined => {
    try {
      if (!value || typeof value !== "object") return undefined;
      const text = (value as Record<string, unknown>)[key];
      return typeof text === "string" && text.length > 0 ? text.slice(0, 64) : undefined;
    } catch {
      // Diagnostics must not replace the original failure, even for throwing getters.
      return undefined;
    }
  };
  const errorName = field(error, "name");
  const errorCode = field(error, "code");
  const provider =
    error instanceof CodexStreamingTerminalError ? error.providerDiagnostics : undefined;
  const abortReasonName = kind === "caller_abort" ? field(abortReason, "name") : undefined;
  return {
    kind,
    ...(errorName ? { errorName } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(abortReasonName ? { abortReasonName } : {}),
    ...(provider ? { provider } : {}),
  };
}

/** Carry the stalled socket's ping/pong record on its timeout. Record only. */
export function recordSocketLiveness(error: CodexResponseTimeoutError, audit: RequestAudit): void {
  if (audit.transport?.kind !== "websocket" || !audit.transport.liveness) return;
  const snapshot = snapshotModelRequestTransport(audit.transport);
  if (snapshot.kind !== "websocket" || !snapshot.liveness) return;
  error.socketLiveness = snapshot.liveness;
  error.socketReused = snapshot.connection === "reused";
}

function requestEventFor(
  audit: RequestAudit,
  event: Omit<
    CodexModelRequestEvent,
    "requestId" | "transportAttempt" | "model" | "durationMs" | "timeoutPolicy"
  >,
): CodexModelRequestEvent {
  const { failureCause, ...details } = event;
  return {
    requestId: audit.requestId,
    transportAttempt: audit.transportAttempt,
    ...(audit.model ? { model: audit.model } : {}),
    durationMs: Math.max(0, performance.now() - audit.attemptStartedAtMonotonic),
    timeoutPolicy: audit.policy,
    ...details,
    // HTTP/provider refusals need no body-derived metadata. More specific
    // transport paths supply their cause at the point where it is known.
    ...(event.phase === "failed"
      ? { failureCause: failureCause ?? requestFailureCause("transport_error") }
      : {}),
    ...(audit.dispatchDelayMs === undefined ? {} : { dispatchDelayMs: audit.dispatchDelayMs }),
    // The transport fills timing as provider events arrive. Snapshot per receipt
    // so later frames never mutate an already delivered diagnostic event.
    ...(audit.transport ? { transport: snapshotModelRequestTransport(audit.transport) } : {}),
  };
}

export async function emitRequestEvent(
  audit: RequestAudit,
  event: Omit<
    CodexModelRequestEvent,
    "requestId" | "transportAttempt" | "model" | "durationMs" | "timeoutPolicy"
  >,
): Promise<boolean> {
  const terminalOutcome = terminalOutcomeForPhase(event.phase);
  if (terminalOutcome !== null) {
    if (audit.terminalOutcome !== null) {
      // Another terminal path may own a still-pending custody write. Its
      // audit is deduplicated, but every consumer must join that same write.
      await audit.settlement;
      return false;
    }
    // Fence before invoking either observer. The durable observer may reject,
    // but a later transport callback must never turn that one terminal into a
    // contradictory second terminal.
    audit.terminalOutcome = terminalOutcome;
    await settleProviderRequest(
      audit,
      definiteErrorStatus(event.status)
        ? "refused"
        : event.phase === "completed"
          ? "response_received"
          : "unknown",
    );
  }
  const observed = requestEventFor(audit, event);
  try {
    audit.ctx.onModelRequestDiagnostic?.(observed);
  } catch {
    // Diagnostic observers are strictly non-blocking and cannot affect transport.
  }
  await audit.ctx.onModelRequestEvent?.(observed);
  return true;
}

/**
 * An HTTP error status the provider actually returned is a definite answer:
 * no model response was produced. That covers 4xx and the 5xx answers of the
 * provider's edge (for example a 503 after an upstream reset), which the OpenAI
 * SDK retries as a new request. Timeouts (408, 504) and conflicts (409) stay
 * ambiguous because the provider may still be processing the request; an
 * absent response is ambiguous too.
 */
function definiteErrorStatus(status: number | undefined): boolean {
  return (
    status !== undefined &&
    status >= 400 &&
    status < 600 &&
    status !== 408 &&
    status !== 409 &&
    status !== 504
  );
}

export function providerRequestId(headers: Headers): string | undefined {
  return headers.get("x-request-id") ?? headers.get("request-id") ?? undefined;
}
