import { sql } from "drizzle-orm";
import { rawRows, type Database } from "./database";

// Migration 2112. Verified GitHub App deliveries the API acknowledged before
// it recorded them, one row per X-GitHub-Delivery, until a replica records
// them. Deployment-wide; recording one routes it to workspaces as the request
// would have. Before the migration every call here reports "unavailable" and
// the API records each delivery while GitHub waits, as before.

export type QueuedGitHubWebhook = {
  deliveryId: string;
  installationId: number;
  event: string;
  body: Uint8Array;
  receivedAt: Date;
  /** Claims so far, this one included. */
  attempts: number;
};

export function pgCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === "object"; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/u.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/** The table is missing: a database before migration 2112. */
function intakeMissing(error: unknown): boolean {
  return pgCode(error) === "42P01";
}

function seconds(ms: number): number {
  return Math.max(0, ms) / 1000;
}

/**
 * Keep a verified delivery to record later, available after `availableInMs`.
 * "duplicate" when its delivery id waits already; a delivery given up on
 * (dead) that GitHub sends again is queued afresh.
 */
export async function enqueueGitHubWebhook(
  db: Database,
  input: {
    deliveryId: string;
    installationId: number;
    event: string;
    body: Uint8Array;
    receivedAt: Date;
    availableInMs: number;
  },
): Promise<"queued" | "duplicate" | "unavailable"> {
  try {
    const rows = await rawRows<{ delivery_id: string }>(
      db,
      sql`insert into github_webhook_intake as intake
          (delivery_id, installation_id, event, body, received_at, available_at)
        values (${input.deliveryId}, ${input.installationId}, ${input.event.slice(0, 128)},
          ${Buffer.from(input.body.buffer, input.body.byteOffset, input.body.byteLength)}::bytea,
          ${input.receivedAt.toISOString()}::timestamptz,
          now() + make_interval(secs => ${seconds(input.availableInMs)}))
        on conflict (delivery_id) do update
          set attempts = 0, last_error = null, dead_at = null, available_at = excluded.available_at
          where intake.dead_at is not null
        returning intake.delivery_id`,
    );
    return rows.length > 0 ? "queued" : "duplicate";
  } catch (error) {
    if (intakeMissing(error)) return "unavailable";
    throw error;
  }
}

/**
 * Lease up to `limit` waiting deliveries for `leaseMs`, oldest first and
 * taking turns between installations: those after `afterInstallationId` in
 * id order, at most `perInstallation` of each, the first of every
 * installation before any second. Rows another replica holds are skipped
 * where each installation's candidates are chosen, so concurrent claims take
 * the next ones instead of colliding on the oldest. Each claim counts as an
 * attempt.
 */
export async function claimGitHubWebhooks(
  db: Database,
  input: { limit: number; perInstallation: number; leaseMs: number; afterInstallationId: number },
): Promise<QueuedGitHubWebhook[] | "unavailable"> {
  const limit = Math.max(1, Math.floor(input.limit));
  const per = Math.max(1, Math.floor(input.perInstallation));
  try {
    const rows = await rawRows<{
      delivery_id: string;
      installation_id: string | number;
      event: string;
      body: Uint8Array;
      received_at: Date | string;
      attempts: number;
    }>(
      db,
      sql`with recursive installs (installation_id, visited) as (
          (select intake.installation_id, 1 from github_webhook_intake intake
            where intake.dead_at is null and intake.available_at <= now()
              and intake.installation_id > ${input.afterInstallationId}
            order by intake.installation_id limit 1)
          union all
          select (select intake.installation_id from github_webhook_intake intake
              where intake.dead_at is null and intake.available_at <= now()
                and intake.installation_id > installs.installation_id
              order by intake.installation_id limit 1), installs.visited + 1
          from installs
          where installs.installation_id is not null and installs.visited < ${limit}
        ),
        candidates as (
          select candidate.delivery_id, candidate.available_at,
            row_number() over (
              partition by installs.installation_id order by candidate.available_at
            ) as turn
          from installs cross join lateral (
            select intake.delivery_id, intake.available_at
            from github_webhook_intake intake
            where intake.installation_id = installs.installation_id
              and intake.dead_at is null and intake.available_at <= now()
            order by intake.available_at limit ${per}
            for update of intake skip locked) candidate
          where installs.installation_id is not null
        ),
        picked as (
          select candidates.delivery_id from candidates
          order by candidates.turn, candidates.available_at
          limit ${limit}
        )
        update github_webhook_intake intake
        set attempts = intake.attempts + 1,
          available_at = now() + make_interval(secs => ${seconds(input.leaseMs)})
        from picked where intake.delivery_id = picked.delivery_id
        returning intake.delivery_id, intake.installation_id, intake.event, intake.body,
          intake.received_at, intake.attempts`,
    );
    return rows.map((row) => ({
      deliveryId: row.delivery_id,
      installationId: Number(row.installation_id),
      event: row.event,
      body: row.body,
      receivedAt: row.received_at instanceof Date ? row.received_at : new Date(row.received_at),
      attempts: row.attempts,
    }));
  } catch (error) {
    if (intakeMissing(error)) return "unavailable";
    throw error;
  }
}

/** The delivery is recorded: forget it. */
export async function finishGitHubWebhook(db: Database, deliveryId: string): Promise<void> {
  try {
    await db.execute(sql`delete from github_webhook_intake where delivery_id = ${deliveryId}`);
  } catch (error) {
    if (!intakeMissing(error)) throw error;
  }
}

/**
 * Recording the claimed delivery failed: try again after `retryInMs`, or,
 * when `dead`, keep it without trying again. Only the claim that made
 * `attempts` changes it, so a replica whose lease ran out can't undo a newer
 * claim's.
 */
export async function retryGitHubWebhook(
  db: Database,
  input: { deliveryId: string; attempts: number; error: string; retryInMs: number; dead: boolean },
): Promise<void> {
  await db.execute(
    sql`update github_webhook_intake
      set last_error = ${input.error.slice(0, 2048)},
        available_at = now() + make_interval(secs => ${seconds(input.retryInMs)}),
        dead_at = case when ${input.dead} then now() else null end
      where delivery_id = ${input.deliveryId} and attempts = ${input.attempts}
        and dead_at is null`,
  );
}

/**
 * A delivery the request went on recording after answering failed: make it
 * available to the processor now instead of after its lease.
 */
export async function releaseGitHubWebhook(
  db: Database,
  input: { deliveryId: string; error: string },
): Promise<void> {
  await db.execute(
    sql`update github_webhook_intake
      set last_error = ${input.error.slice(0, 2048)}, available_at = now()
      where delivery_id = ${input.deliveryId} and dead_at is null and attempts = 0`,
  );
}

/** Counts stop here: enough for metrics, and cheap during a large backlog. */
export const GITHUB_WEBHOOK_COUNT_CAP = 10_000;

/**
 * Waiting and given-up deliveries, for metrics, each counted up to
 * GITHUB_WEBHOOK_COUNT_CAP through its partial index.
 */
export async function countGitHubWebhooks(
  db: Database,
): Promise<{ waiting: number; dead: number } | "unavailable"> {
  try {
    const [row] = await rawRows<{ waiting: number; dead: number }>(
      db,
      sql`select
          (select count(*) from (select 1 from github_webhook_intake
            where dead_at is null limit ${GITHUB_WEBHOOK_COUNT_CAP}) waiting)::int as waiting,
          (select count(*) from (select 1 from github_webhook_intake
            where dead_at is not null limit ${GITHUB_WEBHOOK_COUNT_CAP}) dead)::int as dead`,
    );
    return { waiting: row?.waiting ?? 0, dead: row?.dead ?? 0 };
  } catch (error) {
    if (intakeMissing(error)) return "unavailable";
    throw error;
  }
}

/** Drop given-up deliveries older than `retentionMs`; how many went. */
export async function pruneGitHubWebhooks(
  db: Database,
  input: { retentionMs: number; limit?: number },
): Promise<number> {
  try {
    const rows = await rawRows<{ delivery_id: string }>(
      db,
      sql`delete from github_webhook_intake where delivery_id in (
          select delivery_id from github_webhook_intake
          where dead_at is not null
            and dead_at < now() - make_interval(secs => ${seconds(input.retentionMs)})
          limit ${Math.max(1, Math.floor(input.limit ?? 500))})
        returning delivery_id`,
    );
    return rows.length;
  } catch (error) {
    if (intakeMissing(error)) return 0;
    throw error;
  }
}
