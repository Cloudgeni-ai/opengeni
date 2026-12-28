/**
 * Batteries-included realtime voice controls and hooks.
 *
 * Import this subpath lazily when the composer action slot is rendered. The
 * base `@opengeni/react` entry remains SSR/browser safe and does not eagerly
 * load microphone, WebRTC, Gateway, or realtime UI code.
 */
export {
  CodexRealtimeControl,
  NewSessionRealtimeControl,
  SessionCodexRealtimeControl,
  SessionRealtimeControl,
  codexRealtimeAdmissionAllowed,
  codexRealtimeAdmissionBlocker,
  prestartSessionRealtime,
  realtimeAppLanguage,
  realtimeConversationLanguage,
  useRealtimeLanguagePreference,
  useRealtimeModelSelection,
  useSessionCodexRealtime,
  useSessionRealtime,
  useWorkspaceRealtimeModelSelection,
} from "./realtime/realtime-control";
export {
  RealtimeModelPickerMenu,
  RealtimeVoiceModelPanel,
} from "./realtime/realtime-control/model-picker";
export { RealtimeVoiceControl } from "./realtime/realtime-control/voice-control";
export type {
  MicrophoneAccess,
  RealtimeLoadState,
  RealtimeModelOption,
  SessionRealtimeCallRecording,
  SessionRealtimeControllerFactory,
} from "./realtime/realtime-control";
export type { EmbeddedRealtimeSessionClientLike } from "./client";
export type { EmbeddedRealtimeSessionClientOverride } from "./session-context";
