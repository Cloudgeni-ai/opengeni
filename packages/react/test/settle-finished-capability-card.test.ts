import { afterEach, expect, setSystemTime, test } from "bun:test";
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

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
let clock = Date.parse("2026-12-07T10:00:00.000Z");
// Each view comes after the short ask-again pause.
const later = () => {
  clock += 31_000;
  setSystemTime(new Date(clock));
};
afterEach(() => setSystemTime());

test("a card's views settle each wait once, and a later wait in the same chat again", async () => {
  const { calls, client: fake } = client([{ outcome: "queued", updateId: "u1" }]);
  const settle = (since: string) =>
    settleFinishedCapabilityCard(fake, "ws-waits", "chat", "api:fiken", since);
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
    settleFinishedCapabilityCard(fake, "ws-retry", "chat", "api:fiken", "2026-12-07T10:00:00.000Z");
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
      "api:fiken",
      "2026-12-07T10:00:00.000Z",
    );
    await flush();
  }
  expect(refused.calls).toHaveLength(1);
});

test("a card that may be asked again waits a short while between views", async () => {
  const { calls, client: fake } = client([
    { outcome: "not_needed", reason: "no_card" },
    { outcome: "queued", updateId: "u1" },
  ]);
  const settle = () =>
    settleFinishedCapabilityCard(fake, "ws-pause", "chat", "api:fiken", "2026-12-07T10:00:00.000Z");
  later();
  settle();
  await flush();
  // Scrolled back into view right away: no new request.
  settle();
  await flush();
  expect(calls).toHaveLength(1);
  later();
  settle();
  await flush();
  expect(calls).toHaveLength(2);
});
