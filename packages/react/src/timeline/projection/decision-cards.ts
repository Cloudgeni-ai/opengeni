import type { SessionEvent } from "@opengeni/sdk";
import type { NoticeItem } from "../types";
import { type TimelineBuild, closeStreamingTail } from "./build-state";
import { stringValue } from "./values";

/**
 * A card the agent put in someone's inbox, or took back. A card it only
 * reworded inside keeps its first line: the reader sees each question once.
 */
export function onDecisionCard(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
): void {
  const cardId = stringValue(payload.cardId);
  const title = stringValue(payload.title);
  if (!cardId || !title) return;
  const withdrawn = event.type === "session.card.withdrawn";
  if (withdrawn) timeline.decisionCardTitles.delete(cardId);
  else if (timeline.decisionCardTitles.get(cardId) === title) return;
  else timeline.decisionCardTitles.set(cardId, title);
  const state: NonNullable<NoticeItem["decisionCard"]>["state"] = withdrawn
    ? "withdrawn"
    : payload.kind === "fyi"
      ? "told"
      : "asked";
  closeStreamingTail(timeline);
  timeline.items.push({
    kind: "notice",
    id: event.id,
    tone: "cancelled",
    text: timeline.t(
      state === "withdrawn"
        ? "timeline.decisionCard.withdrawn"
        : state === "told"
          ? "timeline.decisionCard.told"
          : "timeline.decisionCard.asked",
      { title },
    ),
    decisionCard: { cardId, state },
    occurredAt: event.occurredAt,
  });
}
