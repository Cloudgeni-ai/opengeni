import { FIRST_PARTY_MCP_TOOL_NAMES } from "@opengeni/contracts";
import type { ProviderAccountRefusal } from "@opengeni/observability";
import type { SandboxSetupOperationObservation } from "./sandbox/operation-purpose";

export const MCP_TOOL_CALL_OUTCOMES = [
  "success",
  "provider_declared_error",
  // The tool refused the call as designed and did nothing: the caller's
  // arguments, or the current state, do not allow it. Not a tool or provider
  // failure.
  "rejected",
  "auth_needed",
  "outcome_uncertain",
  "timeout",
  "cancelled",
  "thrown_transport_error",
  "thrown_protocol_error",
] as const;

export type McpToolCallOutcome = (typeof MCP_TOOL_CALL_OUTCOMES)[number];

/**
 * Fixed `tool` label for every MCP tool call that is not a first-party Opengeni
 * catalog tool: workspace, connector, API-integration, and Codex Apps tools are
 * user- or provider-defined names, so they share one bucket instead of becoming
 * unbounded metric series.
 */
export const MCP_TOOL_METRIC_EXTERNAL_LABEL = "external";

/**
 * Closed set of tool names that may appear as a metric label: the first-party
 * `opengeni`/`docs` catalog plus the dedicated `files` server tool.
 */
const MCP_TOOL_METRIC_FIRST_PARTY_NAMES: ReadonlySet<string> = new Set<string>([
  ...FIRST_PARTY_MCP_TOOL_NAMES,
  "files_get_download_url",
]);

/**
 * Bounded-cardinality `tool` label for one MCP tool call. A name is kept only
 * when the call went to a verified first-party server and the name is in the
 * fixed first-party catalog; everything else collapses to `external`.
 */
export function mcpToolMetricLabel(input: { firstParty: boolean; toolName: string }): string {
  return input.firstParty && MCP_TOOL_METRIC_FIRST_PARTY_NAMES.has(input.toolName)
    ? input.toolName
    : MCP_TOOL_METRIC_EXTERNAL_LABEL;
}

/** True only for a value `mcpToolMetricLabel` can return. */
export function isMcpToolMetricLabel(value: unknown): value is string {
  return (
    value === MCP_TOOL_METRIC_EXTERNAL_LABEL ||
    (typeof value === "string" && MCP_TOOL_METRIC_FIRST_PARTY_NAMES.has(value))
  );
}

/**
 * How widely tool calls fail, without naming a chat or a server. Every chat
 * hashes to one of a fixed number of groups, the same one on every worker, so
 * an alert can ask whether failures reach beyond a single group: one chat in
 * a loop never can, however many calls it makes. Servers hash to fixed groups
 * too, so an outage of one little-used server shows beside busy healthy ones.
 * Opengeni's own server, which every chat uses, has a group to itself.
 */
export const MCP_TOOL_CHAT_GROUP_COUNT = 16;
export const MCP_TOOL_EXTERNAL_SERVER_GROUP_COUNT = 16;
export const MCP_TOOL_FIRST_PARTY_SERVER_GROUP = "opengeni";

const groupNumber = (index: number) => String(index).padStart(2, "0");
export const MCP_TOOL_CHAT_GROUPS: readonly string[] = Array.from(
  { length: MCP_TOOL_CHAT_GROUP_COUNT },
  (_, index) => groupNumber(index),
);
export const MCP_TOOL_SERVER_GROUPS: readonly string[] = [
  MCP_TOOL_FIRST_PARTY_SERVER_GROUP,
  ...Array.from(
    { length: MCP_TOOL_EXTERNAL_SERVER_GROUP_COUNT },
    (_, index) => `external-${groupNumber(index)}`,
  ),
];

/** The two groups one tool call is counted under. */
export type McpToolCallGroups = { server: string; chat: string };

/** FNV-1a: stable across processes and releases, which is all a group needs. */
function stableGroup(value: string, groups: number): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash = Math.imul(hash ^ value.charCodeAt(index), 0x01000193) >>> 0;
  }
  return groupNumber(hash % groups);
}

/**
 * The groups of a chat's calls to one server. A server is its host, so every
 * workspace's connection to the same vendor counts as one server; a server
 * without a URL is its registry id.
 */
export function mcpToolCallGroups(input: {
  sessionId: string;
  firstParty: boolean;
  serverId: string;
  url?: string | undefined;
}): McpToolCallGroups {
  const host = input.url && URL.canParse(input.url) ? new URL(input.url).host : "";
  return {
    server: input.firstParty
      ? MCP_TOOL_FIRST_PARTY_SERVER_GROUP
      : `external-${stableGroup(host || input.serverId, MCP_TOOL_EXTERNAL_SERVER_GROUP_COUNT)}`,
    chat: stableGroup(input.sessionId, MCP_TOOL_CHAT_GROUP_COUNT),
  };
}

/**
 * - `ok`: the call worked.
 * - `server_fault`: the server didn't answer, or answered that it is failing.
 * - `tool_error`: the call failed and nothing says why, so it may be the
 *   server or the request.
 * - `auth_needed`: the account has to be connected again.
 */
export const MCP_TOOL_CALL_GROUP_RESULTS = [
  "ok",
  "server_fault",
  "tool_error",
  "auth_needed",
] as const;
export type McpToolCallGroupResult = (typeof MCP_TOOL_CALL_GROUP_RESULTS)[number];

/** What a failed call's typed error says about the cause. Never its text. */
export type McpToolFailureCause = { status?: number; code?: string };

/** The server is up and refused what this call asked for. */
const REQUEST_FAULT_STATUSES: ReadonlySet<number> = new Set([400, 404, 410, 422]);
const REQUEST_FAULT_CODES: ReadonlySet<string> = new Set([
  "invalid_input",
  "not_found",
  "parameter_invalid",
  "path_parameter_missing",
]);
const AUTH_CODES: ReadonlySet<string> = new Set([
  "authentication_required",
  "connection_auth_needed",
]);
const SERVER_FAULT_CODES: ReadonlySet<string> = new Set([
  "provider_unavailable",
  "request_failed",
  "request_timeout",
]);
const SERVER_FAULT_OUTCOMES: ReadonlySet<McpToolCallOutcome> = new Set([
  "timeout",
  "outcome_uncertain",
  "thrown_transport_error",
]);

/**
 * What a call says about its server, or null when it says nothing: a refusal,
 * a cancellation, or a tool answering that the request was wrong or asked for
 * something that doesn't exist.
 */
export function mcpToolCallGroupResult(
  outcome: McpToolCallOutcome,
  cause: McpToolFailureCause = {},
): McpToolCallGroupResult | null {
  if (outcome === "success") return "ok";
  if (outcome === "rejected" || outcome === "cancelled") return null;
  if (outcome === "auth_needed") return "auth_needed";
  const { status, code } = cause;
  if (status !== undefined) {
    if (status === 401) return "auth_needed";
    if (status >= 500) return "server_fault";
    // The same status on the request to the MCP server itself can mean that its
    // address is gone, so only a tool's own answer counts as "asked wrongly".
    return outcome === "provider_declared_error" && REQUEST_FAULT_STATUSES.has(status)
      ? null
      : "tool_error";
  }
  if (code !== undefined && outcome === "provider_declared_error") {
    if (REQUEST_FAULT_CODES.has(code)) return null;
    if (AUTH_CODES.has(code)) return "auth_needed";
    if (SERVER_FAULT_CODES.has(code)) return "server_fault";
  }
  return SERVER_FAULT_OUTCOMES.has(outcome) ? "server_fault" : "tool_error";
}

export const MCP_LIFECYCLE_PHASES = ["connect", "close"] as const;
export const MCP_LIFECYCLE_POLICIES = ["strict", "best_effort"] as const;
/**
 * Who runs an MCP server, for operational attribution only (never an
 * authorization decision). `platform`: Opengeni's own first-party servers,
 * in-process bridges and local servers, servers reached through our connection
 * broker, and servers the deployment operator configured. `customer`: a remote
 * server a customer attached by its URL (a session's API `mcpServers`, a
 * workspace, organization or plugin connector) without our connection broker
 * in its path, so its outages are not Opengeni's. Anything unknown counts as
 * `platform`, so our own alerts never go blind.
 */
export const MCP_SERVER_ORIGINS = ["platform", "customer"] as const;
export type McpServerOrigin = (typeof MCP_SERVER_ORIGINS)[number];
/** The closed origin label for an untrusted value; anything else is `platform`. */
export function mcpServerOriginLabel(value: unknown): McpServerOrigin {
  return value === "customer" ? "customer" : "platform";
}
/**
 * `auth_needed`: the connection broker refused setup a credential (sign-in
 * expired or revoked, account not usable for this turn), so the connect never
 * reached the server with a credential. The person already sees that the
 * account needs attention; operators should not read it as the server failing.
 *
 * `cancelled`: the owner of the setup (a turn's cancellation, or the caller's
 * request) gave it up before the connect finished, so how the connect then
 * ended says nothing about the server. A connect timeout is not a
 * cancellation: it stays `failed`.
 */
export const MCP_LIFECYCLE_OUTCOMES = [
  "completed",
  "failed",
  "refused_by_policy",
  "auth_needed",
  "cancelled",
] as const;

/**
 * Closed outcomes of one fresh-box command-readiness replacement decision:
 * the replacement became ready, it also missed readiness, it failed for another
 * typed reason, cancellation won the pause or the replacement, or the turn
 * attempt had already spent its single replacement.
 */
export const SANDBOX_READINESS_REPLACEMENT_OUTCOMES = [
  "replaced",
  "failed_again",
  "replacement_failed",
  "cancelled",
  "budget_spent",
] as const;

export type SandboxReadinessReplacementOutcome =
  (typeof SANDBOX_READINESS_REPLACEMENT_OUTCOMES)[number];

/**
 * Closed reasons a due warm workspace checkpoint did not start. A capture that
 * is merely not due yet (the interval throttle) or whose archive already covers
 * the current generation is normal and never reported.
 */
export const WORKSPACE_CAPTURE_SKIP_REASONS = [
  "no_persist_primitive",
  "lease_not_warm",
  "capture_policy",
  "lease_fenced",
  "attempt_fenced",
  "reaper_held",
  "capture_in_progress",
  "holder_in_progress",
  "mutation_in_progress",
] as const;

export type WorkspaceCaptureSkipReason = (typeof WORKSPACE_CAPTURE_SKIP_REASONS)[number];

/** Why workspace archive bytes moved to or from object storage. */
export const WORKSPACE_ARCHIVE_TRANSFER_PURPOSES = [
  "upload",
  "upload_readback",
  "reuse_verify",
  "restore",
] as const;

export type WorkspaceArchiveTransferPurpose = (typeof WORKSPACE_ARCHIVE_TRANSFER_PURPOSES)[number];

export type McpLifecyclePhase = (typeof MCP_LIFECYCLE_PHASES)[number];
export type McpLifecyclePolicy = (typeof MCP_LIFECYCLE_POLICIES)[number];
export type McpLifecycleOutcome = (typeof MCP_LIFECYCLE_OUTCOMES)[number];

export type RuntimeMetricsHooks = {
  /**
   * One platform setup operation on a raw provider session (lifecycle hooks,
   * run credentials, file resources, repository skill discovery). Operations
   * outside a setup purpose scope are measured by the routed veneer instead.
   */
  onSandboxSetupOperation?: (input: SandboxSetupOperationObservation) => void;
  onModelCall?: (input: {
    provider: string;
    outcome: "completed" | "failed";
    durationSeconds: number;
    httpStatus?: number;
    /** Closed provider-account refusal read from the response body; attribution only. */
    providerAccountRefusal?: ProviderAccountRefusal;
    /** The request never got an HTTP answer from the endpoint: connection,
     * DNS, TLS or timeout failure reaching its URL. Attribution only. */
    transportFailure?: true;
  }) => void;
  /**
   * A provider's 400 invalid-request answer to a model call, by the request
   * path it names (indices collapsed) and its error code. Monitoring only.
   */
  onModelInvalidRequest?: (input: { provider: string; path: string; code: string }) => void;
  onSandboxCreate?: (input: {
    backend: string;
    imageSource: "logical" | "provider_immutable";
    outcome: "completed" | "failed";
    durationSeconds: number;
  }) => void;
  onSandboxWarmingTimeout?: (input: {
    backend: string;
    stage: "exec_readiness" | "sibling_warming";
  }) => void;
  /**
   * One fresh-box readiness replacement decision. The first readiness miss is
   * still counted by `onSandboxWarmingTimeout`; this hook says whether the
   * single per-turn-attempt replacement happened and whether it worked.
   */
  onSandboxReadinessReplacement?: (input: {
    backend: string;
    outcome: SandboxReadinessReplacementOutcome;
  }) => void;
  onSandboxProviderApiThrottle?: (input: {
    backend: string;
    operation: "create" | "renew";
  }) => void;
  onSandboxTtlRenewal?: (input: { backend: string; outcome: "completed" | "failed" }) => void;
  onWorkspaceArchiveObject?: (input: {
    outcome: "put" | "put_failed" | "deleted_unpublished";
    backend: string;
  }) => void;
  /**
   * Workspace archive bytes moved to or from object storage by one operation:
   * `upload` sent, `upload_readback` read back to verify an upload,
   * `reuse_verify` read to prove an existing object for an unchanged
   * workspace (zero once its verified version is recorded), `restore` read to
   * restore a box. `backend` is the object-storage backend.
   */
  onWorkspaceArchiveTransfer?: (input: {
    backend: string;
    purpose: WorkspaceArchiveTransferPurpose;
    bytes: number;
  }) => void;
  /**
   * Bytes one drain or warm checkpoint capture moved, once it published or
   * failed to publish: read from the box into a local copy, written to object
   * storage, and read from object storage. `backend` is the sandbox backend.
   */
  onWorkspaceCaptureTransfer?: (input: {
    backend: string;
    operation: "drain" | "checkpoint";
    sourceReadBytes: number;
    storageWriteBytes: number;
    storageReadBytes: number;
  }) => void;
  /** Physical capture plus publication; emitted at settlement, not caller timeout. */
  onWorkspaceCapture?: (input: {
    backend: string;
    outcome: "completed" | "failed";
    durationSeconds: number;
  }) => void;
  /** A due warm checkpoint that could not start; see WORKSPACE_CAPTURE_SKIP_REASONS. */
  onWorkspaceCaptureSkipped?: (input: {
    backend: string;
    reason: WorkspaceCaptureSkipReason;
  }) => void;
  /**
   * One physical MCP tools/call invocation. `tool` is the bounded
   * `mcpToolMetricLabel` value (a first-party catalog name or `external`); server,
   * raw user-defined tool, tenant, request, and error-content labels stay excluded.
   */
  onMcpToolCall?: (input: {
    outcome: McpToolCallOutcome;
    tool: string;
    durationSeconds: number;
    /** Who runs the server; absent from older callers, which means `platform`. */
    origin?: McpServerOrigin;
    /**
     * What the call says about its server, by fixed hashed groups of the chat and
     * server. Absent when it says nothing, and outside a chat's turn.
     */
    group?: McpToolCallGroups & { result: McpToolCallGroupResult };
  }) => void;
  /**
   * One physical MCP connection lifecycle operation. Labels stay structural:
   * no server, tenant, request, URL, or error-content dimensions are admitted;
   * `origin` is the closed two-value MCP_SERVER_ORIGINS set.
   */
  onMcpLifecycle?: (input: {
    phase: McpLifecyclePhase;
    policy: McpLifecyclePolicy;
    outcome: McpLifecycleOutcome;
    durationSeconds: number;
    /** Who runs the server; absent from older callers, which means `platform`. */
    origin?: McpServerOrigin;
  }) => void;
  /**
   * One completed Connected Machine (selfhosted) control op — the out-of-band
   * telemetry twin of the in-band fault rendering. `code` is the typed wire-code
   * NAME on a failure (bounded label cardinality); `healed` marks a success that
   * only landed after ≥1 retry (the leading indicator of the next unhealed fault);
   * `replyBytes` is set only on a payload-wall fault. Wired from the runtime's
   * `SelfhostedOpObserver` seam.
   * `infrastructure` marks a failure whose fault class is an infrastructure fault
   * (machine offline, draining, stream, protocol, …) rather than an answer to what
   * the caller asked (a missing path, a consent gate, a fence). Absent on success.
   */
  onSandboxOp?: (input: {
    backend: string;
    op: string;
    outcome: "ok" | "failed";
    code?: string;
    infrastructure?: boolean;
    healed: boolean;
    retries: number;
    durationSeconds: number;
    replyBytes?: number;
  }) => void;
};
