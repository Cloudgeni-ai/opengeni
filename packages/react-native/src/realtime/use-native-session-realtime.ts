import { useEffect, useMemo, useState } from "react";
import { AppState } from "react-native";
import { useSessionRealtime } from "@opengeni/react/session-realtime";
import { createExpoCallCapture } from "./expo-call-capture";
import {
  createNativeRealtimeControllerFactory,
  type NativeRealtimeControllerFactoryOptions,
  type NativeWebRtcAdapter,
} from "./native-realtime";

export type UseNativeSessionRealtimeOptions = Omit<
  Parameters<typeof useSessionRealtime>[0],
  "controllerFactory"
> & {
  /** Native WebRTC, for example `createReactNativeWebRtcAdapter()` from `./webrtc`. */
  webrtc: NativeWebRtcAdapter;
  storage?: NativeRealtimeControllerFactoryOptions["storage"];
  /**
   * The capture a recorded call uses (`callRecording: true` turns recording
   * on; it is off by default). Defaults to the OpenGeniCall module's taps
   * where this build has them; null records nothing.
   */
  callCapture?: NativeRealtimeControllerFactoryOptions["callCapture"] | null;
};

/**
 * The web's `useSessionRealtime`, driven by native WebRTC. Same controller,
 * same admission rules, same lifecycle recovery; only media is injected.
 * The app's foreground state stands in for the web's page visibility.
 */
export function useNativeSessionRealtime(options: UseNativeSessionRealtimeOptions) {
  const { webrtc, storage, callCapture: explicitCapture, ...realtimeOptions } = options;
  const recording = Boolean(realtimeOptions.callRecording);
  const callCapture = useMemo(
    () =>
      !recording ? null : explicitCapture === undefined ? createExpoCallCapture() : explicitCapture,
    [recording, explicitCapture],
  );
  const controllerFactory = useMemo(
    () =>
      createNativeRealtimeControllerFactory(webrtc, {
        ...(storage ? { storage } : {}),
        ...(callCapture ? { callCapture } : {}),
      }),
    [webrtc, storage, callCapture],
  );
  const foreground = useAppInForeground();
  return useSessionRealtime({
    ...realtimeOptions,
    visible: realtimeOptions.visible ?? foreground,
    controllerFactory,
  });
}

function useAppInForeground(): boolean {
  const [foreground, setForeground] = useState(AppState.currentState !== "background");
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (next) =>
      setForeground(next !== "background"),
    );
    return () => subscription.remove();
  }, []);
  return foreground;
}
