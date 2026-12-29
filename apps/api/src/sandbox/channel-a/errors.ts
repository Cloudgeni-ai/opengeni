import {
  SandboxImageConflictError,
  SandboxOrganizationBoxLimitError,
  SandboxPaidComputeAdmissionError,
  SandboxProviderReadLockUnavailableError,
  SandboxRigConflictError,
} from "@opengeni/db";
import {
  errorCauseAttributes,
  recordTenancyCompatibilityLaneUse,
  sandboxLeaseTelemetryKey,
} from "@opengeni/observability";
import {
  BrowserControlRequestError,
  BrowserControlTransportError,
  ChannelAConflictError,
  ChannelAFileSystemRouteChangedError,
  ChannelANotFoundError,
  ChannelAUnavailableError,
  ChannelAUnsupportedError,
  ChannelAValidationError,
  RoutingActiveRouteChangedError,
  RoutingMutationOutputRejectedError,
  RoutingWorkspaceRootChangedError,
  SandboxDirectOperationAbandonedError,
  SandboxResumeIdentityMismatchError,
  SandboxResumeIdentityUnavailableError,
  SelfhostedControlError,
  SelfhostedWorkspaceRootChangedError,
  SynchronousCommandOutcomeUnknownError,
} from "@opengeni/runtime/sandbox";
import { HTTPException } from "hono/http-exception";
import { ApiHttpError } from "../../http/api-error";
import { sandboxComputeRefusal } from "../compute-bounds";
import { directOperationAbandonedHttpError } from "./direct-operation-budget";
import type { ChannelAOperationFailureDiagnostic, ChannelAServices } from "./types";

/** Map the service's typed errors to HTTP status (the §5.3 matrix). Re-throws an
 *  already-HTTPException unchanged. */
export function mapChannelAError(error: unknown, waitSignal?: AbortSignal): unknown {
  if (error instanceof HTTPException) return error;
  if (error instanceof SandboxPaidComputeAdmissionError)
    return new HTTPException(402, { message: error.message, cause: error });
  if (error instanceof SandboxOrganizationBoxLimitError) return sandboxComputeRefusal(error);
  if (isChannelARequestCancellation(error, waitSignal))
    return new HTTPException(499 as never, {
      message: "request cancelled",
      cause: error,
    });
  if (
    error instanceof SandboxResumeIdentityMismatchError ||
    error instanceof SandboxResumeIdentityUnavailableError
  )
    return new HTTPException(409, { message: error.message });
  if (error instanceof RoutingMutationOutputRejectedError) {
    const revoked = error.reasonCode === "authority_revoked";
    return new ApiHttpError(revoked ? 403 : 409, {
      code: revoked ? "forbidden" : "conflict",
      message: error.message,
      retryable: false,
      outcomeUnknown: false,
      details: {
        code: error.code,
        reasonCode: error.reasonCode,
        physicalOutcome: "resolved",
      },
    });
  }
  if (
    error instanceof RoutingActiveRouteChangedError ||
    error instanceof RoutingWorkspaceRootChangedError ||
    error instanceof SelfhostedWorkspaceRootChangedError ||
    error instanceof ChannelAFileSystemRouteChangedError
  )
    return new ApiHttpError(409, {
      code: "conflict",
      message: error.message,
      retryable: true,
    });
  if (error instanceof SandboxProviderReadLockUnavailableError)
    return new HTTPException(503, { message: error.message });
  // Without the caller's read/write kind, answer as for a mutation: never
  // invite an automatic repeat of work that may have run.
  if (error instanceof SandboxDirectOperationAbandonedError)
    return directOperationAbandonedHttpError(error, false);
  if (error instanceof SandboxImageConflictError || error instanceof SandboxRigConflictError)
    return new ApiHttpError(409, {
      code: "conflict",
      message: "sandbox runtime changed while this session still has active operations; retry",
      retryable: true,
    });
  if (error instanceof SelfhostedControlError && error.agentOffline)
    return new HTTPException(409, { message: error.message, cause: error });
  if (error instanceof SelfhostedControlError && error.payloadTooLarge) {
    const outbound = error.detail.direction === "request";
    // Project only the bounded direction. Native free-form diagnostics can
    // contain file contents or private paths. A large reply is not evidence
    // that the operation failed before execution, and must not invite replay.
    return new ApiHttpError(outbound ? 413 : 502, {
      code: "limit_exceeded",
      message: outbound
        ? "The request exceeds the connected machine's per-message size limit. Large file content requires a machine that supports bounded file transfers."
        : "The connected machine's reply exceeds its per-message size limit. The operation may have completed; inspect its result before repeating it. Read large files in bounded ranges.",
      retryable: false,
      details: {
        code: "machine_transport_payload_too_large",
        direction: outbound ? "request" : "response",
      },
    });
  }
  if (error instanceof ChannelAUnavailableError)
    return new HTTPException(503, { message: error.message });
  if (error instanceof SynchronousCommandOutcomeUnknownError)
    return new HTTPException(409, { message: error.message });
  if (error instanceof ChannelAValidationError)
    return new HTTPException(400, { message: error.message });
  if (error instanceof ChannelANotFoundError)
    return new HTTPException(404, { message: error.message });
  if (error instanceof ChannelAConflictError)
    return new HTTPException(409, { message: error.message });
  if (error instanceof ChannelAUnsupportedError)
    return new HTTPException(409, { message: error.message });
  const authorityFence = workspaceMutationAuthorityFenceCode(error);
  // A revoked grant is an authorization outcome, not a server fault; an
  // unattributed pre-0277 writer is a conflict the caller resolves by starting
  // fresh work. Both must be visible instead of surfacing as a 500.
  if (authorityFence === "authority_revoked")
    return new HTTPException(403, { message: (error as Error).message });
  if (authorityFence === "authority_unattributed")
    return new HTTPException(409, { message: (error as Error).message });
  return error;
}

/** Structural check: the fence type lives in `@opengeni/db` and is raised deep
 * inside admission, so match it the same way the worker does. */
function workspaceMutationAuthorityFenceCode(error: unknown): string | null {
  if (
    !(error instanceof Error) ||
    (error.name !== "SandboxWorkspaceMutationFencedError" &&
      error.name !== "SandboxRetainedProcessPromotionFencedError")
  ) {
    return null;
  }
  const code = (error as Error & { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

export function isChannelARequestCancellation(error: unknown, waitSignal?: AbortSignal): boolean {
  if (waitSignal?.aborted !== true) return false;
  const isSignalReason = waitSignal.reason !== undefined && error === waitSignal.reason;
  const isAbortError =
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError");
  return isSignalReason || isAbortError;
}

/** Structural classification only: exact provider exception text, codes, URLs,
 * and identifiers never cross the telemetry boundary. */
export function channelAOperationFailureDiagnostic(
  error: unknown,
  waitSignal?: AbortSignal,
): ChannelAOperationFailureDiagnostic {
  if (isChannelARequestCancellation(error, waitSignal)) {
    return {
      reason: "request_cancelled",
      status: 499,
      errorCode: "sandbox_channel_a_cancelled",
    };
  }
  if (error instanceof RoutingMutationOutputRejectedError) {
    return {
      reason: "request_rejected",
      status: error.reasonCode === "authority_revoked" ? 403 : 409,
      errorCode: "sandbox_channel_a_operation_failed",
    };
  }
  // Compute admission refusals (insufficient credits as 402, the organization's
  // running-box limit as 403 or 429) are deliberate answers, not server faults.
  // Report the status the route returns so the log and metric match the response.
  if (
    error instanceof SandboxPaidComputeAdmissionError ||
    error instanceof SandboxOrganizationBoxLimitError
  ) {
    const mapped = mapChannelAError(error, waitSignal);
    return {
      reason: "request_rejected",
      status: mapped instanceof HTTPException ? mapped.status : 500,
      errorCode: "sandbox_channel_a_operation_failed",
    };
  }
  if (error instanceof SandboxProviderReadLockUnavailableError) {
    return {
      reason: "provider_read_busy",
      status: 503,
      errorCode: "sandbox_channel_a_provider_busy",
    };
  }
  if (error instanceof SelfhostedControlError && error.payloadTooLarge) {
    return {
      reason: error.detail.direction === "request" ? "request_rejected" : "provider_unavailable",
      status: error.detail.direction === "request" ? 413 : 502,
      errorCode: "sandbox_channel_a_operation_failed",
    };
  }
  if (error instanceof SandboxImageConflictError || error instanceof SandboxRigConflictError) {
    return {
      reason: "lifecycle_conflict",
      status: 409,
      errorCode: "sandbox_channel_a_lifecycle_conflict",
    };
  }
  if (error instanceof ChannelAUnavailableError || error instanceof BrowserControlTransportError) {
    return {
      reason: "provider_unavailable",
      status: 503,
      errorCode: "sandbox_channel_a_provider_unavailable",
    };
  }
  if (error instanceof SandboxDirectOperationAbandonedError) {
    // A deadline on a healthy provider is no provider outage.
    return error.reason === "deadline"
      ? {
          reason: "operation_deadline",
          status: 503,
          errorCode: "sandbox_channel_a_operation_deadline",
        }
      : {
          reason: "provider_unavailable",
          status: 503,
          errorCode: "sandbox_channel_a_provider_unavailable",
        };
  }
  if (
    error instanceof SandboxResumeIdentityMismatchError ||
    error instanceof SandboxResumeIdentityUnavailableError ||
    error instanceof RoutingActiveRouteChangedError ||
    error instanceof RoutingWorkspaceRootChangedError ||
    error instanceof SelfhostedWorkspaceRootChangedError ||
    error instanceof ChannelAFileSystemRouteChangedError ||
    (error instanceof HTTPException && error.status === 409)
  ) {
    return {
      reason: "lifecycle_conflict",
      status: 409,
      errorCode: "sandbox_channel_a_lifecycle_conflict",
    };
  }
  if (
    error instanceof ChannelAValidationError ||
    error instanceof ChannelANotFoundError ||
    error instanceof ChannelAConflictError ||
    error instanceof ChannelAUnsupportedError
  ) {
    const mapped = mapChannelAError(error, waitSignal);
    return {
      reason: "request_rejected",
      status: mapped instanceof HTTPException ? mapped.status : 500,
      errorCode: "sandbox_channel_a_operation_failed",
    };
  }
  if (error instanceof HTTPException) {
    return {
      reason: error.status >= 500 ? "unexpected" : "request_rejected",
      status: error.status,
      errorCode: "sandbox_channel_a_operation_failed",
    };
  }
  // A browser or computer controller that refuses a request (a stale target,
  // an ended session) answers with its own 4xx, and the route returns exactly
  // that status. Count it as the rejection it is, not as an unexpected 500.
  if (error instanceof BrowserControlRequestError) {
    return {
      reason: error.status >= 500 ? "unexpected" : "request_rejected",
      status: error.status,
      errorCode: "sandbox_channel_a_operation_failed",
    };
  }
  // An authority fence is a deliberate rejection, not a fault: keep it out of
  // the unexpected-failure signal that operators page on.
  const authorityFence = workspaceMutationAuthorityFenceCode(error);
  if (authorityFence === "authority_revoked" || authorityFence === "authority_unattributed") {
    return {
      reason: "request_rejected",
      status: authorityFence === "authority_revoked" ? 403 : 409,
      errorCode: "sandbox_channel_a_operation_failed",
    };
  }
  return {
    reason: "unexpected",
    status: 500,
    errorCode: "sandbox_channel_a_operation_failed",
  };
}

/** Exported for the telemetry contract tests; not a route surface. */
export function observeChannelAOperationFailure(
  services: ChannelAServices,
  input: {
    workspaceId: string;
    sandboxGroupId: string;
    backend: string;
    machineControllerFailures?: WeakSet<Error>;
    operation: string;
    durationMs: number;
    error: unknown;
    waitSignal?: AbortSignal | undefined;
  },
): void {
  if (!services.observability) return;
  // A writer with no recorded authority is a compatibility lane, not a fault:
  // count the lane itself so an operator can see whether it is still live,
  // separately from the structural failure signal operators page on below.
  // Lane name only - never the workspace, sandbox group, backend, or operation.
  if (workspaceMutationAuthorityFenceCode(input.error) === "authority_unattributed") {
    recordTenancyCompatibilityLaneUse(services.observability, "workspace_writer_unattributed");
  }
  const diagnostic = channelAOperationFailureDiagnostic(input.error, input.waitSignal);
  // The opaque key still identifies the holder's home group, not a machine.
  const backend =
    input.error instanceof Error && input.machineControllerFailures?.has(input.error)
      ? "selfhosted"
      : input.backend;
  const attributes = {
    sandboxLeaseKey: sandboxLeaseTelemetryKey(input.workspaceId, input.sandboxGroupId),
    backend,
    op: input.operation,
    outcome: "failed",
    reason: diagnostic.reason,
    status: diagnostic.status,
    durationMs: Math.max(0, Math.round(input.durationMs)),
    errorClass: "SandboxChannelAOperationError",
    errorCode: diagnostic.errorCode,
    origin: "api",
    // Which component refused it (controller, machine, database), as reviewed
    // closed values only; "unexpected" alone cannot be diagnosed after the fact.
    ...errorCauseAttributes(input.error),
  } as const;
  try {
    services.observability.incrementCounter({
      name: "opengeni_channel_a_operation_failures_total",
      help: "Channel-A failures by bounded operation and structural reason.",
      labels: {
        backend,
        op: input.operation,
        reason: diagnostic.reason,
        status: String(diagnostic.status),
      },
    });
  } catch {
    // Metrics can never alter request or lease settlement.
  }
  try {
    if (diagnostic.reason === "request_cancelled") {
      services.observability.info("Channel-A request cancelled", attributes);
    } else if (diagnostic.reason === "request_rejected") {
      services.observability.debug("Channel-A request rejected", attributes);
    } else {
      services.observability.warn("Channel-A operation failed", attributes);
    }
  } catch {
    // Logs can never alter request or lease settlement.
  }
}
