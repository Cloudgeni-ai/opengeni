import { useEffect, useMemo, useState } from "react";
import { AppState } from "react-native";
import { useSessionRealtime } from "@opengeni/react/session-realtime";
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
};

/**
 * The web's `useSessionRealtime`, driven by native WebRTC. Same controller,
 * same admission rules, same lifecycle recovery; only media is injected.
 * The app's foreground state stands in for the web's page visibility.
 */
export function useNativeSessionRealtime(options: UseNativeSessionRealtimeOptions) {
  const { webrtc, storage, ...realtimeOptions } = options;
  const controllerFactory = useMemo(
    () => createNativeRealtimeControllerFactory(webrtc, storage ? { storage } : {}),
    [webrtc, storage],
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
