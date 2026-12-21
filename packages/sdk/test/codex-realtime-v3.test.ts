import { readFile } from "node:fs/promises";

import { describe, expect, test } from "bun:test";
import * as codexWire from "@opengeni/codex/realtime-v3";

import {
  CODEX_REALTIME_V3_PENDING_MAX_BYTES,
  CODEX_REALTIME_V3_PENDING_MAX_ENTRIES,
  createCodexRealtimeV3Bridge,
  type CodexRealtimeV3BridgeFatal,
  type CodexRealtimeV3BridgeOptions,
  type CodexRealtimeV3UndelegatedTranscript,
} from "../src/codex-realtime-v3";
import * as sdkWire from "../src/codex-realtime-v3-wire";
import type {
  SessionRealtimeInboundEntry,
  SessionRealtimeLedgerEntry,
  SyncSessionRealtimeLedgerRequest,
  SyncSessionRealtimeLedgerResponse,
} from "../src/types";

const owner = {
  browserInstanceId: "browser-test",
  ownerKey: "owner-key-test-11111111-1111-4111-8111-111111111111",
  expectedVersion: 1,
};

function dataChannel(send?: (value: string) => void): RTCDataChannel {
  const events = new EventTarget() as RTCDataChannel;
  Object.defineProperties(events, {
    readyState: { value: "open" },
    send: { value: send ?? (() => undefined) },
    close: { value: () => undefined },
  });
  return events;
}

function outbound(overrides: Partial<SessionRealtimeLedgerEntry> = {}): SessionRealtimeLedgerEntry {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    realtimeId: "22222222-2222-4222-8222-222222222222",
    operationId: "33333333-3333-4333-8333-333333333333",
    connectionEpoch: 1,
    sequence: 7,
    direction: "provider_out",
    kind: "delegation_result",
    role: null,
    providerEventId: null,
    delegationItemId: "delegation-1",
    sourceUpdateId: null,
    historyItemId: null,
    turnId: null,
    text: "completed on the same session",
    payload: {},
    clientAckedAt: null,
    providerAckedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function transcript(index: number, text = `event-${index}`): string {
  return JSON.stringify({
    type: "turn.done",
    event_id: `provider-${index}`,
    turn: { id: `turn-${index}`, role: "user", transcript: text },
  });
}

/**
 * The person's words starting to arrive on this connection. A provider
 * conversation relays only what the person said in it, so a delegation needs
 * them first.
 */
function personSpeaking(text = "delegate once"): string {
  return JSON.stringify({
    type: "input_transcript.added",
    item: { id: "input-item", text },
  });
}

function uuidSource(): () => string {
  let next = 0;
  return () => `00000000-0000-4000-8000-${String(++next).padStart(12, "0")}`;
}

function bridgeOptions(input: {
  events?: RTCDataChannel;
  sync(request: SyncSessionRealtimeLedgerRequest): Promise<SyncSessionRealtimeLedgerResponse>;
  randomUUID?: () => string;
  getModelContext?: () => string | undefined;
  acceptedDelegationItemIds?: Set<string>;
  pendingDelegations?: Map<string, SessionRealtimeInboundEntry>;
  onDelegationReplayStateChange?: CodexRealtimeV3BridgeOptions["onDelegationReplayStateChange"];
  onFatal?: (fatal: CodexRealtimeV3BridgeFatal) => void;
  now?: () => number;
  deliveryHealthy?: () => boolean;
  callClockMs?: () => number | null;
}) {
  return {
    events: input.events ?? dataChannel(),
    connectionId: "44444444-4444-4444-8444-444444444444",
    connectionEpoch: 1,
    startupFenceSequence: 0,
    modeVersion: 1,
    owner,
    sync: input.sync,
    randomUUID: input.randomUUID ?? uuidSource(),
    getModelContext: input.getModelContext,
    acceptedDelegationItemIds: input.acceptedDelegationItemIds,
    pendingDelegations: input.pendingDelegations,
    onDelegationReplayStateChange: input.onDelegationReplayStateChange,
    onFatal: input.onFatal,
    now: input.now,
    deliveryHealthy: input.deliveryHealthy,
    callClockMs: input.callClockMs,
  };
}

/**
 * A stand-in for the durable ledger's sync: it records browser receipt and
 * provider delivery exactly as the server does, and returns every outbound
 * row no connection has delivered yet.
 */
function ledgerFixture(rows: SessionRealtimeLedgerEntry[]) {
  const requests: SyncSessionRealtimeLedgerRequest[] = [];
  let failNext = false;
  return {
    requests,
    rows,
    failNextSync() {
      failNext = true;
    },
    sync: async (request: SyncSessionRealtimeLedgerRequest) => {
      requests.push(request);
      if (failNext) {
        failNext = false;
        throw new Error("ledger unavailable");
      }
      const at = "2026-01-01T00:00:10.000Z";
      const clientAck = request.clientAckThroughSequence;
      if (clientAck !== undefined && clientAck !== null) {
        for (const row of rows) {
          if (row.clientAckedAt === null && row.sequence <= clientAck) row.clientAckedAt = at;
        }
      }
      for (const sequence of request.providerAckSequences ?? []) {
        const row = rows.find((candidate) => candidate.sequence === sequence);
        if (!row || row.clientAckedAt === null) throw new Error("REALTIME_ACK_INVALID");
        row.providerAckedAt ??= at;
      }
      return {
        accepted: [],
        outbound: rows.filter((row) => row.providerAckedAt === null).map((row) => ({ ...row })),
      };
    },
  };
}

function sessionUpdate(sequence: number, text: string): SessionRealtimeLedgerEntry {
  return outbound({
    id: `11111111-1111-4111-8111-${String(sequence).padStart(12, "0")}`,
    operationId: `33333333-3333-4333-8333-${String(sequence).padStart(12, "0")}`,
    sequence,
    kind: "session_update",
    delegationItemId: null,
    text,
    payload: { channel: "speakable" },
  });
}

describe("Codex realtime V3 wire parity", () => {
  test("keeps the SDK-local wire source byte-identical to Codex", async () => {
    const [codexBytes, sdkBytes] = await Promise.all([
      readFile(new URL("../../codex/src/realtime-v3.ts", import.meta.url)),
      readFile(new URL("../src/codex-realtime-v3-wire.ts", import.meta.url)),
    ]);
    expect(sdkBytes.equals(codexBytes)).toBe(true);
  });

  test("keeps every wire bound constant identical", () => {
    expect({
      context: sdkWire.CODEX_REALTIME_CONTEXT_APPEND_MAX_BYTES,
      event: sdkWire.CODEX_REALTIME_V3_MAX_EVENT_BYTES,
      identifier: sdkWire.CODEX_REALTIME_V3_MAX_IDENTIFIER_BYTES,
      initialCount: sdkWire.CODEX_REALTIME_INITIAL_ITEMS_MAX_COUNT,
      initialTokens: sdkWire.CODEX_REALTIME_INITIAL_ITEMS_MAX_TOKENS,
      text: sdkWire.CODEX_REALTIME_V3_MAX_TEXT_BYTES,
    }).toEqual({
      context: codexWire.CODEX_REALTIME_CONTEXT_APPEND_MAX_BYTES,
      event: codexWire.CODEX_REALTIME_V3_MAX_EVENT_BYTES,
      identifier: codexWire.CODEX_REALTIME_V3_MAX_IDENTIFIER_BYTES,
      initialCount: codexWire.CODEX_REALTIME_INITIAL_ITEMS_MAX_COUNT,
      initialTokens: codexWire.CODEX_REALTIME_INITIAL_ITEMS_MAX_TOKENS,
      text: codexWire.CODEX_REALTIME_V3_MAX_TEXT_BYTES,
    });
  });

  test("keeps valid, malformed, unsupported, and oversized parser results identical", () => {
    const payloads = [
      transcript(1, "hello"),
      JSON.stringify({ type: "input_audio.speech_started", event_id: "vad-1" }),
      "{",
      JSON.stringify({ type: "response.function_call_arguments.done" }),
      JSON.stringify({
        type: "turn.done",
        turn: {
          id: "turn-1",
          role: "assistant",
          transcript: "🙂".repeat(Math.floor(sdkWire.CODEX_REALTIME_V3_MAX_TEXT_BYTES / 4) + 1),
        },
      }),
      "x".repeat(sdkWire.CODEX_REALTIME_V3_MAX_EVENT_BYTES + 1),
    ];
    expect(payloads.map(sdkWire.parseCodexRealtimeV3Event)).toEqual(
      payloads.map(codexWire.parseCodexRealtimeV3Event),
    );
  });

  test("keeps context chunking and both append encoders identical", () => {
    const text = `${"a".repeat(700)}${"🙂".repeat(200)}`;
    expect(sdkWire.contextAppendChunks(text)).toEqual(codexWire.contextAppendChunks(text));
    expect(
      sdkWire.encodeCodexRealtimeV3DelegationContextAppend({
        delegationItemId: "delegation-1",
        text,
        channel: "speakable",
      }),
    ).toEqual(
      codexWire.encodeCodexRealtimeV3DelegationContextAppend({
        delegationItemId: "delegation-1",
        text,
        channel: "speakable",
      }),
    );
    expect(
      sdkWire.encodeCodexRealtimeV3SessionContextAppend({
        text,
        channel: "commentary",
      }),
    ).toEqual(
      codexWire.encodeCodexRealtimeV3SessionContextAppend({
        text,
        channel: "commentary",
      }),
    );
  });
});

describe("Codex realtime V3 bridge", () => {
  test("freezes the current host model context into each durable message-bearing entry", async () => {
    const requests: SyncSessionRealtimeLedgerRequest[] = [];
    let context = "  first route context  ";
    const bridge = createCodexRealtimeV3Bridge(
      bridgeOptions({
        getModelContext: () => context,
        sync: async (request) => {
          requests.push(request);
          return { accepted: [], outbound: [] };
        },
      }),
    );

    await bridge.ingest(transcript(1, "first request"));
    context = "second route context";
    await bridge.ingest(
      JSON.stringify({
        type: "delegation.created",
        event_id: "delegation-event-context",
        item: {
          id: "delegation-context",
          type: "delegation",
          target: "client",
          content: [{ type: "input_text", text: "delegate now" }],
        },
      }),
    );

    const entries = requests.flatMap((request) => request.entries ?? []);
    expect(entries[0]).toMatchObject({
      kind: "user_transcript",
      modelContext: "first route context",
    });
    expect(entries.at(-1)).toMatchObject({
      kind: "delegation_call",
      modelContext: "second route context",
    });
    bridge.close();
  });

  test("continues durable messages without context when the host callback fails or exceeds its bound", async () => {
    const requests: SyncSessionRealtimeLedgerRequest[] = [];
    let mode: "throw" | "oversized" | "valid" = "throw";
    const bridge = createCodexRealtimeV3Bridge(
      bridgeOptions({
        getModelContext: () => {
          if (mode === "throw") throw new Error("host route unavailable");
          return mode === "oversized" ? "x".repeat(32_769) : "current route context";
        },
        sync: async (request) => {
          requests.push(request);
          return { accepted: [], outbound: [] };
        },
      }),
    );

    await bridge.ingest(transcript(1, "callback failure still persists"));
    expect(bridge.snapshot().lastError).toContain("callback failed");
    mode = "oversized";
    await bridge.ingest(transcript(2, "oversized context still persists"));
    expect(bridge.snapshot().lastError).toContain("32768-character limit");
    mode = "valid";
    await bridge.ingest(transcript(3, "later valid context persists"));

    const entries = requests.flatMap((request) => request.entries ?? []);
    expect(entries).toEqual([
      expect.objectContaining({ text: "callback failure still persists" }),
      expect.objectContaining({ text: "oversized context still persists" }),
      expect.objectContaining({
        text: "later valid context persists",
        modelContext: "current route context",
      }),
    ]);
    expect(entries[0]).not.toHaveProperty("modelContext");
    expect(entries[1]).not.toHaveProperty("modelContext");
    bridge.close();
  });

  test("ignores duplicate delegation ids across bridge rotations without resampling host context", async () => {
    const firstRequests: SyncSessionRealtimeLedgerRequest[] = [];
    const secondRequests: SyncSessionRealtimeLedgerRequest[] = [];
    const acceptedDelegationItemIds = new Set<string>();
    let context = "first route context";
    let contextReads = 0;
    const getModelContext = () => {
      contextReads += 1;
      return context;
    };
    const delegation = (providerEventId: string) =>
      JSON.stringify({
        type: "delegation.created",
        event_id: providerEventId,
        item: {
          id: "duplicate-delegation",
          type: "delegation",
          target: "client",
          content: [{ type: "input_text", text: "delegate once" }],
        },
      });
    const first = createCodexRealtimeV3Bridge(
      bridgeOptions({
        getModelContext,
        acceptedDelegationItemIds,
        sync: async (request) => {
          firstRequests.push(request);
          return { accepted: [], outbound: [] };
        },
      }),
    );

    await first.ingest(personSpeaking());
    await first.ingest(delegation("delegation-original"));
    first.close();
    context = "changed route context";
    const second = createCodexRealtimeV3Bridge(
      bridgeOptions({
        getModelContext,
        acceptedDelegationItemIds,
        sync: async (request) => {
          secondRequests.push(request);
          return { accepted: [], outbound: [] };
        },
      }),
    );
    await second.ingest(delegation("delegation-duplicate"));

    expect(firstRequests.flatMap((request) => request.entries ?? [])).toEqual([
      expect.objectContaining({
        kind: "delegation_call",
        providerEventId: "delegation-original",
        delegationItemId: "duplicate-delegation",
        modelContext: "first route context",
      }),
    ]);
    expect(secondRequests).toEqual([]);
    expect(contextReads).toBe(1);
    expect(second.snapshot()).toMatchObject({
      ignoredEventCount: 1,
      lastIgnoredEventType: "delegation.created",
    });
    second.close();
  });

  test("retries an unsynced delegation across rotation with its first operation and context snapshot", async () => {
    const acceptedDelegationItemIds = new Set<string>();
    const pendingDelegations = new Map<string, SessionRealtimeInboundEntry>();
    const firstRequests: SyncSessionRealtimeLedgerRequest[] = [];
    const secondRequests: SyncSessionRealtimeLedgerRequest[] = [];
    let context = "first route context";
    let contextReads = 0;
    const getModelContext = () => {
      contextReads += 1;
      return context;
    };
    const delegation = (providerEventId: string) =>
      JSON.stringify({
        type: "delegation.created",
        event_id: providerEventId,
        item: {
          id: "unsynced-delegation",
          type: "delegation",
          target: "client",
          content: [{ type: "input_text", text: "delegate once" }],
        },
      });
    const first = createCodexRealtimeV3Bridge(
      bridgeOptions({
        getModelContext,
        acceptedDelegationItemIds,
        pendingDelegations,
        sync: async (request) => {
          firstRequests.push(request);
          throw new Error("first connection lost before durable sync");
        },
      }),
    );

    await first.ingest(personSpeaking());
    await expect(first.ingest(delegation("delegation-original"))).rejects.toThrow(
      "first connection lost before durable sync",
    );
    const original = firstRequests[0]?.entries?.[0];
    if (!original) throw new Error("Expected the first bridge to freeze one delegation entry");
    expect(original).toMatchObject({
      kind: "delegation_call",
      providerEventId: "delegation-original",
      delegationItemId: "unsynced-delegation",
      modelContext: "first route context",
    });
    expect(first.snapshot().pendingInbound).toBe(1);
    expect(acceptedDelegationItemIds).toEqual(new Set());
    first.close();

    context = "changed route context";
    const second = createCodexRealtimeV3Bridge(
      bridgeOptions({
        getModelContext,
        acceptedDelegationItemIds,
        pendingDelegations,
        sync: async (request) => {
          secondRequests.push(request);
          return { accepted: [], outbound: [] };
        },
      }),
    );
    await second.ingest(delegation("delegation-duplicate"));

    expect(secondRequests[0]?.entries).toEqual([original]);
    expect(contextReads).toBe(1);
    expect(acceptedDelegationItemIds).toEqual(new Set(["unsynced-delegation"]));
    expect(pendingDelegations.size).toBe(0);
    expect(second.snapshot().pendingInbound).toBe(0);
    second.close();
  });

  test("fails closed before sync when the first delegation replay journal write fails", async () => {
    const requests: SyncSessionRealtimeLedgerRequest[] = [];
    const fatals: CodexRealtimeV3BridgeFatal[] = [];
    const pendingDelegations = new Map<string, SessionRealtimeInboundEntry>();
    let contextReads = 0;
    const bridge = createCodexRealtimeV3Bridge(
      bridgeOptions({
        getModelContext: () => {
          contextReads += 1;
          return "frozen route context";
        },
        pendingDelegations,
        onDelegationReplayStateChange: () => {
          throw new Error("session storage quota exceeded");
        },
        onFatal: (fatal) => fatals.push(fatal),
        sync: async (request) => {
          requests.push(request);
          return { accepted: [], outbound: [] };
        },
      }),
    );

    await bridge.ingest(personSpeaking());
    await bridge.ingest(
      JSON.stringify({
        type: "delegation.created",
        event_id: "delegation-original",
        item: {
          id: "journal-write-failure",
          type: "delegation",
          target: "client",
          content: [{ type: "input_text", text: "delegate once" }],
        },
      }),
    );

    expect(requests).toEqual([]);
    expect(contextReads).toBe(1);
    expect(pendingDelegations.get("journal-write-failure")).toMatchObject({
      kind: "delegation_call",
      providerEventId: "delegation-original",
      delegationItemId: "journal-write-failure",
      modelContext: "frozen route context",
    });
    expect(bridge.snapshot()).toMatchObject({
      pendingInbound: 0,
      fatal: {
        code: "replay_journal_failed",
        message: "Codex realtime delegation replay journal failed: session storage quota exceeded",
      },
    });
    expect(fatals).toHaveLength(1);
    expect(bridge.snapshot().fatal).toEqual(fatals[0]!);
    bridge.close();
  });

  test("retains the exact pending delegation when its accepted journal transition fails", async () => {
    const requests: SyncSessionRealtimeLedgerRequest[] = [];
    const fatals: CodexRealtimeV3BridgeFatal[] = [];
    const acceptedDelegationItemIds = new Set<string>();
    const pendingDelegations = new Map<string, SessionRealtimeInboundEntry>();
    let journalWrites = 0;
    const bridge = createCodexRealtimeV3Bridge(
      bridgeOptions({
        acceptedDelegationItemIds,
        pendingDelegations,
        onDelegationReplayStateChange: () => {
          journalWrites += 1;
          if (journalWrites === 2) throw new Error("accepted transition could not persist");
        },
        onFatal: (fatal) => fatals.push(fatal),
        sync: async (request) => {
          requests.push(request);
          return { accepted: [], outbound: [] };
        },
      }),
    );

    await bridge.ingest(personSpeaking());
    await bridge.ingest(
      JSON.stringify({
        type: "delegation.created",
        event_id: "delegation-original",
        item: {
          id: "accepted-write-failure",
          type: "delegation",
          target: "client",
          content: [{ type: "input_text", text: "delegate once" }],
        },
      }),
    );

    const original = requests[0]?.entries?.[0];
    if (!original) throw new Error("Expected one exact delegation sync entry");
    expect(journalWrites).toBe(2);
    expect(acceptedDelegationItemIds).toEqual(new Set());
    expect(pendingDelegations.get("accepted-write-failure")).toBe(original);
    expect(bridge.snapshot()).toMatchObject({
      pendingInbound: 1,
      fatal: {
        code: "replay_journal_failed",
        message:
          "Codex realtime delegation replay journal failed: accepted transition could not persist",
      },
    });
    expect(fatals).toHaveLength(1);
    expect(bridge.snapshot().fatal).toEqual(fatals[0]!);
    bridge.close();
  });

  test("persists one finalized transcript per turn and ignores live transcript deltas", async () => {
    const requests: SyncSessionRealtimeLedgerRequest[] = [];
    const bridge = createCodexRealtimeV3Bridge(
      bridgeOptions({
        sync: async (request) => {
          requests.push(request);
          return { accepted: [], outbound: [] };
        },
      }),
    );

    await bridge.ingest(
      JSON.stringify({
        type: "input_transcript.added",
        event_id: "delta-1",
        item: { id: "item-1", text: "hel" },
      }),
    );
    await bridge.ingest(transcript(1, "hello"));
    await bridge.ingest(transcript(1, "hello"));

    expect(requests).toHaveLength(1);
    expect(requests[0]?.entries).toEqual([
      expect.objectContaining({
        kind: "user_transcript",
        providerEventId: "provider-1",
        text: "hello",
        payload: { turnId: "turn-1" },
      }),
    ]);
    bridge.close();
  });

  test("delegates with the bounded finalized dialogue delta and an exact transcript fence", async () => {
    const requests: SyncSessionRealtimeLedgerRequest[] = [];
    const bridge = createCodexRealtimeV3Bridge(
      bridgeOptions({
        sync: async (request) => {
          requests.push(request);
          return { accepted: [], outbound: [] };
        },
      }),
    );
    await bridge.ingest(transcript(1, "Please inspect <this> & report"));
    await bridge.ingest(
      JSON.stringify({
        type: "turn.done",
        event_id: "provider-2",
        turn: {
          id: "turn-2",
          role: "assistant",
          transcript: "I can inspect it.",
        },
      }),
    );
    await bridge.ingest(
      JSON.stringify({
        type: "delegation.created",
        event_id: "delegation-event-1",
        item: {
          id: "delegation-1",
          type: "delegation",
          target: "client",
          content: [{ type: "input_text", text: "Do it <safely>" }],
        },
      }),
    );

    const call = requests.flatMap((request) => request.entries ?? []).at(-1)!;
    expect(call).toMatchObject({
      kind: "delegation_call",
      delegationItemId: "delegation-1",
      payload: {
        inputTranscript: "Do it <safely>",
        transcriptFenceTurnIds: ["turn-1", "turn-2"],
      },
    });
    expect(call.text).toContain("<input>Do it &lt;safely&gt;</input>");
    expect(call.text).toContain(
      "<note>Relayed by the voice assistant, which has no tools or workspace instructions.",
    );
    expect(call.text).toContain(
      "The person's own words take precedence; details that appear only in input are the voice assistant's guesses",
    );
    expect(call.text?.indexOf("<note>")).toBeLessThan(call.text?.indexOf("<input>") ?? -1);
    expect(call.text).toContain("user: Please inspect &lt;this&gt; &amp; report");
    expect(call.text).toContain("assistant: I can inspect it.");
    expect(call.text).not.toContain("user: Do it &lt;safely&gt;");
    expect(call.text?.split("Do it &lt;safely&gt;")).toHaveLength(2);
    bridge.close();
  });

  test("does not repeat a matching finalized request in the delegation transcript delta", async () => {
    const requests: SyncSessionRealtimeLedgerRequest[] = [];
    const bridge = createCodexRealtimeV3Bridge(
      bridgeOptions({
        sync: async (request) => {
          requests.push(request);
          return { accepted: [], outbound: [] };
        },
      }),
    );
    await bridge.ingest(transcript(1, "Run the checks"));
    await bridge.ingest(
      JSON.stringify({
        type: "delegation.created",
        event_id: "delegation-event-1",
        item: {
          id: "delegation-1",
          type: "delegation",
          target: "client",
          content: [{ type: "input_text", text: "Run   the checks" }],
        },
      }),
    );

    const call = requests.flatMap((request) => request.entries ?? []).at(-1)!;
    expect(call.text).toMatch(
      /^<realtime_delegation>\n {2}<note>Relayed by the voice assistant[^<]*<\/note>\n {2}<input>Run {3}the checks<\/input>\n<\/realtime_delegation>$/,
    );
    expect(call.payload).toMatchObject({ transcriptFenceTurnIds: ["turn-1"] });
    bridge.close();
  });

  test("a recorded call stamps each line and the request with when it began on the call clock", async () => {
    const requests: SyncSessionRealtimeLedgerRequest[] = [];
    let clock = 70_400;
    const bridge = createCodexRealtimeV3Bridge(
      bridgeOptions({
        sync: async (request) => {
          requests.push(request);
          return { accepted: [], outbound: [] };
        },
        callClockMs: () => clock,
      }),
    );
    // The person starts speaking at 01:10; the provider finalizes later.
    await bridge.ingest(
      JSON.stringify({
        type: "input_transcript.added",
        event_id: "delta-1",
        item: { id: "turn-1", text: "What is" },
      }),
    );
    clock = 74_000;
    await bridge.ingest(transcript(1, "What is this error on my screen?"));
    clock = 75_200;
    await bridge.ingest(
      JSON.stringify({
        type: "turn.done",
        event_id: "provider-2",
        turn: { id: "turn-2", role: "assistant", transcript: "Let me check." },
      }),
    );
    clock = 101_900;
    await bridge.ingest(
      JSON.stringify({
        type: "input_transcript.added",
        event_id: "delta-3",
        item: { id: "turn-3", text: "Look" },
      }),
    );
    await bridge.ingest(
      JSON.stringify({
        type: "delegation.created",
        event_id: "delegation-event-1",
        item: {
          id: "delegation-1",
          type: "delegation",
          target: "client",
          content: [{ type: "input_text", text: "Read the error on the shared screen" }],
        },
      }),
    );
    const entries = requests.flatMap((request) => request.entries ?? []);
    expect(entries.find((entry) => entry.kind === "user_transcript")?.payload).toMatchObject({
      callClockMs: 70_400,
    });
    expect(entries.find((entry) => entry.kind === "assistant_transcript")?.payload).toMatchObject({
      callClockMs: 75_200,
    });
    const call = entries.find((entry) => entry.kind === "delegation_call")!;
    expect(call.payload).toMatchObject({ callClockMs: 101_900 });
    expect(call.text).toContain(
      "Times (input at, [mm:ss] before a line) are when those words began",
    );
    expect(call.text).toContain('<input at="01:41">Read the error on the shared screen</input>');
    expect(call.text).toContain("[01:10] user: What is this error on my screen?");
    expect(call.text).toContain("[01:15] assistant: Let me check.");
    bridge.close();
  });

  test("a call without a recording keeps the untimed hand-off text", async () => {
    const requests: SyncSessionRealtimeLedgerRequest[] = [];
    const bridge = createCodexRealtimeV3Bridge(
      bridgeOptions({
        sync: async (request) => {
          requests.push(request);
          return { accepted: [], outbound: [] };
        },
        callClockMs: () => null,
      }),
    );
    await bridge.ingest(transcript(1, "Hello"));
    await bridge.ingest(
      JSON.stringify({
        type: "delegation.created",
        event_id: "delegation-event-1",
        item: {
          id: "delegation-1",
          type: "delegation",
          target: "client",
          content: [{ type: "input_text", text: "Say hello" }],
        },
      }),
    );
    const call = requests.flatMap((request) => request.entries ?? []).at(-1)!;
    expect(call.text).not.toContain("call's clock");
    expect(call.text).toContain("<input>Say hello</input>");
    expect(call.text).toContain("user: Hello");
    expect(call.text).not.toContain("[00:");
    expect(call.payload).not.toHaveProperty("callClockMs");
    bridge.close();
  });

  test("a delegation that asks for nothing starts no agent turn and tells the voice so", async () => {
    const requests: SyncSessionRealtimeLedgerRequest[] = [];
    const sent: Record<string, unknown>[] = [];
    const bridge = createCodexRealtimeV3Bridge(
      bridgeOptions({
        events: dataChannel((value) => sent.push(JSON.parse(value))),
        sync: async (request) => {
          requests.push(request);
          return { accepted: [], outbound: [] };
        },
      }),
    );
    // Only the voice has spoken; the person has said nothing in this call.
    await bridge.ingest(
      JSON.stringify({
        type: "turn.done",
        event_id: "provider-1",
        turn: { id: "turn-1", role: "assistant", transcript: "Hi." },
      }),
    );
    const empty = (id: string, text?: string) =>
      JSON.stringify({
        type: "delegation.created",
        event_id: `event-${id}`,
        item: {
          id,
          type: "delegation",
          target: "client",
          content: text === undefined ? [] : [{ type: "input_text", text }],
        },
      });
    await bridge.ingest(empty("delegation-1"));
    await bridge.ingest(empty("delegation-1"));
    await bridge.ingest(empty("delegation-2", "  \n "));

    const entries = requests.flatMap((request) => request.entries ?? []);
    expect(entries.some((entry) => entry.kind === "delegation_call")).toBe(false);
    expect(sent).toEqual([
      {
        type: "delegation.context.append",
        delegation_item_id: "delegation-1",
        channel: "commentary",
        content: [{ type: "input_text", text: expect.stringContaining("no work was started") }],
      },
      {
        type: "delegation.context.append",
        delegation_item_id: "delegation-2",
        channel: "commentary",
        content: [{ type: "input_text", text: expect.stringContaining("no work was started") }],
      },
    ]);
    expect(bridge.snapshot()).toMatchObject({ lastIgnoredEventType: "delegation.created" });

    // Once the person speaks, an empty relay still carries their words.
    await bridge.ingest(transcript(2, "Check the build"));
    await bridge.ingest(empty("delegation-3"));
    const call = requests.flatMap((request) => request.entries ?? []).at(-1)!;
    expect(call).toMatchObject({ kind: "delegation_call", delegationItemId: "delegation-3" });
    expect(call.text).toContain("user: Check the build");
    bridge.close();
  });

  test("marks a user turn finalized after delegation.created as covered by that delegation", async () => {
    const requests: SyncSessionRealtimeLedgerRequest[] = [];
    const bridge = createCodexRealtimeV3Bridge(
      bridgeOptions({
        sync: async (request) => {
          requests.push(request);
          return { accepted: [], outbound: [] };
        },
      }),
    );
    await bridge.ingest(
      JSON.stringify({
        type: "delegation.created",
        event_id: "delegation-event-1",
        item: {
          id: "delegation-1",
          type: "delegation",
          target: "client",
          content: [{ type: "input_text", text: "Run the checks" }],
        },
      }),
    );
    await bridge.ingest(transcript(1, "Run   the checks"));

    expect(requests.flatMap((request) => request.entries ?? []).at(-1)).toMatchObject({
      kind: "user_transcript",
      payload: { turnId: "turn-1", coveredByDelegationItemId: "delegation-1" },
    });
    bridge.close();
  });

  test("never relays an earlier chat message as speech before the person says anything in the call", async () => {
    // A call starts from the chat so far. Its last typed message was a go-ahead
    // the agent already handled; the voice relays it word for word seconds
    // into the call, before the person has said anything, and speaks over it.
    const requests: SyncSessionRealtimeLedgerRequest[] = [];
    const sent: Record<string, unknown>[] = [];
    const bridge = createCodexRealtimeV3Bridge({
      ...bridgeOptions({
        events: dataChannel((value) => sent.push(JSON.parse(value))),
        sync: async (request) => {
          requests.push(request);
          return { accepted: [], outbound: [] };
        },
      }),
      unheardDelegationWaitMs: 20,
    });
    const replayed = JSON.stringify({
      type: "delegation.created",
      event_id: "delegation-event-1",
      item: {
        id: "delegation-1",
        type: "delegation",
        target: "client",
        content: [{ type: "input_text", text: "go ahead on the second server now" }],
      },
    });
    await bridge.ingest(replayed);
    await bridge.ingest(
      JSON.stringify({
        type: "turn.done",
        event_id: "provider-1",
        turn: { id: "turn-1", role: "assistant", transcript: "I hear you." },
      }),
    );
    // Waiting for words the person might have said is not a quiet moment.
    expect(bridge.quietForMs()).toBeNull();
    await Bun.sleep(60);
    expect(bridge.snapshot()).toMatchObject({
      activeDelegationId: null,
      lastIgnoredEventType: "delegation.created.unheard",
      unheardDelegationRefusals: 1,
    });
    await bridge.ingest(replayed);
    await bridge.flush();

    const entries = requests.flatMap((request) => request.entries ?? []);
    expect(entries.some((entry) => entry.kind === "delegation_call")).toBe(false);
    // The voice is told nothing was handed over, and to ask again only if the
    // person did just ask for something.
    expect(sent).toEqual([
      {
        type: "delegation.context.append",
        delegation_item_id: "delegation-1",
        channel: "commentary",
        content: [
          {
            type: "input_text",
            text: expect.stringContaining(
              "If the person did just ask for something, ask them to say it again",
            ),
          },
        ],
      },
    ]);
    expect(JSON.stringify(sent[0])).toContain("since this conversation started or resumed");
    expect(bridge.snapshot().unheardDelegationRefusals).toBe(1);
    expect(bridge.quietForMs()).not.toBeNull();

    // What the person then says in the call is delegated as usual, and the
    // voice's own words before it never stood in for theirs.
    await bridge.ingest(transcript(2, "What just happened?"));
    await bridge.ingest(
      JSON.stringify({
        type: "delegation.created",
        event_id: "delegation-event-2",
        item: {
          id: "delegation-2",
          type: "delegation",
          target: "client",
          content: [{ type: "input_text", text: "What just happened?" }],
        },
      }),
    );
    const call = requests.flatMap((request) => request.entries ?? []).at(-1)!;
    expect(call).toMatchObject({ kind: "delegation_call", delegationItemId: "delegation-2" });
    expect(call.text).toContain("<input>What just happened?</input>");
    expect(call.text).toContain("assistant: I hear you.");
    expect(call.text).not.toContain("second server");
    bridge.close();
  });

  test("a delegation announced just before the person's words waits for them, then relays them", async () => {
    const requests: SyncSessionRealtimeLedgerRequest[] = [];
    const sent: string[] = [];
    const bridge = createCodexRealtimeV3Bridge({
      ...bridgeOptions({
        events: dataChannel((value) => sent.push(value)),
        sync: async (request) => {
          requests.push(request);
          return { accepted: [], outbound: [] };
        },
      }),
      unheardDelegationWaitMs: 1_000,
    });
    const delegation = (id: string, text: string) =>
      JSON.stringify({
        type: "delegation.created",
        event_id: `event-${id}`,
        item: {
          id,
          type: "delegation",
          target: "client",
          content: [{ type: "input_text", text }],
        },
      });
    await bridge.ingest(delegation("delegation-1", "Run the checks"));
    expect(requests).toEqual([]);
    await bridge.ingest(transcript(1, "Run the checks"));

    const entries = requests.flatMap((request) => request.entries ?? []);
    expect(entries.map((entry) => entry.kind)).toEqual(["delegation_call", "user_transcript"]);
    expect(entries[0]).toMatchObject({ delegationItemId: "delegation-1" });
    expect(entries[1]).toMatchObject({
      payload: { turnId: "turn-1", coveredByDelegationItemId: "delegation-1" },
    });
    expect(bridge.snapshot().activeDelegationId).toBe("delegation-1");
    expect(sent).toEqual([]);

    // Streaming words count as soon as they arrive, on a fresh connection too.
    const second = createCodexRealtimeV3Bridge({
      ...bridgeOptions({
        sync: async (request) => {
          requests.push(request);
          return { accepted: [], outbound: [] };
        },
      }),
      unheardDelegationWaitMs: 1_000,
    });
    await second.ingest(delegation("delegation-2", "Open the report"));
    await second.ingest(personSpeaking("Open the"));
    expect(requests.flatMap((request) => request.entries ?? []).at(-1)).toMatchObject({
      kind: "delegation_call",
      delegationItemId: "delegation-2",
    });

    // Voice activity detection hearing the person start to speak makes
    // delegations announced after it theirs.
    const third = createCodexRealtimeV3Bridge({
      ...bridgeOptions({
        sync: async (request) => {
          requests.push(request);
          return { accepted: [], outbound: [] };
        },
      }),
      unheardDelegationWaitMs: 1_000,
    });
    await third.ingest(JSON.stringify({ type: "input_audio.speech_started", event_id: "vad-1" }));
    await third.ingest(delegation("delegation-3", "Check the build"));
    expect(requests.flatMap((request) => request.entries ?? []).at(-1)).toMatchObject({
      kind: "delegation_call",
      delegationItemId: "delegation-3",
    });
    bridge.close();
    second.close();
    third.close();
  });

  test("a held delegation is relayed once a transcript of the person's words covers it", async () => {
    const requests: SyncSessionRealtimeLedgerRequest[] = [];
    const sync = async (request: SyncSessionRealtimeLedgerRequest) => {
      requests.push(request);
      return { accepted: [], outbound: [] };
    };
    const calls = () =>
      requests
        .flatMap((request) => request.entries ?? [])
        .filter((entry) => entry.kind === "delegation_call")
        .map((entry) => entry.delegationItemId);
    const delegation = (id: string, text: string) =>
      JSON.stringify({
        type: "delegation.created",
        event_id: `event-${id}`,
        item: { id, type: "delegation", target: "client", content: [{ type: "input_text", text }] },
      });
    const words = (itemId: string, text: string) =>
      JSON.stringify({ type: "input_transcript.added", item: { id: itemId, text } });

    // Streamed increments, with different case and punctuation.
    const streamed = createCodexRealtimeV3Bridge({
      ...bridgeOptions({ sync }),
      unheardDelegationWaitMs: 1_000,
    });
    await streamed.ingest(delegation("delegation-1", "Check the build on main, please."));
    await streamed.ingest(words("input-1", "check"));
    expect(calls()).toEqual([]);
    await streamed.ingest(words("input-1", " the build"));
    expect(calls()).toEqual(["delegation-1"]);

    // The text so far, resent with each update.
    const cumulative = createCodexRealtimeV3Bridge({
      ...bridgeOptions({ sync, randomUUID: uuidSource() }),
      unheardDelegationWaitMs: 1_000,
    });
    await cumulative.ingest(delegation("delegation-2", "Summarize the open issues"));
    await cumulative.ingest(words("input-2", "Summarize"));
    await cumulative.ingest(words("input-2", "Summarize the open"));
    expect(calls()).toEqual(["delegation-1", "delegation-2"]);

    // The request within longer words the person said.
    const within = createCodexRealtimeV3Bridge({
      ...bridgeOptions({ sync, randomUUID: uuidSource() }),
      unheardDelegationWaitMs: 1_000,
    });
    await within.ingest(delegation("delegation-3", "restart the worker"));
    await within.ingest(transcript(3, "Okay so, could you restart the worker?"));
    expect(calls()).toEqual(["delegation-1", "delegation-2", "delegation-3"]);
    streamed.close();
    cumulative.close();
    within.close();
  });

  test("voice activity or unrelated words never make a held delegation the person's request", async () => {
    const requests: SyncSessionRealtimeLedgerRequest[] = [];
    const sent: Record<string, unknown>[] = [];
    const bridge = createCodexRealtimeV3Bridge({
      ...bridgeOptions({
        events: dataChannel((value) => sent.push(JSON.parse(value))),
        sync: async (request) => {
          requests.push(request);
          return { accepted: [], outbound: [] };
        },
      }),
      unheardDelegationWaitMs: 40,
    });
    const delegation = (id: string, text: string) =>
      JSON.stringify({
        type: "delegation.created",
        event_id: `event-${id}`,
        item: { id, type: "delegation", target: "client", content: [{ type: "input_text", text }] },
      });
    const calls = () =>
      requests
        .flatMap((request) => request.entries ?? [])
        .filter((entry) => entry.kind === "delegation_call");

    await bridge.ingest(delegation("delegation-1", "go ahead on the second server now"));
    // Speech that starts after the delegation cannot have caused it.
    await bridge.ingest(JSON.stringify({ type: "input_audio.speech_started", event_id: "vad-1" }));
    // Neither do words that are not the request, or only its first word.
    await bridge.ingest(personSpeaking("go"));
    await bridge.ingest(transcript(1, "hello?"));
    expect(calls()).toEqual([]);
    expect(bridge.quietForMs()).toBeNull();

    await Bun.sleep(80);
    expect(calls()).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      type: "delegation.context.append",
      delegation_item_id: "delegation-1",
    });
    expect(bridge.snapshot()).toMatchObject({
      lastIgnoredEventType: "delegation.created.unheard",
      unheardDelegationRefusals: 1,
    });

    // The person was heard, so what the voice relays from now on is theirs.
    await bridge.ingest(delegation("delegation-2", "What did you just do?"));
    expect(calls().map((entry) => entry.delegationItemId)).toEqual(["delegation-2"]);
    bridge.close();
  });

  test("a whitespace-only transcript update does not count as the person speaking", async () => {
    const requests: SyncSessionRealtimeLedgerRequest[] = [];
    const bridge = createCodexRealtimeV3Bridge({
      ...bridgeOptions({
        sync: async (request) => {
          requests.push(request);
          return { accepted: [], outbound: [] };
        },
      }),
      unheardDelegationWaitMs: 40,
    });
    await bridge.ingest(personSpeaking("   "));
    await bridge.ingest(
      JSON.stringify({
        type: "delegation.created",
        event_id: "delegation-event-1",
        item: {
          id: "delegation-1",
          type: "delegation",
          target: "client",
          content: [{ type: "input_text", text: "Deploy it" }],
        },
      }),
    );
    await bridge.ingest(personSpeaking(" \n "));
    expect(requests.flatMap((request) => request.entries ?? [])).toEqual([]);
    expect(bridge.quietForMs()).toBeNull();
    await Bun.sleep(80);
    expect(requests.flatMap((request) => request.entries ?? [])).toEqual([]);
    expect(bridge.snapshot().unheardDelegationRefusals).toBe(1);
    bridge.close();
  });

  test("a connection that ends before the person speaks relays nothing it was holding", async () => {
    const requests: SyncSessionRealtimeLedgerRequest[] = [];
    const sent: Record<string, unknown>[] = [];
    const bridge = createCodexRealtimeV3Bridge({
      ...bridgeOptions({
        events: dataChannel((value) => sent.push(JSON.parse(value))),
        sync: async (request) => {
          requests.push(request);
          return { accepted: [], outbound: [] };
        },
      }),
      unheardDelegationWaitMs: 1_000,
    });
    await bridge.ingest(
      JSON.stringify({
        type: "delegation.created",
        event_id: "delegation-event-1",
        item: {
          id: "delegation-1",
          type: "delegation",
          target: "client",
          content: [{ type: "input_text", text: "Deploy it" }],
        },
      }),
    );
    await bridge.sealAndFlush();
    expect(requests.flatMap((request) => request.entries ?? [])).toEqual([]);
    expect(bridge.quietForMs()).not.toBeNull();
    // Sealed with its channel still open, the voice hears nothing was handed over.
    expect(sent).toEqual([
      expect.objectContaining({
        type: "delegation.context.append",
        delegation_item_id: "delegation-1",
      }),
    ]);
    expect(bridge.snapshot()).toMatchObject({
      lastIgnoredEventType: "delegation.created.unheard",
      unheardDelegationRefusals: 1,
    });
    bridge.close();
  });

  test("a reconnect keeps what was said since the last delegation for the next one", async () => {
    const requests: SyncSessionRealtimeLedgerRequest[] = [];
    const sync = async (request: SyncSessionRealtimeLedgerRequest) => {
      requests.push(request);
      return { accepted: [], outbound: [] };
    };
    const undelegatedTranscript: CodexRealtimeV3UndelegatedTranscript = [];
    const persisted: string[][] = [];
    const shared = {
      undelegatedTranscript,
      onUndelegatedTranscriptChange: (entries: readonly { text: string }[]) =>
        persisted.push(entries.map((entry) => entry.text)),
    };
    const first = createCodexRealtimeV3Bridge({ ...bridgeOptions({ sync }), ...shared });
    await first.ingest(transcript(1, "No point spawning agents, do it yourself"));
    await first.sealAndFlush();
    first.close();

    const second = createCodexRealtimeV3Bridge({
      ...bridgeOptions({ sync, randomUUID: uuidSource() }),
      connectionEpoch: 2,
      ...shared,
    });
    await second.ingest(personSpeaking("Restyle the page"));
    await second.ingest(
      JSON.stringify({
        type: "delegation.created",
        event_id: "delegation-event-2",
        item: {
          id: "delegation-2",
          type: "delegation",
          target: "client",
          content: [{ type: "input_text", text: "Restyle the page" }],
        },
      }),
    );
    const call = requests.flatMap((request) => request.entries ?? []).at(-1)!;
    expect(call.kind).toBe("delegation_call");
    expect(call.text).toContain("user: No point spawning agents, do it yourself");
    expect(undelegatedTranscript).toEqual([]);
    expect(persisted).toEqual([["No point spawning agents, do it yourself"], []]);
    second.close();
  });

  test("updates for a delegation from an earlier connection arrive as session context", async () => {
    const sent: string[] = [];
    let pending: SessionRealtimeLedgerEntry[] = [];
    const bridge = createCodexRealtimeV3Bridge(
      bridgeOptions({
        events: dataChannel((value) => sent.push(value)),
        sync: async () => ({ accepted: [], outbound: pending }),
      }),
    );
    pending = [
      outbound({
        id: "44444444-4444-4444-8444-444444444441",
        operationId: "55555555-5555-4555-8555-555555555551",
        sequence: 8,
        kind: "delegation_progress",
        delegationItemId: "earlier-delegation",
        text: "Restyling the page.",
      }),
      outbound({
        id: "44444444-4444-4444-8444-444444444442",
        operationId: "55555555-5555-4555-8555-555555555552",
        sequence: 9,
        delegationItemId: "earlier-delegation",
        text: "The restyle is live.",
      }),
    ];
    await bridge.flush();
    expect(sent.map((value) => JSON.parse(value))).toEqual([
      {
        type: "session.context.append",
        channel: "commentary",
        content: [
          {
            type: "input_text",
            text: "Progress on work requested earlier in this call:\nRestyling the page.",
          },
        ],
      },
      {
        type: "session.context.append",
        channel: "speakable",
        content: [
          {
            type: "input_text",
            text: "Result of work requested earlier in this call:\nThe restyle is live.",
          },
        ],
      },
    ]);
    bridge.close();
  });

  test("routes session context with explicit silent and speakable channels", async () => {
    const sent: string[] = [];
    const rows = [
      outbound({
        id: "44444444-4444-4444-8444-444444444451",
        operationId: "55555555-5555-4555-8555-555555555561",
        sequence: 11,
        kind: "session_update",
        delegationItemId: null,
        text: "typed human context",
        payload: { channel: null },
      }),
      outbound({
        id: "44444444-4444-4444-8444-444444444452",
        operationId: "55555555-5555-4555-8555-555555555562",
        sequence: 12,
        kind: "session_update",
        delegationItemId: null,
        text: "pre-existing work finished",
        payload: { channel: "speakable" },
      }),
    ];
    const bridge = createCodexRealtimeV3Bridge(
      bridgeOptions({
        events: dataChannel((value) => sent.push(value)),
        sync: async () => ({ accepted: [], outbound: rows }),
      }),
    );
    await bridge.flush();

    expect(sent.map((value) => JSON.parse(value))).toEqual([
      {
        type: "session.context.append",
        content: [{ type: "input_text", text: "typed human context" }],
      },
      {
        type: "session.context.append",
        channel: "speakable",
        content: [{ type: "input_text", text: "pre-existing work finished" }],
      },
    ]);
    bridge.close();
  });

  test("a long answered call sends all the details before a single cue to speak", async () => {
    const text = `Caller: ${"配送担当📦".repeat(80)}\nReason: Collect the order: blue maple`;
    const opening = sessionUpdate(1, text);
    opening.payload = { source: "agent_call", channel: "speakable" };
    const sent: string[] = [];
    const ledger = ledgerFixture([opening]);
    const bridge = createCodexRealtimeV3Bridge(
      bridgeOptions({ events: dataChannel((value) => sent.push(value)), sync: ledger.sync }),
    );
    await bridge.flush();
    await bridge.flush(); // The server can still return the same unconfirmed row.
    bridge.close();

    const messages = sent.map((value) => JSON.parse(value));
    expect(messages.length).toBeGreaterThan(2);
    expect(messages.filter((message) => message.channel === "speakable")).toHaveLength(1);
    for (const message of messages) {
      expect(message.type).toBe("session.context.append");
      expect(Buffer.byteLength(message.content[0].text)).toBeLessThanOrEqual(
        sdkWire.CODEX_REALTIME_CONTEXT_APPEND_MAX_BYTES,
      );
    }
    const details = messages.slice(0, -1);
    expect(details.every((message) => !("channel" in message))).toBe(true);
    expect(details.map((message) => message.content[0].text).join("")).toBe(text);
    expect(messages.at(-1).channel).toBe("speakable");
    expect(messages.at(-1).content[0].text).toContain("Open the call");
  });

  test("short openings and unrelated speakable updates retain their original channels", async () => {
    const opening = sessionUpdate(1, "Introduce yourself once. Check the delivery.");
    opening.payload = { source: "agent_call", channel: "speakable" };
    const result = sessionUpdate(2, "Long update. ".repeat(60));
    const sent: string[] = [];
    const bridge = createCodexRealtimeV3Bridge(
      bridgeOptions({
        events: dataChannel((value) => sent.push(value)),
        sync: ledgerFixture([opening, result]).sync,
      }),
    );
    await bridge.flush();
    bridge.close();
    expect(sent.map((value) => JSON.parse(value))).toEqual(
      [opening, result].flatMap((entry) =>
        sdkWire.encodeCodexRealtimeV3SessionContextAppend({
          text: entry.text!,
          channel: "speakable",
        }),
      ),
    );
  });

  test("sealAndFlush drains parsed events and rejects later provider input", async () => {
    const requests: SyncSessionRealtimeLedgerRequest[] = [];
    const bridge = createCodexRealtimeV3Bridge(
      bridgeOptions({
        sync: async (request) => {
          requests.push(request);
          return { accepted: [], outbound: [] };
        },
      }),
    );
    const first = bridge.ingest(transcript(1, "persist before stop"));
    await bridge.sealAndFlush();
    await first;
    await bridge.ingest(transcript(2, "must be ignored after stop fence"));

    expect(requests.flatMap((request) => request.entries ?? []).map((entry) => entry.text)).toEqual(
      ["persist before stop"],
    );
    expect(bridge.snapshot().pendingInbound).toBe(0);
    bridge.close();
  });

  test("durably reports startup, client-ACKs receipt, and records no provider delivery before confirmation", async () => {
    const sent: string[] = [];
    const requests: SyncSessionRealtimeLedgerRequest[] = [];
    const bridge = createCodexRealtimeV3Bridge(
      bridgeOptions({
        events: dataChannel((value) => sent.push(value)),
        sync: async (request) => {
          requests.push(request);
          return {
            accepted: [],
            outbound: requests.length === 1 ? [outbound()] : [outbound()],
          };
        },
      }),
    );

    await bridge.ingest(
      JSON.stringify({
        type: "session.started",
        event_id: "provider-event-1",
        session: { id: "provider-session-1" },
      }),
    );

    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({
      providerStarted: {
        providerSessionId: "provider-session-1",
        providerEventId: "provider-event-1",
      },
    });
    expect(requests[1]).toMatchObject({ clientAckThroughSequence: 7 });
    expect(requests.every((request) => request.providerAckSequences === undefined)).toBe(true);
    expect(sent).toHaveLength(1);
    expect(bridge.snapshot()).toMatchObject({
      providerStarted: true,
      clientAckThroughSequence: null,
      providerAckSequences: [],
    });
    bridge.close();
  });

  test("coalesces delegated progress as commentary and keeps the handoff active until result", async () => {
    const sent: string[] = [];
    let pending: SessionRealtimeLedgerEntry[] = [];
    const bridge = createCodexRealtimeV3Bridge(
      bridgeOptions({
        events: dataChannel((value) => sent.push(value)),
        sync: async () => ({ accepted: [], outbound: pending }),
      }),
    );
    await bridge.ingest(personSpeaking("Inspect it"));
    await bridge.ingest(
      JSON.stringify({
        type: "delegation.created",
        event_id: "delegation-event-1",
        item: {
          id: "delegation-1",
          type: "delegation",
          target: "client",
          content: [{ type: "input_text", text: "Inspect it" }],
        },
      }),
    );
    expect(bridge.snapshot().activeDelegationId).toBe("delegation-1");

    pending = [
      outbound({
        id: "44444444-4444-4444-8444-444444444441",
        operationId: "55555555-5555-4555-8555-555555555551",
        sequence: 8,
        kind: "delegation_progress",
        text: "Checking ",
      }),
      outbound({
        id: "44444444-4444-4444-8444-444444444442",
        operationId: "55555555-5555-4555-8555-555555555552",
        sequence: 9,
        kind: "delegation_progress",
        text: "the workspace.",
      }),
    ];
    await bridge.flush();
    expect(JSON.parse(sent.at(-1)!)).toEqual({
      type: "delegation.context.append",
      delegation_item_id: "delegation-1",
      channel: "commentary",
      content: [{ type: "input_text", text: "Checking the workspace." }],
    });
    expect(bridge.snapshot().activeDelegationId).toBe("delegation-1");

    pending = [
      outbound({
        id: "44444444-4444-4444-8444-444444444443",
        operationId: "55555555-5555-4555-8555-555555555553",
        sequence: 10,
        text: "Finished.",
      }),
    ];
    await bridge.flush();
    expect(JSON.parse(sent.at(-1)!)).toEqual({
      type: "delegation.context.append",
      delegation_item_id: "delegation-1",
      channel: "speakable",
      content: [{ type: "input_text", text: "Finished." }],
    });
    expect(bridge.snapshot().activeDelegationId).toBeNull();
    bridge.close();
  });

  test("human Steer continues through session context without a fabricated delegation result", async () => {
    const sent: string[] = [];
    let pending: SessionRealtimeLedgerEntry[] = [];
    const bridge = createCodexRealtimeV3Bridge(
      bridgeOptions({
        events: dataChannel((value) => sent.push(value)),
        sync: async () => ({ accepted: [], outbound: pending }),
      }),
    );
    await bridge.ingest(personSpeaking("Inspect it"));
    await bridge.ingest(
      JSON.stringify({
        type: "delegation.created",
        event_id: "delegation-event-1",
        item: {
          id: "delegation-1",
          type: "delegation",
          target: "client",
          content: [{ type: "input_text", text: "Inspect it" }],
        },
      }),
    );
    expect(bridge.snapshot().activeDelegationId).toBe("delegation-1");

    pending = [
      outbound({
        id: "44444444-4444-4444-8444-444444444444",
        operationId: "55555555-5555-4555-8555-555555555555",
        sequence: 11,
        kind: "session_update",
        delegationItemId: null,
        text: "<session_user_message><delivery>steer</delivery><text>Focus on tests</text></session_user_message>",
        payload: { source: "human_input", delivery: "steer", channel: null },
      }),
    ];
    await bridge.flush();

    expect(JSON.parse(sent.at(-1)!)).toEqual({
      type: "session.context.append",
      content: [
        {
          type: "input_text",
          text: "<session_user_message><delivery>steer</delivery><text>Focus on tests</text></session_user_message>",
        },
      ],
    });
    expect(bridge.snapshot().activeDelegationId).toBeNull();
    bridge.close();
  });

  test("coalesces 65 valid events into exact FIFO batches of 64 and 1", async () => {
    const batches: string[][] = [];
    const bridge = createCodexRealtimeV3Bridge(
      bridgeOptions({
        sync: async (request) => {
          batches.push(request.entries?.map((entry) => entry.text ?? "") ?? []);
          return { accepted: [], outbound: [] };
        },
      }),
    );

    await Promise.all(Array.from({ length: 65 }, (_, index) => bridge.ingest(transcript(index))));

    expect(batches.map((batch) => batch.length)).toEqual([64, 1]);
    expect(batches.flat()).toEqual(Array.from({ length: 65 }, (_, index) => `event-${index}`));
    expect(bridge.snapshot().pendingInbound).toBe(0);
    bridge.close();
  });

  test("restores a failed batch ahead of arrivals accepted while sync is pending", async () => {
    let rejectFirst: ((error: Error) => void) | undefined;
    const firstSync = new Promise<SyncSessionRealtimeLedgerResponse>((_resolve, reject) => {
      rejectFirst = reject;
    });
    let calls = 0;
    const successfulBatches: string[][] = [];
    const bridge = createCodexRealtimeV3Bridge(
      bridgeOptions({
        sync: async (request) => {
          calls += 1;
          if (calls === 1) return await firstSync;
          successfulBatches.push(request.entries?.map((entry) => entry.text ?? "") ?? []);
          return { accepted: [], outbound: [] };
        },
      }),
    );

    const initial = Array.from({ length: 64 }, (_, index) => bridge.ingest(transcript(index)));
    await Promise.resolve();
    const arrivals = [bridge.ingest(transcript(64)), bridge.ingest(transcript(65))];
    rejectFirst?.(new Error("temporary sync failure"));
    const settled = await Promise.allSettled([...initial, ...arrivals]);
    expect(settled.every((result) => result.status === "rejected")).toBe(true);
    expect(calls).toBe(1);

    await bridge.flush();
    expect(calls).toBe(3);
    expect(successfulBatches.map((batch) => batch.length)).toEqual([64, 2]);
    expect(successfulBatches.flat()).toEqual(
      Array.from({ length: 66 }, (_, index) => `event-${index}`),
    );
    bridge.close();
  });

  test("quarantines malformed and oversized events while later valid events stay ordered", async () => {
    const accepted: string[] = [];
    const bridge = createCodexRealtimeV3Bridge(
      bridgeOptions({
        sync: async (request) => {
          accepted.push(...(request.entries?.map((entry) => entry.text ?? "") ?? []));
          return { accepted: [], outbound: [] };
        },
      }),
    );

    await bridge.ingest("{");
    await bridge.ingest(JSON.stringify({ type: "rate_limits.updated" }));
    await bridge.ingest(
      transcript(1, "🙂".repeat(Math.floor(sdkWire.CODEX_REALTIME_V3_MAX_TEXT_BYTES / 4) + 1)),
    );
    await Promise.all([bridge.ingest(transcript(2)), bridge.ingest(transcript(3))]);

    expect(accepted).toEqual(["event-2", "event-3"]);
    expect(bridge.snapshot().lastError).toContain("oversized_field");
    expect(bridge.snapshot()).toMatchObject({
      ignoredEventCount: 1,
      lastIgnoredEventType: "rate_limits.updated",
    });
    bridge.close();
  });

  test("crossing either hard pending bound emits one fatal and stops the generation", async () => {
    const fatals: CodexRealtimeV3BridgeFatal[] = [];
    const requests: SyncSessionRealtimeLedgerRequest[] = [];
    const bridge = createCodexRealtimeV3Bridge(
      bridgeOptions({
        sync: async (request) => {
          requests.push(request);
          return { accepted: [], outbound: [] };
        },
        onFatal: (fatal) => fatals.push(fatal),
      }),
    );

    const ingests = Array.from({ length: CODEX_REALTIME_V3_PENDING_MAX_ENTRIES + 1 }, (_, index) =>
      bridge.ingest(transcript(index)),
    );
    await Promise.all(ingests);
    await bridge.ingest(transcript(999));

    expect(fatals).toEqual([
      {
        code: "pending_overflow",
        message: "Codex realtime durable event buffer exceeded its hard limit",
      },
    ]);
    expect(requests).toEqual([]);
    expect(bridge.snapshot()).toMatchObject({
      pendingInbound: CODEX_REALTIME_V3_PENDING_MAX_ENTRIES,
      fatal: { code: "pending_overflow" },
    });
    bridge.close();

    const byteFatals: CodexRealtimeV3BridgeFatal[] = [];
    const byteRequests: SyncSessionRealtimeLedgerRequest[] = [];
    const byteBridge = createCodexRealtimeV3Bridge(
      bridgeOptions({
        sync: async (request) => {
          byteRequests.push(request);
          return { accepted: [], outbound: [] };
        },
        onFatal: (fatal) => byteFatals.push(fatal),
      }),
    );
    const maxText = "x".repeat(sdkWire.CODEX_REALTIME_V3_MAX_TEXT_BYTES);
    const byteIngests: Array<Promise<void>> = [];
    for (let index = 0; index < CODEX_REALTIME_V3_PENDING_MAX_ENTRIES; index += 1) {
      byteIngests.push(byteBridge.ingest(transcript(index, maxText)));
      if (byteBridge.snapshot().fatal) break;
    }
    await Promise.all(byteIngests);

    expect(byteFatals).toHaveLength(1);
    expect(byteRequests).toEqual([]);
    expect(byteBridge.snapshot().pendingInbound).toBeLessThan(
      CODEX_REALTIME_V3_PENDING_MAX_ENTRIES,
    );
    expect(byteBridge.snapshot().pendingInboundBytes).toBeLessThanOrEqual(
      CODEX_REALTIME_V3_PENDING_MAX_BYTES,
    );
    byteBridge.close();
  });

  test("sends a row again to the next connection when the first ended before confirming delivery", async () => {
    const firstSent: string[] = [];
    const firstRequests: SyncSessionRealtimeLedgerRequest[] = [];
    const first = createCodexRealtimeV3Bridge(
      bridgeOptions({
        events: dataChannel((value) => firstSent.push(value)),
        sync: async (request) => {
          firstRequests.push(request);
          return { accepted: [], outbound: [outbound()] };
        },
      }),
    );
    await first.flush();
    first.close();

    const secondSent: string[] = [];
    const secondRequests: SyncSessionRealtimeLedgerRequest[] = [];
    const second = createCodexRealtimeV3Bridge(
      bridgeOptions({
        events: dataChannel((value) => secondSent.push(value)),
        sync: async (request) => {
          secondRequests.push(request);
          return {
            accepted: [],
            outbound: [outbound({ clientAckedAt: new Date().toISOString() })],
          };
        },
      }),
    );
    await second.flush();

    expect(firstSent).toHaveLength(1);
    expect(secondSent).toHaveLength(1);
    expect([...firstRequests, ...secondRequests]).not.toContainEqual(
      expect.objectContaining({ providerAckSequences: expect.anything() }),
    );
    expect(firstRequests).toHaveLength(2);
    expect(secondRequests).toHaveLength(1);
    second.close();
  });

  test("keeps a partially sent row replayable and provider-ACK-free", async () => {
    let sends = 0;
    let failSecondChunk = true;
    const sent: string[] = [];
    const requests: SyncSessionRealtimeLedgerRequest[] = [];
    const bridge = createCodexRealtimeV3Bridge(
      bridgeOptions({
        events: dataChannel((value) => {
          sends += 1;
          if (failSecondChunk && sends === 2) {
            failSecondChunk = false;
            throw new Error("provider channel rejected chunk");
          }
          sent.push(value);
        }),
        sync: async (request) => {
          requests.push(request);
          return {
            accepted: [],
            outbound: [outbound({ text: "x".repeat(900) })],
          };
        },
      }),
    );

    await expect(bridge.flush()).rejects.toThrow("provider channel rejected chunk");
    expect(bridge.snapshot()).toMatchObject({
      clientAckThroughSequence: 7,
      providerAckSequences: [],
    });
    await bridge.flush();

    expect(requests.some((request) => request.clientAckThroughSequence === 7)).toBe(true);
    expect(requests.every((request) => request.providerAckSequences === undefined)).toBe(true);
    expect(sent.length).toBeGreaterThan(2);
    bridge.close();
  });

  test("a later connection is sent only what no earlier connection delivered", async () => {
    let clock = 1_000_000;
    const ledger = ledgerFixture([
      sessionUpdate(1, "first update of the call"),
      sessionUpdate(2, "second update of the call"),
    ]);
    const firstSent: string[] = [];
    const first = createCodexRealtimeV3Bridge(
      bridgeOptions({
        events: dataChannel((value) => firstSent.push(value)),
        sync: ledger.sync,
        now: () => clock,
      }),
    );
    await first.flush();
    expect(firstSent.join("\n")).toContain("first update of the call");
    expect(firstSent.join("\n")).toContain("second update of the call");
    expect(ledger.requests.every((request) => request.providerAckSequences === undefined)).toBe(
      true,
    );

    // Still unconfirmed just before the window ends.
    clock += 4_999;
    await first.flush();
    expect(ledger.rows.every((row) => row.providerAckedAt === null)).toBe(true);

    clock += 1;
    await first.flush();
    expect(ledger.requests.at(-1)?.providerAckSequences).toEqual([1, 2]);
    expect(ledger.rows.every((row) => row.providerAckedAt !== null)).toBe(true);
    expect(first.snapshot().providerAckSequences).toEqual([]);
    expect(firstSent).toHaveLength(2);
    first.close();

    ledger.rows.push(sessionUpdate(3, "update after the rotation"));
    const secondSent: string[] = [];
    const second = createCodexRealtimeV3Bridge(
      bridgeOptions({
        events: dataChannel((value) => secondSent.push(value)),
        sync: ledger.sync,
        now: () => clock,
      }),
    );
    await second.flush();
    expect(secondSent).toHaveLength(1);
    expect(secondSent[0]).toContain("update after the rotation");
    expect(secondSent.join("\n")).not.toContain("first update of the call");
    second.close();
  });

  test("never confirms delivery while the transport is unhealthy, so the next connection gets it once", async () => {
    let clock = 1_000_000;
    const ledger = ledgerFixture([sessionUpdate(1, "result the voice never heard")]);
    const firstSent: string[] = [];
    const first = createCodexRealtimeV3Bridge(
      bridgeOptions({
        events: dataChannel((value) => firstSent.push(value)),
        sync: ledger.sync,
        now: () => clock,
        deliveryHealthy: () => false,
      }),
    );
    await first.flush();
    clock += 60_000;
    await first.flush();
    expect(firstSent).toHaveLength(1);
    expect(ledger.rows[0]?.providerAckedAt).toBeNull();
    expect(first.quietForMs()).toBeNull();
    first.close();

    const secondSent: string[] = [];
    const second = createCodexRealtimeV3Bridge(
      bridgeOptions({
        events: dataChannel((value) => secondSent.push(value)),
        sync: ledger.sync,
        now: () => clock,
      }),
    );
    await second.flush();
    clock += 5_000;
    await second.flush();
    await second.flush();
    expect(secondSent).toHaveLength(1);
    expect(secondSent[0]).toContain("result the voice never heard");
    expect(ledger.rows[0]?.providerAckedAt).not.toBeNull();
    second.close();
  });

  test("keeps a confirmed delivery queued until a sync records it", async () => {
    let clock = 1_000_000;
    const ledger = ledgerFixture([sessionUpdate(1, "delivered update")]);
    const bridge = createCodexRealtimeV3Bridge(
      bridgeOptions({ sync: ledger.sync, now: () => clock }),
    );
    await bridge.flush();
    clock += 5_000;
    ledger.failNextSync();
    await expect(bridge.flush()).rejects.toThrow("ledger unavailable");
    expect(bridge.snapshot().providerAckSequences).toEqual([1]);
    expect(ledger.rows[0]?.providerAckedAt).toBeNull();

    await bridge.flush();
    expect(ledger.rows[0]?.providerAckedAt).not.toBeNull();
    expect(bridge.snapshot().providerAckSequences).toEqual([]);
    bridge.close();
  });

  test("drops a delivery record the ledger refuses so transcripts keep syncing", async () => {
    let clock = 1_000_000;
    const ledger = ledgerFixture([sessionUpdate(1, "delivered update")]);
    let refuse = true;
    const requests: SyncSessionRealtimeLedgerRequest[] = [];
    const bridge = createCodexRealtimeV3Bridge(
      bridgeOptions({
        now: () => clock,
        sync: async (request) => {
          requests.push(request);
          if (refuse && request.providerAckSequences) {
            refuse = false;
            throw Object.assign(new Error("conflict"), {
              details: { reason: "realtime_ack_invalid" },
            });
          }
          return await ledger.sync(request);
        },
      }),
    );
    await bridge.flush();
    clock += 5_000;
    await expect(bridge.flush()).rejects.toThrow("conflict");
    expect(bridge.snapshot().providerAckSequences).toEqual([]);

    await bridge.ingest(transcript(1, "still persisted"));
    expect(requests.at(-1)?.entries?.[0]).toMatchObject({ text: "still persisted" });
    expect(requests.at(-1)?.providerAckSequences).toBeUndefined();
    bridge.close();
  });

  test("reports a quiet moment only after speech and unconfirmed sends have settled", async () => {
    let clock = 1_000_000;
    const ledger = ledgerFixture([]);
    const bridge = createCodexRealtimeV3Bridge(
      bridgeOptions({ sync: ledger.sync, now: () => clock }),
    );
    expect(bridge.quietForMs()).toBe(Number.POSITIVE_INFINITY);

    await bridge.ingest(JSON.stringify({ type: "output_audio.delta", audio: "AAAA" }));
    clock += 10_000;
    expect(bridge.quietForMs()).toBeNull();

    await bridge.ingest(
      JSON.stringify({
        type: "turn.done",
        event_id: "provider-reply",
        turn: { id: "turn-reply", role: "assistant", transcript: "a reply" },
      }),
    );
    expect(bridge.quietForMs()).toBe(0);
    clock += 3_000;
    expect(bridge.quietForMs()).toBe(3_000);

    await bridge.ingest(
      JSON.stringify({
        type: "input_transcript.added",
        item: { id: "user-1", text: "the person" },
      }),
    );
    expect(bridge.quietForMs()).toBe(0);

    ledger.rows.push(sessionUpdate(1, "fresh update"));
    await bridge.flush();
    clock += 4_000;
    expect(bridge.quietForMs()).toBeNull();
    clock += 1_000;
    expect(bridge.quietForMs()).toBe(5_000);
    bridge.close();
  });
});
