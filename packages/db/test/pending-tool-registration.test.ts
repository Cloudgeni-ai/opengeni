import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import postgres from "postgres";
import { sql } from "drizzle-orm";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { DatabaseTransactionError } from "../src/persistence-errors";
import { readSessionHistoryToolIdentities } from "../src/session-history-tool-identities";
import { replyItemsAroundCall } from "../src/session-tool-call-reply";
import {
  closePendingSessionToolCallsInTransaction,
  historyCallId,
  historyItemType,
  TOOL_RESULT_TYPE_BY_CALL_TYPE,
} from "../src/session-tool-call-settlement";
import { lockTurnAttemptWriteFenceTx } from "../src/session-attempt-fence";
import {
  fromPostgresLosslessJson,
  toPostgresLosslessJson,
  LOSSLESS_JSON_STRING_PREFIX,
} from "../src/lossless-json";
import { withRlsContext } from "../src/database";
import {
  applySessionTurnSettlement,
  attachOpenSuffixToPendingToolCalls,
  listTurnOpenSuffixToolCalls,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  mutateSessionControlInTransaction,
  registerPendingSessionToolCall,
  updatePendingSessionToolCallReply,
  recordPendingSessionToolCallResult,
  submitHumanPromptInTransaction,
  withWorkspaceSubjectSessionActivityRls,
  mutateAndAppendSessionEventsForTurnAttempt,
  registerPendingSessionToolCallInTransaction,
  recordPendingSessionToolCallResultInTransaction,
  requestSessionTurnRecovery,
  getActiveSessionHistoryItems,
  appendSessionHistoryItems,
  appendSessionHistoryItemsInTransaction,
  clearDurablePendingSessionToolCallsInTransaction,
  type PendingSessionToolCallInput,
} from "../src/index";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  // Optional pre-migrated, disposable native fixture for Docker-less sandboxes.
  // CI uses the canonical shared pgvector fixture. Never accept a remote DB.
  const nativeAdmin = process.env.OPENGENI_PENDING_RECEIPT_TEST_ADMIN_URL;
  const nativeApp = process.env.OPENGENI_PENDING_RECEIPT_TEST_APP_URL;
  if (nativeAdmin || nativeApp) {
    if (!nativeAdmin || !nativeApp) throw new Error("Both native fixture URLs are required");
    const adminUrl = new URL(nativeAdmin);
    const appUrl = new URL(nativeApp);
    if (
      adminUrl.hostname !== "127.0.0.1" ||
      appUrl.hostname !== adminUrl.hostname ||
      appUrl.port !== adminUrl.port ||
      appUrl.pathname !== adminUrl.pathname ||
      !/^\/pending_receipt_test_[a-z0-9_]+$/.test(adminUrl.pathname) ||
      appUrl.username !== "opengeni_app"
    )
      throw new Error("Native fixture must be a dedicated loopback pending_receipt_test database");
    const admin = postgres(nativeAdmin, { max: 4 });
    shared = { admin, adminUrl: nativeAdmin, appUrl: nativeApp, release: () => admin.end() };
  } else {
    const acquired = await acquireSharedTestDatabase("pending-tool-registration");
    if (!acquired) throw new Error("Real PostgreSQL is required for receipt retry tests");
    shared = acquired;
  }
  client = createDb(shared.appUrl);
  await shared.admin.unsafe(`
    CREATE SEQUENCE pending_receipt_registration_attempt;
    CREATE SEQUENCE pending_receipt_registration_first_xid;
    CREATE SEQUENCE pending_receipt_registration_last_xid;
    CREATE TABLE pending_receipt_registration_fault (call_id text PRIMARY KEY, failures int NOT NULL, code text NOT NULL, delay_seconds double precision NOT NULL DEFAULT 0);
    CREATE FUNCTION pending_receipt_registration_fault() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
    DECLARE fault pending_receipt_registration_fault%ROWTYPE; attempt bigint;
    BEGIN
      SELECT * INTO fault FROM pending_receipt_registration_fault WHERE call_id = NEW.call_id;
      IF FOUND THEN
        attempt := nextval('pending_receipt_registration_attempt');
        IF attempt = 1 THEN
          PERFORM setval('pending_receipt_registration_first_xid', txid_current());
        END IF;
        PERFORM setval('pending_receipt_registration_last_xid', txid_current());
        IF attempt <= fault.failures THEN
          PERFORM pg_sleep(fault.delay_seconds);
          RAISE EXCEPTION USING ERRCODE = fault.code, MESSAGE = 'sensitive synthetic fixture detail';
        END IF;
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER pending_receipt_registration_fault BEFORE INSERT ON session_pending_tool_calls
      FOR EACH ROW EXECUTE FUNCTION pending_receipt_registration_fault();
  `);
}, 180_000);

afterAll(async () => {
  await client?.close();
  if (shared) {
    await shared.admin.unsafe(`
      DROP TRIGGER IF EXISTS pending_receipt_registration_fault ON session_pending_tool_calls;
      DROP FUNCTION IF EXISTS pending_receipt_registration_fault();
      DROP TABLE IF EXISTS pending_receipt_registration_fault;
      DROP SEQUENCE IF EXISTS pending_receipt_registration_attempt;
      DROP SEQUENCE IF EXISTS pending_receipt_registration_first_xid;
      DROP SEQUENCE IF EXISTS pending_receipt_registration_last_xid;
    `);
    await shared.release();
  }
}, 60_000);

async function fixture() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: suffix,
    accountName: "receipt",
    workspaceExternalSource: "test",
    workspaceExternalId: suffix,
    workspaceName: "receipt",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const workspaceId = grant.workspaceId;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId,
    initialMessage: "",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await withWorkspaceSubjectSessionActivityRls(client.db, workspaceId, grant.subjectId, (db) =>
    submitHumanPromptInTransaction(db, {
      accountId: grant.accountId,
      workspaceId,
      sessionId: session.id,
      subjectId: grant.subjectId,
      actor: { type: "human", subjectId: grant.subjectId },
      operationKey: crypto.randomUUID(),
      delivery: "send",
      text: "One effect only",
      resources: [],
      reasoningEffortFallback: "medium",
      source: "user",
    }),
  );
  const claim = await claimSessionWorkForAttempt(client.db, workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claim.action !== "claimed") throw new Error("Fixture turn not claimed");
  const callId = crypto.randomUUID();
  const input: PendingSessionToolCallInput = {
    accountId: grant.accountId,
    workspaceId,
    sessionId: session.id,
    turnId: claim.turn.id,
    executionGeneration: claim.turn.executionGeneration,
    attemptId: claim.turn.activeAttemptId!,
    callId,
    callType: "function_call",
    callItem: { type: "function_call", callId, name: "effect", arguments: '{"value":"a\\u0000b"}' },
  };
  return { input, grant, triggerEventId: claim.turn.triggerEventId };
}

async function inject(
  input: PendingSessionToolCallInput,
  failures: number,
  code: string,
  delay = 0,
) {
  await shared.admin`ALTER SEQUENCE pending_receipt_registration_attempt RESTART WITH 1`;
  await shared.admin`INSERT INTO pending_receipt_registration_fault (call_id, failures, code, delay_seconds)
    VALUES (${input.callId}, ${failures}, ${code}, ${delay})`;
}

async function attemptCount() {
  const [row] =
    await shared.admin`SELECT last_value, is_called FROM pending_receipt_registration_attempt`;
  return row!.is_called ? Number(row!.last_value) : 0;
}

async function receipts(input: PendingSessionToolCallInput) {
  return await shared.admin`SELECT * FROM session_pending_tool_calls WHERE turn_id = ${input.turnId}`;
}

/**
 * Clear completed receipts under the turn's write fence, counting the raw
 * history reads the proof makes and the rows they return.
 */
async function proofReads(input: PendingSessionToolCallInput, callIds: string[]) {
  return await withRlsContext(client.db, input, async (tx) => {
    const fence = await lockTurnAttemptWriteFenceTx(tx, { ...input, rowProjection: "event" });
    if (!fence.allowed) throw new Error("Fixture turn is fenced");
    let reads = 0;
    let rowsRead = 0;
    const counted = new Proxy(tx, {
      get(target, key, receiver) {
        if (key === "execute")
          return async (query: Parameters<typeof tx.execute>[0]) => {
            const result = await target.execute(query);
            reads += 1;
            rowsRead += (result as unknown as unknown[]).length;
            return result;
          };
        return Reflect.get(target, key, receiver);
      },
    });
    const { cleared } = await clearDurablePendingSessionToolCallsInTransaction(
      counted,
      { ...input, callIds },
      fence,
    );
    return { cleared, reads, rowsRead };
  });
}

async function checkpoint(
  input: PendingSessionToolCallInput,
  resultItem?: Record<string, unknown>,
  failAfterReceipt = false,
  db = client.db,
) {
  return await mutateAndAppendSessionEventsForTurnAttempt(
    db,
    input.workspaceId,
    input.sessionId,
    input.turnId,
    input.executionGeneration,
    input.attemptId,
    [
      {
        type: resultItem ? "agent.toolCall.output" : "agent.toolCall.created",
        payload: {
          id: input.callId,
          ...(resultItem
            ? { output: { exact: "event projection", extension: { nul: "a\0b" } } }
            : { name: "effect", arguments: "{}" }),
        },
      },
    ],
    {
      rowProjection: "event",
      mutate: async (tx, fence) => {
        if (!fence.allowed) return false;
        if (resultItem)
          await recordPendingSessionToolCallResultInTransaction(
            tx,
            {
              ...input,
              resultItem,
              eventOutput: { exact: "event projection", extension: { nul: "a\0b" } },
            },
            fence,
          );
        else await registerPendingSessionToolCallInTransaction(tx, input, fence);
        if (failAfterReceipt) throw new Error("synthetic checkpoint failure after receipt");
        return true;
      },
    },
  );
}

describe("atomic tool receipt and timeline checkpoints", () => {
  test("final tool result, event, history and receipt retirement commit or roll back together", async () => {
    const { input } = await fixture();
    await checkpoint(input);
    const resultItem = { type: "function_call_result", callId: input.callId, output: "done" };
    const commit = (fail: boolean) =>
      mutateAndAppendSessionEventsForTurnAttempt(
        client.db,
        input.workspaceId,
        input.sessionId,
        input.turnId,
        input.executionGeneration,
        input.attemptId,
        [{ type: "agent.toolCall.output", payload: { id: input.callId, output: "done" } }],
        {
          rowProjection: "event",
          mutate: async (tx, fence) => {
            if (!fence.allowed) return false;
            await recordPendingSessionToolCallResultInTransaction(
              tx,
              { ...input, resultItem, eventOutput: "done" },
              fence,
            );
            await appendSessionHistoryItemsInTransaction(
              tx,
              {
                ...input,
                expectedAttemptId: input.attemptId,
                expectedExecutionGeneration: input.executionGeneration,
                items: [
                  { position: 100, item: input.callItem },
                  { position: 101, item: resultItem },
                ],
                completedToolCallIds: [input.callId],
              },
              fence,
            );
            return true;
          },
          project: async () => {
            if (fail) throw new Error("after checkpoint insert");
          },
        },
      );
    await expect(commit(true)).rejects.toThrow("after checkpoint insert");
    const pending = await receipts(input);
    expect(pending).toHaveLength(1);
    expect(pending[0]!.result_item_ordered).toBeNull();
    expect(
      await shared.admin`select id from session_history_items where session_id = ${input.sessionId} and position >= 100`,
    ).toHaveLength(0);
    expect(
      await shared.admin`select id from session_events where session_id = ${input.sessionId} and type = 'agent.toolCall.output'`,
    ).toHaveLength(0);
    expect((await commit(false)).accepted).toBe(true);
    expect(await receipts(input)).toHaveLength(0);
    expect(
      await shared.admin`select id from session_history_items where session_id = ${input.sessionId} and position >= 100`,
    ).toHaveLength(2);
    expect(
      await shared.admin`select id from session_events where session_id = ${input.sessionId} and type = 'agent.toolCall.output'`,
    ).toHaveLength(1);
  });

  test("transaction-local receipt helpers reject an identity different from the held fence", async () => {
    const { input } = await fixture();
    await expect(
      mutateAndAppendSessionEventsForTurnAttempt(
        client.db,
        input.workspaceId,
        input.sessionId,
        input.turnId,
        input.executionGeneration,
        input.attemptId,
        [{ type: "agent.toolCall.created", payload: { id: input.callId } }],
        async (tx, fence) => {
          if (!fence.allowed) return false;
          await registerPendingSessionToolCallInTransaction(
            tx,
            { ...input, attemptId: crypto.randomUUID() },
            fence,
          );
          return true;
        },
      ),
    ).rejects.toThrow("Pending tool checkpoint does not match its locked attempt");
    expect(await receipts(input)).toHaveLength(0);
  });

  test("lost commit acknowledgement retains the exact pair without retrying", async () => {
    const { input } = await fixture();
    let attempts = 0;
    const uncertain = new Proxy(client.db, {
      get(target, key, receiver) {
        if (key === "transaction")
          return async (...args: Parameters<typeof target.transaction>) => {
            attempts++;
            await target.transaction(...args);
            throw Object.assign(new Error("commit acknowledgement lost"), {
              code: "ECONNRESET",
              cause: { code: "40001" },
            });
          };
        return Reflect.get(target, key, receiver);
      },
    });
    await expect(checkpoint(input, undefined, false, uncertain)).rejects.toMatchObject({
      details: { attempts: 1, sqlState: null, retryOutcome: "not_retryable" },
    });
    expect(attempts).toBe(1);
    expect(await receipts(input)).toHaveLength(1);
    expect(
      await shared.admin`select id from session_events where session_id=${input.sessionId} and type='agent.toolCall.created'`,
    ).toHaveLength(1);
  });

  test("history and receipt retirement share one checkpoint, but only with proven call/result pairs", async () => {
    const { input } = await fixture();
    const resultItem = { type: "function_call_result", callId: input.callId, output: "done" };
    await checkpoint(input);
    await checkpoint(input, resultItem);
    const historyInput = {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      expectedExecutionGeneration: input.executionGeneration,
      expectedAttemptId: input.attemptId,
      completedToolCallIds: [input.callId],
    };
    expect(await appendSessionHistoryItems(client.db, { ...historyInput, items: [] })).toBe(true);
    expect(await receipts(input)).toHaveLength(1);
    expect(
      await appendSessionHistoryItems(client.db, {
        ...historyInput,
        items: [
          { position: 100, item: input.callItem },
          { position: 101, item: resultItem },
        ],
      }),
    ).toBe(true);
    expect(await receipts(input)).toHaveLength(0);
    expect(await appendSessionHistoryItems(client.db, { ...historyInput, items: [] })).toBe(true);
  });

  test("a completed call whose pair is not written yet costs one empty probe, however long the turn", async () => {
    const fixtureInput = (await fixture()).input;
    // A native tool search completes before the SDK history holds its pair.
    const input: PendingSessionToolCallInput = {
      ...fixtureInput,
      callType: "tool_search_call",
      callItem: { type: "tool_search_call", call_id: fixtureInput.callId, arguments: {} },
    };
    const resultItem = { type: "tool_search_output", call_id: input.callId, tools: [] };
    await checkpoint(input);
    await checkpoint(input, resultItem);
    // A long turn: 2,000 rows of other calls, their results and messages.
    await shared.admin`insert into session_history_items(account_id,workspace_id,session_id,turn_id,position,item)
      select ${input.accountId}, ${input.workspaceId}, ${input.sessionId}, ${input.turnId}, 100 + n,
        case n % 4
          when 0 then jsonb_build_object('type','function_call','callId','other-' || (n / 4),'name','x','arguments','{}')
          when 1 then jsonb_build_object('type','function_call_result','callId','other-' || (n / 4),'output','ok')
          else jsonb_build_object('type','message','role','assistant','content','turn row ' || n)
        end
      from generate_series(0, 1999) n`;
    await shared.admin`analyze session_history_items`;
    const first = await proofReads(input, [input.callId]);
    expect(first).toEqual({ cleared: 0, reads: 1, rowsRead: 0 });
    expect(await receipts(input)).toHaveLength(1);
    // The application role reaches the rows through the column's index under
    // row-level security: text equality is leakproof, unlike JSON operators.
    const plan = await withRlsContext(client.db, input, (tx) =>
      tx.execute(sql`explain select position from session_history_items
        where workspace_id = ${input.workspaceId}::uuid and session_id = ${input.sessionId}::uuid
          and turn_id = ${input.turnId}::uuid and tool_call_id = any(${sql.param([input.callId])}::text[])`),
    );
    expect(JSON.stringify(plan)).toContain("session_history_items_scope_turn_tool_call_idx");
    // The later write that carries the pair and the call ID again retires it,
    // reading only those two rows.
    await shared.admin`insert into session_history_items(account_id,workspace_id,session_id,turn_id,position,item)
      values (${input.accountId},${input.workspaceId},${input.sessionId},${input.turnId},3000,
        ${shared.admin.json(input.callItem as never)}),
      (${input.accountId},${input.workspaceId},${input.sessionId},${input.turnId},3001,
        ${shared.admin.json(resultItem as never)})`;
    expect(await proofReads(input, [input.callId])).toEqual({ cleared: 1, reads: 1, rowsRead: 2 });
    expect(await receipts(input)).toHaveLength(0);
  });

  test("a turn that spans the call ID column proves only pairs written with it, without scanning", async () => {
    const { input } = await fixture();
    const later = { ...input, callId: crypto.randomUUID() };
    later.callItem = {
      type: "function_call",
      callId: later.callId,
      name: "effect",
      arguments: "{}",
    };
    const resultOf = (callId: string) => ({ type: "function_call_result", callId, output: "done" });
    for (const call of [input, later]) {
      await checkpoint(call);
      await checkpoint(call, resultOf(call.callId));
    }
    const insert = (position: number, item: Record<string, unknown>) =>
      shared.admin`insert into session_history_items(account_id,workspace_id,session_id,turn_id,position,item)
        values (${input.accountId},${input.workspaceId},${input.sessionId},${input.turnId},${position},${shared.admin.json(item as never)})`;
    // A row written before the column existed has no derived call ID.
    await shared.admin.begin(async (tx) => {
      await tx`alter table session_history_items disable trigger session_history_items_tool_call_id`;
      await tx`insert into session_history_items(account_id,workspace_id,session_id,turn_id,position,item)
        values (${input.accountId},${input.workspaceId},${input.sessionId},${input.turnId},100,${tx.json(input.callItem as never)})`;
      await tx`alter table session_history_items enable trigger session_history_items_tool_call_id`;
    });
    await insert(101, resultOf(input.callId));
    await insert(102, later.callItem);
    await insert(103, resultOf(later.callId));
    const [legacy] =
      await shared.admin`select tool_call_id from session_history_items where turn_id = ${input.turnId} and position = 100`;
    expect(legacy!.tool_call_id).toBeNull();
    expect(await proofReads(input, [input.callId, later.callId])).toEqual({
      cleared: 1,
      reads: 1,
      rowsRead: 3,
    });
    // The call whose call row predates the column stays for turn settlement.
    expect((await receipts(input)).map((row) => row.call_id)).toEqual([input.callId]);
  });

  test("rollback leaves neither receipt nor created event; retry commits both", async () => {
    const { input } = await fixture();
    await expect(checkpoint(input, undefined, true)).rejects.toThrow(
      "synthetic checkpoint failure",
    );
    expect(await receipts(input)).toHaveLength(0);
    const events =
      await shared.admin`select id from session_events where session_id=${input.sessionId} and type='agent.toolCall.created'`;
    expect(events).toHaveLength(0);
    expect((await checkpoint(input)).accepted).toBe(true);
    expect(await receipts(input)).toHaveLength(1);
    const committed =
      await shared.admin`select id from session_events where session_id=${input.sessionId} and type='agent.toolCall.created'`;
    expect(committed).toHaveLength(1);
  });

  test("result rollback preserves the unresolved receipt; committed result and output recover byte-identically", async () => {
    const histories: string[] = [];
    for (const atomic of [false, true]) {
      const { input, triggerEventId } = await fixture();
      input.callId = "same-call";
      input.callItem = {
        ...input.callItem,
        callId: input.callId,
        extension: { nul: "a\0b", lone: "\ud800" },
      };
      const resultItem = {
        type: "function_call_result",
        callId: input.callId,
        output: { type: "text", text: "retained\0result\ud800" },
      };
      if (atomic) {
        await checkpoint(input);
        await expect(checkpoint(input, resultItem, true)).rejects.toThrow(
          "synthetic checkpoint failure",
        );
        expect((await receipts(input))[0]!.result_item).toBeNull();
        expect(
          await shared.admin`select id from session_events where session_id=${input.sessionId} and type='agent.toolCall.output'`,
        ).toHaveLength(0);
        await checkpoint(input, resultItem);
      } else {
        await registerPendingSessionToolCall(client.db, input);
        await recordPendingSessionToolCallResult(client.db, {
          ...input,
          resultItem,
          eventOutput: { exact: "event projection", extension: { nul: "a\0b" } },
        });
      }
      // Crash after the durable receipt, before stable SDK history reconciliation.
      const recovery = await requestSessionTurnRecovery(client.db, input.workspaceId, {
        sessionId: input.sessionId,
        turnId: input.turnId,
        triggerEventId,
        attemptId: input.attemptId,
        reason: "worker_shutdown",
      });
      expect(recovery.action).toBe("recovering");
      const history = await getActiveSessionHistoryItems(
        client.db,
        input.workspaceId,
        input.sessionId,
      );
      histories.push(JSON.stringify(history.slice(1).map((row) => row.item)));
      expect(history.slice(1).map((row) => row.item.type)).toEqual([
        "function_call",
        "function_call_result",
      ]);
      const outputs =
        await shared.admin`select id from session_events where session_id=${input.sessionId} and type='agent.toolCall.output'`;
      expect(outputs).toHaveLength(1);
    }
    expect(histories[1]).toBe(histories[0]);
  });

  test("calls of one response keep the model's order when they are resumed or recovered", async () => {
    const { input, triggerEventId } = await fixture();
    // Names, receipt IDs and row positions all run opposite to the model's order.
    const calls = Array.from({ length: 6 }, (_, index) => {
      const callId = `call-${9 - index}`;
      return { ...input, callId, callItem: { ...input.callItem, callId } };
    });
    const modelOrder = calls.map((call) => call.callId);
    // The worker commits a whole response's receipts and created events together.
    const committed = await mutateAndAppendSessionEventsForTurnAttempt(
      client.db,
      input.workspaceId,
      input.sessionId,
      input.turnId,
      input.executionGeneration,
      input.attemptId,
      calls.map((call) => ({
        type: "agent.toolCall.created" as const,
        payload: { id: call.callId, name: "effect", arguments: "{}" },
      })),
      {
        rowProjection: "event",
        mutate: async (tx, fence) => {
          if (!fence.allowed) return false;
          for (const call of calls)
            await registerPendingSessionToolCallInTransaction(tx, call, fence);
          return true;
        },
      },
    );
    expect(committed.accepted).toBe(true);
    for (const [index, callId] of modelOrder.entries()) {
      const id = `00000000-0000-4000-8000-${String(9 - index).padStart(12, "0")}`;
      await shared.admin`update session_pending_tool_calls set id = ${id}
        where turn_id = ${input.turnId} and call_id = ${callId}`;
    }
    const times = await shared.admin`select distinct created_at from session_pending_tool_calls
      where turn_id = ${input.turnId}`;
    expect(times).toHaveLength(1);

    expect(
      await attachOpenSuffixToPendingToolCalls(client.db, {
        ...input,
        members: modelOrder.map((callId) => ({
          callId,
          interruptionKind: "approval" as const,
          reasoningItems: [],
        })),
      }),
    ).toEqual({ accepted: true, attached: 6 });
    const suffix = await listTurnOpenSuffixToolCalls(
      client.db,
      input.workspaceId,
      input.sessionId,
      input.turnId,
    );
    expect(suffix.map((row) => row.callId)).toEqual(modelOrder);

    await shared.admin`update session_pending_tool_calls set interruption_kind = null
      where turn_id = ${input.turnId}`;
    const recovery = await requestSessionTurnRecovery(client.db, input.workspaceId, {
      sessionId: input.sessionId,
      turnId: input.turnId,
      triggerEventId,
      attemptId: input.attemptId,
      reason: "worker_shutdown",
    });
    expect(recovery.action).toBe("recovering");
    const items = (
      await getActiveSessionHistoryItems(client.db, input.workspaceId, input.sessionId)
    ).map((row) => row.item);
    for (const type of ["function_call", "function_call_result"])
      expect(items.filter((item) => item.type === type).map((item) => item.callId)).toEqual(
        modelOrder,
      );
  });

  describe("a reply whose turn ends while its calls run", () => {
    const reasoning = (text: string) => ({
      type: "reasoning",
      id: `rs-${text}`,
      content: [{ type: "input_text", text }],
      providerData: { encrypted_content: `sealed ${text}` },
    });
    const message = (text: string) => ({
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text }],
    });
    const shown = (item: Record<string, unknown>) =>
      item.type === "function_call" || item.type === "function_call_result"
        ? `${item.type} ${item.callId}`
        : (item.content as { text: string }[])[0]!.text;

    async function reply(
      calls: Array<{
        callId: string;
        callType?: string;
        before?: Record<string, unknown>[];
        after?: Record<string, unknown>[];
      }>,
    ) {
      const { input, triggerEventId } = await fixture();
      const committed = await mutateAndAppendSessionEventsForTurnAttempt(
        client.db,
        input.workspaceId,
        input.sessionId,
        input.turnId,
        input.executionGeneration,
        input.attemptId,
        calls.map(({ callId }) => ({
          type: "agent.toolCall.created" as const,
          payload: { id: callId, name: "effect", arguments: "{}" },
        })),
        {
          rowProjection: "event",
          mutate: async (tx, fence) => {
            if (!fence.allowed) return false;
            for (const { callId, callType = input.callType, before = [], after = [] } of calls)
              await registerPendingSessionToolCallInTransaction(
                tx,
                {
                  ...input,
                  callId,
                  callType,
                  callItem: { ...input.callItem, type: callType, callId },
                  replyItems: replyItemsAroundCall({ callType, callId }, before, after),
                },
                fence,
              );
            return true;
          },
        },
      );
      expect(committed.accepted).toBe(true);
      const append = async (position: number, items: Record<string, unknown>[]) =>
        await appendSessionHistoryItems(client.db, {
          ...input,
          expectedExecutionGeneration: input.executionGeneration,
          expectedAttemptId: input.attemptId,
          items: items.map((item, index) => ({ position: position + index, item })),
        });
      const history = async () =>
        (await getActiveSessionHistoryItems(client.db, input.workspaceId, input.sessionId)).map(
          (row) => row.item,
        );
      const end = async () => {
        const recovery = await requestSessionTurnRecovery(client.db, input.workspaceId, {
          sessionId: input.sessionId,
          turnId: input.turnId,
          triggerEventId,
          attemptId: input.attemptId,
          reason: "worker_shutdown",
        });
        expect(recovery.action).toBe("recovering");
        return await history();
      };
      return { input, append, history, end };
    }

    test("is in history as the model wrote it", async () => {
      const thought = reasoning("Two places.");
      const { history, end } = await reply([
        { callId: "a", before: [thought, message("Looking.")] },
        { callId: "b" },
        { callId: "c", before: [message("And there.")], after: [message("That is all.")] },
      ]);
      const earlier = (await history()).length;
      const items = (await end()).slice(earlier);
      expect(items.map(shown)).toEqual([
        "Two places.",
        "Looking.",
        "function_call a",
        "function_call b",
        "And there.",
        "function_call c",
        "That is all.",
        "function_call_result a",
        "function_call_result b",
        "function_call_result c",
      ]);
      // The form every other history write gives an item, with its seal intact.
      expect(items[0]).toEqual(thought);
      const { status: _status, ...stored } = message("Looking.");
      expect(items[1]).toEqual(stored);
    });

    test("is kept whatever characters it has, also what was read later", async () => {
      const odd = (text: string) => message(`${text}\u0000\ud800`);
      const { input, history, end } = await reply([{ callId: "a", before: [odd("Looking")] }]);
      const earlier = (await history()).length;
      expect(
        await updatePendingSessionToolCallReply(client.db, {
          ...input,
          callId: "a",
          replyItems: replyItemsAroundCall(
            { callType: input.callType, callId: "a" },
            [odd("Looking")],
            [odd("Behind it")],
          ),
        }),
      ).toEqual({ accepted: true });
      expect((await end()).slice(earlier).map(shown)).toEqual([
        "Looking\u0000\ud800",
        "function_call a",
        "Behind it\u0000\ud800",
        "function_call_result a",
      ]);
      expect(
        await updatePendingSessionToolCallReply(client.db, {
          ...input,
          callId: "a",
          replyItems: [],
        }),
      ).toEqual({ accepted: false });
    });

    test("moves an item to the next call's receipt in one transaction", async () => {
      const { input, history, end } = await reply([{ callId: "a", after: [message("Between.")] }]);
      const next = {
        ...input,
        callId: "b",
        callItem: { ...input.callItem, callId: "b" },
        replyItems: [message("Between.")],
        earlierCall: { callId: "a", replyItems: [] },
      };
      const stored = async () =>
        (
          await shared.admin`select call_id, tied_reasoning_items as reply, xmin::text as written
            from session_pending_tool_calls where turn_id = ${input.turnId} order by call_id`
        ).map((row) => ({ ...row }));
      expect(await registerPendingSessionToolCall(client.db, next)).toEqual({
        accepted: true,
        registered: true,
      });
      const moved = await stored();
      expect(moved).toEqual([
        { call_id: "a", reply: [], written: moved[1]!.written },
        { call_id: "b", reply: [message("Between.")], written: expect.any(String) },
      ]);
      // The same registration again changes neither.
      await registerPendingSessionToolCall(client.db, next);
      expect(await stored()).toEqual(moved);
      const earlier = (await history()).length;
      expect((await end()).slice(earlier).map(shown)).toEqual([
        "function_call a",
        "Between.",
        "function_call b",
        "function_call_result a",
        "function_call_result b",
      ]);
    });

    test("changes no receipt of another turn or chat with the same call ID", async () => {
      const { input } = await reply([{ callId: "a", before: [message("Looking.")] }]);
      const other = await createSession(client.db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        initialMessage: "",
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
      });
      // A later turn of this chat, and one of the other chat.
      const turns = [input.sessionId, other.id].map((sessionId) => ({
        sessionId,
        turnId: crypto.randomUUID(),
      }));
      for (const { sessionId, turnId } of turns) {
        await shared.admin`insert into session_turns
          select (jsonb_populate_record(turn, jsonb_build_object('id', ${turnId}::text,
            'session_id', ${sessionId}::text, 'status', 'completed', 'position', turn.position + 1,
            'active_attempt_id', null))).*
          from session_turns turn where id = ${input.turnId}`;
        await shared.admin`insert into session_pending_tool_calls
          select (jsonb_populate_record(call, jsonb_build_object('id', gen_random_uuid(),
            'session_id', ${sessionId}::text, 'turn_id', ${turnId}::text))).*
          from session_pending_tool_calls call where turn_id = ${input.turnId}`;
      }
      await updatePendingSessionToolCallReply(client.db, {
        ...input,
        callId: "a",
        replyItems: [message("Changed.")],
      });
      const texts = await shared.admin`
        select turn_id, tied_reasoning_items->0->'content'->0->>'text' as text
        from session_pending_tool_calls where workspace_id = ${input.workspaceId}`;
      expect(new Map(texts.map((row) => [row.turn_id, row.text]))).toEqual(
        new Map([
          [input.turnId, "Changed."],
          ...turns.map(({ turnId }) => [turnId, "Looking."] as [string, string]),
        ]),
      );
    });

    test("is not written twice when a checkpoint stored it first", async () => {
      const { append, history, end } = await reply([
        { callId: "a", before: [message("Looking."), message("Looking.")] },
      ]);
      const earlier = (await history()).length;
      expect(await append(earlier, [message("Looking.")])).toBe(true);
      expect((await end()).slice(earlier).map(shown)).toEqual([
        "Looking.",
        "Looking.",
        "function_call a",
        "function_call_result a",
      ]);
    });

    test("is not written again around a call that history already holds", async () => {
      const { input, append, history, end } = await reply([
        { callId: "a", before: [message("Looking.")] },
      ]);
      const earlier = (await history()).length;
      expect(await append(earlier, [message("Looking."), { ...input.callItem, callId: "a" }])).toBe(
        true,
      );
      expect((await end()).slice(earlier).map(shown)).toEqual([
        "Looking.",
        "function_call a",
        "function_call_result a",
      ]);
    });

    test("does not come back once its call and result were compacted away", async () => {
      const { input, append, history, end } = await reply([
        { callId: "a", before: [message("Looking.")] },
      ]);
      const earlier = await history();
      expect(
        await append(earlier.length, [
          message("Looking."),
          { ...input.callItem, callId: "a" },
          { type: "function_call_result", callId: "a", output: "done" },
        ]),
      ).toBe(true);
      await shared.admin`update session_history_items set active = false
        where turn_id = ${input.turnId} and position >= ${earlier.length}`;
      expect(await end()).toEqual(earlier);
    });

    test("keeps a text the turn had already written once before", async () => {
      const { input, append, history, end } = await reply([
        { callId: "a", before: [message("Looking.")] },
      ]);
      const earlier = (await history()).length;
      expect(await append(earlier, [message("Looking.")])).toBe(true);
      // The same row, from a write before the reply's.
      await shared.admin`update session_history_items set created_at = created_at - interval '1 hour'
        where turn_id = ${input.turnId}`;
      expect((await end()).slice(earlier).map(shown)).toEqual([
        "Looking.",
        "Looking.",
        "function_call a",
        "function_call_result a",
      ]);
    });

    test("leaves out the reasoning of a call it cannot close", async () => {
      const { history, end } = await reply([
        {
          callId: "a",
          callType: "computer_call",
          before: [reasoning("Why."), message("Clicking."), reasoning("Where.")],
          after: [message("Then I look.")],
        },
      ]);
      const earlier = (await history()).length;
      expect((await end()).slice(earlier).map(shown)).toEqual([
        "Why.",
        "Clicking.",
        "Then I look.",
      ]);
    });

    test("keeps the reasoning of a call that waited for a person", async () => {
      const { input, append, history } = await reply([
        { callId: "a", before: [message("Asking."), reasoning("Needs a yes.")] },
      ]);
      const earlier = (await history()).length;
      expect(await append(earlier, [message("Asking.")])).toBe(true);
      expect(
        await attachOpenSuffixToPendingToolCalls(client.db, {
          ...input,
          members: [
            {
              callId: "a",
              interruptionKind: "approval",
              reasoningItems: [reasoning("Needs a yes.")],
            },
          ],
        }),
      ).toEqual({ accepted: true, attached: 1 });
      const [last] = await shared.admin<{ sequence: number }[]>`
        select max(sequence)::int as sequence from session_events where session_id = ${input.sessionId}`;
      const closed = await withRlsContext(client.db, input, async (tx) =>
        closePendingSessionToolCallsInTransaction(tx, {
          ...input,
          reason: "stopped",
          sequence: last!.sequence,
          now: new Date(),
        }),
      );
      expect(closed.closed).toBe(1);
      expect((await history()).slice(earlier).map(shown)).toEqual([
        "Asking.",
        "Needs a yes.",
        "function_call a",
        "function_call_result a",
      ]);
    });
  });

  test("oversized tool output is stored and replayed within the output event bound", async () => {
    const { input, triggerEventId } = await fixture();
    input.callId = "oversized-output-call";
    input.callItem = { ...input.callItem, callId: input.callId };
    const head = "first-line-of-output\n";
    const tail = "\nlast-line-of-output";
    const hugeText = `${head}${"x".repeat(4 * 1024 * 1024)}${tail}`;
    await registerPendingSessionToolCall(client.db, input);
    expect(
      await recordPendingSessionToolCallResult(client.db, {
        ...input,
        resultItem: {
          type: "function_call_result",
          callId: input.callId,
          output: { type: "text", text: "model-facing output, already truncated" },
        },
        eventOutput: { content: [{ type: "text", text: hugeText }], isError: false },
      }),
    ).toEqual({ accepted: true, recorded: true });

    const [stored] = await shared.admin<
      Array<{ bytes: number; eventOutput: unknown; codec: number | null }>
    >`
      select octet_length(event_output::text) as bytes, event_output as "eventOutput",
        event_output_codec_version as "codec"
      from session_pending_tool_calls
      where session_id = ${input.sessionId} and call_id = ${input.callId}`;
    expect(stored!.bytes).toBeLessThanOrEqual(256 * 1024);
    const storedOutput = fromPostgresLosslessJson(stored!.eventOutput, stored!.codec) as {
      value: { content: Array<{ text: string }>; isError: boolean };
      truncation?: { truncated: boolean; originalBytes: number | null };
    };
    expect(storedOutput.value.isError).toBe(false);
    const storedText = storedOutput.value.content[0]!.text;
    expect(storedText.startsWith(head)).toBe(true);
    expect(storedText.endsWith(tail)).toBe(true);
    expect(storedOutput.truncation?.truncated).toBe(true);
    expect(storedOutput.truncation?.originalBytes).toBeGreaterThan(hugeText.length);

    // Crash after the durable result: recovery replays the bounded output event.
    const recovery = await requestSessionTurnRecovery(client.db, input.workspaceId, {
      sessionId: input.sessionId,
      turnId: input.turnId,
      triggerEventId,
      attemptId: input.attemptId,
      reason: "worker_shutdown",
    });
    expect(recovery.action).toBe("recovering");
    const [event] = await shared.admin<
      Array<{ payload: Record<string, unknown>; codec: number | null }>
    >`
      select payload, payload_codec_version as codec from session_events
      where session_id = ${input.sessionId} and type = 'agent.toolCall.output'`;
    const payload = fromPostgresLosslessJson(event!.payload, event!.codec) as {
      id: string;
      output: { content: Array<{ text: string }> };
      truncation?: { truncated: boolean };
    };
    expect(payload.id).toBe(input.callId);
    expect(payload.output.content[0]!.text.startsWith(head)).toBe(true);
    expect(payload.truncation?.truncated).toBe(true);
  });

  test("generation mismatch never mutates a receipt or projects an output", async () => {
    const { input } = await fixture();
    expect(
      (await checkpoint({ ...input, executionGeneration: input.executionGeneration + 1 })).accepted,
    ).toBe(false);
    expect(await receipts(input)).toHaveLength(0);
    expect(
      await shared.admin`select id from session_events where session_id=${input.sessionId} and type='agent.toolCall.created'`,
    ).toHaveLength(0);
  });

  test("atomic registration rollback retries the entire checkpoint", async () => {
    const { input } = await fixture();
    await inject(input, 1, "40P01");
    expect((await checkpoint(input)).accepted).toBe(true);
    expect(await attemptCount()).toBe(2);
    expect(await receipts(input)).toHaveLength(1);
    expect(
      await shared.admin`select id from session_events where session_id=${input.sessionId} and type='agent.toolCall.created'`,
    ).toHaveLength(1);
  });
});

describe("pending tool registration rollback retries", () => {
  test("receipt identities match full history for codec, precedence and malformed fields, through the call ID index", async () => {
    const { input } = await fixture();
    const cases: Record<string, unknown>[] = [
      {
        type: "function_call",
        callId: "direct",
        call_id: "snake",
        id: "item",
        providerData: { callId: "provider" },
      },
      { type: "function_call_result", callId: "", call_id: "snake" },
      {
        type: "tool_search_output",
        callId: false,
        call_id: {},
        providerData: { callId: "provider", call_id: "other" },
        id: "item",
      },
      { type: "shell_call_output", providerData: { callId: "", call_id: "provider-snake" } },
      { type: "computer_call", providerData: ["ignored"], id: "fallback" },
      { type: "apply_patch_call_output", providerData: "ignored", id: "fallback" },
      { type: "message", callId: "direct", id: "direct" },
      { type: null, callId: 7, id: [] },
      { type: {}, callId: "identity" },
      { type: "function_call", callId: "nul\0surrogate\ud800" },
      {
        type: `${LOSSLESS_JSON_STRING_PREFIX}literal`,
        callId: `${LOSSLESS_JSON_STRING_PREFIX}also-literal`,
      },
      { type: "tool_search_call", callId: `${LOSSLESS_JSON_STRING_PREFIX}prefixed` },
      { type: "function_call", providerData: { callId: "nested\0\ud800" } },
      {},
    ];
    let nextPosition = 100;
    for (const codec of [null, 1] as const)
      for (const original of cases) {
        // Legacy JSON cannot contain NUL/lone surrogates; the versioned form can.
        if (codec === null && JSON.stringify(original).match(/\\u0000|\\ud800/)) continue;
        const item = { ...original, output: "large retained output".repeat(4000) };
        const encoded = codec === 1 ? toPostgresLosslessJson(item) : item;
        await shared.admin`insert into session_history_items(account_id,workspace_id,session_id,turn_id,position,item,item_codec_version)
        values (${input.accountId},${input.workspaceId},${input.sessionId},${input.turnId},${nextPosition++},${shared.admin.json(encoded as never)},${codec})`;
      }
    await shared.admin`insert into session_history_items(account_id,workspace_id,session_id,turn_id,position,item)
      values (${input.accountId},${input.workspaceId},${input.sessionId},${input.turnId},${nextPosition++},'null'::jsonb)`;
    const toolTypes = new Set([
      ...Object.keys(TOOL_RESULT_TYPE_BY_CALL_TYPE),
      ...Object.values(TOOL_RESULT_TYPE_BY_CALL_TYPE),
    ]);
    const before =
      await shared.admin`select position,item_ordered,item_codec_version,tool_call_id from session_history_items
      where turn_id=${input.turnId} order by position desc`;
    const decoded = before.map((row) => {
      const item = fromPostgresLosslessJson(row.item_ordered, row.item_codec_version) as Record<
        string,
        unknown
      > | null;
      const callId = item && typeof item === "object" ? historyCallId(item) : null;
      const type = item && typeof item === "object" ? historyItemType(item) : null;
      return { position: Number(row.position), callId, type, codec: row.item_codec_version };
    });
    // The trigger stores the stored (codec) form of historyCallId, only for
    // tool call and result rows.
    expect(before.map((row) => row.tool_call_id)).toEqual(
      decoded.map(({ callId, type, codec }) =>
        callId !== null && type !== null && toolTypes.has(type)
          ? codec === 1
            ? toPostgresLosslessJson(callId)
            : callId
          : null,
      ),
    );
    const asked = [
      ...new Set(decoded.flatMap(({ callId }) => (callId === null ? [] : [callId]))),
      "absent",
    ];
    const expected = decoded
      .filter(({ type, callId }) => type !== null && toolTypes.has(type) && callId !== null)
      .map(({ position, callId, type }) => ({ position, callId, type }));
    expect(expected.length).toBeGreaterThan(10);
    const actual = await withRlsContext(client.db, input, async (tx) => {
      const narrow = new Proxy(tx, {
        get(target, key, receiver) {
          if (key === "execute")
            return async (query: Parameters<typeof tx.execute>[0]) => {
              const result = await target.execute(query);
              // Assert the database response itself is narrow, not just the final
              // mapped identities after discarding a large retained payload.
              expect(JSON.stringify(result).length).toBeLessThan(8000);
              expect(JSON.stringify(result)).not.toContain("large retained output");
              return result;
            };
          return Reflect.get(target, key, receiver);
        },
      });
      return await readSessionHistoryToolIdentities(narrow, input, asked);
    });
    expect(actual).toEqual(expected);
    expect(
      await withRlsContext(client.db, input, (tx) =>
        readSessionHistoryToolIdentities(tx, input, ["absent", "nul\0surrogate"]),
      ),
    ).toEqual([]);
    expect([
      ...(await shared.admin`select position,item_ordered,item_codec_version,tool_call_id
        from session_history_items where turn_id=${input.turnId} order by position desc`),
    ]).toEqual([...before]);
    const other = await fixture();
    expect(
      await withRlsContext(client.db, other.input, (tx) =>
        readSessionHistoryToolIdentities(tx, input, asked),
      ),
    ).toEqual([]);
  });

  test("fixture enforces the non-owner FORCE-RLS application role", async () => {
    const rows = await client.db.execute(sql`
      SELECT current_user, r.rolsuper, r.rolbypassrls, c.relforcerowsecurity,
        pg_get_userbyid(c.relowner) AS owner
      FROM pg_roles r, pg_class c
      WHERE r.rolname = current_user AND c.oid = 'session_pending_tool_calls'::regclass
    `);
    expect(rows[0]).toMatchObject({
      current_user: "opengeni_app",
      rolsuper: false,
      rolbypassrls: false,
      relforcerowsecurity: true,
    });
    expect(rows[0]!.owner).not.toBe("opengeni_app");
  });

  for (const code of ["40P01", "40001"]) {
    test(`${code} retries a rolled-back transaction and admits one effect`, async () => {
      const { input } = await fixture();
      await inject(input, 1, code);
      let effects = 0;
      const result = await registerPendingSessionToolCall(client.db, input);
      if (result.accepted && result.registered) effects += 1;
      expect(result).toEqual({ accepted: true, registered: true });
      expect(await attemptCount()).toBe(2);
      const [transactions] = await shared.admin`SELECT
        (SELECT last_value FROM pending_receipt_registration_first_xid) AS first,
        (SELECT last_value FROM pending_receipt_registration_last_xid) AS last`;
      expect(Number(transactions!.last)).toBeGreaterThan(Number(transactions!.first));
      expect(await receipts(input)).toHaveLength(1);
      expect(effects).toBe(1);
    });

    test(`${code} exhausts three attempts without an effect or leaked SQL`, async () => {
      const { input } = await fixture();
      await inject(input, 10, code);
      let effects = 0;
      const error = await registerPendingSessionToolCall(client.db, input).then(
        (result) => {
          if (result.accepted && result.registered) effects += 1;
          return null;
        },
        (caught: unknown) => caught,
      );
      expect(error).toMatchObject({
        details: { sqlState: code, attempts: 3, retryOutcome: "exhausted" },
      });
      expect(String(error)).not.toContain("sensitive synthetic");
      expect(String(error)).not.toContain("insert into");
      expect(JSON.stringify((error as { details: unknown }).details)).not.toContain(
        "sensitive synthetic",
      );
      expect(await attemptCount()).toBe(3);
      expect(await receipts(input)).toHaveLength(0);
      expect(effects).toBe(0);
    });
  }

  test("42501 is never retried", async () => {
    const { input } = await fixture();
    await inject(input, 10, "42501");
    await expect(registerPendingSessionToolCall(client.db, input)).rejects.toMatchObject({
      details: { sqlState: "42501", attempts: 1, retryOutcome: "not_retryable" },
    });
    expect(await attemptCount()).toBe(1);
    expect(await receipts(input)).toHaveLength(0);
  });

  test("unentered transaction admission retries without registering or admitting an effect twice", async () => {
    for (const code of [
      "53300",
      "57P03",
      "CONNECTION_CLOSED",
      "ECONNRESET",
      "EPIPE",
      "ETIMEDOUT",
    ]) {
      const { input } = await fixture();
      let attempts = 0;
      let callbacks = 0;
      let effects = 0;
      const unavailable = new Proxy(client.db, {
        get(target, key, receiver) {
          if (key === "transaction")
            return async (callback: Parameters<typeof target.transaction>[0]) => {
              attempts += 1;
              if (attempts < 3) {
                expect(callbacks).toBe(0);
                expect(await receipts(input)).toHaveLength(0);
                throw Object.assign(new Error("transport failure"), { code });
              }
              return await target.transaction(async (tx) => {
                callbacks += 1;
                return await callback(tx);
              });
            };
          return Reflect.get(target, key, receiver);
        },
      });
      const result = await registerPendingSessionToolCall(unavailable, input);
      if (result.accepted && result.registered) effects += 1;
      expect(result).toEqual({ accepted: true, registered: true });
      expect(attempts).toBe(3);
      expect(callbacks).toBe(1);
      expect(effects).toBe(1);
      expect(await receipts(input)).toHaveLength(1);
    }
  }, 30_000);

  test("lost commit acknowledgement never replays registration or authorizes an effect", async () => {
    for (const code of ["CONNECTION_CLOSED", "ECONNRESET", "EPIPE", "ETIMEDOUT"]) {
      const { input } = await fixture();
      let attempts = 0;
      let effects = 0;
      const uncertain = new Proxy(client.db, {
        get(target, key, receiver) {
          if (key === "transaction")
            return async (...args: Parameters<typeof target.transaction>) => {
              attempts += 1;
              // Commit the actual receipt, then lose the acknowledgement. A
              // fake that never calls the callback cannot prove this boundary.
              await target.transaction(...args);
              throw Object.assign(new Error("commit acknowledgement lost"), { code });
            };
          return Reflect.get(target, key, receiver);
        },
      });
      const error = await registerPendingSessionToolCall(uncertain, input).then(
        (result) => {
          if (result.accepted && result.registered) effects += 1;
          return null;
        },
        (caught: unknown) => caught,
      );
      expect(error).toMatchObject({
        details: { attempts: 1, retryOutcome: "not_retryable", sqlState: null },
        cause: { stage: "settlement" },
      });
      expect(attempts).toBe(1);
      expect(await receipts(input)).toHaveLength(1);
      expect(effects).toBe(0);
      // A later explicit duplicate acknowledges the existing identity without
      // claiming another registration or replacing its original receipt.
      const before = await receipts(input);
      expect(await registerPendingSessionToolCall(client.db, input)).toEqual({
        accepted: true,
        registered: false,
      });
      expect(await receipts(input)).toEqual(before);
    }
  });

  test("compatible reordered content acknowledges a duplicate without replacing origin", async () => {
    const { input } = await fixture();
    // Exercise actual lossless JSON decoding, not just SQL-safe strings.
    input.callItem = { ...input.callItem, special: "nul\0and\ud800", nested: { b: 2, a: 1 } };
    await registerPendingSessionToolCall(client.db, input);
    const before = await receipts(input);
    expect(
      await registerPendingSessionToolCall(client.db, {
        ...input,
        callItem: { ...input.callItem, nested: { a: 1, b: 2 } },
      }),
    ).toEqual({ accepted: true, registered: false });
    expect(await receipts(input)).toEqual(before);
  });

  test("exact composed/decomposed keys survive reordered duplicates and JSONB round trips", async () => {
    const { input } = await fixture();
    input.callItem = { ...input.callItem, metadata: { "\u00e9": 1, "e\u0301": 2 } };
    await registerPendingSessionToolCall(client.db, input);
    const before = await receipts(input);
    const [roundTrip] = await shared.admin`SELECT call_item_ordered::jsonb AS item
      FROM session_pending_tool_calls WHERE turn_id = ${input.turnId}`;
    for (const item of [
      { ...input.callItem, metadata: { "e\u0301": 2, "\u00e9": 1 } },
      roundTrip!.item as Record<string, unknown>,
    ]) {
      expect(await registerPendingSessionToolCall(client.db, { ...input, callItem: item })).toEqual(
        { accepted: true, registered: false },
      );
    }
    for (const metadata of [{ "\u00e9": 2, "e\u0301": 1 }, { "\u00e9": 1 }]) {
      await expect(
        registerPendingSessionToolCall(client.db, {
          ...input,
          callItem: { ...input.callItem, metadata },
        }),
      ).rejects.toThrow("Pending tool receipt conflicts with the registered call");
    }
    expect(await receipts(input)).toEqual(before);
  });

  test("transport evidence after callback entry wins over nested rollback codes", async () => {
    for (const code of ["40P01", "40001"]) {
      const { input } = await fixture();
      let attempts = 0;
      const failure = Object.assign(new Error("transport outcome unknown"), {
        code: "ECONNRESET",
        cause: Object.assign(new Error("older rollback"), { code }),
      });
      const unavailable = new Proxy(client.db, {
        get(target, key, receiver) {
          if (key === "transaction")
            return async (...args: Parameters<typeof target.transaction>) => {
              attempts += 1;
              await target.transaction(...args);
              throw failure;
            };
          return Reflect.get(target, key, receiver);
        },
      });
      await expect(registerPendingSessionToolCall(unavailable, input)).rejects.toMatchObject({
        details: { attempts: 1, retryOutcome: "not_retryable", sqlState: null },
        cause: { stage: "settlement" },
      });
      expect(attempts).toBe(1);
      expect(await receipts(input)).toHaveLength(1);
    }
  });

  test("mixed transport evidence stops after a prior rollback and under error arrays", async () => {
    const { input } = await fixture();
    await inject(input, 1, "40P01");
    let attempts = 0;
    const failure = Object.assign(new Error("mixed failure"), {
      code: "40001",
      errors: [{ driverError: { code: "EPIPE" } }],
    });
    const unavailable = new Proxy(client.db, {
      get(target, key, receiver) {
        if (key === "transaction")
          return async (...args: Parameters<typeof target.transaction>) => {
            attempts += 1;
            // The first real transaction rolls back in the fixture trigger.
            // The second commits, then loses its acknowledgement.
            await target.transaction(...args);
            throw failure;
          };
        return Reflect.get(target, key, receiver);
      },
    });
    const error = await registerPendingSessionToolCall(unavailable, input).catch(
      (caughtError: unknown) => caughtError,
    );
    expect(error).toMatchObject({
      details: { attempts: 2, retryOutcome: "not_retryable", sqlState: null },
    });
    const transaction = (error as Error).cause;
    expect(transaction).toBeInstanceOf(DatabaseTransactionError);
    expect(transaction).toMatchObject({ stage: "settlement" });
    expect((transaction as Error).cause).toBe(failure);
    expect(attempts).toBe(2);
    expect(await attemptCount()).toBe(2);
    expect(await receipts(input)).toHaveLength(1);
  });

  test("same identity with different call type or content fails closed", async () => {
    const { input } = await fixture();
    await registerPendingSessionToolCall(client.db, input);
    const before = await receipts(input);
    for (const change of [
      { callType: "different" },
      { callItem: { ...input.callItem, name: "different" } },
    ]) {
      await expect(
        registerPendingSessionToolCall(client.db, { ...input, ...change }),
      ).rejects.toThrow("Pending tool receipt conflicts with the registered call");
    }
    expect(await receipts(input)).toEqual(before);
  });

  test("concurrent duplicate registrations admit at most one effect", async () => {
    const { input } = await fixture();
    let effects = 0;
    const results = await Promise.all(
      Array.from({ length: 4 }, async () => {
        const result = await registerPendingSessionToolCall(client.db, input);
        if (result.accepted && result.registered) effects += 1;
        return result;
      }),
    );
    expect(results.every((result) => result.accepted)).toBe(true);
    expect(results.filter((result) => result.registered)).toHaveLength(1);
    expect(await receipts(input)).toHaveLength(1);
    expect(effects).toBe(1);
  });

  test("the same call ID on successive turns in one session remains independent", async () => {
    const first = await fixture();
    const { input, grant } = first;
    expect(await registerPendingSessionToolCall(client.db, input)).toEqual({
      accepted: true,
      registered: true,
    });
    await recordPendingSessionToolCallResult(client.db, {
      ...input,
      resultItem: {
        type: "function_call_result",
        callId: input.callId,
        name: "effect",
        output: "done",
      },
    });
    await applySessionTurnSettlement(client.db, input.workspaceId, {
      sessionId: input.sessionId,
      turnId: input.turnId,
      triggerEventId: first.triggerEventId,
      attemptId: input.attemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [{ type: "turn.completed", payload: { output: "done" } }],
    });
    await withWorkspaceSubjectSessionActivityRls(
      client.db,
      input.workspaceId,
      grant.subjectId,
      (db) =>
        submitHumanPromptInTransaction(db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          subjectId: grant.subjectId,
          actor: { type: "human", subjectId: grant.subjectId },
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text: "Next independent turn",
          resources: [],
          reasoningEffortFallback: "medium",
          source: "user",
        }),
    );
    const claim = await claimSessionWorkForAttempt(client.db, input.workspaceId, {
      sessionId: input.sessionId,
      workflowId: `session-${input.sessionId}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claim.action !== "claimed") throw new Error("Second turn not claimed");
    const second = {
      ...input,
      turnId: claim.turn.id,
      executionGeneration: claim.turn.executionGeneration,
      attemptId: claim.turn.activeAttemptId!,
      callItem: { ...input.callItem, name: "second_effect" },
    };
    expect(second.turnId).not.toBe(input.turnId);
    expect(second.sessionId).toBe(input.sessionId);
    expect(await registerPendingSessionToolCall(client.db, second)).toEqual({
      accepted: true,
      registered: true,
    });
    expect(await receipts(second)).toHaveLength(1);
    expect(await registerPendingSessionToolCall(client.db, input)).toEqual({
      accepted: false,
      registered: false,
    });
  });

  test("Pause between rolled-back attempts fences the retry", async () => {
    const { input, grant } = await fixture();
    await inject(input, 1, "40001", 0.2);
    const registration = registerPendingSessionToolCall(client.db, input).then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    );
    // Sequence advances survive rollback, so the controller can race a real
    // transaction while it holds the attempt fence, not a mocked retry hook.
    const deadline = Date.now() + 2_000;
    while ((await attemptCount()) === 0 && Date.now() < deadline) await Bun.sleep(2);
    expect(await attemptCount()).toBe(1);
    await withWorkspaceSubjectSessionActivityRls(
      client.db,
      input.workspaceId,
      grant.subjectId,
      (db) =>
        mutateSessionControlInTransaction(db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          actor: { type: "human", subjectId: grant.subjectId },
          action: "pause",
          operationKey: crypto.randomUUID(),
        }),
    );
    expect(await registration).toEqual({ result: { accepted: false, registered: false } });
    expect(await attemptCount()).toBe(1);
    expect(await receipts(input)).toHaveLength(0);
  });
});
