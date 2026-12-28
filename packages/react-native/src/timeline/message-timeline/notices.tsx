import { useOpenGeniText } from "@opengeni/react/messages";
import type { TimelineItem } from "@opengeni/react/session";
import {
  automationRunLine,
  noticeApprovalAnswered,
  noticeDisplayText,
  noticeIsResolvedApproval,
  noticeTone,
  recordedWaitSummaryText,
  useOpenDecisionCard,
} from "@opengeni/react/timeline-model";
import { useState } from "react";
import { ActivityIndicator, Linking, Pressable, Text, View } from "react-native";
import { Icon } from "../icon";
import { LabelText } from "../label-text";
import {
  NativeAllowanceExhaustedRow,
  NativeLearningRefusalRow,
  NativeRefusedUpdateRow,
  NativeSessionUsageLimitRow,
} from "../landmarks";
import { nativeClockTime } from "../message-footer";
import { useNativeTimelineMessages } from "../messages";
import { withAlpha } from "../primitives";
import { fontStyle, useNativeTimelineTheme } from "../theme";
import { TEXT_CONTROL_SLOP } from "../touch-target";

/**
 * An automation acted in this chat: one quiet line saying what happened,
 * above the agent's answer, never the automation's instructions. As on web.
 */
export function AutomationRunRow({
  item,
}: {
  item: Extract<TimelineItem, { kind: "machine-input-batch" }>;
}) {
  const theme = useNativeTimelineTheme();
  const t = useOpenGeniText();
  const line = automationRunLine(t, item.members);
  const event = item.members.some((member) => (member.automation?.eventCount ?? 0) > 0);
  return (
    <View
      accessible
      accessibilityLabel={`${line}, ${t("messageTimeline.receivedClocktime", { clockTime: nativeClockTime(t, item.occurredAt) })}`}
      style={{
        flexDirection: "row",
        alignItems: "flex-start",
        justifyContent: "center",
        gap: 6,
        paddingHorizontal: 12,
      }}
    >
      <Icon
        scaleWithText
        name={event ? "zap" : "calendar-clock"}
        size={14}
        color={theme.colors["fg-subtle"]}
      />
      <LabelText
        lines={2}
        style={{
          ...fontStyle(theme),
          flexShrink: 1,
          textAlign: "center",
          fontSize: theme.size.sm,
          color: theme.colors["fg-muted"],
        }}
      >
        {line}
      </LabelText>
    </View>
  );
}

/** A decision card the agent put in someone's inbox or took back: one quiet
 * line that leads to the card. As on web. */
function DecisionCardRow({
  item,
  cardId,
}: {
  item: Extract<TimelineItem, { kind: "notice" }>;
  cardId: string;
}) {
  const theme = useNativeTimelineTheme();
  const open = useOpenDecisionCard(cardId);
  return (
    <Pressable
      disabled={!open}
      hitSlop={TEXT_CONTROL_SLOP}
      accessibilityRole={open ? "link" : "text"}
      accessibilityLabel={item.text}
      onPress={open}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "flex-start",
        justifyContent: "center",
        gap: 6,
        paddingHorizontal: 12,
        opacity: pressed ? 0.6 : 1,
      })}
    >
      <Icon scaleWithText name="inbox" size={14} color={theme.colors["fg-subtle"]} />
      <LabelText
        lines={2}
        style={{
          ...fontStyle(theme),
          flexShrink: 1,
          fontSize: theme.size.sm,
          color: theme.colors["fg-muted"],
        }}
      >
        {item.text}
      </LabelText>
      {open ? (
        <Icon scaleWithText name="chevron-right" size={14} color={theme.colors["fg-subtle"]} />
      ) : null}
    </Pressable>
  );
}

export function NoticeRow({ item }: { item: Extract<TimelineItem, { kind: "notice" }> }) {
  const theme = useNativeTimelineTheme();
  const t = useOpenGeniText();
  const c = theme.colors;
  const [open, setOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  if (item.allowance) return <NativeAllowanceExhaustedRow refusal={item.allowance} />;
  if (item.sessionUsageLimit) return <NativeSessionUsageLimitRow stop={item.sessionUsageLimit} />;
  if (item.learningRefusal) return <NativeLearningRefusalRow refusal={item.learningRefusal} />;
  if (item.decisionCard) return <DecisionCardRow item={item} cardId={item.decisionCard.cardId} />;
  if (item.refusedUpdate) return <NativeRefusedUpdateRow update={item.refusedUpdate} />;
  // An agent's own wait is ordinary progress, not a warning: a quiet line that
  // discloses the reason, as on web. So is an attempt a Retry reopened: the
  // turn's outcome carries the failure that still matters.
  if (item.recordedOutcome || item.retriedAttempt) {
    return (
      <Pressable
        hitSlop={TEXT_CONTROL_SLOP}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((value) => !value)}
        style={{ paddingVertical: 4 }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <View style={{ transform: [{ rotate: open ? "90deg" : "0deg" }] }}>
            <Icon scaleWithText name="chevron-right" size={14} color={c["fg-muted"]} />
          </View>
          {item.retriedAttempt ? (
            <View
              style={{ width: 4, height: 4, borderRadius: 2, backgroundColor: c["status-failed"] }}
            />
          ) : null}
          <Text style={{ ...fontStyle(theme), fontSize: theme.size.sm, color: c["fg-muted"] }}>
            {item.retriedAttempt
              ? t("messageTimeline.attemptFailedRetried")
              : recordedWaitSummaryText(t, item).replace(" at ", ", ")}
          </Text>
        </View>
        {open ? (
          <Text
            style={{
              ...fontStyle(theme),
              marginTop: 4,
              paddingLeft: 22,
              fontSize: theme.size.sm,
              lineHeight: 19,
              color: c["fg-muted"],
            }}
          >
            {item.retriedAttempt && typeof item.details?.value === "string"
              ? `${noticeDisplayText(t, item)}\n\n${item.details.value}`
              : item.retriedAttempt
                ? noticeDisplayText(t, item)
                : item.text}
          </Text>
        ) : null}
      </Pressable>
    );
  }
  const tone = noticeTone(item);
  const answered = noticeApprovalAnswered(item);
  const accent =
    tone === "failed"
      ? c["status-failed"]
      : tone === "waiting"
        ? c["status-waiting"]
        : c["fg-muted"];
  return (
    <View
      accessibilityRole="text"
      style={{
        flexDirection: "row",
        alignItems: "flex-start",
        gap: 10,
        borderRadius: theme.radius.md,
        borderWidth: 1,
        paddingHorizontal: 14,
        paddingVertical: 10,
        borderColor: tone === "neutral" ? c.border : withAlpha(accent, 0.35),
        backgroundColor: tone === "neutral" ? c["surface-1"] : withAlpha(accent, 0.1),
      }}
    >
      <View
        style={{
          marginTop: 2,
          opacity:
            item.tone === "cancelled" || (noticeIsResolvedApproval(item) && !answered) ? 0.6 : 1,
        }}
      >
        {answered ? (
          <Icon scaleWithText name="check" size={16} color={accent} />
        ) : (
          <Icon scaleWithText name="triangle-alert" size={16} color={accent} />
        )}
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 8 }}>
        <Text style={{ ...fontStyle(theme), fontSize: 14, lineHeight: 20, color: accent }}>
          {noticeDisplayText(t, item)}
        </Text>
        {item.details ? (
          <View style={{ gap: 6 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: detailsOpen }}
              onPress={() => setDetailsOpen((value) => !value)}
              hitSlop={TEXT_CONTROL_SLOP}
              style={{ flexDirection: "row", alignItems: "center", gap: 4 }}
            >
              <View style={{ transform: [{ rotate: detailsOpen ? "90deg" : "0deg" }] }}>
                <Icon scaleWithText name="chevron-right" size={12} color={accent} />
              </View>
              <Text style={{ ...fontStyle(theme, 500), fontSize: theme.size.sm, color: accent }}>
                {item.details.label}
              </Text>
            </Pressable>
            {detailsOpen ? (
              <Text
                selectable
                style={{
                  ...fontStyle(theme, 400, "mono"),
                  borderRadius: theme.radius.sm,
                  backgroundColor: withAlpha(c.fg, 0.05),
                  padding: 8,
                  fontSize: theme.size.xs,
                  lineHeight: 16,
                  color: c["fg-muted"],
                }}
              >
                {typeof item.details.value === "string"
                  ? item.details.value
                  : JSON.stringify(item.details.value, null, 2)}
              </Text>
            ) : null}
          </View>
        ) : null}
      </View>
      {item.action ? (
        <Pressable
          accessibilityRole="link"
          onPress={() => void Linking.openURL(item.action!.url).catch(() => undefined)}
          hitSlop={6}
          style={{
            borderRadius: theme.radius.sm,
            borderWidth: 1,
            borderColor: withAlpha(accent, 0.25),
            paddingHorizontal: 8,
            paddingVertical: 4,
          }}
        >
          <Text style={{ ...fontStyle(theme, 500), fontSize: theme.size.sm, color: accent }}>
            {item.action.label}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function SeparatorRow({ text, dot }: { text: string; dot?: string | undefined }) {
  const theme = useNativeTimelineTheme();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
      <View style={{ height: 1, flex: 1, backgroundColor: theme.colors.border }} />
      {dot ? (
        <View
          style={{ width: 4, height: 4, borderRadius: 2, marginRight: -6, backgroundColor: dot }}
        />
      ) : null}
      <LabelText
        style={{
          ...fontStyle(theme),
          maxWidth: "70%",
          fontSize: theme.size.xs,
          color: theme.colors["fg-subtle"],
        }}
      >
        {text}
      </LabelText>
      <View style={{ height: 1, flex: 1, backgroundColor: theme.colors.border }} />
    </View>
  );
}

/** Copy + time under a message: the web CopyHoverFrame footer at coarse pointer. */
/** Top of the loaded window: a spinner while older history loads, else a manual control. */
export function OlderHistoryRow({ loading, onPress }: { loading: boolean; onPress: () => void }) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const m = useNativeTimelineMessages();
  return (
    <View style={{ alignItems: "center", paddingVertical: 8 }}>
      {/* The words keep their room under the spinner, so loading never moves the messages below. */}
      <Pressable
        accessibilityRole="button"
        accessibilityElementsHidden={loading}
        importantForAccessibility={loading ? "no-hide-descendants" : "auto"}
        disabled={loading}
        hitSlop={TEXT_CONTROL_SLOP}
        onPress={onPress}
        style={{ opacity: loading ? 0 : 1 }}
      >
        <Text
          style={{
            ...fontStyle(theme, 500),
            fontSize: theme.size.sm,
            color: theme.colors["fg-muted"],
          }}
        >
          {t("native.timeline.messageTimeline.loadEarlierMessages")}
        </Text>
      </Pressable>
      {loading ? (
        <ActivityIndicator
          color={theme.colors["fg-muted"]}
          accessibilityLabel={m.loadingEarlier}
          style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }}
        />
      ) : null}
    </View>
  );
}
