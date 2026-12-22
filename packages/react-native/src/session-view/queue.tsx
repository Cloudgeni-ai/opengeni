import type { ChatClient, SessionTurn } from "@opengeni/sdk";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { OpenGeniNativeLabels, OpenGeniNativeTheme } from "../presentation";
import { LabelText } from "../timeline/label-text";
import type { OpenGeniNativeSessionController } from "../use-native-session";
import { ActionButton } from "./action-button";
import { styles } from "./styles";

export function ConnectionBanner({
  controller,
  formatError,
  labels,
  theme,
}: {
  controller: OpenGeniNativeSessionController<ChatClient>;
  formatError?: ((error: Error) => string) | undefined;
  labels: OpenGeniNativeLabels;
  theme: OpenGeniNativeTheme;
}) {
  const message = !controller.active
    ? labels.offlinePaused
    : controller.connectionState === "reconnecting"
      ? labels.reconnecting
      : controller.connectionState === "connecting"
        ? labels.connecting
        : null;
  const error = controller.error;
  if (!message && !error) return null;
  const displayMessage = error ? (formatError?.(error) ?? labels.error) : message;

  return (
    <View
      accessibilityLiveRegion="polite"
      style={[
        styles.banner,
        {
          backgroundColor: error ? theme.colors.dangerSurface : theme.colors.elevated,
        },
      ]}
    >
      <Text
        numberOfLines={3}
        style={[
          styles.bannerText,
          { color: error ? theme.colors.danger : theme.colors.secondaryText },
        ]}
      >
        {displayMessage}
      </Text>
      {error ? (
        <ActionButton
          label={labels.retry}
          onPress={() => void controller.refresh()}
          theme={theme}
          variant="quiet"
        />
      ) : null}
    </View>
  );
}

export function SessionSurfaces({
  controller,
  labels,
  theme,
}: {
  controller: OpenGeniNativeSessionController<ChatClient>;
  labels: OpenGeniNativeLabels;
  theme: OpenGeniNativeTheme;
}) {
  return (
    <View style={styles.actionSurfaces}>
      {controller.queue.effectiveControl?.state === "paused" &&
      controller.queue.effectiveControl.resumeOptions.length > 1 ? (
        <View style={styles.actionGroup}>
          <Text style={[styles.actionTitle, { color: theme.colors.text }]}>{labels.resume}</Text>
          {controller.queue.effectiveControl.resumeOptions
            .filter((option) => option.scope !== "selected")
            .map((option) => (
              <View
                key={`${option.scope}:${option.targetId ?? "current"}`}
                style={[
                  styles.actionCard,
                  {
                    backgroundColor: theme.colors.warningSurface,
                    borderColor: theme.colors.warning,
                  },
                ]}
              >
                <Text style={[styles.secondaryText, { color: theme.colors.text }]}>
                  {option.impactCopy}
                </Text>
                <ActionButton
                  label={labels.resume}
                  onPress={() => void controller.composer.resumeScope(option)}
                  theme={theme}
                  disabled={controller.composer.resuming}
                />
              </View>
            ))}
        </View>
      ) : null}
      {controller.queue.queue.length > 0 ? (
        <QueueSurface controller={controller} labels={labels} theme={theme} />
      ) : null}
    </View>
  );
}

function QueueSurface({
  controller,
  labels,
  theme,
}: {
  controller: OpenGeniNativeSessionController<ChatClient>;
  labels: OpenGeniNativeLabels;
  theme: OpenGeniNativeTheme;
}) {
  const [open, setOpen] = useState(false);
  const edit = async (turn: SessionTurn) => {
    if (controller.composer.hasDraftContent()) return;
    const draft = await controller.queue.editTurn(turn.id, {
      expectedDraftRevision: controller.composer.draftRevision,
      replaceDraft: true,
    });
    if (draft) controller.composer.applyDraft(draft);
  };
  const move = (index: number, direction: -1 | 1) => {
    const turn = controller.queue.queue[index];
    if (!turn) return;
    const beforeTurnId =
      direction < 0
        ? (controller.queue.queue[index - 1]?.id ?? null)
        : (controller.queue.queue[index + 2]?.id ?? null);
    void controller.queue.moveTurn(turn.id, beforeTurnId);
  };

  return (
    <View
      style={[
        styles.queueSurface,
        { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
      ]}
    >
      <Pressable
        accessibilityLabel={`${labels.queueTitle}, ${controller.queue.queue.length}`}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((value) => !value)}
        style={({ pressed }) => [styles.queueDisclosure, { opacity: pressed ? 0.72 : 1 }]}
      >
        <Text style={[styles.queueChevron, { color: theme.colors.mutedText }]}>
          {open ? "⌄" : "›"}
        </Text>
        <LabelText style={[styles.queueTitle, { color: theme.colors.text }]}>
          {controller.queue.queue.length} {labels.queueTitle}
        </LabelText>
        {!open ? (
          <Text numberOfLines={1} style={[styles.queuePreview, { color: theme.colors.mutedText }]}>
            {controller.queue.queue[0]?.prompt}
          </Text>
        ) : null}
      </Pressable>
      {open
        ? controller.queue.queue.map((turn, index) => (
            <View key={turn.id} style={[styles.queueRow, { borderTopColor: theme.colors.border }]}>
              <Text numberOfLines={3} style={[styles.queuePrompt, { color: theme.colors.text }]}>
                {turn.prompt}
              </Text>
              <View style={styles.queueActions}>
                {index > 0 ? (
                  <ActionButton
                    compact
                    label={labels.moveEarlier}
                    onPress={() => move(index, -1)}
                    theme={theme}
                    variant="quiet"
                    disabled={controller.queue.mutating}
                  />
                ) : null}
                {index < controller.queue.queue.length - 1 ? (
                  <ActionButton
                    compact
                    label={labels.moveLater}
                    onPress={() => move(index, 1)}
                    theme={theme}
                    variant="quiet"
                    disabled={controller.queue.mutating}
                  />
                ) : null}
                <ActionButton
                  compact
                  label={labels.edit}
                  onPress={() => void edit(turn)}
                  theme={theme}
                  variant="quiet"
                  disabled={controller.composer.hasDraftContent() || controller.queue.mutating}
                />
                {controller.composer.singleSend ? null : (
                  <ActionButton
                    compact
                    label={labels.runNext}
                    onPress={() => void controller.queue.steerTurn(turn.id)}
                    theme={theme}
                    variant="quiet"
                    disabled={controller.queue.mutating}
                  />
                )}
                <ActionButton
                  compact
                  label={labels.remove}
                  onPress={() => void controller.queue.removeTurn(turn.id)}
                  theme={theme}
                  variant="danger"
                  disabled={controller.queue.mutating}
                />
              </View>
            </View>
          ))
        : null}
    </View>
  );
}
