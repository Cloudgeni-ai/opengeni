import { sql } from "drizzle-orm";
import { type Database, rawRows } from "../database";
import { SitePublishingError } from "./errors";
import {
  LABEL,
  type SiteHostnameHoldRecord,
  type SitePublishingScope,
  date,
  nullableDate,
} from "./rows";

export type SiteHostnameRecord = {
  label: string;
  accountId: string;
  workspaceId: string;
  siteId: string;
  createdAt: Date;
  releasedAt: Date | null;
};

/** The database floor for the release hold; settings may only lengthen it. */
export const SITE_HOSTNAME_MIN_HOLD_DAYS = 30;

type HostnameRow = {
  label: string;
  account_id: string;
  workspace_id: string;
  site_id: string;
  created_at: unknown;
  released_at: unknown;
};

function toHostname(row: HostnameRow): SiteHostnameRecord {
  return {
    label: row.label,
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    siteId: row.site_id,
    createdAt: date(row.created_at),
    releasedAt: nullableDate(row.released_at),
  };
}

export async function setHostnameLane(tx: Database, label: string): Promise<void> {
  await tx.execute(sql`select set_config('opengeni.site_hostname_label', ${label}, true)`);
}

/**
 * Serialize work on one hostname for the rest of the transaction: claims,
 * releases, platform holds and edge sync all take it.
 */
export async function lockHostnameLabel(tx: Database, label: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`opengeni.site_hostname:${label}`}, 0))`,
  );
}

type HoldRow = {
  label: string;
  site_id: string;
  workspace_id: string;
  reason: string;
  held_by: string;
  kind: "platform" | "release";
  expires_at: unknown;
  created_at: unknown;
};

const HOLD_COLUMNS = sql`label, site_id, workspace_id, reason, held_by, kind, expires_at, created_at`;

function toHold(row: HoldRow): SiteHostnameHoldRecord {
  return {
    label: row.label,
    siteId: row.site_id,
    workspaceId: row.workspace_id,
    reason: row.reason,
    heldBy: row.held_by,
    kind: row.kind,
    expiresAt: nullableDate(row.expires_at),
    createdAt: date(row.created_at),
  };
}

/** Read the hostname row and platform hold of the label the lane names (lane already set). */
export async function laneState(
  tx: Database,
  label: string,
): Promise<{ hostname: SiteHostnameRecord | null; hold: SiteHostnameHoldRecord | null }> {
  const [row] = await rawRows<HostnameRow>(
    tx,
    sql`select label, account_id, workspace_id, site_id, created_at, released_at
      from site_hostnames where label = ${label}`,
  );
  const [hold] = await rawRows<HoldRow>(
    tx,
    sql`select ${HOLD_COLUMNS} from site_hostname_holds where label = ${label}`,
  );
  return { hostname: row ? toHostname(row) : null, hold: hold ? toHold(hold) : null };
}

/**
 * Find a hostname row and its platform hold by label across every workspace
 * (the hostname lane). Only the named rows are visible; nothing else about
 * any workspace is.
 */
export async function findSiteHostnameState(
  db: Database,
  label: string,
): Promise<{ hostname: SiteHostnameRecord | null; hold: SiteHostnameHoldRecord | null }> {
  if (!LABEL.test(label)) return { hostname: null, hold: null };
  return await db.transaction(async (raw) => {
    const tx = raw as unknown as Database;
    await setHostnameLane(tx, label);
    return await laneState(tx, label);
  });
}

/** Find a hostname row by label across every workspace (the hostname lane). */
export async function findSiteHostname(
  db: Database,
  label: string,
): Promise<SiteHostnameRecord | null> {
  return (await findSiteHostnameState(db, label)).hostname;
}

/**
 * Lift a hold by label (operator only, as the schema owner: the application
 * role cannot write holds, and the Site and workspace may be gone). Returns
 * whether a hold existed.
 */
export async function liftSiteHostnameHold(db: Database, label: string): Promise<boolean> {
  if (!LABEL.test(label)) return false;
  return await db.transaction(async (raw) => {
    const tx = raw as unknown as Database;
    await lockHostnameLabel(tx, label);
    await setHostnameLane(tx, label);
    const rows = await rawRows<{ label: string }>(
      tx,
      sql`delete from site_hostname_holds where label = ${label} returning label`,
    );
    return rows.length > 0;
  });
}

/** Whether `label` may be claimed by `siteId` in this workspace. */
export type SiteHostnameClaimCheck =
  | { available: true }
  | { available: false; problem: "taken" | "held" | "reserved" };

function claimCheck(
  existing: SiteHostnameRecord | null,
  hold: SiteHostnameHoldRecord | null,
  scope: SitePublishingScope,
  siteId: string | null,
  holdDays: number,
  now: Date,
): SiteHostnameClaimCheck {
  // A platform hold reserves the label for good, except for the live row of
  // the Site that holds it (its own label, frozen while taken down).
  const ownLive =
    existing !== null &&
    existing.releasedAt === null &&
    existing.workspaceId === scope.workspaceId &&
    existing.siteId === siteId;
  if (hold?.kind === "platform" && !ownLive) return { available: false, problem: "reserved" };
  // A deleted Site's (or workspace's) label stays its workspace's until the
  // release hold ends, like a released row.
  if (
    hold?.kind === "release" &&
    hold.workspaceId !== scope.workspaceId &&
    (hold.expiresAt?.getTime() ?? 0) > now.getTime()
  )
    return { available: false, problem: "held" };
  if (!existing) return { available: true };
  if (existing.workspaceId === scope.workspaceId) {
    if (existing.releasedAt !== null) return { available: true };
    return existing.siteId === siteId
      ? { available: true }
      : { available: false, problem: "taken" };
  }
  if (existing.releasedAt === null) return { available: false, problem: "taken" };
  const holdMs = Math.max(holdDays, SITE_HOSTNAME_MIN_HOLD_DAYS) * 86_400_000;
  return existing.releasedAt.getTime() + holdMs > now.getTime()
    ? { available: false, problem: "held" }
    : { available: true };
}

/** Availability of a label for a Site (or any Site, when siteId is null) in this workspace. */
export async function checkSiteHostnameClaim(
  db: Database,
  scope: SitePublishingScope,
  label: string,
  siteId: string | null,
  holdDays: number,
  now: Date = new Date(),
): Promise<SiteHostnameClaimCheck> {
  const state = await findSiteHostnameState(db, label);
  return claimCheck(state.hostname, state.hold, scope, siteId, holdDays, now);
}

/** Claim `label` for `siteId` inside the caller's transaction; throws taken, held or reserved. */
export async function claimLabel(
  tx: Database,
  scope: SitePublishingScope,
  siteId: string,
  label: string,
  holdDays: number,
): Promise<void> {
  if (!LABEL.test(label)) throw new SitePublishingError("validation", "Invalid hostname label");
  await lockHostnameLabel(tx, label);
  // The lane setting is transaction-local: on an error the transaction aborts
  // and takes it along, so it is cleared only on success.
  await setHostnameLane(tx, label);
  await claimInLane(tx, scope, siteId, label, holdDays);
  await setHostnameLane(tx, "");
}

async function claimInLane(
  tx: Database,
  scope: SitePublishingScope,
  siteId: string,
  label: string,
  holdDays: number,
): Promise<void> {
  {
    const [row] = await rawRows<HostnameRow & { now: unknown }>(
      tx,
      sql`select label, account_id, workspace_id, site_id, created_at, released_at, now() as now
        from site_hostnames where label = ${label}`,
    );
    const existing = row ? toHostname(row) : null;
    const now = row ? date(row.now) : new Date();
    const [hold] = await rawRows<HoldRow>(
      tx,
      sql`select ${HOLD_COLUMNS} from site_hostname_holds where label = ${label}`,
    );
    const check = claimCheck(existing, hold ? toHold(hold) : null, scope, siteId, holdDays, now);
    if (!check.available)
      throw new SitePublishingError(
        check.problem,
        check.problem === "held"
          ? "This name was released recently and is held for its previous owner"
          : check.problem === "reserved"
            ? "This name is reserved"
            : "This name is already taken",
      );
    if (existing && existing.workspaceId === scope.workspaceId) {
      if (existing.siteId === siteId && existing.releasedAt === null) return;
      // Our own released (held) row: move it to this Site.
      const moved = await rawRows<{ label: string }>(
        tx,
        sql`update site_hostnames set site_id = ${siteId}, released_at = null, created_at = now()
          where workspace_id = ${scope.workspaceId} and label = ${label} and released_at is not null
          returning label`,
      );
      if (moved.length !== 1) throw new SitePublishingError("taken", "This name is already taken");
      return;
    }
    if (existing) {
      // Another workspace's released row past its hold: the lane removes exactly it.
      await tx.execute(
        sql`delete from site_hostnames where label = ${label} and released_at is not null
          and released_at < now() - make_interval(days => ${Math.max(holdDays, SITE_HOSTNAME_MIN_HOLD_DAYS)})`,
      );
    }
    const inserted = await rawRows<{ label: string }>(
      tx,
      sql`insert into site_hostnames (label, account_id, workspace_id, site_id)
        values (${label}, ${scope.accountId}, ${scope.workspaceId}, ${siteId})
        on conflict (label) do nothing returning label`,
    );
    if (inserted.length !== 1) throw new SitePublishingError("taken", "This name is already taken");
  }
}
