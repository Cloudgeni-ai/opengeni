// The parent session's view of its sub-sessions' waits: every question and
// tool approval a descendant is blocked on, pinned above the composer and
// answered in place. Answers and decisions go to the sub-session itself,
// through the same requests its own page sends, so the agent cannot tell the
// difference and the server's permission checks apply unchanged.
// "Let the agent decide" instead hands a question to this chat's own agent,
// which answers it for the sub-session.
import type {
  McpElicitationAnswer,
  OpenGeniClient,
  SessionEvent,
  SessionHumanInputRequest,
  ChatSession as SessionSummary,
  SubmitHumanInputResponseRequest,
  ToolReviewEdits,
} from "@opengeni/sdk";
import type { ChatClient } from "@opengeni/sdk";
import { OpenGeniApiError } from "@opengeni/sdk";
import { ChevronDownIcon, CornerDownRightIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";

import type { PendingApproval } from "../../../approvals";
import { AnswerNotUsedError } from "../../../answer-not-used";
import type { HumanInputFormProps } from "../../../components/human-input-form";
import { usePolledValue } from "../../../hooks/internal";
import { useHumanInputRequests } from "../../../hooks/use-human-input";
import {
  delegatedHumanInputRequestIds,
  humanInputDelegationMessage,
} from "../../../human-input-delegation";
import { secretAnswerRefusalText } from "../../../human-input-model";
import { useOpenGeniText } from "../../../messages/runtime";
import {
  ApprovalSurface,
  HumanInputSurface,
  type ToolReviewDetailsLoader,
} from "../../../session-ui";
import type { ApprovalSurfaceProps } from "../../../components/approval-surface";
import { Button, buttonVariants } from "../../../ui/button";
import { userErrorText } from "../../../ui/api-error";
import {
  DESCENDANT_REQUEST_EVENT_LIMIT,
  DESCENDANT_REQUEST_EVENT_TYPES,
  awaitsConnection,
  descendantRequestActivity,
  subSessionsNeedYouLabel,
} from "../../lib/descendant-requests";
import { Link } from "../../lib/navigation";
import { sessionDisplayTitle } from "../../lib/session-rename";
import { toast } from "../../lib/toast";
import { cn } from "../../lib/utils";
import {
  SessionInterventionNotice,
  interventionsFor,
  type SessionInterventions,
} from "./session-interventions";

/** The exact client surface the card reads and answers through. */
export type DescendantRequestsClient = Pick<
  ChatClient<OpenGeniClient>,
  | "getSession"
  | "streamEvents"
  | "listHumanInputRequests"
  | "submitHumanInputResponse"
  | "sendMessage"
  | "listEventPage"
  | "sendApprovalDecision"
  | "getToolActionReview"
  | "getToolReviewDetails"
>;

export type DescendantRequestsProps = {
  client: DescendantRequestsClient;
  workspaceId: string;
  /** The session whose page shows the card; keys the collapsed preference. */
  parentSessionId: string;
  /**
   * The viewing session's own events: its messages that handed a question to
   * its agent mark that card as being decided.
   */
  events?: readonly SessionEvent[] | undefined;
  /** Descendants waiting on the person, longest-waiting first. */
  waiting: readonly SessionSummary[];
  /** Something was answered or decided here: re-read the tree. */
  onResolved?: (() => void) | undefined;
  /**
   * A sub-session started resuming from an approval decided here (`true`), or
   * has no approval left to decide while it runs (`false`). While it resumes,
   * the host keeps it in `waiting` so its other approvals stay decidable.
   */
  onResumingChange?: ((sessionId: string, resuming: boolean) => void) | undefined;
  /** Bumped when this session's agent answered or steered a sub-session; every item re-reads. */
  refreshSignal?: number | undefined;
  loadSkillReview?: HumanInputFormProps["loadSkillReview"];
  allowedSaveTo?: HumanInputFormProps["allowedSaveTo"];
  /** Safety-net re-read of questions while shown (live hints drive the rest). */
  pollIntervalMs?: number | undefined;
  /** An answer given here came too late; the host tells the person above its composer. */
  onAnswerNotUsed?: ((error: AnswerNotUsedError) => void) | undefined;
  /** Asks a provider for access an action's account lacks, before approving it. */
  onAllowAccess?: ApprovalSurfaceProps["onAllowAccess"];
  /** Open browser or computer hand-offs of the waiting sub-sessions, read by the host. */
  interventions?: SessionInterventions | undefined;
};

// The shared-feed mode with an empty feed: no live stream per sub-session.
// The parent's list hints and lineage reads drive refreshes instead.
const NO_EVENTS: SessionEvent[] = [];
const DEFAULT_POLL_MS = 15_000;
// Approvals are rebuilt from an event page, a heavier read than the question
// list; it is re-read on every change the tree sees, so its own poll is slow.
const ACTIVITY_POLL_FACTOR = 3;

// Whether a parent's stack was collapsed, for this tab: it stays collapsed
// after opening a sub-session and coming back.
const collapsedStacks = new Map<string, boolean>();
// Questions handed to the agent from this tab, until its message shows up in
// the viewing session's events.
const delegatedRequests = new Set<string>();

// Waits the person dismissed, by sub-session: the wait key it had then. A new
// wait (a question, an approval, another card) has a new key and shows again.
const DISMISSED_WAITS_STORAGE_KEY = "opengeni.subSessionWaits.dismissed";
const DISMISSED_WAITS_LIMIT = 200;
let dismissedWaits: Map<string, string> | null = null;

function readDismissedWaits(): Map<string, string> {
  if (dismissedWaits) return dismissedWaits;
  dismissedWaits = new Map();
  try {
    const stored: unknown = JSON.parse(
      globalThis.localStorage?.getItem(DISMISSED_WAITS_STORAGE_KEY) ?? "[]",
    );
    if (Array.isArray(stored))
      for (const entry of stored)
        if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string")
          dismissedWaits.set(entry[0], entry[1]);
  } catch {
    // Unreadable storage: nothing was dismissed.
  }
  return dismissedWaits;
}

function dismissWait(key: string, waitKey: string): void {
  const waits = readDismissedWaits();
  waits.delete(key);
  waits.set(key, waitKey);
  while (waits.size > DISMISSED_WAITS_LIMIT) waits.delete(waits.keys().next().value!);
  try {
    globalThis.localStorage?.setItem(DISMISSED_WAITS_STORAGE_KEY, JSON.stringify([...waits]));
  } catch {
    // Kept for this tab only.
  }
}

/** What identifies one wait of a sub-session: a new wait has a new key. */
function subSessionWaitKey(session: SessionSummary): string {
  return (
    session.requiresActionSince ??
    session.awaitingConnectionSince ??
    `sequence:${session.lastSequence}`
  );
}

export function resetDescendantRequestsStateForTests(): void {
  collapsedStacks.clear();
  delegatedRequests.clear();
  dismissedWaits = new Map();
}

/**
 * Pending questions and approvals from a session's sub-sessions. One waiting
 * sub-session shows its request directly; several stack under one line that
 * collapses them ("3 sub-sessions need you"). Each request names the
 * sub-session asking and links to it.
 */
export function DescendantRequests(props: DescendantRequestsProps) {
  const stackKey = `${props.workspaceId}\u0000${props.parentSessionId}`;
  // Read from the map on every render, so switching parents never shows the
  // previous parent's choice for a frame.
  const [, rerender] = useState(0);
  const stackId = useId();
  const collapsed = collapsedStacks.get(stackKey) ?? false;
  const setCollapsed = (next: boolean) => {
    collapsedStacks.set(stackKey, next);
    rerender((value) => value + 1);
  };
  const dismissed = readDismissedWaits();
  // Only a card-only wait can be dismissed: a sub-session that needs action stays.
  const waiting = props.waiting.filter(
    (session) =>
      session.status === "requires_action" ||
      dismissed.get(`${props.workspaceId}\u0000${session.id}`) !== subSessionWaitKey(session),
  );
  const dismiss = (session: SessionSummary) => {
    dismissWait(`${props.workspaceId}\u0000${session.id}`, subSessionWaitKey(session));
    rerender((value) => value + 1);
  };
  const count = waiting.length;
  const events = props.events;
  const delegatedInEvents = useMemo(() => delegatedHumanInputRequestIds(events ?? []), [events]);
  if (count === 0) return null;
  const stacked = count > 1;
  const label = subSessionsNeedYouLabel(count);
  return (
    <section aria-label={label} data-descendant-requests="" className="mb-2 flex flex-col gap-2">
      {stacked ? (
        <button
          type="button"
          aria-expanded={!collapsed}
          aria-controls={stackId}
          onClick={() => setCollapsed(!collapsed)}
          className="flex min-h-10 w-full items-center gap-2.5 rounded-og-lg border border-og-status-waiting/35 bg-og-status-waiting/5 px-3 text-left transition-colors duration-[120ms] hover:og-hover-layer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-og-accent/55 pointer-coarse:min-h-11"
          data-descendant-requests-toggle=""
        >
          <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-og-status-waiting" />
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-og-fg">{label}</span>
          <ChevronDownIcon
            aria-hidden="true"
            className={cn(
              "size-4 shrink-0 text-og-fg-muted transition-transform duration-[120ms] motion-reduce:transition-none",
              !collapsed && "rotate-180",
            )}
          />
        </button>
      ) : null}
      {stacked && collapsed ? null : (
        <div
          id={stackId}
          className={cn(
            "flex flex-col gap-3",
            stacked && "max-h-[min(36rem,55dvh)] overflow-y-auto overscroll-contain",
          )}
          data-descendant-requests-stack=""
        >
          {waiting.map((session, index) => (
            // Later asks start as compact bars so every one is visible.
            <DescendantRequestItem
              key={session.id}
              {...props}
              delegatedInEvents={delegatedInEvents}
              session={session}
              compact={stacked && index > 0}
              onDismiss={() => dismiss(session)}
            />
          ))}
        </div>
      )}
    </section>
  );
}

export default DescendantRequests;

function DescendantRequestItem({
  client,
  workspaceId,
  parentSessionId,
  session,
  compact,
  delegatedInEvents,
  onResolved,
  onResumingChange,
  refreshSignal = 0,
  loadSkillReview,
  allowedSaveTo,
  pollIntervalMs = DEFAULT_POLL_MS,
  onAllowAccess,
  onAnswerNotUsed,
  onDismiss,
  interventions,
}: DescendantRequestsProps & {
  session: SessionSummary;
  compact: boolean;
  delegatedInEvents: ReadonlySet<string>;
  onDismiss: () => void;
}) {
  const sessionId = session.id;
  const t = useOpenGeniText();
  const humanInput = useHumanInputRequests(sessionId, {
    client,
    workspaceId,
    events: NO_EVENTS,
    pollIntervalMs,
  });
  // This card leaves with its question, so the page says it.
  const { mutationError, clearMutationError } = humanInput;
  const answerNotUsed = mutationError instanceof AnswerNotUsedError ? mutationError : null;
  useEffect(() => {
    if (!answerNotUsed || !onAnswerNotUsed) return;
    onAnswerNotUsed(answerNotUsed);
    clearMutationError();
  }, [answerNotUsed, clearMutationError, onAnswerNotUsed]);
  // The SDK's event page read takes no abort signal; an unmounted item's
  // last read finishes and is dropped.
  const loadActivity = useCallback(async () => {
    const page = await client.listEventPage(workspaceId, sessionId, {
      includeTypes: DESCENDANT_REQUEST_EVENT_TYPES,
      direction: "before",
      limit: DESCENDANT_REQUEST_EVENT_LIMIT,
      payloadMode: "full",
    });
    return descendantRequestActivity(page.events);
  }, [client, sessionId, workspaceId]);
  const activity = usePolledValue(loadActivity, {
    pollIntervalMs: pollIntervalMs * ACTIVITY_POLL_FACTOR,
  });

  // Re-read when the sub-session moved on (a new request, or one settled
  // elsewhere) or this session's agent answered one. The first render reads.
  const refreshHumanInput = humanInput.refresh;
  const refreshActivity = activity.refresh;
  const seen = useRef({ lastSequence: session.lastSequence, refreshSignal });
  useEffect(() => {
    const previous = seen.current;
    seen.current = { lastSequence: session.lastSequence, refreshSignal };
    if (previous.lastSequence === session.lastSequence && previous.refreshSignal === refreshSignal)
      return;
    void refreshHumanInput();
    void refreshActivity();
  }, [refreshActivity, refreshHumanInput, refreshSignal, session.lastSequence]);

  const title = sessionDisplayTitle(session);
  const requests = humanInput.requests;
  const approvals = activity.data?.approvals ?? [];
  const requestSequences = activity.data?.requestSequences;
  const firstRequest = requests[0];
  const hasRequest = requests.length > 0 || approvals.length > 0;

  // Once this wait showed a question or an approval, its end is the request
  // settling (here, on the sub-session's page or by an agent). The tree still
  // shows the sub-session waiting until it is re-read, so say nothing for the
  // rest of that wait; a new wait has a new start time.
  const waitKey = subSessionWaitKey(session);
  const [handledWait, setHandledWait] = useState<string | null>(null);
  useEffect(() => {
    if (hasRequest) setHandledWait(waitKey);
  }, [hasRequest, waitKey]);
  const settled = () => {
    setHandledWait(waitKey);
    onResolved?.();
  };

  // Stable, so a re-render never reloads a review that is already shown.
  const loadReview = useCallback(
    (approval: PendingApproval) => client.getToolActionReview(workspaceId, sessionId, approval.id),
    [client, sessionId, workspaceId],
  );
  const loadDetails = useCallback<ToolReviewDetailsLoader>(
    (review, path, offset) =>
      client.getToolReviewDetails(workspaceId, sessionId, review.id, {
        actionDigest: review.actionDigest,
        path,
        offset,
      }),
    [client, sessionId, workspaceId],
  );

  const decide = async (
    approval: PendingApproval,
    decision: "approve" | "reject",
    answer?: McpElicitationAnswer,
    edits?: ToolReviewEdits,
  ) => {
    try {
      await client.sendApprovalDecision(workspaceId, sessionId, {
        approvalId: approval.id,
        decision,
        ...answer,
        ...(edits ? { edits } : {}),
      });
    } catch (error) {
      // Already decided (elsewhere, or by an earlier Approve all): no news.
      if (!(error instanceof OpenGeniApiError && error.status === 409))
        toast.error("Couldn't submit the decision", { description: userErrorText(error) });
      throw error instanceof Error ? error : new Error(String(error));
    }
    // The sub-session resumes now; its other approvals stay decidable here.
    onResumingChange?.(sessionId, true);
    settled();
    await refreshActivity();
  };
  // Resuming with nothing left to decide: the card has done its part.
  const resumingWithoutApprovals =
    session.status !== "requires_action" &&
    activity.data !== null &&
    activity.data.approvals.length === 0;
  useEffect(() => {
    if (resumingWithoutApprovals) onResumingChange?.(sessionId, false);
  }, [onResumingChange, resumingWithoutApprovals, sessionId]);

  const [delegations, markDelegated] = useState(0);
  const agentDeciding = useMemo(() => {
    const ids = new Set(delegatedInEvents);
    for (const request of requests) if (delegatedRequests.has(request.id)) ids.add(request.id);
    // `delegations` re-reads the tab-local set after a hand-off.
    void delegations;
    return ids;
  }, [delegatedInEvents, delegations, requests]);
  const letAgentDecide = async (request: SessionHumanInputRequest) => {
    const message = humanInputDelegationMessage(t, { sessionId, sessionTitle: title, request });
    // A failure reaches the card as is, so it shows the API's own message.
    await client.sendMessage(workspaceId, parentSessionId, {
      ...message,
      clientEventId: crypto.randomUUID(),
    });
    delegatedRequests.add(request.id);
    markDelegated((value) => value + 1);
  };

  if (hasRequest) {
    return (
      <div
        data-descendant-request={sessionId}
        data-descendant-request-kind={requests.length > 0 ? "question" : "approval"}
        className="flex flex-col gap-2"
      >
        {requests.length > 0 ? (
          <div>
            <ItemSource
              title={title}
              verb="is asking"
              link={
                <SubSessionLink
                  workspaceId={workspaceId}
                  sessionId={sessionId}
                  title={title}
                  at={(firstRequest && requestSequences?.get(firstRequest.id)) ?? null}
                />
              }
            />
            <HumanInputSurface
              // The form reads `defaultCollapsed` once: remount only the form
              // when an item moves up the stack (a lone item left after the
              // others settle shows its request directly). The item and its
              // reads stay mounted.
              key={compact ? "compact" : "full"}
              requests={requests}
              loadSkillReview={loadSkillReview}
              allowedSaveTo={allowedSaveTo}
              respondingRequestId={humanInput.respondingRequestId}
              error={
                secretAnswerRefusalText(humanInput.mutationError) ??
                humanInput.mutationError?.message
              }
              // Never take the caret from the parent's composer.
              autoFocus={false}
              defaultCollapsed={compact}
              onLetAgentDecide={letAgentDecide}
              agentDecidingRequestIds={agentDeciding}
              onSubmit={async (requestId, response: SubmitHumanInputResponseRequest) => {
                // A failed send resolves null. Reject so the form keeps what was
                // typed (and its draft) for a retry, as on the sub-session's page.
                if (!(await humanInput.respond(requestId, response))) {
                  throw new Error("Your answer wasn't sent. Try again.");
                }
                settled();
              }}
            />
          </div>
        ) : null}
        {approvals.length > 0 ? (
          <div data-descendant-request-approvals="">
            <ItemSource
              title={title}
              verb="needs approval"
              link={
                <SubSessionLink
                  workspaceId={workspaceId}
                  sessionId={sessionId}
                  title={title}
                  at={activity.data?.approvalSequence ?? null}
                />
              }
            />
            <ApprovalSurface
              className="py-0"
              // This item goes with its last approval, so the chat itself says
              // when a version of the person's own wasn't sent.
              unsentEditsScope={parentSessionId}
              showUnsentEdits={false}
              approvals={approvals}
              loadReview={loadReview}
              loadDetails={loadDetails}
              onApprove={(approval, answer) => decide(approval, "approve", answer)}
              onApproveEdited={(approval, edits) => decide(approval, "approve", undefined, edits)}
              onReject={(approval) => decide(approval, "reject")}
              onAllowAccess={onAllowAccess}
              accessAllowedIn="here"
            />
          </div>
        ) : null}
      </div>
    );
  }
  // A browser or computer hand-off (a passkey, a sign-in): its reason and its
  // Done show here, so opening the sub-session isn't the only way to act.
  const handoffs = interventionsFor(interventions, sessionId);
  if (handoffs.length > 0 && interventions) {
    return (
      <div data-descendant-request={sessionId} data-descendant-request-kind="handoff">
        <ItemSource
          title={title}
          verb="needs you"
          link={
            <SubSessionLink
              workspaceId={workspaceId}
              sessionId={sessionId}
              title={title}
              at={null}
            />
          }
        />
        <SessionInterventionNotice
          interventions={handoffs}
          mutating={interventions.mutating}
          onResolve={(intervention, outcome) => {
            void interventions.resolve(intervention, outcome).then(() => onResolved?.());
          }}
        />
      </div>
    );
  }
  // Waiting on something only its own page can take (a connection card, a
  // sign-in): say so once both reads are in, and point there.
  const loaded = !humanInput.loading && (activity.data !== null || activity.error !== null);
  // A sub-session kept up while it resumes waits on nobody once it has no request.
  if (
    !loaded ||
    handledWait === waitKey ||
    (session.status !== "requires_action" && !awaitsConnection(session))
  )
    return null;
  const cardOnlyWait = session.status !== "requires_action" && awaitsConnection(session);
  return (
    <div
      data-descendant-request={sessionId}
      data-descendant-request-kind="other"
      className="flex min-h-12 items-center gap-3 rounded-og-lg border border-og-status-waiting/35 bg-og-status-waiting/5 px-3 py-2"
    >
      <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-og-status-waiting" />
      <p className="m-0 min-w-0 flex-1 truncate text-sm text-og-fg-muted">
        <span className="font-medium text-og-fg">{title}</span> needs you
      </p>
      <SubSessionLink
        workspaceId={workspaceId}
        sessionId={sessionId}
        title={title}
        at={null}
        className={cn(buttonVariants({ variant: "outline", size: "sm" }), "shrink-0")}
      />
      {/* Only a card-only wait can be put away: a question, an approval or a
          sign-in the parent can't load stays until it is answered. */}
      {cardOnlyWait ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={`Dismiss: ${title}`}
          onClick={onDismiss}
          className="-mr-1 shrink-0 text-og-fg-muted hover:text-og-fg pointer-coarse:size-11"
        >
          <XIcon aria-hidden="true" className="size-4" />
        </Button>
      ) : null}
    </div>
  );
}

/** Which sub-session is asking, and the way to it. */
function ItemSource({ title, verb, link }: { title: string; verb: string; link: ReactNode }) {
  return (
    <div className="flex min-w-0 items-center gap-1.5 px-1 pb-1.5 text-xs leading-[18px]">
      <CornerDownRightIcon aria-hidden="true" className="size-3.5 shrink-0 text-og-fg-subtle" />
      <p className="m-0 min-w-0 truncate text-og-fg-muted">
        <span className="font-medium text-og-fg">{title}</span> {verb}
      </p>
      {link}
    </div>
  );
}

/** Opens the sub-session, scrolled to where it asked when that is known. */
function SubSessionLink({
  workspaceId,
  sessionId,
  title,
  at,
  className,
}: {
  workspaceId: string;
  sessionId: string;
  title: string;
  at: number | null;
  className?: string | undefined;
}) {
  return (
    <Link
      to="/workspaces/$workspaceId/sessions/$sessionId"
      params={{ workspaceId, sessionId }}
      search={at !== null ? { at } : {}}
      aria-label={`Open sub-session: ${title}`}
      data-descendant-request-link=""
      className={
        className ??
        "og-link ml-auto inline-flex min-h-8 shrink-0 items-center rounded-og-sm text-xs text-og-fg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-og-accent/55 pointer-coarse:min-h-11"
      }
    >
      Open sub-session
    </Link>
  );
}
