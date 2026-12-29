import { describe, expect, test } from "bun:test";
import { realtimeModelCapabilities, VOICE_ONLY_REALTIME_CAPABILITIES } from "@opengeni/config";
import { testSettings } from "@opengeni/testing/settings";
import { brokerAzureLive } from "../src/azure-live";
import {
  azureLiveEndpointProfile,
  createGptLiveWebrtcSession,
  gptLiveSessionConfig,
  providerRetryAfterSeconds,
  openAiLiveEndpointProfile,
} from "../src/gpt-live";
import { realtimeVoiceOptions } from "../src/realtime-websocket";

const answer = () =>
  Response.json({ session: { id: "provider-session" }, transport: { sdp: "synthetic answer" } });

describe("GPT-Live session config", () => {
  test("Azure sends exactly the request body it sent before the shared builder", async () => {
    let body!: string;
    await brokerAzureLive({
      settings: testSettings({
        azureLiveEndpoint: "https://voice.example.test/",
        azureLiveApiKey: "synthetic-key",
      }),
      model: "opengeni-azure/gpt-live-1",
      request: { sdp: "synthetic offer" },
      context: { initialItems: [], shorterInitialItems: () => [], agent: {} },
      fetch: async (_url, init) => {
        body = String(init?.body);
        return answer();
      },
    });
    const parsed = JSON.parse(body);
    // Field order and content as before: no eagerness, standby or video fields.
    expect(body).toBe(
      JSON.stringify({
        session: {
          model: "gpt-live-1",
          instructions: parsed.session.instructions,
          delegation: { type: "client" },
          audio: { output: { voice: "marin" } },
        },
        transport: { type: "webrtc", sdp: "synthetic offer" },
      }),
    );
  });

  test("OpenAI profiles use the default or EU host with a bearer key", () => {
    const capabilities = realtimeModelCapabilities("opengeni-openai/gpt-live-1.2");
    const us = openAiLiveEndpointProfile({
      apiKey: "sk-synthetic",
      region: "us",
      model: "gpt-live-1.2",
      capabilities,
    });
    expect(us.url).toBe("https://api.openai.com/v1/live/sessions");
    expect(us.headers).toEqual({ authorization: "Bearer sk-synthetic" });
    const eu = openAiLiveEndpointProfile({
      apiKey: "sk-synthetic",
      region: "eu",
      model: "gpt-live-1.1",
      capabilities,
    });
    expect(eu.url).toBe("https://eu.api.openai.com/v1/live/sessions");
    expect(
      azureLiveEndpointProfile({
        endpoint: "https://voice.example.test//",
        auth: { apiKey: "k" },
        deployment: "d",
        capabilities,
      }).url,
    ).toBe("https://voice.example.test/openai/v1/live/sessions");
  });

  test("sends speech eagerness, standby and acknowledgement delay only where declared", () => {
    const options = {
      instructions: "Speak for the agent.",
      voice: "cinder",
      speechEagerness: "high" as const,
      standbyIdleSeconds: 20,
      acknowledgementDelayMs: 800,
    };
    expect(
      gptLiveSessionConfig(
        {
          model: "gpt-live-1.2",
          capabilities: realtimeModelCapabilities("opengeni-openai/gpt-live-1.2"),
        },
        options,
      ),
    ).toEqual({
      model: "gpt-live-1.2",
      instructions: "Speak for the agent.",
      delegation: { type: "client", acknowledgement_delay_ms: 800 },
      audio: { output: { voice: "cinder" } },
      speech_eagerness: "high",
      wake_policy: { type: "speech" },
      idle_timeout_s: 20,
    });
    // A route that declares none of them sends plain client delegation.
    expect(
      gptLiveSessionConfig(
        { model: "deployment", capabilities: VOICE_ONLY_REALTIME_CAPABILITIES },
        options,
      ),
    ).toEqual({
      model: "deployment",
      instructions: "Speak for the agent.",
      delegation: { type: "client" },
      audio: { output: { voice: "cinder" } },
    });
  });

  test("an idle timeout outside the provider's 5-60 seconds turns standby off", () => {
    const profile = {
      model: "gpt-live-1.2",
      capabilities: realtimeModelCapabilities("opengeni-openai/gpt-live-1.2"),
    };
    for (const standbyIdleSeconds of [4, 61, 12.5]) {
      const config = gptLiveSessionConfig(profile, { instructions: "x", standbyIdleSeconds });
      expect(config).not.toHaveProperty("wake_policy");
      expect(config).not.toHaveProperty("idle_timeout_s");
    }
  });

  test("an acknowledgement delay outside the provider's 0-800 ms is not sent", () => {
    // OpenAI rejects the whole session above 800 ms (integer_above_max_value).
    const profile = {
      model: "gpt-live-1.2",
      capabilities: realtimeModelCapabilities("opengeni-openai/gpt-live-1.2"),
    };
    for (const acknowledgementDelayMs of [-1, 801, 1500, 200.5]) {
      expect(
        gptLiveSessionConfig(profile, { instructions: "x", acknowledgementDelayMs }).delegation,
      ).toEqual({ type: "client" });
    }
    expect(
      gptLiveSessionConfig(profile, { instructions: "x", acknowledgementDelayMs: 0 }).delegation,
    ).toEqual({ type: "client", acknowledgement_delay_ms: 0 });
  });

  test("posts the session and SDP and returns the answer", async () => {
    let request!: Request;
    const result = await createGptLiveWebrtcSession({
      profile: openAiLiveEndpointProfile({
        apiKey: "sk-synthetic",
        region: "eu",
        model: "gpt-live-1.1",
        capabilities: realtimeModelCapabilities("opengeni-openai/gpt-live-1.1"),
      }),
      session: { model: "gpt-live-1.1" },
      sdp: "offer",
      fetch: async (url, init) => {
        request = new Request(url, init);
        return answer();
      },
    });
    expect(request.method).toBe("POST");
    expect(request.url).toBe("https://eu.api.openai.com/v1/live/sessions");
    expect(request.headers.get("authorization")).toBe("Bearer sk-synthetic");
    expect(await request.json()).toEqual({
      session: { model: "gpt-live-1.1" },
      transport: { type: "webrtc", sdp: "offer" },
    });
    expect(result).toEqual({ sdp: "synthetic answer", providerSessionId: "provider-session" });
  });

  test("provider failures stay generic and never carry the key or the body", async () => {
    const profile = openAiLiveEndpointProfile({
      apiKey: "sk-secret-value",
      region: "us",
      model: "gpt-live-1.2",
      capabilities: realtimeModelCapabilities("opengeni-openai/gpt-live-1.2"),
    });
    const cases: Array<[() => Promise<Response>, Record<string, unknown>]> = [
      [
        async () => new Response("upstream says sk-secret-value", { status: 401 }),
        { reason: "provider_error", providerStatus: 401 },
      ],
      [async () => new Response("slow down", { status: 429 }), { reason: "rate_limited" }],
      [async () => Response.json({ transport: {} }), { reason: "invalid_provider_response" }],
      [
        async () => {
          throw new Error("connect failed sk-secret-value");
        },
        { reason: "network_error" },
      ],
    ];
    for (const [fetchImpl, expected] of cases) {
      const error = await createGptLiveWebrtcSession({
        profile,
        session: {},
        sdp: "offer",
        fetch: fetchImpl,
      }).catch((caught: unknown) => caught);
      expect(error).toMatchObject(expected);
      expect(String((error as Error).message)).not.toContain("sk-secret-value");
      expect(JSON.stringify(error)).not.toContain("sk-secret-value");
    }
  });
});

describe("a busy provider's Retry-After", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  test.each([
    ["12", 12],
    [" 12 ", 12],
    ["Thu, 01 Jan 2026 00:00:30 GMT", 30],
    ["999999", 3_600],
    ["Fri, 01 Jan 2027 00:00:00 GMT", 3_600],
    ["0", null],
    ["-5", null],
    ["1.5", null],
    ["soon", null],
    ["Wed, 31 Dec 2025 23:59:00 GMT", null],
    ["", null],
    [null, null],
  ])("%p is %p seconds", (value, seconds) => {
    expect(providerRetryAfterSeconds(value, now)).toBe(seconds);
  });

  test("goes on with a 429 only", async () => {
    for (const [status, retryAfterSeconds] of [
      [429, 12],
      [503, null],
    ] as const) {
      const error = await createGptLiveWebrtcSession({
        profile: openAiLiveEndpointProfile({
          apiKey: "sk-synthetic",
          region: "us",
          model: "gpt-live-1.2",
          capabilities: realtimeModelCapabilities("opengeni-openai/gpt-live-1.2"),
        }),
        session: {},
        sdp: "offer",
        fetch: async () => new Response("", { status, headers: { "retry-after": "12" } }),
      }).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ retryAfterSeconds });
    }
  });
});

describe("GPT-Live voice options", () => {
  test("offer GPT-Live voices and reply timing for the OpenAI models", () => {
    for (const model of [
      "opengeni-openai/gpt-live-1.2",
      "workspace-openai/gpt-live-1.1",
    ] as const) {
      const options = realtimeVoiceOptions(model);
      expect(options.voices?.[0]).toEqual({ id: "marin", label: "Marin" });
      expect(options.customVoice).toBe(true);
      expect(options.turnEagerness).toEqual(["low", "medium", "high"]);
      expect(options.voiceDefaults).toEqual({ voice: "marin", turnEagerness: "medium" });
    }
  });

  test("every model offering reply timing declares speech eagerness, and back", () => {
    const models = [
      "opengeni-openai/gpt-live-1.2",
      "opengeni-openai/gpt-live-1.1",
      "workspace-openai/gpt-live-1.2",
      "workspace-openai/gpt-live-1.1",
      "opengeni-azure/gpt-live-1",
      "opengeni-azure/gpt-live-1.2",
      "gpt-live-1-boulder-alpha",
    ] as const;
    for (const model of models) {
      expect(Boolean(realtimeVoiceOptions(model).turnEagerness)).toBe(
        realtimeModelCapabilities(model).speechEagerness,
      );
    }
  });
});
