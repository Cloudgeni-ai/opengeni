import {
  CODEX_CLIENT_VERSION,
  CODEX_FIVE_HOUR_WINDOW_SECONDS,
  CODEX_WEEKLY_WINDOW_SECONDS,
  type CodexFetch,
  type CodexRateLimitResetCredit,
  CodexReloginRequired,
  type CodexUsagePayload,
  buildCodexUsageWindowFromCache,
  fetchCodexRateLimitResetCredits,
} from "@opengeni/codex";
import { productLabelForModelId } from "@opengeni/config";
import { type ApiRouteDeps, hasPermission, type requireAccessGrant } from "@opengeni/core";
import {
  type CodexAccountStatus,
  type CodexResetRedemptionRecovery,
  SubscriptionCoreCodexOperationUnavailableError,
  activeCodexPlanExclusions,
  buildSubscriptionCoreCodexConnectionTokenResolver,
  buildSubscriptionCoreCodexOperationFetch,
  deliverSubscriptionCoreCodexWake,
  fetchOrganizationCodexUsageForAccount,
  fetchSubscriptionCoreCodexUsage,
  getSubscriptionCoreCodexWorkspaceProjection,
  getSubscriptionCoreOrganizationCodexProjection,
  listSubscriptionCoreCodexResetRedemptionRecoveries,
  readSubscriptionCoreCodexResetAuthority,
  resolveOrganizationCodexRedemptionWorkspace,
} from "@opengeni/db";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { isAgentActingAsPerson } from "../../http/acting-person";
import {
  type CodexOverviewLive,
  type CodexOverviewSources,
  joinCodexOverviewRead,
  readCodexOverviewLive,
} from "../codex-overview-reads";
import {
  type CodexOverviewSource,
  type ManagedCookieHuman,
  actionableCredit,
  asRedemptionHuman,
  coreCodexConnectionScope,
  managedCookieHuman,
  managedHumanOrAgent,
  organizationRedemptionTarget,
} from "./authority";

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

// The /codex/usage{,/refresh,/:id} wire wrapper: the rich normalized payload
// carries its own `status`, surfaced at the top level for back-compat with the
// existing CodexUsage = { status; usage } shape.
export function codexUsageJson(payload: CodexUsagePayload): {
  status: CodexUsagePayload["status"];
  usage: CodexUsagePayload;
} {
  return { status: payload.status, usage: payload };
}

const CODEX_OVERVIEW_STALE_MS = 15 * 60_000;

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

const CODEX_OVERVIEW_ROUTE_TIMEOUT_MS = 12_000;

type CodexRedemptionAccess = {
  ownership: "current_human" | "unowned" | "different_human" | "managed_human_unavailable";
  canClaimUnownedViaReconnect: boolean;
};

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

/**
 * One organization-managed account's usage and usage limit resets on the
 * organization's Models page, whether or not any workspace uses it. Anyone
 * who may manage the organization's Codex accounts can read it (an agent
 * acting as an administrator included); an organization administrator, or an
 * agent acting as them, gets redemption flags and their recoverable attempts.
 */
export async function coreOrganizationCodexOverview(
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

/**
 * The overview on the core: per-account usage and reset details settle
 * independently through the connection seam, every account at once within
 * the legacy route deadline. Redemption flags follow the
 * 6.3 authority for the person in their browser or an agent acting as them.
 */
export async function coreCodexOverview(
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
