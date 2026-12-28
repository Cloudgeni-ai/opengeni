import { expect, spyOn, test } from "bun:test";
import * as db from "@opengeni/db";
import {
  parseRealtimeVoicePricingJson,
  parseRealtimeVoicePricingTableJson,
  realtimeVoiceMinuteCreditMicros,
  realtimeVoiceStartedMinutes,
} from "@opengeni/config";
import { spendableCreditMicros, VOICE_CREDIT_USAGE } from "@opengeni/db";
import { testSettings } from "@opengeni/testing/settings";
import {
  createRealtimeVoiceBilling,
  createVoiceInputBilling,
  deploymentRealtimeVoice,
  RealtimeVoiceUnavailableError,
  realtimeVoiceOfferProblem,
  TranscriptionServiceError,
  voiceCreditStanding,
  voiceInsufficientCreditsMessage,
} from "../src";

test("live voice pricing: strict JSON, margin rounds up, every started minute", () => {
  expect(parseRealtimeVoicePricingJson(undefined)).toBeNull();
  expect(() => parseRealtimeVoicePricingJson("{")).toThrow("must be valid JSON");
  expect(() => parseRealtimeVoicePricingJson('{"microsPerMinute":0}')).toThrow("invalid");
  expect(() => parseRealtimeVoicePricingJson('{"microsPerMinute":1,"extra":1}')).toThrow();
  expect(() => parseRealtimeVoicePricingTableJson('{"m":{"microsPerMinute":-1}}')).toThrow();
  expect(realtimeVoiceMinuteCreditMicros({ microsPerMinute: 50_000, marginBps: 500 })).toEqual({
    providerCostMicros: 50_000,
    creditCostMicros: 52_500,
  });
  expect(realtimeVoiceMinuteCreditMicros({ microsPerMinute: 50_000, marginBps: 500 }, 0)).toEqual({
    providerCostMicros: 50_000,
    creditCostMicros: 50_000,
  });
  expect(
    realtimeVoiceMinuteCreditMicros({ microsPerMinute: 50_000, marginBps: 500 }, 1_000),
  ).toEqual({
    providerCostMicros: 50_000,
    creditCostMicros: 55_000,
  });
  expect(realtimeVoiceMinuteCreditMicros({ microsPerMinute: 3, marginBps: 1 })).toEqual({
    providerCostMicros: 3,
    creditCostMicros: 4,
  });
  const start = new Date("2026-10-05T07:00:00.000Z");
  const at = (ms: number) => new Date(start.getTime() + ms);
  expect(realtimeVoiceStartedMinutes(start, start)).toBe(1);
  expect(realtimeVoiceStartedMinutes(start, at(60_000))).toBe(1);
  expect(realtimeVoiceStartedMinutes(start, at(60_001))).toBe(2);
  expect(realtimeVoiceStartedMinutes(start, at(-5_000))).toBe(1);
});

test("only deployment-funded voice is credit-gated; enabled without pricing is unavailable", () => {
  const settings = testSettings({
    billingMode: "stripe",
    vercelAiGatewayApiKey: "key",
    azureLiveEndpoint: "https://voice.example.test",
    azureLiveApiKey: "key",
    azureLivePricingJson: '{"microsPerMinute":50000}',
  });
  for (const model of [
    "gpt-live-1-boulder-alpha",
    "supergrok/grok-voice-think-fast-2.0",
    "workspace-gateway/openai/gpt-realtime-2.1",
  ]) {
    expect(deploymentRealtimeVoice(settings, model)).toBeNull();
  }
  const azure = deploymentRealtimeVoice(settings, "opengeni-azure/gpt-live-1")!;
  expect(azure).toMatchObject({ provider: "azure-live", configured: true });
  expect(realtimeVoiceOfferProblem(settings, azure)).toBeNull();
  const gateway = deploymentRealtimeVoice(settings, "opengeni-gateway/openai/gpt-realtime-mini")!;
  expect(gateway).toMatchObject({ provider: "ai-gateway", configured: true, pricing: null });
  expect(realtimeVoiceOfferProblem(settings, gateway)?.code).toBe("pricing_unconfigured");
  // Without credit billing (self-hosted), a configured provider needs no price.
  const selfHosted = {
    ...settings,
    billingMode: "disabled" as const,
    usageLimitsMode: "none" as const,
  };
  expect(realtimeVoiceOfferProblem(selfHosted, gateway)).toBeNull();
  const unconfigured = deploymentRealtimeVoice(
    { ...settings, azureLiveApiKey: undefined },
    "opengeni-azure/gpt-live-1",
  )!;
  expect(realtimeVoiceOfferProblem(settings, unconfigured)?.code).toBe("not_configured");
  // An endpoint without a key is offered with the deployment's Entra identity.
  const identity = {
    ...settings,
    azureLiveApiKey: undefined,
    azureTenantId: "tenant",
    azureClientId: "client",
    azureFederatedTokenFile: "/token",
  };
  expect(deploymentRealtimeVoice(identity, "opengeni-azure/gpt-live-1")?.configured).toBe(true);
  // 1.2 is offered only where its deployment is named, at the same price.
  expect(deploymentRealtimeVoice(identity, "opengeni-azure/gpt-live-1.2")?.configured).toBe(false);
  expect(
    deploymentRealtimeVoice(
      { ...identity, azureLive12Deployment: "live-12" },
      "opengeni-azure/gpt-live-1.2",
    ),
  ).toMatchObject({ provider: "azure-live", configured: true, pricing: azure.pricing });
  // Malformed pricing withholds the model rather than throwing (no boot failure).
  const malformed = deploymentRealtimeVoice(
    { ...settings, azureLivePricingJson: "{not json" },
    "opengeni-azure/gpt-live-1",
  )!;
  expect(malformed.pricing).toBeNull();
  expect(realtimeVoiceOfferProblem(settings, malformed)?.code).toBe("pricing_unconfigured");
});

test.each(["gpt-live-1-boulder-alpha", "supergrok/grok-voice-think-fast-2.0"])(
  "%s requires paid app admission even with no fee, and cannot use API funding",
  async (model) => {
    const standing = spyOn(db, "getOrganizationPlanStanding");
    const settings = testSettings({
      billingMode: "stripe",
      subscriptionPlansEnabled: true,
      byokPlatformFeeBps: 0,
    });
    const billing = createRealtimeVoiceBilling({
      db: {} as db.Database,
      settings,
      isEuOnly: async () => false,
    });
    const input = {
      accountId: crypto.randomUUID(),
      workspaceId: crypto.randomUUID(),
      model: model as never,
      attribution: { kind: "service", billingOrigin: "app" } as const,
    };
    try {
      for (const [key, status, price, allowed] of [
        [null, null, null, false],
        ["free", "active", 0, false],
        ["pro", "past_due", 20_000_000, false],
        ["pro", "active", 20_000_000, true],
        ["max", "active", 100_000_000, true],
      ] as const) {
        standing.mockResolvedValue({
          plan: key ? { key, status } : null,
          monthlyPriceMicros: price,
        } as never);
        if (allowed) await expect(billing.admit(input)).resolves.toBeUndefined();
        else
          await expect(billing.admit(input)).rejects.toMatchObject({
            status: 402,
            cause: { code: "subscription_plan_required" },
          });
        await expect(
          billing.admit({ ...input, attribution: { kind: "service", billingOrigin: "api" } }),
        ).rejects.toMatchObject({ status: 403, cause: { code: "subscription_api_unavailable" } });
      }
    } finally {
      standing.mockRestore();
    }
  },
);

test("promotional chat-only credits are named, not reported as no credits", () => {
  expect(voiceCreditStanding({ balanceMicros: 1 })).toBe("spendable");
  expect(voiceCreditStanding({ balanceMicros: 0, promotionalCredits: [] })).toBe("none");
  expect(
    voiceCreditStanding({
      balanceMicros: 0,
      promotionalCredits: [{ remainingMicros: 10_000_000 }],
    }),
  ).toBe("promotional_only");
  expect(voiceInsufficientCreditsMessage("Live voice", "promotional_only")).toBe(
    "Promotional credits don't cover live voice. Add credits to use it.",
  );
  expect(voiceInsufficientCreditsMessage("Voice input", "none")).toBe(
    "Voice input needs credits. Add credits to continue.",
  );
});

test("signup credits are spendable for voice; other scoped grants are not", () => {
  const grant = (remainingMicros: number, coversVoice: boolean) => ({
    grantId: crypto.randomUUID(),
    label: coversVoice ? "Signup credits" : "Coupon credits",
    eligibleModelIds: ["gpt-chat-only"],
    remainingMicros,
    coversVoice,
  });
  const balance = {
    accountId: crypto.randomUUID(),
    balanceMicros: 7_000,
    generalBalanceMicros: 0,
    promotionalCredits: [grant(4_000, false), grant(3_000, true)],
    currency: "usd" as const,
    updatedAt: new Date(0).toISOString(),
  };
  expect(spendableCreditMicros(balance, VOICE_CREDIT_USAGE)).toBe(3_000);
  expect(spendableCreditMicros(balance, "gpt-chat-only")).toBe(7_000);
  expect(spendableCreditMicros(balance)).toBe(0);
  expect(
    voiceCreditStanding({
      ...balance,
      balanceMicros: spendableCreditMicros(balance, VOICE_CREDIT_USAGE),
    }),
  ).toBe("spendable");
  const couponOnly = { ...balance, promotionalCredits: [grant(4_000, false)] };
  expect(
    voiceCreditStanding({
      ...couponOnly,
      balanceMicros: spendableCreditMicros(couponOnly, VOICE_CREDIT_USAGE),
    }),
  ).toBe("promotional_only");
});

test("credit-funded voice honors the workspace switch that turns Opengeni credits off", async () => {
  const policy = spyOn(db, "getWorkspaceModelPolicy").mockResolvedValue({
    allowedProviders: null,
    allowedModels: null,
    allowCreditModels: false,
  });
  const euOnly = spyOn(db, "isWorkspaceEuOnly").mockResolvedValue(false);
  try {
    const settings = testSettings({
      billingMode: "stripe",
      azureLiveEndpoint: "https://voice.example.test",
      azureLiveApiKey: "key",
      azureLivePricingJson: '{"microsPerMinute":50000}',
    });
    const database = {} as db.Database;
    const live = createRealtimeVoiceBilling({ db: database, settings });
    expect(await live.creditsDisabled("workspace-a")).toBe(true);
    const admitted = live.admit({
      accountId: "account-a",
      workspaceId: "workspace-a",
      model: "opengeni-azure/gpt-live-1" as never,
      attribution: { kind: "human", initiatingHumanSubjectId: "user:a" } as never,
    });
    await expect(admitted).rejects.toBeInstanceOf(RealtimeVoiceUnavailableError);
    await expect(admitted).rejects.toMatchObject({ code: "credits_disabled" });

    const dictation = createVoiceInputBilling({ db: database, settings });
    const refused = dictation.admit({
      accountId: "account-a",
      workspaceId: "workspace-a",
      attribution: { kind: "human", initiatingHumanSubjectId: "user:a" } as never,
    });
    await expect(refused).rejects.toBeInstanceOf(TranscriptionServiceError);
    await expect(refused).rejects.toMatchObject({
      code: "policy_blocked",
      fallbackSafe: true,
      message: "Credits are turned off in this workspace.",
    });
    // A meeting's live transcript says what's refused and how to fix it.
    await expect(
      dictation.admit({
        accountId: "account-a",
        workspaceId: "workspace-a",
        attribution: { kind: "human", initiatingHumanSubjectId: "user:a" } as never,
        feature: "live_transcript",
      }),
    ).rejects.toMatchObject({
      code: "policy_blocked",
      message:
        "Live transcripts use credits, which are turned off in this workspace. A workspace admin can turn them on.",
    });
    await expect(
      dictation.admit({
        accountId: "account-a",
        workspaceId: "workspace-a",
        attribution: { kind: "unknown" },
        feature: "live_transcript",
      }),
    ).rejects.toMatchObject({
      code: "policy_blocked",
      message: "This sign-in can't be charged for a live transcript.",
    });

    // Without credit billing nothing is charged, so the switch has nothing to block.
    const selfHosted = createRealtimeVoiceBilling({
      db: database,
      settings: { ...settings, billingMode: "disabled", usageLimitsMode: "none" },
    });
    expect(await selfHosted.creditsDisabled("workspace-a")).toBe(false);
  } finally {
    policy.mockRestore();
    euOnly.mockRestore();
  }
});
