import { dequal } from "dequal";
import type { PendingApproval } from "../../approvals";

/**
 * The waiting approval the composer's "needs you" row names and opens: the
 * one the approval card shows (the person may have paged to another), else
 * the first.
 */
export function needsYouApproval(
  waiting: readonly PendingApproval[],
  selectedId: string | null,
): PendingApproval | undefined {
  return waiting.find((approval) => approval.id === selectedId) ?? waiting[0];
}

/**
 * Titles loaded from approvals' reviews, for one turn. A call id can come
 * back in a later turn, so a title is shown only for the turn it was read in
 * and the exact approval it was read for.
 */
export type ApprovalTitles = {
  turnId: string | null;
  entries: Readonly<Record<string, { approval: PendingApproval; title: string }>>;
};

export const NO_APPROVAL_TITLES: ApprovalTitles = { turnId: null, entries: {} };

/**
 * Whether a review read for a waiting approval is that approval's own: a
 * reused call id can return an earlier turn's review, which no longer waits.
 */
export function isWaitingReview(review: { status: string } | null | undefined): boolean {
  return review?.status === "pending";
}

export function approvalTitle(
  titles: ApprovalTitles,
  turnId: string | null,
  approval: PendingApproval,
): string | undefined {
  if (titles.turnId !== turnId) return undefined;
  const entry = titles.entries[approval.id];
  return entry && dequal(entry.approval, approval) ? entry.title : undefined;
}

/**
 * `titles` with `title` for `approval`, read during `readTurnId`. A read that
 * finishes after its turn ended changes nothing; a new turn starts empty.
 */
export function withApprovalTitle(
  titles: ApprovalTitles,
  currentTurnId: string | null,
  readTurnId: string | null,
  approval: PendingApproval,
  title: string,
): ApprovalTitles {
  if (readTurnId !== currentTurnId) return titles;
  if (approvalTitle(titles, currentTurnId, approval) === title) return titles;
  const entries = titles.turnId === currentTurnId ? titles.entries : {};
  return { turnId: currentTurnId, entries: { ...entries, [approval.id]: { approval, title } } };
}
