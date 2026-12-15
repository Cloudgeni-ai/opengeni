import { describe, expect, test } from "bun:test";
import type { PendingApproval } from "../src/approvals";
import {
  NO_APPROVAL_TITLES,
  approvalTitle,
  isWaitingReview,
  needsYouApproval,
  withApprovalTitle,
} from "../src/app/lib/needs-you-approval";

const approval = (id: string, args: unknown = {}): PendingApproval => ({
  id,
  name: "projects.update",
  arguments: args,
});

describe("the composer's needs-you row for approvals", () => {
  test("names the approval the card shows after the person pages to the second", () => {
    const first = approval("call-1");
    const second = approval("call-2");
    expect(needsYouApproval([first, second], null)).toBe(first);
    expect(needsYouApproval([first, second], "call-2")).toBe(second);
    // A selected approval that no longer waits: the first waiting one.
    expect(needsYouApproval([second], "call-1")).toBe(second);
    expect(needsYouApproval([], "call-1")).toBeUndefined();
  });

  test("a call id reused by a later turn never shows the earlier turn's title", () => {
    const earlier = approval("call-1", { project: "a" });
    let titles = withApprovalTitle(NO_APPROVAL_TITLES, "turn-1", "turn-1", earlier, "Update A");
    expect(approvalTitle(titles, "turn-1", earlier)).toBe("Update A");
    // The same id in the next turn: the card's own fallback until its review loads.
    const later = approval("call-1", { project: "b" });
    expect(approvalTitle(titles, "turn-2", later)).toBeUndefined();
    // Even with the same arguments, a different turn's title is not reused.
    expect(approvalTitle(titles, "turn-2", earlier)).toBeUndefined();
    // A late result of the earlier turn's read changes nothing.
    expect(withApprovalTitle(titles, "turn-2", "turn-1", earlier, "Update A")).toBe(titles);
    titles = withApprovalTitle(titles, "turn-2", "turn-2", later, "Update B");
    expect(approvalTitle(titles, "turn-2", later)).toBe("Update B");
    expect(Object.keys(titles.entries)).toEqual(["call-1"]);
    // Within one turn, a new round under the same id with other arguments waits for its own read.
    expect(approvalTitle(titles, "turn-2", approval("call-1", { project: "c" }))).toBeUndefined();
  });

  test("a review that no longer waits (an earlier turn's, under a reused id) names nothing", () => {
    expect(isWaitingReview({ status: "pending" })).toBe(true);
    for (const status of ["cancelled", "completed", "rejected", "stale", "approved"]) {
      expect(isWaitingReview({ status })).toBe(false);
    }
    expect(isWaitingReview(null)).toBe(false);
  });
});
