import {
  type InteractionDriverDiagnostic,
  type InteractionError,
  type InteractionFailureReason,
  interactionDriverDiagnostic,
} from "@opengeni/contracts";
import {
  InteractionControllerError,
  InteractionDefiniteDriverError,
  InteractionOutcomeUnknownDriverError,
} from "@opengeni/interaction";
import {
  CdpCommandTimeoutError,
  CdpProtocolError,
  CdpResponseRefusedError,
  CdpSessionDetachedError,
  CdpTransportError,
} from "../cdp";
import { BROWSER_CONTROL_MAX_JSON_BYTES, BROWSER_CONTROL_PROTOCOL_VERSION } from "../protocol";
import { WorkingCopyAdoptionError } from "../working-copy-adoption";
import { BrowserWorkingRuntimeUnavailableError } from "../working-runtime-journal";

export class ProtocolError extends Error {
  constructor(
    readonly code: InteractionError["code"],
    message: string,
    readonly status: number,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "ProtocolError";
  }
}

/** The pause before a read route tries an unclassified failure once more. */
export const BROWSER_READ_RETRY_PAUSE_MS = 250;

/** A failure protocolResponse can only report as a generic driver failure:
 * nothing classified it, so it says nothing about whether it will recur. */
function unclassifiedFailure(error: unknown): boolean {
  return !(
    error instanceof BrowserWorkingRuntimeUnavailableError ||
    error instanceof WorkingCopyAdoptionError ||
    error instanceof ProtocolError ||
    error instanceof InteractionControllerError ||
    error instanceof InteractionDefiniteDriverError ||
    error instanceof InteractionOutcomeUnknownDriverError ||
    error instanceof CdpResponseRefusedError
  );
}

// Only explicitly read-only browser routes may translate an uncertain CDP
// transport result into a retryable read, or repeat a read. Never apply this
// to target creation, selection, closure, or journaled action dispatch; those
// may already have run.
//
// A read that failed for a reason nothing classified (a page whose frames were
// still changing, as while it loads) usually succeeds a moment later, so it is
// tried once more after a short pause. If that fails too, the caller gets a
// retryable error rather than a final driver failure. Each such failure is
// reported, so its cause reaches the controller's log.
export async function browserReadResponse<T>(
  operation: "target inventory" | "observation" | "screenshot",
  read: () => Promise<T>,
  reportFailure: (error: unknown) => void,
  respond: (value: T) => Response = (value) => success(value),
): Promise<Response> {
  for (let attempt = 1; ; attempt += 1) {
    let value: T;
    try {
      value = await read();
    } catch (error) {
      if (
        error instanceof CdpTransportError ||
        error instanceof CdpSessionDetachedError ||
        (error instanceof CdpProtocolError && error.code === -32_000)
      ) {
        const timeout = error instanceof CdpCommandTimeoutError;
        return failure(
          timeout ? "timeout" : "resource_unavailable",
          `browser ${operation} ${timeout ? "timed out" : "unavailable"}`,
          true,
          timeout ? 504 : 503,
        );
      }
      if (!unclassifiedFailure(error)) throw error;
      reportFailure(error);
      if (attempt === 1) {
        await new Promise((resolve) => setTimeout(resolve, BROWSER_READ_RETRY_PAUSE_MS));
        continue;
      }
      // The driver's error class and frame travel beside the error, as for a
      // driver failure, so the caller's log keeps the cause.
      return failureResponse(
        "resource_unavailable",
        `browser ${operation} unavailable`,
        true,
        503,
        undefined,
        { diagnostic: interactionDriverDiagnostic(error) },
      );
    }
    return respond(value);
  }
}

/** The protocol failure for a thrown value. A driver failure also carries an
 * operator diagnostic beside the error (never inside it, so callers and models
 * see the same error) and is reported to `onDriverFailure` for local logs. A
 * typed driver error's operator-only failure reason travels beside the error
 * the same way. */
export function protocolResponse(
  error: unknown,
  onDriverFailure?: (diagnostic: InteractionDriverDiagnostic) => void,
): Response {
  const fail = (
    code: InteractionError["code"],
    message: string,
    retryable: boolean,
    status: number,
    details?: Record<string, string>,
    failureReason?: InteractionFailureReason,
  ): Response => {
    if (code !== "driver_failed")
      return failureResponse(code, message, retryable, status, details, { failureReason });
    const diagnostic = interactionDriverDiagnostic(error);
    try {
      onDriverFailure?.(diagnostic);
    } catch {
      // Diagnostics must never alter the controller response contract.
    }
    return failureResponse(code, message, retryable, status, details, {
      diagnostic,
      failureReason,
    });
  };
  if (error instanceof BrowserWorkingRuntimeUnavailableError) {
    return fail(
      "resource_unavailable",
      error.message,
      false,
      409,
      error.reason ? { reason: error.reason } : undefined,
    );
  }
  if (error instanceof WorkingCopyAdoptionError) {
    return fail(
      error.reason === "unsupported_platform"
        ? "unsupported"
        : error.reason === "operation_conflict"
          ? "operation_conflict"
          : "resource_unavailable",
      error.message,
      false,
      error.reason === "unsupported_platform" ? 422 : 409,
      { reason: error.reason },
    );
  }
  if (error instanceof ProtocolError)
    return fail(error.code, error.message, error.retryable, error.status);
  if (error instanceof InteractionControllerError) {
    return fail(
      error.code === "journal_full" ? "resource_unavailable" : error.code,
      error.message,
      error.retryable,
      interactionStatus(error.code),
    );
  }
  if (error instanceof InteractionDefiniteDriverError) {
    return fail(
      error.code,
      error.message,
      false,
      interactionStatus(error.code),
      undefined,
      error.failureReason,
    );
  }
  // A driver that cannot tell whether its change happened (a tab close whose
  // browser connection ended) says so, so the caller checks before retrying.
  if (error instanceof InteractionOutcomeUnknownDriverError) {
    return fail(
      error.code,
      error.message,
      error.retryable,
      interactionStatus(error.code),
      undefined,
      error.failureReason,
    );
  }
  // One reply the browser connection refused (too large, or not JSON) failed
  // only this request; the same request would fail again, a smaller one not.
  if (error instanceof CdpResponseRefusedError) {
    return fail(
      "invalid_action",
      error.method === "Page.captureScreenshot"
        ? "the page's screenshot is too large to transfer; capture the viewport instead of the full page, or use JPEG"
        : "the page's reply is too large to transfer; read a smaller part of the page",
      false,
      interactionStatus("invalid_action"),
    );
  }
  return fail("driver_failed", "interaction controller request failed", false, 500);
}

export function success(data: unknown, status = 200): Response {
  const body = JSON.stringify({
    protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
    ok: true,
    data,
  });
  if (Buffer.byteLength(body) > BROWSER_CONTROL_MAX_JSON_BYTES) {
    throw new ProtocolError(
      "resource_unavailable",
      "browser controller response exceeds its wire envelope",
      503,
    );
  }
  return new Response(body, {
    status,
    headers: {
      "cache-control": "no-store",
      "content-type": "application/json; charset=utf-8",
    },
  });
}

function failure(
  code: InteractionError["code"],
  message: string,
  retryable: boolean,
  status: number,
  details?: Record<string, string>,
): Response {
  return failureResponse(code, message, retryable, status, details);
}

function failureResponse(
  code: InteractionError["code"],
  message: string,
  retryable: boolean,
  status: number,
  details?: Record<string, string>,
  beside: {
    diagnostic?: InteractionDriverDiagnostic | undefined;
    failureReason?: InteractionFailureReason | undefined;
  } = {},
): Response {
  const headers: Record<string, string> = { "cache-control": "no-store" };
  if (status === 401) headers["www-authenticate"] = "Bearer";
  headers["content-type"] = "application/json; charset=utf-8";
  return new Response(
    JSON.stringify({
      protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
      ok: false,
      error: { code, message, retryable, ...(details ? { details } : {}) },
      ...(beside.diagnostic ? { diagnostic: beside.diagnostic } : {}),
      // Clients that predate the field ignore it.
      ...(beside.failureReason ? { failureReason: beside.failureReason } : {}),
    }),
    { status, headers },
  );
}

function interactionStatus(code: string): number {
  if (code === "resource_not_found" || code === "target_not_found") return 404;
  if (code === "permission_denied") return 403;
  if (code === "machine_locked") return 423;
  if (code === "capacity_exhausted") return 409;
  if (code === "tab_not_responding" || code === "tab_crashed") return 409;
  if (code.endsWith("_stale") || code === "operation_conflict" || code === "outcome_unknown")
    return 409;
  if (code === "resource_unavailable" || code === "controller_lost" || code === "journal_full")
    return 503;
  if (code === "timeout") return 504;
  if (code === "invalid_action" || code === "locator_not_found" || code === "locator_ambiguous")
    return 400;
  if (code === "unsupported") return 422;
  return 500;
}
