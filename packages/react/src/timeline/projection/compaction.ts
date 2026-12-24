import type { SessionEvent } from "@opengeni/sdk";
import type { ContextCompactionItem, TimelineItem } from "../types";
import { type TimelineBuild, closeStreamingTail } from "./build-state";
import { asRecord } from "./values";
import { finiteNumberOrNull } from "@opengeni/contracts/values";

/** Summarising earlier messages has started. */
export function onCompactionStarted(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  closeStreamingTail(timeline);
  settleOrPushContextCompaction(timeline.items, {
    id: event.id,
    turnId,
    phase: "started",
    trigger: compactionTrigger(payload),
    estimatedTokensBefore: finiteNumberOrNull(payload.estimatedTokensBefore),
    estimatedTokensAfter: null,
    skipReason: null,
    providerRejection: null,
    implementation: typeof payload.implementation === "string" ? payload.implementation : null,
    occurredAt: event.occurredAt,
  });
}

/** Earlier messages were summarised. */
export function onContextCompacted(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  closeStreamingTail(timeline);
  // A checkpoint that trimmed history keeps why its summary failed.
  const fallback = asRecord(payload.fallback);
  const providerMessage = compactionProviderMessage(fallback);
  settleOrPushContextCompaction(timeline.items, {
    id: event.id,
    turnId,
    phase: "compacted",
    trigger: compactionTrigger(payload),
    estimatedTokensBefore: finiteNumberOrNull(payload.estimatedTokensBefore),
    estimatedTokensAfter: finiteNumberOrNull(payload.estimatedTokensAfter),
    skipReason: null,
    providerRejection: compactionProviderRejection(fallback),
    ...(providerMessage ? { providerMessage } : {}),
    implementation: typeof payload.implementation === "string" ? payload.implementation : null,
    occurredAt: event.occurredAt,
  });
}

/** A summary that was not needed. */
export function onCompactionSkipped(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  closeStreamingTail(timeline);
  const providerMessage = compactionProviderMessage(payload);
  settleOrPushContextCompaction(timeline.items, {
    id: event.id,
    turnId,
    phase: "skipped",
    trigger: compactionTrigger(payload),
    estimatedTokensBefore: finiteNumberOrNull(payload.estimatedTokensBefore),
    estimatedTokensAfter: null,
    skipReason: typeof payload.reason === "string" ? payload.reason : null,
    providerRejection: compactionProviderRejection(payload),
    ...(providerMessage ? { providerMessage } : {}),
    implementation: typeof payload.implementation === "string" ? payload.implementation : null,
    occurredAt: event.occurredAt,
  });
}

/**
 * Read the closed provider-rejection record a `summarization_failed` skip (or
 * a trimmed checkpoint's `fallback`) carries. Only bounded identifiers are
 * accepted; the provider's message is read separately.
 */
function compactionProviderRejection(
  payload: Record<string, unknown>,
): ContextCompactionItem["providerRejection"] {
  const record = asRecord(payload.providerRejection);
  if (typeof record.httpStatus !== "number" || !Number.isFinite(record.httpStatus)) {
    return null;
  }
  const text = (value: unknown): string | null =>
    typeof value === "string" && value.trim() ? value : null;
  return {
    httpStatus: record.httpStatus,
    type: text(record.type),
    code: text(record.code),
    param: text(record.param),
    requestId: text(record.requestId),
  };
}

/** The provider's bounded error message on a compaction record, when present. */
function compactionProviderMessage(record: Record<string, unknown>): string | null {
  const message = record.providerMessage;
  return typeof message === "string" && message.trim() ? message.trim().slice(0, 1_000) : null;
}

function compactionTrigger(payload: Record<string, unknown>): ContextCompactionItem["trigger"] {
  const trigger = payload.trigger;
  return trigger === "auto" ||
    trigger === "operator" ||
    trigger === "proactive" ||
    trigger === "overflow"
    ? trigger
    : null;
}

/**
 * Keep one landmark per turn: a later started/compacted/skipped settles the
 * open started row instead of stacking notices.
 */
function settleOrPushContextCompaction(
  items: TimelineItem[],
  next: Omit<ContextCompactionItem, "kind">,
): void {
  const openIndex = findOpenContextCompactionIndex(items, next.turnId);
  if (openIndex >= 0) {
    const open = items[openIndex];
    if (open?.kind === "context-compaction") {
      items[openIndex] = {
        ...open,
        ...next,
        // Prefer the settled event id so keys stay stable with the finish row.
        id: next.phase === "started" ? open.id : next.id,
        trigger: next.trigger ?? open.trigger,
        estimatedTokensBefore: next.estimatedTokensBefore ?? open.estimatedTokensBefore,
        implementation: next.implementation ?? open.implementation,
      };
      return;
    }
  }
  items.push({ kind: "context-compaction", ...next });
}

function findOpenContextCompactionIndex(items: TimelineItem[], turnId: string | null): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.kind !== "context-compaction" || item.phase !== "started") {
      continue;
    }
    if (turnId && item.turnId && item.turnId !== turnId) {
      continue;
    }
    return index;
  }
  return -1;
}
