import {
  CODEX_RESPONSE_TIMEOUT_ERROR_TYPE,
  classifyCodexClientVersionRejection,
  classifyCodexEntitlementRejection,
  classifyCodexResponseTimeoutError,
  classifyCodexUsageLimitError,
  hasCodexUsageLimitType,
  isCodexTransportError,
} from "@opengeni/codex";
import { boundClientErrorText } from "@opengeni/contracts/client-error-report";
import {
  PROVIDER_SAFETY_REFUSAL_CODE,
  type ProviderRefusal,
} from "@opengeni/contracts/provider-refusal";
import { errorMessage } from "@opengeni/contracts/values";
import {
  ActiveSessionHistoryLimitExceededError,
  ApprovalRunStateLimitExceededError,
  KnowledgeLearningScopeChangedError,
  type SafeDatabaseErrorFacts,
  databaseFailureCode,
  isSessionEventPersistenceError,
  nestedPostgresSqlState,
  safeDatabaseErrorFacts,
} from "@opengeni/db";
import type { ProviderAccountRefusal } from "@opengeni/observability";
import {
  AnthropicProtocolError,
  AnthropicProviderRejection,
  type AnthropicRequestSize,
  AnthropicSchemaEnforcementError,
  AnthropicSizeRecoveryExhaustedError,
  AnthropicStreamInterruptedError,
  CompactionProviderResponseError,
  type MaterializationVerificationDiagnostic,
  PROVIDER_QUOTA_EXHAUSTED_CODE,
  type ProviderQuotaScope,
  ResponsesStreamingTerminalError,
  SandboxMaterializationVerificationError,
  UNKNOWN_MODEL_FINISH_REASON_CODE,
  classifyModelProviderFailure,
  classifyModelStreamIdleTimeoutError,
  classifyProviderQuotaError,
  findAnthropicRequestSizeError,
  findInferenceRegionRestrictedError,
  isCustomerMcpAccessRefusal,
  isCustomerMcpServerFailure,
  isMcpTransportConnectivityError,
  isModalCommandStartOutcomeUnknownError,
  isModalTaskExecStartPreDispatchUnavailableError,
  isModelWithoutProviderError,
  isProviderCommandObservationUnavailableError,
  isRedactedCustomerMcpAccessRefusal,
  isRoutingMutationOutcomeUnknownError,
  isRoutingMutationOutputRejectedError,
  isTransientModelProviderFailure,
  materializationVerificationDiagnostic,
  providerInStreamError,
  providerQuotaExhaustedMessage,
} from "@opengeni/runtime";
import {
  type McpTransportRequestFailureDiagnostic,
  mcpTransportRequestFailureDiagnostic,
} from "@opengeni/runtime/mcp-network";
import { isSandboxProviderError } from "@opengeni/runtime/sandbox";
import {
  XAI_STREAM_INTERRUPTED_CODE,
  XAI_SUBSCRIPTION_CLIENT_OUTDATED_CODE,
  classifyXaiSubscriptionClientOutdatedError,
  classifyXaiSubscriptionStreamIdleTimeoutError,
  classifyXaiSubscriptionStreamingTerminalError,
  isXaiSubscriptionHostedToolContinuationError,
  isXaiSubscriptionStreamInterruptedError,
} from "@opengeni/xai-subscription";
import {
  RetainedAttachmentTransportLimitError,
  RetainedAttachmentUnreadableError,
} from "../../run-input";
import { SubscriptionCoreCodexTurnError } from "../codex-core-errors";
import { findCodexCreditPolicyError } from "../codex-credit-policy";
import {
  CODEX_CLIENT_VERSION_REJECTED_CODE,
  CodexPlanEntitlementError,
  codexPlanEntitlementFailurePayload,
  codexRequestRejectedFailurePayload,
} from "../codex-plan-entitlement";
import { findPersonalMachineAccessRequiredError } from "../machine-access";
import type { ProviderCondition } from "../provider-recovery-copy";
import { OBJECT_STORAGE_UNAVAILABLE_CODE } from "../provider-recovery-policy";
import { providerStreamErrorFacts, withProviderStreamFailure } from "../provider-stream-failure";
import {
  MandatoryHistoryPersistenceError,
  type MandatoryHistoryPersistenceStage,
} from "../quiescence";
import { MessageFileUnavailableError, findRetainedAttachmentUnavailableError } from "./attachments";
import {
  findInCauseChain,
  findPostgresDriverError,
  isRawDatabaseQueryError,
  isRawProviderCommandOutcomeUnknown,
  structuredRecoveryCauseGraph,
} from "./causes";
import { codexUsageLimitFailurePayload } from "./codex-credentials";
import {
  PostCompactionContinuationEmptyError,
  REPLAY_SAFE_CHECKPOINT_TRANSPORT_CODES,
  isUnansweredCompactionProviderFailure,
} from "./compaction";
import {
  FILE_UNAVAILABLE_CODE,
  MCP_SERVER_ACCESS_REFUSED_CODE,
  POST_COMPACTION_CONTINUATION_EMPTY_CODE,
  RETAINED_ATTACHMENT_UNAVAILABLE_CODE,
  RETAINED_ATTACHMENT_UNREADABLE_CODE,
  SANDBOX_SERVICE_UNAVAILABLE_CODE,
  TOOL_PROVIDER_REFUSED_CODE,
} from "./failure-codes";
import {
  anthropicRequestDiagnostic,
  chatModelProviderAccountRefusal,
  classifyMcpTransportTimeoutError,
  classifyProviderQuotaExhaustionError,
  isFunctionToolProviderFailure,
  isCodexAnswerBlockedError,
  isProviderOverloadError,
  isTransportTimeoutError,
  providerHttpStatus,
  providerSafetyRefusalDiagnostic,
} from "./provider-errors";
import {
  ProviderOverloadRecoveryExpiredError,
  automaticRecoveryUnavailableFailure,
} from "./provider-recovery";
import {
  MODEL_PROVIDER_FAILURE_CODES,
  findSandboxBackendNotServedError,
  findSandboxOrganizationBoxLimitError,
  findSandboxServiceFailure,
  hasUncertainMutationOutcome,
  runCredentialFilesNotRemovedFailure,
  sandboxProcessStartFailure,
  sandboxServiceFailurePayload,
  sandboxSetupAgentUnavailableFailure,
  uncertainMutationOutcome,
} from "./sandbox-failures";

const TOOL_SERVER_TEXT_MAX_BYTES = 4096;

/** Mark a terminal failure with the closed provider-account refusal, if any. */
function withProviderAccountRefusal(
  error: unknown,
  failure: ReturnType<typeof baseAgentRunFailurePayload>,
): ReturnType<typeof baseAgentRunFailurePayload> {
  if (failure.retryable === true) return failure;
  const refusal = chatModelProviderAccountRefusal(error);
  return refusal ? { ...failure, providerAccountRefusal: refusal } : failure;
}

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
          withProviderWebPageExplained(
            withProviderStreamFailure(error, classifyAgentRunFailurePayload(error, options)),
          ),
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
    providerCondition: isCodexAnswerBlockedError(error)
      ? "blocked"
      : isProviderOverloadError(error)
        ? "overloaded"
        : "unavailable",
  };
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
  // A malformed or interrupted Claude response: keep what it held (stop
  // reason, block types) so the failure explains itself.
  const protocol = [error, error instanceof Error ? error.cause : undefined].find(
    (candidate) =>
      candidate instanceof AnthropicProtocolError ||
      candidate instanceof AnthropicStreamInterruptedError,
  );
  if (protocol?.detail)
    return {
      ...failure,
      ...(protocol instanceof AnthropicSchemaEnforcementError
        ? { code: protocol.code, retryable: false }
        : {}),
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

export function baseAgentRunFailurePayload(
  error: unknown,
  options: { isCodexTurn?: boolean } = {},
): {
  error: string;
  code?: string;
  retryable?: boolean;
  detail?: string;
  /** A refusing tool server's own words, for diagnosis. Clients show `detail`, never this. */
  serverResponse?: string;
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
   * from the turn record; or of a Chat Completions error event whose code or
   * type made it retryable. Structural identifiers only, never message content.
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
  if (error instanceof MessageFileUnavailableError) {
    return { error: error.message, code: FILE_UNAVAILABLE_CODE, retryable: false };
  }
  if (findInCauseChain(error, RetainedAttachmentUnreadableError)) {
    // Missing, changed or refused bytes: waiting can't help, and the history
    // already sent can't be rebuilt without them.
    return {
      error:
        "A file from earlier in this conversation can't be read from storage: it is missing, its contents changed, or storage refused access. Retrying won't fix this; ask whoever runs this deployment to check its file storage.",
      code: RETAINED_ATTACHMENT_UNREADABLE_CODE,
      retryable: false,
    };
  }
  const retainedUnavailable = findRetainedAttachmentUnavailableError(error);
  if (retainedUnavailable?.storageUnreachable) {
    // Opengeni's own storage is down or restarting. The same turn waits for
    // it without a retry budget and never continues without the file.
    return {
      error:
        "File storage can't be reached right now. This turn will continue automatically when it's back.",
      code: OBJECT_STORAGE_UNAVAILABLE_CODE,
      retryable: true,
    };
  }
  if (retainedUnavailable) {
    // The cause is not known. The same turn retries with the connectivity
    // backoff and never continues without the file's content.
    return {
      error:
        "A file from earlier in this conversation can't be read from storage right now. The same turn will retry after a short delay.",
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
  const credentialFiles = runCredentialFilesNotRemovedFailure(error);
  if (credentialFiles) return credentialFiles;
  if (error instanceof AnthropicSizeRecoveryExhaustedError) {
    return { error: error.message, code: error.code, retryable: false };
  }
  if (error instanceof AnthropicProviderRejection) {
    return {
      error: error.message,
      code: error.code === "content_policy_violation" ? PROVIDER_SAFETY_REFUSAL_CODE : error.code,
      retryable: false,
      ...(error.request_id ? { requestId: error.request_id } : {}),
    };
  }
  const safetyRefusalDiagnostic = providerSafetyRefusalDiagnostic(error);
  if (safetyRefusalDiagnostic !== undefined) {
    return {
      error:
        "The model provider blocked this request through its safety systems. Automatic retries stopped.",
      code: PROVIDER_SAFETY_REFUSAL_CODE,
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
  const providerFailure = classifyModelProviderFailure(error);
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
  if (isXaiSubscriptionStreamInterruptedError(error)) {
    // Upstream work may already have happened, as for the other streams that
    // end without a terminal event.
    return {
      error: "The SuperGrok response was cut off before it finished.",
      code: XAI_STREAM_INTERRUPTED_CODE,
      retryable: false,
      detail: "The SuperGrok response stream ended without a terminal response",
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
        ? { detail: toolServerText(mcpTimeout.detail ?? mcpTimeout.message) }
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
      detail: toolServerText(message),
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
      ...(streamIdle.streamEvidence
        ? {
            eventCount: streamIdle.streamEvidence.events,
            ...(streamIdle.streamEvidence.lastEventType
              ? { lastEventType: streamIdle.streamEvidence.lastEventType }
              : {}),
          }
        : {}),
      detail: streamIdle.message,
    };
  }
  if (error instanceof AnthropicStreamInterruptedError && error.idleTimeoutMs !== undefined) {
    return {
      error: `The model provider stopped sending response data for ${Math.round(error.idleTimeoutMs / 1_000)}s. The same turn will retry after a short delay.`,
      code: "provider_unavailable",
      retryable: true,
      timeoutClass: "idle_stream",
      responseObserved: true,
      detail: error.message,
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
      providerFailure?.failureClass === "rate_limited")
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
  if (providerFailure?.failureClass === "rate_limited") {
    return {
      error: "Model provider rate limit hit. Try again in a minute or lower the reasoning effort.",
      code: "provider_rate_limited",
      retryable: true,
      ...(message && message !== "Too Many Requests" ? { detail: message } : {}),
    };
  }
  // Transient upstream backpressure (5xx / overloaded / a request the provider
  // timed out before answering / a connection that could not open or dropped):
  // keep the provider's own message (it is already user-meaningful) but mark it
  // retryable so a goal-bearing session idles and auto-continues instead of going
  // terminal on a provider's bad minute. The provider boundary decides the class.
  if (isTransientModelProviderFailure(providerFailure)) {
    if (providerFailure?.evidence === "fetch_message") {
      return {
        error:
          "An upstream service could not be reached. The same turn will retry after a short delay.",
        code: "upstream_connectivity_unavailable",
        retryable: true,
      };
    }
    if (providerFailure?.failureClass === "request_timeout") {
      // The provider answered that it gave up waiting for the request: no
      // response was produced, so the same turn sends it again.
      return {
        error: message,
        code: "provider_unavailable",
        retryable: true,
        timeoutClass: "provider_request",
        responseObserved: false,
      };
    }
    if (providerFailure?.evidence === "provider_code") {
      // The provider's own error event named the fault. Keep what it said:
      // attribution reads it when the retries run out.
      const { providerErrorCode, providerErrorType } = providerStreamErrorFacts(
        providerInStreamError(error),
      );
      return {
        error: message,
        code: "provider_unavailable",
        retryable: true,
        ...(providerErrorCode ? { providerErrorCode } : {}),
        ...(providerErrorType ? { providerErrorType } : {}),
      };
    }
    return { error: message, code: "provider_unavailable", retryable: true };
  }
  // OpenRouter found no provider serving the model. Retrying the same turn
  // can't help, so say what does; its own text stays in `detail`. A tool's
  // provider says nothing about the chat's model.
  if (isModelWithoutProviderError(error) && !isFunctionToolProviderFailure(error)) {
    return {
      error:
        "This model has no working provider right now. Choose another model, or try again later.",
      code: "provider_request_rejected",
      retryable: false,
      detail: message,
    };
  }
  // A server the customer attached turned the chat away while it was set up.
  // It was not retried before it had a code, and still isn't.
  if (isCustomerMcpAccessRefusal(error)) {
    return {
      error:
        "A tool server this chat needs refused access. Check the sign-in or permissions for that server, then try again.",
      code: MCP_SERVER_ACCESS_REFUSED_CODE,
      retryable: false,
      // A server with a credential in its URL is refused without its text,
      // which would only name the host and path.
      ...(isRedactedCustomerMcpAccessRefusal(error)
        ? {}
        : { serverResponse: toolServerText(message) }),
    };
  }
  return { error: isCustomerMcpServerFailure(error) ? toolServerText(message) : message };
}

/** A tool server's own words, with what we sent it already taken out, at a size to keep. */
function toolServerText(text: string): string {
  return boundClientErrorText(text, TOOL_SERVER_TEXT_MAX_BYTES);
}

/** The provider's own reason for a safety refusal, when it gave one. */
export function providerRefusalReason(error: unknown): ProviderRefusal | null {
  let current = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
    if (current instanceof AnthropicProviderRejection) return current.refusal;
    current = current.cause;
  }
  return null;
}
