import { describe, expect, test } from "bun:test";
import { SessionEventType } from "@opengeni/contracts";
import { cardRequiredEventPoster } from "../src/activities/agent-turn/card-required-event";

const ids = {
  workspaceId: "00000000-0000-4000-8000-000000000001",
  sessionId: "00000000-0000-4000-8000-000000000002",
  turnId: "00000000-0000-4000-8000-000000000003",
  attemptId: "00000000-0000-4000-8000-000000000004",
};

function poster(append?: (...args: unknown[]) => Promise<{ events: unknown[] }>) {
  const appends: unknown[][] = [];
  const published: unknown[][] = [];
  const post = cardRequiredEventPoster({
    db: "db" as never,
    bus: "bus" as never,
    executionGeneration: 7,
    ...ids,
    append: (async (...args: unknown[]) => {
      appends.push(args);
      return append ? await append(...args) : { events: [{ id: "event-1" }] };
    }) as never,
    publish: (async (...args: unknown[]) => {
      published.push(args);
    }) as never,
  });
  return { post, appends, published };
}

describe("the record of a tool refused for a missing card", () => {
  test("is a session event, written under the calling attempt and published", async () => {
    const { post, appends, published } = poster();
    await post("browser_open");
    expect(appends).toEqual([
      [
        "db",
        ids.workspaceId,
        ids.sessionId,
        ids.turnId,
        7,
        ids.attemptId,
        [{ type: "sandbox.card_required", payload: { toolName: "browser_open" } }],
      ],
    ]);
    expect(SessionEventType.options).toContain("sandbox.card_required");
    expect(published).toEqual([["bus", ids.workspaceId, ids.sessionId, [{ id: "event-1" }]]]);
  });

  test("is written once per attempt, however many tools are refused", async () => {
    const { post, appends } = poster();
    await Promise.all([post("browser_open"), post("computer_open")]);
    await post("browser_open");
    expect(appends).toHaveLength(1);
  });

  test("a write that failed is tried again by the next refusal", async () => {
    let failures = 1;
    const { post, appends, published } = poster(async () => {
      if (failures-- > 0) throw new Error("the event store is away");
      return { events: [{ id: "event-2" }] };
    });
    await expect(post("browser_open")).rejects.toThrow("the event store is away");
    await post("browser_open");
    expect(appends).toHaveLength(2);
    expect(published).toHaveLength(1);
  });
});
