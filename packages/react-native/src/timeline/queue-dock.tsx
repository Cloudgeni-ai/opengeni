import type { ResourceRef, SessionTurn } from "@opengeni/sdk";
import {
  isStoredImage,
  useSteerAllQueued,
  useStoredFiles,
  type ComposerState,
  type StoredFileSource,
  type useTurnQueue,
} from "@opengeni/react/session";
import {
  QUEUE_ITEM_CONTENT_UNAVAILABLE,
  QUEUE_REPLACE_DRAFT_COPY,
  queueItemContent,
  queuedTurnPresentation,
  queueNeighborAnchors,
} from "@opengeni/react/queue-presentation-model";
import { useOpenGeniText } from "@opengeni/react/messages";
import { useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { Button } from "./controls";
import { Icon, type NativeIconName } from "./icon";
import { blendOver, withAlpha } from "./primitives";
import { CompactSignalsContext } from "./session-signals";
import { fontStyle, useNativeTimelineTheme } from "./theme";
import { useNativeTimelineMessages } from "./messages";
import type { NativeAnnotationLike } from "./annotations";
import { StoredFileImage } from "../stored-file-image";
import { touchTargetSlop, MIN_TOUCH_TARGET, TEXT_CONTROL_SLOP } from "./touch-target";

/* ----------------------------------------------------------------------------
   The web session-chrome queue dock above the composer: a "N queued · Steer"
   chip, then each waiting prompt on one line with Move up/down, Steer, Edit
   (back into the composer, confirming before it replaces a draft) and Remove.
   Which turns count, their text and the move anchors are the shared queue
   model. Under one Send (`singleSend`) waiting messages offer no Steer.
   -------------------------------------------------------------------------- */

type TurnQueue = ReturnType<typeof useTurnQueue>;

/** The composer surface the dock checks prompts out into. */
export type QueueDockComposer = Pick<
  ComposerState,
  "draftRevision" | "hasDraftContent" | "applyDraft" | "draftPersistence" | "optimisticMessages"
>;

export function QueueDock({
  queue,
  composer,
  onComposerFocus,
  onReviewAnnotations,
  leading,
  singleSend = false,
  fileSource,
}: {
  queue: TurnQueue;
  /** Where the chat's stored files are read from, so queued images show their picture. */
  fileSource?: StoredFileSource | undefined;
  composer?: QueueDockComposer | undefined;
  onComposerFocus?: (() => void) | undefined;
  /** Show a waiting message's quotes and notes. */
  onReviewAnnotations?: ((annotations: readonly NativeAnnotationLike[]) => void) | undefined;
  /** Chips sharing the queue chip's row (goal, agents, commands). */
  leading?: ReactNode;
  /** One Send and nothing to choose: no Steer on waiting messages. */
  singleSend?: boolean | undefined;
}) {
  const theme = useNativeTimelineTheme();
  const m = useNativeTimelineMessages();
  const c = theme.colors;
  const [open, setOpen] = useState(true);
  const t = useOpenGeniText();
  const [replaceDraftFor, setReplaceDraftFor] = useState<string | null>(null);
  const steerAll = useSteerAllQueued(queue, composer?.optimisticMessages, !singleSend);
  const { queuedTurns: turns, placingMessages, count } = steerAll;
  const queuedCount = turns.length + placingMessages.length;
  // A failed queue action stays visible until tapped, whether or not prompts
  // are queued (a Steer is never a queue row).
  const mutationError = queue.mutationError ? (
    <Pressable
      hitSlop={TEXT_CONTROL_SLOP}
      accessibilityRole="alert"
      onPress={queue.clearMutationError}
    >
      <Text style={{ ...fontStyle(theme), fontSize: theme.size.xs, color: c["status-failed"] }}>
        {queue.mutationError.message}
      </Text>
    </Pressable>
  ) : null;
  if (queuedCount === 0) {
    if (!mutationError) {
      return leading ? <View style={{ flexDirection: "row" }}>{leading}</View> : null;
    }
    return (
      <View style={{ gap: 6 }}>
        {leading ? <View style={{ flexDirection: "row" }}>{leading}</View> : null}
        {mutationError}
      </View>
    );
  }
  // The compact signal chip text (goal, agents and the queue share one row).
  const small = { ...fontStyle(theme, 500), fontSize: 13, color: c.fg };
  const canEdit =
    composer !== undefined &&
    composer.draftPersistence !== "disabled" &&
    composer.draftPersistence !== "local";
  const checkout = async (turnId: string, replaceDraft: boolean) => {
    if (!canEdit) return;
    const draft = await queue.editTurn(turnId, {
      expectedDraftRevision: composer.draftRevision,
      replaceDraft,
    });
    if (draft) {
      composer.applyDraft(draft);
      onComposerFocus?.();
    }
  };
  const edit = (turn: SessionTurn) => {
    if (!canEdit) return;
    if (composer.hasDraftContent()) setReplaceDraftFor(turn.id);
    else void checkout(turn.id, false);
  };
  return (
    <View style={{ gap: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <CompactSignalsContext.Provider value={true}>{leading}</CompactSignalsContext.Provider>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            minHeight: 30,
            borderRadius: 15,
            backgroundColor: c["surface-2"],
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: open }}
            accessibilityLabel={t("counts.queuedPrompts", { count: queuedCount })}
            onPress={() => setOpen((value) => !value)}
            hitSlop={{ top: 7, bottom: 7 }}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              minHeight: 30,
              paddingLeft: 10,
              paddingRight: 6,
            }}
          >
            <Icon scaleWithText name="list-ordered" size={13} color={c["fg-muted"]} />
            <Text style={small}>{t("sessionChrome.queuedCount", { count: queuedCount })}</Text>
          </Pressable>
          {singleSend ? (
            <View style={{ width: 4 }} />
          ) : (
            <>
              <View style={{ width: 1, height: 14, backgroundColor: c.border }} />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  count > 1
                    ? t("sessionChrome.steerAllQueuedMessages", { count })
                    : t("sessionChrome.steerLatestQueuedMessage")
                }
                accessibilityHint={t(
                  count > 1 ? "sessionChrome.steerAllTip" : "sessionChrome.steerTip",
                )}
                accessibilityState={{ disabled: steerAll.disabled, busy: steerAll.pending }}
                disabled={steerAll.disabled}
                onPress={steerAll.steer}
                hitSlop={{ top: 7, bottom: 7 }}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  minHeight: 30,
                  paddingLeft: 6,
                  paddingRight: 10,
                }}
              >
                {steerAll.pending ? (
                  <ActivityIndicator size="small" color={c["fg-muted"]} />
                ) : (
                  <Icon scaleWithText name="corner-down-right" size={13} color={c["fg-muted"]} />
                )}
                <Text style={small}>
                  {count > 1 ? t("sessionChrome.steerCount", { count }) : m.steer}
                </Text>
              </Pressable>
            </>
          )}
        </View>
      </View>
      {open ? (
        <View
          accessibilityLabel={m.queuedPrompts}
          style={{
            borderRadius: theme.radius.lg,
            // Opaque: the dock floats over scrolling conversation.
            backgroundColor: blendOver(c.bg, c["surface-2"], 0.6),
            paddingHorizontal: 8,
            paddingVertical: 2,
          }}
        >
          {turns.map((turn, index) => {
            const presentation = queuedTurnPresentation(t, turn);
            const voice = presentation.kind !== "prompt";
            const pending = queue.mutationFor(turn.id);
            const busy = pending !== null;
            const { beforeUp, beforeDown } = queueNeighborAnchors(turns, index);
            const annotationCount = turn.annotations?.length ?? 0;
            const content = queueItemContent(presentation.text, annotationCount);
            const label =
              content === "text"
                ? presentation.text
                : content === "annotations"
                  ? t("counts.timelineAnnotations", { count: annotationCount })
                  : QUEUE_ITEM_CONTENT_UNAVAILABLE(t);
            return (
              <View key={turn.id} style={{ gap: 4 }}>
                <View
                  style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingLeft: 6 }}
                >
                  {voice ? (
                    <Icon scaleWithText name="audio-lines" size={12} color={c.accent} />
                  ) : (
                    <Text
                      style={{
                        ...fontStyle(theme, 400, "mono"),
                        fontSize: 10,
                        color: c["fg-subtle"],
                      }}
                    >
                      {index + 1}
                    </Text>
                  )}
                  <Text
                    numberOfLines={1}
                    style={{
                      ...fontStyle(theme),
                      flex: 1,
                      fontSize: theme.size.xs,
                      lineHeight: 16,
                      color: content === "unavailable" ? c["fg-muted"] : c.fg,
                      fontStyle: content === "unavailable" ? "italic" : "normal",
                    }}
                  >
                    {label}
                  </Text>
                  {annotationCount > 0 && onReviewAnnotations ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t("timelineAnnotations.reviewCountlabel", {
                        countLabel: t("counts.annotations", { count: annotationCount }),
                      })}
                      hitSlop={touchTargetSlop(MIN_TOUCH_TARGET, 22)}
                      onPress={() => onReviewAnnotations(turn.annotations ?? [])}
                      style={({ pressed }) => ({
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 3,
                        minHeight: 22,
                        paddingHorizontal: 7,
                        borderRadius: 11,
                        backgroundColor: c["accent-soft"],
                        opacity: pressed ? 0.6 : 1,
                      })}
                    >
                      <Icon scaleWithText name="quote" size={10} color={c["fg-muted"]} />
                      <Text
                        style={{
                          ...fontStyle(theme, 500),
                          fontSize: 11,
                          color: c["fg-muted"],
                          fontVariant: ["tabular-nums"],
                        }}
                      >
                        {annotationCount}
                      </Text>
                    </Pressable>
                  ) : null}
                  {turns.length > 1 ? (
                    <>
                      <RowAction
                        icon="arrow-up"
                        label={t("sessionChrome.moveQueuedPromptIndexUp", { index: index + 1 })}
                        disabled={busy || index === 0}
                        onPress={() => void queue.moveTurn(turn.id, beforeUp)}
                      />
                      <RowAction
                        icon="arrow-down"
                        label={t("sessionChrome.moveQueuedPromptIndexDown", { index: index + 1 })}
                        disabled={busy || index >= turns.length - 1}
                        onPress={() => void queue.moveTurn(turn.id, beforeDown)}
                      />
                    </>
                  ) : null}
                  {singleSend ? null : (
                    <RowAction
                      icon="corner-down-right"
                      label={t("sessionChrome.steerQueuedPromptIndex", { index: index + 1 })}
                      disabled={busy}
                      busy={pending === "steer"}
                      onPress={() => void queue.steerTurn(turn.id)}
                    />
                  )}
                  {canEdit ? (
                    <RowAction
                      icon="pencil"
                      label={t("sessionChrome.editQueuedPromptIndex", { index: index + 1 })}
                      disabled={busy}
                      busy={pending === "edit"}
                      onPress={() => edit(turn)}
                    />
                  ) : null}
                  <RowAction
                    icon="trash-2"
                    label={t("sessionChrome.removeQueuedPromptIndex", { index: index + 1 })}
                    disabled={busy}
                    busy={pending === "delete"}
                    onPress={() => void queue.removeTurn(turn.id)}
                  />
                </View>
                {fileSource && turn.resources.length > 0 ? (
                  <QueuedTurnFiles source={fileSource} resources={turn.resources} />
                ) : null}
                {canEdit && replaceDraftFor === turn.id ? (
                  <View
                    style={{
                      gap: 4,
                      padding: 8,
                      marginBottom: 4,
                      borderRadius: theme.radius.sm,
                      borderWidth: 1,
                      borderColor: withAlpha(c["status-waiting"], 0.3),
                      backgroundColor: withAlpha(c["status-waiting"], 0.1),
                    }}
                  >
                    <Text style={{ ...fontStyle(theme), fontSize: theme.size.xs, color: c.fg }}>
                      {QUEUE_REPLACE_DRAFT_COPY(t).title}
                    </Text>
                    <Text
                      style={{ ...fontStyle(theme), fontSize: theme.size.xs, color: c["fg-muted"] }}
                    >
                      {QUEUE_REPLACE_DRAFT_COPY(t).detail}
                    </Text>
                    <View
                      style={{
                        flexDirection: "row",
                        justifyContent: "flex-end",
                        gap: 6,
                        marginTop: 4,
                      }}
                    >
                      <Button
                        label={QUEUE_REPLACE_DRAFT_COPY(t).keep}
                        variant="ghost"
                        onPress={() => setReplaceDraftFor(null)}
                      />
                      <Button
                        label={QUEUE_REPLACE_DRAFT_COPY(t).replace}
                        variant="primary"
                        onPress={() => {
                          setReplaceDraftFor(null);
                          void checkout(turn.id, true);
                        }}
                      />
                    </View>
                  </View>
                ) : null}
              </View>
            );
          })}
          {placingMessages.map((message) => (
            <View
              key={message.clientEventId}
              style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingLeft: 6 }}
            >
              <ActivityIndicator size="small" color={c["fg-muted"]} />
              <Text
                numberOfLines={1}
                style={{
                  ...fontStyle(theme),
                  flex: 1,
                  fontSize: theme.size.xs,
                  color: c["fg-muted"],
                }}
              >
                {message.text.trim() || t("sessionChrome.placingInQueue")}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
      {mutationError}
    </View>
  );
}

/** A web IconAction at touch size: icon, optional text, a spinner while busy. */
function RowAction(props: {
  icon: NativeIconName;
  label: string;
  text?: string | undefined;
  disabled?: boolean | undefined;
  busy?: boolean | undefined;
  onPress: () => void;
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: Boolean(props.disabled), busy: Boolean(props.busy) }}
      disabled={props.disabled}
      onPress={props.onPress}
      hitSlop={touchTargetSlop(30, 32)}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 4,
        minWidth: 30,
        minHeight: 32,
        paddingHorizontal: props.text ? 6 : 0,
        borderRadius: theme.radius.sm,
        backgroundColor: pressed ? c.hover : "transparent",
        opacity: props.disabled && !props.busy ? 0.4 : 1,
      })}
    >
      {props.busy ? (
        <ActivityIndicator size="small" color={c["fg-muted"]} />
      ) : (
        <Icon name={props.icon} size={14} color={c.fg} scaleWithText={Boolean(props.text)} />
      )}
      {props.text ? (
        <Text style={{ ...fontStyle(theme), fontSize: theme.size.xs, color: c.fg }}>
          {props.text}
        </Text>
      ) : null}
    </Pressable>
  );
}

/**
 * A queued message's images as small pictures from the server. Other files
 * are not repeated here, so a row without images keeps its height.
 */
function QueuedTurnFiles({
  source,
  resources,
}: {
  source: StoredFileSource;
  resources: readonly ResourceRef[];
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const fileIds = resources.flatMap((resource) =>
    resource.kind === "file" ? [resource.fileId] : [],
  );
  const { files, ready } = useStoredFiles(source, fileIds);
  if (!ready) return null;
  const shown = fileIds.flatMap((fileId, index) => {
    const file = files.get(fileId);
    return file && isStoredImage(file) ? [{ file, key: `${index}:${fileId}` }] : [];
  });
  if (shown.length === 0) return null;
  return (
    <View
      style={{ flexDirection: "row", flexWrap: "wrap", gap: 4, paddingLeft: 6, paddingBottom: 4 }}
    >
      {shown.map(({ file, key }) => (
        <View
          key={key}
          accessibilityRole="image"
          accessibilityLabel={file.filename}
          style={{
            width: 36,
            height: 36,
            borderRadius: theme.radius.sm,
            overflow: "hidden",
            borderWidth: 1,
            borderColor: c.border,
            backgroundColor: c["surface-2"],
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <StoredFileImage
            source={source}
            file={file}
            style={{ width: "100%", height: "100%" }}
            fallback={<Icon name="image" size={14} color={c["fg-subtle"]} />}
          />
        </View>
      ))}
    </View>
  );
}
