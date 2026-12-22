import { describe, expect, test } from "bun:test";
import { recordingMediaRetention } from "@opengeni/contracts";
import { projectModelInputForCapabilities } from "@opengeni/runtime";
import {
  RECORDING_AUDIO_ROUTE_EVIDENCE,
  modelInputFileMediaTypesForTurn,
  recordingAudioRouteForTurn,
  recordingMediaToolOfferForTurn,
  recordingMediaToolOfferForWorkspace,
} from "../src/activities/agent-turn/recording-media-policy";

type Provider = {
  id: string;
  kind: string;
  api: string;
  wireProfile: string;
  builtin: boolean;
  baseUrl: string | null;
};

function model(provider: Partial<Provider>, inputModalities?: string[], upstreamModelId = "other") {
  return {
    provider: {
      id: "custom",
      kind: "custom",
      api: "responses",
      wireProfile: "openai",
      builtin: false,
      baseUrl: "https://models.example.test/v1",
      ...provider,
    },
    configured: inputModalities ? { upstreamModelId, capabilities: { inputModalities } } : {},
  } as never;
}

const directOpenAi = { id: "openai", builtin: true, baseUrl: "https://api.openai.com/v1" };

describe("recording tool offer", () => {
  test("a resolved model without its catalog entry or capabilities is answered, never a crash", () => {
    const partial = [
      {},
      { configured: undefined },
      { configured: {} },
      { configured: { capabilities: {} } },
      { provider: undefined, configured: { capabilities: { inputModalities: undefined } } },
    ] as never[];
    for (const resolved of partial) {
      expect(recordingAudioRouteForTurn(resolved)).toBe("other");
      // Like the legacy image gate: an undeclared model keeps image input.
      expect(recordingMediaToolOfferForTurn(resolved)).toEqual({ audio: false, frames: true });
      expect(modelInputFileMediaTypesForTurn(["application/pdf"], resolved)).toEqual([
        "application/pdf",
      ]);
    }
  });

  test("routes are told apart by provider kind, wire and endpoint", () => {
    expect(recordingAudioRouteForTurn(null)).toBe("other");
    expect(recordingAudioRouteForTurn(model(directOpenAi))).toBe("openai_api_responses");
    expect(recordingAudioRouteForTurn(model({ kind: "direct-openai-workspace" }))).toBe(
      "openai_api_responses",
    );
    expect(recordingAudioRouteForTurn(model({ kind: "codex-subscription" }))).toBe(
      "codex_subscription",
    );
    expect(recordingAudioRouteForTurn(model({ wireProfile: "azure-openai" }))).toBe("azure_openai");
    expect(recordingAudioRouteForTurn(model({ api: "anthropic-messages" }))).toBe("anthropic");
    expect(recordingAudioRouteForTurn(model({}))).toBe("other");
    expect(recordingAudioRouteForTurn(model({ api: "chat-completions" }))).toBe("other");
  });

  test("only routes with recorded evidence carry audio", () => {
    const on = Object.entries(RECORDING_AUDIO_ROUTE_EVIDENCE)
      .filter(([, entry]) => entry.audio)
      .map(([route]) => route);
    expect(on).toEqual(["openai_api_responses", "codex_subscription"]);
    for (const entry of Object.values(RECORDING_AUDIO_ROUTE_EVIDENCE)) {
      expect(entry.evidence.length).toBeGreaterThan(10);
    }
  });

  test("audio needs the model's audio input and a proven route; frames follow image input", () => {
    expect(recordingMediaToolOfferForTurn(model(directOpenAi, ["text", "image", "audio"]))).toEqual(
      {
        audio: true,
        frames: true,
      },
    );
    const codex = { kind: "codex-subscription" };
    expect(
      recordingMediaToolOfferForTurn(model(codex, ["text", "image", "audio"], "gpt-6.3-astra")),
    ).toEqual({ audio: true, frames: true });
    expect(
      recordingMediaToolOfferForTurn(model(codex, ["text", "image"], "gpt-6.3-astra")).audio,
    ).toBe(false);
    // A catalog cannot opt another Codex model into unproven audio delivery.
    expect(
      recordingMediaToolOfferForTurn(
        model({ kind: "codex-subscription" }, ["text", "image", "audio"]),
      ),
    ).toEqual({ audio: false, frames: true });
    // A proven route, but a model that does not declare audio.
    expect(recordingMediaToolOfferForTurn(model(directOpenAi, ["text", "image"]))).toEqual({
      audio: false,
      frames: true,
    });
    // A text-only model gets neither.
    expect(recordingMediaToolOfferForTurn(model(directOpenAi, ["text"]))).toEqual({
      audio: false,
      frames: false,
    });
    expect(
      recordingMediaToolOfferForTurn(model({ api: "anthropic-messages" }, ["text", "image"])),
    ).toEqual({ audio: false, frames: true });
  });

  test("the request keeps an excerpt's audio only where the turn offers audio", () => {
    const output = [
      { type: "input_text", text: "Audio from 00:05 to 00:14" },
      { type: "input_file", file: "data:audio/mpeg;base64,SUQzBAAAAAAA", filename: "a.mp3" },
    ];
    const history = [
      { type: "function_call", callId: "call-1", name: "recording_audio", arguments: "{}" },
      { type: "function_call_result", callId: "call-1", output },
    ];
    const audioTypes = modelInputFileMediaTypesForTurn(
      [],
      model(directOpenAi, ["text", "image", "audio"]),
    );
    expect(audioTypes).toEqual(["audio/mpeg", "audio/wav"]);
    expect(
      projectModelInputForCapabilities(history, {
        supportsImageInput: true,
        inputFileMediaTypes: audioTypes,
      })[1]!.output,
    ).toEqual(output);
    // Attachments alone never send file bytes, so elsewhere the audio becomes a note.
    const withoutAudio = modelInputFileMediaTypesForTurn(
      [],
      model({ kind: "codex-subscription" }, ["text", "image", "audio"]),
    );
    expect(withoutAudio).toEqual([]);
    const projected = projectModelInputForCapabilities(history, {
      supportsImageInput: true,
      inputFileMediaTypes: withoutAudio,
    })[1]!.output as Array<{ type: string }>;
    expect(projected[1]!.type).toBe("input_text");
  });
});

describe("the workspace's recording retention", () => {
  test("a workspace that keeps no recording audio gets neither tool; others keep the model's offer", () => {
    const both = { audio: true, frames: true };
    expect(
      recordingMediaToolOfferForWorkspace(
        both,
        recordingMediaRetention({ recordings: { retention: { audioDays: 0 } } }),
      ),
    ).toEqual({ audio: false, frames: false });
    expect(
      recordingMediaToolOfferForWorkspace(
        both,
        recordingMediaRetention({ recordings: { retention: { audioDays: 3 } } }),
      ),
    ).toEqual(both);
    expect(recordingMediaToolOfferForWorkspace(both, recordingMediaRetention({}))).toEqual(both);
  });
});
