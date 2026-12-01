import { sql } from "drizzle-orm";
import { rawRows, withAccountRls, type Database } from "./database";

export type ScheduledTaskStartPacing = {
  /** Time between two scheduled starts of one account. 0 turns pacing off. */
  spacingMs: number;
  /** The latest any start is held back; later reservations share this slot. */
  maxDelayMs: number;
};

/**
 * Reserve the next scheduled start slot of an account and return how long the
 * caller should wait for it (0 when the account has not started a scheduled
 * run within the last `spacingMs`).
 *
 * Slots are `spacingMs` apart, so schedules of one account that fire at the
 * same instant start one after another instead of together. A slot is never
 * more than `maxDelayMs` away: once the queue reaches that bound, further
 * reservations share the bounded slot instead of pushing it later, so a burst
 * of any size is late by at most `maxDelayMs`. One UPSERT reserves atomically
 * across every control worker. Rows live in the organization's account
 * context and hold only the next slot.
 */
export async function reserveScheduledTaskStartSlot(
  db: Database,
  input: { accountId: string } & ScheduledTaskStartPacing,
): Promise<number> {
  const spacingMs = Math.floor(input.spacingMs);
  const maxDelayMs = Math.floor(input.maxDelayMs);
  if (!Number.isFinite(spacingMs) || !Number.isFinite(maxDelayMs) || maxDelayMs < 0) {
    throw new Error("Invalid scheduled task start pacing");
  }
  if (spacingMs <= 0) return 0;
  return await withAccountRls(db, input.accountId, async (scoped) => {
    const spacing = sql`(${spacingMs}::bigint * interval '1 millisecond')`;
    const maxDelay = sql`(${maxDelayMs}::bigint * interval '1 millisecond')`;
    // statement_timestamp() is one instant for the whole statement, so the
    // returned delay is exactly the reserved slot minus "now".
    const rows = await rawRows<{ delay_ms: number | string }>(
      scoped,
      sql`
        insert into scheduled_task_start_pacing as pacing (account_id, next_start_at)
        values (${input.accountId}::uuid, statement_timestamp() + ${spacing})
        on conflict (account_id) do update set
          next_start_at = least(
            greatest(pacing.next_start_at, statement_timestamp()),
            statement_timestamp() + ${maxDelay}
          ) + ${spacing}
        returning greatest(
          0,
          floor(extract(epoch from (next_start_at - ${spacing} - statement_timestamp())) * 1000)
        )::bigint as delay_ms`,
    );
    return Number(rows[0]?.delay_ms ?? 0);
  });
}
