import { useOpenGeniText } from "@opengeni/react/messages";
import type {
  AgentMessageItem,
  AuthNeededItem,
  TimelineGroup,
  TimelineItem,
  UserMessageItem,
} from "@opengeni/react/session";
import {
  SESSION_STATUS_PRESENTATION,
  type TurnSummaryFacetConfiguration,
  type TurnSummaryLiveMarkState,
  activityHasUnloadedSteps,
  compactedLandmarkCount,
  durationBetween,
  flattenActivityItems,
  formatRelativeTime,
  isAgentWorkHumanInput,
  isAutomationRunBatch,
  isPreparingWork,
  readableWorkDefaultOpen,
  readableWorkIsEmpty,
  readableWorkShowsPreview,
  readableWorkStatus,
  sessionStatusItemDisplayStatus,
  timelineGroupContainsPresentedImage,
  turnGroupHasUnloadedSteps,
} from "@opengeni/react/timeline-model";
import type { ReactNode } from "react";
import { View } from "react-native";
import type { AnnotationReveal } from "../annotations";
import { NativeAuthNeededRow } from "../in-chat-connect";
import { LabelText } from "../label-text";
import {
  NativeCompactionRow,
  NativeGoalRow,
  NativeMachineInputBatchRow,
  NativeWorkerCompletionRow,
} from "../landmarks";
import { fontStyle, useNativeTimelineTheme } from "../theme";
import {
  ActivityRail,
  type NativeTurnStatus,
  type PreparingProps,
  RollingActivity,
  TurnRailFrame,
  TurnSummary,
} from "../turn";
import { TurnStepsLoader } from "../turn-steps";
import { AgentMessageRow, AgentWorkHumanInputRow, HumanInputRow } from "./agent-messages";
import { AutomationRunRow, NoticeRow, SeparatorRow } from "./notices";
import type { NativeMarkdownRenderer } from "./types";
import { UserMessageRow } from "./user-messages";

export const STATUS_ONLY_FACETS: TurnSummaryFacetConfiguration = { replace: [] };

export type GroupContext = {
  turnsWithOutput: ReadonlySet<string>;
  /** Turns whose steps are not all loaded, for `TurnSummaryContext.unloadedSteps`. */
  unloadedStepTurns: ReadonlySet<string>;
  facets?: TurnSummaryFacetConfiguration | undefined;
  agentSignals: boolean;
  renderLiveMark?: ((state: TurnSummaryLiveMarkState) => ReactNode) | undefined;
  renderMarkdown?: NativeMarkdownRenderer | undefined;
  renderPreparing?: ((props: PreparingProps) => ReactNode) | undefined;
  renderMessageActions?: ((item: AgentMessageItem | UserMessageItem) => ReactNode) | undefined;
  renderUserAttachments?: ((item: UserMessageItem) => ReactNode) | undefined;
  renderAuthNeeded?: ((item: AuthNeededItem) => ReactNode) | undefined;
  onCopy?: ((text: string) => void) | undefined;
  /** A live work row reports its open state, so its progress notes above fold. */
  reportLiveFold?: ((workId: string, open: boolean) => void) | undefined;
  onRevealAnnotation?: AnnotationReveal | undefined;
  /** The reply whose actions row always shows; other messages reveal theirs on tap. */
  latestReplyId?: string | undefined;
  /** With VoiceOver or TalkBack on, every actions row shows and taps don't toggle. */
  screenReader?: boolean | undefined;
};

/** A wait's one quiet secondary line under its work row. */
function WaitDetail({ text }: { text: string }) {
  const theme = useNativeTimelineTheme();
  return (
    <LabelText
      lines={2}
      style={{ ...fontStyle(theme), fontSize: theme.size.sm, color: theme.colors["fg-subtle"] }}
    >
      {text}
    </LabelText>
  );
}

export function groupKey(group: TimelineGroup): string {
  switch (group.kind) {
    case "item":
      return group.item.kind === "user-message" && group.item.reconciliationKey
        ? `user-${group.item.reconciliationKey}`
        : group.item.id;
    default:
      return group.id;
  }
}

export function TimelineGroupView({
  group,
  context,
  insideTurn = false,
}: {
  group: TimelineGroup;
  context: GroupContext;
  insideTurn?: boolean;
}) {
  const t = useOpenGeniText();
  switch (group.kind) {
    case "activity": {
      const startupDismissed =
        insideTurn ||
        group.items.some((item) => item.turnId && context.turnsWithOutput.has(item.turnId));
      // Startup decoration leaves once the reply has output. A turn read back
      // from history holds only its startup phases until its steps are read,
      // so steps not loaded yet keep its work row: they are work the reader
      // can open, not startup.
      if (
        !insideTurn &&
        startupDismissed &&
        !(group.work?.steps && group.work.steps.state !== "complete") &&
        group.items.every(
          (item) =>
            item.kind === "startup-phase" &&
            item.status !== "failed" &&
            item.status !== "cancelled",
        )
      )
        return null;
      if (group.work) {
        if (!context.agentSignals && readableWorkIsEmpty(group)) return null;
        if (isPreparingWork(group, { startupDetails: false, startupDismissed })) {
          return (
            <ActivityRail
              items={group.items}
              startupActive
              renderPreparing={context.renderPreparing}
            />
          );
        }
        const base = readableWorkStatus(t, { ...group, work: group.work });
        const status: NativeTurnStatus =
          base.kind === "working"
            ? {
                kind: "working",
                since: base.since,
                label: base.label,
                preview:
                  context.agentSignals && readableWorkShowsPreview(group) ? (
                    <RollingActivity items={group.items} showCount={false} />
                  ) : undefined,
              }
            : base.kind === "waiting"
              ? {
                  kind: "waiting",
                  since: base.since,
                  label: base.label,
                  waitingOn: base.waitingOn,
                  preview: base.detail ? <WaitDetail text={base.detail} /> : undefined,
                }
              : base.kind === "paused"
                ? { kind: "paused", durationMs: base.durationMs, label: base.label }
                : { kind: "worked", durationMs: base.durationMs, label: base.label };
        return (
          <TurnSummary
            items={group.items}
            status={status}
            renderLiveMark={context.renderLiveMark}
            outcome={group.outcome}
            failureText={group.failureText}
            foldKey={group.id}
            defaultOpen={readableWorkDefaultOpen(group)}
            unloadedSteps={!!group.work.steps && group.work.steps.state !== "complete"}
            facets={context.facets}
            contextCompactionCount={compactedLandmarkCount(group.work.details)}
            onOpenStateChange={
              // Always wired at the top level: a row opened before its first
              // note arrives must still fold that note when it does.
              !insideTurn && context.reportLiveFold
                ? (open) => context.reportLiveFold?.(group.id, open)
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
              <FoldedGroups groups={group.work.details} context={context} />
            </TurnRailFrame>
          </TurnSummary>
        );
      }
      const preparationOnly =
        !insideTurn &&
        !group.outcome &&
        group.items.every(
          (item) =>
            item.kind === "startup-phase" || (item.kind === "reasoning" && !item.text.trim()),
        );
      if (preparationOnly) {
        return (
          <ActivityRail
            items={group.items}
            startupActive={startupDismissed ? false : undefined}
            renderPreparing={context.renderPreparing}
          />
        );
      }
      if (insideTurn) {
        return <ActivityRail items={group.items} startupActive={false} />;
      }
      const image = timelineGroupContainsPresentedImage(group);
      return (
        <TurnSummary
          items={group.items}
          outcome={group.outcome}
          failureText={group.failureText}
          defaultOpen={group.outcome === "failed" || image ? true : undefined}
          liveHeader={
            context.agentSignals && !image && !group.outcome ? (
              <RollingActivity items={group.items} />
            ) : undefined
          }
          foldKey={group.id}
          facets={context.facets}
          unloadedSteps={activityHasUnloadedSteps(group.items, context.unloadedStepTurns)}
        >
          <TurnRailFrame>
            <ActivityRail items={group.items} startupActive={false} />
          </TurnRailFrame>
        </TurnSummary>
      );
    }
    case "turn": {
      const activityItems = flattenActivityItems(group.groups);
      const image = timelineGroupContainsPresentedImage(group);
      return (
        <TurnSummary
          items={activityItems}
          outcome={group.outcome}
          failureText={insideTurn ? undefined : group.failureText}
          durationMs={durationBetween(group.startedAt, group.endedAt)}
          defaultOpen={!insideTurn && (group.outcome === "failed" || image) ? true : undefined}
          bare={insideTurn}
          foldKey={group.id}
          facets={context.facets}
          unloadedSteps={turnGroupHasUnloadedSteps(group, context.unloadedStepTurns)}
          contextCompactionCount={group.contextCompactionCount}
        >
          {insideTurn ? (
            <View style={{ gap: 16 }}>
              <FoldedGroups groups={group.groups} context={context} />
            </View>
          ) : (
            <TurnRailFrame>
              <FoldedGroups groups={group.groups} context={context} />
            </TurnRailFrame>
          )}
        </TurnSummary>
      );
    }
    case "item":
      return <TimelineRow item={group.item} context={context} />;
  }
}

/** Rows in a turn's work details that stack like tool steps, without a gap. */
function isWorkRow(group: TimelineGroup | undefined): boolean {
  return (
    group?.kind === "activity" || (group?.kind === "item" && isAgentWorkHumanInput(group.item))
  );
}

function FoldedGroups({
  groups,
  context,
}: {
  groups: readonly TimelineGroup[];
  context: GroupContext;
}) {
  return (
    <>
      {groups.map((child, index) => (
        <View
          key={groupKey(child)}
          style={
            index > 0 && !(isWorkRow(child) && isWorkRow(groups[index - 1]))
              ? { marginTop: 12 }
              : undefined
          }
        >
          <TimelineGroupView group={child} context={context} insideTurn />
        </View>
      ))}
    </>
  );
}

function TimelineRow({ item, context }: { item: TimelineItem; context: GroupContext }) {
  const theme = useNativeTimelineTheme();
  const t = useOpenGeniText();
  switch (item.kind) {
    case "user-message":
      return <UserMessageRow item={item} context={context} />;
    case "agent-message":
      return <AgentMessageRow item={item} context={context} />;
    case "human-input":
      return isAgentWorkHumanInput(item) ? (
        <AgentWorkHumanInputRow item={item} />
      ) : (
        <HumanInputRow
          item={item}
          onCopy={context.onCopy}
          renderMarkdown={context.renderMarkdown}
        />
      );
    case "session-status": {
      const meta = SESSION_STATUS_PRESENTATION(t)[sessionStatusItemDisplayStatus(item)];
      return (
        <SeparatorRow
          dot={item.resolvedAt ? undefined : theme.colors[`status-${meta.tone}`]}
          text={`${item.resolvedAt ? t("messageTimeline.workResumed") : meta.label.toLowerCase()} · ${formatRelativeTime(t, item.resolvedAt ?? item.occurredAt)}`}
        />
      );
    }
    case "context-compaction":
      return <NativeCompactionRow item={item} />;
    case "notice":
      return <NoticeRow item={item} />;
    case "goal":
      return <NativeGoalRow item={item} />;
    case "worker-completion":
      return <NativeWorkerCompletionRow item={item} />;
    case "auth-needed":
      // An agent's connect request becomes a card the person can finish
      // here; anything else (a lapsed account, unavailable tools) is a row.
      return context.renderAuthNeeded?.(item) ?? <NativeAuthNeededRow item={item} />;
    case "machine-input-batch":
      // An automation that acted here says what happened in one line; other
      // updates (agents' messages and results, waits ending) open as named rows.
      return isAutomationRunBatch(item.members) ? (
        <AutomationRunRow item={item} />
      ) : (
        <NativeMachineInputBatchRow item={item} />
      );
    default:
      return null;
  }
}
