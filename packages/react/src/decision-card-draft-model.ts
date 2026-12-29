// The person's own version of the draft on a decision card. It is written in the
// email editor and kept where the versions of emails that wait for approval are
// (tool-review-edit-model.ts), under the card and its revision. No DOM here.
import type { DecisionCard, DecisionCardDraftVersion, ToolActionReview } from "@opengeni/sdk";
import { useMemo } from "react";
import type { OpenGeniText } from "./messages/runtime";
import {
  changedPlainDrafts,
  closeToolReviewEditing,
  dropToolReviewDraft,
  finishToolReviewEditing,
  plainDraftVersion,
  showToolReviewProblem,
  useToolReviewEdit,
  useToolReviewEditing,
  type ToolReviewEdit,
} from "./tool-review-edit-model";
import {
  forgetUnsentToolReviews,
  unsentToolReviewCopyText,
  type ToolReviewUnsentField,
} from "./tool-review-unsent-model";

const PREFIX = "decision-card:";
/**
 * An app can hold several accounts, and one card can wait for more than one of them:
 * each has a version of its own.
 */
const prefixOf = (subjectId: string) => `${PREFIX}${subjectId}:`;
const reviewIdOf = (cardId: string, subjectId: string) => `${prefixOf(subjectId)}${cardId}`;
const keyOf = (card: Pick<DecisionCard, "id" | "revision">, subjectId: string) => ({
  id: reviewIdOf(card.id, subjectId),
  actionDigest: String(card.revision),
});

/** What the email editor reads: a card's draft as an email that waits for approval. */
function reviewOf(
  card: DecisionCard,
  subjectId: string,
  draft: DecisionCardDraftVersion,
): ToolActionReview {
  const text = (value: string | undefined) =>
    value ? [{ text: value.replace(/\r\n?/gu, "\n") }] : [];
  return {
    ...keyOf(card, subjectId),
    version: 1,
    revision: String(card.revision),
    status: "pending",
    title: card.title,
    effects: [],
    fields: [],
    moreFields: 0,
    reason: "",
    createdAt: card.createdAt,
    updatedAt: card.updatedAt,
    approveLabel: card.yesLabel,
    availableActions: ["approve"],
    detailsAvailable: false,
    editable: {
      kind: "email",
      to: draft.to ? [draft.to] : [],
      cc: [],
      bcc: [],
      subject: text(draft.subject),
      body: text(draft.text),
    },
  };
}

/** A card's draft as the person sees it, and the way to change it. */
export type DecisionCardDraftEdit = {
  /** What the editor is given with `edit`. */
  review: ToolActionReview;
  edit: ToolReviewEdit;
  /** Their version, or the agent's while they changed nothing. */
  shown: DecisionCardDraftVersion;
};

/**
 * What the person `subjectId` makes of this card's draft. Null where it is only to be
 * read: an older server, or a card that isn't being asked.
 */
export function useDecisionCardDraft(
  card: DecisionCard,
  subjectId: string,
): DecisionCardDraftEdit | null {
  const offered = card.draftEditable === true && card.state === "waiting" ? card.draft : null;
  const review = useMemo(
    () => reviewOf(card, subjectId, offered ?? { text: "" }),
    // Read again, the same version of a card says the same.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
    [card.id, card.revision, subjectId, offered === null],
  );
  // An empty draft stands for none: the hooks below run either way.
  const plain = useMemo(
    () => offered,
    // oxlint-disable-next-line react-hooks/exhaustive-deps
    [review],
  );
  const edit = useToolReviewEdit(review, { enabled: plain !== null, plain });
  if (!edit || !plain) return null;
  const line = (parts: ToolReviewEdit["draft"]["subject"]) =>
    parts.map((part) => ("text" in part ? part.text : part.reference)).join("");
  return {
    review,
    edit,
    shown: {
      ...(plain.to === undefined ? {} : { to: edit.draft.to.trim() }),
      ...(plain.subject === undefined ? {} : { subject: line(edit.draft.subject).trim() }),
      text: line(edit.draft.body).trim(),
    },
  };
}

/** Whether they are writing in this card's draft; a finger that moves there doesn't answer the card. */
export const useDecisionCardDraftEditing = (
  card: DecisionCard | null,
  subjectId: string,
): boolean => useToolReviewEditing(card && keyOf(card, subjectId));

/** Back to reading, as the draft's Done button does. */
export const finishDecisionCardDraft = (card: DecisionCard, subjectId: string): void =>
  finishToolReviewEditing(keyOf(card, subjectId));

/**
 * Their version of this card's draft, as it goes with an answer; null when they
 * changed nothing. Undefined when it can't be sent as it is: the card says why.
 */
export function decisionCardDraftVersion(
  card: Pick<DecisionCard, "id" | "revision">,
  subjectId: string,
): DecisionCardDraftVersion | null | undefined {
  const key = keyOf(card, subjectId);
  const checked = plainDraftVersion(key);
  if (checked.ok) return checked.draft;
  showToolReviewProblem(key.id, checked.problem);
  return undefined;
}

/** The answer is on its way: the draft is to be read again, with their changes. */
export const closeDecisionCardDraft = (cardId: string, subjectId: string): void =>
  closeToolReviewEditing(reviewIdOf(cardId, subjectId));

/** Nothing is left to do with their version. */
export const dropDecisionCardDraft = (cardId: string, subjectId: string): void =>
  dropToolReviewDraft(reviewIdOf(cardId, subjectId));

/** The cards whose draft this person changed without answering, and what they wrote. */
export const changedDecisionCardDrafts = (
  subjectId: string,
): {
  cardId: string;
  reviewId: string;
  mine: ToolReviewUnsentField[];
}[] => {
  const prefix = prefixOf(subjectId);
  return changedPlainDrafts().flatMap((each) =>
    each.reviewId.startsWith(prefix)
      ? [{ ...each, cardId: each.reviewId.slice(prefix.length) }]
      : [],
  );
};

/** This person signs out: nothing they wrote in a card's draft stays behind. */
export function forgetDecisionCardDrafts(subjectId: string): void {
  for (const { reviewId } of changedDecisionCardDrafts(subjectId)) dropToolReviewDraft(reviewId);
  forgetUnsentToolReviews(subjectId);
}

/** A version whole, for the clipboard: with the recipient and subject named, when it has them. */
export const decisionCardDraftCopyText = (
  t: OpenGeniText,
  draft: DecisionCardDraftVersion,
): string =>
  unsentToolReviewCopyText(t, {
    mine: [
      ...(draft.to ? [{ field: "to" as const, text: draft.to }] : []),
      ...(draft.subject ? [{ field: "subject" as const, text: draft.subject }] : []),
      { field: "body", text: draft.text },
    ],
  });

export const sameDecisionCardDraft = (
  a: DecisionCardDraftVersion | null | undefined,
  b: DecisionCardDraftVersion | null | undefined,
): boolean => a?.to === b?.to && a?.subject === b?.subject && a?.text === b?.text;
