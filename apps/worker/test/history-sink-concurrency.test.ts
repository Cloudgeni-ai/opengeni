import { afterAll, expect, mock, test } from "bun:test";

import { Agent, RunContext, type RunItem } from "@openai/agents-core";
import { RunState } from "../../../packages/runtime/src/agent-loop/run-state";

const realDb = await import("@opengeni/db");
// mock.module is process-wide and survives mock.restore(), so the replacement
// only intercepts this file's fake database; later files in the same worker
// process keep writing real history.
const realDbFns = {
  appendSessionHistoryItems: realDb.appendSessionHistoryItems,
  appendSessionHistoryItemsInTransaction: realDb.appendSessionHistoryItemsInTransaction,
  upsertSandboxSessionEnvelope: realDb.upsertSandboxSessionEnvelope,
};
const fakeDb = {};
const fakeTx = { transaction: async (work: (tx: unknown) => Promise<unknown>) => work(fakeTx) };
const appendInTransaction = mock(async (_input: { items: Array<{ position: number }> }) => ({
  jsonBytes: 10,
  rows: 1,
  jsonNodes: 1,
  jsonProperties: 1,
}));
const append = mock(async (_db: unknown, _input: { items: Array<{ position: number }> }) => true);
mock.module("@opengeni/db", () => ({
  ...realDb,
  appendSessionHistoryItemsInTransaction: (
    tx: Parameters<typeof realDbFns.appendSessionHistoryItemsInTransaction>[0],
    input: Parameters<typeof realDbFns.appendSessionHistoryItemsInTransaction>[1],
    fence: Parameters<typeof realDbFns.appendSessionHistoryItemsInTransaction>[2],
  ) =>
    tx === fakeTx
      ? appendInTransaction(input)
      : realDbFns.appendSessionHistoryItemsInTransaction(tx, input, fence),
  appendSessionHistoryItems: (
    db: unknown,
    input: Parameters<typeof realDbFns.appendSessionHistoryItems>[1],
  ) =>
    db === fakeDb
      ? append(db, input)
      : realDbFns.appendSessionHistoryItems(
          db as Parameters<typeof realDbFns.appendSessionHistoryItems>[0],
          input,
        ),
  upsertSandboxSessionEnvelope: async (
    db: unknown,
    input: Parameters<typeof realDbFns.upsertSandboxSessionEnvelope>[1],
  ) =>
    db === fakeDb
      ? undefined
      : await realDbFns.upsertSandboxSessionEnvelope(
          db as Parameters<typeof realDbFns.upsertSandboxSessionEnvelope>[0],
          input,
        ),
}));
const { createTurnHistorySink } = await import("../src/activities/agent-turn/history-sink");
type Deps = import("../src/activities/agent-turn/history-sink").TurnHistorySinkDeps;
afterAll(() => mock.restore());

const counted: string[] = [];
const warned: unknown[] = [];
const observability = {
  warn: (_message: string, details: unknown) => warned.push(details),
  incrementCounter: ({ labels }: { labels: { outcome: string } }) => counted.push(labels.outcome),
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture() {
  const state = { history: [{ type: "message", role: "user", content: "start" }] };
  const sink = createTurnHistorySink({
    observability,
    db: fakeDb,
    accountId: "account",
    workspaceId: "workspace",
    sessionId: "session",
    attemptId: "attempt",
    getTurnId: () => "turn",
    getExecutionGeneration: () => 1,
    getStream: () => ({ state }),
    getModelRunSettings: () => ({}),
    media: {
      retainNativeGeneratedImagesFromHistory: async () => {},
      retainedScreenshotReceiptsByCallId: new Map(),
      generatedImageReceiptsByProviderItemId: new Map(),
    },
  } as unknown as Deps);
  sink.seedHistory([], 0);
  return { sink, state };
}

test("overlapping stream and provider checkpoints append each position once", async () => {
  append.mockClear();
  const entered = deferred();
  const release = deferred();
  append.mockImplementation(async () => {
    entered.resolve();
    await release.promise;
    return true;
  });
  const { sink, state } = fixture();
  const first = sink.reconcileConversationTruth({ requireDurable: true });
  await entered.promise;
  state.history = [...state.history, { type: "message", role: "assistant", content: "answer" }];
  const second = sink.reconcileConversationTruth({ requireDurable: true });
  // Let both callers reach any asynchronous retention/write boundary.
  await new Promise<void>((resolve) => setImmediate(resolve));
  release.resolve();
  await Promise.all([first, second]);
  expect(append.mock.calls.map((call) => call[1].items.map((row) => row.position))).toEqual([
    [0],
    [1],
  ]);
  expect(sink.persistedHistoryCount).toBe(2);
  expect(sink.nextHistoryPosition).toBe(2);
});

test("a combined checkpoint acknowledges history only after the outer commit succeeds", async () => {
  appendInTransaction.mockClear();
  const { sink } = fixture();
  await expect(
    sink.reconcileConversationTruth({
      requireDurable: true,
      persist: async (history) => {
        await history(fakeTx as never, { allowed: true } as never);
        throw new Error("commit acknowledgement failed");
      },
    }),
  ).rejects.toThrow();
  expect(sink.persistedHistoryCount).toBe(0);
  expect(sink.nextHistoryPosition).toBe(0);
  await sink.reconcileConversationTruth({
    requireDurable: true,
    persist: async (history) => {
      await history(fakeTx as never, { allowed: true } as never);
      return true;
    },
  });
  expect(
    appendInTransaction.mock.calls.map(([input]) => input.items.map((row) => row.position)),
  ).toEqual([[0], [0]]);
  expect(sink.persistedHistoryCount).toBe(1);
});

test("an audit-only duplicate cannot acknowledge an unapplied prepared history", async () => {
  const { sink } = fixture();
  await sink.reconcileConversationTruth({ requireDurable: true, persist: async () => false });
  expect(sink.persistedHistoryCount).toBe(0);
  expect(sink.nextHistoryPosition).toBe(0);
});

test("history SQL failure preserves the outer result commit but cannot advance the watermark", async () => {
  appendInTransaction.mockImplementationOnce(async () => {
    throw new Error("history SQL failure");
  });
  const { sink } = fixture();
  let committed = false;
  await expect(
    sink.reconcileConversationTruth({
      requireDurable: true,
      persist: async (history) => {
        await history(fakeTx as never, { allowed: true } as never);
        committed = true;
        return true;
      },
    }),
  ).rejects.toThrow();
  expect(committed).toBe(true);
  expect(sink.persistedHistoryCount).toBe(0);
});

test("prefix failure still commits the result without acknowledging the changed history", async () => {
  const { sink, state } = fixture();
  sink.seedHistory(state.history, 1);
  state.history = [{ type: "message", role: "user", content: "changed" }];
  let committed = false;
  await expect(
    sink.reconcileConversationTruth({
      requireDurable: true,
      persist: async (history) => {
        expect(await history(fakeTx as never, { allowed: true } as never)).toBe(true);
        committed = true;
        return true;
      },
    }),
  ).rejects.toThrow();
  expect(committed).toBe(true);
  expect(sink.persistedHistoryCount).toBe(1);
});

test("a failed checkpoint does not poison a queued durable checkpoint", async () => {
  append.mockClear();
  const entered = deferred();
  const release = deferred();
  let calls = 0;
  append.mockImplementation(async () => {
    if (++calls === 1) {
      entered.resolve();
      await release.promise;
      throw new Error("synthetic storage failure");
    }
    return true;
  });
  const { sink } = fixture();
  const first = sink.reconcileConversationTruth({ requireDurable: true });
  const failure = first.catch((error: unknown) => error);
  await entered.promise;
  const second = sink.reconcileConversationTruth({ requireDurable: true });
  release.resolve();
  expect(await failure).toBeInstanceOf(Error);
  await second;
  expect(sink.persistedHistoryCount).toBe(1);
  expect(append).toHaveBeenCalledTimes(2);
});

test("identical queued checkpoints do not retry an already acknowledged append", async () => {
  append.mockClear();
  append.mockImplementation(async () => true);
  const { sink } = fixture();
  await Promise.all([
    sink.reconcileConversationTruth(),
    sink.reconcileConversationTruth({ requireDurable: true }),
    sink.reconcileConversationTruth({ requireDurable: true }),
  ]);
  expect(append).toHaveBeenCalledTimes(1);
  expect(sink.nextHistoryPosition).toBe(1);
});

test("a skipped input-only checkpoint cannot satisfy a queued durable checkpoint", async () => {
  append.mockClear();
  append.mockImplementation(async () => true);
  const { sink } = fixture();
  await Promise.all([
    sink.reconcileConversationTruth({ skipInputOnlyRows: true }),
    sink.reconcileConversationTruth({ requireDurable: true }),
  ]);
  expect(append).toHaveBeenCalledTimes(1);
  expect(sink.persistedHistoryCount).toBe(1);
});

test("each turn attempt counts once that it compared, and once that a saved item changed", async () => {
  append.mockClear();
  append.mockImplementation(async () => true);
  counted.length = warned.length = 0;
  const { sink, state } = fixture();
  await sink.reconcileConversationTruth({ requireDurable: true });
  await sink.reconcileConversationTruth({ requireDurable: true });
  expect(counted).toEqual(["checked"]);
  expect(warned).toEqual([]);

  state.history = [{ type: "message", role: "user", content: "private words" }];
  for (let save = 0; save < 2; save++) {
    await expect(sink.reconcileConversationTruth({ requireDurable: true })).rejects.toThrow(
      "durable prefix changed at item 0",
    );
  }
  expect(counted).toEqual(["checked", "changed"]);
  // Where and what kind, never the content.
  expect(warned).toEqual([
    {
      workspaceId: "workspace",
      sessionId: "session",
      turnId: "turn",
      itemPosition: 0,
      itemType: "message",
    },
  ]);
});

test("queued checkpoints verify the newly acknowledged prefix before writing", async () => {
  append.mockClear();
  const entered = deferred();
  const release = deferred();
  append.mockImplementation(async () => {
    entered.resolve();
    await release.promise;
    return true;
  });
  const { sink, state } = fixture();
  const first = sink.reconcileConversationTruth({ requireDurable: true });
  await entered.promise;
  state.history = [{ type: "message", role: "user", content: "changed" }];
  const second = sink.reconcileConversationTruth({ requireDurable: true });
  const failure = second.catch((error: unknown) => error);
  release.resolve();
  await first;
  expect(await failure).toBeInstanceOf(Error);
  expect(append).toHaveBeenCalledTimes(1);
});

test("a completed call ID rides every history write until one makes its result durable", async () => {
  append.mockClear();
  append.mockImplementation(async () => true);
  const { sink, state } = fixture();
  const completed = () =>
    append.mock.calls.map(
      ([, input]) => (input as { completedToolCallIds?: string[] }).completedToolCallIds,
    );
  // A native tool search completes before the SDK history holds its pair.
  await sink.reconcileConversationTruth({ completedToolCallIds: ["search-1"] });
  state.history = [
    ...state.history,
    { type: "tool_search_call", id: "ts_1", call_id: "search-1", arguments: {} },
    { type: "tool_search_output", call_id: "search-1", tools: [] },
  ];
  // A write that is not applied keeps the ID for the next one.
  append.mockImplementationOnce(async () => {
    throw new Error("transient history failure");
  });
  await sink.reconcileConversationTruth();
  await sink.reconcileConversationTruth();
  state.history = [...state.history, { type: "message", role: "assistant", content: "found" }];
  await sink.reconcileConversationTruth();
  expect(completed()).toEqual([["search-1"], ["search-1"], ["search-1"], undefined]);
  expect(append.mock.calls.map(([, input]) => input.items.map((row) => row.position))).toEqual([
    [0],
    [1, 2],
    [1, 2],
    [3],
  ]);
});

function runStateFixture(media?: Partial<Deps["media"]>) {
  const user = { type: "message", role: "user", content: "start" } as const;
  const state = new RunState(new RunContext(), [user], new Agent({ name: "test" }), null);
  const sink = createTurnHistorySink({
    observability,
    db: fakeDb,
    accountId: "account",
    workspaceId: "workspace",
    sessionId: "session",
    attemptId: "attempt",
    getTurnId: () => "turn",
    getExecutionGeneration: () => 1,
    getStream: () => ({ state }),
    getModelRunSettings: () => ({}),
    media: {
      retainNativeGeneratedImagesFromHistory: async () => {},
      retainedScreenshotReceiptsByCallId: new Map(),
      generatedImageReceiptsByProviderItemId: new Map(),
      ...media,
    },
  } as unknown as Deps);
  sink.seedHistory([...state.history], 1);
  sink.nextHistoryPosition = 1;
  return { sink, state };
}

/** Adds a response to the run, as the agent loop does. */
function addResponse(state: RunState, ...rawItems: Array<Record<string, unknown>>) {
  state.addResponse(rawItems.map((rawItem) => ({ rawItem }) as unknown as RunItem));
}

const committedWith =
  (positions: number[][]) =>
  async (history: import("@opengeni/db").SessionEventMutation<"event">) => {
    const before = appendInTransaction.mock.calls.length;
    await history(fakeTx as never, { allowed: true } as never);
    positions.push(
      ...appendInTransaction.mock.calls
        .slice(before)
        .map(([input]) => input.items.map((row) => row.position)),
    );
    return true;
  };

test("a reply's history commits with its response", async () => {
  append.mockClear();
  append.mockImplementation(async () => true);
  appendInTransaction.mockClear();
  const { sink, state } = runStateFixture();
  addResponse(
    state,
    { type: "reasoning", content: [] },
    { type: "message", role: "assistant", content: "answer" },
  );
  const withResponse: number[][] = [];
  await sink.reconcileConversationTruth({
    requireDurable: true,
    persist: committedWith(withResponse),
  });
  // The reply's rows ride the response's own write.
  expect(withResponse).toEqual([[1, 2]]);
  expect(sink.persistedHistoryCount).toBe(3);
  // Nothing is written twice when the run goes on.
  await sink.reconcileConversationTruth({ requireDurable: true });
  expect(append).toHaveBeenCalledTimes(0);
  addResponse(state, { type: "message", role: "assistant", content: "more" });
  await sink.reconcileConversationTruth({ requireDurable: true });
  expect(append.mock.calls.map(([, input]) => input.items.map((row) => row.position))).toEqual([
    [3],
  ]);
});

test("a response with a call is saved once every call has its result", async () => {
  append.mockClear();
  append.mockImplementation(async () => true);
  appendInTransaction.mockClear();
  const { sink, state } = runStateFixture();
  // The run has not added the response yet: its call still runs.
  const withResponse: number[][] = [];
  await sink.reconcileConversationTruth({
    requireDurable: true,
    persist: committedWith(withResponse),
  });
  expect(withResponse).toEqual([]);
  expect(sink.persistedHistoryCount).toBe(1);
  addResponse(
    state,
    { type: "message", role: "assistant", content: "checking" },
    { type: "function_call", callId: "call-1", name: "lookup", arguments: "{}" },
    { type: "function_call_result", callId: "call-1", name: "lookup", output: "found" },
  );
  await sink.reconcileConversationTruth({ requireDurable: true });
  expect(append.mock.calls.map(([, input]) => input.items.map((row) => row.position))).toEqual([
    [1, 2, 3],
  ]);
});

test("a call that waits for approval stays out, what was finished beside it is saved", async () => {
  append.mockClear();
  append.mockImplementation(async () => true);
  const { sink, state } = runStateFixture();
  addResponse(
    state,
    { type: "function_call", callId: "call-1", name: "lookup", arguments: "{}" },
    { type: "reasoning", content: [] },
    { type: "function_call", callId: "call-2", name: "send", arguments: "{}" },
    { type: "function_call_result", callId: "call-1", name: "lookup", output: "found" },
  );
  await sink.reconcileConversationTruth({ requireDurable: true });
  const written = append.mock.calls.flatMap(
    ([, input]) => input.items as unknown as Array<{ position: number; item: { callId: string } }>,
  );
  expect(written.map((row) => [row.position, row.item.callId])).toEqual([
    [1, "call-1"],
    [2, "call-1"],
  ]);
});

test("a hosted image is retained before the response that made it is written", async () => {
  append.mockClear();
  append.mockImplementation(async () => true);
  appendInTransaction.mockClear();
  const receipts = new Map<string, unknown>();
  const retainedFrom: Array<Array<Record<string, unknown>>> = [];
  const receipt = { type: "generated_image", artifact: { artifactId: "artifact-1" } };
  const { sink, state } = runStateFixture({
    generatedImageReceiptsByProviderItemId: receipts as never,
    retainNativeGeneratedImagesFromHistory: async (history) => {
      retainedFrom.push([...history]);
      receipts.set("ig_1", receipt);
    },
  });
  addResponse(
    state,
    {
      type: "hosted_tool_call",
      id: "ws_1",
      name: "web_search_call",
      status: "completed",
      providerData: { type: "web_search_call", action: { type: "search", query: "q" } },
    },
    {
      type: "hosted_tool_call",
      id: "ig_1",
      name: "image_generation_call",
      status: "completed",
      output: "aW1hZ2U=",
      providerData: { type: "image_generation_call", result: "aW1hZ2U=" },
    },
    { type: "message", role: "assistant", content: "here it is" },
  );
  const withResponse: number[][] = [];
  await sink.reconcileConversationTruth({
    requireDurable: true,
    persist: committedWith(withResponse),
  });
  // The provider ran both calls: the whole response rides its own write.
  expect(withResponse).toEqual([[1, 2, 3]]);
  expect(sink.persistedHistoryCount).toBe(4);
  // The written row holds the receipt, never the provider's bytes.
  expect(retainedFrom[0]?.map((item) => item.id ?? item.type)).toEqual(["ws_1", "ig_1", "message"]);
  const written = appendInTransaction.mock.calls.at(-1)?.[0].items as unknown as Array<{
    item: Record<string, unknown>;
  }>;
  expect(written[1]?.item).toMatchObject({ id: "ig_1", output: receipt });
  expect(JSON.stringify(written)).not.toContain("aW1hZ2U=");
  // The receipt is part of the row only: the next save finds nothing changed.
  await sink.reconcileConversationTruth({ requireDurable: true });
  expect(append).toHaveBeenCalledTimes(0);
});

test("a reply whose response write is refused is saved by the next write", async () => {
  append.mockClear();
  append.mockImplementation(async () => true);
  const { sink, state } = runStateFixture();
  addResponse(state, { type: "message", role: "assistant", content: "answer" });
  await sink.reconcileConversationTruth({ requireDurable: true, persist: async () => false });
  expect(sink.persistedHistoryCount).toBe(1);
  await sink.reconcileConversationTruth({ requireDurable: true });
  expect(append.mock.calls.map(([, input]) => input.items.map((row) => row.position))).toEqual([
    [1],
  ]);
  expect(sink.persistedHistoryCount).toBe(2);
});
