import { useOpenGeniText } from "@opengeni/react/messages";
import type {
  ActivityItem,
  TimelineGroup,
  TimelineItem,
  ToolCallItem,
} from "@opengeni/react/session";
import {
  type SessionDisplayStatus,
  isAgentWorkHumanInput,
  isStaticToolRow,
  sandboxCommandExitCode,
  sessionStatusItemDisplayStatus,
  stringifyPayload,
} from "@opengeni/react/timeline-model";
import { type ReactNode, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { useOpenNativeLink } from "../links";
import type { OpenGeniNativeLabels, OpenGeniNativeTheme } from "../presentation";
import { LabelText } from "../timeline/label-text";
import { NativeToolCallRowProvider, useNativeToolRowsHere } from "../timeline/tool-rows";
import { TEXT_CONTROL_SLOP } from "../timeline/touch-target";
import {
  boundedJson,
  formatNativeRelativeTime,
  nativeActivityPresentation,
  nativeContextCompactionPhaseLabel,
  nativeFleetDecisionSummary,
  nativeGoalActionLabel,
  nativeHumanInputSummary,
  nativeKnowledgeOutcomeLabel,
  nativeMemoryActionLabel,
  nativeSessionStatusLabel,
  nativeTimelineStatusLabel,
  timelineAccessibilityLabel,
} from "../view-model";
import { TurnStepsAction } from "./composer";
import { styles } from "./styles";
import type { NativeMessageRenderer, NativeToolRenderer, NativeTurnSummaryRenderer } from "./types";

export function timelineGroupKey(group: TimelineGroup): string {
  return group.kind === "item" ? `item-${group.item.id}` : group.id;
}

export function TimelineGroupRow({
  group,
  labels,
  renderMessage,
  renderTool,
  summarizeTurn,
  theme,
}: {
  group: TimelineGroup;
  labels: OpenGeniNativeLabels;
  renderMessage?: NativeMessageRenderer | undefined;
  renderTool?: NativeToolRenderer | undefined;
  summarizeTurn?: NativeTurnSummaryRenderer | undefined;
  theme: OpenGeniNativeTheme;
}) {
  switch (group.kind) {
    case "item":
      return (
        <TimelineRow
          item={group.item}
          labels={labels}
          renderMessage={renderMessage}
          renderTool={renderTool}
          theme={theme}
        />
      );
    case "activity":
      return (
        <ActivityRail
          items={group.items}
          labels={labels}
          renderMessage={renderMessage}
          renderTool={renderTool}
          theme={theme}
        />
      );
    case "turn":
      return (
        <SettledTurn
          group={group}
          labels={labels}
          renderMessage={renderMessage}
          renderTool={renderTool}
          summarizeTurn={summarizeTurn}
          theme={theme}
        />
      );
  }
}

function SettledTurn({
  group,
  labels,
  renderMessage,
  renderTool,
  summarizeTurn,
  theme,
}: {
  group: Extract<TimelineGroup, { kind: "turn" }>;
  labels: OpenGeniNativeLabels;
  renderMessage?: NativeMessageRenderer | undefined;
  renderTool?: NativeToolRenderer | undefined;
  summarizeTurn?: NativeTurnSummaryRenderer | undefined;
  theme: OpenGeniNativeTheme;
}) {
  const [open, setOpen] = useState(group.outcome === "failed");
  const items = useMemo(() => collectTurnActivityItems(group.groups), [group.groups]);
  const durationMs = turnDurationMs(group.startedAt, group.endedAt);
  const summary = summarizeTurn?.({
    items,
    toolCalls: items.filter((item): item is ToolCallItem => item.kind === "tool-call"),
    outcome: group.outcome,
    failureText: group.failureText,
    durationMs,
    settled: items.every((item) => !activityItemRunning(item)),
    contextCompactionCount: group.contextCompactionCount ?? 0,
  }) ?? {
    content: `${labels.activity} · ${items.length}`,
    accessibilityLabel: `${labels.activity}, ${items.length}`,
  };
  return (
    <View style={styles.turnGroup}>
      <Pressable
        accessibilityLabel={summary.accessibilityLabel ?? summary.content}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((current) => !current)}
        style={({ pressed }) => [
          styles.turnSummary,
          {
            backgroundColor:
              group.outcome === "failed" ? theme.colors.dangerSurface : theme.colors.elevated,
            borderColor: group.outcome === "failed" ? theme.colors.danger : theme.colors.border,
            opacity: pressed ? 0.72 : 1,
          },
        ]}
      >
        <Text style={[styles.turnChevron, { color: theme.colors.mutedText }]}>
          {open ? "⌄" : "›"}
        </Text>
        <Text
          accessibilityElementsHidden
          importantForAccessibility="no"
          style={[
            styles.turnOutcome,
            {
              color:
                group.outcome === "failed"
                  ? theme.colors.danger
                  : group.outcome === "complete"
                    ? theme.colors.success
                    : theme.colors.mutedText,
            },
          ]}
        >
          {group.outcome === "complete" ? "✓" : group.outcome === "failed" ? "!" : "–"}
        </Text>
        <LabelText
          style={[
            styles.turnSummaryText,
            {
              color: group.outcome === "failed" ? theme.colors.danger : theme.colors.secondaryText,
            },
          ]}
        >
          {summary.content}
        </LabelText>
        {summary.duration ? (
          <Text style={[styles.turnDuration, { color: theme.colors.mutedText }]}>
            {summary.duration}
          </Text>
        ) : null}
      </Pressable>
      {open ? (
        <View style={[styles.turnRail, { borderLeftColor: theme.colors.border }]}>
          {group.groups.map((child) => (
            <TimelineGroupRow
              group={child}
              key={timelineGroupKey(child)}
              labels={labels}
              renderMessage={renderMessage}
              renderTool={renderTool}
              summarizeTurn={summarizeTurn}
              theme={theme}
            />
          ))}
          {group.failureText ? (
            <Text style={[styles.secondaryText, { color: theme.colors.danger }]}>
              {group.failureText}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function collectTurnActivityItems(groups: readonly TimelineGroup[]): ActivityItem[] {
  return groups.flatMap((group): ActivityItem[] => {
    switch (group.kind) {
      case "activity":
        return group.items;
      case "turn":
        return collectTurnActivityItems(group.groups);
      case "item":
        return isActivityItem(group.item) ? [group.item] : [];
    }
  });
}

function isActivityItem(item: TimelineItem): item is ActivityItem {
  return (
    (item.kind === "agent-message" && item.phase === "commentary") ||
    item.kind === "reasoning" ||
    item.kind === "tool-call" ||
    item.kind === "worker" ||
    item.kind === "sandbox" ||
    item.kind === "memory" ||
    item.kind === "fleet-decision"
  );
}

function activityItemRunning(item: ActivityItem): boolean {
  return (
    ((item.kind === "reasoning" || item.kind === "agent-message") && item.streaming) ||
    ((item.kind === "tool-call" || item.kind === "worker" || item.kind === "sandbox") &&
      item.status === "running")
  );
}

function turnDurationMs(startedAt: string, endedAt: string): number | undefined {
  const start = Date.parse(startedAt);
  const end = Date.parse(endedAt);
  return Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : undefined;
}

function ActivityRail({
  items,
  labels,
  renderMessage,
  renderTool,
  theme,
}: {
  items: ActivityItem[];
  labels: OpenGeniNativeLabels;
  renderMessage?: NativeMessageRenderer | undefined;
  renderTool?: NativeToolRenderer | undefined;
  theme: OpenGeniNativeTheme;
}) {
  return (
    <View style={[styles.activityRail, { borderLeftColor: theme.colors.border }]}>
      {items.map((item) => (
        <TimelineRow
          compactActivity
          item={item}
          key={item.id}
          labels={labels}
          renderMessage={renderMessage}
          renderTool={renderTool}
          theme={theme}
        />
      ))}
    </View>
  );
}

function TimelineRow({
  compactActivity = false,
  item,
  labels,
  renderMessage,
  renderTool,
  theme,
}: {
  compactActivity?: boolean | undefined;
  item: TimelineItem;
  labels: OpenGeniNativeLabels;
  renderMessage?: NativeMessageRenderer | undefined;
  renderTool?: NativeToolRenderer | undefined;
  theme: OpenGeniNativeTheme;
}) {
  if (item.kind === "turn-steps") return <TurnStepsAction item={item} theme={theme} />;
  if (item.kind === "tool-call") {
    return (
      <SessionToolCallRow
        compact={compactActivity}
        item={item}
        labels={labels}
        renderTool={renderTool}
        theme={theme}
      />
    );
  }

  if (item.kind === "user-message" || item.kind === "agent-message") {
    const user = item.kind === "user-message";
    const role = user ? "user" : "assistant";
    return (
      <View
        accessible
        accessibilityLabel={timelineAccessibilityLabel(item, labels)}
        style={[styles.messageRow, user ? styles.userMessageRow : styles.agentMessageRow]}
      >
        <View
          style={[
            styles.messageBubble,
            user ? styles.userMessageBubble : styles.agentMessage,
            {
              backgroundColor: user ? theme.colors.userBubble : "transparent",
              borderColor: user ? theme.colors.border : "transparent",
            },
          ]}
        >
          {renderMessage ? (
            renderMessage(item.text, role, { theme })
          ) : (
            <Text
              selectable
              style={[
                styles.messageText,
                { color: user ? theme.colors.userBubbleText : theme.colors.text },
              ]}
            >
              {item.text}
            </Text>
          )}
          {item.kind === "agent-message" && item.streaming ? (
            <ActivityIndicator color={theme.colors.accent} size="small" />
          ) : null}
        </View>
      </View>
    );
  }

  if (item.kind === "reasoning") {
    if (compactActivity) {
      return (
        <ReasoningDisclosure
          item={item}
          labels={labels}
          renderMessage={renderMessage}
          theme={theme}
        />
      );
    }
    return (
      <TimelineCard item={item} labels={labels} theme={theme} title={labels.reasoning}>
        {renderMessage ? (
          renderMessage(item.text, "reasoning", { theme })
        ) : (
          <Text selectable style={[styles.secondaryText, { color: theme.colors.secondaryText }]}>
            {item.text}
          </Text>
        )}
      </TimelineCard>
    );
  }

  if (item.kind === "notice") {
    return <NoticeRow item={item} labels={labels} theme={theme} />;
  }

  if (item.kind === "session-status") {
    return <SessionStatusRow item={item} labels={labels} theme={theme} />;
  }

  if (isActivityItem(item)) {
    return (
      <NativeActivityDisclosure
        compact={compactActivity}
        item={item}
        labels={labels}
        theme={theme}
      />
    );
  }

  const title = timelineTitle(item, labels);
  const detail = timelineSummary(item, labels);
  // A question an agent or the system answered is agent work: a quiet step,
  // never a conversation card.
  if (compactActivity || isAgentWorkHumanInput(item)) {
    return (
      <View
        accessible
        accessibilityLabel={timelineAccessibilityLabel(item, labels)}
        style={styles.step}
      >
        <Text style={[styles.stepLabel, { color: theme.colors.mutedText }]}>{title}</Text>
        {detail ? (
          <Text selectable style={[styles.secondaryText, { color: theme.colors.secondaryText }]}>
            {detail}
          </Text>
        ) : null}
      </View>
    );
  }
  return (
    <TimelineCard item={item} labels={labels} theme={theme} title={title}>
      {detail ? (
        <Text selectable style={[styles.secondaryText, { color: theme.colors.secondaryText }]}>
          {detail}
        </Text>
      ) : null}
    </TimelineCard>
  );
}

/**
 * One tool call's row in the session view, from the host's `renderTool` or the
 * built-in disclosure. Marked as a tool call, so the host's `toolRows` applies
 * to either (a custom row built on `ActivityDisclosure` follows it too).
 */
export function SessionToolCallRow({
  compact,
  item,
  labels,
  renderTool,
  theme,
}: {
  compact: boolean;
  item: ToolCallItem;
  labels: OpenGeniNativeLabels;
  renderTool?: NativeToolRenderer | undefined;
  theme: OpenGeniNativeTheme;
}) {
  const rendered = renderTool?.(item, { compact, labels, theme });
  return (
    <NativeToolCallRowProvider value={true}>
      {rendered !== null && rendered !== undefined ? (
        rendered
      ) : (
        <NativeActivityDisclosure compact={compact} item={item} labels={labels} theme={theme} />
      )}
    </NativeToolCallRowProvider>
  );
}

function NativeActivityDisclosure({
  compact,
  item,
  labels,
  theme,
}: {
  compact: boolean;
  item: Exclude<ActivityItem, { kind: "reasoning" }>;
  labels: OpenGeniNativeLabels;
  theme: OpenGeniNativeTheme;
}) {
  const presentation = nativeActivityPresentation(item, labels);
  // Under `toolRows="static"` a tool-call row that shows no failure never
  // opens. A command that exited non-zero shows one even when it completed.
  const exitCode =
    item.kind === "tool-call" && item.output !== undefined
      ? sandboxCommandExitCode(
          typeof item.output === "string" ? item.output : stringifyPayload(item.output),
        )
      : null;
  const staticRow = isStaticToolRow(useNativeToolRowsHere(), {
    expandable: Boolean(presentation.detail),
    failed: presentation.tone === "failed",
    chipTone: exitCode != null && exitCode !== 0 ? "bad" : undefined,
  });
  const [openState, setOpen] = useState(presentation.expandedByDefault);
  const open = openState && !staticRow;
  const expandable = Boolean(presentation.detail) && !staticRow;
  const foreground =
    presentation.tone === "failed"
      ? theme.colors.danger
      : presentation.tone === "running"
        ? theme.colors.accent
        : theme.colors.mutedText;
  const technical = item.kind === "tool-call" || item.kind === "sandbox";

  return (
    <View
      style={[
        styles.activityDisclosure,
        !compact && styles.activityDisclosureCard,
        !compact && {
          backgroundColor: theme.colors.surface,
          borderColor: presentation.tone === "failed" ? theme.colors.danger : theme.colors.border,
        },
      ]}
    >
      <Pressable
        accessible
        accessibilityLabel={timelineAccessibilityLabel(item, labels)}
        accessibilityRole={expandable ? "button" : undefined}
        accessibilityState={expandable ? { expanded: open } : undefined}
        disabled={!expandable}
        onPress={() => setOpen((current) => !current)}
        style={({ pressed }) => [
          styles.activityDisclosureHeader,
          { opacity: pressed && expandable ? 0.68 : 1 },
        ]}
      >
        <Text style={[styles.activityDisclosureChevron, { color: theme.colors.mutedText }]}>
          {expandable ? (open ? "⌄" : "›") : "·"}
        </Text>
        <View style={[styles.activityStatusDot, { backgroundColor: foreground }]} />
        <LabelText
          style={[
            styles.activityDisclosureTitle,
            { color: presentation.tone === "failed" ? theme.colors.danger : theme.colors.text },
          ]}
        >
          {presentation.title}
        </LabelText>
        {!open && presentation.preview ? (
          <Text
            numberOfLines={1}
            style={[styles.activityDisclosurePreview, { color: theme.colors.mutedText }]}
          >
            {presentation.preview}
          </Text>
        ) : null}
        {presentation.status ? (
          <LabelText style={[styles.activityDisclosureStatus, { color: foreground }]}>
            {presentation.status}
          </LabelText>
        ) : null}
      </Pressable>
      {open && presentation.detail ? (
        <View style={styles.activityDisclosureBody}>
          <Text
            selectable
            style={[
              technical ? styles.codeText : styles.secondaryText,
              { color: theme.colors.secondaryText },
            ]}
          >
            {presentation.detail}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function timelineTitle(
  item: Exclude<
    TimelineItem,
    { kind: "user-message" | "agent-message" | "reasoning" | "tool-call" }
  >,
  labels: OpenGeniNativeLabels,
): string {
  switch (item.kind) {
    case "worker":
    case "worker-completion":
      return labels.worker;
    case "sandbox":
      return item.name;
    case "startup-phase":
      return labels.activity;
    case "session-status":
      return nativeSessionStatusLabel(sessionStatusItemDisplayStatus(item), labels);
    case "human-input":
      return labels.humanInputAsked;
    case "goal":
      return nativeGoalActionLabel(item.action, labels);
    case "context-compaction":
      return nativeContextCompactionPhaseLabel(item.phase, labels);
    case "memory":
      return nativeMemoryActionLabel(item, labels);
    case "knowledge":
      return nativeKnowledgeOutcomeLabel(item, labels);
    case "fleet-decision":
      return labels.fleetDecision;
    case "turn-end":
      return labels.turn;
    case "turn-steps":
    case "notice":
    case "machine-input-batch":
    case "auth-needed":
      return labels.activity;
  }
}

function ReasoningDisclosure({
  item,
  labels,
  renderMessage,
  theme,
}: {
  item: Extract<TimelineItem, { kind: "reasoning" }>;
  labels: OpenGeniNativeLabels;
  renderMessage?: NativeMessageRenderer | undefined;
  theme: OpenGeniNativeTheme;
}) {
  const [open, setOpen] = useState(false);
  const presentation = nativeActivityPresentation(item, labels);
  const { preview, title } = presentation;

  return (
    <View style={styles.disclosure}>
      <Pressable
        accessibilityLabel={`${title}: ${preview}`}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((current) => !current)}
        style={({ pressed }) => [
          styles.disclosureHeader,
          { backgroundColor: pressed ? theme.colors.elevated : "transparent" },
        ]}
      >
        <Text style={[styles.disclosureChevron, { color: theme.colors.mutedText }]}>
          {open ? "⌄" : "›"}
        </Text>
        <Text style={[styles.disclosureIcon, { color: theme.colors.mutedText }]}>◌</Text>
        <LabelText
          style={[
            styles.disclosureTitle,
            {
              color: theme.colors.mutedText,
              fontStyle: item.streaming ? "normal" : "italic",
              fontWeight: item.streaming ? "600" : "400",
            },
          ]}
        >
          {title}
        </LabelText>
        {!open ? (
          <Text
            numberOfLines={1}
            style={[styles.disclosurePreview, { color: theme.colors.mutedText }]}
          >
            {preview}
          </Text>
        ) : null}
      </Pressable>
      {open ? (
        <View style={styles.disclosureBody}>
          {renderMessage ? (
            renderMessage(item.text, "reasoning", { theme })
          ) : (
            <Text selectable style={[styles.secondaryText, { color: theme.colors.secondaryText }]}>
              {presentation.detail}
            </Text>
          )}
        </View>
      ) : null}
    </View>
  );
}

function NoticeRow({
  item,
  labels,
  theme,
}: {
  item: Extract<TimelineItem, { kind: "notice" }>;
  labels: OpenGeniNativeLabels;
  theme: OpenGeniNativeTheme;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const openLink = useOpenNativeLink();
  const action = item.action;
  const failed = item.tone === "failed";
  const waiting = item.tone === "waiting" || item.tone === "input";
  const foreground = failed
    ? theme.colors.danger
    : waiting
      ? theme.colors.warning
      : theme.colors.secondaryText;
  const background = failed
    ? theme.colors.dangerSurface
    : waiting
      ? theme.colors.warningSurface
      : theme.colors.elevated;

  return (
    <View
      accessibilityLiveRegion="polite"
      accessible
      accessibilityLabel={timelineAccessibilityLabel(item, labels)}
      style={[styles.notice, { backgroundColor: background, borderColor: foreground }]}
    >
      <Text style={[styles.noticeIcon, { color: foreground }]}>!</Text>
      <View style={styles.noticeContent}>
        <Text selectable style={[styles.secondaryText, { color: foreground }]}>
          {item.text}
        </Text>
        {item.details ? (
          <View style={styles.noticeDetails}>
            <Pressable
              hitSlop={TEXT_CONTROL_SLOP}
              accessibilityRole="button"
              accessibilityState={{ expanded: detailsOpen }}
              onPress={() => setDetailsOpen((current) => !current)}
            >
              <Text style={[styles.noticeAction, { color: foreground }]}>
                {detailsOpen ? "⌄" : "›"} {item.details.label}
              </Text>
            </Pressable>
            {detailsOpen ? (
              <Text selectable style={[styles.codeText, { color: foreground }]}>
                {boundedJson(item.details.value)}
              </Text>
            ) : null}
          </View>
        ) : null}
      </View>
      {action ? (
        <Pressable
          hitSlop={TEXT_CONTROL_SLOP}
          accessibilityRole="link"
          onPress={() => openLink(action.url)}
          style={styles.noticeLink}
        >
          <Text style={[styles.noticeAction, { color: foreground }]}>{action.label}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function SessionStatusRow({
  item,
  labels,
  theme,
}: {
  item: Extract<TimelineItem, { kind: "session-status" }>;
  labels: OpenGeniNativeLabels;
  theme: OpenGeniNativeTheme;
}) {
  const status = sessionStatusItemDisplayStatus(item);
  const label = nativeSessionStatusLabel(status, labels).toLocaleLowerCase();
  const dotColor = sessionStatusColor(status, theme);
  const t = useOpenGeniText();
  const relativeTime = formatNativeRelativeTime(item.occurredAt, labels, new Date(), t);

  return (
    <View
      accessibilityRole="text"
      accessible
      accessibilityLabel={`${label}${relativeTime ? `, ${relativeTime}` : ""}`}
      style={styles.sessionStatus}
    >
      <View style={[styles.sessionStatusRule, { backgroundColor: theme.colors.border }]} />
      <View style={styles.sessionStatusLabel}>
        <View style={[styles.sessionStatusDot, { backgroundColor: dotColor }]} />
        <Text style={[styles.sessionStatusText, { color: theme.colors.mutedText }]}>
          {label}
          {relativeTime ? ` · ${relativeTime}` : ""}
        </Text>
      </View>
      <View style={[styles.sessionStatusRule, { backgroundColor: theme.colors.border }]} />
    </View>
  );
}

function sessionStatusColor(status: SessionDisplayStatus, theme: OpenGeniNativeTheme): string {
  switch (status) {
    case "blocked":
    case "failed":
      return theme.colors.danger;
    case "requires_action":
    case "waiting_capacity":
      return theme.colors.warning;
    case "idle":
      return theme.colors.success;
    case "running":
    case "recovering":
      return theme.colors.accent;
    default:
      return theme.colors.mutedText;
  }
}

function TimelineCard({
  children,
  item,
  labels,
  theme,
  title,
}: {
  children: ReactNode;
  item: TimelineItem;
  labels: OpenGeniNativeLabels;
  theme: OpenGeniNativeTheme;
  title: string;
}) {
  return (
    <View
      accessible
      accessibilityLabel={timelineAccessibilityLabel(item, labels)}
      style={[
        styles.timelineCard,
        { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
      ]}
    >
      <Text style={[styles.cardTitle, { color: theme.colors.text }]}>{title}</Text>
      {children}
    </View>
  );
}

function timelineSummary(
  item: Exclude<
    TimelineItem,
    { kind: "user-message" | "agent-message" | "reasoning" | "tool-call" }
  >,
  labels: OpenGeniNativeLabels,
): string {
  switch (item.kind) {
    case "worker":
      return item.prompt ?? nativeTimelineStatusLabel(item.status, labels);
    case "worker-completion":
      return item.text;
    case "sandbox":
      return item.output || item.command || nativeTimelineStatusLabel(item.status, labels);
    case "startup-phase":
      return nativeTimelineStatusLabel(item.status, labels);
    case "session-status":
      return nativeSessionStatusLabel(sessionStatusItemDisplayStatus(item), labels);
    case "human-input":
      return nativeHumanInputSummary(item, labels);
    case "goal":
      return item.text ?? "";
    case "notice":
      return item.text;
    case "context-compaction":
      return "";
    case "machine-input-batch":
      return item.members.map((member) => member.summary).join("\n");
    case "auth-needed":
      return item.providerDomain;
    case "memory":
      return item.replacementPreview ?? item.preview;
    case "knowledge":
      return item.filename ?? "";
    case "fleet-decision":
      return nativeFleetDecisionSummary(item, labels);
    case "turn-end":
      return item.failureText ?? nativeTimelineStatusLabel(item.outcome, labels);
    case "turn-steps":
      return "";
  }
}
