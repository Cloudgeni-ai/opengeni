import { afterEach, expect, spyOn, test } from "bun:test";
import * as db from "@opengeni/db";
import type { ClaimedNativePushDelivery, Database } from "@opengeni/db";
import { testSettings } from "@opengeni/testing/settings";
import { drainNativePushDeliveries } from "../src/native-push-dispatch";

const spies: Array<{ mockRestore: () => void }> = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

function delivery(index: number, attempts: number): ClaimedNativePushDelivery {
  return {
    deliveryId: `33333333-3333-4333-8333-00000000000${index}`,
    platform: "android",
    appId: "ai.opengeni.app",
    environment: "production",
    token: `token-${index}`,
    voipToken: null,
    payload: {
      rule: "needs_input",
      sessionId: "11111111-1111-4111-8111-111111111111",
      workspaceId: "22222222-2222-4222-8222-222222222222",
      subjectId: "user:abc",
      body: "Which branch should I use?",
    },
    attempts,
  };
}

test("every push a batch leaves to retry reports its own due time", async () => {
  // Three failed pushes with different backoffs (5 s, 20 s, 80 s) and one
  // delivered: the pump must learn all three times, not only the earliest,
  // or the later two wait for its idle cap instead of their own retry.
  const claimed = [delivery(1, 0), delivery(2, 2), delivery(3, 4), delivery(4, 1)];
  const settled: Array<{
    deliveryId: string;
    outcome: string;
    retrySeconds: number;
  }> = [];
  spies.push(
    spyOn(db, "claimNativePushDeliveries").mockResolvedValue(claimed),
    spyOn(db, "settleNativePushDelivery").mockImplementation((async (
      _db: unknown,
      input: { deliveryId: string; outcome: string; retrySeconds: number },
    ) => {
      settled.push(input);
    }) as never),
  );
  const before = Date.now();
  const result = await drainNativePushDeliveries({
    db: {} as Database,
    settings: testSettings(),
    senders: {
      android: async (push) =>
        push.deliveryId === claimed[3]!.deliveryId
          ? { outcome: "delivered" }
          : { outcome: "retry", error: "unavailable" },
    },
  });
  const after = Date.now();
  expect(result.claimed).toBe(4);
  expect(result.delivered).toBe(1);
  expect(
    settled
      .filter((row) => row.outcome === "retry")
      .map((row) => row.retrySeconds)
      .sort((a, b) => a - b),
  ).toEqual([5, 20, 80]);
  expect(result.retryAts).toHaveLength(3);
  for (const [index, seconds] of [5, 20, 80].entries()) {
    expect(result.retryAts[index]).toBeGreaterThanOrEqual(before + seconds * 1000);
    expect(result.retryAts[index]).toBeLessThanOrEqual(after + seconds * 1000);
  }
});

test("a batch with nothing to retry reports no due time", async () => {
  spies.push(
    spyOn(db, "claimNativePushDeliveries").mockResolvedValue([delivery(1, 0)]),
    spyOn(db, "settleNativePushDelivery").mockResolvedValue(undefined as never),
  );
  const result = await drainNativePushDeliveries({
    db: {} as Database,
    settings: testSettings(),
    senders: { android: async () => ({ outcome: "delivered" }) },
  });
  expect(result.retryAts).toEqual([]);
});

test("each send gets a deadline before its claim's lease ends (1948)", async () => {
  spies.push(
    spyOn(db, "claimNativePushDeliveries").mockResolvedValue([delivery(1, 0)]),
    spyOn(db, "settleNativePushDelivery").mockResolvedValue(undefined as never),
  );
  const deadlines: Array<number | undefined> = [];
  const before = Date.now();
  await drainNativePushDeliveries({
    db: {} as Database,
    settings: testSettings(),
    senders: {
      android: async (_push, options) => {
        deadlines.push(options?.deadline);
        return { outcome: "delivered" };
      },
    },
  });
  // The lease is 60 s; the send must be over at least 10 s before it ends.
  expect(deadlines).toHaveLength(1);
  expect(deadlines[0]!).toBeGreaterThanOrEqual(before + 50_000);
  expect(deadlines[0]!).toBeLessThanOrEqual(Date.now() + 50_000);
});
