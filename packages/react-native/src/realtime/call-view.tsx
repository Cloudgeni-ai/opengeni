import { useEffect, useState, type ComponentType, type ReactNode } from "react";
import {
  AccessibilityInfo,
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
} from "react-native";
import {
  realtimeBusyRetryText,
  useRealtimeBusySecondsLeft,
  type VideoTileArea,
} from "@opengeni/react/session-realtime";
import { Icon, type NativeIconName } from "../timeline/icon";
import { ThinkingOrb } from "../timeline/thinking-orb";
import {
  BAR_MAX_FONT_SCALE,
  HEADING_MAX_FONT_SCALE,
  fontStyle,
  useNativeTimelineTheme,
  useTextLayoutKey,
} from "../timeline/theme";
import type { NativeRealtimeCall } from "./native-call";
import type { NativeVideoViewProps } from "./native-realtime";
import { NativeCallVideoTile } from "./call-video-tile";
import { useOpenGeniText, type OpenGeniText } from "@opengeni/react/messages";
import { LabelText } from "../timeline/label-text";

export type OpenGeniNativeCallLabels = {
  connecting: string;
  live: string;
  reconnecting: string;
  ending: string;
  /** The status of a call that ended because voice failed; `call.error` says why. */
  failed: string;
  muted: string;
  mute: string;
  unmute: string;
  speaker: string;
  /** Shares the camera with the voice model, on models that take live video. */
  camera: string;
  /** The live self-view of the shared camera. */
  cameraPreview: string;
  /** The self-view's X: stops sharing the camera. */
  stopCamera: string;
  /** Switches between the back and front camera. */
  switchCamera: string;
  /** Sharing the camera was refused; the call goes on by voice. */
  cameraNotAllowed: string;
  /** The person asked the voice to be quiet, so it is muted. */
  voiceQuiet: string;
  /** Hears that voice again. */
  voiceQuietTurnOn: string;
  end: string;
  minimize: string;
  /** Closes a failed call's screen. */
  close: string;
  /** Opens the app's settings, where the person allows the microphone. */
  openSettings: string;
  /** The call is recorded so the chat's agent can hear or see parts of it later. */
  recording: string;
  /** The recording's uploads keep failing; parts of the call may be missing from it. */
  recordingInterrupted: string;
};

export const DEFAULT_OPENGENI_NATIVE_CALL_LABELS = (t: OpenGeniText): OpenGeniNativeCallLabels => ({
  connecting: t("native.realtime.callView.connecting"),
  live: t("native.realtime.callView.listening"),
  reconnecting: t("native.realtime.callView.reconnecting"),
  ending: t("native.realtime.callView.ending"),
  failed: t("native.realtime.callView.failed"),
  muted: t("native.realtime.callView.muted"),
  mute: t("native.realtime.callView.mute"),
  unmute: t("native.realtime.callView.unmute"),
  speaker: t("native.realtime.callView.speaker"),
  camera: t("native.realtime.callView.camera"),
  cameraPreview: t("native.realtime.callView.cameraPreview"),
  stopCamera: t("native.realtime.callView.stopCamera"),
  switchCamera: t("native.realtime.callView.switchCamera"),
  cameraNotAllowed: t("native.realtime.callView.cameraNotAllowed"),
  voiceQuiet: t("realtime.realtimeControl.voiceQuiet"),
  voiceQuietTurnOn: t("realtime.realtimeControl.voiceQuietTurnOn"),
  end: t("native.realtime.callView.end"),
  minimize: t("native.realtime.callView.backToChat"),
  close: t("native.realtime.callView.close"),
  openSettings: t("native.realtime.callView.openSettings"),
  recording: t("native.realtime.callView.recording"),
  recordingInterrupted: t("native.realtime.callView.recordingInterrupted"),
});

/**
 * What a call says while a busy voice service makes it wait: the reason with
 * about how long is left (`shown`), and without it (`spoken`), the same words
 * through every wait and try. `lines` puts what the call does on a line of its
 * own, so nothing moves when the time runs out. Null when none does.
 */
export function useNativeCallBusyText(
  call: NativeRealtimeCall,
): { shown: string; spoken: string; lines: string } | null {
  const t = useOpenGeniText();
  const retryAt = call.busy?.retryAt ?? null;
  const busyRetry = call.busy ? { reconnecting: call.phase === "reconnecting", retryAt } : null;
  const left = useRealtimeBusySecondsLeft(busyRetry);
  const spoken = realtimeBusyRetryText(t, { busyRetry });
  if (spoken === null) return null;
  const shown = realtimeBusyRetryText(t, { busyRetry }, left) ?? spoken;
  const reason = t("realtime.busyRetry.busy");
  return { spoken, shown, lines: shown.replace(`${reason} `, () => `${reason}\n`) };
}

export function formatNativeCallDuration(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${minutes}:${String(rest).padStart(2, "0")}`;
}

/**
 * Whole seconds the call has been live, ticking each second while it is live,
 * or null while it is not. Counted from the call's own `connectedAt`, so a view
 * that mounts later (expanding a minimized call) shows the true elapsed time.
 */
export function useNativeCallDuration(call: NativeRealtimeCall): number | null {
  const since = call.phase === "active" ? (call.connectedAt ?? null) : null;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (since === null) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [since]);
  return since === null ? null : Math.max(0, Math.floor((now - since) / 1000));
}

/**
 * A round call control with its label. At ordinary text sizes the label sits
 * under the button, in a row of three; at accessibility sizes each control is
 * its own row with the label beside the button, where the label has the width
 * to wrap between words instead of breaking inside one.
 */
function CallButton({
  icon,
  label,
  onPress,
  large,
  selected = false,
  destructive = false,
  disabled = false,
}: {
  icon: NativeIconName;
  label: string;
  onPress: () => void;
  large: boolean;
  selected?: boolean;
  destructive?: boolean;
  disabled?: boolean;
}) {
  const theme = useNativeTimelineTheme();
  const { colors } = theme;
  // Hanging up is the system's solid red in either appearance, like the Phone app.
  const hangUp = theme.scheme === "dark" ? "#FF453A" : "#FF3B30";
  const background = destructive ? hangUp : selected ? colors.fg : colors["surface-2"];
  const foreground = destructive ? "#FFFFFF" : selected ? colors.bg : colors.fg;
  const circle = (pressed: boolean) => [
    styles.button,
    { backgroundColor: background, opacity: disabled ? 0.4 : pressed ? 0.75 : 1 },
  ];
  if (large) {
    // The whole row is the control, so the label is part of its touch target.
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ selected, disabled }}
        disabled={disabled}
        onPress={onPress}
        style={styles.buttonRow}
      >
        {({ pressed }) => (
          <>
            <View style={circle(pressed)}>
              <Icon name={icon} size={26} color={foreground} />
            </View>
            <Text
              maxFontSizeMultiplier={HEADING_MAX_FONT_SCALE}
              style={[
                styles.buttonRowLabel,
                fontStyle(theme, 500),
                { color: colors.fg, opacity: disabled ? 0.4 : 1 },
              ]}
            >
              {label}
            </Text>
          </>
        )}
      </Pressable>
    );
  }
  return (
    <View style={styles.buttonColumn}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ selected, disabled }}
        disabled={disabled}
        onPress={onPress}
        style={({ pressed }) => circle(pressed)}
      >
        <Icon name={icon} size={26} color={foreground} />
      </Pressable>
      {/* A label under a fixed-width button grows like a bar's, so its words stay whole. */}
      <Text
        maxFontSizeMultiplier={BAR_MAX_FONT_SCALE}
        style={[styles.buttonLabel, fontStyle(theme, 500), { color: colors["fg-muted"] }]}
      >
        {label}
      </Text>
    </View>
  );
}

/**
 * The full-screen call with an agent: the web's thinking orb, the call state,
 * and mute, speaker and end controls. The host owns navigation (`onMinimize`
 * returns to the conversation while the call continues) and safe areas.
 *
 * A call that failed shows why and the way out instead of the call controls:
 * Close (`onClose`, else `onMinimize`), and Open Settings when the microphone
 * was not allowed (`onOpenSettings`, else the system's settings for the app).
 *
 * At accessibility text sizes the screen scrolls and its controls become rows,
 * so large text stacks instead of overlapping.
 *
 * While the camera is shared, a live self-view floats in a corner above the
 * controls (drawn by `VideoView`, for example the WebRTC adapter's), with the
 * orb still in view: drag it to another corner, X stops sharing, and its
 * other button switches cameras.
 */
export function OpenGeniNativeCallView({
  call,
  title,
  subtitle,
  onMinimize,
  onClose,
  onOpenSettings,
  labels: labelOverrides,
  VideoView,
}: {
  call: NativeRealtimeCall;
  title: string;
  subtitle?: string | null | undefined;
  onMinimize?: (() => void) | undefined;
  /** Close the screen of a failed call; defaults to `onMinimize`. */
  onClose?: (() => void) | undefined;
  /** Open where the person allows the microphone; defaults to the app's system settings. */
  onOpenSettings?: (() => void) | undefined;
  labels?: Partial<OpenGeniNativeCallLabels> | undefined;
  /** Draws the shared camera in the self-view (`NativeWebRtcAdapter.VideoView`). */
  VideoView?: ComponentType<NativeVideoViewProps> | undefined;
}) {
  const t = useOpenGeniText();
  // Where the self-view may float: below the header, above the controls.
  const [screenWidth, setScreenWidth] = useState(0);
  const [headerBottom, setHeaderBottom] = useState(0);
  const [controlsTop, setControlsTop] = useState(0);
  const theme = useNativeTimelineTheme();
  const { colors } = theme;
  const labels = { ...DEFAULT_OPENGENI_NATIVE_CALL_LABELS(t), ...labelOverrides };
  const duration = useNativeCallDuration(call);
  const layout = useTextLayoutKey();
  const large = layout === "accessibility";
  const failed = call.phase === "failed";
  const busy = useNativeCallBusyText(call);
  // Said once here, not by the live region below, which would repeat it each
  // time the time left changes.
  const busySpoken = busy?.spoken;
  useEffect(() => {
    if (busySpoken) AccessibilityInfo.announceForAccessibility(busySpoken);
  }, [busySpoken]);
  const voiceQuiet = call.voiceQuiet === true;
  // Silence must be explained to those who can't see the line, too.
  useEffect(() => {
    if (voiceQuiet) AccessibilityInfo.announceForAccessibility(labels.voiceQuiet);
  }, [voiceQuiet, labels.voiceQuiet]);
  const status = busy
    ? busy.lines
    : failed
      ? labels.failed
      : call.phase === "connecting" || call.phase === "idle"
        ? labels.connecting
        : call.phase === "reconnecting"
          ? labels.reconnecting
          : call.phase === "ending"
            ? labels.ending
            : call.muted
              ? labels.muted
              : labels.live;
  const orbState =
    call.phase === "active"
      ? call.muted
        ? "breathing"
        : "listening"
      : failed
        ? "breathing"
        : "connecting";
  const live = call.phase !== "idle" && call.phase !== "ending" && !failed;
  const close = onClose ?? onMinimize;
  const openSettings =
    failed && call.microphoneFailure === "permission_denied"
      ? (onOpenSettings ?? (() => void Linking.openSettings().catch(() => undefined)))
      : null;

  const tileArea: VideoTileArea | null =
    screenWidth > 0 && controlsTop > headerBottom
      ? { x: 0, y: headerBottom, width: screenWidth, height: controlsTop - headerBottom }
      : null;

  const details = (
    <>
      {/* At large text the line about a muted voice takes the orb's room, so the
          first control still shows and the screen is seen to scroll. */}
      {large && voiceQuiet ? null : (
        <View style={styles.orb}>
          <ThinkingOrb state={orbState} size={64} displaySize={large ? 96 : 176} speed={0.7} />
        </View>
      )}
      <LabelText
        style={[styles.title, fontStyle(theme, 600), { color: colors.fg }]}
        lines={2}
        maxFontSizeMultiplier={HEADING_MAX_FONT_SCALE}
        accessibilityRole="header"
      >
        {title}
      </LabelText>
      {subtitle ? (
        <LabelText style={[styles.subtitle, fontStyle(theme, 400), { color: colors["fg-muted"] }]}>
          {subtitle}
        </LabelText>
      ) : null}
      <Text
        testID="opengeni-call-status"
        style={[
          styles.status,
          fontStyle(theme, 500),
          { color: busy ? colors["status-waiting"] : colors["fg-muted"] },
        ]}
        accessibilityLiveRegion={busy ? "none" : "polite"}
      >
        {duration !== null && !call.muted
          ? `${status} · ${formatNativeCallDuration(duration)}`
          : status}
      </Text>
      {voiceQuiet ? (
        <View testID="opengeni-call-voice-quiet" style={styles.voiceQuiet}>
          <Text style={[styles.voiceQuietText, fontStyle(theme, 500), { color: colors.fg }]}>
            {labels.voiceQuiet}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={labels.voiceQuietTurnOn}
            onPress={() => call.hearVoiceAgain?.()}
            style={({ pressed }) => [
              styles.voiceQuietButton,
              { backgroundColor: colors.fg, opacity: pressed ? 0.85 : 1 },
            ]}
          >
            <Text style={[styles.voiceQuietText, fontStyle(theme, 600), { color: colors.bg }]}>
              {labels.voiceQuietTurnOn}
            </Text>
          </Pressable>
        </View>
      ) : null}
      {call.recording && live ? (
        // Quiet while it records; said in the waiting colour when interrupted.
        <View
          testID="opengeni-call-recording"
          accessible
          accessibilityLabel={
            call.recording === "interrupted" ? labels.recordingInterrupted : labels.recording
          }
          style={styles.recording}
        >
          <View
            style={[
              styles.recordingDot,
              {
                backgroundColor:
                  call.recording === "interrupted" ? colors["status-waiting"] : colors.danger,
              },
            ]}
          />
          <Text
            style={[
              styles.recordingLabel,
              fontStyle(theme, 500),
              {
                color:
                  call.recording === "interrupted" ? colors["status-waiting"] : colors["fg-muted"],
              },
            ]}
          >
            {call.recording === "interrupted" ? labels.recordingInterrupted : labels.recording}
          </Text>
        </View>
      ) : null}
      {call.error ? (
        <Text
          testID="opengeni-call-error"
          accessibilityRole="alert"
          style={[styles.error, fontStyle(theme, 400), { color: colors.danger }]}
        >
          {call.error}
        </Text>
      ) : call.notice && call.phase === "active" ? (
        <Text
          testID="opengeni-call-notice"
          accessibilityRole="alert"
          style={[styles.error, fontStyle(theme, 500), { color: colors["status-waiting"] }]}
        >
          {call.notice}
        </Text>
      ) : call.camera?.denied && live ? (
        <Text
          testID="opengeni-call-camera-denied"
          accessibilityRole="alert"
          style={[styles.error, fontStyle(theme, 500), { color: colors["status-waiting"] }]}
        >
          {labels.cameraNotAllowed}
        </Text>
      ) : null}
    </>
  );

  const controls: ReactNode = failed ? (
    <>
      {openSettings ? (
        <CallButton
          icon="settings"
          label={labels.openSettings}
          large={large}
          onPress={openSettings}
        />
      ) : null}
      {close ? <CallButton icon="x" label={labels.close} large={large} onPress={close} /> : null}
    </>
  ) : (
    <>
      <CallButton
        icon={call.muted ? "mic-off" : "mic"}
        label={call.muted ? labels.unmute : labels.mute}
        large={large}
        selected={call.muted}
        disabled={!live}
        onPress={() => call.setMuted(!call.muted)}
      />
      <CallButton
        icon="volume-2"
        label={labels.speaker}
        large={large}
        selected={call.speaker}
        disabled={!live}
        onPress={() => call.setSpeaker(!call.speaker)}
      />
      {call.camera?.available && call.setCamera ? (
        <CallButton
          icon="video"
          label={labels.camera}
          large={large}
          selected={call.camera.on}
          disabled={!live}
          onPress={() => void call.setCamera?.(!call.camera?.on).catch(() => undefined)}
        />
      ) : null}
      <CallButton
        icon="phone-off"
        label={labels.end}
        large={large}
        destructive
        disabled={call.phase === "idle" || call.phase === "ending"}
        onPress={() => void call.end()}
      />
    </>
  );

  return (
    <View
      style={[styles.screen, { backgroundColor: colors.canvas }]}
      testID="opengeni-call"
      onLayout={(event: LayoutChangeEvent) => {
        const { width, height } = event.nativeEvent.layout;
        setScreenWidth(width);
        // Large text: the controls scroll with the content, so keep clear of the bottom.
        if (large) setControlsTop(Math.max(0, height - LARGE_TEXT_BOTTOM_ROOM));
      }}
    >
      <View
        style={styles.header}
        testID="opengeni-call-header"
        onLayout={(event: LayoutChangeEvent) => {
          const { y, height } = event.nativeEvent.layout;
          setHeaderBottom(y + height);
        }}
      >
        {onMinimize ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={labels.minimize}
            hitSlop={12}
            onPress={onMinimize}
            style={({ pressed }) => [styles.minimize, { opacity: pressed ? 0.6 : 1 }]}
          >
            <Icon name="chevron-down" size={24} color={colors["fg-muted"]} />
          </Pressable>
        ) : null}
      </View>
      {large ? (
        // Large text stacks: the call scrolls as one column, controls last.
        // Keyed by the text layout so crossing into it lays out afresh.
        <ScrollView
          key={layout}
          testID="opengeni-call-scroll"
          style={styles.scroll}
          contentContainerStyle={styles.scrollContent}
        >
          <View style={styles.centerLarge}>{details}</View>
          <View style={styles.controlsLarge} testID="opengeni-call-controls">
            {controls}
          </View>
        </ScrollView>
      ) : (
        <>
          <View style={styles.center}>{details}</View>
          <View
            style={styles.controls}
            testID="opengeni-call-controls"
            onLayout={(event: LayoutChangeEvent) => setControlsTop(event.nativeEvent.layout.y)}
          >
            {controls}
          </View>
        </>
      )}
      {call.camera?.on && live && tileArea ? (
        <NativeCallVideoTile
          track={call.camera.track}
          facing={call.camera.facing}
          area={tileArea}
          VideoView={VideoView}
          labels={{
            preview: labels.cameraPreview,
            stop: labels.stopCamera,
            flip: labels.switchCamera,
          }}
          // Exactly what the camera button does when on.
          onStop={() => void call.setCamera?.(false).catch(() => undefined)}
          onFlip={
            call.flipCamera ? () => void call.flipCamera?.().catch(() => undefined) : undefined
          }
        />
      ) : null}
    </View>
  );
}

/** With large text, the room kept clear at the bottom of the screen for the controls. */
const LARGE_TEXT_BOTTOM_ROOM = 200;

const styles = StyleSheet.create({
  screen: { flex: 1, paddingHorizontal: 24, paddingBottom: 32 },
  header: { height: 52, flexDirection: "row", alignItems: "center" },
  minimize: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  center: { flex: 1, alignItems: "center", justifyContent: "center", gap: 10 },
  scroll: { flex: 1 },
  scrollContent: { flexGrow: 1, justifyContent: "center", gap: 32 },
  centerLarge: { alignItems: "stretch", gap: 10 },
  orb: { alignItems: "center" },
  title: { fontSize: 26, lineHeight: 32, textAlign: "center", marginTop: 28 },
  subtitle: { fontSize: 15, lineHeight: 20, textAlign: "center" },
  status: {
    fontSize: 17,
    lineHeight: 22,
    marginTop: 4,
    textAlign: "center",
    fontVariant: ["tabular-nums"],
  },
  error: { fontSize: 15, lineHeight: 20, textAlign: "center", marginTop: 8 },
  voiceQuiet: { alignItems: "center", gap: 10, marginTop: 8 },
  voiceQuietText: { fontSize: 17, lineHeight: 22, textAlign: "center" },
  voiceQuietButton: {
    minHeight: 44,
    justifyContent: "center",
    paddingHorizontal: 22,
    paddingVertical: 8,
    borderRadius: 22,
  },
  recording: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  recordingDot: { width: 6, height: 6, borderRadius: 3 },
  recordingLabel: { fontSize: 13, lineHeight: 16 },
  controls: { flexDirection: "row", justifyContent: "space-evenly", alignItems: "flex-start" },
  controlsLarge: { gap: 16 },
  // Columns may narrow (never below their 72 pt button) so a fourth control,
  // the camera, still fits a 375 pt wide phone.
  buttonColumn: { alignItems: "center", gap: 8, width: 88, flexShrink: 1, minWidth: 72 },
  buttonRow: { flexDirection: "row", alignItems: "center", gap: 16, minHeight: 72 },
  button: {
    width: 72,
    height: 72,
    borderRadius: 36,
    alignItems: "center",
    justifyContent: "center",
  },
  buttonLabel: { fontSize: 13, lineHeight: 16 },
  buttonRowLabel: { flex: 1, fontSize: 17, lineHeight: 22 },
});
