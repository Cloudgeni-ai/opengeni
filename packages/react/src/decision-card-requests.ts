// Questions and approvals that stand among a person's decision cards
// (docs/decision-cards.md). Their chat owns them: they are read there, answered
// through its own routes, and only their place in the stack is the stack's.
// No DOM and no React Native, so web, desktop and phone behave alike.
import type {
  DecisionCard,
  DecisionCardRequest,
  HumanInputQuestion,
  HumanInputResponse,
  McpElicitationAnswer,
  OpenGeniClient,
  SessionHumanInputRequest,
  SubmitHumanInputResponseRequest,
  ToolActionReview,
  ToolReviewEdits,
} from "@opengeni/sdk";
import { projectPendingApprovals, type PendingApproval } from "./approvals";
import { choiceOffersOther, humanInputSaysNone } from "./human-input-model";
import type { OpenGeniText } from "./messages/runtime";
import { toolReviewDraftWords } from "./tool-review-edit-model";
import { unsentToolReviewCopyText } from "./tool-review-unsent-model";
import { OPEN_REQUEST_EVENT_LIMIT, OPEN_REQUEST_EVENT_TYPES } from "./request-events";

export type DecisionCardRequestsClient = Pick<
  OpenGeniClient,
  | "getHumanInputRequest"
  | "submitHumanInputResponse"
  | "getToolActionReview"
  | "sendApprovalDecision"
  | "listEventPage"
>;

/** A card in the stack whose record is a request in its chat. */
export type RequestCard = DecisionCard & { request: DecisionCardRequest };

export function isRequestCard(card: DecisionCard): card is RequestCard {
  return Boolean(card.request);
}

/** What a request asks, as its own chat shows it. */
export type OpenDecisionCardRequest =
  | { kind: "question"; request: SessionHumanInputRequest }
  | { kind: "approval"; approval: PendingApproval };

/** Read a question or approval from its chat; null when it no longer waits. */
export async function readDecisionCardRequest(
  client: DecisionCardRequestsClient,
  card: RequestCard,
): Promise<OpenDecisionCardRequest | null> {
  const { workspaceId, sessionId } = card;
  const { kind, round, sourceKey } = card.request;
  if (kind === "question") {
    const request = await client.getHumanInputRequest(workspaceId, sessionId, sourceKey);
    return request.status === "pending" ? { kind, request } : null;
  }
  if (kind !== "approval") return null;
  const { events } = await client.listEventPage(workspaceId, sessionId, {
    includeTypes: OPEN_REQUEST_EVENT_TYPES,
    direction: "before",
    limit: OPEN_REQUEST_EVENT_LIMIT,
    payloadMode: "full",
  });
  const approval = projectPendingApprovals(
    [...events].sort((left, right) => left.sequence - right.sequence),
  ).find((each) => each.id === sourceKey);
  if (approval) {
    return round === null || approval.elicitation?.round === round ? { kind, approval } : null;
  }
  const review = await client.getToolActionReview(workspaceId, sessionId, sourceKey);
  return review.status === "pending"
    ? { kind, approval: { id: sourceKey, name: review.toolName ?? card.title } }
    : null;
}

/** How a request ended. */
export type DecisionCardRequestOutcome =
  /** `by` is the person who answered it, when their chat says so. */
  | { kind: "answered"; by: string | null; answer: DecisionCardRequestAnswered }
  /** Its time ran out, or the agent went on without an answer. */
  | { kind: "expired" }
  /** The chat was stopped, or its turn was replaced. */
  | { kind: "gone" };

/** What was answered, before it is put in words. */
export type DecisionCardRequestAnswered =
  | { questions: readonly AnsweredQuestion[]; response: HumanInputResponse }
  /** `edited`: what was approved is somebody's own version, not the agent's. */
  | { decision: "approve" | "reject"; edited?: true | undefined };

/** Only what puts an answer in words, which is all the stack is told of an answered question. */
type AnsweredQuestion = Pick<HumanInputQuestion, "id" | "kind" | "required" | "validation"> & {
  options: readonly Pick<HumanInputQuestion["options"][number], "id" | "label">[];
};

/** What became of a request; null while it still waits. */
export async function readDecisionCardRequestOutcome(
  client: DecisionCardRequestsClient,
  at: RequestAddress,
): Promise<DecisionCardRequestOutcome | null> {
  const { workspaceId, sessionId } = at;
  const { kind, sourceKey } = at.request;
  if (kind === "question") {
    const request = await client.getHumanInputRequest(workspaceId, sessionId, sourceKey);
    if (request.status === "pending") return null;
    if (request.status === "expired") return { kind: "expired" };
    if (request.status === "cancelled" || !request.response) return { kind: "gone" };
    const { questions, response, respondedBy: by } = request;
    return { kind: "answered", by, answer: { questions, response } };
  }
  if (kind !== "approval") return { kind: "gone" };
  return approvalOutcome(await client.getToolActionReview(workspaceId, sessionId, sourceKey));
}

function approvalOutcome({
  edited,
  status,
}: Pick<ToolActionReview, "edited" | "status">): DecisionCardRequestOutcome | null {
  switch (status) {
    case "pending":
      return null;
    case "approved":
    case "executing":
    case "completed":
    case "partial":
    case "unknown":
    case "failed":
      return {
        kind: "answered",
        by: null,
        answer: { decision: "approve", ...(edited ? { edited } : {}) },
      };
    case "rejected":
      return { kind: "answered", by: null, answer: { decision: "reject" } };
    case "expired":
      return { kind: "expired" };
    default:
      return { kind: "gone" };
  }
}

/** Where a request is answered: enough to send an answer kept from before the app closed. */
export type RequestAddress = Pick<DecisionCard, "workspaceId" | "sessionId"> & {
  request: DecisionCardRequest;
};

/** An answer to a request, and how it reads beside Undo and in the list. */
export type RequestMove =
  | {
      kind: "question";
      response: SubmitHumanInputResponseRequest;
      said: string;
      /** What they wrote themselves: back on the card if it doesn't go out. */
      words?: string | undefined;
      /** What they typed in the form's own fields, in full, and what they picked beside it. */
      typed?: { words: string; picked: string } | undefined;
      /** It is a no, or no answer: the card leaves to the left. */
      no?: boolean | undefined;
      /** Never kept on the device or tried again: it carries a secret or allows one. */
      once?: boolean | undefined;
    }
  | {
      kind: "approval";
      decision: "approve" | "reject";
      /** What the person filled in, when the tool's server asked for something. */
      answer?: McpElicitationAnswer | undefined;
      /** The person's own version of the email: exactly this is sent. */
      edits?: ToolReviewEdits | undefined;
      /** That version in words, for them to copy if it doesn't go out. */
      typed?: string | undefined;
      said: string;
      /** Why not, or what to change. It goes to the agent with the no. */
      words?: string | undefined;
    };

/** The move for what the person did in a question's form. */
export function questionMove(
  request: Pick<SessionHumanInputRequest, "questions" | "origin">,
  response: SubmitHumanInputResponseRequest,
  t: OpenGeniText,
): RequestMove {
  const [first] = request.questions;
  const wayOut = first?.confirm ? first.options[1]?.id : undefined;
  const no =
    response.outcome !== "answered" ||
    (wayOut !== undefined && response.answers[0]?.values[0] === wayOut);
  const secret = response.outcome === "answered" && Boolean(response.secretAnswers?.length);
  const typed = typedAnswers(request.questions, response, t);
  return {
    kind: "question",
    response,
    said: questionAnswerWords(request.questions, response, t),
    ...(typed ? { typed } : {}),
    ...(no ? { no } : {}),
    ...(secret || request.origin === "secret_use_approval" ? { once: true } : {}),
  };
}

/** The move for approving the person's own version of an email. */
export function editedApprovalMove(
  approvalId: string,
  edits: ToolReviewEdits,
  said: string,
  t: OpenGeniText,
): RequestMove {
  const typed = unsentToolReviewCopyText(t, { mine: toolReviewDraftWords(approvalId) });
  return { kind: "approval", decision: "approve", edits, said, ...(typed ? { typed } : {}) };
}

/**
 * The move for words written on a request instead of pressing its buttons, or
 * null where only its own answers count. Words never approve anything: on an
 * approval they are a no, with what to change.
 */
export function requestWordsMove(
  open: OpenDecisionCardRequest,
  words: string,
  t: OpenGeniText,
): RequestMove | null {
  if (open.kind === "approval") {
    return open.approval.elicitation
      ? null
      : { kind: "approval", decision: "reject", said: words, words };
  }
  // A list of answers has a field of its own for another one.
  const [question] = open.request.questions;
  const { length } = open.request.questions;
  if (!question?.confirm || length !== 1 || !question.allowOther || !choiceOffersOther(question)) {
    return null;
  }
  const answers = [{ questionId: question.id, values: [], other: words }];
  return { ...questionMove(open.request, { outcome: "answered", answers }, t), words };
}

/** Whether a move lives in memory only and is sent once: what it allows may have changed later. */
export function sentOnce(move: { kind: string; once?: boolean | undefined }): boolean {
  return move.kind === "approval" || move.once === true;
}

/** Answer a request in its chat. False when an answer from elsewhere stands instead. */
export async function sendRequestMove(
  client: DecisionCardRequestsClient,
  at: RequestAddress,
  move: RequestMove,
  id: string,
): Promise<boolean> {
  const { workspaceId, sessionId } = at;
  const { sourceKey } = at.request;
  const event =
    move.kind === "question"
      ? await client.submitHumanInputResponse(workspaceId, sessionId, sourceKey, move.response, {
          clientEventId: id,
        })
      : await client.sendApprovalDecision(workspaceId, sessionId, {
          approvalId: sourceKey,
          decision: move.decision,
          ...move.answer,
          ...(move.edits ? { edits: move.edits } : {}),
          ...(move.words ? { message: move.words } : {}),
          clientEventId: id,
        });
  return !event.clientEventId || event.clientEventId === id;
}

type Response = HumanInputResponse | SubmitHumanInputResponseRequest;

/** Whether two answers to the same questions say the same. A secret can't be compared, and isn't. */
function sameResponse(
  questions: readonly AnsweredQuestion[],
  one: Response,
  other: Response,
): boolean {
  if (one.outcome !== "answered" || other.outcome !== "answered") {
    const decides = (each: Response) => each.outcome === "skipped" && Boolean(each.agentDecides);
    return one.outcome === other.outcome && decides(one) === decides(other);
  }
  const plain = ({ answers }: Extract<Response, { outcome: "answered" }>) =>
    questions.flatMap(({ id, kind }) => {
      if (kind === "secret") return [];
      const answer = answers.find((each) => each.questionId === id);
      return [[id, [...(answer?.values ?? [])].sort(), answer?.other?.trim() ?? ""]];
    });
  return JSON.stringify(plain(one)) === JSON.stringify(plain(other));
}

/** Whether this outcome is what the person asked for, so there is nothing to tell them. */
export function isOwnOutcome(
  outcome: DecisionCardRequestOutcome,
  move: RequestMove,
  subjectId: string,
): boolean {
  if (outcome.kind !== "answered") return false;
  const { answer, by } = outcome;
  // An edited version was never what they approved here: their own is told apart before this.
  if ("decision" in answer) {
    return move.kind === "approval" && move.decision === answer.decision && !answer.edited;
  }
  return (
    move.kind === "question" &&
    by === subjectId &&
    sameResponse(answer.questions, answer.response, move.response)
  );
}

export function requestAnsweredWords(answer: DecisionCardRequestAnswered, t: OpenGeniText): string {
  if (!("decision" in answer)) return questionAnswerWords(answer.questions, answer.response, t);
  return t(answer.decision === "approve" ? "decisionCards.approved" : "decisionCards.declined");
}

/** Longer answers are cut: the line beside Undo and a row in the list have no room for them. */
const WORDS_MAX = 240;

/** The person's own words in an answer, apart from what they picked. Never a secret. */
function typedAnswers(
  questions: readonly HumanInputQuestion[],
  response: SubmitHumanInputResponseRequest,
  t: OpenGeniText,
): { words: string; picked: string } | undefined {
  if (response.outcome !== "answered") return undefined;
  const words: string[] = [];
  const picks = response.answers.flatMap((answer) => {
    const kind = questions.find((each) => each.id === answer.questionId)?.kind;
    if (kind === "secret") return [];
    words.push(...(kind === "text" ? answer.values : []), answer.other ?? "");
    return kind === "text" ? [] : [{ ...answer, other: undefined }];
  });
  const own = words.map((each) => each.trim()).filter(Boolean);
  if (own.length === 0) return undefined;
  const picked = picks.some((answer) => answer.values.length > 0)
    ? questionAnswerWords(questions, { outcome: "answered", answers: picks }, t)
    : "";
  return { words: own.join("\n\n"), picked };
}

/** What was answered to a question, in the words of its options. A secret is never repeated. */
export function questionAnswerWords(
  questions: readonly AnsweredQuestion[],
  response: HumanInputResponse | SubmitHumanInputResponseRequest,
  t: OpenGeniText,
): string {
  if (response.outcome !== "answered") {
    return response.outcome === "skipped" && response.agentDecides
      ? t("decisionCards.letTheAgentDecide")
      : t("decisionCards.skipped");
  }
  const said = response.answers.flatMap((answer) => {
    const question = questions.find((each) => each.id === answer.questionId);
    if (!question) return [];
    if (question.kind === "secret") return [t("decisionCards.secretGiven")];
    const picked = answer.values.map(
      (value) => question.options?.find((option) => option.id === value)?.label ?? value,
    );
    const other = answer.other?.trim();
    const words = [...picked, ...(other ? [other] : [])].join(", ");
    return words ? [words] : [];
  });
  const nothing = humanInputSaysNone(questions)
    ? "humanInputModel.noneOfThese"
    : "decisionCards.skipped";
  const words = said.join(". ") || t(nothing);
  return words.length > WORDS_MAX ? `${words.slice(0, WORDS_MAX - 1).trimEnd()}…` : words;
}
