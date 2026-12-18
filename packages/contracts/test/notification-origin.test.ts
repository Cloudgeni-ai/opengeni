import { describe, expect, test } from "bun:test";
import {
  NOTIFICATION_ORIGIN_FACT_VALUE_MAX_CHARS,
  NOTIFICATION_PLATFORM_ORIGIN_TYPES,
  NotificationOrigin,
  SessionNotificationPostedPayload,
  SessionNotificationWithdrawnPayload,
  SessionWorkspaceWebhookEvent,
  agentNotificationOrigin,
  isKnownNotificationPlatformOriginType,
  platformNotificationOrigin,
} from "../src";

const notice = {
  key: "report-ready",
  title: "Report ready",
  body: "The weekly report is ready.",
  urgency: "normal" as const,
  replaced: false,
};

describe("notification origin", () => {
  test("the platform types are a stable snake_case list", () => {
    expect([...NOTIFICATION_PLATFORM_ORIGIN_TYPES]).toEqual([
      "capacity_wait",
      "connection_card",
      "connection_reconnect",
      "automation_throttle",
      "automation_chain_limit",
      "automation_owner_only",
      "automation_trigger",
      "schedule_blocked",
      "schedule_paused",
      "missed_call",
    ]);
    for (const type of NOTIFICATION_PLATFORM_ORIGIN_TYPES) {
      expect(type).toMatch(/^[a-z][a-z0-9_]*$/);
      expect(isKnownNotificationPlatformOriginType(type)).toBe(true);
    }
    expect(isKnownNotificationPlatformOriginType("future_notice")).toBe(false);
  });

  test("an agent origin carries nothing but its kind", () => {
    expect(agentNotificationOrigin()).toEqual({ kind: "agent" });
    expect(NotificationOrigin.safeParse({ kind: "agent", type: "missed_call" }).success).toBe(
      false,
    );
  });

  test("a platform origin keeps its facts, drops absent ones and bounds text", () => {
    const origin = platformNotificationOrigin("missed_call", {
      callId: "11111111-1111-4111-8111-111111111111",
      callReason: "x".repeat(NOTIFICATION_ORIGIN_FACT_VALUE_MAX_CHARS + 10),
      callerLabel: null,
    });
    expect(origin.facts.callReason).toHaveLength(NOTIFICATION_ORIGIN_FACT_VALUE_MAX_CHARS);
    expect(origin.facts.callerLabel).toBeNull();
    expect(NotificationOrigin.parse(origin)).toEqual(origin);
    const throttle = platformNotificationOrigin("connection_reconnect", {
      service: "Gmail",
      providerDomain: "gmail.example",
      connectionId: "22222222-2222-4222-8222-222222222222",
      accountLabel: undefined,
    });
    expect(Object.keys(throttle.facts)).toEqual(["service", "providerDomain", "connectionId"]);
  });

  test("a type unknown to this version still parses, so older hosts accept newer servers", () => {
    expect(
      NotificationOrigin.safeParse({ kind: "platform", type: "future_notice", facts: {} }).success,
    ).toBe(true);
    expect(
      NotificationOrigin.safeParse({ kind: "platform", type: "Not Snake", facts: {} }).success,
    ).toBe(false);
    expect(
      NotificationOrigin.safeParse({
        kind: "platform",
        type: "missed_call",
        facts: { nested: { not: "allowed" } },
      }).success,
    ).toBe(false);
  });

  test("notification payloads and webhook events carry it, and tolerate its absence", () => {
    const origin = platformNotificationOrigin("schedule_paused", {
      taskId: "33333333-3333-4333-8333-333333333333",
      taskName: "Weekly report",
      reason: "scheduled_session_not_idle",
    });
    expect(SessionNotificationPostedPayload.parse({ ...notice, origin }).origin).toEqual(origin);
    expect(SessionNotificationPostedPayload.parse(notice).origin).toBeUndefined();
    expect(
      SessionNotificationWithdrawnPayload.parse({ key: "report-ready", origin }).origin,
    ).toEqual(origin);
    expect(SessionNotificationWithdrawnPayload.parse({ key: "report-ready" }).origin).toBe(
      undefined,
    );
    const webhook = SessionWorkspaceWebhookEvent.safeParse({
      id: "44444444-4444-4444-8444-444444444444",
      type: "session.notification.posted",
      workspaceId: "55555555-5555-4555-8555-555555555555",
      sessionId: "66666666-6666-4666-8666-666666666666",
      turnId: null,
      sequence: 4,
      occurredAt: "2026-01-01T00:00:00.000Z",
      data: { key: "report-ready", origin },
    });
    expect(webhook.success).toBe(true);
    if (webhook.success) expect(webhook.data.data.origin).toEqual(origin);
  });
});
