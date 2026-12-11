import { afterEach, beforeEach, expect, jest, setSystemTime, test } from "bun:test";
import { OpenGeniApiError } from "@opengeni/sdk";
import { settleFinishedCapabilityCard } from "../src/session-capability-policy";

type Reply = { outcome: string; reason?: string; updateId?: string } | Error;

function client(replies: Reply[]) {
  const calls: unknown[] = [];
  const fake = {
    continueAfterCapabilitySetup: async (...args: unknown[]) => {
      calls.push(args);
      const reply = replies.shift() ?? { outcome: "not_needed", reason: "no_card" };
      if (reply instanceof Error) throw reply;
      return reply;
    },
  };
  return { calls, client: fake as unknown as Parameters<typeof settleFinishedCapabilityCard>[0] };
}

// Lets the fake client's answer land; timers are faked, microtasks are not.
const flush = async () => {
  for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
};
let clock = Date.parse("2026-12-07T10:00:00.000Z");
// Each view comes after the longest ask-again pause.
const later = () => {
  clock += 11 * 60_000;
  jest.setSystemTime(clock);
};
beforeEach(() => jest.useFakeTimers({ now: clock }));
afterEach(() => {
  jest.useRealTimers();
  setSystemTime();
});

test("a card's views settle each wait once, and a later wait in the same chat again", async () => {
  const { calls, client: fake } = client([{ outcome: "queued", updateId: "u1" }]);
  const settle = (since: string) =>
    settleFinishedCapabilityCard(fake, "ws-waits", "chat", { capabilityId: "api:fiken" }, since);
  settle("2026-12-07T10:00:00.000Z");
  settle("2026-12-07T10:00:00.000Z");
  await flush();
  later();
  settle("2026-12-07T10:00:00.000Z");
  await flush();
  expect(calls).toHaveLength(1);
  // The chat waits again later (the connection expired and was reconnected
  // elsewhere): the same card settles that new wait.
  settle("2026-12-07T12:00:00.000Z");
  await flush();
  expect(calls).toHaveLength(2);
});

test("a failed, not-yet-ready or not-yet-waited-on settle is sent again by the next view; a refused one is not", async () => {
  const { calls, client: fake } = client([
    // What the SDK raises when the request fails in transit.
    new OpenGeniApiError(0, "", { outcomeUnknown: true }),
    new OpenGeniApiError(503, "", {}),
    { outcome: "not_needed", reason: "not_ready" },
    // The chat waits on another card for now; this card may be asked later
    // within the same wait.
    { outcome: "not_needed", reason: "no_card" },
    { outcome: "queued", updateId: "u1" },
  ]);
  const settle = () =>
    settleFinishedCapabilityCard(
      fake,
      "ws-retry",
      "chat",
      { capabilityId: "api:fiken" },
      "2026-12-07T10:00:00.000Z",
    );
  for (let view = 0; view < 6; view += 1) {
    later();
    settle();
    await flush();
  }
  expect(calls).toHaveLength(5);

  const refused = client([new OpenGeniApiError(400, "", {})]);
  for (let view = 0; view < 3; view += 1) {
    later();
    settleFinishedCapabilityCard(
      refused.client,
      "ws-refused",
      "chat",
      { capabilityId: "api:fiken" },
      "2026-12-07T10:00:00.000Z",
    );
    await flush();
  }
  expect(refused.calls).toHaveLength(1);
});

test("a card that may be asked again pauses between views, and a card left on screen asks when the pause ends", async () => {
  const { calls, client: fake } = client([
    { outcome: "not_needed", reason: "no_card" },
    new OpenGeniApiError(500, "", {}),
    { outcome: "queued", updateId: "u1" },
  ]);
  const settle = (signal?: AbortSignal) =>
    settleFinishedCapabilityCard(
      fake,
      "ws-pause",
      "chat",
      { capabilityId: "api:fiken" },
      "2026-12-07T10:00:00.000Z",
      signal,
    );
  later();
  const first = new AbortController();
  settle(first.signal);
  await flush();
  first.abort();
  // Reopened during the pause and left on screen: no request now, one once
  // the pause ends.
  const reopened = new AbortController();
  settle(reopened.signal);
  settle(reopened.signal);
  await flush();
  expect(calls).toHaveLength(1);
  jest.advanceTimersByTime(30_000);
  await flush();
  expect(calls).toHaveLength(2);
  // The next pause doubles; the card still shows, so it asks then.
  jest.advanceTimersByTime(30_000);
  await flush();
  expect(calls).toHaveLength(2);
  jest.advanceTimersByTime(30_000);
  await flush();
  expect(calls).toHaveLength(3);
  // Settled: nothing more, however long the card stays.
  jest.advanceTimersByTime(60 * 60_000);
  await flush();
  expect(calls).toHaveLength(3);
  reopened.abort();
});

test("a card that goes away during the pause doesn't ask again", async () => {
  const { calls, client: fake } = client([{ outcome: "not_needed", reason: "not_ready" }]);
  later();
  const view = new AbortController();
  settleFinishedCapabilityCard(
    fake,
    "ws-gone",
    "chat",
    { capabilityId: "api:fiken" },
    "2026-12-07T10:00:00.000Z",
    view.signal,
  );
  await flush();
  view.abort();
  jest.advanceTimersByTime(60 * 60_000);
  await flush();
  expect(calls).toHaveLength(1);
});

test("a card on screen stops asking once the chat no longer waits", async () => {
  const { calls, client: fake } = client([
    // The chat waits on another card for now.
    { outcome: "not_needed", reason: "no_card" },
    // That card was finished: nothing waits any more.
    { outcome: "not_needed", reason: "not_waiting" },
  ]);
  later();
  const view = new AbortController();
  settleFinishedCapabilityCard(
    fake,
    "ws-stops",
    "chat",
    { capabilityId: "api:fiken" },
    "2026-12-07T10:00:00.000Z",
    view.signal,
  );
  await flush();
  jest.advanceTimersByTime(30_000);
  await flush();
  expect(calls).toHaveLength(2);
  jest.advanceTimersByTime(60 * 60_000);
  await flush();
  expect(calls).toHaveLength(2);
  view.abort();
});

test("a fresh card for a capability whose old card was cleared settles its own wait", async () => {
  // The chat waits on an old Fiken card and on another capability's card
  // throughout, so the chat's wait start never changes.
  const since = "2026-12-04T10:00:00.000Z";
  const { calls, client: fake } = client([
    // The old card was only cleared: final for that card.
    { outcome: "not_needed", reason: "not_waiting" },
    { outcome: "queued", updateId: "u1" },
  ]);
  later();
  settleFinishedCapabilityCard(
    fake,
    "ws-cards",
    "chat",
    { capabilityId: "api:fiken" },
    `old-card\u0000${since}`,
  );
  await flush();
  later();
  settleFinishedCapabilityCard(
    fake,
    "ws-cards",
    "chat",
    { capabilityId: "api:fiken" },
    `old-card\u0000${since}`,
  );
  await flush();
  expect(calls).toHaveLength(1);
  // A fresh Fiken card, finished elsewhere: it asks for itself.
  settleFinishedCapabilityCard(
    fake,
    "ws-cards",
    "chat",
    { capabilityId: "api:fiken" },
    `fresh-card\u0000${since}`,
  );
  await flush();
  expect(calls).toHaveLength(2);
});

test("a reconnect card settles by the account it names", async () => {
  const { calls, client: fake } = client([{ outcome: "queued", updateId: "u1" }]);
  later();
  settleFinishedCapabilityCard(
    fake,
    "ws-reconnect",
    "chat",
    { connectionId: "conn-1" },
    "card\u00002026-12-07T10:00:00.000Z",
  );
  await flush();
  expect(calls).toEqual([["ws-reconnect", "chat", { connectionId: "conn-1", alreadyDone: true }]]);
});
