import { afterAll, beforeAll, expect, test } from "bun:test";
import type { SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import { SessionEventPersistenceError } from "../src/persistence-errors";
import {
  type AppendEventInput,
  type SessionEventMutation,
  appendSessionHistoryItemsInTransaction,
  recordPendingSessionToolCallResultInTransaction,
  registerPendingSessionToolCallInTransaction,
  sendPendingSessionToolCallResultLocks,
  sessionEventMutationsInOrder,
  setSessionLastInputTokensInTransaction,
} from "../src/index";
import {
  type ClaimedAttempt,
  SEMANTIC_FENCE,
  startAttemptWaitsFixture,
} from "./attempt-waits-fixture";
import { refuseEachStatementOnce } from "./helpers/refuse-each-statement";

// What a turn stores with its events (a call's receipt, its result with the
// history it completes, a response's usage) adds one wait at most: what it asks
// first leaves with the fence, what follows from the answers with COMMIT.

let fixture: Awaited<ReturnType<typeof startAttemptWaitsFixture>>;
let shared: SharedTestDatabase;

beforeAll(async () => {
  fixture = await startAttemptWaitsFixture("turn-writes-waits");
  shared = fixture.shared;
  await shared.admin.unsafe(`
    create function turn_write_probe() returns trigger language plpgsql as $$
    begin raise exception 'turn write probe' using errcode = '22000'; end $$;
    create trigger receipt_probe before update on session_pending_tool_calls for each row
      when (new.result_item ->> 'output' = 'refuse the receipt') execute function turn_write_probe();
    create trigger clearing_probe before delete on session_pending_tool_calls for each row
      when (old.result_item ->> 'output' = 'refuse the clearing') execute function turn_write_probe();
    create trigger tokens_probe before update on sessions for each row
      when (new.last_input_tokens = 666) execute function turn_write_probe();
    create trigger history_probe before insert on session_history_items for each row
      when (new.item ->> 'output' = 'refuse the history') execute function turn_write_probe();`);
}, 180_000);

afterAll(async () => {
  await fixture?.close();
}, 60_000);

type Mutation = SessionEventMutation<"event">;
const event = (type: AppendEventInput["type"], payload: Record<string, unknown>) => ({
  type,
  payload,
});

function call(chat: ClaimedAttempt, callId: string) {
  const { accountId, workspaceId, sessionId, turnId, attemptId, executionGeneration } = chat;
  const scope = { accountId, workspaceId, sessionId, turnId, attemptId, executionGeneration };
  const callItem = { type: "function_call", callId, name: "tool", arguments: "{}" };
  const register =
    (item: Record<string, unknown> = callItem): Mutation =>
    async (tx, fence, later) => {
      if (!fence.allowed) return false;
      const registered = await registerPendingSessionToolCallInTransaction(
        tx,
        { ...scope, callId, callType: "function_call", callItem: item },
        fence,
        later,
      );
      return registered.accepted;
    };
  const outcome: { recorded?: boolean; historyFailure?: unknown } = {};
  const resultItem = (output: string) => ({ type: "function_call_result", callId, output });
  const record = (output: string): Mutation => {
    const input = { ...scope, callId, resultItem: resultItem(output), eventOutput: output };
    let locks: ReturnType<typeof sendPendingSessionToolCallResultLocks> | undefined;
    const mutation: Mutation = async (tx, fence, later) => {
      if (!fence.allowed) return false;
      const recorded = await recordPendingSessionToolCallResultInTransaction(
        tx,
        input,
        fence,
        locks,
        later,
      );
      outcome.recorded = recorded.recorded;
      return recorded.accepted;
    };
    mutation.sendFirst = (opening) => {
      locks = sendPendingSessionToolCallResultLocks(opening, input);
    };
    return mutation;
  };
  /** As the worker keeps a result whose history cannot be stored, if `kept`. */
  const history =
    (
      position: number,
      output: string,
      kept = true,
      items: Record<string, unknown>[] = [callItem, resultItem(output)],
    ): Mutation =>
    async (tx, fence, later) => {
      if (!fence.allowed) return false;
      outcome.historyFailure = undefined;
      try {
        await tx.transaction((historyTx) =>
          appendSessionHistoryItemsInTransaction(
            historyTx,
            {
              ...scope,
              expectedAttemptId: attemptId,
              expectedExecutionGeneration: executionGeneration,
              items: items.map((item, index) => ({ position: position + index, item })),
              completedToolCallIds: [callId],
            },
            fence,
            later,
          ),
        );
      } catch (error) {
        if (!kept) throw error;
        outcome.historyFailure = error;
      }
      return true;
    };
  const store = (type: "created" | "output", ...mutations: Mutation[]) =>
    chat.append([event(`agent.toolCall.${type}`, { id: callId, output: "text" })], {
      mutate: { rowProjection: "event", mutate: sessionEventMutationsInOrder(mutations) },
    });
  return { register, record, history, store, outcome, callItem, resultItem };
}

type Receipt = { call: string; result: { output: string } | null };
const receipts = async ({ turnId }: ClaimedAttempt): Promise<Receipt[]> => [
  ...(await shared.admin<Receipt[]>`
    select call_id as call, result_item as result from session_pending_tool_calls
    where turn_id = ${turnId} order by created_at`),
];
const count = async (table: "session_events" | "session_history_items", chat: ClaimedAttempt) =>
  (
    await shared.admin<{ rows: number }[]>`
      select count(*)::int as rows from ${shared.admin(table)}
      where session_id = ${chat.sessionId}`
  )[0]!.rows;

test("a call, its result, and the result with its history", async () => {
  const chat = await fixture.attempt();
  let last = 0;
  const next = () => call(chat, `call-${++last}`);

  const registered = await fixture.measured(() => {
    const one = next();
    return one.store("created", one.register());
  });
  expect(registered.waits).toBe(3);
  expect(registered.statements).toEqual([
    ...SEMANTIC_FENCE,
    "session_pending_tool_calls",
    "session_events",
    "tenant proof",
    "commit",
  ]);

  const recorded = await fixture.measured(() => call(chat, "call-3").store("output"));
  expect(recorded.waits).toBe(2);
  last = 0;
  const alone = await fixture.measured(() => {
    const one = next();
    return one.store("output", one.record("done"));
  });
  expect(alone.waits).toBe(2);
  expect(alone.statements).toEqual([
    ...SEMANTIC_FENCE,
    "lock session_pending_tool_calls",
    "lock video_generation_operations",
    "session_pending_tool_calls",
    "session_events",
    "tenant proof",
    "commit",
  ]);

  // Every call of the turn is settled in history once its last result is in.
  last = 0;
  const together = await fixture.measured(() => {
    const one = call(chat, `whole-${++last}`);
    return one
      .store("created", one.register())
      .then(() => fixture.proxy.reset())
      .then(() => one.store("output", one.record("done"), one.history(last * 10, "done")));
  });
  expect(together.waits).toBe(3);
  expect(together.statements).toEqual([
    ...SEMANTIC_FENCE,
    "lock session_pending_tool_calls",
    "lock video_generation_operations",
    "session_pending_tool_calls",
    "savepoint",
    "session_history_items",
    "lock session_pending_tool_calls",
    "session_history_items",
    "session_pending_tool_calls",
    "session_events",
    "tenant proof",
    "commit",
  ]);
  expect((await receipts(chat)).map((row) => row.call)).toEqual(["call-1", "call-2", "call-3"]);
  expect(await count("session_history_items", chat)).toBeGreaterThanOrEqual(6);
});

test("a response's usage with its calls, its token count and its history", async () => {
  const chat = await fixture.attempt();
  let last = 0;
  const respond = (sourceKey: string) => {
    const one = call(chat, `call-${sourceKey}`);
    const position = ++last * 10;
    let applied = false;
    return chat
      .append(
        [
          event("agent.message.completed", { text: "On it", phase: "commentary" }),
          event("agent.toolCall.created", { id: `call-${sourceKey}` }),
          event("agent.model.usage", { sourceKey }),
        ],
        {
          mutate: {
            rowProjection: "event",
            mutate: one.register(),
            project: async (tx, fence, events, later) => {
              const usage = events.find(({ type }) => type === "agent.model.usage");
              if (!fence.allowed || usage?.turnAssociation !== "current") return;
              await setSessionLastInputTokensInTransaction(tx, fence, position, later);
              applied = await one.history(position, "done")(tx, fence, later);
            },
          },
        },
      )
      .then((stored) => ({ ...stored, applied, position }));
  };
  const { waits, statements, result } = await fixture.measured(() => respond(`usage-${last}`));
  expect(waits).toBe(3);
  expect(statements).toEqual([
    ...SEMANTIC_FENCE,
    "session_events",
    "voice audience",
    "session_pending_tool_calls",
    "session_events",
    "sessions",
    "savepoint",
    "session_history_items",
    "lock session_pending_tool_calls",
    "session_history_items",
    "tenant proof",
    "commit",
  ]);
  expect(result.applied).toBe(true);
  const tokens = async () =>
    (
      await shared.admin<{ tokens: number }[]>`
        select last_input_tokens as tokens from sessions where id = ${chat.sessionId}`
    )[0]!.tokens;
  expect(await tokens()).toBe(result.position);

  // The same response again is a duplicate, and changes no context signal.
  const again = await respond("usage-2");
  expect(again.applied).toBe(false);
  expect(again.events.at(-1)).toMatchObject({ turnAssociation: "duplicate" });
  expect(await tokens()).toBe(result.position);
});

test("a result survives when its history cannot be stored", async () => {
  const chat = await fixture.attempt();
  const one = call(chat, "call");
  await one.store("created", one.register());
  const items = await count("session_history_items", chat);
  const events = await count("session_events", chat);

  await one.store("output", one.record("done"), one.history(10, "refuse the history"));
  expect(String((one.outcome.historyFailure as Error).cause)).toContain("turn write probe");
  expect(await receipts(chat)).toEqual([
    { call: "call", result: expect.objectContaining({ output: "done" }) },
  ]);
  expect(await count("session_history_items", chat)).toBe(items);
  expect(await count("session_events", chat)).toBe(events + 1);

  // Another item at the same position is a conflict, also after the insert.
  const other = call(chat, "other");
  await other.store("created", other.register());
  await other.store("output", other.record("done"), other.history(20, "done"));
  expect(other.outcome.historyFailure).toBeUndefined();
  await one.store("output", one.history(20, "done"));
  expect(String(one.outcome.historyFailure)).toContain("persistence conflict at position 20");
  expect((await receipts(chat)).map((row) => row.call)).toEqual(["call"]);
});

test("a receipt stays until the history holds its call with a later result", async () => {
  const chat = await fixture.attempt();
  const one = call(chat, "call");
  await one.store("created", one.register());
  await one.store("output", one.record("done"));
  const kept = [{ call: "call", result: expect.objectContaining({ output: "done" }) }];

  const result = one.resultItem("done");
  await one.store("output", one.history(10, "done", false, []));
  expect(await receipts(chat)).toEqual(kept);
  await one.store("output", one.history(10, "done", false, [result]));
  expect(await receipts(chat)).toEqual(kept);
  await one.store("output", one.history(11, "done", false, [one.callItem]));
  expect(await receipts(chat)).toEqual(kept);
  await one.store("output", one.history(12, "done", false, [result]));
  expect(await receipts(chat)).toEqual([]);
});

test("a write nobody waited for that fails takes everything with it, and is reported", async () => {
  const chat = await fixture.attempt();
  const one = call(chat, "call");
  await one.store("created", one.register());
  const stored = async () => [
    await receipts(chat),
    await count("session_history_items", chat),
    await count("session_events", chat),
  ];
  const before = await stored();
  const writes = {
    "the receipt": () =>
      one.store("output", one.record("refuse the receipt"), one.history(10, "refuse the receipt")),
    "the clearing": () =>
      one.store(
        "output",
        one.record("refuse the clearing"),
        one.history(10, "refuse the clearing"),
      ),
    "the token count": () =>
      chat.append([event("agent.model.usage", { sourceKey: "refused" })], {
        mutate: {
          rowProjection: "event",
          mutate: async () => true,
          project: async (tx, fence, _events, later) => {
            if (fence.allowed) await setSessionLastInputTokensInTransaction(tx, fence, 666, later);
          },
        },
      }),
  };
  for (const [name, write] of Object.entries(writes)) {
    const error = await write().then(
      () => `${name} was reported as stored`,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(SessionEventPersistenceError);
    expect((error as SessionEventPersistenceError).details.sqlState).toBe("22000");
    expect(await stored()).toEqual(before);
  }
});

test("the first result of a call stays", async () => {
  const chat = await fixture.attempt();
  const one = call(chat, "call");
  await one.store("created", one.register());
  await one.store("output", one.record("first"));
  expect(one.outcome.recorded).toBe(true);
  await one.store("output", one.record("second"));
  expect(one.outcome.recorded).toBe(false);
  expect((await receipts(chat))[0]!.result).toMatchObject({ output: "first" });
});

test("a call registered twice is one receipt, and never two different ones", async () => {
  const chat = await fixture.attempt();
  const one = call(chat, "call");
  await one.store("created", one.register(), one.register());
  await one.store("created", one.register());
  const events = await count("session_events", chat);
  const other = { type: "function_call", callId: "call", name: "other" };
  const conflict = "Pending tool receipt conflicts with the registered call";
  await expect(one.store("created", one.register(other))).rejects.toThrow(conflict);
  // Also when one response holds both.
  const both = call(chat, "both");
  await expect(both.store("created", both.register(), both.register(other))).rejects.toThrow(
    conflict,
  );
  expect(await count("session_events", chat)).toBe(events);
  expect(await receipts(chat)).toHaveLength(1);
});

test("a statement refused as stale repeats a call, its result or a response as a whole", async () => {
  const stored = async (chat: ClaimedAttempt) => ({
    events: await count("session_events", chat),
    items: await count("session_history_items", chat),
  });
  await refuseEachStatementOnce(fixture.proxy, async () => {
    const chat = await fixture.attempt();
    const one = call(chat, "call");
    const { events, items } = await stored(chat);
    return async () => {
      await one.store("created", one.register());
      expect(await receipts(chat)).toEqual([{ call: "call", result: null }]);
      expect(await stored(chat)).toEqual({ events: events + 1, items });
    };
  });
  await refuseEachStatementOnce(fixture.proxy, async () => {
    const chat = await fixture.attempt();
    const one = call(chat, "call");
    await one.store("created", one.register());
    const { events, items } = await stored(chat);
    return async () => {
      await one.store("output", one.record("done"));
      expect(one.outcome.recorded).toBe(true);
      expect(await receipts(chat)).toEqual([
        { call: "call", result: expect.objectContaining({ output: "done" }) },
      ]);
      expect(await stored(chat)).toEqual({ events: events + 1, items });
    };
  });
  await refuseEachStatementOnce(fixture.proxy, async () => {
    const chat = await fixture.attempt();
    const one = call(chat, "call");
    const { events, items } = await stored(chat);
    return async () => {
      const response = await chat.append(
        [
          event("agent.message.completed", { text: "On it", phase: "commentary" }),
          event("agent.toolCall.created", { id: "call" }),
          event("agent.model.usage", { sourceKey: "response" }),
        ],
        {
          mutate: {
            rowProjection: "event",
            mutate: one.register(),
            project: async (tx, fence, _events, later) => {
              if (!fence.allowed) return;
              await setSessionLastInputTokensInTransaction(tx, fence, 77, later);
              await one.history(10, "done", false)(tx, fence, later);
            },
          },
        },
      );
      expect(response.events).toHaveLength(3);
      expect(await stored(chat)).toEqual({ events: events + 3, items: items + 2 });
    };
  });
}, 120_000);

test("a mutation that leaves the tenant stores nothing", async () => {
  const chat = await fixture.attempt();
  const events = await count("session_events", chat);
  for (const setting of ["account_id", "workspace_id"])
    await expect(
      chat.append([event("agent.toolCall.output", { id: "call" })], {
        mutate: {
          rowProjection: "event",
          mutate: async () => true,
          project: async (tx) => {
            await tx.execute(
              sql`select set_config(${`opengeni.${setting}`}, ${crypto.randomUUID()}, true)`,
            );
          },
        },
      }),
    ).rejects.toMatchObject({
      cause: { message: "RLS context not applied on the active backend" },
    });
  expect(await count("session_events", chat)).toBe(events);
});
