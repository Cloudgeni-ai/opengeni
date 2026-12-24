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
  const workspaceId = grant.workspaceId!;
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
  response: { id: string; inputTokens: number; outputTokens: number },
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

    // A response with its own id is charged as usual.
    await respond(turn, route, { ...first, id: "resp_other" });
    expect(await debits(turn.turnId)).toEqual([...charged, ...charged]);
  });
}
