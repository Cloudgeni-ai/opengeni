import { afterAll, beforeAll, expect, test } from "bun:test";
import { RunRawModelStreamEvent, type StreamEvent } from "@openai/agents-core";
import { modelCallProcessingResidency } from "@opengeni/contracts";
import {
  appendSessionEventsForTurnAttempt,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  initializeSessionStartAtomically,
  type AppendEventInput,
} from "@opengeni/db";
import { createObservability } from "@opengeni/observability";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import {
  ModelPreemption,
  streamWithPreemption,
} from "../../../packages/runtime/src/model-preemption";
import {
  createModelResponseEventState,
  processModelResponseTerminalEvent,
} from "../src/activities/agent-turn/model-usage/response-terminal";
import { type ModelResponseEventState } from "../src/activities/agent-turn/model-usage/response-estimates";
import { type TurnEventPublisher } from "../src/activities/agent-turn/model-usage/events";

// New user input (a Steer) supersedes a running turn while its model request
// streams. The request ends with a preempted response of its own, which
// carries no usage, but the provider bills the request once it answered. Its
// call fact must never read zero tokens: it records an estimate, marked as
// estimated and interrupted, while the usage event and charge stay zero.

const MODEL = "openai/fixture-model";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("superseded-response-usage");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function claimedTurn() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "superseded-response-usage",
    accountExternalId: suffix,
    accountName: "Superseded response usage",
    workspaceExternalSource: "superseded-response-usage",
    workspaceExternalId: suffix,
    workspaceName: "Superseded response usage",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const workspaceId = grant.workspaceId!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId,
    createdBy: { kind: "subject", subjectId: grant.subjectId },
    initialMessage: "Answer, then be interrupted",
    resources: [],
    tools: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await initializeSessionStartAtomically(client.db, {
    accountId: grant.accountId,
    workspaceId,
    sessionId: session.id,
    clientEventId: `initial:${session.id}`,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error("fixture turn not claimed");
  const publish: TurnEventPublisher = async (events, _immediate, mutate, project) =>
    await appendSessionEventsForTurnAttempt(
      client.db,
      workspaceId,
      session.id,
      claimed.turn.id,
      claimed.turn.executionGeneration,
      attemptId,
      events as AppendEventInput[],
      undefined,
      mutate || project
        ? {
            rowProjection: "event",
            mutate: mutate ?? (async () => true),
            ...(project ? { project } : {}),
          }
        : undefined,
    );
  return {
    accountId: grant.accountId,
    workspaceId,
    sessionId: session.id,
    turnId: claimed.turn.id,
    attemptId,
    publish,
  };
}

const settings = testSettings({
  billingMode: "disabled",
  usageLimitsMode: "none",
  modelPricingJson: JSON.stringify({
    [MODEL]: {
      inputMicrosPerMillionTokens: 4_000_000,
      cachedInputMicrosPerMillionTokens: 400_000,
      outputMicrosPerMillionTokens: 20_000_000,
      marginBps: 0,
    },
  }),
});

function terminalInput(
  turn: Awaited<ReturnType<typeof claimedTurn>>,
  state: ModelResponseEventState,
  event: StreamEvent,
  parts: number[],
) {
  return {
    ...turn,
    turnAttemptId: turn.attemptId,
    dispatchId: turn.attemptId,
    event: new RunRawModelStreamEvent(event),
    state,
    emittedSourceKeys: new Set<string>(),
    settings,
    db: client.db,
    observability: createObservability(settings, { component: "worker" }),
    model: MODEL,
    provider: "openai",
    providerApi: "responses" as const,
    metricProvider: "openai",
    externallyBilled: true,
    servingCredentialId: null,
    priorSessionCredentialId: null,
    renewLease: async () => {},
    leaseLost: () => false,
    leaseLostMessage: "fixture lease lost",
    processingResidency: modelCallProcessingResidency(null),
    setLastInputTokens: async () => {},
    contextSummary: () => ({ v: 1 as const, windowTokens: null, compactAtTokens: null, parts }),
  };
}

/**
 * A Responses request a Steer cuts short, as the turn's stream wrapper ends
 * it: after its streamed text, or before the provider answered at all.
 */
async function supersededResponse(streamed: string[]): Promise<StreamEvent> {
  const preemption = new AbortController();
  const timer =
    streamed.length === 0 ? setTimeout(() => preemption.abort(new ModelPreemption()), 10) : null;
  let done: StreamEvent | undefined;
  for await (const event of streamWithPreemption(
    { input: "hi", modelSettings: {}, tools: [], handoffs: [], outputType: "text", tracing: false },
    preemption.signal,
    async function* (request) {
      for (const delta of streamed) {
        yield { type: "output_text_delta", delta, itemId: "msg_1" } as StreamEvent;
      }
      await new Promise((_, reject) => {
        if (request.signal!.aborted) reject(request.signal!.reason);
        request.signal!.addEventListener("abort", () => reject(request.signal!.reason), {
          once: true,
        });
      });
    },
  )) {
    if (event.type === "output_text_delta") preemption.abort(new ModelPreemption());
    if (event.type === "response_done") done = event;
  }
  if (timer) clearTimeout(timer);
  if (!done) throw new Error("no preempted response");
  return done;
}

async function facts(sessionId: string) {
  return await shared.admin<
    Array<{
      response_status: string | null;
      usage_estimated: boolean | null;
      input_tokens: string;
      cached_tokens: string;
      output_tokens: string;
      total_tokens: string;
      priced_cost_micros: string;
      estimated_provider_cost_micros: string | null;
    }>
  >`SELECT response_status, usage_estimated, input_tokens, cached_tokens, output_tokens,
       total_tokens, priced_cost_micros, estimated_provider_cost_micros
     FROM model_call_facts WHERE session_id=${sessionId} ORDER BY occurred_at, recorded_at`;
}

test("a superseded request records an estimate, never zero tokens, and charges nothing", async () => {
  const turn = await claimedTurn();
  const state = createModelResponseEventState();
  // A completed call with reported usage calibrates the local estimate:
  // 1,200 provider tokens for a request estimated locally at 1,000.
  const completed = {
    type: "response_done",
    response: {
      id: "resp_completed",
      output: [],
      usage: { requests: 1, inputTokens: 1_200, outputTokens: 20, totalTokens: 1_220 },
    },
  } as StreamEvent;
  expect(
    (await processModelResponseTerminalEvent(terminalInput(turn, state, completed, [800, 200])))
      .status,
  ).toBe("processed");

  // The next request (estimated locally at 1,100) streams 40 characters of
  // text, then a Steer supersedes it. Its response reports no usage.
  const superseded = await supersededResponse(["Half of an answer that the ", "Steer cut"]);
  expect(superseded.type === "response_done" && superseded.response.usage.totalTokens).toBe(0);
  expect(
    (await processModelResponseTerminalEvent(terminalInput(turn, state, superseded, [900, 200])))
      .status,
  ).toBe("processed");

  const [, interrupted] = await facts(turn.sessionId);
  expect(interrupted).toMatchObject({
    response_status: "interrupted",
    usage_estimated: true,
    // 1,100 local tokens at the calibrated 1.2 ratio; the previous request's
    // 1,200 tokens are its cached prefix.
    input_tokens: "1320",
    cached_tokens: "1200",
    priced_cost_micros: "0",
  });
  expect(Number(interrupted!.output_tokens)).toBeGreaterThan(0);
  expect(Number(interrupted!.total_tokens)).toBe(1320 + Number(interrupted!.output_tokens));
  // 120 uncached at $4/M and 1,200 cached at $0.40/M, plus the output.
  expect(Number(interrupted!.estimated_provider_cost_micros)).toBe(
    480 + 480 + Number(interrupted!.output_tokens) * 20,
  );

  // The usage event stays what the provider reported (nothing): no charge.
  const usageEvents = await shared.admin<
    Array<{ payload: { inputTokens: number | null; pricedCostMicros?: number } }>
  >`
    SELECT payload FROM session_events
    WHERE session_id=${turn.sessionId} AND type='agent.model.usage' ORDER BY sequence`;
  expect(
    usageEvents.map((event) => [event.payload.inputTokens, event.payload.pricedCostMicros ?? 0]),
  ).toEqual([
    [1_200, 0],
    [0, 0],
  ]);
});

test("a request superseded before the provider answered records no estimate", async () => {
  const turn = await claimedTurn();
  const state = createModelResponseEventState();
  const superseded = await supersededResponse([]);
  await processModelResponseTerminalEvent(terminalInput(turn, state, superseded, [900, 200]));
  const [fact] = await facts(turn.sessionId);
  expect(fact).toMatchObject({
    response_status: "interrupted",
    usage_estimated: null,
    total_tokens: "0",
  });
});
