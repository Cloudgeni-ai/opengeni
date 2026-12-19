import { describe, expect, test } from "bun:test";
import { testSettings } from "@opengeni/testing/settings";
import {
  deploymentRealtimeVoice,
  realtimeVoiceMinuteSharedVideo,
  realtimeVoiceRegionAllowed,
  realtimeVoiceRoute,
  realtimeVoiceVideoOffered,
} from "../src";

const PRICING =
  '{"gpt-live-1.2":{"microsPerMinute":50000,"videoMicrosPerMinute":70000},"gpt-live-1.1":{"microsPerMinute":50000}}';

describe("GPT-Live on the OpenAI API", () => {
  test("the deployment key is credit-funded; a workspace's own key is not", () => {
    const settings = testSettings({
      openaiLiveApiKey: "sk-synthetic",
      openaiLivePricingJson: PRICING,
    });
    expect(deploymentRealtimeVoice(settings, "opengeni-openai/gpt-live-1.2")).toEqual({
      provider: "openai-live",
      configured: true,
      pricing: { microsPerMinute: 50_000, videoMicrosPerMinute: 70_000 },
    });
    expect(deploymentRealtimeVoice(testSettings({}), "opengeni-openai/gpt-live-1.1")).toMatchObject(
      { provider: "openai-live", configured: false, pricing: null },
    );
    expect(deploymentRealtimeVoice(settings, "workspace-openai/gpt-live-1.2")).toBeNull();
  });

  test("video is offered only for a model that takes it, and priced while credits are enforced", () => {
    const credits = { billingMode: "stripe" as const, openaiLiveApiKey: "sk-synthetic" };
    expect(
      realtimeVoiceVideoOffered(
        testSettings({ ...credits, openaiLivePricingJson: PRICING }),
        "opengeni-openai/gpt-live-1.2",
      ),
    ).toBe(true);
    expect(
      realtimeVoiceVideoOffered(
        testSettings({
          ...credits,
          openaiLivePricingJson: '{"gpt-live-1.2":{"microsPerMinute":50000}}',
        }),
        "opengeni-openai/gpt-live-1.2",
      ),
    ).toBe(false);
    // The workspace pays OpenAI itself: no credit price needed.
    expect(realtimeVoiceVideoOffered(testSettings(credits), "workspace-openai/gpt-live-1.2")).toBe(
      true,
    );
    expect(
      realtimeVoiceVideoOffered(
        testSettings({ ...credits, openaiLivePricingJson: PRICING }),
        "opengeni-openai/gpt-live-1.1",
      ),
    ).toBe(false);
    expect(realtimeVoiceVideoOffered(testSettings({}), "opengeni-azure/gpt-live-1")).toBe(false);
  });

  test("the route names the host the call is sent to and the model", () => {
    expect(
      realtimeVoiceRoute("opengeni-openai/gpt-live-1.1", testSettings({ openaiLiveRegion: "eu" })),
    ).toEqual({
      route: "realtime_voice.openai_live",
      endpoint: "https://eu.api.openai.com",
      deployment: "gpt-live-1.1",
    });
    expect(
      realtimeVoiceRoute(
        "workspace-openai/gpt-live-1.2",
        testSettings({ openaiLiveRegion: "eu" }),
        {
          workspaceOpenAiLiveRegion: "us",
        },
      ),
    ).toEqual({
      route: "realtime_voice.openai_live",
      endpoint: "https://api.openai.com",
      deployment: "gpt-live-1.2",
    });
  });

  test("EU-only offers only models OpenAI lists on its EU host, sent to that host", () => {
    const eu = (overrides: Parameters<typeof testSettings>[0] = {}) =>
      testSettings({ requiredModelGeography: "eu", ...overrides });
    expect(
      realtimeVoiceRegionAllowed(eu({ openaiLiveRegion: "eu" }), "opengeni-openai/gpt-live-1.1"),
    ).toBe(true);
    expect(
      realtimeVoiceRegionAllowed(eu({ openaiLiveRegion: "eu" }), "opengeni-openai/gpt-live-1.2"),
    ).toBe(false);
    expect(
      realtimeVoiceRegionAllowed(eu({ openaiLiveRegion: "us" }), "opengeni-openai/gpt-live-1.1"),
    ).toBe(false);
    expect(
      realtimeVoiceRegionAllowed(eu(), "workspace-openai/gpt-live-1.1", {
        workspaceOpenAiLiveRegion: "eu",
      }),
    ).toBe(true);
    expect(realtimeVoiceRegionAllowed(eu(), "workspace-openai/gpt-live-1.1")).toBe(false);
    // Without EU-only, every route is allowed.
    expect(realtimeVoiceRegionAllowed(testSettings({}), "opengeni-openai/gpt-live-1.2")).toBe(true);
  });
});

describe("video minutes", () => {
  const start = new Date("2026-12-19T10:00:00.000Z");
  const at = (seconds: number) => new Date(start.getTime() + seconds * 1000);
  const connections = [{ id: "c1", observedUntil: at(150) }];

  test("a started minute shared video when any sharing interval overlaps it", () => {
    const intervals = [{ from: at(70), to: at(80) }];
    expect(
      realtimeVoiceMinuteSharedVideo(
        { connectionId: "c1", startsAt: at(0) },
        connections,
        intervals,
      ),
    ).toBe(false);
    expect(
      realtimeVoiceMinuteSharedVideo(
        { connectionId: "c1", startsAt: at(60) },
        connections,
        intervals,
      ),
    ).toBe(true);
    expect(
      realtimeVoiceMinuteSharedVideo(
        { connectionId: "c1", startsAt: at(120) },
        connections,
        intervals,
      ),
    ).toBe(false);
  });

  test("the minute is bounded by the connection, and an unknown connection shares nothing", () => {
    // Sharing reported after the connection ended does not bill its last minute.
    const late = [{ from: at(151), to: at(170) }];
    expect(
      realtimeVoiceMinuteSharedVideo({ connectionId: "c1", startsAt: at(120) }, connections, late),
    ).toBe(false);
    expect(
      realtimeVoiceMinuteSharedVideo({ connectionId: "c2", startsAt: at(0) }, connections, [
        { from: at(0), to: at(30) },
      ]),
    ).toBe(false);
  });
});
