import { describe, expect, test } from "bun:test";
import { SESSION_EVENT_STEP_TYPES } from "@opengeni/contracts";
import type { SessionEvent } from "@opengeni/sdk";
import { buildTimeline } from "../src/timeline/projection";
import { groupTimeline } from "../src/timeline/projection/grouping";
import { cardRequiredFromToolOutput } from "../src/timeline/card-required";
import { createOpenGeniText } from "../src/messages/runtime";

const englishText = createOpenGeniText();
let sequence = 0;

function event(type: string, payload: unknown, turnId = "turn"): SessionEvent {
  sequence += 1;
  return {
    id: `card-required-${sequence}`,
    workspaceId: "ws",
    sessionId: "session",
    turnId,
    sequence,
    type,
    payload,
    occurredAt: "2026-12-14T20:00:00Z",
  };
}

const error = {
  code: "sandbox_card_required",
  message: "Sandboxes and browsers on the Free plan need a card.",
  retryable: false,
};
const refusal = {
  isError: true,
  content: [{ type: "text", text: JSON.stringify({ error }) }],
  structuredContent: { error },
};

function refusedOpen(id: string, turnId = "turn") {
  return [
    event("agent.toolCall.created", { id, name: "interaction__browser_open" }, turnId),
    event("agent.toolCall.output", { id, output: refusal }, turnId),
  ];
}

describe("card required timeline notice", () => {
  test("reads the refusal from every shape a tool output takes", () => {
    expect(cardRequiredFromToolOutput(refusal)).toBe(true);
    expect(cardRequiredFromToolOutput({ error })).toBe(true);
    expect(cardRequiredFromToolOutput({ content: refusal.content })).toBe(true);
    expect(cardRequiredFromToolOutput(JSON.stringify({ error }))).toBe(true);
    // Another refusal, or text that only mentions the code, is not one.
    expect(cardRequiredFromToolOutput({ error: { code: "forbidden" } })).toBe(false);
    expect(cardRequiredFromToolOutput("sandbox_card_required")).toBe(false);
    expect(cardRequiredFromToolOutput({ output: "the code sandbox_card_required" })).toBe(false);
    expect(cardRequiredFromToolOutput(null)).toBe(false);
  });

  test("a refused step is told to the person once per turn, outside the work row", () => {
    const items = buildTimeline(englishText, [
      event("user.message", { text: "Open the pricing page and take a screenshot" }),
      ...refusedOpen("call-1"),
      // The agent tried again: still one notice.
      ...refusedOpen("call-2"),
      event("agent.message.completed", { text: "Please add a card with the prompt above." }),
      event("turn.completed", {}),
    ]);
    const notices = items.filter((item) => item.kind === "notice");
    expect(notices).toHaveLength(1);
    const notice = notices[0]!;
    if (notice.kind !== "notice") throw new Error("not a notice");
    expect(notice.cardRequired).toBe(true);
    for (const readableTurns of [false, true]) {
      const groups = groupTimeline(englishText, items, { readableTurns });
      expect(groups.some((group) => group.kind === "item" && group.item === notice)).toBe(true);
    }
    expect(
      groupTimeline(englishText, items, { readableTurns: false }).map((group) =>
        group.kind === "item" ? group.item.kind : group.kind,
      ),
    ).toEqual(["user-message", "turn", "notice", "agent-message"]);
  });

  test("a settled chat opened again still shows Add a card, from the refusal's record", () => {
    // A chat opened again reads its settled turns without their steps, so the
    // refused result is not there. The worker's record of the refusal is in
    // the conversation, and the notice (and its Add a card row) comes from it.
    const steps: readonly string[] = SESSION_EVENT_STEP_TYPES;
    const turn = [
      event("user.message", { text: "Open the pricing page and take a screenshot" }),
      event("agent.toolCall.created", { id: "call-1", name: "interaction__browser_open" }),
      event("sandbox.card_required", { toolName: "browser_open" }),
      event("agent.toolCall.output", { id: "call-1", output: refusal }),
      event("agent.message.completed", { text: "Please add a card with the prompt above." }),
      event("turn.completed", {}),
    ];
    const reopened = turn.filter((entry) => !steps.includes(entry.type));
    expect(reopened.map((entry) => entry.type)).not.toContain("agent.toolCall.output");
    for (const history of [reopened, turn]) {
      const items = buildTimeline(englishText, history);
      // One notice, whether or not the refused result is read with it.
      const notices = items.filter((item) => item.kind === "notice");
      expect(notices).toHaveLength(1);
      const notice = notices[0]!;
      expect(notice.kind === "notice" && notice.cardRequired).toBe(true);
      // The same row either way, so opening a turn's steps does not replace it.
      expect(notice.id).toBe(`${turn[2]!.id}-card-required`);
      const kinds = groupTimeline(englishText, items, { readableTurns: false }).map((group) =>
        group.kind === "item" ? group.item.kind : group.kind,
      );
      expect(kinds.indexOf("notice")).toBeGreaterThan(kinds.indexOf("user-message"));
      expect(kinds.indexOf("notice")).toBeLessThan(kinds.indexOf("agent-message"));
    }
  });

  test("a refusal that was never recorded has no step to show once its turn settled", () => {
    // Before the record existed (or when it could not be written), only the
    // refused result says a card is needed.
    const steps: readonly string[] = SESSION_EVENT_STEP_TYPES;
    const history = [
      event("user.message", { text: "Open the pricing page and take a screenshot" }),
      ...refusedOpen("call-1"),
      event("agent.message.completed", { text: "Please add a card with the prompt above." }),
      event("turn.completed", {}),
    ].filter((entry) => !steps.includes(entry.type));
    const items = buildTimeline(englishText, history);
    expect(items.some((item) => item.kind === "notice")).toBe(false);
  });

  test("a later turn refused again gets its own notice; other failures get none", () => {
    const items = buildTimeline(englishText, [
      ...refusedOpen("call-1", "turn-1"),
      event("turn.completed", {}, "turn-1"),
      ...refusedOpen("call-2", "turn-2"),
      event("agent.toolCall.created", { id: "call-3", name: "exec" }, "turn-2"),
      event(
        "agent.toolCall.output",
        { id: "call-3", output: { isError: true, content: [{ type: "text", text: "boom" }] } },
        "turn-2",
      ),
    ]);
    const notices = items.filter((item) => item.kind === "notice");
    expect(notices).toHaveLength(2);
    expect(notices.every((notice) => notice.kind === "notice" && notice.cardRequired)).toBe(true);
  });
});
