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

test("hanging up on a path that works still waits for the last words", async () => {
  const live = call("accept");
  await live.controller.start();
  live.lives[0]!.confirmsClose = false;
  const stopping = live.controller.stop();
  stopping.catch(() => undefined);
  await pass(6_000);
  await expect(stopping).rejects.toThrow("still closing");
  live.lives[0]!.lastWords = [["user", "Bye then"]];
  live.lives[0]!.end();
  await live.controller.stop();
  expect(live.transcript()).toEqual(["user: Bye then"]);
  live.expectReleased();
});
