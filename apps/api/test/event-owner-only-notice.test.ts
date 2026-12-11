import { describe, expect, test } from "bun:test";
import {
  eventOwnerOnlyNoticeKey,
  eventOwnerOnlyNoticePayload,
} from "../src/event-trigger-dispatch";

describe("the notice for an owner's private events left out of a shared chat", () => {
  test("names no event, says why and how to include them, once per automation", () => {
    const payload = eventOwnerOnlyNoticePayload({
      taskId: "task-1",
      taskName: "  Summarize meetings  ",
      sessionId: "session-1",
      withheldEvents: 3,
    });
    expect(payload.key).toBe(eventOwnerOnlyNoticeKey("task-1"));
    expect(payload.subtitle).toBe("Summarize meetings");
    expect(payload.urgency).toBe("normal");
    expect(payload.body).toStartWith("3 events only the automation's owner may see");
    expect(payload.body).toContain("shared with the workspace");
    expect(payload.body).toContain("make this chat Only me");
  });

  test("counts a single event in words", () => {
    const payload = eventOwnerOnlyNoticePayload({
      taskId: "task-1",
      taskName: "",
      sessionId: "session-1",
      withheldEvents: 1,
    });
    expect(payload.subtitle).toBe("Automation");
    expect(payload.body).toStartWith("An event only");
  });
});
