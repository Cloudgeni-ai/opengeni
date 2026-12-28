import type {
  BrowserActionReceipt as BrowserActionReceiptValue,
  InteractionDriverDiagnostic,
  InteractionError as InteractionErrorValue,
  InteractionFailureReason,
} from "@opengeni/contracts";
import type { ComputerFrameEvidenceMismatchReason } from "./types";

export class BrowserControlTransportError extends Error {
  readonly name = "BrowserControlTransportError";
  readonly retryable = true;
}

/**
 * An action request outlived the deadline derived from its own declared waits
 * (browserActionDeadlineMs / computerActionDeadlineMs). The controller may
 * still be running it, so it is neither a transport outage nor safe to replay:
 * callers report it as is and never retry it.
 */
export class BrowserControlActionDeadlineError extends Error {
  readonly name = "BrowserControlActionDeadlineError";
  readonly retryable = false;

  constructor(
    readonly surface: "browser" | "computer",
    readonly deadlineMs: number,
    options?: ErrorOptions,
  ) {
    super(`${surface} action did not finish within its ${deadlineMs} ms deadline`, options);
  }
}

export class BrowserControlProtocolError extends Error {
  readonly name = "BrowserControlProtocolError";
  readonly retryable = false;
}

/** The caller's time ran out while waiting on the controller; the controller's
 * own operation may still be running and a later request can join it. */
export class BrowserControlDeadlineError extends Error {
  readonly name = "BrowserControlDeadlineError";
  readonly retryable = false;
}

export class ComputerFrameEvidenceMismatchError extends BrowserControlProtocolError {
  constructor(readonly reason: ComputerFrameEvidenceMismatchReason) {
    super("computer frame evidence does not match its request");
  }
}

export class BrowserControlRequestError extends Error {
  readonly name = "BrowserControlRequestError";
  readonly retryable: boolean;

  constructor(
    readonly status: number,
    readonly error: InteractionErrorValue,
    /** Operator-only context the controller sent beside a driver failure;
     * logged, never shown to callers. */
    readonly diagnostic: InteractionDriverDiagnostic | null = null,
    /** Operator-only reason the controller sent beside a typed driver
     * failure (see InteractionFailureReason); for metrics, never shown to
     * callers. */
    readonly failureReason: InteractionFailureReason | null = null,
  ) {
    super(error.message);
    this.retryable = error.retryable;
  }
}

/** The controller no longer holds this browser: it has no runtime for it (a
 * 404 from a controller that restarted or dropped it), or it no longer
 * accepts the browser's tokens. Retrying the same request cannot succeed. */
export function isMissingBrowserControllerSession(error: unknown): boolean {
  if (!(error instanceof BrowserControlRequestError)) return false;
  if (error.status === 401 && error.error.code === "permission_denied") return true;
  return (
    error.status === 404 &&
    error.error.code === "resource_not_found" &&
    ["browser session not found", "browser session is not active"].includes(error.error.message)
  );
}

/** A browser action receipt with the operator-only failure reason the
 * controller returned beside it, if any. The reason is not part of
 * BrowserActionReceipt: remove it before passing the receipt on. */
export type BrowserControlActionReceipt = BrowserActionReceiptValue & {
  failureReason?: InteractionFailureReason;
};

export class BrowserControlUnsupportedError extends Error {
  readonly name = "BrowserControlUnsupportedError";
}

export function browserControllerCompatibilityError(
  feature: string,
  controllerInAgent: boolean,
): BrowserControlRequestError {
  return new BrowserControlRequestError(409, {
    code: "unsupported",
    // A controller embedded in the Opengeni agent updates with that agent;
    // only image-backed placements have a controller image.
    message: controllerInAgent
      ? `browser controller does not support ${feature}; it runs in an older Opengeni agent, and updating the agent adds support`
      : `browser controller does not support ${feature}; update the placement's controller image to match this release`,
    retryable: false,
  });
}

/** The controller's route table rejected a request before dispatch: its release
 *  predates this route. Distinct from a missing target or session. */
export function isLegacyRouteMiss(error: unknown): boolean {
  return (
    error instanceof BrowserControlRequestError &&
    error.status === 404 &&
    error.error.code === "resource_not_found" &&
    error.error.message === "route not found"
  );
}
