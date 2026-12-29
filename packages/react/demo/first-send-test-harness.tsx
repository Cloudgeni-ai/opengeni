/* ----------------------------------------------------------------------------
   First-send and message-footer browser regression harness.

   A timeline the person opens by sending (a prompt shown while its chat is
   created or loaded, the accepted-create handoff, a send in an empty chat)
   must show that message in the very first frame, while a loaded history
   still parks at its tip before it shows. A frame recorder samples every
   animation frame after a change so the e2e can count hidden frames and see
   where the timeline was when it first showed.
   -------------------------------------------------------------------------- */
import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

import { MessageTimeline, type TimelineItem } from "@opengeni/react";
import "./styles.css";

export type FirstSendKind =
  | "empty"
  | "pending-prompt"
  | "pending-first"
  | "accepted-create"
  | "optimistic"
  | "long-pending-prompt"
  | "history"
  | "history-with-send"
  | "footers";

export type FirstSendFrame = {
  at: number;
  hidden: boolean;
  rows: number;
  scrollTop: number;
  distanceFromTip: number;
};

type FirstSendHarness = {
  /** Remount the timeline with this content (a new conversation view). */
  mount: (kind: FirstSendKind) => void;
  /** Change the mounted timeline's content in place (one React commit). */
  change: (kind: FirstSendKind) => void;
  /** Sample every animation frame for `count` frames, starting before `action`. */
  record: (action: () => void, count: number) => Promise<FirstSendFrame[]>;
  setWidth: (width: number) => void;
};

declare global {
  interface Window {
    firstSendHarness?: FirstSendHarness;
  }
}

const sentAt = new Date(1_777_000_000_000).toISOString();
const shortPrompt = "Summarize the latest build failures.";
const longPrompt = Array.from(
  { length: 40 },
  (_, line) => `Line ${line + 1} of a long pasted prompt with enough words to wrap.`,
).join("\n\n");

function userMessage(id: string, text: string): TimelineItem {
  return { kind: "user-message", id, text, resources: [], tools: [], occurredAt: sentAt };
}

function startupRow(): TimelineItem {
  return {
    kind: "startup-phase",
    id: "pending-prompt-startup",
    turnId: "pending-prompt",
    phase: "queue",
    status: "running",
    startedAt: sentAt,
    occurredAt: sentAt,
    completedAt: null,
    durationMs: null,
    outcome: null,
  };
}

function history(): TimelineItem[] {
  return Array.from({ length: 30 }, (_, index): TimelineItem[] => [
    userMessage(`history-user-${index}`, `Question ${index + 1} about the deployment.`),
    {
      kind: "agent-message",
      id: `history-agent-${index}`,
      turnId: `turn-${index}`,
      text: `Answer ${index + 1}: the rollout finished and every check passed.`,
      streaming: false,
      occurredAt: sentAt,
    },
  ]).flat();
}

function itemsFor(kind: FirstSendKind): TimelineItem[] {
  switch (kind) {
    case "empty":
      return [];
    case "pending-prompt":
      return [userMessage("pending-prompt-message", shortPrompt), startupRow()];
    case "long-pending-prompt":
      return [userMessage("pending-prompt-message", longPrompt), startupRow()];
    case "pending-first":
      return [userMessage("pending-first-message", shortPrompt)];
    case "accepted-create":
      return [userMessage("c", shortPrompt)];
    case "optimistic":
      return [userMessage("optimistic:first-send", shortPrompt)];
    case "history":
      return history();
    case "history-with-send":
      return [...history(), userMessage("server-send", shortPrompt)];
    case "footers":
      return [
        userMessage("short-user", "ok"),
        {
          kind: "agent-message",
          id: "short-agent",
          turnId: "turn-footers",
          text: "Done.",
          streaming: false,
          occurredAt: sentAt,
        },
        {
          kind: "human-input",
          id: "short-answer",
          turnId: "turn-footers",
          requestId: "request-footers",
          questions: [],
          response: { outcome: "answered", answers: [{ questionId: "go", values: ["Yes"] }] },
          answers: [{ questionId: "go", label: "", prompt: "", values: ["Yes"] }],
          occurredAt: sentAt,
        },
        userMessage("wide-user", "A longer message whose bubble is wider than its footer."),
      ];
  }
}

function Harness() {
  const [view, setView] = useState({ key: 0, kind: "empty" as FirstSendKind });
  const [width, setWidth] = useState(419);
  useEffect(() => {
    window.firstSendHarness = {
      mount: (kind) => flushSync(() => setView((current) => ({ key: current.key + 1, kind }))),
      change: (kind) => flushSync(() => setView((current) => ({ ...current, kind }))),
      setWidth: (next) => flushSync(() => setWidth(next)),
      record: (action, count) =>
        new Promise((resolve) => {
          const frames: FirstSendFrame[] = [];
          const started = performance.now();
          const sample = () => {
            const scroller = document.querySelector<HTMLElement>("[data-og-timeline-scroller]");
            frames.push({
              at: performance.now() - started,
              hidden: !scroller || getComputedStyle(scroller).visibility === "hidden",
              rows: scroller?.querySelectorAll("[data-og-group-key]").length ?? 0,
              scrollTop: scroller?.scrollTop ?? 0,
              distanceFromTip: scroller
                ? scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop
                : 0,
            });
            if (frames.length >= count) resolve(frames);
            else requestAnimationFrame(sample);
          };
          action();
          // The first sample is the frame the change paints in.
          requestAnimationFrame(sample);
        }),
    };
    return () => {
      delete window.firstSendHarness;
    };
  }, []);

  return (
    <main style={{ padding: 16, height: "100%", background: "#f7f7f7" }} data-og-theme="light">
      <section className="first-send-app" data-first-send style={{ width }}>
        <div className="first-send-timeline">
          <MessageTimeline
            key={view.key}
            className="first-send-shell"
            items={itemsFor(view.kind)}
            status="running"
          />
        </div>
      </section>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<Harness />);
