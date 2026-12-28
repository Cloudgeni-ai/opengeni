import type { SessionEvent } from "@opengeni/sdk";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { latestReplyId } from "../../app/lib/latest-reply";
import type { OpenGeniText } from "../../messages/runtime";
import {
  type AgentMessageItem,
  type AuthNeededItem,
  type TimelineAnnotationSourceDescriptor,
  type TimelineItem,
  type TimelineLivePause,
  type TurnSummaryFacetConfiguration,
  type UserMessageItem,
  automationRunOutcomesOnly,
  buildTimeline,
  groupTimeline,
} from "../../timeline";
import { useTimelinePauses } from "../../timeline/use-timeline-pauses";
import { Markdown, type MarkdownInteractiveBlock } from "../markdown";
import type { TimelineAnchor } from "../timeline-anchor";
import { type TimelineSearchTarget, isTimelineSearchTarget } from "../timeline-search";
import type { TimelineSettlement } from "../timeline-settlement";
import { UserMessageBody } from "../user-message-body";

export const STATUS_ONLY_FACETS = { replace: [] } as const satisfies TurnSummaryFacetConfiguration;

/** The items to show, grouped, with a search match marked and newer pages requested. */
export function useTimelineSource({
  renderInteractiveBlock,
  searchTarget,
  events,
  items,
  pause,
  renderMessageText,
  shouldRenderAuthNeeded,
  turnSummary,
  loadingNewer,
  onLoadNewer,
  presentedFailureEventIds,
  t,
  showPurchasePrompts,
  formatError,
  agentSignals,
}: {
  renderInteractiveBlock: ((block: MarkdownInteractiveBlock) => ReactNode) | undefined;
  searchTarget: TimelineSearchTarget | null | undefined;
  events: SessionEvent[] | undefined;
  items: TimelineItem[] | undefined;
  pause: TimelineLivePause | null | undefined;
  renderMessageText:
    | ((
        text: string,
        item: AgentMessageItem | UserMessageItem,
        context: { searchTarget: TimelineSearchTarget | null },
      ) => ReactNode)
    | undefined;
  shouldRenderAuthNeeded: ((item: AuthNeededItem) => boolean) | undefined;
  turnSummary:
    | Readonly<{
        rolling?: boolean;
        facets?: TurnSummaryFacetConfiguration;
        renderLiveMark?:
          | ((
              state: Readonly<{
                kind: "paused" | "waiting" | "working";
                waitingOn?: "you" | undefined;
              }>,
            ) => ReactNode)
          | undefined;
      }>
    | undefined;
  loadingNewer: boolean;
  onLoadNewer: (() => unknown) | undefined;
  presentedFailureEventIds: readonly string[] | undefined;
  t: OpenGeniText;
  showPurchasePrompts: boolean;
  formatError: (error: unknown, defaultMessage?: string | undefined) => string;
  agentSignals: boolean;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const resolvedItems = useMemo(() => {
    const builtItems = items ?? buildTimeline(t, events ?? [], { showPurchasePrompts });
    // A person who never sees the agent's work reads an automation run as
    // its line and its answer only.
    const projectedItems = agentSignals ? builtItems : automationRunOutcomesOnly(builtItems);
    if (!shouldRenderAuthNeeded) {
      return projectedItems;
    }
    return projectedItems.filter(
      (item) => item.kind !== "auth-needed" || shouldRenderAuthNeeded(item),
    );
  }, [items, events, shouldRenderAuthNeeded, agentSignals, showPurchasePrompts, t]);
  const latestAgentMessageId = useMemo(() => latestReplyId(resolvedItems), [resolvedItems]);
  const searchItem = searchTarget
    ? resolvedItems.find((item) => isTimelineSearchTarget(item, searchTarget))
    : undefined;
  const searchRevealKey =
    searchItem && searchTarget
      ? JSON.stringify([
          searchItem.id,
          searchTarget.query,
          searchTarget.occurrence ?? 0,
          searchTarget.offset ?? null,
        ])
      : null;
  const searchTargetRef = useRef(searchTarget);
  searchTargetRef.current = searchTarget;
  const renderSearchableMessageText = useMemo(
    () =>
      renderMessageText
        ? (text: string, item: AgentMessageItem | UserMessageItem) =>
            renderMessageText(text, item, {
              searchTarget: searchItem?.id === item.id ? (searchTarget ?? null) : null,
            })
        : (text: string, item: AgentMessageItem | UserMessageItem) => {
            const body = (
              <Markdown
                searchTarget={searchItem?.id === item.id ? searchTarget : null}
                softLineBreaks
                streaming={item.kind === "agent-message" && item.streaming}
                renderInteractiveBlock={
                  item.kind === "agent-message" ? renderInteractiveBlock : undefined
                }
              >
                {text}
              </Markdown>
            );
            return item.kind === "user-message" ? (
              <UserMessageBody messageId={item.id} text={text}>
                {body}
              </UserMessageBody>
            ) : (
              body
            );
          },
    [renderInteractiveBlock, renderMessageText, searchItem?.id, searchTarget],
  );
  // Event-window identity is independent of projected rows (partial messages
  // can acquire a different first-delta id when older text arrives).
  const sourceItems = events ?? items;
  const olderBoundaryKey = sourceItems?.[0]?.id;
  const newerBoundaryKey = `${events?.[0]?.sessionId ?? ""}:${olderBoundaryKey ?? ""}`;
  const newerScopeRef = useRef(newerBoundaryKey);
  newerScopeRef.current = newerBoundaryKey;
  const newerAttemptRef = useRef<{ pending: boolean } | null>(null);
  const newerRetryButtonRef = useRef<HTMLButtonElement | null>(null);
  const [newerRetryPending, setNewerRetryPending] = useState(false);
  const [newerFailure, setNewerFailure] = useState<{ key: string; message: string } | null>(null);
  useEffect(() => {
    newerScopeRef.current = newerBoundaryKey;
    newerAttemptRef.current = null;
    setNewerFailure(null);
    setNewerRetryPending(false);
    return () => {
      newerScopeRef.current = "";
      newerAttemptRef.current = null;
    };
  }, [newerBoundaryKey]);
  const requestNewer = useCallback(
    (explicitRetry = false) => {
      if (
        newerScopeRef.current !== newerBoundaryKey ||
        !onLoadNewer ||
        loadingNewer ||
        (newerAttemptRef.current && (!explicitRetry || newerAttemptRef.current.pending))
      ) {
        return;
      }
      const attempt = { pending: true };
      newerAttemptRef.current = attempt;
      if (explicitRetry) setNewerRetryPending(true);
      const isCurrent = () =>
        newerAttemptRef.current === attempt && newerScopeRef.current === newerBoundaryKey;
      // Both synchronous host errors and rejected promises belong to this
      // boundary. Retain the failed attempt so observers cannot hot-retry it.
      void Promise.resolve()
        .then(() => (isCurrent() ? onLoadNewer() : undefined))
        .then(
          () => {
            if (!isCurrent()) return;
            newerAttemptRef.current = null;
            // The successful page removes the recovery control. Return focus
            // to the reading surface without moving the reader's viewport.
            if (document.activeElement === newerRetryButtonRef.current) {
              scrollRef.current?.focus({ preventScroll: true });
            }
            setNewerFailure(null);
            setNewerRetryPending(false);
          },
          (reason: unknown) => {
            if (!isCurrent()) return;
            attempt.pending = false;
            setNewerRetryPending(false);
            setNewerFailure({
              key: newerBoundaryKey,
              message: formatError(reason),
            });
          },
        );
    },
    [onLoadNewer, loadingNewer, newerBoundaryKey, formatError],
  );
  const previousSourceIdsRef = useRef(new Set<string>());
  const previousSourceBoundaryRef = useRef<string | undefined>(undefined);
  const readingAnchorRef = useRef<TimelineAnchor | null>(null);
  const settlementRef = useRef<TimelineSettlement | null>(null);
  const settlementAnimationRef = useRef<Animation | null>(null);
  const stopSettlement = useCallback(() => {
    settlementAnimationRef.current?.cancel();
    settlementAnimationRef.current = null;
  }, []);
  const olderPageBudgetRef = useRef(0);
  const [olderDemand, setOlderDemand] = useState(0);
  const readableTurns = turnSummary?.rolling === true;
  const pauses = useTimelinePauses(events, pause, readableTurns);
  // By value: hosts may pass a fresh array on every render.
  const presentedFailureKey = presentedFailureEventIds?.join("\n") ?? "";
  const projectedGroups = useMemo(
    () =>
      groupTimeline(t, resolvedItems, {
        readableTurns,
        pauses,
        presentedFailureEventIds: presentedFailureKey ? presentedFailureKey.split("\n") : undefined,
      }),
    [resolvedItems, readableTurns, pauses, presentedFailureKey, t],
  );
  // A new timeline revision (including session/turn replacement) owns layout.
  // Never leave an old decorative transform running on its retained rows.
  useLayoutEffect(() => stopSettlement, [projectedGroups, stopSettlement]);
  const annotationSources = useMemo(() => {
    const sources = new Map<string, TimelineAnnotationSourceDescriptor>();
    for (const item of resolvedItems) {
      if (
        (item.kind === "user-message" ||
          item.kind === "agent-message" ||
          item.kind === "tool-call") &&
        item.annotationSource
      ) {
        sources.set(item.annotationSource.eventId, item.annotationSource);
      }
    }
    return sources;
  }, [resolvedItems]);

  return {
    scrollRef,
    resolvedItems,
    latestAgentMessageId,
    searchItem,
    searchRevealKey,
    searchTargetRef,
    renderSearchableMessageText,
    sourceItems,
    olderBoundaryKey,
    newerBoundaryKey,
    newerRetryButtonRef,
    newerRetryPending,
    newerFailure,
    requestNewer,
    previousSourceIdsRef,
    previousSourceBoundaryRef,
    readingAnchorRef,
    settlementRef,
    settlementAnimationRef,
    stopSettlement,
    olderPageBudgetRef,
    olderDemand,
    setOlderDemand,
    readableTurns,
    projectedGroups,
    annotationSources,
  };
}

export type TimelineSource = ReturnType<typeof useTimelineSource>;
