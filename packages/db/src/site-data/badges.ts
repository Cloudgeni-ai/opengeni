import { type SQL, sql } from "drizzle-orm";
import { type Database, rawRows } from "../database";
import { notifyAppBadgesChanged } from "../session-list-notifications";
import { BADGE_FILTER_CALLER, compileFilter } from "./queries";
import type { SiteDataCaller, SiteDataCollection, SiteDataScope } from "./types";

/** What a record must match to count toward its collection's badge, or null without a count rule. */
function badgeCountSql(collection: SiteDataCollection): SQL | null {
  const count = collection.badge?.count;
  if (!count) return null;
  const parts = count.where.map((filter) => compileFilter(BADGE_FILTER_CALLER, collection, filter));
  return parts.length ? sql.join(parts, sql` and `) : sql`true`;
}

function uuidArray(ids: readonly string[]): SQL {
  return sql`${`{${ids.join(",")}}`}::uuid[]`;
}

/**
 * Recompute which records count toward a collection's badge: the given
 * records after a write, or every record (null) after the rule changed.
 * Runs in the write transaction, under the Site's usage lock. Reports whether
 * the set of matches changed, so unchanged counts send no hint.
 */
export async function syncBadgeMatches(
  tx: Database,
  scope: SiteDataScope,
  collection: SiteDataCollection,
  recordIds: readonly string[] | null,
): Promise<boolean> {
  if (recordIds !== null && recordIds.length === 0) return false;
  const predicate = badgeCountSql(collection);
  if (recordIds === null) {
    await tx.execute(
      sql`delete from site_data_badge_matches
        where workspace_id = ${scope.workspaceId} and collection_id = ${collection.id}`,
    );
    if (predicate)
      await tx.execute(
        sql`insert into site_data_badge_matches
            (account_id, workspace_id, collection_id, record_id, owner_principal)
          select r.account_id, r.workspace_id, r.collection_id, r.id, r.owner_principal
          from site_data_records r
          where r.workspace_id = ${scope.workspaceId} and r.collection_id = ${collection.id}
            and (${predicate})
          on conflict do nothing`,
      );
    return true;
  }
  const ids = uuidArray(recordIds);
  // Only the difference is written: records that stopped or started matching.
  const [row] = await rawRows<{ changed: number | string }>(
    tx,
    sql`with wanted as (
        select r.account_id, r.workspace_id, r.collection_id, r.id, r.owner_principal
        from site_data_records r
        where r.workspace_id = ${scope.workspaceId} and r.collection_id = ${collection.id}
          and r.id = any(${ids}) and (${predicate ?? sql`false`})
      ), dropped as (
        delete from site_data_badge_matches m
        where m.workspace_id = ${scope.workspaceId} and m.record_id = any(${ids})
          and not exists (select 1 from wanted w where w.id = m.record_id)
        returning 1
      ), added as (
        insert into site_data_badge_matches
          (account_id, workspace_id, collection_id, record_id, owner_principal)
        select account_id, workspace_id, collection_id, id, owner_principal from wanted
        on conflict do nothing
        returning 1
      )
      select (select count(*) from dropped) + (select count(*) from added) as changed`,
  );
  return Number(row?.changed ?? 0) > 0;
}

/** The badge change stamp's owner for records everyone in the app reads. */
export const BADGE_EVERYONE = "*";

/** Whether everyone who reads the collection in the app reads all of its records. */
export function badgeReadByEveryone(collection: SiteDataCollection): boolean {
  return collection.accessMode === "shared" || collection.accessMode === "shared_read";
}

/** A stamp from the same writer hints again only after this long. */
const BADGE_DOT_HINT_INTERVAL = "5 seconds";

/**
 * Stamp that the caller changed records of a dot-rule collection, for the
 * badge dot: once for collections everyone reads, else once per record owner.
 * Stamps use the commit-time clock, so a change committed after someone opened
 * the app is newer than their open. Returns the owners whose dot may have just
 * appeared (a new writer, or no hint for a while), so a steady writer hints at
 * most once per interval.
 */
export async function stampBadgeChanges(
  tx: Database,
  caller: SiteDataCaller,
  collection: SiteDataCollection,
  changedOwners: readonly string[],
): Promise<string[]> {
  // Only people have a sidebar: guests', tasks' and services' records need no stamp.
  const owners = changedOwners.filter(
    (owner) => owner === BADGE_EVERYONE || owner.startsWith("user:"),
  );
  if (owners.length === 0) return [];
  const rows = await rawRows<{ owner_principal: string }>(
    tx,
    sql`with stamp as (
        select distinct value as owner_principal
        from jsonb_array_elements_text(${JSON.stringify(owners)}::jsonb)
      ), t as (
        select clock_timestamp() as at, left(${caller.actor}, 300) as actor
      ), before as materialized (
        -- Materialized: inlined, its join reruns per owner (quadratic on resets).
        select c.owner_principal, c.changed_by, c.hinted_at
        from site_data_badge_changes c join stamp s using (owner_principal)
        where c.workspace_id = ${caller.workspaceId} and c.collection_id = ${collection.id}
      ), hint as (
        select s.owner_principal from stamp s cross join t left join before b using (owner_principal)
        where b.changed_by is null or b.changed_by <> t.actor
          or b.hinted_at <= t.at - ${BADGE_DOT_HINT_INTERVAL}::interval
      ), stamped as (
        insert into site_data_badge_changes as c
          (account_id, workspace_id, site_id, collection_id, owner_principal, changed_at,
           changed_by, hinted_at)
        select ${caller.accountId}, ${caller.workspaceId}, ${caller.siteId}, ${collection.id},
          s.owner_principal, t.at, t.actor, t.at
        from stamp s cross join t
        on conflict (workspace_id, collection_id, owner_principal) do update set
          others_changed_at = case when c.changed_by = excluded.changed_by
            then c.others_changed_at else c.changed_at end,
          changed_at = excluded.changed_at,
          changed_by = excluded.changed_by,
          hinted_at = case when excluded.owner_principal in (select owner_principal from hint)
            then excluded.hinted_at else c.hinted_at end
      )
      select owner_principal from hint`,
  );
  return rows.map((row) => row.owner_principal);
}

/** The most people one badge change hints by name; past it, everyone re-reads. */
const BADGE_HINT_MAX_OWNERS = 50;

/**
 * Hint the people whose badges this transaction may have changed: everyone
 * who sees the app, or, for collections where each person counts only their
 * own records, just those records' owners.
 */
export async function hintBadgeChanges(
  tx: Database,
  caller: SiteDataCaller,
  owners: { everyone: boolean; principals: Set<string> },
): Promise<void> {
  const subjects = [...owners.principals]
    .filter((principal) => principal.startsWith("user:"))
    .map((principal) => principal.slice("user:".length));
  if (owners.everyone || subjects.length > BADGE_HINT_MAX_OWNERS) {
    await notifyAppBadgesChanged(tx, { workspaceId: caller.workspaceId, siteId: caller.siteId });
    return;
  }
  for (const subjectId of subjects)
    await notifyAppBadgesChanged(tx, {
      workspaceId: caller.workspaceId,
      siteId: caller.siteId,
      subjectId,
    });
}
