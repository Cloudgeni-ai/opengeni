import { describe, expect, test } from "bun:test";
import { SessionListEntry } from "../src/index";
import { sessionListEntry } from "../src/session-list-entries";
import { SESSION_ACTIVITIES, sessionActivity } from "../src/session-activity";

const active = { state: "active" as const };
const paused = { state: "paused" as const };
const wait = { deadlineAt: "2026-12-13T12:00:00.000Z", reason: "waiting on CI" };

describe("sessionActivity", () => {
  test("a paused chat reads paused, also while a turn is held for Resume", () => {
    for (const status of ["idle", "running", "recovering", "queued", "waiting_capacity"] as const) {
      expect(sessionActivity({ status, effectiveControl: paused })).toBe("paused");
    }
    expect(sessionActivity({ status: "idle", effectiveControl: paused, inputWait: wait })).toBe(
      "paused",
    );
  });

  test("an active chat works, waits or is idle", () => {
    for (const status of ["running", "recovering", "queued", "waiting_capacity"] as const) {
      expect(sessionActivity({ status, effectiveControl: active })).toBe("working");
    }
    expect(sessionActivity({ status: "idle", effectiveControl: active, inputWait: wait })).toBe(
      "waiting",
    );
    expect(sessionActivity({ status: "idle", effectiveControl: active, inputWait: null })).toBe(
      "idle",
    );
    // Older servers send no control: read as active.
    expect(sessionActivity({ status: "running" })).toBe("working");
  });

  test("a question or approval waits even while paused; terminal states stay terminal", () => {
    expect(sessionActivity({ status: "requires_action", effectiveControl: paused })).toBe(
      "waiting",
    );
    expect(sessionActivity({ status: "failed", effectiveControl: paused })).toBe("failed");
    expect(sessionActivity({ status: "cancelled", effectiveControl: active })).toBe("cancelled");
  });

  test("a prompt an access block holds waits on a person, unless the chat is paused", () => {
    const block = { reason: "personal_resource_grant_required" };
    expect(
      sessionActivity({
        status: "requires_action",
        effectiveControl: active,
        admissionBlock: block,
      }),
    ).toBe("waiting");
    expect(
      sessionActivity({
        status: "requires_action",
        effectiveControl: paused,
        admissionBlock: block,
      }),
    ).toBe("paused");
  });

  test("the schema and the list projection use the same words", () => {
    const entry = sessionListEntry({
      id: crypto.randomUUID(),
      status: "idle",
      effectiveControl: paused,
      inputWait: null,
      metadata: {},
      initialMessage: "",
      title: "Held",
      titleSource: "agent",
    } as unknown as Parameters<typeof sessionListEntry>[0]);
    expect(entry.activity).toBe("paused");
    for (const activity of SESSION_ACTIVITIES) {
      expect(SessionListEntry.shape.activity.safeParse(activity).success).toBe(true);
    }
  });

  test("a connection card waits on a person, paused or not", () => {
    const since = new Date().toISOString();
    for (const effectiveControl of [active, paused]) {
      expect(
        sessionActivity({ status: "idle", effectiveControl, awaitingConnectionSince: since }),
      ).toBe("waiting");
    }
    const entry = sessionListEntry({
      id: crypto.randomUUID(),
      status: "idle",
      effectiveControl: active,
      inputWait: null,
      awaitingConnectionSince: since,
      metadata: {},
      initialMessage: "",
      title: "Needs a connection",
      titleSource: "agent",
    } as unknown as Parameters<typeof sessionListEntry>[0]);
    expect(entry.activity).toBe("waiting");
  });
});
