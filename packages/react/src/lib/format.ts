import { OpenGeniApiError } from "@opengeni/sdk";
import { errorMessageText } from "./error-message-text";
import { parseProviderRecovery, providerRecoveryExhaustedText } from "./provider-recovery";
import { SUBSCRIPTION_CORE_WAIT_EXHAUSTED_CODES } from "@opengeni/contracts/subscription-capacity-wait";
import { subscriptionFailureText } from "./subscription-failure-text";
import { type OpenGeniText } from "../messages/runtime";
import { formatDate, relativeTimeSpan } from "../ui/time-format";

const clockTimeFormatters = new Map<string, Intl.DateTimeFormat>();
function clockTimeFormatter(locale: string | undefined): Intl.DateTimeFormat {
  const key = locale ?? "";
  let formatter = clockTimeFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
    clockTimeFormatters.set(key, formatter);
  }
  return formatter;
}

/** Local finished-at stamp for message footers: "Aug 2, 3:42 PM" / locale-equivalent. */
export function formatClockTime(t: OpenGeniText, iso: string): string {
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) {
    return "";
  }
  return clockTimeFormatter(t.locale).format(then);
}

/**
 * Compact relative time for dense rows, on the same rule as the long form
 * (`ui/time-format`): "now" under a minute, "7m", "3h", calendar days "2d" up
 * to 6 days, then the date ("14 Aug", "3 Jan 2027"). Times a little ahead of
 * this clock read "now".
 */
export function formatRelativeTime(t: OpenGeniText, iso: string, now: Date = new Date()): string {
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) {
    return "";
  }
  // A past-time stamp: a clock a little behind the server reads "now".
  const span = relativeTimeSpan(then.getTime() > now.getTime() ? now : then, { now });
  switch (span.unit) {
    case "now":
      return t("lib.format.now");
    case "minute":
      return t("lib.format.minutes", { count: span.count });
    case "hour":
      return t("lib.format.hours", { count: span.count });
    case "day":
      return t("lib.format.days", { count: span.count });
    case "date":
      return formatDate(then, { now, text: t });
  }
}

/** Human-readable byte size: "512 B", "8.0 KB", "1.4 MB", "3 GB". */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const units = ["KB", "MB", "GB"] as const;
  let value = bytes / 1024;
  for (const unit of units) {
    if (value < 1024 || unit === "GB") {
      return `${value.toFixed(value < 10 ? 1 : 0)} ${unit}`;
    }
    value /= 1024;
  }
  return `${bytes} B`;
}

/** Single-line preview of arbitrary text, for tiles and collapsed rows. */
export function truncate(text: string, maxLength: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLength) {
    return collapsed;
  }
  return `${collapsed.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

/** Render an unknown payload as readable text (pretty JSON when possible). */
export function stringifyPayload(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "string") {
    const parsed = tryParseJson(value);
    if (parsed !== undefined && typeof parsed === "object") {
      return stringifyPayload(parsed);
    }
    return value;
  }
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

/** JSON.parse that returns `undefined` instead of throwing. */
export function tryParseJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[") && !trimmed.startsWith('"')) {
    return undefined;
  }
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * The canonical credit-death sentence. Credit exhaustion is the one failure a
 * user can fix themselves — the copy must say what happened (there isn't
 * enough credit for this model), what to do (add credits or choose another
 * model), and what is safe (nothing was lost). It must stay true both with no
 * credit at all and with credit that covers only other models, since the app's
 * credit notice beside it names which one applies. Crucially it
 * must NOT say "send a message to revive": a revive turn burns credits the
 * workspace no longer has.
 */
export const CREDIT_EXHAUSTION_MESSAGE = (t: OpenGeniText) =>
  t("lib.format.outOfCreditsThisWorkspace");

// The server's own refusals that one action fixes. Each gets its own sentence.
const BYOK_UPGRADE_TEXT = /upgrade to pro to use your own key/i;
const SUBSCRIPTION_UPGRADE_TEXT = /upgrade to pro to use your own subscription/i;
const BYOK_PAID_CREDIT_TEXT = /add credits to use your own key/i;
const API_CREDITS_TEXT = /api usage uses credits, not your plan credit/i;

/**
 * A credit refusal more specific than "no credit": the own-key platform fee
 * (on the Free plan, Upgrade to Pro fixes it; otherwise Add credits), the
 * person's own subscription, which needs a paid plan (Upgrade to Pro), or API
 * use, which only credits pay for. No model choice fixes any of them.
 */
export type CreditRefusalKind =
  | "byok_upgrade_required"
  | "subscription_upgrade_required"
  | "byok_paid_credit_required"
  | "api_credits_required";

/** Refusals a paid plan fixes: their one action is Upgrade to Pro. */
export function isUpgradeRefusal(kind: CreditRefusalKind | null | undefined): boolean {
  return kind === "byok_upgrade_required" || kind === "subscription_upgrade_required";
}

/** The refusal kind named in recorded failure text, if any. */
export function creditRefusalKindFromText(
  ...texts: ReadonlyArray<string | null | undefined>
): CreditRefusalKind | null {
  const matches = (pattern: RegExp) =>
    texts.some((text) => typeof text === "string" && pattern.test(text));
  if (matches(BYOK_UPGRADE_TEXT)) return "byok_upgrade_required";
  if (matches(SUBSCRIPTION_UPGRADE_TEXT)) return "subscription_upgrade_required";
  if (matches(BYOK_PAID_CREDIT_TEXT)) return "byok_paid_credit_required";
  if (matches(API_CREDITS_TEXT)) return "api_credits_required";
  return null;
}

/**
 * The refusal kind of a 402 from the API: its stable code, then its action
 * (on the Free plan the server offers Upgrade to Pro as the fix).
 */
export function creditRefusalKind(error: unknown): CreditRefusalKind | null {
  if (!(error instanceof OpenGeniApiError) || error.status !== 402) return null;
  const details = error.details as { code?: unknown; action?: { type?: unknown } } | undefined;
  if (details?.code === "api_credits_required") return "api_credits_required";
  if (details?.code === "subscription_plan_required") return "subscription_upgrade_required";
  if (details?.code === "byok_paid_credit_required") {
    return details.action?.type === "upgrade_plan" || BYOK_UPGRADE_TEXT.test(error.message)
      ? "byok_upgrade_required"
      : "byok_paid_credit_required";
  }
  return null;
}

const CREDIT_REFUSAL_KEYS = {
  byok_upgrade_required: "lib.format.byokUpgradeRequired",
  subscription_upgrade_required: "lib.format.subscriptionUpgradeRequired",
  byok_paid_credit_required: "lib.format.byokPaidCreditRequired",
  api_credits_required: "lib.format.apiCreditsRequired",
} as const;

const CREDIT_REFUSAL_HEADLINE_KEYS = {
  byok_upgrade_required: "lib.format.byokUpgradeRequiredHeadline",
  subscription_upgrade_required: "lib.format.subscriptionUpgradeRequiredHeadline",
  byok_paid_credit_required: "lib.format.byokPaidCreditRequiredHeadline",
  api_credits_required: "lib.format.apiCreditsRequiredHeadline",
} as const;

const CREDIT_REFUSAL_ASK_OWNER_KEYS = {
  byok_upgrade_required: "lib.format.byokUpgradeRequiredAskOwner",
  subscription_upgrade_required: "lib.format.subscriptionUpgradeRequiredAskOwner",
  byok_paid_credit_required: "lib.format.byokPaidCreditRequiredAskOwner",
  api_credits_required: "lib.format.apiCreditsRequiredAskOwner",
} as const;

/** The same failure, without a purchase remedy. */
export function creditRefusalStatus(t: OpenGeniText, kind?: CreditRefusalKind | null): string {
  switch (kind) {
    case "subscription_upgrade_required":
      return t("lib.format.subscriptionUnavailableOnPlan");
    case "byok_upgrade_required":
      return t("lib.format.ownKeyUnavailableOnPlan");
    case "byok_paid_credit_required":
      return t("lib.format.ownKeyCreditsUnavailable");
    case "api_credits_required":
      return t("lib.format.apiCreditsUnavailable");
    default:
      return t("lib.format.modelCreditsUnavailable");
  }
}

/**
 * The short sentence that names a refusal of this kind and its one fix,
 * without what was kept. Someone who can't buy credits or upgrade is told to
 * ask an organization owner instead.
 */
export function creditRefusalHeadline(
  t: OpenGeniText,
  kind: CreditRefusalKind,
  canFix = true,
): string {
  return t(canFix ? CREDIT_REFUSAL_HEADLINE_KEYS[kind] : CREDIT_REFUSAL_ASK_OWNER_KEYS[kind]);
}

/** The credit-stop sentence for a refusal: own-key fee, API use, or no credit. */
export function creditExhaustionText(
  t: OpenGeniText,
  ...texts: ReadonlyArray<string | null | undefined>
): string {
  const kind = creditRefusalKindFromText(...texts);
  return kind ? t(CREDIT_REFUSAL_KEYS[kind]) : CREDIT_EXHAUSTION_MESSAGE(t);
}

/** A usage ceiling refused the send; the default allowance wording, plus what is safe. */
export const COMPOSER_MEMBER_ALLOWANCE_MESSAGE = (t: OpenGeniText) =>
  t("lib.format.usageLimitReachedAWorkspace");
export const COMPOSER_WORKSPACE_ALLOWANCE_MESSAGE = (t: OpenGeniText) =>
  t("lib.format.workspaceUsageLimitReachedAn");

/**
 * Actionable composer copy for an edge rejection before a turn is accepted.
 * Unlike an in-flight credit exhaustion, this path has not consumed the
 * actor-private draft or any finalized attachment.
 */
export const COMPOSER_PAYMENT_REQUIRED_MESSAGE = (t: OpenGeniText) =>
  t("lib.format.yourOrganizationDoesnTHave");

const COMPOSER_CREDIT_REFUSAL_KEYS = {
  byok_upgrade_required: "lib.format.composerByokUpgradeRequired",
  subscription_upgrade_required: "lib.format.composerSubscriptionUpgradeRequired",
  byok_paid_credit_required: "lib.format.composerByokPaidCreditRequired",
  api_credits_required: "lib.format.composerApiCreditsRequired",
} as const;

const COMPOSER_CREDIT_REFUSAL_ASK_OWNER_KEYS = {
  byok_upgrade_required: "lib.format.composerByokUpgradeRequiredAskOwner",
  subscription_upgrade_required: "lib.format.composerSubscriptionUpgradeRequiredAskOwner",
  byok_paid_credit_required: "lib.format.composerByokPaidCreditRequiredAskOwner",
  api_credits_required: "lib.format.composerApiCreditsRequiredAskOwner",
} as const;

/** Trusted, composer-owned guidance; unlike remote diagnostic prose, this is UI copy. */
export class ComposerStateError extends Error {}

/** A restored request has omitted credentials and must be reconciled, not replayed. */
export class ComposerReconciliationRequiredError extends ComposerStateError {
  constructor() {
    super(
      "Opengeni cannot safely retry this uncertain request after remount; reconcile the session before sending again.",
    );
  }
}

export class ComposerWorkspaceControlUnavailableError extends Error {
  constructor() {
    super("@opengeni/react: workspace-scoped resume requires setWorkspaceInferenceState.");
  }
}

/**
 * The send named a model that is no longer in the live catalog (retired or
 * removed). Retrying the same send cannot succeed; the person must choose
 * another model, and the typed message stays recoverable via Edit message.
 */
export const COMPOSER_MODEL_UNAVAILABLE_MESSAGE =
  "This chat's model is no longer available. Choose another model to continue.";

/** The earlier wording, still recognized in refusals restored from storage. */
const LEGACY_COMPOSER_MODEL_UNAVAILABLE_MESSAGE =
  "This chat's model is no longer available. Choose another model to continue. Your message is saved.";

/** A rejected account is never silently replaced or retried with new authority. */
export const COMPOSER_ACCOUNT_UNAVAILABLE_MESSAGE =
  "A selected connector account is unavailable. Review accounts in + → Connectors, then edit and send your message.";

/** The earlier wording, still recognized in refusals restored from storage. */
const LEGACY_COMPOSER_ACCOUNT_UNAVAILABLE_MESSAGE =
  "A selected connector account is unavailable. Review accounts in + → Connectors, then edit and send your saved message.";

/**
 * A model- or account-unavailable refusal in any wording it has had: its own
 * next step, so a restored copy gets no support reference appended.
 */
export function isComposerSelectionRefusalMessage(message: string): boolean {
  return (
    message === COMPOSER_MODEL_UNAVAILABLE_MESSAGE ||
    message === LEGACY_COMPOSER_MODEL_UNAVAILABLE_MESSAGE ||
    message === COMPOSER_ACCOUNT_UNAVAILABLE_MESSAGE ||
    message === LEGACY_COMPOSER_ACCOUNT_UNAVAILABLE_MESSAGE
  );
}

export function isConnectionAccountSubmissionError(error: unknown): boolean {
  return (
    (error instanceof OpenGeniApiError &&
      !error.outcomeUnknown &&
      error.details?.code === "connection_account_selection_unavailable") ||
    (error instanceof Error &&
      (error.message === COMPOSER_ACCOUNT_UNAVAILABLE_MESSAGE ||
        error.message === LEGACY_COMPOSER_ACCOUNT_UNAVAILABLE_MESSAGE))
  );
}

/** `details.code` the API sets on a 422 for a model missing from the live catalog. */
export const MODEL_UNAVAILABLE_DETAIL_CODE = "model_unavailable";

/** `details.code` the API sets on a 422 for a model the workspace's policy refuses. */
export const MODEL_POLICY_DETAIL_CODE = "model_policy";

/** `details.code` the API sets on a 422 for GitHub repositories the workspace can no longer use. */
export const GITHUB_REPOSITORY_UNAVAILABLE_DETAIL_CODE = "github_repository_unavailable";

/** `details.code` the API sets on a 422 for a new chat whose Connected Machine is offline. */
export const MACHINE_OFFLINE_DETAIL_CODE = "machine_offline";

/**
 * A Send refused because repositories it would use lost their GitHub access
 * (the App was uninstalled, or the repository was taken out of it). Names
 * them, so the person knows what to remove or restore; Retry then succeeds.
 */
export function repositoryUnavailableRefusalMessage(t: OpenGeniText, error: Error): string | null {
  if (
    !(error instanceof OpenGeniApiError) ||
    error.details?.code !== GITHUB_REPOSITORY_UNAVAILABLE_DETAIL_CODE
  ) {
    return null;
  }
  const listed = error.details.repositories;
  const names = (Array.isArray(listed) ? listed : [])
    .filter((name): name is string => typeof name === "string" && name.trim() !== "")
    .map((name) => name.trim().slice(0, 200));
  if (names.length === 1) {
    return t("lib.format.repositoryUnavailable", { repository: names[0]! });
  }
  if (names.length > 1) {
    const shown = names.slice(0, 3).join(", ");
    return t("lib.format.repositoriesUnavailable", {
      repositories: names.length > 3 ? `${shown}, …` : shown,
    });
  }
  return t("lib.format.someRepositoryUnavailable");
}

/**
 * The server's own reason for a refused request, as a sentence, or null when
 * the response carries none. Reads the API envelope (`error.message`), a
 * route's own top-level `{ code, message }` body, and a host endpoint's
 * `{ error: "sentence", code, details }` body. A bare `error` word such as
 * `"maintenance"` or `"invalid_request"` is a marker, not a reason.
 */
function serverRefusalReason(error: OpenGeniApiError): string | null {
  let body: unknown;
  try {
    body = JSON.parse(error.body);
  } catch {
    return null;
  }
  const record = body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  const envelope =
    record?.error && typeof record.error === "object"
      ? (record.error as Record<string, unknown>)
      : record;
  const hostReason =
    typeof record?.error === "string" && /\s/u.test(record.error.trim()) ? record.error : undefined;
  const message = typeof envelope?.message === "string" ? envelope.message : hostReason;
  if (typeof message !== "string") return null;
  const text = message.trim().slice(0, 300);
  if (!text) return null;
  const sentence = text.charAt(0).toUpperCase() + text.slice(1);
  return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
}

/**
 * The reason a refused new chat gives. The refusals a person can hit (a model
 * that isn't available to them, the workspace's model policy, a speed the
 * model can't run) are typed by `details.code` and worded here; any other
 * session create refusal shows the server's own reason, which still says more
 * than the generic "check your input".
 */
export function sessionCreateRefusalMessage(t: OpenGeniText, error: Error): string | null {
  if (!(error instanceof OpenGeniApiError) || error.status !== 422) return null;
  const detailCode = error.details?.code;
  if (detailCode === "UNSUPPORTED_LATENCY_MODE") {
    return t("lib.format.speedUnavailable");
  }
  if (error.code !== "SESSION_CREATE_REJECTED") return null;
  if (detailCode === MODEL_UNAVAILABLE_DETAIL_CODE) {
    return t("lib.format.newChatModelUnavailable");
  }
  if (detailCode === MODEL_POLICY_DETAIL_CODE) {
    return error.details?.reason === "credits"
      ? t("lib.format.modelPolicyCredits")
      : t("lib.format.modelPolicyRefused");
  }
  if (detailCode === MACHINE_OFFLINE_DETAIL_CODE) {
    const name = error.details?.machineName;
    return typeof name === "string" && name.trim()
      ? t("lib.format.newChatMachineOffline", { machine: name.trim().slice(0, 200) })
      : t("lib.format.newChatSomeMachineOffline");
  }
  return serverRefusalReason(error);
}

/**
 * A fresh Send or Steer refused because the task's own usage limit is reached.
 * The draft is kept and an unchanged retry is never offered. The one current
 * recovery action (raise or remove the limit, resume a goal) belongs to the
 * composer's `SessionUsageLimitNotice`, so this line only says what happened.
 */
export const COMPOSER_SESSION_USAGE_LIMIT_MESSAGE = "This task's usage limit is reached.";

/** Earlier wordings, still recognized in refusals restored from storage. */
const LEGACY_COMPOSER_SESSION_USAGE_LIMIT_MESSAGES: readonly string[] = [
  "This task's usage limit is reached. Your message is saved.",
  "This task's usage limit is reached. Raise or remove the limit to continue. Your message is saved.",
];

/**
 * Is this send refusal the task's usage limit? Reads the typed SDK error code
 * (`OpenGeniSessionUsageLimitReachedError`), and also the composer's own
 * sentence so a refusal restored from storage after a reload is recognized.
 */
export function isSessionUsageLimitSubmissionError(error: Error): boolean {
  return (
    (error instanceof OpenGeniApiError && error.code === "session_usage_limit_reached") ||
    error.message === COMPOSER_SESSION_USAGE_LIMIT_MESSAGE ||
    LEGACY_COMPOSER_SESSION_USAGE_LIMIT_MESSAGES.includes(error.message)
  );
}

/**
 * Is this send refusal "the model is no longer available"? Reads the typed
 * `details.code`, and also the historical message so a refusal persisted
 * before a reload (only its text survives) or from an older API is recognized.
 */
export function isModelUnavailableSubmissionError(error: Error): boolean {
  if (error instanceof OpenGeniApiError && error.details?.code === MODEL_UNAVAILABLE_DETAIL_CODE) {
    return true;
  }
  return (
    error.message === COMPOSER_MODEL_UNAVAILABLE_MESSAGE ||
    error.message === LEGACY_COMPOSER_MODEL_UNAVAILABLE_MESSAGE ||
    /^(?:Opengeni|OpenGeni) API 422: model is not available: /.test(error.message)
  );
}

/**
 * What a published Site's assistant tells a viewer it refused, by the
 * refusal's `details.code`. The draft is kept in every case.
 */
export const COMPOSER_SITE_REFUSAL_MESSAGES = (t: OpenGeniText): Readonly<Record<string, string>> =>
  Object.freeze({
    not_available_for_viewer: t("lib.format.thisSiteSAssistantCan"),
    site_budget_exhausted: t("lib.format.thisSiteSAssistantHas"),
    site_budget_busy: t("lib.format.thisSiteSAssistantIs"),
    site_platform_brake_engaged: t("lib.format.thisSiteSAssistantIs2"),
  });

const SITE_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "not_available_for_viewer",
  "site_budget_exhausted",
  "site_budget_busy",
  "site_platform_brake_engaged",
]);

/** The Site refusal code of a send refusal, if it is one. */
export function siteRefusalCode(error: Error): string | null {
  if (!(error instanceof OpenGeniApiError)) return null;
  const code = error.details?.code;
  return typeof code === "string" && SITE_REFUSAL_CODES.has(code) ? code : null;
}

/**
 * The composer's message for a refused or failed send. `canFix` is whether the
 * viewer can buy credits or upgrade; otherwise a credit refusal says to ask an
 * organization owner.
 */
export function composerSubmissionErrorMessage(
  t: OpenGeniText,
  error: Error,
  canFix = true,
  showPurchasePrompts = true,
): string {
  if (error instanceof ComposerReconciliationRequiredError) {
    return t("lib.format.reconcileBeforeRetry");
  }
  if (error instanceof ComposerWorkspaceControlUnavailableError) {
    return t("lib.format.thisClientCannotResumeThe");
  }
  if (error instanceof ComposerStateError) return error.message;
  if (error instanceof OpenGeniApiError && error.outcomeUnknown) return errorMessageText(t, error);
  if (isModelUnavailableSubmissionError(error)) {
    // A refused new chat has no chat yet whose model is "no longer available".
    return sessionCreateRefusalMessage(t, error) ?? t("lib.format.modelUnavailable");
  }
  if (isConnectionAccountSubmissionError(error)) return t("lib.format.accountUnavailable");
  if (isSessionUsageLimitSubmissionError(error)) return t("lib.format.sessionUsageLimitReached");
  const repositoryRefusal = repositoryUnavailableRefusalMessage(t, error);
  if (repositoryRefusal) return repositoryRefusal;
  const createRefusal = sessionCreateRefusalMessage(t, error);
  if (createRefusal) return createRefusal;
  const siteRefusal = siteRefusalCode(error);
  if (siteRefusal) return COMPOSER_SITE_REFUSAL_MESSAGES(t)[siteRefusal]!;
  if (error instanceof OpenGeniApiError && error.code === "allowance_exhausted") {
    // OpenGeniAllowanceExhaustedError carries the scope; read it structurally
    // so this startup-path helper adds no SDK or wording imports.
    const message =
      (error as { scope?: unknown }).scope === "workspace"
        ? COMPOSER_WORKSPACE_ALLOWANCE_MESSAGE(t)
        : COMPOSER_MEMBER_ALLOWANCE_MESSAGE(t);
    return composerErrorReference(t, error, message);
  }
  const kind = creditRefusalKind(error) ?? creditRefusalKindFromText(error.message);
  if (!showPurchasePrompts && (kind || isComposerCreditRefusal(error))) {
    return composerErrorReference(t, error, creditRefusalStatus(t, kind));
  }
  if (!isComposerCreditRefusal(error)) {
    // A refusal the server explains says why, never a generic "check your input".
    if (error instanceof OpenGeniApiError && (error.status === 400 || error.status === 422)) {
      return serverRefusalReason(error) ?? errorMessageText(t, error);
    }
    return errorMessageText(t, error);
  }
  // Own-key and API refusals name their one fix; no model choice helps.
  return composerErrorReference(
    t,
    error,
    kind
      ? t((canFix ? COMPOSER_CREDIT_REFUSAL_KEYS : COMPOSER_CREDIT_REFUSAL_ASK_OWNER_KEYS)[kind])
      : COMPOSER_PAYMENT_REQUIRED_MESSAGE(t),
  );
}

function composerErrorReference(t: OpenGeniText, error: Error, message: string): string {
  return error instanceof OpenGeniApiError && error.correlationId
    ? t("lib.format.messageReferenceCorrelationid", { message, correlationId: error.correlationId })
    : message;
}

/**
 * Definite refusals of what was asked (input or state) whose own reason tells
 * the person what to change. Permission and missing-item refusals (403, 404)
 * keep the neutral copy: their text can name internal permissions or brands.
 */
const EXPLAINED_CREATE_REFUSAL_STATUSES: ReadonlySet<number> = new Set([400, 409, 422]);

/**
 * What a refused or failed new chat says. Typed refusals (a speed or model
 * that isn't available, credits, usage limits) keep their worded copy. Any
 * other definite refusal says the server's or host's own reason instead of the
 * SDK's generic copy for its status, so the person can change the model, speed
 * or effort and send again. Uncertain outcomes keep the neutral copy, because
 * the stock new chat then offers the exact retry.
 */
export function newConversationErrorMessage(
  t: OpenGeniText,
  error: Error,
  showPurchasePrompts = true,
): string {
  // A new chat whose answer never came says so in the same plain words as a
  // message in a chat.
  if (error instanceof OpenGeniApiError && error.outcomeUnknown) {
    return error.correlationId
      ? t("hooks.useComposer.notConfirmedCheckStatusWithReference", {
          reference: error.correlationId,
        })
      : t("hooks.useComposer.notConfirmedCheckStatus");
  }
  const message = composerSubmissionErrorMessage(t, error, true, showPurchasePrompts);
  if (!(error instanceof OpenGeniApiError) || !EXPLAINED_CREATE_REFUSAL_STATUSES.has(error.status))
    return message;
  // Only the SDK's bare copy for this status is generic; typed copy (setup,
  // seats, Site refusals, worded create refusals) already says what to do.
  const generic = errorMessageText(
    t,
    new OpenGeniApiError(error.status, "", { outcomeUnknown: false }),
  );
  return message === generic ? (serverRefusalReason(error) ?? message) : message;
}

/** These definitive refusals need a payment, allowance or model change, not an unchanged retry. */
export function composerSubmissionCanRetry(error: Error): boolean {
  return !(
    isComposerCreditRefusal(error) ||
    isModelUnavailableSubmissionError(error) ||
    // The policy refuses the same model again until someone changes it.
    (error instanceof OpenGeniApiError && error.details?.code === MODEL_POLICY_DETAIL_CODE) ||
    isConnectionAccountSubmissionError(error) ||
    isSessionUsageLimitSubmissionError(error) ||
    (error instanceof OpenGeniApiError && error.code === "allowance_exhausted") ||
    // Only a busy Site assistant is worth an unchanged retry.
    (siteRefusalCode(error) !== null && siteRefusalCode(error) !== "site_budget_busy")
  );
}

function isComposerCreditRefusal(error: Error): boolean {
  // A 402 for the task's own usage limit is not a credit or payment problem.
  if (isSessionUsageLimitSubmissionError(error)) return false;
  return (
    (error instanceof OpenGeniApiError &&
      error.status === 402 &&
      (error.code === "payment_required" || error.code === "insufficient_credits")) ||
    isCreditExhaustion(error.message)
  );
}

/**
 * Does this failure/completion payload (or raw error string) mean the
 * workspace ran out of credits? Matches the engine's "insufficient workspace
 * credits" text, and the older "insufficient Opengeni credits" wording in
 * existing history (case-insensitive, substring — it arrives both bare and
 * wrapped in "Activity task failed: …"), the refusal of an API turn that has
 * no credits or of an own-key turn that has no paid credit, and the
 * budget-exhausted segment limit the engine stamps on a turn it ended early.
 */
const CREDIT_EXHAUSTION_TEXT =
  /insufficient (?:workspace|opengeni) credits|add credits to use your own key|upgrade to pro to use your own key|api usage uses credits, not your plan credit/i;

export function isCreditExhaustion(
  input: { error?: string | null; detail?: string | null; segmentLimit?: string | null } | string,
): boolean {
  if (typeof input === "string") {
    return CREDIT_EXHAUSTION_TEXT.test(input);
  }
  if (input.segmentLimit === "budget_exhausted") {
    return true;
  }
  for (const text of [input.error, input.detail]) {
    if (typeof text === "string" && CREDIT_EXHAUSTION_TEXT.test(text)) {
      return true;
    }
  }
  return false;
}

/**
 * Humanize engine/provider failure text before it reaches the timeline or a
 * failure banner. Raw provider errors leak the wrong audience's instructions —
 * "Incorrect API key … find your API key at platform.openai.com" tells a
 * managed-deployment USER to fix credentials only an OPERATOR controls (and is
 * flatly wrong for Azure or subscription-backed engines). Auth, quota, and
 * credit-exhaustion failures collapse to one neutral, honest sentence; every
 * other reason passes through untouched. Raw payloads stay available in the
 * debug surfaces.
 */
export function humanizeFailureReason(t: OpenGeniText, reason: string | null): string | null {
  if (!reason) {
    return reason;
  }
  if (isCreditExhaustion(reason)) {
    return creditExhaustionText(t, reason);
  }
  // A turn refused because the chat's model was retired or removed.
  if (
    /^Turn execution policy model is (?:retired from new selection|not present in the configured catalog|no longer configured)$/.test(
      reason.trim(),
    )
  ) {
    return t("lib.format.modelUnavailable");
  }
  const normalized = reason.toLowerCase();
  const authFailure =
    normalized.includes("incorrect api key") ||
    normalized.includes("invalid api key") ||
    normalized.includes("invalid_api_key") ||
    normalized.includes("platform.openai.com/account/api-keys") ||
    (normalized.includes("401") &&
      (normalized.includes("api key") || normalized.includes("unauthorized")));
  if (authFailure) {
    return t("lib.format.theModelProviderRejectedThis");
  }
  const quotaFailure =
    normalized.includes("insufficient_quota") || normalized.includes("exceeded your current quota");
  if (quotaFailure) {
    return t("lib.format.theModelProviderRefusedThe");
  }
  return reason;
}

/**
 * Codes whose recorded text is an operator or runtime diagnostic, not copy
 * written for people. The worker authors the text of the failures it
 * classifies for the person reading the chat; these few record what an
 * operator needs instead (internal state, identities, remedies only an
 * operator can apply).
 */
const DIAGNOSTIC_FAILURE_CODES: ReadonlySet<string> = new Set([
  // The raw admission error, or an operator's reason for retiring the turn.
  "pre_claim_failure",
  "interrupted_turn_retired",
  "worker_death_redispatch_exhausted",
  "sandbox_command_observation_unavailable",
  "sandbox_command_start_outcome_unknown",
  "sandbox_materialization_verification_failed",
  "invalid_sse_terminal",
]);

/**
 * Whether a failure with this recorded code carries diagnostic text rather
 * than copy for people. An unclassified failure (no code) records the raw
 * error message, which is never written for people. Such text belongs behind
 * Details, under a plain outcome; the stored (and model-facing) event keeps it.
 */
export function isDiagnosticFailureCode(code: unknown): boolean {
  return typeof code !== "string" || !code.trim() || DIAGNOSTIC_FAILURE_CODES.has(code);
}

/** Project failure diagnostics without changing the stored event, including legacy retry wrappers. */
export function presentFailure(
  t: OpenGeniText,
  payload: Record<string, unknown>,
  showPurchasePrompts = true,
): {
  reason: string | null;
  safetyRefusal: boolean;
  /**
   * `reason` is the recorded text unchanged and that text is a diagnostic
   * ({@link isDiagnosticFailureCode}): a surface that headlines the failure
   * names the outcome instead and keeps `reason` behind Details.
   */
  diagnostic: boolean;
} {
  const databaseFailure =
    payload.code === "db_deadlock" ||
    payload.code === "db_serialization_failure" ||
    payload.code === "db_failure" ||
    (typeof payload.sqlState === "string" &&
      /^[0-9A-Z]{5}$/.test(payload.sqlState) &&
      payload.database !== null &&
      typeof payload.database === "object" &&
      !Array.isArray(payload.database));
  if (databaseFailure) {
    return {
      reason: t("lib.format.theServiceEncounteredADatabase"),
      safetyRefusal: false,
      diagnostic: false,
    };
  }
  // Failures the server identifies by code read in the host's language; the
  // stored (and model-facing) English text stays on the event. A code whose
  // parameters this client does not know keeps the recorded text.
  const coded =
    typeof payload.code === "string" ? CODED_FAILURE_TEXT[payload.code]?.(t, payload) : null;
  if (coded) return { reason: coded, safetyRefusal: false, diagnostic: false };
  const text = (key: string): string | null => {
    const value = payload[key];
    return typeof value === "string" && value.trim() ? value : null;
  };
  const message = text("error") ?? text("message");
  // Sandbox service failures record the service's own text (for example
  // "compute control service POST /v1/sandboxes: …") only for diagnostics.
  const detail =
    typeof payload.code === "string" && AUTHORED_ONLY_FAILURE_CODES.has(payload.code)
      ? null
      : (text("lastRetryableError") ?? text("detail"));
  if (!showPurchasePrompts) {
    const refusal = creditRefusalKindFromText(message, detail);
    const neutralReason = refusal
      ? creditRefusalStatus(t, refusal)
      : payload.code === "sandbox_card_required"
        ? t("lib.format.sandboxUnavailableInApp")
        : payload.code === "codex_plan_entitlement"
          ? t("lib.format.modelUnavailable")
          : payload.code === "provider_billing_error"
            ? t("lib.format.providerPaymentUnavailable")
            : null;
    if (neutralReason) return { reason: neutralReason, safetyRefusal: false, diagnostic: false };
  }
  const safetyRefusal =
    payload.code === "provider_safety_refusal" ||
    [message, detail].some(
      (value) =>
        value !== null && /\bthis request was blocked by our safety systems\b/i.test(value),
    );
  if (safetyRefusal) {
    return {
      reason:
        detail || message
          ? t("lib.format.providerBlockedRequestDetail", { detail: detail ?? message })
          : t("lib.format.providerBlockedRequest"),
      safetyRefusal: true,
      diagnostic: false,
    };
  }
  // Spent automatic retries: name the model and the remedy instead of the
  // recorded wrapper plus raw provider text (still in the stored event).
  const recovery = parseProviderRecovery(payload);
  if (recovery && payload.recoveryExhausted === true) {
    return {
      reason: providerRecoveryExhaustedText(t, recovery),
      safetyRefusal: false,
      diagnostic: false,
    };
  }
  const humanMessage = humanizeFailureReason(t, message);
  const separateDetail = detail && detail !== message ? detail : null;
  const humanDetail = separateDetail ? humanizeFailureReason(t, separateDetail) : null;
  const reason = separateDetail
    ? [humanMessage, humanDetail].filter(Boolean).join(" ")
    : humanMessage;
  return {
    reason,
    safetyRefusal: false,
    diagnostic:
      reason !== null &&
      humanMessage === message &&
      humanDetail === separateDetail &&
      isDiagnosticFailureCode(payload.code),
  };
}

const capacityRecoveryExhausted = (t: OpenGeniText) => t("lib.format.capacityRecoveryExhausted");

/** Server failure codes whose `error` is complete person-facing copy; never append `detail`. */
const AUTHORED_ONLY_FAILURE_CODES: ReadonlySet<string> = new Set([
  "sandbox_capacity_unavailable",
  "sandbox_service_unavailable",
  "sandbox_service_refused",
  // The detail is the machine agent's own text (the program, the OS error).
  "sandbox_process_start_failed",
  // The detail is Claude's own wording about thinking signatures (operator-only).
  "anthropic_reasoning_replay_rejected",
]);

/**
 * Server failure codes worded on the client: the recorded text is operator
 * English, or server English a host can't translate. Null keeps the recorded text.
 */
const CODED_FAILURE_TEXT: Readonly<
  Record<string, ((t: OpenGeniText, payload: Record<string, unknown>) => string | null) | undefined>
> = {
  // Every provider's former wait-breaker code, from the list the server uses.
  ...Object.fromEntries(
    Object.values(SUBSCRIPTION_CORE_WAIT_EXHAUSTED_CODES).map((code) => [
      code,
      capacityRecoveryExhausted,
    ]),
  ),
  subscription_account_refused: subscriptionFailureText,
  subscription_capacity_unavailable: subscriptionFailureText,
  subscription_lease_busy: subscriptionFailureText,
  subscription_failover_exhausted: subscriptionFailureText,
  subscription_core_unsupported: subscriptionFailureText,
  codex_usage_limit_reached: subscriptionFailureText,
  codex_included_usage_exhausted: subscriptionFailureText,
  // The recorded text keeps the limit's value; it stays behind Details.
  monthly_agent_run_limit: (t) => t("lib.format.monthlyAgentRunLimitReached"),
  monthly_token_limit: (t) => t("lib.format.monthlyTokenLimitReached"),
};
