import {
  type McpElicitationAnswer,
  mcpElicitationKind,
} from "@opengeni/contracts/mcp-elicitation-model";
import {
  type ApprovalAccessNeeded,
  type ApprovalReviewOutcome,
  accessAlreadyAllowed,
  accessNeededNotice,
  accessNeededWording,
  approvalAnswerLabels,
  approvalArgumentsText,
  approvalToolName,
  approveAllOffered,
  bulkApprovalDecisions,
  pendingApprovalReview,
  settleEditConflict,
  settleToolReviewDraft,
  showToolReviewProblem,
  toolReviewDraftEdits,
  type ToolReviewEdit,
  unchangedApproval,
  wordedToolActionReview,
  useToolReviewEdit,
} from "@opengeni/react/approval-review-model";
import { useOpenGeniText } from "@opengeni/react/messages";
import type { PendingApproval, StandingApproval } from "@opengeni/react/session";
import { OpenGeniApiError, type ToolActionReview, type ToolReviewEdits } from "@opengeni/sdk";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { useApprovalReviews } from "./approval-reviews";
import {
  DecisionActions,
  DecisionButton,
  DecisionCard,
  DecisionLink,
  DecisionMeta,
} from "./decision-card";
import { FramedDecision, useDecisionFrame, useRoomAtButtons } from "./decision-frame";
import { type ApprovalStripProps, defaultApprovalStripMessages } from "./decisions/messages";
import { NativeReviewContent } from "./decisions/review-content";
import {
  FoldButton,
  FoldedDecisionBar,
  ReviewBody,
  SHRINK,
  StackAction,
  StackEdges,
  StackPager,
  StripFrame,
  bulkOutcome,
  useApprovalStripCollapse,
  useFoldDrag,
} from "./decisions/strip-parts";
import { UnsentToolReviewNotices } from "./decisions/unsent-reviews";
import {
  type McpQuestionDraft,
  McpQuestionFields,
  initialMcpQuestionDraft,
  mcpQuestionAnswer,
} from "./mcp-question";
import { withAlpha } from "./primitives";
import { NativeReviewChanges } from "./review-changes";
import {
  HEADING_MAX_FONT_SCALE,
  fontStyle,
  useNativeTimelineTheme,
  useTextLayoutKey,
} from "./theme";
import { WholeWordText } from "./whole-word-text";

export {
  type ApprovalStripMessages,
  defaultApprovalStripMessages,
  type ApprovalStripProps,
} from "./decisions/messages";
export * from "./decisions/question-card";
export { useApprovalStripCollapse } from "./decisions/strip-parts";

/** One request on screen: a call its server asks about again is another one. */
const keyOf = (approval: PendingApproval) =>
  approval.elicitation ? `${approval.id}:${JSON.stringify(approval.elicitation)}` : approval.id;

/** The person's version of the action the card shows; its own component, so the hook always runs. */
function WithReviewEdit({
  review,
  enabled,
  waiting,
  children,
}: {
  review: ToolActionReview;
  enabled: boolean;
  waiting: readonly string[];
  children: (edit: ToolReviewEdit | null) => ReactNode;
}) {
  return children(useToolReviewEdit(review, { enabled, waiting }));
}

/** Access to ask an account's provider for before approving, and who asks. */
type AccessFirst = { needed: ApprovalAccessNeeded; consent: string };

/**
 * The live decision strip: the readable review card of a pending tool
 * approval, as the web approval surface shows it. With several waiting it
 * shows one at a time: "3 waiting" with a ‹ 1 of 3 › pager in its status
 * line, two card edges behind it, and Decline all / Approve all under it. An
 * app action (a setting changed through chat) reads as a plain question
 * answered with Allow or Cancel; the raw arguments stay behind Details. A
 * call its MCP server paused to ask something shows that question and its
 * form instead.
 */
export function ApprovalStrip({ unsentEditsScope, onCopy, ...props }: ApprovalStripProps) {
  const ownScope = useId();
  const scope = unsentEditsScope ?? ownScope;
  // In a frame what became of their own version is told above the card.
  const framed = useDecisionFrame() !== null;
  const waiting = useMemo(() => props.approvals.map((approval) => approval.id), [props.approvals]);
  return (
    <>
      {framed ? null : <UnsentToolReviewNotices scope={scope} waiting={waiting} onCopy={onCopy} />}
      {props.approvals.length > 0 ? <WaitingApprovals {...props} scope={scope} /> : null}
    </>
  );
}

function WaitingApprovals({
  scope,
  approvals,
  onDecide,
  onApproveEdited,
  onAllowAccess,
  accessAllowedIn,
  messages: overrides,
  loadReview,
  showArgumentsWhileLoading = true,
  collapsed: collapsedProp,
  onCollapsedChange,
  allowApproveAll = true,
  standingApproval,
}: Omit<ApprovalStripProps, "unsentEditsScope" | "onCopy"> & { scope: string }) {
  const t = useOpenGeniText();
  const messages = { ...defaultApprovalStripMessages(t), ...overrides };
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const reviews = useApprovalReviews(approvals, loadReview);
  const [ownCollapsed, setOwnCollapsed] = useApprovalStripCollapse(approvals);
  const collapsed = collapsedProp ?? ownCollapsed;
  const setCollapsed = (next: boolean) => {
    if (collapsedProp === undefined) setOwnCollapsed(next);
    onCollapsedChange?.(next);
  };
  const fold = () => setCollapsed(true);
  const foldDrag = useFoldDrag("down", fold);
  // At accessibility text sizes the status line and title scroll with the
  // review, so only the answer buttons are pinned and they always fit above
  // the composer, however small the screen. At ordinary sizes the title
  // stays pinned above the review as before.
  const largeText = useTextLayoutKey() === "accessibility";
  // In a frame everything but the buttons scrolls, at every size.
  const framed = useDecisionFrame() !== null;
  const headerScrolls = largeText || framed;
  const room = useRoomAtButtons();
  const [pending, setPending] = useState<Record<string, "approve" | "reject">>({});
  const [settled, setSettled] = useState<Record<string, "approve" | "reject">>({});
  const [details, setDetails] = useState<Record<string, boolean>>({});
  // Per approval: whether its Details show the values sent, once toggled.
  const [sentToggled, setSentToggled] = useState<Record<string, boolean>>({});
  // A decision that did not go through (such as an action only its account's
  // owner can approve): its card says why and can send the same decision
  // again.
  const [failures, setFailures] = useState<
    Record<
      string,
      {
        message: string;
        decision: "approve" | "reject";
        /** The access was not allowed: nothing was sent, and `message` says so itself. */
        access?: boolean | undefined;
        retry: (() => void) | null;
      }
    >
  >({});
  // The provider's page open before an approval; Decline on that card ends it.
  const consentRef = useRef<{ key: string; controller: AbortController } | null>(null);
  const [consentPending, setConsentPending] = useState<{ key: string; consent: string } | null>(
    null,
  );
  // Scopes allowed here per account, so one consent covers every waiting action.
  const allowedRef = useRef<Readonly<Record<string, readonly string[]>>>({});
  const [, setAllowedCount] = useState(0);
  const accessAllowed = (access: ApprovalAccessNeeded) =>
    accessAlreadyAllowed(access, allowedRef.current);
  // Answers in progress, each tied to the question it answers: a server that
  // asks again on the same call starts a fresh answer and a live card.
  const [answers, setAnswers] = useState<
    Record<string, { question: string; draft: McpQuestionDraft; problem: string | null }>
  >({});
  // Which waiting action the card shows; the first when it is gone.
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [bulk, setBulk] = useState<{
    decision: "approve" | "reject";
    index: number;
    length: number;
  } | null>(null);
  const bulkRef = useRef(false);
  // A bulk run reads the latest waiting list between decisions.
  const latest = useRef(approvals);
  latest.current = approvals;
  // Taps land before the busy state re-renders: one request per card, however fast.
  const inFlight = useRef(new Map<string, object>());
  // A bulk run stops starting decisions once the strip has gone.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      consentRef.current?.controller.abort();
    };
  }, []);
  useEffect(() => {
    // Decided elsewhere or gone: stop waiting on its provider's page.
    const waiting = consentRef.current;
    if (waiting && !approvals.some((approval) => keyOf(approval) === waiting.key))
      waiting.controller.abort();
  }, [approvals]);
  // The person's own version of an email goes with every way to approve it.
  const versionToSend = (id: string, decision: "approve" | "reject") => {
    if (decision === "reject" || !onApproveEdited) return { ok: true as const, edits: null };
    const version = toolReviewDraftEdits(id);
    if (!version.ok) showToolReviewProblem(id, version.problem);
    return version;
  };
  /** Whether it was sent; null when the person chose not to go on after all. */
  const decide = async (
    id: string,
    decision: "approve" | "reject",
    answer?: McpElicitationAnswer,
    key = id,
    access?: AccessFirst & { approval: PendingApproval },
    edits?: ToolReviewEdits,
    standing?: { by: StandingApproval; approval: PendingApproval },
  ): Promise<boolean | null> => {
    // Declining while the provider's page is open ends that wait.
    if (decision === "reject" && consentRef.current?.key === key) {
      consentRef.current.controller.abort();
      consentRef.current = null;
      setConsentPending(null);
      inFlight.current.delete(key);
    }
    if (inFlight.current.has(key) || !mounted.current) return false;
    const run = {};
    inFlight.current.set(key, run);
    setPending((current) => ({ ...current, [key]: decision }));
    setFailures((current) => {
      const next = { ...current };
      delete next[key];
      return next;
    });
    const askFirst =
      decision === "approve" && access && onAllowAccess && !accessAllowed(access.needed)
        ? access
        : undefined;
    let asking = false;
    let consentSignal: AbortSignal | undefined;
    try {
      if (askFirst) {
        // One sign-in browser at a time.
        consentRef.current?.controller.abort();
        const consent = { key, controller: new AbortController() };
        consentSignal = consent.controller.signal;
        consentRef.current = consent;
        setConsentPending({ key, consent: askFirst.consent });
        asking = true;
        const release = () => {
          if (consentRef.current !== consent) return;
          consentRef.current = null;
          if (mounted.current) setConsentPending(null);
        };
        const allowed = await onAllowAccess!(
          askFirst.needed,
          askFirst.approval,
          consent.controller.signal,
        ).finally(release);
        // Declined, replaced or gone meanwhile: nothing more to do here.
        if (consent.controller.signal.aborted) return false;
        if (!allowed) return false;
        asking = false;
        const { connectionId, scopes } = askFirst.needed;
        allowedRef.current = {
          ...allowedRef.current,
          [connectionId]: [...new Set([...(allowedRef.current[connectionId] ?? []), ...scopes])],
        };
        setAllowedCount((count) => count + 1);
      }
      const given = await (standing
        ? standing.by.onApprove(standing.approval)
        : edits
          ? onApproveEdited!(id, edits)
          : answer
            ? onDecide(id, decision, answer)
            : onDecide(id, decision));
      if (given === false) return null;
      settleToolReviewDraft(id);
      if (mounted.current) setSettled((current) => ({ ...current, [key]: decision }));
      return true;
    } catch (error) {
      if (consentSignal?.aborted) return false;
      // The person's version met a decision or a change made first.
      const conflict = Boolean(edits) && error instanceof OpenGeniApiError && error.status === 409;
      if (conflict && loadReview) {
        const read = latest.current.find((approval) => approval.id === id);
        const told = await settleEditConflict({
          id,
          scope,
          cause: error,
          loadReview: async () => (read ? await loadReview(read) : null),
        });
        // Told on its own; the card waits for its removal.
        if (told) return true;
        if (mounted.current) reviews.retry(id);
      }
      if (!mounted.current) return false;
      const message = error instanceof Error && error.message ? error.message : String(error);
      setFailures((current) => ({
        ...current,
        [key]: {
          message,
          decision,
          access: asking,
          // An edit made to what the action was is never sent again as it is;
          // the card offers it for the new version.
          retry: conflict
            ? null
            : () => {
                // What the card shows now: the text may have been changed since.
                const version = versionToSend(id, decision);
                if (version.ok)
                  void decide(
                    id,
                    decision,
                    answer,
                    key,
                    access,
                    version.edits ?? undefined,
                    standing,
                  );
              },
        },
      }));
      return false;
    } finally {
      // A decline that ended this wait owns the card now.
      const owned = inFlight.current.get(key) === run;
      if (owned) inFlight.current.delete(key);
      if (owned && mounted.current)
        setPending((current) => {
          const next = { ...current };
          delete next[key];
          return next;
        });
    }
  };
  // Each bulk decision includes exactly the actions whose own card would
  // offer it without asking anything more, as on the web.
  const eligible = { approve: [] as PendingApproval[], reject: [] as PendingApproval[] };
  const waitingOutcomes: (ApprovalReviewOutcome | undefined)[] = [];
  for (const approval of approvals) {
    const key = keyOf(approval);
    if (pending[key] || settled[key]) continue;
    const outcome = bulkOutcome(reviews.state(approval));
    waitingOutcomes.push(outcome);
    const decisions = bulkApprovalDecisions(
      approval,
      { loader: Boolean(loadReview), outcome },
      accessAllowed,
    );
    if (decisions.approve) eligible.approve.push(approval);
    if (decisions.reject) eligible.reject.push(approval);
  }
  // Never for a stack holding an action that can't be undone or reaches
  // outside; the host's `allowApproveAll` can only hide it further.
  const offerApproveAll =
    approveAllOffered(waitingOutcomes, allowApproveAll) && eligible.approve.length > 1;
  const decideAll = async (decision: "approve" | "reject") => {
    if (bulkRef.current || inFlight.current.size > 0) return;
    // The actions the person saw, as they saw them. One that arrives meanwhile
    // waits for its own decision; one that changes or goes is skipped.
    const snapshot = eligible[decision];
    if (snapshot.length < 2) return;
    bulkRef.current = true;
    const failed: string[] = [];
    for (const [index, seen] of snapshot.entries()) {
      if (!mounted.current) break;
      const current = unchangedApproval(seen, latest.current);
      if (!current) continue;
      setBulk({ decision, index, length: snapshot.length });
      // Each action is its own decision through the host's ordinary path.
      const version = versionToSend(current.id, decision);
      const sent =
        version.ok &&
        (await decide(
          current.id,
          decision,
          undefined,
          keyOf(current),
          undefined,
          version.edits ?? undefined,
        ));
      if (sent === null) break;
      if (!sent) failed.push(current.id);
    }
    bulkRef.current = false;
    if (!mounted.current) return;
    setBulk(null);
    // A failure stays waiting; show it, with why.
    if (failed.length > 0) setSelectedId(failed[0]!);
  };
  const small = {
    ...fontStyle(theme),
    fontSize: theme.size.sm,
    lineHeight: 18,
  };
  const body = {
    ...fontStyle(theme),
    fontSize: theme.size.base,
    lineHeight: framed ? 22 : 20,
  };
  // A decided card leaves at once, before the host drops it from the list:
  // the next undecided action takes its place (the one after it, otherwise
  // the one before).
  const chosenIndex = Math.max(
    0,
    approvals.findIndex((approval) => approval.id === selectedId),
  );
  const undecided = (index: number) => !settled[keyOf(approvals[index]!)];
  let selectedIndex = chosenIndex;
  if (!undecided(chosenIndex)) {
    const after = approvals.findIndex((_, index) => index > chosenIndex && undecided(index));
    let before = -1;
    for (let index = chosenIndex - 1; index >= 0 && before < 0; index -= 1) {
      if (undecided(index)) before = index;
    }
    if (after >= 0) selectedIndex = after;
    else if (before >= 0) selectedIndex = before;
  }
  const approval = approvals[selectedIndex]!;
  const stacked = approvals.length > 1;
  const question = approval.elicitation ? JSON.stringify(approval.elicitation) : null;
  const key = keyOf(approval);
  const toolName = approvalToolName(approval);
  const answer = approvalAnswerLabels(t, toolName);
  const read = reviews.state(approval);
  const loading = read.status === "loading";
  const titleOnly = loading && !showArgumentsWhileLoading;
  const pendingReview = pendingApprovalReview(approval, {
    formatToolName: messages.formatToolName,
    approveLabel: answer?.approve ?? messages.approve,
    titleOnly: titleOnly ? { t, hasHostFormatter: Boolean(overrides?.formatToolName) } : undefined,
  });
  const fallback = titleOnly ? pendingReview : wordedToolActionReview(pendingReview, t);
  // In the web card's words: an event's times read as dates in its own zone.
  const loaded = read.status === "loaded" ? wordedToolActionReview(read.review, t) : undefined;
  // An app action's question keeps its Allow / Cancel answers.
  const review = loaded
    ? answer
      ? { ...loaded, approveLabel: answer.approve }
      : loaded
    : fallback;
  // The composer bounds the strip by the space under the chat header,
  // keyboard included (see `SessionComposer`), rather than a share of the
  // window: a card is as tall as its review until it would not fit.
  if (collapsed && !framed) {
    return (
      <FoldedDecisionBar
        icon={approval.elicitation ? "message-circle-question" : "shield-check"}
        title={review.title}
        status={
          stacked
            ? t("native.timeline.decisions.waitingCount", { count: approvals.length })
            : approval.elicitation
              ? t("approvalSurface.serverAsks", { server: approval.elicitation.server })
              : (messages.status ?? t("toolActionReview.approvalNeeded"))
        }
        onExpand={() => setCollapsed(false)}
      />
    );
  }
  const asking = consentPending?.key === key ? consentPending : null;
  const access =
    review.accessNeeded && !accessAllowed(review.accessNeeded)
      ? { needed: review.accessNeeded, ...accessNeededWording(t, review.accessNeeded) }
      : undefined;
  // A frame shows a decision on its way itself; the provider's page it does not.
  const busy = framed
    ? asking !== null
    : Boolean(pending[key]) || Boolean(settled[key]) || bulk !== null;
  // A loaded review that offers a decision says whether Approve is offered
  // (only an account's owner may approve some actions). One read between
  // states offers none: the approval's own facts decide. A request without
  // recorded arguments keeps its Approve, as it always had here; only the
  // readable summary is unavailable.
  const reviewDecides =
    loaded !== undefined &&
    (loaded.availableActions.includes("approve") || loaded.availableActions.includes("reject"));
  const canApprove = reviewDecides
    ? loaded.availableActions.includes("approve")
    : fallback.availableActions.includes("approve") || approval.arguments === undefined || loading;
  // Details may already be open when a failed read is retried.
  const showDetails = review.detailsAvailable && details[approval.id] === true;
  const changes = review.changes ?? [];
  const otherFields = changes.length > 0 ? (review.otherFields ?? []) : [];
  // As on the web: open while some fields it sets show only as sent.
  const showSent = changes.length === 0 || (sentToggled[approval.id] ?? otherFields.length > 0);
  const payload = showDetails && showSent ? approvalArgumentsText(approval) : "";
  const approveLabel = loaded ? review.approveLabel : (answer?.approve ?? messages.approve);
  const rejectLabel = answer?.reject ?? messages.reject;
  const failure = failures[key];
  const answering =
    approval.elicitation && question
      ? (() => {
          const elicitation = approval.elicitation;
          const entry = answers[approval.id];
          const current =
            entry?.question === question
              ? entry
              : { question, draft: initialMcpQuestionDraft(elicitation), problem: null };
          return {
            elicitation,
            ...current,
            kind: mcpElicitationKind(elicitation),
            update: (draft: McpQuestionDraft, problem: string | null = null) =>
              setAnswers((all) => ({ ...all, [approval.id]: { question, draft, problem } })),
          };
        })()
      : null;
  const send = (edit: ToolReviewEdit | null) => {
    if (!answering) {
      // Without its review the card can't show the person's version, but it is kept,
      // and the agent's must never go out in its place.
      const version =
        edit?.resolve() ??
        (loaded ? { ok: true as const, edits: null } : versionToSend(approval.id, "approve"));
      if (!version.ok) {
        // Shown on the email's fields, which come with the review.
        if (!loaded) reviews.retry(approval.id);
        return;
      }
      return void decide(
        approval.id,
        "approve",
        undefined,
        key,
        access ? { needed: access.needed, consent: access.consent, approval } : undefined,
        version.edits ?? undefined,
      );
    }
    const resolved = mcpQuestionAnswer(answering.elicitation, answering.draft);
    if (!resolved.ok) return answering.update(answering.draft, resolved.problem);
    answering.update(answering.draft);
    void decide(
      approval.id,
      "approve",
      { content: resolved.content, elicitationRound: answering.elicitation.round },
      key,
    );
  };
  const header = (
    <View
      // A drag inside the scrolling review scrolls it; only a pinned
      // header folds the strip on a downward drag.
      {...(headerScrolls ? null : foldDrag)}
      style={{ gap: 4 }}
    >
      {/* The quiet status line, with the stack's pager and the fold at its end. */}
      <View
        style={{ flexDirection: "row", alignItems: "center", gap: 4, minHeight: framed ? 0 : 30 }}
      >
        <View style={{ flex: 1, minWidth: 0 }}>
          <DecisionMeta
            waiting
            numberOfLines={headerScrolls ? undefined : 1}
            parts={[
              answering
                ? t("approvalSurface.serverAsks", { server: answering.elicitation.server })
                : stacked
                  ? t("native.timeline.decisions.waitingCount", { count: approvals.length })
                  : (messages.status ?? t("toolActionReview.approvalNeeded")),
              review.accountLabel,
            ]}
          />
        </View>
        {stacked ? (
          <StackPager
            index={selectedIndex}
            count={approvals.length}
            onSelect={(index) => setSelectedId(approvals[index]!.id)}
          />
        ) : null}
        {framed ? null : <FoldButton onFold={fold} />}
      </View>
      {/* Grows like a heading, and a word too wide for the line makes it
          grow less instead of splitting. */}
      <WholeWordText
        accessibilityRole="header"
        maxFontSizeMultiplier={HEADING_MAX_FONT_SCALE}
        style={{
          ...fontStyle(theme, 600),
          fontSize: framed ? 20 : theme.size.md,
          lineHeight: framed ? 26 : 22,
          ...(framed ? { letterSpacing: -0.24 } : {}),
          color: c.fg,
        }}
      >
        {review.title}
      </WholeWordText>
    </View>
  );
  const bulkRow = bulk ? (
    <View
      accessibilityRole="progressbar"
      accessibilityState={{ busy: true }}
      style={{
        minHeight: 44,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 8,
      }}
    >
      <ActivityIndicator size="small" color={c["fg-muted"]} />
      <Text style={{ ...small, color: c["fg-muted"] }}>
        {t(
          bulk.decision === "approve"
            ? "approvalSurface.approvingIndexOfLength"
            : "approvalSurface.decliningIndexOfLength",
          { index: bulk.index + 1, length: bulk.length },
        )}
      </Text>
    </View>
  ) : stacked && (eligible.reject.length > 1 || offerApproveAll) ? (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {eligible.reject.length > 1 ? (
        <StackAction
          // As above: pressed for these actions, so it never decides others.
          key={`reject:${eligible.reject.map(keyOf).join(" ")}`}
          label={t("approvalSurface.declineAll")}
          disabled={busy}
          onPress={() => void decideAll("reject")}
        />
      ) : null}
      {offerApproveAll ? (
        <StackAction
          key={`approve:${eligible.approve.map(keyOf).join(" ")}`}
          label={t("approvalSurface.approveAll", { length: eligible.approve.length })}
          disabled={busy}
          onPress={() => void decideAll("approve")}
        />
      ) : null}
    </View>
  ) : null;
  const content = (edit: ToolReviewEdit | null) => (
    <>
      {headerScrolls ? header : null}
      {answering ? (
        <>
          <McpQuestionFields
            elicitation={answering.elicitation}
            draft={answering.draft}
            disabled={busy}
            onChange={(requestId, name, value) =>
              answering.update({
                ...answering.draft,
                [requestId]: { ...answering.draft[requestId], [name]: value },
              })
            }
          />
          {answering.problem ? (
            <Text accessibilityRole="alert" style={{ ...small, color: c["status-failed"] }}>
              {answering.problem}
            </Text>
          ) : null}
        </>
      ) : null}
      {read.status === "failed" ? (
        <View
          style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 4 }}
        >
          <Text accessibilityRole="alert" style={{ ...small, color: c["fg-muted"] }}>
            {t("native.timeline.decisions.summaryUnavailable")}{" "}
          </Text>
          <DecisionLink
            label={t("approvalSurface.tryAgain")}
            onPress={() => reviews.retry(approval.id)}
          />
        </View>
      ) : null}
      {answering ? null : (
        <NativeReviewContent review={review} edit={edit} busy={busy} canApprove={canApprove} />
      )}
      {/* An update's details lead with what it changes, as on the web;
              the values sent stay one tap away. */}
      {!edit?.editing && showDetails && changes.length > 0 ? (
        <View style={{ gap: 12 }}>
          {review.status === "pending" && review.changedSinceRequested ? (
            <View accessibilityRole="alert" style={{ gap: 2 }}>
              <Text style={{ ...body, ...fontStyle(theme, 500), color: c.fg }}>
                {t("toolActionReview.changedSinceRequested")}
              </Text>
              <Text style={{ ...small, color: c["fg-muted"] }}>
                {t("toolActionReview.changedSinceRequestedDetail")}
              </Text>
            </View>
          ) : null}
          <NativeReviewChanges changes={changes} />
          {otherFields.length > 0 ? (
            <Text style={{ ...small, color: c["fg-muted"] }}>
              {t("toolActionReview.alsoSets", { fields: otherFields.join(", ") })}
            </Text>
          ) : null}
          <View style={{ flexDirection: "row" }}>
            <DecisionLink
              label={
                showSent
                  ? t("toolActionReview.hideSentValues")
                  : t("toolActionReview.showSentValues")
              }
              onPress={() => setSentToggled((all) => ({ ...all, [approval.id]: !showSent }))}
            />
          </View>
        </View>
      ) : null}
      {showDetails && showSent && edit && !edit.editing && edit.changed.length > 0 ? (
        <Text style={{ ...small, color: c["fg-muted"] }}>
          {t("toolActionReview.edit.detailsAreOriginal")}
        </Text>
      ) : null}
      {!edit?.editing && showDetails && showSent ? (
        <View
          style={{
            padding: 12,
            borderRadius: theme.radius.md,
            borderWidth: 1,
            borderColor: c.border,
            backgroundColor: withAlpha(c.fg, 0.035),
          }}
        >
          <Text
            selectable
            style={{
              ...fontStyle(theme, 400, "mono"),
              fontSize: theme.size.sm,
              lineHeight: 20,
              color: c["fg-muted"],
            }}
          >
            {payload}
          </Text>
        </View>
      ) : null}
    </>
  );
  const accessLine =
    access && canApprove && !failure ? (
      // Said before the press: approving opens the provider's own page.
      <Text style={{ ...small, color: c["fg-muted"] }}>
        {onAllowAccess
          ? accessNeededNotice(t, { ...review, approveLabel }, access.needed, accessAllowedIn)
          : access.missingLine}
      </Text>
    ) : null;
  const failureLine = failure ? (
    // Pinned above the buttons, so it is seen with them.
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 4 }}>
      <Text accessibilityRole="alert" style={{ ...small, color: c["status-failed"] }}>
        {failure.access
          ? failure.message
          : t(
              failure.decision === "approve"
                ? "approvalSurface.couldntSendApproval"
                : "approvalSurface.couldntSendDecline",
              { error: failure.message },
            )}{" "}
      </Text>
      {failure.retry ? (
        <DecisionLink
          label={t("approvalSurface.tryAgain")}
          disabled={busy}
          onPress={failure.retry}
        />
      ) : null}
    </View>
  ) : null;
  const lead = (edit: ToolReviewEdit | null) =>
    loading ? (
      // The host's summary is on its way; Approve waits for it.
      <View
        accessibilityRole="progressbar"
        accessibilityLabel={t("approvalSurface.loadingActionDetails")}
        accessibilityState={{ busy: true }}
        style={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 36 }}
      >
        <ActivityIndicator size="small" color={c["fg-subtle"]} />
        <Text style={{ ...small, color: c["fg-subtle"] }}>
          {t("approvalSurface.loadingActionDetails")}
        </Text>
      </View>
    ) : review.detailsAvailable && !edit?.editing ? (
      // While editing, the room goes to the text.
      <DecisionLink
        label={showDetails ? t("approvalSurface.backToReview") : t("toolActionReview.details")}
        onPress={() =>
          setDetails((current) => ({
            ...current,
            [approval.id]: !showDetails,
          }))
        }
      />
    ) : null;
  // The quiet second yes under the buttons, and what it changes.
  const standing =
    standingApproval &&
    canApprove &&
    !answering &&
    !review.changedSinceRequested &&
    standingApproval.offered(approval)
      ? standingApproval
      : null;
  const standingChoice = standing ? (
    <View
      testID="approval-standing"
      style={{ gap: 2, borderTopWidth: 1, borderTopColor: c.border, paddingTop: 6, marginTop: 4 }}
    >
      <DecisionLink
        label={standing.label}
        standalone
        disabled={busy || loading}
        onPress={() =>
          void decide(approval.id, "approve", undefined, key, undefined, undefined, {
            by: standing,
            approval,
          })
        }
      />
      <Text style={{ ...small, color: c["fg-muted"] }}>{standing.description}</Text>
    </View>
  ) : null;
  const buttons = (edit: ToolReviewEdit | null) => (
    <DecisionActions
      pair
      style={{ marginTop: 4 }}
      primary={
        canApprove || answering ? (
          <DecisionButton
            kind="primary"
            label={
              asking
                ? // Half a phone wide: the provider's name only fits when read aloud.
                  t("timeline.toolPresentation.waiting")
                : !framed && settled[key] === "approve"
                  ? messages.approved
                  : answering
                    ? answering.kind === "form"
                      ? t("approvalSurface.sendAnswer")
                      : t("approvalSurface.allow")
                    : approveLabel
            }
            accessibilityLabel={
              asking
                ? t("messageTimeline.waitingForConsent", { consent: asking.consent })
                : undefined
            }
            busy={pending[key] === "approve"}
            disabled={busy || loading}
            onPress={() => send(edit)}
          />
        ) : undefined
      }
      middle={
        edit && !answering ? (
          <DecisionButton
            label={edit.editing ? t("toolActionReview.edit.done") : t("toolActionReview.edit")}
            disabled={busy}
            onPress={edit.editing ? edit.finish : edit.start}
          />
        ) : undefined
      }
      secondary={
        <DecisionButton
          label={
            !framed && settled[key] === "reject"
              ? messages.rejected
              : answering
                ? t("approvalSurface.decline")
                : rejectLabel
          }
          busy={pending[key] === "reject"}
          disabled={busy && !asking}
          onPress={() => void decide(approval.id, "reject", undefined, key)}
        />
      }
      lead={framed ? null : lead(edit)}
    />
  );
  // In a card that fills the screen, what is asked keeps the room where there is little.
  const standingScrolls = framed && !room.standing;
  const actions = (edit: ToolReviewEdit | null) =>
    standingChoice && !standingScrolls ? (
      <>
        {buttons(edit)}
        {framed ? (
          <View style={{ paddingBottom: 12, paddingHorizontal: 4, paddingTop: 8 }}>
            {standingChoice}
          </View>
        ) : (
          standingChoice
        )}
      </>
    ) : (
      buttons(edit)
    );
  // A press runs whatever its button does when the finger lifts. Drawing a new
  // card for a new request (another question or other arguments on the same
  // call) ends a press that began on the old one.
  const request = JSON.stringify([
    approval.id,
    approval.name,
    approval.arguments,
    approval.elicitation,
  ]);
  const card = (edit: ToolReviewEdit | null) => {
    if (framed) {
      const link = lead(edit);
      const editing = edit?.editing === true;
      // What the press does stays in sight, except where it would take the room of
      // what is asked or of the text being written.
      const pinned = room.note && !editing;
      return (
        <FramedDecision
          key={request}
          editing={editing}
          actions={
            <>
              {accessLine && pinned ? (
                <View style={{ paddingHorizontal: 4, paddingBottom: 12 }}>{accessLine}</View>
              ) : null}
              {actions(edit)}
            </>
          }
        >
          {content(edit)}
          {pinned ? null : accessLine}
          {failureLine}
          {link ? <View style={{ flexDirection: "row" }}>{link}</View> : null}
          {standingScrolls ? standingChoice : null}
        </FramedDecision>
      );
    }
    return (
      <DecisionCard key={request} accessibilityLabel={review.title} style={SHRINK}>
        <View style={{ padding: 16, paddingTop: 12, gap: 12, ...SHRINK }}>
          {headerScrolls ? null : header}
          {/* The title and the buttons stay pinned; a long review scrolls
              between them so the buttons are never pushed off screen. At
              accessibility sizes the title scrolls too. */}
          <ReviewBody editing={edit?.editing === true}>{content(edit)}</ReviewBody>
          {accessLine}
          {failureLine}
          {actions(edit)}
        </View>
      </DecisionCard>
    );
  };
  const shown = (
    <WithReviewEdit
      review={review}
      enabled={Boolean(onApproveEdited && loaded && !answering)}
      waiting={approvals.map((waiting) => waiting.id)}
    >
      {card}
    </WithReviewEdit>
  );
  if (framed) return shown;
  return (
    <StripFrame>
      {stacked ? (
        // Several waiting: two card edges peek out above the one on top.
        <View style={{ ...SHRINK, paddingTop: 8 }}>
          <StackEdges />
          {shown}
        </View>
      ) : (
        shown
      )}
      {bulkRow}
    </StripFrame>
  );
}
