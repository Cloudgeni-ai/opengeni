import { describe, expect, test } from "bun:test";
import { OpenGeniStreamError } from "../src/errors";
import { streamWorkspaceControlEvents } from "../src/workspace-control-stream";
import type { WorkspaceControlEvent } from "../src/types";

function event(sequence: number): WorkspaceControlEvent {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    workspaceId: "00000000-0000-4000-8000-000000000002",
    sequence,
    revision: sequence,
    type: "workspace.control.changed",
    scope: "workspace",
    rootSessionId: null,
    action: "pause",
    automatic: false,
    reason: null,
    actor: "operator",
    occurredAt: "2026-07-16T00:00:00.000Z",
  };
}

function streamOf(value: WorkspaceControlEvent): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(
          `id: ${value.sequence}\nevent: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`,
        ),
      );
      controller.close();
    },
  });
}

describe("streamWorkspaceControlEvents", () => {
  test("accepts a sparse post-migration revision and resumes from the supplied cursor", async () => {
    const openedAfter: number[] = [];
    const values: WorkspaceControlEvent[] = [];
    for await (const value of streamWorkspaceControlEvents(
      {
        openStream: async (after) => {
          openedAfter.push(after);
          return streamOf(event(41));
        },
      },
      { after: 27, reconnect: false },
    )) {
      values.push(value);
    }
    expect(openedAfter).toEqual([27]);
    expect(values.map((value) => value.sequence)).toEqual([41]);
  });

  test("does not expose Live or deliver an event before reconciliation settles", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const states: string[] = [];
    const generator = streamWorkspaceControlEvents(
      { openStream: async () => streamOf(event(2)) },
      {
        reconnect: false,
        beforeLive: async () => await gate,
        onStateChange: (state) => states.push(state),
      },
    );
    const pending = generator.next();
    await Bun.sleep(5);
    expect(states).toEqual(["connecting"]);
    release();
    expect((await pending).value?.sequence).toBe(2);
    expect(states).toEqual(["connecting", "live"]);
  });

  test("a failed reconciliation closes its connection before the stream reconnects", async () => {
    const cancelled: number[] = [];
    let opens = 0;
    let opened = 0;
    let reconciliations = 0;
    for await (const value of streamWorkspaceControlEvents(
      {
        openStream: async () => {
          const attempt = ++opens;
          if (attempt === 2) return streamOf(event(2));
          return new ReadableStream<Uint8Array>({ cancel: () => void cancelled.push(attempt) });
        },
      },
      {
        reconnectDelayMs: 1,
        reconnectJitterRatio: 0,
        onOpen: () => {
          opened += 1;
        },
        beforeLive: () => {
          reconciliations += 1;
          if (reconciliations === 1) throw new TypeError("fetch failed");
        },
      },
    )) {
      expect(value.sequence).toBe(2);
      break;
    }
    expect(opens).toBe(2);
    expect(cancelled).toEqual([1]);
    expect(opened).toBe(2);
  });

  test("a reconciliation that always fails waits longer each time, then gives up", async () => {
    let opens = 0;
    const reconciledAt: number[] = [];
    const generator = streamWorkspaceControlEvents(
      { openStream: async () => (++opens, streamOf(event(2))) },
      {
        reconnectDelayMs: 20,
        maxReconnectDelayMs: 80,
        reconnectJitterRatio: 0,
        maxReconnectAttempts: 3,
        beforeLive: () => {
          reconciledAt.push(performance.now());
          throw opens > 6 ? new Error("retried forever") : new TypeError("fetch failed");
        },
      },
    );
    const failure = await generator.next().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(OpenGeniStreamError);
    expect(opens).toBe(4);
    // Lower bounds only: a slow machine can lengthen a wait, never shorten it.
    expect(reconciledAt[2]! - reconciledAt[1]!).toBeGreaterThan(35);
    expect(reconciledAt[3]! - reconciledAt[2]!).toBeGreaterThan(70);
  });

  test("going live restores the full reconnect budget", async () => {
    // Every other connection fails to reconcile, each time after a live one.
    let opens = 0;
    const seen: number[] = [];
    for await (const value of streamWorkspaceControlEvents(
      { openStream: async () => streamOf(event(Math.ceil(++opens / 2))) },
      {
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 2,
        maxReconnectAttempts: 1,
        beforeLive: () => {
          if (opens % 2 === 1) throw new TypeError("fetch failed");
        },
      },
    )) {
      seen.push(value.sequence);
      if (seen.length === 3) break;
    }
    expect(seen).toEqual([1, 2, 3]);
    expect(opens).toBe(6);
  });

  test("a cursor-only frame moves the cursor past events this reader cannot see", async () => {
    const openedAfter: number[] = [];
    const values: WorkspaceControlEvent[] = [];
    const generator = streamWorkspaceControlEvents(
      {
        openStream: async (after) => {
          openedAfter.push(after);
          const frame =
            after === 0
              ? `event: workspace.control.cursor\ndata: ${JSON.stringify({
                  type: "workspace.control.cursor",
                  workspaceId: "00000000-0000-4000-8000-000000000002",
                  sequence: 9,
                })}\n\n`
              : `id: 10\nevent: workspace.control.changed\ndata: ${JSON.stringify(event(10))}\n\n`;
          return new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(frame));
              controller.close();
            },
          });
        },
      },
      { after: 0, reconnectDelayMs: 0 },
    );
    for await (const value of generator) {
      values.push(value);
      break;
    }
    expect(openedAfter).toEqual([0, 9]);
    expect(values.map((value) => value.sequence)).toEqual([10]);
  });
});
