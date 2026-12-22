import {
  GPT_LIVE_UPSTREAM_CAPABILITIES,
  type RealtimeModelCapabilities,
  VOICE_ONLY_REALTIME_CAPABILITIES,
  resolveOpenAiLiveModel,
} from "../realtime-model-capabilities";
import { AZURE_LIVE_REALTIME_MODEL_ID } from "../realtime-voice-pricing";

export const CODEX_REALTIME_MODEL_ID = "gpt-live-1-boulder-alpha" as const;

export const SUPERGROK_REALTIME_MODEL_ID = "supergrok/grok-voice-think-fast-2.0" as const;

export const OPENGENI_REALTIME_MODEL_ID_PREFIX = "opengeni-gateway/" as const;

export const WORKSPACE_REALTIME_MODEL_ID_PREFIX = "workspace-gateway/" as const;

/** Curated voice models exposed through AI Gateway's normalized realtime API. */
export const AI_GATEWAY_REALTIME_MODELS = {
  openaiRealtime21: {
    upstreamModelId: "openai/gpt-realtime-2.1",
    managedModelId: `${OPENGENI_REALTIME_MODEL_ID_PREFIX}openai/gpt-realtime-2.1`,
    workspaceModelId: `${WORKSPACE_REALTIME_MODEL_ID_PREFIX}openai/gpt-realtime-2.1`,
    label: "GPT Realtime 2.1",
    description: "Best overall voice intelligence",
  },
  openaiRealtimeMini: {
    upstreamModelId: "openai/gpt-realtime-mini",
    managedModelId: `${OPENGENI_REALTIME_MODEL_ID_PREFIX}openai/gpt-realtime-mini`,
    workspaceModelId: `${WORKSPACE_REALTIME_MODEL_ID_PREFIX}openai/gpt-realtime-mini`,
    label: "GPT Realtime Mini",
    description: "Faster, lighter live voice",
  },
  grokVoiceThinkFast20: {
    upstreamModelId: "xai/grok-voice-think-fast-2.0",
    managedModelId: `${OPENGENI_REALTIME_MODEL_ID_PREFIX}xai/grok-voice-think-fast-2.0`,
    workspaceModelId: `${WORKSPACE_REALTIME_MODEL_ID_PREFIX}xai/grok-voice-think-fast-2.0`,
    label: "Grok Voice Think Fast 2.0",
    description: "Fast, natural xAI voice",
  },
} as const;

export const ELEVENLABS_REALTIME_MODEL_ID_PREFIX = "workspace-elevenlabs/" as const;

/**
 * Eleven Realtime speech-to-speech models, reached with the workspace's own
 * ElevenLabs key. v1 max comes first: it is far more reliable at handing work
 * to the session agent.
 */
export const ELEVENLABS_REALTIME_MODELS = {
  v1Max: {
    upstreamModelId: "eleven_realtime_v1_max",
    modelId: `${ELEVENLABS_REALTIME_MODEL_ID_PREFIX}eleven_realtime_v1_max`,
    label: "Eleven Realtime v1 max",
    description: "Reasons before replying; best at handing off work",
  },
  v1Mini: {
    upstreamModelId: "eleven_realtime_v1_mini",
    modelId: `${ELEVENLABS_REALTIME_MODEL_ID_PREFIX}eleven_realtime_v1_mini`,
    label: "Eleven Realtime v1 mini",
    description: "Lowest latency and cost",
  },
} as const;

/** The ElevenLabs upstream model of a realtime model id, or null for other providers. */
export function resolveElevenLabsRealtimeModel(modelId: string): string | null {
  for (const model of Object.values(ELEVENLABS_REALTIME_MODELS)) {
    if (model.modelId === modelId) return model.upstreamModelId;
  }
  return null;
}

/**
 * Conversation languages Eleven Realtime accepts (both models). ElevenLabs does
 * not detect the spoken language: the session's language sets what it hears and
 * the language it replies in, and an unlisted code fails the session.
 */
export const ELEVENLABS_REALTIME_LANGUAGES = [
  "af",
  "am",
  "ar",
  "as",
  "ast",
  "az",
  "be",
  "bg",
  "bn",
  "bs",
  "ca",
  "cs",
  "cy",
  "da",
  "de",
  "el",
  "en",
  "es",
  "et",
  "fa",
  "fi",
  "fil",
  "fr",
  "ga",
  "gl",
  "gu",
  "ha",
  "he",
  "hi",
  "hr",
  "hu",
  "hy",
  "id",
  "is",
  "it",
  "ja",
  "jv",
  "ka",
  "kk",
  "kn",
  "ko",
  "ky",
  "lb",
  "lg",
  "lo",
  "lt",
  "lv",
  "mi",
  "mk",
  "ml",
  "mn",
  "mr",
  "ms",
  "mt",
  "my",
  "ne",
  "nl",
  "no",
  "oc",
  "or",
  "pa",
  "pl",
  "ps",
  "pt",
  "pt-br",
  "ro",
  "ru",
  "sd",
  "sk",
  "sl",
  "sn",
  "so",
  "sr",
  "sv",
  "sw",
  "ta",
  "te",
  "tg",
  "th",
  "tl",
  "tr",
  "uk",
  "ur",
  "uz",
  "vi",
  "wo",
  "yo",
  "yue",
  "zh",
  "zu",
] as const;

// Tags whose language ElevenLabs lists under another code: Norwegian Bokmål and
// Nynorsk are Norwegian, and the legacy Hebrew, Indonesian and Javanese codes.
const ELEVENLABS_REALTIME_LANGUAGE_ALIASES: Readonly<Record<string, string>> = {
  nb: "no",
  nn: "no",
  iw: "he",
  in: "id",
  jw: "jv",
};

/**
 * The Eleven Realtime language for a BCP 47 tag such as `nb-NO` or `pt-BR`, or
 * null when ElevenLabs does not support it.
 */
export function resolveElevenLabsRealtimeLanguage(tag: string): string | null {
  const normalized = tag.trim().toLowerCase().replaceAll("_", "-");
  const supported: readonly string[] = ELEVENLABS_REALTIME_LANGUAGES;
  if (supported.includes(normalized)) return normalized;
  const base = normalized.split("-")[0] ?? "";
  const language = ELEVENLABS_REALTIME_LANGUAGE_ALIASES[base] ?? base;
  return supported.includes(language) ? language : null;
}

export type AiGatewayRealtimeModel =
  (typeof AI_GATEWAY_REALTIME_MODELS)[keyof typeof AI_GATEWAY_REALTIME_MODELS];

export function resolveAiGatewayRealtimeModel(
  modelId: string,
): { source: "managed" | "workspace"; upstreamModelId: string } | null {
  for (const model of Object.values(AI_GATEWAY_REALTIME_MODELS)) {
    if (model.managedModelId === modelId) {
      return { source: "managed", upstreamModelId: model.upstreamModelId };
    }
    if (model.workspaceModelId === modelId) {
      return { source: "workspace", upstreamModelId: model.upstreamModelId };
    }
  }
  return null;
}

const CODEX_REALTIME_CAPABILITIES: RealtimeModelCapabilities = Object.freeze({
  ...VOICE_ONLY_REALTIME_CAPABILITIES,
  // The subscription's own WebRTC transport: no video, standby or eagerness
  // fields are part of it, and neither Instant Connect nor a pre-negotiated
  // data channel is known to work on its call endpoint.
  transport: "webrtc",
});

const AZURE_LIVE_REALTIME_CAPABILITIES: RealtimeModelCapabilities = Object.freeze({
  ...VOICE_ONLY_REALTIME_CAPABILITIES,
  // The same /live/sessions wire as OpenAI, serving gpt-live-1 by deployment.
  // Nothing beyond voice is verified on Azure (no Instant Connect or
  // pre-negotiated data channel either), so nothing beyond voice is sent.
  transport: "webrtc",
});

const ELEVENLABS_REALTIME_CAPABILITIES: RealtimeModelCapabilities = Object.freeze({
  ...VOICE_ONLY_REALTIME_CAPABILITIES,
  speechEagerness: true,
});

/**
 * What a realtime voice model can do. Every voice model Opengeni offers is
 * declared here; an unknown id has nothing beyond voice.
 */
export function realtimeModelCapabilities(model: string): RealtimeModelCapabilities {
  const openAiLive = resolveOpenAiLiveModel(model);
  if (openAiLive) return GPT_LIVE_UPSTREAM_CAPABILITIES[openAiLive.upstreamModelId];
  if (model === AZURE_LIVE_REALTIME_MODEL_ID) return AZURE_LIVE_REALTIME_CAPABILITIES;
  if (model === CODEX_REALTIME_MODEL_ID) return CODEX_REALTIME_CAPABILITIES;
  if (resolveElevenLabsRealtimeModel(model) !== null) return ELEVENLABS_REALTIME_CAPABILITIES;
  return VOICE_ONLY_REALTIME_CAPABILITIES;
}
