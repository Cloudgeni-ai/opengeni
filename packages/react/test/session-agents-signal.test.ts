import { describe, expect, test } from "bun:test";
import type { ChatLineageNode } from "@opengeni/sdk";

import { createOpenGeniText } from "../src/messages/runtime";
import { sessionAgentsSignal } from "../src/session-agents-model";

const t = createOpenGeniText();

function agent(status: string, state: "active" | "paused") {
  return { session: { status, effectiveControl: { state } } } as unknown as Pick<
    ChatLineageNode,
    "session"
  >;
}

describe("sessionAgentsSignal", () => {
  test("a paused worker holding its turn counts as paused, not running", () => {
    const held = sessionAgentsSignal(t, [agent("recovering", "paused")]);
    expect(held).toMatchObject({ count: 1, tone: "waiting" });
    expect(held?.detail).toBe(t("sessionAgentsModel.pausedCount", { count: 1 }));
    const mixed = sessionAgentsSignal(t, [agent("idle", "paused"), agent("running", "active")]);
    expect(mixed).toMatchObject({ count: 2, tone: "running" });
    expect(mixed?.detail).toBe(t("sessionAgentsModel.runningCount", { count: 1 }));
    expect(sessionAgentsSignal(t, [agent("idle", "active")])).toMatchObject({
      detail: "Idle",
      tone: "neutral",
    });
  });

  test("a paused worker with an open question still counts as paused", () => {
    expect(sessionAgentsSignal(t, [agent("requires_action", "paused")])).toMatchObject({
      detail: t("sessionAgentsModel.pausedCount", { count: 1 }),
      tone: "waiting",
    });
  });
});
