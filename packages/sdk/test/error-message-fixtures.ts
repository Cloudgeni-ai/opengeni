import type * as Errors from "../src/errors";

/**
 * One failure for every sentence `formatErrorMessage` can say, with and
 * without a support reference, built from the given errors module so the same
 * cases can be rendered by another implementation.
 */
type ErrorClasses = Pick<
  typeof Errors,
  | "OpenGeniApiError"
  | "OpenGeniSetupError"
  | "OpenGeniSessionListCursorError"
  | "OpenGeniSecureContextRequiredError"
  | "OpenGeniApiContractMismatchError"
  | "OpenGeniStreamError"
>;

export function errorMessageFixtures(m: ErrorClasses): Array<[name: string, error: unknown]> {
  const body = (code: string, details?: Record<string, unknown>) =>
    JSON.stringify({ error: { code, message: "diagnostic", details } });
  const api = (
    status: number,
    raw = "",
    options: ConstructorParameters<typeof m.OpenGeniApiError>[2] = {},
  ) => new m.OpenGeniApiError(status, raw, options);
  const seat = (details: Record<string, unknown>) => api(402, body("seat_limit_reached", details));
  return [
    ["outcome unknown", api(500, "", { outcomeUnknown: true, correlationId: "req_unknown" })],
    ["maintenance", api(503, "", { code: "maintenance", correlationId: "req_maintenance" })],
    ["setup required", api(409, "", { code: "OPENGENI_SETUP_REQUIRED" })],
    ["setup error", new m.OpenGeniSetupError(api(409, "", { correlationId: "req_setup" }))],
    ["tenancy", api(403, "", { code: "SESSION_TENANCY_NOT_ACTIVATED" })],
    ["site viewer", api(403, body("forbidden", { code: "not_available_for_viewer" }))],
    ["site budget", api(429, body("rate_limited", { code: "site_budget_exhausted" }))],
    ["site busy", api(429, body("rate_limited", { code: "site_budget_busy" }))],
    ["site brake", api(503, body("unavailable", { code: "site_platform_brake_engaged" }))],
    ["allowance", api(429, body("allowance_exhausted"))],
    ["seat ask owner", seat({ askOwner: true })],
    [
      "seat ask owner enterprise",
      seat({ askOwner: true, upgradePlan: "enterprise", upgradePlanLabel: "Enterprise" }),
    ],
    [
      "seat ask owner plan",
      seat({ askOwner: true, upgradePlan: "team", upgradePlanLabel: " Team " }),
    ],
    ["seat", seat({})],
    ["seat enterprise", seat({ upgradePlan: "enterprise", upgradePlanLabel: "Enterprise" })],
    ["seat plan", seat({ upgradePlan: "team", upgradePlanLabel: "Team" })],
    ["seat blank label", seat({ upgradePlan: "team", upgradePlanLabel: "  " })],
    ["list cursor", new m.OpenGeniSessionListCursorError(410, "")],
    ["unauthenticated", api(401, "", { correlationId: "req_401" })],
    ["subscription api", api(403, body("forbidden", { code: "subscription_api_unavailable" }))],
    ["personal workspaces off", api(403, body("forbidden", { code: "personal_workspaces_off" }))],
    [
      "approval account owner",
      api(403, body("forbidden", { code: "APPROVAL_REQUIRES_ACCOUNT_OWNER" })),
    ],
    ["organization denied", api(403, body("forbidden", { code: "account_denied" }))],
    ["forbidden", api(403)],
    ["not found", api(404)],
    ["api credits", api(402, body("payment_required", { code: "api_credits_required" }))],
    [
      "own key upgrade",
      api(
        402,
        body("payment_required", {
          code: "byok_paid_credit_required",
          action: { type: "upgrade_plan", href: "/billing" },
        }),
      ),
    ],
    ["own key credits", api(402, body("payment_required", { code: "byok_paid_credit_required" }))],
    [
      "own subscription",
      api(402, body("payment_required", { code: "subscription_plan_required" })),
    ],
    ["payment required", api(402)],
    ["payment required code", api(400, "", { code: "payment_required" })],
    ["rate limited", api(429, "", { retryable: true })],
    ["rate limited final", api(429, "", { retryable: false })],
    ["rate limited code", api(400, "", { code: "rate_limited", retryable: true })],
    ["conflict", api(409)],
    ["bad request", api(400)],
    ["unprocessable with reference", api(422, "", { correlationId: "req_422" })],
    ["timeout", api(408, "", { retryable: true })],
    ["too early", api(425, "", { retryable: true, correlationId: "req_425" })],
    ["network final", api(0, "", { retryable: false })],
    ["network final with reference", api(0, "", { retryable: false, correlationId: "req_0" })],
    ["server retryable", api(500, "", { retryable: true, correlationId: "req_500" })],
    ["server final", api(501, "", { retryable: false })],
    ["unusual status", api(418, "", { correlationId: "req_418" })],
    ["insecure context", new m.OpenGeniSecureContextRequiredError("insecure_context")],
    ["no web crypto", new m.OpenGeniSecureContextRequiredError("web_crypto_unavailable")],
    [
      "secure context code",
      Object.assign(new Error("secure"), {
        code: "secure_context_required",
        reason: "insecure_context",
      }),
    ],
    ["contract mismatch", new m.OpenGeniApiContractMismatchError("v2", "v1")],
    ["stream", new m.OpenGeniStreamError("stream closed")],
    ["type error", new TypeError("diagnostic")],
    ["string", "diagnostic"],
    ["null", null],
  ];
}
