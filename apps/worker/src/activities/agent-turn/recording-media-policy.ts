import { isDirectOpenAiApiBaseUrl, type ResolvedModelProvider } from "@opengeni/config";
import type { RecordingMediaRetention, RecordingMediaToolOffer } from "@opengeni/contracts";
import { modelSupportsImageInputForTurn } from "./tool-policy";

/** The model routes whose audio input this table records evidence for. */
export type RecordingAudioRoute =
  | "openai_api_responses"
  | "codex_subscription"
  | "azure_openai"
  | "anthropic"
  | "other";

/**
 * Whether a route takes a recording's audio excerpt inside a tool result,
 * by evidence. A route is switched on only after a real request on it
 * returned a model answer to audio sent as `input_audio` in a
 * `function_call_output`; documentation alone is not enough, because the
 * routes differ in what they forward.
 */
export const RECORDING_AUDIO_ROUTE_EVIDENCE: Readonly<
  Record<RecordingAudioRoute, { audio: boolean; evidence: string }>
> = {
  openai_api_responses: {
    audio: true,
    evidence:
      "Probed on the Responses API with gpt-6.3-astra: input_audio (an mp3 data URL) accepted in a user message and inside function_call_output; billed about 1,200 input tokens a minute of audio (the documentation says about 600). gpt-6.2-astra rejects audio input.",
  },
  codex_subscription: {
    audio: true,
    evidence:
      "Codex 0.179.0: gpt-6.3-astra transcribed two distinct inline MP3 clips on subscription Responses, one inside function_call_output and one in a user message.",
  },
  azure_openai: {
    audio: false,
    evidence: "Not yet probed on Azure OpenAI Responses deployments.",
  },
  anthropic: {
    audio: false,
    evidence: "Claude's Messages API takes text, images and documents, not audio.",
  },
  other: {
    audio: false,
    evidence: "No evidence for this route.",
  },
};

/**
 * The parts of a resolved model these gates read. Every step is optional:
 * some resolutions (and hosts) carry a model without its catalog entry or
 * capabilities, and a gate must answer for them rather than throw.
 */
type RecordingMediaModel = {
  provider?: Pick<
    ResolvedModelProvider,
    "id" | "kind" | "api" | "wireProfile" | "builtin" | "baseUrl"
  >;
  configured?: { upstreamModelId?: string; capabilities?: { inputModalities?: readonly string[] } };
} | null;

/** The audio-evidence route a turn's model runs on. */
export function recordingAudioRouteForTurn(
  resolvedModel: RecordingMediaModel,
): RecordingAudioRoute {
  const provider = resolvedModel?.provider;
  if (!provider) return "other";
  if (provider.kind === "codex-subscription") return "codex_subscription";
  if (provider.api === "anthropic-messages") return "anthropic";
  if (provider.api !== "responses") return "other";
  if (provider.wireProfile === "azure-openai") return "azure_openai";
  const openAiPlatform =
    provider.wireProfile === "openai" &&
    (provider.kind === "direct-openai-workspace" || provider.kind === "direct-openai-organization");
  const builtinDirectOpenAi =
    provider.builtin && provider.id === "openai" && isDirectOpenAiApiBaseUrl(provider.baseUrl);
  return openAiPlatform || builtinDirectOpenAi ? "openai_api_responses" : "other";
}

/**
 * Which recording tools a turn offers. Frames go to every model that takes
 * images. Audio needs both the model's declared audio input and a route
 * whose audio delivery is proven (see {@link RECORDING_AUDIO_ROUTE_EVIDENCE}).
 */
export function recordingMediaToolOfferForTurn(
  resolvedModel: RecordingMediaModel,
): RecordingMediaToolOffer {
  const declaresAudio =
    resolvedModel?.configured?.capabilities?.inputModalities?.includes("audio") === true;
  const route = recordingAudioRouteForTurn(resolvedModel);
  return {
    audio:
      declaresAudio &&
      RECORDING_AUDIO_ROUTE_EVIDENCE[route].audio &&
      (route !== "codex_subscription" ||
        resolvedModel?.configured?.upstreamModelId === "gpt-6.3-astra"),
    frames: modelSupportsImageInputForTurn(resolvedModel),
  };
}

/**
 * The tools a turn offers once the workspace's recording retention is
 * applied: a workspace that keeps no recording audio gets neither tool (and
 * so no notice and no reference lines), whatever its model takes.
 */
export function recordingMediaToolOfferForWorkspace(
  modelOffer: RecordingMediaToolOffer,
  retention: RecordingMediaRetention,
): RecordingMediaToolOffer {
  return retention.record ? modelOffer : { audio: false, frames: false };
}

/** Direct Responses has always heard excerpts. Subscription requests must
 * keep their old omission notes for excerpts fetched before audio support. */
export function recordingAudioReplayForTurn(model: RecordingMediaModel): boolean | "v2" {
  if (!recordingMediaToolOfferForTurn(model).audio) return false;
  return recordingAudioRouteForTurn(model) === "codex_subscription" ? "v2" : true;
}

/** The media types of the audio excerpts the recording audio tool returns. */
export const RECORDING_AUDIO_INPUT_FILE_MEDIA_TYPES = ["audio/mpeg", "audio/wav"] as const;

/**
 * The input file media types a turn's model request keeps: the attachment
 * policy's own, plus recording audio where the turn offers it. Without this
 * the request projection replaces an excerpt's audio with an "unsupported
 * file" note, because attachments never send `input_file` bytes.
 */
export function modelInputFileMediaTypesForTurn(
  attachmentMediaTypes: readonly string[],
  resolvedModel: RecordingMediaModel,
): readonly string[] {
  if (!recordingMediaToolOfferForTurn(resolvedModel).audio) return attachmentMediaTypes;
  return [...new Set([...attachmentMediaTypes, ...RECORDING_AUDIO_INPUT_FILE_MEDIA_TYPES])];
}
