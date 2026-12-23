import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { type ReactNode, memo, useContext, useLayoutEffect, useRef } from "react";
import { cn } from "../../lib/cn";
import { inertProps } from "../../lib/inert";
import { useOpenGeniText } from "../../messages/runtime";
import {
  type ActivityItem,
  ActivityRail,
  type AgentMessageItem,
  type AuthNeededItem,
  type RetainedArtifactLoader,
  type RetainedScreenshotLoader,
  type TimelineGroup,
  type ToolRegistry,
  TurnSummary,
  type TurnSummaryOptions,
  type TurnSummaryStatus,
  type UserMessageItem,
  type VideoArtifactPlaybackLoader,
  inheritFoldRestingState,
  useFoldMemory,
  useTurnSettleOpen,
} from "../../timeline";
import { ActivityNoteTextContext } from "../../timeline/activity-rail";
import { isAgentWorkHumanInput } from "../../timeline/agent-work-human-input";
import { EntranceAnimationProvider, useEntranceAnimation } from "../../timeline/entrance";
import { GenieLoadingOptionsContext } from "../../timeline/genie-loading";
import { timelineGroupContainsPresentedImage } from "../../timeline/presented-image";
import { RollingActivity } from "../../timeline/rolling-activity";
import { useStartupDetails } from "../../timeline/startup-preference";
import { TurnStepsLoader } from "../../timeline/turn-steps";
import {
  activityHasUnloadedSteps,
  clusterIsSettled,
  compactedLandmarkCount,
  durationBetween,
  flattenActivityItems,
  isPreparingWork,
  readableWorkDefaultOpen,
  readableWorkHasDetails,
  readableWorkIsEmpty,
  readableWorkShowsPreview,
  readableWorkStatus,
  turnGroupHasUnloadedSteps,
} from "../../timeline/work-presentation";
import type { AuthNeededRecoveryHandler } from "../auth-needed-row";
import {
  type UserMessageDisclosureContextValue,
  UserMessageDisclosureProvider,
} from "../user-message-body";
import { AgentSignalsContext, LiveNoteFoldContext, UnloadedStepTurnsContext } from "./contexts";
import {
  collectTurnCopyText,
  foldableActivityClusterCount,
  isAgentProgress,
  trailingAgentTextAfterTurn,
} from "./copy-text";
import { TimelineGroupRenderBoundary } from "./group-boundary";
import { timelineGroupContainsAuthNeeded, timelineGroupKey } from "./group-identity";
import { useLiveSettleFold } from "./live-folds";
import { TimelineRow } from "./row";
import { NestedSearchReveal } from "./search-reveal";
import { STATUS_ONLY_FACETS } from "./source";
import type { MessageTimelineProps } from "./types";

type TimelineGroupEntryProps = {
  groupKey: string;
  group: TimelineGroup;
  nextGroup?: TimelineGroup | undefined;
  startupDismissed: boolean;
  entranceEnabled: boolean;
  liveEntranceEnabled?: boolean | undefined;
  /**
   * Present for a live progress note: true while its turn's work disclosure is
   * open (the note then reads inside it), false while it reads here.
   */
  noteFolded?: boolean | undefined;
  context: TimelineGroupEntryContext;
};

export type TimelineGroupEntryContext = {
  userMessageDisclosureContext: UserMessageDisclosureContextValue;
  behavior: TimelineGroupBehaviorProps;
};

type TimelineGroupBehaviorProps = {
  renderMessageActions: MessageTimelineProps["renderMessageActions"];
  renderMessageText:
    | ((text: string, item: AgentMessageItem | UserMessageItem) => ReactNode)
    | undefined;
  onOpenSession: MessageTimelineProps["onOpenSession"];
  onMemoryClick: MessageTimelineProps["onMemoryClick"];
  onReconnect: MessageTimelineProps["onReconnect"];
  renderAuthNeeded: MessageTimelineProps["renderAuthNeeded"];
  resolveProviderLogo: MessageTimelineProps["resolveProviderLogo"];
  toolRegistry: ToolRegistry;
  loadRetainedScreenshot: MessageTimelineProps["loadRetainedScreenshot"];
  loadRetainedArtifact: MessageTimelineProps["loadRetainedArtifact"];
  loadVideoArtifactPlayback: MessageTimelineProps["loadVideoArtifactPlayback"];
  genieLoading: MessageTimelineProps["genieLoading"];
  turnSummary: MessageTimelineProps["turnSummary"];
};

/**
 * Keep the complete settled-row shell behind one shallow memo boundary. A
 * prepend still reconciles the keyed list, but render-equivalent suffix groups
 * skip their providers, error boundaries, disclosure wrappers, and row trees.
 */
export const TimelineGroupEntry = memo(function TimelineGroupEntry({
  groupKey,
  group,
  nextGroup,
  startupDismissed,
  entranceEnabled,
  liveEntranceEnabled,
  noteFolded,
  context,
}: TimelineGroupEntryProps) {
  const reducedMotion = useReducedMotion();
  const { behavior, userMessageDisclosureContext } = context;
  const contextCompactionCount =
    group.kind === "turn"
      ? (group.contextCompactionCount ?? 0)
      : group.kind === "activity" &&
          nextGroup?.kind === "item" &&
          nextGroup.item.kind === "context-compaction" &&
          nextGroup.item.phase === "compacted"
        ? 1
        : 0;
  const content = (
    <ActivityNoteTextContext.Provider value={behavior.renderMessageText ?? null}>
      <TimelineGroupView
        {...behavior}
        group={group}
        foldLiveCluster={isAgentProgress(nextGroup)}
        startupDismissed={startupDismissed}
        trailingAgentText={trailingAgentTextAfterTurn(group, nextGroup)}
        contextCompactionCount={contextCompactionCount > 0 ? contextCompactionCount : undefined}
      />
    </ActivityNoteTextContext.Provider>
  );
  return (
    <GenieLoadingOptionsContext.Provider value={behavior.genieLoading}>
      <div
        data-og-timeline-group-anchor=""
        data-og-group-key={groupKey}
        data-og-prompt={
          group.kind === "item" && group.item.kind === "user-message" ? "" : undefined
        }
        tabIndex={group.kind === "item" && group.item.kind === "user-message" ? -1 : undefined}
        // A live progress note reads inside its open work row instead; folded,
        // it takes no space and also gives back the list's gap-5 above it.
        data-og-live-note={noteFolded === undefined ? undefined : noteFolded ? "folded" : "shown"}
        data-og-live-note-id={
          noteFolded !== undefined && group.kind === "item" ? group.item.id : undefined
        }
        aria-hidden={noteFolded || undefined}
        {...inertProps(noteFolded)}
        className={
          noteFolded ? "-mt-5 h-0 overflow-hidden opacity-0 [overflow-anchor:none]" : undefined
        }
      >
        <EntranceAnimationProvider value={entranceEnabled} liveValue={liveEntranceEnabled}>
          <TimelineGroupRenderBoundary resetKeys={[group, behavior]}>
            <UserMessageDisclosureProvider value={userMessageDisclosureContext}>
              {/* Item groups never switch the preparation/content key. Keep their
                  DOM shell without mounting inert presence and motion lifecycles
                  for every historical message in a prepend. */}
              {group.kind === "item" ? (
                <div>{content}</div>
              ) : (
                <AnimatePresence initial={false}>
                  <motion.div
                    key={
                      !startupDismissed &&
                      group.kind === "activity" &&
                      !group.work &&
                      group.items.every(
                        (item) =>
                          item.kind === "startup-phase" ||
                          (item.kind === "reasoning" && !item.text.trim()),
                      )
                        ? "preparation"
                        : "content"
                    }
                    initial={false}
                    exit={{ opacity: 0, height: 0 }}
                    transition={{ duration: reducedMotion ? 0 : 0.2 }}
                  >
                    {content}
                  </motion.div>
                </AnimatePresence>
              )}
            </UserMessageDisclosureProvider>
          </TimelineGroupRenderBoundary>
        </EntranceAnimationProvider>
      </div>
    </GenieLoadingOptionsContext.Provider>
  );
});

// The full loaded window stays mounted, so settled history rows must be cheap
// on every commit: the stable-key projection reuses render-equivalent group
// objects, so memo skips them. Changed projection content receives a new group
// object, and behavior/callback changes are separate props, so ordinary
// streaming and host updates still invalidate immediately.
const TimelineGroupView = memo(function TimelineGroupView({
  group,
  renderMessageActions,
  renderMessageText,
  onOpenSession,
  onMemoryClick,
  onReconnect,
  renderAuthNeeded,
  resolveProviderLogo,
  toolRegistry,
  loadRetainedScreenshot,
  loadRetainedArtifact,
  loadVideoArtifactPlayback,
  turnSummary,
  insideTurn = false,
  nestClusterChips = false,
  foldLiveCluster = false,
  startupDismissed = false,
  trailingAgentText,
  contextCompactionCount,
}: {
  group: TimelineGroup;
  renderMessageActions?: ((item: AgentMessageItem | UserMessageItem) => ReactNode) | undefined;
  renderMessageText?:
    | ((text: string, item: AgentMessageItem | UserMessageItem) => ReactNode)
    | undefined;
  onOpenSession?: ((sessionId: string) => void) | undefined;
  onMemoryClick?: ((memoryId: string) => void) | undefined;
  onReconnect?: AuthNeededRecoveryHandler | undefined;
  /** Host-owned inline connection setup. Return undefined to use the default recovery card. */
  renderAuthNeeded?: ((item: AuthNeededItem) => ReactNode | undefined) | undefined;
  resolveProviderLogo?: ((providerDomain: string) => string | null | undefined) | undefined;
  toolRegistry: ToolRegistry;
  loadRetainedScreenshot?: RetainedScreenshotLoader | undefined;
  loadRetainedArtifact?: RetainedArtifactLoader | undefined;
  loadVideoArtifactPlayback?: VideoArtifactPlaybackLoader | undefined;
  turnSummary?: TurnSummaryOptions | undefined;
  /** A completed cluster of a still-RUNNING turn (not the live tail) folds
      behind a neutral chip — the one place activity without an outcome still
      folds, bounding the DOM of days-long autonomous turns. */
  foldLiveCluster?: boolean;
  startupDismissed?: boolean;
  /** Rendering inside an expanded turn group: the outer chip already owns the
      failure surface, so nested chips stay tinted but quiet (no repeated
      failure text, no auto-open) — one loud error, N calm sub-expands. */
  insideTurn?: boolean;
  /**
   * Parent turn has ≥2 foldable activity clusters. Only then do we wrap settled
   * clusters in nested chips — a single cluster under "N steps" is redundant.
   * During outer settle chrome, nested chips stay force-open (structure kept,
   * height stable) instead of flat-mapping to bare rails.
   */
  nestClusterChips?: boolean;
  /**
   * Final agent answer extracted as a sibling after a settled turn — folded
   * into "Copy turn" so the chip copies the whole assistant reply, not only
   * mid-turn narration still inside the fold.
   */
  trailingAgentText?: string | undefined;
  /** Secondary chip facet when this fold sits next to a compaction landmark. */
  contextCompactionCount?: number | undefined;
}) {
  const t = useOpenGeniText();
  const startupDetails = useStartupDetails();
  const enter = useEntranceAnimation();
  const settleChrome = useTurnSettleOpen();
  // Without agent signals a turn row is only its status ("Working · 8s").
  const agentSignals = useContext(AgentSignalsContext);
  const unloadedStepTurns = useContext(UnloadedStepTurnsContext);
  const rowFacets = agentSignals ? turnSummary?.facets : STATUS_ONLY_FACETS;
  const previousSingleActivity = useRef<ActivityItem | undefined>(undefined);
  useLayoutEffect(() => {
    const work =
      group.kind === "activity" ? group.items.filter((item) => item.kind !== "startup-phase") : [];
    previousSingleActivity.current = work.length === 1 ? work[0] : undefined;
  }, [group]);
  const foldMemory = useFoldMemory();
  const reportLiveFold = useContext(LiveNoteFoldContext);
  // Settled (or live-fold) activity clusters get a chip. Inside an expanded
  // turn that is the second layer — quiet nested chips under the outer turn
  // summary when contiguous activity naturally clusters (≥2 only).
  const containsPresentedImage = timelineGroupContainsPresentedImage(group);
  const hasRememberedImageFold =
    group.kind === "activity" && containsPresentedImage && foldMemory?.has(group.id);
  // Primary images stay visible through live narration and the turn wrap.
  // Manual collapse still belongs to TurnSummary's existing fold memory.
  const activityShouldFold =
    group.kind === "activity" &&
    !containsPresentedImage &&
    !!(group.outcome || (foldLiveCluster && clusterIsSettled(group)));
  // Latch live→folded so a top-level shell that was already mounted open can
  // start the settle beat without remounting bare rail → wrapper.
  const liveActivitySettle = useLiveSettleFold(activityShouldFold && !insideTurn);
  const turnDefaultOpen =
    !insideTurn &&
    group.kind === "turn" &&
    (group.outcome === "failed" ||
      timelineGroupContainsAuthNeeded(group) ||
      containsPresentedImage);
  // activity-* → turn-* remount: carry resting state so settleFold does not
  // re-open a chip the reader already watched collapse.
  if (group.kind === "turn" && foldMemory && !insideTurn) {
    inheritFoldRestingState(
      foldMemory,
      group.id,
      group.groups.flatMap((child) => (child.kind === "activity" ? [child.id] : [])),
    );
  }
  const settleFold =
    !turnSummary?.rolling &&
    (group.kind === "turn" ? !!(enter && !insideTurn && !turnDefaultOpen) : liveActivitySettle);
  switch (group.kind) {
    case "activity":
      if (group.work) {
        if (!agentSignals && readableWorkIsEmpty(group)) return null;
        const preparing = isPreparingWork(group, { startupDetails, startupDismissed });
        if (preparing) {
          // Preparation is primary, never hidden in an activity disclosure.
          // Keep work.startedAt unchanged for the handoff and settled duration.
          return (
            <ActivityRail
              items={group.items}
              startupActive
              bare
              toolRegistry={toolRegistry}
              onOpenSession={onOpenSession}
              onMemoryClick={onMemoryClick}
              loadRetainedScreenshot={loadRetainedScreenshot}
              loadRetainedArtifact={loadRetainedArtifact}
            />
          );
        }
        const workStatus = readableWorkStatus(t, { ...group, work: group.work });
        const status: TurnSummaryStatus =
          workStatus.kind === "working"
            ? {
                ...workStatus,
                preview:
                  agentSignals && readableWorkShowsPreview(group) ? (
                    <RollingActivity
                      items={group.items}
                      toolRegistry={toolRegistry}
                      showCount={false}
                    />
                  ) : undefined,
              }
            : workStatus.kind === "waiting"
              ? {
                  kind: "waiting",
                  label: workStatus.label,
                  waitingOn: workStatus.waitingOn,
                  since: workStatus.since,
                  // One quiet line under the row saying what the wait needs,
                  // kept visible when the work is expanded; never a second
                  // warning banner.
                  guidance: workStatus.detail ? (
                    <span
                      data-og-exchange-wait-detail=""
                      className="block text-og-sm text-og-fg-subtle"
                    >
                      {workStatus.detail}
                    </span>
                  ) : undefined,
                }
              : group.work.cycles?.summary
                ? {
                    ...workStatus,
                    // Folded quiet cycles say what the agent is waiting on.
                    preview: (
                      <p
                        data-og-cycles-summary=""
                        className="truncate text-og-sm text-og-fg-subtle"
                        title={group.work.cycles.summary}
                      >
                        {group.work.cycles.summary}
                      </p>
                    ),
                  }
                : workStatus;
        return (
          // Marks this work row for the live-note fold (list keys can be carried
          // over from an earlier row, so they are not the work id).
          <div className="contents" data-og-work-id={group.id}>
            <TurnSummary
              key="work"
              items={group.items}
              bare={insideTurn || undefined}
              status={status}
              // A wait before any visible work has nothing to reveal.
              expandable={readableWorkHasDetails(
                { ...group, work: group.work },
                { startupDetails },
              )}
              outcome={group.outcome}
              stopped={group.stopped === true}
              failureText={group.failureText}
              failureDetail={group.failureDetail}
              foldKey={group.id}
              defaultOpen={readableWorkDefaultOpen(group)}
              unloadedSteps={!!group.work.steps && group.work.steps.state !== "complete"}
              facets={rowFacets}
              renderLiveMark={turnSummary?.renderLiveMark}
              contextCompactionCount={compactedLandmarkCount(group.work.details)}
              onOpenStateChange={
                group.work.liveNoteIds?.length && reportLiveFold
                  ? (open) => reportLiveFold(group.id, open)
                  : undefined
              }
            >
              <TurnRailFrame compact>
                {group.work.steps ? (
                  <TurnStepsLoader
                    steps={group.work.steps}
                    autoLoad={!readableWorkDefaultOpen(group)}
                  />
                ) : null}
                {renderFoldedGroups(
                  group.work.details,
                  {
                    renderMessageActions,
                    renderMessageText,
                    onOpenSession,
                    onMemoryClick,
                    onReconnect,
                    renderAuthNeeded,
                    resolveProviderLogo,
                    toolRegistry,
                    loadRetainedScreenshot,
                    loadRetainedArtifact,
                    loadVideoArtifactPlayback,
                    turnSummary,
                  },
                  true,
                )}
              </TurnRailFrame>
            </TurnSummary>
          </div>
        );
      }
      // Preparation is one quiet surface, not a fold with eight technical steps.
      // A later turn of the same exchange keeps its status row instead.
      if (
        !startupDetails &&
        !insideTurn &&
        !group.outcome &&
        group.items.every(
          (item) =>
            item.kind === "startup-phase" || (item.kind === "reasoning" && !item.text.trim()),
        )
      ) {
        return (
          <ActivityRail
            items={group.items}
            startupActive={!startupDismissed && !foldLiveCluster}
            bare
            toolRegistry={toolRegistry}
            onOpenSession={onOpenSession}
            onMemoryClick={onMemoryClick}
            loadRetainedScreenshot={loadRetainedScreenshot}
            loadRetainedArtifact={loadRetainedArtifact}
          />
        );
      }
      if (
        turnSummary?.rolling &&
        insideTurn &&
        !startupDetails &&
        !hasRememberedImageFold &&
        group.items.filter((item) => item.kind !== "startup-phase").length === 1
      ) {
        return (
          <ActivityRail
            items={group.items}
            startupActive={false}
            bare
            toolRegistry={toolRegistry}
            onOpenSession={onOpenSession}
            onMemoryClick={onMemoryClick}
            loadRetainedScreenshot={loadRetainedScreenshot}
            loadRetainedArtifact={loadRetainedArtifact}
          />
        );
      }
      if (insideTurn) {
        // Nested chips whenever the parent has ≥2 clusters. During outer settle
        // chrome they stay force-open so structure is visible and height stays
        // stable through collapse — never flat-map to bare rails (that flash
        // was the "inner steps vanish then reappear nested" bug). Key flips
        // when chrome clears so they remount closed inside the already-hidden
        // parent (safe; mid-collapse remount of closed chips was the snap).
        // foldKey memory overrides the force-open: a cluster that already
        // settled closed pre-wrap was showing as a CHIP, so mounting it closed
        // is both the stable height and the honest state — force-opening it
        // was the "already-collapsed cluster auto-expands at the end" reopen.
        const visibleActivity = group.items.filter((item) => item.kind !== "startup-phase");
        const singleThought =
          !startupDetails &&
          visibleActivity.length === 1 &&
          visibleActivity[0]?.kind === "reasoning";
        // Untouched images stay primary output, but a reader-owned image fold
        // must keep its shell across a multi-cluster wrap. A bare rail would
        // bypass the remembered choice; retaining either state also lets the
        // reader reopen and close the same chip after settlement.
        const useNestedChip =
          nestClusterChips && (activityShouldFold || hasRememberedImageFold) && !singleThought;
        if (!useNestedChip) {
          return (
            <ActivityRail
              items={group.items}
              {...(startupDismissed ? { startupActive: false } : {})}
              onOpenSession={onOpenSession}
              onMemoryClick={onMemoryClick}
              toolRegistry={toolRegistry}
              loadRetainedScreenshot={loadRetainedScreenshot}
              loadRetainedArtifact={loadRetainedArtifact}
              bare
            />
          );
        }
        return (
          <TurnSummary
            key={settleChrome ? "settle" : "rest"}
            items={group.items}
            outcome={group.outcome}
            stopped={group.stopped === true}
            failureText={undefined}
            bare
            defaultOpen={settleChrome ? true : undefined}
            foldKey={group.id}
            facets={rowFacets}
            unloadedSteps={activityHasUnloadedSteps(group.items, unloadedStepTurns)}
            contextCompactionCount={contextCompactionCount}
          >
            <ActivityRail
              items={group.items}
              onOpenSession={onOpenSession}
              onMemoryClick={onMemoryClick}
              toolRegistry={toolRegistry}
              loadRetainedScreenshot={loadRetainedScreenshot}
              loadRetainedArtifact={loadRetainedArtifact}
              bare
            />
          </TurnSummary>
        );
      }
      // Always the same TurnSummary shell while live so mid-turn fold only
      // flips settleFold (collapse) instead of remounting bare rail → wrapper.
      return (
        <TurnSummary
          // Apply the primary-output default when a rolling activity first
          // produces an image; the stable foldKey still preserves user choices.
          key={containsPresentedImage ? "primary-image" : "activity"}
          items={group.items}
          outcome={group.outcome}
          stopped={group.stopped === true}
          failureText={group.failureText}
          failureDetail={group.failureDetail}
          defaultOpen={
            group.outcome === "failed" ||
            containsPresentedImage ||
            (!turnSummary?.rolling && !activityShouldFold)
              ? true
              : undefined
          }
          liveHeader={
            turnSummary?.rolling &&
            agentSignals &&
            !containsPresentedImage &&
            !group.outcome &&
            !foldLiveCluster ? (
              <RollingActivity
                items={group.items}
                toolRegistry={toolRegistry}
                previousItem={previousSingleActivity.current}
              />
            ) : undefined
          }
          foldKey={group.id}
          facets={rowFacets}
          settleFold={settleFold}
          unloadedSteps={activityHasUnloadedSteps(group.items, unloadedStepTurns)}
          contextCompactionCount={contextCompactionCount}
        >
          <FoldBody>
            <TurnRailFrame>
              <ActivityRail
                items={group.items}
                onOpenSession={onOpenSession}
                onMemoryClick={onMemoryClick}
                toolRegistry={toolRegistry}
                loadRetainedScreenshot={loadRetainedScreenshot}
                loadRetainedArtifact={loadRetainedArtifact}
                bare
              />
            </TurnRailFrame>
          </FoldBody>
        </TurnSummary>
      );
    case "turn": {
      const activityItems = flattenActivityItems(group.groups);
      if (
        !startupDetails &&
        group.outcome === "complete" &&
        group.groups.every(
          (child) =>
            child.kind === "activity" &&
            child.items.every(
              (item) => item.kind === "startup-phase" && item.status === "complete",
            ),
        )
      )
        return <ActivityRail items={activityItems} startupActive={false} bare />;
      const turnCopyText = collectTurnCopyText(group.groups, trailingAgentText);
      const body = renderFoldedGroups(group.groups, {
        renderMessageActions,
        renderMessageText,
        onOpenSession,
        onMemoryClick,
        onReconnect,
        renderAuthNeeded,
        resolveProviderLogo,
        toolRegistry,
        loadRetainedScreenshot,
        loadRetainedArtifact,
        loadVideoArtifactPlayback,
        turnSummary,
      });
      const durationMs = durationBetween(group.startedAt, group.endedAt);
      return (
        <TurnSummary
          items={activityItems}
          outcome={group.outcome}
          stopped={group.stopped === true}
          failureText={insideTurn ? undefined : group.failureText}
          failureDetail={insideTurn ? undefined : group.failureDetail}
          durationMs={durationMs}
          defaultOpen={turnDefaultOpen ? true : undefined}
          bare={insideTurn}
          foldKey={group.id}
          facets={rowFacets}
          settleFold={settleFold}
          copyText={insideTurn ? undefined : turnCopyText}
          unloadedSteps={turnGroupHasUnloadedSteps(group, unloadedStepTurns)}
          contextCompactionCount={contextCompactionCount ?? group.contextCompactionCount}
        >
          <FoldBody>
            {insideTurn ? (
              // A nested turn is already on an ancestor rail — its body just stacks
              // flush (the bare-node body already indents it), so no second rule.
              <div className="flex flex-col gap-4">{body}</div>
            ) : (
              <TurnRailFrame>{body}</TurnRailFrame>
            )}
          </FoldBody>
        </TurnSummary>
      );
    }
    case "item":
      return (
        <TimelineRow
          item={group.item}
          renderMessageActions={renderMessageActions}
          renderMessageText={renderMessageText}
          onReconnect={onReconnect}
          renderAuthNeeded={renderAuthNeeded}
          resolveProviderLogo={resolveProviderLogo}
          onOpenSession={onOpenSession}
          loadVideoArtifactPlayback={loadVideoArtifactPlayback}
        />
      );
  }
});

type FoldedGroupBehavior = {
  renderMessageActions?: ((item: AgentMessageItem | UserMessageItem) => ReactNode) | undefined;
  renderMessageText?:
    | ((text: string, item: AgentMessageItem | UserMessageItem) => ReactNode)
    | undefined;
  onOpenSession?: ((sessionId: string) => void) | undefined;
  onMemoryClick?: ((memoryId: string) => void) | undefined;
  onReconnect?: AuthNeededRecoveryHandler | undefined;
  renderAuthNeeded?: ((item: AuthNeededItem) => ReactNode | undefined) | undefined;
  resolveProviderLogo?: ((providerDomain: string) => string | null | undefined) | undefined;
  toolRegistry: ToolRegistry;
  loadRetainedScreenshot?: RetainedScreenshotLoader | undefined;
  loadRetainedArtifact?: RetainedArtifactLoader | undefined;
  loadVideoArtifactPlayback?: VideoArtifactPlaybackLoader | undefined;
  turnSummary?: TurnSummaryOptions | undefined;
};

/** Rows in a turn's work details that stack like tool steps, without a gap. */
function isWorkRow(group: TimelineGroup | undefined): boolean {
  return (
    group?.kind === "activity" || (group?.kind === "item" && isAgentWorkHumanInput(group.item))
  );
}

function renderFoldedGroups(
  groups: readonly TimelineGroup[],
  behavior: FoldedGroupBehavior,
  readableWork = false,
) {
  // Second-layer chips only when there are natural multi-cluster seams:
  // otherwise the outer turn chip alone is enough ("N steps" wrapping one
  // more "N steps" was the redundant double fold).
  const nestClusters = foldableActivityClusterCount(groups) >= 2;
  return groups.map((child, index) => (
    <TimelineGroupRenderBoundary
      key={timelineGroupKey(child)}
      resetKeys={[
        child,
        behavior.renderMessageActions,
        behavior.renderMessageText,
        behavior.onOpenSession,
        behavior.onMemoryClick,
        behavior.onReconnect,
        behavior.renderAuthNeeded,
        behavior.resolveProviderLogo,
        behavior.toolRegistry,
        behavior.loadRetainedScreenshot,
        behavior.loadRetainedArtifact,
        behavior.loadVideoArtifactPlayback,
        behavior.turnSummary,
      ]}
    >
      {readableWork ? (
        <div
          className={
            index > 0 && !(isWorkRow(child) && isWorkRow(groups[index - 1])) ? "mt-3" : undefined
          }
        >
          <NestedSearchReveal group={child}>
            <TimelineGroupView {...behavior} group={child} insideTurn startupDismissed />
          </NestedSearchReveal>
        </div>
      ) : (
        <TimelineGroupView {...behavior} group={child} insideTurn nestClusterChips={nestClusters} />
      )}
    </TimelineGroupRenderBoundary>
  ));
}

/**
 * Body under a turn/activity chip. Remount flashes are gated by the timeline
 * seen-activity-id map (not by killing entrance): FoldBody used to force
 * entrance off, which made every live tool pop with no fade.
 */
function FoldBody({ children }: { children: ReactNode }) {
  return <>{children}</>;
}

/** Stable left rule for turn/activity bodies — always present so settle wrap
    never inserts or removes the rail chrome. */
function TurnRailFrame({ children, compact = false }: { children: ReactNode; compact?: boolean }) {
  return (
    <div
      className={cn(
        "flex flex-col border-l-2 border-og-border pl-3 sm:pl-4",
        compact ? "gap-0.5" : "gap-4",
      )}
    >
      {children}
    </div>
  );
}
