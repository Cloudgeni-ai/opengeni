import { afterEach, expect, spyOn, test } from "bun:test";
import { moduleSource } from "@opengeni/testing/module-source";
import { readFileSync } from "node:fs";
import { RunRawModelStreamEvent } from "@openai/agents-core";
import * as opengeniDb from "@opengeni/db";
import { createObservability } from "@opengeni/observability";
import { testSettings } from "@opengeni/testing/settings";
import {
  createCompactionModelUsageEventState,
  processCompactionModelUsageEvent,
  processSessionTitleModelUsageEvent,
} from "../src/activities/agent-turn/model-usage/auxiliary-calls";
import {
  createModelResponseEventState,
  processModelResponseTerminalEvent,
} from "../src/activities/agent-turn/model-usage/response-terminal";
import { recordAuthoritativeModelCallFact } from "../src/activities/agent-turn/model-usage/metrics";
import { useNoSessionUsageLimitForFakeDatabases } from "@opengeni/testing/session-usage-limits";
// Fake databases have no per-task usage limit state.
useNoSessionUsageLimitForFakeDatabases();

// Billing attribution of core Codex model calls (M3 PR 2c): every usage path
// writes the served core connection into model_call_facts.connection_id.

const CONNECTION = "77777777-7777-4777-8777-777777777777";
const restores: Array<() => void> = [];
afterEach(() => {
  while (restores.length) restores.pop()!();
});

function capture() {
  const facts: Array<Record<string, unknown>> = [];
  const usage = spyOn(opengeniDb, "recordUsageEvent").mockResolvedValue(undefined as never);
  const fact = spyOn(opengeniDb, "recordModelCallFact").mockImplementation(async (_db, input) => {
    facts.push(input as unknown as Record<string, unknown>);
    return undefined as never;
  });
  restores.push(
    () => usage.mockRestore(),
    () => fact.mockRestore(),
  );
  return facts;
}

const observability = createObservability(testSettings(), { component: "worker" });
const publish = async (batch: any[]) => ({
  accepted: true,
  events: batch.map((event) => ({
    ...event,
    id: crypto.randomUUID(),
    turnAssociation: "current" as const,
  })),
});
const common = {
  dispatchId: "activity-A",
  settings: testSettings(),
  db: {} as any,
  observability,
  publish: publish as any,
  accountId: "acct-1",
  workspaceId: "ws-1",
  sessionId: "sess-1",
  turnId: "turn-1",
  turnAttemptId: "attempt-1",
  provider: "codex-subscription",
  providerApi: "responses" as const,
  model: "codex/gpt-5.6-sol",
  externallyBilled: true,
  renewLease: async () => undefined,
  leaseLost: () => false,
  leaseLostMessage: "lease lost",
};
const usage = {
  inputTokens: 100,
  outputTokens: 20,
  totalTokens: 120,
  inputTokensDetails: { cached_tokens: 80 },
};

test("streamed responses attribute the fact to the core connection", async () => {
  const facts = capture();
  const event = new RunRawModelStreamEvent({
    type: "response_done",
    response: { id: "resp-stream", output: [], usage },
  } as any);
  await processModelResponseTerminalEvent({
    ...common,
    event: event as any,
    state: createModelResponseEventState(),
    metricProvider: "codex-subscription",
    emittedSourceKeys: new Set(),
    setLastInputTokens: async () => undefined,
    subscriptionConnectionId: CONNECTION,
  });
  expect(facts.map((fact) => fact.connectionId)).toEqual([CONNECTION]);
});

test("compaction summaries and session titles attribute the fact to the core connection", async () => {
  const facts = capture();
  await processCompactionModelUsageEvent({
    ...common,
    usage: { responseId: "resp-compaction", usage } as any,
    state: createCompactionModelUsageEventState(new Set()),
    emittedSourceKeys: new Set(),
    subscriptionConnectionId: CONNECTION,
  });
  await processSessionTitleModelUsageEvent({
    ...common,
    usage: { responseId: "resp-title", usage } as any,
    state: createCompactionModelUsageEventState(new Set()),
    emittedSourceKeys: new Set(),
    subscriptionConnectionId: CONNECTION,
  });
  expect(facts.map((fact) => fact.connectionId)).toEqual([CONNECTION, CONNECTION]);
});

test("legacy and non-subscription calls leave the connection empty", async () => {
  const facts = capture();
  await processCompactionModelUsageEvent({
    ...common,
    usage: { responseId: "resp-legacy", usage } as any,
    state: createCompactionModelUsageEventState(new Set()),
    emittedSourceKeys: new Set(),
  });
  expect(facts.map((fact) => fact.connectionId)).toEqual([null]);
});

test("a connection deleted mid-turn keeps the fact without its attribution", async () => {
  const attempts: Array<string | null> = [];
  const fact = spyOn(opengeniDb, "recordModelCallFact").mockImplementation(async (_db, input) => {
    attempts.push((input as { connectionId?: string | null }).connectionId ?? null);
    if (attempts.length === 1) {
      throw Object.assign(new Error("insert or update violates foreign key constraint"), {
        code: "23503",
      });
    }
    return undefined as never;
  });
  restores.push(() => fact.mockRestore());
  const billing = {
    upstreamProvider: null,
    billingPath: "external",
    pricedCostMicros: 0,
    estimatedProviderCostMicros: null,
    equivalentCreditCostMicros: null,
    pricingSource: null,
    listByClassMicros: null,
    normalizedUsage: {
      totalTokens: 120,
      telemetry: {
        inputTokens: 100,
        outputTokens: 20,
        cachedTokens: 80,
        cacheWriteTokens: null,
        reasoningTokens: null,
      },
    },
  } as any;
  const warnings: unknown[] = [];
  await recordAuthoritativeModelCallFact({
    db: {} as any,
    observability: { warn: (...args: unknown[]) => warnings.push(args) } as any,
    accountId: "acct-1",
    workspaceId: "ws-1",
    sessionId: "sess-1",
    turnId: "turn-1",
    turnAttemptId: "attempt-1",
    sourceKey: "resp-deleted",
    provider: "codex-subscription",
    providerApi: "responses",
    model: "codex/gpt-5.6-sol",
    billing,
    subscriptionConnectionId: CONNECTION,
  });
  expect(attempts).toEqual([CONNECTION, null]);
  expect(warnings).toEqual([]);
});

test("an account change is counted with its reason and cache state, from zero", async () => {
  const changes = [
    null,
    { reason: "failover_same_provider", gapMs: 20_000, warm: true },
    { reason: "reselected_cold", gapMs: 3_600_000, warm: false },
  ];
  const fact = spyOn(opengeniDb, "recordModelCallFact").mockImplementation(
    async () => ({ accountChange: changes.shift() }) as never,
  );
  const usageEvent = spyOn(opengeniDb, "recordUsageEvent").mockResolvedValue(undefined as never);
  restores.push(
    () => fact.mockRestore(),
    () => usageEvent.mockRestore(),
  );
  const worker = createObservability(testSettings(), { component: "worker" });
  const logs: unknown[] = [];
  worker.info = (message, attributes) => {
    if (message.startsWith("subscription account changed")) logs.push(attributes);
  };
  const call = (id: string) =>
    processCompactionModelUsageEvent({
      ...common,
      observability: worker,
      usage: { responseId: id, usage } as any,
      state: createCompactionModelUsageEventState(new Set()),
      emittedSourceKeys: new Set(),
      subscriptionConnectionId: CONNECTION,
    });
  const count = async (reason: string, cache: string) => {
    const line = (await worker.prometheusMetrics())
      .split("\n")
      .find(
        (row) =>
          row.startsWith("opengeni_subscription_account_changes_total{") &&
          row.includes(`reason="${reason}"`) &&
          row.includes(`cache="${cache}"`) &&
          row.includes('provider="codex-subscription"'),
      );
    return line === undefined ? null : Number(line.split(" ").at(-1));
  };

  // The first call of a provider makes its series visible at zero.
  await call("first");
  expect(await count("failover_same_provider", "warm")).toBe(0);
  expect(await count("reselected_cold", "cold")).toBe(0);
  expect(logs).toEqual([]);

  await call("warm-change");
  await call("cold-change");
  expect(await count("failover_same_provider", "warm")).toBe(1);
  expect(await count("failover_same_provider", "cold")).toBe(0);
  expect(await count("reselected_cold", "cold")).toBe(1);
  expect(logs).toEqual([
    {
      provider: "codex-subscription",
      model: "codex/gpt-5.6-sol",
      reason: "failover_same_provider",
      promptCacheWarm: true,
      msSincePreviousCall: 20_000,
    },
    {
      provider: "codex-subscription",
      model: "codex/gpt-5.6-sol",
      reason: "reselected_cold",
      promptCacheWarm: false,
      msSincePreviousCall: 3_600_000,
    },
  ]);
});

test("the streamed, aggregate, compaction and title paths pass the core connection", () => {
  // Whitespace-normalized, so the formatter's line wrapping does not matter.
  const source = (path: string) =>
    readFileSync(new URL(path, import.meta.url), "utf8").replace(/\s+/g, " ");
  const stream = moduleSource("apps/worker/src/activities/agent-turn/stream-attempt").replace(
    /\s+/g,
    " ",
  );
  const compaction = source("../src/activities/agent-turn/compaction-prep.ts");
  const wiring =
    "subscriptionConnectionId: subscriptionCoreTurnOf(providerTurn)?.connectionId ?? null";
  // Title usage, the streamed terminal response, the unsuccessful response
  // and the aggregate fallback.
  expect(stream.split(wiring).length - 1).toBe(4);
  expect(compaction.split(wiring).length - 1).toBe(1);
});
