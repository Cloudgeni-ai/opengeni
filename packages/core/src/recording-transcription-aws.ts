import type { RecordingTranscriptionCapabilities } from "@opengeni/contracts";
import {
  awsDeploymentCredentials,
  presignAwsUrl,
  signAwsRequest,
  type AwsCredentialProvider,
  type AwsCredentials,
} from "@opengeni/runtime";
import { longProviderRequest } from "./provider-request";
import {
  canonicalLanguageTag,
  RecordingTranscriptionError,
  type RecordingTranscribedWord,
  type RecordingTranscriptionErrorCode,
  type RecordingTranscriptionProvider,
  type RecordingTranscriptionRequest,
  type RecordingTranscriptionResult,
} from "./recording-transcription";

/**
 * Amazon Transcribe in the deployment's own AWS account (docs/amazon-transcribe.md).
 * Requests are signed with the deployment's AWS identity from the SDK default
 * chain (IRSA, EKS Pod Identity, instance role), the same identity Amazon
 * Bedrock uses, and audio is processed in the configured region.
 *
 * Whole files go to TranscribeAudio, which takes the audio in the request and
 * answers with the transcript, so no S3 bucket is needed. Live transcripts
 * stream from the recording device straight to Transcribe's WebSocket API on
 * a URL presigned here; the device never holds AWS credentials.
 */

export const AWS_TRANSCRIBE_PROVIDER_ID = "aws-transcribe";
export const AWS_TRANSCRIBE_MODEL = "transcribe";
export const AWS_TRANSCRIBE_STREAMING_MODEL = "transcribe-streaming";

/** One hour of audio is TranscribeAudio's limit; a request stuck for this long has failed. */
const AWS_TRANSCRIBE_REQUEST_TIMEOUT_MILLISECONDS = 30 * 60 * 1_000;
/**
 * How long a presigned streaming URL opens new streams (AWS allows up to
 * 300 seconds). The recorder connects as soon as it has the grant and asks
 * for a new one to reconnect, so a short window only narrows what a leaked
 * URL can open; an open stream keeps running past it.
 */
const AWS_TRANSCRIBE_STREAMING_URL_SECONDS = 60;
const LIVE_SAMPLE_RATE = 16_000;

/** The base languages TranscribeAudio takes (its `SyncLanguage`). */
const SYNC_LANGUAGES = ["de", "en", "es", "fr", "it", "ja", "ko", "pt", "zh"] as const;

/**
 * Regions that offered TranscribeAudio at its launch (AWS What's New,
 * 2026-11-20), all of which also stream. Elsewhere the provider still works
 * where AWS has since added it, but isn't made the deployment's default.
 */
const TRANSCRIBE_AUDIO_REGIONS = new Set([
  "us-east-1",
  "us-east-2",
  "us-west-2",
  "ca-central-1",
  "eu-west-1",
  "eu-west-2",
  "eu-central-1",
  "ap-south-1",
  "ap-southeast-1",
  "ap-southeast-2",
  "ap-northeast-1",
  "ap-northeast-2",
  "sa-east-1",
]);

/** Whether a region is known to offer TranscribeAudio and streaming. */
export function awsTranscribeRegionKnown(region: string): boolean {
  return TRANSCRIBE_AUDIO_REGIONS.has(region);
}

/** Locales Amazon Transcribe streams (docs: supported languages, "streaming"). */
const STREAMING_LOCALES = new Set(
  (
    "af-ZA am-ET ar-AE ar-SA be-BY bg-BG bn-IN bs-BA ca-ES ckb-IQ ckb-IR cs-CZ cy-WL da-DK " +
    "de-CH de-DE el-GR en-AB en-AU en-GB en-IE en-IN en-NZ en-US en-WL en-ZA es-ES es-MX " +
    "es-US et-ET eu-ES fa-AF fa-IR fi-FI fr-CA fr-FR gl-ES gu-IN he-IL hi-IN hr-HR ht-HT " +
    "hu-HU hy-AM id-ID is-IS it-IT ja-JP jv-ID ka-GE kab-DZ kk-KZ km-KH kn-IN ko-KR lg-IN " +
    "lt-LT lv-LV mk-MK ml-IN mr-IN ms-MY my-MM ne-NP nl-NL no-NO or-IN pa-IN pl-PL ps-AF " +
    "pt-BR pt-PT ro-RO ru-RU si-LK sk-SK sl-SI so-SO sq-AL sr-RS su-ID sv-SE sw-BI sw-KE " +
    "sw-RW sw-TZ sw-UG ta-IN te-IN th-TH tl-PH tr-TR uk-UA uz-UZ vi-VN zh-CN zh-HK zh-TW zu-ZA"
  ).split(" "),
);

/** The locale a language streams in when the hint names no region. */
const PREFERRED_STREAMING_LOCALES: Record<string, string> = {
  ar: "ar-SA",
  ckb: "ckb-IQ",
  de: "de-DE",
  en: "en-US",
  es: "es-US",
  fa: "fa-IR",
  fr: "fr-FR",
  pt: "pt-BR",
  sw: "sw-KE",
  zh: "zh-CN",
};

/** What Amazon Transcribe chooses between when a recording names no language. */
export const AWS_TRANSCRIBE_DEFAULT_LANGUAGE_OPTIONS = [
  "en-US",
  "es-US",
  "fr-FR",
  "de-DE",
  "it-IT",
] as const;

/**
 * TranscribeAudio: one request per file of up to 25 MB and an hour, words
 * timed, speakers told apart (up to 30). Longer tracks are sent in pieces.
 */
const TRANSCRIBE_CAPABILITIES: RecordingTranscriptionCapabilities = {
  batch: true,
  live: false,
  diarization: true,
  liveDiarization: false,
  multichannel: false,
  maxSpeakers: 30,
  wordTimestamps: true,
  languages: [...SYNC_LANGUAGES],
  languageDetection: true,
  keyterms: true,
  speakerLibrary: false,
  maxDurationSeconds: 60 * 60,
  maxFileBytes: 25 * 1024 * 1024,
};

/** Streaming over WebSocket: text as it is spoken, per track. */
const TRANSCRIBE_STREAMING_CAPABILITIES: RecordingTranscriptionCapabilities = {
  batch: false,
  live: true,
  diarization: false,
  liveDiarization: false,
  multichannel: false,
  maxSpeakers: null,
  wordTimestamps: true,
  languages: [],
  languageDetection: true,
  keyterms: false,
  speakerLibrary: false,
  maxDurationSeconds: null,
  maxFileBytes: null,
};

function languageParts(code: string): {
  base: string;
  region: string | null;
  script: string;
} {
  const parts = canonicalLanguageTag(code).split("-");
  let base = (parts[0] ?? "").toLowerCase();
  // Norwegian's written forms are one spoken language to Transcribe.
  if (base === "nb" || base === "nn" || base === "nob" || base === "nno") base = "no";
  const region = parts.slice(1).find((part) => /^[A-Za-z]{2}$/u.test(part)) ?? null;
  const script = parts.slice(1).find((part) => /^[A-Za-z]{4}$/u.test(part)) ?? "";
  return {
    base,
    region: region?.toUpperCase() ?? null,
    script: script.toLowerCase(),
  };
}

/**
 * The base language TranscribeAudio takes for an ISO 639 hint ("en",
 * "zh-TW"), or null when it transcribes none of it.
 */
export function awsTranscribeLanguage(code: string): string | null {
  const { base, region, script } = languageParts(code);
  if (base === "yue") return "zh-HK";
  if (base === "zh") {
    if (region === "HK" || region === "MO") return "zh-HK";
    if (region === "TW" || (!region && script === "hant")) return "zh-TW";
    return "zh-CN";
  }
  return (SYNC_LANGUAGES as readonly string[]).includes(base) ? base : null;
}

/**
 * The streaming locale for an ISO 639 hint: the hint's own region where
 * Transcribe streams it, else the deployment's option in that language,
 * else the language's usual locale. Null when it streams none of it.
 */
export function awsTranscribeStreamingLocale(
  code: string,
  options: readonly string[] = AWS_TRANSCRIBE_DEFAULT_LANGUAGE_OPTIONS,
): string | null {
  const { base, region, script } = languageParts(code);
  if (base === "yue") return "zh-HK";
  const exact = region ? `${base}-${region}` : null;
  if (exact && STREAMING_LOCALES.has(exact)) return exact;
  if (base === "zh" && script === "hant") return "zh-TW";
  const configured = options.find((locale) => locale.split("-")[0] === base);
  if (configured) return configured;
  return (
    PREFERRED_STREAMING_LOCALES[base] ??
    [...STREAMING_LOCALES].find((locale) => locale.split("-")[0] === base) ??
    null
  );
}

/** Characters that attach to the word before them rather than starting a new one. */
const ATTACHED_PUNCTUATION = /^[.,!?;:…%)\]}»"'’”。、，！？：；）」』】〕〉》]+$/u;
/** Characters that open the word after them. */
const OPENING_PUNCTUATION = /^[¿¡«“‘([{（「『【〔〈《]+$/u;
/** Scripts written without spaces between words. */
const UNSPACED_START = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}（「『【〔〈《]/u;
const UNSPACED_END =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}。、，！？：；）」』】〕〉》ー]$/u;

function milliseconds(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value * 1_000)
    : null;
}

type AwsTranscribeItem = {
  Content?: unknown;
  StartTime?: unknown;
  EndTime?: unknown;
  SpeakerLabel?: unknown;
  LanguageCode?: unknown;
};

/**
 * Turn a TranscribeAudio response into our words. Punctuation comes as its
 * own item; it is joined to the word it belongs to.
 */
export function parseAwsTranscribeTranscript(
  body: unknown,
  requestedLanguage?: string,
): RecordingTranscriptionResult {
  const response =
    body && typeof body === "object"
      ? (body as { TranscriptResponse?: unknown }).TranscriptResponse
      : undefined;
  const results =
    response && typeof response === "object"
      ? (response as { Results?: unknown }).Results
      : undefined;
  if (!results || typeof results !== "object") {
    throw new RecordingTranscriptionError(
      "Amazon Transcribe returned no transcript",
      "provider",
      true,
    );
  }
  const metadata = ((response as { Metadata?: unknown }).Metadata ?? {}) as {
    LanguageCode?: unknown;
    LanguageCodes?: unknown;
  };
  const { Items, Transcript } = results as {
    Items?: unknown;
    Transcript?: unknown;
  };
  const items = Array.isArray(Items) ? (Items as AwsTranscribeItem[]) : [];
  const words: RecordingTranscribedWord[] = [];
  const heard = new Set<string>();
  let opening = "";
  for (const item of items) {
    const text = typeof item?.Content === "string" ? item.Content.trim() : "";
    if (!text) continue;
    const start = milliseconds(item.StartTime);
    const end = milliseconds(item.EndTime);
    const previous = words.at(-1);
    if (ATTACHED_PUNCTUATION.test(text) && previous) {
      previous.text += text;
      continue;
    }
    if (OPENING_PUNCTUATION.test(text)) {
      opening += text;
      continue;
    }
    // Untimed text that isn't punctuation starts where the word before it ended.
    const at = start ?? previous?.endMilliseconds ?? 0;
    if (typeof item.LanguageCode === "string" && item.LanguageCode.trim()) {
      heard.add(canonicalLanguageTag(item.LanguageCode));
    }
    words.push({
      text: `${opening}${text}`,
      startMilliseconds: at,
      endMilliseconds: Math.max(at, end ?? at),
      speaker:
        typeof item.SpeakerLabel === "string" && item.SpeakerLabel ? item.SpeakerLabel : null,
      // Chinese and Japanese words follow one another without a space.
      spaceBefore:
        previous !== undefined &&
        !(UNSPACED_END.test(previous.text) && UNSPACED_START.test(`${opening}${text}`)),
    });
    opening = "";
  }
  words.sort((left, right) => left.startMilliseconds - right.startMilliseconds);
  const languages = new Set<string>();
  if (Array.isArray(metadata.LanguageCodes)) {
    for (const entry of metadata.LanguageCodes as Array<{
      LanguageCode?: unknown;
      DurationInSeconds?: unknown;
    }>) {
      const duration = entry?.DurationInSeconds;
      if (
        typeof entry?.LanguageCode === "string" &&
        entry.LanguageCode &&
        (typeof duration !== "number" || duration > 0)
      ) {
        languages.add(canonicalLanguageTag(entry.LanguageCode));
      }
    }
  }
  if (typeof metadata.LanguageCode === "string" && metadata.LanguageCode) {
    languages.add(canonicalLanguageTag(metadata.LanguageCode));
  }
  for (const tag of heard) languages.add(tag);
  if (languages.size === 0 && requestedLanguage?.trim()) {
    languages.add(canonicalLanguageTag(requestedLanguage));
  }
  const text = typeof Transcript === "string" ? Transcript.trim() : "";
  return {
    languages: [...languages],
    // TranscribeAudio reports no audio length; the caller measures it.
    audioMilliseconds: null,
    diarized: words.some((word) => word.speaker !== null),
    words,
    ...(text ? { text } : {}),
    usage: null,
  };
}

type AwsTranscribeFailure = {
  status: number;
  code: string | null;
  reason: string | null;
  message: string | null;
  requestId: string | null;
};

/** An AWS JSON error: `__type` (or the x-amzn-ErrorType header), `Message` and `Reason`. */
async function awsTranscribeFailure(response: Response): Promise<AwsTranscribeFailure> {
  const text = await response.text().catch(() => "");
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
  } catch {
    // Not JSON: the status says what happened.
  }
  const type =
    (typeof body.__type === "string" ? body.__type : null) ??
    response.headers.get("x-amzn-errortype");
  // "com.amazonaws.transcribe#BadRequestException" or "BadRequestException:http://…".
  const code = type ? (type.split("#").at(-1)?.split(":")[0]?.trim() ?? null) : null;
  const message =
    typeof body.Message === "string"
      ? body.Message
      : typeof body.message === "string"
        ? body.message
        : null;
  return {
    status: response.status,
    code: code && /^[A-Za-z]{1,80}$/u.test(code) ? code : null,
    reason:
      typeof body.Reason === "string" && /^[A-Za-z]{1,60}$/u.test(body.Reason) ? body.Reason : null,
    message: message ? message.slice(0, 2_000) : null,
    requestId: awsRequestId(response),
  };
}

function awsRequestId(response: Response): string | null {
  for (const header of ["x-amzn-requestid", "x-amz-request-id"]) {
    const value = response.headers.get(header)?.trim();
    if (value) return value.slice(0, 128);
  }
  return null;
}

const UNAUTHORIZED_CODES = new Set([
  "AccessDeniedException",
  "UnrecognizedClientException",
  "InvalidSignatureException",
  "IncompleteSignature",
  "MissingAuthenticationToken",
  "ExpiredTokenException",
  "InvalidClientTokenId",
]);
const THROTTLED_CODES = new Set([
  "LimitExceededException",
  "ThrottlingException",
  "TooManyRequestsException",
]);
/** BadRequestException reasons about the audio rather than the request. */
const AUDIO_REASONS = new Set([
  "audioTooShort",
  "unsupportedAudioFormat",
  "unsupportedChannelCount",
  "invalidAudio",
  "mediaDownloadFailed",
]);
const TOO_LARGE_REASONS = new Set(["audioTooLong", "audioFileTooLarge"]);

function awsTranscribeError(
  failure: AwsTranscribeFailure,
  region: string,
): RecordingTranscriptionError {
  const { status, code, reason } = failure;
  const label = [code, reason].filter(Boolean).join(": ");
  // A region without TranscribeAudio doesn't know the operation.
  const unknownOperation = code === "UnknownOperationException";
  const message = unknownOperation
    ? `Amazon Transcribe doesn't offer TranscribeAudio in ${region}; use a region that does, or another model for recordings`
    : `Amazon Transcribe could not transcribe this audio (HTTP ${status}${label ? `: ${label}` : ""})`;
  const detail = {
    status,
    ...(code ? { providerCode: reason ? `${code}:${reason}` : code } : {}),
    ...(failure.message ? { providerMessage: failure.message } : {}),
    ...(failure.requestId ? { requestId: failure.requestId } : {}),
  };
  const error = (errorCode: RecordingTranscriptionErrorCode, retryable: boolean) =>
    new RecordingTranscriptionError(message, errorCode, retryable, detail);
  if (unknownOperation) return error("not_supported", false);
  if ((code && UNAUTHORIZED_CODES.has(code)) || status === 401 || status === 403) {
    return error("unauthorized", false);
  }
  if ((reason && TOO_LARGE_REASONS.has(reason)) || status === 413) return error("too_large", false);
  if (reason && AUDIO_REASONS.has(reason)) return error("invalid_audio", false);
  if ((code && THROTTLED_CODES.has(code)) || status === 429) return error("rate_limited", true);
  if (status === 408 || status >= 500) return error("unavailable", true);
  return error("provider", false);
}

/** What the transport said when no answer came: its code (ECONNRESET) and message. */
function transportFailure(error: unknown): {
  providerCode?: string;
  providerMessage?: string;
} {
  if (!(error instanceof Error)) return {};
  const code = (error as { code?: unknown }).code;
  const cause = (error as { cause?: unknown }).cause;
  const causeCode =
    cause && typeof cause === "object" ? (cause as { code?: unknown }).code : undefined;
  const transportCode = typeof code === "string" ? code : causeCode;
  return {
    ...(typeof transportCode === "string" && transportCode ? { providerCode: transportCode } : {}),
    providerMessage: `${error.name}: ${error.message}`.slice(0, 2_000),
  };
}

function keytermPhrases(keyterms: readonly string[] | undefined): { Text: string }[] {
  const phrases = new Map<string, { Text: string }>();
  for (const term of keyterms ?? []) {
    const text = term.trim().slice(0, 256);
    if (text && !phrases.has(text.toLowerCase())) phrases.set(text.toLowerCase(), { Text: text });
    if (phrases.size === 100) break;
  }
  return [...phrases.values()];
}

/** The TranscribeAudio request for one file, with or without its keyterms. */
export function awsTranscribeRequest(
  input: Pick<
    RecordingTranscriptionRequest,
    "audio" | "language" | "diarize" | "maxSpeakers" | "keyterms"
  >,
  options: { languageOptions?: readonly string[]; keyterms?: boolean } = {},
): Record<string, unknown> {
  const language = input.language?.trim() ? awsTranscribeLanguage(input.language) : null;
  if (input.language?.trim() && !language) {
    throw new RecordingTranscriptionError(
      `Amazon Transcribe can't transcribe ${canonicalLanguageTag(input.language)} audio in one request; it takes ${SYNC_LANGUAGES.join(", ")}`,
      "not_supported",
      false,
    );
  }
  const candidates = [
    ...new Set(
      (options.languageOptions ?? AWS_TRANSCRIBE_DEFAULT_LANGUAGE_OPTIONS)
        .map(awsTranscribeLanguage)
        .filter((value): value is string => value !== null),
    ),
  ];
  const detected = candidates.length >= 2 ? candidates : [];
  const phrases = options.keyterms === false ? [] : keytermPhrases(input.keyterms);
  // TranscribeAudio takes vocabulary for at most five languages.
  const vocabularyLanguages = language ? [language] : detected.slice(0, 5);
  return {
    Media: { MediaBytes: Buffer.from(input.audio.bytes).toString("base64") },
    ...(language
      ? { Language: language }
      : {
          LanguageDetectionMode: "IDENTIFY_LANGUAGE",
          ...(detected.length > 0 ? { LanguageOptions: detected } : {}),
        }),
    ...(input.diarize
      ? {
          ShowSpeakerLabels: true,
          MaxSpeakerLabels: Math.min(30, Math.max(2, Math.round(input.maxSpeakers ?? 30))),
        }
      : {}),
    ...(phrases.length > 0 && vocabularyLanguages.length > 0
      ? {
          VocabularySettings: vocabularyLanguages.map((entry) => ({
            Language: entry,
            Phrases: phrases,
          })),
        }
      : {}),
  };
}

/** Amazon Transcribe in the deployment's AWS account and region. */
export function createAwsTranscribeRecordingTranscriptionProvider(options: {
  region: string;
  /** Locales to choose between when a recording names no language. */
  languageOptions?: readonly string[];
  /** The deployment's AWS identity; defaults to the SDK default chain. */
  credentials?: AwsCredentialProvider;
  fetch?: typeof fetch;
  timeoutMilliseconds?: number;
  now?: () => Date;
}): RecordingTranscriptionProvider {
  const request = options.fetch ?? fetch;
  const { region } = options;
  const languageOptions = options.languageOptions?.length
    ? options.languageOptions
    : AWS_TRANSCRIBE_DEFAULT_LANGUAGE_OPTIONS;
  // Streaming identifies among locales it streams, one per language and at
  // least two (nb-NO is streamed as no-NO); otherwise the default options.
  const streamingLanguageOptions = (() => {
    const locales = new Map<string, string>();
    for (const option of languageOptions) {
      const locale = awsTranscribeStreamingLocale(option, []);
      const base = locale?.split("-")[0];
      if (locale && base && !locales.has(base)) locales.set(base, locale);
    }
    return locales.size >= 2 ? [...locales.values()] : [...AWS_TRANSCRIBE_DEFAULT_LANGUAGE_OPTIONS];
  })();
  const endpoint = new URL(`https://transcribe.${region}.amazonaws.com/`);
  const streamingOrigin = `wss://transcribestreaming.${region}.amazonaws.com:8443`;
  const identity = async (): Promise<AwsCredentials> => {
    try {
      return await (options.credentials ?? awsDeploymentCredentials())();
    } catch (error) {
      // Only the error's name: its text can name roles or the cluster's issuer.
      const name = error instanceof Error ? error.name : "unknown error";
      throw new RecordingTranscriptionError(
        `Amazon Transcribe could not get AWS credentials for this deployment (${name}). Check the IAM role or AWS credentials Opengeni runs with (docs/amazon-transcribe.md).`,
        "unauthorized",
        false,
        { providerCode: name },
      );
    }
  };

  const send = async (body: string, signal: AbortSignal, timeout: AbortSignal) => {
    const credentials = await identity();
    const headers = await signAwsRequest({
      credentials,
      region,
      service: "transcribe",
      url: endpoint,
      headers: {
        "content-type": "application/x-amz-json-1.1",
        "x-amz-target": "Transcribe.TranscribeAudio",
      },
      body,
    });
    try {
      return await request(
        endpoint,
        longProviderRequest({ method: "POST", headers, body, signal }),
      );
    } catch (error) {
      if (timeout.aborted) {
        throw new RecordingTranscriptionError("Amazon Transcribe took too long", "timeout", true);
      }
      if (signal.aborted && !timeout.aborted) throw error;
      throw new RecordingTranscriptionError(
        "Could not reach Amazon Transcribe",
        "network",
        true,
        transportFailure(error),
      );
    }
  };

  return {
    id: AWS_TRANSCRIBE_PROVIDER_ID,
    name: "Amazon Transcribe",
    funding: "deployment",
    liveOrigins: [streamingOrigin],
    liveProtocol: "aws.transcribe_streaming",
    models: [
      {
        model: AWS_TRANSCRIBE_MODEL,
        name: "Amazon Transcribe",
        capabilities: TRANSCRIBE_CAPABILITIES,
        // US East list price, $0.0070 a minute.
        usdPerHour: 0.42,
        audioFormats: ["flac", "wav", "mp3", "webm"],
      },
      {
        model: AWS_TRANSCRIBE_STREAMING_MODEL,
        name: "Amazon Transcribe Streaming",
        capabilities: TRANSCRIBE_STREAMING_CAPABILITIES,
        // US East list price, $0.0100 a minute.
        usdPerHour: 0.6,
      },
    ],
    async transcribe(input) {
      const timeout = AbortSignal.timeout(
        options.timeoutMilliseconds ?? AWS_TRANSCRIBE_REQUEST_TIMEOUT_MILLISECONDS,
      );
      const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
      const first = awsTranscribeRequest(input, { languageOptions });
      let response = await send(JSON.stringify(first), signal, timeout);
      let failure = response.ok ? null : await awsTranscribeFailure(response);
      // Inline vocabulary phrases have rules of their own; a request refused
      // for anything but its audio is sent once more without them.
      if (
        failure?.code === "BadRequestException" &&
        "VocabularySettings" in first &&
        !(
          failure.reason &&
          (AUDIO_REASONS.has(failure.reason) || TOO_LARGE_REASONS.has(failure.reason))
        )
      ) {
        response = await send(
          JSON.stringify(awsTranscribeRequest(input, { languageOptions, keyterms: false })),
          signal,
          timeout,
        );
        failure = response.ok ? null : await awsTranscribeFailure(response);
      }
      // Under half a second of audio holds no speech: an empty transcript, as other providers give.
      if (failure?.code === "BadRequestException" && failure.reason === "audioTooShort") {
        return {
          languages: input.language?.trim() ? [canonicalLanguageTag(input.language)] : [],
          audioMilliseconds: null,
          diarized: false,
          words: [],
          usage: null,
        };
      }
      if (failure) throw awsTranscribeError(failure, region);
      let text: string;
      try {
        text = await response.text();
      } catch (error) {
        if (timeout.aborted) {
          throw new RecordingTranscriptionError("Amazon Transcribe took too long", "timeout", true);
        }
        if (input.signal?.aborted) throw error;
        const requestId = awsRequestId(response);
        throw new RecordingTranscriptionError(
          "Amazon Transcribe's answer was cut off",
          "network",
          true,
          {
            status: response.status,
            ...transportFailure(error),
            ...(requestId ? { requestId } : {}),
          },
        );
      }
      let body: unknown = null;
      try {
        body = JSON.parse(text);
      } catch {
        // Not a transcript: parsed as none below.
      }
      try {
        return parseAwsTranscribeTranscript(body, input.language);
      } catch (error) {
        if (!(error instanceof RecordingTranscriptionError)) throw error;
        const requestId = awsRequestId(response);
        throw new RecordingTranscriptionError(error.message, error.code, error.retryable, {
          status: response.status,
          ...(requestId ? { requestId } : {}),
        });
      }
    },
    async createLiveSession(input) {
      const locale = input.language?.trim()
        ? awsTranscribeStreamingLocale(input.language, streamingLanguageOptions)
        : null;
      if (input.language?.trim() && !locale) {
        throw new RecordingTranscriptionError(
          `Amazon Transcribe can't stream ${canonicalLanguageTag(input.language)} audio`,
          "not_supported",
          false,
        );
      }
      const url = new URL(`${streamingOrigin}/stream-transcription-websocket`);
      if (locale) {
        url.searchParams.set("language-code", locale);
      } else {
        url.searchParams.set("identify-language", "true");
        url.searchParams.set("language-options", streamingLanguageOptions.join(","));
      }
      url.searchParams.set("media-encoding", "pcm");
      url.searchParams.set("sample-rate", String(LIVE_SAMPLE_RATE));
      const now = options.now?.() ?? new Date();
      const signed = await presignAwsUrl({
        credentials: await identity(),
        region,
        service: "transcribe",
        url,
        expiresInSeconds: AWS_TRANSCRIBE_STREAMING_URL_SECONDS,
        signingDate: now,
      });
      return {
        protocol: "aws.transcribe_streaming",
        url: signed.toString(),
        audio: { encoding: "pcm_s16le", sampleRate: LIVE_SAMPLE_RATE },
        expiresAt: new Date(now.getTime() + AWS_TRANSCRIBE_STREAMING_URL_SECONDS * 1_000),
      };
    },
  };
}
