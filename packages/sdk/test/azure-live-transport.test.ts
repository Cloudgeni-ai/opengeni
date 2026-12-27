import { expect, test } from "bun:test";
import { AzureLiveDataChannel } from "../src/azure-live-transport";
import { createCodexRealtimeV3Bridge } from "../src/codex-realtime-v3";
import { parseCodexRealtimeV3Event } from "@opengeni/contracts/codex-realtime-v3";
import type { SyncSessionRealtimeLedgerRequest } from "../src/types";
class Wire extends EventTarget {
  readyState = "open";
  sent: Record<string, unknown>[] = [];
  send(value: string) {
    this.sent.push(JSON.parse(value));
  }
  emit(value: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) }));
  }
}
function fixture(
  timeout = 5_000,
  hold: ConstructorParameters<typeof AzureLiveDataChannel>[2] = {
    initialMs: 0,
    settleMs: 0,
    maxMs: 0,
  },
) {
  const raw = new Wire();
  const channel = new AzureLiveDataChannel(raw as unknown as RTCDataChannel, timeout, hold);
  const received: any[] = [];
  channel.addEventListener("message", (event) =>
    received.push(JSON.parse((event as MessageEvent).data)),
  );
  return { raw, channel, received };
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
test("interleaved fragments retain order and delegation flushes its input", async () => {
  const { raw, channel, received } = fixture();
  raw.emit({ type: "session.input_transcript.delta", delta: "Build ", start_ms: 0, end_ms: 10 });
  raw.emit({ type: "session.input_transcript.delta", delta: "the page", start_ms: 10, end_ms: 20 });
  raw.emit({ type: "session.output_transcript.delta", delta: "On it", start_ms: 20, end_ms: 30 });
  raw.emit({
    type: "session.delegation.created",
    delegation: { id: "delegation-1", target: "client" },
    offset_ms: 30,
  });
  expect(received.map((v) => v.type)).toEqual([
    "transcript.segment",
    "transcript.segment",
    "delegation.created",
  ]);
  expect(received[0].turn.transcript).toBe("Build the page");
  expect(received[1].turn.transcript).toBe("On it");
  // Azure delegations carry no content; the user's words since the last
  // delegation become the delegation input, so the server can name the request.
  expect(received[2].item.content).toEqual([{ type: "input_text", text: "Build the page" }]);
  for (const event of received)
    expect(parseCodexRealtimeV3Event(JSON.stringify(event)).ok).toBe(true);
  const parsed = parseCodexRealtimeV3Event(JSON.stringify(received[2]));
  expect(
    parsed.ok && parsed.event.type === "delegation.created" && parsed.event.inputTranscript,
  ).toBe("Build the page");
  raw.emit({
    type: "session.delegation.created",
    delegation: { id: "delegation-2", target: "client" },
  });
  await sleep(5);
  expect(received.at(-1).item.content).toEqual([]);
  channel.close();
});
test("a delegation before the caller's words waits for their trailing transcript", async () => {
  const { raw, channel, received } = fixture(5_000, { initialMs: 40, settleMs: 40, maxMs: 400 });
  raw.emit({
    type: "session.delegation.created",
    delegation: { id: "delegation-1", target: "client" },
    offset_ms: 5,
  });
  expect(received).toEqual([]);
  await sleep(20);
  raw.emit({ type: "session.input_transcript.delta", delta: "Open the ", start_ms: 0, end_ms: 10 });
  await sleep(25);
  raw.emit({ type: "session.input_transcript.delta", delta: "report", start_ms: 10, end_ms: 20 });
  // Each fragment extends the wait; past the first 40 ms it is still held.
  await sleep(25);
  expect(received).toEqual([]);
  await sleep(40);
  expect(received.map((value) => value.type)).toEqual(["transcript.segment", "delegation.created"]);
  expect(received[1].item).toMatchObject({
    id: "delegation-1",
    content: [{ type: "input_text", text: "Open the report" }],
  });
  expect(received[1].offset_ms).toBe(5);
  channel.close();
});
test("a held delegation is released empty after the wait, by the next delegation or at close", async () => {
  const { raw, channel, received } = fixture(5_000, { initialMs: 30, settleMs: 30, maxMs: 60 });
  raw.emit({ type: "session.delegation.created", delegation: { id: "a", target: "client" } });
  await sleep(50);
  expect(received.map((value) => [value.item.id, value.item.content])).toEqual([["a", []]]);

  raw.emit({ type: "session.delegation.created", delegation: { id: "b", target: "client" } });
  raw.emit({ type: "session.delegation.created", delegation: { id: "b", target: "client" } });
  raw.emit({ type: "session.delegation.created", delegation: { id: "c", target: "client" } });
  expect(received.map((value) => value.item.id)).toEqual(["a", "b"]);
  raw.emit({ type: "session.closed" });
  expect(received.map((value) => value.item.id)).toEqual(["a", "b", "c"]);
  channel.close();
});
test("speech keeps extending a held delegation only up to its cap", async () => {
  const { raw, channel, received } = fixture(5_000, { initialMs: 30, settleMs: 30, maxMs: 70 });
  raw.emit({ type: "session.delegation.created", delegation: { id: "a", target: "client" } });
  for (let index = 0; index < 6; index += 1) {
    await sleep(15);
    raw.emit({ type: "session.input_transcript.delta", delta: "x", start_ms: 0, end_ms: 1 });
  }
  expect(received.some((value) => value.type === "delegation.created")).toBe(true);
  channel.close();
});
test("quiet and speakable context preserve the exact delegation identity", () => {
  const { raw, channel } = fixture();
  raw.emit({ type: "session.delegation.created", delegation: { id: "task-1", target: "client" } });
  channel.send(
    JSON.stringify({
      type: "session.context.append",
      content: [{ type: "input_text", text: "context" }],
    }),
  );
  channel.send(
    JSON.stringify({
      type: "delegation.context.append",
      delegation_item_id: "task-1",
      channel: "speakable",
      content: [{ type: "input_text", text: "Done" }],
    }),
  );
  expect(raw.sent).toEqual([
    {
      type: "session.thinking.append",
      event_id: expect.stringMatching(/^context_/),
      content: "context",
      delegation_id: null,
    },
    {
      type: "session.commentary.append",
      event_id: expect.stringMatching(/^context_/),
      content: "Done",
      delegation_id: "task-1",
    },
  ]);
  channel.close();
});
test("graceful close drains final provider fragments before returning", async () => {
  const { raw, channel, received } = fixture();
  const drained = channel.drain();
  expect(raw.sent).toEqual([{ type: "session.close" }]);
  raw.emit({
    type: "session.output_transcript.delta",
    delta: "Final words",
    start_ms: 0,
    end_ms: 5,
  });
  raw.emit({ type: "session.closed", usage: { seconds: 15 } });
  await drained;
  expect(received[0].turn.transcript).toBe("Final words");
  channel.close();
  raw.emit({ type: "session.started", session: { id: "late" } });
  expect(received).toHaveLength(1);
});

test("uncertain close can be retried without losing late fragments or resending close", async () => {
  const { raw, channel, received } = fixture(5);
  await expect(channel.drain()).rejects.toThrow("still closing");
  const retry = channel.drain();
  raw.emit({ type: "session.input_transcript.delta", delta: "Late words", start_ms: 1, end_ms: 2 });
  raw.emit({ type: "session.closed" });
  await retry;
  await channel.drain();
  expect(raw.sent).toEqual([{ type: "session.close" }]);
  expect(received[0].turn.transcript).toBe("Late words");
  channel.close();
});
test("replayed delegation IDs from another provider session become general context", () => {
  const { raw, channel } = fixture();
  channel.send(
    JSON.stringify({
      type: "delegation.context.append",
      delegation_item_id: "old-task",
      content: [{ type: "input_text", text: "Previous task finished" }],
    }),
  );
  expect(raw.sent[0]).toEqual({
    type: "session.thinking.append",
    event_id: expect.stringMatching(/^context_/),
    content: "Previous task finished",
    delegation_id: null,
  });
  channel.close();
});
test("sharing changes reach the model as silent new instructions, once per change", () => {
  const { raw, channel } = fixture();
  // A call that never shares video sends nothing about it.
  channel.announceVideo(null);
  expect(raw.sent).toEqual([]);
  channel.announceVideo("camera");
  channel.announceVideo("camera");
  channel.announceVideo(null);
  expect(raw.sent).toHaveLength(2);
  for (const event of raw.sent) {
    expect(event.type).toBe("session.instructions.append");
    expect(event.delegation_id).toBeNull();
    expect(String(event.event_id)).toMatch(/^video_/);
    expect(String(event.content)).toContain("Don't announce this change.");
  }
  expect(raw.sent[0]!.event_id).not.toBe(raw.sent[1]!.event_id);
  expect(String(raw.sent[0]!.content)).toContain("sharing their camera");
  expect(String(raw.sent[1]!.content)).toContain("stopped sharing video");
  channel.close();
});
test("a sharing change during standby is sent as the current state on resume", () => {
  const { raw, channel } = fixture();
  channel.announceVideo("camera");
  raw.emit({ type: "session.paused" });
  channel.announceVideo(null);
  channel.announceVideo("screen");
  expect(raw.sent).toHaveLength(1);
  raw.emit({ type: "session.resumed" });
  expect(raw.sent).toHaveLength(2);
  expect(String(raw.sent[1]!.content)).toContain("sharing their screen");
  // Back to what the model already knows during standby: nothing to send.
  raw.emit({ type: "session.paused" });
  channel.announceVideo(null);
  channel.announceVideo("screen");
  raw.emit({ type: "session.resumed" });
  expect(raw.sent).toHaveLength(2);
  channel.close();
});
test("the caller's first spoken request on a new connection reaches the agent", async () => {
  // Whether the provider announces the delegation before or after the
  // caller's words, the channel hands the bridge their words first, so the
  // bridge never mistakes a spoken request for the conversation the call
  // started with.
  for (const order of ["delegation first", "words first"] as const) {
    const { raw, channel } = fixture(5_000, { initialMs: 30, settleMs: 30, maxMs: 300 });
    const requests: SyncSessionRealtimeLedgerRequest[] = [];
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
      sync: async (request) => {
        requests.push(request);
        return { accepted: [], outbound: [] };
      },
      unheardDelegationWaitMs: 10_000,
    });
    const delegation = {
      type: "session.delegation.created",
      delegation: { id: "delegation-1", target: "client" },
      offset_ms: 5,
    };
    const words = [
      { type: "session.input_transcript.delta", delta: "What's on my ", start_ms: 0, end_ms: 10 },
      { type: "session.input_transcript.delta", delta: "calendar?", start_ms: 10, end_ms: 20 },
    ];
    if (order === "delegation first") raw.emit(delegation);
    for (const word of words) {
      raw.emit(word);
      await sleep(10);
    }
    if (order === "words first") raw.emit(delegation);
    await sleep(80);

    const entries = requests.flatMap((request) => request.entries ?? []);
    expect(entries.map((entry) => entry.kind)).toEqual(["user_transcript", "delegation_call"]);
    expect(entries[1]).toMatchObject({ delegationItemId: "delegation-1" });
    expect(entries[1]!.text).toContain("<input>What's on my calendar?</input>");
    expect(bridge.snapshot().unheardDelegationRefusals).toBe(0);
    expect(raw.sent).toEqual([]);
    bridge.close();
    channel.close();
  }
});
