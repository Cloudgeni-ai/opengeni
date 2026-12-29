import type { SessionEvent } from "@opengeni/sdk";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { MessageTimeline } from "../src/components/message-timeline";
import { buildTimeline } from "../src/timeline/projection";
import { createOpenGeniText, OpenGeniMessagesProvider } from "../src/messages/runtime";

// The page `stopped-reason.browser.e2e.ts` measures: a chat whose answer
// stopped for the reason in the address, in a column as wide as it says. With
// `live` it stops on the page's `stop-answer` event, and with `earlier` the chat
// is longer than its view. `work` says what the answer did before it stopped:
// steps, steps this chat, opened again, hasn't loaded ("unloaded"; "steered"
// when a new message came in just before it stopped), or "none".
const asked = new URLSearchParams(location.search);
const reason = asked.get("reason") ?? "";
const rolling = asked.get("rolling") !== "no";
const work = asked.get("work") ?? "steps";
const messages = {
  "timeline.turnSummary.workedFor": "Jobbet i",
  // A host words the failure itself, as here.
  "timeline.projection.theTurnStoppedUnexpectedly": reason,
};

let sequence = 0;
const event = (type: string, payload: unknown, turnId: string | null = "turn-1"): SessionEvent => {
  sequence += 1;
  return {
    id: `event-${sequence}`,
    workspaceId: "workspace",
    sessionId: "session",
    sequence,
    type,
    payload,
    turnId,
    occurredAt: new Date(Date.UTC(2026, 10, 10, 14, 30, sequence * 15)).toISOString(),
  };
};
const events = [
  ...(asked.get("earlier") === "yes"
    ? [
        event("user.message", { text: "Hva står det i kontrakten?" }, null),
        event("turn.started", {}, "turn-0"),
        event("agent.message.completed", { text: "Dette står der. ".repeat(150) }, "turn-0"),
        event("turn.completed", {}, "turn-0"),
      ]
    : []),
  event("user.message", { text: "Lag en kalkyle for badet i Storgata 4" }, null),
  event("turn.started", {}),
  ...(work === "steps"
    ? [
        event("agent.message.completed", { text: "Jeg ser på tegningene først." }),
        event("agent.toolCall.created", { id: "call-1", name: "read_drawing", arguments: {} }),
        event("agent.toolCall.output", { id: "call-1", output: "ok" }),
      ]
    : []),
  ...(work === "steered"
    ? [event("user.message", { text: "Bruk den nye tegningen", delivery: "steer" }, null)]
    : []),
];
const stopped = [
  ...events,
  event("turn.failed", { error: "stopped" }),
  event("session.status.changed", { status: "failed" }),
];
const text = createOpenGeniText({ messages, locale: "nb-NO" });
const unloaded = {
  turnSteps: new Map([
    ["turn-1", { state: "idle" as const, load: () => {}, retain: () => () => {} }],
  ]),
};

function Chat() {
  const [over, setOver] = useState(asked.get("live") !== "yes");
  useEffect(() => {
    const stop = () => setOver(true);
    window.addEventListener("stop-answer", stop);
    return () => window.removeEventListener("stop-answer", stop);
  }, []);
  return (
    <MessageTimeline
      items={buildTimeline(
        text,
        over ? stopped : events,
        work === "unloaded" || work === "steered" ? unloaded : {},
      )}
      turnSummary={{ rolling }}
    />
  );
}

const column = document.getElementById("column")!;
column.style.width = `${asked.get("width") ?? 390}px`;
createRoot(column).render(
  <OpenGeniMessagesProvider messages={messages} locale="nb-NO">
    <Chat />
  </OpenGeniMessagesProvider>,
);
