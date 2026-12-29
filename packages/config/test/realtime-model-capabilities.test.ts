import { describe, expect, test } from "bun:test";
import {
  GPT_LIVE_UPSTREAM_CAPABILITIES,
  gptLiveResidencyListed,
  gptLiveResidencyRegions,
  getSettings,
  openAiLiveOrigin,
  openAiLiveRouteCapabilities,
  OPENAI_LIVE_MODELS,
  parseGptLiveResidencyJson,
  parseRealtimeVoicePricingTableJson,
  realtimeModelCapabilities,
  realtimeVoiceVideoUpliftPricing,
  resolveOpenAiLiveModel,
  sideFeatureRouteResidency,
  workspaceOpenAiLiveRegion,
} from "../src";
import { testSettings } from "@opengeni/testing/settings";

describe("realtime model capabilities", () => {
  test("GPT-Live 1.2 takes video; 1.1 and every other route are voice only", () => {
    expect(realtimeModelCapabilities("opengeni-openai/gpt-live-1.2")).toMatchObject({
      transport: "webrtc",
      videoInput: true,
      standby: true,
      speechEagerness: true,
    });
    expect(realtimeModelCapabilities("workspace-openai/gpt-live-1.1").videoInput).toBe(false);
    for (const model of [
      "opengeni-azure/gpt-live-1",
      "opengeni-azure/gpt-live-1.2",
      "gpt-live-1-boulder-alpha",
      "opengeni-gateway/openai/gpt-realtime-2.1",
      "unknown/model",
    ]) {
      const capabilities = realtimeModelCapabilities(model);
      expect(capabilities.videoInput).toBe(false);
      expect(capabilities.standby).toBe(false);
      // Opengeni's session agent always does the work.
      expect(capabilities.delegationModes).toContain("client");
    }
    expect(realtimeModelCapabilities("opengeni-azure/gpt-live-1").transport).toBe("webrtc");
    expect(realtimeModelCapabilities("opengeni-azure/gpt-live-1.2").transport).toBe("webrtc");
    expect(realtimeModelCapabilities("opengeni-gateway/openai/gpt-realtime-2.1").transport).toBe(
      "websocket",
    );
  });

  test("only GPT-Live on the OpenAI API's default host prepares connections and takes a pre-negotiated channel", () => {
    for (const model of ["opengeni-openai/gpt-live-1.2", "workspace-openai/gpt-live-1.1"]) {
      const capabilities = realtimeModelCapabilities(model);
      expect(capabilities).toMatchObject({ instantConnect: true, preNegotiatedDataChannel: true });
      expect(openAiLiveRouteCapabilities(capabilities, "us")).toMatchObject({
        instantConnect: true,
        preNegotiatedDataChannel: true,
      });
      // Documented and verified on api.openai.com only.
      expect(openAiLiveRouteCapabilities(capabilities, "eu")).toMatchObject({
        instantConnect: false,
        preNegotiatedDataChannel: false,
        videoInput: capabilities.videoInput,
      });
    }
    for (const model of [
      "opengeni-azure/gpt-live-1",
      "opengeni-azure/gpt-live-1.2",
      "gpt-live-1-boulder-alpha",
      "opengeni-gateway/openai/gpt-realtime-2.1",
      "unknown/model",
    ]) {
      expect(realtimeModelCapabilities(model)).toMatchObject({
        instantConnect: false,
        preNegotiatedDataChannel: false,
      });
    }
  });

  test("list prices match OpenAI's published GPT-Live prices", () => {
    expect(GPT_LIVE_UPSTREAM_CAPABILITIES["gpt-live-1.2"].listPrice).toMatchObject({
      activeMicrosPerMinute: 50_000,
      videoMicrosPerMinute: 70_000,
      standbyMicrosPerMinute: 20_000,
      residencyUpliftBps: 1_000,
    });
    expect(
      GPT_LIVE_UPSTREAM_CAPABILITIES["gpt-live-1.1"].listPrice.videoMicrosPerMinute,
    ).toBeNull();
  });

  test("model ids resolve to the upstream model and who pays", () => {
    expect(resolveOpenAiLiveModel(OPENAI_LIVE_MODELS.gptLive12.managedModelId)).toEqual({
      upstreamModelId: "gpt-live-1.2",
      funding: "deployment",
    });
    expect(resolveOpenAiLiveModel(OPENAI_LIVE_MODELS.gptLive11.workspaceModelId)).toEqual({
      upstreamModelId: "gpt-live-1.1",
      funding: "workspace",
    });
    expect(resolveOpenAiLiveModel("opengeni-azure/gpt-live-1")).toBeNull();
    expect(openAiLiveOrigin("us")).toBe("https://api.openai.com");
    expect(openAiLiveOrigin("eu")).toBe("https://eu.api.openai.com");
    expect(workspaceOpenAiLiveRegion({ region: "eu" })).toBe("eu");
    expect(workspaceOpenAiLiveRegion({ region: "mars" })).toBe("us");
    expect(workspaceOpenAiLiveRegion(null)).toBe("us");
  });
});

describe("GPT-Live residency", () => {
  const residency = (endpoint: string, deployment: string) =>
    sideFeatureRouteResidency(testSettings({}), {
      route: "realtime_voice.openai_live",
      endpoint,
      deployment,
    });

  test("the EU host is EU only for the models OpenAI lists there", () => {
    expect(gptLiveResidencyListed("gpt-live-1.1", "eu")).toBe(true);
    expect(gptLiveResidencyListed("gpt-live-1", "eu")).toBe(true);
    // Not on OpenAI's EU list for /v1/live/sessions as of 2026-12-19.
    expect(gptLiveResidencyListed("gpt-live-1.2", "eu")).toBe(false);
    expect(residency("https://eu.api.openai.com", "gpt-live-1.1").geography).toBe("eu");
    expect(residency("https://eu.api.openai.com", "gpt-live-1.2").geography).toBe("unknown");
  });

  test("the default host is US, and any other host is unknown", () => {
    expect(residency("https://api.openai.com", "gpt-live-1.1").geography).toBe("us");
    expect(residency("https://proxy.example.test", "gpt-live-1.1").geography).toBe("unknown");
  });

  test("the deployment setting lists a model on the EU host without a release", () => {
    const settings = testSettings({ gptLiveResidencyJson: '{"gpt-live-1.2":["eu","us","eu"]}' });
    expect(gptLiveResidencyRegions("gpt-live-1.2", settings)).toEqual(["eu", "us"]);
    expect(gptLiveResidencyListed("gpt-live-1.2", "eu", settings)).toBe(true);
    // Models it does not name keep the built-in list.
    expect(gptLiveResidencyListed("gpt-live-1.1", "eu", settings)).toBe(true);
    const eu = sideFeatureRouteResidency(settings, {
      route: "realtime_voice.openai_live",
      endpoint: "https://eu.api.openai.com",
      deployment: "gpt-live-1.2",
    });
    expect(eu.geography).toBe("eu");
    expect(eu.evidence.reference).toContain("OPENGENI_GPT_LIVE_RESIDENCY_JSON");
    // The default host stays US whatever the list says.
    expect(
      sideFeatureRouteResidency(settings, {
        route: "realtime_voice.openai_live",
        endpoint: "https://api.openai.com",
        deployment: "gpt-live-1.2",
      }).geography,
    ).toBe("us");
  });

  test("the setting can also withdraw a listing", () => {
    const settings = testSettings({ gptLiveResidencyJson: '{"gpt-live-1.1":[]}' });
    expect(gptLiveResidencyListed("gpt-live-1.1", "eu", settings)).toBe(false);
    expect(gptLiveResidencyListed("gpt-live-1", "eu", settings)).toBe(true);
  });

  test("boot rejects an unknown model, region or shape", () => {
    expect(() => parseGptLiveResidencyJson('{"gpt-live-9":["eu"]}')).toThrow(
      "not a GPT-Live model",
    );
    expect(() => parseGptLiveResidencyJson('{"gpt-live-1.2":["mars"]}')).toThrow('"us" and "eu"');
    expect(() => parseGptLiveResidencyJson('["gpt-live-1.2"]')).toThrow("JSON object");
    expect(() => parseGptLiveResidencyJson("not json")).toThrow("JSON object");
    expect(() =>
      withEnv({ OPENGENI_GPT_LIVE_RESIDENCY_JSON: '{"gpt-live-9":["eu"]}' }, getSettings),
    ).toThrow("OPENGENI_GPT_LIVE_RESIDENCY_JSON");
    expect(
      withEnv({ OPENGENI_GPT_LIVE_RESIDENCY_JSON: '{"gpt-live-1.2":["eu"]}' }, getSettings)
        .gptLiveResidencyJson,
    ).toBe('{"gpt-live-1.2":["eu"]}');
  });
});

describe("video pricing", () => {
  test("a video price prices the whole minute and must not be below the voice price", () => {
    expect(
      parseRealtimeVoicePricingTableJson(
        '{"gpt-live-1.2":{"microsPerMinute":50000,"videoMicrosPerMinute":70000}}',
        "TEST",
      ),
    ).toEqual({ "gpt-live-1.2": { microsPerMinute: 50_000, videoMicrosPerMinute: 70_000 } });
    expect(() =>
      parseRealtimeVoicePricingTableJson(
        '{"gpt-live-1.2":{"microsPerMinute":50000,"videoMicrosPerMinute":40000}}',
        "TEST",
      ),
    ).toThrow();
  });

  test("the uplift is the difference, with the same margin", () => {
    expect(
      realtimeVoiceVideoUpliftPricing({
        microsPerMinute: 50_000,
        videoMicrosPerMinute: 70_000,
        marginBps: 500,
      }),
    ).toEqual({ microsPerMinute: 20_000, marginBps: 500 });
    expect(realtimeVoiceVideoUpliftPricing({ microsPerMinute: 50_000 })).toBeNull();
    expect(
      realtimeVoiceVideoUpliftPricing({ microsPerMinute: 50_000, videoMicrosPerMinute: 50_000 }),
    ).toBeNull();
  });
});

function withEnv<T>(env: NodeJS.ProcessEnv, fn: () => T): T {
  const original = process.env;
  process.env = { ...env };
  try {
    return fn();
  } finally {
    process.env = original;
  }
}
