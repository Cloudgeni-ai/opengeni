import { afterEach, expect, spyOn, test } from "bun:test";
import * as db from "@opengeni/db";
import type { ClaimedNativePushDelivery, Database } from "@opengeni/db";
import { testSettings } from "@opengeni/testing/settings";
import { drainNativePushDeliveries, REPLY_ALREADY_READ } from "../src/native-push-dispatch";

const spies: Array<{ mockRestore: () => void }> = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

function delivery(
  index: number,
  payload: Partial<ClaimedNativePushDelivery["payload"]>,
): ClaimedNativePushDelivery {
  return {
    deliveryId: `33333333-3333-4333-8333-00000000000${index}`,
    platform: "android",
    appId: "ai.opengeni.app",
    environment: "production",
    token: `token-${index}`,
    voipToken: null,
    payload: {
      rule: "reply_ready",
      eventType: "turn.completed",
      sessionId: "11111111-1111-4111-8111-111111111111",
      workspaceId: "22222222-2222-4222-8222-222222222222",
      subjectId: "user:abc",
      body: "The deploy is green.",
      sequence: 40,
      ...payload,
    },
    attempts: 1,
  };
}

test("a reply its person already read is settled without a push; others are sent", async () => {
  const claimed = [
    // Read on another device while the push waited.
    delivery(1, { sequence: 40 }),
    // The next answer in that chat, not read yet.
    delivery(2, { sequence: 52 }),
    // A question is never held back by reading.
    delivery(3, { rule: "needs_input", eventType: "session.humanInput.requested" }),
    // The read check fails: the push goes out, as before.
    delivery(4, { sessionId: "44444444-4444-4444-8444-444444444444" }),
  ];
  const settled: Array<{ deliveryId: string; outcome: string; error?: string | null }> = [];
  const checked: Array<{ sessionId: string; sequence: number; subjectId: string }> = [];
  spies.push(
    spyOn(db, "claimNativePushDeliveries").mockResolvedValue(claimed),
    spyOn(db, "nativePushReplyRead").mockImplementation((async (
      _db: unknown,
      input: { sessionId: string; sequence: number; subjectId: string },
    ) => {
      checked.push(input);
      if (input.sessionId === "44444444-4444-4444-8444-444444444444") throw new Error("down");
      return input.sequence <= 40;
    }) as never),
    spyOn(db, "settleNativePushDelivery").mockImplementation((async (
      _db: unknown,
      input: { deliveryId: string; outcome: string; error?: string | null },
    ) => {
      settled.push(input);
    }) as never),
  );
  const sent: string[] = [];
  const result = await drainNativePushDeliveries({
    db: {} as Database,
    settings: testSettings(),
    senders: {
      android: async (push) => {
        sent.push(push.deliveryId);
        return { outcome: "delivered" };
      },
    },
  });
  expect(sent.toSorted()).toEqual(
    [claimed[1]!, claimed[2]!, claimed[3]!].map((each) => each.deliveryId),
  );
  expect(result.delivered).toBe(3);
  expect(settled.find((each) => each.deliveryId === claimed[0]!.deliveryId)).toMatchObject({
    outcome: "failed",
    error: REPLY_ALREADY_READ,
  });
  // Only replies are checked, each for its own person and answer.
  expect(checked.map((each) => [each.subjectId, each.sequence]).toSorted()).toEqual([
    ["user:abc", 40],
    ["user:abc", 40],
    ["user:abc", 52],
  ]);
});

test("other pushes in the batch never wait for a reply's read check", async () => {
  const claimed = [
    delivery(1, { sequence: 40 }),
    delivery(2, { rule: "needs_input", eventType: "session.humanInput.requested" }),
  ];
  let answerRead = (_read: boolean) => {};
  spies.push(
    spyOn(db, "claimNativePushDeliveries").mockResolvedValue(claimed),
    // The read check is slow (for example the database pool is busy).
    spyOn(db, "nativePushReplyRead").mockImplementation(
      (async () =>
        await new Promise<boolean>((resolve) => {
          answerRead = resolve;
        })) as never,
    ),
    spyOn(db, "settleNativePushDelivery").mockImplementation((async () => {}) as never),
  );
  const sent: string[] = [];
  const draining = drainNativePushDeliveries({
    db: {} as Database,
    settings: testSettings(),
    senders: {
      android: async (push) => {
        sent.push(push.deliveryId);
        return { outcome: "delivered" };
      },
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  // The question went out while the reply's check was still running.
  expect(sent).toEqual([claimed[1]!.deliveryId]);
  answerRead(false);
  await draining;
  expect(sent.toSorted()).toEqual(claimed.map((each) => each.deliveryId).toSorted());
});
