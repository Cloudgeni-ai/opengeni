import {
  SITE_SQL_NAME,
  type SiteDbMeter,
  type SiteDbRunResponse,
  type SiteSqlRow,
  type SiteSqlRunResponse,
  type SiteSqlValue,
  quoteSiteSqlIdentifier,
} from "@opengeni/contracts";
import {
  getSiteSqlQuery,
  recordAppSqlChange,
  siteDataActorKind,
  withSiteSqlDatabaseLock,
} from "@opengeni/db";
import type { SiteDataAccess, SiteDataSurface } from "../site-data/service";
import { requireSitePlatformOpen } from "../site-publishing/platform-usage";
import {
  type Resolved,
  SHARED_DATA_NEEDS_MEMBERS,
  type SiteSqlAuthority,
  type SiteSqlDeps,
  SiteSqlError,
  type SiteSqlProfileKind,
  bindParams,
  compileOrThrow,
  guarded,
  measuredGateway,
  requireDatabase,
  requireGateway,
  requireMembersDatabase,
  requireSqlReader,
  resolve,
  siteSqlAudienceRefusal,
  siteSqlPrincipalParams,
  siteSqlTransport,
  siteSqlViewerIdentity,
} from "./access";
import { callSiteDb, siteSqlOffered } from "./gateway";
import {
  addUsage,
  checkMonthly,
  consume,
  limitsFor,
  meter,
  newUsage,
  requirePlatformQuota,
} from "./limits";

/**
 * An App change event (app.sql.changed) for a committed write. The App's
 * database commits outside Postgres, so this is best effort after it.
 */
async function recordSqlChange(
  deps: SiteSqlDeps,
  resolved: Resolved,
  query: string | null,
  response: SiteDbRunResponse,
): Promise<void> {
  if (!(response.rowsWritten > 0)) return;
  const { caller } = resolved.access;
  await recordAppSqlChange(
    deps.db,
    resolved.scope,
    {
      principal: caller.principal,
      writerKind: siteDataActorKind(caller),
      automationId: caller.automationId ?? null,
      automationRunId: caller.automationRunId ?? null,
      chainDepth: caller.chainDepth ?? 0,
      limitedCredential: caller.limitedCredential,
    },
    { query, rowsWritten: response.rowsWritten },
  );
}

function runResponse(response: SiteDbRunResponse): SiteSqlRunResponse {
  return {
    columns: response.columns,
    rows: response.rows,
    truncated: response.truncated,
    rowsRead: response.rowsRead,
    rowsWritten: response.rowsWritten,
  };
}

/**
 * Run a named query: what Site pages call with `site.sql.run(name, params)`.
 * Site frames and published viewers are viewers; the query's audience decides
 * who may run it (siteSqlAudienceRefusal). These calls count toward the
 * Site's monthly caps. `profileKind` skips reading the limit profile again
 * when the caller has it; `beforeWrite` runs for write queries before the
 * call is counted (the published runtime applies its guest write limit).
 */
export async function runSiteSqlQuery(
  deps: SiteSqlDeps,
  authority: SiteSqlAuthority,
  siteId: string,
  name: string,
  params: Readonly<Record<string, SiteSqlValue>>,
  surface: SiteDataSurface = {},
  options: {
    profileKind?: SiteSqlProfileKind;
    beforeWrite?: () => Promise<void>;
  } = {},
): Promise<SiteSqlRunResponse> {
  return guarded(async () => {
    const resolved = await resolve(deps, authority, siteId, { ...surface, management: false });
    await requireSqlReader(deps, resolved);
    const gateway = requireGateway(resolved);
    const database = await requireDatabase(deps, resolved, { enabled: true });
    const query = SITE_SQL_NAME.test(name)
      ? await getSiteSqlQuery(deps.db, resolved.scope, name)
      : null;
    if (!query) throw new SiteSqlError("not_found", `No query named ${name}`);
    const { caller } = resolved.access;
    const refusal = siteSqlAudienceRefusal(query.audience, {
      manager: caller.role === "manager" && !caller.framed,
      guest: resolved.guest,
      person: !resolved.guest && resolved.access.subjectId !== null,
    });
    if (refusal) throw refusal;
    if (query.mode === "write") {
      // The Opengeni-wide platform brake stops new writes (reads go on).
      await requireSitePlatformOpen(deps, "sql_write");
      if (options.beforeWrite) await options.beforeWrite();
    }
    await requirePlatformQuota(deps, resolved, query.mode === "write");
    const limits = await limitsFor(deps, resolved.scope, options.profileKind);
    await consume(deps, resolved, limits);
    checkMonthly(database, limits, { read: true, write: query.mode === "write" });
    const bound = bindParams(
      query.params,
      params,
      siteSqlPrincipalParams(
        resolved.access,
        resolved.guest,
        await siteSqlViewerIdentity(deps, authority, resolved, query.params),
      ),
      { requireAll: true },
    );
    const maxRows = Math.min(query.maxRows ?? limits.maxRowsPerCall, limits.maxRowsPerCall);
    const response = await callSiteDb<SiteDbRunResponse>(
      gateway,
      siteId,
      "run",
      {
        sql: query.sql,
        profile: "named",
        params: bound,
        expect: query.mode,
        maxRows,
        maxResponseBytes: limits.maxResponseBytes,
        maxDatabaseBytes: limits.storageBytesPerSite,
      },
      siteSqlTransport.fetch,
    );
    const usage = newUsage();
    addUsage(usage, response);
    await meter(deps, resolved, usage, { countTowardCaps: true });
    if (query.mode === "write") await recordSqlChange(deps, resolved, query.name, response);
    return runResponse(response);
  });
}

/**
 * One statement from a manager's agent or the console: `read` refuses writes
 * (rolled back in the Durable Object), `write` allows them. Schema changes
 * go through migrations so the database can be rebuilt. Management calls
 * are metered but do not count toward (or stop at) the monthly caps of the
 * Site's pages; the managers' call rate and the storage cap bound them.
 *
 * `asSiteMember`: a published Site's agent in a workspace member's
 * conversation reads (never writes) the Site's database as that member,
 * framed to that one Site. The caller checks the viewer is a member; this
 * refuses guests and anyone without a person, and counts like page calls.
 */
export async function runSiteSqlStatement(
  deps: SiteSqlDeps,
  authority: SiteSqlAuthority,
  siteId: string,
  request: {
    sql: string;
    params?: Record<string, SiteSqlValue> | undefined;
    maxRows?: number | undefined;
  },
  mode: "read" | "write",
  options: { asSiteMember?: boolean } = {},
): Promise<SiteSqlRunResponse> {
  return guarded(async () => {
    const asSiteMember = options.asSiteMember === true;
    if (asSiteMember && mode !== "read")
      throw new SiteSqlError("forbidden", "Only the app's managers can change its data with SQL");
    const resolved = await resolve(
      deps,
      authority,
      siteId,
      asSiteMember ? { frameSiteId: siteId, management: false } : { management: true },
    );
    await requireSqlReader(deps, resolved);
    if (asSiteMember && (resolved.guest || resolved.access.subjectId === null))
      throw new SiteSqlError("forbidden", "Only workspace members can query this app's database");
    const gateway = requireGateway(resolved);
    const database = await requireDatabase(deps, resolved, { enabled: true });
    const compiled = compileOrThrow(request.sql, "agent");
    const statement = compiled.statements[0]!;
    if (statement.kind === "schema")
      throw new SiteSqlError(
        "validation",
        "Change the schema with a migration (app_sql_migrate) so the database can be rebuilt",
        { problem: "statement_not_allowed" },
      );
    if (mode === "read" && statement.kind === "write")
      throw new SiteSqlError(
        "validation",
        asSiteMember
          ? "This statement writes; this app's assistant can only read with SQL"
          : "This statement writes; use app_sql_execute",
        { problem: "statement_not_allowed" },
      );
    if (statement.kind === "write") await requireSitePlatformOpen(deps, "sql_write");
    await requirePlatformQuota(deps, resolved, statement.kind === "write");
    const limits = await limitsFor(deps, resolved.scope);
    await consume(deps, resolved, limits);
    // A member's reads through the Site's agent count like the page's calls.
    if (asSiteMember) checkMonthly(database, limits, { read: true, write: false });
    const bound = bindParams(
      compiled.paramNames,
      request.params ?? {},
      siteSqlPrincipalParams(
        resolved.access,
        false,
        await siteSqlViewerIdentity(deps, authority, resolved, compiled.paramNames),
      ),
      { requireAll: true },
    );
    const response = await callSiteDb<SiteDbRunResponse>(
      gateway,
      siteId,
      "run",
      {
        sql: request.sql,
        profile: "agent",
        params: bound,
        expect: mode,
        maxRows: Math.min(request.maxRows ?? limits.maxRowsPerCall, limits.maxRowsPerCall),
        maxResponseBytes: limits.maxResponseBytes,
        maxDatabaseBytes: limits.storageBytesPerSite,
      },
      siteSqlTransport.fetch,
    );
    const usage = newUsage();
    addUsage(usage, response);
    await meter(deps, resolved, usage, { countTowardCaps: asSiteMember });
    if (statement.kind === "write") await recordSqlChange(deps, resolved, null, response);
    return runResponse(response);
  });
}

// ---------------------------------------------------------------------------
// Data sync writes (docs/app-sync.md)
// ---------------------------------------------------------------------------

/** Most rows of one sync upsert call. */
const SYNC_UPSERT_ROWS = 100;

/** Keys per sync delete statement (the Durable Object binds at most 100 values). */
const SYNC_DELETE_KEYS = 50;

/** Bound parameters one conditional sync delete may use (the limit is 100). */
const SYNC_DELETE_PARAMS = 90;

function syncResolved(deps: SiteSqlDeps, access: SiteDataAccess, siteId: string): Resolved {
  return {
    access,
    scope: { accountId: access.caller.accountId, workspaceId: access.caller.workspaceId, siteId },
    gateway: measuredGateway(deps),
    offered: siteSqlOffered(deps.settings),
    guest: false,
  };
}

/**
 * Whether a data sync can fill a table of this Site: Site SQL is offered on
 * this deployment and turned on for the Site. Throws a readable error
 * otherwise.
 */
export async function requireSiteSqlForSync(
  deps: SiteSqlDeps,
  access: SiteDataAccess,
  siteId: string,
  /** It would store the workspace's shared-account data: only a members-only database holds it. */
  options: { sharedAccount: boolean },
): Promise<void> {
  await guarded(async () => {
    const resolved = syncResolved(deps, access, siteId);
    if (!resolved.gateway || !resolved.offered)
      throw new SiteSqlError(
        "unavailable",
        "This deployment has no app SQL, so a sync can't fill a table. Sync into a collection instead.",
      );
    const database = await requireDatabase(deps, resolved, { enabled: true });
    // None chosen yet: the sync's first run makes it members-only (markTarget).
    if (options.sharedAccount && database.audience === "app")
      throw new SiteSqlError("forbidden", SHARED_DATA_NEEDS_MEMBERS, {
        reason: "audience_too_broad",
      });
  });
}

/**
 * A data sync's rows: upserted by `keyColumn` (the table's primary key or a
 * unique column) with the access the sync resolved (the App's manager write
 * window and change events with the run's chain depth). Metered like other
 * management writes.
 */
export async function upsertSiteSqlRowsForSync(
  deps: SiteSqlDeps,
  access: SiteDataAccess,
  siteId: string,
  request: { table: string; keyColumn: string; columns: string[]; rows: SiteSqlValue[][] },
): Promise<{ rowsWritten: number }> {
  return guarded(async () => {
    if (request.rows.length === 0) return { rowsWritten: 0 };
    const resolved = syncResolved(deps, access, siteId);
    const gateway = requireGateway(resolved);
    const sharedAccount = access.caller.sharedAccount === true;
    const database = await requireDatabase(deps, resolved, { enabled: true });
    if (sharedAccount) requireMembersDatabase(database);
    await requireSitePlatformOpen(deps, "sql_write");
    await requirePlatformQuota(deps, resolved, true);
    const limits = await limitsFor(deps, resolved.scope);
    await consume(deps, resolved, limits);
    const usage = newUsage();
    let rowsWritten = 0;
    try {
      const upsert = async () => {
        for (let start = 0; start < request.rows.length; start += SYNC_UPSERT_ROWS) {
          const response = await callSiteDb<SiteDbMeter>(
            gateway,
            siteId,
            "insert",
            {
              table: request.table,
              columns: request.columns,
              rows: request.rows.slice(start, start + SYNC_UPSERT_ROWS),
              onConflict: "update",
              conflictColumn: request.keyColumn,
              maxDatabaseBytes: limits.storageBytesPerSite,
            },
            siteSqlTransport.fetch,
          );
          addUsage(usage, response);
          rowsWritten += response.rowsWritten;
        }
      };
      // Shared-account rows land only while the database stays members-only:
      // widening its audience takes the same row lock.
      if (sharedAccount)
        await withSiteSqlDatabaseLock(deps.db, resolved.scope, async (_tx, locked) => {
          requireMembersDatabase(locked);
          await upsert();
        });
      else await upsert();
    } finally {
      await meter(deps, resolved, usage, { countTowardCaps: false });
      if (usage.rowsWritten > 0)
        await recordSqlChange(deps, resolved, null, {
          columns: [],
          rows: [],
          truncated: false,
          rowsRead: usage.rowsRead,
          rowsWritten: usage.rowsWritten,
          databaseBytes: usage.databaseBytes,
        });
    }
    return { rowsWritten };
  });
}

/** Delete a data sync's rows by key; returns how many rows were deleted. */
export async function deleteSiteSqlRowsForSync(
  deps: SiteSqlDeps,
  access: SiteDataAccess,
  siteId: string,
  request: {
    table: string;
    keyColumn: string;
    keys: readonly string[];
    /**
     * Delete only rows this returns true for, given the row's key column and
     * `columns` as read just before the delete.
     */
    match?: { columns: readonly string[]; owned: (row: SiteSqlRow) => boolean };
  },
): Promise<number> {
  return guarded(async () => {
    if (request.keys.length === 0) return 0;
    const resolved = syncResolved(deps, access, siteId);
    const gateway = requireGateway(resolved);
    await requireDatabase(deps, resolved, { enabled: true });
    await requireSitePlatformOpen(deps, "sql_write");
    const limits = await limitsFor(deps, resolved.scope);
    await consume(deps, resolved, limits);
    const usage = newUsage();
    let deleted = 0;
    try {
      for (let start = 0; start < request.keys.length; start += SYNC_DELETE_KEYS) {
        let keys = request.keys.slice(start, start + SYNC_DELETE_KEYS);
        let matched: SiteSqlRow[] | null = null;
        if (request.match) {
          const key = quoteSiteSqlIdentifier(request.keyColumn);
          const read = await callSiteDb<SiteDbRunResponse>(
            gateway,
            siteId,
            "run",
            {
              sql: `SELECT ${[request.keyColumn, ...request.match.columns]
                .map(quoteSiteSqlIdentifier)
                .join(", ")} FROM ${quoteSiteSqlIdentifier(request.table)} WHERE ${key} IN (${keys
                .map((_, index) => `:k${index}`)
                .join(", ")})`,
              profile: "agent",
              params: Object.fromEntries(keys.map((value, index) => [`k${index}`, value])),
              expect: "read",
              maxRows: keys.length,
              maxResponseBytes: limits.maxResponseBytes,
              maxDatabaseBytes: limits.storageBytesPerSite,
            },
            siteSqlTransport.fetch,
          );
          addUsage(usage, read);
          const scalar = (value: unknown) =>
            value === null || ["string", "number", "boolean"].includes(typeof value);
          // A row cut off from the answer (too large), or holding a value
          // that can't be compared again (a blob), is kept.
          // A row too wide for one conditional delete is kept too.
          const fits = 1 + request.match.columns.length <= SYNC_DELETE_PARAMS;
          matched = read.rows.filter(
            (row) =>
              fits &&
              request.match!.owned(row) &&
              request.match!.columns.every((column) => scalar(row[column])),
          );
          const owned = new Set(matched.map((row) => String(row[request.keyColumn])));
          keys = keys.filter((value) => owned.has(value));
          if (keys.length === 0) continue;
        }
        const keyColumn = quoteSiteSqlIdentifier(request.keyColumn);
        // Without a match, one delete by key. With one, each row is deleted
        // only while its columns still hold the values just read, so a row
        // changed in between is kept; rows are grouped to stay under the
        // site database's bound-parameter limit.
        const perRow = 1 + (request.match?.columns.length ?? 0);
        const groups: Array<{ where: string; params: Record<string, unknown> }> = [];
        if (!matched)
          groups.push({
            where: `${keyColumn} IN (${keys.map((_, index) => `:k${index}`).join(", ")})`,
            params: Object.fromEntries(keys.map((key, index) => [`k${index}`, key])),
          });
        else {
          const rowsPerDelete = Math.max(1, Math.floor(SYNC_DELETE_PARAMS / perRow));
          for (let at = 0; at < matched.length; at += rowsPerDelete) {
            const params: Record<string, unknown> = {};
            const where = matched
              .slice(at, at + rowsPerDelete)
              .map((row, index) => {
                params[`k${index}`] = row[request.keyColumn];
                const conditions = request.match!.columns.map((column, position) => {
                  params[`k${index}c${position}`] = row[column];
                  return `${quoteSiteSqlIdentifier(column)} IS :k${index}c${position}`;
                });
                return `(${[`${keyColumn} = :k${index}`, ...conditions].join(" AND ")})`;
              })
              .join(" OR ");
            groups.push({ where, params });
          }
        }
        for (const group of groups) {
          const response = await callSiteDb<SiteDbRunResponse>(
            gateway,
            siteId,
            "run",
            {
              sql: `DELETE FROM ${quoteSiteSqlIdentifier(request.table)} WHERE ${group.where}`,
              profile: "agent",
              params: group.params,
              expect: "write",
              maxRows: 1,
              maxResponseBytes: limits.maxResponseBytes,
              maxDatabaseBytes: limits.storageBytesPerSite,
            },
            siteSqlTransport.fetch,
          );
          addUsage(usage, response);
          if (!matched) deleted += response.rowsWritten;
        }
        // Matched rows were just read, so each key is one row (row writes
        // count indexes too); a row changed in between is still counted.
        if (matched) deleted += keys.length;
      }
    } finally {
      await meter(deps, resolved, usage, { countTowardCaps: false });
      if (usage.rowsWritten > 0)
        await recordSqlChange(deps, resolved, null, {
          columns: [],
          rows: [],
          truncated: false,
          rowsRead: usage.rowsRead,
          rowsWritten: usage.rowsWritten,
          databaseBytes: usage.databaseBytes,
        });
    }
    return deleted;
  });
}
