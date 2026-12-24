import { afterAll, beforeAll, expect, test } from "bun:test";
import type { SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import { type Database, withWorkspaceRls } from "../src/database";
import { LOSSLESS_JSON_STRING_PREFIX } from "../src/lossless-json";
import { SessionEventPersistenceError } from "../src/persistence-errors";
import {
  type AppendEventInput,
  type SessionEventMutation,
  keepSessionHistoryItemsInTransaction,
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
// history it completes, a response's usage) adds no wait: what it asks first
// leaves with the fence, and what it writes with COMMIT, for the usual case.
// PostgreSQL refuses any other, and the transaction runs again, asking first.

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
    create sequence turn_write_tries;
    grant usage, select, update on turn_write_tries to public;
    create function turn_write_once() returns trigger language plpgsql as $$
    begin
      if nextval('turn_write_tries') = 1 then
        raise exception 'turn write probe' using errcode = split_part(new.item ->> 'output', ' ', 3);
      end if;
      return new;
    end $$;
    create trigger history_once before insert on session_history_items for each row
      when (new.item ->> 'output' like 'refuse once %') execute function turn_write_once();
    create function turn_write_always() returns trigger language plpgsql as $$
    begin
      raise exception 'turn write probe' using errcode = split_part(new.item ->> 'output', ' ', 3);
    end $$;
    create trigger history_always before insert on session_history_items for each row
      when (new.item ->> 'output' like 'refuse always %') execute function turn_write_always();
    create function turn_write_change() returns trigger language plpgsql as $$
    begin
      new.item_ordered := jsonb_set(new.item, '{output}', '"something else"')::json;
      new.item := jsonb_set(new.item, '{output}', '"something else"');
      return new;
    end $$;
    create trigger zz_history_change before insert on session_history_items for each row
      when (new.item ->> 'output' = 'stored differently') execute function turn_write_change();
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
  const outcome: {
    recorded?: boolean;
    historyFailure?: unknown;
    added?: Promise<unknown> | undefined;
  } = {};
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
  const history =
    (
      position: number,
      output: string,
      items: Record<string, unknown>[] = [callItem, resultItem(output)],
      { assume = true, attempt = attemptId } = {},
    ): Mutation =>
    async (tx, fence, later) => {
      if (!fence.allowed) return false;
      const input = {
        ...scope,
        expectedAttemptId: attempt,
        expectedExecutionGeneration: executionGeneration,
        items: items.map((item, index) => ({ position: position + index, item })),
        completedToolCallIds: [callId],
      };
      const kept = await keepSessionHistoryItemsInTransaction(
        tx,
        input,
        fence,
        assume ? later : { unchecked: later.unchecked },
      );
      outcome.added = kept.added;
      return true;
    };
  const store = async (type: "created" | "output", ...mutations: Mutation[]) =>
    await storeIn(undefined, type, ...mutations);
  const storeIn = async (
    db: Database | undefined,
    type: "created" | "output",
    ...mutations: Mutation[]
  ) => {
    outcome.added = undefined;
    outcome.historyFailure = undefined;
    const stored = await chat.append(
      [event(`agent.toolCall.${type}`, { id: callId, output: "text" })],
      {
        ...(db && { db }),
        mutate: { rowProjection: "event", mutate: sessionEventMutationsInOrder(mutations) },
      },
    );
    const { added } = outcome as { added?: Promise<unknown> };
    await added?.catch((error: unknown) => (outcome.historyFailure = error));
    return stored;
  };
  return { register, record, history, store, storeIn, outcome, callItem, resultItem };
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
  expect(registered.waits).toBe(2);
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
  expect(together.waits).toBe(2);
  expect(together.statements).toEqual([
    ...SEMANTIC_FENCE,
    "lock session_pending_tool_calls",
    "lock video_generation_operations",
    "session_pending_tool_calls",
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
  expect(waits).toBe(2);
  expect(statements).toEqual([
    ...SEMANTIC_FENCE,
    "session_events",
    "voice audience",
    "session_pending_tool_calls",
    "session_events",
    "sessions",
    "session_history_items",
    "session_pending_tool_calls",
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

  // Nor when its receipts cannot be cleared: the history then stays out too.
  await one.store("output", one.record("done"));
  const refused = call(chat, "refused");
  await refused.store("created", refused.register());
  await refused.store("output", refused.record("refuse the clearing"), refused.history(10, "done"));
  expect(String((refused.outcome.historyFailure as Error).cause)).toContain("turn write probe");
  expect(await count("session_history_items", chat)).toBe(items);

  // Nor when it belongs to another attempt, whether its insert is waited for or not.
  for (const assume of [true, false]) {
    const late = call(chat, `late-${assume}`);
    const attempt = crypto.randomUUID();
    await late.store("output", late.history(40, "done", undefined, { assume, attempt }));
    expect(String(late.outcome.historyFailure)).toContain("does not match its locked attempt");
  }
  expect(await count("session_history_items", chat)).toBe(items);

  // An item that is stored differently is never acknowledged.
  const changed = call(chat, "changed");
  await changed.store("output", changed.history(30, "stored differently"));
  expect(String(changed.outcome.historyFailure)).toContain("persistence conflict at position 31");

  // Another item at the same position is a conflict, also after the insert.
  const other = call(chat, "other");
  await other.store("created", other.register());
  await other.store("output", other.record("done"), other.history(20, "done"));
  expect(other.outcome.historyFailure).toBeUndefined();
  await one.store("output", one.history(20, "done"));
  expect(String(one.outcome.historyFailure)).toContain("persistence conflict at position 20");
  expect((await receipts(chat)).map((row) => row.call)).toEqual(["call", "refused"]);
  // So is the same item when another turn put it there.
  await shared.admin`
    update session_history_items set turn_id = null
    where session_id = ${chat.sessionId} and position >= 20`;
  await other.store("output", other.history(20, "done"));
  expect(String(other.outcome.historyFailure)).toContain("persistence conflict at position 20");
});

test("a receipt stays until the history holds its call with a later result", async () => {
  const chat = await fixture.attempt();
  const one = call(chat, "call");
  await one.store("created", one.register());
  await one.store("output", one.record("done"));
  const kept = [{ call: "call", result: expect.objectContaining({ output: "done" }) }];

  const result = one.resultItem("done");
  await one.store("output", one.history(10, "done", []));
  expect(await receipts(chat)).toEqual(kept);
  await one.store("output", one.history(10, "done", [result]));
  expect(await receipts(chat)).toEqual(kept);
  await one.store("output", one.history(11, "done", [one.callItem]));
  expect(await receipts(chat)).toEqual(kept);
  await one.store("output", one.history(12, "done", [result]));
  expect(await receipts(chat)).toEqual([]);
});

test("history that is stored already is kept once, and a call with it is settled", async () => {
  const chat = await fixture.attempt();
  const one = call(chat, "call");
  await one.store("created", one.register());
  const settled = () => one.store("output", one.record("done"), one.history(10, "done"));
  await settled();
  const items = await count("session_history_items", chat);
  const events = await count("session_events", chat);

  // The commit's answer was lost, and the whole write comes again.
  await one.store("created", one.register());
  fixture.proxy.reset();
  await settled();
  expect(one.outcome.historyFailure).toBeUndefined();
  // It adds nothing to the footprint the first one added.
  expect(await one.outcome.added).toMatchObject({ rows: 0, jsonBytes: 0 });
  expect(await receipts(chat)).toEqual([]);
  expect(await count("session_history_items", chat)).toBe(items);
  // The write that assumed new rows left nothing behind: not its event either.
  expect(await count("session_events", chat)).toBe(events + 2);
  expect(fixture.proxy.statements().filter((text) => /^begin/i.test(text))).toHaveLength(2);
});

// A deadlock, and a table that a migration is replacing.
test.each(["40P01", "42P01"])(
  "a write that failed for a moment (%s) is repeated as it was, not as an unusual case",
  async (sqlState) => {
    const chat = await fixture.attempt();
    const one = call(chat, "call");
    await one.store("created", one.register());
    await shared.admin`alter sequence turn_write_tries restart`;
    fixture.proxy.reset();
    await one.store("output", one.record("done"), one.history(10, `refuse once ${sqlState}`));
    expect(one.outcome.historyFailure).toBeUndefined();
    // As the history array that holds them grows: with a comma for each.
    const [size] = await shared.admin<{ rows: number; jsonBytes: number }[]>`
      select count(*)::int as rows, sum(octet_length(item_ordered::text) + 1)::int as "jsonBytes"
      from session_history_items where session_id = ${chat.sessionId} and position >= 10`;
    expect(size!.rows).toBe(2);
    expect(await one.outcome.added).toMatchObject(size!);
    expect(await receipts(chat)).toEqual([]);
    const statements = fixture.proxy.statements();
    expect(statements.filter((text) => /^begin/i.test(text))).toHaveLength(2);
    expect(statements.filter((text) => /^savepoint/i.test(text))).toEqual([]);
  },
);

test("a write whose connection was lost is not repeated: it may be stored", async () => {
  const chat = await fixture.attempt();
  const one = call(chat, "call");
  await one.store("created", one.register());
  await shared.admin`alter sequence turn_write_tries restart`;
  fixture.proxy.reset();
  const write = one.store("output", one.record("done"), one.history(10, "refuse once 08P01"));
  await expect(write).rejects.toBeInstanceOf(SessionEventPersistenceError);
  expect(fixture.proxy.statements().filter((text) => /^begin/i.test(text))).toHaveLength(1);
});

test.each(["40P01", "42P01"])(
  "a result survives when its history is refused on every try (%s)",
  async (sqlState) => {
    const chat = await fixture.attempt();
    const one = call(chat, "call");
    await one.store("created", one.register());
    const items = await count("session_history_items", chat);
    const events = await count("session_events", chat);
    fixture.proxy.reset();
    const stored = await one.store(
      "output",
      one.record("done"),
      one.history(10, `refuse always ${sqlState}`),
    );
    expect(stored).toMatchObject({ accepted: true, mutationApplied: true });
    expect(String((one.outcome.historyFailure as Error).cause)).toContain("turn write probe");
    expect(await receipts(chat)).toEqual([
      { call: "call", result: expect.objectContaining({ output: "done" }) },
    ]);
    expect(await count("session_history_items", chat)).toBe(items);
    expect(await count("session_events", chat)).toBe(events + 1);
    const statements = fixture.proxy.statements();
    expect(statements.filter((text) => /^begin/i.test(text))).toHaveLength(3);
    expect(statements.filter((text) => /^savepoint/i.test(text))).toHaveLength(1);
  },
);

test("a write whose COMMIT was never answered is stored once, and reported as unknown", async () => {
  const chat = await fixture.attempt();
  const one = call(chat, "call");
  const items = await count("session_history_items", chat);
  const events = await count("session_events", chat);
  const unanswered = async (write: () => Promise<unknown>) => {
    fixture.proxy.reset();
    fixture.proxy.cutAfter(/^commit/i);
    const failure = await write().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(SessionEventPersistenceError);
    expect((failure as SessionEventPersistenceError).details.sqlState).toBeNull();
    expect(fixture.proxy.statements().filter((text) => /^begin/i.test(text))).toHaveLength(1);
  };
  // Each was stored: a second run would show the same event twice.
  await unanswered(() => one.store("created", one.register()));
  expect(await receipts(chat)).toEqual([{ call: "call", result: null }]);
  expect(await count("session_events", chat)).toBe(events + 1);
  await unanswered(() => one.store("output", one.record("done"), one.history(10, "done")));
  expect(await receipts(chat)).toEqual([]);
  expect(await count("session_history_items", chat)).toBe(items + 2);
  expect(await count("session_events", chat)).toBe(events + 2);
});

test("PostgreSQL clears the same receipts as the history reader does", async () => {
  const chat = await fixture.attempt();
  const other = await fixture.attempt();
  const neighbour = await fixture.attemptIn(chat.grant);
  type Item = Record<string, unknown>;
  const pairs = {
    function_call: "function_call_result",
    computer_call: "computer_call_result",
    shell_call: "shell_call_output",
    apply_patch_call: "apply_patch_call_output",
    tool_search_call: "tool_search_output",
  };
  const cases: Record<string, (id: string) => { type?: string; items: Item[]; callId?: string }> = {
    ...Object.fromEntries(
      Object.entries(pairs).map(([type, result]) => [
        `a ${type}`,
        (callId: string) => ({
          type,
          items: [
            { type, callId },
            { type: result, callId },
          ],
        }),
      ]),
    ),
    "a call of another type": (callId) => ({
      items: [
        { type: "shell_call", callId },
        { type: "function_call_result", callId },
      ],
    }),
    "a result of another type": (callId) => ({
      items: [
        { type: "function_call", callId },
        { type: "shell_call_output", callId },
      ],
    }),
    "a result alone": (callId) => ({ items: [{ type: "function_call_result", callId }] }),
    "a call alone": (callId) => ({ items: [{ type: "function_call", callId }] }),
    "a result before its call": (callId) => ({
      items: [
        { type: "function_call_result", callId },
        { type: "function_call", callId },
      ],
    }),
    "a result before and after its call": (callId) => ({
      items: [
        { type: "function_call_result", callId },
        { type: "function_call", callId },
        { type: "function_call_result", callId },
      ],
    }),
    "another call's result": (callId) => ({
      items: [
        { type: "function_call", callId },
        { type: "function_call_result", callId: `${callId}-other` },
      ],
    }),
    "IDs under other names": (id) => ({
      items: [
        { type: "function_call", call_id: id, id: "item" },
        { type: "function_call_result", providerData: { callId: id }, id: "item" },
      ],
    }),
    "an ID that only the item has": (id) => ({
      items: [
        { type: "function_call", callId: "", id },
        { type: "function_call_result", providerData: { call_id: id } },
      ],
    }),
    "an ID behind another one": (id) => ({
      items: [
        { type: "function_call", callId: "first", call_id: id },
        { type: "function_call_result", callId: id },
      ],
    }),
    "an ID that history keeps in another form": (id) => {
      const callId = `${LOSSLESS_JSON_STRING_PREFIX}${id}`;
      return {
        callId,
        items: [
          { type: "function_call", callId },
          { type: "function_call_result", callId },
        ],
      };
    },
    "no item": () => ({ items: [] }),
  };
  let position = 0;
  const cleared: Record<string, boolean[]> = {};
  for (const [name, build] of Object.entries(cases)) {
    for (const assume of [false, true]) {
      const id = `${Object.keys(cleared).length}-${assume}`;
      const { type = "function_call", items, callId = id } = build(id);
      await shared.admin`
        insert into session_pending_tool_calls
          (account_id, workspace_id, session_id, turn_id, execution_generation, attempt_id,
           call_id, call_type, call_item, result_item, result_recorded_at)
        select ${chat.accountId}, ${chat.workspaceId}, ${chat.sessionId}, ${chat.turnId},
          ${chat.executionGeneration}, ${chat.attemptId}, ${callId}, ${type}, '{}', '{}', now()`;
      const one = call(chat, callId);
      await one.store("output", one.history((position += 10), "", items, { assume }));
      expect(one.outcome.historyFailure).toBeUndefined();
      (cleared[name] ??= []).push(!(await receipts(chat)).some((row) => row.call === callId));
    }
  }
  const settles = Object.entries(cleared).filter(([, [asked]]) => asked);
  expect(settles.map(([name]) => name)).toEqual([
    ...Object.keys(pairs).map((type) => `a ${type}`),
    "a result before and after its call",
    "IDs under other names",
    "an ID that only the item has",
    "an ID that history keeps in another form",
  ]);
  for (const [name, [asked, assumed]] of Object.entries(cleared))
    expect(assumed, name).toBe(asked!);

  // A call without a recorded result stays, whatever history holds.
  const open = call(chat, "open");
  await open.store("created", open.register());
  await open.store("output", open.history((position += 10), "done"));
  expect(await receipts(chat)).toContainEqual({ call: "open", result: null });
  // Nor does a call settle whose own item or result is in another turn.
  for (const moved of [
    ["function_call"],
    ["function_call_result"],
    ["function_call", "function_call_result"],
  ]) {
    const apart = call(chat, `${moved.join(" and ")} in another turn`);
    await apart.store("output", apart.history((position += 10), "done"));
    await shared.admin`
      update session_history_items set turn_id = ${neighbour.turnId}
      where session_id = ${chat.sessionId} and tool_call_id = ${apart.callItem.callId}
        and item ->> 'type' = any(${moved})`;
    await apart.store("created", apart.register());
    await apart.store("output", apart.record("done"), apart.history(1_000, "done", []));
    expect((await receipts(chat)).map((row) => row.call)).toContain(apart.callItem.callId);
  }
  // Only the named calls are settled, and only this turn's.
  const named = call(chat, "named");
  const unnamed = call(chat, "unnamed");
  for (const one of [named, unnamed]) {
    await one.store("created", one.register());
    await one.store("output", one.record("done"));
  }
  await shared.admin`
    insert into session_pending_tool_calls
      (account_id, workspace_id, session_id, turn_id, execution_generation, attempt_id,
       call_id, call_type, call_item, result_item, result_recorded_at)
    select account_id, workspace_id, session_id, ${neighbour.turnId}, execution_generation,
      ${neighbour.attemptId}, call_id, call_type, call_item, result_item, result_recorded_at
    from session_pending_tool_calls where turn_id = ${chat.turnId} and call_id = 'named'`;
  const items = [named, unnamed].flatMap((one) => [one.callItem, one.resultItem("done")]);
  await named.store("output", named.history((position += 10), "done", items));
  const left = (await receipts(chat)).map((row) => row.call);
  expect(left).toContain("unnamed");
  expect(left).not.toContain("named");
  expect((await receipts(neighbour)).map((row) => row.call)).toEqual(["named"]);
  // Nor do items that belong to no turn settle a call, or those of another chat.
  const apart = call(chat, "apart");
  await apart.store("output", apart.history((position += 10), "done"));
  await shared.admin`
    update session_history_items set turn_id = null
    where session_id = ${chat.sessionId} and tool_call_id = 'apart'`;
  await apart.store("created", apart.register());
  await apart.store("output", apart.record("done"), apart.history(1_000, "done", []));
  expect((await receipts(chat)).map((row) => row.call)).toContain("apart");
  const mine = call(chat, "shared");
  await mine.store("created", mine.register());
  await mine.store("output", mine.record("done"));
  const theirs = call(other, "shared");
  await theirs.store("output", theirs.history(10, "done"));
  await mine.store("output", mine.history(1_000, "done", []));
  expect((await receipts(chat)).map((row) => row.call)).toContain("shared");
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
    "the receipt, when a later step reads": () =>
      one.store("output", one.record("refuse the receipt"), async (tx) => {
        await tx.execute(sql`select 1`);
        return true;
      }),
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

  // In a savepoint too, and the transaction around it goes on.
  await withWorkspaceRls(fixture.client.db, chat.workspaceId, async (tx) => {
    await one.storeIn(tx, "created", one.register());
    await expect(one.storeIn(tx, "created", one.register(other))).rejects.toThrow(conflict);
    await both.storeIn(tx, "created", both.register());
  });
  expect(await count("session_events", chat)).toBe(events + 2);
  expect((await receipts(chat)).map((row) => row.call)).toEqual(["call", "both"]);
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
              await one.history(10, "done")(tx, fence, later);
            },
          },
        },
      );
      await one.outcome.added;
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
