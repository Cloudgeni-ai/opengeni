import Animated from "react-native-reanimated";
import { useOpenGeniText } from "@opengeni/react/messages";
import type { UserMessageItem } from "@opengeni/react/session";
import { displayedUserMessageText } from "@opengeni/react/timeline-model";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { FadeIn } from "react-native-reanimated";
import { AnnotationSourceView, SentAnnotationCards } from "../annotations";
import { CollapsibleUserText } from "../collapsible-user-text";
import { Icon } from "../icon";
import { MessageBody } from "../message-body";
import { MessageFooter } from "../message-footer";
import { useNativeTimelineMessages } from "../messages";
import { useReleaseFollow, withAlpha } from "../primitives";
import { PROSE_LINE_BREAK } from "../prose-text";
import { fontStyle, useNativeTimelineTheme } from "../theme";
import { TEXT_CONTROL_SLOP } from "../touch-target";
import type { GroupContext } from "./groups";
import { SEND_ACTION_SLOP } from "./pressing";

/**
 * Marks a message the person spoke in a realtime voice call (or the call's
 * closing handoff), as on web, so it reads apart from a typed one.
 */
function UserMessageVoiceMarker({
  kind,
}: {
  kind: NonNullable<UserMessageItem["presentation"]>["kind"];
}) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  return (
    <View
      testID="user-message-voice"
      style={{ flexDirection: "row", alignItems: "center", gap: 4, marginBottom: 6 }}
    >
      <Icon scaleWithText name="audio-lines" size={14} color={theme.colors["fg-muted"]} />
      <Text
        style={{
          ...fontStyle(theme, 500),
          fontSize: theme.size.xs,
          color: theme.colors["fg-muted"],
        }}
      >
        {kind === "realtime_voice_handoff"
          ? t("messageTimeline.voiceHandoff")
          : t("messageTimeline.voiceRequest")}
      </Text>
    </View>
  );
}

/** The full context a voice call sent with the message, closed until asked for. */
function UserMessageVoiceContext({ context }: { context: string }) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const releaseFollow = useReleaseFollow();
  const c = theme.colors;
  const [open, setOpen] = useState(false);
  return (
    <View
      testID="user-message-voice-context"
      style={{
        marginTop: 8,
        paddingTop: 6,
        borderTopWidth: 1,
        borderTopColor: withAlpha(c.border, 0.6),
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => {
          // Opening it must not pull the reader to the newest message.
          releaseFollow();
          setOpen((value) => !value);
        }}
        hitSlop={TEXT_CONTROL_SLOP}
        style={{ flexDirection: "row", alignItems: "center", gap: 4 }}
      >
        <View style={{ transform: [{ rotate: open ? "90deg" : "0deg" }] }}>
          <Icon scaleWithText name="chevron-right" size={12} color={c["fg-muted"]} />
        </View>
        <Text style={{ ...fontStyle(theme), fontSize: theme.size.xs, color: c["fg-muted"] }}>
          {t("messageTimeline.voiceContextSent")}
        </Text>
      </Pressable>
      {open ? (
        <Text
          selectable
          style={{
            ...fontStyle(theme, 400, "mono"),
            marginTop: 8,
            padding: 8,
            borderRadius: theme.radius.sm,
            overflow: "hidden",
            backgroundColor: withAlpha(c.fg, 0.05),
            fontSize: theme.size.xs,
            lineHeight: 18,
            color: c["fg-muted"],
          }}
        >
          {context}
        </Text>
      ) : null}
    </View>
  );
}

export function UserMessageRow({
  item,
  context,
}: {
  item: UserMessageItem;
  context: GroupContext;
}) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const m = useNativeTimelineMessages();
  const failed = item.delivery?.state === "failed";
  const waiting = item.delivery?.state === "sending" ? item.delivery.waiting : undefined;
  const annotations = item.annotations ?? [];
  const sourceKey = item.annotationSource?.eventId;
  // A send with only attachments carries a stand-in for the agent; show none.
  const text = displayedUserMessageText(t, item);
  // Copy and time appear on a tap; a failed send always says so below.
  const [revealed, setRevealed] = useState(false);
  // Only attachments: there is no body to tap, so the row stays.
  const shown = revealed || context.screenReader === true || (!text && annotations.length === 0);
  return (
    <Animated.View entering={FadeIn.duration(180)} style={{ alignItems: "flex-end" }}>
      <View style={{ maxWidth: "85%", alignItems: "flex-end", gap: 6 }}>
        {item.answersCard ? (
          <Text
            numberOfLines={1}
            style={{
              ...fontStyle(theme),
              maxWidth: "100%",
              paddingHorizontal: 4,
              fontSize: theme.size.xs,
              color: theme.colors["fg-subtle"],
            }}
          >
            {t("timeline.decisionCard.answersCard", { title: item.answersCard })}
          </Text>
        ) : null}
        {item.resources.some((resource) => resource.kind === "file")
          ? context.renderUserAttachments?.(item)
          : null}
        {text || annotations.length > 0 ? (
          <MessageBody
            onTap={context.screenReader ? undefined : () => setRevealed((open) => !open)}
            style={{
              // A long list item asks for its marker's width on top.
              maxWidth: "100%",
              backgroundColor: theme.colors["surface-2"],
              borderWidth: 1,
              borderColor: theme.colors.border,
              borderTopLeftRadius: 14,
              borderTopRightRadius: 14,
              borderBottomLeftRadius: 14,
              borderBottomRightRadius: 4,
              paddingHorizontal: 16,
              paddingVertical: 10,
            }}
          >
            {item.presentation ? <UserMessageVoiceMarker kind={item.presentation.kind} /> : null}
            {text ? (
              <CollapsibleUserText>
                <AnnotationSourceView
                  sourceKey={sourceKey}
                  style={{ marginHorizontal: -6, paddingHorizontal: 6 }}
                >
                  {context.renderMarkdown ? (
                    context.renderMarkdown(text, { tone: "body" })
                  ) : (
                    <Text
                      selectable
                      {...PROSE_LINE_BREAK}
                      style={{
                        ...fontStyle(theme),
                        fontSize: theme.size.md,
                        lineHeight: 28,
                        color: theme.colors.fg,
                      }}
                    >
                      {text}
                    </Text>
                  )}
                </AnnotationSourceView>
              </CollapsibleUserText>
            ) : null}
            {annotations.length > 0 ? (
              <View style={text ? { marginTop: 10, marginBottom: 2 } : { paddingVertical: 2 }}>
                <SentAnnotationCards
                  annotations={annotations}
                  onReveal={context.onRevealAnnotation}
                />
              </View>
            ) : null}
            {item.presentation ? (
              <UserMessageVoiceContext context={item.presentation.context} />
            ) : null}
          </MessageBody>
        ) : null}
        {/* Until a message is sent, why it isn't takes the time row's place
            (no copy button or time yet); once sent, the time row returns,
            on touch screens once the message is tapped. */}
        {failed ? (
          <View
            testID="message-delivery-failed"
            accessibilityRole="alert"
            accessibilityLiveRegion="polite"
            style={{
              alignSelf: "stretch",
              alignItems: "flex-end",
              gap: 2,
              paddingHorizontal: 4,
              paddingVertical: 6,
              minHeight: 44,
              justifyContent: "center",
            }}
          >
            <View
              style={{ flexDirection: "row", alignItems: "flex-start", gap: 4, maxWidth: "100%" }}
            >
              <Icon
                scaleWithText
                name="triangle-alert"
                size={14}
                color={theme.colors["status-failed"]}
              />
              <Text
                style={{
                  ...fontStyle(theme),
                  flexShrink: 1,
                  fontSize: theme.size.xs,
                  color: theme.colors["status-failed"],
                }}
              >
                {item.delivery?.error || m.messageNotSent}
              </Text>
            </View>
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                justifyContent: "flex-end",
                columnGap: 12,
                maxWidth: "100%",
              }}
            >
              {item.delivery?.onEdit ? (
                <FailedSendAction
                  label={t("messageTimeline.editMessage")}
                  onPress={item.delivery.onEdit}
                />
              ) : null}
              {item.delivery?.onRetry ? (
                <FailedSendAction
                  label={t("native.timeline.messageTimeline.retry")}
                  onPress={item.delivery.onRetry}
                />
              ) : null}
              {item.delivery?.onRemove ? (
                <FailedSendAction
                  label={t("messageTimeline.remove")}
                  onPress={item.delivery.onRemove}
                  quiet
                />
              ) : null}
            </View>
          </View>
        ) : waiting ? (
          <View
            testID="message-delivery-waiting"
            accessibilityRole="text"
            accessibilityLiveRegion="polite"
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              alignContent: "center",
              justifyContent: "flex-end",
              alignSelf: "flex-end",
              maxWidth: "100%",
              columnGap: 12,
              minHeight: 44,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
              <Icon scaleWithText name="clock" size={14} color={theme.colors["fg-subtle"]} />
              <Text
                style={{
                  ...fontStyle(theme),
                  flexShrink: 1,
                  fontSize: theme.size.xs,
                  color: theme.colors["fg-subtle"],
                }}
              >
                {waiting === "connection"
                  ? t("messageTimeline.waitingForConnection")
                  : t("messageTimeline.waitingToSend")}
              </Text>
            </View>
            {/* Only one waiting behind another, never tried, can be taken back. */}
            {item.delivery?.onRemove ? (
              <FailedSendAction
                label={t("messageTimeline.remove")}
                onPress={item.delivery.onRemove}
                quiet
              />
            ) : null}
          </View>
        ) : shown ? (
          <MessageFooter
            text={text}
            occurredAt={item.occurredAt}
            align="end"
            actions={context.renderMessageActions?.(item)}
            onCopy={context.onCopy}
          />
        ) : null}
      </View>
    </Animated.View>
  );
}

function FailedSendAction({
  label,
  onPress,
  quiet = false,
}: {
  label: string;
  onPress: () => void;
  quiet?: boolean;
}) {
  const theme = useNativeTimelineTheme();
  return (
    <Pressable hitSlop={SEND_ACTION_SLOP} onPress={onPress} accessibilityRole="button">
      <Text
        style={{
          ...fontStyle(theme, 500),
          fontSize: theme.size.xs,
          color: quiet ? theme.colors["fg-subtle"] : theme.colors["status-failed"],
          textDecorationLine: "underline",
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}
