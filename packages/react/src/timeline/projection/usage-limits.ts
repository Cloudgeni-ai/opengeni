import type { SessionEvent } from "@opengeni/sdk";
import {
  parseSessionUsageLimitReachedRefusal,
  sessionUsageLimitReachedMessage,
} from "@opengeni/sdk/session-usage-limits";
import {
  type CreditRefusalKind,
  creditExhaustionText,
  creditRefusalKindFromText,
  creditRefusalStatus,
  isCreditExhaustion,
} from "../../lib/format";
import type { OpenGeniText } from "../../messages/runtime";
import type { NoticeItem } from "../types";
import { lastTurnEndPayload } from "./session-status";

/**
 * The turn summary's short outcome for a usage ceiling. The adjacent notice row
 * carries who can raise it and when it resets (and is host-customizable), so
 * the summary line stays a neutral fact instead of repeating remedy prose.
 */
export const ALLOWANCE_TURN_END_TEXT = (t: OpenGeniText) =>
  t("timeline.projection.usageLimitReached");

/** The credit-stop sentence for a turn-end payload (own key, API use, or none). */
export function creditExhaustionPayloadText(
  t: OpenGeniText,
  payload: Record<string, unknown>,
  showPurchasePrompts = true,
): string {
  const error = typeof payload.error === "string" ? payload.error : null;
  const detail = typeof payload.detail === "string" ? payload.detail : null;
  return showPurchasePrompts
    ? creditExhaustionText(t, error, detail)
    : creditRefusalStatus(t, creditRefusalKindFromText(error, detail));
}

/** The turn-end payload shape, as `isCreditExhaustion` wants it. */
export function isCreditExhaustionPayload(payload: Record<string, unknown>): boolean {
  if (payload.code === "allowance_exhausted") return false;
  return isCreditExhaustion({
    error: typeof payload.error === "string" ? payload.error : null,
    detail: typeof payload.detail === "string" ? payload.detail : null,
    segmentLimit: typeof payload.segmentLimit === "string" ? payload.segmentLimit : null,
  });
}

/**
 * Whether the session's most recent turn ended in credit exhaustion — the
 * terminal credit state apps key their "add credits" affordances on. Derived
 * from the LAST turn-end event (completed/failed/cancelled): a later turn that
 * settles any other way (someone topped up and kept working) clears it.
 */
export function creditExhaustedFromEvents(events: SessionEvent[]): boolean {
  const payload = lastTurnEndPayload(events);
  return payload ? isCreditExhaustionPayload(payload) : false;
}

/**
 * The one-fix refusal (own-key fee or API use) the session's most recent turn
 * ended on, or null. Read from the same LAST turn-end as
 * `creditExhaustedFromEvents`, so a stop between model calls (a completed,
 * budget-exhausted turn) names its fix too, and an older failure never does.
 */
export function creditRefusalFromEvents(events: SessionEvent[]): CreditRefusalKind | null {
  const payload = lastTurnEndPayload(events);
  if (!payload || !isCreditExhaustionPayload(payload)) return null;
  return creditRefusalKindFromText(
    typeof payload.error === "string" ? payload.error : null,
    typeof payload.detail === "string" ? payload.detail : null,
  );
}

/** Plain text for a usage-limit stop whose marker carried no readable amounts. */
const SESSION_USAGE_LIMIT_STOP_TEXT = (t: OpenGeniText) =>
  t("timeline.projection.thisTaskSUsageLimit");

/**
 * The stop row for a `segmentLimit: "session_usage_limit"` completion. Only the
 * typed amounts are kept (never upstream prose), and a malformed marker still
 * reads as the same neutral stop instead of a credit or failure notice.
 */
export function sessionUsageLimitNotice(
  t: OpenGeniText,
  event: SessionEvent,
  payload: Record<string, unknown>,
): NoticeItem {
  const refusal = parseSessionUsageLimitReachedRefusal(payload);
  return {
    kind: "notice",
    id: `${event.id}-session-usage-limit`,
    // Neutral: not a failure, and not an open wait the turn header should claim.
    tone: "cancelled",
    text: refusal ? sessionUsageLimitReachedMessage(refusal) : SESSION_USAGE_LIMIT_STOP_TEXT(t),
    sessionUsageLimit: {
      rootSessionId: refusal?.rootSessionId ?? null,
      limitMicros: refusal?.limitMicros ?? null,
      usedMicros: refusal?.usedMicros ?? null,
    },
    occurredAt: event.occurredAt,
  };
}
