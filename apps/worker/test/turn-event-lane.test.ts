import { describe, expect, test } from "bun:test";
import { createObservability } from "@opengeni/observability";
import { testSettings } from "@opengeni/testing/settings";
import {
  createTurnEventLane,
  createTurnEventPublisher,
  STARTUP_RECEIPT_HOLD_MS,
} from "../src/activities/agent-turn/turn-event-lane";
import {
  publishModelRequestAudit,
  publishStartupProgress,
  type TurnBackgroundEventPublisher,
  type TurnEventPublisher,
} from "../src/activities/agent-turn/model-usage/events";
import { withSandboxStartupPhases } from "../src/activities/agent-turn/sandbox-startup-phase";

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe("checkpoint event transactions", () => {
  const event = (phase: string) => ({ type: "agent.model.request", payload: { phase } });
  test("absorbed observations retain their barrier against concurrent later appends", async () => {
    const held = gate();
    const committed: string[][] = [];
    const publisher = createTurnEventPublisher(async (events) => {
      const phases = events.map((entry) => (entry.payload as { phase: string }).phase);
      if (phases.includes("first_checkpoint")) await held.promise;
      committed.push(phases);
      return { accepted: true, events: [], canonicalStartupMilestones: [] };
    });
    publisher.publishInBackground([event("observation")]);
    const first = publisher.publish([event("first_checkpoint")]);
    const second = publisher.publish([event("later_checkpoint")]);
    let drained = false;
    const drain = publisher.backgroundSettled().then(() => {
      drained = true;
    });
    await flush();
    expect(committed).toEqual([]);
    expect(drained).toBe(false);
    held.release();
    await Promise.all([first, second, drain]);
    expect(committed).toEqual([["observation", "first_checkpoint"], ["later_checkpoint"]]);
    expect(drained).toBe(true);
  });
  test("queued observations share the next awaited checkpoint without reordering", async () => {
    const held = gate();
    const batches: string[][] = [];
    const publisher = createTurnEventPublisher(async (events) => {
      batches.push(events.map((entry) => (entry.payload as { phase: string }).phase));
      if (batches.length === 1) await held.promise;
      return { accepted: true, events: [], canonicalStartupMilestones: [] };
    });
    publisher.publishInBackground([event("started")]);
    await flush();
    publisher.publishInBackground([event("first_byte")]);
    publisher.publishInBackground([event("completed")]);
    const checkpoint = publisher.publish([event("usage")]);
    publisher.publishInBackground([event("next_started")]);
    await flush();
    expect(batches).toEqual([["started"]]);
    held.release();
    await checkpoint;
    await publisher.backgroundSettled();
    expect(batches).toEqual([["started"], ["first_byte", "completed", "usage"], ["next_started"]]);
  });
  test("an idle observation starts without waiting for a later checkpoint", async () => {
    const batches: string[][] = [];
    const publisher = createTurnEventPublisher(async (events) => {
      batches.push(events.map((entry) => (entry.payload as { phase: string }).phase));
      return { accepted: true, events: [], canonicalStartupMilestones: [] };
    });
    publisher.publishInBackground([event("started")]);
    await publisher.backgroundSettled();
    expect(batches).toEqual([["started"]]);
  });
  test("the background drain waits for an absorbed observation's commit", async () => {
    const held = gate();
    let committed = false;
    const publisher = createTurnEventPublisher(async () => {
      await held.promise;
      committed = true;
      return { accepted: true, events: [], canonicalStartupMilestones: [] };
    });
    publisher.publishInBackground([event("observation")]);
    const checkpoint = publisher.publish([event("checkpoint")]);
    let drained = false;
    const drain = publisher.backgroundSettled().then(() => {
      drained = true;
    });
    await flush();
    expect(drained).toBe(false);
    expect(committed).toBe(false);
    held.release();
    await Promise.all([checkpoint, drain]);
    expect(committed).toBe(true);
    expect(drained).toBe(true);
  });
  test("a failed absorbing checkpoint releases the observation barrier without hiding its error", async () => {
    const failed = new Error("checkpoint failed");
    const batches: string[][] = [];
    const publisher = createTurnEventPublisher(async (events) => {
      const phases = events.map((entry) => (entry.payload as { phase: string }).phase);
      batches.push(phases);
      if (phases.includes("checkpoint")) throw failed;
      return { accepted: true, events: [], canonicalStartupMilestones: [] };
    });
    publisher.publishInBackground([event("observation")]);
    const checkpoint = publisher.publish([event("checkpoint")]);
    const later = publisher.publish([event("later")]);
    await expect(checkpoint).rejects.toBe(failed);
    await later;
    await expect(publisher.backgroundSettled()).resolves.toBeUndefined();
    expect(batches).toEqual([["observation", "checkpoint"], ["later"]]);
  });
  test("a timed receipt observes the whole append that delivers it", async () => {
    const held = gate();
    const order: string[] = [];
    const publisher = createTurnEventPublisher(async (events) => {
      order.push(events.map((entry) => (entry.payload as { phase: string }).phase).join("+"));
      await held.promise;
      order.push("committed");
      return { accepted: true, events: [], canonicalStartupMilestones: [] };
    });
    const timed = (name: string) => ({
      measureDelivery: async <T>(work: () => Promise<T>): Promise<T> => {
        order.push(`${name}:start`);
        try {
          return await work();
        } finally {
          order.push(`${name}:end`);
        }
      },
    });
    publisher.publishInBackground([event("before")]);
    publisher.publishInBackground([event("one")], timed("one"));
    publisher.publishInBackground([event("two")], timed("two"));
    const checkpoint = publisher.publish([event("checkpoint")]);
    await flush();
    expect(order.slice(0, 2).sort()).toEqual(["one:start", "two:start"]);
    expect(order.slice(2)).toEqual(["before+one+two+checkpoint"]);
    held.release();
    await checkpoint;
    expect(order[3]).toBe("committed");
    expect(order.slice(4).sort()).toEqual(["one:end", "two:end"]);
  });
});

describe("startup receipts share an append", () => {
  const startup = (phase: string) => ({ type: "turn.startup.phase.started", payload: { phase } });
  const recorder = () => {
    const batches: string[][] = [];
    const publisher = createTurnEventPublisher(async (events) => {
      batches.push(events.map((entry) => (entry.payload as { phase: string }).phase));
      return { accepted: true, events: [], canonicalStartupMilestones: [] };
    });
    return { batches, publisher };
  };
  const held = { startupReceipt: true };

  test("a quick startup writes them all with the append that follows", async () => {
    const { batches, publisher } = recorder();
    for (const phase of ["credentials", "tools", "model"]) {
      publisher.publishInBackground([startup(phase)], held);
      await flush();
    }
    expect(batches).toEqual([]);
    await publisher.publish([startup("request")]);
    expect(batches).toEqual([["credentials", "tools", "model", "request"]]);
    await publisher.backgroundSettled();
    expect(batches).toHaveLength(1);
  });

  test("a slow startup still shows each step soon", async () => {
    const { batches, publisher } = recorder();
    const issued = performance.now();
    publisher.publishInBackground([startup("tools")], held);
    while (batches.length === 0) await Bun.sleep(5);
    // Timers may fire a millisecond early.
    expect(performance.now() - issued).toBeGreaterThanOrEqual(STARTUP_RECEIPT_HOLD_MS - 2);
    expect(performance.now() - issued).toBeLessThan(STARTUP_RECEIPT_HOLD_MS + 1_000);
    publisher.publishInBackground([startup("model")], held);
    await publisher.backgroundSettled();
    expect(batches).toEqual([["tools"], ["model"]]);
  });

  test("nothing waits for the hold", async () => {
    const { batches, publisher } = recorder();
    const started = performance.now();
    // An observation of the model's stream.
    publisher.publishInBackground([startup("one")], held);
    publisher.publishInBackground([startup("stream")]);
    await flush();
    expect(batches).toEqual([["one", "stream"]]);
    // The settlement.
    publisher.publishInBackground([startup("two")], held);
    await publisher.run(async () => {
      batches.push(["settlement"]);
    });
    // The end of the attempt.
    publisher.publishInBackground([startup("three")], held);
    await publisher.backgroundSettled();
    expect(batches.slice(1)).toEqual([["two"], ["settlement"], ["three"]]);
    expect(performance.now() - started).toBeLessThan(STARTUP_RECEIPT_HOLD_MS);
  });

  test("a receipt keeps the time of its step, not of its append", async () => {
    const occurred: Array<Date | undefined> = [];
    const publisher = createTurnEventPublisher(async (events) => {
      occurred.push(...events.map((entry) => entry.occurredAt));
      return { accepted: true, events: [], canonicalStartupMilestones: [] };
    });
    const before = Date.now();
    await publishStartupProgress(publisher, [startup("tools")]);
    const after = Date.now();
    await Bun.sleep(20);
    await publisher.publish([startup("request")]);
    expect(occurred[0]!.getTime()).toBeGreaterThanOrEqual(before);
    expect(occurred[0]!.getTime()).toBeLessThanOrEqual(after);
  });
});

describe("turn event lane", () => {
  test("a background receipt does not hold up the caller, and the next awaited append follows it", async () => {
    const lane = createTurnEventLane();
    const order: string[] = [];
    const receipt = gate();
    lane.runInBackground(async () => {
      order.push("receipt:start");
      await receipt.promise;
      order.push("receipt:end");
    });
    // The caller continues at once; the receipt is already on its way.
    await flush();
    expect(order).toEqual(["receipt:start"]);
    const audit = lane.run(async () => {
      order.push("audit");
      return "audited";
    });
    await flush();
    expect(order).toEqual(["receipt:start"]);
    receipt.release();
    expect(await audit).toBe("audited");
    expect(order).toEqual(["receipt:start", "receipt:end", "audit"]);
  });

  test("a background receipt starts after awaited appends already in flight", async () => {
    const lane = createTurnEventLane();
    const order: string[] = [];
    const first = gate();
    const running = lane.run(async () => {
      order.push("append:start");
      await first.promise;
      order.push("append:end");
    });
    await flush();
    lane.runInBackground(async () => {
      order.push("receipt");
    });
    await flush();
    expect(order).toEqual(["append:start"]);
    first.release();
    await running;
    await lane.backgroundSettled();
    expect(order).toEqual(["append:start", "append:end", "receipt"]);
  });

  test("awaited appends stay concurrent with each other", async () => {
    const lane = createTurnEventLane();
    const started: string[] = [];
    const held = gate();
    const a = lane.run(async () => {
      started.push("a");
      await held.promise;
    });
    const b = lane.run(async () => {
      started.push("b");
    });
    await b;
    expect(started).toEqual(["a", "b"]);
    held.release();
    await a;
  });

  test("receipts keep their issue order", async () => {
    const lane = createTurnEventLane();
    const order: number[] = [];
    for (const n of [1, 2, 3]) {
      lane.runInBackground(async () => {
        await Bun.sleep(4 - n);
        order.push(n);
      });
    }
    await lane.run(async () => {
      order.push(4);
    });
    expect(order).toEqual([1, 2, 3, 4]);
  });

  test("a failed receipt neither fails later appends nor the drain", async () => {
    const lane = createTurnEventLane();
    lane.runInBackground(async () => {
      throw new Error("delivery failed");
    });
    await expect(lane.run(async () => "next")).resolves.toBe("next");
    await expect(lane.backgroundSettled()).resolves.toBeUndefined();
  });

  test("an awaited append's own failure still reaches its caller", async () => {
    const lane = createTurnEventLane();
    const failure = new Error("fenced");
    await expect(
      lane.run(async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    lane.runInBackground(async () => undefined);
    await expect(lane.backgroundSettled()).resolves.toBeUndefined();
  });

  test("the drain waits for receipts, including ones issued while it waits", async () => {
    const lane = createTurnEventLane();
    const done: string[] = [];
    const first = gate();
    lane.runInBackground(async () => {
      await first.promise;
      done.push("first");
    });
    let drained = false;
    const drain = lane.backgroundSettled().then(() => {
      drained = true;
    });
    const second = gate();
    lane.runInBackground(async () => {
      await second.promise;
      done.push("second");
    });
    first.release();
    await flush();
    expect(drained).toBe(false);
    second.release();
    await drain;
    expect(done).toEqual(["first", "second"]);
  });
});

describe("startup progress receipts", () => {
  const accepted = { events: [], accepted: true, canonicalStartupMilestones: [] };

  test("go to the background lane when the attempt wired one", async () => {
    const background: Array<Parameters<TurnEventPublisher>[0]> = [];
    const publish: TurnEventPublisher = async () => {
      throw new Error("must not await a progress receipt");
    };
    const publishInBackground: TurnBackgroundEventPublisher = (events) => {
      background.push(events);
    };
    await publishStartupProgress({ publish, publishInBackground }, [
      { type: "turn.startup.phase.started", payload: { phase: "tools" } },
    ]);
    expect(background).toEqual([
      [
        {
          type: "turn.startup.phase.started",
          payload: { phase: "tools" },
          occurredAt: expect.any(Date),
        },
      ],
    ]);
  });

  test("stay ordinary awaited appends without a lane", async () => {
    const published: Array<Parameters<TurnEventPublisher>[0]> = [];
    await publishStartupProgress(
      {
        publish: async (events) => {
          published.push(events);
          return accepted;
        },
        publishInBackground: null,
      },
      [{ type: "turn.startup.phase.started", payload: { phase: "tools" } }],
    );
    expect(published).toHaveLength(1);
  });

  test("sandbox startup receipts flush without waiting for their delivery", async () => {
    const observability = createObservability(testSettings(), { component: "worker" });
    const lane = createTurnEventLane();
    const delivery = gate();
    const delivered: Array<Parameters<TurnEventPublisher>[0]> = [];
    const append: TurnEventPublisher = async (events) => {
      await delivery.promise;
      delivered.push(events);
      return accepted;
    };
    const publishInBackground: TurnBackgroundEventPublisher = (events, options) => {
      lane.runInBackground(() =>
        options?.measureDelivery ? options.measureDelivery(() => append(events)) : append(events),
      );
    };
    const result = await withSandboxStartupPhases(
      {
        observability,
        provider: "test",
        backend: "modal",
        publish: async () => {
          throw new Error("must not await sandbox startup receipts");
        },
        publishInBackground,
      },
      async (measure) => measure("credential_mint", async () => 7),
    );
    // The operation finished while its receipt is still being delivered.
    expect(result).toBe(7);
    expect(delivered).toHaveLength(0);
    delivery.release();
    await lane.backgroundSettled();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]![0]).toMatchObject({
      type: "turn.startup.phase.completed",
      payload: { phase: "credential_mint" },
    });
    expect(await observability.prometheusMetrics()).toMatch(
      /opengeni_turn_startup_phase_duration_seconds_count\{[^}]*outcome="completed"[^}]*phase="startup_phase_delivery"[^}]*\} 1\b/,
    );
  });
});

describe("model request audits", () => {
  const request = (phase: string) => ({ type: "agent.model.request" as const, payload: { phase } });

  test("streaming phases never hold the provider's bytes behind a database append", async () => {
    const delivery = gate();
    const committed: string[] = [];
    const stamps: Array<Date | undefined> = [];
    const publisher = createTurnEventPublisher(async (events) => {
      const phases = events.map((entry) => (entry.payload as { phase: string }).phase);
      if (phases.includes("headers")) await delivery.promise;
      committed.push(...phases);
      stamps.push(...events.map((entry) => entry.occurredAt));
      return { accepted: true, events: [], canonicalStartupMilestones: [] };
    });
    await publishModelRequestAudit(publisher, "started", [request("started")]);
    // Headers and the first byte return while their append is still blocked.
    await publishModelRequestAudit(publisher, "headers", [request("headers")]);
    await publishModelRequestAudit(publisher, "first_byte", [request("first_byte")]);
    expect(committed).toEqual(["started"]);
    // The terminal audit is awaited and still commits after them.
    const terminal = publishModelRequestAudit(publisher, "completed", [request("completed")]);
    await flush();
    expect(committed).toEqual(["started"]);
    delivery.release();
    await terminal;
    expect(committed).toEqual(["started", "headers", "first_byte", "completed"]);
    // Background audits keep the time they were observed, not the time they landed.
    expect(stamps[0]).toBeUndefined();
    expect(stamps[1]).toBeInstanceOf(Date);
    expect(stamps[2]).toBeInstanceOf(Date);
    expect(stamps[3]).toBeUndefined();
  });

  test("stay awaited without a background lane", async () => {
    const published: string[] = [];
    await publishModelRequestAudit(
      {
        publish: async (events) => {
          published.push(...events.map((entry) => (entry.payload as { phase: string }).phase));
          return { accepted: true, events: [], canonicalStartupMilestones: [] };
        },
        publishInBackground: null,
      },
      "first_byte",
      [request("first_byte")],
    );
    expect(published).toEqual(["first_byte"]);
  });
});
