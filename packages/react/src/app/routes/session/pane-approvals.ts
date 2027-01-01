import type { McpElicitationAnswer, ToolReviewEdits } from "@opengeni/sdk";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { approvalCardTitle, approvalReviewTitle } from "../../../components/approval-surface";
import { type PendingApproval, approvalsDecidable, decidableApprovals } from "../../../session";
import { workspaceAccessApproval } from "../../../session-admin-access-model";
import { sessionAgentsSignal } from "../../../session-agents-model";
import type { SessionChromeNeedsYou } from "../../../session-ui";
import type { AppContextValue } from "../../app-context";
import { useSessionAdminAccess } from "../../components/session/session-admin-access";
import {
  interventionsFor,
  useSessionInterventions,
} from "../../components/session/session-interventions";
import { t } from "../../lib/console-text";
import { waitingDescendants } from "../../lib/descendant-requests";
import {
  type ApprovalTitles,
  NO_APPROVAL_TITLES,
  approvalTitle,
  isWaitingReview,
  needsYouApproval,
  withApprovalTitle,
} from "../../lib/needs-you-approval";
import type { WorkspaceModelCatalogState } from "../../lib/use-workspace-model-catalog";
import type { SessionChatPaneProps } from "./pane-search";

/** One decision per approval and question round: a new round under the same id is new. */
function approvalDecisionKey(approval: PendingApproval): string {
  return `${approval.id}\u0000${approval.elicitation?.round ?? ""}`;
}

/** Sub-chats that need the person, tool reviews and the approvals waiting in this chat. */
export function usePaneApprovals({
  props,
  context,
  timelineBoxRef,
  modelCatalog,
}: {
  props: SessionChatPaneProps;
  context: AppContextValue;
  timelineBoxRef: (node: HTMLElement | null) => void;
  modelCatalog: WorkspaceModelCatalogState;
}) {
  const agentsSignal = useMemo(() => sessionAgentsSignal(t, props.agentNodes), [props.agentNodes]);
  // Sub-sessions resuming from an approval decided on their card here: kept
  // in the list so the pause's other approvals stay decidable meanwhile.
  const [resumingSubSessions, setResumingSubSessions] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const onSubSessionResumingChange = useCallback((sessionId: string, resuming: boolean) => {
    setResumingSubSessions((current) => {
      if (current.has(sessionId) === resuming) return current;
      const next = new Set(current);
      if (resuming) next.add(sessionId);
      else next.delete(sessionId);
      return next;
    });
  }, []);
  const waitingSubSessions = useMemo(
    () => waitingDescendants(props.agentNodes, resumingSubSessions),
    [props.agentNodes, resumingSubSessions],
  );
  // Browser or computer hand-offs this session or a waiting sub-session is
  // paused on; read only while one of them waits.
  const interventionSessionIds = useMemo(
    () =>
      [props.session, ...waitingSubSessions]
        .filter((session) => session.status === "requires_action")
        .map((session) => session.id),
    [props.session, waitingSubSessions],
  );
  const sessionInterventions = useSessionInterventions({
    client: context.client,
    workspaceId: props.session.workspaceId,
    sessionIds: interventionSessionIds,
  });
  const ownInterventions = interventionsFor(sessionInterventions, props.session.id);
  // A sub-session whose turn ended (idle, failed) is no longer resuming.
  useEffect(() => {
    if (resumingSubSessions.size === 0) return;
    const live = new Set(waitingSubSessions.map((session) => session.id));
    for (const id of resumingSubSessions) {
      if (!live.has(id)) onSubSessionResumingChange(id, false);
    }
  }, [onSubSessionResumingChange, resumingSubSessions, waitingSubSessions]);
  const codexConnected = modelCatalog.models.some(
    (candidate) =>
      candidate.provider === "codex-subscription" &&
      candidate.credentialReadiness.status === "ready",
  );
  // Soft-hide dictate while realtime voice owns the mic (model + mutes stay on the bar).
  const [voiceActive, setVoiceActive] = useState(false);
  const onVoiceActiveChange = useCallback((active: boolean) => {
    setVoiceActive(active);
  }, []);
  // While a call is live its own controls own the row, so Stop steps aside.
  const [callLive, setCallLive] = useState(false);
  const onCallLiveChange = useCallback((live: boolean) => {
    setCallLive(live);
  }, []);
  // Per-approval decision state: an in-flight decision disables both buttons for
  // that approval and shows progress; a settled one can never double-submit even
  // if the strip lingers for a beat before the status flips.
  const [selectedApprovalId, setSelectedApprovalId] = useState<string | null>(null);
  const [reviewDetails, setReviewDetails] = useState<{
    review: import("@opengeni/sdk").ToolActionReview;
    path: string;
    origin?: string | undefined;
  } | null>(null);
  // The title each approval's card shows once its review loads, so the
  // status row says what the card says (no second read). Scoped to the turn
  // the review was read in: a later turn can reuse a call id.
  const [reviewTitles, setReviewTitles] = useState<ApprovalTitles>(NO_APPROVAL_TITLES);
  const activeTurnIdRef = useRef(props.session.activeTurnId);
  activeTurnIdRef.current = props.session.activeTurnId;
  const loadToolReview = useCallback(
    async (approval: PendingApproval) => {
      const readTurnId = activeTurnIdRef.current;
      const review = await context.client.getToolActionReview(
        props.session.workspaceId,
        props.session.id,
        approval.id,
      );
      // Only the waiting action's own review names it: a reused call id can
      // return an earlier turn's, and the card's fallback stays meanwhile.
      const title = isWaitingReview(review) ? approvalReviewTitle(t, review) : null;
      if (title) {
        setReviewTitles((current) =>
          withApprovalTitle(current, activeTurnIdRef.current, readTurnId, approval, title),
        );
      }
      return review;
    },
    [context.client, props.session.workspaceId, props.session.id],
  );
  const loadRecordedToolReview = useCallback(
    (id: string) =>
      context.client.getToolActionReview(props.session.workspaceId, props.session.id, id),
    [context.client, props.session.workspaceId, props.session.id],
  );
  const viewToolReviewDetails = useCallback(
    (review: import("@opengeni/sdk").ToolActionReview, path: string) =>
      setReviewDetails({
        review,
        path,
        origin:
          document.activeElement
            ?.closest("[data-review-origin]")
            ?.getAttribute("data-review-origin") ?? undefined,
      }),
    [],
  );
  const loadToolReviewDetails = useCallback(
    (review: import("@opengeni/sdk").ToolActionReview, path: string, offset: number) =>
      context.client.getToolReviewDetails(props.session.workspaceId, props.session.id, review.id, {
        actionDigest: review.actionDigest,
        path,
        offset,
      }),
    [context.client, props.session.workspaceId, props.session.id],
  );
  const [approvalPending, setApprovalPending] = useState<Record<string, "approve" | "reject">>({});
  const [approvalSettled, setApprovalSettled] = useState<Record<string, "approve" | "reject">>({});
  // Decision state is scoped to ONE turn's pauses. A decision resumes the turn
  // while the pause's other approvals stay decidable, so the maps reset only
  // when the turn ends, and each entry is keyed by the question round it
  // decided: an MCP server asking again under the same call id asks anew.
  useEffect(() => {
    if (!approvalsDecidable(props.session.status)) {
      setApprovalPending((current) => (Object.keys(current).length ? {} : current));
      setApprovalSettled((current) => (Object.keys(current).length ? {} : current));
    }
  }, [props.session.status]);
  // An approval no longer waiting drops its entry, so long sessions never
  // accumulate stale ones.
  useEffect(() => {
    const waiting = new Set(props.approvals.map(approvalDecisionKey));
    setApprovalSettled((current) => {
      const kept = Object.entries(current).filter(([key]) => waiting.has(key));
      return kept.length === Object.keys(current).length ? current : Object.fromEntries(kept);
    });
  }, [props.approvals]);
  // Rapid clicks land before React re-renders with the pending state, so the
  // in-flight fence is a ref: one request per approval, however fast.
  const approvalInFlightRef = useRef(new Set<string>());
  const decideApproval = useCallback(
    async (
      approvalId: string,
      decision: "approve" | "reject",
      answer?: McpElicitationAnswer,
      edits?: ToolReviewEdits,
      /** How this yes is sent, when it isn't the ordinary way. */
      send?: () => Promise<void>,
    ) => {
      const approval = props.approvals.find((candidate) => candidate.id === approvalId);
      const key = approval ? approvalDecisionKey(approval) : approvalId;
      if (approvalInFlightRef.current.has(key) || approvalPending[key] || approvalSettled[key]) {
        return;
      }
      approvalInFlightRef.current.add(key);
      setApprovalPending((current) => ({ ...current, [key]: decision }));
      // A failure propagates so the approval surface releases its fence and
      // the buttons stay live for a retry.
      try {
        await (decision === "approve"
          ? (send?.() ?? props.onApprove(approvalId, answer, edits))
          : props.onReject(approvalId));
        setApprovalSettled((current) => ({
          ...current,
          [key]: decision,
        }));
      } finally {
        approvalInFlightRef.current.delete(key);
        setApprovalPending((current) => {
          const next = { ...current };
          delete next[key];
          return next;
        });
      }
    },
    [approvalPending, approvalSettled, props],
  );
  // The card's second yes, for a change that full access here would let run.
  const adminAccess = useSessionAdminAccess(props.session);
  const standingApproval = useMemo(
    () =>
      workspaceAccessApproval(
        adminAccess?.state,
        (approval) =>
          decideApproval(approval.id, "approve", undefined, undefined, () =>
            adminAccess!.approve(approval.id),
          ),
        "the shield beside the title",
      ),
    [adminAccess, decideApproval],
  );
  // What the chat waits on the person for, in the composer's status row: the
  // first waiting approval's card title (or the open question), which opens
  // that card. The sidebar says the same from `waitingOn.reason`; the inbox
  // and phone push from the pause's display title.
  const timelineNodeRef = useRef<HTMLElement | null>(null);
  const [timelineNode, setTimelineNode] = useState<HTMLElement | null>(null);
  const timelineRef = useCallback(
    (node: HTMLElement | null) => {
      timelineNodeRef.current = node;
      setTimelineNode(node);
      timelineBoxRef(node);
    },
    [timelineBoxRef],
  );
  const waitingApprovals = decidableApprovals(props.approvals, props.session.status).filter(
    (approval) => !approvalSettled[approvalDecisionKey(approval)],
  );
  // The approval the card shows, so the row names what opening it focuses.
  const firstWaitingApproval = needsYouApproval(waitingApprovals, selectedApprovalId);
  const firstQuestion =
    props.session.status === "requires_action"
      ? props.humanInput.requests[0]?.questions[0]
      : undefined;
  const needsYouTitle = firstWaitingApproval
    ? (approvalTitle(reviewTitles, props.session.activeTurnId, firstWaitingApproval) ??
      approvalCardTitle(t, firstWaitingApproval))
    : firstQuestion
      ? (firstQuestion.label ?? firstQuestion.prompt)
      : null;
  const needsYouKind: SessionChromeNeedsYou["kind"] | null = firstWaitingApproval
    ? "approval"
    : firstQuestion
      ? "question"
      : null;
  const needsYouCount = firstWaitingApproval
    ? waitingApprovals.length
    : props.humanInput.requests.length;
  // Everything that count stands for.
  const needsYouIds = firstWaitingApproval
    ? waitingApprovals.map((approval) => approval.id)
    : props.humanInput.requests.map((request) => request.id);
  const needsYouCardSelector =
    needsYouKind === "approval"
      ? "[data-og-approval-surface]"
      : needsYouKind === "question"
        ? "[data-human-input-timeline-surface]"
        : null;
  // The row speaks only while the card itself is out of view (scrolled
  // away), so it never repeats a card the person is looking at. Unknown
  // until the card is measured, so it doesn't flash on open.
  const [needsYouCardInView, setNeedsYouCardInView] = useState<boolean | null>(null);
  useEffect(() => {
    const root = timelineNode;
    if (!needsYouCardSelector || !root) {
      setNeedsYouCardInView(null);
      return;
    }
    if (typeof IntersectionObserver === "undefined") {
      setNeedsYouCardInView(false);
      return;
    }
    let observed: Element | null = null;
    const visibility = new IntersectionObserver(
      (entries) => {
        const latest = entries[entries.length - 1];
        if (latest) setNeedsYouCardInView(latest.isIntersecting);
      },
      { threshold: 0.2 },
    );
    const attach = () => {
      const card = root.querySelector(needsYouCardSelector);
      if (card === observed) return;
      if (observed) visibility.unobserve(observed);
      observed = card;
      if (card) visibility.observe(card);
      else setNeedsYouCardInView(null);
    };
    attach();
    const changes = new MutationObserver(attach);
    changes.observe(root, { childList: true, subtree: true });
    return () => {
      changes.disconnect();
      visibility.disconnect();
    };
  }, [needsYouCardSelector, timelineNode]);
  const namedApprovalId = needsYouKind === "approval" ? (firstWaitingApproval?.id ?? null) : null;
  const needsYou = useMemo(
    () =>
      needsYouKind && needsYouCardSelector && needsYouTitle !== null && needsYouCardInView === false
        ? {
            kind: needsYouKind,
            title: needsYouTitle,
            count: needsYouCount,
            onOpen: () => {
              const card =
                timelineNodeRef.current?.querySelector<HTMLElement>(needsYouCardSelector);
              if (!card) return;
              // Show the approval the row named, so focus lands on that card.
              if (namedApprovalId !== null) setSelectedApprovalId(namedApprovalId);
              // Centered, so its buttons clear the composer below the list.
              card.scrollIntoView({ block: "center", behavior: "smooth" });
              // The card's title (an approval's h3, a question's h2), never
              // one of its buttons, so Enter can't decide or collapse it.
              const focusTitle = () =>
                card.querySelector<HTMLElement>("h2[tabindex], h3[tabindex]")?.focus({
                  preventScroll: true,
                });
              focusTitle();
              // After the card re-renders for the selection.
              if (namedApprovalId !== null) requestAnimationFrame(focusTitle);
            },
          }
        : null,
    [
      needsYouKind,
      needsYouCardSelector,
      needsYouTitle,
      needsYouCount,
      needsYouCardInView,
      namedApprovalId,
    ],
  );

  return {
    agentsSignal,
    onSubSessionResumingChange,
    waitingSubSessions,
    sessionInterventions,
    ownInterventions,
    codexConnected,
    voiceActive,
    onVoiceActiveChange,
    callLive,
    onCallLiveChange,
    selectedApprovalId,
    setSelectedApprovalId,
    reviewDetails,
    setReviewDetails,
    loadToolReview,
    loadRecordedToolReview,
    viewToolReviewDetails,
    loadToolReviewDetails,
    decideApproval,
    adminAccess,
    standingApproval,
    timelineRef,
    needsYou,
    needsYouIds,
  };
}

export type PaneApprovals = ReturnType<typeof usePaneApprovals>;
