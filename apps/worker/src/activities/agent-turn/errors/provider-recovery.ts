import {
  MODEL_PROVIDER_RECOVERY_CODES,
  providerRecoveryExhaustedMessage,
  providerRecoverySubject,
} from "../provider-recovery-copy";
import {
  FIRST_PARTY_MCP_SETUP_RETRY_MS,
  MAX_AUTOMATIC_PROVIDER_OVERLOAD_RECOVERIES,
  MCP_SERVICE_UNAVAILABLE_BACKOFF_MS,
  MCP_SERVICE_UNAVAILABLE_RECOVERY_CODE,
  OBJECT_STORAGE_UNAVAILABLE_CODE,
  PROVIDER_OVERLOAD_RECOVERY_CODE,
  PROVIDER_OVERLOAD_RECOVERY_WINDOW_MS,
  PROVIDER_UNREACHABLE_BACKOFF_MS,
  PROVIDER_UNREACHABLE_RECOVERY_CODE,
  isDependencyWait,
  objectStorageWaitDelayMs,
  windowedRecoveryPolicy,
} from "../provider-recovery-policy";
import { SANDBOX_MACHINE_RESTARTING_CODE } from "../sandbox-setup-agent-failure";
import {
  POST_COMPACTION_CONTINUATION_EMPTY_CODE,
  RETAINED_ATTACHMENT_UNAVAILABLE_CODE,
  SANDBOX_CAPACITY_UNAVAILABLE_CODE,
  SANDBOX_SERVICE_UNAVAILABLE_CODE,
} from "./failure-codes";
import { isProviderCondition } from "./provider-errors";

// Retryable provider connectivity/5xx failures start quickly and back off to
// this ceiling. Explicit rate limits retain the minute-granular fallback.
export const PROVIDER_BACKPRESSURE_DELAY_MS = 60_000;

export const PROVIDER_CONNECTIVITY_BACKOFF_MS = [2_000, 5_000, 15_000, 30_000, 60_000] as const;

export const MAX_AUTOMATIC_PROVIDER_RECOVERIES = PROVIDER_CONNECTIVITY_BACKOFF_MS.length;

export function providerRecoveryLimit(failureCode: unknown): number | undefined {
  // Dependency waits with no retry budget: Opengeni's own tool service, a
  // sandbox fleet with no room (the turn waits in the capacity line), and
  // Opengeni's own object storage being unreachable.
  if (isDependencyWait(failureCode)) {
    return undefined;
  }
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
  /** When the turn's current dependency wait began, if it is in one. */
  dependencyWaitStartedAt?: number | undefined;
  now?: number;
}): ProviderRecoveryResult {
  const overload = input.failureCode === PROVIDER_OVERLOAD_RECOVERY_CODE;
  const window = windowedRecoveryPolicy(input.failureCode);
  const limit = providerRecoveryLimit(input.failureCode);
  if (input.failureCode === SANDBOX_CAPACITY_UNAVAILABLE_CODE) {
    // The capacity line says how long to hold; without it, the usual
    // minute-granular backpressure delay with a spread.
    return {
      status: "recovering",
      continueDelayMs:
        Number.isFinite(input.retryAfterMs) && (input.retryAfterMs ?? 0) > 0
          ? Math.ceil(input.retryAfterMs!)
          : PROVIDER_BACKPRESSURE_DELAY_MS +
            providerRecoveryJitterMs(PROVIDER_BACKPRESSURE_DELAY_MS, input.jitterSample ?? 0),
    };
  }
  if (input.failureCode === OBJECT_STORAGE_UNAVAILABLE_CODE) {
    // Paced by how long the turn has waited, since a dependency wait keeps no
    // count; spread so turns waiting on the same store don't return together.
    const now = input.now ?? Date.now();
    const delay = objectStorageWaitDelayMs(
      input.dependencyWaitStartedAt === undefined ? 0 : now - input.dependencyWaitStartedAt,
    );
    return {
      status: "recovering",
      continueDelayMs: delay + providerRecoveryJitterMs(delay, input.jitterSample ?? 0),
    };
  }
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
            : PROVIDER_BACKPRESSURE_DELAY_MS;
  const delayMs =
    continueDelayMs +
    (overload ||
    input.failureCode === "provider_rate_limited" ||
    input.failureCode === "provider_unavailable" ||
    input.failureCode === "upstream_connectivity_unavailable" ||
    input.failureCode === PROVIDER_UNREACHABLE_RECOVERY_CODE ||
    input.failureCode === SANDBOX_SERVICE_UNAVAILABLE_CODE ||
    // Agents on one overloaded host reconnect together; spread their retries.
    input.failureCode === "sandbox_command_start_unavailable"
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
