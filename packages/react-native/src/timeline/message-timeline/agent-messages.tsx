import Animated from "react-native-reanimated";
import { useOpenGeniText } from "@opengeni/react/messages";
import type { AgentMessageItem, HumanInputItem } from "@opengeni/react/session";
import { agentWorkHumanInputSummary } from "@opengeni/react/timeline-model";
import { useMemo, useState } from "react";
import { Pressable, Text, type TextStyle, View } from "react-native";
import { FadeIn } from "react-native-reanimated";
import { AnnotationSourceView } from "../annotations";
import { Icon } from "../icon";
import { MessageFooter } from "../message-footer";
import { useNativeTimelineMessages } from "../messages";
import { ActivityDisclosure, withAlpha } from "../primitives";
import { PROSE_LINE_BREAK } from "../prose-text";
import { humanInputAnswerLines } from "../secret-field-model";
import { fontStyle, useNativeTimelineTheme } from "../theme";
import type { GroupContext } from "./groups";
import { messageTapProps } from "./pressing";
import type { NativeMarkdownRenderer } from "./types";

export function AgentMessageRow({
  item,
  context,
}: {
  item: AgentMessageItem;
  context: GroupContext;
}) {
  const theme = useNativeTimelineTheme();
  const latest = item.id === context.latestReplyId;
  const [revealed, setRevealed] = useState(false);
  const shown = latest || revealed || context.screenReader === true;
  return (
    <Animated.View entering={FadeIn.duration(180)} style={{ minWidth: 0 }}>
      <Pressable
        {...messageTapProps(
          latest || context.screenReader ? undefined : () => setRevealed((open) => !open),
        )}
      >
        <AnnotationSourceView
          sourceKey={item.annotationSource?.eventId}
          style={{ marginHorizontal: -8, paddingHorizontal: 8 }}
        >
          {context.renderMarkdown ? (
            context.renderMarkdown(item.text, { tone: "body", streaming: item.streaming })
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
              {item.text}
            </Text>
          )}
        </AnnotationSourceView>
      </Pressable>
      {item.streaming || !shown ? null : (
        <MessageFooter
          text={item.text}
          occurredAt={item.occurredAt}
          align="start"
          actions={context.renderMessageActions?.(item)}
          onCopy={context.onCopy}
        />
      )}
    </Animated.View>
  );
}

/**
 * A question an agent (such as a sub-session's parent) answered or skipped: one
 * quiet work row that opens to the full question and answer, as on web.
 */
export function AgentWorkHumanInputRow({ item }: { item: HumanInputItem }) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const m = useNativeTimelineMessages();
  const multiple = Math.max(item.questions.length, item.answers.length) > 1;
  const skipped = item.response.outcome === "skipped";
  // Host overrides of the outcome copy (`timelineMessages`) still apply here.
  const byLine = skipped
    ? (m.humanInputOutcome.agentSkipped ?? m.humanInputOutcome.skipped)
    : (m.humanInputOutcome.agentAnswered ?? m.humanInputOutcome.answered);
  const summary = agentWorkHumanInputSummary(item, {
    answered: t("messageTimeline.answered"),
    skipped: t("messageTimeline.skipped"),
    secretSaved: (secret) => m.humanInputSecretSaved(secret.vaultName, secret.itemName),
  });
  const answers = humanInputAnswerLines(
    item.answers,
    item.response,
    m.humanInputSecretSaved,
    multiple,
  );
  const text = (color: string, size = theme.size.sm, weight?: 500) => ({
    ...fontStyle(theme, weight),
    fontSize: size,
    lineHeight: size === theme.size.xs ? 16 : 20,
    color,
  });
  return (
    <ActivityDisclosure
      icon="message-circle-question"
      title={t("messageTimeline.asked")}
      preview={summary}
      // Screen readers would announce the arrow; speak a plain separator instead.
      accessibilityLabel={`${t("messageTimeline.asked")}: ${summary.split(" → ").join(": ")}`}
    >
      <View style={{ gap: 12 }}>
        {item.questions.map((question, index) => (
          <View key={question.id}>
            {question.label ? (
              <Text style={text(theme.colors.fg, theme.size.sm, 500)}>
                {multiple ? `${index + 1}. ` : ""}
                {question.label}
              </Text>
            ) : null}
            <Text selectable style={text(theme.colors["fg-muted"])}>
              {!question.label && multiple ? `${index + 1}. ` : ""}
              {question.prompt}
            </Text>
          </View>
        ))}
        <View>
          <Text style={text(theme.colors["fg-subtle"], theme.size.xs, 500)}>{byLine}</Text>
          {answers.map((line) => (
            <Text key={line.questionId} selectable style={text(theme.colors.fg)}>
              {line.text || t("messageTimeline.answered")}
            </Text>
          ))}
        </View>
      </View>
    </ActivityDisclosure>
  );
}

export function HumanInputRow({
  item,
  onCopy,
  renderMarkdown,
}: {
  item: HumanInputItem;
  onCopy?: ((text: string) => void) | undefined;
  renderMarkdown?: NativeMarkdownRenderer | undefined;
}) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const m = useNativeTimelineMessages();
  const multiple = Math.max(item.questions.length, item.answers.length) > 1;
  const settled =
    item.response.outcome === "answered"
      ? m.humanInputOutcome.answered
      : item.response.outcome === "skipped"
        ? item.response.agentDecides
          ? (m.humanInputOutcome.agentDecides ?? m.humanInputOutcome.skipped)
          : m.humanInputOutcome.skipped
        : item.response.outcome === "expired"
          ? m.humanInputOutcome.expired
          : m.humanInputOutcome.cancelled;
  const lines = humanInputAnswerLines(
    item.answers,
    item.response,
    m.humanInputSecretSaved,
    multiple,
  );
  const answerText = lines
    .filter((line) => !line.secret)
    .map((line) => line.text)
    .join("\n");
  const savedLines = lines.filter((line) => line.secret);
  const copyText = lines.map((line) => line.text).join("\n");
  // The prompt reads as the web row does: inline Markdown in the card's type style.
  const promptStyles = useMemo(() => {
    const style = (labelled: boolean): TextStyle => ({
      ...fontStyle(theme),
      fontSize: labelled ? theme.size.sm : theme.size.md,
      lineHeight: labelled ? 18 : 24,
      color: labelled ? theme.colors["fg-muted"] : theme.colors.fg,
    });
    return { labelled: style(true), plain: style(false) };
  }, [theme]);
  const promptStyle = (labelled: boolean): TextStyle =>
    labelled ? promptStyles.labelled : promptStyles.plain;
  return (
    <View style={{ gap: 10 }}>
      <View
        style={{
          maxWidth: "90%",
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 12,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors["surface-1"],
          borderTopLeftRadius: theme.radius.lg,
          borderTopRightRadius: theme.radius.lg,
          borderBottomRightRadius: theme.radius.lg,
          borderBottomLeftRadius: theme.radius.xs,
          paddingHorizontal: 14,
          paddingVertical: 12,
        }}
      >
        <View
          style={{
            marginTop: 2,
            width: 32,
            height: 32,
            borderRadius: theme.radius.md,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: withAlpha(theme.colors["status-waiting"], 0.1),
          }}
        >
          <Icon name="message-circle-question" size={16} color={theme.colors["status-waiting"]} />
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text
            style={{
              ...fontStyle(theme, 500),
              fontSize: theme.size.xs,
              color: theme.colors["fg-subtle"],
            }}
          >
            {t("native.timeline.messageTimeline.agentAsked")}
          </Text>
          <View style={{ marginTop: 6, gap: 12 }}>
            {item.questions.map((question, index) => (
              <View key={question.id}>
                {question.label ? (
                  <Text
                    style={{
                      ...fontStyle(theme, 600),
                      fontSize: theme.size.sm,
                      color: theme.colors.fg,
                    }}
                  >
                    {multiple ? `${index + 1}. ` : ""}
                    {question.label}
                  </Text>
                ) : null}
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "flex-start",
                    marginTop: question.label ? 2 : 0,
                  }}
                >
                  {!question.label && multiple ? (
                    <Text style={{ ...promptStyle(false), color: theme.colors["fg-muted"] }}>
                      {`${index + 1}. `}
                    </Text>
                  ) : null}
                  <View style={{ flex: 1, minWidth: 0 }}>
                    {renderMarkdown ? (
                      renderMarkdown(question.prompt, {
                        tone: question.label ? "muted" : "body",
                        textStyle: promptStyle(Boolean(question.label)),
                      })
                    ) : (
                      <Text style={promptStyle(Boolean(question.label))}>{question.prompt}</Text>
                    )}
                  </View>
                </View>
              </View>
            ))}
          </View>
        </View>
      </View>
      <View style={{ alignItems: "flex-end" }}>
        <View
          style={{
            maxWidth: "85%",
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
          <Text
            style={{
              ...fontStyle(theme, 500),
              fontSize: theme.size.xs,
              color: theme.colors["fg-subtle"],
            }}
          >
            {settled}
          </Text>
          {answerText ? (
            <Text
              style={{
                ...fontStyle(theme),
                marginTop: 2,
                fontSize: theme.size.md,
                lineHeight: 24,
                color: theme.colors.fg,
              }}
            >
              {answerText}
            </Text>
          ) : null}
          {savedLines.map((line) => (
            <View
              key={line.questionId}
              style={{ marginTop: 4, flexDirection: "row", alignItems: "center", gap: 6 }}
            >
              <Icon scaleWithText name="key-round" size={14} color={theme.colors["fg-muted"]} />
              <Text
                style={{
                  ...fontStyle(theme),
                  flexShrink: 1,
                  fontSize: theme.size.sm,
                  lineHeight: 20,
                  color: theme.colors.fg,
                }}
              >
                {line.text}
              </Text>
            </View>
          ))}
        </View>
        <MessageFooter
          text={copyText || settled}
          occurredAt={item.occurredAt}
          align="end"
          onCopy={onCopy}
        />
      </View>
    </View>
  );
}
