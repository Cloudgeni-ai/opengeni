import {
  SITE_DB_LEGACY_ERASE_HEADER,
  SITE_SQL_HARD_LIMITS,
  SITE_SQL_NAME,
  type SiteDbInspectResponse,
  type SiteDbMeter,
  type SiteDbMigrateResponse,
  type SiteSqlDescribeResponse,
  type SiteSqlInspectResponse,
  type SiteSqlMigrateResponse,
  type SiteSqlMigrationResponse,
  type SiteSqlQueryDefinitionRequest,
  type SiteSqlQueryResponse,
  type SiteSqlResetResponse,
} from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import {
  type SiteDataAudience,
  SiteSqlStoreError,
  type SiteSqlStoredMigration,
  type SiteSqlStoredQuery,
  appendSiteSqlMigration,
  clearSiteSqlDefinitions,
  deleteSiteSqlQuery,
  getSiteSqlDatabase,
  listSiteSqlMigrations,
  listSiteSqlQueries,
  markSiteSqlRebuilt,
  siteSqlMigrationBytes,
  siteSqlMigrationQuotaError,
  updateSiteSqlSettings,
  upsertSiteSqlQuery,
  withSiteSqlDatabaseLock,
} from "@opengeni/db";
import { createHash } from "node:crypto";
import { requireSitePlatformOpen } from "../site-publishing/platform-usage";
import { resetToolData, siteToolDataTarget } from "../site-tool-data";
import {
  type SiteSqlAuthority,
  type SiteSqlDeps,
  SiteSqlError,
  type SiteSqlProfileKind,
  type Usage,
  compileOrThrow,
  guarded,
  requireDatabase,
  requireGateway,
  resolve,
  siteSqlTransport,
  toSiteSqlError,
} from "./access";
import { type SiteSqlGatewayConfig, callSiteDb, siteSqlGatewayConfig } from "./gateway";
import { addUsage, consume, limitsFor, meter, newUsage, requirePlatformQuota } from "./limits";

/** Most JSON bytes of migrations one migrate call carries (the gateway accepts 8 MiB). */
const MIGRATE_CALL_BYTES = 4 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

function publicQuery(query: SiteSqlStoredQuery): SiteSqlQueryResponse {
  return {
    name: query.name,
    sql: query.sql,
    mode: query.mode,
    params: query.params,
    audience: query.audience,
    description: query.description,
    maxRows: query.maxRows,
    createdAt: query.createdAt.toISOString(),
    updatedAt: query.updatedAt.toISOString(),
  };
}

function publicMigration(migration: SiteSqlStoredMigration): SiteSqlMigrationResponse {
  return {
    ordinal: migration.ordinal,
    name: migration.name,
    sql: migration.sql,
    checksum: migration.checksum,
    createdAt: migration.createdAt.toISOString(),
  };
}

export function siteSqlChecksum(sql: string): string {
  return createHash("sha256").update(sql).digest("hex");
}

// ---------------------------------------------------------------------------
// Management
// ---------------------------------------------------------------------------

export async function describeSiteSql(
  deps: SiteSqlDeps,
  authority: SiteSqlAuthority,
  siteId: string,
): Promise<SiteSqlDescribeResponse> {
  return guarded(async () => {
    const resolved = await resolve(deps, authority, siteId, { management: true });
    const [database, migrations, queries, limits] = await Promise.all([
      getSiteSqlDatabase(deps.db, resolved.scope),
      listSiteSqlMigrations(deps.db, resolved.scope),
      listSiteSqlQueries(deps.db, resolved.scope),
      limitsFor(deps, resolved.scope),
    ]);
    return {
      siteId,
      available: resolved.offered,
      enabled: database?.enabled ?? false,
      // Left out while none was chosen (read as app).
      ...(database?.audience ? { audience: database.audience } : {}),
      migrations: migrations.map(publicMigration),
      queries: queries.map(publicQuery),
      usage: {
        storageBytes: database?.storageBytes ?? 0,
        rowsReadThisMonth: database?.rowsReadThisMonth ?? 0,
        rowsWrittenThisMonth: database?.rowsWrittenThisMonth ?? 0,
      },
      limits,
    };
  });
}

/**
 * Turn Site SQL on or off for one Site, and set who its database is for.
 * Turning it off keeps the data and definitions. A members-only database's
 * audience is widened only while no table holds rows: they may be data from
 * the workspace's shared accounts. Shared-account writes hold the same
 * database row lock, so none lands between the check and the change. Both
 * settings change in one transaction: a refused change changes neither, nor
 * creates the database.
 */
export async function setSiteSqlSettings(
  deps: SiteSqlDeps,
  authority: SiteSqlAuthority,
  siteId: string,
  request: { enabled?: boolean | undefined; audience?: SiteDataAudience | undefined },
): Promise<SiteSqlDescribeResponse> {
  await guarded(async () => {
    const resolved = await resolve(deps, authority, siteId, { management: true });
    if (request.enabled) requireGateway(resolved);
    const actor = resolved.access.caller.actor;
    try {
      await updateSiteSqlSettings(deps.db, resolved.scope, request, actor, async () => {
        const gateway = requireGateway(resolved, "configured");
        const inspected = await callSiteDb<SiteDbInspectResponse>(
          gateway,
          siteId,
          "inspect",
          {},
          siteSqlTransport.fetch,
        );
        const held = inspected.tables.filter(
          (table) => table.type === "table" && table.rowCount > 0,
        );
        if (held.length > 0)
          throw new SiteSqlError(
            "conflict",
            `This app's database is for workspace members only and ${held.map((table) => table.name).join(", ")} ${held.length === 1 ? "holds" : "hold"} rows, so its audience can't be widened. Reset the database first, or keep it members-only.`,
            { reason: "audience_locked" },
          );
      });
    } catch (error) {
      if (error instanceof SiteSqlStoreError && error.code === "not_found")
        throw new SiteSqlError("disabled", error.message);
      throw error;
    }
  });
  return describeSiteSql(deps, authority, siteId);
}

/**
 * Rows the app's database holds across its tables, for a manager planning a
 * change of its audience (app packages): null when it has no database or the
 * gateway can't be reached, so a plan never assumes it is empty.
 */
export async function countSiteSqlRows(
  deps: SiteSqlDeps,
  authority: SiteSqlAuthority,
  siteId: string,
): Promise<number | null> {
  return guarded(async () => {
    const resolved = await resolve(deps, authority, siteId, { management: true });
    if (!resolved.gateway) return null;
    if (!(await getSiteSqlDatabase(deps.db, resolved.scope))) return null;
    try {
      const inspected = await callSiteDb<SiteDbInspectResponse>(
        resolved.gateway,
        siteId,
        "inspect",
        {},
        siteSqlTransport.fetch,
      );
      return inspected.tables
        .filter((table) => table.type === "table")
        .reduce((total, table) => total + table.rowCount, 0);
    } catch {
      return null;
    }
  });
}

/** Create, replace or delete (`request` null) a named query. */
export async function defineSiteSqlQuery(
  deps: SiteSqlDeps,
  authority: SiteSqlAuthority,
  siteId: string,
  name: string,
  request: SiteSqlQueryDefinitionRequest | null,
): Promise<{ query: SiteSqlQueryResponse | null; created: boolean; deleted: boolean }> {
  return guarded(async () => {
    const resolved = await resolve(deps, authority, siteId, { management: true });
    if (!SITE_SQL_NAME.test(name))
      throw new SiteSqlError(
        "validation",
        "A query name is a letter, then letters, digits, - or _",
      );
    await requireDatabase(deps, resolved, { enabled: false });
    if (request === null) {
      const deleted = await deleteSiteSqlQuery(deps.db, resolved.scope, name);
      if (!deleted) throw new SiteSqlError("not_found", `No query named ${name}`);
      return { query: null, created: false, deleted: true };
    }
    const compiled = compileOrThrow(request.sql, "named");
    const statement = compiled.statements[0]!;
    const stored = await upsertSiteSqlQuery(
      deps.db,
      resolved.scope,
      {
        name,
        sql: request.sql,
        mode: statement.kind === "write" ? "write" : "read",
        params: compiled.paramNames,
        audience: request.audience ?? "signed_in",
        description: request.description ?? null,
        maxRows: request.maxRows ?? null,
      },
      resolved.access.caller.actor,
    );
    return { query: publicQuery(stored.query), created: stored.created, deleted: false };
  });
}

type MigrationEntry = { name: string; sql: string; checksum: string; position: number };

function migrationEntry(migration: SiteSqlStoredMigration): MigrationEntry {
  return {
    name: migration.name,
    sql: migration.sql,
    checksum: migration.checksum,
    position: migration.ordinal,
  };
}

/** Split migrations into calls of at most MIGRATE_CALL_BYTES of JSON each. */
function migrationBatches(entries: readonly MigrationEntry[]): MigrationEntry[][] {
  const batches: MigrationEntry[][] = [];
  let current: MigrationEntry[] = [];
  let bytes = 0;
  for (const entry of entries) {
    const size = Buffer.byteLength(JSON.stringify(entry), "utf8");
    if (size > MIGRATE_CALL_BYTES)
      throw new SiteSqlError(
        "validation",
        `Migration ${entry.name} is too large to apply in one call; split it into smaller migrations`,
        { migration: entry.name, limit: MIGRATE_CALL_BYTES },
      );
    if (current.length > 0 && bytes + size > MIGRATE_CALL_BYTES) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(entry);
    bytes += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/**
 * Apply migrations in the Durable Object in bounded calls, in order.
 * `rebuild` empties the database on the first call only (later calls add the
 * rest), and still makes one call when there is nothing to apply.
 */
async function applyMigrations(
  gateway: SiteSqlGatewayConfig,
  siteId: string,
  entries: readonly MigrationEntry[],
  options: { rebuild: boolean; maxDatabaseBytes: number },
  usage: Usage,
): Promise<string[]> {
  const batches = migrationBatches(entries);
  if (batches.length === 0 && options.rebuild) batches.push([]);
  const applied: string[] = [];
  for (const [index, batch] of batches.entries()) {
    const response = await callSiteDb<SiteDbMigrateResponse>(
      gateway,
      siteId,
      "migrate",
      {
        migrations: batch,
        ...(options.rebuild && index === 0 ? { rebuild: true } : {}),
        maxDatabaseBytes: options.maxDatabaseBytes,
      },
      siteSqlTransport.fetch,
    );
    addUsage(usage, response);
    applied.push(...response.applied);
  }
  return applied;
}

/**
 * Add a migration: checked against the Site's migration SQL cap, applied in
 * the Durable Object together with any earlier migration it is missing (only
 * those are sent, in bounded calls), then recorded in Postgres, all under the
 * Site's database lock.
 */
export async function migrateSiteSql(
  deps: SiteSqlDeps,
  authority: SiteSqlAuthority,
  siteId: string,
  request: { name: string; sql: string },
  options: { profileKind?: SiteSqlProfileKind } = {},
): Promise<SiteSqlMigrateResponse> {
  return guarded(async () => {
    const resolved = await resolve(deps, authority, siteId, { management: true });
    const gateway = requireGateway(resolved);
    await requireDatabase(deps, resolved, { enabled: true });
    if (!SITE_SQL_NAME.test(request.name))
      throw new SiteSqlError(
        "validation",
        "A migration name is a letter, then letters, digits, - or _",
      );
    const compiled = compileOrThrow(request.sql, "script");
    if (compiled.paramNames.length > 0)
      throw new SiteSqlError("validation", "Migrations cannot use :parameters");
    await requireSitePlatformOpen(deps, "sql_write");
    await requirePlatformQuota(deps, resolved, true);
    const limits = await limitsFor(deps, resolved.scope, options.profileKind);
    await consume(deps, resolved, limits);
    const checksum = siteSqlChecksum(request.sql);
    const actor = resolved.access.caller.actor;
    const usage = newUsage();
    try {
      const { migration, applied } = await withSiteSqlDatabaseLock(
        deps.db,
        resolved.scope,
        async (tx, locked) => {
          const existing = await listSiteSqlMigrations(tx, resolved.scope);
          if (existing.some((entry) => entry.name === request.name))
            throw new SiteSqlError("conflict", `A migration named ${request.name} already exists`);
          if (
            (await siteSqlMigrationBytes(tx, resolved.scope)) +
              Buffer.byteLength(request.sql, "utf8") >
            SITE_SQL_HARD_LIMITS.migrationBytesPerSite
          )
            throw siteSqlMigrationQuotaError();
          const inspected = await callSiteDb<SiteDbInspectResponse>(
            gateway,
            siteId,
            "inspect",
            { migrationsOnly: true },
            siteSqlTransport.fetch,
          );
          addUsage(usage, inspected);
          const inDatabase = new Map(
            inspected.migrations.map((entry) => [entry.name, entry.checksum]),
          );
          const pending = existing
            .filter((entry) => inDatabase.get(entry.name) !== entry.checksum)
            .map(migrationEntry);
          pending.push({
            name: request.name,
            sql: request.sql,
            checksum,
            position: locked.migrationCount + 1,
          });
          const appliedNow = await applyMigrations(
            gateway,
            siteId,
            pending,
            { rebuild: false, maxDatabaseBytes: limits.storageBytesPerSite },
            usage,
          );
          const appended = await appendSiteSqlMigration(
            tx,
            resolved.scope,
            { name: request.name, sql: request.sql, checksum },
            actor,
          );
          return { migration: appended, applied: appliedNow };
        },
      );
      return { migration: publicMigration(migration), applied };
    } finally {
      await meter(deps, resolved, usage, { countTowardCaps: false });
    }
  });
}

/**
 * Reset the Site's database. `schema: "keep"` (default) empties it and applies
 * every migration again in bounded calls (a rebuild from Postgres); `schema:
 * "drop"` deletes the database and forgets every migration and named query,
 * and works whenever the gateway is configured.
 */
export async function resetSiteSql(
  deps: SiteSqlDeps,
  authority: SiteSqlAuthority,
  siteId: string,
  request: { schema?: "keep" | "drop" | undefined },
): Promise<SiteSqlResetResponse> {
  return guarded(async () => {
    const resolved = await resolve(deps, authority, siteId, { management: true });
    const drop = request.schema === "drop";
    const gateway = requireGateway(resolved, drop ? "configured" : "offered");
    await requireDatabase(deps, resolved, { enabled: false });
    const limits = await limitsFor(deps, resolved.scope);
    await consume(deps, resolved, limits);
    const actor = resolved.access.caller.actor;
    const usage = newUsage();
    try {
      const applied = await withSiteSqlDatabaseLock(deps.db, resolved.scope, async (tx) => {
        if (drop) {
          const reset = await callSiteDb<SiteDbMeter>(
            gateway,
            siteId,
            "reset",
            {},
            siteSqlTransport.fetch,
          );
          addUsage(usage, reset);
          await clearSiteSqlDefinitions(tx, resolved.scope, actor);
          await markSiteSqlRebuilt(tx, resolved.scope, reset.databaseBytes);
          return [] as string[];
        }
        const migrations = await listSiteSqlMigrations(tx, resolved.scope);
        let rebuilt: string[];
        try {
          rebuilt = await applyMigrations(
            gateway,
            siteId,
            migrations.map(migrationEntry),
            { rebuild: true, maxDatabaseBytes: limits.storageBytesPerSite },
            usage,
          );
        } catch (error) {
          // The first call empties the database, so a failure on the way
          // leaves it partly rebuilt: say so, and how to finish.
          const failure = toSiteSqlError(error);
          if (!(failure instanceof SiteSqlError)) throw error;
          throw new SiteSqlError(
            failure.code,
            `${failure.message.replace(/\.?$/u, ".")} The database may be emptied and only partly rebuilt; run the reset again to finish rebuilding it from the migrations.`,
            { ...failure.details, partialRebuild: true },
          );
        }
        await markSiteSqlRebuilt(tx, resolved.scope, usage.databaseBytes);
        return rebuilt;
      });
      // The rows are gone, so the database's stored tool data marks stop counting.
      await resetToolData(deps, resolved.scope, resolved.scope.siteId, siteToolDataTarget("sql"));
      return { applied, droppedSchema: drop };
    } finally {
      await meter(deps, resolved, usage, { countTowardCaps: false });
    }
  });
}

/**
 * The Durable Object's tables, columns, row counts and applied migrations.
 * Works whenever the gateway is configured.
 */
export async function inspectSiteSql(
  deps: SiteSqlDeps,
  authority: SiteSqlAuthority,
  siteId: string,
): Promise<SiteSqlInspectResponse> {
  return guarded(async () => {
    const resolved = await resolve(deps, authority, siteId, { management: true });
    const gateway = requireGateway(resolved, "configured");
    await requireDatabase(deps, resolved, { enabled: false });
    const limits = await limitsFor(deps, resolved.scope);
    await consume(deps, resolved, limits);
    const inspected = await callSiteDb<SiteDbInspectResponse>(
      gateway,
      siteId,
      "inspect",
      {},
      siteSqlTransport.fetch,
    );
    const usage = newUsage();
    addUsage(usage, inspected);
    await meter(deps, resolved, usage, { countTowardCaps: false });
    const applied = new Set(inspected.migrations.map((migration) => migration.name));
    const migrations = await listSiteSqlMigrations(deps.db, resolved.scope);
    const { rowsRead: _read, rowsWritten: _written, ...rest } = inspected;
    return {
      ...rest,
      pendingMigrations: migrations
        .filter((migration) => !applied.has(migration.name))
        .map((migration) => migration.name),
    };
  });
}

/** Workspace deletion drops this many Site databases at a time. */
const DROP_CONCURRENCY = 4;

/** Each drop call gets at most this long. */
const DROP_CALL_TIMEOUT_MS = 5_000;

/** No drop starts after this long, so a large workspace cannot hold the request. */
const DROP_DEADLINE_MS = 20_000;

export type SiteSqlDropResult = {
  status: "configured" | "not_configured";
  dropped: string[];
  failed: string[];
  skipped: string[];
  /** Why each failed id failed. */
  errors: Record<string, string>;
};

/**
 * Drop the data of Site databases whose workspace was deleted: a few at a
 * time, each call bounded, none started after a deadline. Ids that failed or
 * were not tried are logged in one structured line and returned, so the
 * caller keeps its cleanup record and retries them (docs/site-data.md,
 * "Workspace deletion"). A reset counts as dropped only when the gateway
 * confirms no copy is left (`SITE_DB_LEGACY_ERASE_HEADER: erased`); one whose
 * frozen legacy (pre-EU) copy could not be erased yet, or from an earlier
 * gateway release that does not say, has failed. `signal` stops the drops:
 * none starts after it, and calls in flight are abandoned as not tried.
 */
export async function dropSiteSqlDatabases(
  deps: { settings?: SiteSqlDeps["settings"] | undefined },
  siteIds: readonly string[],
  context: { workspaceId?: string; signal?: AbortSignal; deadline?: number } = {},
): Promise<SiteSqlDropResult> {
  const configured = deps.settings ? siteSqlGatewayConfig(deps.settings) : null;
  const result: SiteSqlDropResult = {
    status: configured ? "configured" : "not_configured",
    dropped: [],
    failed: [],
    skipped: [],
    errors: {},
  };
  if (!configured || siteIds.length === 0) return result;
  const gateway = {
    ...configured,
    timeoutMs: Math.min(configured.timeoutMs, DROP_CALL_TIMEOUT_MS),
  };
  const deadline = Math.min(Date.now() + DROP_DEADLINE_MS, context.deadline ?? Infinity);
  const signal = context.signal;
  const errors = result.errors;
  let next = 0;
  const worker = async () => {
    while (next < siteIds.length) {
      const siteId = siteIds[next]!;
      next += 1;
      if (Date.now() >= deadline || signal?.aborted) {
        result.skipped.push(siteId);
        continue;
      }
      try {
        let erasure = null as string | null;
        await callSiteDb<SiteDbMeter>(gateway, siteId, "reset", {}, async (input, init) => {
          const response = await siteSqlTransport.fetch(
            input,
            signal && init.signal
              ? { ...init, signal: AbortSignal.any([init.signal, signal]) }
              : init,
          );
          erasure = response.headers.get(SITE_DB_LEGACY_ERASE_HEADER);
          return response;
        });
        if (erasure === "erased") {
          result.dropped.push(siteId);
        } else {
          result.failed.push(siteId);
          errors[siteId] =
            erasure === "pending"
              ? "The legacy copy of the app database is not erased yet"
              : "The Site gateway did not confirm that every copy is erased (an earlier release?)";
        }
      } catch (error) {
        if (signal?.aborted) {
          // Abandoned, not failed: a reset is idempotent and is simply tried again.
          result.skipped.push(siteId);
          continue;
        }
        result.failed.push(siteId);
        errors[siteId] = errorMessage(error).slice(0, 200);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(DROP_CONCURRENCY, siteIds.length) }, worker));
  if (result.failed.length > 0 || result.skipped.length > 0)
    console.warn("[site-sql] app databases left in Durable Objects after workspace deletion", {
      workspaceId: context.workspaceId ?? null,
      failedSiteIds: result.failed,
      skippedSiteIds: result.skipped,
      errors,
    });
  return result;
}
