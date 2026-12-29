// An approval's content and buttons for a host that draws its own card around
// them, such as a stack of everything that waits on the person. The state
// behind both, shared by the web and React Native renderers; no DOM here.
import type { ToolActionReview, ToolReviewEdits } from "@opengeni/sdk";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { accessAlreadyAllowed, type ApprovalAccessNeeded } from "./approval-access";
import { accessNeededWording } from "./auth-needed-presentation";
import { useOpenGeniText } from "./messages/runtime";
import {
  settleToolReviewDraft,
  useToolReviewEdit,
  type ToolReviewEdit,
} from "./tool-review-edit-model";
import { wordedToolActionReview } from "./tool-action-wording";
import { settleEditConflict } from "./tool-review-conflict";

/** One button of an approval. `run` never throws: a failure shows in the content. */
export type ToolReviewPartsAction = {
  id: "reject" | "approve" | "edit";
  label: string;
  allowed: boolean;
  busy: boolean;
  run: () => void;
};

export type ToolReviewPartsOptions = {
  /** The server's review of the waiting action. */
  review: ToolActionReview;
  /**
   * Sends the decision, with the person's own version of an email when they
   * changed it. Reject to keep the card waiting with their text and show why;
   * reject with an `AbortError` (an Undo) to keep it waiting without a word.
   */
  onDecide: (decision: "approve" | "reject", edits?: ToolReviewEdits) => Promise<void>;
  /**
   * Reads the action again when the person's own version was refused because it
   * was decided first. Their version is then told of by `useUnsentToolReviews`,
   * which the host shows once this card is gone (`UnsentToolReviewNotices`).
   */
  loadReview?: (() => Promise<ToolActionReview | null | undefined>) | undefined;
  /** The chat the action waits in, for the notices shown there. */
  scope?: string | undefined;
  /**
   * Asks the account's provider for access the action lacks, before it is
   * approved; `true` once it was given. Called synchronously in the press.
   */
  onAllowAccess?:
    | ((access: ApprovalAccessNeeded, signal: AbortSignal) => Promise<boolean>)
    | undefined;
  disabled?: boolean | undefined;
  /** Ids of the other actions still waiting, whose unsent text belongs to them. */
  waiting?: readonly string[] | undefined;
};

export type ToolReviewPartsState = {
  review: ToolActionReview;
  edit: ToolReviewEdit | null;
  canApprove: boolean;
  actionable: boolean;
  busy: boolean;
  notice: string | undefined;
  /** Why the last decision didn't go through. */
  failure: { decision: "approve" | "reject"; cause: unknown } | null;
  actions: ToolReviewPartsAction[];
};

type Failure = ToolReviewPartsState["failure"];
/**
 * Why each action's last decision didn't go through. Outside the card: a host
 * that holds a decision for its Undo has usually moved on to the next card
 * when the answer comes, and shows this one again to say so.
 */
let failures: ReadonlyMap<string, Failure> = new Map();
const failureListeners = new Set<() => void>();
const subscribeFailures = (listener: () => void) => {
  failureListeners.add(listener);
  return () => void failureListeners.delete(listener);
};
const readFailures = () => failures;
function setFailure(id: string, failure: Failure): void {
  if (!failure && !failures.has(id)) return;
  const next = new Map(failures);
  if (failure) next.set(id, failure);
  else next.delete(id);
  failures = next;
  for (const listener of failureListeners) listener();
}

const isAbort = (cause: unknown) =>
  typeof cause === "object" &&
  cause !== null &&
  (cause as { name?: unknown }).name === "AbortError";

export function useToolReviewPartsState({
  review: saved,
  onDecide,
  loadReview,
  scope,
  onAllowAccess,
  disabled = false,
  waiting,
}: ToolReviewPartsOptions): ToolReviewPartsState {
  const t = useOpenGeniText();
  const review = useMemo(() => wordedToolActionReview(saved, t), [saved, t]);
  const edit = useToolReviewEdit(saved, { enabled: true, waiting });
  const [pending, setPending] = useState<{
    decision: "approve" | "reject";
    consent?: string | undefined;
  } | null>(null);
  const failure =
    useSyncExternalStore(subscribeFailures, readFailures, readFailures).get(saved.id) ?? null;
  const [allowed, setAllowed] = useState<Record<string, readonly string[]>>({});
  // The decision on its way; a second press never starts another.
  const run = useRef<{ controller: AbortController; asking: boolean } | null>(null);
  useEffect(
    () => () => {
      // Gone while the provider's page is open: nothing waits for its answer.
      if (run.current?.asking) run.current.controller.abort();
      run.current = null;
    },
    [saved.id, saved.actionDigest],
  );
  const access =
    review.accessNeeded && !accessAlreadyAllowed(review.accessNeeded, allowed)
      ? { needed: review.accessNeeded, ...accessNeededWording(t, review.accessNeeded) }
      : undefined;
  const pendingReview = review.status === "pending";
  const canApprove = pendingReview && review.availableActions.includes("approve");
  const canReject = pendingReview && review.availableActions.includes("reject");
  const decide = async (decision: "approve" | "reject") => {
    // Pressing again while the provider's page is open stops waiting for it.
    if (run.current?.asking) {
      run.current.controller.abort();
      run.current = null;
    }
    if (run.current || disabled) return;
    const version =
      decision === "approve" ? (edit?.resolve() ?? { ok: true as const, edits: null }) : null;
    if (version && !version.ok) return;
    const current = { controller: new AbortController(), asking: false };
    run.current = current;
    setFailure(saved.id, null);
    const asked = decision === "approve" && onAllowAccess ? access : undefined;
    setPending({ decision, consent: asked?.consent });
    try {
      if (asked) {
        current.asking = true;
        const given = await onAllowAccess!(asked.needed, current.controller.signal);
        if (run.current !== current) return;
        current.asking = false;
        if (!given) return;
        const { connectionId, scopes } = asked.needed;
        setAllowed((all) => ({
          ...all,
          [connectionId]: [...new Set([...(all[connectionId] ?? []), ...scopes])],
        }));
        setPending({ decision });
      }
      await (version?.edits ? onDecide(decision, version.edits) : onDecide(decision));
      settleToolReviewDraft(saved.id);
    } catch (cause) {
      if (current.controller.signal.aborted || isAbort(cause)) return;
      if (
        version?.edits &&
        loadReview &&
        (await settleEditConflict({ id: saved.id, scope, cause, loadReview }))
      )
        return;
      setFailure(saved.id, { decision, cause });
    } finally {
      if (run.current === current) {
        run.current = null;
        setPending(null);
      }
    }
  };
  const deciding = pending !== null && !pending.consent;
  const busy = disabled || deciding;
  const actions: ToolReviewPartsAction[] = [];
  if (canReject)
    actions.push({
      id: "reject",
      label: t("toolActionReview.decline"),
      allowed: !busy,
      busy: pending?.decision === "reject",
      run: () => void decide("reject"),
    });
  if (edit)
    actions.push({
      id: "edit",
      label: t(edit.editing ? "toolActionReview.edit.done" : "toolActionReview.edit"),
      allowed: !busy && !pending,
      busy: false,
      run: edit.editing ? edit.finish : edit.start,
    });
  if (canApprove)
    actions.push({
      id: "approve",
      label: pending?.consent
        ? t("messageTimeline.waitingForConsent", { consent: pending.consent })
        : review.approveLabel,
      allowed: !busy,
      busy: pending?.decision === "approve",
      run: () => void decide("approve"),
    });
  return {
    review,
    edit,
    canApprove,
    actionable: canApprove || canReject,
    busy: disabled || pending !== null,
    notice: access ? (onAllowAccess ? access.line : access.missingLine) : undefined,
    failure,
    actions,
  };
}

/** What a host gets to put in its own card. */
export type ToolReviewParts<Content> = {
  title: string;
  accountLabel: string | undefined;
  /** The review without a frame and without scrolling of its own. */
  content: Content;
  /** The person is writing in the email's fields. */
  editing: boolean;
  actions: ToolReviewPartsAction[];
};
