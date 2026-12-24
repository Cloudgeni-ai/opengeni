import { useOpenGeniText } from "@opengeni/react/messages";
import type { TimelineGroup } from "@opengeni/react/session";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  KeyboardAvoidingView,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useAnswerNotUsedAlert } from "../answer-not-used-alert";
import { DEFAULT_OPENGENI_NATIVE_LABELS, DEFAULT_OPENGENI_NATIVE_THEME } from "../presentation";
import { ActionButton } from "./action-button";
import { OpenGeniNativeAttachmentStrip } from "./attachments";
import { Composer } from "./composer";
import { ApprovalSurface, HumanInputWorkspace } from "./decisions";
import { ConnectionBanner, SessionSurfaces } from "./queue";
import { styles } from "./styles";
import { TimelineGroupRow, timelineGroupKey } from "./timeline-rows";
import { NO_COMPOSER_INSETS, type OpenGeniNativeSessionViewProps } from "./types";

export function NativeSessionViewBody({
  controller,
  theme = DEFAULT_OPENGENI_NATIVE_THEME,
  labels: labelOverrides,
  header,
  composerAccessory,
  composerSafeAreaInsets = NO_COMPOSER_INSETS,
  renderComposer,
  renderComposerActions,
  renderComposerSurface,
  renderTool,
  renderMessage,
  summarizeTurn,
  formatError,
  keyboardVerticalOffset = 0,
  testID,
}: OpenGeniNativeSessionViewProps) {
  const t = useOpenGeniText();
  useAnswerNotUsedAlert(controller.humanInput);
  const labels = useMemo(
    () => ({ ...DEFAULT_OPENGENI_NATIVE_LABELS(t), ...labelOverrides }),
    [t, labelOverrides],
  );
  const listRef = useRef<FlatList<TimelineGroup>>(null);
  const followTail = useRef(true);
  const humanInputRequests = controller.humanInput.requests;
  const humanInputRequestKey = humanInputRequests.map((request) => request.id).join("|");
  const [humanInputOpen, setHumanInputOpen] = useState(true);
  const humanInputExpanded = humanInputRequests.length > 0 && humanInputOpen;
  const auxiliarySurfacesVisible =
    controller.queue.queue.length > 0 ||
    (controller.queue.effectiveControl?.state === "paused" &&
      controller.queue.effectiveControl.resumeOptions.length > 1);

  useEffect(() => {
    if (humanInputRequestKey) setHumanInputOpen(true);
  }, [humanInputRequestKey]);

  const onScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    followTail.current = contentSize.height - (contentOffset.y + layoutMeasurement.height) < 96;
  }, []);

  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      keyboardVerticalOffset={keyboardVerticalOffset}
      style={[styles.root, { backgroundColor: theme.colors.background }]}
      testID={testID}
    >
      {header}
      <View style={styles.body}>
        <View style={styles.timelineColumn}>
          <View style={styles.timelineStage}>
            <ConnectionBanner
              controller={controller}
              formatError={formatError}
              labels={labels}
              theme={theme}
            />
            <View style={humanInputExpanded ? styles.timelineHidden : styles.timeline}>
              <FlatList
                contentContainerStyle={[
                  styles.timelineContent,
                  renderComposer ? styles.timelineContentNativeComposer : null,
                  controller.timelineGroups.length === 0 && styles.emptyTimeline,
                ]}
                data={controller.timelineGroups}
                keyboardDismissMode="interactive"
                keyboardShouldPersistTaps="handled"
                keyExtractor={timelineGroupKey}
                ListHeaderComponent={
                  controller.hasOlder ? (
                    <ActionButton
                      label={controller.loadingOlder ? labels.loadingEarlier : labels.loadEarlier}
                      onPress={() => void controller.loadOlder()}
                      theme={theme}
                      disabled={controller.loadingOlder}
                      variant="quiet"
                    />
                  ) : undefined
                }
                ListEmptyComponent={
                  controller.initialLoading ? (
                    <ActivityIndicator color={theme.colors.accent} />
                  ) : (
                    <View accessible accessibilityRole="summary" style={styles.emptyState}>
                      <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>
                        {labels.emptyTitle}
                      </Text>
                      <Text
                        style={[styles.emptyDescription, { color: theme.colors.secondaryText }]}
                      >
                        {labels.emptyDescription}
                      </Text>
                    </View>
                  )
                }
                onContentSizeChange={() => {
                  if (followTail.current) listRef.current?.scrollToEnd({ animated: true });
                }}
                onScroll={onScroll}
                ref={listRef}
                renderItem={({ item }) => (
                  <TimelineGroupRow
                    group={item}
                    labels={labels}
                    renderMessage={renderMessage}
                    renderTool={renderTool}
                    summarizeTurn={summarizeTurn}
                    theme={theme}
                  />
                )}
                scrollEventThrottle={32}
                style={styles.timeline}
              />
            </View>
            {humanInputRequests.length > 0 ? (
              <HumanInputWorkspace
                expanded={humanInputOpen}
                labels={labels}
                onRespond={(requestId, response) =>
                  void controller.humanInput.respond(requestId, response)
                }
                onToggle={() => setHumanInputOpen((current) => !current)}
                requests={humanInputRequests}
                respondingRequestId={controller.humanInput.respondingRequestId}
                theme={theme}
              />
            ) : null}
            {controller.approvals.length > 0 ? (
              <View pointerEvents="box-none" style={styles.approvalOverlay}>
                <ApprovalSurface controller={controller} labels={labels} theme={theme} />
              </View>
            ) : null}
          </View>
          {auxiliarySurfacesVisible ? (
            <ScrollView
              contentContainerStyle={styles.sessionSurfacesContent}
              keyboardShouldPersistTaps="handled"
              style={styles.sessionSurfaces}
            >
              <SessionSurfaces controller={controller} labels={labels} theme={theme} />
            </ScrollView>
          ) : null}
          <View
            style={[
              styles.composerDock,
              {
                backgroundColor: theme.colors.background,
                borderTopColor: theme.colors.border,
                borderTopWidth: StyleSheet.hairlineWidth,
                paddingBottom: Math.max(8, composerSafeAreaInsets.bottom),
                paddingLeft: Math.max(12, composerSafeAreaInsets.left + 12),
                paddingRight: Math.max(12, composerSafeAreaInsets.right + 12),
              },
            ]}
          >
            <OpenGeniNativeAttachmentStrip
              attachments={controller.attachments}
              labels={labels}
              onRemoveRestoredResource={controller.composer.removeRestoredResource}
              restoredResources={controller.composer.restoredResources}
              fileSource={controller.composer.fileSource}
              theme={theme}
            />
            <Composer
              accessory={composerAccessory}
              controller={controller}
              labels={labels}
              renderActions={renderComposerActions}
              renderComposer={renderComposer}
              renderSurface={renderComposerSurface}
              theme={theme}
            />
          </View>
        </View>
      </View>
    </KeyboardAvoidingView>
  );
}
