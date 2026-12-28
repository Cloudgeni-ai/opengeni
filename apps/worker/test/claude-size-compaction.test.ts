import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  appendSessionEventsForTurnAttempt,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  getActiveSessionHistoryItems,
  getSessionTurn,
  requestSessionCompaction,
  withWorkspaceRls,
  noteHistoryImages,
  readActiveSessionHistory,
  recordStartedContextCompaction,
  requestSessionTurnRecovery,
  markSessionAttemptQuiesced,
} from "@opengeni/db";
import * as schema from "@opengeni/db/schema";
import { eq } from "drizzle-orm";
import {
  AnthropicSizeRecoveryExhaustedError,
  CompactionProviderResponseError,
  compactionProviderFailureDiagnostics,
} from "@opengeni/runtime";
import { APIError } from "openai";
import { agentRunFailurePayload } from "../src/activities/agent-turn/errors/failure-payload";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import {
  maybeCompactContext,
  type CompactionSummarizer,
} from "../src/activities/context-compaction";
import { buildCompactionPromptInput } from "@opengeni/runtime";
import {
  historyImageOmission,
  omitOlderHistoryImages,
} from "../src/activities/retained-screenshots/history-omission";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("claude-byte-compaction");
  if (!acquired) throw new Error("PostgreSQL is required");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

const size = {
  requestBytes: 16_000,
  limitBytes: 24_000_000,
  imageCount: 1,
  imageBase64Bytes: 4000,
  systemBytes: 1,
  toolsBytes: 1,
};
async function fixture() {
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Byte recovery",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Byte recovery",
    subjectId: "synthetic-byte-owner",
  });
  const grant = access.workspaceGrants[0]!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    initialMessage: "",
    resources: [],
    metadata: {},
    model: "scripted",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  const suffix = [
    {
      type: "reasoning",
      providerData: {
        anthropic: {
          block: { type: "thinking", thinking: "inspect", signature: "signed-fixture" },
        },
      },
    },
    { type: "function_call", callId: "read-image", name: "inspect", arguments: "{}" },
    { type: "function_call_result", callId: "read-image", output: "unread image ".repeat(400) },
  ];
  const items = [
    { type: "message", role: "user", content: "Keep all completed work" },
    { type: "message", role: "assistant", content: "completed evidence ".repeat(300) },
    { type: "message", role: "user", content: "Inspect the next image" },
    ...suffix,
  ];
  await withWorkspaceRls(client.db, grant.workspaceId, async (db) => {
    await db.insert(schema.sessionHistoryItems).values(
      items.map((item, position) => ({
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: session.id,
        item,
        position,
      })),
    );
  });
  await requestSessionCompaction(client.db, grant.workspaceId, session.id);
  const attemptId = crypto.randomUUID();
  const workflowRunId = crypto.randomUUID();
  const dispatchId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId,
    attemptId,
    dispatchId,
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error("Expected a claimed compaction");
  return {
    claimedTurn: claimed.turn,
    workflowRunId,
    dispatchId,
    grant,
    session,
    items,
    suffix,
    scope: {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: session.id,
      turnId: claimed.turn.id,
      attemptId,
      executionGeneration: claimed.turn.executionGeneration,
    },
  };
}

test("byte recovery checkpoints the fitting prefix and retains the complete latest signed tool batch", async () => {
  const { scope, suffix, items } = await fixture();
  let calls = 0;
  const summarize: CompactionSummarizer = async (_settings, input) => {
    calls++;
    expect(JSON.stringify(input)).not.toContain("signed-fixture");
    expect(JSON.stringify(input)).not.toContain("unread image");
    expect(JSON.stringify(input)).toContain("completed evidence");
    return "The earlier evidence was inspected. Keep the next complete tool batch and do not repeat completed work.";
  };
  summarize.measureInputBytes = async (_settings, input) =>
    Buffer.byteLength(JSON.stringify(input));
  const options = {
    force: true,
    trigger: "overflow" as const,
    requestSizeRecovery: { maxBytes: 8000, size },
  };
  const result = await maybeCompactContext(
    client.db,
    testSettings(),
    scope,
    null,
    summarize,
    options,
  );
  expect(result.compacted).toBe(true);
  expect(calls).toBe(1);
  const active = (
    await getActiveSessionHistoryItems(client.db, scope.workspaceId, scope.sessionId)
  ).map((row) => row.item);
  expect(active.slice(-suffix.length)).toEqual(suffix);
  expect(items.slice(-suffix.length)).toEqual(suffix);
  expect(
    (await getSessionTurn(client.db, scope.workspaceId, scope.turnId))!.metadata
      .claudeRequestSizeRecoveryUsed,
  ).toBe(true);
  await expect(
    maybeCompactContext(client.db, testSettings(), scope, null, summarize, options),
  ).rejects.toThrow("too large after making room, and the model has not answered since");
  expect(calls).toBe(1);
  expect(
    (await getActiveSessionHistoryItems(client.db, scope.workspaceId, scope.sessionId)).map(
      (row) => row.item,
    ),
  ).toEqual(active);
}, 60_000);

test("failed summaries retain history, consume recovery once, and stale attempts cannot consume it", async () => {
  const { scope, items } = await fixture();
  const fenced = await recordStartedContextCompaction(client.db, {
    ...scope,
    expectedExecutionGeneration: scope.executionGeneration,
    expectedAttemptId: crypto.randomUUID(),
    trigger: "overflow",
    requestSizeRecovery: size,
  });
  expect(fenced.recorded).toBe(false);
  expect(
    (await getSessionTurn(client.db, scope.workspaceId, scope.turnId))!.metadata
      .claudeRequestSizeRecoveryUsed,
  ).toBeUndefined();
  const summarize: CompactionSummarizer = async () => {
    throw new Error("synthetic checkpoint failure");
  };
  summarize.measureInputBytes = async (_settings, input) =>
    Buffer.byteLength(JSON.stringify(input));
  await expect(
    maybeCompactContext(client.db, testSettings(), scope, null, summarize, {
      force: true,
      trigger: "overflow",
      requestSizeRecovery: { maxBytes: 8000, size },
    }),
  ).rejects.toThrow("synthetic checkpoint failure");
  expect(
    (await getActiveSessionHistoryItems(client.db, scope.workspaceId, scope.sessionId)).map(
      (row) => row.item,
    ),
  ).toEqual(items);
  expect(
    (await getSessionTurn(client.db, scope.workspaceId, scope.turnId))!.metadata
      .claudeRequestSizeRecoveryUsed,
  ).toBe(true);
}, 60_000);

test("a recovered attempt cannot spend a second byte recovery and exposes a terminal reason", async () => {
  const { scope, items, claimedTurn, workflowRunId, dispatchId } = await fixture();
  expect(
    (
      await recordStartedContextCompaction(client.db, {
        ...scope,
        expectedExecutionGeneration: scope.executionGeneration,
        expectedAttemptId: scope.attemptId,
        trigger: "overflow",
        requestSizeRecovery: size,
      })
    ).recorded,
  ).toBe(true);
  const nextAttempt = crypto.randomUUID();
  expect(
    await requestSessionTurnRecovery(client.db, scope.workspaceId, {
      sessionId: scope.sessionId,
      turnId: scope.turnId,
      attemptId: scope.attemptId,
      triggerEventId: claimedTurn.triggerEventId,
      reason: "worker_shutdown",
    }),
  ).toMatchObject({ action: "recovering" });
  await markSessionAttemptQuiesced(client.db, {
    ...scope,
    temporalWorkflowId: `session-${scope.sessionId}`,
    temporalWorkflowRunId: workflowRunId,
    temporalActivityId: dispatchId,
  });
  const claimed = await claimSessionWorkForAttempt(client.db, scope.workspaceId, {
    sessionId: scope.sessionId,
    workflowId: `session-${scope.sessionId}`,
    workflowRunId: crypto.randomUUID(),
    attemptId: nextAttempt,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  expect(claimed.action).toBe("claimed");
  if (claimed.action !== "claimed") throw new Error("Recovery was not claimed");
  expect(claimed.turn.id).toBe(scope.turnId);
  const restarted = {
    ...scope,
    attemptId: nextAttempt,
    executionGeneration: claimed.turn.executionGeneration,
  };
  const started = await recordStartedContextCompaction(client.db, {
    ...restarted,
    expectedExecutionGeneration: restarted.executionGeneration,
    expectedAttemptId: nextAttempt,
    trigger: "overflow",
    requestSizeRecovery: size,
  });
  expect(started).toEqual({ recorded: false, reason: "request_size_recovery_exhausted" });
  expect(
    (await getActiveSessionHistoryItems(client.db, scope.workspaceId, scope.sessionId)).map(
      (row) => row.item,
    ),
  ).toEqual(items);
  expect(agentRunFailurePayload(new AnthropicSizeRecoveryExhaustedError())).toMatchObject({
    code: "anthropic_request_size_recovery_exhausted",
    retryable: false,
  });
}, 60_000);

/** A request of the turn that ended; only subscription turns say whether it had output. */
async function modelRequest(
  scope: Awaited<ReturnType<typeof fixture>>["scope"],
  payload: Record<string, unknown>,
) {
  const appended = await appendSessionEventsForTurnAttempt(
    client.db,
    scope.workspaceId,
    scope.sessionId,
    scope.turnId,
    scope.executionGeneration,
    scope.attemptId,
    [{ type: "agent.model.request", payload }],
  );
  expect(appended).toMatchObject({ accepted: true });
}

test("each answer of the model allows one more size checkpoint in the same turn", async () => {
  const { scope } = await fixture();
  const start = async () =>
    await recordStartedContextCompaction(client.db, {
      ...scope,
      expectedExecutionGeneration: scope.executionGeneration,
      expectedAttemptId: scope.attemptId,
      trigger: "overflow",
      requestSizeRecovery: size,
    });
  const exhausted = { recorded: false, reason: "request_size_recovery_exhausted" };
  expect((await start()).recorded).toBe(true);
  expect(await start()).toEqual(exhausted);
  // A request that started, failed or came back empty is no progress.
  await modelRequest(scope, { phase: "started" });
  await modelRequest(scope, { phase: "failed" });
  await modelRequest(scope, { phase: "completed", meaningfulOutput: false });
  expect(await start()).toEqual(exhausted);
  // An API-key turn doesn't record whether the answer had output.
  await modelRequest(scope, { phase: "completed" });
  expect((await start()).recorded).toBe(true);
  expect(await start()).toEqual(exhausted);
  await modelRequest(scope, { phase: "completed", meaningfulOutput: true });
  expect((await start()).recorded).toBe(true);
  // An answer in another turn of the chat is no progress of this one.
  const otherTurn = crypto.randomUUID();
  await shared.admin`insert into session_turns select (jsonb_populate_record(t,
    jsonb_build_object('id', ${otherTurn}::text, 'position', t.position + 1,
      'trigger_event_id', gen_random_uuid(), 'active_attempt_id', null,
      'status', 'completed'))).* from session_turns t where t.id = ${scope.turnId}`;
  await shared.admin`insert into session_events (account_id, workspace_id, session_id, turn_id,
      sequence, type, turn_association, payload)
    select account_id, workspace_id, session_id, ${otherTurn}, last_sequence + 1,
      'agent.model.request', 'current', '{"phase":"completed"}'::jsonb
    from session_event_cursors where session_id = ${scope.sessionId}`;
  expect(await start()).toEqual(exhausted);
}, 60_000);

test("the history a checkpoint would install is measured with only its stored notes", async () => {
  const { scope } = await fixture();
  const image = { type: "input_image", image: "data:image/png;base64,AAAA" };
  const pictures = Array.from({ length: 25 }, (_, index) => [
    { type: "function_call", callId: `p-${index}`, name: "view_image", arguments: "{}" },
    { type: "function_call_result", callId: `p-${index}`, output: [image] },
  ]).flat();
  const added = [
    ...pictures.map((item) => ({ item, turnId: null })),
    ...[
      { type: "message", role: "user", content: "Compare the last ones" },
      { type: "function_call", callId: "last", name: "view_image", arguments: "{}" },
      { type: "function_call_result", callId: "last", output: [image, image, image, image] },
    ].map((item) => ({ item, turnId: scope.turnId })),
  ];
  await withWorkspaceRls(client.db, scope.workspaceId, async (db) => {
    await db.insert(schema.sessionHistoryItems).values(
      added.map(({ item, turnId }, index) => ({
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        sessionId: scope.sessionId,
        turnId,
        item,
        position: 100 + index,
      })),
    );
  });
  const stored = await readActiveSessionHistory(client.db, scope.workspaceId, scope.sessionId);
  expect(historyImageOmission(stored.items, scope.turnId).omit).toBe(20);
  const summary = "The earlier pictures were read.";
  const summarize: CompactionSummarizer = async () => summary;
  summarize.measureInputBytes = async (_settings, input) =>
    Buffer.byteLength(JSON.stringify(input));
  const replacements: unknown[] = [];
  const result = await maybeCompactContext(client.db, testSettings(), scope, null, summarize, {
    force: true,
    trigger: "overflow",
    requestSizeRecovery: { maxBytes: 1_000_000, size },
    materializeHistory: async (items, { historyImages }) => {
      const view = omitOlderHistoryImages(items, historyImages);
      if (JSON.stringify(items).includes(summary)) replacements.push(view.at(-1)!.output);
      else if (items.length > 50) expect(historyImages.omit).toBe(20);
      return view;
    },
  });
  expect(result.compacted).toBe(true);
  // The kept step's four pictures: the old count would hide the first.
  expect(replacements.length).toBeGreaterThan(0);
  for (const output of replacements) expect(output).toEqual([image, image, image, image]);
}, 60_000);

test("a trimmed checkpoint keeps the newest step, and its image notes, after a size refusal", async () => {
  const { scope, suffix } = await fixture();
  const stored = await readActiveSessionHistory(client.db, scope.workspaceId, scope.sessionId);
  const newest = stored.items.at(-1)!;
  expect(await noteHistoryImages(client.db, scope, "too_large", [newest.id])).toBe(1);
  // A second note, or one from an attempt that lost the turn, changes nothing.
  expect(await noteHistoryImages(client.db, scope, "older", [newest.id])).toBe(0);
  expect(
    await noteHistoryImages(client.db, { ...scope, attemptId: crypto.randomUUID() }, "older", [
      stored.items[0]!.id,
    ]),
  ).toBeNull();
  const summarize: CompactionSummarizer = async () => {
    const refusal = APIError.generate(
      400,
      { error: { type: "invalid_request_error", message: "refused" } },
      undefined,
      new Headers(),
    );
    throw new CompactionProviderResponseError(
      compactionProviderFailureDiagnostics(refusal),
      refusal,
    );
  };
  summarize.measureInputBytes = async (_settings, input) =>
    Buffer.byteLength(JSON.stringify(input));
  const result = await maybeCompactContext(client.db, testSettings(), scope, null, summarize, {
    force: true,
    trigger: "overflow",
    requestSizeRecovery: { maxBytes: 8000, size },
  });
  expect(result.compacted).toBe(true);
  expect(
    result.events.find((event) => event.type === "session.context.compacted")?.payload,
  ).toMatchObject({ implementation: "deterministic_trim" });
  const after = await readActiveSessionHistory(client.db, scope.workspaceId, scope.sessionId);
  expect(after.items.slice(-suffix.length).map((row) => row.item)).toEqual(suffix);
  expect(after.items.map((row) => row.imageNote ?? null)).toEqual([
    ...after.items.slice(1).map(() => null),
    "too_large",
  ]);
}, 60_000);

test("cancellation during summarization fences the replacement and keeps the source intact", async () => {
  const { scope, items } = await fixture();
  const summarize: CompactionSummarizer = async () => {
    await withWorkspaceRls(client.db, scope.workspaceId, async (db) => {
      await db
        .update(schema.sessionTurns)
        .set({ status: "cancelled" })
        .where(eq(schema.sessionTurns.id, scope.turnId));
    });
    return "A checkpoint that must never become active after cancellation.";
  };
  summarize.measureInputBytes = async (_settings, input) =>
    Buffer.byteLength(JSON.stringify(input));
  await expect(
    maybeCompactContext(client.db, testSettings(), scope, null, summarize, {
      force: true,
      trigger: "overflow",
      requestSizeRecovery: { maxBytes: 8000, size },
    }),
  ).rejects.toThrow("fenced");
  expect(
    (await getActiveSessionHistoryItems(client.db, scope.workspaceId, scope.sessionId)).map(
      (row) => row.item,
    ),
  ).toEqual(items);
}, 60_000);

// The ordinary request inserts request-local items (here a tool disclosure)
// that durable history does not hold. The checkpoint must send that exact
// request plus its prompt so it extends the previous request byte for byte.
const disclosure = {
  type: "message",
  role: "developer",
  content: "These tools are now available: inspect_more.",
};

test("the checkpoint sends the withheld ordinary request when it covers durable history", async () => {
  const { scope, items } = await fixture();
  const withheld = [...items.slice(0, 4), disclosure, ...items.slice(4)];
  const inputs: unknown[] = [];
  const summarize: CompactionSummarizer = async (_settings, input) => {
    inputs.push(input);
    return "Inspected the evidence; continue with the next image.";
  };
  summarize.measureInputBytes = async (_settings, input) =>
    Buffer.byteLength(JSON.stringify(input));
  let taken = 0;
  summarize.withheldWireHistory = () => {
    taken++;
    return withheld;
  };
  const result = await maybeCompactContext(client.db, testSettings(), scope, null, summarize, {
    force: true,
    trigger: "operator",
  });
  expect(result.compacted).toBe(true);
  expect(taken).toBe(1);
  expect(inputs).toEqual([buildCompactionPromptInput(withheld)]);
}, 60_000);

test("a withheld request that lacks durable items falls back to durable history", async () => {
  const { scope, items } = await fixture();
  // Missing the latest tool result: it was persisted after the request was prepared.
  const stale = [...items.slice(0, 4), disclosure, ...items.slice(4, -1)];
  const inputs: unknown[] = [];
  const summarize: CompactionSummarizer = async (_settings, input) => {
    inputs.push(input);
    return "Inspected the evidence; continue with the next image.";
  };
  summarize.measureInputBytes = async (_settings, input) =>
    Buffer.byteLength(JSON.stringify(input));
  summarize.withheldWireHistory = () => stale;
  const result = await maybeCompactContext(client.db, testSettings(), scope, null, summarize, {
    force: true,
    trigger: "operator",
  });
  expect(result.compacted).toBe(true);
  expect(inputs).toHaveLength(1);
  expect(JSON.stringify(inputs[0])).not.toContain("inspect_more");
  expect(JSON.stringify(inputs[0])).toContain("Inspect the next image");
}, 60_000);

// The byte estimate can be a fifth or more off at the compaction threshold.
// The provider accepted the withheld history a moment ago, so the checkpoint
// sends it as is and only the provider decides that it no longer fits.
test("the withheld request is sent even when the byte estimate exceeds the budget", async () => {
  const { scope, items } = await fixture();
  const withheld = [...items.slice(0, 4), disclosure, ...items.slice(4)];
  const inputs: unknown[] = [];
  const summarize: CompactionSummarizer = async (_settings, input) => {
    inputs.push(input);
    return "Inspected the evidence; continue with the next image.";
  };
  summarize.measureInputBytes = async (_settings, input) =>
    Buffer.byteLength(JSON.stringify(input));
  summarize.withheldWireHistory = () => withheld;
  // About 3k estimated tokens against a budget under 2k.
  const result = await maybeCompactContext(
    client.db,
    testSettings({ contextWindowTokens: 2_500 }),
    scope,
    null,
    summarize,
    { force: true, trigger: "operator" },
  );
  expect(result.compacted).toBe(true);
  expect(inputs).toEqual([buildCompactionPromptInput(withheld)]);
}, 60_000);

test("a Responses checkpoint sends the withheld request with its encrypted reasoning", async () => {
  const { scope, items } = await fixture();
  const reasoning = {
    type: "reasoning",
    content: [],
    providerData: { encrypted_content: "opaque-reasoning-fixture" },
  };
  const withheld = [...items.slice(0, 3), reasoning, disclosure, ...items.slice(3)];
  const inputs: unknown[] = [];
  // A Responses summarizer has no byte sizer; the provider decides the fit.
  const summarize: CompactionSummarizer = async (_settings, input) => {
    inputs.push(input);
    return "Inspected the evidence; continue with the next image.";
  };
  summarize.withheldWireHistory = () => withheld;
  const result = await maybeCompactContext(client.db, testSettings(), scope, null, summarize, {
    force: true,
    trigger: "operator",
  });
  expect(result.compacted).toBe(true);
  expect(inputs).toEqual([buildCompactionPromptInput(withheld)]);
  expect(JSON.stringify(inputs[0])).toContain("opaque-reasoning-fixture");
}, 60_000);

test("a withheld request the provider refuses as too large falls back to durable history", async () => {
  const { scope, items } = await fixture();
  const withheld = [...items.slice(0, 4), disclosure, ...items.slice(4)];
  const inputs: unknown[] = [];
  const summarize: CompactionSummarizer = async (_settings, input) => {
    inputs.push(input);
    if (inputs.length === 1)
      throw Object.assign(new Error("Claude context window exceeded"), {
        code: "context_length_exceeded",
      });
    return "Inspected the evidence; continue with the next image.";
  };
  summarize.measureInputBytes = async (_settings, input) =>
    Buffer.byteLength(JSON.stringify(input));
  summarize.withheldWireHistory = () => withheld;
  const result = await maybeCompactContext(client.db, testSettings(), scope, null, summarize, {
    force: true,
    trigger: "operator",
  });
  expect(result.compacted).toBe(true);
  expect(inputs).toHaveLength(2);
  expect(inputs[0]).toEqual(buildCompactionPromptInput(withheld));
  expect(JSON.stringify(inputs[1])).not.toContain("inspect_more");
  expect(JSON.stringify(inputs[1])).toContain("Inspect the next image");
  expect(
    result.events.find((event) => event.type === "session.context.compacted")?.payload,
  ).toMatchObject({ compactionInputProviderCalls: 2 });
}, 60_000);
