// The approval card under a press that spans a change: the test page of
// `test/e2e/approval-press.browser.e2e.ts`, which changes what waits and
// settles each review while a finger or a mouse button is down.
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { ApprovalSurface, type PendingApproval } from "@opengeni/react";
import type { ToolActionReview } from "@opengeni/contracts";
import "./styles.css";

export type ApprovalPressDecision = { decision: "approve" | "reject"; id: string; round?: number };

function approvalOf(id: string, folder = "Reports"): PendingApproval {
  return {
    id,
    name: "archive_folder",
    arguments: { folder },
    raw: { id, name: "archive_folder", arguments: { folder } },
  };
}

function questionOf(id: string, round: number): PendingApproval {
  return {
    ...approvalOf(id),
    elicitation: {
      server: "Example files",
      round,
      requests: [
        {
          id: `question-${round}`,
          message: `Archive folder number ${round}?`,
          requestedSchema: { type: "object", properties: {} },
        },
      ],
    },
  };
}

function reviewOf(id: string, availableActions: ToolActionReview["availableActions"]) {
  return {
    version: 1,
    id,
    actionDigest: "a".repeat(64),
    revision: "1",
    status: "pending",
    toolName: "archive_folder",
    title: "Archive a folder",
    accountLabel: "Example files",
    selectionLabel: null,
    selectionCount: null,
    samples: [],
    fields: [],
    effects: [],
    consequence: "",
    approveLabel: "Archive",
    reason: "",
    createdAt: "2026-01-01T12:00:00Z",
    updatedAt: "2026-01-01T12:00:00Z",
    availableActions,
    detailsAvailable: false,
  } as unknown as ToolActionReview;
}

const decisions: ApprovalPressDecision[] = [];
const waiting = new Map<string, (review: ToolActionReview) => void>();
const settled = new Map<string, ToolActionReview>();
const loadReview = (approval: PendingApproval) =>
  Promise.resolve(
    settled.get(approval.id) ??
      new Promise<ToolActionReview>((resolve) => waiting.set(approval.id, resolve)),
  );
// A new loader reads every review again, as a changed client does.
const loadReviewAgain = (approval: PendingApproval) => loadReview(approval);

type Shown = { approvals: PendingApproval[]; loader: typeof loadReview | undefined };
let show: (next: Partial<Shown>) => void = () => {};

function Page() {
  const [shown, setShown] = useState<Shown>({ approvals: [], loader: loadReview });
  show = (next) => flushSync(() => setShown((current) => ({ ...current, ...next })));
  return (
    <main className="og-root flex h-dvh flex-col justify-end p-4">
      {shown.approvals.length ? (
        <ApprovalSurface
          approvals={shown.approvals}
          loadReview={shown.loader}
          showArgumentsWhileLoading={false}
          onApprove={(approval, answer) => {
            decisions.push({
              decision: "approve",
              id: approval.id,
              ...(answer ? { round: answer.elicitationRound } : {}),
            });
          }}
          onReject={(approval) => {
            decisions.push({ decision: "reject", id: approval.id });
          }}
        />
      ) : null}
    </main>
  );
}

const api = {
  decisions: () => decisions,
  /** What waits, first to last. */
  wait: (...ids: string[]) => show({ approvals: ids.map((id) => approvalOf(id)) }),
  waitWithFolder: (id: string, folder: string) => show({ approvals: [approvalOf(id, folder)] }),
  ask: (id: string, round: number) => show({ approvals: [questionOf(id, round)] }),
  settle: (id: string, actions: ToolActionReview["availableActions"]) => {
    const review = reviewOf(id, actions);
    settled.set(id, review);
    waiting.get(id)?.(review);
    waiting.delete(id);
  },
  /** Reads the reviews again; `settle` answers the new read. */
  readAgain: () => {
    settled.clear();
    show({ loader: loadReviewAgain });
  },
};
declare global {
  interface Window {
    approvalPress?: typeof api;
  }
}
window.approvalPress = api;

createRoot(document.getElementById("root")!).render(<Page />);
