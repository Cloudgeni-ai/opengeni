import type {
  SessionEvent,
  SessionHumanInputRequest,
  SubmitHumanInputResponseRequest,
} from "@opengeni/sdk";
import { questionsMessages } from "./messages/en/questions";

/** Someone else's answer was used, or the question expired or was withdrawn. */
export type AnswerNotUsedReason = "answered" | "closed";

export const ANSWER_NOT_USED_MESSAGE = {
  answered: "humanInput.alreadyAnswered",
  closed: "humanInput.noLongerOpen",
} as const satisfies Record<AnswerNotUsedReason, keyof typeof questionsMessages>;

/** A late answer: the server accepted the request, but kept an earlier response. */
export class AnswerNotUsedError extends Error {
  constructor(
    readonly reason: AnswerNotUsedReason,
    /** What the person typed, so they can keep it. Never a secret. */
    readonly typed: string[],
  ) {
    super(questionsMessages[ANSWER_NOT_USED_MESSAGE[reason]]);
    this.name = "AnswerNotUsedError";
  }
}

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
 * The server answers a response to a settled question with the event of the
 * response it kept. Returns why this one was not used, or null when it was (or
 * when the server says too little to tell). `chat/answer-used.ts` in the SDK
 * applies the same rule.
 */
export function answerNotUsedReason(
  event: SessionEvent,
  sent: SubmitHumanInputResponseRequest,
  clientEventId: string,
): AnswerNotUsedReason | null {
  if (event.clientEventId === clientEventId) return null;
  const kept = (event.payload as { response?: RecordedResponse } | null | undefined)?.response;
  if (!kept?.outcome) return null;
  if (kept.outcome === "expired" || kept.outcome === "cancelled") return "closed";
  // A secret is recorded as a reference, so its value can't be compared.
  if (sent.outcome === "answered" && sent.secretAnswers?.length) {
    return event.clientEventId ? "answered" : null;
  }
  return comparable(kept) === comparable(sent) ? null : "answered";
}

/** The text a person typed in a response, without secrets. */
export function typedAnswerText(
  request: SessionHumanInputRequest | undefined,
  response: SubmitHumanInputResponseRequest,
): string[] {
  if (!request || response.outcome !== "answered") return [];
  return request.questions.flatMap((question) => {
    if (question.kind === "secret") return [];
    const answer = response.answers.find((each) => each.questionId === question.id);
    const text = (question.kind === "text" ? answer?.values.join("\n") : answer?.other)?.trim();
    return text ? [text] : [];
  });
}
