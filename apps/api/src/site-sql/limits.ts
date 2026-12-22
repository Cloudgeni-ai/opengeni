import { SITE_SQL_HARD_LIMITS, type SiteDbMeter, type SiteSqlLimits } from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import {
  type Database,
  type SitePlatformUsageRecord,
  type SiteSqlDatabase,
  type SiteSqlScope,
  consumeSiteSqlRate,
  getSitePublication,
  getWorkspaceSiteLimitProfile,
  recordSitePlatformUsageInTransaction,
  recordSiteSqlUsage,
  recordUsageEvent,
} from "@opengeni/db";
import { sourceSiteLimitProfile } from "../site-publishing/limits";
import {
  afterSitePlatformUsage,
  requireSitePlatformQuota,
} from "../site-publishing/platform-usage";
import {
  type Resolved,
  type SiteSqlDeps,
  SiteSqlError,
  type SiteSqlProfileKind,
  type Usage,
} from "./access";

/** Calls per minute all of a Site's managers may make together (console and agents). */
export const SITE_SQL_MANAGER_CALLS_PER_MINUTE = 600;

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

export type SiteSqlLimitSettings = Pick<
  SiteSqlDeps["settings"],
  | "sitesSqlFreeStorageBytes"
  | "sitesSqlFreeRowsReadPerMonth"
  | "sitesSqlFreeRowsWrittenPerMonth"
  | "sitesSqlFreeCallsPerMinutePerViewer"
  | "sitesSqlFreeCallsPerMinutePerSite"
  | "sitesSqlMaxRowsPerCall"
  | "sitesSqlMaxResponseBytes"
  | "sitesCreditsLimitMultiplier"
>;

/** Flood brakes that hold under every profile, including unlimited. */
export const SITE_SQL_FLOOD_BRAKES = Object.freeze({
  callsPerMinutePerViewer: 600,
  callsPerMinutePerSite: 6_000,
});

/**
 * Site SQL limits for a limit profile: standard and custom use the settings
 * (custom overrides carry no SQL fields yet), credits multiplies the storage,
 * monthly row and per-viewer caps, and unlimited removes the monthly caps but
 * keeps the hard storage ceiling and the flood brakes. Rows per call and
 * response size are the same everywhere. The per-Site monthly row quotas are
 * off unless configured (platform usage is metered per workspace instead),
 * and storage per Site defaults to the hard ceiling.
 */
export function siteSqlLimits(
  settings: SiteSqlLimitSettings,
  kind: SiteSqlProfileKind = "standard",
): SiteSqlLimits {
  const rowsRead = settings.sitesSqlFreeRowsReadPerMonth ?? null;
  const rowsWritten = settings.sitesSqlFreeRowsWrittenPerMonth ?? null;
  const brake = (value: number, ceiling: number) => Math.min(value, ceiling);
  const common = {
    maxRowsPerCall: brake(settings.sitesSqlMaxRowsPerCall, SITE_SQL_HARD_LIMITS.maxRowsPerCall),
    maxResponseBytes: brake(
      settings.sitesSqlMaxResponseBytes,
      SITE_SQL_HARD_LIMITS.maxResponseBytes,
    ),
  };
  const free: SiteSqlLimits = {
    storageBytesPerSite: brake(
      settings.sitesSqlFreeStorageBytes,
      SITE_SQL_HARD_LIMITS.storageBytesPerSite,
    ),
    rowsReadPerSitePerMonth: rowsRead,
    rowsWrittenPerSitePerMonth: rowsWritten,
    callsPerMinutePerViewer: brake(
      settings.sitesSqlFreeCallsPerMinutePerViewer,
      SITE_SQL_FLOOD_BRAKES.callsPerMinutePerViewer,
    ),
    callsPerMinutePerSite: brake(
      settings.sitesSqlFreeCallsPerMinutePerSite,
      SITE_SQL_FLOOD_BRAKES.callsPerMinutePerSite,
    ),
    ...common,
  };
  if (kind === "credits") {
    const factor = settings.sitesCreditsLimitMultiplier;
    return {
      ...free,
      storageBytesPerSite: brake(
        settings.sitesSqlFreeStorageBytes * factor,
        SITE_SQL_HARD_LIMITS.storageBytesPerSite,
      ),
      rowsReadPerSitePerMonth: rowsRead === null ? null : rowsRead * factor,
      rowsWrittenPerSitePerMonth: rowsWritten === null ? null : rowsWritten * factor,
      callsPerMinutePerViewer: brake(
        settings.sitesSqlFreeCallsPerMinutePerViewer * factor,
        SITE_SQL_FLOOD_BRAKES.callsPerMinutePerViewer,
      ),
      callsPerMinutePerSite: brake(
        settings.sitesSqlFreeCallsPerMinutePerSite * factor,
        SITE_SQL_FLOOD_BRAKES.callsPerMinutePerSite,
      ),
    };
  }
  if (kind === "unlimited")
    return {
      ...free,
      storageBytesPerSite: SITE_SQL_HARD_LIMITS.storageBytesPerSite,
      rowsReadPerSitePerMonth: null,
      rowsWrittenPerSitePerMonth: null,
      callsPerMinutePerViewer: SITE_SQL_FLOOD_BRAKES.callsPerMinutePerViewer,
      callsPerMinutePerSite: SITE_SQL_FLOOD_BRAKES.callsPerMinutePerSite,
    };
  return free;
}

/**
 * The limit profile in force for a Site, the same one published Sites use:
 * the Site's own profile, else the workspace default, else standard. Sites that
 * were never published have no profile of their own.
 */
export async function siteSqlProfileKind(
  deps: Pick<SiteSqlDeps, "db">,
  scope: SiteSqlScope,
): Promise<SiteSqlProfileKind> {
  const publishing = { accountId: scope.accountId, workspaceId: scope.workspaceId };
  const publication = await getSitePublication(deps.db, publishing, scope.siteId);
  const site = publication?.limitProfile ?? null;
  const workspace = site ? null : await getWorkspaceSiteLimitProfile(deps.db, publishing);
  return sourceSiteLimitProfile(site, workspace).kind;
}

export async function limitsFor(
  deps: SiteSqlDeps,
  scope: SiteSqlScope,
  kind?: SiteSqlProfileKind,
): Promise<SiteSqlLimits> {
  return siteSqlLimits(deps.settings, kind ?? (await siteSqlProfileKind(deps, scope)));
}

/** Count a call against the caller's windows before any work. */
export async function consume(deps: SiteSqlDeps, resolved: Resolved, limits: SiteSqlLimits) {
  const { caller } = resolved.access;
  const windows: Array<readonly [string, number | null, string]> =
    caller.role === "manager" && !caller.framed
      ? [
          [
            "manager:*",
            SITE_SQL_MANAGER_CALLS_PER_MINUTE,
            "This app's managers are calling too fast.",
          ],
        ]
      : [
          [caller.principal, limits.callsPerMinutePerViewer, "Too many database calls."],
          ["*", limits.callsPerMinutePerSite, "This app is receiving too many database calls."],
        ];
  await consumeSiteSqlRate(deps.db, resolved.scope, windows);
}

export function checkMonthly(
  database: SiteSqlDatabase,
  limits: SiteSqlLimits,
  needs: { read: boolean; write: boolean },
) {
  if (
    needs.read &&
    limits.rowsReadPerSitePerMonth !== null &&
    database.rowsReadThisMonth >= limits.rowsReadPerSitePerMonth
  )
    throw new SiteSqlError("quota_exceeded", "This app has read all the rows it may this month", {
      quota: "rows_read_per_month",
      limit: limits.rowsReadPerSitePerMonth,
    });
  if (
    needs.write &&
    limits.rowsWrittenPerSitePerMonth !== null &&
    database.rowsWrittenThisMonth >= limits.rowsWrittenPerSitePerMonth
  )
    throw new SiteSqlError(
      "quota_exceeded",
      "This app has written all the rows it may this month",
      { quota: "rows_written_per_month", limit: limits.rowsWrittenPerSitePerMonth },
    );
}

export function newUsage(): Usage {
  return { rowsRead: 0, rowsWritten: 0, databaseBytes: 0, calls: 0 };
}

export function addUsage(usage: Usage, call: SiteDbMeter): void {
  usage.rowsRead += call.rowsRead;
  usage.rowsWritten += call.rowsWritten;
  usage.databaseBytes = call.databaseBytes;
  usage.calls += 1;
}

/**
 * Usage metering (docs/credit-boundaries-rollout.md): the workspace pays for
 * viewer-triggered usage; events are recorded with the Site's usage row.
 * Only Site page calls (`countTowardCaps`) add to the monthly counters the
 * optional per-Site caps read; management (export, inspect, migrations,
 * resets, imports and ad hoc statements) is recorded as events only. Every
 * call's rows and the storage level also go to the workspace's platform
 * usage in the same transaction (site_platform_usage; charged only in the
 * credits platform billing mode). Metering runs after the Durable Object
 * answered, so a failure here is logged and never turns a call that
 * happened into an error.
 */
export async function meter(
  deps: SiteSqlDeps,
  resolved: Resolved,
  usage: Usage,
  options: { countTowardCaps: boolean },
): Promise<void> {
  if (usage.calls === 0) return;
  const usageId = crypto.randomUUID();
  const common = {
    accountId: resolved.scope.accountId,
    workspaceId: resolved.scope.workspaceId,
    subjectId: resolved.access.subjectId,
    sourceResourceType: "site",
    sourceResourceId: resolved.scope.siteId,
  };
  const workspace = {
    accountId: resolved.scope.accountId,
    workspaceId: resolved.scope.workspaceId,
  };
  let platform: SitePlatformUsageRecord | null = null;
  try {
    await recordSiteSqlUsage(deps.db, resolved.scope, usage, {
      countTowardCaps: options.countTowardCaps,
      meter: async (tx: Database, change) => {
        platform = await recordSitePlatformUsageInTransaction(tx, workspace, {
          sqlRowsRead: usage.rowsRead,
          sqlRowsWritten: usage.rowsWritten,
          refreshStorage: true,
        });
        const events: Array<[string, number, string]> = [
          ["site_sql.rows_read", usage.rowsRead, "row"],
          ["site_sql.rows_written", usage.rowsWritten, "row"],
          ["site_sql.storage_growth_bytes", change.storageGrowthBytes, "byte"],
        ];
        for (const [eventType, quantity, unit] of events)
          if (quantity > 0)
            await recordUsageEvent(tx, {
              ...common,
              eventType,
              quantity,
              unit,
              idempotencyKey: `${eventType}:${usageId}`,
            });
      },
    });
  } catch (error) {
    console.warn("[site-sql] could not meter usage", {
      workspaceId: resolved.scope.workspaceId,
      siteId: resolved.scope.siteId,
      rowsRead: usage.rowsRead,
      rowsWritten: usage.rowsWritten,
      error: errorMessage(error),
    });
  }
  if (platform) await afterSitePlatformUsage(deps, workspace, platform);
}

/**
 * Credits platform billing only: refuse a call whose platform meters this
 * workspace can no longer pay for (402 site_platform_quota_exhausted).
 */
export async function requirePlatformQuota(
  deps: SiteSqlDeps,
  resolved: Resolved,
  write: boolean,
): Promise<void> {
  await requireSitePlatformQuota(
    deps,
    { accountId: resolved.scope.accountId, workspaceId: resolved.scope.workspaceId },
    write ? ["sql_rows_read", "sql_rows_written", "storage_bytes"] : ["sql_rows_read"],
  );
}
