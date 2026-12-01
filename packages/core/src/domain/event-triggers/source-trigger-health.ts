import type { EventStatusReasonCode } from "@opengeni/contracts";
import {
  listEventSourceTriggerHealth,
  type Database,
  type EventSourceRecord,
  type EventSourceTriggerHealth,
} from "@opengeni/db";

/**
 * Reasons that are about the source itself (it stopped answering, its
 * sign-in or connector went away), not about one trigger's settings.
 */
const SOURCE_WIDE_REASONS: ReadonlySet<string> = new Set<EventStatusReasonCode>([
  "not_answering",
  "reconnect",
  "host_sign_in",
  "connector_removed",
  "events_unsupported",
  "callback_unreachable",
  "needs_public_address",
  "missing_permission",
  "app_not_enabled",
  "account_changed",
  "unavailable",
]);

/**
 * How an active source reads when every running automation on it is blocked
 * and the newest such block is about the source: blocked, with that reason.
 * A source nothing listens to, or with one trigger still receiving, stays as
 * stored.
 */
export function sourceStatusFromTriggers<T extends EventSourceRecord>(
  source: T,
  health: EventSourceTriggerHealth | undefined,
): T {
  if (source.status !== "active" || !health || health.live === 0) return source;
  if (health.blocked.length < health.live) return source;
  const reason = health.blocked.find((entry) => entry.code && SOURCE_WIDE_REASONS.has(entry.code));
  if (!reason) return source;
  return {
    ...source,
    status: "blocked",
    statusReason: reason.statusReason ?? "Blocked",
    statusReasonCode: reason.code,
    statusReasonDetail: reason.detail,
  };
}

/** The sources as people and agents read them, with trigger health rolled up. Nothing is stored. */
export async function withTriggerHealth<T extends EventSourceRecord>(
  db: Database,
  workspaceId: string,
  sources: readonly T[],
): Promise<T[]> {
  const active = sources.filter(
    (source) => source.status === "active" && source.workspaceId === workspaceId,
  );
  if (active.length === 0) return [...sources];
  const health = await listEventSourceTriggerHealth(
    db,
    workspaceId,
    active.map((source) => source.id),
  );
  return sources.map((source) => sourceStatusFromTriggers(source, health.get(source.id)));
}
