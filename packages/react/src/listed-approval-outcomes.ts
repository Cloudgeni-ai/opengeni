import type { ToolActionReview } from "@opengeni/sdk";
import { useEffect, useRef, useState } from "react";
import {
  approvalReviewOutcome,
  reviewRetryDelay,
  type ApprovalReviewOutcome,
} from "./approval-review-outcome";

/** An approval listed outside its chat: the listed row's id and where its review is. */
export type ListedApproval = {
  id: string;
  workspaceId: string;
  sessionId: string;
  approvalId: string;
};

type ReviewClient = {
  getToolActionReview?:
    | ((workspaceId: string, sessionId: string, approvalId: string) => Promise<ToolActionReview>)
    | undefined;
};
type Outcomes = Readonly<Record<string, ApprovalReviewOutcome>>;

/**
 * What reading the reviews of approvals listed outside their chats (the
 * phone's inbox) came to, by row id. Each is read once, and again a few times
 * when it couldn't be loaded. A row still being read is absent.
 */
export function useListedApprovalOutcomes(
  client: ReviewClient,
  approvals: readonly ListedApproval[],
): Outcomes {
  const [held, setHeld] = useState<{ client: ReviewClient; outcomes: Outcomes }>({
    client,
    outcomes: {},
  });
  // One entry per listed approval: stops its read and any later try.
  const reads = useRef(new Map<string, () => void>());
  useEffect(() => {
    const running = reads.current;
    return () => {
      for (const stop of running.values()) stop();
      running.clear();
    };
  }, [client]);
  useEffect(() => {
    const listed = new Set(approvals.map((approval) => approval.id));
    for (const [id, stop] of reads.current) {
      if (listed.has(id)) continue;
      stop();
      reads.current.delete(id);
    }
    for (const approval of approvals) {
      if (reads.current.has(approval.id)) continue;
      let stopped = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const read = async (attempt: number) => {
        let outcome: ApprovalReviewOutcome;
        try {
          const review = await client.getToolActionReview?.(
            approval.workspaceId,
            approval.sessionId,
            approval.approvalId,
          );
          outcome = approvalReviewOutcome(approval.approvalId, { review });
        } catch (error) {
          outcome = approvalReviewOutcome(approval.approvalId, {
            status: (error as { status?: number } | null)?.status,
          });
        }
        if (stopped) return;
        setHeld((current) => ({
          client,
          outcomes: {
            ...(current.client === client ? current.outcomes : {}),
            [approval.id]: outcome,
          },
        }));
        const delay = reviewRetryDelay(outcome, attempt);
        if (delay !== undefined) timer = setTimeout(() => void read(attempt + 1), delay);
      };
      reads.current.set(approval.id, () => {
        stopped = true;
        clearTimeout(timer);
      });
      void read(0);
    }
  }, [client, approvals]);
  return held.client === client ? held.outcomes : NO_OUTCOMES;
}

const NO_OUTCOMES: Outcomes = {};
