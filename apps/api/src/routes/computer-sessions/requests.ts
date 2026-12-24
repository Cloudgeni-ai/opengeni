import { resolveFirstPartyDelegationSecret } from "@opengeni/config";
import type {
  AccessGrant,
  InteractionPlacement,
  Session,
  SessionAuthorizationOperation,
} from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  SessionAuthorizationDeniedError,
  SessionAuthorizationUnavailableError,
  requireSessionAuthorization,
} from "@opengeni/core";
import {
  AttachedBrowserDeviceNotFoundError,
  type ComputerSessionControlRecord,
  ComputerSessionNotFoundError,
  ComputerSessionOperationConflictError,
  ComputerSessionStateError,
  type LeaseSnapshot,
  SandboxPaidComputeAdmissionError,
  getSession,
} from "@opengeni/db";
import {
  type BrowserControlPlacementSession,
  BrowserControlProtocolError,
  BrowserControlRequestError,
  BrowserControlServerError,
  BrowserControlServerUnsupportedError,
  BrowserControlTransportError,
  BrowserControlUnsupportedError,
  type ControllerRequestTracker,
} from "@opengeni/runtime/sandbox";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { connectedInteractionRouteSession } from "../../connected-interaction-route";
import {
  type InteractionControlRequest,
  interactionActionDeadlineApiError,
  interactionControlApiError,
  legacyInteractionCapacityError,
  legacyUnreadableWindowError,
} from "../../http/interaction-control-error";
import { activeRouteUnavailableError } from "../interaction-placement-message";

export type ComputerPlacement = {
  placement: InteractionPlacement;
  placementInstanceId: string;
  session: BrowserControlPlacementSession;
  lease: LeaseSnapshot | null;
  /** Current placement consent, separate from passive viewing authority. */
  screenControlAllowed?: boolean;
  /** Where an attached device's Chrome profile is stored: its machine's
   *  enrollment workspace, which can be another workspace. */
  attachedDeviceWorkspaceId?: string;
  /** Run each controller request under the API-direct request that reached
   *  this placement (`ChannelAHandle.trackControllerRequest`). */
  trackControllerRequest?: ControllerRequestTracker;
};

/** Bind controller requests to the API-direct request that reached this
 *  placement: refused once it stops, and its holder stays while one is in
 *  flight. */
export function controllerRequestTracking(placement: ComputerPlacement): {
  trackRequest?: ControllerRequestTracker;
} {
  return placement.trackControllerRequest ? { trackRequest: placement.trackControllerRequest } : {};
}

export const MODEL_COMPUTER_FRAME_MAX_BYTES = 256 * 1024;

export function nativeControllerAuthority(
  workspaceId: string,
  placement: ComputerPlacement,
): { scopeId: string; scopeGeneration: string } {
  const placementId =
    placement.placement.kind === "connected_machine"
      ? placement.placement.sandboxId
      : placement.placement.kind === "attached_device"
        ? placement.placement.deviceId
        : placement.placement.kind === "sandbox_group"
          ? placement.placement.sandboxGroupId
          : null;
  if (!placementId) {
    throw new BrowserControlUnsupportedError("computer controller placement is unsupported");
  }
  return {
    scopeId: `${workspaceId}:${placement.placement.kind}:${placementId}`,
    scopeGeneration: placement.placementInstanceId,
  };
}

export function interactionHolderId(computerSessionId: string): string {
  return `computer-session:${computerSessionId}`;
}

export function controllerAuthorityRoot(deps: ApiRouteDeps): string {
  const root = resolveFirstPartyDelegationSecret(deps.settings);
  if (!root) {
    throw new HTTPException(503, {
      message: "interaction controller authority is not configured",
    });
  }
  return root;
}

export async function requireSourceSession(
  deps: ApiRouteDeps,
  workspaceId: string,
  sessionId: string,
): Promise<Session> {
  const session = await getSession(deps.db, workspaceId, sessionId);
  if (!session) throw new ComputerSessionNotFoundError("Associated session not found");
  return session;
}

/** The chat a request to a Desktop is made as. A Desktop on a Connected
 * Machine is reached on its own machine with the caller's access, so an agent
 * uses its own chat, which holds its permission for a personal machine.
 * Everything else is reached as the chat that opened it. */
export async function computerRouteSession(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  record: Pick<ComputerSessionControlRecord, "session">,
  source: Session,
  operation: SessionAuthorizationOperation,
): Promise<Session> {
  if (record.session.placement?.kind !== "connected_machine") return source;
  return await connectedInteractionRouteSession(grant, source, async (callerId) => {
    const caller = await requireSourceSession(deps, record.session.workspaceId, callerId);
    await authorizeSourceSession(deps, grant, caller.id, operation);
    return caller;
  });
}

export async function authorizeSourceSession(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
  operation: SessionAuthorizationOperation,
): Promise<void> {
  try {
    await requireSessionAuthorization(deps, grant, {
      sessionId,
      operation,
      surface: "http",
    });
  } catch (error) {
    if (error instanceof SessionAuthorizationDeniedError) {
      throw new HTTPException(404, {
        message: "session not found",
        cause: error,
      });
    }
    if (error instanceof SessionAuthorizationUnavailableError) {
      throw new HTTPException(503, {
        message: "session authorization is unavailable",
        cause: error,
      });
    }
    throw error;
  }
}

export function requireUuidParam(context: Context, name: string): string {
  const value = context.req.param(name) ?? "";
  if (!isUuid(value)) throw new HTTPException(404, { message: "ComputerSession not found" });
  return value;
}

export function computerRouteError(
  error: unknown,
  request: InteractionControlRequest = "request",
): HTTPException {
  const actionDeadline = interactionActionDeadlineApiError(error);
  if (actionDeadline) return actionDeadline;
  const connectedMachineError = interactionControlApiError(error, "computer", request);
  if (connectedMachineError) return connectedMachineError;
  const routeUnavailable = activeRouteUnavailableError(error);
  if (routeUnavailable) return routeUnavailable;
  if (error instanceof HTTPException) return error;
  if (error instanceof SandboxPaidComputeAdmissionError)
    return new HTTPException(402, { message: error.message, cause: error });
  if (error instanceof ComputerSessionNotFoundError) {
    return new HTTPException(404, { message: error.message, cause: error });
  }
  if (error instanceof AttachedBrowserDeviceNotFoundError) {
    return new HTTPException(404, {
      message:
        "No attached device has this ID. To use a connected machine's screen, use placement kind connected_machine with its sandboxId.",
      cause: error,
    });
  }
  if (
    error instanceof ComputerSessionOperationConflictError ||
    error instanceof ComputerSessionStateError
  ) {
    return new HTTPException(409, { message: error.message, cause: error });
  }
  const legacyCapacity = legacyInteractionCapacityError(error, "computer");
  if (legacyCapacity) return legacyCapacity;
  const legacyUnreadableWindow = legacyUnreadableWindowError(error);
  if (legacyUnreadableWindow) return legacyUnreadableWindow;
  if (error instanceof BrowserControlRequestError) {
    return new HTTPException(error.status as ContentfulStatusCode, {
      message: error.error.message,
      cause: error,
    });
  }
  if (error instanceof BrowserControlTransportError) {
    return new HTTPException(503, {
      message: "computer controller is unavailable",
      cause: error,
    });
  }
  if (error instanceof BrowserControlProtocolError) {
    return new HTTPException(502, {
      message: "computer controller response is invalid",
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
          ? "computer adapter is unavailable on this placement"
          : "computer controller could not start",
      cause: error,
    });
  }
  return new HTTPException(500, {
    message: "ComputerSession request failed",
    cause: error,
  });
}

function isUuid(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)
  );
}
