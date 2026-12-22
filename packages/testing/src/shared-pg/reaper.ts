import postgres from "postgres";
import {
  currentProcessIdentity,
  isPerTestDatabaseName,
  ownerStatus,
  parseDatabaseOwnerComment,
  parseTemplateStamp,
  quoteIdent,
  quoteLiteral,
  templateStampComment,
} from "./ownership";
import {
  DEFAULT_FOREIGN_IDLE_WINDOW_MS,
  DEFAULT_IDLE_WINDOW_MS,
  DEFAULT_MAX_TEMPLATE_DROPS,
  DEFAULT_TEMPLATE_KEEP,
  DEFAULT_TEMPLATE_MIN_IDLE_MS,
  DEFAULT_TEMPLATE_REAPER_STAMP_RETENTION_MS,
  DEFAULT_TEMPLATE_RETENTION_MS,
  DEFAULT_UNOWNED_ROLE_IDLE_WINDOW_MS,
  type DatabaseRow,
  type ObservationState,
  type ReapOptions,
  type ReapResult,
  readObservations,
  short,
  writeObservations,
} from "./reap-options";
import { isTemplateDatabaseName, reapScratchRoles } from "./scratch-roles";

/**
 * One reaping pass. Never throws: every failure (unreachable server, failed
 * drop, lock timeout, missing privilege) is recorded in `errors`.
 */
export async function reapOrphanedTestDatabases(options: ReapOptions): Promise<ReapResult> {
  const result: ReapResult = {
    dropped: [],
    kept: 0,
    templatesDropped: [],
    rolesDropped: [],
    errors: [],
    complete: true,
  };
  const now = options.now ?? Date.now;
  const started = now();
  const scopePrefix = options.scopePrefix ?? "og_";
  const templatePrefix = options.templatePrefix ?? "og_test_template_";
  const idleWindowMs = options.idleWindowMs ?? DEFAULT_IDLE_WINDOW_MS;
  const foreignIdleWindowMs = Math.max(
    idleWindowMs,
    options.foreignIdleWindowMs ?? DEFAULT_FOREIGN_IDLE_WINDOW_MS,
  );
  const maxDrops = options.maxDrops ?? 200;
  const deadline = started + (options.deadlineMs ?? 5 * 60_000);
  const halted = () => now() > deadline || options.shouldStop?.() === true;
  const here = options.here ?? currentProcessIdentity();
  const sameMachine = options.sameMachineServer === true;
  let sql: postgres.Sql | null = null;
  try {
    sql = postgres(options.adminUrl, {
      max: 1,
      connect_timeout: 10,
      onnotice: () => undefined,
      // Never wait on a database someone is creating, cloning or dropping.
      connection: { lock_timeout: 2000, statement_timeout: 120_000, application_name: "og-reaper" },
    });
    const rows = (await sql`
      SELECT d.oid::text AS oid, d.datname, d.datistemplate,
             shobj_description(d.oid, 'pg_database') AS comment,
             -- Autovacuum is not a user (it visits any database that was ever
             -- connected to, and DROP DATABASE stops it); anything else counts.
             (SELECT count(*)::int FROM pg_stat_activity a
               WHERE a.datid = d.oid
                 AND a.backend_type IS DISTINCT FROM 'autovacuum worker') AS connections,
             coalesce(s.sessions, 0)::text AS sessions
        FROM pg_database d
        LEFT JOIN pg_stat_database s ON s.datid = d.oid
       WHERE starts_with(d.datname, ${scopePrefix})
    `) as unknown as DatabaseRow[];

    const observations = await readObservations(options.observationsPath);
    const nextObservations: ObservationState = { databases: {}, roles: {} };
    const candidates: DatabaseRow[] = [];
    for (const row of rows) {
      if (row.datistemplate) continue;
      // A template-named database that is not (or no longer) marked as a
      // template: a crashed build or a prune interrupted after unmarking.
      // A build in progress opens separate connections with short gaps
      // between them, but each one starts a new session, so the idle rule
      // (no new session across the whole window) still never drops it.
      const unmarkedTemplate = isTemplateDatabaseName(row.datname, templatePrefix);
      if (!unmarkedTemplate && !isPerTestDatabaseName(row.datname, scopePrefix, templatePrefix)) {
        continue;
      }
      if (row.connections > 0) {
        result.kept += 1;
        continue;
      }
      // A half-dropped ("invalid") database is usually its owner's drop in
      // progress, so it takes the same owner and idle rules as any other.
      const owner = parseDatabaseOwnerComment(row.comment);
      if (!owner && row.comment && !unmarkedTemplate) {
        // Someone annotated it, for example retainTestDatabase(): keep it.
        result.kept += 1;
        continue;
      }
      const status = owner ? ownerStatus(owner, here, options.probe, { sameMachine }) : "unknown";
      if (status === "dead") {
        candidates.push(row);
        continue;
      }
      if (status === "alive") {
        result.kept += 1;
        continue;
      }
      // Unknown owner: orphan only after staying idle across the window. An
      // owner we cannot check (another host or pid namespace) may simply not
      // have connected yet, so it gets a much longer window.
      const window = owner ? foreignIdleWindowMs : idleWindowMs;
      const previous = observations.databases[row.datname];
      const since =
        previous && previous.oid === row.oid && previous.sessions === row.sessions
          ? previous.since
          : now();
      nextObservations.databases[row.datname] = { oid: row.oid, sessions: row.sessions, since };
      if (now() - since >= window) {
        candidates.push(row);
      } else {
        result.kept += 1;
      }
    }

    for (const row of candidates) {
      if (result.dropped.length >= maxDrops || halted()) {
        result.kept += 1;
        result.complete = false;
        continue;
      }
      if (options.dryRun) {
        result.dropped.push(row.datname);
        continue;
      }
      try {
        // No FORCE: a database that gained a connection fails here and is kept.
        await sql.unsafe(`DROP DATABASE ${quoteIdent(row.datname)}`);
        result.dropped.push(row.datname);
        delete nextObservations.databases[row.datname];
      } catch (error) {
        delete nextObservations.databases[row.datname];
        // Already gone (its owner or another reaper dropped it): not ours.
        if ((error as { code?: unknown })?.code === "3D000") continue;
        result.kept += 1;
        nextObservations.databases[row.datname] = observations.databases[row.datname] ?? {
          oid: row.oid,
          sessions: row.sessions,
          since: now(),
        };
        result.errors.push(`${row.datname}: ${short(error)}`);
        continue;
      }
      // acquireOwnerMigratedTestDatabase's per-database login role.
      const ownerRole = `${row.datname}_owner`.slice(0, 63);
      try {
        const [role] = await sql`SELECT 1 FROM pg_roles WHERE rolname = ${ownerRole}`;
        if (role) await sql.unsafe(`DROP ROLE IF EXISTS ${quoteIdent(ownerRole)}`);
      } catch (error) {
        result.errors.push(`${ownerRole}: ${short(error)}`);
      }
    }

    await reapScratchRoles(sql, {
      // A pass confined to a scope never judges roles outside it either.
      rolePrefix:
        options.rolePrefix ??
        (options.scopePrefix && options.scopePrefix !== "og_"
          ? `${options.scopePrefix}bypass_`
          : undefined),
      scopePrefix,
      templatePrefix,
      adminUrl: options.adminUrl,
      withTemplateLock: options.withTemplateLock ?? ((fn) => fn()),
      observations,
      nextObservations,
      idleWindowMs,
      foreignIdleWindowMs,
      unownedRoleIdleWindowMs:
        options.unownedRoleIdleWindowMs ?? DEFAULT_UNOWNED_ROLE_IDLE_WINDOW_MS,
      maxDrops,
      halted,
      dryRun: options.dryRun === true,
      here,
      sameMachine,
      probe: options.probe,
      now,
      result,
    });

    try {
      if (!options.dryRun) await writeObservations(options.observationsPath, nextObservations);
    } catch (error) {
      result.errors.push(`observations: ${short(error)}`);
    }

    if (options.pruneTemplates === true && !options.dryRun) {
      await pruneStaleTemplates(sql, rows, {
        templatePrefix,
        protectedTemplates: new Set(options.protectedTemplates ?? []),
        retentionMs: options.templateRetentionMs ?? DEFAULT_TEMPLATE_RETENTION_MS,
        reaperStampRetentionMs: Math.min(
          options.templateReaperStampRetentionMs ?? DEFAULT_TEMPLATE_REAPER_STAMP_RETENTION_MS,
          options.templateRetentionMs ?? DEFAULT_TEMPLATE_RETENTION_MS,
        ),
        maxDrops: options.maxTemplateDrops ?? DEFAULT_MAX_TEMPLATE_DROPS,
        keep: options.templateKeep ?? DEFAULT_TEMPLATE_KEEP,
        minIdleMs: Math.min(
          options.templateMinIdleMs ?? DEFAULT_TEMPLATE_MIN_IDLE_MS,
          options.templateRetentionMs ?? DEFAULT_TEMPLATE_RETENTION_MS,
        ),
        withLock: options.withTemplateLock ?? ((fn) => fn()),
        now,
        halted,
        result,
      });
    }
  } catch (error) {
    result.errors.push(short(error));
  } finally {
    await sql?.end({ timeout: 5 }).catch(() => undefined);
  }
  return result;
}

async function pruneStaleTemplates(
  sql: postgres.Sql,
  rows: DatabaseRow[],
  context: {
    templatePrefix: string;
    protectedTemplates: Set<string>;
    retentionMs: number;
    reaperStampRetentionMs: number;
    maxDrops: number;
    keep: number;
    minIdleMs: number;
    withLock: <T>(fn: () => Promise<T>) => Promise<T>;
    now: () => number;
    halted: () => boolean;
    result: ReapResult;
  },
): Promise<void> {
  const { result } = context;
  const templates = rows
    .filter(
      (row) => row.datistemplate && isTemplateDatabaseName(row.datname, context.templatePrefix),
    )
    .map((row) => ({ row, stamp: parseTemplateStamp(row.comment) }));
  // The `keep` most recently cloned templates stay unless unused for the full
  // retention; any other template current code uses goes once idle for
  // `minIdleMs`. Templates only the reaper stamped belong to checkouts that
  // predate stamping, which keep using them without refreshing the stamp, so
  // they get their own, longer clock.
  const recent = new Set(
    templates
      .filter(({ stamp }) => stamp?.by === "harness")
      .sort((left, right) => right.stamp!.lastUsedAt - left.stamp!.lastUsedAt)
      .slice(0, context.keep)
      .map(({ row }) => row.datname),
  );
  const prunable: {
    row: DatabaseRow;
    lastUsedAt: number;
    minIdleMs: number;
  }[] = [];
  for (const { row, stamp } of templates) {
    if (context.protectedTemplates.has(row.datname)) continue;
    if (!stamp) {
      // Built by a checkout that predates stamping: start its clock now.
      try {
        await sql.unsafe(
          `COMMENT ON DATABASE ${quoteIdent(row.datname)} IS ${quoteLiteral(templateStampComment(context.now(), "reaper"))}`,
        );
      } catch (error) {
        result.errors.push(`${row.datname}: ${short(error)}`);
      }
      continue;
    }
    const idle = context.now() - stamp.lastUsedAt;
    const minIdleMs =
      stamp.by === "reaper"
        ? context.reaperStampRetentionMs
        : recent.has(row.datname)
          ? context.retentionMs
          : Math.min(context.minIdleMs, context.retentionMs);
    if (idle >= minIdleMs) prunable.push({ row, lastUsedAt: stamp.lastUsedAt, minIdleMs });
  }
  // Longest idle first, a few per pass: each drop briefly holds the lock that
  // every test acquisition on this machine takes. The next pass continues.
  prunable.sort((left, right) => left.lastUsedAt - right.lastUsedAt);
  if (prunable.length > context.maxDrops) result.complete = false;
  for (const { row, lastUsedAt, minIdleMs } of prunable.slice(0, context.maxDrops)) {
    if (context.halted()) {
      result.complete = false;
      break;
    }
    try {
      const dropped = await context.withLock(() =>
        dropTemplate(sql, row, lastUsedAt, { ...context, minIdleMs }),
      );
      if (dropped) result.templatesDropped.push(row.datname);
    } catch (error) {
      result.errors.push(`${row.datname}: ${short(error)}`);
    }
  }
}

/**
 * Drop one stale template. Called under the container lock, so no harness
 * process is building templates meanwhile. Every step is pinned to the oid
 * observed earlier, and a template that was used again (its stamp changed),
 * has a connection or a clone in progress is kept.
 */
async function dropTemplate(
  sql: postgres.Sql,
  row: DatabaseRow,
  observedLastUsedAt: number,
  context: { minIdleMs: number; now: () => number; result: ReapResult },
): Promise<boolean> {
  const [current] = await sql`
    SELECT shobj_description(d.oid, 'pg_database') AS comment,
           (SELECT count(*)::int FROM pg_stat_activity a
             WHERE (a.datid = d.oid AND a.backend_type IS DISTINCT FROM 'autovacuum worker')
                OR (position(d.datname IN coalesce(a.query, '')) > 0
                    AND a.state = 'active' AND a.pid <> pg_backend_pid())) AS busy
      FROM pg_database d
     WHERE d.oid = ${row.oid}::oid AND d.datname = ${row.datname} AND d.datistemplate`;
  if (!current) return false;
  const stamp = parseTemplateStamp(current.comment as string | null);
  if (
    !stamp ||
    stamp.lastUsedAt !== observedLastUsedAt ||
    context.now() - stamp.lastUsedAt < context.minIdleMs ||
    current.busy > 0
  ) {
    return false;
  }
  // PostgreSQL refuses to drop a template; unmark it first, and restore the
  // mark if the drop does not go through (for example a clone holds it).
  await sql`UPDATE pg_database SET datistemplate = false WHERE oid = ${row.oid}::oid AND datistemplate`;
  try {
    await sql.unsafe(`DROP DATABASE IF EXISTS ${quoteIdent(row.datname)}`);
    return true;
  } catch (error) {
    await sql`UPDATE pg_database SET datistemplate = true WHERE oid = ${row.oid}::oid`.catch(
      () => undefined,
    );
    context.result.errors.push(`${row.datname}: ${short(error)}`);
    return false;
  }
}
