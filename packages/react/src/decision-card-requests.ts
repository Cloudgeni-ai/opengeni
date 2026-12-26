// Questions, approvals and Skill changes that stand among a person's decision
// cards (docs/decision-cards.md). Their chat, or the Skill, owns them: they are read
// there, answered through its own routes, and only their place in the stack is the
// stack's.
// No DOM and no React Native, so web, desktop and phone behave alike.
import {
  OpenGeniApiError,
  type DecisionCard,
  type DecisionCardRequest,
  type HumanInputQuestion,
  type HumanInputResponse,
  type McpElicitationAnswer,
  type OpenGeniClient,
  type SessionAdminAccess,
  type SessionHumanInputRequest,
  type SubmitHumanInputResponseRequest,
  type ToolActionReview,
  type ToolReviewEdits,
} from "@opengeni/sdk";
import { projectPendingApprovals, type PendingApproval } from "./approvals";
import { choiceOffersOther, humanInputSaysNone } from "./human-input-model";
import type { OpenGeniText } from "./messages/runtime";
import { toolReviewDraftWords } from "./tool-review-edit-model";
import {
  activeSessionAccess,
  coveredByWorkspaceAccess,
  offersWorkspaceAccess,
} from "./session-admin-access-model";
import { unsentToolReviewCopyText } from "./tool-review-unsent-model";
import { OPEN_REQUEST_EVENT_LIMIT, OPEN_REQUEST_EVENT_TYPES } from "./request-events";

export type DecisionCardRequestsClient = Pick<
  OpenGeniClient,
  | "getHumanInputRequest"
  | "submitHumanInputResponse"
  | "getToolActionReview"
  | "sendApprovalDecision"
  | "listEventPage"
> &
  /** For Skill changes. A client without all three isn't sent any. */
  Partial<
    Pick<OpenGeniClient, "readWorkspaceSkill" | "approveWorkspaceSkill" | "rejectWorkspaceSkill">
  > &
  /** For full access in the chat's workspace. A client without all three isn't offered it. */
  Partial<AccessClient>;

type AccessClient = Pick<
  OpenGeniClient,
  "getSessionAdminAccess" | "grantSessionWorkspaceAccess" | "revokeSessionAdminAccess"
>;

type SkillClient = Required<
  Pick<
    DecisionCardRequestsClient,
    "readWorkspaceSkill" | "approveWorkspaceSkill" | "rejectWorkspaceSkill"
  >
>;

/** The exact version of a Skill that a change would put in use. */
type SkillReviewReference = NonNullable<DecisionCardRequest["skill"]>;

/** Whether this client can show a Skill change and settle it. */
export function decidesSkillChanges<Client extends Partial<SkillClient>>(
  client: Client,
): client is Client & SkillClient {
  return (
    typeof client.readWorkspaceSkill === "function" &&
    typeof client.approveWorkspaceSkill === "function" &&
    typeof client.rejectWorkspaceSkill === "function"
  );
}

function givesAccess<Client extends Partial<AccessClient>>(
  client: Client,
): client is Client & AccessClient {
  return (
    typeof client.getSessionAdminAccess === "function" &&
    typeof client.grantSessionWorkspaceAccess === "function" &&
    typeof client.revokeSessionAdminAccess === "function"
  );
}

/** A card in the stack whose record is a request in its chat. */
export type RequestCard = DecisionCard & { request: DecisionCardRequest };

export function isRequestCard(card: DecisionCard): card is RequestCard {
  return Boolean(card.request);
}

/** Whether this item is answered on the card, as a question, an approval and a Skill change are. */
export function answeredOnCard(card: DecisionCard): boolean {
  const kind = card.request?.kind;
  return kind === "question" || kind === "approval" || kind === "skill_change";
}

/** What a request asks, as its own chat shows it. */
export type OpenDecisionCardRequest =
  | { kind: "question"; request: SessionHumanInputRequest }
  | {
      kind: "approval";
      approval: PendingApproval;
      /** The chat's full access, where the person may give it and this action is one it covers. */
      access?: SessionAdminAccess | undefined;
    };

/** A Skill change as the question its own agent would have asked: the same form, one press each. */
function skillChangeQuestion(card: RequestCard, skill: SkillReviewReference) {
  const removal = Boolean(skill.removalOperationId);
  const question: HumanInputQuestion = {
    id: `skill:${skill.revisionId}`,
    kind: "single_select",
    confirm: true,
    label: card.title,
    prompt: card.body,
    options: [
      { id: "save", label: removal ? "Permanently delete" : "Save" },
      { id: "skip", label: removal ? "Keep Skill" : "Don't save" },
    ],
    required: true,
    allowOther: false,
    skillReview: skill,
  };
  return {
    id: card.id,
    workspaceId: card.workspaceId,
    sessionId: card.sessionId,
    // It belongs to no turn: the agent went on without it.
    turnId: card.id,
    turnGeneration: 1,
    creationAttemptId: card.id,
    toolCallId: card.id,
    status: "pending",
    questions: [question],
    allowSkip: false,
    response: null,
    respondedBy: null,
    respondedAt: null,
    expiresAt: null,
    createdAt: card.createdAt,
    updatedAt: card.updatedAt,
  } satisfies SessionHumanInputRequest;
}

/** What became of one version of a Skill; null while it waits. */
async function skillChangeOutcome(
  client: DecisionCardRequestsClient,
  workspaceId: string,
  skill: SkillReviewReference,
): Promise<DecisionCardRequestOutcome | null> {
  if (!decidesSkillChanges(client)) return { kind: "gone" };
  const decided = (decision: "approve" | "reject"): DecisionCardRequestOutcome => ({
    kind: "answered",
    by: null,
    answer: { decision },
  });
  const removal = Boolean(skill.removalOperationId);
  const now = await client
    .readWorkspaceSkill(workspaceId, skill.skillId, skill.revisionId)
    .catch((error: unknown) => {
      if (error instanceof OpenGeniApiError && error.status === 404) return null;
      throw error;
    });
  // Nothing of a deleted Skill is left, also not the suggestion to delete it.
  if (!now) return removal ? decided("approve") : { kind: "gone" };
  if (now.activeRevisionId === skill.revisionId) return decided("approve");
  if (now.pendingRevisionIds.includes(skill.revisionId)) return null;
  const replaced =
    now.pendingRevisionIds.length > 0 || now.activeRevisionId !== skill.expectedRevisionId;
  return replaced ? { kind: "gone" } : decided("reject");
}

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
  if (kind === "skill_change" && card.request.skill) {
    const { skill } = card.request;
    const outcome = await skillChangeOutcome(client, workspaceId, skill);
    return outcome ? null : { kind: "question", request: skillChangeQuestion(card, skill) };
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
    if (round !== null && approval.elicitation?.round !== round) return null;
    const access = await accessToGive(client, card, approval);
    return { kind, approval, ...(access ? { access } : {}) };
  }
  const review = await client.getToolActionReview(workspaceId, sessionId, sourceKey);
  return review.status === "pending"
    ? { kind, approval: { id: sourceKey, name: review.toolName ?? card.title } }
    : null;
}

/** Null where there is nothing to offer, also when it can't be read. */
async function accessToGive(
  client: DecisionCardRequestsClient,
  { sessionId, workspaceId }: RequestCard,
  approval: PendingApproval,
): Promise<SessionAdminAccess | null> {
  if (!coveredByWorkspaceAccess(approval) || !givesAccess(client)) return null;
  const access = await client.getSessionAdminAccess(workspaceId, sessionId).catch(() => null);
  return access && offersWorkspaceAccess(access) && !activeSessionAccess(access) ? access : null;
}

/** How long it is tried again to take access back while there is no connection. */
const TAKE_BACK_DELAYS_MS = [1_000, 4_000, 15_000, 60_000, 240_000];

/** A refusal that says so itself; everything else may pass and is tried again. */
export function refusal(error: unknown): OpenGeniApiError | null {
  if (!(error instanceof OpenGeniApiError)) return null;
  const { status } = error;
  // A sign-in that ran out comes back; the answer waits for it.
  if (status === 401 || status === 408 || status === 425 || status === 429 || status >= 500) {
    return null;
  }
  return status >= 400 ? error : null;
}

/** Access that a press gave a chat, while it may have to be taken back. */
type GivenAccess = {
  /** When the server says it was given; null until then, when its answer never came. */
  since: string | null;
  trying: Promise<void> | null;
  next?: ReturnType<typeof setTimeout>;
};

/** What is still being taken back, by chat: a new press there takes it over. */
const takingBack = new WeakMap<AccessClient, Map<string, GivenAccess>>();

/** Whether the access the chat has now is the one that press gave, and all it has. */
function isStillGiven({ active, workspaceAccess }: SessionAdminAccess, given: GivenAccess) {
  return (
    !active &&
    workspaceAccess?.active === true &&
    workspaceAccess.expiresAt === null &&
    (given.since === null || workspaceAccess.grantedAt === given.since)
  );
}

/**
 * Give a chat full access in its workspace. Resolves to what takes it back, for
 * when the approval it came with doesn't count; null when the chat already had it.
 */
export async function giveChatAccess(
  client: DecisionCardRequestsClient,
  { sessionId, workspaceId }: RequestAddress,
): Promise<(() => Promise<void>) | null> {
  if (!givesAccess(client)) throw new Error("This client can't give a chat full access");
  const chats = takingBack.get(client) ?? new Map<string, GivenAccess>();
  takingBack.set(client, chats);
  const chat = `${workspaceId}/${sessionId}`;
  const read = () => client.getSessionAdminAccess(workspaceId, sessionId);
  const done = (given: GivenAccess) => {
    clearTimeout(given.next);
    if (chats.get(chat) === given) chats.delete(chat);
  };
  const takeBack = async (given: GivenAccess, tries = 0): Promise<void> => {
    chats.set(chat, given);
    const again = () => {
      const delay = TAKE_BACK_DELAYS_MS[tries];
      if (delay === undefined) return done(given);
      // Nobody waits for the next try.
      given.next = setTimeout(() => void takeBack(given, tries + 1), delay);
    };
    const attempt = async () => {
      try {
        const now = await read();
        if (isStillGiven(now, given)) {
          given.since = now.workspaceAccess?.grantedAt ?? null;
          await client.revokeSessionAdminAccess(workspaceId, sessionId);
        } else if (given.since === null && tries === 0 && !activeSessionAccess(now)) {
          // What was asked for as the connection broke may still arrive.
          return again();
        }
        done(given);
      } catch (error) {
        // A refusal says there is nothing to take back.
        if (refusal(error)) done(given);
        else again();
      }
    };
    given.trying = attempt();
    await given.trying;
    given.trying = null;
  };
  let now: SessionAdminAccess;
  do {
    await chats.get(chat)?.trying;
    now = await read();
  } while (chats.get(chat)?.trying);
  const earlier = chats.get(chat);
  if (activeSessionAccess(now)) {
    if (!earlier || !isStillGiven(now, earlier)) return null;
    // An earlier press gave it and it wasn't taken back yet. Now it is wanted again.
    done(earlier);
    return () => takeBack(earlier);
  }
  if (earlier) done(earlier);
  try {
    const { workspaceAccess } = await client.grantSessionWorkspaceAccess(workspaceId, sessionId, {
      durationHours: null,
    });
    return () => takeBack({ since: workspaceAccess?.grantedAt ?? null, trying: null });
  } catch (error) {
    // The connection may have gone after it was given. A refusal gave nothing.
    if (!refusal(error)) await takeBack({ since: null, trying: null });
    throw error;
  }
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
  /**
   * `edited`: what was approved is somebody's own version, not the agent's.
   * `words`: what the person wrote when they declined it.
   */
  | { decision: "approve" | "reject"; edited?: true | undefined; words?: string | undefined };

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
  if (kind === "skill_change" && at.request.skill) {
    return await skillChangeOutcome(client, workspaceId, at.request.skill);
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
      /** The chat gets full access in its workspace with this yes, so it stops asking there. */
      access?: true | undefined;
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
      : { kind: "approval", decision: "reject", said: declinedWords(words, t), words };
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

/** Whether an answer to a Skill change saves it, or deletes the Skill where that was suggested. */
const savesSkill = ({ response }: Extract<RequestMove, { kind: "question" }>): boolean =>
  response.outcome === "answered" && response.answers[0]?.values[0] === "save";

/** Answer a request in its chat. False when an answer from elsewhere stands instead. */
export async function sendRequestMove(
  client: DecisionCardRequestsClient,
  at: RequestAddress,
  move: RequestMove,
  id: string,
): Promise<boolean> {
  const { workspaceId, sessionId } = at;
  const { skill, sourceKey } = at.request;
  if (skill) {
    if (move.kind !== "question" || !decidesSkillChanges(client)) return false;
    const save = savesSkill(move);
    // The same id again gets the receipt of the first time.
    const request = {
      operationId: id,
      revisionId: skill.revisionId,
      expectedRevisionId: skill.expectedRevisionId,
      expectedScopeVersion: skill.expectedScopeVersion,
      ...(skill.removalOperationId ? { removalOperationId: skill.removalOperationId } : {}),
      reason: `${save ? "Approve" : "Decline"} exact Skill revision from the person's stack`,
    };
    const receipt = save
      ? await client.approveWorkspaceSkill(workspaceId, skill.skillId, request)
      : await client.rejectWorkspaceSkill(workspaceId, skill.skillId, request);
    return save
      ? receipt.outcome === "applied" && receipt.decision !== "rejected"
      : receipt.decision === "rejected";
  }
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
    if (move.kind === "question") return savesSkill(move) === (answer.decision === "approve");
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
  if (answer.decision === "approve") return t("decisionCards.approved");
  return declinedWords(answer.words ?? "", t);
}

/** What the person decided on this device, as every other device reads it from the server. */
export function approvalAnswered(
  move: Extract<RequestMove, { kind: "approval" }>,
): DecisionCardRequestAnswered {
  return {
    decision: move.decision,
    ...(move.edits ? { edited: true } : {}),
    ...(move.words ? { words: move.words } : {}),
  };
}

/** "Declined. Say Thursday instead": the same on the device it was written on and on every other. */
function declinedWords(words: string, t: OpenGeniText): string {
  return buttonAndWords(t("decisionCards.declined"), words, t);
}

/**
 * "Merge. Only after the backup is done": the button, then what they added.
 * Words that begin with the button say it themselves: "No, don't order it".
 */
export function buttonAndWords(button: string, words: string, t: OpenGeniText): string {
  if (!words) return button;
  if (saysButton(button, words, t.locale)) return words;
  if (/[.!?…]$/.test(button)) return `${button} ${words}`;
  return t("decisionCards.buttonAndWords", { button, words });
}

/** Only with a mark after it: "No problem, go ahead" doesn't say the "No" they pressed. */
function saysButton(button: string, words: string, locale: string | undefined): boolean {
  const said = words.trim().slice(0, button.length);
  const after = words.trim().slice(button.length);
  return (
    said.toLocaleLowerCase(locale) === button.toLocaleLowerCase(locale) &&
    /^(?:$|\s*[.,;:!…]|\s+[–—-]\s|\s*\n)/u.test(after)
  );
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
