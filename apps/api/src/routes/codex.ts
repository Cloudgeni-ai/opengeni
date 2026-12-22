import type { CodexResetRedemptionRecovery } from "@opengeni/db";
import {
  joinCodexOverviewRead,
  readCodexOverviewLive,
  type CodexOverviewLive,
  type CodexOverviewSources,
} from "./codex-overview-reads";
import { codexCatalogModels, codexConnectOfferedModels } from "./codex-connect-models";
// Codex (ChatGPT) subscription connect / status / usage routes.
//
// Connect uses the device-code flow split into two stateless calls: `start`
// returns a user code + verification URL and an HMAC-signed state carrying the
// device_auth_id; the client opens the URL, authorizes, then drives `poll` on the
// returned interval. No browser redirect and no 15-minute server block, so nothing
// is added to isAuthExempt. Secrets never leave the server: status/usage read the
// decrypted token only to call the codex backend; the token is never returned.

import {
  environmentsEncryptionKeyBytes,
  getSettings,
  productLabelForModelId,
  type Settings,
} from "@opengeni/config";
import {
  accessTokenExpiry,
  buildCodexUsageWindowFromCache,
  CODEX_CLIENT_VERSION,
  CODEX_FIVE_HOUR_WINDOW_SECONDS,
  CODEX_PROVIDER_ID,
  CODEX_WEEKLY_WINDOW_SECONDS,
  CodexDeviceError,
  CodexReloginRequired,
  consumeCodexRateLimitResetCredit,
  exchangeDeviceCode,
  fetchCodexRateLimitResetCredits,
  parseIdToken,
  pollDeviceCode,
  startDeviceCode,
  type CodexUsagePayload,
  type CodexFetch,
  type CodexRateLimitResetCredit,
  type CodexRateLimitResetCreditsDetails,
} from "@opengeni/codex";
import {
  abandonCodexResetRedemptionBeforeProvider,
  adoptCodexResetRedemptionAttempt,
  buildSubscriptionCoreCodexConnectionTokenResolver,
  buildSubscriptionCoreCodexOperationFetch,
  completeSubscriptionCoreCodexResetRedemption,
  deliverSubscriptionCoreCodexWake,
  fenceSubscriptionCoreCodexResetCredit,
  fetchSubscriptionCoreCodexUsage,
  getSubscriptionCoreCodexWorkspaceProjection,
  listSubscriptionCoreCodexResetRedemptionRecoveries,
  readSubscriptionCoreCodexResetAuthority,
  resolveSubscriptionCoreCodexConnectionId,
  subscriptionCoreCodexResetAuthority,
  subscriptionCoreCodexResetCreditFence,
  SubscriptionCoreCodexOperationUnavailableError,
  withSessionRlsActorContext,
  claimCodexResetRedemption,
  assertOrganizationCodexAdministrator,
  buildOrganizationCodexAdministratorTokenResolver,
  encryptEnvironmentValue,
  findOrganizationCodexConnectionForAdministrator,
  fetchOrganizationCodexUsageForAccount,
  fenceCodexResetRedemptionSend,
  getCodexResetRedemptionAttempt,
  getSubscriptionCoreOrganizationCodexProjection,
  nestedPostgresSqlState,
  releaseCodexResetRedemptionClaim,
  resolveOrganizationCodexRedemptionWorkspace,
  activeCodexPlanExclusions,
  type CodexAccountStatus,
} from "@opengeni/db";

// The picker surfaces codex models under their own "no credits" provider group so
// they read distinctly from the platform provider's same-named model.
const CODEX_PROVIDER_LABEL = "Codex subscription · no credits";

// The wire shape for one Codex account (metadata only; never the secret column).
// P2: fiveHour/weekly ride along, built from the CACHED usage columns (zero
// provider calls, zero decrypts) so the bars render instantly off this read.
export function codexAccountJson(
  row: CodexAccountStatus,
  options: {
    appsCredentialId?: string | null;
    canManageApps?: boolean;
    humanSubjectId?: string | null;
  } = {},
) {
  return {
    id: row.id,
    source: row.source,
    chatgptAccountId: row.chatgptAccountId,
    label: row.label,
    email: row.accountEmail,
    plan: row.planType,
    planCheckedAt: row.planCheckedAt ?? null,
    // The most recent observed plan change (for example "pro" before a move to
    // "free"), kept as evidence until the plan changes again.
    planChangedFrom: row.planPreviousType ?? null,
    planChangedAt: row.planChangedAt ?? null,
    // Models the CURRENT plan was proven not to include. Each leaves automatic
    // selection until `retryAfter` (one request then re-checks it) or until a
    // different plan is observed (refresh usage after an upgrade).
    planExcludedModels: activeCodexPlanExclusions(row, new Date()).map((entry) => ({
      model: entry.modelId,
      label: productLabelForModelId(entry.modelId),
      excludedAt: entry.excludedAt,
      retryAfter: entry.expiresAt,
    })),
    status: row.status,
    active: row.isActive,
    expiresAt: row.expiresAt,
    lastRefreshAt: row.lastRefreshAt,
    signedInAt: row.signedInAt ?? null,
    lastError: row.lastError,
    fiveHour: buildCodexUsageWindowFromCache(
      row.primaryUsedPercent,
      row.primaryResetAt,
      CODEX_FIVE_HOUR_WINDOW_SECONDS,
    ),
    weekly: buildCodexUsageWindowFromCache(
      row.secondaryUsedPercent,
      row.secondaryResetAt,
      CODEX_WEEKLY_WINDOW_SECONDS,
    ),
    usageCheckedAt: row.usageCheckedAt,
    extraCreditsEnabled: row.extraCreditsEnabled ?? false,
    extraCreditsVersion: row.extraCreditsVersion ?? 1,
    extraCreditsUpdatedAt: row.extraCreditsUpdatedAt ?? null,
    allocatorEnabled: row.allocatorEnabled,
    allocatorVersion: row.allocatorVersion,
    allocatorUpdatedAt: row.allocatorUpdatedAt,
    resetCreditAvailableCount: row.resetCreditAvailableCount,
    resetCreditsCheckedAt: row.resetCreditsCheckedAt,
    // P3 rotation cooldown: when set and in the future, this account is cooling-down.
    exhaustedUntil: row.exhaustedUntil,
    ...(row.ownInWorkspaceIds ? { ownInWorkspaceIds: row.ownInWorkspaceIds } : {}),
    ...(row.reach ? { reach: row.reach } : {}),
    appsDesignated: options.appsCredentialId === row.id,
    canEnableApps:
      row.source === "workspace" &&
      options.appsCredentialId === null &&
      options.canManageApps === true &&
      options.humanSubjectId !== null &&
      options.humanSubjectId !== undefined &&
      row.connectedBySubjectId === options.humanSubjectId &&
      row.status === "active",
  };
}

/**
 * Derive the two distinct cached worker-readiness meanings exposed by the
 * status route. `poolReady` means at least one effective-pool account passes
 * the worker's cached admission predicate. `workerRoutable` additionally
 * honors rotation-off's active-pointer-only rule; it says nothing about a
 * session-specific manual pin.
 */
export function codexWorkerReadiness(input: {
  effectiveSource: "workspace" | "organization" | "disabled";
  rotationEnabled: boolean;
  activeCredentialId: string | null;
  accounts: ReadonlyArray<
    Pick<
      CodexAccountStatus,
      | "id"
      | "status"
      | "allocatorEnabled"
      | "primaryUsedPercent"
      | "primaryResetAt"
      | "secondaryUsedPercent"
      | "secondaryResetAt"
      | "exhaustedUntil"
    >
  >;
  now: Date;
}): { poolReady: boolean; workerRoutable: boolean } {
  if (input.effectiveSource === "disabled") {
    return { poolReady: false, workerRoutable: false };
  }
  const windowUsed = (used: number | null, resetAt: Date | null): number =>
    resetAt !== null && resetAt.getTime() <= input.now.getTime() ? 0 : (used ?? 0);
  const eligible = (account: (typeof input.accounts)[number]): boolean =>
    account.status === "active" &&
    account.allocatorEnabled &&
    (account.exhaustedUntil === null || account.exhaustedUntil.getTime() <= input.now.getTime()) &&
    Math.max(
      windowUsed(account.primaryUsedPercent, account.primaryResetAt),
      windowUsed(account.secondaryUsedPercent, account.secondaryResetAt),
    ) < 100;
  const poolReady = input.accounts.some(eligible);
  const activePointerReady = input.accounts.some(
    (account) => account.id === input.activeCredentialId && eligible(account),
  );
  return {
    poolReady,
    workerRoutable: input.rotationEnabled ? poolReady : activePointerReady,
  };
}

// The /codex/usage{,/refresh,/:id} wire wrapper: the rich normalized payload
// carries its own `status`, surfaced at the top level for back-compat with the
// existing CodexUsage = { status; usage } shape.
export function codexUsageJson(payload: CodexUsagePayload): {
  status: CodexUsagePayload["status"];
  usage: CodexUsagePayload;
} {
  return { status: payload.status, usage: payload };
}

export function codexModelsForPicker(
  settings: Settings = getSettings(),
  supportedSlugs?: readonly string[],
): Array<{
  id: string;
  label: string;
  provider: string;
  providerLabel: string;
  api: "responses";
}> {
  return codexCatalogModels(settings, supportedSlugs).map((model) => ({
    id: model.id,
    label: model.label,
    provider: CODEX_PROVIDER_ID,
    providerLabel: CODEX_PROVIDER_LABEL,
    api: "responses" as const,
  }));
}
import { createSignedState, readSignedState } from "@opengeni/github";
import {
  getManagedSession,
  hasPermission,
  requireAccessContext,
  requireAccessGrant,
  requireAccessGrantAuthorization,
  requireCanonicalLocalAccountAdministrator,
  resolveAccountAdminAuthorizationStamp,
  resolveCatalogSettings,
  workspaceSettingsAuthorized,
  type ApiRouteDeps,
} from "@opengeni/core";
import type { Context, Hono } from "hono";
import {
  coreCodexUsage,
  coreCodexUsageRefresh,
  coreCodexAccounts,
  coreCodexActivate,
  coreCodexAllocator,
  coreCodexExtraCredits,
  coreCodexClearApps,
  coreCodexConnected,
  coreCodexDesignateApps,
  coreCodexDisconnect,
  coreCodexDisconnectAll,
  coreCodexRename,
  coreCodexSetRotation,
  coreCodexSetSource,
  coreCodexSource,
  coreCodexStatus,
  coreOrganizationCodexAccounts,
} from "./codex-core";
import { HTTPException } from "hono/http-exception";
import {
  agentActingAsPerson,
  agentActingAsPersonBeforeGrantCheck,
  isAgentActingAsPerson,
  organizationSettingsPermission,
  requireNotAgent,
} from "../http/acting-person";
import { requireSameOriginBrowserMutation } from "../http/browser-mutation-origin";
import { disconnectAuditActor } from "../http/disconnect-audit-actor";
import { isConfiguredDeploymentKeyRequest } from "../http/auth";
import * as z from "zod/v4";
import {
  CodexSourceRequest,
  SubscriptionAccountToggleRequest,
  SubscriptionRotationSettingsRequest,
} from "@opengeni/contracts";
import {
  hashCodexBrowserSession,
  signCodexRedemptionConfirmation,
  verifyCodexRedemptionConfirmation,
} from "../codex-redemption-security";
import { parseRequestBody } from "../http/request-body";
import { requireSubscriptionScopeMutation } from "./subscription-pool-access";

const CODEX_OVERVIEW_STALE_MS = 15 * 60_000;
const CODEX_REDEMPTION_CONFIRMATION_SECONDS = 5 * 60;
const CODEX_REDEMPTION_CONFIRMATION = "REDEEM_USAGE_LIMIT_RESET";

const redemptionPrepareBody = z.object({
  attemptId: z.string().uuid(),
  creditId: z.string().min(1).max(1024),
});
/**
 * The browser sends the token its prepare step minted and the typed
 * confirmation; an agent sends neither (see coreCodexResetRedeem), and one it
 * still sends is ignored.
 */
const redemptionBody = redemptionPrepareBody.extend({
  confirmationToken: z.string().min(1).max(8192).optional(),
  confirmation: z.string().max(256).optional(),
});

type ManagedCookieHuman = {
  subjectId: string;
  browserSessionHash: string;
  /**
   * Admitted as an account administrator without a person (no organization
   * membership to read people, gateways or defaults through).
   */
  accountAdministrator?: true;
  /** An agent acting as this person, on its stand-in session (agentHuman). */
  agent?: true;
};

/**
 * An agent acting as a person, on a stand-in browser session: stable per
 * person, so a sign-in or reset attempt it started stays its own, and never
 * equal to a real browser session's hash.
 */
async function agentHuman(subjectId: string): Promise<ManagedCookieHuman> {
  return {
    subjectId,
    browserSessionHash: await hashCodexBrowserSession(`agent:${subjectId}`),
    agent: true,
  };
}

export async function managedCookieHuman(
  c: Context,
  deps: ApiRouteDeps,
): Promise<ManagedCookieHuman | null> {
  if (
    deps.settings.productAccessMode !== "managed" ||
    !deps.managedAuth ||
    !c.req.header("cookie") ||
    c.req.header("authorization")
  ) {
    return null;
  }
  const session = await getManagedSession(c, deps.managedAuth, {
    db: deps.db,
    sessionAdapter: deps.managedAuthSessionAdapter,
    sessionSetMode: deps.settings.managedAuthSessionSetMode,
  });
  if (!session?.user?.id || !session.session?.id) return null;
  return {
    subjectId: `user:${session.user.id}`,
    browserSessionHash: await hashCodexBrowserSession(session.session.id),
  };
}

/**
 * The person in this browser, or an agent acting as them. Only for routes that
 * then require the same person's workspace grant; provider sign-in steps keep
 * managedCookieHuman. An agent has no browser session, so its hash never
 * matches a sign-in started in one.
 */
export async function managedHumanOrAgent(
  c: Context,
  deps: ApiRouteDeps,
): Promise<ManagedCookieHuman | null> {
  const human = await managedCookieHuman(c, deps);
  if (human) return human;
  const agent = agentActingAsPersonBeforeGrantCheck(c);
  return agent ? await agentHuman(agent.subjectId) : null;
}

export async function requireOrganizationCodexHuman(
  c: Context,
  deps: ApiRouteDeps,
  organizationId: string,
  options: {
    /** A provider sign-in step: the person does it in the browser, never an agent. */
    providerConsent?: boolean;
    /**
     * Also admit an account administrator the request authenticated as
     * without a person (configured key, account-scoped key, signed
     * delegation with account:admin). Only for routes whose database writes
     * accept the same proof (subscription connections and their settings).
     */
    accountAdministrator?: boolean;
  } = {},
): Promise<ManagedCookieHuman> {
  if (options.providerConsent) requireNotAgent(c, "Signing in to a provider");
  const parsed = z.string().uuid().safeParse(organizationId);
  if (!parsed.success) throw new HTTPException(422, { message: "invalid organization id" });
  let human = await managedCookieHuman(c, deps);
  if (!human) {
    const agent = agentActingAsPerson(c, parsed.data, organizationSettingsPermission(c));
    // An agent has no browser session, so it never matches a sign-in started in one.
    if (agent) human = await agentHuman(agent.subjectId);
  }
  if (
    !human &&
    options.accountAdministrator &&
    (deps.settings.productAccessMode !== "local" || c.req.header("authorization"))
  ) {
    const context = await requireAccessContext(c, deps);
    const stamp = await resolveAccountAdminAuthorizationStamp(c, deps, {
      accountId: parsed.data,
      subjectId: context.subjectId,
    });
    if (stamp) {
      // No browser: a sign-in this principal starts is only ever continued by
      // the same principal, and never matches a person's browser session.
      return {
        subjectId: stamp.actorSubjectId,
        browserSessionHash: await hashCodexBrowserSession(`account-admin:${stamp.actorSubjectId}`),
        accountAdministrator: true,
      };
    }
  }
  if (!human && deps.settings.productAccessMode === "local") {
    const local = await requireCanonicalLocalAccountAdministrator(c, deps, organizationId);
    human = {
      subjectId: local.subjectId,
      browserSessionHash: await hashCodexBrowserSession(`local:${local.subjectId}`),
    };
  }
  if (!human) {
    throw new HTTPException(401, {
      message: "organization administrator session required",
    });
  }
  try {
    // The generic organization administrator check only: after 0680 the
    // legacy organization Codex tables must not be read on this path.
    await assertOrganizationCodexAdministrator(deps.db, {
      organizationId,
      actorSubjectId: human.subjectId,
    });
  } catch (error) {
    const state = nestedPostgresSqlState(error);
    if (state === "42501") {
      throw new HTTPException(403, {
        message: "organization administration is not authorized",
      });
    }
    if (state === "P0002") {
      throw new HTTPException(404, { message: "organization not found" });
    }
    throw error;
  }
  return human;
}

/**
 * The organization's subscription model administrator: an organization
 * owner or admin (or an agent acting as one), or any account administrator
 * the request authenticated as. The subscription writers accept the same
 * set; organization gateways, defaults and reset redemption stay with people.
 */
export async function requireOrganizationSubscriptionAdministrator(
  c: Context,
  deps: ApiRouteDeps,
  organizationId: string,
  options: { providerConsent?: boolean } = {},
): Promise<ManagedCookieHuman> {
  return await requireOrganizationCodexHuman(c, deps, organizationId, {
    ...options,
    accountAdministrator: true,
  });
}

/**
 * The browser-origin rule for organization subscription changes. It guards
 * cookie-authenticated requests. A request carrying its own credential (a
 * bearer token or the deployment access key header) is not authenticated by
 * a cookie and cannot be forged cross-site, as the workspace subscription
 * routes already accept.
 */
export function requireOrganizationSubscriptionMutationOrigin(
  c: Context,
  deps: ApiRouteDeps,
): void {
  if (c.req.header("authorization") || isConfiguredDeploymentKeyRequest(c, deps.settings)) return;
  requireSameOriginBrowserMutation(c, deps);
}

async function requireRedemptionHuman(
  c: Context,
  deps: ApiRouteDeps,
  workspaceId: string,
): Promise<{ human: ManagedCookieHuman; accountId: string }> {
  if (deps.settings.productAccessMode !== "managed") {
    throw new HTTPException(403, {
      message: "reset redemption requires managed product mode",
    });
  }
  // An agent the person signed in (organization MCP) acts as that person and
  // may redeem in one request (coreCodexResetRedeem), within the same
  // exact-person grant check below. Its attempts bind to a stable per-person
  // agent hash, which can never equal a browser session hash.
  const agent = isAgentActingAsPerson(c) ? agentActingAsPersonBeforeGrantCheck(c) : null;
  if (!agent) {
    // Normal managed auth prefers a bearer over a cookie. This irreversible
    // route rejects the header before grant resolution so an API key or
    // delegated token can never borrow a browser cookie that happens to ride
    // along. Exact JSON content type plus Origin and Fetch Metadata fail closed.
    if (c.req.header("authorization")) {
      throw new HTTPException(403, {
        message: "authorization bearer is not allowed for redemption",
      });
    }
    requireSameOriginBrowserMutation(c, deps);
  }
  const human: ManagedCookieHuman | null = agent
    ? await agentHuman(agent.subjectId)
    : await managedCookieHuman(c, deps);
  if (!human) {
    throw new HTTPException(401, {
      message: "managed browser session required",
    });
  }
  const grant = await requireAccessGrant(c, deps, workspaceId, "connections:write");
  if (grant.subjectId !== human.subjectId) {
    throw new HTTPException(403, {
      message: "managed browser identity mismatch",
    });
  }
  return { human, accountId: grant.accountId };
}

export async function requireCodexAppsHuman(
  c: Context,
  deps: ApiRouteDeps,
  workspaceId: string,
): Promise<{ human: ManagedCookieHuman; accountId: string }> {
  if (c.req.header("authorization")) {
    throw new HTTPException(403, {
      message: "authorization bearer is not allowed for Codex Apps designation",
    });
  }
  requireSameOriginBrowserMutation(c, deps);
  const human = await managedHumanOrAgent(c, deps);
  if (!human) {
    throw new HTTPException(401, {
      message: "managed browser session required",
    });
  }
  const grant = await requireAccessGrant(c, deps, workspaceId, "connections:write");
  if (grant.subjectId !== human.subjectId) {
    throw new HTTPException(403, {
      message: "managed browser identity mismatch",
    });
  }
  return { human, accountId: grant.accountId };
}

function cachedUsage(row: CodexAccountStatus): CodexUsagePayload | null {
  const fiveHour = buildCodexUsageWindowFromCache(
    row.primaryUsedPercent,
    row.primaryResetAt,
    CODEX_FIVE_HOUR_WINDOW_SECONDS,
  );
  const weekly = buildCodexUsageWindowFromCache(
    row.secondaryUsedPercent,
    row.secondaryResetAt,
    CODEX_WEEKLY_WINDOW_SECONDS,
  );
  if (!fiveHour && !weekly && row.resetCreditAvailableCount == null) return null;
  const limitReached = (fiveHour?.percent ?? 0) >= 100 || (weekly?.percent ?? 0) >= 100;
  return {
    status: limitReached ? "limit_reached" : fiveHour || weekly ? "ok" : "no-data",
    planType: row.planType,
    fiveHour,
    weekly,
    limitReached,
    fetchedAt: (row.usageCheckedAt ?? row.resetCreditsCheckedAt ?? new Date(0)).toISOString(),
    rateLimitResetCredits:
      row.resetCreditAvailableCount == null
        ? null
        : { availableCount: row.resetCreditAvailableCount, credits: null },
  };
}

function staleAt(value: Date | null): boolean {
  return !value || Date.now() - value.getTime() > CODEX_OVERVIEW_STALE_MS;
}

function sortedCredits(credits: CodexRateLimitResetCredit[]): CodexRateLimitResetCredit[] {
  return [...credits].sort((left, right) => {
    if (left.expiresAt == null && right.expiresAt == null) return left.id.localeCompare(right.id);
    if (left.expiresAt == null) return 1;
    if (right.expiresAt == null) return -1;
    return left.expiresAt - right.expiresAt || left.id.localeCompare(right.id);
  });
}

function actionableCredit(credit: CodexRateLimitResetCredit, nowSeconds = Date.now() / 1000) {
  return (
    credit.resetType === "codexRateLimits" &&
    credit.status === "available" &&
    (credit.expiresAt == null || credit.expiresAt > nowSeconds)
  );
}

function freshActionableCredit(
  details: CodexRateLimitResetCreditsDetails,
  creditId: string,
): CodexRateLimitResetCredit | null {
  // `availableCount` counts available credits, while the provider detail array
  // may also retain redeeming/redeemed rows. Compare only available detail rows
  // (matching Codex v0.144.6's picker); missing/capped detail and unknown enums
  // are never first-call authority.
  const availableDetailCount = details.credits.filter(
    (credit) => credit.status === "available",
  ).length;
  if (
    details.availableCount !== availableDetailCount ||
    details.credits.some((credit) => credit.resetType === "unknown" || credit.status === "unknown")
  ) {
    return null;
  }
  const credit = details.credits.find((candidate) => candidate.id === creditId);
  return credit && actionableCredit(credit) ? credit : null;
}

const CODEX_OVERVIEW_ROUTE_TIMEOUT_MS = 12_000;

type CodexRedemptionAccess = {
  ownership: "current_human" | "unowned" | "different_human" | "managed_human_unavailable";
  canClaimUnownedViaReconnect: boolean;
};

/**
 * Where an overview reads from. `stored` answers from the account's last saved
 * usage reading and reset count alone, with no provider call: it never waits
 * on the provider or on any other account. `live` (the default) also reads the
 * provider now; clients show `stored` at once and replace it when `live` lands.
 */
type CodexOverviewSource = "stored" | "live";

function codexOverviewSource(c: Context): CodexOverviewSource {
  const value = c.req.query("source");
  if (value === undefined || value === "live") return "live";
  if (value === "stored") return "stored";
  throw new HTTPException(400, { message: "source must be stored or live" });
}

/** A live read that could not run (the workspace route's deadline passed). */
const CODEX_OVERVIEW_UNREAD: CodexOverviewLive = {
  usage: { status: "rejected", reason: new Error("Codex overview route deadline reached") },
  details: { status: "rejected", reason: new Error("Codex overview route deadline reached") },
};

/** One account's overview from its saved state and, when given, its live reads. */
function codexAccountOverview(
  row: CodexAccountStatus,
  redemptionAccess: CodexRedemptionAccess,
  canRedeem: boolean,
  canResumeRedemption: boolean,
  redemptions: CodexResetRedemptionRecovery[],
  live: CodexOverviewLive | null,
) {
  const usageSettled = live?.usage ?? null;
  const detailsSettled = live?.details ?? null;
  const liveUsage = usageSettled?.status === "fulfilled" ? usageSettled.value : null;
  const cached = cachedUsage(row);
  // A live read with no windows (`no-data`, for example a personal account
  // this caller's context can't read live) never hides a saved reading: the
  // account was used, so its last known usage shows, marked by its age.
  const usageFromProvider =
    liveUsage != null &&
    liveUsage.status !== "error" &&
    !(liveUsage.status === "no-data" && (cached?.fiveHour || cached?.weekly));
  const usageValue = usageFromProvider ? liveUsage : cached;
  const usageSource = usageFromProvider ? "provider" : cached ? "cache" : "none";
  const liveSummary = liveUsage?.rateLimitResetCredits ?? null;
  const detailsResult = detailsSettled?.status === "fulfilled" ? detailsSettled.value : null;
  const details = detailsResult?.ok ? detailsResult.details : null;
  const availableCount =
    details?.availableCount ?? liveSummary?.availableCount ?? row.resetCreditAvailableCount;
  const availableDetailCount =
    details?.credits.filter((credit) => credit.status === "available").length ?? 0;
  const availableDetailsComplete = !!details && details.availableCount === availableDetailCount;
  const availableDetailsCapped = !!details && availableDetailCount < details.availableCount;
  const availableDetailsImpossible = !!details && availableDetailCount > details.availableCount;
  const summaryAgrees =
    !details || liveSummary == null || liveSummary.availableCount === details.availableCount;
  const hasUnknown =
    details?.credits.some(
      (credit) => credit.resetType === "unknown" || credit.status === "unknown",
    ) ?? false;
  const detailsComplete = availableDetailsComplete && summaryAgrees && !hasUnknown;
  let detailState: "detailed" | "count_only" | "capped" | "unsupported" | "unknown" | "error";
  if (details) {
    detailState =
      !summaryAgrees || hasUnknown || availableDetailsImpossible
        ? "unknown"
        : availableDetailsCapped
          ? "capped"
          : "detailed";
  } else if (availableCount != null) {
    detailState = "count_only";
  } else if (!live) {
    // Saved state only, and no saved count: nothing has been checked here.
    detailState = "unknown";
  } else if (detailsResult && !detailsResult.ok && detailsResult.reason === "invalid_response") {
    detailState = "unknown";
  } else if (
    detailsResult &&
    !detailsResult.ok &&
    detailsResult.reason === "http_error" &&
    detailsResult.status === 404
  ) {
    detailState = "unsupported";
  } else {
    detailState = "error";
  }
  const resetSource =
    details || liveSummary ? "provider" : availableCount != null ? "cache" : "none";
  const sorted = sortedCredits(details?.credits ?? []);
  const actionAuthority = canRedeem && detailsComplete && detailState === "detailed";
  return {
    accountId: row.id,
    usage: {
      source: usageSource,
      fetchedAt: usageValue?.fetchedAt ?? null,
      stale: usageSource === "provider" ? false : staleAt(row.usageCheckedAt),
      error:
        liveUsage?.status === "error"
          ? (liveUsage.reason ?? "unavailable")
          : usageSettled?.status === "rejected"
            ? "unavailable"
            : null,
      value: usageValue,
    },
    resetCredits: {
      source: resetSource,
      fetchedAt:
        resetSource === "provider"
          ? (liveUsage?.fetchedAt ?? new Date().toISOString())
          : (row.resetCreditsCheckedAt?.toISOString() ?? null),
      stale: resetSource === "provider" ? false : staleAt(row.resetCreditsCheckedAt),
      error:
        detailsResult && !detailsResult.ok
          ? detailsResult.reason
          : detailsSettled?.status === "rejected"
            ? "unavailable"
            : null,
      detailState,
      detailsComplete,
      availableCount: availableCount ?? null,
      credits: sorted.map((credit) => ({
        ...credit,
        actionable: actionAuthority && actionableCredit(credit),
      })),
    },
    canRedeem,
    redemptionAccess,
    canResumeRedemption,
    redemptions: redemptions.map((redemption) => ({
      attemptId: redemption.attemptId,
      creditId: redemption.creditId,
      status: redemption.status,
      outcome: redemption.outcome,
      providerStartedAt: redemption.providerStartedAt?.toISOString() ?? null,
      completedAt: redemption.completedAt?.toISOString() ?? null,
      createdAt: redemption.createdAt.toISOString(),
      updatedAt: redemption.updatedAt.toISOString(),
    })),
  };
}

type CodexConnectState = {
  workspaceId?: string;
  organizationId?: string;
  actorSubjectId?: string;
  deviceAuthId?: string;
  userCode?: string;
  /**
   * `user`: the person's own Codex subscription, connected from this
   * workspace and kept in their own Personal workspace.
   */
  scope?: "user";
  iat?: number;
};

const CODEX_DEVICE_EXPIRY_SECONDS = 15 * 60; // the device code expires 15 min after start (spec §1.1)

/**
 * A workspace's Codex settings writer, after the route's `connections:write`
 * check (as before); the database decides who changes the workspace's settings
 * row. In a Personal workspace that is its owner acting as themselves (1233),
 * which only `workspaceSettingsAuthorized` establishes: a delegated bearer
 * naming the owner holds `connections:write` too.
 */
async function codexWorkspaceSettingsWriter(
  deps: ApiRouteDeps,
  authorization: Awaited<ReturnType<typeof requireAccessGrantAuthorization>>,
  workspaceId: string,
): Promise<{
  accountId: string;
  workspaceId: string;
  subjectId: string;
  personalWorkspaceOwnerVerified: boolean;
}> {
  return {
    accountId: authorization.grant.accountId,
    workspaceId,
    subjectId: authorization.grant.subjectId,
    personalWorkspaceOwnerVerified: await workspaceSettingsAuthorized(
      deps,
      authorization,
      workspaceId,
    ),
  };
}

function registerCodexSourceRoutes(app: Hono, deps: ApiRouteDeps): void {
  app.get("/v1/workspaces/:workspaceId/codex/source", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");

    return await coreCodexSource(c, deps, grant.accountId, workspaceId);
  });

  app.patch("/v1/workspaces/:workspaceId/codex/source", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "connections:write",
    );
    const writer = await codexWorkspaceSettingsWriter(deps, authorization, workspaceId);
    const parsed = parseRequestBody(CodexSourceRequest, await c.req.json().catch(() => null), {
      status: 400,
      message: "a valid Codex source mode is required",
    });

    return await coreCodexSetSource(c, deps, { ...writer, mode: parsed.mode });
  });
}

function registerOrganizationCodexRoutes(app: Hono, deps: ApiRouteDeps): void {
  const { db, settings, githubStateSecret } = deps;
  app.get("/v1/organizations/:organizationId/codex/accounts", async (c) => {
    const organizationId = c.req.param("organizationId");
    const human = await requireOrganizationSubscriptionAdministrator(c, deps, organizationId);

    return await coreOrganizationCodexAccounts(c, deps, organizationId, human.subjectId);
  });

  app.get("/v1/organizations/:organizationId/codex/accounts/:accountId/usage", async (c) => {
    const organizationId = c.req.param("organizationId");
    const human = await requireOrganizationSubscriptionAdministrator(c, deps, organizationId);
    const credentialId = c.req.param("accountId");
    if (!z.string().uuid().safeParse(credentialId).success) {
      throw new HTTPException(404, { message: "codex account not found" });
    }
    const usage = await fetchOrganizationCodexUsageForAccount(
      db,
      settings,
      {
        organizationId,
        actorSubjectId: human.subjectId,
        credentialId,
      },
      deps.codexFetch ?? fetch,
    );
    return c.json(codexUsageJson(usage));
  });

  // One organization account's usage and usage limit resets, for its page on
  // the organization's Models page (any workspace use not required).
  app.get("/v1/organizations/:organizationId/codex/accounts/:accountId/overview", async (c) => {
    const organizationId = c.req.param("organizationId");
    const source = codexOverviewSource(c);
    const human = await requireOrganizationSubscriptionAdministrator(c, deps, organizationId);
    return await coreOrganizationCodexOverview(
      c,
      deps,
      organizationId,
      human,
      c.req.param("accountId"),
      source,
    );
  });

  // Redeem an organization account's usage limit reset from the organization's
  // Models page: the same HMAC confirmation, single-use ledger fences and
  // ambiguous-outcome recovery as a workspace page, for an organization
  // administrator in their own browser or an agent acting as them.
  app.post(
    "/v1/organizations/:organizationId/codex/accounts/:accountId/reset-credits/prepare",
    async (c) => {
      const organizationId = c.req.param("organizationId");
      const credentialId = c.req.param("accountId");
      const { human, workspaceId } = await requireOrganizationRedemptionHuman(
        c,
        deps,
        organizationId,
      );
      return await coreCodexResetPrepare(
        c,
        deps,
        { human, accountId: organizationId, workspaceId, credentialId },
        () =>
          organizationRedemptionTarget(deps, {
            organizationId,
            subjectId: human.subjectId,
            credentialId,
          }),
      );
    },
  );

  app.post(
    "/v1/organizations/:organizationId/codex/accounts/:accountId/reset-credits/redeem",
    async (c) => {
      const organizationId = c.req.param("organizationId");
      const credentialId = c.req.param("accountId");
      const { human, workspaceId } = await requireOrganizationRedemptionHuman(
        c,
        deps,
        organizationId,
      );
      return await coreCodexResetRedeem(
        c,
        deps,
        { human, accountId: organizationId, workspaceId, credentialId },
        () =>
          organizationRedemptionTarget(deps, {
            organizationId,
            subjectId: human.subjectId,
            credentialId,
          }),
      );
    },
  );

  app.post("/v1/organizations/:organizationId/codex/connect/start", async (c) => {
    const organizationId = c.req.param("organizationId");
    requireOrganizationSubscriptionMutationOrigin(c, deps);
    // Device sign-in accepts an agent acting as an admin, as the workspace
    // route does: the agent relays the short code and the person still
    // approves at OpenAI themselves. The state binds the same person.
    const human = await requireOrganizationSubscriptionAdministrator(c, deps, organizationId);
    // The device-code start touches no account state: public compatibility
    // (a disabled cutover still fails closed).
    let start: Awaited<ReturnType<typeof startDeviceCode>>;
    try {
      start = await startDeviceCode();
    } catch (error) {
      throw new HTTPException(502, {
        message:
          error instanceof CodexDeviceError ? error.message : "failed to start Codex device login",
      });
    }
    return c.json({
      userCode: start.userCode,
      verificationUri: start.verificationUri,
      intervalSeconds: start.intervalSeconds,
      state: createSignedState(githubStateSecret, {
        organizationId,
        actorSubjectId: human.subjectId,
        deviceAuthId: start.deviceAuthId,
        userCode: start.userCode,
      }),
    });
  });

  app.post("/v1/organizations/:organizationId/codex/connect/poll", async (c) => {
    const organizationId = c.req.param("organizationId");
    requireOrganizationSubscriptionMutationOrigin(c, deps);
    const human = await requireOrganizationSubscriptionAdministrator(c, deps, organizationId);
    const { state } = (await c.req.json().catch(() => null)) as {
      state?: string;
    };
    const payload = (state
      ? readSignedState(state, githubStateSecret)
      : null) as unknown as CodexConnectState | null;
    if (
      !payload ||
      payload.organizationId !== organizationId ||
      payload.actorSubjectId !== human.subjectId ||
      !payload.deviceAuthId ||
      !payload.userCode
    ) {
      throw new HTTPException(400, {
        message: "codex connect state is invalid or expired",
      });
    }
    if (
      typeof payload.iat === "number" &&
      Date.now() / 1000 - payload.iat > CODEX_DEVICE_EXPIRY_SECONDS
    ) {
      return c.json({ status: "expired" });
    }
    let poll: Awaited<ReturnType<typeof pollDeviceCode>>;
    try {
      poll = await pollDeviceCode({
        deviceAuthId: payload.deviceAuthId,
        userCode: payload.userCode,
      });
    } catch (error) {
      throw new HTTPException(502, {
        message: error instanceof CodexDeviceError ? error.message : "codex device poll failed",
      });
    }
    if (poll.status === "pending") return c.json({ status: "pending" });
    if (poll.status === "expired") return c.json({ status: "expired" });
    let tokens: Awaited<ReturnType<typeof exchangeDeviceCode>>;
    try {
      tokens = await exchangeDeviceCode({
        authorizationCode: poll.authorizationCode,
        codeVerifier: poll.codeVerifier,
      });
    } catch (error) {
      throw new HTTPException(502, {
        message: error instanceof CodexDeviceError ? error.message : "codex token exchange failed",
      });
    }
    const key = environmentsEncryptionKeyBytes(settings);
    if (!key) {
      throw new HTTPException(500, {
        message: "OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY is not configured",
      });
    }
    const id = parseIdToken(tokens.idToken);
    const credentialEncrypted = encryptEnvironmentValue(
      key,
      JSON.stringify({
        access_token: tokens.accessToken,
        refresh_token: tokens.refreshToken,
        id_token: tokens.idToken,
      }),
    );

    return await coreCodexConnected(c, deps, {
      accountId: organizationId,
      workspaceId: null,
      subjectId: human.subjectId,
      credential: {
        credentialEncrypted,
        providerAccountId: id.chatgptAccountId,
        providerSubjectId: id.chatgptUserId,
        planType: id.planType,
        isFedramp: id.isFedramp,
        expiresAt: accessTokenExpiry(tokens.accessToken),
        lastRefreshAt: new Date(),
        accountEmail: id.email ?? null,
        label: id.email ?? id.chatgptAccountId ?? null,
        connectedBySubjectId: (await managedCookieHuman(c, deps))?.subjectId ?? null,
      },
      offeredModels: async () =>
        await codexConnectOfferedModels({
          settings: (await resolveCatalogSettings(db, settings)).settings,
          accessToken: tokens.accessToken,
          chatgptAccountId: id.chatgptAccountId,
          isFedramp: id.isFedramp,
          fetchImpl: deps.codexFetch as CodexFetch | undefined,
        }),
    });
  });

  app.post("/v1/organizations/:organizationId/codex/accounts/:accountId/activate", async (c) => {
    const organizationId = c.req.param("organizationId");
    requireOrganizationSubscriptionMutationOrigin(c, deps);
    const human = await requireOrganizationSubscriptionAdministrator(c, deps, organizationId);
    const credentialId = c.req.param("accountId");

    return await coreCodexActivate(
      c,
      deps,
      { accountId: organizationId, workspaceId: null, subjectId: human.subjectId },
      credentialId,
    );
  });

  app.patch("/v1/organizations/:organizationId/codex/settings", async (c) => {
    const organizationId = c.req.param("organizationId");
    requireOrganizationSubscriptionMutationOrigin(c, deps);
    const human = await requireOrganizationSubscriptionAdministrator(c, deps, organizationId);
    const parsed = parseRequestBody(
      SubscriptionRotationSettingsRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "rotationEnabled is required" },
    );

    return await coreCodexSetRotation(
      c,
      deps,
      { accountId: organizationId, workspaceId: null, subjectId: human.subjectId },
      parsed.rotationEnabled,
    );
  });

  app.patch("/v1/organizations/:organizationId/codex/accounts/:accountId/allocator", async (c) => {
    const organizationId = c.req.param("organizationId");
    requireOrganizationSubscriptionMutationOrigin(c, deps);
    const human = await requireOrganizationSubscriptionAdministrator(c, deps, organizationId);
    const parsed = parseRequestBody(
      SubscriptionAccountToggleRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "enabled and expectedVersion are required" },
    );
    const admin = { accountId: organizationId, workspaceId: null, subjectId: human.subjectId };

    return await coreCodexAllocator(c, deps, admin, c.req.param("accountId"), parsed);
  });

  app.patch(
    "/v1/organizations/:organizationId/codex/accounts/:accountId/extra-credits",
    async (c) => {
      const organizationId = c.req.param("organizationId");
      requireOrganizationSubscriptionMutationOrigin(c, deps);
      const human = await requireOrganizationSubscriptionAdministrator(c, deps, organizationId);
      const parsed = parseRequestBody(
        SubscriptionAccountToggleRequest,
        await c.req.json().catch(() => null),
        { status: 400, message: "enabled and expectedVersion are required" },
      );
      const admin = { accountId: organizationId, workspaceId: null, subjectId: human.subjectId };

      return await coreCodexExtraCredits(c, deps, admin, c.req.param("accountId"), parsed);
    },
  );

  app.patch("/v1/organizations/:organizationId/codex/accounts/:accountId", async (c) => {
    const organizationId = c.req.param("organizationId");
    requireOrganizationSubscriptionMutationOrigin(c, deps);
    const human = await requireOrganizationSubscriptionAdministrator(c, deps, organizationId);
    const body = (await c.req.json().catch(() => null)) as {
      label?: unknown;
    } | null;

    return await coreCodexRename(
      c,
      deps,
      { accountId: organizationId, workspaceId: null, subjectId: human.subjectId },
      c.req.param("accountId"),
      typeof body?.label === "string" ? body.label : null,
    );
  });

  app.delete("/v1/organizations/:organizationId/codex/accounts/:accountId", async (c) => {
    const organizationId = c.req.param("organizationId");
    requireOrganizationSubscriptionMutationOrigin(c, deps);
    const human = await requireOrganizationSubscriptionAdministrator(c, deps, organizationId);

    return await coreCodexDisconnect(c, deps, {
      accountId: organizationId,
      workspaceId: null,
      subjectId: human.subjectId,
      connectionId: c.req.param("accountId"),
      audit: disconnectAuditActor(c, { subjectId: human.subjectId }),
    });
  });
}

function registerWorkspaceCodexConnectRoutes(app: Hono, deps: ApiRouteDeps): void {
  const { db, settings, githubStateSecret } = deps;
  // Begin device-code login: returns the user code + verification URL and a
  // signed state that carries the device_auth_id back to `poll`.
  app.post("/v1/workspaces/:workspaceId/codex/connect/start", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "connections:write");
    if (await managedCookieHuman(c, deps)) requireSameOriginBrowserMutation(c, deps);
    const body = (await c.req.json().catch(() => null)) as { scope?: unknown } | null;
    if (body?.scope !== undefined && body.scope !== "user" && body.scope !== "workspace")
      throw new HTTPException(400, { message: "invalid Codex scope" });
    const personal = body?.scope === "user";
    // The person's own subscription: the verified person, with their own
    // Personal workspace in this organization, refused before the sign-in.
    if (personal)
      await requireSubscriptionScopeMutation(
        c,
        deps,
        workspaceId,
        "user",
        "Codex",
        "own_personal_workspace",
      );
    // The device-code start touches no account state.
    let start: Awaited<ReturnType<typeof startDeviceCode>>;
    try {
      start = await startDeviceCode();
    } catch (error) {
      throw new HTTPException(502, {
        message:
          error instanceof CodexDeviceError ? error.message : "failed to start Codex device login",
      });
    }
    const state = createSignedState(githubStateSecret, {
      workspaceId,
      actorSubjectId: grant.subjectId,
      deviceAuthId: start.deviceAuthId,
      userCode: start.userCode,
      ...(personal ? { scope: "user" } : {}),
    });
    return c.json({
      userCode: start.userCode,
      verificationUri: start.verificationUri,
      intervalSeconds: start.intervalSeconds,
      state,
    });
  });

  // Poll for authorization: pending | expired | connected (persists on success).
  app.post("/v1/workspaces/:workspaceId/codex/connect/poll", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "connections:write");
    const connectingHuman = await managedCookieHuman(c, deps);
    if (connectingHuman) requireSameOriginBrowserMutation(c, deps);
    const { state } = (await c.req.json()) as { state?: string };
    const payload = (state
      ? readSignedState(state, githubStateSecret)
      : null) as unknown as CodexConnectState | null;
    if (
      !payload ||
      payload.workspaceId !== workspaceId ||
      payload.actorSubjectId !== grant.subjectId ||
      !payload.deviceAuthId ||
      !payload.userCode ||
      (payload.scope !== undefined && payload.scope !== "user")
    ) {
      throw new HTTPException(400, {
        message: "codex connect state is invalid or expired",
      });
    }
    // The person's own subscription: re-checked now, before any sign-in
    // result is read, and written in their own Personal workspace.
    const ownWorkspace = async () => {
      const owner = await requireSubscriptionScopeMutation(
        c,
        deps,
        workspaceId,
        "user",
        "Codex",
        "own_personal_workspace",
      );
      if (owner.subjectId !== grant.subjectId || owner.accountId !== grant.accountId)
        throw new HTTPException(403, { message: "Codex connection identity changed" });
      return owner.workspaceId;
    };
    const personal = payload.scope === "user";
    const startedIn = personal ? await ownWorkspace() : workspaceId;
    // The device code itself expires 15 minutes after start; surface that to the
    // client (the 1-hour signed-state TTL is longer than the device window).
    if (
      typeof payload.iat === "number" &&
      Date.now() / 1000 - payload.iat > CODEX_DEVICE_EXPIRY_SECONDS
    ) {
      return c.json({ status: "expired" });
    }

    let poll: Awaited<ReturnType<typeof pollDeviceCode>>;
    try {
      poll = await pollDeviceCode({
        deviceAuthId: payload.deviceAuthId,
        userCode: payload.userCode,
      });
    } catch (error) {
      throw new HTTPException(502, {
        message: error instanceof CodexDeviceError ? error.message : "codex device poll failed",
      });
    }
    if (poll.status === "pending") {
      return c.json({ status: "pending" });
    }
    if (poll.status === "expired") {
      return c.json({ status: "expired" });
    }

    let tokens: Awaited<ReturnType<typeof exchangeDeviceCode>>;
    try {
      tokens = await exchangeDeviceCode({
        authorizationCode: poll.authorizationCode,
        codeVerifier: poll.codeVerifier,
      });
    } catch (error) {
      throw new HTTPException(502, {
        message: error instanceof CodexDeviceError ? error.message : "codex token exchange failed",
      });
    }
    const id = parseIdToken(tokens.idToken);
    const key = environmentsEncryptionKeyBytes(settings);
    if (!key) {
      throw new HTTPException(500, {
        message: "OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY is not configured",
      });
    }

    // The core writer decides authority from the grant's subject: an
    // organization administrator (new or reconnected shared account), a
    // workspace administrator (reconnect of an account this workspace
    // manages), or the person in their own Personal workspace (also when
    // they connect their own from another workspace of the organization).
    if (personal && (await ownWorkspace()) !== startedIn)
      throw new HTTPException(403, { message: "Codex connection identity changed" });
    return await coreCodexConnected(c, deps, {
      accountId: grant.accountId,
      workspaceId: startedIn,
      subjectId: grant.subjectId,
      ...(personal ? { personal: true } : {}),
      ...(personal && startedIn !== workspaceId ? { addedFrom: workspaceId } : {}),
      credential: {
        credentialEncrypted: encryptEnvironmentValue(
          key,
          JSON.stringify({
            access_token: tokens.accessToken,
            refresh_token: tokens.refreshToken,
            id_token: tokens.idToken,
          }),
        ),
        providerAccountId: id.chatgptAccountId,
        providerSubjectId: id.chatgptUserId,
        planType: id.planType,
        isFedramp: id.isFedramp,
        expiresAt: accessTokenExpiry(tokens.accessToken),
        lastRefreshAt: new Date(),
        accountEmail: id.email ?? null,
        label: id.email ?? id.chatgptAccountId ?? null,
        connectedBySubjectId: connectingHuman?.subjectId ?? null,
      },
      offeredModels: async () =>
        await codexConnectOfferedModels({
          settings: (await resolveCatalogSettings(db, settings)).settings,
          accessToken: tokens.accessToken,
          chatgptAccountId: id.chatgptAccountId,
          isFedramp: id.isFedramp,
          fetchImpl: deps.codexFetch as CodexFetch | undefined,
        }),
    });
  });

  // Connection health: the cheapest real call is GET /codex/models (a 200 proves
  // the token is accepted). Never runs a generation. Never returns the token.
  app.get("/v1/workspaces/:workspaceId/codex/status", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");

    return await coreCodexStatus(
      c,
      deps,
      grant.accountId,
      workspaceId,
      (await resolveCatalogSettings(db, settings)).settings,
      grant.subjectId,
    );
  });
}

function registerWorkspaceCodexAccountRoutes(app: Hono, deps: ApiRouteDeps): void {
  // List every connected Codex account (metadata only, never decrypts) + the
  // workspace active pointer + rotation settings. Read access.
  app.get("/v1/workspaces/:workspaceId/codex/accounts", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");

    return await coreCodexAccounts(c, deps, grant, workspaceId);
  });

  app.post("/v1/workspaces/:workspaceId/codex/apps", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    // Authenticate the designating human before any organization state is
    // read, so an unauthenticated caller learns nothing about the cutover row.
    // The core gate fails closed without consulting the historical source.
    const { human, accountId } = await requireCodexAppsHuman(c, deps, workspaceId);

    return await coreCodexDesignateApps(c, deps, workspaceId, { human, accountId });
  });

  app.delete("/v1/workspaces/:workspaceId/codex/apps", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    // The Apps designation is its own setting, not part of inference-account
    // routing: a workspace that switched routing to organization accounts (or
    // disabled subscriptions) must still be able to turn Apps off. Clearing
    // only removes authority; the owner/permission checks below still apply.
    const { human, accountId } = await requireCodexAppsHuman(c, deps, workspaceId);

    return await coreCodexClearApps(c, deps, workspaceId, { human, accountId });
  });

  // Manually switch the workspace ACTIVE account (the one unpinned sessions use).
  // Pure pointer flip; in-flight turns pick it up on their next token fetch.
  app.post("/v1/workspaces/:workspaceId/codex/accounts/:accountId/activate", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "connections:write",
    );
    const writer = await codexWorkspaceSettingsWriter(deps, authorization, workspaceId);

    return await coreCodexActivate(c, deps, writer, c.req.param("accountId"));
  });

  // Update rotation settings. Connection-management access. Sharded-rotation policy: the strategy picker is GONE —
  // rotation-enabled always behaves as sticky-sharded (worker-side
  // effectiveRotationStrategy normalization). `rotationStrategy` in the body is
  // ACCEPTED-BUT-IGNORED so no existing SDK/UI caller breaks (deprecation), and
  // the stored column is historical residue, not authority to restart old binaries.
  app.patch("/v1/workspaces/:workspaceId/codex/settings", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "connections:write",
    );
    const writer = await codexWorkspaceSettingsWriter(deps, authorization, workspaceId);

    const body = (await c.req.json().catch(() => ({}))) as {
      rotationEnabled?: unknown;
      rotationStrategy?: unknown;
    };
    const patch: { rotationEnabled?: boolean } = {};
    if (typeof body.rotationEnabled === "boolean") {
      patch.rotationEnabled = body.rotationEnabled;
    }
    if (patch.rotationEnabled === undefined && body.rotationStrategy === undefined) {
      throw new HTTPException(400, { message: "no settings to update" });
    }
    if (patch.rotationEnabled === undefined) {
      // Strategy-only writes are a deprecated no-op (no db touch): report the
      // (only) truth. Callers that also flip rotationEnabled fall through.
      return c.json({
        rotationStrategy: "sharded",
        rotationStrategyDeprecated: true,
      });
    }

    return await coreCodexSetRotation(c, deps, writer, patch.rotationEnabled);
  });

  // Rename an account (label only in P1).
  app.patch("/v1/workspaces/:workspaceId/codex/accounts/:accountId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "connections:write");

    const accountId = c.req.param("accountId");
    const body = (await c.req.json()) as { label?: string | null };
    const label = typeof body.label === "string" ? body.label : null;

    return await coreCodexRename(
      c,
      deps,
      { accountId: grant.accountId, workspaceId, subjectId: grant.subjectId },
      accountId,
      label,
    );
  });

  // Codex quota: independent OCC for new-turn allocator eligibility. Same-state is
  // idempotent even with a stale expected version; conflicting stale state is
  // an explicit 409 carrying the current version.
  app.patch("/v1/workspaces/:workspaceId/codex/accounts/:accountId/allocator", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "connections:write");

    const parsed = parseRequestBody(
      SubscriptionAccountToggleRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "enabled and expectedVersion are required" },
    );

    return await coreCodexAllocator(
      c,
      deps,
      { accountId: grant.accountId, workspaceId, subjectId: grant.subjectId },
      c.req.param("accountId"),
      parsed,
    );
  });

  app.patch("/v1/workspaces/:workspaceId/codex/accounts/:accountId/extra-credits", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "connections:write");

    const parsed = parseRequestBody(
      SubscriptionAccountToggleRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "enabled and expectedVersion are required" },
    );

    return await coreCodexExtraCredits(
      c,
      deps,
      { accountId: grant.accountId, workspaceId, subjectId: grant.subjectId },
      c.req.param("accountId"),
      parsed,
    );
  });

  // Disconnect ONE account by id. The accessor re-picks active when the removed
  // row was active (FK ON DELETE SET NULL + re-pick in the same RLS txn).
  app.delete("/v1/workspaces/:workspaceId/codex/accounts/:accountId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "connections:write");

    return await coreCodexDisconnect(c, deps, {
      accountId: grant.accountId,
      workspaceId,
      subjectId: grant.subjectId,
      connectionId: c.req.param("accountId"),
      audit: disconnectAuditActor(c, { subjectId: grant.subjectId, grant }),
    });
  });

  // Legacy "disconnect all" (old workspace-wide behavior), deprecated in favor of
  // the by-id route above.
  app.delete("/v1/workspaces/:workspaceId/codex", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "connections:write");

    return await coreCodexDisconnectAll(c, deps, {
      accountId: grant.accountId,
      workspaceId,
      subjectId: grant.subjectId,
      audit: disconnectAuditActor(c, { subjectId: grant.subjectId, grant }),
    });
  });
}

function registerWorkspaceCodexUsageRoutes(app: Hono, deps: ApiRouteDeps): void {
  // Back-compat: remaining usage / limits for the ACTIVE account only. Repointed
  // through the refreshing wrapper (P2) so it no longer 401s on an idle account's
  // stale access token. Deprecated in favor of the /accounts + /usage/refresh pair.
  app.get("/v1/workspaces/:workspaceId/codex/usage", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");

    return await coreCodexUsage(c, deps, grant, workspaceId, null);
  });

  // Single-account LIVE usage read (per-row manual refresh): refresh THIS account's
  // bearer, hit /wham/usage, write the cache columns, return the normalized payload.
  app.get("/v1/workspaces/:workspaceId/codex/accounts/:accountId/usage", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");

    return await coreCodexUsage(c, deps, grant, workspaceId, c.req.param("accountId"));
  });

  // Batched LIVE refresh across every connected account, keyed by credential id.
  // A small concurrency cap + Promise.allSettled so one account's 401/error/timeout
  // can't sink the batch; each entry is independently statused. Writes the cache
  // columns as a side effect. This is what the "Refresh" button and an on-mount
  // staleness check call — NEVER a browser interval.
  app.post("/v1/workspaces/:workspaceId/codex/usage/refresh", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");

    return await coreCodexUsageRefresh(c, deps, grant, workspaceId);
  });

  // Trustworthy overview: usage and reset details settle independently per
  // account and one failed subscription cannot sink the batch. `?source=stored`
  // answers from saved readings without a provider call; the default live read
  // reads every account at once and never runs on a browser interval.
  app.get("/v1/workspaces/:workspaceId/codex/overview", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const source = codexOverviewSource(c);
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");

    return await coreCodexOverview(c, deps, grant, workspaceId, source);
  });

  // Mint a five-minute HMAC confirmation bound to the actual Better Auth
  // session, human, workspace, credential, credit, and stable logical attempt.
  // This route never calls the consume endpoint and creates no attempt row when
  // the default-focused Cancel button wins.
  app.post(
    "/v1/workspaces/:workspaceId/codex/accounts/:accountId/reset-credits/prepare",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const credentialId = c.req.param("accountId");
      const { human, accountId } = await requireRedemptionHuman(c, deps, workspaceId);

      return await coreCodexResetPrepare(c, deps, {
        human,
        accountId,
        workspaceId,
        credentialId,
      });
    },
  );

  // The only Opengeni reset-credit mutation route: the person in the web app,
  // or an agent they signed in acting as them. Nothing redeems automatically
  // (no worker, scheduled, allocator or rotation path).
  app.post(
    "/v1/workspaces/:workspaceId/codex/accounts/:accountId/reset-credits/redeem",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const credentialId = c.req.param("accountId");
      const { human, accountId } = await requireRedemptionHuman(c, deps, workspaceId);

      return await coreCodexResetRedeem(c, deps, { human, accountId, workspaceId, credentialId });
    },
  );
}

export function registerCodexRoutes(app: Hono, deps: ApiRouteDeps): void {
  registerCodexSourceRoutes(app, deps);
  registerOrganizationCodexRoutes(app, deps);
  registerWorkspaceCodexConnectRoutes(app, deps);
  registerWorkspaceCodexAccountRoutes(app, deps);
  registerWorkspaceCodexUsageRoutes(app, deps);
}

// ---------------------------------------------------------------------------
// Reset credits and the overview on the shared subscription core (M3 PR 2c).
// Same routes, payloads, HMAC confirmation, single-use ledger fences and
// ambiguous-outcome recovery as the historical handlers; authority is the
// design 6.3 rule enforced by `subscription_codex_reset_authority` (an
// organization administrator or an administrator of the managing workspace,
// from a same-origin managed browser or an agent acting as them), and the
// credential is read and refreshed through the core connection seam.

type CoreRedemptionInput = {
  human: ManagedCookieHuman;
  accountId: string;
  /** The workspace whose redemption ledger files the attempt. */
  workspaceId: string;
  credentialId: string;
};

/**
 * The account a redemption targets, and how its provider calls are made. A
 * workspace page reaches it through the workspace's pool; the organization
 * page reaches an organization-managed account directly, as an organization
 * administrator, whether or not any workspace uses it.
 */
type RedemptionTarget = {
  credentialId: string;
  organizationManaged: boolean;
  provider: () => {
    getToken: () => Promise<{
      accessToken: string;
      chatgptAccountId: string | null;
      isFedramp: boolean;
    }>;
    fetch: CodexFetch;
  };
};

/** Ledger and authority reads run as the browser human, never the ambient actor. */
function asRedemptionHuman<T>(human: ManagedCookieHuman, fn: () => Promise<T>): Promise<T> {
  return withSessionRlsActorContext({ subjectId: human.subjectId }, fn);
}

/**
 * Canonical core connection for a route id (canonical or legacy alias) in the
 * workspace's pool. An organization account is redeemable only by an
 * organization administrator (M3 PR 3b); everyone else gets the legacy 409.
 */
async function coreRedemptionTarget(deps: ApiRouteDeps, input: CoreRedemptionInput) {
  const canonical = z.uuid().safeParse(input.credentialId).success
    ? await resolveSubscriptionCoreCodexConnectionId(deps.db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        connectionId: input.credentialId,
      })
    : null;
  const { accounts } = await getSubscriptionCoreCodexWorkspaceProjection(deps.db, input);
  const account = canonical ? accounts.find((candidate) => candidate.id === canonical) : undefined;
  if (!canonical || !account) throw new HTTPException(404, { message: "codex account not found" });
  return { credentialId: canonical, account };
}

async function workspaceRedemptionTarget(
  deps: ApiRouteDeps,
  input: CoreRedemptionInput,
): Promise<RedemptionTarget> {
  const { credentialId, account } = await coreRedemptionTarget(deps, input);
  const scope = coreCodexConnectionScope(input, input.human.subjectId);
  return {
    credentialId,
    organizationManaged: account.source === "organization",
    provider: () => ({
      getToken: () =>
        buildSubscriptionCoreCodexConnectionTokenResolver(
          deps.db,
          deps.settings,
          scope,
          credentialId,
          null,
        ).getToken(),
      fetch: buildSubscriptionCoreCodexOperationFetch(
        deps.db,
        scope,
        null,
        credentialId,
        (deps.codexFetch ?? fetch) as CodexFetch,
      ),
    }),
  };
}

/** An organization-managed account, read by an organization administrator. */
async function organizationRedemptionTarget(
  deps: ApiRouteDeps,
  input: { organizationId: string; subjectId: string; credentialId: string },
): Promise<RedemptionTarget> {
  const found = z.uuid().safeParse(input.credentialId).success
    ? await findOrganizationCodexConnectionForAdministrator(deps.db, deps.settings, {
        organizationId: input.organizationId,
        actorSubjectId: input.subjectId,
        credentialId: input.credentialId,
      })
    : null;
  if (!found) throw new HTTPException(404, { message: "codex account not found" });
  return {
    credentialId: found.credentialId,
    organizationManaged: true,
    provider: () => ({
      getToken: () =>
        buildOrganizationCodexAdministratorTokenResolver(deps.db, deps.settings, {
          organizationId: input.organizationId,
          actorSubjectId: input.subjectId,
          credentialId: found.credentialId,
        }).getToken(),
      fetch: (deps.codexFetch ?? fetch) as CodexFetch,
    }),
  };
}

function organizationManagedRedemption(): never {
  throw new HTTPException(409, {
    message: "organization Codex subscriptions are managed in Organization settings",
  });
}

/**
 * An organization administrator redeeming from the organization's Models
 * page: the person in their own managed browser, or an agent acting as them
 * (never an API key or a delegated bearer), and the workspace whose ledger
 * files the attempt. An agent's attempts bind to its stable per-person
 * stand-in session, which never equals a browser session.
 */
async function requireOrganizationRedemptionHuman(
  c: Context,
  deps: ApiRouteDeps,
  organizationId: string,
): Promise<{ human: ManagedCookieHuman; workspaceId: string }> {
  if (deps.settings.productAccessMode !== "managed") {
    throw new HTTPException(403, { message: "reset redemption requires managed product mode" });
  }
  const agent = isAgentActingAsPerson(c);
  if (!agent && c.req.header("authorization")) {
    throw new HTTPException(403, {
      message: "authorization bearer is not allowed for redemption",
    });
  }
  requireSameOriginBrowserMutation(c, deps);
  const browser = agent ? null : await managedCookieHuman(c, deps);
  if (!agent && !browser) {
    throw new HTTPException(401, { message: "managed browser session required" });
  }
  const human = await requireOrganizationCodexHuman(c, deps, organizationId);
  if (browser && human.subjectId !== browser.subjectId) {
    throw new HTTPException(403, { message: "managed browser identity mismatch" });
  }
  const workspaceId = await resolveOrganizationCodexRedemptionWorkspace(deps.db, {
    organizationId,
    actorSubjectId: human.subjectId,
  });
  if (!workspaceId) {
    throw new HTTPException(409, {
      message: "create a workspace first: usage limit reset redemptions are recorded in one",
    });
  }
  return { human, workspaceId };
}

/**
 * One organization-managed account's usage and usage limit resets on the
 * organization's Models page, whether or not any workspace uses it. Anyone
 * who may manage the organization's Codex accounts can read it (an agent
 * acting as an administrator included); an organization administrator, or an
 * agent acting as them, gets redemption flags and their recoverable attempts.
 */
async function coreOrganizationCodexOverview(
  c: Context,
  deps: ApiRouteDeps,
  organizationId: string,
  human: ManagedCookieHuman,
  rawCredentialId: string,
  source: CodexOverviewSource,
) {
  c.header("cache-control", "no-store");
  const target = await organizationRedemptionTarget(deps, {
    organizationId,
    subjectId: human.subjectId,
    credentialId: rawCredentialId,
  });
  const credentialId = target.credentialId;
  const { accounts } = await getSubscriptionCoreOrganizationCodexProjection(deps.db, {
    organizationId,
    subjectId: human.subjectId,
  });
  const row = accounts.find((account) => account.id === credentialId);
  if (!row) throw new HTTPException(404, { message: "codex account not found" });
  const sources: CodexOverviewSources = {
    usage: () =>
      fetchOrganizationCodexUsageForAccount(
        deps.db,
        deps.settings,
        { organizationId, actorSubjectId: human.subjectId, credentialId },
        deps.codexFetch ?? fetch,
      ),
    details: async () => {
      const provider = target.provider();
      let token;
      try {
        token = await provider.getToken();
      } catch (error) {
        return {
          ok: false as const,
          status: 0,
          reason:
            error instanceof CodexReloginRequired
              ? ("needs_relogin" as const)
              : ("network_error" as const),
        };
      }
      return await fetchCodexRateLimitResetCredits(
        {
          accessToken: token.accessToken,
          chatgptAccountId: token.chatgptAccountId,
          isFedramp: token.isFedramp,
          clientVersion: CODEX_CLIENT_VERSION,
        },
        provider.fetch,
      );
    },
  };
  // The live read starts now and runs beside the redemption reads below.
  const reading =
    source === "stored"
      ? null
      : joinCodexOverviewRead(
          deps,
          `organization:${organizationId}:${human.subjectId}:${credentialId}`,
          () => readCodexOverviewLive(sources, credentialId),
        );
  const browser = isAgentActingAsPerson(c) ? human : await managedCookieHuman(c, deps);
  const browserHuman =
    deps.settings.productAccessMode === "managed" && browser?.subjectId === human.subjectId
      ? browser
      : null;
  const workspaceId = browserHuman
    ? await resolveOrganizationCodexRedemptionWorkspace(deps.db, {
        organizationId,
        actorSubjectId: browserHuman.subjectId,
      })
    : null;
  const authority =
    browserHuman && workspaceId
      ? await asRedemptionHuman(browserHuman, () =>
          readSubscriptionCoreCodexResetAuthority(deps.db, {
            accountId: organizationId,
            workspaceId,
            credentialId,
            subjectId: browserHuman.subjectId,
          }),
        ).catch(() => null)
      : null;
  const canResumeRedemption = authority?.owned === true;
  const redemptions =
    canResumeRedemption && browserHuman && workspaceId
      ? (
          await asRedemptionHuman(browserHuman, () =>
            listSubscriptionCoreCodexResetRedemptionRecoveries(deps.db, {
              accountId: organizationId,
              workspaceId,
              subjectId: browserHuman.subjectId,
            }),
          )
        ).filter((recovery) => recovery.credentialId === credentialId)
      : [];
  const redemptionAccess: CodexRedemptionAccess = {
    ownership: !browserHuman
      ? "managed_human_unavailable"
      : canResumeRedemption
        ? "current_human"
        : "different_human",
    canClaimUnownedViaReconnect: false,
  };
  const live = reading ? await reading : null;
  return c.json(
    codexAccountOverview(
      row,
      redemptionAccess,
      canResumeRedemption && row.status === "active",
      canResumeRedemption,
      redemptions,
      live,
    ),
  );
}

function coreCodexConnectionScope(
  input: { accountId: string; workspaceId: string },
  subjectId: string,
) {
  return {
    kind: "workspace" as const,
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    subjectId,
  };
}

async function coreCodexResetPrepare(
  c: Context,
  deps: ApiRouteDeps,
  input: CoreRedemptionInput,
  resolveTarget: () => Promise<RedemptionTarget> = () => workspaceRedemptionTarget(deps, input),
) {
  c.header("cache-control", "no-store");
  const parsed = parseRequestBody(redemptionPrepareBody, await c.req.json().catch(() => null), {
    status: 400,
    message: "attemptId and creditId are required",
  });
  const { human, workspaceId } = input;
  const target = await resolveTarget();
  const existing = await prepareCodexRedemption(deps, input, target, parsed);
  const secret = deps.settings.betterAuthSecret;
  if (!secret) {
    throw new HTTPException(503, { message: "managed browser confirmation is unavailable" });
  }
  const expiresAt = Math.floor(Date.now() / 1000) + CODEX_REDEMPTION_CONFIRMATION_SECONDS;
  const confirmationToken = await signCodexRedemptionConfirmation(secret, {
    version: 1,
    attemptId: parsed.attemptId,
    workspaceId,
    credentialId: target.credentialId,
    creditId: parsed.creditId,
    subjectId: human.subjectId,
    browserSessionHash: human.browserSessionHash,
    expiresAt,
  });
  return c.json({
    attemptId: parsed.attemptId,
    confirmationToken,
    expiresAt: new Date(expiresAt * 1000).toISOString(),
    resumable: existing?.status === "provider_started" || existing?.status === "completed",
    recoveryStatus:
      existing?.status === "provider_started" || existing?.status === "completed"
        ? existing.status
        : null,
  });
}

/**
 * Everything a redemption checks and settles before it is confirmed: the
 * person's authority over the account, one logical attempt per reset across
 * workspaces, and this caller taking over an earlier attempt of the same
 * reset so it is recovered on its one upstream key. Returns that attempt.
 */
async function prepareCodexRedemption(
  deps: ApiRouteDeps,
  input: CoreRedemptionInput,
  target: RedemptionTarget,
  parsed: { attemptId: string; creditId: string },
) {
  const { human, accountId, workspaceId } = input;
  const { credentialId, organizationManaged } = target;
  return await asRedemptionHuman(human, async () => {
    const authority = await readSubscriptionCoreCodexResetAuthority(deps.db, {
      accountId,
      workspaceId,
      credentialId,
      subjectId: human.subjectId,
    });
    if (organizationManaged && !authority?.owned) organizationManagedRedemption();
    if (!authority) throw new HTTPException(404, { message: "codex account not found" });
    let existing = await getCodexResetRedemptionAttempt(deps.db, workspaceId, parsed.attemptId);
    if (!existing && authority.owned) {
      // The same person's attempt filed in another workspace (an
      // organization account redeemed from several workspaces, or a ledger
      // row the cutover kept in its legacy workspace) is moved here so it is
      // recovered on its one upstream key; another workspace's hold on this
      // credit refuses a second logical redemption.
      const fence = await fenceSubscriptionCoreCodexResetCredit(deps.db, {
        accountId,
        workspaceId,
        credentialId,
        subjectId: human.subjectId,
        creditId: parsed.creditId,
        attemptId: parsed.attemptId,
      });
      if (fence === "held_elsewhere") {
        throw new HTTPException(409, {
          message: "this reset credit is already being redeemed from another workspace",
        });
      }
      if (fence === "refiled") {
        existing = await getCodexResetRedemptionAttempt(deps.db, workspaceId, parsed.attemptId);
      }
    }
    if (!authority.owned) {
      throw new HTTPException(403, {
        message:
          "only an organization administrator or an administrator of the workspace that manages this subscription may redeem its reset credits",
      });
    }
    if (
      existing &&
      (existing.credentialId !== credentialId ||
        existing.creditId !== parsed.creditId ||
        existing.subjectId !== human.subjectId)
    ) {
      throw new HTTPException(409, { message: "logical redemption attempt identity mismatch" });
    }
    if (existing) {
      const adoption = await adoptCodexResetRedemptionAttempt(
        deps.db,
        {
          accountId,
          workspaceId,
          attemptId: existing.id,
          credentialId,
          creditId: existing.creditId,
          subjectId: human.subjectId,
          browserSessionHash: human.browserSessionHash,
        },
        subscriptionCoreCodexResetAuthority,
      );
      if (adoption.kind === "in_progress") {
        throw new HTTPException(409, {
          message:
            "this redemption is still in progress; try again shortly with the same attemptId",
        });
      }
      if (adoption.kind === "not_found") {
        throw new HTTPException(409, { message: "redemption recovery state changed" });
      }
      if (adoption.kind === "forbidden") {
        throw new HTTPException(403, { message: "redemption owner is unavailable" });
      }
      if (adoption.kind === "conflict") {
        throw new HTTPException(409, { message: "logical redemption attempt identity mismatch" });
      }
      existing = adoption.attempt;
    }
    if (authority.status !== "active" && existing?.status !== "completed") {
      throw new HTTPException(403, { message: "redemption credential is unavailable" });
    }
    return existing;
  });
}

/**
 * Redeem one reset. The person in the browser confirms twice: the Redeem
 * dialog prepares and returns a short-lived token bound to their browser
 * session, which this request must carry with the typed confirmation.
 *
 * An agent acting as the person (a chat's app action, or a connected agent)
 * redeems in this one request: it prepares here and confirms now. Its token
 * would prove nothing more, since its stand-in session is the same for every
 * request it makes as that person; in a chat, the person's approval of this
 * exact call is the explicit decision, and it holds however long they took to
 * give it. The ledger's DB-time confirmation fence and the one upstream key
 * per attempt apply on both paths.
 */
async function coreCodexResetRedeem(
  c: Context,
  deps: ApiRouteDeps,
  input: CoreRedemptionInput,
  resolveTarget: () => Promise<RedemptionTarget> = () => workspaceRedemptionTarget(deps, input),
) {
  c.header("cache-control", "no-store");
  const { human, accountId, workspaceId } = input;
  const body = await c.req.json().catch(() => null);
  const parsed = human.agent
    ? parseRequestBody(redemptionBody, body, {
        status: 400,
        message: "attemptId and creditId are required",
      })
    : parseRequestBody(redemptionBody.required(), body, {
        status: 400,
        message: "explicit redemption confirmation is required",
      });
  if (!human.agent && parsed.confirmation !== CODEX_REDEMPTION_CONFIRMATION) {
    throw new HTTPException(400, { message: "explicit redemption confirmation is required" });
  }
  const secret = deps.settings.betterAuthSecret;
  if (!human.agent && !secret) {
    throw new HTTPException(503, { message: "managed browser confirmation is unavailable" });
  }
  const target = await resolveTarget();
  const { credentialId } = target;
  let confirmationExpiresAt: number;
  if (human.agent) {
    await prepareCodexRedemption(deps, input, target, parsed);
    confirmationExpiresAt = Math.floor(Date.now() / 1000) + CODEX_REDEMPTION_CONFIRMATION_SECONDS;
  } else {
    const claims = await verifyCodexRedemptionConfirmation(secret!, parsed.confirmationToken!);
    if (
      !claims ||
      claims.attemptId !== parsed.attemptId ||
      claims.workspaceId !== workspaceId ||
      claims.credentialId !== credentialId ||
      claims.creditId !== parsed.creditId ||
      claims.subjectId !== human.subjectId ||
      claims.browserSessionHash !== human.browserSessionHash
    ) {
      throw new HTTPException(403, { message: "redemption confirmation is invalid or expired" });
    }
    confirmationExpiresAt = claims.expiresAt;
  }
  const db = deps.db;
  return await asRedemptionHuman(human, async () => {
    const claimHolderId = crypto.randomUUID();
    const claimed = await claimCodexResetRedemption(
      db,
      {
        id: parsed.attemptId,
        accountId,
        workspaceId,
        credentialId,
        subjectId: human.subjectId,
        browserSessionHash: human.browserSessionHash,
        creditId: parsed.creditId,
        confirmationExpiresAt: new Date(confirmationExpiresAt * 1000),
        claimHolderId,
      },
      subscriptionCoreCodexResetAuthority,
      subscriptionCoreCodexResetCreditFence,
    );
    if (claimed.kind === "not_found") {
      throw new HTTPException(404, { message: "codex account not found" });
    }
    if (claimed.kind === "forbidden") {
      if (target.organizationManaged) organizationManagedRedemption();
      throw new HTTPException(403, { message: "redemption owner or credential is unavailable" });
    }
    if (claimed.kind === "conflict") {
      throw new HTTPException(409, { message: "logical redemption attempt identity mismatch" });
    }
    if (claimed.kind === "in_progress") {
      return c.json({ status: "in_progress", attemptId: parsed.attemptId }, 409);
    }
    const finishResponse = (outcome: string) =>
      c.json({ status: "completed", attemptId: parsed.attemptId, outcome, overview: null });
    if (claimed.kind === "completed") return finishResponse(claimed.attempt.outcome!);

    const attempt = claimed.attempt;
    const ledger = { accountId, workspaceId, attemptId: attempt.id, claimHolderId };
    const provider = target.provider();
    let token: Awaited<ReturnType<typeof provider.getToken>>;
    try {
      token = await provider.getToken();
    } catch {
      if (attempt.status === "processing") {
        await abandonCodexResetRedemptionBeforeProvider(db, ledger);
        return c.json(
          { status: "preflight_unavailable", attemptId: attempt.id, retryable: true },
          503,
        );
      }
      await releaseCodexResetRedemptionClaim(db, {
        ...ledger,
        failureKind: "provider_auth_unavailable",
      });
      return c.json(
        { status: "provider_unavailable", attemptId: attempt.id, retryable: true },
        503,
      );
    }
    const auth = {
      accessToken: token.accessToken,
      chatgptAccountId: token.chatgptAccountId,
      isFedramp: token.isFedramp,
      clientVersion: CODEX_CLIENT_VERSION,
    };
    const requestFetch = provider.fetch;
    if (attempt.status === "processing") {
      const details = await fetchCodexRateLimitResetCredits(auth, requestFetch);
      if (!details.ok) {
        await abandonCodexResetRedemptionBeforeProvider(db, ledger);
        return c.json(
          { status: "preflight_unavailable", attemptId: attempt.id, retryable: true },
          503,
        );
      }
      if (!freshActionableCredit(details.details, attempt.creditId)) {
        await abandonCodexResetRedemptionBeforeProvider(db, ledger);
        return c.json({ status: "not_actionable", attemptId: attempt.id, retryable: false }, 409);
      }
    }
    const fenced = await fenceCodexResetRedemptionSend(
      db,
      {
        ...ledger,
        credentialId,
        subjectId: human.subjectId,
        browserSessionHash: human.browserSessionHash,
      },
      subscriptionCoreCodexResetAuthority,
    );
    if (fenced.kind !== "ready") {
      if (fenced.reason === "confirmation_expired") {
        return c.json(
          { status: "confirmation_expired", attemptId: attempt.id, retryable: true },
          403,
        );
      }
      if (fenced.reason === "credential_unavailable") {
        return c.json(
          { status: "provider_unavailable", attemptId: attempt.id, retryable: true },
          503,
        );
      }
      return c.json({ status: "in_progress", attemptId: attempt.id }, 409);
    }
    const sendAttempt = fenced.attempt;
    // The one upstream idempotency key of this logical attempt: an ambiguous
    // send is recovered with the same key, never reissued with a new one.
    const consumed = await consumeCodexRateLimitResetCredit(
      auth,
      { idempotencyKey: sendAttempt.upstreamIdempotencyKey, creditId: sendAttempt.creditId },
      requestFetch,
    );
    if (!consumed.ok) {
      await releaseCodexResetRedemptionClaim(db, {
        ...ledger,
        failureKind: `provider_${consumed.reason}`,
      });
      return c.json({ status: "ambiguous", attemptId: attempt.id, retryable: true }, 503);
    }
    const completion = await completeSubscriptionCoreCodexResetRedemption(db, {
      ...ledger,
      outcome: consumed.result.outcome,
    });
    if (!completion.attempt) {
      return c.json({ status: "in_progress", attemptId: attempt.id }, 409);
    }
    void deliverSubscriptionCoreCodexWake(db, completion.wake).catch(() => undefined);
    return finishResponse(completion.attempt.outcome!);
  });
}

/**
 * The overview on the core: per-account usage and reset details settle
 * independently through the connection seam, every account at once within
 * the legacy route deadline. Redemption flags follow the
 * 6.3 authority for the person in their browser or an agent acting as them.
 */
async function coreCodexOverview(
  c: Context,
  deps: ApiRouteDeps,
  grant: Awaited<ReturnType<typeof requireAccessGrant>>,
  workspaceId: string,
  source: CodexOverviewSource,
) {
  const human = await managedHumanOrAgent(c, deps);
  const browserHuman =
    human &&
    human.subjectId === grant.subjectId &&
    hasPermission(grant.permissions, "connections:write")
      ? human
      : null;
  const scope = coreCodexConnectionScope(
    { accountId: grant.accountId, workspaceId },
    grant.subjectId,
  );
  const { accounts } = await getSubscriptionCoreCodexWorkspaceProjection(deps.db, {
    accountId: grant.accountId,
    workspaceId,
  });
  const recoveries = browserHuman
    ? await asRedemptionHuman(browserHuman, () =>
        listSubscriptionCoreCodexResetRedemptionRecoveries(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          subjectId: browserHuman.subjectId,
        }),
      )
    : [];
  const fetchImpl = (deps.codexFetch ?? fetch) as CodexFetch;
  const sources: CodexOverviewSources = {
    usage: async (connectionId) => {
      const { usage, recovered } = await fetchSubscriptionCoreCodexUsage(
        deps.db,
        deps.settings,
        scope,
        connectionId,
        fetchImpl,
      );
      if (recovered) {
        void deliverSubscriptionCoreCodexWake(deps.db, {
          accountId: grant.accountId,
          reason: "usage_recovered",
        }).catch(() => undefined);
      }
      return usage;
    },
    details: async (connectionId) => {
      let token;
      try {
        token = await buildSubscriptionCoreCodexConnectionTokenResolver(
          deps.db,
          deps.settings,
          scope,
          connectionId,
          null,
        ).getToken();
      } catch (error) {
        // Not readable in this workspace context: reset details are not
        // available here (reported as unsupported, not as a failure).
        if (error instanceof SubscriptionCoreCodexOperationUnavailableError) {
          return { ok: false as const, status: 404, reason: "http_error" as const };
        }
        return {
          ok: false as const,
          status: 0,
          reason:
            error instanceof CodexReloginRequired
              ? ("needs_relogin" as const)
              : ("network_error" as const),
        };
      }
      return await fetchCodexRateLimitResetCredits(
        {
          accessToken: token.accessToken,
          chatgptAccountId: token.chatgptAccountId,
          isFedramp: token.isFedramp,
          clientVersion: CODEX_CLIENT_VERSION,
        },
        buildSubscriptionCoreCodexOperationFetch(deps.db, scope, null, connectionId, fetchImpl),
      );
    },
  };
  const accessFor = async (account: CodexAccountStatus) => {
    // Organization accounts are redeemable by an organization administrator
    // (M3 PR 3b); the SQL authority decides for both sources.
    const authority = browserHuman
      ? await asRedemptionHuman(browserHuman, () =>
          readSubscriptionCoreCodexResetAuthority(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            credentialId: account.id,
            subjectId: browserHuman.subjectId,
          }),
        ).catch(() => null)
      : null;
    const canResumeRedemption = authority?.owned === true;
    const redemptionAccess: CodexRedemptionAccess =
      !browserHuman || (account.source === "organization" && !canResumeRedemption)
        ? { ownership: "managed_human_unavailable", canClaimUnownedViaReconnect: false }
        : {
            ownership: canResumeRedemption ? "current_human" : "different_human",
            canClaimUnownedViaReconnect: false,
          };
    return {
      redemptionAccess,
      canRedeem: canResumeRedemption && account.status === "active",
      canResumeRedemption,
      redemptions: canResumeRedemption
        ? recoveries.filter((recovery) => recovery.credentialId === account.id)
        : [],
    };
  };
  const overview: Record<string, ReturnType<typeof codexAccountOverview>> = {};
  const build = (
    account: CodexAccountStatus,
    access: Awaited<ReturnType<typeof accessFor>>,
    live: CodexOverviewLive | null,
    canRedeem = access.canRedeem,
  ) =>
    codexAccountOverview(
      account,
      access.redemptionAccess,
      canRedeem,
      access.canResumeRedemption,
      access.redemptions,
      live,
    );
  if (source === "stored") {
    await Promise.all(
      accounts.map(async (account) => {
        overview[account.id] = build(account, await accessFor(account), null);
      }),
    );
    return c.json({ accounts: overview });
  }
  // Every account reads at once, each joined with the same caller's read of
  // it already running here; none waits for another.
  let routeTimedOut = false;
  const reads = Promise.all(
    accounts.map(async (account) => {
      const [access, live] = await Promise.all([
        accessFor(account),
        joinCodexOverviewRead(
          deps,
          `workspace:${grant.accountId}:${workspaceId}:${grant.subjectId}:${account.id}`,
          () => readCodexOverviewLive(sources, account.id),
        ),
      ]);
      if (!routeTimedOut) overview[account.id] = build(account, access, live);
    }),
  );
  let deadline: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    reads,
    new Promise<void>((resolve) => {
      deadline = setTimeout(() => {
        routeTimedOut = true;
        resolve();
      }, CODEX_OVERVIEW_ROUTE_TIMEOUT_MS);
    }),
  ]);
  if (deadline) clearTimeout(deadline);
  if (routeTimedOut) {
    // Accounts still reading answer from the core's persisted quota only.
    await Promise.all(
      accounts
        .filter((account) => overview[account.id] == null)
        .map(async (account) => {
          overview[account.id] ??= build(
            account,
            await accessFor(account),
            CODEX_OVERVIEW_UNREAD,
            false,
          );
        }),
    );
    void reads.catch(() => undefined);
  }
  return c.json({ accounts: overview });
}
