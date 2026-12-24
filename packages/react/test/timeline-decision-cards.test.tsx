import { describe, expect, test } from "bun:test";
import type { SessionEvent } from "@opengeni/sdk";
import { MessageTimeline } from "../src";
import { createOpenGeniText } from "../src/messages/runtime";
import {
  answeredDecisionCardTitle,
  DecisionCardLinkProvider,
} from "../src/timeline/decision-card-link";
import { buildTimeline } from "../src/timeline/projection";
import { groupTimeline } from "../src/timeline/projection/grouping";
import { actRun, flush, registerDom, renderComponent } from "./render-hook";

registerDom();

const text = createOpenGeniText();
let sequence = 0;

function event(type: string, payload: unknown, turnId: string | null = "turn"): SessionEvent {
  sequence += 1;
  return {
    id: `card-event-${sequence}`,
    workspaceId: "ws",
    sessionId: "session",
    turnId,
    sequence,
    type,
    payload,
    occurredAt: "2026-10-17T11:19:00Z",
  };
}

const posted = (title: string, more: Record<string, unknown> = {}) =>
  event("session.card.posted", { cardId: "card-1", kind: "decision", title, revision: 1, ...more });
const withdrawn = (title: string) => event("session.card.withdrawn", { cardId: "card-1", title });
// The words `decisionCardAnswerContext` in @opengeni/core gives the agent.
const answer = (title: string, said: string) =>
  event("user.message", {
    text: said,
    modelContext: `This message answers your decision card ${JSON.stringify(title)} (key "merge"). They answered by picking a choice.`,
  });
// And `decisionCardTakenBackContext`.
const takenBack = (title: string, said: string) =>
  event("user.message", {
    text: `Taken back: ${said}`,
    modelContext: `This message takes back an answer to your decision card ${JSON.stringify(title)} (key "merge"). An agent recorded ${JSON.stringify(said)} as their answer, and it wasn't.`,
  });
const lines = (events: SessionEvent[]) =>
  buildTimeline(text, events).flatMap((item) => (item.kind === "notice" ? [item.text] : []));

describe("decision cards in a chat's history", () => {
  test("a card stays in view beside the reply, outside the folded work", () => {
    const items = buildTimeline(text, [
      event("user.message", { text: "Ship the search" }),
      event("agent.toolCall.created", { id: "read", name: "exec_command", arguments: {} }),
      event("agent.toolCall.output", { id: "read", output: "ok" }),
      posted("Merge the new search?"),
      event("agent.message.completed", { text: "I asked you in your inbox." }),
      event("turn.completed", {}),
    ]);
    const notice = items.find((item) => item.kind === "notice");
    if (notice?.kind !== "notice") throw new Error("no line for the card");
    expect(notice.text).toBe("Asked for a decision: Merge the new search?");
    expect(notice.decisionCard).toEqual({ cardId: "card-1", state: "asked" });
    for (const readableTurns of [false, true]) {
      const groups = groupTimeline(text, items, { readableTurns });
      expect(groups.some((group) => group.kind === "item" && group.item === notice)).toBe(true);
    }
  });

  test("a card is said once until its question changes", () => {
    expect(
      lines([
        posted("Merge the new search?"),
        posted("Merge the new search?", { revision: 2 }),
        posted("Merge the search and the index?", { revision: 3 }),
        withdrawn("Merge the search and the index?"),
      ]),
    ).toEqual([
      "Asked for a decision: Merge the new search?",
      "Asked for a decision: Merge the search and the index?",
      "No longer asking: Merge the search and the index?",
    ]);
  });

  test("something to know does not read as a question", () => {
    expect(lines([posted("The release is out", { kind: "fyi" })])).toEqual([
      "Good to know: The release is out",
    ]);
  });

  test("an answer names its question, and the same question can be asked again", () => {
    const title = 'Rename it to "Search (new)"?';
    const events = [posted(title), answer(title, "Yes"), posted(title, { revision: 2 })];
    const items = buildTimeline(text, events);
    expect(
      items.flatMap((item) => (item.kind === "user-message" ? [item.answersCard] : [])),
    ).toEqual([title]);
    expect(lines(events)).toHaveLength(2);
  });

  test("other context is never read as an answer, and a damaged event shows nothing", () => {
    expect(answeredDecisionCardTitle("They are looking at “Search”.")).toBeNull();
    expect(answeredDecisionCardTitle(undefined)).toBeNull();
    expect(lines([event("session.card.posted", { title: "No id" })])).toEqual([]);
  });

  test("an answer taken back names its card, and the card asks again", () => {
    const title = 'Merge "search"?';
    const events = [posted(title), takenBack(title, "Merge"), posted(title, { revision: 2 })];
    const items = buildTimeline(text, events);
    expect(
      items.flatMap((item) =>
        item.kind === "user-message" ? [[item.answersCard, item.text]] : [],
      ),
    ).toEqual([[title, "Taken back: Merge"]]);
    expect(lines(events)).toHaveLength(2);
  });

  test("the line opens the card only while it waits for the person reading", async () => {
    const events = [posted("Merge the new search?"), answer("Merge the old search?", "Merge")];
    const shown = async (waiting: { id: string }[]) => {
      const opened: string[] = [];
      const view = await renderComponent(
        <DecisionCardLinkProvider waiting={waiting} onOpen={(card) => opened.push(card)}>
          <MessageTimeline events={events} />
        </DecisionCardLinkProvider>,
      );
      await flush();
      try {
        const line = view.container.querySelector("[data-og-decision-card]");
        expect(line?.textContent).toBe("Asked for a decision: Merge the new search?");
        expect(view.container.textContent).toContain("Answer to: Merge the old search?");
        const button = line?.querySelector("button");
        if (button) await actRun(() => button.click());
        return opened;
      } finally {
        await view.unmount();
      }
    };
    expect(await shown([{ id: "card-1" }])).toEqual(["card-1"]);
    expect(await shown([{ id: "another-card" }])).toEqual([]);
  });
});
