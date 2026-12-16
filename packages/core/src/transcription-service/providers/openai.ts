import {
  voiceInputModelReportsDurationOnly,
  type VoiceInputPricing,
  type VoiceInputUsage,
} from "@opengeni/config";
import {
  transcriptionProviderOutOfCredit,
  type RecordingTranscriptionProvider,
} from "../../recording-transcription";
import { TranscriptionServiceError } from "../../transcription";
import { longProviderRequest } from "../../provider-request";
import {
  deploymentTextModel,
  keytermsPrompt,
  requestIdOf,
  textRequestAudio,
  textTranscriptionResult,
} from "../text-models";
import {
  createOpenAiRealtimeLiveSession,
  openAiLanguage,
  openAiRealtimeOrigins,
  openAiRealtimeTranscribes,
} from "./openai-realtime";

/** OpenAI's file transcription API: about 25 minutes or 25 MB per request. */
export const OPENAI_TRANSCRIPTION_LIMITS = {
  maxDurationSeconds: 1_400,
  maxFileBytes: 25 * 1024 * 1024,
};

export function createOpenAiTranscriptionProvider(input: {
  apiKey: string;
  baseUrl: string;
  model: string;
  pricing?: VoiceInputPricing | null;
  fetch?: typeof fetch;
}): RecordingTranscriptionProvider {
  const fetchImpl = input.fetch ?? fetch;
  const live = openAiRealtimeTranscribes(input.model);
  return {
    id: "openai",
    name: "OpenAI",
    funding: "deployment",
    ...(live
      ? {
          liveOrigins: openAiRealtimeOrigins(input.baseUrl),
          liveProtocol: "openai.realtime" as const,
        }
      : {}),
    models: [
      deploymentTextModel({
        model: input.model,
        name: input.model,
        pricing: input.pricing ?? null,
        ...OPENAI_TRANSCRIPTION_LIMITS,
        live,
      }),
    ],
    async createLiveSession(request) {
      return await createOpenAiRealtimeLiveSession({
        providerName: "OpenAI",
        baseUrl: input.baseUrl,
        headers: { Authorization: `Bearer ${input.apiKey}` },
        model: input.model,
        request,
        fetch: fetchImpl,
      });
    },
    async transcribe(request) {
      const { audio, mimeType, filename } = textRequestAudio(request);
      const requestId = requestIdOf(request);
      const signal = request.signal;
      const form = new FormData();
      form.append("file", audioBlob(audio, mimeType), filename);
      form.append("model", input.model);
      const language = openAiLanguage(request.language);
      if (language) form.append("language", language);
      const prompt = keytermsPrompt(request);
      if (prompt) form.append("prompt", prompt);
      // Whisper reports its billed audio duration only in verbose_json.
      if (voiceInputModelReportsDurationOnly(input.model)) {
        form.append("response_format", "verbose_json");
      }
      let response: Response;
      try {
        response = await fetchImpl(
          `${input.baseUrl}/audio/transcriptions`,
          longProviderRequest({
            method: "POST",
            headers: {
              Authorization: `Bearer ${input.apiKey}`,
              // Observability only; the upstream API is not treated as idempotent.
              "x-opengeni-request-id": requestId,
            },
            body: form,
            ...(signal ? { signal } : {}),
          }),
        );
      } catch (error) {
        throw fetchError(error);
      }
      if (!response.ok) {
        throw responseError(response.status, await response.json().catch(() => null));
      }
      const body = await response.json().catch(() => null);
      const parsed = parseTranscriptionResponseBody(body);
      if (!parsed) {
        throw new TranscriptionServiceError({
          code: "provider",
          message: "Invalid transcription response.",
        });
      }
      return textTranscriptionResult(parsed);
    },
  };
}

/**
 * OpenAI-compatible `/audio/transcriptions` JSON (OpenAI and Azure OpenAI).
 * `usage` is `{type:"tokens", input_tokens, input_token_details:{audio_tokens,
 * text_tokens}, output_tokens, total_tokens}` for the gpt-4o-transcribe family
 * or `{type:"duration", seconds}` for duration-billed models; Whisper
 * `verbose_json` carries the processed audio `duration`. Unusable usage is
 * dropped (null), never guessed.
 */
export function parseTranscriptionResponseBody(
  body: unknown,
): { text: string; languages: string[]; usage: VoiceInputUsage | null } | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  if (typeof record.text !== "string") return null;
  const languages =
    typeof record.language === "string" && record.language
      ? [record.language]
      : Array.isArray(record.languages)
        ? record.languages.flatMap((language) => {
            const code = typeof language === "string" ? language : language?.code;
            return typeof code === "string" && code ? [code] : [];
          })
        : [];
  return { text: record.text, languages, usage: parseTranscriptionUsage(record) };
}

export function parseTranscriptionUsage(body: Record<string, unknown>): VoiceInputUsage | null {
  const usage = body.usage;
  if (usage && typeof usage === "object") {
    const record = usage as Record<string, unknown>;
    if (record.type === "tokens") {
      const inputTokens = count(record.input_tokens);
      const outputTokens = count(record.output_tokens);
      if (inputTokens !== null && outputTokens !== null) {
        const details =
          record.input_token_details && typeof record.input_token_details === "object"
            ? (record.input_token_details as Record<string, unknown>)
            : {};
        return {
          kind: "tokens",
          inputTokens,
          audioInputTokens: count(details.audio_tokens) ?? 0,
          textInputTokens: count(details.text_tokens) ?? 0,
          outputTokens,
        };
      }
    }
    if (record.type === "duration" && seconds(record.seconds) !== null) {
      return { kind: "duration", seconds: seconds(record.seconds)! };
    }
  }
  const duration = seconds(body.duration);
  return duration === null ? null : { kind: "duration", seconds: duration };
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function seconds(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value < 86_400
    ? value
    : null;
}

function audioBlob(audio: Uint8Array, mimeType: string): Blob {
  return new Blob([new Uint8Array(audio).buffer], { type: mimeType });
}

/**
 * A failed response as a voice input error. `body` is the provider's error
 * body, when read: an account out of credit (OpenAI says so with 429
 * `insufficient_quota`) is told apart from a busy or rejecting provider.
 */
export function responseError(status: number, body?: unknown): TranscriptionServiceError {
  if (transcriptionProviderOutOfCredit(body)) {
    return new TranscriptionServiceError({
      fallbackSafe: true,
      code: "unavailable",
      message: "Transcription is unavailable.",
      providerCode: "quota_exceeded",
    });
  }
  if (status === 401 || status === 403) {
    return new TranscriptionServiceError({
      fallbackSafe: true,
      code: "unavailable",
      message: "Transcription is unavailable.",
      providerCode: "unauthorized",
    });
  }
  if (status === 413) {
    return new TranscriptionServiceError({
      code: "too_large",
      message: "Audio is too large.",
    });
  }
  if (status === 400 || status === 422) {
    return new TranscriptionServiceError({
      code: "invalid_audio",
      message: "Audio could not be transcribed.",
    });
  }
  if (status === 408 || status === 504) {
    return new TranscriptionServiceError({
      code: "timeout",
      message: "Transcription timed out.",
      retryable: true,
    });
  }
  return new TranscriptionServiceError({
    code: status >= 500 ? "unavailable" : "provider",
    message: "Transcription provider failed.",
    retryable: status >= 500,
  });
}

export function fetchError(error: unknown): TranscriptionServiceError {
  if (error instanceof DOMException && error.name === "AbortError") {
    return new TranscriptionServiceError({
      code: "cancelled",
      message: "Transcription was cancelled.",
    });
  }
  return new TranscriptionServiceError({
    code: "network",
    message: "Transcription provider is unreachable.",
    retryable: true,
  });
}
