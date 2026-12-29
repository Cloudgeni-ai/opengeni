// Call lab: the call screen in each phase without a live call, for rendered
// review. Deep link: opengeni://lab-call?phase=active&scheme=dark&muted=0&speaker=1
// A call a busy voice service makes wait: opengeni://lab-call?phase=connecting&busy=60
// A voice muted because the person asked it to be quiet: opengeni://lab-call?quiet=1
// A failed call: opengeni://lab-call?phase=failed&microphone=permission_denied&error=…
import { OpenGeniNativeCallView, type NativeRealtimeCall } from "@opengeni/react-native";
import { useNativeTimelineTheme } from "@opengeni/react-native/timeline";
import { Stack, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppThemeProvider } from "@/theme";

type Params = {
  phase?: NativeRealtimeCall["phase"];
  /** Seconds until the busy service has room again; 0 when it didn't say. */
  busy?: string;
  scheme?: "light" | "dark";
  muted?: string;
  speaker?: string;
  quiet?: string;
  error?: string;
  microphone?: NonNullable<NativeRealtimeCall["microphoneFailure"]>;
};

export default function CallLab() {
  const params = useLocalSearchParams<Params>();
  return (
    <AppThemeProvider scheme={params.scheme ?? "light"}>
      <Stack.Screen options={{ headerShown: false }} />
      {/* Each deep link is a fresh scenario, not an edit of the last one. */}
      <CallLabBody key={JSON.stringify(params)} params={params} />
    </AppThemeProvider>
  );
}

function CallLabBody({ params }: { params: Params }) {
  const insets = useSafeAreaInsets();
  const theme = useNativeTimelineTheme();
  const [muted, setMuted] = useState(params.muted === "1");
  const [speaker, setSpeaker] = useState(params.speaker !== "0");
  const [voiceQuiet, setVoiceQuiet] = useState(params.quiet === "1");
  // A call that went live 83 seconds before the lab opened, so the screen shows a running time.
  const [connectedAt] = useState(() => Date.now() - 83_000);
  const [busyRetry] = useState(() =>
    params.busy === undefined
      ? null
      : { retryAt: Number(params.busy) > 0 ? Date.now() + Number(params.busy) * 1_000 : null },
  );
  const call: NativeRealtimeCall = {
    phase: params.phase ?? "active",
    busy: busyRetry,
    muted,
    speaker,
    route: speaker ? "speaker" : "receiver",
    error: params.error ?? null,
    microphoneFailure: params.microphone ?? null,
    connectedAt,
    voiceQuiet,
    hearVoiceAgain: () => setVoiceQuiet(false),
    systemCall: true,
    canStart: false,
    start: async () => undefined,
    end: async () => undefined,
    setMuted,
    setSpeaker,
  };
  return (
    <View
      style={{
        flex: 1,
        paddingTop: insets.top,
        paddingBottom: insets.bottom,
        backgroundColor: theme.colors.canvas,
      }}
    >
      <OpenGeniNativeCallView
        call={call}
        title="Release plan for the native app"
        subtitle="Codex Live"
        onMinimize={() => undefined}
      />
    </View>
  );
}
