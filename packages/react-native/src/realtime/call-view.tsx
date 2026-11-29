import { useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { Icon, type NativeIconName } from "../timeline/icon";
import { ThinkingOrb } from "../timeline/thinking-orb";
import { fontStyle, useNativeTimelineTheme } from "../timeline/theme";
import type { NativeRealtimeCall } from "./native-call";
import { useOpenGeniText, type OpenGeniText } from "@opengeni/react/messages";
import { LabelText } from "../timeline/label-text";

export type OpenGeniNativeCallLabels = {
  connecting: string;
  live: string;
  reconnecting: string;
  ending: string;
  muted: string;
  mute: string;
  unmute: string;
  speaker: string;
  end: string;
  minimize: string;
};

export const DEFAULT_OPENGENI_NATIVE_CALL_LABELS = (t: OpenGeniText): OpenGeniNativeCallLabels => ({
  connecting: t("native.realtime.callView.connecting"),
  live: t("native.realtime.callView.listening"),
  reconnecting: t("native.realtime.callView.reconnecting"),
  ending: t("native.realtime.callView.ending"),
  muted: t("native.realtime.callView.muted"),
  mute: t("native.realtime.callView.mute"),
  unmute: t("native.realtime.callView.unmute"),
  speaker: t("native.realtime.callView.speaker"),
  end: t("native.realtime.callView.end"),
  minimize: t("native.realtime.callView.backToChat"),
});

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

function CallButton({
  icon,
  label,
  onPress,
  selected = false,
  destructive = false,
  disabled = false,
}: {
  icon: NativeIconName;
  label: string;
  onPress: () => void;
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
  return (
    <View style={styles.buttonColumn}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ selected, disabled }}
        disabled={disabled}
        onPress={onPress}
        style={({ pressed }) => [
          styles.button,
          { backgroundColor: background, opacity: disabled ? 0.4 : pressed ? 0.75 : 1 },
        ]}
      >
        <Icon name={icon} size={26} color={foreground} />
      </Pressable>
      <Text style={[styles.buttonLabel, fontStyle(theme, 500), { color: colors["fg-muted"] }]}>
        {label}
      </Text>
    </View>
  );
}

/**
 * The full-screen call with an agent: the web's thinking orb, the call state,
 * and mute, speaker and end controls. The host owns navigation (`onMinimize`
 * returns to the conversation while the call continues) and safe areas.
 */
export function OpenGeniNativeCallView({
  call,
  title,
  subtitle,
  onMinimize,
  labels: labelOverrides,
}: {
  call: NativeRealtimeCall;
  title: string;
  subtitle?: string | null | undefined;
  onMinimize?: (() => void) | undefined;
  labels?: Partial<OpenGeniNativeCallLabels> | undefined;
}) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const { colors } = theme;
  const labels = { ...DEFAULT_OPENGENI_NATIVE_CALL_LABELS(t), ...labelOverrides };
  const duration = useNativeCallDuration(call);
  const status =
    call.phase === "connecting" || call.phase === "idle"
      ? labels.connecting
      : call.phase === "reconnecting"
        ? labels.reconnecting
        : call.phase === "ending"
          ? labels.ending
          : call.muted
            ? labels.muted
            : labels.live;
  const orbState =
    call.phase === "active" ? (call.muted ? "breathing" : "listening") : "connecting";
  const live = call.phase !== "idle" && call.phase !== "ending";
  return (
    <View style={[styles.screen, { backgroundColor: colors.canvas }]} testID="opengeni-call">
      <View style={styles.header}>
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
      <View style={styles.center}>
        <ThinkingOrb state={orbState} size={64} displaySize={176} speed={0.7} />
        <LabelText
          style={[styles.title, fontStyle(theme, 600), { color: colors.fg }]}
          lines={2}
          accessibilityRole="header"
        >
          {title}
        </LabelText>
        {subtitle ? (
          <LabelText
            style={[styles.subtitle, fontStyle(theme, 400), { color: colors["fg-muted"] }]}
          >
            {subtitle}
          </LabelText>
        ) : null}
        <Text
          style={[styles.status, fontStyle(theme, 500), { color: colors["fg-muted"] }]}
          accessibilityLiveRegion="polite"
        >
          {duration !== null && !call.muted
            ? `${status} · ${formatNativeCallDuration(duration)}`
            : status}
        </Text>
        {call.error ? (
          <Text style={[styles.error, fontStyle(theme, 400), { color: colors.danger }]}>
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
        ) : null}
      </View>
      <View style={styles.controls}>
        <CallButton
          icon={call.muted ? "mic-off" : "mic"}
          label={call.muted ? labels.unmute : labels.mute}
          selected={call.muted}
          disabled={!live}
          onPress={() => call.setMuted(!call.muted)}
        />
        <CallButton
          icon="volume-2"
          label={labels.speaker}
          selected={call.speaker}
          disabled={!live}
          onPress={() => call.setSpeaker(!call.speaker)}
        />
        <CallButton
          icon="phone-off"
          label={labels.end}
          destructive
          disabled={call.phase === "idle" || call.phase === "ending"}
          onPress={() => void call.end()}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, paddingHorizontal: 24, paddingBottom: 32 },
  header: { height: 52, flexDirection: "row", alignItems: "center" },
  minimize: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  center: { flex: 1, alignItems: "center", justifyContent: "center", gap: 10 },
  title: { fontSize: 26, lineHeight: 32, textAlign: "center", marginTop: 28 },
  subtitle: { fontSize: 15, lineHeight: 20, textAlign: "center" },
  status: { fontSize: 17, lineHeight: 22, marginTop: 4, fontVariant: ["tabular-nums"] },
  error: { fontSize: 15, lineHeight: 20, textAlign: "center", marginTop: 8 },
  controls: { flexDirection: "row", justifyContent: "space-evenly", alignItems: "flex-start" },
  buttonColumn: { alignItems: "center", gap: 8, width: 88 },
  button: {
    width: 72,
    height: 72,
    borderRadius: 36,
    alignItems: "center",
    justifyContent: "center",
  },
  buttonLabel: { fontSize: 13, lineHeight: 16 },
});
