/* ----------------------------------------------------------------------------
   Approval card room harness.

   The real SessionConversation under a host header, filling the window, with
   pending approvals whose saved reviews have `rows` fields. `count` sets how
   many approvals wait; `long=1` gives every field a long value. The browser
   test reads the layout through `window.approvalRoom.metrics()`.
   -------------------------------------------------------------------------- */
import { createRoot } from "react-dom/client";
import type { SessionEvent, SessionQueueSnapshot, ToolActionReview } from "@opengeni/sdk";
import { SessionConversation } from "@opengeni/react";
import { fakeClient, SESSION_ID, WORKSPACE_ID } from "../test/fake-client";
import "@opengeni/react/compiled.css";

type Box = { top: number; bottom: number; height: number };
type ScrollBox = Box & { scrollHeight: number; clientHeight: number };
type ApprovalRoomMetrics = {
  header: Box;
  timeline: Box;
  inputs: ScrollBox;
  composer: Box;
  card: Box;
  title: Box;
  body: ScrollBox;
  buttons: Box[];
  pager: Box | null;
};
declare global {
  interface Window {
    approvalRoom?: { metrics: () => ApprovalRoomMetrics | null };
  }
}

const params = new URLSearchParams(location.search);
const COUNT = Number(params.get("count") ?? 1);
const ROWS = Number(params.get("rows") ?? 5);
const LONG = params.get("long") === "1";
const EXPAND = params.get("expand") === "1";
const TURN_ID = "turn-1";
const HEADER_HEIGHT = 56;

const control: SessionQueueSnapshot["effectiveControl"] = {
  state: "active",
  directState: "active",
  controlVersion: 1,
  controlEtag: "one",
  primaryBlocker: null,
  additionalBlockerCount: 0,
  blockers: [],
  resumeOptions: [],
  override: null,
  settlement: null,
};
const ids = Array.from({ length: COUNT }, (_, index) => `call-${index + 1}`);
const base = {
  workspaceId: WORKSPACE_ID,
  sessionId: SESSION_ID,
  occurredAt: new Date(1_750_000_000_000).toISOString(),
};
const events: SessionEvent[] = [
  {
    ...base,
    id: "user-1",
    sequence: 1,
    type: "user.message",
    payload: { text: "Send the update to the team." },
  },
  {
    ...base,
    id: "agent-1",
    sequence: 2,
    turnId: TURN_ID,
    type: "agent.message.completed",
    payload: { text: "I've written it. It needs your approval to send." },
  },
  {
    ...base,
    id: "requires-action",
    sequence: 3,
    turnId: TURN_ID,
    type: "session.requiresAction",
    payload: {
      approvals: ids.map((id) => ({
        id,
        name: "mail__send_message",
        arguments: { to: "team@example.test" },
      })),
    },
  },
] as SessionEvent[];

function review(id: string): ToolActionReview {
  const value = LONG
    ? "A message body long enough to wrap over several lines of the card. ".repeat(5).trim()
    : "A short value";
  return {
    version: 1,
    id,
    actionDigest: "a".repeat(64),
    revision: "1",
    status: "pending",
    title: EXPAND
      ? "Send the revised delivery instructions to the team?"
      : `Send message ${id.slice("call-".length)}?`,
    consequence: EXPAND
      ? "Everyone on the team gets a copy."
      : "The message is sent from your account.",
    effects: [],
    fields: Array.from({ length: ROWS }, (_, index) => ({
      path: `/field${index}`,
      label: EXPAND
        ? (["To", "Subject", "Description", "Phone"][index] ?? `Field ${index + 1}`)
        : `Field ${index + 1}`,
      preview: EXPAND
        ? ([
            "team@example.test",
            "Monday delivery",
            "Use the entrance facing the courtyard. Leave the crates inside and return the key to reception. "
              .repeat(14)
              .slice(0, 1222),
            "+1 202 555 0141",
          ][index] ?? value)
        : value,
      truncated: false,
    })),
    moreFields: 0,
    reason: "",
    createdAt: base.occurredAt,
    updatedAt: base.occurredAt,
    approveLabel: "Send",
    availableActions: ["approve", "reject"],
    detailsAvailable: false,
  } as ToolActionReview;
}

const client = fakeClient({
  getSession: async () =>
    ({
      id: SESSION_ID,
      status: "requires_action",
      activeTurnId: TURN_ID,
      effectiveControl: control,
    }) as never,
  getQueue: async () => ({
    version: 1,
    effectiveControl: control,
    activePersonalConnections: [],
    stoppingPreviousAttempt: false,
    items: [],
    pendingInputs: [],
    pendingInputAttachment: null,
  }),
  getWorkspaceModelCatalog: async () => ({ models: [] }) as never,
  listHumanInputRequests: async () => [],
  listEvents: async () => events,
  streamEvents: async function* (_workspace, _session, options) {
    await new Promise<void>((resolve) =>
      options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
    );
    // Nothing streams: every event is in the first page.
    yield* [];
  },
  getToolActionReview: async (_workspace, _session, approvalId) => review(approvalId),
  getToolReviewDetails: async () => {
    throw new Error("No details in this harness");
  },
});

function box(element: Element | null | undefined): Box {
  const rect = element?.getBoundingClientRect();
  if (!rect) throw new Error("missing element");
  return { top: rect.top, bottom: rect.bottom, height: rect.height };
}
function scrollBox(element: HTMLElement | null | undefined): ScrollBox {
  return {
    ...box(element),
    scrollHeight: element!.scrollHeight,
    clientHeight: element!.clientHeight,
  };
}

window.approvalRoom = {
  metrics: () => {
    const inputs = document.querySelector<HTMLElement>("[data-og-conversation-inputs]");
    const card = inputs?.querySelector<HTMLElement>("article[data-og-tool-review]");
    if (!inputs || !card) return null;
    // The facts between the card's header and its buttons.
    const body = card.querySelector<HTMLElement>("[data-og-review-body]");
    const buttons = [...card.querySelectorAll("footer button")].filter((button) =>
      ["Send", "Decline"].includes(button.textContent?.trim() ?? ""),
    );
    return {
      header: box(document.querySelector("[data-harness-header]")),
      timeline: box(inputs.previousElementSibling),
      inputs: scrollBox(inputs),
      composer: box(document.querySelector("[data-og-conversation-composer]")),
      card: box(card),
      title: box(card.querySelector("h3")),
      body: scrollBox(body),
      buttons: buttons.map(box),
      // The stack's pager sits at the end of the card's status line.
      pager: card.querySelector("[data-og-approval-pager]")
        ? box(card.querySelector("[data-og-approval-pager]"))
        : null,
    };
  },
};

function App() {
  return (
    <main style={{ height: "100vh", display: "flex", flexDirection: "column" }}>
      <header
        data-harness-header=""
        style={{ height: HEADER_HEIGHT, flexShrink: 0, borderBottom: "1px solid #e5e1d8" }}
      />
      <div style={{ flex: 1, minHeight: 0 }}>
        <SessionConversation sessionId={SESSION_ID} client={client} workspaceId={WORKSPACE_ID} />
      </div>
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
