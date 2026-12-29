// The approval, question and connect cards under a press that spans a change: the test page of
// `test/e2e/approval-press.browser.e2e.ts`, which changes what waits and
// settles each review while a finger or a mouse button is down.
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { ApprovalSurface, HumanInputSurface, type PendingApproval } from "@opengeni/react";
import type { ToolActionReview } from "@opengeni/contracts";
import type { SessionHumanInputRequest } from "@opengeni/sdk";
import { AuthNeededRow } from "../src/components/auth-needed-row";
import type { AuthNeededItem } from "../src/timeline/types";
import "./styles.css";

export type ApprovalPressDecision = {
  decision: "approve" | "reject" | "answered" | "skipped" | "agent decides" | "connect";
  id: string;
  round?: number;
};
/** Yes or no as two buttons, or a text to send; `skip` offers Skip, otherwise the agent may decide. */
export type PressQuestion = "yes-no" | "text" | "skip";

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

function requestOf(id: string, kind: PressQuestion): SessionHumanInputRequest {
  return {
    id,
    status: "pending",
    allowSkip: kind === "skip",
    expiresAt: null,
    createdAt: "2026-01-01T12:00:00Z",
    questions: [
      {
        id: `${id}-question`,
        kind: kind === "yes-no" ? "single_select" : "text",
        prompt: "Archive the old reports?",
        required: kind === "yes-no",
        allowOther: false,
        confirm: kind === "yes-no",
        options:
          kind === "yes-no"
            ? [
                { id: "yes", label: "Archive" },
                { id: "no", label: "Keep" },
              ]
            : [],
      },
    ],
  } as unknown as SessionHumanInputRequest;
}

function connectOf(id: string): AuthNeededItem {
  return {
    kind: "auth-needed",
    id,
    turnId: null,
    serverId: null,
    providerDomain: "files.example.test",
    connectionId: `${id}-connection`,
    reason: "expired",
    scopes: [],
    resource: null,
    toolName: null,
    authorizationUrl: null,
    occurredAt: "2026-01-01T12:00:00Z",
  };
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

type Shown = {
  approvals: PendingApproval[];
  loader: typeof loadReview | undefined;
  request?: SessionHumanInputRequest | undefined;
  connect?: AuthNeededItem | undefined;
};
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
      {shown.request ? (
        <HumanInputSurface
          requests={[shown.request]}
          onLetAgentDecide={shown.request.allowSkip ? false : undefined}
          onSubmit={(id, response) => {
            decisions.push({
              decision:
                "agentDecides" in response && response.agentDecides
                  ? "agent decides"
                  : response.outcome,
              id,
            });
          }}
        />
      ) : null}
      {shown.connect ? (
        <AuthNeededRow
          item={shown.connect}
          onReconnect={(item) => {
            decisions.push({ decision: "connect", id: item.id });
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
  /** The agent's own question; none removes it. */
  question: (id?: string, kind: PressQuestion = "yes-no") =>
    show({ request: id ? requestOf(id, kind) : undefined }),
  connect: (id?: string) => show({ connect: id ? connectOf(id) : undefined }),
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
