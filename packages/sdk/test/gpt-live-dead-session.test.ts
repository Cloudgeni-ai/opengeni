import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { call, type Live, MINUTE, pass, refused } from "./gpt-live-call";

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

  test("leaves an answer that waited for the person to pause to the next session, once", async () => {
    // Either the session is dead, or it is there, still hears the person, and
    // doesn't answer when it is asked to close.
    for (const dead of [true, false]) {
      const live = await talking("accept", "hold");
      const [first] = live.lives;
      first!.confirmsClose = false;
      first!.hears("So what I was thinking");
      live.update("The report is ready.", "speakable");
      await pass(500);
      if (dead) first!.fallsSilent();
      else first!.streams = false;
      for (let spoken = 0; spoken < 14; spoken += 1) {
        if (!dead) first!.hears(" and then");
        await pass(500);
      }
      expect(live.requests).toHaveLength(2);
      // The person has paused long before the next session is there.
      await pass(5_000);
      live.held[0]!();
      await pass(1_000);
      live.expectOnlyIn(1);
      await pass(MINUTE);
      expect(live.requests).toHaveLength(2);
      expect(live.lives.map((one) => one.told("session.commentary.append"))).toEqual([
        [],
        ["The report is ready."],
      ]);
      expect(live.rows.map((row) => row.providerAckedAt)).toEqual(["now"]);
      await live.controller.stop();
      live.expectReleased();
    }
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

describe("a service that accepts every start and then goes silent", () => {
  const goesSilent = { ms: 6_000, happens: (live: Live) => live.fallsSilent() };
  const waits = (live: { requests: number[] }) =>
    live.requests.slice(1).map((at, index) => (at - live.requests[index]!) / 1_000);

  test("is tried at once, then ever more slowly, and the call ends after three minutes", async () => {
    const live = call("accept");
    live.voice.after = goesSilent;
    await live.controller.start();
    await pass(5 * MINUTE);
    // Every session is noticed about 11 seconds after its start: six alive, five silent.
    const [first, ...later] = waits(live);
    expect(first).toBeLessThan(13);
    expect(later.map((wait) => Math.round((wait - 11) / 10) * 10)).toEqual([10, 20, 30, 30, 30]);
    expect(live.controller.snapshot()).toMatchObject({
      status: "error",
      error: "The voice service couldn't be reached.",
      failureCode: "provider_error",
    });
    expect(live.ended).toEqual(["user_stop"]);
    live.expectReleased();
    // Nothing goes on by itself, and a new call starts afresh.
    const before = live.requests.length;
    await pass(60 * MINUTE);
    expect(live.requests).toHaveLength(before);
    live.voice.after = null;
    await live.controller.start();
    await pass(10 * MINUTE);
    expect(live.requests).toHaveLength(before + 1);
    expect(live.status()).toBe("active");
    await live.controller.stop();
  });

  test("counts afresh once a session has lasted a minute", async () => {
    const live = await talking();
    for (let death = 1; death <= 6; death += 1) {
      live.lives.at(-1)!.fallsSilent();
      await pass(8_000);
      expect(live.requests).toHaveLength(death + 1);
      expect(live.status()).toBe("active");
      await pass(MINUTE);
    }
    await live.controller.stop();
    live.expectReleased();
  });

  test("later trouble starts from scratch", async () => {
    const live = await talking("accept", "accept", refused(503, "provider_error"), "accept");
    live.lives[0]!.fallsSilent();
    await pass(10 * MINUTE);
    expect(live.requests).toHaveLength(2);
    // Much later a new microphone needs a new session, which fails at first.
    const track = live.tracks.at(-1)!;
    track.readyState = "ended";
    track.dispatchEvent(new Event("ended"));
    await pass(MINUTE);
    expect(live.requests).toHaveLength(4);
    expect(live.status()).toBe("active");
    await live.controller.stop();
    live.expectReleased();
  });

  test("goes on when a session lasts after several have died", async () => {
    const live = call("accept");
    live.voice.after = goesSilent;
    await live.controller.start();
    await pass(MINUTE);
    live.voice.after = null;
    await pass(20 * MINUTE);
    expect(live.status()).toBe("active");
    live.expectOnlyIn(live.lives.length - 1);
    await live.controller.stop();
    live.expectReleased();
  });

  test("can be hung up during a wait, and a retry gives it the full time again", async () => {
    const live = call("accept");
    live.voice.after = goesSilent;
    await live.controller.start();
    await pass(100_000);
    expect(live.status()).toBe("recovering");
    const before = live.requests.length;
    await live.controller.retry();
    await pass(250);
    expect(live.requests).toHaveLength(before + 1);
    await pass(2 * MINUTE);
    expect(live.status()).not.toBe("error");
    void live.controller.stop();
    expect(live.status()).toBe("idle");
    const after = live.requests.length;
    await pass(10 * MINUTE);
    expect(live.requests).toHaveLength(after);
    expect(live.status()).toBe("idle");
    live.expectReleased();
  });

  // The three minutes run from the first loss. A session that works meanwhile
  // must not be cut off at its first short drop, before or after they are over.
  test.each([15, 20, 25, 40, 55])(
    "a drop %i seconds after a long wait for a busy service doesn't end the call",
    async (worked) => {
      for (const drop of ["heals", "is lost"]) {
        const busy = refused(429, "rate_limited", 50);
        const live = await talking("accept", busy, busy, busy, "accept");
        live.lives[0]!.dies();
        while (live.status() !== "active" || live.requests.length < 5) await pass(1_000);
        await pass(worked * 1_000);
        expect(live.status()).toBe("active");
        if (drop === "heals") live.lives.at(-1)!.breaks();
        else live.lives.at(-1)!.dies();
        await pass(1_000);
        if (drop === "heals") live.lives.at(-1)!.heals();
        await pass(MINUTE);
        expect(live.status()).toBe("active");
        await live.controller.stop();
        live.expectReleased();
      }
    },
  );

  test("a call that loses its path every 50 seconds goes on", async () => {
    const live = await talking();
    for (let loss = 0; loss < 20; loss += 1) {
      live.lives.at(-1)!.dies();
      const before = live.lives.length;
      for (let second = 0; second < 60 && live.lives.length === before; second += 1)
        await pass(1_000);
      expect(live.lives.length).toBe(before + 1);
      await pass(50_000);
      expect(live.status()).toBe("active");
    }
    await live.controller.stop();
    live.expectReleased();
  });

  test("the same when the path itself breaks each time", async () => {
    const live = call("accept");
    live.voice.after = { ms: 6_000, happens: (one) => one.dies() };
    await live.controller.start();
    await pass(5 * MINUTE);
    expect(live.requests.length).toBeLessThanOrEqual(8);
    expect(live.status()).toBe("error");
    live.expectReleased();
  });

  test("a session that heals while its replacement waits is kept", async () => {
    const live = call("accept");
    live.voice.after = { ms: 6_000, happens: (one) => one.breaks() };
    await live.controller.start();
    await pass(20_000);
    expect(live.requests).toHaveLength(2);
    expect(live.status()).toBe("recovering");
    live.voice.after = null;
    live.lives[1]!.heals();
    await pass(5 * MINUTE);
    expect(live.requests).toHaveLength(2);
    expect(live.status()).toBe("active");
    live.expectOnlyIn(1);
    await live.controller.stop();
    live.expectReleased();
  });
});

describe("a healthy GPT-Live call is left alone", () => {
  test("when it sends nothing while silent, whether or not it can confirm a close", async () => {
    for (const drains of [true, false]) {
      const live = call("accept");
      live.voice.drains = drains;
      live.voice.after = { ms: 6_000, happens: (one) => (one.streams = false) };
      await live.controller.start();
      await pass(10 * MINUTE);
      expect(live.requests).toHaveLength(2);
      expect(live.status()).toBe("active");
      // The next call finds out for itself.
      await live.controller.stop();
      await live.controller.start();
      await pass(5 * MINUTE);
      expect(live.requests).toHaveLength(4);
      expect(live.status()).toBe("active");
      await live.controller.stop();
      live.expectReleased();
    }
  });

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
