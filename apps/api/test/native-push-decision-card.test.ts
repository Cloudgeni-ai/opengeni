import { afterEach, expect, spyOn, test } from "bun:test";
import * as db from "@opengeni/db";
import type { ClaimedNativePushDelivery, Database } from "@opengeni/db";
import { testSettings } from "@opengeni/testing/settings";
import {
  CARD_ALERT_GONE,
  drainNativePushDeliveries,
  REQUEST_WAITS_QUIETLY,
} from "../src/native-push-dispatch";

const spies: Array<{ mockRestore: () => void }> = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

function delivery(index: number): ClaimedNativePushDelivery {
  return {
    deliveryId: `33333333-3333-4333-8333-00000000000${index}`,
    platform: "android",
    appId: "ai.opengeni.app",
    environment: "production",
    token: `token-${index}`,
    voipToken: null,
    payload: {
      rule: "needs_input",
      eventType: "session.card.posted",
      sessionId: "11111111-1111-4111-8111-111111111111",
      workspaceId: "22222222-2222-4222-8222-222222222222",
      subjectId: "user:abc",
      cardId: `55555555-5555-4555-8555-00000000000${index}`,
      cardAlertKey: "r1",
      title: "Ship 2.4 now?",
    },
    attempts: 1,
  };
}

test("a card's push goes out only while the card's alert still stands", async () => {
  const [stands, gone, unknown] = [delivery(1), delivery(2), delivery(3)];
  const settled = new Map<string, { outcome: string; error?: string | null }>();
  spies.push(
    spyOn(db, "claimNativePushDeliveries").mockResolvedValue([stands, gone, unknown]),
    spyOn(db, "decisionCardAlertStands").mockImplementation((async (
      _db: unknown,
      input: { cardId: string; subjectId: string; alertKey: string },
    ) => {
      expect(input).toMatchObject({ subjectId: "user:abc", alertKey: "r1" });
      if (input.cardId === unknown.payload.cardId) throw new Error("down");
      return input.cardId === stands.payload.cardId;
    }) as never),
    spyOn(db, "settleNativePushDelivery").mockImplementation((async (
      _db: unknown,
      input: { deliveryId: string; outcome: string; error?: string | null },
    ) => {
      settled.set(input.deliveryId, input);
    }) as never),
  );
  const sent: string[] = [];
  await drainNativePushDeliveries({
    db: {} as Database,
    settings: testSettings(),
    senders: {
      android: async (push) => {
        sent.push(push.deliveryId);
        return { outcome: "delivered" };
      },
    },
  });
  expect(sent).toEqual([stands.deliveryId]);
  expect(settled.get(gone.deliveryId)).toMatchObject({ outcome: "failed", error: CARD_ALERT_GONE });
  // It may not show what it can't check, so it is tried again.
  expect(settled.get(unknown.deliveryId)).toMatchObject({ outcome: "retry" });
});

test("a question's push goes out only when the stack's rule says so", async () => {
  const question = (index: number): ClaimedNativePushDelivery => {
    const { payload, ...push } = delivery(index);
    const { cardId: _card, cardAlertKey: _key, ...rest } = payload;
    return {
      ...push,
      payload: { ...rest, eventType: "session.humanInput.requested", sequence: index },
    };
  };
  // An account to connect is announced as the agent's own notification.
  const access = question(4);
  access.payload.rule = "agent";
  access.payload.eventType = "session.notification.posted";
  const settled = new Map<string, { outcome: string; error?: string | null }>();
  const warned: unknown[] = [];
  spies.push(
    spyOn(db, "claimNativePushDeliveries").mockResolvedValue([
      question(1),
      question(2),
      question(3),
      access,
    ]),
    spyOn(db, "requestAlertStands").mockImplementation((async (
      _db: unknown,
      input: { subjectId: string; sessionId: string; sequence: number },
    ) => {
      expect(input).toMatchObject({
        subjectId: "user:abc",
        sessionId: "11111111-1111-4111-8111-111111111111",
      });
      if (input.sequence === 3) throw new Error("down");
      return input.sequence === 1;
    }) as never),
    spyOn(db, "settleNativePushDelivery").mockImplementation((async (
      _db: unknown,
      input: { deliveryId: string; outcome: string; error?: string | null },
    ) => {
      settled.set(input.deliveryId, input);
    }) as never),
  );
  const sent: string[] = [];
  await drainNativePushDeliveries({
    db: {} as Database,
    settings: testSettings(),
    observability: { warn: (...said: unknown[]) => void warned.push(said) } as never,
    senders: {
      android: async (push) => {
        sent.push(push.deliveryId);
        return { outcome: "delivered" };
      },
    },
  });
  // One that can't be checked goes out, as it did before there were cards.
  expect(sent).toEqual([question(1).deliveryId, question(3).deliveryId]);
  for (const { deliveryId } of [question(2), access]) {
    expect(settled.get(deliveryId)).toMatchObject({
      outcome: "failed",
      error: REQUEST_WAITS_QUIETLY,
    });
  }
  // Waiting quietly is as it should be, so nothing is logged.
  expect(warned).toEqual([]);
});
