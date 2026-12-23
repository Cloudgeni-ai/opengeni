import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { modelCallProcessingResidency } from "@opengeni/contracts";
import { createDb } from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { recordUnsuccessfulModelResponseUsage } from "../src/activities/agent-turn/model-usage/metrics";

// The provider bills the tokens a failed or incomplete response reports, but
// the request fails before the response's usage reaches the turn. Each such
// response leaves one call fact marked with how it ended, charges nothing, and
// is never recorded twice; a retry is a new response with its own fact.

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
const fixtureAccounts: string[] = [];
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("unsuccessful-response-usage");
  if (!acquired) throw new Error("Unsuccessful response usage verification requires PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 4 });
}, 900_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);
afterEach(async () => {
  for (const accountId of fixtureAccounts.splice(0)) {
    await shared.admin`DELETE FROM managed_accounts WHERE id=${accountId}`;
  }
});

async function workspace() {
  const accountId = crypto.randomUUID(),
    workspaceId = crypto.randomUUID();
  fixtureAccounts.push(accountId);
  await shared.admin`INSERT INTO managed_accounts(id,name) VALUES(${accountId},'Usage account')`;
  await shared.admin`INSERT INTO workspaces(id,account_id,name) VALUES(${workspaceId},${accountId},'Usage workspace')`;
  await shared.admin`INSERT INTO workspace_inference_controls(account_id, workspace_id)
    VALUES (${accountId}, ${workspaceId})`;
  return { accountId, workspaceId };
}

async function session(scope: { accountId: string; workspaceId: string }) {
  const sessionId = crypto.randomUUID();
  await shared.admin.begin(async (tx) => {
    // The session triggers run as the row-security-bound owner.
    await tx`SELECT set_config('opengeni.account_id', ${scope.accountId}, true),
      set_config('opengeni.workspace_id', ${scope.workspaceId}, true)`;
    await tx`
      INSERT INTO sessions(id, account_id, workspace_id, initial_message, model,
        reasoning_effort, latency_mode, sandbox_backend, sandbox_group_id, tool_policy,
        root_session_id, status, created_by_kind, created_by_subject_id)
      VALUES (${sessionId}, ${scope.accountId}, ${scope.workspaceId}, 'unsuccessful usage',
        'fixture-model', 'medium', 'standard', 'none', ${sessionId},
        ${tx.json({ mode: "explicit", inheritedFromSessionId: null })}, ${sessionId},
        'idle', 'subject', 'user:unsuccessful-usage')`;
  });
  return { sessionId, turnId: crypto.randomUUID() };
}

const settings = testSettings({
  billingMode: "stripe",
  usageLimitsMode: "managed",
  modelPricingJson: JSON.stringify({
    "fixture-model": {
      inputMicrosPerMillionTokens: 4_000_000,
      cachedInputMicrosPerMillionTokens: 400_000,
      outputMicrosPerMillionTokens: 20_000_000,
      marginBps: 500,
    },
  }),
});

const usage = {
  input_tokens: 1200,
  input_tokens_details: { cached_tokens: 1000 },
  output_tokens: 40,
  output_tokens_details: { reasoning_tokens: 30 },
  total_tokens: 1240,
};

function record(
  scope: { accountId: string; workspaceId: string },
  turn: { sessionId: string; turnId: string },
  report: Parameters<typeof recordUnsuccessfulModelResponseUsage>[0]["report"],
  unreportedUsage?: Parameters<typeof recordUnsuccessfulModelResponseUsage>[0]["unreportedUsage"],
) {
  return recordUnsuccessfulModelResponseUsage({
    report,
    ...(unreportedUsage ? { unreportedUsage } : {}),
    settings,
    db: client.db,
    observability: {
      warn: (message: string) => {
        throw new Error(`unexpected warning: ${message}`);
      },
    } as never,
    ...scope,
    ...turn,
    turnAttemptId: crypto.randomUUID(),
    dispatchId: null,
    provider: "openai",
    providerApi: "responses",
    model: "fixture-model",
    externallyBilled: false,
    chargesOpenGeniCredits: true,
    processingResidency: modelCallProcessingResidency(null),
  });
}

test("a failed response's reported usage is recorded once, marked, and never charged", async () => {
  const scope = await workspace();
  const turn = await session(scope);
  const failed = { status: "failed" as const, response: { id: "resp_failed", usage } };
  expect(await record(scope, turn, failed)).toBe(true);
  // The same response reported again (a replayed stream) is the same call.
  expect(await record(scope, turn, failed)).toBe(true);
  // The retry is a new provider response, recorded on its own.
  expect(
    await record(scope, turn, {
      status: "incomplete",
      response: { id: "resp_retry", status: "incomplete", usage },
    }),
  ).toBe(true);
  // A terminal without usage has nothing to record.
  expect(await record(scope, turn, { status: "failed", response: { id: "resp_none" } })).toBe(
    false,
  );

  const facts = await shared.admin<
    Array<{
      source_key: string;
      response_status: string | null;
      input_tokens: string;
      cached_tokens: string;
      output_tokens: string;
      reasoning_tokens: string;
      priced_cost_micros: string;
      estimated_provider_cost_micros: string | null;
      billing_path: string;
    }>
  >`SELECT source_key, response_status, input_tokens, cached_tokens, output_tokens,
       reasoning_tokens, priced_cost_micros, estimated_provider_cost_micros, billing_path
     FROM model_call_facts WHERE workspace_id=${scope.workspaceId} ORDER BY source_key`;
  expect(
    facts.map((fact) => ({
      sourceKey: fact.source_key,
      responseStatus: fact.response_status,
      inputTokens: Number(fact.input_tokens),
      cachedTokens: Number(fact.cached_tokens),
      outputTokens: Number(fact.output_tokens),
      reasoningTokens: Number(fact.reasoning_tokens),
      pricedCostMicros: Number(fact.priced_cost_micros),
      billingPath: fact.billing_path,
    })),
  ).toEqual(
    ["resp_failed", "resp_retry"].map((sourceKey) => ({
      sourceKey,
      responseStatus: sourceKey === "resp_failed" ? "failed" : "incomplete",
      inputTokens: 1200,
      cachedTokens: 1000,
      outputTokens: 40,
      reasoningTokens: 30,
      pricedCostMicros: 0,
      billingPath: "opengeni_credits",
    })),
  );
  // 200 uncached input at $4/M, 1000 cached at $0.40/M and 40 output at $20/M.
  expect(facts.map((fact) => Number(fact.estimated_provider_cost_micros))).toEqual([2_000, 2_000]);
  const [ledger] = await shared.admin<Array<{ count: string }>>`
    SELECT count(*)::text AS count FROM credit_ledger_entries WHERE account_id=${scope.accountId}`;
  const [events] = await shared.admin<Array<{ count: string }>>`
    SELECT count(*)::text AS count FROM usage_events WHERE account_id=${scope.accountId}`;
  expect({ ledger: Number(ledger!.count), events: Number(events!.count) }).toEqual({
    ledger: 0,
    events: 0,
  });
});

test("an interrupted response records an estimate of what the provider bills, marked as estimated", async () => {
  const scope = await workspace();
  const turn = await session(scope);
  const interrupted = {
    status: "interrupted" as const,
    responseId: "resp_cancelled",
    streamedText: "Half of an answer that the cancellation cut",
  };
  // Nothing known about the request (no local estimate, no earlier call):
  // nothing to record rather than a made-up count.
  expect(
    await record(scope, turn, interrupted, {
      calibration: { lastInputTokens: null, partsScale: null },
      contextParts: null,
    }),
  ).toBe(false);
  // The run's previous call reported 1,200 tokens for a request estimated
  // locally at 1,000; this one is estimated at 1,100.
  expect(
    await record(scope, turn, interrupted, {
      calibration: { lastInputTokens: 1_200, partsScale: 1.2 },
      contextParts: [900, 200],
    }),
  ).toBe(true);
  // Recorded again (a repeated report) it is the same call.
  expect(
    await record(scope, turn, interrupted, {
      calibration: { lastInputTokens: 1_200, partsScale: 1.2 },
      contextParts: [900, 200],
    }),
  ).toBe(true);
  const facts = await shared.admin<
    Array<{
      source_key: string;
      response_status: string | null;
      usage_estimated: boolean | null;
      input_tokens: string;
      cached_tokens: string;
      output_tokens: string;
      priced_cost_micros: string;
    }>
  >`SELECT source_key, response_status, usage_estimated, input_tokens, cached_tokens,
       output_tokens, priced_cost_micros
     FROM model_call_facts WHERE workspace_id=${scope.workspaceId}`;
  expect(facts).toHaveLength(1);
  expect(facts[0]).toMatchObject({
    source_key: "resp_cancelled",
    response_status: "interrupted",
    usage_estimated: true,
    input_tokens: "1320",
    cached_tokens: "1200",
    priced_cost_micros: "0",
  });
  expect(Number(facts[0]!.output_tokens)).toBeGreaterThan(0);
  const [ledger] = await shared.admin<Array<{ count: string }>>`
    SELECT count(*)::text AS count FROM credit_ledger_entries WHERE account_id=${scope.accountId}`;
  expect(Number(ledger!.count)).toBe(0);
});

test("an interrupted response keeps the input the provider reported and adds its streamed output", async () => {
  const scope = await workspace();
  const turn = await session(scope);
  const entry = (inputTokens: number, outputTokens: number) => ({
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    inputTokensDetails: { cached_tokens: 1_000 },
  });
  const base = { status: "interrupted" as const, responseId: "msg_1" };
  const response = {
    id: "msg_1",
    usage: {
      ...entry(3_000, 41),
      inputTokensDetails: { cached_tokens: 2_000 },
      requestUsageEntries: [entry(1_400, 40), entry(1_600, 1)],
    },
  };
  const calibration = {
    calibration: { lastInputTokens: 9_999, partsScale: 3 },
    contextParts: [9_999],
  };
  expect(
    await record(scope, turn, { ...base, streamedText: "", response }, calibration),
  ).toBe(true);
  expect(
    await record(
      scope,
      turn,
      {
        ...base,
        responseId: "msg_2",
        streamedText: "Half of an answer that the cancellation cut",
        response: { ...response, id: "msg_2" },
      },
      calibration,
    ),
  ).toBe(true);
  const [exact, estimated] = await shared.admin<
    Array<{
      source_key: string;
      usage_estimated: boolean;
      input_tokens: string;
      cached_tokens: string;
      output_tokens: string;
      priced_cost_micros: string;
      estimated_provider_cost_micros: string;
    }>
  >`SELECT source_key, usage_estimated, input_tokens, cached_tokens, output_tokens,
       priced_cost_micros, estimated_provider_cost_micros
     FROM model_call_facts WHERE workspace_id=${scope.workspaceId} ORDER BY source_key`;
  expect(exact).toMatchObject({
    source_key: "msg_1",
    usage_estimated: true,
    input_tokens: "3000",
    cached_tokens: "2000",
    output_tokens: "41",
    priced_cost_micros: "0",
  });
  const added = Number(estimated!.output_tokens) - 41;
  expect(added).toBeGreaterThan(0);
  expect(estimated).toMatchObject({ source_key: "msg_2", input_tokens: "3000" });
  // The added output is priced too, at $20/M.
  expect(
    Number(estimated!.estimated_provider_cost_micros) -
      Number(exact!.estimated_provider_cost_micros),
  ).toBe(added * 20);
});
