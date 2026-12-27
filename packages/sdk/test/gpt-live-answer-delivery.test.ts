import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { AzureLiveDataChannel } from "../src/azure-live-transport";
import { createCodexRealtimeV3Bridge } from "../src/codex-realtime-v3";
import type { SessionRealtimeLedgerEntry, SyncSessionRealtimeLedgerRequest } from "../src/types";

type Sent = { type: string; event_id: string; content: string; delegation_id: string | null };

/** The provider's end of a GPT-Live data channel, which answers when told to. */
class Wire extends EventTarget {
  readyState = "open";
  sent: Sent[] = [];
  send(value: string) {
    if (this.readyState !== "open") throw new Error("closed");
    this.sent.push(JSON.parse(value));
  }
  emit(value: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) }));
  }
  /** `named`: OpenAI says which append it means, Azure does not. */
  accept(append: Sent, named = true) {
    this.emit({
      type: `${append.type}ed`,
      event_id: "event_ack",
      ...(named ? { client_event_id: append.event_id } : {}),
    });
  }
  refuse(append: Sent | null) {
    this.emit({
      type: "error",
      event_id: "event_error",
      error: {
        type: "invalid_request_error",
        message: "Refused",
        ...(append ? { client_event_id: append.event_id } : {}),
      },
    });
  }
  drop() {
    this.readyState = "closed";
    this.dispatchEvent(new Event("close"));
  }
  contents() {
    return this.sent.filter((event) => "content" in event).map((event) => event.content);
  }
}

function answer(sequence: number, text: string): SessionRealtimeLedgerEntry {
  return {
    id: `11111111-1111-4111-8111-${String(sequence).padStart(12, "0")}`,
    operationId: `33333333-3333-4333-8333-${String(sequence).padStart(12, "0")}`,
    sequence,
    direction: "outbound",
    kind: "session_update",
    delegationItemId: null,
    text,
    payload: { channel: "speakable" },
    clientAckedAt: null,
    providerAckedAt: null,
  } as unknown as SessionRealtimeLedgerEntry;
}

/** The server's ledger: returns every row no connection has delivered yet. */
function ledger(...rows: SessionRealtimeLedgerEntry[]) {
  return {
    rows,
    delivered: () => rows.filter((row) => row.providerAckedAt !== null).map((row) => row.sequence),
    sync: async (request: SyncSessionRealtimeLedgerRequest) => {
      for (const row of rows) {
        if (row.sequence <= (request.clientAckThroughSequence ?? 0)) row.clientAckedAt ??= "now";
        if (request.providerAckSequences?.includes(row.sequence)) row.providerAckedAt = "now";
      }
      return {
        accepted: [],
        outbound: rows.filter((row) => row.providerAckedAt === null).map((row) => ({ ...row })),
      };
    },
  };
}

function connect(sync: ReturnType<typeof ledger>["sync"]) {
  const wire = new Wire();
  const channel = new AzureLiveDataChannel(wire as unknown as RTCDataChannel);
  const bridge = createCodexRealtimeV3Bridge({
    events: channel.asRtcDataChannel(),
    connectionId: "44444444-4444-4444-8444-444444444444",
    connectionEpoch: 1,
    startupFenceSequence: 0,
    modeVersion: 1,
    owner: {
      browserInstanceId: "browser-test",
      ownerKey: "owner-key-test-11111111-1111-4111-8111-111111111111",
      expectedVersion: 1,
    },
    sync,
  });
  return {
    wire,
    channel,
    bridge,
    end() {
      bridge.close();
      channel.close();
    },
  };
}

function say(channel: AzureLiveDataChannel, text: string, delegationId?: string) {
  channel.send(
    JSON.stringify({
      type: delegationId ? "delegation.context.append" : "session.context.append",
      ...(delegationId ? { delegation_item_id: delegationId } : {}),
      channel: "speakable",
      content: [{ type: "input_text", text }],
    }),
  );
}

/** The person says a few words every half second for `ms`. */
async function talk(wire: Wire, bridge: { flush(): Promise<void> }, ms: number) {
  for (let elapsed = 0; elapsed < ms; elapsed += 500) {
    wire.emit({
      type: "session.input_transcript.delta",
      delta: " and then",
      start_ms: elapsed,
      end_ms: elapsed + 500,
    });
    jest.advanceTimersByTime(500);
    await bridge.flush();
  }
}

/** Lets `ms` pass with the regular ledger polls in between. */
async function pass(bridge: { flush(): Promise<void> }, ms: number) {
  for (let elapsed = 0; elapsed < ms; elapsed += 1_000) {
    jest.advanceTimersByTime(1_000);
    await bridge.flush();
  }
}

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
});

for (const named of [true, false]) {
  const provider = named ? "that names its acknowledgments" : "that does not";

  test(`an answer is delivered once a provider ${provider} accepts it`, async () => {
    const book = ledger(answer(1, "It is done"));
    const { wire, bridge, end } = connect(book.sync);
    await bridge.flush();
    await pass(bridge, 10_000);
    expect(book.delivered()).toEqual([]);
    expect(bridge.quietForMs()).toBeNull();

    wire.accept(wire.sent[0]!, named);
    await pass(bridge, 6_000);
    expect(book.delivered()).toEqual([1]);
    expect(bridge.quietForMs()).not.toBeNull();
    expect(wire.contents()).toEqual(["It is done"]);
    end();
  });

  test(`only the refused one of several answers is sent again by a provider ${provider}`, async () => {
    const book = ledger(answer(1, "One"), answer(2, "Two"), answer(3, "Three"));
    const { wire, bridge, end } = connect(book.sync);
    await bridge.flush();
    expect(wire.contents()).toEqual(["One", "Two", "Three"]);
    wire.accept(wire.sent[0]!, named);
    wire.refuse(wire.sent[1]!);
    wire.accept(wire.sent[2]!, named);
    await pass(bridge, 6_000);
    expect(wire.contents()).toEqual(["One", "Two", "Three", "Two"]);
    expect(wire.sent[3]!.event_id).not.toBe(wire.sent[1]!.event_id);
    expect(book.delivered()).toEqual([1, 3]);

    wire.accept(wire.sent[3]!, named);
    await pass(bridge, 6_000);
    expect(book.delivered()).toEqual([1, 2, 3]);
    expect(bridge.snapshot().lastError).toBeNull();
    end();
  });
}

test("an unnamed acknowledgment that comes before a refusal is moved to the answer it was for", async () => {
  const book = ledger(answer(1, "One"), answer(2, "Two"));
  const { wire, bridge, end } = connect(book.sync);
  await bridge.flush();
  wire.accept(wire.sent[1]!, false);
  wire.refuse(wire.sent[0]!);
  await pass(bridge, 6_000);
  expect(wire.contents()).toEqual(["One", "Two", "One"]);
  expect(book.delivered()).toEqual([2]);
  end();
});

test("a third refusal is final here, is shown, and leaves the answer to the next connection", async () => {
  const book = ledger(answer(1, "One"), answer(2, "Two"));
  const first = connect(book.sync);
  await first.bridge.flush();
  first.wire.accept(first.wire.sent[1]!);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    expect(first.bridge.snapshot().lastError).toBeNull();
    first.wire.refuse(first.wire.sent.filter((sent) => sent.content === "One").at(-1)!);
    await pass(first.bridge, 6_000);
  }
  expect(first.wire.contents()).toEqual(["One", "Two", "One", "One"]);
  expect(first.bridge.snapshot().lastError).toBe("Refused");
  expect(book.delivered()).toEqual([2]);
  // It no longer holds up a planned replacement.
  expect(first.bridge.quietForMs()).not.toBeNull();
  first.end();

  const second = connect(book.sync);
  await second.bridge.flush();
  expect(second.wire.contents()).toEqual(["One"]);
  second.end();
});

test("the last attempt drops a delegation the provider may not know", () => {
  const wire = new Wire();
  const channel = new AzureLiveDataChannel(wire as unknown as RTCDataChannel);
  wire.emit({ type: "session.delegation.created", delegation: { id: "task-1", target: "client" } });
  say(channel, "Done", "task-1");
  wire.refuse(wire.sent[0]!);
  jest.advanceTimersByTime(1_000);
  wire.refuse(wire.sent[1]!);
  jest.advanceTimersByTime(1_999);
  expect(wire.sent).toHaveLength(2);
  jest.advanceTimersByTime(1);
  expect(wire.sent.map((sent: Sent) => sent.delegation_id)).toEqual(["task-1", "task-1", null]);
  channel.close();
});

test("what follows a refused answer waits for its retry", () => {
  const { wire, channel, end } = connect(ledger().sync);
  say(channel, "One");
  wire.refuse(wire.sent[0]!);
  say(channel, "Two");
  expect(wire.contents()).toEqual(["One"]);
  jest.advanceTimersByTime(1_000);
  expect(wire.contents()).toEqual(["One", "One", "Two"]);
  end();
});

test("answers that arrive on standby wait, and go out in order when the session resumes", async () => {
  const book = ledger(answer(1, "One"), answer(2, "Two"));
  const { wire, bridge, end } = connect(book.sync);
  wire.emit({ type: "session.paused" });
  await bridge.flush();
  await pass(bridge, 60_000);
  expect(wire.sent).toEqual([]);
  expect(book.delivered()).toEqual([]);

  wire.emit({ type: "session.resumed" });
  // The person woke it by speaking, so the answers wait for them to finish.
  expect(wire.contents()).toEqual([]);
  await pass(bridge, 3_000);
  expect(wire.contents()).toEqual(["One", "Two"]);
  for (const sent of [...wire.sent]) wire.accept(sent);
  await pass(bridge, 6_000);
  expect(wire.contents()).toEqual(["One", "Two"]);
  expect(book.delivered()).toEqual([1, 2]);
  end();
});

test("standby neither resends nor assumes an answer sent just before it", async () => {
  const book = ledger(answer(1, "One"));
  const { wire, bridge, end } = connect(book.sync);
  await bridge.flush();
  wire.emit({ type: "session.paused" });
  await pass(bridge, 60_000);
  wire.emit({ type: "session.resumed" });
  await pass(bridge, 6_000);
  expect(wire.contents()).toEqual(["One"]);
  expect(book.delivered()).toEqual([]);
  wire.accept(wire.sent[0]!);
  await pass(bridge, 6_000);
  expect(book.delivered()).toEqual([1]);
  end();
});

test("a refusal during standby is retried when the session resumes", () => {
  const { wire, channel, end } = connect(ledger().sync);
  say(channel, "One");
  wire.emit({ type: "session.paused" });
  wire.refuse(wire.sent[0]!);
  jest.advanceTimersByTime(10_000);
  expect(wire.sent).toHaveLength(1);
  wire.emit({ type: "session.resumed" });
  jest.advanceTimersByTime(3_000);
  expect(wire.contents()).toEqual(["One", "One"]);
  end();
});

for (const waiting of ["on standby", "for a retry", "for an acknowledgment"] as const) {
  test(`a connection that drops while an answer waits ${waiting} leaves it to the next`, async () => {
    const book = ledger(answer(1, "One"));
    const first = connect(book.sync);
    if (waiting === "on standby") first.wire.emit({ type: "session.paused" });
    await first.bridge.flush();
    if (waiting === "for a retry") first.wire.refuse(first.wire.sent[0]!);
    const sent = first.wire.sent.length;
    first.wire.drop();
    await pass(first.bridge, 60_000);
    expect(first.wire.sent).toHaveLength(sent);
    expect(book.delivered()).toEqual([]);
    first.end();

    const second = connect(book.sync);
    await second.bridge.flush();
    second.wire.accept(second.wire.sent[0]!);
    await pass(second.bridge, 6_000);
    expect(second.wire.contents()).toEqual(["One"]);
    expect(book.delivered()).toEqual([1]);
    second.end();
  });
}

test("closing refuses what is still open without an error in the call or another attempt", async () => {
  const book = ledger(answer(1, "One"));
  const { wire, channel, bridge, end } = connect(book.sync);
  await bridge.flush();
  const drained = channel.drain();
  wire.refuse(wire.sent[0]!);
  jest.advanceTimersByTime(2_000);
  wire.emit({ type: "session.closed" });
  await drained;
  await bridge.flush();
  expect(wire.contents()).toEqual(["One"]);
  expect(bridge.snapshot().lastError).toBeNull();
  expect(book.delivered()).toEqual([]);
  end();
});

test("an acknowledgment that never comes does not hold up the call for good", async () => {
  const book = ledger(answer(1, "One"));
  const { wire, bridge, end } = connect(book.sync);
  await bridge.flush();
  wire.emit({ type: "session.output_transcript.delta", delta: "Hi", start_ms: 0, end_ms: 5 });
  await pass(bridge, 29_000);
  expect(bridge.quietForMs()).toBeNull();
  await pass(bridge, 7_000);
  expect(book.delivered()).toEqual([1]);
  expect(wire.contents()).toEqual(["One"]);
  end();
});

test("an answer sent before the first wake is not assumed accepted", async () => {
  // A session can start on standby, which only its first `session.resumed` shows.
  const book = ledger(answer(1, "One"));
  const { wire, bridge, end } = connect(book.sync);
  await bridge.flush();
  await pass(bridge, 120_000);
  expect(book.delivered()).toEqual([]);
  wire.emit({ type: "session.resumed" });
  await pass(bridge, 29_000);
  expect(book.delivered()).toEqual([]);
  wire.accept(wire.sent[0]!);
  await pass(bridge, 6_000);
  expect(book.delivered()).toEqual([1]);
  expect(wire.contents()).toEqual(["One"]);
  end();
});

test("a late reply to the first send does not count for the second", async () => {
  const book = ledger(answer(1, "One"));
  const { wire, bridge, end } = connect(book.sync);
  await bridge.flush();
  wire.refuse(wire.sent[0]!);
  await pass(bridge, 2_000);
  expect(wire.sent).toHaveLength(2);
  wire.accept(wire.sent[0]!);
  await pass(bridge, 10_000);
  expect(book.delivered()).toEqual([]);
  end();
});

test("an error that names no answer is shown, and open answers then need an acknowledgment", async () => {
  const book = ledger(answer(1, "One"));
  const { wire, bridge, end } = connect(book.sync);
  await bridge.flush();
  wire.refuse(null);
  expect(bridge.snapshot().lastError).toBe("Refused");
  await pass(bridge, 60_000);
  expect(book.delivered()).toEqual([]);
  wire.accept(wire.sent[0]!);
  await pass(bridge, 6_000);
  expect(book.delivered()).toEqual([1]);
  end();
});

test("an answer that arrives while the person speaks waits until they pause", async () => {
  const book = ledger();
  const { wire, bridge, end } = connect(book.sync);
  await talk(wire, bridge, 2_000);
  book.rows.push(answer(1, "One"), answer(2, "Two"));
  await talk(wire, bridge, 6_000);
  expect(wire.contents()).toEqual([]);
  expect(book.delivered()).toEqual([]);
  // A planned replacement of the connection does not take this for a quiet moment.
  expect(bridge.quietForMs()).toBeNull();

  await pass(bridge, 3_000);
  expect(wire.contents()).toEqual(["One", "Two"]);
  for (const sent of [...wire.sent]) wire.accept(sent);
  await pass(bridge, 6_000);
  expect(book.delivered()).toEqual([1, 2]);
  expect(wire.contents()).toEqual(["One", "Two"]);
  end();
});

test("an answer goes out at once when nobody is speaking", async () => {
  const book = ledger();
  const { wire, bridge, end } = connect(book.sync);
  await talk(wire, bridge, 2_000);
  await pass(bridge, 3_000);
  book.rows.push(answer(1, "One"));
  await bridge.flush();
  expect(wire.contents()).toEqual(["One"]);
  end();
});

test("a person who never pauses holds an answer for fifteen seconds", async () => {
  const book = ledger();
  const { wire, bridge, end } = connect(book.sync);
  await talk(wire, bridge, 1_000);
  book.rows.push(answer(1, "One"));
  await talk(wire, bridge, 14_500);
  expect(wire.contents()).toEqual([]);
  await talk(wire, bridge, 1_500);
  expect(wire.contents()).toEqual(["One"]);
  end();
});

test("silent context does not wait for the person to pause, unless an answer before it does", async () => {
  const silent = (sequence: number, text: string) => ({
    ...answer(sequence, text),
    payload: { channel: null },
  });
  const book = ledger();
  const { wire, bridge, end } = connect(book.sync);
  await talk(wire, bridge, 1_000);
  book.rows.push(silent(1, "Note"));
  await talk(wire, bridge, 500);
  expect(wire.contents()).toEqual(["Note"]);
  book.rows.push(answer(2, "Question"), silent(3, "Its outcome"));
  await talk(wire, bridge, 2_000);
  expect(wire.contents()).toEqual(["Note"]);
  await pass(bridge, 3_000);
  expect(wire.contents()).toEqual(["Note", "Question", "Its outcome"]);
  end();
});

test("an answer held while the person speaks reaches the next connection if this one drops", async () => {
  const book = ledger();
  const first = connect(book.sync);
  await talk(first.wire, first.bridge, 1_000);
  book.rows.push(answer(1, "One"));
  await talk(first.wire, first.bridge, 1_000);
  first.wire.drop();
  await pass(first.bridge, 20_000);
  expect(first.wire.contents()).toEqual([]);
  expect(book.delivered()).toEqual([]);
  first.end();

  const second = connect(book.sync);
  await second.bridge.flush();
  expect(second.wire.contents()).toEqual(["One"]);
  second.end();
});

test("an answer held at a planned replacement is left to the new session", async () => {
  const book = ledger();
  const { wire, bridge, end } = connect(book.sync);
  await bridge.flush();
  book.rows.push(answer(1, "One"));
  await bridge.flush();
  await talk(wire, bridge, 1_000);
  book.rows.push(answer(2, "Two"));
  await talk(wire, bridge, 1_000);
  expect(wire.contents()).toEqual(["One"]);

  // The answer already sent is waited for, the held one is not.
  bridge.handover("switching");
  expect(bridge.deliveriesSettled()).toBe(false);
  wire.accept(wire.sent[0]!);
  await pass(bridge, 6_000);
  expect(bridge.deliveriesSettled()).toBe(true);
  // The person has paused, and still nothing more is said here.
  await pass(bridge, 20_000);
  expect(wire.contents()).toEqual(["One"]);
  expect(book.delivered()).toEqual([1]);
  end();
});

test("an answer held at a replacement that is dropped is said after all, once", async () => {
  const book = ledger();
  const { wire, bridge, end } = connect(book.sync);
  await talk(wire, bridge, 1_000);
  book.rows.push(answer(1, "One"));
  await talk(wire, bridge, 1_000);
  bridge.handover("switching");
  await pass(bridge, 5_000);
  expect(wire.contents()).toEqual([]);

  bridge.handover(null);
  await pass(bridge, 1_000);
  expect(wire.contents()).toEqual(["One"]);
  wire.accept(wire.sent[0]!);
  await pass(bridge, 6_000);
  expect(book.delivered()).toEqual([1]);
  expect(wire.contents()).toEqual(["One"]);
  end();
});
