import type {
  HumanInputAnswer,
  HumanInputQuestion,
  HumanInputResponse,
  HumanInputSecretAnswerResult,
  HumanInputSecretSpec,
  SessionEvent,
} from "@opengeni/sdk";
import { prescanTurnAnchors } from "@opengeni/sdk/timeline-order";
import type { HumanInputAnswerSummary, HumanInputItem } from "../types";
import { asRecord } from "./values";
import { workerCompletionPayload } from "./workers";
import { stringOrEmpty } from "@opengeni/contracts/values";

/** Message identity only: queue placement needs the surrounding turn history. */
export function isTimelineUserQuestion(event: SessionEvent): boolean {
  return (
    event.type === "user.message" &&
    workerCompletionPayload(asRecord(event.payload).childCompletion) === null
  );
}

export function humanInputRequestsById(
  events: SessionEvent[],
): Map<string, Record<string, unknown>> {
  const requests = new Map<string, Record<string, unknown>>();
  for (const event of events) {
    if (event.type !== "session.humanInput.requested") continue;
    const request = asRecord(asRecord(event.payload).request);
    const requestId = stringOrEmpty(request.id);
    if (requestId) requests.set(requestId, request);
  }
  return requests;
}

export function humanInputItemFromResponse(
  event: SessionEvent,
  payload: Record<string, unknown>,
  requests: Map<string, Record<string, unknown>>,
): HumanInputItem | null {
  const response = asRecord(payload.response);
  const outcome = response.outcome;
  if (
    outcome !== "answered" &&
    outcome !== "skipped" &&
    outcome !== "expired" &&
    outcome !== "cancelled"
  ) {
    return null;
  }

  const requestId = stringOrEmpty(payload.requestId);
  const request = requests.get(requestId);
  const questions = humanInputQuestions(request?.questions);
  const normalizedResponse: HumanInputResponse =
    outcome === "answered"
      ? {
          outcome,
          answers: Array.isArray(response.answers)
            ? response.answers
                .map(asRecord)
                .map(humanInputAnswer)
                .filter((answer): answer is HumanInputAnswer => answer !== null)
            : [],
        }
      : outcome === "skipped" && response.agentDecides === true
        ? { outcome, agentDecides: true }
        : { outcome };
  const questionsById = new Map(questions.map((question) => [question.id, question]));
  const answers =
    normalizedResponse.outcome === "answered"
      ? normalizedResponse.answers.map((answer) =>
          humanInputAnswerSummary(answer, questionsById.get(answer.questionId)),
        )
      : [];
  return {
    kind: "human-input",
    id: event.id,
    turnId: event.turnId ?? null,
    requestId,
    questions,
    response: normalizedResponse,
    answers,
    answeredByAgent: payload.respondedByKind === "agent_attempt",
    occurredAt: event.occurredAt,
  };
}

function humanInputQuestions(value: unknown): HumanInputQuestion[] {
  if (!Array.isArray(value)) return [];
  return value.map(asRecord).flatMap((question) => {
    const id = stringOrEmpty(question.id);
    const prompt = stringOrEmpty(question.prompt);
    const kind = question.kind;
    if (
      !id ||
      !prompt ||
      (kind !== "text" && kind !== "single_select" && kind !== "multi_select" && kind !== "secret")
    ) {
      return [];
    }
    // Secret questions keep their spec (names and hints only; never a value).
    const secret = kind === "secret" ? humanInputSecretSpec(question.secret) : null;
    if (kind === "secret" && !secret) return [];
    const options = Array.isArray(question.options)
      ? question.options.map(asRecord).flatMap((option) => {
          const optionId = stringOrEmpty(option.id);
          const label = stringOrEmpty(option.label);
          return optionId && label
            ? [{ id: optionId, label, description: stringOrEmpty(option.description) || null }]
            : [];
        })
      : [];
    return [
      {
        id,
        kind,
        prompt,
        label: stringOrEmpty(question.label) || null,
        helpText: stringOrEmpty(question.helpText) || null,
        options,
        required: question.required === true,
        allowOther: question.allowOther === true,
        ...(secret ? { secret } : {}),
      },
    ];
  });
}

function humanInputSecretSpec(value: unknown): HumanInputSecretSpec | null {
  const spec = asRecord(value);
  const item = stringOrEmpty(spec.item);
  if (!item) return null;
  return spec as unknown as HumanInputSecretSpec;
}

function humanInputSecretResult(value: unknown): HumanInputSecretAnswerResult | null {
  if (value === undefined || value === null) return null;
  const result = asRecord(value);
  const reference = stringOrEmpty(result.reference);
  const vaultName = stringOrEmpty(result.vaultName);
  const itemName = stringOrEmpty(result.itemName);
  const saveTo = result.saveTo;
  if (
    !reference ||
    !vaultName ||
    !itemName ||
    (saveTo !== "user" && saveTo !== "task" && saveTo !== "workspace")
  ) {
    return null;
  }
  return {
    reference,
    username: stringOrEmpty(result.username) || null,
    vaultName,
    itemName,
    saveTo,
  };
}

function humanInputAnswer(value: Record<string, unknown>): HumanInputAnswer | null {
  const questionId = stringOrEmpty(value.questionId);
  if (!questionId) return null;
  const secret = humanInputSecretResult(value.secret);
  return {
    questionId,
    values: Array.isArray(value.values)
      ? value.values.filter((answer): answer is string => typeof answer === "string")
      : [],
    ...(typeof value.other === "string" && value.other ? { other: value.other } : {}),
    ...(secret ? { secret } : {}),
  };
}

function humanInputAnswerSummary(
  answer: HumanInputAnswer,
  question: HumanInputQuestion | undefined,
): HumanInputAnswerSummary {
  const optionLabels = new Map(question?.options.map((option) => [option.id, option.label]) ?? []);
  const values = answer.values.map((value) => optionLabels.get(value) || value);
  if (answer.other) values.push(answer.other);
  const fallbackLabel = answer.questionId
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (character) => character.toUpperCase());
  return {
    questionId: answer.questionId,
    label: question?.label || question?.prompt || fallbackLabel,
    prompt: question?.prompt || fallbackLabel,
    values,
    ...(answer.secret ? { secret: answer.secret } : {}),
  };
}

/** Navigation uses the same queue/start/withdrawal rules as transcript ordering. */
export function timelineQuestionPlacement(question: SessionEvent, evidence: SessionEvent[]) {
  const anchors = prescanTurnAnchors([question, ...evidence]);
  const direct = anchors.directChatSequenceByTrigger.get(question.id);
  if (direct !== undefined) return { kind: "visible" as const, sequence: direct };
  if (anchors.cancelledBeforeStartTriggers.has(question.id)) return { kind: "withdrawn" as const };
  const start = anchors.startSeqByTrigger.get(question.id);
  if (start !== undefined) return { kind: "visible" as const, sequence: start };
  if (
    anchors.queuedTurnByTrigger.has(question.id) ||
    anchors.explicitQueuedTriggers.has(question.id)
  )
    return { kind: "pending" as const };
  return { kind: "visible" as const, sequence: question.sequence };
}
