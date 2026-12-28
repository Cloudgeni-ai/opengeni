import { afterEach, expect, spyOn, test } from "bun:test";
import type { ToolActionReview } from "@opengeni/contracts";
import * as db from "@opengeni/db";
import type { ClaimedNativePushDelivery, Database } from "@opengeni/db";
import { testSettings } from "@opengeni/testing/settings";
import {
  drainNativePushDeliveries,
  nativeApnsGrouping,
  nativeFcmMessage,
  nativePushAlert,
  nativePushCategory,
  nativePushData,
  nativePushInterruptionLevel,
  REQUEST_ALREADY_ANSWERED,
  type NativePushPayload,
} from "../src/native-push-dispatch";

const spies: Array<{ mockRestore: () => void }> = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

function approvalPush(
  index: number,
  fields: Partial<ClaimedNativePushDelivery["payload"]> = {},
  platform: "ios" | "android" = "ios",
): ClaimedNativePushDelivery {
  return {
    deliveryId: `33333333-3333-4333-8333-00000000000${index}`,
    platform,
    appId: "ai.opengeni.app",
    environment: "production",
    token: `token-${index}`,
    voipToken: null,
    payload: {
      rule: "needs_input",
      eventType: "session.requiresAction",
      sessionId: "11111111-1111-4111-8111-111111111111",
      workspaceId: "22222222-2222-4222-8222-222222222222",
      subjectId: "user:abc",
      sequence: index,
      body: "Needs your approval: Save issue (Linear)",
      ...fields,
    },
    attempts: 1,
  };
}

const review = {
  version: 1,
  status: "pending",
  title: "Run",
  toolName: "create_label",
  fields: [],
  moreFields: 0,
  effects: [],
  availableActions: ["approve", "reject"],
  knownHarmless: true,
} as unknown as ToolActionReview;

/** Drains these pushes and returns what each phone's sender was given. */
async function drain(
  claimed: ClaimedNativePushDelivery[],
  reads: {
    pause?: () => Promise<unknown>;
    review?: () => Promise<unknown>;
    alert?: () => Promise<boolean>;
    waits?: () => Promise<boolean>;
  } = {},
) {
  const pause = spyOn(db, "listPauseApprovals").mockImplementation(
    (reads.pause ?? (async () => ({ accountId: "account", approvalIds: ["call-1"] }))) as never,
  );
  const saved = spyOn(db, "getToolActionReview").mockImplementation(
    (reads.review ?? (async () => review)) as never,
  );
  const waits = spyOn(db, "requestStillWaits").mockImplementation(
    reads.waits ?? (async () => true),
  );
  const settle = spyOn(db, "settleNativePushDelivery").mockResolvedValue(undefined as never);
  spies.push(
    pause,
    saved,
    waits,
    settle,
    spyOn(db, "claimNativePushDeliveries").mockResolvedValue(claimed),
    spyOn(db, "requestAlertStands").mockImplementation(reads.alert ?? (async () => true)),
  );
  const sent = new Map<string, NativePushPayload>();
  const sender = async (push: ClaimedNativePushDelivery) => {
    sent.set(push.deliveryId, push.payload);
    return { outcome: "delivered" as const };
  };
  const warned: unknown[] = [];
  await drainNativePushDeliveries({
    db: {} as Database,
    observability: { warn: (...said: unknown[]) => void warned.push(said) } as never,
    settings: testSettings(),
    senders: { ios: sender, android: sender },
    approveCheckMs: 50,
  });
  const categories = claimed.map(({ deliveryId }) => {
    const payload = sent.get(deliveryId);
    return payload ? nativePushCategory(payload) : "not sent";
  });
  return { sent, pause, saved, waits, settle, warned, categories };
}

test("a push offers Approve only when the shared rule lets its approval be given unseen", async () => {
  expect((await drain([approvalPush(1)])).categories).toEqual(["og.approval"]);
  for (const held of [
    { ...review, toolName: "send_email" },
    // Not a tool the server knows, whatever it is called.
    { ...review, knownHarmless: undefined },
    // Known, but it names a person.
    {
      ...review,
      toolName: "create_draft",
      fields: [{ path: "/to", label: "To", preview: "kari@example.com", truncated: false }],
    },
    // The server's word on an app action: "Change this workspace's settings?"
    { ...review, toolName: "admin_action_call", knownHarmless: undefined, approveOnCard: true },
    { ...review, editable: { kind: "email", to: [], cc: [], bcc: [], subject: [], body: [] } },
    null,
  ])
    expect((await drain([approvalPush(1)], { review: async () => held })).categories).toEqual([
      undefined,
    ]);
});

test("a push whose approval can't be read, or not in time, is still sent, without Approve", async () => {
  const failed = async () => {
    throw new Error("down");
  };
  const never = () => new Promise<never>(() => {});
  for (const reads of [
    { pause: failed },
    { pause: never },
    { pause: async () => null },
    { review: failed },
    { review: never },
  ])
    expect((await drain([approvalPush(1)], reads)).categories).toEqual([undefined]);
  // A push queued before pushes named their event.
  const older = approvalPush(1);
  delete older.payload.sequence;
  expect((await drain([older])).categories).toEqual([undefined]);
});

test("a push that can't learn in time whether to alert goes out, without Approve", async () => {
  const never = () => new Promise<never>(() => {});
  const failed = async () => {
    throw new Error("down");
  };
  const question = approvalPush(2, { eventType: "session.humanInput.requested" });
  for (const waits of [async () => true, failed, never]) {
    const { categories, pause } = await drain([approvalPush(1), question], { alert: never, waits });
    expect(categories).toEqual([undefined, "og.question"]);
    // Its Approve is gone already, so nothing more is waited for.
    expect(pause).not.toHaveBeenCalled();
    for (const spy of spies.splice(0)) spy.mockRestore();
  }
  // One that fails at once is sent as before.
  expect((await drain([approvalPush(1)], { alert: failed })).categories).toEqual(["og.approval"]);
});

test("a request answered while its alert was checked is not pushed", async () => {
  const never = () => new Promise<never>(() => {});
  const question = approvalPush(2, { eventType: "session.humanInput.requested" });
  const { categories, settle, warned } = await drain([approvalPush(1), question], {
    alert: never,
    waits: async () => false,
  });
  expect(categories).toEqual(["not sent", "not sent"]);
  expect(settle).toHaveBeenCalledTimes(2);
  for (const [, said] of settle.mock.calls)
    expect(said).toMatchObject({ outcome: "failed", error: REQUEST_ALREADY_ANSWERED });
  expect(warned).toEqual([]);
  for (const spy of spies.splice(0)) spy.mockRestore();
  // An alert checked in time costs no second look.
  expect((await drain([approvalPush(1)])).waits).not.toHaveBeenCalled();
});

test("a person's phones share one check, and only an iPhone approval needs one", async () => {
  const phones = [approvalPush(1), { ...approvalPush(2), payload: approvalPush(1).payload }];
  const both = await drain(phones);
  expect(both.categories).toEqual(["og.approval", "og.approval"]);
  expect(both.pause).toHaveBeenCalledTimes(1);
  expect(both.saved).toHaveBeenCalledTimes(1);

  const others = [
    approvalPush(1, {}, "android"),
    approvalPush(2, { eventType: "session.humanInput.requested" }),
    approvalPush(3, { rule: "agent", eventType: "turn.completed" }),
    approvalPush(4, { serverQuestionKind: "confirm" }),
  ];
  for (const spy of spies.splice(0)) spy.mockRestore();
  const { sent, pause } = await drain(others);
  expect(pause).not.toHaveBeenCalled();
  for (const { deliveryId, payload } of others) expect(sent.get(deliveryId)).toEqual(payload);
});

test("without the category, the installed apps get the same alert, sound, grouping and tap", () => {
  const push = approvalPush(1);
  const marked: NativePushPayload = { ...push.payload, approveOnCard: true };
  expect(nativePushCategory(push.payload)).toBe("og.approval");
  expect(nativePushCategory(marked)).toBeUndefined();
  // The app registers no actions for a push without a category; the rest of
  // the push is what it shows and what a tap opens.
  for (const part of [
    nativePushAlert,
    nativeApnsGrouping,
    nativePushInterruptionLevel,
    nativePushData,
  ])
    expect<unknown>(part(marked)).toEqual(part(push.payload));
  expect(nativeFcmMessage({ token: "t", payload: marked }, 0)).toEqual(
    nativeFcmMessage({ token: "t", payload: push.payload }, 0),
  );
});
