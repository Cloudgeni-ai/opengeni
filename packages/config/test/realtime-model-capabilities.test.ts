import { describe, expect, test } from "bun:test";
import {
  GPT_LIVE_UPSTREAM_CAPABILITIES,
  gptLiveResidencyListed,
  openAiLiveOrigin,
  OPENAI_LIVE_MODELS,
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
    expect(realtimeModelCapabilities("opengeni-gateway/openai/gpt-realtime-2.1").transport).toBe(
      "websocket",
    );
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
