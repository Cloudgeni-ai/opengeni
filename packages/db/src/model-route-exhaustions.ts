import { sql } from "drizzle-orm";
import { rawRows, withAccountRls, withRlsContext, type Database } from "./database";
import { readSubscriptionEffectiveSettings } from "./subscription-core-repository";

/**
 * Durable exhaustion state of an organization's API-key model routes
 * (`model_route_exhaustions`, migration 2052), shared by every worker. A row
 * means the route's provider account definitively refused a request as
 * exhausted: the organization's turns skip the route until `probe_after`,
 * then one worker claims the probe and sends the next request there again.
 * The first request the route serves deletes the row. Times come from the
 * database clock, so workers with skewed clocks agree.
 */

export type ModelRouteExhaustionScope = "daily" | "monthly" | "credits" | "quota";

function cooldownInterval(cooldownMs: number) {
  const ms = Math.floor(cooldownMs);
  if (!Number.isFinite(ms) || ms < 0) throw new Error("Invalid model route cooldown");
  return sql`(${ms}::bigint * interval '1 millisecond')`;
}

function asDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

/** The routes among `routeIds` recorded as exhausted for the organization. */
export async function readModelRouteExhaustions(
  db: Database,
  input: { accountId: string; routeIds: readonly string[] },
): Promise<{ routeId: string; probeAfter: Date }[]> {
  if (input.routeIds.length === 0) return [];
  return await withAccountRls(db, input.accountId, async (scoped) => {
    const rows = await rawRows<{ route_id: string; probe_after: Date | string }>(
      scoped,
      sql`select route_id, probe_after from model_route_exhaustions
        where account_id = ${input.accountId}::uuid
          and route_id = any(ARRAY[${sql.join(
            input.routeIds.map((routeId) => sql`${routeId}::text`),
            sql`, `,
          )}]::text[])`,
    );
    return rows.map((row) => ({ routeId: row.route_id, probeAfter: asDate(row.probe_after) }));
  });
}

/**
 * Record that the route's provider account refused a request as exhausted:
 * skip it for `cooldownMs` from now. Keeps when the route first ran out.
 * Returns when the route may be probed.
 */
export async function recordModelRouteExhaustion(
  db: Database,
  input: {
    accountId: string;
    routeId: string;
    scope: ModelRouteExhaustionScope;
    cooldownMs: number;
  },
): Promise<Date> {
  const cooldown = cooldownInterval(input.cooldownMs);
  return await withAccountRls(db, input.accountId, async (scoped) => {
    const [row] = await rawRows<{ probe_after: Date | string }>(
      scoped,
      sql`insert into model_route_exhaustions as exhaustion
          (account_id, route_id, scope, exhausted_at, probe_after, updated_at)
        values (${input.accountId}::uuid, ${input.routeId}, ${input.scope},
          statement_timestamp(), statement_timestamp() + ${cooldown}, statement_timestamp())
        on conflict (account_id, route_id) do update set
          scope = excluded.scope,
          probe_after = excluded.probe_after,
          updated_at = excluded.updated_at
        returning probe_after`,
    );
    if (!row) throw new Error("Model route exhaustion was not recorded");
    return asDate(row.probe_after);
  });
}

/**
 * Claim the probe of an exhausted route whose cooldown has passed, moving its
 * `probe_after` on by `cooldownMs` so no other worker probes it meanwhile.
 * Null when the caller may send to the route: it claimed the probe, or the
 * route is no longer recorded. Otherwise when the route may next be probed.
 */
export async function claimModelRouteProbe(
  db: Database,
  input: { accountId: string; routeId: string; cooldownMs: number },
): Promise<Date | null> {
  const cooldown = cooldownInterval(input.cooldownMs);
  return await withAccountRls(db, input.accountId, async (scoped) => {
    const claimed = await rawRows<{ route_id: string }>(
      scoped,
      sql`update model_route_exhaustions
        set probe_after = statement_timestamp() + ${cooldown}, updated_at = statement_timestamp()
        where account_id = ${input.accountId}::uuid
          and route_id = ${input.routeId}
          and probe_after <= statement_timestamp()
        returning route_id`,
    );
    if (claimed.length > 0) return null;
    const [current] = await rawRows<{ probe_after: Date | string }>(
      scoped,
      sql`select probe_after from model_route_exhaustions
        where account_id = ${input.accountId}::uuid and route_id = ${input.routeId}`,
    );
    return current ? asDate(current.probe_after) : null;
  });
}

/** The route served a request: it is no longer exhausted. */
export async function clearModelRouteExhaustion(
  db: Database,
  input: { accountId: string; routeId: string },
): Promise<void> {
  await withAccountRls(db, input.accountId, async (scoped) => {
    await scoped.execute(
      sql`delete from model_route_exhaustions
        where account_id = ${input.accountId}::uuid and route_id = ${input.routeId}`,
    );
  });
}

/**
 * The workspace's effective fallback order (organization value with the
 * workspace's entry overrides, as `subscription_effective_settings` resolves
 * it). Empty when the organization has no settings yet.
 */
export async function readEffectiveModelFallbackOrder(
  db: Database,
  input: { accountId: string; workspaceId: string },
): Promise<Record<string, string[]>> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scoped) => {
      const effective = await readSubscriptionEffectiveSettings(
        scoped,
        input.accountId,
        input.workspaceId,
      );
      const order = (effective as { values?: { fallbackOrder?: unknown } } | null)?.values
        ?.fallbackOrder;
      if (!order || typeof order !== "object" || Array.isArray(order)) return {};
      const result: Record<string, string[]> = {};
      for (const [key, value] of Object.entries(order as Record<string, unknown>)) {
        if (Array.isArray(value)) {
          result[key] = value.filter((entry): entry is string => typeof entry === "string");
        }
      }
      return result;
    },
  );
}
