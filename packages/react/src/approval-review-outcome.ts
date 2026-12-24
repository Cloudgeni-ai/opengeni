// What reading an approval's review came to, and when to read it again.
// Shared by the web and React Native cards and lists; no DOM here.
import type { ToolActionReview } from "@opengeni/sdk";

/** What one read of an approval's review settled to, as its card shows it. */
export type ApprovalReviewOutcome =
  | { kind: "review"; review: ToolActionReview }
  | { kind: "legacy" }
  | { kind: "denied" }
  | { kind: "failed" };

/** What reading an approval's review came to: the review, or the status it failed with. */
export function approvalReviewOutcome(
  approvalId: string,
  settled: { review: ToolActionReview | null | undefined } | { status: number | undefined },
): ApprovalReviewOutcome {
  if ("status" in settled) {
    if (settled.status === 404) return { kind: "legacy" };
    if (settled.status === 401 || settled.status === 403) return { kind: "denied" };
    return { kind: "failed" };
  }
  const { review } = settled;
  if (review === null || review === undefined) return { kind: "legacy" };
  return review.id === approvalId ? { kind: "review", review } : { kind: "failed" };
}

/** Still waiting, but its review offers no decision yet: worth reading again. */
export function reviewUndecidable(
  review: ToolActionReview | undefined,
): review is ToolActionReview {
  return (
    review?.status === "pending" &&
    !review.availableActions.includes("approve") &&
    !review.availableActions.includes("reject")
  );
}

/** Quiet re-reads of a review that couldn't be loaded, or offers no decision yet. */
const REVIEW_RETRY_DELAYS_MS = [3_000, 10_000, 30_000];

/** How long until a listed approval's review is read again; undefined when it is settled. */
export function reviewRetryDelay(
  outcome: ApprovalReviewOutcome,
  attempt: number,
): number | undefined {
  return outcome.kind === "failed" ||
    (outcome.kind === "review" && reviewUndecidable(outcome.review))
    ? REVIEW_RETRY_DELAYS_MS[attempt]
    : undefined;
}
