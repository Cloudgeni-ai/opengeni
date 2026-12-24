import type { ToolActionReview } from "@opengeni/sdk";
import { settleToolReviewDraft, toolReviewDraftWords } from "./tool-review-edit-model";
import {
  addUnsentToolReview,
  type ToolReviewUnsent,
  type ToolReviewUnsentOutcome,
} from "./tool-review-unsent-model";

const isConflict = (cause: unknown) =>
  typeof cause === "object" && cause !== null && (cause as { status?: unknown }).status === 409;

function outcomeOf(review: ToolActionReview): ToolReviewUnsentOutcome {
  switch (review.status) {
    case "approved":
    case "executing":
    case "completed":
    case "partial":
    case "unknown":
    case "failed":
      return review.edited ? "edited" : "original";
    case "rejected":
      return "declined";
    default:
      return "changed";
  }
}

/**
 * A person's own version of an email was refused with 409. The server says the
 * same whether the action was decided first or changed under them, so this
 * reads it again. An answer: it no longer waits, and `useUnsentToolReviews` tells
 * the person that their version wasn't sent and what was. Null: an ordinary
 * failure, which leaves the card waiting with their text and shows why.
 */
export async function settleEditConflict({
  id,
  scope,
  cause,
  loadReview,
}: {
  id: string;
  /** The chat to tell it in. */
  scope?: string | undefined;
  cause: unknown;
  loadReview: () => Promise<ToolActionReview | null | undefined>;
}): Promise<ToolReviewUnsent | null> {
  if (!isConflict(cause)) return null;
  let review: ToolActionReview | null = null;
  try {
    const read = await loadReview();
    if (read?.id === id) review = read;
  } catch {
    // Told below, once the card is gone.
  }
  if (review?.status === "pending") return null;
  const mine = toolReviewDraftWords(id);
  if (review) settleToolReviewDraft(id);
  const outcome = review ? outcomeOf(review) : ("changed" as const);
  const entry = { id, scope, outcome, review, mine };
  addUnsentToolReview(entry);
  return review ? entry : null;
}
