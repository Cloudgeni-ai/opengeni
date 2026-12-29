import type { AccessGrant } from "@opengeni/contracts";
import {
  AttachedBrowserDeviceNotFoundError,
  BrowserIdentityConflictError,
  BrowserIdentityNotFoundError,
  BrowserIdentityStateError,
  type BrowserSessionControlRecord,
  BrowserSessionNotFoundError,
  BrowserSessionOperationConflictError,
  BrowserSessionStateError,
  BrowserStateUploadStateError,
  type Database,
  InteractionResourceConflictError,
  InteractionResourceNotFoundError,
  InteractionResourceStateError,
  SandboxPaidComputeAdmissionError,
} from "@opengeni/db";
import {
  BrowserControlProtocolError,
  BrowserControlRequestError,
  BrowserControlServerError,
  BrowserControlServerUnsupportedError,
  BrowserControlTransportError,
  BrowserControlUnsupportedError,
} from "@opengeni/runtime/sandbox";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { ApiHttpError } from "../../http/api-error";
import {
  type InteractionControlRequest,
  interactionActionDeadlineApiError,
  interactionControlApiError,
  legacyInteractionCapacityError,
  legacyInteractionCapacityFailure,
} from "../../http/interaction-control-error";
import { connectedMachineBrowserClosingNotice } from "../../sandbox/agent-update";
import { activeRouteUnavailableError } from "../interaction-placement-message";

/** Preserve the controller's definite tab diagnosis (a tab that stopped
 * answering, or one whose renderer crashed) through the public API with its
 * own code and guidance. Any other controller failure keeps the ordinary
 * envelope, which never publishes driver diagnostics. This only handles typed
 * read/pre-dispatch failures. Dispatched action uncertainty stays in the
 * action receipt, never relabeled as a safe retry. */
export function browserTabDiagnosisError(error: unknown): unknown {
  if (!(error instanceof BrowserControlRequestError)) return error;
  const code = error.error.code;
  // A controller that says a resource is gone for good (for example, the
  // person's Chrome profile reconnected and this session no longer controls
  // it) answers 503 but not retryable. As a 503 it would reach the agent as
  // "temporarily unavailable, retry", and every retry fails the same way, so
  // keep the controller's guidance and present it as the conflict it is.
  if (
    code === "resource_unavailable" &&
    error.status >= 500 &&
    !error.retryable &&
    !legacyInteractionCapacityFailure(error, "browser")
  ) {
    const failure = new ApiHttpError(409, {
      code: "conflict",
      message: error.error.message,
      retryable: false,
      outcomeUnknown: false,
    });
    failure.cause = error;
    return failure;
  }
  // A controller conflict that can clear on its own (another debugger holding
  // an attached tab, say) keeps its retry advice; a plain 409 would read as
  // final to the caller.
  if (code === "operation_conflict" && error.status === 409 && error.retryable) {
    const failure = new ApiHttpError(409, {
      code: "conflict",
      message: error.error.message,
      retryable: true,
      outcomeUnknown: false,
    });
    failure.cause = error;
    return failure;
  }
  // A page that did not load in time is the website's or its network path's
  // failure, not the workspace's. As a plain 504 it would reach the agent as
  // "the workspace is temporarily unavailable", so keep the controller's own
  // fixed sentence, which names no page or host.
  if (code === "timeout" && error.status >= 500 && isBrowserNavigationTimeout(error)) {
    const failure = new ApiHttpError(504, {
      code: "upstream_unavailable",
      message: error.error.message,
      retryable: error.retryable,
      outcomeUnknown: false,
    });
    failure.cause = error;
    return failure;
  }
  if (code !== "tab_not_responding" && code !== "tab_crashed") return error;
  const failure = new ApiHttpError(409, {
    code,
    message: error.error.message,
    retryable: false,
    outcomeUnknown: false,
  });
  failure.cause = error;
  return failure;
}

/** The controller's fixed sentences for a navigation that did not load in
 * time: the server never answered, the page never committed, or the document
 * never became ready. */
const BROWSER_NAVIGATION_TIMEOUT_MESSAGES = [
  /^browser could not load the requested URL: its server did not respond within \d+ seconds$/u,
  /^browser navigation did not commit a new page in time and was stopped(?:; the tab still shows its previous page)?$/u,
  /^browser navigation timed out$/u,
];

function isBrowserNavigationTimeout(error: BrowserControlRequestError): boolean {
  return BROWSER_NAVIGATION_TIMEOUT_MESSAGES.some((pattern) => pattern.test(error.error.message));
}

/** For an agent's own browser tools on a Connected Machine whose older agent
 * will close its browsers at an announced update, the notice saying when. A
 * person's viewer and other API clients do not get it, and a failed read
 * never fails the browser step. */
export async function agentBrowserClosingNotice(
  db: Database,
  grant: AccessGrant,
  workspaceId: string,
  record: Pick<BrowserSessionControlRecord, "session">,
  lookup: typeof connectedMachineBrowserClosingNotice = connectedMachineBrowserClosingNotice,
): Promise<string | null> {
  const placement = record.session.placement;
  if (grant.principalKind !== "agent_attempt" || placement?.kind !== "connected_machine") {
    return null;
  }
  if (!placement.sandboxId) return null;
  return await lookup(db, workspaceId, placement.sandboxId).catch(() => null);
}

/** A configured browser credential (proxy or provider authority) is unusable. */
export class BrowserAuthCredentialError extends Error {
  override readonly name = "BrowserAuthCredentialError";
}

export function browserRouteError(
  error: unknown,
  request: InteractionControlRequest = "request",
): HTTPException {
  const actionDeadline = interactionActionDeadlineApiError(error);
  if (actionDeadline) return actionDeadline;
  const tabDiagnosis = browserTabDiagnosisError(error);
  if (tabDiagnosis instanceof ApiHttpError) return tabDiagnosis;
  const connectedMachineError = interactionControlApiError(error, "browser", request);
  if (connectedMachineError) return connectedMachineError;
  const routeUnavailable = activeRouteUnavailableError(error);
  if (routeUnavailable) return routeUnavailable;
  if (error instanceof HTTPException) return error;
  if (error instanceof SandboxPaidComputeAdmissionError)
    return new HTTPException(402, { message: error.message, cause: error });
  if (error instanceof BrowserSessionNotFoundError) {
    return new HTTPException(404, { message: error.message, cause: error });
  }
  if (error instanceof AttachedBrowserDeviceNotFoundError) {
    return new HTTPException(404, { message: error.message, cause: error });
  }
  if (error instanceof BrowserIdentityNotFoundError) {
    return new HTTPException(404, { message: error.message, cause: error });
  }
  if (error instanceof InteractionResourceNotFoundError) {
    return new HTTPException(404, { message: error.message, cause: error });
  }
  if (
    error instanceof BrowserSessionOperationConflictError ||
    error instanceof BrowserSessionStateError ||
    error instanceof BrowserIdentityConflictError ||
    error instanceof BrowserIdentityStateError ||
    error instanceof BrowserStateUploadStateError ||
    error instanceof InteractionResourceConflictError ||
    error instanceof InteractionResourceStateError ||
    error instanceof BrowserAuthCredentialError
  ) {
    return new HTTPException(409, { message: error.message, cause: error });
  }
  const legacyCapacity = legacyInteractionCapacityError(error, "browser");
  if (legacyCapacity) return legacyCapacity;
  // A controller that cannot tell whether its change happened (a tab close
  // whose browser connection ended first) keeps that uncertainty, so callers
  // inspect the session instead of treating the 409 as a refusal to retry.
  if (error instanceof BrowserControlRequestError && error.error.code === "outcome_unknown") {
    const failure = new ApiHttpError(409, {
      code: "conflict",
      message: error.error.message,
      retryable: false,
      outcomeUnknown: true,
    });
    failure.cause = error;
    return failure;
  }
  if (error instanceof BrowserControlRequestError) {
    return new HTTPException(error.status as ContentfulStatusCode, {
      message: error.error.message,
      cause: error,
    });
  }
  if (error instanceof BrowserControlTransportError) {
    return new HTTPException(503, {
      message: "browser controller is unavailable",
      cause: error,
    });
  }
  if (error instanceof BrowserControlProtocolError) {
    return new HTTPException(502, {
      message: "browser controller response is invalid",
      cause: error,
    });
  }
  if (
    error instanceof BrowserControlUnsupportedError ||
    error instanceof BrowserControlServerUnsupportedError
  ) {
    return new HTTPException(409, { message: error.message, cause: error });
  }
  if (error instanceof BrowserControlServerError) {
    return new HTTPException(error.stage === "engine_unavailable" ? 409 : 503, {
      message:
        error.stage === "engine_unavailable"
          ? "browser engine is unavailable on this placement"
          : "browser controller could not start",
      cause: error,
    });
  }
  return new HTTPException(500, {
    message: "BrowserSession request failed",
    cause: error,
  });
}
