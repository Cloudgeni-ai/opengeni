import {
  defaultChatComposerMessages,
  type ChatComposerMessages,
} from "@opengeni/react/composer-messages";
import { useOpenGeniText } from "@opengeni/react/messages";
import { GlassView } from "expo-glass-effect";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentRef,
  type ReactNode,
  type Ref,
} from "react";
import {
  ActivityIndicator,
  Keyboard,
  Platform,
  Pressable,
  StatusBar,
  Text,
  TextInput,
  TurboModuleRegistry,
  useWindowDimensions,
  View,
  type ViewProps,
  type ViewStyle,
} from "react-native";
import Animated, {
  KeyboardState,
  useAnimatedKeyboard,
  useAnimatedStyle,
} from "react-native-reanimated";
import { Button } from "./controls";
import { Icon, type NativeIconName } from "./icon";
import { withAlpha } from "./primitives";
import {
  ACCESSIBILITY_FONT_SCALE,
  fontStyle,
  useLabelLines,
  useNativeTimelineTheme,
  useTextLayoutKey,
  useTextFieldSelectionColors,
} from "./theme";
import type { NativeVoiceInput } from "../voice-input";
import { textScale } from "../text-scale";
import type { NativePickedFile } from "../adapters";
import { useNativeTimelineMessages, type NativeTimelineMessages } from "./messages";
import { useNativeAgentCall } from "../realtime/agent-call-context";
import { useComposerImagePaste } from "./paste";
import { composerFieldSize } from "./composer-field-size";
import { composerAlternateSend, composerTrailingMode } from "./composer-state";
import {
  keyboardLiftPadding,
  useNativeKeyboardFrame,
  type NativeKeyboardFrame,
} from "./keyboard-frame";
import { platformTouchGap, platformTouchTarget, touchTargetSlop } from "./touch-target";
import { SCROLL_EDGE_PX, ScrollEdgeBand, useLiquidGlass } from "./scroll-edge";

/* ----------------------------------------------------------------------------
   The session composer, designed for each platform rather than copied from
   the web card. It keeps the web composer's behaviour and copy (the shared
   message catalog): one field, leading actions, the model pill, and a single
   trailing action that sends, stops a running workstream, or resumes one
   paused elsewhere.

   iOS 26+: a floating Liquid Glass surface the conversation scrolls under.
   Older iOS or Reduce Transparency: the same shape on a solid raised surface.
   Android: a Material 3 filled container (no glass, no border).
   -------------------------------------------------------------------------- */

export interface SessionComposerProps {
  value: string;
  onChangeText: (value: string) => void;
  onSend: () => void;
  canSend: boolean;
  sending?: boolean | undefined;
  placeholder?: string | undefined;
  /** Run state drives the trailing action: stop while running, resume when paused. */
  running?: boolean | undefined;
  /**
   * The other way to send while the agent works, shown beside Send once there
   * is something to send: `queue` when Send steers, `steer` when Send queues,
   * `null` when Send is not taking its busy path. Pass the composer's
   * `alternateSend` and `sendAlternate`; omit to offer Send only.
   */
  alternateSend?: "queue" | "steer" | null | undefined;
  onAlternateSend?: (() => void) | undefined;
  paused?: boolean | undefined;
  onPause?: (() => void) | undefined;
  /**
   * Stop the run: the chat is left idle, not paused, and nothing starts again
   * until the next message. Offered instead of `onPause` when set.
   */
  onStop?: (() => void) | undefined;
  onResume?: (() => void) | undefined;
  /** Stop, Pause or Resume is in flight. */
  pauseBusy?: boolean | undefined;
  /** Leading toolbar content; defaults to an attach button when `onAttach` is set. */
  renderLeading?: (() => ReactNode) | undefined;
  onAttach?: (() => void) | undefined;
  /** Content between leading actions and the trailing action (model/options pill). */
  options?: ReactNode;
  /**
   * `options` will show, but what it says is not known yet (the chat's model is
   * still loading). The composer keeps the options' room from its first paint,
   * so it does not grow, and push up what sits above it, when they arrive.
   * Without it, no `options` means none, and the composer is one row.
   */
  optionsPending?: boolean | undefined;
  /** Rendered inside the surface above the field (attachment chips, annotations). */
  header?: ReactNode;
  /**
   * Rendered above the surface (queue, approvals, status dock). It is as tall
   * as its content up to the room the composer leaves: a floating composer is
   * never taller than its container (the screen under the chat header, minus
   * the keyboard), and a child styled `flexShrink: 1` gives up height first.
   */
  above?: ReactNode;
  /**
   * `above` shows something now (a waiting approval). The composer then keeps
   * the room over its surface from the paint that shows it. Without it, a
   * floating composer learns this by measuring `above`, and on a busy device
   * the content can paint once before it moves up to make that room.
   */
  aboveVisible?: boolean | undefined;
  bottomInset?: number | undefined;
  /** Distance from the composer's container bottom to the window bottom (tab bars). */
  keyboardBottomOffset?: number | undefined;
  autoFocus?: boolean | undefined;
  /** Horizontal page inset around the surface (default 12). */
  inset?: number | undefined;
  /** Lift above the keyboard (bottom-docked composer). Off for an inline card. */
  liftWithKeyboard?: boolean | undefined;
  /**
   * Float over the conversation (absolute, transparent around the surface) so
   * content scrolls beneath it. The host reads the occupied height from
   * `onHeightChange` to inset its scroll content.
   */
  floating?: boolean | undefined;
  onHeightChange?: ((height: number) => void) | undefined;
  /**
   * Draw the scroll-edge fade above a floating glass composer (default true).
   * A host that draws it itself, under controls floating over its content
   * (the session screen's chips and jump buttons), turns this off so the fade
   * never dims them.
   */
  scrollEdge?: boolean | undefined;
  /** Rendered inside the surface under the header (draft conflict, notices). */
  below?: ReactNode;
  /** The message field, for hosts that focus it (queue Edit, replies). */
  inputRef?: Ref<ComponentRef<typeof TextInput>> | undefined;
  /** The shared composer catalog; hosts translate by overriding entries. */
  messages?: Partial<ChatComposerMessages> | undefined;
  /** Called when the trailing action fires (host haptics). */
  onActionFeedback?: (() => void) | undefined;
  /** Dictation: a mic beside the leading actions, and the recording strip while it runs. */
  voice?: NativeVoiceInput | undefined;
  /** Images pasted into the field (iOS), added as attachments. */
  onPasteImages?: ((files: NativePickedFile[]) => void) | undefined;
  /**
   * A voice call with the agent from the composer itself. With nothing to
   * send and nothing to pause or resume, the trailing action becomes the call
   * button (as native chat apps offer voice), so a new conversation can start
   * as a call. `active` marks that this conversation is already on a call:
   * the button then returns to it.
   */
  call?: ComposerCall | undefined;
}

export interface ComposerCall {
  onPress: () => void;
  /**
   * The session this button calls (and its workspace when not the call
   * provider's current one). While the composer shows it, that call is
   * prepared in advance where the voice model's route can, so pressing call
   * connects faster (see `NativeAgentCallProvider`'s `prepareCalls`).
   */
  sessionId?: string | undefined;
  workspaceId?: string | undefined;
  /** This conversation is on a call; the button returns to it. */
  active?: boolean | undefined;
  /**
   * The call is live or reconnecting. Stop is not offered meanwhile (the call
   * owns the trailing button); it comes back when the call ends or fails.
   */
  live?: boolean | undefined;
  /** Starting the call (creating its conversation, connecting). */
  busy?: boolean | undefined;
  disabled?: boolean | undefined;
}

/**
 * A floating surface for composer-adjacent chrome: glass on iOS 26, a solid
 * raised surface elsewhere.
 */
export function ComposerSurface({
  children,
  radius,
  style,
}: {
  children: ReactNode;
  radius: number;
  style?: ViewStyle | undefined;
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const glass = useLiquidGlass();
  if (glass) {
    // Hosts must keep this surface's ancestors free of animated opacity: iOS
    // does not render glass that was mounted beneath a fading parent.
    // The glass keeps the appearance it was created with, so a change of
    // light or dark mounts a fresh one.
    return (
      <GlassView
        key={theme.scheme}
        glassEffectStyle="regular"
        colorScheme={theme.scheme}
        style={[{ borderRadius: radius }, style]}
      >
        {children}
      </GlassView>
    );
  }
  const android = Platform.OS === "android";
  return (
    <View
      style={[
        {
          borderRadius: radius,
          // Material 3 surfaceContainerHigh: a filled tonal surface, no outline.
          backgroundColor: android ? c["surface-2"] : c["surface-1"],
          ...(android
            ? null
            : {
                borderWidth: 0.5,
                borderColor: c.border,
                shadowColor: "#000",
                shadowOpacity: theme.scheme === "dark" ? 0 : 0.08,
                shadowRadius: 12,
                shadowOffset: { width: 0, height: 4 },
              }),
        },
        style,
      ]}
    >
      {children}
    </View>
  );
}

/** The dock's padding above its content, when `above` shows something. */
const DOCK_TOP_PX = 6;
/** Between `above` and the surface, when `above` shows something. */
const DOCK_GAP_PX = 8;
/**
 * The most an empty `above` can be given and still count as empty: the room
 * it would take back, plus a point because layout rounds to physical pixels
 * (at 2.625× a 14pt squeeze lays out as 14.095pt).
 */
const DOCK_ROOM_TO_SHOW_PX = DOCK_TOP_PX + DOCK_GAP_PX + 1;

/**
 * Whether `SessionComposer`'s `above` slot counts as empty after it lays out
 * at `height`. Exported for its layout test.
 */
export function composerAboveEmpty(wasEmpty: boolean, height: number): boolean {
  return height === 0 || (wasEmpty && height <= DOCK_ROOM_TO_SHOW_PX);
}
/** The dock's padding and gap above its surface, for its layout test. */
export function composerDockRoom(aboveEmpty: boolean) {
  return { paddingTop: aboveEmpty ? 0 : DOCK_TOP_PX, gap: aboveEmpty ? 0 : DOCK_GAP_PX };
}

export function SessionComposer(props: SessionComposerProps) {
  const { prepareCall } = useNativeAgentCall();
  const callSessionId = props.call?.sessionId;
  const callWorkspaceId = props.call?.workspaceId;
  useEffect(
    () => (callSessionId ? prepareCall(callSessionId, callWorkspaceId) : undefined),
    [callSessionId, callWorkspaceId, prepareCall],
  );
  const theme = useNativeTimelineTheme();
  const textFieldColors = useTextFieldSelectionColors();
  const m = useNativeTimelineMessages();
  const c = theme.colors;
  const ios = Platform.OS === "ios";
  const pasteInputId = useComposerImagePaste(props.onPasteImages);
  // One line of the field at the person's text size (the line height scales with it).
  const { fontScale, height: windowHeight } = useWindowDimensions();
  const line = Math.ceil(22 * fontScale);
  const keyboard = useKeyboardMetrics();
  // Lines the placeholder wraps to at the field's width and text size. An empty
  // field stays one line, so a prompt that wraps shows on one line, cut short.
  const [placeholderLines, setPlaceholderLines] = useState(1);
  const floating = props.floating ?? false;
  // Only Liquid Glass lets the conversation scroll beneath the composer, and
  // then under a scroll-edge fade like the system bars: the glass picks up the
  // page color, never legible text behind or below it. A solid surface
  // (Android, older iOS) sits on an opaque band down to the screen edge.
  const glass = useLiquidGlass();
  const seeThrough = floating && glass;
  // An `above` that renders nothing (no queue or approvals) takes no room:
  // the dock then starts at the surface, so controls a host floats just
  // above it (the session's chips) sit over nothing opaque. Empty is the
  // common case, so it starts empty and never moves on open. Once empty, it
  // takes more than the room it would give back, plus a point for layout
  // rounding at fractional display scales, to count as content, so a queue
  // squeezed by the keyboard can't flip it back and forth.
  const [aboveEmpty, setAboveEmpty] = useState(true);
  // Without an `above` at all (the home screen), the dock keeps its padding.
  const roomless = props.above != null && aboveEmpty && !props.aboveVisible;
  const aboveView = useRef<ComponentRef<typeof View>>(null);
  const settleAbove = (height: number) =>
    setAboveEmpty((wasEmpty) => composerAboveEmpty(wasEmpty, height));
  // `onLayout` comes after a paint: content would show without the dock's room
  // and then move. The size is known as soon as React commits, so read it
  // there. The room is still a second commit, which a slow JS thread can leave
  // a paint behind; a host that knows better says so with `aboveVisible`.
  useLayoutEffect(() => {
    if (!roomless) return;
    aboveView.current?.measure((_x, _y, _width, height) => settleAbove(height));
  });
  const restingBottom = composerRestingBottom({ floating, ios, bottomInset: props.bottomInset });
  const Dock = Platform.OS === "android" ? AndroidComposerDock : AnimatedComposerDock;
  const t = useOpenGeniText();
  const messages = { ...defaultChatComposerMessages(t), ...props.messages };
  const fieldSize = ios ? 17 : 16;
  const options = props.options || (props.optionsPending ? <PendingOptions /> : null);
  const compact = !options;
  const voice = props.voice?.available ? props.voice : undefined;
  const capturing =
    voice !== undefined &&
    (voice.status === "recording" ||
      voice.status === "requesting-permission" ||
      voice.status === "transcribing");
  const attach = props.renderLeading ? (
    props.renderLeading()
  ) : props.onAttach ? (
    <ToolbarButton icon="plus" accessibilityLabel={messages.attachFiles} onPress={props.onAttach} />
  ) : null;
  const leading =
    attach || voice ? (
      <>
        {attach}
        {voice ? (
          <ToolbarButton icon="mic" accessibilityLabel={m.dictate} onPress={voice.start} />
        ) : null}
      </>
    ) : null;
  // On Android every control's hit frame is a whole 48 dp box, 8 dp from its
  // neighbours (Material); iOS keeps 44 pt targets packed edge to edge.
  const touchGap = platformTouchGap();
  const spaced = touchGap > 0;
  const fieldBounds = (inline: boolean) => {
    const { height, minHeight, maxHeight } = composerFieldSize({
      line,
      padding: inline ? 14 : 16,
      // The field is a touch target too: a whole one on Android.
      minHeight: Math.max(inline ? 36 : 40, spaced ? platformTouchTarget() : 0),
      hasText: Boolean(props.value),
      windowHeight,
      keyboardHeight: keyboard?.height ?? 0,
    });
    return { minHeight, maxHeight, ...(ios && height !== undefined ? { height } : {}) };
  };
  const placeholder =
    props.placeholder ?? (props.paused ? messages.pausedPlaceholder : m.followUpPlaceholder);
  const fieldText = { ...fontStyle(theme), fontSize: fieldSize, lineHeight: 22 };
  // A prompt longer than the one-line idle field (at accessibility text sizes,
  // or a long host prompt): a text field's own placeholder can only wrap or be
  // clipped, so the composer draws it on one line with an ellipsis instead.
  const promptCut = !props.value && Boolean(placeholder) && placeholderLines > 1;
  const field = (inline: boolean) => (
    <View>
      <TextInput
        {...textFieldColors}
        ref={props.inputRef}
        testID={pasteInputId}
        accessibilityLabel={messages.inputLabel}
        {...(promptCut ? { accessibilityHint: placeholder } : {})}
        value={props.value}
        onChangeText={props.onChangeText}
        placeholder={promptCut ? undefined : placeholder}
        placeholderTextColor={c["fg-subtle"]}
        multiline
        autoFocus={props.autoFocus}
        style={{
          ...fieldText,
          color: c.fg,
          ...(inline
            ? { paddingTop: 7, paddingBottom: 7, paddingHorizontal: 6 }
            : { paddingTop: 14, paddingBottom: 2, paddingHorizontal: 16 }),
          // The field grows with its text up to several lines, then scrolls.
          // On iOS an empty field is pinned to one line; Android sizes it
          // itself, and without a wrapping placeholder that is one line too.
          ...fieldBounds(inline),
          textAlignVertical: inline ? "center" : "top",
        }}
      />
      {promptCut ? (
        <Text
          testID="composer-prompt"
          aria-hidden
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          pointerEvents="none"
          numberOfLines={1}
          ellipsizeMode="tail"
          style={{
            ...fieldText,
            color: c["fg-subtle"],
            position: "absolute",
            top: inline ? 7 : 14,
            left: inline ? 6 : 16,
            right: inline ? 6 : 16,
          }}
        >
          {placeholder}
        </Text>
      ) : null}
      {!props.value && placeholder ? (
        // An invisible copy of the placeholder at the field's width and text
        // size: it counts the lines the prompt wraps to (more than one at
        // accessibility text sizes), which a text field can't report.
        <View
          aria-hidden
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          pointerEvents="none"
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            paddingHorizontal: inline ? 6 : 16,
            opacity: 0,
          }}
        >
          <Text
            onTextLayout={(event) =>
              setPlaceholderLines(Math.max(1, event.nativeEvent.lines.length))
            }
            style={fieldText}
          >
            {placeholder}
          </Text>
        </View>
      ) : null}
    </View>
  );
  const dock = (
    <Dock
      restingBottom={restingBottom}
      keyboardBottomOffset={props.keyboardBottomOffset ?? 0}
      liftWithKeyboard={props.liftWithKeyboard ?? true}
      keyboardTop={keyboard?.screenY}
      windowHeight={windowHeight}
      pointerEvents={floating ? "box-none" : "auto"}
      onLayout={(event) => props.onHeightChange?.(event.nativeEvent.layout.height)}
      style={[
        {
          paddingHorizontal: props.inset ?? 12,
          ...composerDockRoom(roomless),
          backgroundColor: seeThrough ? "transparent" : c.bg,
        },
        floating ? { flexShrink: 1, minHeight: 0 } : null,
      ]}
    >
      {seeThrough ? <ScrollEdgeFade color={c.bg} band={props.scrollEdge ?? true} /> : null}
      {props.above ? (
        <View
          ref={aboveView}
          pointerEvents="box-none"
          onLayout={(event) => settleAbove(event.nativeEvent.layout.height)}
          style={{ flexShrink: 1, minHeight: 0 }}
        >
          {props.above}
        </View>
      ) : null}
      <ComposerSurface radius={compact ? 22 : 24}>
        {props.header}
        {props.below}
        {voice?.hasSavedRecording && voice.status === "error" ? (
          <SavedRecordingStrip voice={voice} />
        ) : voice?.status === "error" && voice.error ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("native.timeline.composer.errorDismiss", { error: voice.error })}
            onPress={voice.clearError}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              paddingHorizontal: 16,
              paddingTop: 10,
            }}
          >
            <Icon scaleWithText name="circle-alert" size={14} color={c["status-failed"]} />
            <Text
              style={{
                ...fontStyle(theme),
                flex: 1,
                fontSize: 13,
                lineHeight: 18,
                color: c["status-failed"],
              }}
            >
              {voice.error}
            </Text>
            <Icon scaleWithText name="x" size={14} color={c["fg-subtle"]} />
          </Pressable>
        ) : null}
        {capturing && voice ? (
          <VoiceStrip voice={voice} />
        ) : compact ? (
          // No options to show: one row, as native messaging apps lay it out.
          <View
            style={{
              flexDirection: "row",
              alignItems: "flex-end",
              paddingHorizontal: 5,
              paddingVertical: 5,
              gap: spaced ? touchGap : 2,
            }}
          >
            {leading ? <ToolbarRow>{leading}</ToolbarRow> : null}
            <View style={{ flex: 1, minWidth: 0 }}>{field(true)}</View>
            <View
              style={{
                paddingBottom: 0,
                flexDirection: "row",
                alignItems: "center",
                gap: Math.max(6, touchGap),
              }}
            >
              <AlternateSendAction {...props} messages={messages} />
              <TrailingAction {...props} messages={messages} />
            </View>
          </View>
        ) : (
          <>
            {field(false)}
            {options && fontScale >= ACCESSIBILITY_FONT_SCALE ? (
              // At accessibility text sizes the options (the model pill) get
              // their own line above the toolbar, so the model's whole name
              // shows instead of a few letters beside the buttons.
              <View
                testID="composer-options-line"
                style={{ flexDirection: "row", paddingHorizontal: 6, minWidth: 0 }}
              >
                {options}
              </View>
            ) : null}
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                paddingLeft: 6,
                paddingRight: 8,
                // On Android the buttons' 48 dp frames keep 8 dp from the
                // field's frame above and reach the surface's bottom edge.
                paddingTop: spaced ? touchGap : 0,
                paddingBottom: spaced ? 0 : 8,
                minHeight: 44,
                gap: spaced ? touchGap : 2,
              }}
            >
              {leading ? <ToolbarRow>{leading}</ToolbarRow> : null}
              <View style={{ flex: 1, flexDirection: "row", alignItems: "center", minWidth: 0 }}>
                {fontScale >= ACCESSIBILITY_FONT_SCALE ? null : options}
              </View>
              <AlternateSendAction {...props} messages={messages} />
              <TrailingAction {...props} messages={messages} />
            </View>
          </>
        )}
      </ComposerSurface>
    </Dock>
  );
  if (!floating) return dock;
  // Never taller than the room under the chat header: the keyboard's padding
  // comes out of it, and `above` gives up height to fit. The dock shrinks in a
  // box as tall as the room. As a `maxHeight: "100%"` of its own, a room that
  // shrank with the keyboard on the UI thread left it at its old height, its
  // top under the header, until something in it rendered again: Yoga reuses a
  // measured height without checking what a percentage was a percentage of.
  return (
    <View
      pointerEvents="box-none"
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        justifyContent: "flex-end",
      }}
    >
      {dock}
    </View>
  );
}

/**
 * The room of options that are still loading: the model pill itself, unseen,
 * so it is as tall as the real one at every text size.
 */
function PendingOptions() {
  return (
    <View
      testID="composer-options-pending"
      aria-hidden
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={{ opacity: 0 }}
    >
      <ComposerPill label=" " />
    </View>
  );
}

/**
 * The composer's padding below its surface with the keyboard down: a floating
 * iOS composer tucks toward the home indicator like the system bars; Android
 * keeps clear of the gesture handle.
 */
export function composerRestingBottom(input: {
  floating: boolean;
  ios: boolean;
  bottomInset: number | undefined;
}): number {
  const inset = input.bottomInset ?? 0;
  if (!input.floating) return Math.max(16, inset + 4);
  return input.ios ? Math.max(10, inset - 4) : inset + 8;
}

type ComposerDockProps = ViewProps & {
  restingBottom: number;
  keyboardBottomOffset: number;
  liftWithKeyboard: boolean;
  keyboardTop: number | undefined;
  windowHeight: number;
};

function AnimatedComposerDock({ ...props }: ComposerDockProps) {
  // A host's live keyboard frame follows an interactive dismissal; Reanimated's
  // own observer is the fallback.
  const frame = useNativeKeyboardFrame();
  return frame ? (
    <FrameComposerDock {...props} frame={frame} />
  ) : (
    <ReanimatedComposerDock {...props} />
  );
}

function FrameComposerDock({
  frame,
  restingBottom,
  keyboardBottomOffset,
  liftWithKeyboard,
  keyboardTop: _keyboardTop,
  windowHeight: _windowHeight,
  style,
  ...viewProps
}: ComposerDockProps & { frame: NativeKeyboardFrame }) {
  const lift = useAnimatedStyle(() => ({
    paddingBottom: liftWithKeyboard
      ? keyboardLiftPadding({
          keyboardHeight: frame.height.value,
          keyboardBottomOffset,
          restingBottom,
        })
      : restingBottom,
  }));
  return <Animated.View {...viewProps} style={[style, lift]} />;
}

function ReanimatedComposerDock({
  restingBottom,
  keyboardBottomOffset,
  liftWithKeyboard,
  keyboardTop,
  windowHeight,
  style,
  ...viewProps
}: ComposerDockProps) {
  const keyboard = useAnimatedKeyboard();
  // Reanimated tells a new subscriber nothing until the keyboard's next event,
  // so a composer that mounts under a keyboard that is already up (a new chat
  // opened while typing, a screen swapped in after the first Send) read 0 and
  // left Send under the keyboard. React Native's own keyboard state is current
  // from the first render: use it until Reanimated has reported.
  const settledHeight = keyboardTop === undefined ? 0 : Math.max(0, windowHeight - keyboardTop);
  const lift = useAnimatedStyle(() => {
    if (!liftWithKeyboard) return { paddingBottom: restingBottom };
    const height =
      keyboard.state.value === KeyboardState.UNKNOWN ? settledHeight : keyboard.height.value;
    const overlap = height - keyboardBottomOffset;
    return { paddingBottom: overlap > 0 ? overlap + 8 : restingBottom };
  });
  return <Animated.View {...viewProps} style={[style, lift]} />;
}

function AndroidComposerDock({
  restingBottom,
  keyboardBottomOffset,
  liftWithKeyboard,
  keyboardTop,
  windowHeight,
  style,
  onLayout,
  ...viewProps
}: ComposerDockProps) {
  // The activity's Reanimated observer can keep an OPEN height after its last
  // subscriber unmounts. React Native's Keyboard keeps observing the root view.
  const visible = liftWithKeyboard && keyboardTop !== undefined;
  const view = useRef<ComponentRef<typeof View>>(null);
  const [measuredBottom, setMeasuredBottom] = useState<number>();
  const measure = useCallback(() => {
    view.current?.measureInWindow((_x, y, width, height) => {
      if (width > 0 && height > 0) setMeasuredBottom(y + height);
    });
  }, []);
  useLayoutEffect(() => {
    if (visible) measure();
  }, [measure, visible, keyboardTop, windowHeight]);
  // If the host has already resized its container above the keyboard, there
  // is no overlap to pad. A host can also reserve space below the composer.
  const expectedBottom = windowHeight - keyboardBottomOffset;
  const bottom = Math.min(expectedBottom, measuredBottom ?? expectedBottom);
  const overlap = visible ? bottom - (keyboardTop - androidKeyboardCoordinateOffset()) : 0;
  return (
    <View
      {...viewProps}
      ref={view}
      onLayout={(event) => {
        if (liftWithKeyboard) measure();
        onLayout?.(event);
      }}
      style={[style, { paddingBottom: overlap > 0 ? overlap + 8 : restingBottom }]}
    />
  );
}

function androidKeyboardCoordinateOffset(): number {
  // Keyboard.screenY is screen-relative. On RN 0.86+ measureInWindow uses
  // the same origin in edge-to-edge activities; earlier RN versions and
  // non-edge-to-edge activities subtract the top system inset.
  const version = Platform.constants.reactNativeVersion;
  const deviceInfo = TurboModuleRegistry.get("DeviceInfo");
  const constants = deviceInfo?.getConstants?.() as { readonly isEdgeToEdge?: boolean } | undefined;
  if ((version.major > 0 || version.minor >= 86) && constants?.isEdgeToEdge) {
    return 0;
  }
  return StatusBar.currentHeight ?? 0;
}

/**
 * The scroll-edge effect under a floating glass composer: the conversation
 * fades into the page color just above the composer and is fully covered
 * behind and below it, down to the screen edge (or the keyboard).
 */
function ScrollEdgeFade({ color, band }: { color: string; band: boolean }) {
  return (
    <View
      pointerEvents="none"
      style={{
        position: "absolute",
        top: band ? -SCROLL_EDGE_PX : 0,
        left: 0,
        right: 0,
        bottom: 0,
      }}
    >
      {band ? <ScrollEdgeBand color={color} /> : null}
      <View style={{ flex: 1, backgroundColor: color }} />
    </View>
  );
}

/** Apple's smallest touch target, in points. */
const TOOLBAR_TOUCH_TARGET = 44;
/** The visible circle of a {@link ToolbarButton} (shown while pressed). */
const TOOLBAR_CIRCLE = 36;
/** How far a toolbar button's touch target reaches past its circle on each side. */
const TOOLBAR_REACH = (TOOLBAR_TOUCH_TARGET - TOOLBAR_CIRCLE) / 2;

/**
 * The pressable around a round control smaller than the platform's touch
 * target: a whole target and accessibility frame, centred on the circle people
 * see. On iOS (44 pt) negative margins give it only the circle's room in its
 * row, so the layout is the same as the bare circle's. On Android (48 dp) the
 * whole frame is the control's room, so the row's gaps keep neighbouring
 * frames apart.
 */
function touchTarget(size: number): ViewStyle {
  const reach = Math.max(0, (platformTouchTarget() - size) / 2);
  return {
    width: size + 2 * reach,
    height: size + 2 * reach,
    ...(platformTouchGap() > 0 ? null : { margin: -reach }),
    alignItems: "center",
    justifyContent: "center",
  };
}

/**
 * The composer's leading toolbar buttons. On iOS each button takes only its
 * circle's room in the row, so they sit far enough apart (and clear of the
 * field) for every 44 pt target to be whole rather than shared with a
 * neighbour. On Android each takes its whole 48 dp frame, 8 dp apart.
 */
function ToolbarRow({ children }: { children: ReactNode }) {
  const touchGap = platformTouchGap();
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: touchGap > 0 ? touchGap : 2 * TOOLBAR_REACH,
        marginRight: touchGap > 0 ? 0 : TOOLBAR_REACH - 2,
      }}
    >
      {children}
    </View>
  );
}

/**
 * How far a toolbar button grows with the system text size. Its glyph sits
 * beside the field's text, so at accessibility sizes it grows like a label's
 * icon does, but only so far: a round button the size of the text would crowd
 * out the field.
 */
const TOOLBAR_MAX_TEXT_SCALE = 1.5;

/**
 * A quiet round toolbar button (the web composer's leading actions), exported
 * as `ComposerToolbarButton` so a host's own leading buttons (`renderLeading`)
 * look and grow the same. The pressable itself is a 44 pt square, the touch
 * target and accessibility frame, around the 36 pt circle people see; negative
 * margins give it the circle's room in the row. At larger text sizes the glyph
 * and its circle grow with the text, up to 1.5×, and the touch target with them.
 */
export function ToolbarButton({
  icon,
  accessibilityLabel,
  onPress,
}: {
  icon: NativeIconName;
  accessibilityLabel: string;
  onPress: () => void;
}) {
  const theme = useNativeTimelineTheme();
  const { fontScale } = useWindowDimensions();
  const scale = Math.max(1, textScale(fontScale, TOOLBAR_MAX_TEXT_SCALE));
  const circle = Math.round(TOOLBAR_CIRCLE * scale);
  const target = Math.max(platformTouchTarget(), circle);
  // On iOS the row spaces buttons for the default circle; a grown one keeps
  // that room. On Android the whole frame is the button's room.
  const reach = (target - circle) / 2;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      onPress={onPress}
      style={{
        width: target,
        height: target,
        margin: platformTouchGap() > 0 ? 0 : -reach,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {({ pressed }) => (
        <View
          testID="composer-toolbar-circle"
          style={{
            width: circle,
            height: circle,
            borderRadius: circle / 2,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: pressed ? theme.colors.hover : "transparent",
          }}
        >
          <Icon name={icon} size={Math.round(20 * scale)} color={theme.colors["fg-muted"]} />
        </View>
      )}
    </Pressable>
  );
}

const LEVEL_BARS = 28;

function formatDictationTime(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

/**
 * A kept dictation. Its text is ready to insert, or couldn't be fetched yet
 * and Retry tries again; Discard is the only way to drop it.
 */
function SavedRecordingStrip({ voice }: { voice: NativeVoiceInput }) {
  const theme = useNativeTimelineTheme();
  const m = useNativeTimelineMessages();
  const c = theme.colors;
  const ready = voice.savedTranscript != null && voice.insertSaved !== undefined;
  return (
    <View style={{ gap: 6, paddingHorizontal: 16, paddingTop: 10 }}>
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
        <Icon scaleWithText name="audio-lines" size={14} color={c["status-waiting"]} />
        <Text
          accessibilityLiveRegion="polite"
          style={{ ...fontStyle(theme), flex: 1, fontSize: 13, lineHeight: 18, color: c.fg }}
        >
          {voice.error ?? (ready ? m.transcriptSaved : m.recordingSaved)}
        </Text>
      </View>
      {ready ? (
        <Text
          numberOfLines={2}
          style={{ ...fontStyle(theme), fontSize: 13, lineHeight: 18, color: c["fg-subtle"] }}
        >
          {voice.savedTranscript}
        </Text>
      ) : null}
      <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 6 }}>
        <Button label={m.discard} variant="ghost" onPress={voice.cancel} />
        {ready ? (
          <Button label={m.insertTranscript} variant="primary" onPress={voice.insertSaved!} />
        ) : (
          <Button label={m.retry} variant="primary" onPress={voice.retry} />
        )}
      </View>
    </View>
  );
}

/**
 * Dictation in progress, in place of the field: cancel, a live level meter with
 * the elapsed time, and Done (a check: it transcribes into the draft and sends
 * nothing).
 */
function VoiceStrip({ voice }: { voice: NativeVoiceInput }) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const m = useNativeTimelineMessages();
  const c = theme.colors;
  const [levels, setLevels] = useState<number[]>(() => Array<number>(LEVEL_BARS).fill(0));
  const recording = voice.status === "recording";
  const transcribing = voice.status === "transcribing";
  useEffect(() => {
    if (!recording) return;
    setLevels((current) => [...current.slice(1), voice.level ?? 0.15]);
  }, [recording, voice.durationSeconds, voice.level]);
  const remaining =
    voice.maxDurationSeconds !== null && voice.maxDurationSeconds - voice.durationSeconds <= 10
      ? ` · ${Math.max(0, Math.ceil(voice.maxDurationSeconds - voice.durationSeconds))}s left`
      : "";
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingHorizontal: 6,
        paddingVertical: 6,
        minHeight: 56,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={m.cancelDictation}
        onPress={voice.cancel}
        disabled={transcribing}
        style={touchTarget(36)}
      >
        {({ pressed }) => (
          <View
            style={{
              width: 36,
              height: 36,
              borderRadius: 18,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: pressed ? c.hover : "transparent",
              opacity: transcribing ? 0.4 : 1,
            }}
          >
            <Icon name="x" size={18} color={c["fg-muted"]} />
          </View>
        )}
      </Pressable>
      <View
        accessible
        accessibilityLiveRegion="polite"
        accessibilityLabel={
          transcribing ? m.transcribing : m.recording(formatDictationTime(voice.durationSeconds))
        }
        style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 10, minWidth: 0 }}
      >
        {transcribing ? (
          <>
            <ActivityIndicator size="small" color={c["fg-muted"]} />
            <Text style={{ ...fontStyle(theme), fontSize: 15, color: c["fg-muted"] }}>
              {m.transcribing}…
            </Text>
          </>
        ) : (
          <>
            <View
              style={{
                flex: 1,
                height: 28,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                overflow: "hidden",
              }}
            >
              {levels.map((value, index) => (
                <View
                  // Fixed slots: the meter scrolls by shifting values, not keys.
                  // oxlint-disable-next-line react/no-array-index-key
                  key={index}
                  style={{
                    width: 3,
                    borderRadius: 1.5,
                    height: 4 + Math.round(value * 24),
                    backgroundColor: index === LEVEL_BARS - 1 ? c.fg : c["fg-subtle"],
                  }}
                />
              ))}
            </View>
            <Text
              style={{
                ...fontStyle(theme, 500),
                fontSize: 14,
                color: c["fg-muted"],
                fontVariant: ["tabular-nums"],
              }}
            >
              {formatDictationTime(voice.durationSeconds)}
              {remaining}
            </Text>
          </>
        )}
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("native.timeline.composer.stopAndTranscribe")}
        onPress={voice.stop}
        disabled={!recording}
        style={touchTarget(34)}
      >
        {({ pressed }) => (
          <View
            style={{
              width: 34,
              height: 34,
              borderRadius: 17,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: recording ? c.accent : withAlpha(c.fg, 0.08),
              opacity: pressed ? 0.8 : 1,
              transform: [{ scale: pressed ? 0.94 : 1 }],
            }}
          >
            <Icon
              name="check"
              size={18}
              strokeWidth={2.5}
              color={recording ? c["accent-fg"] : c["fg-subtle"]}
            />
          </View>
        )}
      </Pressable>
    </View>
  );
}

/**
 * Queue or Steer beside Send while the agent works, so a phone (no
 * Cmd/Ctrl+Enter) always has both choices. Shown only with something to send.
 */
function AlternateSendAction(props: SessionComposerProps & { messages: ChatComposerMessages }) {
  const theme = useNativeTimelineTheme();
  const t = useOpenGeniText();
  const c = theme.colors;
  const alternate = composerAlternateSend({
    trailing: composerTrailingMode({
      value: props.value,
      canSend: props.canSend,
      paused: props.paused,
      running: props.running,
      canResume: Boolean(props.onResume),
      canPause: Boolean(props.onPause),
      canStop: Boolean(props.onStop),
      canCall: Boolean(props.call),
      callLive: props.call?.live === true,
    }),
    alternateSend: props.alternateSend,
    available: props.onAlternateSend !== undefined,
  });
  const onAlternateSend = props.onAlternateSend;
  if (alternate === null || !onAlternateSend) return null;
  const label =
    alternate === "queue"
      ? (props.messages.queueLabel ?? t("composerMessages.queue"))
      : (props.messages.steerLabel ?? t("composerMessages.steer"));
  const hint =
    alternate === "queue"
      ? (props.messages.queueTitle ?? t("composerMessages.queueRunsAfterCurrentWork"))
      : (props.messages.steerTitle ?? t("composerMessages.steerReadsItSoon"));
  const disabled = !props.canSend || Boolean(props.sending);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={hint}
      accessibilityState={{ disabled }}
      disabled={disabled}
      // A whole target: 48 dp tall on Android, centred on the chip.
      hitSlop={
        platformTouchGap() > 0
          ? touchTargetSlop(platformTouchTarget(), 34, platformTouchTarget())
          : 6
      }
      onPress={() => {
        props.onActionFeedback?.();
        onAlternateSend();
      }}
      style={({ pressed }) => ({
        minHeight: 34,
        paddingVertical: 6,
        paddingHorizontal: 14,
        borderRadius: 17,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: withAlpha(c.fg, 0.08),
        opacity: disabled ? 0.42 : pressed ? 0.8 : 1,
        transform: [{ scale: pressed ? 0.96 : 1 }],
      })}
    >
      <Text style={{ ...fontStyle(theme, 600), fontSize: 14, lineHeight: 18, color: c.fg }}>
        {label}
      </Text>
    </Pressable>
  );
}

/**
 * One trailing control, as native chat apps do: send when there is something
 * to send (a message to a running agent joins the queue), otherwise stop a
 * running workstream or resume one paused elsewhere; an idle empty composer
 * offers a call when the host supplies one, else a quiet, disabled send.
 */
function TrailingAction(props: SessionComposerProps & { messages: ChatComposerMessages }) {
  const theme = useNativeTimelineTheme();
  const m = useNativeTimelineMessages();
  const c = theme.colors;
  const mode = composerTrailingMode({
    value: props.value,
    canSend: props.canSend,
    paused: props.paused,
    running: props.running,
    canResume: Boolean(props.onResume),
    canPause: Boolean(props.onPause),
    canStop: Boolean(props.onStop),
    canCall: Boolean(props.call),
    callLive: props.call?.live === true,
  });
  if (mode === "call" && props.call) return <CallAction call={props.call} messages={m} />;
  const active = mode !== "idle";
  const busy = mode === "send" ? props.sending : mode === "idle" ? false : props.pauseBusy;
  const disabled = mode === "send" ? !props.canSend : !active;
  // A disabled send (text typed, but the host cannot send yet) looks disabled too.
  const lit = active && !disabled;
  const icon: NativeIconName =
    mode === "stop"
      ? "square"
      : mode === "pause"
        ? "pause"
        : mode === "resume"
          ? "play"
          : "arrow-up";
  const label =
    mode === "stop"
      ? (props.messages.stopAriaLabel ?? props.messages.pauseAriaLabel)
      : mode === "pause"
        ? props.messages.pauseAriaLabel
        : mode === "resume"
          ? props.messages.resumeThisWorkstream
          : props.messages.sendMessageAriaLabel;
  const fg = lit ? c["accent-fg"] : c["fg-subtle"];
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled, busy: Boolean(busy) }}
      disabled={disabled || busy}
      onPress={() => {
        props.onActionFeedback?.();
        if (mode === "send") props.onSend();
        else if (mode === "stop") props.onStop?.();
        else if (mode === "pause") props.onPause?.();
        else if (mode === "resume") props.onResume?.();
      }}
      style={touchTarget(34)}
    >
      {({ pressed }) => (
        <View
          style={{
            width: 34,
            height: 34,
            borderRadius: 17,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: lit ? c.accent : withAlpha(c.fg, 0.08),
            opacity: pressed ? 0.8 : 1,
            transform: [{ scale: pressed ? 0.94 : 1 }],
          }}
        >
          {busy ? (
            <ActivityIndicator size="small" color={fg} />
          ) : (
            <Icon
              name={icon}
              size={icon === "arrow-up" ? 18 : 14}
              strokeWidth={icon === "arrow-up" ? 2.5 : 2}
              color={fg}
              fill={icon === "arrow-up" ? undefined : fg}
            />
          )}
        </View>
      )}
    </Pressable>
  );
}

/**
 * The web model pill ("6 Luna High ⌄"): a quiet toolbar chip that opens host
 * options. As on web, the muted detail (reasoning effort) gives way first, so a
 * long name never pushes it into a clipped "Ext…".
 */
export function ComposerPill({
  label,
  detail,
  onPress,
  leading,
  fast = false,
  ultrafast = false,
}: {
  label: string;
  /** Secondary text after the label (the reasoning effort); truncates before the label. */
  detail?: string | null | undefined;
  /** Fast latency is on: a filled bolt after the name, as on the web pill. */
  fast?: boolean | undefined;
  /** Ultrafast latency is on: two filled bolts. Takes precedence over `fast`. */
  ultrafast?: boolean | undefined;
  onPress?: (() => void) | undefined;
  /** Shown before the label (the web picker's maker mark). */
  leading?: ReactNode;
}) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  // At accessibility text sizes the pill has its own line (SessionComposer)
  // and its name and detail wrap as one label instead of being cut off.
  const lines = useLabelLines();
  const wraps = lines === undefined;
  // The pill changes shape between the two modes: fresh views, not a re-layout.
  const layoutKey = useTextLayoutKey();
  const speedLabel = ultrafast
    ? t("native.timeline.composer.ultrafast")
    : fast
      ? t("native.timeline.composer.fast")
      : null;
  return (
    <Pressable
      key={layoutKey}
      accessibilityRole="button"
      accessibilityLabel={[label, detail, speedLabel].filter(Boolean).join(", ")}
      onPress={onPress}
      disabled={!onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        flexShrink: 1,
        maxWidth: wraps ? undefined : 260,
        minHeight: platformTouchTarget(),
        paddingHorizontal: 8,
        borderRadius: 999,
        backgroundColor: pressed ? theme.colors["surface-2"] : "transparent",
      })}
    >
      {leading}
      <Text
        numberOfLines={lines}
        style={{
          ...fontStyle(theme, 500),
          fontSize: theme.size.sm,
          color: theme.colors.fg,
          flexShrink: 1,
        }}
      >
        {label}
        {wraps && detail ? (
          <Text style={{ color: theme.colors["fg-muted"] }}>{` ${detail}`}</Text>
        ) : null}
      </Text>
      {detail && !wraps ? (
        <Text
          numberOfLines={1}
          style={{
            ...fontStyle(theme, 500),
            fontSize: theme.size.sm,
            color: theme.colors["fg-muted"],
            flexShrink: 9999,
          }}
        >
          {detail}
        </Text>
      ) : null}
      {fast || ultrafast ? (
        <Icon scaleWithText name="zap" size={13} color={theme.colors.fg} fill={theme.colors.fg} />
      ) : null}
      {ultrafast ? (
        <Icon scaleWithText name="zap" size={13} color={theme.colors.fg} fill={theme.colors.fg} />
      ) : null}
      <Icon scaleWithText name="chevron-down" size={12} color={theme.colors["fg-muted"]} />
    </Pressable>
  );
}

/**
 * The empty composer's call button: the web composer's voice control
 * (audio lines), lit like send so it reads as the composer's main action. On a
 * call it turns call-green and returns to the call.
 */
function CallAction({ call, messages }: { call: ComposerCall; messages: NativeTimelineMessages }) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const active = call.active ?? false;
  const busy = call.busy ?? false;
  const disabled = call.disabled ?? false;
  const background = disabled
    ? withAlpha(c.fg, 0.08)
    : active
      ? Platform.OS === "ios"
        ? "#34C759"
        : "#1E8E3E"
      : c.accent;
  const fg = disabled ? c["fg-subtle"] : active ? "#FFFFFF" : c["accent-fg"];
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={active ? messages.returnToCall : messages.startCall}
      accessibilityState={{ disabled, busy }}
      disabled={disabled || busy}
      onPress={call.onPress}
      style={touchTarget(34)}
    >
      {({ pressed }) => (
        <View
          style={{
            width: 34,
            height: 34,
            borderRadius: 17,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: background,
            opacity: pressed ? 0.8 : 1,
            transform: [{ scale: pressed ? 0.94 : 1 }],
          }}
        >
          {busy ? (
            <ActivityIndicator size="small" color={fg} />
          ) : (
            <Icon name="audio-lines" size={18} strokeWidth={2.25} color={fg} />
          )}
        </View>
      )}
    </Pressable>
  );
}

function subscribeToKeyboardMetrics(onChange: () => void) {
  const shown = Keyboard.addListener("keyboardDidShow", onChange);
  const hidden = Keyboard.addListener("keyboardDidHide", onChange);
  return () => {
    shown.remove();
    hidden.remove();
  };
}

const getKeyboardMetrics = () => Keyboard.metrics();

function useKeyboardMetrics() {
  // Read the same snapshot before and after subscribing so a keyboard hide
  // between rendering and subscription cannot leave the composer lifted.
  return useSyncExternalStore(subscribeToKeyboardMetrics, getKeyboardMetrics);
}
