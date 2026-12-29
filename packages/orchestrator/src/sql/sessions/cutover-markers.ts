import { type Database, nestedPostgresSqlState } from "@opengeni/db";
import { rawRows } from "@opengeni/db/raw-rows";
import { sql } from "drizzle-orm";
import {
  type OrchestratorPostgresOwnedWork,
  orchestratorPostgresOwnedTotal,
  orchestratorPostgresOwnedWork,
} from "./coordinator-status";

// ---------------------------------------------------------------------------
// Cutover (§3)

/**
 * Record that the Postgres engine ran on this database (idempotent). Returns
 * what the marker said before: whether it existed and whether a process that
 * ran the Temporal engine alongside Postgres (the drain phase) was ever seen.
 */
export async function recordOrchestratorCutoverMarker(
  db: Database,
): Promise<{ existed: boolean; temporalEngineSeen: boolean }> {
  const [row] = await rawRows<{ existed: boolean; temporal_engine_seen: boolean }>(
    db,
    sql`with before as (select temporal_engine_seen_at from orchestrator_cutover_marker),
    up as (
      insert into orchestrator_cutover_marker (singleton) values (true)
      on conflict (singleton) do update set last_postgres_start_at = now()
      returning singleton)
    select exists (select 1 from before) as existed,
      exists (select 1 from before where temporal_engine_seen_at is not null) as temporal_engine_seen,
      (select count(*) from up) as n`,
  );
  return { existed: row?.existed === true, temporalEngineSeen: row?.temporal_engine_seen === true };
}

/**
 * How long a Postgres-primary process counts after its last schedule handover
 * sweep refreshed the marker: Temporal-primary sweeps defer to it, and the
 * marker cannot be cleared, for this long after the last one stopped.
 */
export const ORCHESTRATOR_POSTGRES_PRIMARY_WINDOW_MS = 2 * 60_000;

export type OrchestratorCutoverMarkerClear =
  | { cleared: true }
  | { cleared: false; reason: "absent" }
  | {
      cleared: false;
      reason: "postgres_primary";
      /** When a Postgres-primary process was last seen, and when the refusal ends if none runs again. */
      postgresPrimarySeenAtMs: number;
      retryAfterMs: number;
    }
  | { cleared: false; reason: "owned_work"; owned: OrchestratorPostgresOwnedWork };

/**
 * Remove the cutover marker after a rollback to Temporal, so processes
 * stop the Postgres engine at their next check. Refuses while a
 * Postgres-primary process ran within `postgresPrimaryWithinMs` or Postgres
 * owns open work. Closed, unleased Postgres-owned rows outside workspaces listed on
 * Postgres flip to Temporal in the same transaction: with the engine
 * stopped Temporal runs those sessions, and a row left on Postgres would let
 * a later move of its workspace skip the Temporal check every other flip
 * makes. Operator-only: the runtime role cannot delete the marker.
 */
export async function clearOrchestratorCutoverMarker(
  db: Database,
  input: { postgresPrimaryWithinMs?: number } = {},
): Promise<OrchestratorCutoverMarkerClear> {
  const withinMs = input.postgresPrimaryWithinMs ?? ORCHESTRATOR_POSTGRES_PRIMARY_WINDOW_MS;
  return await db.transaction(async (tx) => {
    const [marker] = await rawRows<{ primary: boolean; seen_ms: number | null }>(
      tx,
      sql`select coalesce(postgres_primary_seen_at > now() - ${withinMs} * interval '1 millisecond', false) as primary,
          (extract(epoch from postgres_primary_seen_at) * 1000)::float8 as seen_ms
        from orchestrator_cutover_marker for update`,
    );
    if (!marker) return { cleared: false, reason: "absent" } as const;
    if (marker.primary) {
      const seenAtMs = Number(marker.seen_ms);
      return {
        cleared: false,
        reason: "postgres_primary",
        postgresPrimarySeenAtMs: seenAtMs,
        retryAfterMs: seenAtMs + withinMs,
      } as const;
    }
    const owned = await orchestratorPostgresOwnedWork(tx);
    if (orchestratorPostgresOwnedTotal(owned) > 0) {
      return { cleared: false, reason: "owned_work", owned } as const;
    }
    await rawRows(tx, sql`delete from orchestrator_cutover_marker returning singleton`);
    await tx.execute(
      sql`update orchestrator_sessions o set backend = 'temporal', epoch = o.epoch + 1,
          lease_owner = null, lease_expires_at = null, hold_until = null,
          handover_requested_at = null, temporal_seen_at = null, updated_at = now()
        where o.backend = 'postgres' and o.lease_owner is null
          and not exists (select 1 from orchestrator_workspace_engines w
            where w.workspace_id = o.workspace_id and w.engine = 'postgres')`,
    );
    return { cleared: true } as const;
  });
}

/**
 * A Postgres-primary process runs the schedule handover sweep (refreshed on
 * every pass): Temporal-primary sweeps defer to it (docs/postgres-orchestrator.md §3).
 */
export async function recordOrchestratorPostgresPrimarySeen(db: Database): Promise<void> {
  await rawRows(
    db,
    sql`insert into orchestrator_cutover_marker as m (singleton, postgres_primary_seen_at)
      values (true, now())
      on conflict (singleton) do update set postgres_primary_seen_at = now()
      returning singleton`,
  );
}

/**
 * When a Postgres-primary schedule handover sweep last ran (null: never, or
 * no marker), and the database clock.
 */
export async function orchestratorPostgresPrimaryLastSeen(
  db: Database,
): Promise<{ seenAtMs: number | null; nowMs: number }> {
  const [row] = await rawRows<{ seen_ms: number | null; now_ms: number }>(
    db,
    sql`select (extract(epoch from m.postgres_primary_seen_at) * 1000)::float8 as seen_ms,
        (extract(epoch from now()) * 1000)::float8 as now_ms
      from (select 1) clock left join orchestrator_cutover_marker m on true limit 1`,
  );
  return {
    seenAtMs: row?.seen_ms === null || row?.seen_ms === undefined ? null : Number(row.seen_ms),
    nowMs: Number(row!.now_ms),
  };
}

/** A Postgres-primary schedule handover sweep ran within the last `withinMs`. */
export async function orchestratorPostgresPrimarySeen(
  db: Database,
  withinMs: number,
): Promise<boolean> {
  const [row] = await rawRows<{ seen: boolean }>(
    db,
    sql`select coalesce(postgres_primary_seen_at > now() - ${withinMs} * interval '1 millisecond', false) as seen
      from orchestrator_cutover_marker limit 1`,
  );
  return row?.seen === true;
}

/**
 * A process running the Temporal engine alongside Postgres is alive
 * (transitional processes refresh this on a cadence). Postgres-only processes
 * use it to tell whether a Temporal turn could still be running anywhere.
 */
export async function recordOrchestratorTemporalEngineSeen(
  db: Database,
  options: {
    /**
     * Create the marker when it does not exist (default). A process that
     * started the engine in place (for the marker or listed workspaces)
     * passes false: only a process whose settings run the engine keeps the
     * marker alive, so a cleared marker stays cleared.
     */
    createMarker?: boolean;
  } = {},
): Promise<void> {
  await rawRows(
    db,
    options.createMarker === false
      ? sql`update orchestrator_cutover_marker set temporal_engine_seen_at = now()
          returning singleton`
      : sql`insert into orchestrator_cutover_marker as m (singleton, temporal_engine_seen_at)
          values (true, now())
          on conflict (singleton) do update set temporal_engine_seen_at = now()
          returning singleton`,
  );
}

/**
 * Whether the Postgres engine ran on this database. Only a missing table
 * (SQLSTATE 42P01: migration 2013 not applied yet) means "no marker"; any
 * other error, a missing grant (42501) included, is thrown, so a process never
 * settles on Temporal only (unfenced and not draining) while a marker it
 * cannot read may exist. Unlike the workspace list, no acknowledgement gates
 * the marker.
 */
export async function orchestratorCutoverMarkerExists(db: Database): Promise<boolean> {
  try {
    const rows = await rawRows<{ singleton: boolean }>(
      db,
      sql`select singleton from orchestrator_cutover_marker limit 1`,
    );
    return rows.length > 0;
  } catch (error) {
    if (nestedPostgresSqlState(error) === "42P01") return false;
    throw error;
  }
}
