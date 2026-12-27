import { describe, expect, test } from "bun:test";
import { testSettings } from "@opengeni/testing/settings";
import {
  deploymentRealtimeVoice,
  realtimeVoiceChargedMinutes,
  realtimeVoiceMinuteSharedVideo,
  realtimeVoiceProviderMinutes,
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

describe("overlapping connections", () => {
  const start = new Date("2026-12-27T10:00:00.000Z").getTime();
  const at = (seconds: number) => new Date(start + seconds * 1000);
  /** A connection from one second of the call to another; `open` while never closed. */
  const connection = (id: string, from: number, to: number, open = false) => ({
    id,
    startedAt: at(from),
    observedUntil: at(to),
    closedAt: open ? null : at(to),
    unbilledCostMicros: 0,
    providerCostMicros: 0,
  });
  const minutes = (
    connections: ReturnType<typeof connection>[],
    videoIntervals: { from: Date; to: Date }[] = [],
    count = realtimeVoiceChargedMinutes,
  ) =>
    count({ connections, videoIntervals }).map(
      (minute) =>
        `${minute.connectionId}:${minute.minute}@${(minute.startsAt.getTime() - start) / 1000}${
          minute.sharedVideo ? " video" : ""
        }`,
    );

  test("a call without a replacement counts every started minute, as the provider does", () => {
    for (const seconds of [0, 1, 60, 61, 1_203]) {
      const call = [connection("a", 0, seconds, true)];
      expect(minutes(call)).toEqual(minutes(call, [], realtimeVoiceProviderMinutes));
      expect(minutes(call)).toHaveLength(Math.max(1, Math.ceil(seconds / 60)));
    }
  });

  test("one drop and four drops cost nothing", () => {
    const old = connection("a", 0, 1_200, true);
    const drops = [900, 980, 1_060, 1_140].map((from, index) =>
      connection(`drop${index}`, from, from + 17),
    );
    expect(minutes([old, drops[0]!])).toEqual(minutes([old]));
    expect(minutes([old, ...drops])).toEqual(minutes([old]));
    expect(minutes([old, ...drops], [], realtimeVoiceProviderMinutes)).toHaveLength(24);
  });

  test("a switch in the middle of a minute goes on with that minute", () => {
    const call = [connection("a", 0, 90), connection("b", 80, 185, true)];
    expect(minutes(call)).toEqual(["a:1@0", "a:2@60", "b:1@120", "b:2@180"]);
    // Any split of the same call costs the same.
    for (let second = 1; second < 185; second += 1) {
      expect(
        minutes([connection("a", 0, second), connection("b", second - 1, 185, true)]),
      ).toHaveLength(4);
    }
  });

  test("a connection claimed when the old one has closed counts its own minutes", () => {
    expect(minutes([connection("a", 0, 30), connection("b", 30, 50, true)])).toEqual([
      "a:1@0",
      "b:1@30",
    ]);
    // Also after an earlier switch.
    expect(
      minutes([connection("a", 0, 30), connection("b", 20, 50), connection("c", 51, 60, true)]),
    ).toEqual(["a:1@0", "c:1@51"]);
  });

  test("overlap follows the stored close, not how far the call was observed", () => {
    // The lease ran out: both were observed only until the last heartbeat.
    const old = { ...connection("a", 0, 40), closedAt: at(90) };
    const dropped = { ...connection("b", 50, 50), closedAt: at(90) };
    expect(minutes([old, dropped])).toEqual(["a:1@0"]);
  });

  test("a replacement claimed after the last heartbeat adds nothing, also past a full minute", () => {
    const old = { ...connection("a", 0, 59), closedAt: at(90) };
    const dropped = { ...connection("b", 61, 61), closedAt: at(90) };
    expect(minutes([old, dropped])).toEqual(["a:1@0"]);
  });

  test("video shared after the switch counts in the minute that spans it", () => {
    const call = [connection("a", 0, 90), connection("b", 80, 170, true)];
    expect(minutes(call, [{ from: at(100), to: at(110) }])).toEqual([
      "a:1@0",
      "a:2@60 video",
      "b:1@120",
    ]);
  });
});
