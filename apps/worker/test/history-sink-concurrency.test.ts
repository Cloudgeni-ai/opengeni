import { afterAll, expect, mock, test } from "bun:test";

const realDb = await import("@opengeni/db");
// mock.module is process-wide and survives mock.restore(), so the replacement
// only intercepts this file's fake database; later files in the same worker
// process keep writing real history.
const realDbFns = {
  appendSessionHistoryItems: realDb.appendSessionHistoryItems,
  keepSessionHistoryItemsInTransaction: realDb.keepSessionHistoryItemsInTransaction,
  upsertSandboxSessionEnvelope: realDb.upsertSandboxSessionEnvelope,
};
const fakeDb = {};
const fakeTx = {};
const appendInTransaction = mock(async (_input: { items: Array<{ position: number }> }) => ({
  jsonBytes: 10,
  rows: 1,
  jsonNodes: 1,
  jsonProperties: 1,
}));
const append = mock(async (_db: unknown, _input: { items: Array<{ position: number }> }) => true);
mock.module("@opengeni/db", () => ({
  ...realDb,
  keepSessionHistoryItemsInTransaction: async (
    ...args: Parameters<typeof realDbFns.keepSessionHistoryItemsInTransaction>
  ) => {
    const [tx, input] = args;
    if (tx !== fakeTx) return await realDbFns.keepSessionHistoryItemsInTransaction(...args);
    const added = appendInTransaction(input);
    added.catch(() => undefined);
    return { added };
  },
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
const { TurnAttemptFencedError } = await import("../src/activities/turn-attempt-fenced");
type Deps = import("../src/activities/agent-turn/history-sink").TurnHistorySinkDeps;
afterAll(() => mock.restore());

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
        await history(fakeTx as never, { allowed: true } as never, {} as never);
        throw new Error("commit acknowledgement failed");
      },
    }),
  ).rejects.toThrow();
  expect(sink.persistedHistoryCount).toBe(0);
  expect(sink.nextHistoryPosition).toBe(0);
  await sink.reconcileConversationTruth({
    requireDurable: true,
    persist: async (history) => {
      await history(fakeTx as never, { allowed: true } as never, {} as never);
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
        await history(fakeTx as never, { allowed: true } as never, {} as never);
        committed = true;
        return true;
      },
    }),
  ).rejects.toThrow();
  expect(committed).toBe(true);
  expect(sink.persistedHistoryCount).toBe(0);
});

test("history that was rolled back with its response cannot fail the checkpoint", async () => {
  appendInTransaction.mockImplementationOnce(async () => {
    throw new Error("the transaction was rolled back");
  });
  const { sink } = fixture();
  await sink.reconcileConversationTruth({
    requireDurable: true,
    persist: async (history) => {
      await history(fakeTx as never, { allowed: true } as never, {} as never);
      return false;
    },
  });
  expect(sink.persistedHistoryCount).toBe(0);
  expect(sink.nextHistoryPosition).toBe(0);
});

test("history stored with a response counts towards compaction, and nothing else does", async () => {
  const small = { jsonBytes: 0, rows: 0, jsonNodes: 0, jsonProperties: 0 };
  const rows = Math.floor(
    realDb.ACTIVE_SESSION_HISTORY_LIMITS.rows * realDb.ACTIVE_SESSION_HISTORY_COMPACTION_RATIO,
  );
  const { sink } = fixture();
  sink.seedHistoryFootprint({ ...small, rows: rows - 1 }, null);
  const store = async (applied: boolean) =>
    await sink.reconcileConversationTruth({
      requireDurable: true,
      persist: async (history) => {
        await history(fakeTx as never, { allowed: true } as never, {} as never);
        return applied;
      },
    });
  await store(false);
  expect(sink.historyFootprintCompactionSignal()).toBeNull();
  await store(true);
  expect(sink.historyFootprintCompactionSignal()).toMatchObject({
    dimension: "rows",
    actual: rows,
  });
});

test("an attempt that lost its turn stores no history with its response", async () => {
  appendInTransaction.mockClear();
  const { sink } = fixture();
  const checkpoint = sink.reconcileConversationTruth({
    requireDurable: true,
    persist: async (history) =>
      await history(fakeTx as never, { allowed: false } as never, {} as never),
  });
  await expect(checkpoint).rejects.toMatchObject({ cause: expect.any(TurnAttemptFencedError) });
  expect(appendInTransaction).not.toHaveBeenCalled();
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
        expect(await history(fakeTx as never, { allowed: true } as never, {} as never)).toBe(true);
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

/** The SDK's run state shape: history is computed from its generated items. */
class FakeRunState {
  _originalInput: Array<Record<string, unknown>> = [
    { type: "message", role: "user", content: "start" },
  ];
  _generatedItems: Array<{ type: string; rawItem: Record<string, unknown> }> = [];
  get history() {
    return [...this._originalInput, ...this._generatedItems.map((item) => item.rawItem)];
  }
}

function runStateFixture(media?: Partial<Deps["media"]>) {
  const state = new FakeRunState();
  const sink = createTurnHistorySink({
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
  sink.seedHistory(state.history, 1);
  sink.nextHistoryPosition = 1;
  return { sink, state };
}

const committedWith =
  (positions: number[][]) =>
  async (history: import("@opengeni/db").SessionEventMutation<"event">) => {
    const before = appendInTransaction.mock.calls.length;
    await history(fakeTx as never, { allowed: true } as never, {} as never);
    positions.push(
      ...appendInTransaction.mock.calls
        .slice(before)
        .map(([input]) => input.items.map((row) => row.position)),
    );
    return true;
  };

test("a reply's history commits with its response, before the SDK adds it", async () => {
  append.mockClear();
  append.mockImplementation(async () => true);
  appendInTransaction.mockClear();
  const { sink, state } = runStateFixture();
  const reasoning = { type: "reasoning_item", rawItem: { type: "reasoning", content: [] } };
  const reply = {
    type: "message_output_item",
    rawItem: { type: "message", role: "assistant", content: "answer" },
  };
  const withResponse: number[][] = [];
  await sink.reconcileConversationTruth({
    requireDurable: true,
    persist: committedWith(withResponse),
    responseItems: [reasoning, reply],
  });
  // The reply's rows ride the response's own write.
  expect(withResponse).toEqual([[1, 2]]);
  expect(sink.persistedHistoryCount).toBe(3);
  // Checkpoints before the SDK adds them read history with them: no prefix
  // failure and nothing written twice.
  await sink.reconcileConversationTruth({ requireDurable: true });
  expect(append).toHaveBeenCalledTimes(0);
  // The SDK adds the same items, then the run goes on.
  state._generatedItems = [reasoning, reply];
  await sink.reconcileConversationTruth({ requireDurable: true });
  expect(append).toHaveBeenCalledTimes(0);
  state._generatedItems = [
    ...state._generatedItems,
    {
      type: "message_output_item",
      rawItem: { type: "message", role: "assistant", content: "more" },
    },
  ];
  await sink.reconcileConversationTruth({ requireDurable: true });
  expect(append.mock.calls.map(([, input]) => input.items.map((row) => row.position))).toEqual([
    [3],
  ]);
});

test("a response with a tool call leaves its history to the tool result", async () => {
  appendInTransaction.mockClear();
  const { sink } = runStateFixture();
  const withResponse: number[][] = [];
  await sink.reconcileConversationTruth({
    requireDurable: true,
    persist: committedWith(withResponse),
    responseItems: [
      {
        type: "message_output_item",
        rawItem: { type: "message", role: "assistant", content: "checking" },
      },
      {
        type: "tool_call_item",
        rawItem: { type: "function_call", callId: "call-1", name: "lookup", arguments: "{}" },
      },
    ],
  });
  expect(withResponse).toEqual([]);
  expect(sink.persistedHistoryCount).toBe(1);
});

test("a reply beside a provider-settled hosted call commits with its response, its image retained first", async () => {
  append.mockClear();
  append.mockImplementation(async () => true);
  appendInTransaction.mockClear();
  const receipts = new Map<string, unknown>();
  const retainedFrom: Array<Array<Record<string, unknown>>> = [];
  const receipt = { type: "generated_image", artifact: { artifactId: "artifact-1" } };
  const { sink, state } = runStateFixture({
    generatedImageReceiptsByProviderItemId: receipts as never,
    retainNativeGeneratedImagesFromHistory: async (history) => {
      retainedFrom.push(history);
      receipts.set("ig_1", receipt);
    },
  });
  const search = {
    type: "tool_call_item",
    rawItem: {
      type: "hosted_tool_call",
      id: "ws_1",
      name: "web_search_call",
      status: "completed",
      providerData: { type: "web_search_call", action: { type: "search", query: "q" } },
    },
  };
  const image = {
    type: "tool_call_item",
    rawItem: {
      type: "hosted_tool_call",
      id: "ig_1",
      name: "image_generation_call",
      status: "completed",
      output: "aW1hZ2U=",
      providerData: { type: "image_generation_call", result: "aW1hZ2U=" },
    },
  };
  const reply = {
    type: "message_output_item",
    rawItem: { type: "message", role: "assistant", content: "here it is" },
  };
  const withResponse: number[][] = [];
  await sink.reconcileConversationTruth({
    requireDurable: true,
    persist: committedWith(withResponse),
    responseItems: [search, image, reply],
  });
  // The provider ran both calls: the whole response rides its own write.
  expect(withResponse).toEqual([[1, 2, 3]]);
  expect(sink.persistedHistoryCount).toBe(4);
  // The image was retained from that history before it was written, and the
  // written row holds the receipt, never the provider's bytes.
  expect(retainedFrom[0]?.map((item) => item.id ?? item.type)).toEqual([
    "message",
    "ws_1",
    "ig_1",
    "message",
  ]);
  const written = appendInTransaction.mock.calls.at(-1)?.[0].items as unknown as Array<{
    item: Record<string, unknown>;
  }>;
  expect(written[1]?.item).toMatchObject({ id: "ig_1", output: receipt });
  expect(JSON.stringify(written)).not.toContain("aW1hZ2U=");
  // Once the SDK holds the same items, nothing is written twice.
  state._generatedItems = [search, image, reply];
  await sink.reconcileConversationTruth({ requireDurable: true });
  expect(append).toHaveBeenCalledTimes(0);
});

test("a hosted call still awaiting a response leaves its history to a later write", async () => {
  appendInTransaction.mockClear();
  const { sink } = runStateFixture();
  const withResponse: number[][] = [];
  await sink.reconcileConversationTruth({
    requireDurable: true,
    persist: committedWith(withResponse),
    responseItems: [
      {
        type: "tool_call_item",
        rawItem: {
          type: "hosted_tool_call",
          id: "mcpr_1",
          name: "mcp_approval_request",
          status: "in_progress",
          providerData: { type: "mcp_approval_request", server_label: "docs" },
        },
      },
      {
        type: "message_output_item",
        rawItem: { type: "message", role: "assistant", content: "may I?" },
      },
    ],
  });
  expect(withResponse).toEqual([]);
  expect(sink.persistedHistoryCount).toBe(1);
});

test("a reply whose response write is refused is not carried", async () => {
  append.mockClear();
  append.mockImplementation(async () => true);
  const { sink } = runStateFixture();
  await sink.reconcileConversationTruth({
    requireDurable: true,
    persist: async () => false,
    responseItems: [
      {
        type: "message_output_item",
        rawItem: { type: "message", role: "assistant", content: "answer" },
      },
    ],
  });
  expect(sink.persistedHistoryCount).toBe(1);
  await sink.reconcileConversationTruth({ requireDurable: true });
  expect(append).toHaveBeenCalledTimes(0);
  expect(sink.persistedHistoryCount).toBe(1);
});
