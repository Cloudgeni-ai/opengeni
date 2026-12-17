import { describe, expect, test } from "bun:test";
import {
  eventChainLimitNoticePayload,
  eventOwnerOnlyNoticePayload,
  eventThrottleNoticePayload,
} from "../src/event-trigger-dispatch";

// Each automation notice records that the platform wrote it, with the facts
// its English text is built from, so a host can word it itself.
const taskId = "11111111-1111-4111-8111-111111111111";
const sessionId = "22222222-2222-4222-8222-222222222222";

describe("automation notice origins", () => {
  test("a throttled automation names its limit and when it runs again", () => {
    const payload = eventThrottleNoticePayload({
      taskId,
      taskName: "  Triage issues  ",
      sessionId,
      maxRunsPerHour: 12,
      resumesAt: new Date("2026-03-01T10:15:00.000Z"),
    });
    expect(payload.origin).toEqual({
      kind: "platform",
      type: "automation_throttle",
      facts: {
        taskId,
        taskName: "Triage issues",
        maxRunsPerHour: 12,
        resumesAt: "2026-03-01T10:15:00.000Z",
      },
    });
  });

  test("a chain-limited automation names how many events and how deep", () => {
    const payload = eventChainLimitNoticePayload({
      taskId,
      taskName: "Triage issues",
      sessionId,
      maxChainDepth: 3,
      limitedEvents: 2,
    });
    expect(payload.origin).toEqual({
      kind: "platform",
      type: "automation_chain_limit",
      facts: { taskId, taskName: "Triage issues", limitedEvents: 2, maxChainDepth: 3 },
    });
  });

  test("an automation that withheld owner-only events names how many", () => {
    const payload = eventOwnerOnlyNoticePayload({
      taskId,
      taskName: "",
      sessionId,
      withheldEvents: 1,
    });
    expect(payload.origin).toEqual({
      kind: "platform",
      type: "automation_owner_only",
      facts: { taskId, taskName: "", withheldEvents: 1 },
    });
  });
});
