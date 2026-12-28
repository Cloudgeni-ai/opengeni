import { OpenGeniApiError } from "../errors";

/** Latest-wins invalidation cursor for workspace Browser/Computer resources. */
export type WorkspaceInteractionRevisionEvent = {
  workspaceId: string;
  sequence: number;
  revision: number;
  type: "workspace.interaction.changed";
  occurredAt: string;
};

export type InteractionJsonValue =
  | null
  | string
  | number
  | boolean
  | InteractionJsonValue[]
  | { [key: string]: InteractionJsonValue };

export type InteractionControlFailureCode =
  | "unknown"
  | "unsupported"
  | "os"
  | "not_found"
  | "consent_required"
  | "timeout"
  | "draining"
  | "protocol"
  | "stream"
  | "agent_offline"
  | "fenced"
  | "payload_too_large";

export type InteractionControlFailure = {
  layer: "connected_machine";
  surface: "browser" | "computer";
  code: InteractionControlFailureCode;
  retryable: boolean;
  outcomeUnknown: boolean;
  requestId: string | undefined;
  controlRequestId: string | undefined;
  message: string;
};

/** Decodes the bounded typed control-failure details emitted by Opengeni. Raw
 * provider/OS detail is intentionally absent; both correlation ids are opaque. */
export function interactionControlFailureFromError(
  error: unknown,
): InteractionControlFailure | null {
  if (!(error instanceof OpenGeniApiError)) return null;
  const details = error.details;
  if (!details || details.interactionLayer !== "connected_machine") return null;
  const surface = details.interactionSurface;
  const code = details.controlFailureCode;
  if ((surface !== "browser" && surface !== "computer") || !isControlFailureCode(code)) {
    return null;
  }
  const controlRequestId = boundedOpaqueCorrelation(details.controlRequestId);
  return {
    layer: "connected_machine",
    surface,
    code,
    retryable: error.retryable,
    outcomeUnknown: error.outcomeUnknown,
    requestId: error.correlationId,
    controlRequestId,
    message: error.message,
  };
}

function isControlFailureCode(value: unknown): value is InteractionControlFailureCode {
  return (
    typeof value === "string" &&
    [
      "unknown",
      "unsupported",
      "os",
      "not_found",
      "consent_required",
      "timeout",
      "draining",
      "protocol",
      "stream",
      "agent_offline",
      "fenced",
      "payload_too_large",
    ].includes(value)
  );
}

function boundedOpaqueCorrelation(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 128 && /^[A-Za-z0-9._:-]+$/u.test(value)
    ? value
    : undefined;
}

export type InteractionPlacement =
  | { kind: "sandbox_group"; sandboxGroupId: string }
  | { kind: "connected_machine"; sandboxId: string }
  | { kind: "attached_device"; deviceId: string }
  | { kind: "external_provider"; providerId: string; placementId: string };

export type InteractionControllerBinding = {
  controllerId: string;
  controllerGeneration: string;
  placementInstanceId: string;
};

export type InteractionAssociation = {
  sessionId: string;
  turnId: string | null;
  attemptId: string | null;
  relationship: "created" | "using" | "observing" | "related";
  actorSubjectId: string;
  lastUsedAt: string;
};

export type InteractionLifecycle =
  | "starting"
  | "active"
  | "suspending"
  | "suspended"
  | "restoring"
  | "repair_required"
  | "lost"
  | "ending"
  | "ended"
  | "failed";

export type InteractionRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type InteractionRedactedValue = {
  redacted: true;
  reason: "password" | "payment" | "private" | "policy";
};

export type InteractionSemanticNode = {
  ref: string;
  role: string;
  identifier?: string | undefined;
  name?: string | undefined;
  description?: string | undefined;
  value?: string | InteractionRedactedValue | undefined;
  states: string[];
  bounds?: InteractionRect | undefined;
  actions: string[];
  children?: InteractionSemanticNode[] | undefined;
  native?: { platform: "dom" | "mac_ax" | "at_spi" | "uia"; data: unknown } | undefined;
};

export type InteractionSemanticSnapshot = {
  kind: "snapshot";
  roots: InteractionSemanticNode[];
  nodeCount: number;
  incomplete?: { reason: "time_budget" | "node_budget"; unreadCount: number } | undefined;
  /** No elements are listed: the session reads them with the native window-state tool. */
  readByNativeTools?: true | undefined;
};

export type InteractionSemanticDiff = {
  kind: "diff";
  baseObservationId: string;
  removedRefs: string[];
  changed: InteractionSemanticNode[];
};

export type InteractionDiagnosticSummary = {
  consoleErrorCount: number;
  failedRequestCount: number;
  downloadCount: number;
  pageErrorCount: number;
};

export type InteractionError = {
  code:
    | "resource_not_found"
    | "resource_unavailable"
    | "controller_stale"
    | "target_not_found"
    | "target_stale"
    | "observation_stale"
    | "document_stale"
    | "frame_stale"
    | "locator_not_found"
    | "locator_ambiguous"
    | "unsupported"
    | "permission_denied"
    | "machine_locked"
    | "capacity_exhausted"
    | "attempt_stale"
    | "operation_conflict"
    | "outcome_unknown"
    | "invalid_action"
    | "timeout"
    | "tab_not_responding"
    | "tab_crashed"
    | "controller_lost"
    | "driver_failed";
  message: string;
  retryable: boolean;
  details?: Record<string, InteractionJsonValue> | undefined;
};

export type InteractionOperationState =
  | "prepared"
  | "dispatched"
  | "completed"
  | "failed"
  | "outcome_unknown";

export type InteractionLifecycleOperationReceipt = {
  operationId: string;
  resourceKind: "browser_session" | "computer_session";
  resourceId: string;
  kind: "create" | "resume" | "suspend" | "end" | "publish";
  state: InteractionOperationState;
  replayed: boolean;
  error: InteractionError | null;
  createdAt: string;
  dispatchedAt: string | null;
  settledAt: string | null;
};

export type InteractionFrameStreamAttachment<RelayKind extends 3 | 4 = 3 | 4> =
  | { kind: "direct_websocket"; url: string; protocols: string[] }
  | {
      kind: "relay";
      url: string;
      token: string;
      channel: {
        channelId: string;
        workspaceId: string;
        agentId: string;
        kind: RelayKind;
        port: number;
      };
    };
