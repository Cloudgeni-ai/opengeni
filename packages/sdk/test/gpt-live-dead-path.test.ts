import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { call, MINUTE, pass, refused } from "./gpt-live-call";

beforeEach(() => void jest.useFakeTimers());
afterEach(() => void jest.useRealTimers());

describe("a GPT-Live call whose network path dies for good", () => {
  test("reconnects once, and nothing is said or stored twice", async () => {
    const live = call("accept");
    await live.controller.start();
    live.update("The report is ready.", "speakable");
    await pass(10_000);
    live.lives[0]!.hears("Thanks. And then?");
    live.lives[0]!.dies();
    await pass(1_000);
    expect(live.status()).toBe("recovering");
    // It waits once for the old session's last words, which can't come.
    expect(live.requests).toHaveLength(1);
    await pass(6_000);
    expect(live.requests).toHaveLength(2);
    expect(live.status()).toBe("active");
    live.expectOnlyIn(1);
    expect(live.lives[0]!.closed).toBe(true);
    live.lives[1]!.says("Then we send it.");
    await pass(3 * MINUTE);
    expect(live.requests).toHaveLength(2);
    expect(live.transcript()).toEqual(["user: Thanks. And then?", "assistant: Then we send it."]);
    expect(live.lives.map((one) => one.told("session.commentary.append"))).toEqual([
      ["The report is ready."],
      [],
    ]);
    await live.controller.stop();
    live.expectReleased();
  });

  test("gives an answer it could not deliver to the new session", async () => {
    const live = call("accept");
    await live.controller.start();
    await pass(5_000);
    live.lives[0]!.dies();
    live.update("The report is ready.", "speakable");
    await pass(20_000);
    expect(live.lives.map((one) => one.told("session.commentary.append"))).toEqual([
      [],
      ["The report is ready."],
    ]);
    await live.controller.stop();
  });

  test("waits for the old session only once, however many tries it takes", async () => {
    const down = refused(502, "provider_unavailable");
    const live = call("accept", down, down, "accept");
    await live.controller.start();
    await pass(5_000);
    live.lives[0]!.dies();
    await pass(10_000);
    // About 5 seconds for the old session, then the usual waits of 1 and 2.
    expect(live.requests).toHaveLength(4);
    expect(live.requests[3]! - live.requests[1]!).toBeLessThan(4_000);
    expect(live.status()).toBe("active");
    live.expectOnlyIn(3);
    await live.controller.stop();
    live.expectReleased();
  });

  test("can be hung up", async () => {
    const live = call("accept", "hold");
    await live.controller.start();
    await pass(5_000);
    live.lives[0]!.hears("Bye");
    live.lives[0]!.dies();
    const stopping = live.controller.stop();
    await pass(6_000);
    await stopping;
    expect(live.status()).toBe("idle");
    expect(live.ended).toEqual(["user_stop"]);
    expect(live.transcript()).toEqual(["user: Bye"]);
    live.expectReleased();
    await pass(5 * MINUTE);
    expect(live.requests).toHaveLength(1);
  });

  test("can be hung up while it reconnects", async () => {
    const live = call("accept", "hold");
    await live.controller.start();
    await pass(5_000);
    live.lives[0]!.dies();
    await pass(7_000);
    expect(live.requests).toHaveLength(2);
    await live.controller.stop();
    expect(live.status()).toBe("idle");
    live.held[0]!();
    await pass(1_000);
    live.expectReleased();
  });
});

// What "hung up" means for the person, checked the moment `stop()` is called.
function expectOver(live: ReturnType<typeof call>): void {
  expect(live.tracks.map((track) => track.readyState)).toEqual(live.tracks.map(() => "ended"));
  expect(live.lives.map((one) => one.closed || one.muted)).toEqual(live.lives.map(() => true));
  expect(live.controller.snapshot()).toMatchObject({
    status: "idle",
    mode: null,
    microphone: "inactive",
    audibleOutput: "inactive",
    error: null,
  });
}

/** Nothing brought it back: no connection, no microphone, no other status. */
function expectStillOver(live: ReturnType<typeof call>, connections = 1): void {
  expect(live.requests).toHaveLength(connections);
  expect(live.tracks).toHaveLength(connections);
  expect(live.statuses).toEqual(["idle", "starting", "active", "idle"]);
  expectOver(live);
  live.expectReleased();
}

async function talking() {
  const live = call("accept");
  await live.controller.start();
  await pass(5_000);
  live.lives[0]!.hears("Bye");
  return live;
}

describe("hanging up a call", () => {
  test("ends it at once, and the last words are stored after that", async () => {
    const live = await talking();
    live.lives[0]!.confirmsClose = false;
    live.lives[0]!.lastWords = [["assistant", "Goodbye"]];
    void live.controller.stop();
    expectOver(live);
    await pass(2_000);
    live.lives[0]!.end();
    await pass(1_000);
    expect(live.transcript()).toEqual(["user: Bye", "assistant: Goodbye"]);
    expect(live.ended).toEqual(["user_stop"]);
    await pass(5 * MINUTE);
    expectStillOver(live);
  });

  test.each([1_000, 5_000, 6_000, 8_000, 12_000])(
    "stays ended when its path is noticed as dead %d ms later",
    async (after) => {
      const live = await talking();
      live.lives[0]!.dead = true;
      void live.controller.stop();
      expectOver(live);
      await pass(after);
      live.lives[0]!.breaks();
      await pass(5 * MINUTE);
      expect(live.transcript()).toEqual(["user: Bye"]);
      expect(live.ended).toEqual(["user_stop"]);
      expectStillOver(live);
    },
  );

  for (const api of ["down", "silent"] as const) {
    test.each([8_000, 15_000, 25_000])(
      `reaches the server when the network is back after %d ms (${api})`,
      async (back) => {
        const live = await talking();
        live.lives[0]!.dead = true;
        live.network.api = api;
        void live.controller.stop();
        expectOver(live);
        await pass(back);
        expect(live.ended).toEqual([]);
        live.network.api = "up";
        await pass(9_000);
        // The lease was last renewed five seconds before the hang-up. Once it
        // has run out the call is over on the server, and the words are lost.
        const inTime = back < 25_000;
        expect(live.ended).toEqual([inTime ? "user_stop" : "lease_expired"]);
        expect(live.transcript()).toEqual(inTime ? ["user: Bye"] : []);
        await pass(5 * MINUTE);
        expectStillOver(live);
      },
    );

    test.each([8_000, 15_000, 25_000])(
      `a new call says why it can't start, and works when the network is back after %d ms (${api})`,
      async (back) => {
        const live = await talking();
        live.lives[0]!.dead = true;
        live.network.api = api;
        void live.controller.stop();
        const refusal = live.controller.start().then(
          () => null,
          (error: Error) => error,
        );
        await pass(back);
        live.network.api = "up";
        if (api === "down") {
          expect((await refusal)?.name).toBe("TypeError");
          expect(live.controller.snapshot()).toMatchObject({ status: "error", mode: null });
        }
        await pass(9_000);
        // A server that never answers can keep this start waiting until then.
        if (live.status() === "error") void live.controller.start();
        await pass(1_000);
        expect(live.status()).toBe("active");
        expect(live.calls()).toBe(2);
        expect(live.ended).toHaveLength(1);
        live.expectOnlyIn(1);
        live.lives[1]!.hears("Hello again");
        // Nothing that is late for the old call touches the new one.
        live.lives[0]!.breaks();
        await pass(5 * MINUTE);
        expect(live.requests).toHaveLength(2);
        expect(live.status()).toBe("active");
        live.expectOnlyIn(1);
        expect(live.transcript().filter((line) => line === "user: Hello again")).toHaveLength(1);
        await live.controller.stop();
        live.expectReleased();
        expect(live.ended).toHaveLength(2);
      },
    );
  }

  test("holds for a voice that confirms no close", async () => {
    const live = call("accept");
    live.voice.drains = false;
    await live.controller.start();
    await pass(5_000);
    live.network.api = "down";
    void live.controller.stop();
    expectOver(live);
    await pass(8_000);
    live.lives[0]!.breaks();
    live.network.api = "up";
    await pass(5 * MINUTE);
    expect(live.ended).toEqual(["user_stop"]);
    expectStillOver(live);
  });

  test("ends on the server by its lease when it can never be told", async () => {
    const live = await talking();
    live.network.api = "down";
    void live.controller.stop();
    await pass(5 * MINUTE);
    live.network.api = "up";
    // Nothing more is tried, and the next call finds the old one over.
    await pass(MINUTE);
    expect(live.ended).toEqual([]);
    await live.controller.start();
    expect(live.ended).toEqual(["lease_expired"]);
    expect(live.status()).toBe("active");
    await live.controller.stop();
  });

  test.each([1_000, 5_000, 6_000, 8_000, 12_000])(
    "a new call right after works, whenever the old path is noticed as dead (%d ms)",
    async (after) => {
      const live = await talking();
      live.lives[0]!.dead = true;
      void live.controller.stop();
      void live.controller.start();
      expect(live.status()).toBe("starting");
      await pass(after);
      live.lives[0]!.breaks();
      await pass(6_000);
      expect(live.status()).toBe("active");
      expect(live.ended).toEqual(["user_stop"]);
      expect(live.transcript()).toEqual(["user: Bye"]);
      expect(live.requests).toHaveLength(2);
      live.expectOnlyIn(1);
      await live.controller.stop();
      live.expectReleased();
    },
  );

  test("a new call can be hung up while the old one is still being ended", async () => {
    const live = await talking();
    live.lives[0]!.confirmsClose = false;
    void live.controller.stop();
    void live.controller.start();
    await pass(1_000);
    void live.controller.stop();
    expectOver(live);
    await pass(5 * MINUTE);
    expect(live.calls()).toBe(1);
    expect(live.requests).toHaveLength(1);
    expect(live.ended).toEqual(["user_stop"]);
    live.expectReleased();
  });

  test("late news of it, and closing the view, change nothing", async () => {
    const live = await talking();
    const { operationId, id, model, leaseExpiresAt } = live.mode();
    live.lives[0]!.confirmsClose = false;
    void live.controller.stop();
    const news = { operationId, realtimeId: id, model, leaseExpiresAt, version: 1 };
    await live.controller.observeLifecycle({ ...news, state: "active" } as never);
    expectOver(live);
    live.controller.close();
    await pass(6_000);
    expect(live.ended).toEqual(["user_stop"]);
    expect(live.transcript()).toEqual(["user: Bye"]);
    live.expectReleased();
  });
});

test("a reconnect goes on when words are stored while the lease is renewed", async () => {
  const live = call("accept");
  await live.controller.start();
  await pass(5_000);
  live.hooks.heartbeat = async () => {
    live.hooks.heartbeat = null;
    live.lives[0]!.hears("One more thing");
    await new Promise<void>((resolve) => void setTimeout(resolve, 2_000));
  };
  live.lives[0]!.breaks();
  await pass(10_000);
  expect(live.status()).toBe("active");
  expect(live.requests).toHaveLength(2);
  live.expectOnlyIn(1);
  await live.controller.stop();
});
