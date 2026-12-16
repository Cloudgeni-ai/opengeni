import { createHash, createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
  awsTranscribeLanguage,
  awsTranscribeRequest,
  awsTranscribeStreamingLocale,
  createAwsTranscribeRecordingTranscriptionProvider,
  parseAwsTranscribeTranscript,
} from "../src/recording-transcription-aws";
import { RecordingTranscriptionError } from "../src/recording-transcription";

const SECRET = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
const credentials = async () => ({
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: SECRET,
  sessionToken: "session-token/with+chars=",
});

const audio = {
  bytes: new Uint8Array([1, 2, 3, 4]),
  mimeType: "audio/flac",
  fileName: "track-0.flac",
};

/** A TranscribeAudio answer: two speakers, punctuation as its own untimed item. */
const transcribed = {
  TranscriptResponse: {
    Metadata: {
      LanguageCode: "en-GB",
      LanguageCodes: [{ LanguageCode: "en-GB", DurationInSeconds: 3.2 }],
      MediaFormat: "flac",
      MediaSampleRateHertz: 16000,
      SpeakersCount: 2,
    },
    Results: {
      Transcript: "Hello, there. ¿Qué tal?",
      Items: [
        { Id: 0, Content: "Hello", StartTime: 0.1, EndTime: 0.5, SpeakerLabel: "spk_0" },
        { Id: 1, Content: "," },
        { Id: 2, Content: "there", StartTime: 0.6, EndTime: 0.9, SpeakerLabel: "spk_0" },
        { Id: 3, Content: "." },
        { Id: 4, Content: "¿" },
        { Id: 5, Content: "Qué", StartTime: 1.5, EndTime: 1.8, SpeakerLabel: "spk_1" },
        { Id: 6, Content: "tal", StartTime: 1.8, EndTime: 2.1, SpeakerLabel: "spk_1" },
        { Id: 7, Content: "?" },
      ],
    },
  },
};

type Sent = { url: string; headers: Record<string, string>; body: Record<string, unknown> };

function fakeAws(answers: Array<() => Response>) {
  const sent: Sent[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push({
      url: String(input),
      headers: init?.headers as Record<string, string>,
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    const answer = answers.shift();
    if (!answer) throw new Error("unexpected request");
    return answer();
  }) as typeof globalThis.fetch;
  return { sent, fetch };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/x-amz-json-1.1", ...headers },
  });

function provider(fetch: typeof globalThis.fetch, languageOptions?: string[]) {
  return createAwsTranscribeRecordingTranscriptionProvider({
    region: "eu-west-1",
    credentials,
    fetch,
    ...(languageOptions ? { languageOptions } : {}),
    now: () => new Date("2026-12-15T08:00:00Z"),
  });
}

async function failure(promise: Promise<unknown>): Promise<RecordingTranscriptionError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RecordingTranscriptionError);
    return error as RecordingTranscriptionError;
  }
  throw new Error("expected a failure");
}

describe("Amazon Transcribe languages", () => {
  test("maps ISO 639 hints to TranscribeAudio's base languages", () => {
    expect(awsTranscribeLanguage("en")).toBe("en");
    expect(awsTranscribeLanguage("en-GB")).toBe("en");
    expect(awsTranscribeLanguage("eng")).toBe("en");
    expect(awsTranscribeLanguage("zh")).toBe("zh-CN");
    expect(awsTranscribeLanguage("zh-TW")).toBe("zh-TW");
    expect(awsTranscribeLanguage("zh-Hant")).toBe("zh-TW");
    expect(awsTranscribeLanguage("zh-Hant-HK")).toBe("zh-HK");
    expect(awsTranscribeLanguage("yue")).toBe("zh-HK");
    expect(awsTranscribeLanguage("nb")).toBeNull();
    expect(awsTranscribeLanguage("nl")).toBeNull();
  });

  test("maps hints to a streaming locale, preferring the deployment's own", () => {
    expect(awsTranscribeStreamingLocale("en")).toBe("en-US");
    expect(awsTranscribeStreamingLocale("en-GB")).toBe("en-GB");
    expect(awsTranscribeStreamingLocale("en", ["en-GB", "no-NO"])).toBe("en-GB");
    expect(awsTranscribeStreamingLocale("nb")).toBe("no-NO");
    expect(awsTranscribeStreamingLocale("nob")).toBe("no-NO");
    expect(awsTranscribeStreamingLocale("pt")).toBe("pt-BR");
    expect(awsTranscribeStreamingLocale("pt-PT")).toBe("pt-PT");
    expect(awsTranscribeStreamingLocale("de-AT")).toBe("de-DE");
    expect(awsTranscribeStreamingLocale("zh-Hant")).toBe("zh-TW");
    expect(awsTranscribeStreamingLocale("is")).toBe("is-IS");
    expect(awsTranscribeStreamingLocale("xx")).toBeNull();
  });
});

describe("Amazon Transcribe requests", () => {
  test("sends the audio inline with the language, speakers and keyterms", () => {
    const request = awsTranscribeRequest({
      audio,
      language: "en",
      diarize: true,
      maxSpeakers: 4,
      keyterms: ["Opengeni", " opengeni ", "", "EKS"],
    });
    expect(request).toEqual({
      Media: { MediaBytes: "AQIDBA==" },
      Language: "en",
      ShowSpeakerLabels: true,
      MaxSpeakerLabels: 4,
      VocabularySettings: [{ Language: "en", Phrases: [{ Text: "Opengeni" }, { Text: "EKS" }] }],
    });
  });

  test("detects the language among the deployment's options when none is named", () => {
    const request = awsTranscribeRequest(
      { audio, diarize: true, maxSpeakers: 1, keyterms: ["Opengeni"] },
      { languageOptions: ["en-GB", "de-DE", "no-NO"] },
    );
    expect(request).toEqual({
      Media: { MediaBytes: "AQIDBA==" },
      LanguageDetectionMode: "IDENTIFY_LANGUAGE",
      LanguageOptions: ["en", "de"],
      ShowSpeakerLabels: true,
      MaxSpeakerLabels: 2,
      VocabularySettings: [
        { Language: "en", Phrases: [{ Text: "Opengeni" }] },
        { Language: "de", Phrases: [{ Text: "Opengeni" }] },
      ],
    });
    // Fewer than two options TranscribeAudio takes: it detects among all.
    expect(
      awsTranscribeRequest(
        { audio, diarize: false, keyterms: ["Opengeni"] },
        { languageOptions: ["en-GB", "no-NO"] },
      ),
    ).toEqual({ Media: { MediaBytes: "AQIDBA==" }, LanguageDetectionMode: "IDENTIFY_LANGUAGE" });
  });

  test("refuses a language TranscribeAudio doesn't take", () => {
    let error: unknown;
    try {
      awsTranscribeRequest({ audio, language: "nb", diarize: false });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(RecordingTranscriptionError);
    expect((error as RecordingTranscriptionError).code).toBe("not_supported");
    expect((error as RecordingTranscriptionError).retryable).toBe(false);
  });
});

describe("Amazon Transcribe transcripts", () => {
  test("joins punctuation to its words and keeps speakers and languages", () => {
    const result = parseAwsTranscribeTranscript(transcribed, "en");
    expect(result.words).toEqual([
      {
        text: "Hello,",
        startMilliseconds: 100,
        endMilliseconds: 500,
        speaker: "spk_0",
        spaceBefore: false,
      },
      {
        text: "there.",
        startMilliseconds: 600,
        endMilliseconds: 900,
        speaker: "spk_0",
        spaceBefore: true,
      },
      {
        text: "¿Qué",
        startMilliseconds: 1500,
        endMilliseconds: 1800,
        speaker: "spk_1",
        spaceBefore: true,
      },
      {
        text: "tal?",
        startMilliseconds: 1800,
        endMilliseconds: 2100,
        speaker: "spk_1",
        spaceBefore: true,
      },
    ]);
    expect(result.diarized).toBe(true);
    expect(result.languages).toEqual(["en-GB"]);
    expect(result.text).toBe("Hello, there. ¿Qué tal?");
    expect(result.audioMilliseconds).toBeNull();
  });

  test("falls back to the language asked for and treats a missing transcript as a provider error", () => {
    expect(
      parseAwsTranscribeTranscript({ TranscriptResponse: { Results: { Items: [] } } }, "de")
        .languages,
    ).toEqual(["de"]);
    expect(() => parseAwsTranscribeTranscript({})).toThrow(RecordingTranscriptionError);
  });

  test("keeps Chinese and Japanese words together and full-width punctuation on its words", () => {
    const item = (Content: string, StartTime?: number) =>
      StartTime === undefined
        ? { Type: "punctuation", Content }
        : { Type: "pronunciation", Content, StartTime, EndTime: StartTime + 0.2 };
    const words = (Items: unknown[]) =>
      parseAwsTranscribeTranscript({ TranscriptResponse: { Results: { Items } } }, "ja").words;
    expect(
      words([
        item("今日", 0),
        item("は", 0.2),
        item("「", undefined),
        item("晴れ", 0.4),
        item("」"),
      ]),
    ).toMatchObject([
      { text: "今日", spaceBefore: false },
      { text: "は", spaceBefore: false },
      { text: "「晴れ」", spaceBefore: false },
    ]);
    // Latin words in the same transcript keep their spaces.
    expect(words([item("AWS", 0), item("の", 0.2), item("Transcribe", 0.4)])).toMatchObject([
      { text: "AWS", spaceBefore: false },
      { text: "の", spaceBefore: true },
      { text: "Transcribe", spaceBefore: true },
    ]);
  });
});

describe("Amazon Transcribe provider", () => {
  test("is a deployment-funded provider with batch and streaming models", () => {
    const aws = provider(fakeAws([]).fetch);
    expect(aws.id).toBe("aws-transcribe");
    expect(aws.funding).toBe("deployment");
    expect(
      aws.models.map((spec) => [spec.model, spec.capabilities.batch, spec.capabilities.live]),
    ).toEqual([
      ["transcribe", true, false],
      ["transcribe-streaming", false, true],
    ]);
    expect(aws.liveOrigins).toEqual(["wss://transcribestreaming.eu-west-1.amazonaws.com:8443"]);
  });

  test("signs TranscribeAudio with the deployment's AWS identity", async () => {
    const { sent, fetch } = fakeAws([() => json(200, transcribed)]);
    const result = await provider(fetch).transcribe(
      { audio, model: "transcribe", language: "en", diarize: false },
      null,
    );
    expect(result.words).toHaveLength(4);
    expect(sent).toHaveLength(1);
    const [request] = sent;
    expect(request!.url).toBe("https://transcribe.eu-west-1.amazonaws.com/");
    expect(request!.headers["x-amz-target"]).toBe("Transcribe.TranscribeAudio");
    expect(request!.headers["content-type"]).toBe("application/x-amz-json-1.1");
    expect(request!.headers["x-amz-security-token"]).toBe("session-token/with+chars=");
    expect(request!.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/eu-west-1\/transcribe\/aws4_request, SignedHeaders=[a-z0-9;-]+, Signature=[0-9a-f]{64}$/u,
    );
    expect(request!.body).toEqual({ Media: { MediaBytes: "AQIDBA==" }, Language: "en" });
    expect(JSON.stringify(request)).not.toContain(SECRET);
  });

  test("maps AWS errors to transcription errors", async () => {
    const cases: Array<[Response, string, boolean]> = [
      [
        json(400, {
          __type: "com.amazonaws.transcribe#BadRequestException",
          Message: "Audio is longer than one hour.",
          Reason: "audioTooLong",
        }),
        "too_large",
        false,
      ],
      [
        json(400, { __type: "BadRequestException", Reason: "invalidAudio" }),
        "invalid_audio",
        false,
      ],
      [
        json(400, { __type: "AccessDeniedException", Message: "not authorized" }),
        "unauthorized",
        false,
      ],
      [
        json(
          400,
          { message: "The security token included in the request is invalid." },
          {
            "x-amzn-errortype": "UnrecognizedClientException:http://internal.amazon.com/coral/",
          },
        ),
        "unauthorized",
        false,
      ],
      [json(400, { __type: "LimitExceededException" }), "rate_limited", true],
      [json(429, { __type: "ThrottlingException" }), "rate_limited", true],
      [json(500, { __type: "InternalFailureException" }), "unavailable", true],
      [new Response("<html>Service Unavailable</html>", { status: 503 }), "unavailable", true],
    ];
    for (const [response, code, retryable] of cases) {
      const { fetch } = fakeAws([() => response]);
      const error = await failure(
        provider(fetch).transcribe({ audio, model: "transcribe", diarize: false }, null),
      );
      expect([error.code, error.retryable]).toEqual([code, retryable]);
    }
    const { fetch } = fakeAws([
      () =>
        json(
          400,
          { __type: "BadRequestException", Message: "Bad request.", Reason: "audioFileTooLarge" },
          { "x-amzn-requestid": "req-1" },
        ),
    ]);
    const error = await failure(
      provider(fetch).transcribe({ audio, model: "transcribe", diarize: false }, null),
    );
    expect(error.detail).toEqual({
      status: 400,
      providerCode: "BadRequestException:audioFileTooLarge",
      providerMessage: "Bad request.",
      requestId: "req-1",
    });
    // A region without TranscribeAudio says so.
    const unknown = await failure(
      provider(
        fakeAws([() => json(400, { __type: "UnknownOperationException" })]).fetch,
      ).transcribe({ audio, model: "transcribe", diarize: false }, null),
    );
    expect([unknown.code, unknown.retryable]).toEqual(["not_supported", false]);
    expect(unknown.message).toContain("doesn't offer TranscribeAudio in eu-west-1");
  });

  test("audio under half a second gives an empty transcript", async () => {
    const { fetch } = fakeAws([
      () => json(400, { __type: "BadRequestException", Reason: "audioTooShort" }),
    ]);
    expect(
      await provider(fetch).transcribe(
        { audio, model: "transcribe", language: "de", diarize: false },
        null,
      ),
    ).toEqual({
      languages: ["de"],
      audioMilliseconds: null,
      diarized: false,
      words: [],
      usage: null,
    });
  });

  test("sends a request refused over its keyterms once more without them", async () => {
    const { sent, fetch } = fakeAws([
      () => json(400, { __type: "BadRequestException", Message: "Invalid phrase." }),
      () => json(200, transcribed),
    ]);
    await provider(fetch).transcribe(
      { audio, model: "transcribe", language: "en", diarize: false, keyterms: ["C++"] },
      null,
    );
    expect(sent.map((request) => "VocabularySettings" in request.body)).toEqual([true, false]);
    // An audio refusal is not about the keyterms.
    const audioRefusal = fakeAws([
      () => json(400, { __type: "BadRequestException", Reason: "unsupportedAudioFormat" }),
    ]);
    const error = await failure(
      provider(audioRefusal.fetch).transcribe(
        { audio, model: "transcribe", language: "en", diarize: false, keyterms: ["C++"] },
        null,
      ),
    );
    expect(error.code).toBe("invalid_audio");
    expect(audioRefusal.sent).toHaveLength(1);
  });

  test("reports a network failure and a missing AWS identity without its details", async () => {
    const unreachable = (async () => {
      throw Object.assign(new TypeError("fetch failed"), { code: "ECONNRESET" });
    }) as unknown as typeof globalThis.fetch;
    const network = await failure(
      provider(unreachable).transcribe({ audio, model: "transcribe", diarize: false }, null),
    );
    expect([network.code, network.retryable, network.detail?.providerCode]).toEqual([
      "network",
      true,
      "ECONNRESET",
    ]);
    const noIdentity = createAwsTranscribeRecordingTranscriptionProvider({
      region: "eu-west-1",
      fetch: fakeAws([]).fetch,
      credentials: async () => {
        throw Object.assign(new Error("arn:aws:iam::123456789012:role/secret-role not assumable"), {
          name: "CredentialsProviderError",
        });
      },
    });
    const identity = await failure(
      noIdentity.transcribe({ audio, model: "transcribe", diarize: false }, null),
    );
    expect(identity.code).toBe("unauthorized");
    expect(identity.message).toContain("CredentialsProviderError");
    expect(identity.message).not.toContain("123456789012");
  });
});

/** Check a presigned URL the way AWS does (SigV4 query signing, host header only). */
function verifyPresignedUrl(url: URL, secret: string): boolean {
  const encode = (value: string) =>
    encodeURIComponent(value).replace(
      /[!'()*]/gu,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    );
  const params = [...url.searchParams].filter(([name]) => name !== "X-Amz-Signature");
  const query = params
    .map(([name, value]) => [encode(name), encode(value)] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join("&");
  const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
  const canonical = ["GET", url.pathname, query, `host:${url.host}\n`, "host", sha256("")].join(
    "\n",
  );
  const date = url.searchParams.get("X-Amz-Date")!;
  const scope = url.searchParams.get("X-Amz-Credential")!.split("/").slice(1).join("/");
  const toSign = ["AWS4-HMAC-SHA256", date, scope, sha256(canonical)].join("\n");
  const [day, region, service] = scope.split("/");
  let key: Buffer = createHmac("sha256", `AWS4${secret}`).update(day!).digest();
  for (const part of [region!, service!, "aws4_request"])
    key = createHmac("sha256", key).update(part).digest();
  return (
    createHmac("sha256", key).update(toSign).digest("hex") ===
    url.searchParams.get("X-Amz-Signature")
  );
}

describe("Amazon Transcribe live sessions", () => {
  test("presigns a streaming WebSocket URL for the recording's language", async () => {
    const grant = await provider(fakeAws([]).fetch).createLiveSession!(
      { model: "transcribe-streaming", language: "en" },
      null,
    );
    expect(grant.protocol).toBe("aws.transcribe_streaming");
    expect(grant.audio).toEqual({ encoding: "pcm_s16le", sampleRate: 16_000 });
    expect(grant.expiresAt.toISOString()).toBe("2026-12-15T08:01:00.000Z");
    const url = new URL(grant.url);
    expect(`${url.protocol}//${url.host}${url.pathname}`).toBe(
      "wss://transcribestreaming.eu-west-1.amazonaws.com:8443/stream-transcription-websocket",
    );
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      "language-code": "en-US",
      "media-encoding": "pcm",
      "sample-rate": "16000",
      "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
      "X-Amz-Credential": "AKIDEXAMPLE/20261215/eu-west-1/transcribe/aws4_request",
      "X-Amz-Date": "20261215T080000Z",
      "X-Amz-Expires": "60",
      "X-Amz-SignedHeaders": "host",
      "X-Amz-Security-Token": "session-token/with+chars=",
    });
    expect(grant.url).not.toContain(SECRET);
    expect(grant.url).not.toContain(encodeURIComponent(SECRET));
    expect(verifyPresignedUrl(url, SECRET)).toBe(true);
  });

  test("lets Transcribe identify the language among the options when none is named", async () => {
    const grant = await provider(fakeAws([]).fetch, ["en-GB", "no-NO"]).createLiveSession!(
      { model: "transcribe-streaming" },
      null,
    );
    const url = new URL(grant.url);
    expect(url.searchParams.get("identify-language")).toBe("true");
    expect(url.searchParams.get("language-options")).toBe("en-GB,no-NO");
    expect(url.searchParams.has("language-code")).toBe(false);
    expect(verifyPresignedUrl(url, SECRET)).toBe(true);
  });

  test("streams the configured options as locales it streams, one per language", async () => {
    const options = async (languageOptions: string[]) =>
      new URL(
        (
          await provider(fakeAws([]).fetch, languageOptions).createLiveSession!(
            { model: "transcribe-streaming" },
            null,
          )
        ).url,
      ).searchParams.get("language-options");
    // Bokmål streams as Norwegian; a second English dialect is dropped.
    expect(await options(["nb-NO", "en-GB", "en-US"])).toBe("no-NO,en-GB");
    // Fewer than two it can stream: the default options.
    expect(await options(["en-GB", "xx-YY"])).toBe("en-US,es-US,fr-FR,de-DE,it-IT");
  });

  test("refuses a language Transcribe can't stream", async () => {
    const error = await failure(
      provider(fakeAws([]).fetch).createLiveSession!(
        { model: "transcribe-streaming", language: "xx" },
        null,
      ),
    );
    expect([error.code, error.retryable]).toEqual(["not_supported", false]);
  });
});
