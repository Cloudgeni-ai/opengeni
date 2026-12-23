import { useOpenGeniText } from "@opengeni/react/messages";
import type { TimelineItem } from "@opengeni/react/session";
import type { ChatClient } from "@opengeni/sdk";
import { type ReactNode, useEffect, useRef } from "react";
import { Text, TextInput, View } from "react-native";
import type { OpenGeniNativeLabels, OpenGeniNativeTheme } from "../presentation";
import type { OpenGeniNativeSessionController } from "../use-native-session";
import { ActionButton } from "./action-button";
import { styles } from "./styles";
import type {
  NativeComposerActionContext,
  NativeComposerActionRenderer,
  NativeComposerRenderContext,
  NativeComposerRenderer,
  NativeComposerSurfaceRenderer,
} from "./types";

export function Composer({
  accessory,
  controller,
  labels,
  renderActions,
  renderComposer,
  renderSurface,
  theme,
}: {
  accessory?: ReactNode | undefined;
  controller: OpenGeniNativeSessionController<ChatClient>;
  labels: OpenGeniNativeLabels;
  renderActions?: NativeComposerActionRenderer | undefined;
  renderComposer?: NativeComposerRenderer | undefined;
  renderSurface?: NativeComposerSurfaceRenderer | undefined;
  theme: OpenGeniNativeTheme;
}) {
  const paused = controller.queue.effectiveControl?.state === "paused";
  const busy =
    controller.composer.sending ||
    controller.composer.pausing ||
    controller.composer.resuming ||
    controller.composer.stopping === true;
  const actionContext: NativeComposerActionContext = {
    accessory,
    labels,
    theme,
    busy,
    paused,
    runActive: controller.runActive,
    canSubmit: controller.composer.canSend && !busy,
    draftSaving: controller.composer.draftSaving,
    submitLabel: labels.send,
    alternateSubmitLabel:
      !controller.composer.sendAlternate || !controller.composer.canSend
        ? null
        : controller.composer.alternateSend === "queue"
          ? labels.queue
          : controller.composer.alternateSend === "steer"
            ? labels.steer
            : null,
    onAttachDocument: () => void controller.attachments.pickDocuments(),
    onAttachImage: () => void controller.attachments.pickImages(),
    // Paused elsewhere: Resume. Otherwise Stop, which leaves the chat idle.
    onTogglePause: () =>
      void (paused
        ? controller.composer.resume()
        : (controller.composer.stop ?? controller.composer.pause)()),
    onSubmit: () => void controller.composer.send(),
    onAlternateSubmit: () => void controller.composer.sendAlternate?.(),
  };
  const composerContext: NativeComposerRenderContext = {
    ...actionContext,
    value: controller.composer.value,
    onChangeText: controller.composer.setValue,
    placeholder: labels.composerPlaceholder,
  };

  const content = (
    <>
      {controller.composer.draftConflict ? (
        <View style={[styles.draftConflict, { backgroundColor: theme.colors.warningSurface }]}>
          <Text style={[styles.secondaryText, { color: theme.colors.warning }]}>
            {labels.draftConflict}
          </Text>
          <View style={styles.buttonRow}>
            <ActionButton
              label={labels.useRemote}
              onPress={() => void controller.composer.resolveDraftConflict("use_remote")}
              theme={theme}
              variant="quiet"
            />
            <ActionButton
              label={labels.keepMine}
              onPress={() => void controller.composer.resolveDraftConflict("keep_mine")}
              theme={theme}
              variant="quiet"
            />
          </View>
        </View>
      ) : null}
      {renderComposer ? (
        renderComposer(composerContext)
      ) : (
        <View style={renderActions ? styles.composerRow : styles.composerStack}>
          <TextInput
            accessibilityLabel={labels.composerPlaceholder}
            blurOnSubmit={false}
            multiline
            onChangeText={controller.composer.setValue}
            placeholder={labels.composerPlaceholder}
            placeholderTextColor={theme.colors.mutedText}
            style={[styles.composerInput, { color: theme.colors.text }]}
            value={controller.composer.value}
          />
          {renderActions ? (
            renderActions(actionContext)
          ) : (
            <DefaultComposerActions {...actionContext} />
          )}
        </View>
      )}
    </>
  );

  if (renderComposer) {
    return <>{content}</>;
  }

  if (renderSurface) {
    return renderSurface({ children: content, style: styles.composerContainer });
  }

  return (
    <View
      style={[
        styles.composerContainer,
        { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
      ]}
    >
      {content}
    </View>
  );
}

function DefaultComposerActions(context: NativeComposerActionContext) {
  return (
    <View style={styles.composerToolbar}>
      <View style={styles.buttonWrap}>
        <ActionButton
          accessibilityLabel={context.labels.attachDocument}
          label="＋"
          onPress={() => context.onAttachDocument()}
          theme={context.theme}
          variant="quiet"
          disabled={context.busy}
        />
        <ActionButton
          accessibilityLabel={context.labels.attachImage}
          label="▧"
          onPress={() => context.onAttachImage()}
          theme={context.theme}
          variant="quiet"
          disabled={context.busy}
        />
        {context.accessory}
      </View>
      <View style={styles.buttonWrap}>
        <ActionButton
          label={
            context.paused ? context.labels.resume : (context.labels.stop ?? context.labels.pause)
          }
          onPress={() => context.onTogglePause()}
          theme={context.theme}
          variant="quiet"
          disabled={context.busy}
        />
        {context.alternateSubmitLabel !== null ? (
          <ActionButton
            label={context.alternateSubmitLabel}
            onPress={() => context.onAlternateSubmit()}
            theme={context.theme}
            variant="quiet"
            disabled={!context.canSubmit}
          />
        ) : null}
        <ActionButton
          label={context.submitLabel}
          onPress={() => context.onSubmit()}
          theme={context.theme}
          disabled={!context.canSubmit}
        />
      </View>
    </View>
  );
}

/** A turn's unloaded steps: loaded (and kept) when the reader asks. */
export function TurnStepsAction({
  item,
  theme,
}: {
  item: Extract<TimelineItem, { kind: "turn-steps" }>;
  theme: OpenGeniNativeTheme;
}) {
  const t = useOpenGeniText();
  const release = useRef<(() => void) | null>(null);
  useEffect(() => () => release.current?.(), []);
  if (item.state === "complete") return null;
  const label =
    item.state === "loading"
      ? t("timeline.turnSteps.loadingSteps")
      : item.state === "error"
        ? `${t("timeline.turnSteps.couldNotLoadSteps")} ${t("timeline.turnSteps.retry")}`
        : item.state === "partial"
          ? t("timeline.turnSteps.showEarlierSteps")
          : t("timeline.turnSteps.showSteps");
  return (
    <ActionButton
      compact
      disabled={item.state === "loading"}
      label={label}
      onPress={() => {
        release.current ??= item.retain();
        item.load();
      }}
      theme={theme}
      variant="quiet"
    />
  );
}
