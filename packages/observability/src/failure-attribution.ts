import { isDirectModelProviderId } from "@opengeni/contracts";

/**
 * Bounded operational attribution, never an authorization or retry decision.
 * `customer_tool_server`: a required tool (MCP) server the customer attached,
 * not one Opengeni runs, could not be set up (see MCP_SERVER_ORIGINS).
 */
export type FailureOrigin =
  | "none"
  | "platform"
  | "customer_provider"
  | "customer_plan"
  | "customer_tool_server";

/**
 * `provider_stream_failed`: the provider started answering (HTTP success)
 * and then ended its stream with an error nothing more specific classified.
 * On a provider the customer connects and pays for (their endpoint, key or
 * subscription) that is their provider failing; on a deployment-paid
 * provider it stays ours (the `customerManaged` check comes first). The
 * worker records no such code when the provider itself labels the error a
 * rejected request, which can be our request's shape (as REQUEST_SHAPE_STATUSES).
 * `model_unavailable`: the chat's model is no longer in the catalog. A model
 * of a connection the customer owns (their key, endpoint or provider
 * account) left with that connection; a catalog model we retired or removed
 * stays ours (see isConnectionOwnedModelId).
 */
const CUSTOMER_PROVIDER_CODES = new Set([
  "provider_quota_exhausted",
  "provider_rate_limited",
  "provider_billing_error",
  "codex_usage_limit_reached",
  "codex_plan_entitlement",
  "provider_stream_failed",
  "model_unavailable",
]);
/**
 * The organization's own plan refused a sandbox: no paid plan or credit, a
 * card still to verify, or a Free plan's daily box time spent. The turn fails
 * with the person-facing reason whoever pays for the model. Shared unpaid
 * capacity (`sandbox_capacity_unpaid_busy`) stays platform: that is our fleet.
 * Turn admission refusals belong to the organization the same way: its
 * account, plan, credits or monthly limits, or a connected subscription used
 * for API work.
 */
const CUSTOMER_PLAN_CODES = new Set([
  "sandbox_compute_unavailable",
  "sandbox_card_required",
  "subscription_api_unavailable",
  "subscription_unavailable",
  "account_denied",
  "insufficient_credits",
  "api_credits_required",
  "subscription_plan_required",
  "byok_paid_credit_required",
  "byok_upgrade_required",
  "monthly_agent_run_limit",
  "monthly_token_limit",
]);
const CUSTOMER_CAPACITY_REASONS = new Set([
  "no_eligible_capacity",
  "pinned_account_disabled",
  "pinned_account_unavailable",
  "pinned_account_ineligible",
  "model_not_allowed",
  "compaction_provider_locked",
]);
/**
 * Closed provider-account refusals read from the provider's own response:
 * the customer's provider account itself, not our request, refused to serve.
 * `byok_capacity_restricted`: an OpenRouter account restricted to its own
 * provider keys has no key eligible for the request (HTTP 404).
 * `customer_verification_required`: Vercel AI Gateway requires the account to
 * add a payment method (HTTP 403 with that structured type).
 * `key_limit_exceeded`: the customer's own OpenRouter key reached the credit or
 * budget limit the customer set on it (HTTP 403).
 * `credits_exhausted`: the customer's own provider account has no credits
 * left or reached the spend limit it set. Claude answers both with HTTP 400
 * `invalid_request_error` ("Your credit balance is too low…", "You have
 * reached your specified API usage limits…"), a status that otherwise reads
 * as our own malformed request. Credits come back only when the customer
 * adds them, so every capacity-wait recheck meets the same refusal.
 */
export const PROVIDER_ACCOUNT_REFUSALS = [
  "byok_capacity_restricted",
  "customer_verification_required",
  "key_limit_exceeded",
  "credits_exhausted",
] as const;
export type ProviderAccountRefusal = (typeof PROVIDER_ACCOUNT_REFUSALS)[number];
export function isProviderAccountRefusal(value: unknown): value is ProviderAccountRefusal {
  return (
    typeof value === "string" && (PROVIDER_ACCOUNT_REFUSALS as readonly string[]).includes(value)
  );
}
const PROVIDER_QUOTA_SCOPES = new Set(["daily", "monthly", "credits", "quota"]);
/**
 * Client-error answers that can be our own request: a serialization or
 * request-shape bug (400, 422), a wire path or method change (404, 405) or
 * our context size (413). They stay platform even from a customer's endpoint.
 */
const REQUEST_SHAPE_STATUSES = new Set([400, 404, 405, 413, 422]);

/** Unknown errors, malformed requests and internal lease failures remain platform failures. */
export function failureOrigin(input: {
  customerManaged: boolean;
  /** The provider is a customer-supplied endpoint URL (an OpenAI-compatible
   * connection), so reaching that URL is the customer's responsibility. */
  customerEndpoint?: boolean;
  /** The request got no HTTP answer: connection, DNS, TLS or timeout. */
  transportFailure?: boolean;
  outcome: string;
  code?: unknown;
  waitReason?: unknown;
  refusal?: unknown;
  /** Typed marker set only from the provider's own response (see PROVIDER_ACCOUNT_REFUSALS). */
  providerAccountRefusal?: unknown;
  /** Closed exhausted-quota marker; counts on a failed compaction request. */
  quotaScope?: unknown;
  /** The provider's own error event, inside a response it had answered with
   * HTTP success, named the server fault behind `provider_unavailable`. */
  providerStreamError?: boolean;
  httpStatus?: number;
}): FailureOrigin {
  if (input.outcome !== "failed") return "none";
  if (typeof input.code === "string" && CUSTOMER_PLAN_CODES.has(input.code)) return "customer_plan";
  if (!input.customerManaged) return "platform";
  if (typeof input.code === "string" && CUSTOMER_PROVIDER_CODES.has(input.code))
    return "customer_provider";
  if (isProviderAccountRefusal(input.providerAccountRefusal)) return "customer_provider";
  // The same failure as `provider_stream_failed`, retried first.
  if (input.code === "provider_unavailable" && input.providerStreamError === true)
    return "customer_provider";
  // A compaction request refused for the same exhausted provider quota as an
  // ordinary `provider_quota_exhausted` turn carries the same closed marker.
  if (
    input.code === "context_compaction_failed" &&
    typeof input.quotaScope === "string" &&
    PROVIDER_QUOTA_SCOPES.has(input.quotaScope)
  )
    return "customer_provider";
  if (
    input.code === "subscription_capacity_unavailable" &&
    typeof input.waitReason === "string" &&
    CUSTOMER_CAPACITY_REASONS.has(input.waitReason)
  )
    return "customer_provider";
  if (
    input.code === "subscription_account_refused" &&
    ["sign_in", "forbidden", "entitlement"].includes(String(input.refusal))
  )
    return "customer_provider";
  // HTTP status is supplied only by the model-provider response boundary.
  if (
    input.httpStatus !== undefined &&
    ([401, 402, 403, 429].includes(input.httpStatus) ||
      (input.httpStatus >= 500 && input.httpStatus <= 599))
  )
    return "customer_provider";
  // A customer's own endpoint that cannot be reached, or that answers any
  // other client error than one our own request could cause (its timeouts,
  // conflicts or own policies), is the customer's endpoint failing.
  if (
    input.customerEndpoint === true &&
    (input.transportFailure === true ||
      (input.httpStatus !== undefined &&
        input.httpStatus >= 400 &&
        input.httpStatus <= 499 &&
        !REQUEST_SHAPE_STATUSES.has(input.httpStatus)))
  )
    return "customer_provider";
  return "platform";
}

/** Reserved runtime provider identities, not arbitrary model slugs or display names. */
const CUSTOMER_PROVIDER_IDS = new Set([
  "workspace-openrouter",
  "organization-openrouter",
  "workspace-gateway",
  "organization-gateway",
  "workspace-opper",
  "organization-opper",
  "organization-openai",
  "organization-azure-openai",
  "workspace-anthropic",
  "organization-anthropic",
  "workspace-claude-subscription",
  "organization-claude-subscription",
  "codex-subscription",
  "supergrok-subscription",
  "antigravity-subscription",
  "claude-subscription",
]);
export function isCustomerManagedMetricProvider(provider: string): boolean {
  // Direct connections (workspace-openai-*, workspace-azure-openai-*,
  // workspace-compatible-*) and organization compatible connections use the
  // customer's own key.
  return (
    CUSTOMER_PROVIDER_IDS.has(provider) ||
    (isDirectModelProviderId(provider) && !provider.endsWith("-")) ||
    /^organization-compatible-.+$/.test(provider)
  );
}

/** An OpenAI-compatible connection whose endpoint URL the customer supplied. */
export function isCustomerEndpointMetricProvider(provider: string): boolean {
  return /^(organization|workspace)-compatible-.+$/.test(provider);
}

/**
 * A product model id that names a connection the customer owns: its provider
 * segment (before the first `/`) is a customer-managed provider id, as for
 * `workspace-openrouter/…` or a direct `workspace-openai-<id>/…`. Subscription
 * catalogs (`codex/…`, `claude/…`) and deployment models are ours.
 */
export function isConnectionOwnedModelId(modelId: string | null | undefined): boolean {
  if (typeof modelId !== "string") return false;
  const slash = modelId.indexOf("/");
  return slash > 0 && isCustomerManagedMetricProvider(modelId.slice(0, slash));
}
