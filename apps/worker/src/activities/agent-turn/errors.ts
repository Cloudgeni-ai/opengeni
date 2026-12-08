import { ClaudeSubscriptionReconnectRequired } from "@opengeni/db";
import type { ProviderAccountRefusal } from "@opengeni/observability";
import { DrizzleQueryError } from "drizzle-orm";
import { APIConnectionTimeoutError } from "openai";
import { SandboxCapabilitiesChangedError } from "./provider-dispatch-barrier";
import { findPersonalMachineAccessRequiredError } from "./machine-access";
import {
  isSandboxProcessStartFailure,
  SANDBOX_MACHINE_RESTARTING_CODE,
  SANDBOX_PROCESS_START_FAILED_CODE,
  SandboxBoxNotSavedError,
  SandboxMachineBackError,
  SandboxMachineReplacingError,
  SandboxMachineRestartingError,
  SandboxProcessStartFailedError,
  sanitizeSandboxProcessStartMessage,
  SandboxSetupAgentUnavailableError,
} from "./sandbox-setup-agent-failure";
import { heldSessionUsageReceiptsForTurn } from "./session-usage-custody";
import {
  ActiveSessionHistoryLimitExceededError,
  ApprovalRunStateLimitExceededError,
  nestedPostgresSqlState,
  databaseFailureCode,
  isRetryablePersistenceSqlState,
  safeDatabaseErrorFacts,
  isRetryableDatabaseTransportFailure,
  isSessionEventPersistenceError,
  DatabaseTransactionError,
  SandboxLeaseTransitionError,
  SandboxOrganizationBoxLimitError,
  KnowledgeLearningScopeChangedError,
  nestedErrorRecords,
  nestedPostgresMessage,
  isPersonalMachineAccessRefusal,
  type SessionEventPersistenceError,
} from "@opengeni/db";
import {
  ActiveBackendUnresolvableError,
  AnthropicProviderRejection,
  CompactionProviderResponseError,
  EmptyCompactionSummaryError,
  classifyProviderAccountRefusalError,
  compactionProviderRejection,
  describeCompactionProviderRejection,
  type CompactionProviderRejection,
  isMcpRequestTimeoutError,
  isMcpServiceUnavailableError,
  isFirstPartyMcpSetupUnavailableError,
  isMcpTransportConnectivityError,
  isModalTaskExecStartPreDispatchUnavailableError,
  isModalCommandStartOutcomeUnknownError,
  isProviderCommandObservationUnavailableError,
  ProviderCommandInputOutcomeUnknownError,
  ProviderCommandStartOutcomeUnknownError,
  isRoutingMutationOutcomeUnknownError,
  isRoutingMutationOutputRejectedError,
  RoutingWorkspaceRootChangedError,
  RoutingBackendRecoveryRequiredError,
  ResponsesStreamingTerminalError,
  classifyModelStreamIdleTimeoutError,
  SandboxMaterializationVerificationError,
  materializationVerificationDiagnostic,
  type MaterializationVerificationDiagnostic,
  PROVIDER_QUOTA_EXHAUSTED_CODE,
  type ProviderQuotaExhaustion,
  type ProviderQuotaScope,
  classifyProviderQuotaError,
  providerQuotaExhaustedMessage,
  SelfhostedWorkspaceRootChangedError,
  UNKNOWN_MODEL_FINISH_REASON_CODE,
  IncompleteChatCompletionError,
  AnthropicRequestError,
  AnthropicProtocolError,
  findAnthropicRequestSizeError,
  AnthropicSizeRecoveryExhaustedError,
  type AnthropicRequestSize,
  ToolCallError,
  findInferenceRegionRestrictedError,
  SandboxBackendNotServedError,
} from "@opengeni/runtime";
import {
  mcpTransportRequestFailureDiagnostic,
  type McpTransportRequestFailureDiagnostic,
} from "@opengeni/runtime/mcp-network";
import {
  ComputeControlError,
  isSandboxProviderCapacityError,
  isSandboxProviderError,
} from "@opengeni/runtime/sandbox";
import { ApplicationFailure, CancelledFailure } from "@temporalio/activity";
import type { ProviderErrorOutcome } from "@opengeni/subscriptions";
import { CODEX_USAGE_EXHAUSTED_PCT } from "./codex-usage-policy";
import {
  RetainedAttachmentTransportLimitError,
  RetainedAttachmentUnavailableError,
} from "../run-input";
import type { CodexAccountStatus, SafeDatabaseErrorFacts } from "@opengeni/db";
import {
  CODEX_RESPONSE_TIMEOUT_ERROR_TYPE,
  CODEX_USAGE_LIMIT_ERROR_TYPE,
  CodexReloginRequired,
  classifyCodexClientVersionRejection,
  classifyCodexEncryptedArtifactRejection,
  classifyCodexEntitlementRejection,
  classifyCodexResponseTimeoutError,
  classifyCodexUsageLimitError,
  isCodexTransportError,
} from "@opengeni/codex";
import {
  CODEX_CLIENT_VERSION_REJECTED_CODE,
  CodexPlanEntitlementError,
  codexPlanEntitlementFailurePayload,
  codexRequestRejectedFailurePayload,
} from "./codex-plan-entitlement";
import { SubscriptionCoreCodexTurnError } from "./codex-core-errors";
import {
  CodexIncludedUsageExhaustedError,
  findCodexCreditPolicyError,
} from "./codex-credit-policy";
import {
  classifyXaiSubscriptionClientOutdatedError,
  classifyXaiSubscriptionStreamingTerminalError,
  classifyXaiSubscriptionStreamIdleTimeoutError,
  isXaiSubscriptionHostedToolContinuationError,
  isXaiSubscriptionRateLimitDiagnostic,
  isXaiSubscriptionTransportError,
  XAI_SUBSCRIPTION_CLIENT_OUTDATED_CODE,
  XaiSubscriptionReloginRequired,
} from "@opengeni/xai-subscription";
import type {
  EscapedMcpTimeoutRecoveryDetail,
  PostClaimDatabaseRecoveryDetail,
  PreClaimFailureDetail,
} from "../types";
import {
  ESCAPED_MCP_TIMEOUT_RECOVERY_FAILURE_MESSAGE,
  ESCAPED_MCP_TIMEOUT_RECOVERY_FAILURE_TYPE,
  POST_CLAIM_DATABASE_RECOVERY_FAILURE_MESSAGE,
  POST_CLAIM_DATABASE_RECOVERY_FAILURE_TYPE,
  PRE_CLAIM_FAILURE_MESSAGE,
  PRE_CLAIM_FAILURE_TYPE,
} from "../types";
import {
  MandatoryHistoryPersistenceError,
  type MandatoryHistoryPersistenceStage,
} from "./quiescence";
import {
  MODEL_PROVIDER_RECOVERY_CODES,
  providerRecoveryExhaustedMessage,
  providerRecoverySubject,
  type ProviderCondition,
} from "./provider-recovery-copy";
import {
  PROVIDER_OVERLOAD_RECOVERY_CODE,
  MAX_AUTOMATIC_PROVIDER_OVERLOAD_RECOVERIES,
  PROVIDER_OVERLOAD_RECOVERY_WINDOW_MS,
  FIRST_PARTY_MCP_SETUP_UNAVAILABLE_CODE,
  FIRST_PARTY_MCP_SETUP_RETRY_MS,
  MCP_SERVICE_UNAVAILABLE_BACKOFF_MS,
  MCP_SERVICE_UNAVAILABLE_RECOVERY_CODE,
  PROVIDER_UNREACHABLE_BACKOFF_MS,
  PROVIDER_UNREACHABLE_RECOVERY_CODE,
  validProviderOverloadRecoveryDelay,
  windowedRecoveryPolicy,
} from "./provider-recovery-policy";
import { errorMessage } from "@opengeni/contracts/values";
export {
  PROVIDER_OVERLOAD_RECOVERY_CODE,
  MAX_AUTOMATIC_PROVIDER_OVERLOAD_RECOVERIES,
  PROVIDER_OVERLOAD_RECOVERY_WINDOW_MS,
  MCP_SERVICE_UNAVAILABLE_RECOVERY_CODE,
  PROVIDER_UNREACHABLE_RECOVERY_CODE,
} from "./provider-recovery-policy";

// Retryable provider connectivity/5xx failures start quickly and back off to
// this ceiling. Explicit rate limits retain the minute-granular fallback.
export const PROVIDER_BACKPRESSURE_DELAY_MS = 60_000;
export const PROVIDER_CONNECTIVITY_BACKOFF_MS = [2_000, 5_000, 15_000, 30_000, 60_000] as const;
export const MAX_AUTOMATIC_PROVIDER_RECOVERIES = PROVIDER_CONNECTIVITY_BACKOFF_MS.length;
export function providerRecoveryLimit(failureCode: unknown): number | undefined {
  if (failureCode === FIRST_PARTY_MCP_SETUP_UNAVAILABLE_CODE) return undefined;
  return windowedRecoveryPolicy(failureCode)?.maxRecoveries ?? MAX_AUTOMATIC_PROVIDER_RECOVERIES;
}
/**
 * The recovery at which a failing model socket switches to HTTP. A long
 * offline wait still switches at the usual point, not after its last retry.
 */
export function modelSocketFallbackRecoveryLimit(failureCode: unknown): number {
  if (failureCode === PROVIDER_UNREACHABLE_RECOVERY_CODE) return MAX_AUTOMATIC_PROVIDER_RECOVERIES;
  return providerRecoveryLimit(failureCode) ?? Infinity;
}
/**
 * Minimum wait per rate-limited recovery. Providers such as Azure OpenAI often
 * answer a per-minute token limit with a `retry-after` of about a second, which
 * alone would spend every automatic recovery before the window resets.
 */
export const PROVIDER_RATE_LIMIT_BACKOFF_MS = [10_000, 20_000, 40_000, 60_000, 120_000] as const;
/** Positive-only spread: never shorten the provider's minimum delay. */
export function providerRecoveryJitterMs(delayMs: number, sample: number): number {
  const bounded = Number.isFinite(sample) ? Math.max(0, Math.min(sample, 1)) : 0;
  return Math.floor(Math.min(5_000, delayMs * 0.2) * bounded);
}
export const POST_COMPACTION_CONTINUATION_EMPTY_CODE = "post_compaction_continuation_empty";
export const RETAINED_ATTACHMENT_UNAVAILABLE_CODE = "retained_attachment_unavailable";
/** No sandbox host can take a new or woken sandbox right now. */
export const SANDBOX_CAPACITY_UNAVAILABLE_CODE = "sandbox_capacity_unavailable";
/** Any other failure answered by (or reaching) the sandbox control service. */
export const SANDBOX_SERVICE_UNAVAILABLE_CODE = "sandbox_service_unavailable";
/** The sandbox control service refused the request (configuration, auth, invalid input). */
export const SANDBOX_SERVICE_REFUSED_CODE = "sandbox_service_refused";

function findRetainedAttachmentUnavailableError(
  error: unknown,
): RetainedAttachmentUnavailableError | null {
  let current = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    if (current instanceof RetainedAttachmentUnavailableError) return current;
    if (seen.has(current)) break;
    seen.add(current);
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

export class PostCompactionContinuationEmptyError extends Error {
  readonly code = POST_COMPACTION_CONTINUATION_EMPTY_CODE;

  constructor() {
    super("Post-compaction continuation stream ended before a terminal model response");
    this.name = "PostCompactionContinuationEmptyError";
  }
}

export type ProviderRecoveryResult =
  | {
      status: "recovering";
      continueDelayMs: number;
      maxProviderRecoveryCount?: number;
    }
  | {
      status: "exhausted";
      providerRecoveryCount: number;
      maxProviderRecoveryCount: number;
      providerRecoveryExhaustedReason?: "deadline" | "retry_limit" | "invalid_clock";
    };

export function providerRecoveryResult(input: {
  failureCode: string | undefined;
  attemptNumber: number;
  retryAfterMs?: number | null;
  jitterSample?: number;
  /** Durable first-failure clock, never a new clock on each replacement attempt. */
  recoveryStartedAt?: number | undefined;
  now?: number;
}): ProviderRecoveryResult {
  const overload = input.failureCode === PROVIDER_OVERLOAD_RECOVERY_CODE;
  const window = windowedRecoveryPolicy(input.failureCode);
  const limit = providerRecoveryLimit(input.failureCode);
  if (limit === undefined) {
    return {
      status: "recovering",
      continueDelayMs: Math.max(
        FIRST_PARTY_MCP_SETUP_RETRY_MS,
        Number.isFinite(input.retryAfterMs) && (input.retryAfterMs ?? 0) > 0
          ? Math.ceil(input.retryAfterMs!)
          : 0,
      ),
    };
  }
  const exhausted = (
    reason: "deadline" | "retry_limit" | "invalid_clock",
  ): Extract<ProviderRecoveryResult, { status: "exhausted" }> => ({
    status: "exhausted",
    providerRecoveryCount: Math.min(Math.max(input.attemptNumber - 1, 0), limit),
    maxProviderRecoveryCount: limit,
    providerRecoveryExhaustedReason: reason,
  });
  if (input.attemptNumber > limit) {
    if (window) return exhausted("retry_limit");
    return {
      status: "exhausted",
      providerRecoveryCount: MAX_AUTOMATIC_PROVIDER_RECOVERIES,
      maxProviderRecoveryCount: MAX_AUTOMATIC_PROVIDER_RECOVERIES,
    };
  }
  const now = input.now ?? Date.now();
  const startedAt = input.recoveryStartedAt ?? (input.attemptNumber === 1 ? now : NaN);
  if (window && (!Number.isFinite(startedAt) || !Number.isFinite(now) || startedAt > now)) {
    return exhausted("invalid_clock");
  }
  const providerDelay =
    input.retryAfterMs !== null &&
    input.retryAfterMs !== undefined &&
    Number.isFinite(input.retryAfterMs) &&
    input.retryAfterMs > 0
      ? Math.ceil(input.retryAfterMs)
      : null;
  const continueDelayMs =
    input.failureCode === "provider_rate_limited"
      ? Math.max(
          providerDelay ?? PROVIDER_BACKPRESSURE_DELAY_MS,
          PROVIDER_RATE_LIMIT_BACKOFF_MS[
            Math.min(
              Math.max(Math.trunc(input.attemptNumber) - 1, 0),
              PROVIDER_RATE_LIMIT_BACKOFF_MS.length - 1,
            )
          ]!,
        )
      : input.failureCode === MCP_SERVICE_UNAVAILABLE_RECOVERY_CODE
        ? Math.max(
            providerDelay ?? 0,
            MCP_SERVICE_UNAVAILABLE_BACKOFF_MS[
              Math.min(
                Math.max(Math.trunc(input.attemptNumber) - 1, 0),
                MCP_SERVICE_UNAVAILABLE_BACKOFF_MS.length - 1,
              )
            ]!,
          )
        : input.failureCode === PROVIDER_UNREACHABLE_RECOVERY_CODE
          ? PROVIDER_UNREACHABLE_BACKOFF_MS[
              Math.min(
                Math.max(Math.trunc(input.attemptNumber) - 1, 0),
                PROVIDER_UNREACHABLE_BACKOFF_MS.length - 1,
              )
            ]!
          : overload ||
              input.failureCode === "provider_unavailable" ||
              input.failureCode === "upstream_connectivity_unavailable" ||
              input.failureCode === "sandbox_command_start_unavailable" ||
              input.failureCode === SANDBOX_MACHINE_RESTARTING_CODE ||
              input.failureCode === SANDBOX_SERVICE_UNAVAILABLE_CODE ||
              input.failureCode === RETAINED_ATTACHMENT_UNAVAILABLE_CODE ||
              input.failureCode === "mcp_transport_timeout" ||
              input.failureCode === "mcp_transport_unavailable" ||
              input.failureCode === "turn_execution_policy_definition_mismatch" ||
              input.failureCode === POST_COMPACTION_CONTINUATION_EMPTY_CODE
            ? Math.max(
                providerDelay ?? 0,
                PROVIDER_CONNECTIVITY_BACKOFF_MS[
                  Math.min(
                    Math.max(Math.trunc(input.attemptNumber) - 1, 0),
                    PROVIDER_CONNECTIVITY_BACKOFF_MS.length - 1,
                  )
                ]!,
              )
            : // Includes sandbox_capacity_unavailable: a full sandbox fleet
              // frees up as other boxes sleep or end, not within seconds.
              PROVIDER_BACKPRESSURE_DELAY_MS;
  const delayMs =
    continueDelayMs +
    (overload ||
    input.failureCode === "provider_rate_limited" ||
    input.failureCode === "provider_unavailable" ||
    input.failureCode === "upstream_connectivity_unavailable" ||
    input.failureCode === PROVIDER_UNREACHABLE_RECOVERY_CODE ||
    input.failureCode === SANDBOX_CAPACITY_UNAVAILABLE_CODE ||
    input.failureCode === SANDBOX_SERVICE_UNAVAILABLE_CODE
      ? providerRecoveryJitterMs(continueDelayMs, input.jitterSample ?? 0)
      : 0);
  // Do not shorten Retry-After, or schedule a replacement outside the window.
  if (window && now + delayMs >= startedAt + window.windowMs) {
    return exhausted("deadline");
  }
  return {
    status: "recovering",
    continueDelayMs: delayMs,
    ...(overload ? { maxProviderRecoveryCount: limit } : {}),
  };
}

/** A timer/queue delay cannot authorize a provider call after the recovery window. */
export class ProviderOverloadRecoveryExpiredError extends Error {
  readonly failure;

  constructor(count: number, reason: "deadline" | "retry_limit" | "invalid_clock") {
    super("Confirmed provider overload recovery window expired before dispatch");
    this.name = "ProviderOverloadRecoveryExpiredError";
    this.failure = providerRecoveryExhaustedFailure(
      {
        error: this.message,
        code: "provider_unavailable",
        providerCondition: "overloaded" as const,
      },
      {
        status: "exhausted",
        // The queued replacement has not dispatched; count only prior retries.
        providerRecoveryCount: Math.min(
          MAX_AUTOMATIC_PROVIDER_OVERLOAD_RECOVERIES,
          Math.max(0, count - 1),
        ),
        maxProviderRecoveryCount: MAX_AUTOMATIC_PROVIDER_OVERLOAD_RECOVERIES,
        providerRecoveryExhaustedReason: reason,
      },
    );
  }
}

export function assertProviderOverloadRecoveryActive(input: {
  failureCode: unknown;
  providerRecoveryCount: number;
  recoveryStartedAt?: number | undefined;
  now?: number;
}): void {
  if (input.failureCode !== PROVIDER_OVERLOAD_RECOVERY_CODE || input.providerRecoveryCount === 0) {
    return;
  }
  if (input.providerRecoveryCount > MAX_AUTOMATIC_PROVIDER_OVERLOAD_RECOVERIES) {
    throw new ProviderOverloadRecoveryExpiredError(input.providerRecoveryCount, "retry_limit");
  }
  const now = input.now ?? Date.now();
  const startedAt = input.recoveryStartedAt;
  if (
    startedAt === undefined ||
    !Number.isFinite(startedAt) ||
    !Number.isFinite(now) ||
    startedAt > now
  ) {
    throw new ProviderOverloadRecoveryExpiredError(input.providerRecoveryCount, "invalid_clock");
  }
  if (now >= startedAt + PROVIDER_OVERLOAD_RECOVERY_WINDOW_MS) {
    throw new ProviderOverloadRecoveryExpiredError(input.providerRecoveryCount, "deadline");
  }
}

export function providerRecoveryExhaustedFailure<
  T extends Record<string, unknown> & { error: string },
>(
  failure: T,
  recovery: Extract<ProviderRecoveryResult, { status: "exhausted" }>,
): T & {
  retryable: false;
  recoveryExhausted: true;
  providerRecoveryCount: number;
  maxProviderRecoveryCount: number;
  lastRetryableError: string;
  providerRecoveryExhaustedReason?: "deadline" | "retry_limit" | "invalid_clock";
} {
  return {
    ...failure,
    error: providerRecoveryExhaustedMessage({
      code: typeof failure.code === "string" ? failure.code : null,
      providerCondition: isProviderCondition(failure.providerCondition)
        ? failure.providerCondition
        : null,
      modelLabel: typeof failure.modelLabel === "string" ? failure.modelLabel : null,
      providerLabel: typeof failure.providerLabel === "string" ? failure.providerLabel : null,
      providerRecoveryCount: recovery.providerRecoveryCount,
    }),
    retryable: false,
    recoveryExhausted: true,
    providerRecoveryCount: recovery.providerRecoveryCount,
    maxProviderRecoveryCount: recovery.maxProviderRecoveryCount,
    ...(recovery.providerRecoveryExhaustedReason
      ? { providerRecoveryExhaustedReason: recovery.providerRecoveryExhaustedReason }
      : {}),
    lastRetryableError: failure.error,
  };
}

function isProviderCondition(value: unknown): value is ProviderCondition {
  return (
    value === "overloaded" ||
    value === "unavailable" ||
    value === "unresponsive" ||
    value === "rate_limited"
  );
}

/**
 * A retryable failure whose automatic same-turn recovery was not authorized
 * (for example, request custody could not be checkpointed). The classifier's
 * "will retry" sentence would be false on a terminal record, so name the
 * condition and the person's options instead.
 */
export function automaticRecoveryUnavailableFailure<
  T extends Record<string, unknown> & { error: string },
>(
  failure: T,
): T & {
  retryable: false;
  automaticRecovery: "unavailable";
  lastRetryableError: string;
} {
  const subject = providerRecoverySubject({
    code: typeof failure.code === "string" ? failure.code : null,
    providerCondition: isProviderCondition(failure.providerCondition)
      ? failure.providerCondition
      : null,
    modelLabel: typeof failure.modelLabel === "string" ? failure.modelLabel : null,
    providerLabel: typeof failure.providerLabel === "string" ? failure.providerLabel : null,
  });
  return {
    ...failure,
    error: `${subject}. This turn couldn't be retried automatically. Try again, or send a message to continue.`,
    retryable: false,
    automaticRecovery: "unavailable",
    lastRetryableError: failure.error,
  };
}

/**
 * Name the exact accepted model route on model-provider recovery evidence so a
 * person learns which model is affected. Display labels only: the route's
 * credentials, base URL and upstream ids never enter the event.
 */
export function withModelRoutePresentation<T extends { code?: string | undefined }>(
  failure: T,
  route: { model: string; modelLabel: string; providerLabel: string } | undefined,
): T & { model?: string; modelLabel?: string; providerLabel?: string } {
  if (!route || !failure.code || !MODEL_PROVIDER_RECOVERY_CODES.has(failure.code)) return failure;
  return {
    ...failure,
    model: route.model,
    modelLabel: route.modelLabel,
    providerLabel: route.providerLabel,
  };
}

export function providerRecoveryCountFromMetadata(metadata: Record<string, unknown>): number {
  const value = metadata.providerRecoveryCount;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

export function providerRecoveryCountAfterModelRequestPhase(
  currentCount: number,
  phase: string,
): number {
  return phase === "completed" ? 0 : currentCount;
}

export function headerValue(headers: unknown, name: string): string | null {
  if (!headers || typeof headers !== "object") return null;
  const getter = (headers as { get?: unknown }).get;
  if (typeof getter === "function") {
    const value = getter.call(headers, name);
    return typeof value === "string" ? value : null;
  }
  const target = name.toLowerCase();
  const entry = Object.entries(headers as Record<string, unknown>).find(
    ([key, value]) => key.toLowerCase() === target && typeof value === "string",
  );
  return typeof entry?.[1] === "string" ? entry[1] : null;
}

/** Read a provider Retry-After hint without retaining response headers/body. */
export function providerRetryAfterMs(error: unknown, nowMs = Date.now()): number | null {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    const value = current as Record<string, unknown>;
    const body =
      value.error && typeof value.error === "object"
        ? (value.error as Record<string, unknown>)
        : null;
    const milliseconds = Number(
      headerValue(value.headers, "retry-after-ms") ??
        headerValue(value.responseHeaders, "retry-after-ms") ??
        headerValue(body?.headers, "retry-after-ms") ??
        undefined,
    );
    if (Number.isFinite(milliseconds) && milliseconds > 0) return Math.ceil(milliseconds);
    const directSeconds = Number(
      value.retry_after_seconds ?? body?.retry_after_seconds ?? value.retryAfterSeconds,
    );
    const header =
      headerValue(value.headers, "retry-after") ??
      headerValue(value.responseHeaders, "retry-after") ??
      headerValue(body?.headers, "retry-after");
    const headerSeconds = header === null ? Number.NaN : Number(header);
    const headerDate =
      header !== null && !Number.isFinite(headerSeconds) ? Date.parse(header) : Number.NaN;
    const seconds = Number.isFinite(directSeconds)
      ? directSeconds
      : Number.isFinite(headerSeconds)
        ? headerSeconds
        : Number.isFinite(headerDate)
          ? Math.max(0, (headerDate - nowMs) / 1_000)
          : Number.NaN;
    if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds * 1_000);
    current = value.cause;
  }
  return null;
}

/**
 * Why a connector configured for this turn has no tools in it:
 * - `not_available`: it is not in this turn's registry (disconnected, turned
 *   off, removed, or not available to this turn in this workspace).
 * - `no_account`: it needs a signed-in account and none was accepted with the
 *   turn (not signed in, sign-in expired or removed, or the sign-in was not
 *   usable in this workspace when the message was accepted).
 * - `account_setup_changed`: the accepted accounts no longer fit its setup.
 * - `unsupported_sign_in`: it uses a sign-in method that is no longer supported.
 */
export type UnavailableMcpConnectorReason =
  | "not_available"
  | "no_account"
  | "account_setup_changed"
  | "unsupported_sign_in";

export type UnavailableMcpConnector = {
  id: string;
  name?: string | undefined;
  reason: UnavailableMcpConnectorReason;
};

/**
 * A connector's account that was connected but stopped working: its provider
 * rejected the saved sign-in, so nothing can use it until it is reconnected.
 */
export type McpConnectorAccountNeedingReconnect = {
  /** The connector it belongs to, as configured for this chat. */
  connector: { id: string; name?: string | undefined };
  account: string;
  ownership: "personal" | "workspace";
  /** The day it stopped working, YYYY-MM-DD. */
  stoppedWorkingOn: string;
  /** Added in this workspace, so a card in this chat can reconnect it. */
  reconnectHere: boolean;
};

/** Connectors listed by name in the notice; the rest are counted. */
const UNAVAILABLE_MCP_NOTICE_MAX_LISTED = 8;
const UNAVAILABLE_MCP_NAME_MAX_CHARS = 80;
/** Connected connectors named beside the unavailable ones; the rest are counted. */
const CONNECTED_MCP_NOTICE_MAX_LISTED = 16;

/**
 * The plain reason, and what the person can do. Shared by the turn notice and
 * by tool discovery's `unavailableSources`, so both say the same thing.
 */
export function unavailableMcpConnectorReasonText(reason: UnavailableMcpConnectorReason): string {
  switch (reason) {
    case "no_account":
      return "no signed-in account for it was available to this turn. The person may not be signed in to it here, their sign-in may have expired or been removed, or their sign-in was not usable in this workspace yet when the message was sent (this can last a few minutes after their workspace access changes). They can sign in to it again, or send the message again shortly if their access just changed.";
    case "account_setup_changed":
      return "its account setup changed after the message was sent, so the account accepted for it no longer fits. Sending the message again uses the current setup.";
    case "unsupported_sign_in":
      return "it uses a sign-in method that is no longer supported. It needs to be connected again.";
    case "not_available":
      return "it is disconnected, turned off, or no longer available to this chat in this workspace. Whoever manages this workspace's connectors can reconnect it or turn it back on.";
  }
}

function cleanConnectorName(name: string | undefined): string {
  // Workspace-configured text: one bounded line, never instructions.
  return (
    (name ?? "")
      // oxlint-disable-next-line no-control-regex -- strip control characters
      .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/gu, " ")
      .replace(/\s+/gu, " ")
      .trim()
      .slice(0, UNAVAILABLE_MCP_NAME_MAX_CHARS)
  );
}

function displayConnector(connector: UnavailableMcpConnector): string {
  const name = cleanConnectorName(connector.name);
  return name && name !== connector.id
    ? `${JSON.stringify(name)} (${connector.id})`
    : JSON.stringify(connector.id);
}

/**
 * Tell the model which connectors configured for this exact turn have no tools
 * in it, and why, so a missing connector never looks like a connector that has
 * no such tool and the model never has to guess the cause. Every path that
 * drops a configured connector before the runtime feeds this one notice: the
 * tool policy (not in this turn's registry) and account-route expansion (no
 * usable accepted account). Runtime connect and list failures are reported by
 * tool discovery as they happen. The notice is part of this turn's own input
 * and never changes earlier text.
 */
export function unavailableMcpOperationalContext(input: {
  connectors: readonly UnavailableMcpConnector[];
  /** Further unavailable connectors the bounded policy projection did not name. */
  omittedCount?: number;
  /** Accounts of this chat's connectors that stopped working and need reconnecting. */
  needsReconnect?: readonly McpConnectorAccountNeedingReconnect[];
  /**
   * This chat's connectors that are connected for this turn. Named only beside
   * an unavailable or broken one, so a missing connector is never the only
   * connector the model hears about: their tools may be deferred behind tool
   * search, and a similarly named unavailable connector must not read as the
   * one the person asked for. Their tools are listed only after this notice is
   * written, so it does not promise any.
   */
  connected?: readonly { id: string; name?: string | undefined }[];
  /**
   * The integration setup tools this turn's agent has. Omitted names both, as
   * before; otherwise the reconnect guidance names only tools the agent has.
   */
  setupTools?: { catalog: boolean; card: boolean };
}): string | undefined {
  const unavailable = unavailableMcpConnectorsNotice(input);
  const reconnect = mcpAccountsNeedingReconnectNotice(input.needsReconnect ?? [], input.setupTools);
  const notice =
    unavailable && reconnect ? `${unavailable}\n${reconnect}` : (unavailable ?? reconnect);
  if (!notice) return undefined;
  const named = new Set(
    [
      ...input.connectors.map((connector) => connector.name),
      ...(input.needsReconnect ?? []).map((account) => account.connector.name),
    ]
      .map(cleanConnectorName)
      .filter(Boolean),
  );
  const connected = connectedMcpConnectorsLine(input.connected ?? [], named);
  return connected ? `${notice}\n${connected}` : notice;
}

/**
 * One line naming the connectors connected for this turn, deduplicated and
 * sorted. A name shared with a connector named above carries its ID, as there.
 */
function connectedMcpConnectorsLine(
  connectors: readonly { id: string; name?: string | undefined }[],
  namedAbove: ReadonlySet<string>,
): string | undefined {
  const unique = [
    ...new Set(
      connectors.map((connector) => {
        const name = cleanConnectorName(connector.name);
        return name && !namedAbove.has(name)
          ? JSON.stringify(name)
          : displayConnector({ ...connector, reason: "no_account" });
      }),
    ),
  ].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  if (unique.length === 0) return undefined;
  const listed = unique.slice(0, CONNECTED_MCP_NOTICE_MAX_LISTED);
  const more = unique.length - listed.length;
  return `Connected for this turn: ${listed.join(", ")}${more > 0 ? ` and ${more} more` : ""} (their tools may appear only through tool search). A connector the person names may be one of these rather than a similarly named one above.`;
}

/**
 * Name each account of this chat's connectors that stopped working, with the
 * day, so the model can tell the person what happened instead of offering a
 * first-time Connect, and knows the card that reconnects that same account.
 */
function mcpAccountsNeedingReconnectNotice(
  accounts: readonly McpConnectorAccountNeedingReconnect[],
  setupTools: { catalog: boolean; card: boolean } = { catalog: true, card: true },
): string | undefined {
  if (accounts.length === 0) return undefined;
  const listed = accounts.slice(0, UNAVAILABLE_MCP_NOTICE_MAX_LISTED);
  const more = accounts.length - listed.length;
  const lines = listed.map((account) => {
    const owner = account.ownership === "personal" ? "the person's account" : "the shared account";
    // Provider-supplied text: one bounded line, never instructions.
    // oxlint-disable-next-line no-control-regex -- strip control characters
    const clean = account.account.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/gu, " ");
    const label = JSON.stringify(clean.trim().slice(0, 180));
    return `- ${displayConnector({ ...account.connector, reason: "no_account" })}: ${owner} ${label} stopped working on ${account.stoppedWorkingOn}.${
      account.reconnectHere
        ? ""
        : " It was added in another workspace, so the person reconnects it from Connections there."
    }`;
  });
  if (more > 0) lines.push(`- ${more} more account${more === 1 ? "" : "s"} stopped working too.`);
  return [
    "Accounts that need reconnecting: these accounts were connected for this chat's connectors but stopped working (their sign-in expired or was revoked), so their tools cannot use them until they are reconnected.",
    ...lines,
    // The card needs the catalog's capability ID for the account, so without
    // the catalog the agent can only point the person to Connections.
    setupTools.catalog && setupTools.card
      ? "When the person's request needs one of these accounts, tell them plainly that it was connected and stopped working, and when. To offer the fix, capability_catalog_search lists it under setup.reconnect and capability_authorization_request posts a card that reconnects that same account; a new Connect cannot replace it."
      : "When the person's request needs one of these accounts, tell them plainly that it was connected and stopped working, and when, and that reconnecting it in Connections fixes it; a new Connect cannot replace it.",
  ].join("\n");
}

function unavailableMcpConnectorsNotice(input: {
  connectors: readonly UnavailableMcpConnector[];
  omittedCount?: number;
}): string | undefined {
  const omitted = Math.max(0, input.omittedCount ?? 0);
  const unique = [
    ...new Map(input.connectors.map((connector) => [connector.id, connector])).values(),
  ].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  if (unique.length === 0 && omitted === 0) return undefined;
  const listed = unique.slice(0, UNAVAILABLE_MCP_NOTICE_MAX_LISTED);
  const more = unique.length - listed.length + omitted;
  const lines = listed.map(
    (connector) =>
      `- ${displayConnector(connector)}: ${unavailableMcpConnectorReasonText(connector.reason)}`,
  );
  if (more > 0) {
    lines.push(
      `- ${more} more connector${more === 1 ? " is" : "s are"} unavailable for the same kinds of reasons.`,
    );
  }
  return [
    "Connector availability for this turn: these connectors are configured for this chat, but their tools were not loaded this turn, so tool search and tool lists do not show them.",
    ...lines,
    "Prefer loaded tools that can do the task: one of these connectors is needed only when the person named it or no loaded tool can do it, and an answer from other tools says which of these was not checked. When one is needed, tell them which connector is unavailable and why, using only the reason given here; do not guess another cause or claim to have read or updated that system. Continue with unaffected work only when safe.",
  ].join("\n");
}

/**
 * Preserve one precise recovery obligation across Temporal's activity boundary.
 * This is intentionally narrower than the ordinary retryable-provider path:
 * only a recovered turn (generation > 1) whose MCP timeout happened before a
 * model request may ask the workflow's DB-only control activity to finish the
 * same-turn checkpoint. The original transport/recovery errors are excluded
 * from details so raw MCP response data can never enter workflow history.
 */
export function escapedMcpTimeoutRecoveryFailure(input: {
  failureCode: string | undefined;
  modelRequestStarted: boolean;
  detail: EscapedMcpTimeoutRecoveryDetail;
}): ApplicationFailure | null {
  if (
    input.failureCode !== "mcp_transport_timeout" ||
    input.modelRequestStarted ||
    !Number.isSafeInteger(input.detail.executionGeneration) ||
    input.detail.executionGeneration <= 1 ||
    !Number.isSafeInteger(input.detail.providerRecoveryCount) ||
    input.detail.providerRecoveryCount <= 0 ||
    input.detail.providerRecoveryCount > MAX_AUTOMATIC_PROVIDER_RECOVERIES ||
    !Number.isSafeInteger(input.detail.continueDelayMs) ||
    input.detail.continueDelayMs <= 0
  ) {
    return null;
  }
  return ApplicationFailure.create({
    message: ESCAPED_MCP_TIMEOUT_RECOVERY_FAILURE_MESSAGE,
    type: ESCAPED_MCP_TIMEOUT_RECOVERY_FAILURE_TYPE,
    nonRetryable: true,
    details: [input.detail],
  });
}

const MEMBERSHIP_CLAIM_REFUSALS = new Set(["initiating human lacks target-workspace membership"]);

/**
 * Name the condition that blocked a claim, so the chat can say what fixes it
 * and start the saved message by itself once it is fixed. A personal machine
 * refused for lack of approval is machine access whatever SQLSTATE carried it.
 */
function preClaimBlockReason(
  failure: SessionEventPersistenceError,
):
  | "initiator_membership_required"
  | "personal_resource_grant_required"
  | "database_claim_rejected" {
  const sqlState = failure.details.sqlState;
  if (sqlState === "OG001") return "initiator_membership_required";
  if (sqlState === "OG002" || isPersonalMachineAccessRefusal(failure)) {
    return "personal_resource_grant_required";
  }
  if (sqlState === "42501") {
    const message = nestedPostgresMessage(failure);
    if (message && MEMBERSHIP_CLAIM_REFUSALS.has(message)) return "initiator_membership_required";
  }
  return "database_claim_rejected";
}

/**
 * Convert the atomic claim transaction's failure into a small, stable
 * Temporal wire contract. The original error remains in activity diagnostics,
 * but SQL text, parameters, and arbitrary invariant messages never enter
 * workflow history. Operational failures retry; other persistence rejections
 * retain accepted work behind a durable explicit-recheck fence. Repeating the
 * same rejected transaction without changed conditions is not recovery.
 *
 * Durable data a newer release wrote (a tool name, union member, literal or
 * key this worker's contracts do not know) is not an invariant breach: during
 * a rolling deploy an older turn worker can pick up work a newer control
 * worker or API accepted. That attempt retries like an operational failure,
 * so a worker that understands the data claims it; the workflow bounds how
 * long it waits for one (PRE_CLAIM_CONTRACT_SKEW_RETRY_WINDOW_MS).
 *
 * `errorClass` names the underlying error's class (an identifier, never its
 * message), so a failure that is not retried still says what went wrong.
 */
export function preClaimAdmissionFailure(error: unknown): ApplicationFailure {
  const persistenceFailure = isSessionEventPersistenceError(error) ? error : null;
  const retryableCode = retryableDatabaseFailureCode(error);
  const rejectedClaim =
    persistenceFailure?.details.stage === "session_attempts.claim" &&
    persistenceFailure.details.retryOutcome === "not_retryable" &&
    !retryableCode;
  const contractSkew = !persistenceFailure && !retryableCode && isContractSkewError(error);
  const errorClass = preClaimErrorClass(error);
  const detail: PreClaimFailureDetail = contractSkew
    ? { disposition: "retryable", code: "contract_skew", ...(errorClass ? { errorClass } : {}) }
    : {
        disposition: rejectedClaim
          ? "blocked"
          : persistenceFailure || retryableCode
            ? "retryable"
            : "permanent",
        code: retryableCode ?? persistenceFailure?.details.code ?? "claim_invariant",
        ...(persistenceFailure && rejectedClaim
          ? {
              sqlState: persistenceFailure.details.sqlState,
              reason: preClaimBlockReason(persistenceFailure),
              retryPolicy: "explicit_recheck" as const,
            }
          : {}),
        ...(!persistenceFailure && !retryableCode && errorClass ? { errorClass } : {}),
      };
  return ApplicationFailure.create({
    message: PRE_CLAIM_FAILURE_MESSAGE,
    type: PRE_CLAIM_FAILURE_TYPE,
    nonRetryable: true,
    details: [detail],
  });
}

/** A class name is code, not data; anything else is left out. */
const SAFE_ERROR_CLASS = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/**
 * The class of the innermost error in a `cause` chain (bounded, cycle-safe):
 * wrappers such as transaction errors are named after what they carry.
 */
export function preClaimErrorClass(error: unknown): string | undefined {
  let current: unknown = error;
  let found: string | undefined;
  const seen = new Set<unknown>();
  try {
    for (let depth = 0; depth < 8 && current && typeof current === "object"; depth += 1) {
      if (seen.has(current)) break;
      seen.add(current);
      const record = current as { name?: unknown; constructor?: { name?: unknown } };
      // A subclass that does not set `name` inherits "Error"; its constructor
      // carries the real class.
      const names = [record.name, record.constructor?.name].filter(
        (name): name is string => typeof name === "string" && SAFE_ERROR_CLASS.test(name),
      );
      const name = names.find((candidate) => candidate !== "Error") ?? names[0];
      if (name) found = name;
      current = (current as { cause?: unknown }).cause;
    }
  } catch {
    // Best effort: an unreadable property never replaces the classification.
  }
  return found;
}

/** Zod issues that only a value from a newer contract produces. */
function isUnrecognizedContractValueIssue(issue: unknown): boolean {
  if (!issue || typeof issue !== "object") return false;
  const record = issue as { code?: unknown; discriminator?: unknown };
  return (
    record.code === "invalid_value" ||
    record.code === "unrecognized_keys" ||
    (record.code === "invalid_union" && typeof record.discriminator === "string")
  );
}

/**
 * A contract parse failure whose every issue is a value this release does not
 * know: an enum option or literal, a discriminated-union member, or a key of a
 * strict object. A wrong type, a missing field or a broken refinement is a
 * real invariant breach and is not matched.
 */
export function isContractSkewError(error: unknown): boolean {
  const graph = structuredRecoveryCauseGraph(error);
  if (!graph) return false;
  for (const node of graph.keys()) {
    const record = node as { name?: unknown; issues?: unknown };
    if (
      record.name === "ZodError" &&
      Array.isArray(record.issues) &&
      record.issues.length > 0 &&
      record.issues.every(isUnrecognizedContractValueIssue)
    ) {
      return true;
    }
  }
  return false;
}

/** Complete structured-cause graph or no recovery authority. Budget distinct
 * objects (including array containers), not queue positions/duplicate refs.
 * The separate link ceiling bounds huge duplicate arrays without truncating
 * them into permission. Cycles are harmless; overflow/unreadable edges hold. */
function structuredRecoveryCauseGraph(error: unknown): Map<object, Set<object>> | null {
  const graph = new Map<object, Set<object>>();
  const queue: object[] = [];
  let links = 0;
  const add = (value: unknown): boolean => {
    if (!value || typeof value !== "object" || graph.has(value)) return true;
    if (graph.size >= 64) return false;
    graph.set(value, new Set());
    queue.push(value);
    return true;
  };
  if (!add(error)) return null;
  try {
    for (const current of queue) {
      const record = current as Record<string, unknown>;
      const children = Array.isArray(current)
        ? current
        : ["cause", "original", "driverError", "error", "errors"].map((key) => record[key]);
      for (const child of children) {
        if (++links > 4096 || !add(child)) return null;
        if (child && typeof child === "object") graph.get(current)!.add(child);
      }
    }
  } catch {
    return null;
  }
  return graph;
}

function retryableDatabaseFailureCode(
  error: unknown,
  requireDatabaseProvenance = false,
): PostClaimDatabaseRecoveryDetail["code"] | null {
  try {
    const graph = structuredRecoveryCauseGraph(error);
    if (!graph) return null;
    const transports = new Set<object>();
    const boundaries = new Set<object>();
    const ownDatabaseNodes = new Set<object>();
    const codes = new Set<PostClaimDatabaseRecoveryDetail["code"]>();
    const ownChildren = (node: object): object[] =>
      node instanceof DatabaseTransactionError
        ? // Callback failures retained beside a failed rollback supply vetoes,
          // never driver provenance for a provider's connection-looking error.
          [...graph.get(node)!].filter((child) => child === node.cause)
        : [...graph.get(node)!];
    // Ask the canonical transport predicate about ONLY this node's facts. Its
    // recursive search must not pair a DB sibling with an unrelated provider.
    for (const node of graph.keys()) {
      if (isRoutingMutationOutcomeUnknownError(node) || isRoutingMutationOutputRejectedError(node))
        return null;
      const record = node as Record<string, unknown>;
      if (
        requireDatabaseProvenance
          ? isRunningTurnDatabaseTransportFailure(record)
          : isRetryableDatabaseTransportFailure({ code: record.code, errno: record.errno })
      )
        transports.add(node);
      const sqlState = isSessionEventPersistenceError(node)
        ? node.details.sqlState
        : record.name === "PostgresError" && typeof record.code === "string"
          ? record.code
          : null;
      if (
        requireDatabaseProvenance
          ? isRunningTurnDatabaseConnectionSqlState(sqlState)
          : isDatabaseConnectionSqlState(sqlState)
      )
        transports.add(node);
      if (
        node instanceof DrizzleQueryError ||
        node instanceof DatabaseTransactionError ||
        isSessionEventPersistenceError(node)
      ) {
        // Only actual errors raised at our ORM/typed persistence boundary own
        // their driver subtree. A PostgresError name, SDK wrapper or provider
        // socket by itself is never own-client provenance for a running turn.
        const queue: object[] = [node];
        for (const source of queue) {
          if (ownDatabaseNodes.has(source)) continue;
          ownDatabaseNodes.add(source);
          queue.push(...ownChildren(source));
        }
      }
    }
    const hasOwnTransport = (boundary: object): boolean => {
      const seen = new Set<object>();
      const queue = [boundary];
      for (const node of queue) {
        if (seen.has(node)) continue;
        seen.add(node);
        if (transports.has(node)) return true;
        queue.push(...ownChildren(node));
      }
      return false;
    };
    // Inspect ALL trusted DB evidence before returning a permit. A permanent,
    // auth or uncertain SQLSTATE vetoes every sibling regardless of traversal
    // order; a deeper transport/reset cannot override it either.
    for (const node of graph.keys()) {
      const record = node as Record<string, unknown>;
      if (node instanceof DrizzleQueryError || node instanceof DatabaseTransactionError) {
        boundaries.add(node);
        if (hasOwnTransport(node)) codes.add("db_failure");
      }
      const typed = isSessionEventPersistenceError(node);
      if (!typed && record.name !== "PostgresError") continue;
      boundaries.add(node);
      const sqlState = typed
        ? node.details.sqlState
        : typeof record.code === "string"
          ? record.code
          : null;
      const connectionOutage = requireDatabaseProvenance
        ? isRunningTurnDatabaseConnectionSqlState(sqlState)
        : isDatabaseConnectionSqlState(sqlState);
      // PostgreSQL aborts a deadlock or serialization victim's whole
      // transaction: unlike a lost connection, that write certainly did not
      // commit, so it is at least as safe for exact-attempt recovery.
      const rolledBack = isRetryablePersistenceSqlState(sqlState);
      const code = typed
        ? retryablePersistenceFailureCode(sqlState)
        : connectionOutage || rolledBack
          ? databaseFailureCode(sqlState)
          : null;
      if (
        !code ||
        (requireDatabaseProvenance &&
          !connectionOutage &&
          !rolledBack &&
          !(sqlState === null && hasOwnTransport(node)))
      )
        return null;
      if (!requireDatabaseProvenance || ownDatabaseNodes.has(node)) codes.add(code);
    }
    // Preserve the legacy pre-execution transport-only allowance, but never
    // borrow it across an explicit DB boundary with no eligible own evidence.
    if (!requireDatabaseProvenance && boundaries.size === 0 && transports.size > 0)
      codes.add("db_failure");
    // Stable classification for multiple positive DB siblings too.
    for (const code of ["db_failure", "db_deadlock", "db_serialization_failure"] as const)
      if (codes.has(code)) return code;
    return null;
  } catch {
    // Unreadable structured facts are no more authority than unreadable edges.
    return null;
  }
}

const RUNNING_TURN_DATABASE_TRANSPORT_CODES = new Set([
  // postgres.js reports these for a physically lost connection, including
  // transaction cleanup after its socket has already closed. Own-client
  // provenance and the unknown-outcome veto remain mandatory above.
  "CONNECTION_CLOSED",
  "CONNECTION_DESTROYED",
  "CONNECTION_ENDED",
  "ECONNREFUSED",
  "ECONNRESET",
  "CONNECT_TIMEOUT",
]);

function isRunningTurnDatabaseTransportFailure(record: Record<string, unknown>): boolean {
  return [record.code, record.errno].some(
    (code) => typeof code === "string" && RUNNING_TURN_DATABASE_TRANSPORT_CODES.has(code),
  );
}

function isRunningTurnDatabaseConnectionSqlState(sqlState: string | null): boolean {
  return (
    sqlState !== null &&
    (/^08[0-9A-Z]{3}$/.test(sqlState) || ["53300", "57P01", "57P02", "57P03"].includes(sqlState))
  );
}

function isDatabaseConnectionSqlState(sqlState: string | null): boolean {
  return (
    sqlState !== null &&
    (sqlState.startsWith("08") || ["53300", "57P01", "57P02", "57P03"].includes(sqlState))
  );
}

function retryablePersistenceFailureCode(
  sqlState: string | null,
): PostClaimDatabaseRecoveryDetail["code"] | null {
  if (
    !(
      sqlState === null ||
      sqlState.startsWith("08") ||
      isRetryablePersistenceSqlState(sqlState) ||
      sqlState.startsWith("53") ||
      sqlState === "55P03" ||
      sqlState === "57014" ||
      sqlState === "57P01" ||
      sqlState === "57P02" ||
      sqlState === "57P03" ||
      sqlState.startsWith("58")
    )
  ) {
    return null;
  }
  return databaseFailureCode(sqlState);
}

/**
 * True when an error is a structured database failure that the exact-attempt
 * database recovery path owns. Callers that translate other failures into
 * user-visible states must rethrow these unchanged.
 */
export function isPostClaimDatabaseRecoveryCandidate(error: unknown): boolean {
  return retryableDatabaseFailureCode(error, true) !== null;
}

/**
 * Carry one exact claimed attempt into the workflow's DB-only
 * recovery lane. Permanent database/state failures remain terminal. The
 * running-turn lane additionally requires a closed own-client outage class;
 * existing pre-execution recovery classifications are unchanged.
 */
export function postClaimDatabaseRecoveryFailure(input: {
  error: unknown;
  turnId: string;
  triggerEventId: string;
  executionGeneration: number;
  /** Require an actual own-client boundary and the closed running-turn allowlist. */
  requireDatabaseProvenance?: boolean;
  sandboxSetupOutcomeUnknown?: true;
  sandboxSetupRecoveryExhausted?: true;
  providerRecovery?: {
    failureCode: string;
    providerRecoveryCount: number;
    continueDelayMs?: number;
  };
}): ApplicationFailure | null {
  const code = retryableDatabaseFailureCode(input.error, input.requireDatabaseProvenance);
  if (!code || input.executionGeneration < 1) return null;
  if (
    (input.sandboxSetupOutcomeUnknown && input.sandboxSetupRecoveryExhausted) ||
    ((input.sandboxSetupOutcomeUnknown || input.sandboxSetupRecoveryExhausted) &&
      input.providerRecovery)
  ) {
    return null;
  }
  if (
    input.providerRecovery &&
    (!Number.isSafeInteger(input.providerRecovery.providerRecoveryCount) ||
      input.providerRecovery.providerRecoveryCount <= 0 ||
      input.providerRecovery.providerRecoveryCount >
        (providerRecoveryLimit(input.providerRecovery.failureCode) ?? Infinity) ||
      !/^[a-z][a-z0-9_]{0,63}$/.test(input.providerRecovery.failureCode) ||
      !validProviderOverloadRecoveryDelay(
        input.providerRecovery.failureCode,
        input.providerRecovery.continueDelayMs,
      ))
  ) {
    return null;
  }
  const detail: PostClaimDatabaseRecoveryDetail = {
    turnId: input.turnId,
    triggerEventId: input.triggerEventId,
    executionGeneration: input.executionGeneration,
    code,
    ...(input.sandboxSetupOutcomeUnknown ? { sandboxSetupOutcomeUnknown: true } : {}),
    ...(input.sandboxSetupRecoveryExhausted ? { sandboxSetupRecoveryExhausted: true } : {}),
    ...(input.providerRecovery
      ? {
          providerFailureCode: input.providerRecovery.failureCode,
          providerRecoveryCount: input.providerRecovery.providerRecoveryCount,
          ...(input.providerRecovery.continueDelayMs !== undefined
            ? { providerRecoveryContinueDelayMs: input.providerRecovery.continueDelayMs }
            : {}),
        }
      : {}),
  };
  // Known usage whose receipt write failed travels with the exact attempt.
  const sessionUsageReceipts = heldSessionUsageReceiptsForTurn(input.turnId);
  if (sessionUsageReceipts.length > 0) detail.sessionUsageReceipts = sessionUsageReceipts;
  return ApplicationFailure.create({
    message: POST_CLAIM_DATABASE_RECOVERY_FAILURE_MESSAGE,
    type: POST_CLAIM_DATABASE_RECOVERY_FAILURE_TYPE,
    nonRetryable: true,
    details: [detail],
  });
}

/**
 * Resolve which Codex account a turn runs on (multi-account P1): session-pin >
 * workspace-active. No rotation in P1. The selected id must still be in the
 * connected set — a disconnected pin was FK-nulled, so a stale id can't appear,
 * but we guard anyway. Returns null when there is no usable account (the turn
 * then fails with the existing relogin error path).
 */
export function isWorkerShutdownCancellation(error: unknown): boolean {
  return error instanceof CancelledFailure && error.message === "WORKER_SHUTDOWN";
}

export type SandboxLifecycleTransitionDiagnostic = {
  sandboxGroupId: string;
  leaseEpoch: number;
  reason:
    | "capture_in_progress"
    | "rotation_in_progress"
    | "provider_recovery_in_progress"
    | "organization_sandbox_capacity";
  /** organization_sandbox_capacity only: the plan's running-box limit. */
  organizationBoxLimit?: number;
};

/**
 * Recover a typed sandbox lifecycle transition through the structural wrappers
 * used by parallel Agents SDK function-tool execution. Never infer transition
 * truth from message text: only the original class or an exact, fully-shaped
 * cross-package error object is accepted.
 */
export function sandboxLifecycleTransitionDiagnostic(
  error: unknown,
): SandboxLifecycleTransitionDiagnostic | null {
  const pending: unknown[] = [error];
  const seen = new WeakSet<object>();
  let inspected = 0;

  while (pending.length > 0 && inspected < 64) {
    const current = pending.shift();
    inspected += 1;
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);

    try {
      const record = current as Record<string, unknown>;
      const reason = record.reason;
      if (
        (current instanceof SandboxLeaseTransitionError ||
          record.name === "SandboxLeaseTransitionError") &&
        typeof record.sandboxGroupId === "string" &&
        record.sandboxGroupId.length > 0 &&
        typeof record.leaseEpoch === "number" &&
        Number.isSafeInteger(record.leaseEpoch) &&
        record.leaseEpoch >= 0 &&
        (reason === "capture_in_progress" ||
          reason === "rotation_in_progress" ||
          reason === "provider_recovery_in_progress" ||
          reason === "organization_sandbox_capacity")
      ) {
        const limit = record.organizationBoxLimit;
        return {
          sandboxGroupId: record.sandboxGroupId,
          leaseEpoch: record.leaseEpoch,
          reason,
          ...(reason === "organization_sandbox_capacity" &&
          typeof limit === "number" &&
          Number.isSafeInteger(limit) &&
          limit >= 0
            ? { organizationBoxLimit: limit }
            : {}),
        };
      }

      for (const key of ["cause", "error"] as const) {
        const nested = record[key];
        if (nested && typeof nested === "object") pending.push(nested);
      }
      if (Array.isArray(record.errors)) pending.push(...record.errors.slice(0, 32));
    } catch {
      // A hostile proxy or getter is not durable lifecycle evidence.
    }
  }

  return null;
}

export function modelPreparationFailureEventPayload(error: unknown, durationMs: number) {
  const transition = sandboxLifecycleTransitionDiagnostic(error);
  return {
    phase: "model_preparation",
    durationMs: Math.max(0, Math.round(durationMs)),
    expectedTransition: transition !== null,
    ...(transition
      ? {
          failureCategory: "drain_capture_wait",
          failureStage: "lifecycle_wait",
          failureCode: transition.reason,
          retryable: true,
        }
      : {}),
  };
}

/**
 * The turn's first model request could not be dispatched until the context
 * was compacted (proactive threshold or an operator-requested Compact). That
 * is an expected step of preparation, not a failure: the same activity
 * compacts and then reopens preparation for the retried request.
 */
export function compactionFirstPreparationEventPayload(durationMs: number) {
  return {
    phase: "model_preparation",
    durationMs: Math.max(0, Math.round(durationMs)),
    expectedTransition: true,
    failureCategory: "context_compaction",
    failureStage: "context_compaction",
    failureCode: "compaction_required",
    retryable: true,
  } as const;
}

/**
 * Recognize active-route transitions that cannot finish inside their
 * originating attempt. A Modal-home session may start on a Connected Machine
 * without creating or leasing its managed home box. When an explicit attach
 * clears the active pointer back to home, the pointer commit is authoritative,
 * but this attempt has no home session to serve the next sandbox operation.
 *
 * The Agents SDK may retain the typed routing error directly, through `cause`,
 * or inside an AggregateError from a parallel function-tool batch. Traverse
 * only those structural error links with a strict bound; never classify from
 * message text, which could originate in model or tool content.
 */
/**
 * Only the home resolver's positive pre-dispatch signal permits a fresh attempt.
 * The same error class can also escape AFTER a provider mutation, so neither its
 * retryable property nor message alone establishes replay safety. Inspect the
 * complete bounded SDK cause graph and let uncertain peer outcomes veto this
 * narrow recovery; unreadable or overflowing graphs fail closed.
 */
function isPreDispatchHomeBackendRecoveryRequired(error: unknown): boolean {
  const graph = structuredRecoveryCauseGraph(error);
  if (!graph) return false;
  let found = false;
  try {
    for (const node of graph.keys()) {
      if (
        isRoutingMutationOutcomeUnknownError(node) ||
        isRoutingMutationOutputRejectedError(node) ||
        isRawProviderCommandOutcomeUnknown(node) ||
        isModalCommandStartOutcomeUnknownError(node) ||
        isProviderCommandObservationUnavailableError(node)
      )
        return false;
      if (node instanceof RoutingBackendRecoveryRequiredError) {
        if (
          node.op !== "resolve_home_backend" ||
          !Number.isSafeInteger(node.leaseEpoch) ||
          node.leaseEpoch < 0 ||
          !node.retryable ||
          (node.recovery !== "pending" && node.recovery !== "superseded")
        )
          return false;
        found = true;
      }
    }
  } catch {
    return false;
  }
  return found;
}

export function sandboxRouteTransitionCode(
  error: unknown,
):
  | "home_unavailable_this_turn"
  | "workspace_root_changed_this_turn"
  | "native_capabilities_changed_this_attempt"
  | "provided_session_changed_this_attempt"
  | "home_backend_recovery_pending"
  | null {
  if (isPreDispatchHomeBackendRecoveryRequired(error)) {
    return "home_backend_recovery_pending";
  }
  const pending: unknown[] = [error];
  const seen = new WeakSet<object>();
  let inspected = 0;

  while (pending.length > 0 && inspected < 64) {
    const current = pending.shift();
    inspected += 1;
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);

    try {
      const record = current as Record<string, unknown>;
      if (
        (current instanceof SandboxCapabilitiesChangedError ||
          record.name === "SandboxCapabilitiesChangedError") &&
        record.code === "native_capabilities_changed_this_attempt"
      ) {
        return "native_capabilities_changed_this_attempt";
      }
      if (
        (current instanceof ProvidedSandboxSessionChangedError ||
          record.name === "ProvidedSandboxSessionChangedError") &&
        record.code === "provided_session_changed_this_attempt"
      ) {
        return "provided_session_changed_this_attempt";
      }
      if (
        (current instanceof ActiveBackendUnresolvableError ||
          record.name === "ActiveBackendUnresolvableError") &&
        record.code === "home_unavailable_this_turn"
      ) {
        return "home_unavailable_this_turn";
      }
      if (
        current instanceof RoutingWorkspaceRootChangedError ||
        current instanceof SelfhostedWorkspaceRootChangedError ||
        record.name === "RoutingWorkspaceRootChangedError" ||
        record.name === "SelfhostedWorkspaceRootChangedError"
      ) {
        return "workspace_root_changed_this_turn";
      }

      for (const key of ["cause", "error"] as const) {
        const nested = record[key];
        if (nested && typeof nested === "object") pending.push(nested);
      }
      if (Array.isArray(record.errors)) {
        pending.push(...record.errors.slice(0, 32));
      }
    } catch {
      // A hostile proxy or getter is not a route-transition proof.
    }
  }

  return null;
}

/** Backward-compatible name for callers/tests that only exercised the original
 * machine-to-home transition. */
export function isHomeSandboxTurnTransitionError(error: unknown): boolean {
  return sandboxRouteTransitionCode(error) === "home_unavailable_this_turn";
}

/** The code our Agents SDK patch puts on its run-start refusals of a live
 * provided session (root, users, groups, mounts, existing entries). */
const PROVIDED_SESSION_MANIFEST_REFUSED = "provided_session_manifest_refused";

/**
 * The Agents SDK refused to start a run on the live provided session because
 * the agent's manifest conflicts with that session's. Recognized by the code
 * the patched SDK sets, through the same bounded structural links as route
 * transitions; never from message text.
 */
export function isProvidedSessionManifestRefusal(error: unknown): boolean {
  const pending: unknown[] = [error];
  const seen = new WeakSet<object>();
  let inspected = 0;
  while (pending.length > 0 && inspected < 64) {
    const current = pending.shift();
    inspected += 1;
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    try {
      const record = current as Record<string, unknown>;
      if (current instanceof Error && record.code === PROVIDED_SESSION_MANIFEST_REFUSED)
        return true;
      for (const key of ["cause", "error"] as const) {
        const nested = record[key];
        if (nested && typeof nested === "object") pending.push(nested);
      }
      if (Array.isArray(record.errors)) pending.push(...record.errors.slice(0, 32));
    } catch {
      // An unreadable error is not a refusal.
    }
  }
  return false;
}

/**
 * A later SDK run of this attempt (after compaction, a final-reply nudge or a
 * withdrawn handover) was refused by the live session's manifest check on a
 * real backend other than the first box the attempt reached or the last one a
 * run of it checked. The session moved under the attempt (a swap or a home
 * rebound), so the same turn continues in a fresh attempt, which builds its
 * agent for the committed route.
 */
export class ProvidedSandboxSessionChangedError extends Error {
  readonly code = "provided_session_changed_this_attempt";
  readonly retryable = true;

  constructor(cause: unknown) {
    super("The live sandbox session changed during this attempt; continue in a fresh attempt.", {
      cause,
    });
    this.name = "ProvidedSandboxSessionChangedError";
  }
}

/**
 * Review captures and protective snapshots are cache/persistence housekeeping,
 * never part of cancellation correctness. A control-fenced or Temporal-cancelled
 * attempt must release its physical activity promptly so Steer/Pause can advance.
 */
export function compactionFailureReason(reason: string): string {
  return reason.startsWith("compaction summarization failed:")
    ? reason
    : `compaction summarization failed: ${reason}`;
}

export type SafeErrorDiagnostic = {
  errorClass: "WorkerOperationError";
  errorCode: "worker_operation_failed";
  status?: number;
  origin: "worker";
  historyPersistenceStage?: MandatoryHistoryPersistenceStage;
};

/**
 * Produce the only exception shape allowed in worker logs. It deliberately
 * excludes the arbitrary source message, stack, cause, response/request
 * bodies, and enumerable properties. Exact failure content belongs in the
 * permission-controlled session event, not stdout or telemetry.
 */
export function safeErrorDiagnostic(error: unknown): SafeErrorDiagnostic {
  const diagnostic: SafeErrorDiagnostic = {
    errorClass: "WorkerOperationError",
    errorCode: "worker_operation_failed",
    origin: "worker",
  };
  try {
    let statusSource = error;
    if (error instanceof MandatoryHistoryPersistenceError) {
      diagnostic.historyPersistenceStage = error.stage;
      statusSource = error.cause;
    }
    if (statusSource && typeof statusSource === "object") {
      const status = Number(
        (statusSource as { status?: unknown; statusCode?: unknown }).status ??
          (statusSource as { statusCode?: unknown }).statusCode,
      );
      if (Number.isInteger(status) && status >= 100 && status <= 599) {
        diagnostic.status = status;
      }
    }
  } catch {
    // Public diagnostics are best-effort and must never replace the exact
    // internal worker failure.
  }
  return diagnostic;
}

export function safeErrorForTelemetry(error: unknown): Error {
  const diagnostic = safeErrorDiagnostic(error);
  const safe = new Error("worker operation failed") as Error & {
    code?: string;
    status?: number;
    origin?: string;
  };
  safe.name = "WorkerOperationError";
  safe.code = diagnostic.errorCode;
  if (diagnostic.status !== undefined) safe.status = diagnostic.status;
  safe.origin = diagnostic.origin;
  return safe;
}

/**
 * Guidance appended to a definitive provider rejection. Repeating the exact
 * request cannot succeed, so the generic "send another message to retry"
 * advice is wrong here: a new prompt re-sends the same rejected history.
 */
export const COMPACTION_PROVIDER_REJECTION_GUIDANCE =
  "The provider refused this exact request, so repeating it fails the same way until the conversation changes. If a new message fails again, start a new session.";

/**
 * The provider's own error message for a failed compaction request, bounded
 * at capture. It is recorded only in the structured `providerMessage` field
 * of the session's own events (readable by the same people as the
 * conversation), never in the free-text `error`, which is also copied into
 * workspace activity for automations, and never logged.
 */
export function compactionFailureProviderMessage(error: unknown): string | null {
  return error instanceof CompactionProviderResponseError ? error.providerMessage : null;
}

export function compactionFailureReasonFromError(error: unknown): string {
  const rejection = compactionProviderRejection(error);
  if (rejection) {
    return compactionFailureReason(
      `the model provider rejected the compaction request (${describeCompactionProviderRejection(rejection)}). Active history was preserved. ${COMPACTION_PROVIDER_REJECTION_GUIDANCE}`,
    );
  }
  // An exhausted provider quota is not retried (see agentRunFailurePayload),
  // so name the refusal plainly instead of the raw diagnostic envelope.
  const quota = classifyProviderQuotaExhaustionError(error);
  if (quota) {
    return compactionFailureReason(
      `${providerQuotaExhaustedMessage(quota.scope)} Active history was preserved.`,
    );
  }
  if (
    error instanceof CompactionProviderResponseError ||
    error instanceof EmptyCompactionSummaryError
  ) {
    return compactionFailureReason(error.message);
  }
  const errorName = error instanceof Error && error.name ? error.name : "unknown error";
  return compactionFailureReason(`unexpected ${errorName}`);
}

/**
 * Exact `turn.failed` payload for a terminal compaction failure. A definitive
 * provider rejection additionally carries its closed identifier record so the
 * timeline, API consumers, and operators can name the rejected field without
 * parsing the message.
 */
export function compactionFailureTurnEventPayload(
  error: unknown,
  overrides: { error?: string } = {},
): {
  error: string;
  code: "context_compaction_failed";
  retryable: false;
  recovery: "user_message";
  compacted: false;
  providerRejection?: CompactionProviderRejection;
  providerMessage?: string;
  quotaScope?: ProviderQuotaScope;
  providerAccountRefusal?: ProviderAccountRefusal;
} {
  const rejection = compactionProviderRejection(error);
  // The same closed marker as a `provider_quota_exhausted` turn failure, so
  // clients can name the exhausted limit and offer another model here too.
  const quota = rejection ? null : classifyProviderQuotaExhaustionError(error);
  const accountRefusal = rejection ? null : chatModelProviderAccountRefusal(error);
  const providerMessage = compactionFailureProviderMessage(error);
  return {
    error: overrides.error ?? compactionFailureReasonFromError(error),
    code: "context_compaction_failed",
    retryable: false,
    recovery: "user_message",
    compacted: false,
    ...(rejection ? { providerRejection: rejection } : {}),
    ...(providerMessage ? { providerMessage } : {}),
    ...(quota ? { quotaScope: quota.scope } : {}),
    ...(accountRefusal ? { providerAccountRefusal: accountRefusal } : {}),
  };
}

/**
 * The chat model provider's own account refused the request (see
 * `classifyProviderAccountRefusal`). A function tool's provider and the
 * subscription transports, which own their account semantics, never count.
 * Operational attribution only: it changes no retry, copy or recovery.
 */
function chatModelProviderAccountRefusal(error: unknown): ProviderAccountRefusal | null {
  if (
    isCodexTransportError(error) ||
    isXaiSubscriptionTransportError(error) ||
    isClaudeSubscriptionTransportError(error) ||
    isFunctionToolProviderFailure(error)
  ) {
    return null;
  }
  return classifyProviderAccountRefusalError(error);
}

/** Mark a terminal failure with the closed provider-account refusal, if any. */
function withProviderAccountRefusal(
  error: unknown,
  failure: ReturnType<typeof baseAgentRunFailurePayload>,
): ReturnType<typeof baseAgentRunFailurePayload> {
  if (failure.retryable === true) return failure;
  const refusal = chatModelProviderAccountRefusal(error);
  return refusal ? { ...failure, providerAccountRefusal: refusal } : failure;
}

export function isCompactionSummaryFailure(error: unknown): boolean {
  return (
    error instanceof CompactionProviderResponseError || error instanceof EmptyCompactionSummaryError
  );
}

export function shouldRecoverCompactionProviderFailure(error: unknown): boolean {
  // The active sandbox route moved (another home, workspace root or native
  // capability set) before the checkpoint request left: the transport's
  // pre-dispatch route check refused it, so no provider saw it. That is the
  // same route transition an ordinary request recovers from. Failure
  // settlement continues the same turn in a fresh attempt on the new route,
  // which checkpoints there. Checked before the wrapper type: the check may
  // also throw unwrapped.
  if (sandboxRouteTransitionCode(error) !== null) return true;
  if (!(error instanceof CompactionProviderResponseError)) return false;
  // The worker's own included-usage refusal (usage exhausted or unverifiable)
  // happens before dispatch, so the checkpoint request was never sent. It
  // settles exactly like the same refusal on an ordinary request: recorded
  // against the account, then the same turn re-places or waits for capacity.
  if (findCodexCreditPolicyError(error)) return true;
  if (isCodexTransportError(error) && classifyCodexUsageLimitError(error)) return true;
  // A Claude subscription refusal on the checkpoint
  // request recovers exactly like one on an ordinary request: failure
  // settlement rotates to another account or waits for capacity on the same
  // logical turn. Its wording or retry hint never makes it a terminal quota.
  const claudeRefusal = isClaudeSubscriptionTransportError(error)
    ? classifyClaudeProviderError(error)
    : null;
  if (
    claudeRefusal?.kind === "unauthorized" ||
    claudeRefusal?.kind === "rate_limited" ||
    claudeRefusal?.kind === "forbidden"
  )
    return true;
  // Codex may reject an opaque artifact it minted itself on the compaction
  // request exactly as it can on an ordinary request. Failure settlement
  // invalidates only the exact participating artifacts and recovers the same
  // logical turn; when nothing can be invalidated it fails closed there.
  if (classifyCodexEncryptedArtifactRejection(error)) return true;
  // A ChatGPT plan that no longer includes the model refuses the compaction
  // request exactly as it refuses an ordinary one (often with an empty 400).
  // Failure settlement re-checks the plan and, when it proves the loss,
  // excludes that account for the model and fails the same turn over; an
  // unexplained rejection still fails there with typed copy.
  if (classifyCodexEntitlementRejection(error)) return true;
  return agentRunFailurePayload(error).retryable === true;
}

export function classifyContextWindowOverflowError(
  error: unknown,
): { message: string; code?: string; detail?: string } | null {
  if (isProviderSafetyRefusal(error)) return null;
  const fields = collectErrorStrings(error);
  const matched = fields.find(
    (value) =>
      /context[_\s-]*length[_\s-]*exceeded/i.test(value) ||
      /exceeds?\s+(?:the\s+)?context\s+window/i.test(value) ||
      /maximum\s+context\s+length/i.test(value) ||
      /context\s+window[^.]*exceed/i.test(value),
  );
  if (!matched) {
    return null;
  }
  const message = errorMessage(error);
  const code = fields.find((value) => /context[_\s-]*length[_\s-]*exceeded/i.test(value));
  return {
    message,
    ...(code ? { code } : {}),
    ...(matched && matched !== message ? { detail: matched } : {}),
  };
}

/**
 * Recognize an MCP transport/request timeout that escaped the SDK's per-tool
 * `mcpConfig.errorFunction` boundary. A thrown tool invocation is normally
 * converted to an `{isError:true}` tool output; however, connect/tools-list or
 * next-loop transport work can reject the stream iterator after a prior tool
 * output was already published. That is transient external backpressure, not a
 * terminal session error. Match MCP-qualified timeout text only: an unrelated
 * sandbox/model timeout and MCP's application-defined Authentication required signal must
 * retain their existing semantics.
 */
export function classifyMcpTransportTimeoutError(
  error: unknown,
): { message: string; detail?: string } | null {
  const fields = collectErrorStrings(error);
  const matchedText = fields.find(
    (value) =>
      /\bmcp\b/i.test(value) &&
      /(?:request\s+timed\s+out|request\s+timeout|\btimed\s+out\b|\btimeout\b|ETIMEDOUT)/i.test(
        value,
      ) &&
      !/authentication\s+required/i.test(value),
  );
  const sanitizedSdkTimeout = isMcpRequestTimeoutError(error);
  if (!matchedText && !sanitizedSdkTimeout) {
    return null;
  }
  const message = errorMessage(error);
  const matched = matchedText ?? fields.find((value) => /\bmcp\b/i.test(value));
  return {
    message,
    ...(matched && matched !== message ? { detail: matched } : {}),
  };
}

export function collectErrorStrings(value: unknown, seen = new WeakSet<object>()): string[] {
  if (typeof value === "string") {
    return [value];
  }
  if (!value || typeof value !== "object") {
    return [];
  }
  if (seen.has(value)) {
    return [];
  }
  seen.add(value);
  const out: string[] = [];
  // This diagnostic is already provider-owned and byte-bounded. Do not widen
  // generic detail traversal to arbitrary application payloads.
  if (value instanceof ResponsesStreamingTerminalError) out.push(value.detail);
  const record = value as Record<string, unknown>;
  for (const key of ["message", "code", "type", "name", "param"]) {
    const field = record[key];
    if (typeof field === "string" && field.length > 0) {
      out.push(field);
    }
  }
  for (const key of ["error", "cause", "response", "data"]) {
    out.push(...collectErrorStrings(record[key], seen));
  }
  return out;
}

/**
 * Compute the conversation-truth rows a reconcile pass should append, given the
 * SDK's current `state.history` and the count already persisted.
 *
 * `state.history` is a computed getter that runs the SDK's orphan-tool-call
 * pruning on every access, so it is non-monotonic: a `function_call` with no
 * settling result yet is transiently absent and a later access yields a
 * different, possibly shorter/reordered list. The old code sliced this list by
 * a blind length watermark and appended at fixed positions with
 * onConflictDoNothing, which could freeze a position with one shape and later
 * persist a `function_call_result` whose `function_call` had been pruned away in
 * an earlier slice — the orphaned tool output that 400s the Responses API and
 * bricks the session on every replay.
 *
 * Defending: structurally repair the full current history into an API-valid sequence (the
 * same pure rules the read path uses), then append only the new tail beyond the
 * watermark. A trailing dangling call is dropped here and re-evaluated next
 * pass once its result lands, so a call and its result are written together at
 * consecutive positions and a result is never persisted without its call. The
 * watermark advances to the repaired length — never past anything unwritten —
 * so a non-monotonic history can never desync it. When previously-persisted
 * rows already exceed the repaired length (e.g. legacy orphans written before
 * this fix), nothing new is appended and the watermark holds steady.
 */
/**
 * Stable+unique usage source key for one model call, used to build the per-call
 * idempotency key (`usage:model.tokens:${turnId}:${sourceKey}`). The turnId is
 * shared across a new attempt of the SAME turn (recovery, approval
 * rerun, activity retry), so the sourceKey alone must distinguish calls.
 *
 * - A provider responseId is globally stable+unique, so reuse it verbatim: a
 *   true activity retry that re-emits the same responseId correctly DEDUPES
 *   (one charge), while two distinct calls get distinct ids.
 * - Without a responseId the old synthesized key was only POSITIONAL ("response-1",
 *   "aggregate"), which collides across a re-dispatch — dispatch B's first
 *   call reuses dispatch A's "response-1" key and its charge is silently
 *   dropped (undercharge). Qualifying the synthesized key with the
 *   per-execution dispatch id (the Temporal activityId, unique per scheduled
 *   execution) makes re-dispatched calls distinct while still deduping a
 *   same-execution retry.
 */
export const STATUSLESS_UPSTREAM_CONNECTIVITY_MESSAGE =
  "unable to connect. is the computer able to access the url?";
/** Bun's exact fetch text when an upstream drops an open connection. */
export const STATUSLESS_UPSTREAM_SOCKET_CLOSED_MESSAGE =
  "the socket connection was closed unexpectedly. for more information, pass `verbose: true` in the second argument to fetch()";
const STATUSLESS_UPSTREAM_CONNECTIVITY_MESSAGES = new Set([
  STATUSLESS_UPSTREAM_CONNECTIVITY_MESSAGE,
  STATUSLESS_UPSTREAM_SOCKET_CLOSED_MESSAGE,
]);

export function isExactStatuslessUpstreamConnectivityMessage(message: string): boolean {
  return STATUSLESS_UPSTREAM_CONNECTIVITY_MESSAGES.has(message.trim().toLowerCase());
}

/**
 * Codes that mean the provider could not be reached at all: its name did not
 * resolve for now, there was no route to it, or nothing accepted the
 * connection. A dropped or slow connection (ECONNRESET, ETIMEDOUT), a name
 * that does not exist (ENOTFOUND) and TLS failures are deliberately absent:
 * they say something about the provider or its configuration, not about the
 * machine being offline.
 */
const PROVIDER_UNREACHABLE_TRANSPORT_CODE =
  /^(?:EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ENETDOWN|ConnectionRefused|FailedToOpenSocket)$/i;
/** The OpenAI SDK's message for a request that never got a response. */
const OPAQUE_CONNECTION_ERROR_MESSAGE = "Connection error.";

/**
 * Whether a statusless transport failure shows the provider was unreachable,
 * as during a lost internet connection, rather than a provider fault.
 */
export function isProviderUnreachableTransportError(error: unknown): boolean {
  let current = error;
  const seen = new Set<unknown>();
  let opaqueConnectionError = false;
  let otherCode = false;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    const value = current as { code?: unknown; message?: unknown; cause?: unknown };
    if (typeof value.code === "string" && value.code.length > 0) {
      if (PROVIDER_UNREACHABLE_TRANSPORT_CODE.test(value.code)) return true;
      otherCode = true;
    }
    if (typeof value.message === "string") {
      if (value.message.trim().toLowerCase() === STATUSLESS_UPSTREAM_CONNECTIVITY_MESSAGE) {
        return true;
      }
      if (value.message === OPAQUE_CONNECTION_ERROR_MESSAGE) opaqueConnectionError = true;
    }
    current = value.cause;
  }
  // The SDK can drop the transport cause. With no code anywhere, nothing
  // shows a provider fault, and the request never reached the provider.
  return opaqueConnectionError && !otherCode;
}

// UND_ERR_CONNECT_TIMEOUT is undici's spelling of a connection that did not
// open in time (Node's ETIMEDOUT while connecting): nothing was sent.
const TRANSIENT_TRANSPORT_CODE =
  /^(?:ECONNRESET|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|EAI_AGAIN|ECONNREFUSED|EPIPE|ENETUNREACH|EHOSTUNREACH|ENETDOWN)$/i;

/**
 * A network fault code anywhere on the Error.cause chain. SDK and runner
 * wrappers often keep the transport error only as `cause`, so the outermost
 * error's own `code` is not enough.
 */
function transientTransportCode(error: unknown): string | undefined {
  let current = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    const value = current as { code?: unknown; cause?: unknown };
    if (typeof value.code === "string" && TRANSIENT_TRANSPORT_CODE.test(value.code)) {
      return value.code;
    }
    current = value.cause;
  }
  return undefined;
}

/**
 * Closed provider codes of a safety refusal: the provider judged this
 * request's content. Claude reports one with HTTP 200 (`stop_reason:
 * "refusal"`), others with a 400 or a failed response.
 */
export const PROVIDER_SAFETY_REFUSAL_CODE =
  /^(?:content_policy_violation|content_filter|safety_violation|bio_policy|cyber_policy|misalignment_policy_violation)$/;

function providerSafetyRefusalDiagnostic(error: unknown): string | undefined {
  if (error instanceof ResponsesStreamingTerminalError) {
    return error.category === "safety" ? error.detail : undefined;
  }
  return collectErrorStrings(error).find(
    (value) =>
      PROVIDER_SAFETY_REFUSAL_CODE.test(value) ||
      /\bthis request was blocked by our safety systems\b/i.test(value),
  );
}

function isProviderSafetyRefusal(error: unknown): boolean {
  return providerSafetyRefusalDiagnostic(error) !== undefined;
}

/** Preserve the closest real HTTP status through SDK Error.cause wrappers. */
function providerHttpStatus(error: unknown): number | undefined {
  let current = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    const value = current as { status?: unknown; statusCode?: unknown; cause?: unknown };
    const status = Number(value.status ?? value.statusCode);
    if (Number.isInteger(status) && status >= 100 && status < 600) return status;
    current = value.cause;
  }
  return undefined;
}

/**
 * A fetch-layer timeout: the runtime's DOMException `TimeoutError` (message
 * "The operation timed out."), possibly wrapped by SDK/runner `cause` chains.
 * The OpenAI SDK replaces that fetch timeout with its own statusless
 * `APIConnectionTimeoutError` ("Request timed out.") and drops the original as
 * `cause`, so the SDK class is matched too (by class, never by its bare text,
 * which has no provider provenance). Confirmed Codex turns opt out of that
 * match: their SDK timeouts keep the Codex fail-closed policy however wrapped.
 * Explicit cancellation (`AbortError`) is deliberately not matched.
 */
export function isTransportTimeoutError(
  error: unknown,
  options: { matchSdkRequestTimeout?: boolean } = {},
): boolean {
  const matchSdkRequestTimeout = options.matchSdkRequestTimeout !== false;
  let current: unknown = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    const value = current as { name?: unknown; message?: unknown; cause?: unknown };
    if (value.name === "TimeoutError" || value.message === "The operation timed out.") {
      return true;
    }
    if (
      matchSdkRequestTimeout &&
      (current instanceof APIConnectionTimeoutError || value.name === "APIConnectionTimeoutError")
    ) {
      return true;
    }
    current = value.cause;
  }
  return false;
}

export function isTransientProviderError(error: unknown): boolean {
  if (error instanceof ResponsesStreamingTerminalError) {
    return error.category === "unavailable";
  }
  // A semantic refusal can arrive inside a 5xx transport envelope.
  if (isProviderSafetyRefusal(error)) return false;
  const status = providerHttpStatus(error);
  // A real HTTP status is AUTHORITATIVE: a 5xx is transient, and ANY other status
  // (4xx validation/auth/404, plus the 429 the earlier branches already handled) is
  // a request fault that must NOT auto-retry — even if its body happens to read like
  // "connection error" or "overloaded". The code/message heuristics below apply ONLY
  // when no status survived: a network fault or an SDK-rethrown bare Error.
  if (status !== undefined && Number.isFinite(status)) {
    return status >= 500 && status < 600;
  }
  if (transientTransportCode(error)) return true;
  const message = errorMessage(error);
  if (isExactStatuslessUpstreamConnectivityMessage(message)) {
    return true;
  }
  // A statusless error is typically a provider error event in the middle of a
  // streamed response. One that tells the caller to retry (for example an
  // OpenAI-compatible server that produced a malformed tool call) is a bad
  // generation, not a request fault.
  return /overloaded|an error occurred while processing your request|connection error|service unavailable|bad gateway|gateway timeout|\bplease (?:retry|try again)\b/i.test(
    message,
  );
}

/** An explicit `usage_limit_reached` type or code string anywhere on the error chain. */
function hasCodexUsageLimitType(error: unknown): boolean {
  return collectErrorStrings(error).some((value) => value.includes(CODEX_USAGE_LIMIT_ERROR_TYPE));
}

/**
 * Recognize an exhausted API-key provider quota (a daily or monthly allowance,
 * a free-tier day cap, or an account out of credits) as distinct from an
 * ordinary per-minute rate limit. Retrying within the bounded same-turn budget
 * cannot succeed, so the turn fails promptly instead. Subscription transports
 * own their quota semantics through credential rotation and durable capacity
 * waits, so a Codex, SuperGrok or Claude subscription transport error never
 * classifies here.
 */
export function classifyProviderQuotaExhaustionError(
  error: unknown,
): ProviderQuotaExhaustion | null {
  if (
    isCodexTransportError(error) ||
    isXaiSubscriptionTransportError(error) ||
    isClaudeSubscriptionTransportError(error) ||
    isFunctionToolProviderFailure(error)
  )
    return null;
  // The same reader the OpenAI SDK retry veto uses, so the two never disagree.
  return classifyProviderQuotaError(error);
}

/**
 * An error a function tool threw out of its own provider call (an image
 * gateway, a speech API) is evidence about that tool's provider, never about
 * the chat model's account: its 402 or 429 must not read as the chat model
 * being out of credits or rate limited. Subscription transports keep their
 * own semantics, since a subscription tool shares the chat model's account.
 */
export function isFunctionToolProviderFailure(error: unknown): boolean {
  if (
    isCodexTransportError(error) ||
    isXaiSubscriptionTransportError(error) ||
    isClaudeSubscriptionTransportError(error)
  ) {
    return false;
  }
  const graph = structuredRecoveryCauseGraph(error);
  return graph !== null && [...graph.keys()].some((node) => node instanceof ToolCallError);
}

export const TOOL_PROVIDER_REFUSED_CODE = "tool_provider_refused";

type SandboxServiceFailure = {
  code:
    | typeof SANDBOX_CAPACITY_UNAVAILABLE_CODE
    | typeof SANDBOX_SERVICE_UNAVAILABLE_CODE
    | typeof SANDBOX_SERVICE_REFUSED_CODE;
  retryable: boolean;
  message: string;
  /** An uncertain mutation outcome in the same failure: it vetoes any retry. */
  uncertain?: string;
};

/** Sibling or wrapper outcomes that forbid an automatic replay of the turn. */
function isUncertainMutationOutcome(node: unknown): boolean {
  return (
    isRoutingMutationOutcomeUnknownError(node) ||
    isRoutingMutationOutputRejectedError(node) ||
    isRawProviderCommandOutcomeUnknown(node) ||
    isModalCommandStartOutcomeUnknownError(node) ||
    isProviderCommandObservationUnavailableError(node)
  );
}

/**
 * Whether a mutation in this failure may already have taken effect. A
 * transport failing around it proves nothing about the mutation itself.
 */
function hasUncertainMutationOutcome(error: unknown): boolean {
  const graph = structuredRecoveryCauseGraph(error);
  return (graph ? [...graph.keys()] : causeChain(error)).some(isUncertainMutationOutcome);
}

/**
 * A sandbox service's typed failure at any wrapper depth: `cause` chains, the
 * agents SDK's ToolCallError (`.error`) when a lazily provisioned sandbox fails
 * inside a tool call, and AggregateError members. Compute's ComputeControlError
 * and a provider SDK's typed capacity error (E2B ServiceBusyError) count; a
 * capacity refusal wins over any other sandbox service failure in the graph.
 * Retry authority follows the error's own kind, and an uncertain mutation
 * outcome anywhere in the same graph vetoes it, as for every other recovery.
 */
function findSandboxServiceFailure(error: unknown): SandboxServiceFailure | null {
  const graph = structuredRecoveryCauseGraph(error);
  const nodes = graph ? [...graph.keys()] : [error];
  const compute = nodes.filter((node): node is ComputeControlError => {
    return node instanceof ComputeControlError;
  });
  const computeCapacity = compute.find((node) => node.kind === "no_capacity");
  const providerCapacity = nodes.find(isSandboxProviderCapacityError);
  const found = computeCapacity ?? providerCapacity ?? compute[0];
  if (!found) return null;
  const message = found instanceof Error ? found.message : String(found);
  const capacity = found === computeCapacity || found === providerCapacity;
  const retryable = found instanceof ComputeControlError ? found.retryable : true;
  if (!capacity && !retryable) {
    return { code: SANDBOX_SERVICE_REFUSED_CODE, retryable: false, message };
  }
  const code = capacity ? SANDBOX_CAPACITY_UNAVAILABLE_CODE : SANDBOX_SERVICE_UNAVAILABLE_CODE;
  return { code, retryable, message, ...uncertainMutationOutcome(graph, nodes) };
}

/** The first uncertain mutation outcome in the graph; an unreadable graph is uncertain too. */
function uncertainMutationOutcome(
  graph: Map<object, Set<object>> | null,
  nodes: unknown[],
): { uncertain?: string } {
  if (!graph) return { uncertain: "the failure's cause graph could not be read" };
  const node = nodes.find(isUncertainMutationOutcome);
  if (node === undefined) return {};
  return { uncertain: node instanceof Error ? node.message : String(node) };
}

/**
 * Platform sandbox setup failed only because the machine agent did not answer
 * (see SandboxSetupAgentUnavailableError). No model-requested command reached
 * the box, so the same turn retries with the bounded sandbox-setup recovery
 * budget. An uncertain mutation outcome in the same failure, or an unreadable
 * graph, still forbids the replay.
 */
function sandboxSetupAgentUnavailableFailure(
  error: unknown,
): ReturnType<typeof baseAgentRunFailurePayload> | null {
  const graph = structuredRecoveryCauseGraph(error);
  const nodes = graph ? [...graph.keys()] : [error];
  const setup = nodes.find((node) => node instanceof SandboxSetupAgentUnavailableError);
  if (!setup) return null;
  const { uncertain } = uncertainMutationOutcome(graph, nodes);
  if (uncertain !== undefined) return null;
  return {
    error:
      "The sandbox's agent did not answer while the sandbox was being set up, and nothing the model asked for ran. The same turn will retry after a short delay.",
    code: "sandbox_command_start_unavailable",
    retryable: true,
    detail: setup.message,
  };
}

/**
 * The sandbox could not start programs (see SandboxMachineRestartingError and
 * SandboxProcessStartFailedError). A restarted box retries the same turn; any
 * other process-start failure, typed or only marked in a wrapper's text, stops
 * the turn with short copy, never the agent's raw message or command text.
 */
function sandboxProcessStartFailure(
  error: unknown,
): ReturnType<typeof baseAgentRunFailurePayload> | null {
  const graph = structuredRecoveryCauseGraph(error);
  const nodes = graph ? [...graph.keys()] : [error];
  const notSaved = nodes.find((node) => node instanceof SandboxBoxNotSavedError);
  if (notSaved instanceof SandboxBoxNotSavedError) {
    return { error: notSaved.message, code: SANDBOX_PROCESS_START_FAILED_CODE, retryable: false };
  }
  const back = nodes.find((node) => node instanceof SandboxMachineBackError);
  if (back instanceof SandboxMachineBackError) {
    const { uncertain } = uncertainMutationOutcome(graph, nodes);
    if (uncertain === undefined) {
      // The box was not restarted: an ordinary sandbox wait, not a restart.
      return { error: back.message, code: "sandbox_command_start_unavailable", retryable: true };
    }
  }
  const restarting = nodes.find((node) => node instanceof SandboxMachineRestartingError);
  if (restarting instanceof SandboxMachineRestartingError) {
    const { uncertain } = uncertainMutationOutcome(graph, nodes);
    if (uncertain === undefined) {
      return {
        error: restarting.message,
        code: SANDBOX_MACHINE_RESTARTING_CODE,
        retryable: true,
      };
    }
  }
  const failed = nodes.find((node) => node instanceof SandboxProcessStartFailedError);
  if (failed instanceof SandboxProcessStartFailedError) {
    return {
      error: failed.message,
      code: SANDBOX_PROCESS_START_FAILED_CODE,
      retryable: false,
      detail: failed.detail,
    };
  }
  if (restarting || back || isSandboxProcessStartFailure(error)) {
    return {
      error:
        "The workspace machine can't start programs, so this turn stopped. Retry in a moment, or start a new chat if it keeps failing.",
      code: SANDBOX_PROCESS_START_FAILED_CODE,
      retryable: false,
      detail: sanitizeSandboxProcessStartMessage(errorMessage(error)).slice(0, 2_000),
    };
  }
  return null;
}

/**
 * The failure is the attempt that asked to replace its Modal box (see
 * SandboxMachineReplacingError), as opposed to a later attempt the same
 * rotation fenced.
 */
export function isSandboxMachineReplacing(error: unknown): boolean {
  const graph = structuredRecoveryCauseGraph(error);
  const nodes = graph ? [...graph.keys()] : [error];
  return nodes.some((node) => node instanceof SandboxMachineReplacingError);
}

const SANDBOX_FAILURE_SUBJECT = {
  [SANDBOX_CAPACITY_UNAVAILABLE_CODE]: "No sandbox capacity is available right now",
  [SANDBOX_SERVICE_UNAVAILABLE_CODE]: "The sandbox service is temporarily unavailable",
  [SANDBOX_SERVICE_REFUSED_CODE]: "The sandbox service refused to provide a sandbox for this turn",
} as const;

function sandboxServiceFailurePayload(failure: SandboxServiceFailure) {
  const retryable = failure.retryable && failure.uncertain === undefined;
  return {
    error: `${SANDBOX_FAILURE_SUBJECT[failure.code]}. ${
      retryable
        ? "The same turn will retry after a short delay."
        : failure.uncertain !== undefined
          ? "This turn stopped without retrying because an earlier sandbox action may already have taken effect."
          : "This turn stopped without retrying."
    }`,
    code: failure.code,
    retryable,
    // Diagnostic only: the person-facing text never appends sandbox service text.
    detail:
      failure.uncertain !== undefined
        ? `${failure.uncertain} (${failure.message})`
        : failure.message,
  };
}

/** Classifier results that name the chat model or its provider. */
const MODEL_PROVIDER_FAILURE_CODES: ReadonlySet<string> = new Set([
  "provider_unavailable",
  "provider_rate_limited",
  "provider_quota_exhausted",
]);

/**
 * A sandbox provider SDK's HTTP failure (for example a Daytona or E2B 5xx or
 * 429, wrapped by the agents SDK as SandboxProviderError) concerns the sandbox,
 * not the chat model. Keep the classifier's retry authority; change only the
 * label and copy so the model is never blamed.
 */
function withSandboxProviderAttribution(
  error: unknown,
  failure: ReturnType<typeof baseAgentRunFailurePayload>,
): ReturnType<typeof baseAgentRunFailurePayload> {
  if (!failure.code || !MODEL_PROVIDER_FAILURE_CODES.has(failure.code)) return failure;
  const graph = structuredRecoveryCauseGraph(error);
  const nodes = graph ? [...graph.keys()] : [];
  const provider = nodes.find(isSandboxProviderError);
  if (!provider) return failure;
  return sandboxServiceFailurePayload({
    code: SANDBOX_SERVICE_UNAVAILABLE_CODE,
    retryable: failure.retryable === true,
    message: provider instanceof Error ? provider.message : String(provider),
    ...uncertainMutationOutcome(graph, nodes),
  });
}

/** A refusal raised by a Claude subscription (OAuth) transport, at any wrapper depth. */
export function isClaudeSubscriptionTransportError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current instanceof Error; depth++) {
    if (
      (current instanceof AnthropicRequestError && current.subscription) ||
      (current instanceof AnthropicProviderRejection && current.subscriptionHttpPermissionRefusal)
    )
      return true;
    current = current.cause;
  }
  return false;
}

/**
 * SuperGrok's classification of a failed model request as a shared provider
 * outcome (the adapter's `classifyError`, SuperGrok track X1b): a refresh
 * relogin or a marked 401 is `unauthorized`, a marked 403 `forbidden`, and a
 * marked 429 or HTTP 200 SSE capacity terminal `rate_limited` with the
 * provider's retry time (null when it gave none: the adapter's fallback
 * applies). Anything else, a provider safety refusal included, is null: not
 * a refusal of the account.
 */
export function classifyXaiProviderError(error: unknown): ProviderErrorOutcome | null {
  if (isProviderSafetyRefusal(error)) return null;
  // An outdated Opengeni client is a platform release fault, not the
  // account's: it must never mark the account unauthorized or forbidden.
  if (classifyXaiSubscriptionClientOutdatedError(error)) return null;
  let relogin: unknown = error;
  for (let depth = 0; depth < 6 && relogin && typeof relogin === "object"; depth += 1) {
    if (relogin instanceof XaiSubscriptionReloginRequired) {
      return { kind: "unauthorized" };
    }
    relogin = (relogin as Record<string, unknown>).cause;
  }
  if (!isXaiSubscriptionTransportError(error)) return null;
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    const value = current as Record<string, unknown>;
    const body =
      value.error && typeof value.error === "object"
        ? (value.error as Record<string, unknown>)
        : null;
    const status = Number(value.status ?? value.statusCode ?? body?.status ?? body?.statusCode);
    const code = String(value.code ?? body?.code ?? "").toLowerCase();
    if (status === 401 || code === "unauthorized" || code === "invalid_token") {
      return { kind: "unauthorized" };
    }
    if (status === 403) {
      return { kind: "forbidden" };
    }
    const message = String(value.message ?? body?.message ?? "");
    if (
      isXaiSubscriptionRateLimitDiagnostic({
        code,
        message,
        status: Number.isInteger(status) ? status : null,
      })
    ) {
      return { kind: "rate_limited", retryAfterMs: providerRetryAfterMs(error) };
    }
    current = value.cause;
  }
  return null;
}

// The generic turn-failure boundary also receives application/provider errors.
// A five-character code or generic severity alone does not establish a driver error.
function findPostgresDriverError(error: unknown): Record<string, unknown> | null {
  for (const record of nestedErrorRecords(error)) {
    if (record.name === "PostgresError") return record;
  }
  return null;
}

function isRawDatabaseQueryError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "query" in error &&
    typeof error.query === "string" &&
    "params" in error &&
    Array.isArray(error.params)
  );
}

function anthropicRequestDiagnostic(error: unknown): AnthropicRequestError | undefined {
  if (error instanceof AnthropicRequestError) return error;
  return error instanceof Error && error.cause instanceof AnthropicRequestError
    ? error.cause
    : undefined;
}

function isRawProviderCommandOutcomeUnknown(error: unknown): boolean {
  try {
    return (
      error instanceof ProviderCommandInputOutcomeUnknownError ||
      error instanceof ProviderCommandStartOutcomeUnknownError
    );
  } catch {
    return false;
  }
}

export function agentRunFailurePayload(
  error: unknown,
  options: { isCodexTurn?: boolean } = {},
): ReturnType<typeof baseAgentRunFailurePayload> {
  return withUncertainMutationVeto(
    error,
    withProviderAccountRefusal(
      error,
      withProviderCondition(
        error,
        withSandboxProviderAttribution(
          error,
          withProviderWebPageExplained(classifyAgentRunFailurePayload(error, options)),
        ),
      ),
    ),
  );
}

/**
 * A retryable failure around a mutation whose outcome is unknown (a routed
 * write that could not be settled, a command that may have started) stays
 * terminal: replaying the turn could apply the effect twice. Typed recoveries
 * already veto this themselves; this covers the generic transport classes,
 * whose cause-chain match cannot see the mutation wrapped around it.
 */
function withUncertainMutationVeto(
  error: unknown,
  failure: ReturnType<typeof baseAgentRunFailurePayload>,
): ReturnType<typeof baseAgentRunFailurePayload> {
  if (failure.retryable !== true || !hasUncertainMutationOutcome(error)) return failure;
  return automaticRecoveryUnavailableFailure(failure);
}

const PROVIDER_WEB_PAGE = /^(\d{3})\s+(?:<!doctype html|<html)/i;
const PAGE_TITLE = /<title[^>]*>([^<]{1,120})<\/title>/i;

/**
 * A provider address that serves a web page (a wrong base URL, a proxy or a
 * sign-in page) instead of its API surfaces as the SDK's `<status> <html…>`
 * message. Say what happened instead of showing the page's markup.
 */
function withProviderWebPageExplained(
  failure: ReturnType<typeof baseAgentRunFailurePayload>,
): ReturnType<typeof baseAgentRunFailurePayload> {
  const page = PROVIDER_WEB_PAGE.exec(failure.error);
  if (!page) return failure;
  const title = PAGE_TITLE.exec(failure.error)?.[1]?.trim();
  return {
    ...failure,
    error: `The model provider's address answered with a web page (HTTP ${page[1]}) instead of an API response. Check the provider's base URL in its settings.`,
    ...(title && !failure.detail ? { detail: `Page title: ${title}` } : {}),
  };
}

/** The typed host-backend refusal anywhere in an error's cause chain. */
export function findSandboxBackendNotServedError(
  error: unknown,
): SandboxBackendNotServedError | null {
  const seen = new Set<unknown>();
  for (let current = error; current && typeof current === "object";) {
    if (current instanceof SandboxBackendNotServedError) return current;
    if (seen.has(current) || seen.size >= 16) return null;
    seen.add(current);
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/**
 * A plan compute-bound refusal anywhere in an error's cause graph: `cause`
 * chains, AggregateError members, and the agents SDK's ToolCallError
 * (`.error`), since a lazily started box is refused inside a tool call.
 */
export function findSandboxOrganizationBoxLimitError(
  error: unknown,
): SandboxOrganizationBoxLimitError | null {
  const graph = structuredRecoveryCauseGraph(error);
  const nodes = graph ? [...graph.keys()] : causeChain(error);
  return (
    nodes.find(
      (node): node is SandboxOrganizationBoxLimitError =>
        node instanceof SandboxOrganizationBoxLimitError,
    ) ?? null
  );
}

/** Up to 16 `cause` links, for when the full graph walk gives up. */
function causeChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  for (let current = error; current && typeof current === "object";) {
    if (chain.includes(current) || chain.length >= 16) break;
    chain.push(current);
    try {
      current = (current as { cause?: unknown }).cause;
    } catch {
      break;
    }
  }
  return chain;
}

/**
 * Record the closed provider condition on a retryable model-provider failure so
 * clients can say "overloaded" rather than a generic outage. Presentation
 * evidence only: retry authority and pacing are decided by `code`.
 */
function withProviderCondition(
  error: unknown,
  failure: ReturnType<typeof baseAgentRunFailurePayload>,
): ReturnType<typeof baseAgentRunFailurePayload> {
  if (failure.code === "provider_rate_limited") {
    return { ...failure, providerCondition: "rate_limited" };
  }
  if (failure.code !== "provider_unavailable") return failure;
  if (failure.timeoutClass) return { ...failure, providerCondition: "unresponsive" };
  return {
    ...failure,
    providerCondition: isProviderOverloadError(error, failure) ? "overloaded" : "unavailable",
  };
}

/** HTTP 529, Anthropic `overloaded_error`, or explicit provider "overloaded" wording. */
export function isProviderOverloadError(
  error: unknown,
  failure: { error?: string; detail?: string } = {},
): boolean {
  if (providerHttpStatus(error) === 529) return true;
  const anthropic = anthropicRequestDiagnostic(error);
  return [...collectErrorStrings(error), anthropic?.detail, failure.error, failure.detail].some(
    (value) => typeof value === "string" && /\boverload(?:ed)?(?:_error)?\b/i.test(value),
  );
}

/** Retry authority must not depend on the looser presentation-only overload label. */
export function providerRecoveryCode(
  error: unknown,
  failure: { code?: string; retryable?: boolean; timeoutClass?: string },
): string | undefined {
  if (
    failure.code === "mcp_transport_unavailable" &&
    failure.retryable &&
    isFirstPartyMcpSetupUnavailableError(error)
  ) {
    return FIRST_PARTY_MCP_SETUP_UNAVAILABLE_CODE;
  }
  if (
    failure.code === "mcp_transport_unavailable" &&
    failure.retryable &&
    isMcpServiceUnavailableError(error)
  ) {
    return MCP_SERVICE_UNAVAILABLE_RECOVERY_CODE;
  }
  if (
    (failure.code === "provider_unavailable" ||
      failure.code === "upstream_connectivity_unavailable") &&
    failure.retryable &&
    !failure.timeoutClass &&
    providerHttpStatus(error) === undefined &&
    !isFunctionToolProviderFailure(error) &&
    isProviderUnreachableTransportError(error)
  ) {
    return PROVIDER_UNREACHABLE_RECOVERY_CODE;
  }
  if (failure.code !== "provider_unavailable" || !failure.retryable) return failure.code;
  const status = providerHttpStatus(error);
  let current = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    if (
      current instanceof AnthropicRequestError &&
      status !== undefined &&
      status >= 500 &&
      status < 600 &&
      (status === 529 || current.errorType === "overloaded_error")
    ) {
      return PROVIDER_OVERLOAD_RECOVERY_CODE;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return failure.code;
}

/** Transport failures that are terminal on ordinary requests only because replay could repeat effects. */
const REPLAY_SAFE_CHECKPOINT_TRANSPORT_CODES: ReadonlySet<string> = new Set([
  "invalid_sse_terminal",
  CODEX_RESPONSE_TIMEOUT_ERROR_TYPE,
]);

/**
 * A checkpoint failure whose diagnostics carry nothing but an error name: no
 * HTTP status, response, request id, provider code, type, field, stream event
 * or rejection reason. The provider never answered.
 */
function isUnansweredCompactionProviderFailure(
  error: unknown,
): error is CompactionProviderResponseError {
  if (!(error instanceof CompactionProviderResponseError)) return false;
  return Object.entries(error.diagnostics).every(
    ([key, value]) => key === "errorName" || value === null || value === undefined,
  );
}

function classifyAgentRunFailurePayload(
  error: unknown,
  options: { isCodexTurn?: boolean } = {},
): ReturnType<typeof baseAgentRunFailurePayload> {
  // EU-only inference refused the route before anything was sent. It is the
  // same answer on every retry, however an SDK or runner wrapped it.
  const regionRestricted = findInferenceRegionRestrictedError(error);
  if (regionRestricted) {
    return {
      error: regionRestricted.message,
      code: regionRestricted.code,
      retryable: false,
      model: regionRestricted.modelName,
    };
  }
  // The deployment does not serve the session's host sandbox backend. Nothing
  // was built, and every retry gives the same answer, however the
  // provisioning path wrapped it.
  const backendNotServed = findSandboxBackendNotServedError(error);
  if (backendNotServed) {
    return {
      error: backendNotServed.message,
      code: backendNotServed.code,
      retryable: false,
    };
  }
  // The organization's plan allows no sandbox now: a held or denied
  // organization that has not paid, or a Free organization (or person) past
  // today's box time. Neither frees on its own within the turn, so the turn
  // fails with the person-facing reason instead of waiting.
  const computeRefusal = findSandboxOrganizationBoxLimitError(error);
  if (computeRefusal) {
    return { error: computeRefusal.message, code: computeRefusal.code, retryable: false };
  }
  // The chat's personal machine isn't allowed for this turn. Its cause is the
  // database's refusal, which is not a database fault: the machine's owner
  // allows it again, and retrying without that gives the same answer.
  const machineAccess = findPersonalMachineAccessRequiredError(error);
  if (machineAccess) {
    return { error: machineAccess.message, code: machineAccess.code, retryable: false };
  }
  // A checkpoint (compaction) request only summarizes history: it runs no
  // tools and its output is discarded unless it completes. A stream that ended
  // without a terminal event or timed out is therefore safe to send again,
  // unlike the same failure on an ordinary request, so recover the same turn.
  if (
    error instanceof CompactionProviderResponseError &&
    error.code !== undefined &&
    REPLAY_SAFE_CHECKPOINT_TRANSPORT_CODES.has(error.code)
  ) {
    // Keep the cause on every retry and on an exhausted terminal: the
    // checkpoint diagnostics (transport code, status, request), and for a
    // timeout its own class, request and whether a response was observed.
    const timeout =
      error.code === CODEX_RESPONSE_TIMEOUT_ERROR_TYPE
        ? classifyCodexResponseTimeoutError(error.cause ?? error)
        : null;
    return {
      error: "The context checkpoint request did not finish. The same turn will retry it.",
      code: "provider_unavailable",
      retryable: true,
      ...(timeout
        ? {
            timeoutClass: timeout.timeoutClass,
            responseObserved: timeout.responseObserved,
            ...(timeout.requestId ? { requestId: timeout.requestId } : {}),
          }
        : {}),
      detail: error.message,
    };
  }
  const sizeError = findAnthropicRequestSizeError(error);
  if (sizeError)
    return {
      error: sizeError.message,
      code: sizeError.code,
      retryable: false,
      requestSize: sizeError.requestSize,
      ...(sizeError.request_id ? { requestId: sizeError.request_id } : {}),
    };
  const graph = structuredRecoveryCauseGraph(error);
  const nodes = graph ? [...graph.keys()] : [];
  const outputRejected = nodes.find(isRoutingMutationOutputRejectedError);
  if (outputRejected) {
    // A known receipt applies only to its own mutation. Uncertain peers retain
    // their established terminal classification, regardless of SDK graph order.
    const unknown = nodes.find(
      (node) =>
        isRoutingMutationOutcomeUnknownError(node) ||
        isModalCommandStartOutcomeUnknownError(node) ||
        isProviderCommandObservationUnavailableError(node) ||
        isRawProviderCommandOutcomeUnknown(node),
    );
    if (unknown) return { ...baseAgentRunFailurePayload(unknown, options), retryable: false };
    return {
      error: outputRejected.message,
      code: outputRejected.code,
      retryable: false,
    };
  }
  const expired = nodes.find((node) => node instanceof ProviderOverloadRecoveryExpiredError);
  if (expired instanceof ProviderOverloadRecoveryExpiredError) return expired.failure;
  const failure = baseAgentRunFailurePayload(error, options);
  // A checkpoint request that failed before any provider answer (no status,
  // response, code or type anywhere in its cause chain) changed nothing and
  // proved nothing about the history: a dropped connection, a fetch that
  // never left, a pre-dispatch check. The next request may pass, so retry the
  // same turn under the bounded provider recovery policy rather than failing
  // it and holding the session. Only the unclassified fallback and the
  // generic transport timeout are replaced; every other typed failure above
  // keeps its own classification.
  if (
    ((failure.code === undefined && failure.retryable === undefined) ||
      (failure.code === "provider_unavailable" && failure.timeoutClass === "transport")) &&
    isUnansweredCompactionProviderFailure(error)
  ) {
    return {
      error: "The context checkpoint request did not finish. The same turn will retry it.",
      code: "provider_unavailable",
      retryable: true,
      ...(failure.timeoutClass === "transport" ? { timeoutClass: "transport" as const } : {}),
      detail: error.message,
    };
  }
  const diagnostic = materializationVerificationDiagnostic(error);
  const anthropic = anthropicRequestDiagnostic(error);
  if (anthropic) {
    const authenticationRejected =
      anthropic.status === 401 &&
      (error === anthropic ||
        (error instanceof Error && (error as Error & { status?: unknown }).status === 401));
    return {
      ...failure,
      code:
        failure.code ??
        (authenticationRejected ? "anthropic_authentication_error" : anthropic.code),
      retryable: failure.retryable ?? false,
      ...(anthropic.detail ? { detail: anthropic.detail } : {}),
      ...(anthropic.request_id ? { requestId: anthropic.request_id } : {}),
    };
  }
  // A malformed completed Claude response: keep what it held (stop reason,
  // block types) so the failure explains itself.
  const protocol =
    error instanceof AnthropicProtocolError
      ? error
      : error instanceof Error && error.cause instanceof AnthropicProtocolError
        ? error.cause
        : undefined;
  if (protocol?.detail)
    return {
      ...failure,
      detail: protocol.detail,
      ...(protocol.requestId ? { requestId: protocol.requestId } : {}),
    };
  return diagnostic ? { ...failure, materializationDiagnostic: diagnostic } : failure;
}

/** Keep Anthropic provider text on terminal failures, never recovery events. */
export function agentRunRecoveryFailurePayload(
  error: unknown,
  failure: ReturnType<typeof agentRunFailurePayload>,
): ReturnType<typeof agentRunFailurePayload> {
  if (!anthropicRequestDiagnostic(error)) return failure;
  // Project a copy: retry exhaustion still needs the terminal diagnostic.
  const recovery = { ...failure };
  delete recovery.detail;
  return recovery;
}

function baseAgentRunFailurePayload(
  error: unknown,
  options: { isCodexTurn?: boolean } = {},
): {
  error: string;
  code?: string;
  retryable?: boolean;
  detail?: string;
  timeoutClass?: string;
  responseObserved?: boolean;
  requestId?: string;
  eventCount?: number;
  lastEventType?: string;
  silenceDurationMs?: number;
  correlationId?: string;
  stage?: string;
  sqlState?: string | null;
  attempts?: number;
  retryOutcome?: string;
  database?: SafeDatabaseErrorFacts;
  historyPersistenceStage?: MandatoryHistoryPersistenceStage;
  mcpTransportDiagnostic?: McpTransportRequestFailureDiagnostic;
  materializationDiagnostic?: MaterializationVerificationDiagnostic;
  requestSize?: AnthropicRequestSize;
  quotaScope?: ProviderQuotaScope;
  /** Closed provider-account refusal for operational attribution; never changes retries or copy. */
  providerAccountRefusal?: ProviderAccountRefusal;
  /** Closed Codex plan key on `codex_plan_entitlement` / `codex_request_rejected`. */
  planType?: string | null;
  /** Product model id a `codex_plan_entitlement` or model-provider recovery failure refers to. */
  model?: string | null;
  /** Display label of the turn's model on model-provider recovery evidence. */
  modelLabel?: string;
  /** Display label of the serving provider on model-provider recovery evidence. */
  providerLabel?: string;
  /** Closed transient provider condition on `provider_unavailable` / `provider_rate_limited`. */
  providerCondition?: ProviderCondition;
  /**
   * Bounded provider `code` / `type` of a streamed Responses terminal that was
   * rejected without retry, so an unrecognized provider signal is diagnosable
   * from the turn record. Structural identifiers only, never message content.
   */
  providerErrorCode?: string;
  providerErrorType?: string;
  recoveryExhausted?: boolean;
  providerRecoveryCount?: number;
  maxProviderRecoveryCount?: number;
  providerRecoveryExhaustedReason?: "deadline" | "retry_limit" | "invalid_clock";
} {
  if (error instanceof KnowledgeLearningScopeChangedError) {
    return { error: error.message, code: error.code, retryable: false };
  }
  if (error instanceof SandboxMaterializationVerificationError) {
    return {
      error: error.message,
      code: error.code,
      retryable: false,
      materializationDiagnostic: error.diagnostic,
    };
  }
  if (error instanceof RetainedAttachmentTransportLimitError) {
    return { error: error.message, code: "retained_attachment_transport_limit", retryable: false };
  }
  if (findRetainedAttachmentUnavailableError(error)) {
    // Storage may lag after a replica outage. The same turn retries with the
    // connectivity backoff and never continues without the image's pixels.
    return {
      error:
        "An image from earlier in this conversation can't be read from storage right now. The same turn will retry after a short delay.",
      code: RETAINED_ATTACHMENT_UNAVAILABLE_CODE,
      retryable: true,
    };
  }
  if (error instanceof MandatoryHistoryPersistenceError) {
    const databaseFailure =
      isSessionEventPersistenceError(error.cause) ||
      findPostgresDriverError(error.cause) !== null ||
      isRawDatabaseQueryError(error.cause);
    const underlying = databaseFailure
      ? agentRunFailurePayload(error.cause, options)
      : {
          error: error.cause instanceof Error ? error.cause.message : String(error.cause),
        };
    return {
      ...underlying,
      historyPersistenceStage: error.stage,
    };
  }
  // Raw ORM wrappers can contain the full SQL and its parameters. Classify a
  // real driver before provider message heuristics; the original cause stays
  // available to internal diagnostics. This payload grants no replay authority.
  const postgresDriverError = findPostgresDriverError(error);
  const rawOrmFailure = isRawDatabaseQueryError(error);
  if ((postgresDriverError || rawOrmFailure) && !isSessionEventPersistenceError(error)) {
    const database = safeDatabaseErrorFacts(postgresDriverError ?? error);
    const sqlState = postgresDriverError ? nestedPostgresSqlState(postgresDriverError) : null;
    return {
      error: "A database error occurred.",
      code: databaseFailureCode(sqlState),
      sqlState,
      ...(Object.keys(database).length > 0 ? { database } : {}),
    };
  }
  // The sandbox control service's own typed failure (for example compute's
  // 503 no_capacity while creating or waking a box) concerns the sandbox,
  // never the chat model. Its HTTP status would otherwise read as a model
  // provider 5xx below. Retry authority follows the error's own kind.
  const sandboxService = findSandboxServiceFailure(error);
  if (sandboxService) return sandboxServiceFailurePayload(sandboxService);
  const setupAgentUnavailable = sandboxSetupAgentUnavailableFailure(error);
  if (setupAgentUnavailable) return setupAgentUnavailable;
  const processStart = sandboxProcessStartFailure(error);
  if (processStart) return processStart;
  if (error instanceof AnthropicSizeRecoveryExhaustedError) {
    return { error: error.message, code: error.code, retryable: false };
  }
  if (error instanceof AnthropicProviderRejection) {
    return {
      error: error.message,
      code: error.code === "content_policy_violation" ? "provider_safety_refusal" : error.code,
      retryable: false,
      ...(error.request_id ? { requestId: error.request_id } : {}),
    };
  }
  const safetyRefusalDiagnostic = providerSafetyRefusalDiagnostic(error);
  if (safetyRefusalDiagnostic !== undefined) {
    return {
      error:
        "The model provider blocked this request through its safety systems. Automatic retries stopped.",
      code: "provider_safety_refusal",
      retryable: false,
      detail: safetyRefusalDiagnostic,
    };
  }
  if (error instanceof ResponsesStreamingTerminalError) {
    const quota =
      error.category === "unknown" || error.category === "rate_limit"
        ? classifyProviderQuotaExhaustionError({
            code: error.code,
            error: { code: error.code, type: error.type, message: error.detail },
            retryAfterSeconds: error.retryAfterSeconds,
          })
        : null;
    if (quota) {
      return {
        error: providerQuotaExhaustedMessage(quota.scope),
        code: PROVIDER_QUOTA_EXHAUSTED_CODE,
        retryable: false,
        quotaScope: quota.scope,
        detail: error.detail,
      };
    }
    const rejected = error.category === "unknown" || error.category === "request";
    return {
      error:
        error.category === "rate_limit"
          ? "Model provider rate limit hit. Try again in a minute or lower the reasoning effort."
          : error.category === "unavailable"
            ? "The model provider is temporarily unavailable. The same turn will retry after a short delay."
            : "The model provider rejected the response. Automatic retries stopped.",
      code:
        error.category === "rate_limit"
          ? "provider_rate_limited"
          : error.category === "unavailable"
            ? "provider_unavailable"
            : "provider_request_rejected",
      retryable: error.category === "rate_limit" || error.category === "unavailable",
      detail: error.detail,
      ...(rejected && error.code !== undefined ? { providerErrorCode: error.code } : {}),
      ...(rejected && error.type !== undefined ? { providerErrorType: error.type } : {}),
    };
  }
  const message = errorMessage(error);
  const status = providerHttpStatus(error);
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code)
      : undefined;
  if (error instanceof ActiveSessionHistoryLimitExceededError) {
    // Over-guard history normally compacts through the bounded recovery view.
    // This error remains only when even that view cannot fit (for example, the
    // newest item alone is larger than the recovery budget), so compaction
    // cannot help. Clearing deactivates rows without reading them.
    return {
      error:
        "The session's active context is too large to load safely, even with inline images and older items left out, so it cannot be compacted. Clear the session context (/clear in chat, or the clearSessionContext action) to restart the model from an empty context, then send the next message; earlier messages stay in the timeline. Alternatively, start a new session.",
      code: error.code,
      retryable: false,
      detail: error.message,
    };
  }
  if (error instanceof ApprovalRunStateLimitExceededError) {
    return {
      error:
        "The saved approval state exceeds the worker's safe materialization envelope. Clear the pending approval context before retrying.",
      code: error.code,
      retryable: false,
      detail: error.message,
    };
  }
  if (error instanceof PostCompactionContinuationEmptyError) {
    return {
      error:
        "Context compaction completed, but the continuation ended before a new model response. The same turn will retry from the compacted checkpoint.",
      code: POST_COMPACTION_CONTINUATION_EMPTY_CODE,
      retryable: true,
    };
  }
  if (isProviderCommandObservationUnavailableError(error)) {
    return {
      error:
        "A managed sandbox command cannot be observed. Its exact invocation and writer remain retained; setup is blocked without replay until the incomplete operation can be reconciled.",
      code: "sandbox_command_observation_unavailable",
      retryable: false,
    };
  }
  if (isModalCommandStartOutcomeUnknownError(error)) {
    return {
      error:
        "A managed sandbox command has an unknown outcome. Its original invocation remains fenced; setup is blocked without replay until the incomplete operation can be reconciled.",
      code: "sandbox_command_start_outcome_unknown",
      retryable: false,
    };
  }
  if (
    !isRoutingMutationOutcomeUnknownError(error) &&
    isModalTaskExecStartPreDispatchUnavailableError(error)
  ) {
    return {
      error:
        "The managed sandbox command router was not ready before the command was sent. The same turn will retry after a short delay.",
      code: "sandbox_command_start_unavailable",
      retryable: true,
    };
  }
  // An accepted Codex stream with no terminal response is malformed/partial,
  // not provider backpressure. Replaying the same accepted turn could repeat
  // model or tool effects, so this marked transport failure must outrank the
  // generic 5xx retry classifier (CodexStreamingTerminalError uses status 502).
  if (isCodexTransportError(error) && code === "invalid_sse_terminal") {
    return {
      error: "The Codex response stream ended without a terminal response",
      code: "invalid_sse_terminal",
      retryable: false,
    };
  }
  if (isXaiSubscriptionHostedToolContinuationError(error)) {
    return {
      error:
        "SuperGrok stopped responding after its hosted search completed. Partial output was preserved.",
      code: "xai_hosted_tool_continuation_stalled",
      retryable: false,
    };
  }
  const xaiClientOutdated = classifyXaiSubscriptionClientOutdatedError(error);
  if (xaiClientOutdated) {
    return {
      error: xaiClientOutdated.message,
      code: XAI_SUBSCRIPTION_CLIENT_OUTDATED_CODE,
      retryable: false,
    };
  }
  const xaiStreamTerminal = classifyXaiSubscriptionStreamingTerminalError(error);
  if (xaiStreamTerminal) {
    return {
      error: xaiStreamTerminal.message,
      code: xaiStreamTerminal.code,
      retryable: xaiStreamTerminal.status === 429,
      lastEventType: xaiStreamTerminal.eventType,
      ...(xaiStreamTerminal.requestId ? { requestId: xaiStreamTerminal.requestId } : {}),
    };
  }
  const xaiStreamTimeout = classifyXaiSubscriptionStreamIdleTimeoutError(error);
  if (xaiStreamTimeout) {
    return {
      error: "SuperGrok stopped sending valid response events. Partial output was preserved.",
      code: "xai_response_stream_idle_timeout",
      retryable: false,
      timeoutClass: xaiStreamTimeout.timeoutClass,
      responseObserved: xaiStreamTimeout.responseObserved,
      eventCount: xaiStreamTimeout.eventCount,
      silenceDurationMs: xaiStreamTimeout.silenceDurationMs,
      ...(xaiStreamTimeout.requestId ? { requestId: xaiStreamTimeout.requestId } : {}),
      ...(xaiStreamTimeout.lastEventType ? { lastEventType: xaiStreamTimeout.lastEventType } : {}),
    };
  }
  if (isSessionEventPersistenceError(error)) {
    const { details } = error;
    return {
      error: error.message,
      code: details.code,
      detail:
        details.retryOutcome === "exhausted"
          ? `The idempotent persistence transaction failed after ${details.attempts} attempts.`
          : "The database rejected the idempotent persistence transaction.",
      correlationId: details.correlationId,
      stage: details.stage,
      sqlState: details.sqlState,
      attempts: details.attempts,
      retryOutcome: details.retryOutcome,
      ...(Object.keys(details.database).length > 0 ? { database: details.database } : {}),
    };
  }
  // Codex plan entitlement: the settlement path normally re-checks the plan
  // and records a precise payload. These branches keep any other path from
  // surfacing the SDK's raw "400 status code (no body)" text.
  if (error instanceof CodexPlanEntitlementError) {
    return error.payload;
  }
  // Shared subscription core placement outcomes carry their own typed copy.
  if (error instanceof SubscriptionCoreCodexTurnError) {
    return error.payload;
  }
  // The Codex backend gated this model above the client version Opengeni
  // presents. That is not about the account: no account was switched or
  // cooled down, and the model works again once the presented version is new
  // enough. The provider's own text ("upgrade to the latest app or CLI")
  // addresses Codex users, so it stays in `detail`.
  const clientVersionRejection = classifyCodexClientVersionRejection(error);
  if (clientVersionRejection) {
    return {
      error:
        "The Codex service needs a newer client than this Opengeni version for this model. " +
        "Choose another model for now; this one works again once Opengeni is updated.",
      code: CODEX_CLIENT_VERSION_REJECTED_CODE,
      retryable: false,
      detail: clientVersionRejection.message,
    };
  }
  const entitlementRejection = classifyCodexEntitlementRejection(error);
  if (entitlementRejection) {
    return entitlementRejection.evidence === "plan_entitlement"
      ? codexPlanEntitlementFailurePayload({
          accountLabel: null,
          planType: null,
          planChanged: false,
          modelId: null,
          rejection: entitlementRejection,
        })
      : codexRequestRejectedFailurePayload({
          accountLabel: null,
          planType: null,
          rejection: entitlementRejection,
          planChecked: false,
        });
  }
  // A ChatGPT/Codex usage cap is a HARD limit, not transient backpressure: it
  // must NOT be reported as a generic, retryable rate-limit (which would loop a
  // goal against a capped backend). Surface a precise, actionable message with
  // the humanized reset window and code, non-retryable. Checked BEFORE the
  // generic 429 branch below (a usage cap is also a 429).
  // This terminal payload classifier may receive a plain SDK-shaped error in
  // tests or after wrapper metadata was stripped. An explicit
  // `usage_limit_reached` shape must still outrank generic 429 retryability.
  // Credential quarantine/failover remains separately provenance-gated by
  // `isCodexTransportError`; this branch only chooses the truthful user payload.
  // The looser "429 ... usage limit" wording counts only on a Codex transport
  // error: an API-key provider's 429 that says "usage limit" is provider quota
  // evidence, not a ChatGPT/Codex subscription cap.
  const creditPolicy = findCodexCreditPolicyError(error);
  if (creditPolicy) {
    return { error: creditPolicy.message, code: creditPolicy.code, retryable: false };
  }
  const usageLimit = classifyCodexUsageLimitError(error);
  if (usageLimit && (isCodexTransportError(error) || hasCodexUsageLimitType(error))) {
    return codexUsageLimitFailurePayload(usageLimit, message);
  }
  const codexTimeout = classifyCodexResponseTimeoutError(error, {
    allowLegacyRequestTimeout: options.isCodexTurn === true,
  });
  if (codexTimeout) {
    return {
      error: codexTimeout.responseObserved
        ? "The Codex response timed out after streaming began. Observed output was checkpointed."
        : "The Codex response timed out before any response was observed.",
      code: "codex_response_timeout",
      retryable: false,
      timeoutClass: codexTimeout.timeoutClass,
      responseObserved: codexTimeout.responseObserved,
      ...(codexTimeout.requestId ? { requestId: codexTimeout.requestId } : {}),
      ...(codexTimeout.message ? { detail: codexTimeout.message } : {}),
    };
  }
  const mcpTimeout = classifyMcpTransportTimeoutError(error);
  if (mcpTimeout) {
    const mcpTransportDiagnostic = mcpTransportRequestFailureDiagnostic(error);
    return {
      error:
        "An MCP server request timed out. Any completed tool output was checkpointed; the session can continue safely.",
      code: "mcp_transport_timeout",
      retryable: true,
      ...(mcpTimeout.detail || mcpTimeout.message
        ? { detail: mcpTimeout.detail ?? mcpTimeout.message }
        : {}),
      ...(mcpTransportDiagnostic ? { mcpTransportDiagnostic } : {}),
    };
  }
  if (isMcpTransportConnectivityError(error)) {
    const mcpTransportDiagnostic = mcpTransportRequestFailureDiagnostic(error);
    return {
      error:
        "A required MCP server was temporarily unreachable. The same turn will retry after a short delay.",
      code: "mcp_transport_unavailable",
      retryable: true,
      detail: message,
      ...(mcpTransportDiagnostic ? { mcpTransportDiagnostic } : {}),
    };
  }
  // A generic model stream that went silent mid-response (typed idle bound) or
  // a transport timeout ("The operation timed out." DOMException TimeoutError
  // from the fetch layer, or the OpenAI SDK's APIConnectionTimeoutError that
  // replaces it) is a dead upstream connection, not a request fault:
  // checkpoint durable truth and recover the same turn within the finite
  // provider recovery budget. Codex/SuperGrok typed timeouts are classified
  // above under their own transport policy.
  const streamIdle = classifyModelStreamIdleTimeoutError(error);
  if (streamIdle) {
    const seconds =
      streamIdle.idleTimeoutMs !== null ? Math.round(streamIdle.idleTimeoutMs / 1_000) : null;
    const window = seconds !== null ? ` for ${seconds}s` : "";
    return {
      error:
        streamIdle.kind === "progress"
          ? `The model provider stream stalled: only keepalive traffic and no response progress${window}. The same turn will retry after a short delay.`
          : `The model provider stopped sending response data${window}. The same turn will retry after a short delay.`,
      code: "provider_unavailable",
      retryable: true,
      timeoutClass: streamIdle.kind === "progress" ? "progress_stream" : "idle_stream",
      responseObserved: true,
      detail: streamIdle.message,
    };
  }
  if (
    status === undefined &&
    isTransportTimeoutError(error, { matchSdkRequestTimeout: options.isCodexTurn !== true })
  ) {
    return {
      error:
        "The model provider connection timed out. The same turn will retry after a short delay.",
      code: "provider_unavailable",
      retryable: true,
      timeoutClass: "transport",
      detail: message,
    };
  }
  if (error instanceof IncompleteChatCompletionError) {
    // No terminal evidence means upstream work may already have happened.
    // Stop without executing the partial tools or authorizing another request.
    return { error: error.message, code: error.code, retryable: false };
  }
  if (code === UNKNOWN_MODEL_FINISH_REASON_CODE) {
    return {
      error:
        "The model provider ended its response ambiguously. Partial output was not accepted as complete; the same turn will retry from durable history.",
      code: UNKNOWN_MODEL_FINISH_REASON_CODE,
      retryable: true,
    };
  }
  // An exhausted quota also arrives as HTTP 429 (or 402), but no retry within
  // the finite same-turn budget can succeed. Fail the turn promptly with a
  // distinct code so the client can offer another model; ordinary short rate
  // limits fall through to the retryable branch below.
  //
  // A tool's own provider refusing first: tools return such a refusal as their
  // own result, so one that still escapes stops the turn without blaming the
  // chat model, replaying the tool call, or showing provider account text.
  if (
    isFunctionToolProviderFailure(error) &&
    (status === 402 ||
      status === 429 ||
      classifyProviderQuotaError(error) !== null ||
      code === "rate_limit_exceeded" ||
      /(?:too many requests|rate.?limit)/i.test(message))
  ) {
    return {
      error: "A tool's provider refused its request, so this turn stopped.",
      code: TOOL_PROVIDER_REFUSED_CODE,
      retryable: false,
    };
  }
  if (status === 402 && code === "anthropic_billing_error") {
    return {
      error: "Claude could not bill this request. Check the account's billing and payment details.",
      code: "provider_billing_error",
      retryable: false,
      ...(message ? { detail: message } : {}),
    };
  }
  const quota = classifyProviderQuotaExhaustionError(error);
  if (quota) {
    return {
      error: providerQuotaExhaustedMessage(quota.scope),
      code: PROVIDER_QUOTA_EXHAUSTED_CODE,
      retryable: false,
      quotaScope: quota.scope,
      ...(message ? { detail: message } : {}),
    };
  }
  if (
    status === 429 ||
    ((status === undefined || !Number.isFinite(status)) &&
      (code === "rate_limit_exceeded" ||
        /(?:too many requests|rate.?limit|\b429\b)/i.test(message)))
  ) {
    return {
      error: "Model provider rate limit hit. Try again in a minute or lower the reasoning effort.",
      code: "provider_rate_limited",
      retryable: true,
      ...(message && message !== "Too Many Requests" ? { detail: message } : {}),
    };
  }
  // Transient upstream backpressure (5xx / overloaded / dropped connection): keep
  // the provider's own message (it is already user-meaningful) but mark it
  // retryable so a goal-bearing session idles and auto-continues instead of going
  // terminal on a provider's bad minute. See isTransientProviderError.
  if (isTransientProviderError(error)) {
    if (isExactStatuslessUpstreamConnectivityMessage(message)) {
      return {
        error:
          "An upstream service could not be reached. The same turn will retry after a short delay.",
        code: "upstream_connectivity_unavailable",
        retryable: true,
      };
    }
    return { error: message, code: "provider_unavailable", retryable: true };
  }
  return { error: message };
}

export type CodexCredentialFailure = {
  /**
   * `plan_entitlement` is produced only after a plan re-check proves the
   * serving account's current plan does not include the requested model.
   */
  kind: "auth" | "forbidden" | "rate_limit" | "quota" | "plan_entitlement";
  cooldownSeconds: number | null;
  origin?: "included_usage_policy";
};

export const CODEX_ALLOWANCE_FALLBACK_MS = 5 * 60 * 60_000;

/**
 * Resolve a deterministic quarantine end. Generic request throttling honors
 * provider retry-after (or one minute); allowance/quota refusal waits for the
 * LAST of provider reset and every still-binding cached window (five-hour and
 * weekly both bind), falling back to one complete five-hour window when no reset
 * metadata exists.
 */
export function codexCredentialCooldownUntil(
  failure: CodexCredentialFailure,
  account: Pick<
    CodexAccountStatus,
    "primaryUsedPercent" | "primaryResetAt" | "secondaryUsedPercent" | "secondaryResetAt"
  > | null,
  now: Date,
): Date | null {
  if (
    failure.kind === "auth" ||
    failure.kind === "forbidden" ||
    failure.kind === "plan_entitlement"
  ) {
    return null;
  }
  const providerReset =
    failure.cooldownSeconds !== null &&
    Number.isFinite(failure.cooldownSeconds) &&
    failure.cooldownSeconds > 0
      ? new Date(now.getTime() + Math.ceil(failure.cooldownSeconds) * 1000)
      : null;
  if (failure.kind === "rate_limit") {
    return providerReset ?? new Date(now.getTime() + PROVIDER_BACKPRESSURE_DELAY_MS);
  }
  const blockingResets = account
    ? [
        { used: account.primaryUsedPercent, reset: account.primaryResetAt },
        { used: account.secondaryUsedPercent, reset: account.secondaryResetAt },
      ]
        .filter(
          (window): window is { used: number; reset: Date } =>
            (window.used ?? 0) >= CODEX_USAGE_EXHAUSTED_PCT &&
            window.reset instanceof Date &&
            window.reset.getTime() > now.getTime(),
        )
        .map((window) => window.reset)
    : [];
  const quotaResets = providerReset ? [...blockingResets, providerReset] : blockingResets;
  if (quotaResets.length === 0) {
    return new Date(now.getTime() + CODEX_ALLOWANCE_FALLBACK_MS);
  }
  return quotaResets.reduce((latest, reset) =>
    reset.getTime() > latest.getTime() ? reset : latest,
  );
}

/**
 * Only definitive credential/account refusals are safe rotation signals.
 * Ambiguous network failures, malformed/partial streams, invalid model content,
 * prompt 4xx, and provider 5xx may already have consumed tokens or persisted
 * progress and therefore MUST NOT walk the credential pool automatically.
 */
export function classifyCodexCredentialFailure(error: unknown): CodexCredentialFailure | null {
  const creditPolicy = findCodexCreditPolicyError(error);
  if (creditPolicy instanceof CodexIncludedUsageExhaustedError) {
    return {
      kind: "quota",
      cooldownSeconds: creditPolicy.resetsInSeconds,
      origin: "included_usage_policy",
    };
  }
  // A request safety refusal is not evidence that another account should run it.
  if (isProviderSafetyRefusal(error)) return null;
  // A permanent OAuth refresh failure is definitive and the shared resolver has
  // already fenced/stamped the exact credential version. The OpenAI client can
  // wrap a rejection from its custom fetch in APIConnectionError, so recognize
  // the typed exception through the same bounded cause chain used below.
  let refreshError: unknown = error;
  for (let depth = 0; depth < 6 && refreshError && typeof refreshError === "object"; depth += 1) {
    if (refreshError instanceof CodexReloginRequired) {
      return { kind: "auth", cooldownSeconds: null };
    }
    refreshError = (refreshError as Record<string, unknown>).cause;
  }
  // The activity catch also receives sandbox, MCP, storage, and tool failures.
  // Their HTTP status codes are not Codex account state and must never walk the
  // subscription pool or replay a tool on another credential.
  if (!isCodexTransportError(error)) {
    return null;
  }
  // Plan/model entitlement evidence (an explicit plan refusal, or an empty
  // HTTP 400) is not account health or quota. The worker re-checks the plan
  // first; only a proven entitlement loss walks the pool, as `plan_entitlement`.
  if (classifyCodexEntitlementRejection(error)) {
    return null;
  }
  const usageLimit = classifyCodexUsageLimitError(error);
  if (usageLimit) {
    return { kind: "quota", cooldownSeconds: usageLimit.resetsInSeconds };
  }
  let cur: unknown = error;
  for (let depth = 0; depth < 6 && cur && typeof cur === "object"; depth++) {
    const value = cur as Record<string, unknown>;
    const body =
      value.error && typeof value.error === "object"
        ? (value.error as Record<string, unknown>)
        : null;
    const status = Number(value.status ?? value.statusCode ?? body?.status ?? body?.statusCode);
    const code = String(value.code ?? body?.code ?? "").toLowerCase();
    const directRetryAfter = Number(
      value.retry_after_seconds ?? body?.retry_after_seconds ?? value.retryAfterSeconds,
    );
    const retryAfterHeader =
      headerValue(value.headers, "retry-after") ??
      headerValue(value.responseHeaders, "retry-after") ??
      headerValue(body?.headers, "retry-after");
    const retryAfterNumber = retryAfterHeader === null ? Number.NaN : Number(retryAfterHeader);
    const retryAfterDate =
      retryAfterHeader !== null && !Number.isFinite(retryAfterNumber)
        ? Date.parse(retryAfterHeader)
        : Number.NaN;
    const retryAfter = Number.isFinite(directRetryAfter)
      ? directRetryAfter
      : Number.isFinite(retryAfterNumber)
        ? retryAfterNumber
        : Number.isFinite(retryAfterDate)
          ? Math.max(0, (retryAfterDate - Date.now()) / 1000)
          : Number.NaN;
    const cooldownSeconds =
      Number.isFinite(retryAfter) && retryAfter > 0 ? Math.ceil(retryAfter) : null;
    // Provider quota codes are more specific than their HTTP transport status.
    // A permanent allowance refusal commonly arrives as HTTP 429; classify it
    // before generic backpressure so it receives the binding-window cooldown.
    if (
      code === "insufficient_quota" ||
      code === "quota_exceeded" ||
      code === "billing_hard_limit_reached"
    ) {
      return { kind: "quota", cooldownSeconds };
    }
    if (status === 401 || code === "unauthorized" || code === "invalid_api_key") {
      return { kind: "auth", cooldownSeconds };
    }
    if (status === 403) {
      return { kind: "forbidden", cooldownSeconds };
    }
    if (status === 429 || code === "rate_limit_exceeded" || code === "too_many_requests") {
      return { kind: "rate_limit", cooldownSeconds };
    }
    cur = value.cause;
  }
  return null;
}

/** Humanize a seconds duration into a short "2h 5m" / "9m" / "in under a minute" string. */
export function humanizeResetWindow(resetsInSeconds: number | null): string {
  if (resetsInSeconds === null || !Number.isFinite(resetsInSeconds) || resetsInSeconds <= 0) {
    return "shortly";
  }
  const total = Math.ceil(resetsInSeconds);
  if (total < 60) {
    return "in under a minute";
  }
  const hours = Math.floor(total / 3600);
  const minutes = Math.round((total % 3600) / 60);
  if (hours > 0) {
    return minutes > 0 ? `in about ${hours}h ${minutes}m` : `in about ${hours}h`;
  }
  return `in about ${minutes}m`;
}

/**
 * Build the turn.failed payload for a ChatGPT/Codex usage cap: a precise,
 * actionable message naming the reset window, the stable `codex_usage_limit_reached`
 * code, retryable:false (an auto-retry would just re-hit the cap), and the
 * reset instant as `resetsAt` when known, so a chat can say when it resets.
 */
export function codexUsageLimitFailurePayload(
  info: { resetsInSeconds: number | null },
  detail: string,
  opts?: { allAccounts?: boolean; now?: Date },
): {
  error: string;
  code: string;
  retryable: false;
  recoveryHint: "reset" | "automatic";
  resetsAt?: string;
  detail?: string;
} {
  // P3: when EVERY connected subscription is rate-limited the message names the
  // earliest reset across accounts; the single-account message is unchanged.
  const error = opts?.allAccounts
    ? `All connected ChatGPT/Codex subscriptions are rate-limited. Access returns ${humanizeResetWindow(info.resetsInSeconds)}. ` +
      `You can switch this session to a different model in the meantime, or wait for a subscription to reset.`
    : `Your ChatGPT/Codex subscription usage limit has been reached. Access resets ${humanizeResetWindow(info.resetsInSeconds)}. ` +
      `You can switch this session to a different model in the meantime, or wait for the limit to reset.`;
  const resetsIn = info.resetsInSeconds;
  const resetsAt =
    resetsIn !== null && Number.isFinite(resetsIn) && resetsIn > 0
      ? new Date((opts?.now ?? new Date()).getTime() + Math.ceil(resetsIn) * 1000).toISOString()
      : null;
  return {
    error,
    code: "codex_usage_limit_reached",
    retryable: false,
    // A usage limit passes by itself: an automatic goal continuation waits
    // for `resetsAt` (or its paced retries when the reset is unknown).
    recoveryHint: resetsAt ? "reset" : "automatic",
    ...(resetsAt ? { resetsAt } : {}),
    ...(detail ? { detail } : {}),
  };
}

/**
 * Claude's classification of a failed model request as a shared provider
 * outcome (the adapter's `classifyError`, Claude track C1b), for a request
 * of the Claude subscription transport only: a reconnect-required refresh or
 * HTTP 401 is `unauthorized` (the transport already ran the turn's one
 * forced refresh); 429 is `rate_limited` for the turn's model `modelId`, with
 * the provider's retry time (null: the adapter's fallback applies); 529 or
 * `overloaded_error` is `overloaded`, which never moves the turn to another
 * account. A generic HTTP 403 from the subscription transport is `forbidden`.
 * Explicit model suspensions, stream permission errors, safety refusals, and
 * API-key errors do not quarantine or rotate a subscription account.
 */
export function classifyClaudeProviderError(
  error: unknown,
  modelId?: string,
): ProviderErrorOutcome | null {
  if (isProviderSafetyRefusal(error)) return null;
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current instanceof Error; depth++) {
    if (current instanceof ClaudeSubscriptionReconnectRequired) return { kind: "unauthorized" };
    if (current instanceof AnthropicProviderRejection)
      return current.code === "anthropic_permission_denied" &&
        current.subscriptionHttpPermissionRefusal
        ? { kind: "forbidden" }
        : null;
    if (current instanceof AnthropicRequestError) {
      if (!current.subscription) return null;
      if (current.status === 401) return { kind: "unauthorized" };
      if (current.status === 429)
        return {
          kind: "rate_limited",
          retryAfterMs: providerRetryAfterMs(current),
          ...(modelId === undefined ? {} : { modelId }),
        };
      if (current.status === 529 || current.errorType === "overloaded_error")
        return { kind: "overloaded" };
      return null;
    }
    current = current.cause;
  }
  return null;
}
