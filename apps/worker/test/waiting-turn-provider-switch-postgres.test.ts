import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { withClaudeConnectionCatalog } from "@opengeni/config";
import type { TurnExecutionPolicyV1 } from "@opengeni/contracts";
import {
  armSubscriptionCoreCapacityWait,
  createSession,
  encryptEnvironmentValue,
  initializeSessionStartAtomically,
  listSessionEvents,
  readSubscriptionCoreTurnIdentity,
  setSessionModelInTransaction,
  subscriptionCoreProvider,
  subscriptionCoreRequests,
  subscriptionCoreTurns,
  withSessionRlsActorContext,
  withWorkspaceSessionActivityRls,
} from "@opengeni/db";
import { createProductionAgentRuntime } from "@opengeni/runtime";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { acceptedPolicy } from "../../../packages/contracts/test/fixtures/turn-serving-policy";
import { failoverFixture } from "../../../packages/db/test/helpers/subscription-core-failover-fixture";
import { createActivityTestHarness } from "../src/activities";
import { servingPolicyForSelection } from "../src/activities/agent-turn/subscription-serving-claim";

// A turn that waits for Codex capacity and is switched to Claude, through the
// production worker, request custody and PostgreSQL. Its history is too long
// for one more request, so its first Claude request is the summary. Only
// Claude's HTTP endpoint is scripted, and no request leaves the process.

const enabled = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const key = Buffer.alloc(32, 61);
const CODEX = subscriptionCoreProvider("codex");
const CLAUDE = subscriptionCoreProvider("claude");
const CODEX_MODEL = "codex/switch-fixture";
const UPSTREAM = "claude-opus-4-6";
const CLAUDE_MODEL = `organization-claude-subscription/${UPSTREAM}`;
const SUMMARY = "Earlier work: the first half of the list is done.";
const settings = testSettings({
  environmentsEncryptionKey: key.toString("base64"),
  claudeSubscriptionEnabled: true,
  codexSubscriptionEnabled: true,
  sandboxBackend: "none",
});
const catalog = withClaudeConnectionCatalog(settings, {
  claude_subscription: { active: true, models: [{ upstreamModelId: UPSTREAM }] },
});

let shared: SharedTestDatabase;
let fixture: ReturnType<typeof failoverFixture>;
let restoreFetch: (() => void) | undefined;
beforeAll(async () => {
  if (!enabled) return;
  const acquired = await acquireSharedTestDatabase("waiting-turn-provider-switch");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  shared = acquired;
  fixture = failoverFixture(
    shared,
    [CODEX, CLAUDE],
    [
      {
        id: CODEX_MODEL,
        provider: "codex",
        upstreamModelId: "switch-fixture",
        reasoningLevels: ["medium"],
      },
    ],
  );
}, 180_000);
afterEach(() => {
  restoreFetch?.();
  restoreFetch = undefined;
});
afterAll(async () => {
  await fixture?.client.close();
  await shared?.release();
}, 180_000);

type Org = Awaited<ReturnType<ReturnType<typeof failoverFixture>["organization"]>>;
type Work = Awaited<ReturnType<ReturnType<typeof failoverFixture>["turn"]>>;

async function connections(org: Org) {
  const codex = await fixture.connection(org, CODEX);
  const claude = await fixture.connection(org, CLAUDE);
  const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
  const credential = CLAUDE.adapter.credential.encode({
    version: 1,
    token: "sk-ant-oat01-fixture",
    identity: { accountUuid: crypto.randomUUID(), deviceId: "a".repeat(64) },
    oauth: { refreshToken: "refresh-fixture", expiresAt, scopes: ["user:inference"] },
  });
  await shared.admin`update subscription_connections
    set credential_encrypted = ${encryptEnvironmentValue(key, credential)},
      expires_at = ${expiresAt}::timestamptz, last_refresh_at = now()
    where id = ${claude}::uuid`;
  await shared.admin`insert into organization_model_provider_custom_models(
      account_id, provider_kind, upstream_model_id, create_operation_id, create_request_hash,
      created_by_subject_id)
    values (${org.accountId}::uuid, 'claude_subscription', ${UPSTREAM},
      ${crypto.randomUUID()}::uuid, ${"a".repeat(64)}, ${org.subjectId})`;
  return { codex, claude };
}

/** A chat's first turn, claimed for Codex. */
async function codexTurn(org: Org): Promise<Work> {
  const { accountId, workspaceId, subjectId } = org;
  const session = await withSessionRlsActorContext({ subjectId }, () =>
    createSession(fixture.client.db, {
      accountId,
      workspaceId,
      subjectId,
      createdBy: { kind: "subject", subjectId },
      createdByContext: {},
      initialMessage: "Finish the list.",
      resources: [],
      tools: [],
      metadata: {},
      model: CODEX_MODEL,
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    }),
  );
  await initializeSessionStartAtomically(fixture.client.db, {
    accountId,
    workspaceId,
    sessionId: session.id,
    clientEventId: `initial:${session.id}`,
    reasoningEffortFallback: "medium",
    createdEventPayload: {},
    goal: null,
  });
  await shared.admin`update sessions set codex_compaction_mode = 'portable'
    where id = ${session.id}::uuid`;
  const attempt = await fixture.claim(workspaceId, session.id);
  const identity = await readSubscriptionCoreTurnIdentity(fixture.client.db, {
    accountId,
    workspaceId,
    sessionId: session.id,
    turnId: attempt.turnId,
  });
  if (!identity) throw new Error("Missing turn identity");
  return {
    identity,
    ...attempt,
    productModelId: CODEX_MODEL,
    reasoningLevel: "medium",
    leaseTtlMs: 60_000,
  } as unknown as Work;
}

/** One Codex request of this attempt, which ends as `outcome`. */
async function codexRequest(work: Work, connectionId: string, outcome: "refused" | "unknown") {
  expect(
    await subscriptionCoreTurns(CODEX).placeSubscriptionCoreTurn(fixture.client.db, work),
  ).toMatchObject({ kind: "run", connectionId });
  const lease = {
    connectionId,
    holderId: work.holderId,
    generation: work.executionGeneration,
  };
  const attempt = { attemptId: work.attemptId, executionGeneration: work.executionGeneration };
  const requests = subscriptionCoreRequests(CODEX);
  const reserved = await requests.reserveSubscriptionCoreRequest(
    fixture.client.db,
    work.identity,
    lease,
    { requestId: crypto.randomUUID(), transportAttempt: 1, ...attempt },
  );
  await requests.settleSubscriptionCoreRequest(fixture.client.db, work.identity, lease, {
    ...reserved,
    ...attempt,
    outcome,
  });
}

/** The attempt ends in a wait for Codex capacity, days away. */
async function waitForCapacity(work: Work) {
  await fixture.release(work);
  const armed = await armSubscriptionCoreCapacityWait(fixture.client.db, "codex", {
    ...work.identity,
    attemptId: work.attemptId,
    waitReason: "no_eligible_capacity",
    earliestResetAt: new Date(Date.now() + 4 * 86_400_000),
    failurePayload: { error: "No Codex subscription has capacity for this turn right now." },
  });
  expect(armed.action).toBe("waiting");
}

/** Earlier conversation, last measured above what one Claude request may hold. */
async function longHistory(work: Work) {
  const { accountId, workspaceId, sessionId } = work.identity;
  for (let index = 0; index < 20; index += 1) {
    const role = index % 2 === 0 ? "user" : "assistant";
    const text = `Step ${index}. ${"observed detail ".repeat(5_000)}`;
    const item = {
      type: "message",
      role,
      content: [{ type: role === "user" ? "input_text" : "output_text", text }],
      ...(role === "assistant" ? { status: "completed" } : {}),
    };
    await shared.admin`insert into session_history_items(
        account_id, workspace_id, session_id, position, item_ordered)
      values (${accountId}::uuid, ${workspaceId}::uuid, ${sessionId}::uuid,
        ${-100 + index}, ${shared.admin.json(item)}::jsonb)`;
  }
  await shared.admin`update sessions set last_input_tokens = 1_150_000
    where id = ${sessionId}::uuid`;
}

async function switchToClaude(work: Work, org: Org) {
  const { accountId, workspaceId, sessionId, turnId } = work.identity;
  const executionPolicy: TurnExecutionPolicyV1 = servingPolicyForSelection(
    catalog,
    acceptedPolicy,
    CLAUDE_MODEL,
    "medium",
  );
  const switched = await withWorkspaceSessionActivityRls(fixture.client.db, workspaceId, (db) =>
    db.transaction((tx) =>
      setSessionModelInTransaction(tx as unknown as typeof db, {
        accountId,
        workspaceId,
        sessionId,
        actor: { type: "human", subjectId: org.subjectId },
        operationKey: crypto.randomUUID(),
        model: CLAUDE_MODEL,
        reasoningEffort: "medium",
        capacityRelease: { turnId, executionPolicy },
      }),
    ),
  );
  expect(switched.releasedCapacityWaitTurnId).toBe(turnId);
}

/** Answers Claude's Messages endpoint; every other address is refused. */
function scriptClaude() {
  const sent: Array<{ checkpoint: boolean; body: string }> = [];
  const local = globalThis.fetch;
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return local(input, init);
    if (url.hostname !== "api.anthropic.com" || !url.pathname.endsWith("/messages"))
      throw new Error(`unexpected request to ${url.origin}${url.pathname}`);
    const body = input instanceof Request ? await input.text() : String(init?.body);
    const checkpoint = !body.includes(SUMMARY);
    sent.push({ checkpoint, body });
    const events = [
      {
        type: "message_start",
        message: {
          id: `msg_${sent.length}`,
          type: "message",
          role: "assistant",
          content: [],
          usage: { input_tokens: 1_000, output_tokens: 1 },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: checkpoint ? SUMMARY : "The list is finished." },
      },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 10 },
      },
      { type: "message_stop" },
    ];
    return new Response(
      events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
  }) as typeof fetch);
  restoreFetch = () => spy.mockRestore();
  return sent;
}

async function runWorker(work: Work) {
  const { accountId, workspaceId, sessionId } = work.identity;
  const activities = createActivityTestHarness({
    settings: { ...settings, databaseUrl: shared.appUrl },
    db: fixture.client.db,
    bus: new MemoryEventBus(),
    runtime: { ...createProductionAgentRuntime({}), generateSessionTitle: undefined },
  });
  return await activities.runAgentTurn({
    accountId,
    workspaceId,
    sessionId,
    workflowId: `session-${sessionId}`,
    workflowRunId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
}

describe.skipIf(!enabled)("a turn waiting for Codex capacity that is switched to Claude", () => {
  for (const interrupted of [false, true])
    test(`shortens its history and finishes, ${interrupted ? "also after an interrupted Codex request" : "after a refused Codex request"}`, async () => {
      const org = await fixture.organization();
      const { codex } = await connections(org);
      let work = await codexTurn(org);
      const first = work;
      await longHistory(work);
      if (interrupted) {
        // The worker stopped during a response; the turn went on with Codex.
        await codexRequest(work, codex, "unknown");
        work = await fixture.recover(work);
      }
      await codexRequest(work, codex, "refused");
      await waitForCapacity(work);
      await switchToClaude(work, org);
      const sent = scriptClaude();

      const result = await runWorker(work);
      const events = await listSessionEvents(
        fixture.client.db,
        org.workspaceId,
        work.identity.sessionId,
        { after: 0, limit: 1_000 },
      );
      expect(
        events.filter((event) => event.type === "turn.failed").map((event) => event.payload),
      ).toEqual([]);
      expect(result).toMatchObject({ status: "idle" });
      const types = events.map((event) => event.type);
      expect(types).toContain("session.context.compacted");
      // The same turn, not a new one.
      expect(events.filter((event) => event.type === "turn.completed")).toMatchObject([
        { turnId: first.identity.turnId },
      ]);
      expect(sent.map((request) => request.checkpoint)).toEqual([true, false]);
      // The Codex requests keep the outcome they had.
      const requests = await shared.admin<{ provider: string; outcome: string }[]>`
        select provider, request_outcome as outcome from subscription_operation_leases
        where turn_id = ${first.identity.turnId}::uuid and operation_kind = 'model'
          and request_id is not null
        order by request_reserved_at`;
      expect(requests.map((row) => `${row.provider} ${row.outcome}`)).toEqual([
        ...(interrupted ? ["codex unknown"] : []),
        "codex refused",
        "claude response_received",
        "claude response_received",
      ]);
    }, 180_000);
});
