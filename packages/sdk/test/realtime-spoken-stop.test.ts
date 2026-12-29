import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { GptLiveContextOutbox } from "../src/gpt-live-context-outbox";
import { MINUTE, type Live, call, pass, settle } from "./gpt-live-call";

// The browser's way to read how loud the muted voice is.
class FakeAudioContext {
  static open = 0;
  static running = true;
  /** The level it goes on giving, whatever the voice does. */
  static stuckAt: number | null = null;
  static reads = 0;
  constructor() {
    FakeAudioContext.open += 1;
  }
  get state() {
    return FakeAudioContext.running ? "running" : "suspended";
  }
  createAnalyser() {
    return {
      fftSize: 0,
      live: null as Live | null,
      getFloatTimeDomainData(samples: Float32Array) {
        // Sound is never exactly as loud twice.
        FakeAudioContext.reads += 1;
        const level = this.live!.level && this.live!.level + (FakeAudioContext.reads % 2) / 1000;
        samples.fill(FakeAudioContext.stuckAt ?? level);
      },
    };
  }
  createMediaStreamSource(stream: { live: Live }) {
    return { connect: (analyser: { live: Live | null }) => (analyser.live = stream.live) };
  }
  async resume() {}
  async close() {
    FakeAudioContext.open -= 1;
  }
}

const before = (globalThis as { AudioContext?: unknown }).AudioContext;
beforeEach(() => {
  jest.useFakeTimers();
  FakeAudioContext.open = 0;
  FakeAudioContext.running = true;
  FakeAudioContext.stuckAt = null;
  (globalThis as { AudioContext?: unknown }).AudioContext = FakeAudioContext;
});
afterEach(() => {
  jest.useRealTimers();
  (globalThis as { AudioContext?: unknown }).AudioContext = before;
});

const isStop = (said: string): boolean => /^(stopp?|vänta|vent litt)[.!]?$/iu.test(said.trim());

/** A call in which the voice is in the middle of an answer. */
async function speaking(offered = true, shown = true) {
  const live = call("accept");
  live.spokenStop.offered = offered;
  live.spokenStop.shown = shown;
  live.spokenStop.judge = isStop;
  await live.controller.start();
  const session = live.lives[0]!;
  session.says("The delivery comes on Tuesday, and ");
  session.level = 0.1;
  await settle();
  return {
    ...live,
    session,
    quiet: () => live.controller.snapshot().voiceQuiet ?? false,
    endings: () => live.spokenStop.ended.map((mute) => mute.endedBy),
  };
}

describe("a spoken stop", () => {
  test("mutes the voice at once, says so, and keeps its sound readable", async () => {
    const live = await speaking();
    expect(live.hears(0)).toBe(true);
    live.session.hears("Stopp!");
    await settle();
    expect(live.spokenStop.checks).toEqual([
      { said: "Stopp!", saying: "The delivery comes on Tuesday, and" },
    ]);
    expect(live.hears(0)).toBe(false);
    expect(live.session.track.enabled).toBe(true);
    expect(live.quiet()).toBe(true);
    expect(live.controller.snapshot().outputMuted).toBe(false);
    // The voice goes on with the old answer, and then stops: still nothing.
    await pass(6_000);
    live.session.level = 0;
    await pass(30_000);
    expect(live.hears(0)).toBe(false);
    expect(live.quiet()).toBe(true);
    await live.controller.stop();
    expect(live.quiet()).toBe(false);
    expect(live.endings()).toEqual(["call_ended"]);
    expect(FakeAudioContext.open).toBe(0);
  });

  test("is not looked for when the server doesn't offer it", async () => {
    const live = await speaking(false);
    live.session.hears("Stopp!");
    live.update("The offer is sent.", "speakable");
    await pass(10_000);
    expect(live.spokenStop.checks).toEqual([]);
    expect(live.spokenStop.ended).toEqual([]);
    expect(live.hears(0)).toBe(true);
    expect("voiceQuiet" in live.controller.snapshot()).toBe(false);
    expect(live.session.told("session.commentary.append")).toEqual(["The offer is sent."]);
    expect(FakeAudioContext.open).toBe(0);
    await live.controller.stop();
  });

  test("is not looked for when the host can't show it", async () => {
    const live = await speaking(true, false);
    live.session.hears("Stopp!");
    live.update("The offer is sent.", "speakable");
    await pass(10_000);
    expect(live.spokenStop.checks).toEqual([]);
    expect(live.hears(0)).toBe(true);
    expect("voiceQuiet" in live.controller.snapshot()).toBe(false);
    expect(live.session.told("session.commentary.append")).toEqual(["The offer is sent."]);
    await live.controller.stop();
  });

  test("is only looked for while the voice speaks, and in short sentences", async () => {
    const live = await speaking();
    live.session.hears("one two three four five six seven eight nine ten eleven stop");
    await settle();
    await pass(5_000);
    live.session.hears("Stopp!");
    await settle();
    expect(live.spokenStop.checks).toEqual([]);
    expect(live.hears(0)).toBe(true);
    await live.controller.stop();
  });

  test.each(["Avslutt samtalen", "Stoppa jobbet", "Zatrzymaj zadanie"])(
    "«%s» is for the call or the work, so the voice is heard as before",
    async (said) => {
      // Its first word alone may well be a stop. After a long pause the voice is
      // muted, and the rest must undo that.
      const live = await speaking();
      live.spokenStop.judge = (heard) => heard.trim() === said.split(" ")[0];
      const [first, rest] = said.split(" ") as [string, string];
      live.session.hears(first);
      await settle();
      expect(live.quiet()).toBe(false);
      await pass(1_250);
      expect(live.quiet()).toBe(true);
      live.session.hears(` ${rest}`);
      await settle();
      expect(live.spokenStop.checks.at(-1)!.said).toBe(said);
      expect(live.quiet()).toBe(false);
      expect(live.hears(0)).toBe(true);
      expect(live.endings()).toEqual(["same_words"]);
      await live.controller.stop();
    },
  );

  // Pieces as they came from GPT-Live, with the time since the one before.
  const recorded: Array<[name: string, pieces: Array<[number, string]>]> = [
    [
      "a job",
      [
        [0, " Stop"],
        [40, " the"],
        [387, " report"],
        [493, " job"],
        [459, ", please"],
        [163, " "],
      ],
    ],
    [
      "a question",
      [
        [0, " Wait"],
        [445, ", what"],
        [213, " does"],
        [132, " that"],
        [439, " cost"],
        [171, " "],
      ],
    ],
    [
      "a question after a dash",
      [
        [0, " Wait—"],
        [435, "what"],
        [214, " does"],
        [593, " that cost"],
        [306, " "],
      ],
    ],
    [
      "going on",
      [
        [0, " Ikke"],
        [428, " stopp"],
        [783, ", bare"],
        [885, " fortsett"],
        [598, " "],
      ],
    ],
    [
      "going on, again",
      [
        [0, " Ikke"],
        [403, " stopp"],
        [999, "—bare"],
        [789, " fortsett"],
        [407, "."],
      ],
    ],
    [
      "a story",
      [
        [0, " Forresten, stopp"],
        [20, "et det"],
        [170, " i går"],
        [384, " "],
      ],
    ],
  ];
  test.each(recorded)("words that go on are never muted: %s", async (_name, pieces) => {
    const live = await speaking();
    // Every unfinished piece that sounds like a stop is taken for one.
    live.spokenStop.judge = (said) => /(stopp?|wait—?|bare)$/iu.test(said);
    let muted = false;
    for (const [after, piece] of pieces) {
      for (let left = after; left > 0; left -= 10) {
        jest.advanceTimersByTime(Math.min(10, left));
        await settle();
        muted ||= live.quiet();
      }
      live.session.says("and so ");
      live.session.hears(piece);
      await settle();
      muted ||= live.quiet();
    }
    await pass(2_000);
    expect(muted || live.quiet()).toBe(false);
    expect(live.spokenStop.checks.length).toBeGreaterThan(1);
    await live.controller.stop();
  });

  test.each([" ", "."])(
    "mutes when the words end with «%s», without a second check",
    async (end) => {
      const live = await speaking();
      live.session.hears(" Stopp");
      await pass(250);
      expect(live.quiet()).toBe(false);
      live.session.hears(end);
      await settle();
      expect(live.quiet()).toBe(true);
      expect(live.spokenStop.checks).toHaveLength(1);
      await live.controller.stop();
    },
  );

  test("mutes when the end comes before the answer to the check", async () => {
    const live = await speaking();
    let answer!: (stop: boolean) => void;
    live.spokenStop.judge = () => new Promise((resolve) => (answer = resolve));
    live.session.hears(" Stopp");
    await pass(250);
    live.session.hears(".");
    await settle();
    expect(live.quiet()).toBe(false);
    answer(true);
    await settle();
    expect(live.quiet()).toBe(true);
    expect(live.spokenStop.checks).toHaveLength(1);
    await live.controller.stop();
  });

  test("mutes after 1.2 seconds when the words never end, unless the call is over", async () => {
    const live = await speaking();
    live.session.hears(" Stopp");
    await pass(1_000);
    expect(live.quiet()).toBe(false);
    await pass(250);
    expect(live.quiet()).toBe(true);
    await live.controller.stop();
    const over = await speaking();
    over.session.hears(" Stopp");
    await pass(250);
    await over.controller.stop();
    await pass(2_000);
    expect(over.endings()).toEqual([]);
    expect(over.quiet()).toBe(false);
  });

  test("a check that fails or takes too long mutes nothing", async () => {
    const live = await speaking();
    live.spokenStop.judge = () => Promise.reject(new Error("unavailable"));
    live.session.hears("Stopp!");
    await settle();
    expect(live.hears(0)).toBe(true);
    let late!: (stop: boolean) => void;
    live.spokenStop.judge = () => new Promise((resolve) => (late = resolve));
    await pass(1_750);
    live.session.says("the crane on Friday.");
    live.session.hears("Stopp!");
    await pass(1_750);
    late(true);
    await settle();
    expect(live.spokenStop.checks).toHaveLength(2);
    expect(live.hears(0)).toBe(true);
    await live.controller.stop();
  });
});

describe("the voice is heard again", () => {
  test("when the person presses the button, without a server, and that stop is settled", async () => {
    const live = await speaking();
    live.session.hears("Stopp!");
    await settle();
    await pass(1_000);
    live.network.api = "down";
    live.controller.hearVoiceAgain!();
    expect(live.quiet()).toBe(false);
    expect(live.hears(0)).toBe(true);
    live.session.hears(" ");
    live.session.hears("Stopp!");
    await settle();
    expect(live.hears(0)).toBe(true);
    expect(live.spokenStop.ended).toEqual([{ durationMs: 1_000, endedBy: "button" }]);
    live.network.api = "up";
    await live.controller.stop();
  });

  test("for the reply to something else, once the old answer has ended", async () => {
    const live = await speaking();
    live.session.hears("Stopp!");
    await pass(2_000);
    live.session.hears("When does the crane come?");
    await settle();
    await pass(1_000);
    // Still the old answer.
    expect(live.hears(0)).toBe(false);
    live.session.level = 0;
    await pass(750);
    expect(live.hears(0)).toBe(true);
    expect(live.endings()).toEqual(["new_words"]);
    await live.controller.stop();
  });

  test("stays muted when they only repeat the stop", async () => {
    const live = await speaking();
    live.session.hears("Stopp!");
    await pass(2_000);
    live.session.hears("Stopp.");
    live.session.level = 0;
    await pass(10_000);
    expect(live.hears(0)).toBe(false);
    await live.controller.stop();
  });

  test("for an answer, question or approval, which waits until the old one is over", async () => {
    const live = await speaking();
    live.session.hears("Stopp!");
    await settle();
    await pass(2_000);
    live.update("Shall I send the offer?", "speakable");
    live.update("Silent.", "commentary");
    await pass(4_000);
    expect(live.session.told("session.commentary.append")).toEqual([]);
    live.session.level = 0;
    await pass(2_750);
    expect(live.hears(0)).toBe(false);
    expect(live.session.told("session.commentary.append")).toEqual([]);
    await pass(500);
    expect(live.hears(0)).toBe(true);
    expect(live.session.told("session.commentary.append")).toEqual(["Shall I send the offer?"]);
    expect(live.session.told("session.thinking.append")).toEqual(["Silent."]);
    expect(live.endings()).toEqual(["answer"]);
    await live.controller.stop();
  });

  test("for an answer after two minutes, even when the old one never ends", async () => {
    const live = await speaking();
    live.session.hears("Stopp!");
    live.update("Done.", "speakable");
    await pass(119_000);
    expect(live.quiet()).toBe(true);
    await pass(5_000);
    expect(live.hears(0)).toBe(true);
    expect(live.endings()).toEqual(["timeout"]);
    await live.controller.stop();
  });
});

test("time decides in React Native too, which has no `AudioContext`", async () => {
  delete (globalThis as { AudioContext?: unknown }).AudioContext;
  const live = await speaking();
  live.session.hears("Stopp!");
  await settle();
  expect(live.hears(0)).toBe(false);
  await pass(5_000);
  expect(live.quiet()).toBe(true);
  live.session.hears("When does the crane come?");
  await pass(750);
  expect(live.hears(0)).toBe(true);
  live.session.says("On Friday.");
  await pass(1_750);
  live.session.hears("Stopp!");
  await settle();
  live.update("The offer is sent.", "speakable");
  await pass(9_750);
  expect(live.quiet()).toBe(true);
  await pass(500);
  expect(live.hears(0)).toBe(true);
  expect(live.session.told("session.commentary.append")).toEqual(["The offer is sent."]);
  expect(live.endings()).toEqual(["new_words", "answer"]);
  await live.controller.stop();
});

describe.each([
  ["can't be read", () => (FakeAudioContext.running = false)],
  ["is stuck", () => (FakeAudioContext.stuckAt = 0.1)],
])("when the level %s, time decides", (_name, breaks) => {
  test("for the reply, once their words are complete", async () => {
    const live = await speaking();
    live.session.hears("Stopp!");
    // It could be read at first.
    await pass(2_000);
    breaks();
    await pass(1_000);
    expect(live.quiet()).toBe(true);
    live.session.hears("When does ");
    await pass(250);
    live.session.hears("the crane come?");
    await pass(250);
    expect(live.quiet()).toBe(true);
    await pass(750);
    expect(live.hears(0)).toBe(true);
    expect(live.endings()).toEqual(["new_words"]);
    await live.controller.stop();
  });

  test("but not when they only repeat the stop", async () => {
    breaks();
    const live = await speaking();
    live.session.hears("Stopp!");
    await pass(2_000);
    live.session.hears("Stopp.");
    await pass(30_000);
    expect(live.hears(0)).toBe(false);
    await live.controller.stop();
  });

  test("for an answer ten seconds after the mute", async () => {
    breaks();
    const live = await speaking();
    live.session.hears("Stopp!");
    await settle();
    live.update("Done.", "speakable");
    await pass(9_500);
    expect(live.hears(0)).toBe(false);
    expect(live.session.told("session.commentary.append")).toEqual([]);
    await pass(1_000);
    expect(live.hears(0)).toBe(true);
    expect(live.session.told("session.commentary.append")).toEqual(["Done."]);
    expect(live.endings()).toEqual(["answer"]);
    await live.controller.stop();
  });
});

test("another loudspeaker while muted: still muted and saying so, then heard at the old volume", async () => {
  const live = await speaking();
  live.speaker.volume = 0.7;
  live.session.hears("Stopp!");
  await settle();
  live.speaker.sinkId = "headphones";
  await pass(3_000);
  expect(live.quiet()).toBe(true);
  expect(live.hears(0)).toBe(false);
  live.controller.hearVoiceAgain!();
  expect(live.hears(0)).toBe(true);
  expect(live.speaker).toMatchObject({ sinkId: "headphones", volume: 0.7 });
  await live.controller.stop();
});

describe("the person's own mute wins", () => {
  test("over a stop whose words weren't complete when they muted and unmuted", async () => {
    const live = await speaking();
    live.session.hears(" Stopp");
    await pass(250);
    live.controller.setOutputMuted(true);
    await pass(250);
    live.controller.setOutputMuted(false);
    await pass(3_000);
    expect(live.quiet()).toBe(false);
    expect(live.hears(0)).toBe(true);
    await live.controller.stop();
  });

  test("over a spoken stop that opens again", async () => {
    const live = await speaking();
    live.session.hears("Stopp!");
    await settle();
    live.controller.setOutputMuted(true);
    expect(live.controller.snapshot()).toMatchObject({ voiceQuiet: false, outputMuted: true });
    expect(live.endings()).toEqual(["own_mute"]);
    live.session.level = 0;
    live.update("Done.", "speakable");
    live.controller.hearVoiceAgain!();
    await pass(10_000);
    expect(live.hears(0)).toBe(false);
    live.controller.setOutputMuted(false);
    expect(live.hears(0)).toBe(true);
    await live.controller.stop();
  });

  test("and nothing is checked while it is on", async () => {
    const live = await speaking();
    live.controller.setOutputMuted(true);
    live.session.hears("Stopp!");
    await settle();
    expect(live.spokenStop.checks).toEqual([]);
    await live.controller.stop();
  });
});

describe("a new connection is never muted without saying so", () => {
  test("after the old one broke", async () => {
    const live = await speaking();
    live.session.hears("Stopp!");
    await settle();
    expect(live.quiet()).toBe(true);
    live.session.dies();
    await pass(10_000);
    expect(live.lives).toHaveLength(2);
    expect(live.quiet()).toBe(false);
    expect(live.hears(1)).toBe(true);
    expect(live.endings()).toEqual(["connection"]);
    await live.controller.stop();
  });

  test("after a planned replacement, which waits for the muted voice and takes the held answer", async () => {
    const live = await speaking();
    await pass(15 * MINUTE - 5_000);
    live.session.says("and so on ");
    live.session.hears("Stopp!");
    await settle();
    expect(live.quiet()).toBe(true);
    await pass(10_000);
    // The muted voice still speaks.
    expect(live.quiet()).toBe(true);
    expect(live.lives.at(-1)!.askedToClose).toBe(false);
    live.session.level = 0;
    await pass(20_000);
    expect(live.lives.length).toBeGreaterThan(1);
    expect(live.quiet()).toBe(false);
    expect(live.hears(live.lives.length - 1)).toBe(true);
    await live.controller.stop();
  });

  test("in the next call", async () => {
    const live = await speaking();
    live.session.hears("Stopp!");
    await settle();
    await live.controller.stop();
    await live.controller.start();
    expect(live.quiet()).toBe(false);
    expect(live.hears(1)).toBe(true);
    await live.controller.stop();
  });
});

test("held commentary keeps the order, and the time it has waited", () => {
  const sent: unknown[] = [];
  const outbox = new GptLiveContextOutbox((message) => void sent.push(message.content));
  outbox.add("session.thinking.append", "a", null);
  outbox.holdCommentary(true);
  outbox.add("session.thinking.append", "b", null);
  expect(outbox.commentaryWaitingSince()).toBeNull();
  outbox.add("session.commentary.append", "c", null);
  const since = Date.now();
  jest.advanceTimersByTime(30_000);
  outbox.add("session.commentary.append", "d", null);
  outbox.add("session.thinking.append", "e", null);
  expect(outbox.commentaryWaitingSince()).toBe(since);
  expect(sent).toEqual(["a", "b"]);
  outbox.holdCommentary(false);
  expect(sent).toEqual(["a", "b", "c", "d", "e"]);
  expect(outbox.commentaryWaitingSince()).toBeNull();
  outbox.stop();
});
