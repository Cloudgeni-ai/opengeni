/**
 * Platform-neutral session realtime for any React host (web or React Native):
 * the controller hook, admission rules and the workspace voice-model catalog.
 * Native hosts inject their WebRTC through `controllerFactory`.
 */
export {
  CODEX_LIVE_MODEL,
  codexRealtimeAdmissionAllowed,
  codexRealtimeAdmissionBlocker,
  prestartSessionRealtime,
  realtimeAppLanguage,
  realtimeConversationLanguage,
  sessionRealtimeLifecycleIsActive,
  useRealtimeLanguagePreference,
  useRealtimeModelSelection,
  useSessionRealtime,
} from "./realtime/session-realtime";
export type {
  RealtimeControllerClient,
  RealtimeModelOption,
  SessionRealtimeControllerFactory,
} from "./realtime/session-realtime";
export { useRealtimeBusySecondsLeft } from "./realtime/busy-seconds-left";
export {
  realtimeBusyRetryText,
  realtimeErrorText,
  realtimeFailureText,
  realtimeMicrophoneFailureCode,
  realtimeMicrophoneFailureText,
  realtimeStartFailureText,
} from "./realtime/microphone-failure-text";
export type { MicrophoneFailureSurface } from "./realtime/microphone-failure-text";
export {
  nearestVideoTileCorner,
  VIDEO_TILE_DRAG_SLOP,
  videoTileOrigin,
  videoTileSize,
} from "./realtime/video-tile-layout";
export type { VideoTileArea, VideoTileCorner, VideoTileSize } from "./realtime/video-tile-layout";
