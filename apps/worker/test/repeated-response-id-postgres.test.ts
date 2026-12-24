import { afterAll, beforeAll, expect, test } from "bun:test";
import { RunRawModelStreamEvent, type StreamEvent } from "@openai/agents-core";
import { withOrganizationAzureOpenAICredential, type Settings } from "@opengeni/config";
import { modelCallProcessingResidency } from "@opengeni/contracts";
import {
  appendSessionEventsForTurnAttempt,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  initializeSessionStartAtomically,
  recoverSessionDispatch,
  recordUsageEvent,
  type AppendEventInput,
} from "@opengeni/db";
import { createObservability } from "@opengeni/observability";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import {
  createModelResponseEventState,
  processModelResponseTerminalEvent,
} from "../src/activities/agent-turn/model-usage/response-terminal";
import { type TurnEventPublisher } from "../src/activities/agent-turn/model-usage/events";

// Usage and charges are keyed by the provider's response id. A provider that
// repeats an id in a later attempt of the same turn, with other token counts,
// must not fail the turn: the first response's charge stands.

const CREDIT_MODEL = "openai/fixture-model";
const OWN_KEY_MODEL = "organization-azure-openai/gpt-6.1-sol";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("repeated-response-id");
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
    accountExternalSource: "repeated-response-id",
    accountExternalId: suffix,
    accountName: "Repeated response id",
    workspaceExternalSource: "repeated-response-id",
    workspaceExternalId: suffix,
    workspaceName: "Repeated response id",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  return await claimedSession({
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    subjectId: grant.subjectId,
  });
}

async function claimedSession(grant: {
  accountId: string;
  workspaceId: string;
  subjectId: string;
}) {
  const { workspaceId } = grant;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId,
    createdBy: { kind: "subject", subjectId: grant.subjectId },
    initialMessage: "Answer",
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
  const turn = await claimAttempt({
    accountId: grant.accountId,
    workspaceId,
    sessionId: session.id,
  });
  return { ...turn, subjectId: grant.subjectId };
}

async function claimAttempt(ids: { accountId: string; workspaceId: string; sessionId: string }) {
  const { workspaceId, sessionId } = ids;
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, workspaceId, {
    sessionId,
    workflowId: `session-${sessionId}`,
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
      sessionId,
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
  return { ...ids, turnId: claimed.turn.id, attemptId, publish };
}

/** The turn's next attempt, after its worker died. */
async function recoveredAttempt(turn: Awaited<ReturnType<typeof claimAttempt>>) {
  const recovered = await recoverSessionDispatch(client.db, turn.workspaceId, {
    sessionId: turn.sessionId,
    attemptId: turn.attemptId,
    timeoutType: "HEARTBEAT",
    maxRedispatches: 5,
  });
  expect(recovered.action).toBe("recovering");
  const { accountId, workspaceId, sessionId } = turn;
  const next = await claimAttempt({ accountId, workspaceId, sessionId });
  expect(next.turnId).toBe(turn.turnId);
  expect(next.attemptId).not.toBe(turn.attemptId);
  return next;
}

const billed = testSettings({
  billingMode: "stripe",
  usageLimitsMode: "managed",
  byokPlatformFeeBps: 500,
  modelPricingJson: JSON.stringify({
    [CREDIT_MODEL]: {
      inputMicrosPerMillionTokens: 4_000_000,
      cachedInputMicrosPerMillionTokens: 400_000,
      outputMicrosPerMillionTokens: 20_000_000,
      marginBps: 0,
    },
  }),
});
const ownKey = withOrganizationAzureOpenAICredential(billed, "azure-org-key", {
  endpoint: "https://contoso.openai.azure.com/openai/v1",
  models: [{ upstreamModelId: "gpt-6.1-sol" }],
});

/** One attempt's response: every attempt starts with fresh in-memory state. */
async function respond(
  turn: Awaited<ReturnType<typeof claimedTurn>>,
  route: { settings: Settings; model: string; externallyBilled: boolean },
  response: { id: string; inputTokens: number; outputTokens: number; searches?: number },
) {
  const { inputTokens, outputTokens } = response;
  return await processModelResponseTerminalEvent({
    ...turn,
    ...route,
    turnAttemptId: turn.attemptId,
    dispatchId: turn.attemptId,
    event: new RunRawModelStreamEvent({
      type: "response_done",
      response: {
        id: response.id,
        output: [],
        usage: {
          requests: 1,
          inputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens,
        },
        ...(response.searches
          ? { providerData: { anthropic: { webSearchRequests: response.searches } } }
          : {}),
      },
    } as StreamEvent),
    state: createModelResponseEventState(),
    emittedSourceKeys: new Set<string>(),
    db: client.db,
    observability: createObservability(route.settings, { component: "worker" }),
    provider: "openai",
    providerApi: "responses" as const,
    metricProvider: "openai",
    renewLease: async () => {},
    leaseLost: () => false,
    leaseLostMessage: "fixture lease lost",
    processingResidency: modelCallProcessingResidency(null),
    setLastInputTokens: async () => {},
    contextSummary: () => ({ v: 1 as const, windowTokens: null, compactAtTokens: null, parts: [] }),
  });
}

async function debits(turnId: string) {
  const rows = await shared.admin<Array<{ type: string; amount: string }>>`
    SELECT type, amount_micros::text AS amount FROM credit_ledger_entries
    WHERE source_id LIKE ${`${turnId}:%`} ORDER BY created_at`;
  return rows.map((row) => [row.type, Number(row.amount)]);
}

const routes = [
  {
    name: "credits",
    route: { settings: billed, model: CREDIT_MODEL, externallyBilled: false },
    type: "model_usage_debit",
  },
  {
    name: "the own-key fee",
    route: { settings: ownKey, model: OWN_KEY_MODEL, externallyBilled: true },
    type: "byok_platform_fee",
  },
];

for (const { name, route, type } of routes) {
  test(`a response id repeated by a later attempt keeps the first charge (${name})`, async () => {
    const turn = await claimedTurn();
    const first = { id: "resp_repeated", inputTokens: 100_000, outputTokens: 1_000 };
    expect(await respond(turn, route, first)).toMatchObject({ authoritative: true });
    const charged = await debits(turn.turnId);
    expect(charged).toEqual([[type, expect.any(Number)]]);
    expect(charged[0]![1]).toBeLessThan(0);

    // The same response settled again, then a different one under its id.
    expect(await respond(turn, route, first)).toMatchObject({ status: "processed" });
    expect(
      await respond(turn, route, { ...first, inputTokens: 120_000, outputTokens: 5_000 }),
    ).toMatchObject({ status: "processed", authoritative: false });
    expect(await debits(turn.turnId)).toEqual(charged);

    // The same two cases from a later attempt of the turn.
    const second = await recoveredAttempt(turn);
    expect(await respond(second, route, first)).toMatchObject({ status: "processed" });
    const third = await recoveredAttempt(second);
    expect(
      await respond(third, route, { ...first, inputTokens: 120_000, outputTokens: 5_000 }),
    ).toMatchObject({ status: "processed", authoritative: false });
    expect(await debits(turn.turnId)).toEqual(charged);
    const events = await shared.admin<Array<{ attempt: string }>>`
      SELECT DISTINCT turn_attempt_id::text AS attempt FROM usage_events
      WHERE source_resource_id = ${`${turn.turnId}:resp_repeated`}`;
    expect(events.map((row) => row.attempt)).toEqual([turn.attemptId]);
    // Only the attempt may differ: another session's turn can't take the event over.
    const other = await claimedSession(turn);
    await expect(
      recordUsageEvent(client.db, {
        accountId: other.accountId,
        workspaceId: other.workspaceId,
        sessionId: other.sessionId,
        turnId: other.turnId,
        turnAttemptId: other.attemptId,
        eventType: "model.cost",
        quantity: 1,
        unit: "usd_micros",
        idempotencyKey: `usage:model.cost:${turn.turnId}:resp_repeated`,
        keepFirstAttempt: true,
      }),
    ).rejects.toThrow("idempotency key resolved to a different");

    // A response with its own id is charged as usual.
    await respond(third, route, { ...first, id: "resp_other" });
    expect(await debits(turn.turnId)).toEqual([...charged, ...charged]);
  });
}

test("hosted web searches of a repeated response id are charged once across attempts", async () => {
  const turn = await claimedTurn();
  const route = routes[0]!.route;
  const first = { id: "resp_search", inputTokens: 1_000, outputTokens: 100, searches: 2 };
  const searchDebits = async () => {
    const rows = await shared.admin<Array<{ amount: string }>>`
      SELECT amount_micros::text AS amount FROM credit_ledger_entries
      WHERE source_id LIKE ${`hosted:${turn.turnId}:%`}`;
    return rows.map((row) => Number(row.amount));
  };
  await respond(turn, route, first);
  expect(await searchDebits()).toEqual([-21_000]);
  const second = await recoveredAttempt(turn);
  await respond(second, route, first);
  const third = await recoveredAttempt(second);
  await respond(third, route, { ...first, searches: 3 });
  expect(await searchDebits()).toEqual([-21_000]);
  await respond(third, route, { ...first, id: "resp_other" });
  expect(await searchDebits()).toEqual([-21_000, -21_000]);
});
