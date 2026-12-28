import { IntegrationInvocationError } from "@opengeni/capabilities";
import {
  type AttemptToolResult as AttemptToolResultValue,
  FIRST_PARTY_TOOL_ARGUMENT_REJECTED_META_KEY,
} from "@opengeni/contracts";
import {
  MCP_MAX_TOOL_RESULT_BYTES,
  type McpRequestReplayInfo,
  assertMcpPayloadWithinBytes,
  mcpJsonRpcErrorPayloadForRequest,
} from "../mcp-network";
import type { McpToolCallOutcome, McpToolFailureCause } from "../metrics";
import { MCP_AUTH_NEEDED_ERROR } from "./auth-needed";
import {
  exactErrorMessage,
  inspectMcpTransportError,
  isMcpRequestNotSentError,
  isMcpRequestTimeoutError,
  isMcpTransportConnectivityError,
} from "./transport-errors";

export const MCP_TOOL_OUTCOME_UNCERTAIN_ERROR = {
  code: 40_102,
  message:
    "Tool outcome uncertain after provider submission. The platform did not replay this call. Do not retry automatically; verify provider state before any new attempt.",
} as const;

type McpOutcomeUncertainProviderFailure = {
  status: number;
  statusText: string;
  body: string;
};

export function mcpOutcomeUncertainResponse(
  request: McpRequestReplayInfo,
  providerFailure: McpOutcomeUncertainProviderFailure,
): Response {
  return new Response(
    JSON.stringify(
      mcpJsonRpcErrorPayloadForRequest(request, {
        ...MCP_TOOL_OUTCOME_UNCERTAIN_ERROR,
        data: { providerFailure },
      }),
    ),
    {
      status: 200,
      headers: { "content-type": "application/json" },
    },
  );
}

/**
 * The typed error of a tool call that needs its connection signed in again:
 * nothing reached the provider, so hosts such as a Site frame can offer
 * Reconnect and run it again.
 */
export function connectionAuthNeededError(message: string) {
  return {
    error: {
      code: "connection_auth_needed",
      message,
      retryable: false,
      outcomeUnknown: false,
    },
  };
}

export function isAuthNeededMcpError(error: unknown): boolean {
  try {
    if (!(error instanceof Error)) {
      return false;
    }
    const code = (error as { code?: unknown }).code;
    if (code !== MCP_AUTH_NEEDED_ERROR.code) {
      return false;
    }
    const message = error.message;
    return (
      message === MCP_AUTH_NEEDED_ERROR.message ||
      message === `MCP error ${MCP_AUTH_NEEDED_ERROR.code}: ${MCP_AUTH_NEEDED_ERROR.message}`
    );
  } catch {
    // Typed error recognition is observational. A hostile getter/proxy must
    // fall through to the ordinary exact-failure path, never replace it.
    return false;
  }
}

export function isToolOutcomeUncertainMcpError(error: unknown): boolean {
  try {
    return (
      error instanceof Error &&
      (error as { code?: unknown }).code === MCP_TOOL_OUTCOME_UNCERTAIN_ERROR.code
    );
  } catch {
    // Typed error recognition is observational. Preserve the source failure.
    return false;
  }
}

export function isIntegrationInvocationOutcomeUnknownError(error: unknown): boolean {
  try {
    return error instanceof IntegrationInvocationError && error.outcome === "unknown";
  } catch {
    // Typed error recognition is observational. Preserve the source failure.
    return false;
  }
}

/**
 * A generated OpenAPI/GraphQL integration call that failed with a known
 * outcome (rejected before or by the provider, nothing left half-done): a
 * provider redirect, a missing parameter, an expired authorization. It is an
 * ordinary tool error the model can act on, not an unavailable tool.
 */
export function recoverableIntegrationFailure(
  error: unknown,
): { code: string; message: string; status?: number; retryable: boolean } | undefined {
  try {
    if (!(error instanceof IntegrationInvocationError)) return undefined;
    if (error.outcome !== "failed" && error.outcome !== "not_started") return undefined;
    return {
      code: error.code,
      message: error.message,
      ...(typeof error.status === "number" ? { status: error.status } : {}),
      retryable: error.retryable,
    };
  } catch {
    // Typed error recognition is observational. Preserve the source failure.
    return undefined;
  }
}

const mcpCallsNotRun = new WeakSet<object>();

/** Remembers that this failed call was refused without running the tool. */
export function markMcpCallNotRun(error: unknown): void {
  if (typeof error === "object" && error !== null) mcpCallsNotRun.add(error);
}

/**
 * Whether a tool may have run although its call failed with this error. Only a
 * request that never left and a call that was refused are known not to have.
 */
export function mcpCallMayHaveRun(error: unknown): boolean {
  if (typeof error === "object" && error !== null && mcpCallsNotRun.has(error)) return false;
  return !isMcpRequestNotSentError(error);
}

export function mcpToolOutcomeUncertainContent(
  error: unknown,
): Array<{ type: "text"; text: string }> {
  let body: unknown;
  try {
    const data =
      error && typeof error === "object" ? (error as { data?: unknown }).data : undefined;
    const providerFailure =
      data && typeof data === "object"
        ? (data as { providerFailure?: unknown }).providerFailure
        : undefined;
    body =
      providerFailure && typeof providerFailure === "object"
        ? (providerFailure as { body?: unknown }).body
        : undefined;
  } catch {
    // The fixed uncertain-outcome guidance remains sufficient when optional
    // provider detail cannot be projected safely.
  }
  return [
    ...(typeof body === "string" ? [{ type: "text" as const, text: body }] : []),
    { type: "text", text: MCP_TOOL_OUTCOME_UNCERTAIN_ERROR.message },
  ];
}

// Preserve the exact source diagnostic as one independent content item when it
// is safely readable. Hostile getters/proxies receive a fixed content-free
// fallback so best-effort isolation cannot be turned into a new thrown error.
// The second item is Opengeni guidance and never mutates the source failure.
export function mcpToolUnavailableContent(error: unknown): Array<{ type: "text"; text: string }> {
  return [
    { type: "text", text: exactErrorMessage(error) },
    {
      type: "text",
      text: "This tool is unavailable for the rest of this turn. Do not retry it — continue without it or use another approach.",
    },
  ];
}

export function mcpContentAsResult(content: unknown): Record<string, unknown> {
  if (!Array.isArray(content)) {
    throw new Error("MCP tool returned non-array content");
  }
  const metadata = content as unknown as {
    _meta?: unknown;
    structuredContent?: unknown;
    isError?: unknown;
  };
  return {
    content: [...content],
    ...(metadata._meta === undefined ? {} : { _meta: metadata._meta }),
    ...(metadata.structuredContent === undefined
      ? {}
      : { structuredContent: metadata.structuredContent }),
    ...(metadata.isError === undefined ? {} : { isError: metadata.isError }),
  };
}

export function boundedMcpToolResult(result: AttemptToolResultValue): AttemptToolResultValue {
  assertMcpPayloadWithinBytes(result, MCP_MAX_TOOL_RESULT_BYTES, "MCP tool result");
  return result;
}

/** Preserve the existing first-party result projection; do not strip external metadata. */
export function stripFirstPartyArgumentRejection(
  result: AttemptToolResultValue,
): AttemptToolResultValue {
  const meta = result._meta;
  if (!meta || !Object.hasOwn(meta, FIRST_PARTY_TOOL_ARGUMENT_REJECTED_META_KEY)) {
    return result;
  }
  const { [FIRST_PARTY_TOOL_ARGUMENT_REJECTED_META_KEY]: _mark, ...rest } = meta;
  const { _meta: _removed, ...withoutMeta } = result;
  return Object.keys(rest).length > 0 ? { ...withoutMeta, _meta: rest } : withoutMeta;
}

export function hasMcpArgumentRejectionMark({ _meta: meta }: AttemptToolResultValue): boolean {
  return (
    !!meta &&
    Object.hasOwn(meta, FIRST_PARTY_TOOL_ARGUMENT_REJECTED_META_KEY) &&
    meta[FIRST_PARTY_TOOL_ARGUMENT_REJECTED_META_KEY] === true
  );
}

const record = (value: unknown) =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;

const isHttpStatus = (value: unknown): value is number =>
  typeof value === "number" && value >= 100 && value <= 599;

/**
 * The cause an error result names in `structuredContent.error`. Connectors
 * give an HTTP `status`, a `code`, or, as Google does, the status as the code.
 */
export function mcpToolResultFailureCause(result: AttemptToolResultValue): McpToolFailureCause {
  const error = record(record(result.structuredContent)?.error);
  const status = [error?.status, error?.code].find(isHttpStatus);
  return {
    ...(status === undefined ? {} : { status }),
    ...(typeof error?.code === "string" ? { code: error.code } : {}),
  };
}

/** The HTTP status or integration code behind a call that threw. */
export function mcpThrownFailureCause(error: unknown): McpToolFailureCause {
  try {
    const uncertain = record(record(record(error)?.data)?.providerFailure)?.status;
    // The MCP SDK gives the HTTP status of a failed request as the code.
    const status = isHttpStatus(uncertain)
      ? uncertain
      : inspectMcpTransportError(error).statuses[0];
    return {
      ...(status === undefined ? {} : { status }),
      ...(error instanceof IntegrationInvocationError ? { code: error.code } : {}),
    };
  } catch {
    // Strictly observational, as in mcpThrownToolCallOutcome.
    return {};
  }
}

export function mcpThrownToolCallOutcome(
  error: unknown,
  wireInvalidParams: boolean,
  signal?: AbortSignal,
): McpToolCallOutcome {
  try {
    if (wireInvalidParams && signal?.aborted !== true) return "rejected";
    // The MCP SDK owns a precise timeout marker; check it before cancellation
    // because a timeout implementation may also abort its underlying request.
    if (isMcpRequestTimeoutError(error)) return "timeout";
    if (signal?.aborted === true || (error instanceof Error && error.name === "AbortError")) {
      return "cancelled";
    }
    const inspection = inspectMcpTransportError(error);
    if (
      isMcpTransportConnectivityError(error) ||
      inspection.hasConnectionClosed ||
      inspection.hasConnectivityMarker ||
      inspection.hasConnectivityCode ||
      inspection.httpStatuses.length > 0
    ) {
      return "thrown_transport_error";
    }
  } catch {
    // Outcome metrics are strictly observational. Hostile getters/proxies must
    // never replace the exact MCP failure or weaken best-effort isolation.
  }
  return "thrown_protocol_error";
}
