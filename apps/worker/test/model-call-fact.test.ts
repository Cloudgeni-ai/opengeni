import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { OPENGENI_GATEWAY_MODELS } from "@opengeni/config";
import * as config from "@opengeni/config";
import * as opengeniDb from "@opengeni/db";
import type { Database } from "@opengeni/db";
import { testSettings } from "@opengeni/testing/settings";
import { normalizeModelCallUsage } from "@opengeni/runtime";

import {
  emitModelCallUsage,
  recordModelUsageAndDebitCredits,
} from "../src/activities/agent-turn/model-usage/settlement";
import { recordAuthoritativeModelCallFact } from "../src/activities/agent-turn/model-usage/metrics";
import { sanitizedModelUsageInput } from "../src/activities/agent-turn/model-usage";
import { useNoSessionUsageLimitForFakeDatabases } from "@opengeni/testing/session-usage-limits";
// Fake databases have no per-task usage limit state.
useNoSessionUsageLimitForFakeDatabases();

const ACCOUNT = "acct-1";
const WORKSPACE = "ws-1";
const db = {} as Database;

function billedSettings() {
  return testSettings({
    billingMode: "stripe",
    usageLimitsMode: "managed",
    vercelAiGatewayApiKey: "test-gateway-key",
    modelPricingJson: JSON.stringify({
      "gpt-5.6-sol": {
        inputMicrosPerMillionTokens: 4_000_000,
        cachedInputMicrosPerMillionTokens: 400_000,
        cacheWriteMicrosPerMillionTokens: 5_000_000,
        outputMicrosPerMillionTokens: 20_000_000,
        marginBps: 500,
      },
    }),
  });
}

describe("recordAuthoritativeModelCallFact", () => {
  const restores: Array<() => void> = [];
  afterEach(() => {
    while (restores.length > 0) restores.pop()?.();
  });

  test("soft-fails fact persist without throwing", async () => {
    const sentinel = "SECRET_SENTINEL_123";
    const SecretSentinelError = class SECRET_SENTINEL_123 extends Error {};
    const exactError = Object.assign(new SecretSentinelError(`db unavailable ${sentinel}`), {
      name: sentinel,
      code: sentinel,
      cause: { exact: sentinel },
    });
    const factSpy = spyOn(opengeniDb, "recordModelCallFact").mockImplementation(async () => {
      throw exactError;
    });
    restores.push(() => factSpy.mockRestore());
    const warns: Array<{ message: string; attributes: Record<string, unknown> }> = [];
    await recordAuthoritativeModelCallFact({
      db,
      observability: {
        warn: (message: string, attributes: Record<string, unknown>) => {
          warns.push({ message, attributes });
        },
      } as never,
      accountId: ACCOUNT,
      workspaceId: WORKSPACE,
      sessionId: "sess-1",
      turnId: "turn-1",
      turnAttemptId: "attempt-1",
      sourceKey: "response-1",
      provider: "openai",
      providerApi: "responses",
      model: "scripted-model",
      billing: {
        billingPath: "opengeni_credits",
        pricedCostMicros: 1000,
        estimatedProviderCostMicros: 800,
        equivalentCreditCostMicros: 1000,
        pricingSource: "configured_list_price",
        normalizedUsage: {
          telemetry: {
            inputTokens: 10,
            outputTokens: 2,
            cachedTokens: 1,
            cacheWriteTokens: null,
            reasoningTokens: null,
          },
          totalTokens: 12,
          rejectedFields: [],
        },
      },
    });
    expect(warns).toEqual([
      {
        message: "model call fact persist failed",
        attributes: {
          errorClass: "WorkerOperationError",
          errorCode: "worker_operation_failed",
          origin: "worker",
        },
      },
    ]);
    expect(JSON.stringify(warns)).not.toContain(ACCOUNT);
    expect(JSON.stringify(warns)).not.toContain(WORKSPACE);
    expect(JSON.stringify(warns)).not.toContain("sess-1");
    expect(JSON.stringify(warns)).not.toContain("turn-1");
    expect(JSON.stringify(warns)).not.toContain("response-1");
    expect(JSON.stringify(warns)).not.toContain(sentinel);
    expect(exactError.message).toBe(`db unavailable ${sentinel}`);
    expect(exactError.constructor.name).toBe(sentinel);
    expect(exactError.code).toBe(sentinel);
    expect(factSpy).toHaveBeenCalledTimes(1);
  });

  test("records the endpoint provider reported by managed Gateway billing", async () => {
    const facts: Array<Record<string, unknown>> = [];
    const factSpy = spyOn(opengeniDb, "recordModelCallFact").mockImplementation(
      async (_db, input) => {
        facts.push(input);
      },
    );
    restores.push(() => factSpy.mockRestore());

    await recordAuthoritativeModelCallFact({
      db,
      observability: { warn: () => undefined } as never,
      accountId: ACCOUNT,
      workspaceId: WORKSPACE,
      sessionId: "sess-gateway",
      turnId: "turn-gateway",
      turnAttemptId: "attempt-gateway",
      sourceKey: "response-gateway",
      provider: "opengeni-gateway",
      providerApi: "responses",
      model: "deepseek-v4-flash-0731",
      billing: {
        billingPath: "opengeni_credits",
        pricedCostMicros: 5,
        estimatedProviderCostMicros: 4,
        equivalentCreditCostMicros: 5,
        pricingSource: "gateway_reported",
        upstreamProvider: "baseten",
        normalizedUsage: {
          telemetry: {
            inputTokens: 9,
            outputTokens: 8,
            cachedTokens: 0,
            cacheWriteTokens: null,
            reasoningTokens: null,
          },
          totalTokens: 17,
          rejectedFields: [],
        },
      },
    });

    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({
      provider: "baseten",
      pricedCostMicros: 5,
      estimatedProviderCostMicros: 4,
      pricingSource: "gateway_reported",
    });
  });

  test("preserves cache-write telemetry in the durable usage event and fact, including zero and unknown", async () => {
    const usageSpy = spyOn(opengeniDb, "recordUsageEvent").mockResolvedValue(undefined as never);
    restores.push(() => usageSpy.mockRestore());
    const factSpy = spyOn(opengeniDb, "recordModelCallFact").mockResolvedValue(undefined as never);
    restores.push(() => factSpy.mockRestore());
    const payloads: Array<Record<string, unknown>> = [];
    const observability = { info: () => undefined, warn: () => undefined } as never;
    for (const cacheWriteTokens of [400, 0, undefined]) {
      const sourceKey = `cache-write-${cacheWriteTokens ?? "unknown"}`;
      const usage = {
        inputTokens: 1000,
        outputTokens: 50,
        totalTokens: 1050,
        inputTokensDetails: {
          cached_tokens: 100,
          ...(cacheWriteTokens === undefined ? {} : { cache_write_tokens: cacheWriteTokens }),
        },
      };
      const billing = await recordModelUsageAndDebitCredits(billedSettings(), db, {
        accountId: ACCOUNT,
        workspaceId: WORKSPACE,
        sessionId: "sess-cache-write",
        turnId: "turn-cache-write",
        turnAttemptId: "attempt-cache-write",
        model: "codex/gpt-5.6-sol",
        externallyBilled: true,
        usage,
        sourceKey,
      });
      expect(billing).not.toBeNull();
      if (!billing) return;
      expect(
        await emitModelCallUsage({
          observability,
          publish: async (batch) => {
            payloads.push(batch[0]?.payload as Record<string, unknown>);
            return {
              accepted: true,
              events: batch.map((event) => ({
                ...event,
                id: crypto.randomUUID(),
                turnAssociation: "current" as const,
              })) as never,
            };
          },
          accountId: ACCOUNT,
          workspaceId: WORKSPACE,
          sessionId: "sess-cache-write",
          turnId: "turn-cache-write",
          provider: "codex-subscription",
          providerApi: "responses",
          model: "codex/gpt-5.6-sol",
          purpose: "main",
          sourceKey,
          usage: { usage },
          normalizedUsage: billing.normalizedUsage,
          billingPath: billing.billingPath,
        }),
      ).toBe(true);
      await recordAuthoritativeModelCallFact({
        db,
        observability,
        accountId: ACCOUNT,
        workspaceId: WORKSPACE,
        sessionId: "sess-cache-write",
        turnId: "turn-cache-write",
        turnAttemptId: "attempt-cache-write",
        sourceKey,
        provider: "codex-subscription",
        providerApi: "responses",
        model: "codex/gpt-5.6-sol",
        billing,
      });
      expect(payloads.at(-1)).toMatchObject({
        sourceKey,
        cacheWriteTokens: cacheWriteTokens ?? null,
      });
      expect(factSpy.mock.calls.at(-1)?.[1]).toMatchObject({
        sourceKey,
        cacheWriteTokens: cacheWriteTokens ?? null,
      });
    }
    expect(factSpy).toHaveBeenCalledTimes(3);
  });

  test("stores the call's measured timing on the usage event and the fact", async () => {
    const usageSpy = spyOn(opengeniDb, "recordUsageEvent").mockResolvedValue(undefined as never);
    restores.push(() => usageSpy.mockRestore());
    const factSpy = spyOn(opengeniDb, "recordModelCallFact").mockResolvedValue(undefined as never);
    restores.push(() => factSpy.mockRestore());
    const payloads: Array<Record<string, unknown>> = [];
    const observability = { info: () => undefined, warn: () => undefined } as never;
    const timing = {
      preDispatchMs: 15,
      timeToFirstTokenMs: 420,
      timeToFirstTextMs: null,
      durationMs: 3_100,
    };
    const sourceKey = "timing-source";
    const usage = { inputTokens: 1000, outputTokens: 50, totalTokens: 1050 };
    const billing = await recordModelUsageAndDebitCredits(billedSettings(), db, {
      accountId: ACCOUNT,
      workspaceId: WORKSPACE,
      sessionId: "sess-timing",
      turnId: "turn-timing",
      turnAttemptId: "attempt-timing",
      model: "codex/gpt-5.6-sol",
      externallyBilled: true,
      usage,
      sourceKey,
    });
    expect(billing).not.toBeNull();
    if (!billing) return;
    const common = {
      accountId: ACCOUNT,
      workspaceId: WORKSPACE,
      sessionId: "sess-timing",
      turnId: "turn-timing",
      provider: "codex-subscription",
      providerApi: "responses",
      model: "codex/gpt-5.6-sol",
      sourceKey,
    } as const;
    expect(
      await emitModelCallUsage({
        ...common,
        observability,
        publish: async (batch) => {
          payloads.push(batch[0]?.payload as Record<string, unknown>);
          return {
            accepted: true,
            events: batch.map((event) => ({
              ...event,
              id: crypto.randomUUID(),
              turnAssociation: "current" as const,
            })) as never,
          };
        },
        purpose: "main",
        usage: { usage },
        normalizedUsage: billing.normalizedUsage,
        billingPath: billing.billingPath,
        timing,
      }),
    ).toBe(true);
    await recordAuthoritativeModelCallFact({
      ...common,
      db,
      observability,
      turnAttemptId: "attempt-timing",
      billing,
      timing,
    });
    expect(payloads.at(-1)).toMatchObject({ sourceKey, timing });
    expect(factSpy.mock.calls.at(-1)?.[1]).toMatchObject({ sourceKey, timing });
  });

  test("freezes accepted total and class comparisons in the event and fact without a new debit", async () => {
    const factSpy = spyOn(opengeniDb, "recordModelCallFact").mockResolvedValue(undefined as never);
    restores.push(() => factSpy.mockRestore());
    const payloads: Array<Record<string, unknown>> = [];
    const snapshot = {
      pricedCostMicros: 0,
      estimatedProviderCostMicros: 1000,
      equivalentCreditCostMicros: 1200,
      pricingSource: "configured_list_price" as const,
      listByClassMicros: { uncachedInput: 200, cacheRead: 100, cacheWrite: 50, output: 650 },
      listByClassApprox: true,
    };
    const usage = { inputTokens: 1000, outputTokens: 50 };
    const billing = {
      ...snapshot,
      billingPath: "external" as const,
      normalizedUsage: normalizeModelCallUsage(usage),
    };
    const observability = { info: () => undefined, warn: () => undefined } as never;
    expect(
      await emitModelCallUsage({
        observability,
        publish: async (batch) => {
          payloads.push(batch[0]!.payload as Record<string, unknown>);
          return {
            accepted: true,
            events: batch.map((event) => ({
              ...event,
              id: crypto.randomUUID(),
              turnAssociation: "current" as const,
            })) as never,
            canonicalStartupMilestones: [],
          };
        },
        accountId: ACCOUNT,
        workspaceId: WORKSPACE,
        sessionId: "sess-snapshot",
        turnId: "turn-snapshot",
        provider: "claude-subscription",
        providerApi: "anthropic-messages",
        model: "snapshot-model",
        purpose: "main",
        sourceKey: "response-snapshot",
        usage: { usage },
        normalizedUsage: billing.normalizedUsage,
        billingPath: billing.billingPath,
        billingSnapshot: billing,
      }),
    ).toBe(true);
    await recordAuthoritativeModelCallFact({
      db,
      observability,
      accountId: ACCOUNT,
      workspaceId: WORKSPACE,
      sessionId: "sess-snapshot",
      turnId: "turn-snapshot",
      turnAttemptId: "attempt-snapshot",
      sourceKey: "response-snapshot",
      provider: "claude-subscription",
      providerApi: "anthropic-messages",
      model: "snapshot-model",
      billing,
    });
    expect(payloads[0]).toMatchObject(snapshot);
    expect(payloads[0]).not.toHaveProperty("normalizedUsage");
    expect(payloads[0]).not.toHaveProperty("billingSnapshot");
    expect(factSpy.mock.calls[0]?.[1]).toMatchObject(snapshot);
  });

  test("the worker sanitizer retains root and per-request TTL evidence for forward snapshots", () => {
    const normalized = normalizeModelCallUsage({
      requestUsageEntries: [
        {
          inputTokens: 1000,
          outputTokens: 10,
          inputTokensDetails: {
            cached_tokens: 0,
            cache_write_tokens: 100,
            cache_write_tokens_5m: 100,
            cache_write_tokens_1h: 0,
          },
        },
        {
          inputTokens: 2000,
          outputTokens: 20,
          inputTokensDetails: {
            cached_tokens: 10,
            cache_write_tokens: 200,
            cache_write_tokens_5m: 0,
            cache_write_tokens_1h: 200,
          },
        },
      ],
    });
    const sanitized = sanitizedModelUsageInput(normalized);
    expect(sanitized.inputTokensDetails).toEqual({
      cached_tokens: 10,
      cache_write_tokens: 300,
      cache_write_tokens_5m: 100,
      cache_write_tokens_1h: 200,
    });
    expect(sanitized.requestUsageEntries?.[0]?.inputTokensDetails).toEqual({
      cached_tokens: 0,
      cache_write_tokens: 100,
      cache_write_tokens_5m: 100,
      cache_write_tokens_1h: 0,
    });
    expect(sanitized.requestUsageEntries?.[1]?.inputTokensDetails).toEqual({
      cached_tokens: 10,
      cache_write_tokens: 200,
      cache_write_tokens_5m: 0,
      cache_write_tokens_1h: 200,
    });
    expect(sanitized.totalTokens).toBe(3030);
  });

  test("external billing returns pricedCostMicros 0 for facts", async () => {
    const recordSpy = spyOn(opengeniDb, "recordUsageEvent").mockResolvedValue(undefined as never);
    restores.push(() => recordSpy.mockRestore());
    const debitSpy = spyOn(opengeniDb, "applyCreditDebitAfterUse").mockImplementation(async () => {
      throw new Error("credits must NOT be debited for an externally billed turn");
    });
    restores.push(() => debitSpy.mockRestore());
    const billing = await recordModelUsageAndDebitCredits(billedSettings(), db, {
      accountId: ACCOUNT,
      workspaceId: WORKSPACE,
      sessionId: "sess-1",
      turnId: "turn-1",
      turnAttemptId: "attempt-1",
      model: "codex/gpt-5.6-sol",
      externallyBilled: true,
      usage: { inputTokens: 1000, outputTokens: 500, totalTokens: 1500 },
      sourceKey: "response-1",
    });
    expect(billing.billingPath).toBe("external");
    expect(billing.pricedCostMicros).toBe(0);
    expect(billing.estimatedProviderCostMicros).toBe(14_000);
    expect(billing.equivalentCreditCostMicros).toBe(14_700);
    expect(billing.pricingSource).toBe("configured_list_price");
    expect(debitSpy).not.toHaveBeenCalled();
  });

  test("external Codex ignores non-Gateway billing metadata and uses product list pricing", async () => {
    const recordSpy = spyOn(opengeniDb, "recordUsageEvent").mockResolvedValue(undefined as never);
    restores.push(() => recordSpy.mockRestore());
    const debitSpy = spyOn(opengeniDb, "applyCreditDebitAfterUse").mockImplementation(async () => {
      throw new Error("credits must NOT be debited for an externally billed turn");
    });
    restores.push(() => debitSpy.mockRestore());

    const billing = await recordModelUsageAndDebitCredits(billedSettings(), db, {
      accountId: ACCOUNT,
      workspaceId: WORKSPACE,
      sessionId: "sess-codex-gateway",
      turnId: "turn-codex-gateway",
      turnAttemptId: "attempt-codex-gateway",
      model: "codex/gpt-5.6-sol",
      externallyBilled: true,
      gatewayBilling: { finalProvider: "openai", inferenceCostUsd: "0.014" },
      usage: { inputTokens: 1000, outputTokens: 500, totalTokens: 1500 },
      sourceKey: "response-codex-gateway",
    });

    expect(billing).toMatchObject({
      billingPath: "external",
      pricedCostMicros: 0,
      estimatedProviderCostMicros: 14_000,
      equivalentCreditCostMicros: 14_700,
      pricingSource: "configured_list_price",
    });
    expect(billing).not.toHaveProperty("upstreamProvider");
    expect(debitSpy).not.toHaveBeenCalled();
  });

  test("reviewed list-only pricing supplies future estimates without becoming debit authority", async () => {
    const usageSpy = spyOn(opengeniDb, "recordUsageEvent").mockResolvedValue(undefined as never);
    const debitSpy = spyOn(opengeniDb, "applyCreditDebitAfterUse").mockResolvedValue({
      debitedMicros: 0,
    } as never);
    restores.push(
      () => usageSpy.mockRestore(),
      () => debitSpy.mockRestore(),
    );
    const settings = {
      ...billedSettings(),
      openaiModel: "gpt-6.1-sol",
      openaiAllowedModels: "gpt-6.1-sol",
    };
    const input = {
      accountId: ACCOUNT,
      workspaceId: WORKSPACE,
      sessionId: "sess-list-only",
      turnId: "turn-list-only",
      turnAttemptId: "attempt-list-only",
      model: "gpt-6.1-sol",
      externallyBilled: true,
      usage: { inputTokens: 1000, outputTokens: 500, totalTokens: 1500 },
      sourceKey: "response-list-only",
    };
    expect(await recordModelUsageAndDebitCredits(settings, db, input)).toMatchObject({
      billingPath: "external",
      pricedCostMicros: 0,
      estimatedProviderCostMicros: 7000,
      // The reviewed list rate's equivalent-credit comparison (+5% margin).
      equivalentCreditCostMicros: 7350,
      pricingSource: "configured_list_price",
      listByClassMicros: null,
      listByClassApprox: false,
    });
    expect(debitSpy).not.toHaveBeenCalled();
    await expect(
      recordModelUsageAndDebitCredits(settings, db, { ...input, externallyBilled: false }),
    ).rejects.toThrow("Missing model pricing for gpt-6.1-sol");
    expect(debitSpy).not.toHaveBeenCalled();
  });

  test("comparison snapshot totals never replace the nominal debit or equivalent-credit calculation", async () => {
    const usageSpy = spyOn(opengeniDb, "recordUsageEvent").mockResolvedValue(undefined as never);
    const debitSpy = spyOn(opengeniDb, "applyCreditDebitAfterUse").mockResolvedValue({
      debitedMicros: 37,
    } as never);
    const snapshotSpy = spyOn(config, "calculateModelListUsageCostSnapshot").mockReturnValue({
      providerCostMicros: 9999,
      creditCostMicros: 999999,
      listByClassMicros: null,
      listByClassApprox: false,
    });
    restores.push(
      () => usageSpy.mockRestore(),
      () => debitSpy.mockRestore(),
      () => snapshotSpy.mockRestore(),
    );
    expect(
      await recordModelUsageAndDebitCredits(billedSettings(), db, {
        accountId: ACCOUNT,
        workspaceId: WORKSPACE,
        sessionId: "sess-debit-independent",
        turnId: "turn-debit-independent",
        turnAttemptId: "attempt-debit-independent",
        model: "codex/gpt-5.6-sol",
        externallyBilled: false,
        usage: { inputTokens: 1000, outputTokens: 500, totalTokens: 1500 },
        sourceKey: "response-debit-independent",
      }),
    ).toMatchObject({
      pricedCostMicros: 14700,
      estimatedProviderCostMicros: 9999,
      equivalentCreditCostMicros: 14700,
      listByClassMicros: null,
    });
    expect(snapshotSpy.mock.calls[0]?.[3]).toEqual({
      latencyMode: "standard",
      priceContextKnown: false,
    });
    expect(debitSpy.mock.calls[0]?.[1].amountMicros).toBe(14700);
    expect(usageSpy.mock.calls.at(-1)?.[1]).toMatchObject({
      eventType: "model.cost",
      quantity: 14700,
    });
  });

  test("persists free external billing authority before a soft fact-write failure", async () => {
    const usageSpy = spyOn(opengeniDb, "recordUsageEvent").mockResolvedValue(undefined as never);
    restores.push(() => usageSpy.mockRestore());
    const factSpy = spyOn(opengeniDb, "recordModelCallFact").mockImplementation(async () => {
      throw new Error("fact writer unavailable");
    });
    restores.push(() => factSpy.mockRestore());
    const payloads: Array<Record<string, unknown>> = [];
    const warns: Array<{ message: string; attributes: Record<string, unknown> }> = [];
    const observability = {
      info: () => undefined,
      warn: (message: string, attributes: Record<string, unknown>) => {
        warns.push({ message, attributes });
      },
    } as never;
    const usage = { inputTokens: 1000, outputTokens: 500, totalTokens: 1500 };
    const billing = await recordModelUsageAndDebitCredits(billedSettings(), db, {
      accountId: ACCOUNT,
      workspaceId: WORKSPACE,
      sessionId: "sess-free",
      turnId: "turn-free",
      turnAttemptId: "attempt-free",
      model: "scripted-model",
      externallyBilled: true,
      chargesOpenGeniCredits: false,
      countsTowardTokenCap: true,
      usage,
      sourceKey: "response-free",
    });
    expect(billing).not.toBeNull();
    if (!billing) return;

    const authoritative = await emitModelCallUsage({
      observability,
      publish: async (batch) => {
        payloads.push(batch[0]?.payload as Record<string, unknown>);
        return {
          accepted: true,
          events: batch.map((event) => ({
            ...event,
            id: crypto.randomUUID(),
            turnAssociation: "current" as const,
          })) as never,
        };
      },
      accountId: ACCOUNT,
      workspaceId: WORKSPACE,
      sessionId: "sess-free",
      turnId: "turn-free",
      provider: "openai",
      providerApi: "responses",
      model: "scripted-model",
      purpose: "main",
      sourceKey: "response-free",
      usage: { usage },
      normalizedUsage: billing.normalizedUsage,
      billingPath: billing.billingPath,
    });
    expect(authoritative).toBe(true);

    await recordAuthoritativeModelCallFact({
      db,
      observability,
      accountId: ACCOUNT,
      workspaceId: WORKSPACE,
      sessionId: "sess-free",
      turnId: "turn-free",
      turnAttemptId: "attempt-free",
      sourceKey: "response-free",
      provider: "openai",
      providerApi: "responses",
      model: "scripted-model",
      billing,
    });

    expect(payloads).toEqual([
      expect.objectContaining({
        sourceKey: "response-free",
        billingPath: "external",
        inputTokens: 1000,
        outputTokens: 500,
      }),
    ]);
    expect(usageSpy.mock.calls.map(([, input]) => input)).toEqual([
      expect.objectContaining({ eventType: "model.tokens", quantity: 1500 }),
      expect.objectContaining({ eventType: "model.cost", quantity: 0 }),
    ]);
    expect(factSpy).toHaveBeenCalledTimes(1);
    expect(warns).toEqual([
      {
        message: "model call fact persist failed",
        attributes: {
          errorClass: "WorkerOperationError",
          errorCode: "worker_operation_failed",
          origin: "worker",
        },
      },
    ]);
  });

  test("external estimates preserve per-request pricing tiers", async () => {
    const recordSpy = spyOn(opengeniDb, "recordUsageEvent").mockResolvedValue(undefined as never);
    restores.push(() => recordSpy.mockRestore());
    const billing = await recordModelUsageAndDebitCredits(billedSettings(), db, {
      accountId: ACCOUNT,
      workspaceId: WORKSPACE,
      sessionId: "sess-tiered",
      turnId: "turn-tiered",
      turnAttemptId: "attempt-tiered",
      model: "codex/gpt-5.6-luna",
      externallyBilled: true,
      usage: {
        inputTokens: 300_000,
        outputTokens: 0,
        totalTokens: 300_000,
        requestUsageEntries: [
          { inputTokens: 150_000, outputTokens: 0, totalTokens: 150_000 },
          { inputTokens: 150_000, outputTokens: 0, totalTokens: 150_000 },
        ],
      },
      sourceKey: "response-tiered",
    });
    expect(billing).toMatchObject({
      billingPath: "external",
      pricedCostMicros: 0,
      estimatedProviderCostMicros: 60_000,
      equivalentCreditCostMicros: 63_000,
      pricingSource: "configured_list_price",
    });
  });

  test("partial or malformed configured usage stays externally uncharged and unpriced", async () => {
    const recordSpy = spyOn(opengeniDb, "recordUsageEvent").mockResolvedValue(undefined as never);
    restores.push(() => recordSpy.mockRestore());
    const debitSpy = spyOn(opengeniDb, "applyCreditDebitAfterUse").mockImplementation(async () => {
      throw new Error("credits must NOT be debited for an externally billed turn");
    });
    restores.push(() => debitSpy.mockRestore());

    const usageCases = [
      { sourceKey: "response-partial", usage: { inputTokens: 100, totalTokens: 100 } },
      {
        sourceKey: "response-malformed",
        usage: { inputTokens: "invalid", outputTokens: 20, totalTokens: 20 },
      },
    ];
    for (const usageCase of usageCases) {
      const billing = await recordModelUsageAndDebitCredits(billedSettings(), db, {
        accountId: ACCOUNT,
        workspaceId: WORKSPACE,
        sessionId: "sess-incomplete",
        turnId: `turn-${usageCase.sourceKey}`,
        turnAttemptId: `attempt-${usageCase.sourceKey}`,
        model: "codex/gpt-5.6-sol",
        externallyBilled: true,
        usage: usageCase.usage,
        sourceKey: usageCase.sourceKey,
      });
      expect(billing).toMatchObject({
        billingPath: "external",
        pricedCostMicros: 0,
        estimatedProviderCostMicros: null,
        equivalentCreditCostMicros: null,
        pricingSource: null,
      });
    }

    expect(recordSpy).toHaveBeenCalledTimes(2);
    expect(recordSpy.mock.calls.map(([, input]) => input)).toEqual([
      expect.objectContaining({ eventType: "model.cost", quantity: 0 }),
      expect.objectContaining({ eventType: "model.cost", quantity: 0 }),
    ]);
    expect(debitSpy).not.toHaveBeenCalled();
  });

  test("Gateway exact cost remains known with malformed core token telemetry", async () => {
    const recordSpy = spyOn(opengeniDb, "recordUsageEvent").mockResolvedValue(undefined as never);
    restores.push(() => recordSpy.mockRestore());
    const debitSpy = spyOn(opengeniDb, "applyCreditDebitAfterUse").mockResolvedValue({
      balance: {
        accountId: ACCOUNT,
        balanceMicros: 1_000_000,
        currency: "usd",
        updatedAt: new Date().toISOString(),
      },
      debitedMicros: 5,
    });
    restores.push(() => debitSpy.mockRestore());

    const billing = await recordModelUsageAndDebitCredits(billedSettings(), db, {
      accountId: ACCOUNT,
      workspaceId: WORKSPACE,
      sessionId: "sess-gateway-incomplete",
      turnId: "turn-gateway-incomplete",
      turnAttemptId: "attempt-gateway-incomplete",
      model: OPENGENI_GATEWAY_MODELS.deepseek.productId,
      externallyBilled: false,
      gatewayBilling: { finalProvider: "baseten", inferenceCostUsd: "0.00000325" },
      usage: { inputTokens: "invalid", outputTokens: 8, totalTokens: 8 },
      sourceKey: "response-gateway-incomplete",
    });

    expect(billing).toMatchObject({
      billingPath: "opengeni_credits",
      pricedCostMicros: 4,
      estimatedProviderCostMicros: 4,
      equivalentCreditCostMicros: 4,
      pricingSource: "gateway_reported",
      upstreamProvider: "baseten",
    });
    expect(debitSpy).toHaveBeenCalledTimes(1);
  });

  test("external usage stays uncharged and explicitly unpriced when no schedule exists", async () => {
    const recordSpy = spyOn(opengeniDb, "recordUsageEvent").mockResolvedValue(undefined as never);
    restores.push(() => recordSpy.mockRestore());
    const billing = await recordModelUsageAndDebitCredits(billedSettings(), db, {
      accountId: ACCOUNT,
      workspaceId: WORKSPACE,
      sessionId: "sess-unknown",
      turnId: "turn-unknown",
      turnAttemptId: "attempt-unknown",
      model: "codex/not-priced",
      externallyBilled: true,
      usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      sourceKey: "response-unknown",
    });
    expect(billing).toMatchObject({
      billingPath: "external",
      pricedCostMicros: 0,
      estimatedProviderCostMicros: null,
      equivalentCreditCostMicros: null,
      pricingSource: null,
    });
  });
});
