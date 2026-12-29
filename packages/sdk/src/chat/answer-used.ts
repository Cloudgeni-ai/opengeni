import type { SessionEvent, SubmitHumanInputResponseRequest } from "../types";

type RecordedResponse = {
  outcome?: string;
  agentDecides?: boolean | undefined;
  answers?: { questionId: string; values: string[]; other?: string | null | undefined }[];
};

/**
 * The parts of a response that a person chose, in a comparable form. The order
 * of picked options, spaces around typed text and unanswered questions don't
 * make two responses different.
 */
function comparable(response: RecordedResponse): string {
  return JSON.stringify([
    response.outcome,
    response.agentDecides === true,
    (response.answers ?? [])
      .map(
        (answer) =>
          [
            answer.questionId,
            answer.values
              .map((value) => value.trim())
              .filter(Boolean)
              .sort(),
            answer.other?.trim() || null,
          ] as const,
      )
      .filter(([, values, other]) => values.length > 0 || other !== null)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
  ]);
}

/**
 * The API answers a response to a settled question with the event of the
 * response it kept. Returns why this one was not used, or null when it was (or
 * when the API says too little to tell). `answer-not-used.ts` in
 * `@opengeni/react` applies the same rule.
 */
export function answerNotUsedReason(
  event: SessionEvent,
  sent: SubmitHumanInputResponseRequest,
  clientEventId: string,
): "answered" | "closed" | null {
  if (event.clientEventId === clientEventId) return null;
  const kept = (event.payload as { response?: RecordedResponse } | null | undefined)?.response;
  if (!kept?.outcome) return null;
  if (kept.outcome === "expired" || kept.outcome === "cancelled") return "closed";
  return comparable(kept) === comparable(sent) ? null : "answered";
}
