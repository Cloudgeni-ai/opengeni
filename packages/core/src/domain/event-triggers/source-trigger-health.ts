import type { EventSource, EventStatusReasonCode } from "@opengeni/contracts";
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
 * and one of the blocks is about the source: blocked, with the newest such
 * reason, and marked `triggersBlocked`. A source nothing listens to, or with
 * one trigger still receiving, stays as stored.
 */
export function sourceStatusFromTriggers<T extends EventSourceRecord>(
  source: T,
  health: EventSourceTriggerHealth | undefined,
): T & { triggersBlocked?: true } {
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
    triggersBlocked: true,
  };
}

/** The sources as people and agents read them, with trigger health rolled up. Nothing is stored. */
export async function withTriggerHealth<T extends EventSourceRecord>(
  db: Database,
  workspaceId: string,
  sources: readonly T[],
): Promise<Array<T & { triggersBlocked?: true }>> {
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

/** A source as an update returns it, with trigger health rolled up as on a read. */
export async function changedSourceWithTriggerHealth(
  db: Database,
  workspaceId: string,
  record: EventSourceRecord,
  shown: EventSource,
): Promise<EventSource> {
  if (shown.status !== "active") return shown;
  const [rolled] = await withTriggerHealth(db, workspaceId, [{ ...record, status: shown.status }]);
  if (!rolled?.triggersBlocked) return shown;
  return {
    ...shown,
    status: rolled.status,
    statusReason: rolled.statusReason,
    statusReasonCode: rolled.statusReasonCode,
    statusReasonDetail: rolled.statusReasonDetail,
    triggersBlocked: true,
  };
}
