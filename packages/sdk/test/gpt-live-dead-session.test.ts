import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { call, MINUTE, pass } from "./gpt-live-call";

beforeEach(() => void jest.useFakeTimers());
afterEach(() => void jest.useRealTimers());

async function talking(...answers: Parameters<typeof call>) {
  const live = call(...(answers.length ? answers : (["accept"] as const)));
  await live.controller.start();
  await pass(10_000);
  return live;
}

describe("a GPT-Live session that dies behind a connection that looks healthy", () => {
  test("is replaced within seconds, and nothing is said or stored twice", async () => {
    const live = await talking();
    live.update("The report is ready.", "speakable");
    await pass(3_000);
    live.lives[0]!.hears("Thanks. And then?");
    live.lives[0]!.fallsSilent();
    await pass(4_000);
    expect(live.status()).toBe("active");
    await pass(3_500);
    // No further wait for a confirmation that can't come.
    expect(live.requests).toHaveLength(2);
    expect(live.status()).toBe("active");
    live.expectOnlyIn(1);
    expect(live.lives[0]!.closed).toBe(true);
    live.lives[1]!.says("Then we send it.");
    await pass(3 * MINUTE);
    expect(live.requests).toHaveLength(2);
    expect(live.statuses).toEqual(["idle", "starting", "active", "recovering", "active"]);
    expect(live.transcript()).toEqual(["user: Thanks. And then?", "assistant: Then we send it."]);
    expect(live.lives.map((one) => one.told("session.commentary.append"))).toEqual([
      ["The report is ready."],
      [],
    ]);
    await live.controller.stop();
    live.expectReleased();
  });

  test("stays given up when the browser says that the path is fine", async () => {
    const live = await talking("accept", "hold");
    live.lives[0]!.fallsSilent();
    await pass(7_000);
    expect(live.status()).toBe("recovering");
    live.lives[0]!.heals();
    await pass(1_000);
    expect(live.status()).toBe("recovering");
    live.held[0]!();
    await pass(1_000);
    expect(live.status()).toBe("active");
    live.expectOnlyIn(1);
    await live.controller.stop();
    live.expectReleased();
  });

  test("can be hung up before and after it is noticed", async () => {
    for (const after of [2_000, 7_000]) {
      const live = await talking("accept", "hold");
      live.lives[0]!.fallsSilent();
      await pass(after);
      void live.controller.stop();
      expect(live.status()).toBe("idle");
      await pass(MINUTE);
      live.held[0]?.();
      await pass(MINUTE);
      expect(live.status()).toBe("idle");
      expect(live.ended).toEqual(["user_stop"]);
      live.expectReleased();
    }
  });

  test("hands over at once when its planned replacement is on the way", async () => {
    const live = call("accept", "hold");
    await live.untilDue();
    await pass(1_000);
    expect(live.requests).toHaveLength(2);
    live.lives[0]!.hears("Are you there?");
    live.lives[0]!.fallsSilent();
    await pass(7_000);
    expect(live.status()).toBe("recovering");
    live.held[0]!();
    await pass(1_000);
    expect(live.status()).toBe("active");
    live.expectOnlyIn(1);
    expect(live.requests).toHaveLength(2);
    expect(live.transcript()).toEqual(["user: Are you there?"]);
    await live.controller.stop();
    live.expectReleased();
  });
});

describe("a healthy GPT-Live call is left alone", () => {
  test("through a long silence, muted on both sides", async () => {
    const live = await talking();
    await pass(5 * MINUTE);
    live.controller.setInputMuted(true);
    live.controller.setOutputMuted(true);
    await pass(5 * MINUTE);
    expect(live.requests).toHaveLength(1);
    expect(live.statuses).toEqual(["idle", "starting", "active"]);
    await live.controller.stop();
  });

  test("on standby, also when nothing is sent then", async () => {
    const live = await talking();
    live.lives[0]!.emit({ type: "session.paused" });
    live.lives[0]!.streams = false;
    await pass(5 * MINUTE);
    live.lives[0]!.emit({ type: "session.resumed" });
    await pass(2_000);
    live.lives[0]!.streams = true;
    await pass(MINUTE);
    expect(live.requests).toHaveLength(1);
    expect(live.statuses).toEqual(["idle", "starting", "active"]);
    await live.controller.stop();
  });

  test("through a network hiccup of four seconds", async () => {
    const live = await talking();
    for (let hiccup = 0; hiccup < 5; hiccup += 1) {
      live.lives[0]!.streams = false;
      await pass(4_000);
      live.lives[0]!.streams = true;
      await pass(5_000);
    }
    expect(live.requests).toHaveLength(1);
    expect(live.statuses).toEqual(["idle", "starting", "active"]);
    await live.controller.stop();
  });
});
