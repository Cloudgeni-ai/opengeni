import { afterEach, expect, spyOn, test } from "bun:test";
import { RunRawModelStreamEvent } from "@openai/agents-core";
import { modelCallProcessingResidency } from "@opengeni/contracts";
import * as opengeniDb from "@opengeni/db";
import { createObservability } from "@opengeni/observability";
import { testSettings } from "@opengeni/testing/settings";
import { useNoSessionUsageLimitForFakeDatabases } from "@opengeni/testing/session-usage-limits";
import {
  createModelResponseEventState,
  processModelResponseTerminalEvent,
} from "../src/activities/agent-turn/model-usage/response-terminal";
import { type ModelCallContextSummaryDraft } from "../src/activities/agent-turn/model-usage/identity";
useNoSessionUsageLimitForFakeDatabases();

// The chat Details panel scales a request's breakdown to the chat's latest
// input tokens. The breakdown is recorded with the very response whose count
// becomes those tokens, so the two always describe the same request.

const restores: Array<() => void> = [];
afterEach(() => {
  while (restores.length) restores.pop()!();
});

function captureFacts() {
  const facts: Array<Record<string, unknown>> = [];
  const usageEvents = spyOn(opengeniDb, "recordUsageEvent").mockResolvedValue(undefined as never);
  const recorded = spyOn(opengeniDb, "recordModelCallFact").mockImplementation(
    async (_db, input) => {
      facts.push(input as unknown as Record<string, unknown>);
      return { promptCacheDiagnostics: null } as never;
    },
  );
  restores.push(
    () => usageEvents.mockRestore(),
    () => recorded.mockRestore(),
  );
  return facts;
}

const publish = async (batch: Array<{ type: string; payload?: unknown }>) => ({
  accepted: true,
  canonicalStartupMilestones: [],
  events: batch.map((event) => ({
    id: crypto.randomUUID(),
    type: event.type,
    payload: event.payload,
    turnAssociation: "current",
  })),
});

const draft: ModelCallContextSummaryDraft = {
  v: 1,
  windowTokens: 272_000,
  compactAtTokens: 244_800,
  parts: [0, 40, 0, 120, 0, 0, 0],
};

async function respond(input: {
  id: string;
  usage: Record<string, number> | undefined;
  summary: () => ModelCallContextSummaryDraft | null;
  lastInputTokens: (tokens: number | null) => void;
}) {
  await processModelResponseTerminalEvent({
    dispatchId: "dispatch-A",
    settings: testSettings(),
    db: {} as any,
    observability: createObservability(testSettings(), { component: "worker" }) as any,
    publish: publish as any,
    accountId: "acct-1",
    workspaceId: "ws-1",
    sessionId: "sess-1",
    turnId: "turn-1",
    turnAttemptId: "attempt-1",
    provider: "openai",
    providerApi: "responses",
    model: "gpt-5",
    externallyBilled: true,
    servingCredentialId: null,
    priorSessionCredentialId: null,
    renewLease: async () => undefined,
    leaseLost: () => false,
    leaseLostMessage: "lease lost",
    event: new RunRawModelStreamEvent({
      type: "response_done",
      response: { id: input.id, output: [], usage: input.usage },
    } as any) as any,
    state: createModelResponseEventState(new Set()),
    metricProvider: "openai",
    emittedSourceKeys: new Set(),
    setLastInputTokens: async (tokens) => input.lastInputTokens(tokens),
    processingResidency: modelCallProcessingResidency(null),
    contextSummary: input.summary,
  });
}

test("a response records its request's summary with the input tokens it sets", async () => {
  const facts = captureFacts();
  let reads = 0;
  let lastInputTokens: number | null | undefined;
  await respond({
    id: "resp_1",
    usage: { inputTokens: 164, outputTokens: 12, totalTokens: 176 },
    summary: () => {
      reads += 1;
      return draft;
    },
    lastInputTokens: (tokens) => {
      lastInputTokens = tokens;
    },
  });
  expect(reads).toBe(1);
  expect(lastInputTokens).toBe(164);
  expect(facts).toHaveLength(1);
  expect(facts[0]!.contextSummary).toEqual({ ...draft, inputTokens: 164 });
});

test("without a request summary or an input count the call records none", async () => {
  const facts = captureFacts();
  await respond({
    id: "resp_2",
    usage: { inputTokens: 164, outputTokens: 12, totalTokens: 176 },
    summary: () => null,
    lastInputTokens: () => undefined,
  });
  await respond({
    id: "resp_3",
    usage: { inputTokens: 0, outputTokens: 12, totalTokens: 12 },
    summary: () => draft,
    lastInputTokens: () => undefined,
  });
  expect(facts.map((fact) => fact.contextSummary)).toEqual([null, null]);
});
