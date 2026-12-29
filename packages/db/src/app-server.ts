import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type {
  AppServerManifest,
  AppServerRun,
  AppServerTrigger,
  ToolGatewayIdentity,
} from "@opengeni/contracts";
import { errorCauseAttributes, errorCauseMessage } from "@opengeni/observability";
import {
  rawRows,
  withoutSessionRlsActor,
  withRlsContext,
  withWorkspaceRls,
  type Database,
} from "./database";
import { DatabaseTransactionError } from "./persistence-errors";
import * as schema from "./schema";
import type { SiteDataSite } from "./site-data";
import {
  recordSitePlatformUsageInTransaction,
  type SitePlatformUsageRecord,
} from "./site-platform";
import { storedText } from "./stored-text";

/**
 * App server code (migration 1554, docs/app-server-code.md): the runs log
 * and a version's server manifest. Every read and write runs under the
 * workspace's row-level security.
 */

type Scope = { accountId: string; workspaceId: string };

type RunRecord = {
  id: string;
  site_id: string;
  version_id: string;
  trigger: AppServerTrigger;
  target: string;
  status: "running" | "ok" | "error";
  http_status: number | null;
  duration_ms: number;
  error: string | null;
  logs: string;
  viewer_subject_id: string | null;
  created_at: Date | string;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function toRun(record: RunRecord): AppServerRun {
  return {
    id: record.id,
    appId: record.site_id,
    versionId: record.version_id,
    trigger: record.trigger,
    target: record.target,
    status: record.status,
    httpStatus: record.http_status,
    durationMs: record.duration_ms,
    error: record.error,
    logs: record.logs,
    viewerSubjectId: record.viewer_subject_id,
    createdAt: new Date(record.created_at).toISOString(),
  };
}

/** What a failed write logs: the error's class and its database cause, never SQL or values. */
function failureFacts(error: unknown): Record<string, unknown> {
  const message = errorCauseMessage(error);
  return { ...errorCauseAttributes(error), ...(message ? { message } : {}) };
}

export type AppServerRunStart = {
  id: string;
  syncRunId?: string;
  siteId: string;
  versionId: string;
  trigger: AppServerTrigger;
  target: string;
  /** Who the run serves: `user:<subject>` or `guest:<visitor>`. */
  viewerSubjectId: string | null;
  /** A credential limited to selected workspaces started it. */
  limitedCredential?: boolean | undefined;
};

export type AppServerRunFinish = {
  id: string;
  siteId: string;
  status: "ok" | "error";
  httpStatus: number | null;
  /** The whole run, as recorded and shown. */
  durationMs: number;
  /**
   * How long the code may have run, metered as server_run_ms (at most
   * durationMs); 0 when the gateway never ran it.
   */
  ranMs: number;
  error: string | null;
  logs: string;
};

/**
 * Start one run under the app's rate limits: at most `perApp` runs of the
 * app, and `perViewer` runs for one viewer, started in the last minute. The
 * run is inserted as `running`, so concurrent bursts count too; an advisory
 * lock per app makes the check and the insert one step.
 */
export async function startAppServerRun(
  db: Database,
  scope: Scope,
  run: AppServerRunStart,
  limits: { perApp: number; perViewer: number; perGuests: number },
): Promise<"started" | "app_limit" | "viewer_limit" | "guest_limit"> {
  return await withRlsContext(db, scope, async (tx) => {
    await rawRows(
      tx,
      sql`select pg_advisory_xact_lock(hashtextextended(${`app_server_runs:${run.siteId}`}, 0))`,
    );
    const [counts] = await rawRows<{
      app: number | string;
      viewer: number | string;
      guests: number | string;
    }>(
      tx,
      sql`select count(*) as app,
          count(*) filter (where viewer_subject_id is not distinct from ${run.viewerSubjectId}) as viewer,
          count(*) filter (where viewer_subject_id like 'guest:%') as guests
        from app_server_runs
        where workspace_id = ${scope.workspaceId} and site_id = ${run.siteId}
          and created_at > now() - interval '1 minute'`,
    );
    if (Number(counts?.app ?? 0) >= limits.perApp) return "app_limit";
    if (Number(counts?.viewer ?? 0) >= limits.perViewer) return "viewer_limit";
    if (
      run.viewerSubjectId?.startsWith("guest:") &&
      Number(counts?.guests ?? 0) >= limits.perGuests
    )
      return "guest_limit";
    await rawRows(
      tx,
      sql`insert into app_server_runs (id, account_id, workspace_id, site_id, version_id, trigger,
          target, status, duration_ms, viewer_subject_id, sync_run_id, limited_credential)
        values (${run.id}, ${scope.accountId}, ${scope.workspaceId}, ${run.siteId}, ${run.versionId},
          ${run.trigger}, ${storedText(run.target, 600)}, 'running', 0, ${run.viewerSubjectId}, ${run.syncRunId ?? null},
          ${run.limitedCredential === true ? true : null}::boolean)`,
    );
    return "started";
  });
}

/**
 * End a run and meter it under the workspace's Site platform usage (its run
 * time, its calls back to Opengeni and its fetch bytes so far), once: only
 * the call that moves the run off `running` meters it. Rows past the
 * retention window in this workspace are pruned on the way. Returns the
 * workspace's platform usage after, or null when the run had already ended
 * or used nothing to meter (a run refused before its code ran writes no usage).
 *
 * The run's end never depends on its metering: when the one transaction that
 * ends, meters and prunes fails, the run is ended again with its metering in
 * a savepoint and no prune (the next run prunes). The `running` guard makes
 * that safe after a first attempt that did commit (its COMMIT reply lost):
 * the run is no longer `running`, so it is neither ended nor metered twice.
 * Usage goes unrecorded only when its write fails in both attempts, and that
 * is logged with the amounts. A first attempt that never got a connection
 * isn't repeated: admission already retried it.
 */
export async function finishAppServerRun(
  db: Database,
  scope: Scope,
  run: AppServerRunFinish,
  keptDays: number,
): Promise<SitePlatformUsageRecord | null> {
  try {
    return await endAppServerRun(db, scope, run, keptDays);
  } catch (error) {
    if (error instanceof DatabaseTransactionError && error.stage === "admission") throw error;
    console.warn("[app-server] ending a run again, its metering kept apart", {
      runId: run.id,
      siteId: run.siteId,
      workspaceId: scope.workspaceId,
      ...failureFacts(error),
    });
    return await endAppServerRun(db, scope, run, null);
  }
}

/** One attempt: `keptDays` null is the retry, metering in a savepoint and pruning nothing. */
async function endAppServerRun(
  db: Database,
  scope: Scope,
  run: AppServerRunFinish,
  keptDays: number | null,
): Promise<SitePlatformUsageRecord | null> {
  return await withRlsContext(db, scope, async (tx) => {
    const [ended] = await rawRows<{
      duration_ms: number | string;
      host_calls: number | string;
      outbound_bytes: number | string;
    }>(
      tx,
      sql`update app_server_runs set status = ${run.status},
          http_status = ${run.httpStatus !== null && run.httpStatus >= 100 && run.httpStatus <= 599 ? run.httpStatus : null},
          duration_ms = ${Math.max(0, Math.round(run.durationMs))},
          error = ${run.error === null ? null : storedText(run.error, 2000)},
          logs = ${storedText(run.logs, 8000)}
        where id = ${run.id} and workspace_id = ${scope.workspaceId} and site_id = ${run.siteId}
          and status = 'running'
        returning duration_ms, host_calls, outbound_bytes`,
    );
    const metered = ended
      ? {
          serverRunMs: Math.min(Number(ended.duration_ms), Math.max(0, Math.round(run.ranMs))),
          serverHostCalls: Number(ended.host_calls),
          serverOutboundBytes: Number(ended.outbound_bytes),
        }
      : null;
    const change = metered && Object.values(metered).some((amount) => amount > 0) ? metered : null;
    if (keptDays === null) {
      if (!change) return null;
      try {
        return await tx.transaction(
          async (savepoint) =>
            await recordSitePlatformUsageInTransaction(
              savepoint as unknown as Database,
              scope,
              change,
            ),
        );
      } catch (error) {
        console.error("[app-server] a run ended without its usage recorded", {
          runId: run.id,
          siteId: run.siteId,
          workspaceId: scope.workspaceId,
          ...change,
          ...failureFacts(error),
        });
        return null;
      }
    }
    const usage = change ? await recordSitePlatformUsageInTransaction(tx, scope, change) : null;
    // Bounded: a few old rows per run at most, using the (workspace, created_at) index.
    await rawRows(
      tx,
      sql`delete from app_server_runs where id in (
          select id from app_server_runs
          where workspace_id = ${scope.workspaceId}
            and created_at < now() - make_interval(days => ${keptDays})
          order by created_at limit 50)`,
    );
    return usage;
  });
}

/**
 * Add one fetch's bytes (sent and received) to a run. A run still going
 * meters them when it ends; for a run that has already ended (the fetch
 * outlived it) they are metered here, at once. Returns the workspace's
 * platform usage when metered here, else null.
 */
export async function addAppServerRunOutboundBytes(
  db: Database,
  scope: Scope,
  input: { runId: string; siteId: string; bytes: number },
): Promise<SitePlatformUsageRecord | null> {
  const bytes = Math.max(0, Math.trunc(input.bytes));
  if (bytes === 0 || !UUID.test(input.runId)) return null;
  return await withRlsContext(db, scope, async (tx) => {
    const [row] = await rawRows<{ status: string }>(
      tx,
      sql`update app_server_runs set outbound_bytes = outbound_bytes + ${bytes}
        where id = ${input.runId} and workspace_id = ${scope.workspaceId}
          and site_id = ${input.siteId}
        returning status`,
    );
    if (row?.status === "running") return null;
    // Ended (or pruned): the run was already metered, so these bytes are metered now.
    return await recordSitePlatformUsageInTransaction(tx, scope, { serverOutboundBytes: bytes });
  });
}

/**
 * Count one call back to Opengeni against a live run: the run must be the
 * app's and version's, still `running` and inside its deadline, and under
 * `limit` calls. The API enforces this whatever the code does in its isolate.
 * Returns the run's viewer and whether a limited credential started it (both
 * recorded by the API at start) for per-call checks.
 */
export async function claimAppServerHostCall(
  db: Database,
  scope: Scope,
  call: { runId: string; siteId: string; versionId: string; limit: number; maxAgeMs: number },
): Promise<{
  outcome: "ok" | "ended" | "limit";
  viewerSubjectId: string | null;
  limitedCredential: boolean;
}> {
  const ended = { outcome: "ended", viewerSubjectId: null, limitedCredential: false } as const;
  if (!UUID.test(call.runId)) return ended;
  return await withRlsContext(db, scope, async (tx) => {
    const [row] = await rawRows<{
      host_calls: number | string;
      viewer_subject_id: string | null;
      limited_credential: boolean | null;
    }>(
      tx,
      sql`update app_server_runs set host_calls = host_calls + 1
        where id = ${call.runId} and workspace_id = ${scope.workspaceId}
          and site_id = ${call.siteId} and version_id = ${call.versionId}
          and status = 'running'
          and created_at > now() - make_interval(secs => ${call.maxAgeMs / 1000})
        returning host_calls, viewer_subject_id, limited_credential`,
    );
    if (!row) return ended;
    return {
      outcome: Number(row.host_calls) > call.limit ? "limit" : "ok",
      viewerSubjectId: row.viewer_subject_id,
      limitedCredential: row.limited_credential === true,
    };
  });
}

/** One run of an app, or null. */
export async function getAppServerRun(
  db: Database,
  scope: Scope,
  siteId: string,
  runId: string,
): Promise<AppServerRun | null> {
  if (!UUID.test(siteId) || !UUID.test(runId)) return null;
  return await withRlsContext(db, scope, async (tx) => {
    const [row] = await rawRows<RunRecord>(
      tx,
      sql`select id, site_id, version_id, trigger, target, status, http_status, duration_ms,
          error, logs, viewer_subject_id, created_at
        from app_server_runs
        where id = ${runId} and workspace_id = ${scope.workspaceId} and site_id = ${siteId}`,
    );
    return row ? toRun(row) : null;
  });
}

/** Runs of one app, newest first. */
export async function listAppServerRuns(
  db: Database,
  scope: Scope,
  siteId: string,
  options: { limit: number; status?: "running" | "ok" | "error"; before?: string },
): Promise<AppServerRun[]> {
  if (!UUID.test(siteId)) return [];
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit)));
  const before = options.before ? new Date(options.before) : null;
  return await withRlsContext(db, scope, async (tx) =>
    (
      await rawRows<RunRecord>(
        tx,
        sql`select id, site_id, version_id, trigger, target, status, http_status, duration_ms,
            error, logs, viewer_subject_id, created_at
          from app_server_runs
          where workspace_id = ${scope.workspaceId} and site_id = ${siteId}
            ${options.status ? sql`and status = ${options.status}` : sql``}
            ${before && !Number.isNaN(before.getTime()) ? sql`and created_at < ${before.toISOString()}` : sql``}
          order by created_at desc, id desc
          limit ${limit}`,
      )
    ).map(toRun),
  );
}

/** Runs and errors of one app since `since`, its newest error, and whether its newest finished run failed. */
export async function summarizeAppServerRuns(
  db: Database,
  scope: Scope,
  siteId: string,
  since: Date,
): Promise<{
  runs: number;
  errors: number;
  lastError: { message: string; at: string } | null;
  lastRunFailed: boolean;
}> {
  if (!UUID.test(siteId)) return { runs: 0, errors: 0, lastError: null, lastRunFailed: false };
  return await withRlsContext(db, scope, async (tx) => {
    const [counts] = await rawRows<{ runs: number | string; errors: number | string }>(
      tx,
      sql`select count(*) as runs, count(*) filter (where status = 'error') as errors
        from app_server_runs
        where workspace_id = ${scope.workspaceId} and site_id = ${siteId}
          and created_at >= ${since.toISOString()}`,
    );
    const [last] = await rawRows<{ error: string | null; created_at: Date | string }>(
      tx,
      sql`select error, created_at from app_server_runs
        where workspace_id = ${scope.workspaceId} and site_id = ${siteId}
          and status = 'error' and created_at >= ${since.toISOString()}
        order by created_at desc limit 1`,
    );
    const [newest] = await rawRows<{ status: string }>(
      tx,
      sql`select status from app_server_runs
        where workspace_id = ${scope.workspaceId} and site_id = ${siteId} and status <> 'running'
        order by created_at desc, id desc limit 1`,
    );
    return {
      runs: Number(counts?.runs ?? 0),
      errors: Number(counts?.errors ?? 0),
      lastError: last
        ? { message: last.error ?? "Failed", at: new Date(last.created_at).toISOString() }
        : null,
      lastRunFailed: newest?.status === "error",
    };
  });
}

/** A version's server manifest, or null (no such version, or no server code). */
export async function getAppServerManifest(
  db: Database,
  workspaceId: string,
  siteId: string,
  versionId: string,
): Promise<AppServerManifest | null> {
  if (!UUID.test(siteId) || !UUID.test(versionId)) return null;
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({ serverManifest: schema.workspaceArtifactVersions.serverManifest })
      .from(schema.workspaceArtifactVersions)
      .where(
        and(
          eq(schema.workspaceArtifactVersions.workspaceId, workspaceId),
          eq(schema.workspaceArtifactVersions.artifactId, siteId),
          eq(schema.workspaceArtifactVersions.id, versionId),
        ),
      )
      .limit(1);
    return row?.serverManifest ?? null;
  });
}

/** The server code an app currently serves, and on whose authority it runs. */
export type AppServerDeployment = {
  accountId: string;
  workspaceId: string;
  siteId: string;
  status: "active" | "archived";
  versionId: string;
  manifest: AppServerManifest | null;
  requestedTools: ToolGatewayIdentity[];
  /**
   * The person who made this version the current one (its latest publish or
   * rollback), else who created it: the code runs on their authority while
   * they still manage the app. When an agent did it, this is the person whose
   * turn the agent was acting on, not the agent's own service subject.
   */
  deployerSubjectId: string;
};

/**
 * The app's current version and its server code. With `versionId`, only
 * that version while it is still the current one (null otherwise), so a run
 * started for a version that was since replaced or rolled back stops.
 */
export async function getAppServerDeployment(
  db: Database,
  workspaceId: string,
  siteId: string,
  versionId?: string,
): Promise<AppServerDeployment | null> {
  if (!UUID.test(siteId) || (versionId !== undefined && !UUID.test(versionId))) return null;
  const found = await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({
        accountId: schema.workspaceArtifacts.accountId,
        status: schema.workspaceArtifacts.status,
        versionId: schema.workspaceArtifactVersions.id,
        manifest: schema.workspaceArtifactVersions.serverManifest,
        requestedTools: schema.workspaceArtifactVersions.requestedTools,
        createdBySubjectId: schema.workspaceArtifactVersions.createdBySubjectId,
      })
      .from(schema.workspaceArtifacts)
      .innerJoin(
        schema.workspaceArtifactVersions,
        and(
          eq(schema.workspaceArtifactVersions.workspaceId, schema.workspaceArtifacts.workspaceId),
          eq(schema.workspaceArtifactVersions.artifactId, schema.workspaceArtifacts.id),
          eq(schema.workspaceArtifactVersions.id, schema.workspaceArtifacts.currentVersionId),
        ),
      )
      .where(
        and(
          eq(schema.workspaceArtifacts.workspaceId, workspaceId),
          eq(schema.workspaceArtifacts.id, siteId),
        ),
      )
      .limit(1);
    if (!row || (versionId !== undefined && row.versionId !== versionId)) return null;
    const [event] = await scopedDb
      .select({
        actorSubjectId: schema.workspaceArtifactEvents.actorSubjectId,
        sourceTurnId: schema.workspaceArtifactEvents.sourceTurnId,
      })
      .from(schema.workspaceArtifactEvents)
      .where(
        and(
          eq(schema.workspaceArtifactEvents.workspaceId, workspaceId),
          eq(schema.workspaceArtifactEvents.artifactId, siteId),
          eq(schema.workspaceArtifactEvents.toVersionId, row.versionId),
          inArray(schema.workspaceArtifactEvents.type, ["published", "rolled_back"]),
        ),
      )
      .orderBy(desc(schema.workspaceArtifactEvents.createdAt))
      .limit(1);
    return {
      deployment: {
        accountId: row.accountId,
        workspaceId,
        siteId,
        status: row.status,
        versionId: row.versionId,
        manifest: row.manifest
          ? {
              ...row.manifest,
              tools: row.manifest.tools ?? [],
              toolResults: row.manifest.toolResults ?? "raw",
            }
          : null,
        requestedTools: row.requestedTools ?? [],
        deployerSubjectId: event?.actorSubjectId ?? row.createdBySubjectId,
      } satisfies AppServerDeployment,
      sourceTurnId: event?.sourceTurnId ?? null,
    };
  });
  if (!found) return null;
  if (!found.sourceTurnId) return found.deployment;
  const person = await turnPerson(db, workspaceId, found.sourceTurnId);
  return person ? { ...found.deployment, deployerSubjectId: person } : found.deployment;
}

/**
 * The person a turn acted for: an agent publishes with its worker's service
 * subject, which is never a member, so its code runs on the authority of the
 * person whose turn it was (still checked as a live manager on every run). A
 * turn without a person (a schedule, a key) has none, so the code stays
 * paused. Read without the caller's session actor: the turn may be in the
 * person's Only me chat, and only this subject leaves the function.
 */
async function turnPerson(
  db: Database,
  workspaceId: string,
  turnId: string,
): Promise<string | null> {
  return await withoutSessionRlsActor(() =>
    withWorkspaceRls(db, workspaceId, async (scopedDb) => {
      const [turn] = await scopedDb
        .select({
          initiatingHumanSubjectId: schema.sessionTurns.initiatingHumanSubjectId,
          initiatorKind: schema.sessionTurns.initiatorKind,
          initiatorSubjectId: schema.sessionTurns.initiatorSubjectId,
        })
        .from(schema.sessionTurns)
        .where(
          and(eq(schema.sessionTurns.workspaceId, workspaceId), eq(schema.sessionTurns.id, turnId)),
        )
        .limit(1);
      return (
        turn?.initiatingHumanSubjectId ??
        (turn?.initiatorKind === "subject" ? turn.initiatorSubjectId : null)
      );
    }),
  );
}

/**
 * One version's server code granted to the app's own principal (migration
 * 2088, docs/app-server-code.md, "Authority"). A grant names the code by its
 * digest (main, files, egress, secrets and tools), so a changed version
 * needs a grant of its own, and belongs to the workspace: it stays when the
 * person who granted it leaves.
 */
export type AppServerGrant = {
  digest: string;
  /**
   * The connector (canonical server id) each declared tool's server id
   * resolved to when it was granted, so a declared personal account route
   * still runs on the workspace's shared account of the same connector.
   */
  toolConnectors: Record<string, string>;
  grantedBySubjectId: string;
  grantedAt: Date;
};

type GrantRow = {
  digest: string;
  tool_connectors: Record<string, string> | null;
  granted_by_subject_id: string;
  granted_at: Date | string;
};

const toGrant = (row: GrantRow): AppServerGrant => ({
  digest: row.digest,
  toolConnectors:
    row.tool_connectors && typeof row.tool_connectors === "object" ? row.tool_connectors : {},
  grantedBySubjectId: row.granted_by_subject_id,
  grantedAt: row.granted_at instanceof Date ? row.granted_at : new Date(row.granted_at),
});

export async function getAppServerGrant(
  db: Database,
  scope: Scope,
  siteId: string,
  digest: string,
): Promise<AppServerGrant | null> {
  return await withRlsContext(db, scope, async (tx) => {
    const [row] = await rawRows<GrantRow>(
      tx,
      sql`select digest, tool_connectors, granted_by_subject_id, granted_at from app_server_grants
        where workspace_id = ${scope.workspaceId} and site_id = ${siteId} and digest = ${digest}`,
    );
    return row ? toGrant(row) : null;
  });
}

/** Grant one version's code; an existing grant of the same code stays as it was. */
export async function recordAppServerGrant(
  db: Database,
  scope: Scope,
  input: {
    siteId: string;
    digest: string;
    toolConnectors: Record<string, string>;
    grantedBySubjectId: string;
  },
): Promise<AppServerGrant> {
  return await withRlsContext(db, scope, async (tx) => {
    await rawRows(
      tx,
      sql`insert into app_server_grants
          (account_id, workspace_id, site_id, digest, tool_connectors, granted_by_subject_id)
        values (${scope.accountId}, ${scope.workspaceId}, ${input.siteId}, ${input.digest},
          ${JSON.stringify(input.toolConnectors)}::jsonb, ${input.grantedBySubjectId.slice(0, 1024)})
        on conflict (workspace_id, site_id, digest) do nothing
        returning digest`,
    );
    const [row] = await rawRows<GrantRow>(
      tx,
      sql`select digest, tool_connectors, granted_by_subject_id, granted_at from app_server_grants
        where workspace_id = ${scope.workspaceId} and site_id = ${input.siteId}
          and digest = ${input.digest}`,
    );
    return toGrant(row!);
  });
}

/** The app itself as its own server code reaches it, whoever may see it. */
export async function getAppServerSite(
  db: Database,
  scope: Scope,
  siteId: string,
): Promise<SiteDataSite | null> {
  return await withRlsContext(db, scope, async (tx) => {
    const [row] = await rawRows<{
      id: string;
      title: string;
      status: "active" | "archived";
      visibility: "workspace_shared" | "user_private";
      owner_subject_id: string | null;
      created_by_subject_id: string | null;
    }>(
      tx,
      sql`select id, title, status, visibility, owner_subject_id, created_by_subject_id
        from workspace_artifacts where workspace_id = ${scope.workspaceId} and id = ${siteId}`,
    );
    return row
      ? {
          id: row.id,
          title: row.title,
          status: row.status,
          visibility: row.visibility,
          ownerSubjectId: row.owner_subject_id,
          createdBySubjectId: row.created_by_subject_id,
        }
      : null;
  });
}
