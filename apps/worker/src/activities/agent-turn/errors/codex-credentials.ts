import {
  CodexReloginRequired,
  classifyCodexEntitlementRejection,
  classifyCodexUsageLimitError,
  isCodexTransportError,
} from "@opengeni/codex";
import { ClaudeSubscriptionReconnectRequired, type CodexAccountStatus } from "@opengeni/db";
import { AnthropicProviderRejection, AnthropicRequestError } from "@opengeni/runtime";
import type { ProviderErrorOutcome } from "@opengeni/subscriptions";
import {
  CodexIncludedUsageExhaustedError,
  findCodexCreditPolicyError,
} from "../codex-credit-policy";
import { CODEX_USAGE_EXHAUSTED_PCT } from "../codex-usage-policy";
import { headerValue, isProviderSafetyRefusal, providerRetryAfterMs } from "./provider-errors";
import { PROVIDER_BACKPRESSURE_DELAY_MS } from "./provider-recovery";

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
 * Claude's answer when the signed-in account's plan does not include the
 * requested model: HTTP 404 `not_found_error` with the message `model: <id>`.
 * Another missing resource (a file, a container) has another message.
 */
export function isClaudeModelNotFound(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current instanceof Error; depth++) {
    if (current instanceof AnthropicRequestError)
      return (
        current.subscription &&
        current.status === 404 &&
        current.detail?.startsWith("not_found_error: model:") === true
      );
    current = current.cause;
  }
  return false;
}

/**
 * Claude's classification of a failed model request as a shared provider
 * outcome (the adapter's `classifyError`, Claude track C1b), for a request
 * of the Claude subscription transport only: a reconnect-required refresh or
 * HTTP 401 is `unauthorized` (the transport already ran the turn's one
 * forced refresh); 429 is `rate_limited` for the turn's model `modelId`, with
 * the provider's retry time (null: the adapter's fallback applies); 529 or
 * `overloaded_error` is `overloaded`, which never moves the turn to another
 * account. A 404 that names the model is `entitlement_missing`: the account's
 * plan does not include it. A generic HTTP 403 from the subscription transport
 * is `forbidden`.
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
      if (modelId !== undefined && isClaudeModelNotFound(current))
        return { kind: "entitlement_missing", modelId };
      return null;
    }
    current = current.cause;
  }
  return null;
}
