import { describe, expect, test } from "bun:test";
import {
  azureSpeechLocale,
  createAzureSpeechRecordingTranscriptionProvider,
  parseAzureSpeechTranscript,
} from "../src/recording-transcription-azure";
import {
  mergeRecordingTranscriptionPieces,
  planRecordingSoundPieces,
  planRecordingTranscriptionPieces,
  RecordingTranscriptionError,
  type RecordingTranscriptionResult,
} from "../src/recording-transcription";

/** The shape Azure Speech's fast transcription returned for a real Norwegian clip. */
const azureResponse = {
  durationMilliseconds: 17_100,
  combinedPhrases: [{ text: "Hei Ola, kan du sende tallene? Ja." }],
  phrases: [
    {
      offsetMilliseconds: 0,
      durationMilliseconds: 8_020,
      text: "Hei Ola, kan du sende tallene?",
      locale: "nb",
      confidence: 0,
      words: [
        { text: "Hei", offsetMilliseconds: 80, durationMilliseconds: 180 },
        { text: "Ola,", offsetMilliseconds: 320, durationMilliseconds: 340 },
        { text: "kan", offsetMilliseconds: 840, durationMilliseconds: 180 },
        { text: "tallene?", offsetMilliseconds: 1_620, durationMilliseconds: 460 },
      ],
    },
    {
      offsetMilliseconds: 8_400,
      durationMilliseconds: 300,
      text: "Ja.",
      locale: "nb",
      words: [{ text: "Ja.", offsetMilliseconds: 8_400, durationMilliseconds: 259 }],
    },
  ],
};

describe("Azure Speech recordings", () => {
  test("turns phrases into timed words with spacing", () => {
    const result = parseAzureSpeechTranscript(azureResponse);
    expect(result.languages).toEqual(["nb"]);
    expect(result.audioMilliseconds).toBe(17_100);
    expect(result.diarized).toBe(false);
    expect(
      result.words.map((word) => [word.text, word.startMilliseconds, word.endMilliseconds]),
    ).toEqual([
      ["Hei", 80, 260],
      ["Ola,", 320, 660],
      ["kan", 840, 1_020],
      ["tallene?", 1_620, 2_080],
      ["Ja.", 8_400, 8_659],
    ]);
    expect(result.words.map((word) => word.spaceBefore)).toEqual([false, true, true, true, true]);
    expect(parseAzureSpeechTranscript({ phrases: [] }).words).toEqual([]);
    expect(() => parseAzureSpeechTranscript(null)).toThrow(RecordingTranscriptionError);
  });

  test("reports no language for audio Azure heard no speech in", () => {
    const result = parseAzureSpeechTranscript({
      durationMilliseconds: 60_000,
      phrases: [{ locale: "unk", words: [] }, { locale: "nb-NO" }],
      combinedPhrases: [],
    });
    expect(result.languages).toEqual([]);
    expect(result.words).toEqual([]);
  });

  test("keeps the language of a transcript whose phrases carry no words", () => {
    const result = parseAzureSpeechTranscript({
      durationMilliseconds: 5_123,
      phrases: [{ locale: "en-US" }],
      combinedPhrases: [{ text: "hello" }],
    });
    expect(result.languages).toEqual(["en-US"]);
    expect(result.text).toBe("hello");
  });

  test("sends Norwegian as Bokmål and keeps other languages to their base", () => {
    expect(azureSpeechLocale("no")).toBe("nb");
    expect(azureSpeechLocale("nor")).toBe("nb");
    expect(azureSpeechLocale("nb-NO")).toBe("nb");
    expect(azureSpeechLocale("nn")).toBe("nn");
    expect(azureSpeechLocale("en-GB")).toBe("en");
    expect(azureSpeechLocale("sv")).toBe("sv");
  });

  test("asks for word timestamps, unmasked words, the language and keyterms with the right credential", async () => {
    const calls: Array<{ url: string; headers: Headers; definition: unknown; file: File }> = [];
    const provider = createAzureSpeechRecordingTranscriptionProvider({
      endpoint: "https://speech.example.cognitiveservices.azure.com/",
      fetch: (async (url: string, init: RequestInit) => {
        const form = init.body as FormData;
        calls.push({
          url,
          headers: new Headers(init.headers),
          definition: JSON.parse(String(form.get("definition"))),
          file: form.get("audio") as File,
        });
        return Response.json(azureResponse);
      }) as typeof fetch,
    });
    const spec = provider.models[0]!;
    expect(spec.capabilities.batch).toBe(true);
    expect(spec.capabilities.diarization).toBe(false);
    expect(spec.audioFormats).toEqual(["flac", "wav", "mp3"]);
    const audio = { bytes: new Uint8Array([1, 2, 3]), mimeType: "audio/flac", fileName: "t.flac" };
    const result = await provider.transcribe(
      { audio, model: spec.model, language: "no", diarize: true, keyterms: ["Acme"] },
      { accessToken: "token-1" },
    );
    expect(result.words).toHaveLength(5);
    await provider.transcribe({ audio, model: spec.model, diarize: false }, { apiKey: "key-1" });
    expect(calls[0]!.url).toBe(
      "https://speech.example.cognitiveservices.azure.com/speechtotext/transcriptions:transcribe?api-version=2025-10-15",
    );
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer token-1");
    expect(calls[0]!.definition).toEqual({
      enhancedMode: {
        enabled: true,
        model: "MAI-Transcribe-2",
        modelOptions: { timestamps: "word" },
      },
      profanityFilterMode: "None",
      locales: ["nb"],
      phraseList: { phrases: ["Acme"] },
    });
    expect(calls[0]!.file.name).toBe("t.flac");
    expect(calls[1]!.headers.get("ocp-apim-subscription-key")).toBe("key-1");
    expect(calls[1]!.headers.get("authorization")).toBeNull();
    expect(calls[1]!.definition).toEqual({
      enhancedMode: {
        enabled: true,
        model: "MAI-Transcribe-2",
        modelOptions: { timestamps: "word" },
      },
      profanityFilterMode: "None",
    });
  });

  test("turns off the runtime's own fetch timeout, so its deadline is ours and says so", async () => {
    const audio = { bytes: new Uint8Array([1]), mimeType: "audio/flac", fileName: "a.flac" };
    const inits: RequestInit[] = [];
    const hanging = createAzureSpeechRecordingTranscriptionProvider({
      endpoint: "https://speech.example.cognitiveservices.azure.com",
      timeoutMilliseconds: 20,
      fetch: ((_url: string, init: RequestInit) => {
        inits.push(init);
        return new Promise<Response>((_resolve, reject) => {
          init.signal!.addEventListener("abort", () => reject(init.signal!.reason), {
            once: true,
          });
        });
      }) as unknown as typeof fetch,
    });
    const late = await hanging
      .transcribe({ audio, model: "MAI-Transcribe-2", diarize: false }, { apiKey: "k" })
      .catch((error: unknown) => error as RecordingTranscriptionError);
    expect(late).toBeInstanceOf(RecordingTranscriptionError);
    expect([late.code, late.retryable, late.message]).toEqual([
      "timeout",
      true,
      "Azure Speech took too long",
    ]);
    // Bun's fetch would otherwise end a quiet request after about five minutes.
    expect((inits[0] as RequestInit & { timeout?: unknown }).timeout).toBe(false);

    // A transport that gives up by itself (what Bun's own timer threw) is not
    // our deadline: it stays a network failure, named as the runtime named it.
    const cut = createAzureSpeechRecordingTranscriptionProvider({
      endpoint: "https://speech.example.cognitiveservices.azure.com",
      fetch: (async () => {
        // What Bun's fetch throws when its own idle timer fires.
        throw Object.assign(new Error("The operation timed out."), {
          name: "TimeoutError",
          code: 23,
        });
      }) as unknown as typeof fetch,
    });
    const dropped = await cut
      .transcribe({ audio, model: "MAI-Transcribe-2", diarize: false }, { apiKey: "k" })
      .catch((error: unknown) => error as RecordingTranscriptionError);
    expect([dropped.code, dropped.detail.providerMessage]).toEqual([
      "network",
      "TimeoutError: The operation timed out.",
    ]);
  });

  test("maps Azure failures to retryable and permanent errors", async () => {
    const failing = (status: number, body: string) =>
      createAzureSpeechRecordingTranscriptionProvider({
        endpoint: "https://speech.example.cognitiveservices.azure.com",
        fetch: (async () => new Response(body, { status })) as unknown as typeof fetch,
      });
    const attempt = async (status: number, body = "") => {
      try {
        await failing(status, body).transcribe(
          {
            audio: { bytes: new Uint8Array([1]), mimeType: "audio/webm", fileName: "a.webm" },
            model: "MAI-Transcribe-2",
            diarize: false,
          },
          { apiKey: "k" },
        );
      } catch (error) {
        return error as RecordingTranscriptionError;
      }
      throw new Error("expected a failure");
    };
    // What the service answers for audio it can't open.
    const invalid = await attempt(
      400,
      'MAI service returned an error: BadRequest - {"error":{"code":"invalid_audio","message":"Format not recognised."}}',
    );
    expect([invalid.code, invalid.retryable, invalid.message]).toEqual([
      "invalid_audio",
      false,
      "Azure Speech could not transcribe this audio (HTTP 400: invalid_audio)",
    ]);
    expect((await attempt(401)).code).toBe("unauthorized");
    expect((await attempt(429)).retryable).toBe(true);
    expect((await attempt(503)).code).toBe("unavailable");
    expect((await attempt(408)).retryable).toBe(true);
    expect((await attempt(400, '{"error":{"code":"AudioLengthLimitExceeded"}}')).code).toBe(
      "too_large",
    );
    // The free tier's spent monthly quota, which comes back as 403 like a rejected key.
    const spent = await attempt(
      403,
      '{"error":{"code":"403","message":"Out of call volume quota for SpeechServices F0 pricing tier. Please retry after 2 days. To increase your call volume switch to a paid tier."}}',
    );
    expect([spent.code, spent.retryable]).toEqual(["quota_exceeded", false]);
    expect((await attempt(403, '{"error":{"code":"Forbidden"}}')).code).toBe("unauthorized");
  });
});

describe("pieces of long tracks", () => {
  test("plans pieces over only the stretches with sound", () => {
    expect(
      planRecordingSoundPieces(600_000, null, [
        { startMilliseconds: 10_000, endMilliseconds: 40_000 },
        { startMilliseconds: 300_000, endMilliseconds: 700_000 },
      ]),
    ).toEqual([
      {
        startMilliseconds: 10_000,
        endMilliseconds: 40_000,
        keepFromMilliseconds: 10_000,
        keepUntilMilliseconds: 40_000,
      },
      {
        startMilliseconds: 300_000,
        endMilliseconds: 600_000,
        keepFromMilliseconds: 300_000,
        keepUntilMilliseconds: Number.POSITIVE_INFINITY,
      },
    ]);
    // A stretch longer than the model takes is split like a whole track.
    const long = planRecordingSoundPieces(600_000, 100_000, [
      { startMilliseconds: 100_000, endMilliseconds: 350_000 },
    ]);
    expect(long.map((piece) => [piece.startMilliseconds, piece.endMilliseconds])).toEqual([
      [100_000, 190_000],
      [170_000, 270_000],
      [250_000, 350_000],
      [330_000, 350_000],
    ]);
    expect(planRecordingSoundPieces(600_000, null, [])).toEqual([]);
  });

  test("keeps a track that fits whole", () => {
    expect(planRecordingTranscriptionPieces(90_000, 120_000)).toEqual([
      {
        startMilliseconds: 0,
        endMilliseconds: 90_000,
        keepFromMilliseconds: 0,
        keepUntilMilliseconds: Number.POSITIVE_INFINITY,
      },
    ]);
    expect(planRecordingTranscriptionPieces(90_000, null)).toHaveLength(1);
  });

  test("splits a long track into overlapping pieces under the limit", () => {
    const pieces = planRecordingTranscriptionPieces(250_000, 100_000);
    expect(pieces).toEqual([
      {
        startMilliseconds: 0,
        endMilliseconds: 90_000,
        keepFromMilliseconds: 0,
        keepUntilMilliseconds: 80_000,
      },
      {
        startMilliseconds: 70_000,
        endMilliseconds: 170_000,
        keepFromMilliseconds: 80_000,
        keepUntilMilliseconds: 160_000,
      },
      {
        startMilliseconds: 150_000,
        endMilliseconds: 250_000,
        keepFromMilliseconds: 160_000,
        keepUntilMilliseconds: 240_000,
      },
      {
        startMilliseconds: 230_000,
        endMilliseconds: 250_000,
        keepFromMilliseconds: 240_000,
        keepUntilMilliseconds: Number.POSITIVE_INFINITY,
      },
    ]);
    for (const piece of pieces) {
      expect(piece.endMilliseconds - piece.startMilliseconds).toBeLessThanOrEqual(100_000);
    }
  });

  test("splits two and a half hours of speech into pieces under a twenty-minute cap", () => {
    const minute = 60_000;
    const duration = 150 * minute;
    const cap = 20 * minute;
    // No pause anywhere: the windows are as long as they may be.
    const plain = planRecordingSoundPieces(duration, cap, [
      { startMilliseconds: 0, endMilliseconds: duration },
    ]);
    expect(plain).toHaveLength(8);
    for (const piece of plain) {
      expect(piece.endMilliseconds - piece.startMilliseconds).toBeLessThanOrEqual(cap);
    }
    expect(plain).toEqual(planRecordingTranscriptionPieces(duration, cap));
    // Short pauses every 100 s, every other one longer: each cut falls in
    // the middle of a longer pause near the end of its window.
    const pauses = Array.from({ length: 89 }, (_, index) => ({
      startMilliseconds: (index + 1) * 100_000,
      endMilliseconds: (index + 1) * 100_000 + (index % 2 === 1 ? 1_200 : 600),
    }));
    const cut = planRecordingSoundPieces(
      duration,
      cap,
      [{ startMilliseconds: 0, endMilliseconds: duration }],
      pauses,
    );
    for (const piece of cut) {
      expect(piece.endMilliseconds - piece.startMilliseconds).toBeLessThanOrEqual(cap);
    }
    const cuts = cut.slice(0, -1).map((piece) => piece.keepUntilMilliseconds);
    for (const at of cuts) {
      expect(
        pauses.some(
          (pause) =>
            at === Math.round((pause.startMilliseconds + pause.endMilliseconds) / 2) &&
            pause.endMilliseconds - pause.startMilliseconds === 1_200,
        ),
      ).toBe(true);
    }
    // The windows still cover the track end to end, each after the last.
    expect(cut[0]!.keepFromMilliseconds).toBe(0);
    for (let index = 1; index < cut.length; index += 1) {
      expect(cut[index]!.keepFromMilliseconds).toBe(cut[index - 1]!.keepUntilMilliseconds);
    }
    expect(cut.at(-1)!.endMilliseconds).toBe(duration);
  });

  test("keeps each word once across cuts made in pauses", () => {
    const pauses = [
      { startMilliseconds: 70_000, endMilliseconds: 71_000 },
      { startMilliseconds: 140_000, endMilliseconds: 142_000 },
    ];
    const pieces = planRecordingTranscriptionPieces(250_000, 100_000, undefined, pauses);
    expect(pieces.slice(0, 2).map((piece) => piece.keepUntilMilliseconds)).toEqual([
      70_500, 141_000,
    ]);
    const spoken = [10_000, 69_000, 71_500, 79_900, 139_000, 142_500, 200_000, 245_000];
    const merged = mergeRecordingTranscriptionPieces(
      pieces.map((piece) => ({
        piece,
        result: {
          languages: ["nb"],
          audioMilliseconds: piece.endMilliseconds - piece.startMilliseconds,
          diarized: false,
          words: spoken
            .filter((at) => at >= piece.startMilliseconds && at < piece.endMilliseconds)
            .map((at, index) => ({
              text: `w${at}`,
              startMilliseconds: at - piece.startMilliseconds,
              endMilliseconds: at - piece.startMilliseconds + 300,
              speaker: null,
              spaceBefore: index > 0,
            })),
        } satisfies RecordingTranscriptionResult,
      })),
    );
    expect(merged.words.map((word) => word.startMilliseconds)).toEqual(spoken);
  });

  test("takes each word once, from the piece whose window it starts in", () => {
    const pieces = planRecordingTranscriptionPieces(250_000, 100_000);
    // Every piece hears the words in its overlap too.
    const spoken = [10_000, 75_000, 79_900, 80_100, 155_000, 165_000, 245_000];
    const parts = pieces.map((piece) => ({
      piece,
      result: {
        languages: ["nb"],
        audioMilliseconds: piece.endMilliseconds - piece.startMilliseconds,
        diarized: true,
        words: spoken
          .filter((at) => at >= piece.startMilliseconds && at < piece.endMilliseconds)
          .map((at, index) => ({
            text: `w${at}`,
            startMilliseconds: at - piece.startMilliseconds,
            endMilliseconds: at - piece.startMilliseconds + 300,
            speaker: "speaker_0",
            spaceBefore: index > 0,
          })),
      } satisfies RecordingTranscriptionResult,
    }));
    const merged = mergeRecordingTranscriptionPieces(parts);
    expect(merged.words.map((word) => word.startMilliseconds)).toEqual(spoken);
    expect(merged.words.map((word) => word.spaceBefore)).toEqual([
      false,
      true,
      true,
      true,
      true,
      true,
      true,
    ]);
    // Speaker ids don't carry between calls.
    expect(merged.words.every((word) => word.speaker === null)).toBe(true);
    expect(merged.diarized).toBe(false);
    expect(merged.audioMilliseconds).toBe(250_000);
    expect(merged.languages).toEqual(["nb"]);
  });
});
