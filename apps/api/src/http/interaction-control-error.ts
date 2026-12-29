import { ErrorCode as AgentErrorCode } from "@opengeni/agent-proto";
import {
  InteractionControlFailureDetails,
  type ErrorCode,
  type InteractionControlFailureCode,
} from "@opengeni/contracts";
import {
  BrowserControlActionDeadlineError,
  BrowserControlRequestError,
  SelfhostedControlError,
} from "@opengeni/runtime/sandbox";
import { HTTPException } from "hono/http-exception";
import { ApiHttpError } from "./api-error";

export type InteractionControlSurface = "browser" | "computer";

/**
 * What the failed Connected Machine request was for: opening the live view a
 * person watches, running an action, a read that changes nothing, or any
 * other request (opening, selecting or closing a tab, resuming or ending the
 * session, recordings, saving downloads). Failures are worded for it, since a
 * click that timed out has nothing to do with a live view, and a read that
 * timed out is safe to repeat where a request may already have run. Opening
 * the browser or computer (`open`) gets its own next step, since the request
 * that failed was the open itself.
 */
export type InteractionControlRequest = "live_view" | "action" | "read" | "open" | "request";

/** The request kind of a browser or computer route's channel operation. */
export function interactionControlRequestFor(operation: string): InteractionControlRequest {
  if (operation === "browser.action" || operation === "computer.action") return "action";
  if (operation === "browser.attach" || operation === "computer.attach") return "live_view";
  if (operation === "browser.read" || operation === "computer.read") return "read";
  if (operation === "browser.create" || operation === "computer.create") return "open";
  return "request";
}

/** `details.code` of the 504 for an action that outlived its own deadline. */
export const INTERACTION_ACTION_DEADLINE_ERROR_DETAIL_CODE = "INTERACTION_ACTION_DEADLINE_EXCEEDED";

/**
 * A browser or computer action request outlived the deadline derived from its
 * own declared waits. Nothing is unavailable: the controller may still be
 * running the action, so say exactly that instead of the generic "temporarily
 * unavailable — retry" every 5xx becomes, and mark the outcome unknown.
 */
export function interactionActionDeadlineApiError(error: unknown): ApiHttpError | null {
  const deadline =
    error instanceof BrowserControlActionDeadlineError
      ? error
      : error instanceof HTTPException && error.cause instanceof BrowserControlActionDeadlineError
        ? error.cause
        : null;
  if (!deadline) return null;
  const seconds = Math.ceil(deadline.deadlineMs / 1_000);
  const message =
    deadline.surface === "browser"
      ? `The browser action did not finish within its ${seconds}-second limit and may still be running in the browser. Check the page before doing anything again; do not repeat the action automatically.`
      : `The computer action did not finish within its ${seconds}-second limit and may still be running on the computer. Check the window before doing anything again; do not repeat the action automatically.`;
  return new ApiHttpError(504, {
    code: "action_timeout",
    message,
    retryable: false,
    outcomeUnknown: true,
    details: {
      code: INTERACTION_ACTION_DEADLINE_ERROR_DETAIL_CODE,
      deadlineMs: deadline.deadlineMs,
    },
  });
}

/**
 * Agents released before the dedicated `capacity_exhausted` code report a full
 * browser or computer supervisor as a retryable 503 `resource_unavailable`.
 * That is not a transient outage: nothing frees capacity until a session ends.
 * Present it as the current agents do, a 409 that says what to do, instead of
 * the generic "temporarily unavailable" every 5xx becomes.
 */
export function legacyInteractionCapacityFailure(
  error: unknown,
  surface: InteractionControlSurface,
): { code: "capacity_exhausted"; message: string; retryable: false } | null {
  if (
    !(error instanceof BrowserControlRequestError) ||
    error.error.code !== "resource_unavailable" ||
    !error.error.message.endsWith("supervisor session capacity is exhausted")
  ) {
    return null;
  }
  const sessions = surface === "browser" ? "browsers" : "computer sessions";
  const ended = surface === "browser" ? "browser sessions" : "computer sessions";
  return {
    code: "capacity_exhausted",
    message: `This machine is already running its limit of ${sessions}. End ${ended} that are no longer needed, then open a new one; retrying will not help until one ends.`,
    retryable: false,
  };
}

export function legacyInteractionCapacityError(
  error: unknown,
  surface: InteractionControlSurface,
): HTTPException | null {
  const failure = legacyInteractionCapacityFailure(error, surface);
  return failure ? new HTTPException(409, { message: failure.message, cause: error }) : null;
}

/**
 * The fixed sentence agents released before 0.1.173 send, as a retryable-looking
 * 503 `resource_unavailable` (but marked not retryable), when a window still
 * listed on screen could not be read twice in a row, the second time a moment
 * after the first. Their Windows adapter listed a minimized window as on screen,
 * so every read of one ended here. Current agents send the same sentence as
 * `unsupported`, which keeps its own wording.
 */
const LEGACY_UNREADABLE_WINDOW_MESSAGE =
  /^cua:window:\d+:\d+ is still open, but it could not be read, even when tried again a moment later\. Its app may be busy or changing the window: observe it once more in a few seconds, and if it still cannot be read, use another way the app offers or ask the person to finish it at the computer\.$/u;

/**
 * An older agent's failed read of one window, which every 5xx would otherwise
 * present as "the workspace is temporarily unavailable — retry": a model then
 * reads the same window again and again. Nothing about the workspace is
 * unavailable, so say what happened in Opengeni's own words, without the
 * agent's text, and as the definite, non-retryable failure the agent marked it.
 */
export function legacyUnreadableWindowError(error: unknown): ApiHttpError | null {
  if (
    !(error instanceof BrowserControlRequestError) ||
    error.status !== 503 ||
    error.retryable ||
    error.error.code !== "resource_unavailable" ||
    !LEGACY_UNREADABLE_WINDOW_MESSAGE.test(error.error.message)
  ) {
    return null;
  }
  const failure = new ApiHttpError(409, {
    code: "conflict",
    message:
      "This window could not be read, even when it was tried again a moment later. If it is minimized, it has to be shown on screen before it can be read.",
    retryable: false,
    outcomeUnknown: false,
  });
  failure.cause = error;
  return failure;
}

/**
 * The agent's `detail` key and fixed value for a browser request refused
 * because this computer's system cannot run the browser controller at all
 * (`PlatformError::UnsupportedPlatform` in the agent). Today its only cause is
 * a Linux without the system loader the controller needs (musl systems such
 * as Alpine); another cause gets its own value. Agents released before it
 * send a plain `unsupported`, which keeps its own message.
 */
export const AGENT_UNSUPPORTED_DETAIL_KEY = "unsupported";
export const AGENT_UNSUPPORTED_PLATFORM = "platform";

const BROWSER_PLATFORM_UNSUPPORTED_MESSAGE =
  "Managed browsers can't run on this computer: its Linux lacks the system loader the browser controller needs. Open the browser on another machine or in the person's own Chrome.";

// The public error drops its cause, so the machine is kept beside it.
const offlineConnectedMachines = new WeakMap<ApiHttpError, string>();

/** The person's own machine whose offline agent refused this request, if known. */
export function offlineConnectedMachineId(error: unknown): string | undefined {
  return error instanceof ApiHttpError ? offlineConnectedMachines.get(error) : undefined;
}

/**
 * Projects an internal connected-machine control fault into the public API
 * vocabulary. This is deliberately an allowlist: the agent's free-form message
 * and detail map may contain paths, process output, or provider diagnostics and
 * never cross this boundary; only fixed detail codes choose a fixed message.
 * The exact inner request id is safe opaque correlation and links API logs
 * back to the machine operation.
 */
export function interactionControlApiError(
  error: unknown,
  surface: InteractionControlSurface,
  request: InteractionControlRequest,
): ApiHttpError | null {
  const controlError =
    error instanceof SelfhostedControlError
      ? error
      : error instanceof HTTPException && error.cause instanceof SelfhostedControlError
        ? error.cause
        : null;
  if (!controlError) return null;
  const controlFailureCode = publicControlFailureCode(controlError.code);
  const details = InteractionControlFailureDetails.parse({
    interactionLayer: "connected_machine",
    interactionSurface: surface,
    controlFailureCode,
    ...(safeControlRequestId(controlError.controlRequestId)
      ? { controlRequestId: controlError.controlRequestId }
      : {}),
  });
  const ruling =
    surface === "browser" &&
    controlFailureCode === "unsupported" &&
    controlError.detail[AGENT_UNSUPPORTED_DETAIL_KEY] === AGENT_UNSUPPORTED_PLATFORM
      ? { status: 409, code: "conflict" as const, message: BROWSER_PLATFORM_UNSUPPORTED_MESSAGE }
      : request === "live_view"
        ? publicControlFailureRuling(controlError, surface, controlFailureCode)
        : requestControlFailureRuling(controlError, surface, request, controlFailureCode);
  const failure = new ApiHttpError(ruling.status, {
    code: ruling.code,
    message: ruling.message,
    retryable: controlError.retryable,
    outcomeUnknown:
      request !== "read" &&
      controlError.code === AgentErrorCode.ERROR_CODE_TIMEOUT &&
      !controlError.neverSent,
    details,
  });
  if (controlError.offlineConnectedMachineId) {
    offlineConnectedMachines.set(failure, controlError.offlineConnectedMachineId);
  }
  return failure;
}

export function publicControlFailureCode(code: AgentErrorCode): InteractionControlFailureCode {
  switch (code) {
    case AgentErrorCode.ERROR_CODE_UNSUPPORTED:
      return "unsupported";
    case AgentErrorCode.ERROR_CODE_OS:
      return "os";
    case AgentErrorCode.ERROR_CODE_NOT_FOUND:
      return "not_found";
    case AgentErrorCode.ERROR_CODE_CONSENT_REQUIRED:
      return "consent_required";
    case AgentErrorCode.ERROR_CODE_TIMEOUT:
      return "timeout";
    case AgentErrorCode.ERROR_CODE_DRAINING:
      return "draining";
    case AgentErrorCode.ERROR_CODE_PROTOCOL:
      return "protocol";
    case AgentErrorCode.ERROR_CODE_STREAM:
      return "stream";
    case AgentErrorCode.ERROR_CODE_AGENT_OFFLINE:
      return "agent_offline";
    case AgentErrorCode.ERROR_CODE_FENCED:
      return "fenced";
    case AgentErrorCode.ERROR_CODE_PAYLOAD_TOO_LARGE:
      return "payload_too_large";
    default:
      return "unknown";
  }
}

function publicControlFailureRuling(
  error: SelfhostedControlError,
  surface: InteractionControlSurface,
  code: InteractionControlFailureCode,
): { status: number; code: ErrorCode; message: string } {
  const liveView = surface === "browser" ? "browser live view" : "computer live view";
  switch (code) {
    case "consent_required":
      return {
        status: 403,
        code: "forbidden",
        message: `Screen access is not enabled for this connected machine's ${liveView}.`,
      };
    case "unsupported":
      return {
        status: 409,
        code: "conflict",
        message: `This connected machine does not support the ${liveView}.`,
      };
    case "not_found":
      return {
        status: 404,
        code: "not_found",
        message: `The connected-machine resource for this ${liveView} no longer exists.`,
      };
    case "fenced":
      return {
        status: 409,
        code: "conflict",
        message: `The connected-machine ${liveView} changed while it was opening.`,
      };
    case "agent_offline":
      return {
        status: 503,
        code: "upstream_unavailable",
        message: `The connected machine is offline, so its ${liveView} is unavailable.`,
      };
    case "draining":
      return {
        status: 503,
        code: "upstream_unavailable",
        message: `The connected machine is busy and could not open the ${liveView}.`,
      };
    case "timeout":
      return {
        status: 504,
        code: "upstream_unavailable",
        message: `The connected machine did not finish opening the ${liveView} in time.`,
      };
    case "payload_too_large":
      return {
        status: 502,
        code: "upstream_unavailable",
        message: `The connected machine could not deliver the ${liveView} within its transport limit.`,
      };
    case "stream":
      return {
        status: error.retryable ? 503 : 502,
        code: "upstream_unavailable",
        message: `The connected machine could not open the ${liveView} stream.`,
      };
    case "protocol":
      return {
        status: 502,
        code: "upstream_unavailable",
        message: `The connected machine returned an invalid ${liveView} response.`,
      };
    case "os":
      return {
        status: 502,
        code: "upstream_unavailable",
        message: `The connected machine could not prepare the ${liveView}.`,
      };
    case "unknown":
      return {
        status: 502,
        code: "upstream_unavailable",
        message: `The connected machine could not open the ${liveView}.`,
      };
  }
}

function safeControlRequestId(value: string | null): value is string {
  return value !== null && value.length <= 128 && /^[A-Za-z0-9._:-]+$/u.test(value);
}

/** The ruling for a failed action, read or other request: it names that
 * request and says what to do next. One that timed out after it reached the
 * machine says its outcome is unknown, unless it only reads. */
function requestControlFailureRuling(
  error: SelfhostedControlError,
  surface: InteractionControlSurface,
  request: "action" | "read" | "open" | "request",
  code: InteractionControlFailureCode,
): { status: number; code: ErrorCode; message: string } {
  const what = `this ${surface} ${request === "action" ? "action" : "request"}`;
  switch (code) {
    case "consent_required":
      return {
        status: 403,
        code: "forbidden",
        message: `Screen access is not enabled on this connected machine, so ${what} could not run. Turn screen control on with connected_machine_enable_screen_control; on a Mac, the person must also allow Opengeni under Privacy & Security in System Settings.`,
      };
    case "unsupported":
      return {
        status: 409,
        code: "conflict",
        // A browser request is unsupported when the machine's agent has no
        // browser controller (it could not find one when it started) or one
        // too old for the request.
        message:
          surface === "browser"
            ? `This connected machine's Opengeni agent cannot run ${what}: its browser controller is missing or too old. Update or reinstall the agent on that machine; retrying will not help until then.`
            : `This connected machine does not support ${what}.`,
      };
    case "not_found":
      return {
        status: 404,
        code: "not_found",
        message:
          request === "open"
            ? surface === "browser"
              ? "The connected machine's browser controller stopped while the browser was opening. Open it once more; if that fails too, restart the Opengeni agent on that machine."
              : "The connected machine's screen controller stopped while the computer was opening. Open it once more; if that fails too, restart the Opengeni agent on that machine."
            : surface === "browser"
              ? `The connected machine's browser controller is not running, so ${what} could not run. Open the browser again with browser_open, then look at the page before repeating it.`
              : `The connected machine's screen controller is not running, so ${what} could not run. Open the computer again with computer_open, then look at the screen before repeating it.`,
      };
    case "fenced":
      return {
        status: 409,
        code: "conflict",
        message: `The ${surface} session on the connected machine changed while ${what} was running.`,
      };
    case "agent_offline":
      return {
        status: 503,
        code: "upstream_unavailable",
        message: `The connected machine is offline, so ${what} did not complete.`,
      };
    case "draining":
      return {
        status: 503,
        code: "upstream_unavailable",
        message: `The connected machine is busy and could not run ${what}.`,
      };
    case "timeout":
      return {
        status: 504,
        code: "upstream_unavailable",
        message:
          request === "read"
            ? `The connected machine did not answer ${what} in time. It only reads, so it is safe to retry.`
            : error.neverSent
              ? `The connected machine did not answer in time, so ${what} was not sent. It is safe to retry.`
              : request === "request" || request === "open"
                ? `The connected machine did not answer ${what} in time, so whether it ran is unknown. Check the ${surface === "browser" ? "browser" : "screen"} before repeating it.`
                : `The connected machine did not answer ${what} in time, so whether it ran is unknown. Check the ${surface === "browser" ? "page" : "window"} before doing anything again; do not repeat the action automatically.`,
      };
    case "payload_too_large":
      return {
        status: 502,
        code: "upstream_unavailable",
        message: `The connected machine's reply to ${what} was larger than its transport allows.`,
      };
    case "stream":
      return {
        status: error.retryable ? 503 : 502,
        code: "upstream_unavailable",
        message: `The connection to the connected machine failed during ${what}.`,
      };
    case "protocol":
      return {
        status: 502,
        code: "upstream_unavailable",
        message: `The connected machine returned an invalid reply to ${what}.`,
      };
    case "os":
      return {
        status: 502,
        code: "upstream_unavailable",
        message: `The connected machine's operating system could not run ${what}.`,
      };
    case "unknown":
      return {
        status: 502,
        code: "upstream_unavailable",
        message: `The connected machine could not complete ${what}.`,
      };
  }
}
