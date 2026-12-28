import { describe, expect, test } from "bun:test";
import type { SessionEvent } from "@opengeni/sdk";
import { act } from "react";
import { MessageTimeline } from "../src";
import { buildTimeline, groupTimeline } from "../src/timeline";
import { automationRunOutcomesOnly } from "../src/timeline/projection";
import { createOpenGeniText } from "../src/messages/runtime";
import { flush, registerDom, renderComponent } from "./render-hook";

const englishText = createOpenGeniText();
registerDom();

const childId = "5ea5c583-efb3-4080-9272-c13a050cf4bd";

function member(kind: string, extra: Record<string, unknown> = {}) {
  return {
    id: `update-${kind}`,
    kind,
    classification: "success",
    sourceId: childId,
    summary: "Internal text the person need not read.",
    ...extra,
  };
}

function cancelled(sequence: number, payload: unknown, turnId: string | null = null): SessionEvent {
  return {
    id: `event-${sequence}`,
    workspaceId: "workspace",
    sessionId: "parent",
    sequence,
    type: "system.update.cancelled",
    turnId,
    occurredAt: "2026-10-13T00:00:00.000Z",
    payload,
  };
}

const refused = (kind: string, extra?: Record<string, unknown>) =>
  cancelled(1, {
    updateIds: [`update-${kind}`],
    count: 1,
    reason: "admission_refused",
    members: [member(kind, extra)],
  });

describe("an update the chat could not take in", () => {
  test("says which kind it was", () => {
    const lines = (
      [
        ["child_terminal_result", "An agent's result couldn't be delivered"],
        ["agent_message", "A message from another agent couldn't be delivered"],
        ["agent_steer_instruction", "A message from another agent couldn't be delivered"],
        ["child_requires_action", "An update from an agent couldn't be delivered"],
        ["background_command_result", "A command result couldn't be delivered"],
        ["scheduled_occurrence", "An automation run couldn't start"],
        ["goal_continuation", "The goal couldn't continue"],
      ] as const
    ).map(([kind, text]) => [
      buildTimeline(englishText, [refused(kind)]).map((item) =>
        item.kind === "notice" ? item.text : item.kind,
      ),
      [text],
    ]);
    for (const [shown, expected] of lines) expect(shown).toEqual(expected!);
  });

  test("names an automation, and stays out of a chat that shows only outcomes", () => {
    const items = buildTimeline(englishText, [
      refused("scheduled_occurrence", {
        automation: { name: "Morning report", eventSummaries: [], eventCount: 0 },
      }),
    ]);
    expect(items[0]).toMatchObject({ text: "Automation run couldn't start: Morning report" });
    expect(automationRunOutcomesOnly(items)).toEqual([]);
  });

  test("a stopped or already read update needs no line", () => {
    expect(
      buildTimeline(englishText, [
        cancelled(1, { updateId: "update", reason: "session_stopped" }),
        cancelled(2, { updateIds: ["update"], count: 1, reason: "consumed_by_parent_read" }),
      ]),
    ).toEqual([]);
  });

  test("stays outside the folded work, and leaves the finished setup's card alone", () => {
    const items = buildTimeline(englishText, [refused("capability_setup_completed")]);
    const groups = groupTimeline(englishText, items, { readableTurns: true });
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ kind: "item", item: { kind: "notice" } });
  });

  test("a child's result names the child and opens its chat", async () => {
    const opened: string[] = [];
    const rendered = await renderComponent(
      <MessageTimeline
        events={[refused("child_terminal_result")]}
        resolveSessionTitle={(id) => (id === childId ? "Release audit" : null)}
        onOpenSession={(id) => opened.push(id)}
      />,
    );
    expect(rendered.container.textContent).toContain(
      "Result from Release audit couldn't be delivered",
    );
    expect(rendered.container.textContent).not.toContain("Internal text");
    const open = [...rendered.container.querySelectorAll("button")].find(
      (button) => button.textContent === "View session",
    );
    await act(async () => {
      open!.click();
      await flush();
    });
    expect(opened).toEqual([childId]);
    await rendered.unmount();
  });
});
