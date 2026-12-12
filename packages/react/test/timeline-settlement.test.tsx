import { expect, test } from "bun:test";
import { captureTimelineSettlement } from "../src/components/timeline-settlement";
import { buildTimeline, groupTimeline } from "../src/timeline";
import type { SessionEvent } from "@opengeni/sdk";
import { registerDom } from "./render-hook";
import { createOpenGeniText } from "../src/messages/runtime";

const englishText = createOpenGeniText();

registerDom();

test("an earlier pending row cannot mask a later retained answer settling", () => {
  const events: SessionEvent[] = [
    ["turn.started", {}, "earlier"],
    ["agent.toolCall.created", { id: "old", name: "exec_command", arguments: {} }, "earlier"],
    ["user.message", { text: "Next question" }, null],
    ["turn.started", {}, "later"],
    ["agent.toolCall.created", { id: "new", name: "exec_command", arguments: {} }, "later"],
    [
      "agent.message.completed",
      { messageId: "answer", text: "Retained answer", phase: "final_answer" },
      "later",
    ],
    ["turn.completed", {}, "later"],
  ].map(([type, payload, turnId], index) => ({
    id: `event-${index}`,
    workspaceId: "w",
    sessionId: "s",
    sequence: index + 1,
    type,
    payload,
    turnId,
    occurredAt: new Date(index * 1000).toISOString(),
  })) as SessionEvent[];
  const groups = groupTimeline(englishText, buildTimeline(englishText, events), {
    readableTurns: true,
  }).map((group) => ({
    key: group.kind === "item" ? group.item.id : group.id,
    group,
  }));
  const scroller = document.createElement("div");
  document.body.append(scroller);
  for (const { key, group } of groups) {
    const row = document.createElement("div");
    row.dataset.ogGroupKey = key;
    if (group.kind === "activity")
      row.innerHTML = '<button data-og-exchange-status="working">Working</button>';
    scroller.append(row);
  }
  try {
    const answer = scroller.lastElementChild;
    expect(captureTimelineSettlement(scroller, groups)?.element === answer).toBe(true);
  } finally {
    scroller.remove();
  }
});

test("a work row remounted above its answer still owns the settle transition", () => {
  const events: SessionEvent[] = [
    ["user.message", { text: "Question" }, null],
    ["turn.started", {}, "turn"],
    ["agent.toolCall.created", { id: "call", name: "exec_command", arguments: {} }, "turn"],
    ["agent.message.completed", { messageId: "answer", text: "Answer" }, "turn"],
    ["turn.completed", {}, "turn"],
  ].map(([type, payload, turnId], index) => ({
    id: `moved-${index}`,
    workspaceId: "w",
    sessionId: "s",
    sequence: index + 1,
    type,
    payload,
    turnId,
    occurredAt: new Date(index * 1000).toISOString(),
  })) as SessionEvent[];
  const groups = groupTimeline(englishText, buildTimeline(englishText, events), {
    readableTurns: true,
  }).map((group) =>
    group.kind === "item"
      ? { key: group.item.id, group }
      : { key: `${group.id}:moved`, previousKey: group.id, group },
  );
  // The live DOM: the answer, then the working row under its old key.
  const scroller = document.createElement("div");
  document.body.append(scroller);
  const answer = document.createElement("div");
  answer.dataset.ogGroupKey = groups.find(
    (entry) => entry.group.kind === "item" && entry.group.item.kind === "agent-message",
  )!.key;
  const work = document.createElement("div");
  work.dataset.ogGroupKey = groups.find((entry) => entry.previousKey)!.previousKey!;
  work.innerHTML = '<button data-og-exchange-status="working">Working</button>';
  scroller.append(answer, work);
  try {
    expect(captureTimelineSettlement(scroller, groups)?.element === answer).toBe(true);
  } finally {
    scroller.remove();
  }
});
