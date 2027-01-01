// Answering a decision card (docs/decision-cards.md). The answer is an
// ordinary message from the person into the card's chat; the card settles in
// that message's own transaction, so either both happen or neither does.
import {
  type AnswerDecisionCardRequest,
  DECISION_CARD_BODY_MAX_CHARS,
  DecisionCard,
  DecisionCardContent,
  type DecisionCardConflict,
  type DecisionCardDraftVersion,
} from "@opengeni/contracts";
import {
  checkDecisionCardDraft,
  type DecisionCardDraftProblem,
} from "@opengeni/contracts/tool-review-text";
import {
  type Database,
  DecisionCardAnswerIdError,
  type DecisionCardAnswerRow,
  DecisionCardConflictError,
  DecisionCardNotFoundError,
  type DecisionCardRow,
  type PlacedDecisionCardRow,
  getDecisionCard,
  readWorkspacePeople,
  SessionCommandIdempotencyError,
  settleDecisionCardInTransaction,
  type StackRequestRow,
  type StackSkillChangeRow,
  takeBackDecisionCardAnswerInTransaction,
  withWorkspaceSubjectRls,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import type { AccessGrantAuthorization } from "../access";
import type { AcceptSessionUserMessageDependencies } from "../dependencies";
import { acceptSessionUserMessage } from "./sessions/accept-message";

/** Starts the client event id of the message that carries a card's answer. */
export const DECISION_CARD_ANSWER_EVENT_PREFIX = "card-answer:";

/** Starts the client event id of the message that takes back an answer an agent gave. */
const DECISION_CARD_TAKE_BACK_EVENT_PREFIX = "card-take-back:";

/** Whether a message is what the person did on a card, not words they wrote in the chat. */
export const isDecisionCardMessage = (clientEventId: string | null | undefined): boolean =>
  clientEventId?.startsWith(DECISION_CARD_ANSWER_EVENT_PREFIX) === true ||
  clientEventId?.startsWith(DECISION_CARD_TAKE_BACK_EVENT_PREFIX) === true;

type Labels = ReadonlyMap<string, string>;

/** The names of everyone who answered these cards, by subject. */
export async function decisionCardLabels(
  db: Database,
  cards: readonly DecisionCardRow[],
): Promise<Labels> {
  const byWorkspace = new Map<string, Set<string>>();
  for (const card of cards) {
    const subjects = byWorkspace.get(card.workspaceId) ?? new Set<string>();
    for (const answer of card.answers) subjects.add(answer.subjectId);
    byWorkspace.set(card.workspaceId, subjects);
  }
  const labels = new Map<string, string>();
  for (const [workspaceId, subjects] of byWorkspace) {
    if (subjects.size === 0) continue;
    const people = await readWorkspacePeople(db, workspaceId, [...subjects]);
    for (const [subjectId, person] of people) {
      if (person.name) labels.set(subjectId, person.name);
    }
  }
  return labels;
}

/** A card as its person sees it in their stack. */
export function presentDecisionCard(
  card: PlacedDecisionCardRow,
  labels: Labels,
  now = Date.now(),
): DecisionCard {
  const away = card.awayUntil !== null && Date.parse(card.awayUntil) > now;
  // Checked when it was posted; a field added since takes its default.
  const content = DecisionCardContent.parse(card.content);
  return DecisionCard.parse({
    ...content,
    id: card.id,
    workspaceId: card.workspaceId,
    sessionId: card.sessionId,
    sessionTitle: card.sessionTitle,
    sessionAvatar: card.sessionAvatar,
    agentId: card.agentId,
    kind: card.kind,
    title: card.title,
    decideBy: card.decideBy,
    priority: card.priority,
    priorityReason: card.priorityReason,
    state: card.state === "waiting" && away ? "away" : card.state,
    revision: card.revision,
    awayUntil: away ? card.awayUntil : null,
    draftEditable: content.draft !== null && card.kind === "decision",
    failed: card.failed,
    assumed: card.assumed,
    withdrawnBecause: card.withdrawnBecause,
    answers: card.answers.map((answer) => ({
      id: answer.id,
      revision: answer.revision,
      by: {
        subjectId: answer.subjectId,
        label: labels.get(answer.subjectId) ?? "A teammate",
      },
      agentSessionId: answer.agentSessionId,
      answer: answer.answer,
      choiceId: answer.choiceId,
      said: answer.said,
      draft: answer.draft,
      createdAt: answer.createdAt,
      takenBackAt: answer.takenBackAt,
    })),
    eventSequence: card.eventSequence,
    createdAt: card.createdAt,
    updatedAt: card.updatedAt,
  });
}

/** A question, approval, Skill change or other request from a chat, as a card in the stack. */
export function presentStackRequest(
  request: StackRequestRow | StackSkillChangeRow,
  now = Date.now(),
): DecisionCard {
  const away = request.awayUntil !== null && Date.parse(request.awayUntil) > now;
  return DecisionCard.parse({
    ...DecisionCardContent.parse({}),
    body: (request.personBody ?? request.body).slice(0, DECISION_CARD_BODY_MAX_CHARS),
    id: request.id,
    workspaceId: request.workspaceId,
    sessionId: request.sessionId,
    sessionTitle: request.sessionTitle,
    sessionAvatar: request.sessionAvatar,
    agentId: request.agentId,
    kind: "decision",
    title: request.personTitle ?? request.title,
    decideBy: request.decideBy,
    priority: request.priority,
    priorityReason: request.priorityReason,
    state: away ? "away" : "waiting",
    revision: request.round ?? 1,
    awayUntil: away ? request.awayUntil : null,
    failed: false,
    request: {
      kind: request.kind,
      sourceKey: request.sourceKey,
      round: request.round,
      ...("skill" in request ? { skill: request.skill } : {}),
    },
    answers: [],
    eventSequence: request.eventSequence,
    createdAt: request.createdAt,
    updatedAt: request.updatedAt,
  });
}

/** What one answer can hold: the button, what the controls say and their own words. */
const ANSWER_SAID_MAX_CHARS = 20_500;

export type DecisionCardAnswerGiven = Pick<
  AnswerDecisionCardRequest,
  "answer" | "choiceId" | "text" | "fields" | "fieldsSaid" | "draft"
>;

const DRAFT_PROBLEMS: Record<DecisionCardDraftProblem["code"], string> = {
  draft_empty: "is empty",
  draft_too_long: "is too long",
  draft_invalid_character: "has an invisible character that can't be sent (NUL). Remove it",
};

/** The person's version of the card's draft; null when they sent none or changed nothing. */
function changedDraft(
  original: DecisionCardContent["draft"],
  { answer, draft }: DecisionCardAnswerGiven,
): DecisionCardDraftVersion | null {
  if (!draft) return null;
  const refuse = (message: string) => new HTTPException(422, { message });
  if (!original) throw refuse("The card has no draft to change");
  if (answer === "no" || answer === "seen") {
    throw refuse("A changed draft goes with a yes or with words");
  }
  for (const part of ["to", "subject"] as const) {
    if ((original[part] === undefined) !== (draft[part] === undefined)) {
      throw refuse("Send the draft with the parts it has on the card");
    }
  }
  const checked = checkDecisionCardDraft(original, draft);
  if (checked.ok) return checked.draft;
  const { code, field } = checked.problem;
  const part = { to: "recipient", subject: "subject", body: "message" }[field];
  throw refuse(`The ${part} ${DRAFT_PROBLEMS[code]}`);
}

/**
 * The words the chat reads for an answer: the button the person pressed, in
 * its own label, then what the card's own controls say and anything they
 * added. `text` has the draft they changed too, so the chat shows what they
 * approved. Throws when the card has no such button.
 */
export function decisionCardAnswerWords(
  card: { kind: PlacedDecisionCardRow["kind"]; content: Record<string, unknown> },
  given: DecisionCardAnswerGiven,
): { said: string; text: string; how: string; draft: DecisionCardDraftVersion | null } {
  const content = DecisionCardContent.parse(card.content);
  const refuse = (message: string) => new HTTPException(422, { message });
  if (given.fields && !content.html) throw refuse("The card has no controls of its own");
  const words = given.text?.trim() ?? "";
  const filled = (given.fields && given.fieldsSaid?.trim()) || "";
  const draft = changedDraft(content.draft, given);
  const version = draft ? [draft.to, draft.subject, draft.text] : [];
  const paragraphs = (parts: readonly (string | undefined)[]) => parts.filter(Boolean).join("\n\n");
  const pressed = (label: string, how: string) => ({
    said: paragraphs([label, filled, words]),
    text: paragraphs([label, ...version, filled, words]),
    how,
    draft,
  });
  switch (given.answer) {
    case "words":
      return {
        said: paragraphs([words, filled]),
        text: paragraphs([words, filled, ...version]),
        how: "in their own words, without pressing a button",
        draft,
      };
    case "seen":
      if (card.kind !== "fyi") {
        if (given.fields || words) throw refuse("Dismiss a card without an answer");
        return { said: "Dismissed", text: "Dismissed", how: "", draft };
      }
      return { said: words, text: words, how: "after reading it", draft };
    case "choice": {
      const choice = content.choices.find((each) => each.id === given.choiceId);
      if (!choice) throw refuse("The card has no such choice");
      return pressed(choice.label, `by picking the choice "${choice.id}"`);
    }
    case "yes":
      if (card.kind === "fyi") throw refuse("An FYI asks nothing");
      if (content.choices.length > 0) throw refuse("Pick one of the card's choices");
      if (content.wordsOnly) throw refuse("This card has no yes button. Answer it in words");
      return pressed(content.yesLabel, `with the yes button, "${content.yesLabel}"`);
    case "no": {
      if (card.kind === "fyi") throw refuse("An FYI asks nothing");
      const label = content.noLabel ?? "No";
      return pressed(label, `with the no button, "${label}"`);
    }
  }
}

/**
 * Which card a message answers, for the agent that reads it. The chat shows
 * the title beside the answer and reads it from these words
 * (`answeredDecisionCardTitle` in @opengeni/react), so they change together.
 */
export function decisionCardAnswerContext(
  card: Pick<PlacedDecisionCardRow, "kind" | "title" | "key" | "assumed">,
  how: string,
  given: Partial<Pick<DecisionCardAnswerGiven, "answer" | "fields" | "fieldsSaid">> & {
    draft?: DecisionCardDraftVersion | null | undefined;
  } = {},
): string {
  const read = given.fieldsSaid?.trim();
  if (given.answer === "seen" && card.kind === "decision") {
    const dismissed = `This message answers your decision card ${JSON.stringify(card.title)} (key ${JSON.stringify(card.key)}). They dismissed it without an answer, which is neither a yes nor a no.`;
    return card.assumed
      ? `${dismissed} You had already gone on with this, without an answer: ${JSON.stringify(card.assumed.pick)}. That stands. Don't ask again unless something important changes.`
      : `${dismissed} Don't do what needed their yes, and don't ask again unless something important changes.`;
  }
  const controls = given.fields
    ? `${read ? ` Sent with the answer, as they read it: ${read}.` : ""} The controls' values: ${JSON.stringify(given.fields)}.`
    : "";
  const version = !given.draft
    ? ""
    : given.answer === "words"
      ? ` They also changed the draft on the card, which isn't a yes by itself. Their version replaces yours: ${JSON.stringify(given.draft)}.`
      : given.answer === "choice"
        ? // "Don't send" is a choice too.
          ` They changed the draft on the card first. It isn't a yes to sending by itself: do what their choice says. Where that uses the draft, use their version exactly as it is, not yours: ${JSON.stringify(given.draft)}.`
        : ` They changed the draft on the card first. This is the version they said yes to: use it exactly as it is, not yours: ${JSON.stringify(given.draft)}.`;
  const answered = `This message answers your decision card ${JSON.stringify(card.title)} (key ${JSON.stringify(card.key)}). They answered ${how}.${version}${controls}`;
  if (!card.assumed) return answered;
  return `${answered} You had already gone on with this, without an answer: ${JSON.stringify(card.assumed.pick)}. Their answer replaces it.`;
}

/** How much of the answer the agent is reminded of. */
const TAKEN_BACK_SAID_CHARS = 500;

/** What the agent reads when the person takes back an answer an agent gave for them. */
export function decisionCardTakenBackContext(
  card: Pick<PlacedDecisionCardRow, "title" | "key" | "assumed">,
  said: string,
): string {
  const answer = JSON.stringify(said.slice(0, TAKEN_BACK_SAID_CHARS));
  const now = card.assumed
    ? `The card is back at what you had gone on with, ${JSON.stringify(card.assumed.pick)}`
    : "The card waits for them again";
  return `This message takes back an answer to your decision card ${JSON.stringify(card.title)} (key ${JSON.stringify(card.key)}). An agent recorded ${answer} as their answer. Stop anything you are doing because of it. Undo what you did because of it where that is safe, and tell them what stays done. ${now}.`;
}

/** The refusal of an answer that came too late, for a 409. */
export async function decisionCardConflict(
  db: Database,
  error: DecisionCardConflictError,
  input: { workspaceId: string; subjectId: string },
): Promise<DecisionCardConflict> {
  const card = await getDecisionCard(db, { ...input, cardId: error.cardId });
  if (!card) throw new DecisionCardNotFoundError();
  return {
    reason: error.reason,
    card: presentDecisionCard(card, await decisionCardLabels(db, [card])),
  };
}

const theAnswer = (
  card: PlacedDecisionCardRow,
  answerId: string,
): DecisionCardAnswerRow | undefined => card.answers.find((answer) => answer.id === answerId);

/**
 * Answer a card as the signed-in person. Sending the same answer id again
 * changes nothing; a card that someone answered, changed or withdrew
 * meanwhile throws {@link DecisionCardConflictError}, and an id that belongs
 * to another answer {@link DecisionCardAnswerIdError}.
 */
export async function answerDecisionCard(
  deps: AcceptSessionUserMessageDependencies,
  authorization: AccessGrantAuthorization,
  input: { workspaceId: string; cardId: string; request: AnswerDecisionCardRequest },
): Promise<PlacedDecisionCardRow> {
  const { grant } = authorization;
  const { workspaceId, cardId, request } = input;
  const { subjectId } = grant;
  const read = async () => {
    const card = await getDecisionCard(deps.db, { workspaceId, cardId, subjectId });
    if (!card) throw new DecisionCardNotFoundError();
    return card;
  };
  const card = await read();
  if (!card.deciders.includes(subjectId)) {
    throw new HTTPException(403, { message: "This card asks someone else" });
  }
  const given = theAnswer(card, request.answerId);
  if (given) {
    if (given.subjectId !== subjectId) throw new DecisionCardNotFoundError();
    return card;
  }
  if (card.state !== "waiting" && card.state !== "assumed") {
    throw new DecisionCardConflictError(
      card.state === "withdrawn" ? "withdrawn" : "answered",
      cardId,
    );
  }
  if (card.revision !== request.revision) throw new DecisionCardConflictError("changed", cardId);
  const { said, text, how, draft } = decisionCardAnswerWords(card, request);
  if (said.length > ANSWER_SAID_MAX_CHARS) {
    throw new HTTPException(422, {
      message: "Your answer is too long to send together with what is on the card. Shorten it.",
    });
  }
  const settle = (tx: Database, turnId: string | null) =>
    settleDecisionCardInTransaction(tx, {
      accountId: card.accountId,
      workspaceId,
      cardId,
      revision: request.revision,
      answerId: request.answerId,
      subjectId,
      answer: request.answer,
      choiceId: request.choiceId ?? null,
      said,
      draft,
      turnId,
    });
  if (said === "") {
    // Read, with nothing to say: the agent isn't woken for it.
    try {
      await withWorkspaceSubjectRls(deps.db, workspaceId, subjectId, (tx) => settle(tx, null));
    } catch (error) {
      if (!(error instanceof DecisionCardConflictError)) throw error;
      // The same answer, sent twice at once: the other one got here first.
      const now = await read();
      if (theAnswer(now, request.answerId)?.subjectId !== subjectId) throw error;
      return now;
    }
    return await read();
  }
  try {
    await acceptSessionUserMessage(deps, grant, workspaceId, card.sessionId, {
      text,
      modelContext: decisionCardAnswerContext(card, how, { ...request, draft }),
      clientEventId: `${DECISION_CARD_ANSWER_EVENT_PREFIX}${request.answerId}`,
      // A working agent reads it at its next step; an idle one wakes.
      delivery: "add_or_send",
      timeZone: request.timeZone ?? null,
      dictationRecordingIds: request.dictationRecordingIds ?? null,
      authorization,
      withAcceptedTurn: settle,
    });
  } catch (error) {
    if (error instanceof SessionCommandIdempotencyError) throw new DecisionCardAnswerIdError();
    throw error;
  }
  const settled = await read();
  // The chat had a message with this id already, for another card or for an
  // answer the person took back, so nothing was recorded here.
  if (!theAnswer(settled, request.answerId)) throw new DecisionCardAnswerIdError();
  return settled;
}

/**
 * Take back an answer an agent gave for the signed-in person. Its chat is told,
 * so the agent stops, and the card stands as it did before. Doing it again
 * changes nothing; a card that moved on since throws {@link DecisionCardConflictError}.
 */
export async function takeBackDecisionCardAnswer(
  deps: AcceptSessionUserMessageDependencies,
  authorization: AccessGrantAuthorization,
  input: { workspaceId: string; cardId: string; answerId: string },
): Promise<PlacedDecisionCardRow> {
  const { grant } = authorization;
  const { workspaceId, cardId, answerId } = input;
  const { subjectId } = grant;
  const read = async () => {
    const card = await getDecisionCard(deps.db, { workspaceId, cardId, subjectId });
    if (!card) throw new DecisionCardNotFoundError();
    return card;
  };
  const card = await read();
  const answer = theAnswer(card, answerId);
  if (!answer?.agentSessionId || answer.subjectId !== subjectId) {
    throw new DecisionCardNotFoundError();
  }
  if (answer.takenBackAt) return card;
  // Taken back before, but that message was removed unread: this is a new one.
  const again = answer.takenBackTurnId ? `:${answer.takenBackTurnId}` : "";
  await acceptSessionUserMessage(deps, grant, workspaceId, card.sessionId, {
    text: `Taken back: ${answer.said}`,
    modelContext: decisionCardTakenBackContext(card, answer.said),
    clientEventId: `${DECISION_CARD_TAKE_BACK_EVENT_PREFIX}${answerId}${again}`,
    delivery: "add_or_send",
    authorization,
    withAcceptedTurn: async (tx, turnId) => {
      await takeBackDecisionCardAnswerInTransaction(tx, {
        accountId: card.accountId,
        workspaceId,
        cardId,
        answerId,
        subjectId,
        turnId,
      });
    },
  });
  return await read();
}
