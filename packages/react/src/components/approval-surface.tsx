import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { dequal } from "dequal";
import { ChevronLeftIcon, ChevronRightIcon, LoaderCircleIcon, ShieldCheckIcon } from "lucide-react";
import {
  OpenGeniApiError,
  toolReviewDetails,
  type ToolActionReview,
  type ToolReviewEdits,
} from "@opengeni/sdk";
import type { PendingApproval, StandingApproval } from "../approvals";
import {
  accessNeededNotice,
  accessNeededWording,
  type ApprovalAccessAllowedIn,
} from "../auth-needed-presentation";
import { cn } from "../lib/cn";
import { useErrorMessage } from "../lib/error-message";
import {
  accessAlreadyAllowed,
  approvalAnswerLabels,
  approvalReviewOutcome,
  approvalToolName,
  approveAllOffered,
  unchangedApproval,
  bulkApprovalDecisions,
  formatApprovalToolName,
  pendingApprovalReview,
  reviewUndecidable,
  type ApprovalReviewOutcome,
} from "../approval-review-model";
import {
  ApprovalStackChromeProvider,
  ToolActionReviewCard,
  ToolActionReviewDetails,
  ToolReviewFrame,
  DeclineButton,
  FitReviewsToRoom,
  UNRECOVERABLE_TEXT,
  type ToolReviewDetailsLoader,
} from "./tool-action-review";
import { DecisionActions, useDecisionFrame } from "./decision-card";
import { DecisionRequestProvider, useDecisionPress, useTrackPresses } from "./decision-press";
import { useOpenGeniText, type OpenGeniText } from "../messages/runtime";
import { toolActionTitleInWords, wordedToolActionReview } from "../tool-action-wording";
import {
  settleToolReviewDraft,
  showToolReviewProblem,
  toolReviewDraftEdits,
  toolReviewProblemText,
} from "../tool-review-edit-model";
import { McpElicitationRequest } from "./mcp-elicitation-request";
import { settleEditConflict } from "../tool-review-conflict";
import { UnsentToolReviewNotices } from "./tool-review-unsent";
import type {
  McpElicitationAnswer,
  McpElicitationContent,
} from "@opengeni/contracts/mcp-elicitation-model";

// Kept importable from here, where hosts found them first.
export { accessAlreadyAllowed, bulkApprovalDecisions };

/** Access an action's account lacks, which approving asks its provider for first. */
export type ToolReviewAccessNeeded = NonNullable<ToolActionReview["accessNeeded"]>;

export type ApprovalSurfaceMessages = {
  title: string;
  description: string;
  approve: string;
  reject: string;
  approving: string;
  rejecting: string;
  formatToolName: (name: string) => string;
  showDetails?: string | undefined;
  hideDetails?: string | undefined;
};
export const defaultApprovalSurfaceMessages = (t: OpenGeniText): ApprovalSurfaceMessages => ({
  title: t("approvalSurface.approvalNeeded"),
  description: t("approvalSurface.reviewTheActionBeforeIt"),
  approve: t("approvalSurface.approveAction"),
  reject: t("approvalSurface.decline"),
  approving: t("approvalSurface.approving"),
  rejecting: t("approvalSurface.declining"),
  formatToolName: (name) => formatApprovalToolName(t, name),
  showDetails: t("approvalSurface.viewFullDetails"),
  hideDetails: t("approvalSurface.backToReview"),
});

/** The title an approval's card shows once its review has loaded. */
export function approvalReviewTitle(
  t: OpenGeniText,
  review: Pick<ToolActionReview, "toolName" | "title">,
): string {
  return toolActionTitleInWords(t, review.toolName, review.title);
}

/** The title an approval's card shows before its review loads. */
export function approvalCardTitle(
  t: OpenGeniText,
  approval: PendingApproval,
  messages: Pick<
    ApprovalSurfaceMessages,
    "formatToolName" | "approve"
  > = defaultApprovalSurfaceMessages(t),
): string {
  return approvalReviewTitle(
    t,
    pendingApprovalReview(approval, {
      formatToolName: messages.formatToolName,
      approveLabel: messages.approve,
    }),
  );
}
export type ApprovalSurfaceProps = {
  approvals: PendingApproval[];
  /**
   * `answer` is present when the approval answers its MCP server's questions
   * (`approval.elicitation`); send it with the decision.
   */
  onApprove: (approval: PendingApproval, answer?: McpElicitationAnswer) => void | Promise<void>;
  /**
   * Approve the person's own version of an email: send `edits` with the
   * decision, and throw when it doesn't get through. The card offers Edit only
   * when this is given and the server allows it (`review.editable`).
   */
  onApproveEdited?:
    | ((approval: PendingApproval, edits: ToolReviewEdits) => void | Promise<void>)
    | undefined;
  onReject: (approval: PendingApproval) => void | Promise<void>;
  responding?: boolean | undefined;
  error?: string | Error | null | undefined;
  messages?: Partial<ApprovalSurfaceMessages> | undefined;
  renderApproval?: ((approval: PendingApproval) => ReactNode) | undefined;
  /**
   * Authenticated server facts, or the host's own review; hosts need not
   * import any web-app code. Resolve `null` to keep the standard card for an
   * approval the host has no review for.
   */
  loadReview?:
    | ((approval: PendingApproval) => Promise<ToolActionReview | null | undefined>)
    | undefined;
  /** Set false to show only the heading and account until the review arrives. Defaults to true. */
  showArgumentsWhileLoading?: boolean | undefined;
  loadDetails?: ToolReviewDetailsLoader | undefined;
  /**
   * The action's account lacks access it needs (`review.accessNeeded`):
   * approving first asks the provider for it. Called synchronously in the
   * Approve click, so a host can open the provider's window there. Resolve
   * `true` to approve this one call now, `false` to leave it waiting (the
   * person didn't allow it, or the host continues the setup elsewhere).
   * Throw to leave it waiting and show why. `signal` aborts when the person
   * presses Approve again or Reject meanwhile, e.g. after closing the
   * provider's window. Without it, Approve says the access is still missing.
   */
  onAllowAccess?:
    | ((
        access: ToolReviewAccessNeeded,
        approval: PendingApproval,
        signal: AbortSignal,
      ) => Promise<boolean>)
    | undefined;
  /**
   * Where `onAllowAccess` lets the person allow it, so the card can say what
   * the press does: `"here"` when it asks the provider and the action then goes
   * ahead, `"chat"` when it only opens the chat. Without it the card says no more
   * than that the provider will ask.
   */
  accessAllowedIn?: ApprovalAccessAllowedIn | undefined;
  onViewDetails?: ((review: ToolActionReview, path: string) => void) | undefined;
  selectedApprovalId?: string | null | undefined;
  onSelectedApprovalChange?: ((id: string) => void) | undefined;
  /**
   * With several actions waiting, whether the stack offers "Approve all"
   * (default true). Turn it off when any waiting action should be approved
   * only on its own card, such as one that can't be undone; "Decline all"
   * stays.
   */
  allowApproveAll?: boolean | undefined;
  /** A second way to approve on the cards it is offered for, which also changes what asks. */
  standingApproval?: StandingApproval | undefined;
  /**
   * The chat these actions wait in. When a person's own version of an email
   * wasn't sent because the action was decided first, the surface says so and
   * shows what was approved; with this, also after it was unmounted. Keep it
   * mounted with no approvals for the notice to show.
   */
  unsentEditsScope?: string | undefined;
  /** Set false when another surface with the same scope shows those notices. */
  showUnsentEdits?: boolean | undefined;
  className?: string | undefined;
};
export type ApprovalField = { key: string; label: string; value: string };

/** Backoff for re-reading a waiting review that offered no decision. */
const UNDECIDABLE_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 8_000];

type ReviewLoader = NonNullable<ApprovalSurfaceProps["loadReview"]>;
/** What one read of an approval's review settled to, as its card shows it. */
type ReviewOutcome = ApprovalReviewOutcome;
type ReviewRead = {
  approval: PendingApproval;
  loader: ReviewLoader;
  promise: Promise<ToolActionReview | null | undefined>;
  /** The card has used this read; its next read (a retry) asks again. */
  consumed: boolean;
};

function reviewOutcome(
  approval: PendingApproval,
  settled: { review: ToolActionReview | null | undefined } | { error: unknown },
): ReviewOutcome {
  if (!("error" in settled)) return approvalReviewOutcome(approval.id, settled);
  const { error } = settled;
  return approvalReviewOutcome(approval.id, {
    status: error instanceof OpenGeniApiError ? error.status : undefined,
  });
}

type BulkFailure = { id: string; title: string; cause: unknown };

const stackButton =
  "inline-flex min-h-8 items-center justify-center rounded-og-md text-og-xs font-medium text-og-fg-muted hover:bg-og-hover hover:text-og-fg disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent [@media(pointer:coarse)]:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40";

/** A plain text button that decides something, such as "Approve all". */
function DecideButton({
  decides,
  onDecide,
  ...button
}: {
  decides: unknown;
  onDecide: () => void;
  disabled: boolean;
  className: string;
  children: ReactNode;
}) {
  return <button type="button" {...button} {...useDecisionPress(decides, onDecide)} />;
}

/** Hosts provide decisions; this surface never mutates the approved payload. */
export function ApprovalSurface({
  unsentEditsScope,
  showUnsentEdits = true,
  ...props
}: ApprovalSurfaceProps) {
  const ownScope = useId();
  const scope = unsentEditsScope ?? ownScope;
  const waiting = useMemo(() => props.approvals.map((approval) => approval.id), [props.approvals]);
  return (
    <>
      {showUnsentEdits ? (
        <UnsentToolReviewNotices scope={scope} waiting={waiting} className={props.className} />
      ) : null}
      {props.approvals.length > 0 ? <WaitingApprovals {...props} scope={scope} /> : null}
    </>
  );
}

function WaitingApprovals({
  scope,
  approvals,
  onApprove,
  onApproveEdited,
  onReject,
  responding,
  error,
  messages: overrides,
  renderApproval,
  loadReview,
  showArgumentsWhileLoading = true,
  loadDetails,
  onAllowAccess,
  accessAllowedIn,
  onViewDetails,
  selectedApprovalId,
  onSelectedApprovalChange,
  allowApproveAll = true,
  standingApproval,
  className,
}: Omit<ApprovalSurfaceProps, "unsentEditsScope" | "showUnsentEdits"> & { scope: string }) {
  const t = useOpenGeniText();
  const framed = useDecisionFrame() !== null;
  const messages = { ...defaultApprovalSurfaceMessages(t), ...overrides };
  const formatError = useErrorMessage();
  const [pending, setPending] = useState<{
    id: string;
    decision: "approve" | "reject";
    /** Waiting for the provider's consent page before approving. */
    consent?: string | undefined;
  } | null>(null);
  const pendingRef = useRef<string | null>(null);
  /** The open consent wait, which a new decision on the same action ends. */
  const consentRef = useRef<{ id: string; controller: AbortController } | null>(null);
  /** Scopes allowed here per account, so one consent covers every waiting action. */
  const [allowedAccess, setAllowedAccess] = useState<Record<string, readonly string[]>>({});
  const accessAllowed = (access: ToolReviewAccessNeeded) =>
    accessAlreadyAllowed(access, allowedAccess);
  // A decision that did not reach the server: its card says so and can send
  // the same decision again.
  const [decisionError, setDecisionError] = useState<{
    cause: unknown;
    /** Why the provider's access wasn't given, in the host's words. */
    reason?: string | undefined;
    id: string;
    decision: "approve" | "reject";
    retry: (() => void) | null;
  } | null>(null);
  // Refused because the action changed: its card is read anew.
  const [rereads, setRereads] = useState<Record<string, number>>({});
  const [localSelectedId, setLocalSelectedId] = useState<string | null>(null);
  const selectedId = selectedApprovalId === undefined ? localSelectedId : selectedApprovalId;
  const setSelectedId = (id: string) => {
    setLocalSelectedId(id);
    onSelectedApprovalChange?.(id);
  };
  const surface = useRef<HTMLElement>(null);
  useTrackPresses();
  // Every read of a waiting approval's review goes through one ledger, so the
  // card and the bulk buttons see the same facts and the card's first read is
  // never repeated. A card's later read (a retry) asks again.
  const readsRef = useRef(new Map<string, ReviewRead>());
  const [outcomes, setOutcomes] = useState<
    Record<
      string,
      {
        approval: PendingApproval;
        loader: ReviewLoader;
        outcome: ReviewOutcome;
      }
    >
  >({});
  const startRead = useCallback((approval: PendingApproval, loader: ReviewLoader) => {
    let promise: Promise<ToolActionReview | null | undefined>;
    try {
      promise = Promise.resolve(loader(approval));
    } catch (cause) {
      promise = Promise.reject(cause);
    }
    const read: ReviewRead = { approval, loader, promise, consumed: false };
    readsRef.current.set(approval.id, read);
    const settle = (settled: Parameters<typeof reviewOutcome>[1]) => {
      // Only the latest read of an approval may answer.
      if (readsRef.current.get(approval.id) !== read) return;
      setOutcomes((current) => ({
        ...current,
        [approval.id]: {
          approval,
          loader,
          outcome: reviewOutcome(approval, settled),
        },
      }));
    };
    promise.then(
      (review) => settle({ review }),
      (cause: unknown) => settle({ error: cause }),
    );
    return read;
  }, []);
  const sharedLoadReview = useMemo<ReviewLoader | undefined>(
    () =>
      loadReview
        ? (approval) => {
            const read = readsRef.current.get(approval.id);
            if (
              read &&
              !read.consumed &&
              read.loader === loadReview &&
              dequal(read.approval, approval)
            ) {
              read.consumed = true;
              return read.promise;
            }
            const fresh = startRead(approval, loadReview);
            fresh.consumed = true;
            return fresh.promise;
          }
        : undefined,
    [loadReview, startRead],
  );
  // With two or more waiting, read every review: the bulk buttons include an
  // action only when its own card would offer that decision. One alone has no
  // bulk buttons, so only its card reads it.
  useEffect(() => {
    const live = new Set(approvals.map((approval) => approval.id));
    for (const id of readsRef.current.keys()) if (!live.has(id)) readsRef.current.delete(id);
    setOutcomes((current) =>
      Object.keys(current).every((id) => live.has(id))
        ? current
        : Object.fromEntries(Object.entries(current).filter(([id]) => live.has(id))),
    );
    if (!loadReview || approvals.length < 2) return;
    for (const approval of approvals) {
      if (approval.elicitation) continue;
      const read = readsRef.current.get(approval.id);
      if (read && read.loader === loadReview && dequal(read.approval, approval)) continue;
      startRead(approval, loadReview);
    }
  }, [approvals, loadReview, startRead]);
  // A read taken between states ("can't be decided yet") or one that failed is
  // read again on the same backoff the selected card uses, so the bulk counts
  // catch up. The selected card re-reads its own.
  const rereadsRef = useRef(new Map<string, number>());
  const visibleId = selectedApprovalId === undefined ? localSelectedId : selectedApprovalId;
  useEffect(() => {
    if (!loadReview || approvals.length < 2) return;
    const shownId = (approvals.find((approval) => approval.id === visibleId) ?? approvals[0])!.id;
    const timers: ReturnType<typeof setTimeout>[] = [];
    for (const approval of approvals) {
      const settled = outcomes[approval.id];
      if (
        approval.id === shownId ||
        !settled ||
        settled.loader !== loadReview ||
        !dequal(settled.approval, approval)
      )
        continue;
      const again =
        settled.outcome.kind === "failed" ||
        (settled.outcome.kind === "review" && reviewUndecidable(settled.outcome.review));
      if (!again) {
        rereadsRef.current.delete(approval.id);
        continue;
      }
      const attempt = rereadsRef.current.get(approval.id) ?? 0;
      const limit = settled.outcome.kind === "failed" ? 1 : UNDECIDABLE_RETRY_DELAYS_MS.length;
      if (attempt >= limit) continue;
      timers.push(
        setTimeout(() => {
          rereadsRef.current.set(approval.id, attempt + 1);
          startRead(approval, loadReview);
        }, UNDECIDABLE_RETRY_DELAYS_MS[attempt]!),
      );
    }
    return () => timers.forEach(clearTimeout);
  }, [approvals, loadReview, outcomes, startRead, visibleId]);
  const [bulk, setBulk] = useState<{
    decision: "approve" | "reject";
    index: number;
    length: number;
  } | null>(null);
  const bulkRef = useRef(false);
  const bulkProgress = useRef<HTMLSpanElement>(null);
  // Decided by a run and not yet gone from the list: never offered again, and
  // their cards wait, as a single card's decision waits for its removal.
  const [bulkDecided, setBulkDecided] = useState<
    Record<string, { approval: PendingApproval; decision: "approve" | "reject" }>
  >({});
  useEffect(() => {
    setBulkDecided((current) => {
      const kept = Object.entries(current).filter(([id, entry]) =>
        approvals.some((approval) => approval.id === id && dequal(approval, entry.approval)),
      );
      return kept.length === Object.keys(current).length ? current : Object.fromEntries(kept);
    });
  }, [approvals]);
  const [bulkFailures, setBulkFailures] = useState<{
    decision: "approve" | "reject";
    items: BulkFailure[];
  } | null>(null);
  // The bulk run reads the latest waiting list between decisions.
  const approvalsRef = useRef(approvals);
  useLayoutEffect(() => {
    approvalsRef.current = approvals;
  }, [approvals]);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      consentRef.current?.controller.abort();
    };
  }, []);
  useEffect(() => {
    if (pending && !approvals.some((approval) => approval.id === pending.id)) {
      // Decided elsewhere or gone: stop waiting on its provider window.
      if (consentRef.current?.id === pending.id) {
        consentRef.current.controller.abort();
        consentRef.current = null;
      }
      pendingRef.current = null;
      setPending(null);
      // Hand focus to the next card without moving the view: a reader at the
      // bottom already sees it, and one who scrolled up keeps their place.
      requestAnimationFrame(() =>
        surface.current?.querySelector<HTMLElement>("h3")?.focus({ preventScroll: true }),
      );
    }
  }, [approvals, pending]);
  if (!approvals.length) return null;
  /** The person's version met a decision or a change made first; `true` once told. */
  const conflicted = async (approval: PendingApproval, cause: unknown): Promise<boolean> => {
    if (!loadReview) return false;
    const told = Boolean(
      await settleEditConflict({
        id: approval.id,
        scope,
        cause,
        loadReview: async () => await loadReview(approval),
      }),
    );
    if (!told && cause instanceof OpenGeniApiError && cause.status === 409)
      setRereads((current) => ({ ...current, [approval.id]: (current[approval.id] ?? 0) + 1 }));
    return told;
  };
  const selectedIndex = Math.max(
    0,
    approvals.findIndex((approval) => approval.id === selectedId),
  );
  const selected = approvals[selectedIndex]!;
  const decidedBy = (approval: PendingApproval) => {
    const entry = bulkDecided[approval.id];
    return entry && dequal(entry.approval, approval) ? entry.decision : null;
  };
  const decide = async (
    approval: PendingApproval,
    decision: "approve" | "reject",
    answer?: McpElicitationAnswer,
    access?: { needed: ToolReviewAccessNeeded; consent: string },
    edits?: ToolReviewEdits,
    standing?: StandingApproval,
  ) => {
    if (responding || bulkRef.current || decidedBy(approval)) return;
    // Pressing again while the provider's window is open stops waiting for it
    // (the person may have closed it): Reject declines, Approve asks again.
    const waitingConsent = consentRef.current;
    if (waitingConsent?.id === approval.id) {
      consentRef.current = null;
      waitingConsent.controller.abort();
      pendingRef.current = null;
    }
    if (pendingRef.current) return;
    pendingRef.current = approval.id;
    const consentFirst =
      decision === "approve" && access && onAllowAccess && !accessAllowed(access.needed)
        ? access
        : undefined;
    const consent = consentFirst
      ? { id: approval.id, controller: new AbortController() }
      : undefined;
    if (consent) consentRef.current = consent;
    setPending({ id: approval.id, decision, consent: consentFirst?.consent });
    setDecisionError(null);
    // Trying again after the provider allowed the access never asks it again.
    let askOnRetry = access;
    try {
      // Synchronously in the click: the host may open the provider's window.
      if (consentFirst && consent) {
        const allowed = await onAllowAccess!(
          consentFirst.needed,
          approval,
          consent.controller.signal,
        );
        // A newer press took over; it owns the card's state now.
        if (consent.controller.signal.aborted || consentRef.current !== consent) return;
        consentRef.current = null;
        if (!allowed) {
          if (pendingRef.current === approval.id) {
            pendingRef.current = null;
            setPending(null);
          }
          return;
        }
        askOnRetry = undefined;
        const granted = consentFirst.needed;
        setAllowedAccess((current) => ({
          ...current,
          [granted.connectionId]: [
            ...new Set([...(current[granted.connectionId] ?? []), ...granted.scopes]),
          ],
        }));
        setPending({ id: approval.id, decision });
      }
      await (decision === "approve"
        ? standing
          ? standing.onApprove(approval)
          : edits
            ? onApproveEdited!(approval, edits)
            : answer
              ? onApprove(approval, answer)
              : onApprove(approval)
        : onReject(approval));
      settleToolReviewDraft(approval.id);
    } catch (cause) {
      if (consent?.controller.signal.aborted) return;
      // Still asking the provider: the host's own words say why it ended.
      const whileAsking = consent !== undefined && consentRef.current === consent;
      if (whileAsking) consentRef.current = null;
      // The card waits for its removal, like one decided here.
      if (edits && (await conflicted(approval, cause))) return;
      if (pendingRef.current === approval.id) {
        pendingRef.current = null;
        setPending(null);
        setDecisionError({
          cause,
          ...(whileAsking && cause instanceof Error && cause.message
            ? { reason: cause.message }
            : {}),
          id: approval.id,
          decision,
          // An edit made to what the action was is never sent again as it is;
          // the card offers it for the new version.
          retry:
            edits && cause instanceof OpenGeniApiError && cause.status === 409
              ? null
              : () => {
                  // What the card shows now: the text may have been changed since.
                  const version =
                    decision === "approve" && onApproveEdited && !answer
                      ? toolReviewDraftEdits(approval.id)
                      : { ok: true as const, edits: null };
                  if (!version.ok) return showToolReviewProblem(approval.id, version.problem);
                  void decide(
                    approval,
                    decision,
                    answer,
                    askOnRetry,
                    version.edits ?? undefined,
                    standing,
                  );
                },
        });
      }
    }
  };
  const bulkEligible = {
    approve: [] as PendingApproval[],
    reject: [] as PendingApproval[],
  };
  const waitingOutcomes: (ApprovalReviewOutcome | undefined)[] = [];
  for (const approval of approvals) {
    if (decidedBy(approval)) continue;
    const read = outcomes[approval.id];
    const outcome =
      read && read.loader === loadReview && dequal(read.approval, approval)
        ? read.outcome
        : undefined;
    waitingOutcomes.push(outcome);
    const decisions = bulkApprovalDecisions(
      approval,
      { loader: Boolean(loadReview), outcome },
      accessAllowed,
    );
    if (decisions.approve) bulkEligible.approve.push(approval);
    if (decisions.reject) bulkEligible.reject.push(approval);
  }
  const titleOf = (approval: PendingApproval) => {
    const read = outcomes[approval.id];
    if (read?.outcome.kind !== "review" || !dequal(read.approval, approval)) {
      return approvalCardTitle(t, approval, messages);
    }
    return approvalReviewTitle(t, read.outcome.review);
  };
  const decideAll = async (decision: "approve" | "reject") => {
    if (responding || pendingRef.current || bulkRef.current) return;
    // The actions the person saw, as they saw them. One that arrives meanwhile
    // waits for its own decision; one that changes or goes is skipped.
    const snapshot = bulkEligible[decision].map((approval) => ({
      approval,
      title: titleOf(approval),
    }));
    if (snapshot.length < 2) return;
    bulkRef.current = true;
    setDecisionError(null);
    setBulkFailures(null);
    // Keep keyboard focus in the stack once the progress replaces the buttons.
    const refocus = surface.current?.contains(document.activeElement) ?? false;
    let focused = false;
    const failures: BulkFailure[] = [];
    for (const [index, { approval, title }] of snapshot.entries()) {
      if (!mountedRef.current) break;
      const current = unchangedApproval(approval, approvalsRef.current);
      if (!current) continue;
      let edited = false;
      setBulk({ decision, index, length: snapshot.length });
      if (refocus && !focused) {
        focused = true;
        requestAnimationFrame(() => bulkProgress.current?.focus({ preventScroll: true }));
      }
      try {
        // Each action is its own decision through the host's ordinary path.
        const version =
          decision === "approve" && onApproveEdited
            ? toolReviewDraftEdits(current.id)
            : { ok: true as const, edits: null };
        if (!version.ok) {
          showToolReviewProblem(current.id, version.problem);
          throw new Error(toolReviewProblemText(t, version.problem));
        }
        edited = version.edits !== null;
        await (decision === "approve"
          ? version.edits
            ? onApproveEdited!(current, version.edits)
            : onApprove(current)
          : onReject(current));
        settleToolReviewDraft(current.id);
      } catch (cause) {
        // Already decided elsewhere: nothing is left to do for it.
        // A version of the person's own that wasn't sent is never passed over.
        if (edited) {
          if (await conflicted(current, cause)) continue;
          failures.push({ id: approval.id, title, cause });
          continue;
        }
        if (!(cause instanceof OpenGeniApiError && cause.status === 409)) {
          failures.push({ id: approval.id, title, cause });
          continue;
        }
      }
      if (mountedRef.current)
        setBulkDecided((decided) => ({ ...decided, [approval.id]: { approval, decision } }));
    }
    bulkRef.current = false;
    if (!mountedRef.current) return;
    setBulk(null);
    if (failures.length) {
      setBulkFailures({ decision, items: failures });
      setSelectedId(failures[0]!.id);
    }
    // Only take focus back if it was in the stack and has been lost since;
    // never from wherever the person moved during the run.
    if (refocus)
      requestAnimationFrame(() => {
        const root = surface.current;
        const active = document.activeElement;
        if (root && (!active || active === document.body))
          root.querySelector<HTMLElement>("h3")?.focus({ preventScroll: true });
      });
  };
  const waitingIds = new Set(approvals.map((approval) => approval.id));
  const shownFailures = bulkFailures?.items.filter((item) => waitingIds.has(item.id)) ?? [];
  const bulkBusy = Boolean(responding || pending || bulk);
  // A failed decision shows on its own card while that card is shown.
  const failedHere = decisionError && waitingIds.has(decisionError.id) ? decisionError : null;
  const failureInCard = failedHere?.id === selected.id ? failedHere : null;
  // The failure list names each failed action; the host's own error for the
  // last of them would only repeat one line of it.
  const errorText = decisionError
    ? failureInCard
      ? null
      : (decisionError.reason ?? formatError(decisionError.cause))
    : shownFailures.length
      ? null
      : error instanceof Error
        ? formatError(error)
        : error;
  const stacked = approvals.length > 1;
  const statusLabel = stacked
    ? t("approvalSurface.countWaiting", { count: approvals.length })
    : messages.title;
  const showApproveAll =
    approveAllOffered(waitingOutcomes, allowApproveAll) && bulkEligible.approve.length > 1;
  const showDeclineAll = bulkEligible.reject.length > 1;
  // Each action's card is its own, so paging draws a new one: keep focus on
  // the pager button pressed, or its partner at either end.
  const pageTo = (index: number, button: "previous" | "next") => {
    setSelectedId(approvals[index]!.id);
    requestAnimationFrame(() => {
      const pagerButton = (which: string) =>
        surface.current?.querySelector<HTMLButtonElement>(
          `[data-og-approval-pager] [data-og-pager="${which}"]`,
        );
      const pressed = pagerButton(button);
      (pressed && !pressed.disabled
        ? pressed
        : pagerButton(button === "next" ? "previous" : "next")
      )?.focus({ preventScroll: true });
    });
  };
  const pager = stacked ? (
    <div
      role="group"
      aria-label={t("approvalSurface.actionsToReview")}
      className="-my-1 -mr-2 flex shrink-0 items-center text-og-xs text-og-fg-muted"
      data-og-approval-pager=""
    >
      <button
        type="button"
        aria-label={t("approvalSurface.previousAction")}
        disabled={selectedIndex === 0}
        onClick={() => pageTo(selectedIndex - 1, "previous")}
        data-og-pager="previous"
        className={cn(stackButton, "min-w-8 [@media(pointer:coarse)]:min-w-11")}
      >
        <ChevronLeftIcon className="size-4" aria-hidden="true" />
      </button>
      <span className="tabular-nums" aria-live="polite">
        {(selectedIndex + 1).toLocaleString(t.locale)}{" "}
        {t("approvalSurface.ofLength", { length: approvals.length })}
      </span>
      <button
        type="button"
        aria-label={t("approvalSurface.nextAction")}
        disabled={selectedIndex === approvals.length - 1}
        onClick={() => pageTo(selectedIndex + 1, "next")}
        data-og-pager="next"
        className={cn(stackButton, "min-w-8 [@media(pointer:coarse)]:min-w-11")}
      >
        <ChevronRightIcon className="size-4" aria-hidden="true" />
      </button>
    </div>
  ) : undefined;
  // The run's progress stays while its last action is decided.
  const bulkRow = bulk ? (
    <span
      ref={bulkProgress}
      tabIndex={-1}
      role="status"
      className="flex min-h-8 items-center justify-center gap-1.5 text-og-xs text-og-fg-muted outline-hidden [@media(pointer:coarse)]:min-h-11"
      data-og-approval-bulk-progress=""
    >
      <LoaderCircleIcon aria-hidden="true" className="size-3.5 shrink-0 animate-og-tw-spin" />
      {t(
        bulk.decision === "approve"
          ? "approvalSurface.approvingIndexOfLength"
          : "approvalSurface.decliningIndexOfLength",
        { index: bulk.index + 1, length: bulk.length },
      )}
    </span>
  ) : showApproveAll || showDeclineAll ? (
    <div className="flex flex-wrap items-center justify-center gap-x-1" data-og-approval-bulk="">
      {showDeclineAll && (
        <DecideButton
          disabled={bulkBusy}
          decides={["reject all", bulkEligible.reject]}
          onDecide={() => void decideAll("reject")}
          className={cn(stackButton, "px-2.5")}
        >
          {t("approvalSurface.declineAll")}
        </DecideButton>
      )}
      {showDeclineAll && showApproveAll ? (
        <span aria-hidden="true" className="text-og-xs text-og-fg-subtle">
          ·
        </span>
      ) : null}
      {showApproveAll && (
        <DecideButton
          disabled={bulkBusy}
          decides={["approve all", bulkEligible.approve]}
          onDecide={() => void decideAll("approve")}
          className={cn(stackButton, "px-2.5")}
        >
          {t("approvalSurface.approveAll", { length: bulkEligible.approve.length })}
        </DecideButton>
      )}
    </div>
  ) : undefined;
  const failureLine = failureInCard ? (
    <p
      role="alert"
      className="m-0 text-og-sm leading-relaxed text-og-status-failed"
      data-og-approval-send-failed=""
    >
      {failureInCard.reason ??
        t(
          failureInCard.decision === "approve"
            ? "approvalSurface.couldntSendApproval"
            : "approvalSurface.couldntSendDecline",
          { error: formatError(failureInCard.cause) },
        )}{" "}
      {failureInCard.retry ? (
        <DecideButton
          disabled={bulkBusy}
          decides={["retry", failureInCard.decision, selected]}
          onDecide={failureInCard.retry}
          className="-my-2 min-h-8 font-medium text-og-fg underline underline-offset-4 disabled:opacity-55 [@media(pointer:coarse)]:-my-3 [@media(pointer:coarse)]:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40"
        >
          {t("approvalSurface.tryAgain")}
        </DecideButton>
      ) : null}
    </p>
  ) : undefined;
  return (
    <section
      ref={surface}
      aria-label={messages.title}
      // As tall as its card, up to the height its container allows; then the
      // card's facts give up height (see `FitReviewsToRoom`).
      className={cn(
        "og-root box-border flex w-full min-h-0 min-w-0 flex-col space-y-2 py-2",
        framed && "flex-1 py-0",
        className,
      )}
      data-og-approval-surface=""
    >
      {/* Content that cannot give up height (a host's own card, the details
          page) scrolls here instead of spilling over what follows. The bottom
          padding keeps the card's shadow; it overlaps the section's own
          padding exactly, so the stack around it never overflows. */}
      <div
        className={cn(
          "-mb-2 flex min-h-0 flex-col overflow-y-auto overscroll-contain pb-2",
          framed && "mb-0 flex-1 pb-0",
        )}
      >
        {/* Several waiting: two card edges peek out above the one on top. */}
        <div
          className={cn("relative flex min-h-0 flex-col", stacked && "pt-2", framed && "flex-1")}
          role={stacked ? "group" : undefined}
          aria-label={
            stacked
              ? t("approvalSurface.lengthActionsAreWaitingFor", { length: approvals.length })
              : undefined
          }
          data-og-approval-stack={stacked ? approvals.length : undefined}
        >
          {stacked ? (
            <>
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-5 bottom-6 top-0 rounded-og-lg border border-og-border bg-og-surface-1"
                data-og-approval-stack-edge=""
              />
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-2.5 bottom-3 top-1 rounded-og-lg border border-og-border bg-og-surface-1 shadow-[0_1px_2px_rgb(0_0_0/0.04)]"
                data-og-approval-stack-edge=""
              />
            </>
          ) : null}
          <div className={cn("relative flex min-h-0 flex-col", framed && "flex-1")}>
            <ApprovalStackChromeProvider
              value={{
                pager,
                failure: failureLine,
                waiting: approvals.map((approval) => approval.id),
              }}
            >
              <DecisionRequestProvider value={selected}>
                <FitReviewsToRoom>
                  {[selected].map((approval) => (
                    <ApprovalRequest
                      key={`${approval.id}:${rereads[approval.id] ?? 0}`}
                      approval={approval}
                      loadReview={sharedLoadReview}
                      showArgumentsWhileLoading={showArgumentsWhileLoading}
                      hasHostFormatter={Boolean(overrides?.formatToolName)}
                      loadDetails={loadDetails}
                      messages={messages}
                      statusLabel={statusLabel}
                      custom={renderApproval?.(approval)}
                      onViewDetails={onViewDetails}
                      submitting={
                        // The frame shows a decision on its way; only the provider's
                        // window is waited for on the card itself.
                        framed && !pending?.consent
                          ? null
                          : pending?.id === approval.id
                            ? pending.decision
                            : decidedBy(approval)
                      }
                      consentPending={pending?.id === approval.id ? pending.consent : undefined}
                      allowsAccess={Boolean(onAllowAccess)}
                      accessAllowedIn={accessAllowedIn}
                      accessAllowed={accessAllowed}
                      disabled={
                        // Waiting on the provider's window leaves this card's own
                        // buttons pressable, so the person can stop that wait.
                        (bulkBusy && !(pending?.id === approval.id && pending.consent)) ||
                        decidedBy(approval) !== null
                      }
                      onApprove={(access, edits) =>
                        void decide(approval, "approve", undefined, access, edits)
                      }
                      standing={
                        standingApproval?.offered(approval)
                          ? {
                              label: standingApproval.label,
                              description: standingApproval.description,
                              onApprove: () =>
                                void decide(
                                  approval,
                                  "approve",
                                  undefined,
                                  undefined,
                                  undefined,
                                  standingApproval,
                                ),
                            }
                          : undefined
                      }
                      allowsEdits={Boolean(onApproveEdited)}
                      onAnswer={(content) =>
                        approval.elicitation
                          ? void decide(approval, "approve", {
                              content,
                              elicitationRound: approval.elicitation.round,
                            })
                          : undefined
                      }
                      onReject={() => void decide(approval, "reject")}
                    />
                  ))}
                </FitReviewsToRoom>
              </DecisionRequestProvider>
            </ApprovalStackChromeProvider>
          </div>
        </div>
      </div>
      {/* Outside the card, so it stays put (and keeps focus) while the run
          moves from one action to the next. */}
      {bulkRow ? <div className="shrink-0">{bulkRow}</div> : null}
      {shownFailures.length > 0 && bulkFailures && (
        <ul
          role="alert"
          className="m-0 shrink-0 list-none space-y-1 p-0 px-1 text-og-sm text-og-status-failed"
        >
          {shownFailures.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                aria-current={item.id === selected.id || undefined}
                onClick={() => setSelectedId(item.id)}
                className="min-h-8 text-left underline-offset-4 hover:underline [@media(pointer:coarse)]:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40"
              >
                {t(
                  bulkFailures.decision === "approve"
                    ? "approvalSurface.couldnTApproveTitle"
                    : "approvalSurface.couldnTDeclineTitle",
                  { title: item.title, error: formatError(item.cause) },
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
      {errorText && (
        <p role="alert" className="m-0 shrink-0 px-1 text-og-sm text-og-status-failed">
          {errorText}
        </p>
      )}
    </section>
  );
}

function ApprovalRequest({
  approval,
  loadReview,
  showArgumentsWhileLoading,
  hasHostFormatter,
  loadDetails,
  messages,
  custom,
  onViewDetails,
  onAnswer,
  consentPending,
  allowsAccess,
  accessAllowedIn,
  accessAllowed,
  allowsEdits,
  statusLabel,
  ...actions
}: {
  approval: PendingApproval;
  loadReview: ApprovalSurfaceProps["loadReview"];
  showArgumentsWhileLoading: boolean;
  hasHostFormatter: boolean;
  messages: ApprovalSurfaceMessages;
  /** The card's status line: the host's words, or how many wait in the stack. */
  statusLabel: string;
  loadDetails: ToolReviewDetailsLoader | undefined;
  custom: ReactNode;
  onViewDetails: ApprovalSurfaceProps["onViewDetails"];
  submitting: "approve" | "reject" | null;
  /** The provider whose consent page is open before approving. */
  consentPending: string | undefined;
  /** Approving can ask the provider for access the account lacks. */
  allowsAccess: boolean;
  accessAllowedIn: ApprovalAccessAllowedIn | undefined;
  /** Access already allowed here, which this card no longer asks for. */
  accessAllowed: (access: ToolReviewAccessNeeded) => boolean;
  disabled: boolean;
  /** The second way to approve this one, when the host offers it. */
  standing: { label: string; description: string; onApprove: () => void } | undefined;
  /** The host can send a person's own version with the decision. */
  allowsEdits: boolean;
  onApprove: (
    access?: { needed: ToolReviewAccessNeeded; consent: string } | undefined,
    edits?: ToolReviewEdits,
  ) => void;
  onAnswer: (content: McpElicitationContent) => void;
  onReject: () => void;
}) {
  const t = useOpenGeniText();
  const fill = cn("flex min-h-0 flex-col", useDecisionFrame() && "flex-1");
  const [retry, setRetry] = useState(0);
  // A server's question is answered from the approval itself; there is no
  // saved review of a call that has already started.
  const reviewLoader = approval.elicitation ? undefined : loadReview;
  // Event projection recreates the same approval on unrelated timeline updates.
  // Keep one request for equal facts, but never reuse it across changed facts,
  // an explicit retry, or a loader change (the host's client/access boundary).
  const requestRef = useRef({ approval, loadReview: reviewLoader, retry });
  if (
    requestRef.current.loadReview !== reviewLoader ||
    requestRef.current.retry !== retry ||
    !dequal(requestRef.current.approval, approval)
  ) {
    requestRef.current = { approval, loadReview: reviewLoader, retry };
  }
  const request = requestRef.current;
  const [result, setResult] = useState<{
    request: typeof request;
    review?: ToolActionReview;
    failed?: boolean;
    legacy?: boolean;
    denied?: boolean;
  } | null>(null);
  // Hide stale facts during render, before passive effect cleanup can run. A
  // re-read of the same undecided action (same facts, same loader) keeps its
  // notice up meanwhile.
  const current =
    result?.request === request ||
    (result !== null &&
      result.request.loadReview === request.loadReview &&
      reviewUndecidable(result.review) &&
      dequal(result.request.approval, request.approval))
      ? result
      : null;
  const loaded = current?.review;
  const failed = current?.failed;
  const legacy = current?.legacy;
  const denied = current?.denied;
  // Still waiting, yet the saved review offers no decision: it was read while
  // the chat was between states. Never a silent footer: say so, offer a retry,
  // and re-read it on its own a few times.
  const undecidable = reviewUndecidable(loaded);
  const undecidableRetries = useRef(0);
  const [detailPath, setDetailPath] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    if (request.loadReview)
      void request.loadReview(request.approval).then(
        (review) => {
          if (active) {
            setResult(
              review === null || review === undefined
                ? { request, legacy: true }
                : review.id !== request.approval.id
                  ? { request, failed: true }
                  : { request, review },
            );
          }
        },
        (error) => {
          if (active) {
            // 404: no saved review (older or non-connector actions); use the
            // approval's own arguments. 401/403: this person cannot review it.
            if (error instanceof OpenGeniApiError && error.status === 404)
              setResult({ request, legacy: true });
            else if (
              error instanceof OpenGeniApiError &&
              (error.status === 401 || error.status === 403)
            )
              setResult({ request, failed: true, denied: true });
            else setResult({ request, failed: true });
          }
        },
      );
    return () => {
      active = false;
    };
  }, [request]);
  // Each automatic re-read waits from when the previous read answered.
  const readSettled = result?.request === request;
  useEffect(() => {
    if (
      !undecidable ||
      !readSettled ||
      undecidableRetries.current >= UNDECIDABLE_RETRY_DELAYS_MS.length
    )
      return;
    const delay = UNDECIDABLE_RETRY_DELAYS_MS[undecidableRetries.current]!;
    const timer = setTimeout(() => {
      undecidableRetries.current += 1;
      setRetry((value) => value + 1);
    }, delay);
    return () => clearTimeout(timer);
  }, [undecidable, readSettled, request]);
  const stableApproval = request.approval;
  const { formatToolName, approve: approveLabel } = messages;
  const toolName = approvalToolName(stableApproval);
  const answer = approvalAnswerLabels(t, toolName);
  const loading = Boolean(reviewLoader && !loaded && !failed && !legacy);
  const titleOnly = loading && !showArgumentsWhileLoading;
  const fallback = useMemo<ToolActionReview>(() => {
    const review = pendingApprovalReview(stableApproval, {
      formatToolName,
      approveLabel,
      titleOnly: titleOnly ? { t, hasHostFormatter } : undefined,
    });
    return titleOnly ? review : wordedToolActionReview(review, t);
  }, [stableApproval, formatToolName, approveLabel, titleOnly, hasHostFormatter, t]);
  const loadLegacyDetails = useCallback<ToolReviewDetailsLoader>(
    async (value, path, offset) => ({
      version: 1,
      id: value.id,
      actionDigest: value.actionDigest,
      ...toolReviewDetails(stableApproval.arguments, undefined, path, offset, 25, toolName),
    }),
    [stableApproval, toolName],
  );
  if (loading)
    // Approve waits for the review, Decline does not.
    return (
      <div className={fill} data-approval-id={approval.id} data-review-origin="pending">
        <ToolActionReviewCard
          review={{
            ...fallback,
            ...(answer ? { approveLabel: answer.approve } : {}),
            availableActions: ["approve", "reject"],
          }}
          loading
          submitting={actions.submitting}
          disabled={actions.disabled}
          onApprove={() => undefined}
          onReject={actions.onReject}
          pendingLabel={statusLabel}
          rejectLabel={answer?.reject ?? messages.reject}
        />
      </div>
    );
  if (denied)
    return (
      <ToolReviewFrame
        tone="waiting"
        icon={<ShieldCheckIcon className="size-4" aria-hidden="true" />}
        eyebrow={statusLabel}
        title={fallback.title}
        subtitle={fallback.accountLabel}
      >
        <p role="alert" className="m-0 text-og-sm text-og-fg">
          {t("approvalSurface.youDonTHaveAccess")}
        </p>
      </ToolReviewFrame>
    );
  if (failed)
    return (
      <ToolReviewFrame
        tone="waiting"
        icon={<ShieldCheckIcon className="size-4" aria-hidden="true" />}
        eyebrow={statusLabel}
        title={fallback.title}
        subtitle={fallback.accountLabel}
        footer={
          <DecisionActions pair>
            <DeclineButton
              busy={Boolean(actions.disabled || actions.submitting)}
              submitting={actions.submitting === "reject"}
              label={answer?.reject ?? messages.reject}
              onClick={actions.onReject}
            />
          </DecisionActions>
        }
      >
        <p role="alert" className="m-0 text-og-sm text-og-fg">
          {t("approvalSurface.couldnTLoadThisAction")}{" "}
          <button
            type="button"
            className="min-h-8 font-medium underline underline-offset-4 [@media(pointer:coarse)]:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40"
            onClick={() => setRetry((value) => value + 1)}
          >
            {t("approvalSurface.tryAgain")}
          </button>
        </p>
      </ToolReviewFrame>
    );
  if (undecidable)
    return (
      <div className={fill} data-approval-id={approval.id} data-review-origin="pending">
        {custom}
        <ToolReviewFrame
          tone="waiting"
          icon={<ShieldCheckIcon className="size-4" aria-hidden="true" />}
          eyebrow={statusLabel}
          title={loaded.title}
          subtitle={loaded.accountLabel}
          data-og-tool-review=""
          data-og-tool-review-undecidable=""
        >
          <p className="m-0 text-og-sm text-og-fg">
            <span role="status">{t("approvalSurface.thisActionCanTBeDecided")}</span>{" "}
            <button
              type="button"
              className="min-h-8 font-medium underline underline-offset-4 [@media(pointer:coarse)]:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40"
              onClick={() => {
                // Asking again starts a fresh round of automatic re-reads.
                undecidableRetries.current = 0;
                setRetry((value) => value + 1);
              }}
            >
              {t("approvalSurface.tryAgain")}
            </button>
          </p>
        </ToolReviewFrame>
      </div>
    );
  if (!loaded && stableApproval.arguments === undefined)
    return (
      <div className={fill} data-approval-id={approval.id} data-review-origin="pending">
        {custom}
        <ToolReviewFrame
          tone="waiting"
          icon={<ShieldCheckIcon className="size-4" aria-hidden="true" />}
          eyebrow={statusLabel}
          title={fallback.title}
          subtitle={fallback.accountLabel}
          data-og-tool-review=""
          footer={
            <DecisionActions pair>
              <DeclineButton
                busy={Boolean(actions.disabled || actions.submitting)}
                submitting={actions.submitting === "reject"}
                label={answer?.reject ?? messages.reject}
                onClick={actions.onReject}
              />
            </DecisionActions>
          }
        >
          <p className="m-0 text-og-sm text-og-fg">{UNRECOVERABLE_TEXT(t)}</p>
        </ToolReviewFrame>
      </div>
    );
  const saved = loaded ?? fallback;
  const review = answer ? { ...saved, approveLabel: answer.approve } : saved;
  const access =
    review.accessNeeded && !accessAllowed(review.accessNeeded)
      ? { needed: review.accessNeeded, ...accessNeededWording(t, review.accessNeeded) }
      : undefined;
  const approve = (edits?: ToolReviewEdits) =>
    actions.onApprove(
      access && allowsAccess ? { needed: access.needed, consent: access.consent } : undefined,
      edits,
    );
  if (detailPath !== null)
    return (
      <ToolActionReviewDetails
        review={review}
        path={detailPath}
        load={loaded && loadDetails ? loadDetails : loadLegacyDetails}
        onBack={() => {
          const path = detailPath;
          setDetailPath(null);
          requestAnimationFrame(() => {
            [
              ...document.querySelectorAll<HTMLButtonElement>(
                "[data-approval-id] button[data-review-path]",
              ),
            ]
              .find(
                (button) =>
                  button.closest("[data-approval-id]")?.getAttribute("data-approval-id") ===
                    approval.id && button.dataset.reviewPath === path,
              )
              ?.focus();
          });
        }}
      />
    );
  if (stableApproval.elicitation)
    return (
      <div className={fill} data-approval-id={approval.id} data-review-origin="pending">
        {custom}
        <McpElicitationRequest
          // A new question on the same call starts a fresh answer.
          key={`${stableApproval.elicitation.round}:${JSON.stringify(stableApproval.elicitation)}`}
          elicitation={stableApproval.elicitation}
          title={fallback.title}
          subtitle={fallback.accountLabel}
          submitting={actions.submitting}
          disabled={actions.disabled}
          onAnswer={onAnswer}
          onDecline={actions.onReject}
          details={
            fallback.detailsAvailable ? (
              <button
                type="button"
                className="inline-flex min-h-8 items-center rounded-og-sm text-og-sm text-og-fg-muted underline decoration-og-border-strong underline-offset-4 hover:text-og-fg hover:decoration-current [@media(pointer:coarse)]:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40"
                data-review-path=""
                onClick={() => setDetailPath("")}
              >
                {t("toolActionReview.details")}
              </button>
            ) : null
          }
        />
      </div>
    );
  return (
    <div className={fill} data-approval-id={approval.id} data-review-origin="pending">
      {custom}
      <ToolActionReviewCard
        review={review}
        {...actions}
        onApprove={() => approve()}
        onApproveEdited={allowsEdits && loaded ? approve : undefined}
        notice={
          access
            ? allowsAccess
              ? accessNeededNotice(t, review, access.needed, accessAllowedIn)
              : access.missingLine
            : undefined
        }
        noticeByButtons={allowsAccess && accessAllowedIn !== undefined}
        interruptible={Boolean(consentPending)}
        approvingLabel={
          consentPending
            ? t("messageTimeline.waitingForConsent", { consent: consentPending })
            : undefined
        }
        pendingLabel={statusLabel}
        rejectLabel={answer?.reject ?? messages.reject}
        onViewDetails={
          loaded && onViewDetails
            ? (path) => onViewDetails(review, path)
            : loadDetails || !loaded
              ? setDetailPath
              : undefined
        }
      />
    </div>
  );
}
