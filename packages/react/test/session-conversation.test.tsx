import { expect, jest, test } from "bun:test";
import {
  OpenGeniApiError,
  type SaveComposerDraftRequest,
  type SessionQueueSnapshot,
} from "@opengeni/sdk";
import { SessionConversation } from "../src/components/session-conversation";
import { Markdown } from "../src/components/markdown";
import { OpenGeniLinkProvider } from "../src/components/open-geni-links";
import { conversationTimeline } from "../src/conversation-timeline";
import type { ComposerOptimisticMessage } from "../src/hooks/use-composer/operation-memory";
import type { TimelineItem } from "../src/timeline/types";
import { fakeClient, fakeTurn, SESSION_ID, WORKSPACE_ID } from "./fake-client";
import { LEVEL_MODELS, LEVELS } from "./fixtures/level-models";
import { actRun, flush, registerDom, renderComponent } from "./render-hook";
import { latestQuestionClient } from "./fixtures/latest-question-client";
import { archivedTranscriptEvents } from "./fixtures/archived-transcript";

registerDom({ clock: "virtual" });

test("an embedded existing chat loads history and live events and prepares an editable revision-fenced draft without sending", async () => {
  const base = fakeClient({});
  const saved: SaveComposerDraftRequest[] = [];
  let sends = 0;
  let draftReads = 0;
  const event = (sequence: number, text: string) => ({
    id: crypto.randomUUID(),
    workspaceId: WORKSPACE_ID,
    sessionId: SESSION_ID,
    sequence,
    type: "user.message",
    payload: { text },
    occurredAt: new Date().toISOString(),
    turnId: null,
    clientEventId: null,
  });
  const effectiveControl = {
    state: "running",
    directState: "running",
    override: null,
    primaryBlocker: null,
    settlement: null,
  };
  const client = fakeClient({
    getSession: async () => ({ id: SESSION_ID, status: "idle", effectiveControl }) as never,
    getQueue: async () => ({ items: [], pendingInputs: [], effectiveControl }) as never,
    listHumanInputRequests: async () => [],
    listEvents: async () => [event(1, "Existing chat history")],
    streamEvents: async function* (_workspace, _session, options) {
      yield event(2, "A live update in the same chat");
      await new Promise<void>((resolve) => {
        if (options?.signal?.aborted) resolve();
        else options?.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
    },
    getComposerDraft: async (...args) => {
      draftReads++;
      return { ...(await base.getComposerDraft(...args)), revision: 7 };
    },
    saveComposerDraft: async (...args) => {
      expect(args.slice(0, 2)).toEqual([WORKSPACE_ID, SESSION_ID]);
      saved.push(args[2]);
      return base.saveComposerDraft(...args);
    },
    submitComposerDraft: async () => {
      sends++;
      throw new Error("Must not send automatically");
    },
    sendMessage: async () => {
      sends++;
      throw new Error("Must not send automatically");
    },
  });
  const text = "Prepared by the dashboard for review, not sent";
  const view = await renderComponent(
    <SessionConversation
      client={client}
      workspaceId={WORKSPACE_ID}
      sessionId={SESSION_ID}
      modelPicker={false}
      composerOptions={{ initialDraft: { text, resources: [] } }}
    />,
  );
  try {
    await waitFor(() => saved.length === 1, "Prepared draft was not saved");
    expect(draftReads).toBeGreaterThan(0);
    expect(saved[0]).toMatchObject({ text, expectedRevision: 7, resources: [] });
    const input = view.container.querySelector("textarea");
    expect(input?.value).toBe(text);
    expect(input?.readOnly).toBe(false);
    expect(input?.disabled).toBe(false);
    expect(view.container.textContent).toContain("Existing chat history");
    expect(view.container.textContent).toContain("A live update in the same chat");
    expect(sends).toBe(0);
  } finally {
    await view.unmount();
  }
});

test("an embedded local draft sends a plain message without touching the server draft", async () => {
  const draftCalls: string[] = [];
  const sends = jest.fn();
  const recalls = jest.fn();
  const draftRoute = (route: string) => async () => {
    draftCalls.push(route);
    throw new Error("A local draft must not use the server draft");
  };
  const client = fakeClient({
    getSession: async () =>
      ({
        id: SESSION_ID,
        status: "idle",
        model: "chat-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
      }) as never,
    getQueue: async () => ({ items: [], pendingInputs: [] }) as never,
    listHumanInputRequests: async () => [],
    getComposerDraft: draftRoute("read"),
    saveComposerDraft: draftRoute("save"),
    submitComposerDraft: draftRoute("submit"),
    sendMessage: async (workspaceId, sessionId, input) => {
      if (typeof input === "string") throw new Error("Expected a structured input");
      sends(input);
      return {
        id: crypto.randomUUID(),
        workspaceId,
        sessionId,
        sequence: 1,
        type: "user.message",
        payload: { text: input.text },
        occurredAt: new Date().toISOString(),
      };
    },
  });
  const text = "Draft only for this view";
  const view = await renderComponent(
    <SessionConversation
      client={client}
      workspaceId={WORKSPACE_ID}
      sessionId={SESSION_ID}
      modelPicker={false}
      chromeProps={{ queueReadOnly: true }}
      composerProps={{ queuedRecall: { available: true, turnId: null, recall: recalls } }}
      composerOptions={{ draftPersistence: "local", initialDraft: { text } }}
    />,
  );
  try {
    expect(view.container.querySelector("textarea")?.value).toBe(text);
    await flush(800);
    expect(draftCalls).toEqual([]);
    const send = view.container.querySelector<HTMLButtonElement>(
      'button[data-analytics-action="send"]',
    );
    expect(send).not.toBeNull();
    expect(send?.disabled).toBe(false);
    await actRun(() => send?.click());
    await waitFor(() => sends.mock.calls.length === 1, "Plain message was not sent");
    expect(sends.mock.calls[0]?.[0]).toMatchObject({ text });
    expect(sends.mock.calls[0]?.[0]).not.toHaveProperty("expectedDraftRevision");
    expect(sends.mock.calls[0]?.[0]).not.toHaveProperty("model");
    const input = view.container.querySelector("textarea")!;
    expect(input.value).toBe("");
    await actRun(() => {
      input.focus();
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    });
    expect(recalls).not.toHaveBeenCalled();
    expect(draftCalls).toEqual([]);
  } finally {
    await view.unmount();
  }
});

test("computer offers use the embedding product's app flow", async () => {
  const client = fakeClient({
    listEvents: async () => [
      {
        id: "computer-offer",
        sequence: 1,
        type: "tool.auth_needed",
        workspaceId: WORKSPACE_ID,
        sessionId: SESSION_ID,
        turnId: "turn",
        clientEventId: null,
        occurredAt: new Date(0).toISOString(),
        payload: {
          serverId: "opengeni",
          toolName: "capability_authorization_request",
          reason: "missing_connection",
          providerDomain: "opengeni.ai",
          capability: {
            id: "api:connected-machine",
            name: "Computer",
            kind: "api",
            source: "built_in",
            action: "connect",
            rationale: "Use the files on this computer",
            requiredVariables: [],
          },
        },
      },
    ],
    streamEvents: async function* () {},
  });
  const view = await renderComponent(
    <SessionConversation
      client={client}
      workspaceId={WORKSPACE_ID}
      sessionId={SESSION_ID}
      computerConnection={{
        productName: "Acme",
        downloads: [{ label: "Download Acme", url: "https://example.com/download" }],
        openAppUrl: "acme://connect?destination=current",
      }}
    />,
  );
  await waitFor(
    () => Boolean(view.container.querySelector('a[href="https://example.com/download"]')),
    "The product's computer flow did not render",
  );
  expect(view.container.textContent).toContain("Download Acme");
  // One step at a time: the app link shows once the download and install steps are done.
  expect(view.container.querySelector('a[href="acme://connect?destination=current"]')).toBeNull();
  const download = view.container.querySelector<HTMLAnchorElement>(
    'a[href="https://example.com/download"]',
  )!;
  download.addEventListener("click", (event) => event.preventDefault());
  await actRun(() => download.click());
  const installed = [...view.container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === "It's installed",
  );
  expect(installed).toBeDefined();
  await actRun(() => installed!.click());
  await waitFor(
    () => Boolean(view.container.querySelector('a[href="acme://connect?destination=current"]')),
    "The product's open-app step did not render",
  );
  expect(view.container.textContent).not.toContain("curl");
  expect(view.container.querySelector('a[href*="app.opengeni.ai"]')).toBeNull();
  await view.unmount();
});

async function waitFor(condition: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(message);
    await flush(10);
  }
}

test("imported archives retain the timeline and expose no execution controls", async () => {
  let mutations = 0;
  const client = fakeClient({
    getSession: async () =>
      ({
        id: SESSION_ID,
        status: "idle",
        importedArchive: {
          importId: "old-host/chat-42",
          importedAt: "2026-10-01T06:30:00.000Z",
          readOnly: true,
        },
      }) as never,
    getQueue: async () => ({ items: [], pendingInputs: [] }) as never,
    listHumanInputRequests: async () => [],
    streamEvents: async function* () {},
    listEvents: async () => archivedTranscriptEvents(),
    sendMessage: async () => {
      mutations++;
      throw new Error("must not send");
    },
    steerMessage: async () => {
      mutations++;
      throw new Error("must not steer");
    },
  });
  const view = await renderComponent(
    <SessionConversation
      client={client}
      workspaceId={WORKSPACE_ID}
      sessionId={SESSION_ID}
      modelPicker={false}
    />,
  );
  try {
    await flush(100);
    expect(view.container.textContent).toContain("Archived conversation · Read only");
    expect(view.container.textContent).toContain("Will users still see their past chats?");
    expect(view.container.textContent).toContain("日本語もそのまま残ります。");
    expect(view.container.querySelector("textarea")).toBeNull();
    expect(view.container.querySelector("[data-og-conversation-composer]")).toBeNull();
    expect(view.container.querySelector("[data-og-conversation-inputs]")).toBeNull();
    expect(mutations).toBe(0);
  } finally {
    await view.unmount();
  }
});

test("an outer host resolver overrides conversation download defaults", async () => {
  const client = fakeClient({
    getSession: async () => ({ id: SESSION_ID, status: "idle" }) as never,
    getQueue: async () => ({ items: [], pendingInputs: [] }) as never,
    streamEvents: async function* () {},
    listEvents: async () =>
      [
        {
          id: "33333333-3333-4333-8333-333333333333",
          workspaceId: WORKSPACE_ID,
          sessionId: SESSION_ID,
          sequence: 1,
          type: "user.message",
          occurredAt: "2026-09-30T10:00:00Z",
          payload: { text: "Show file" },
        },
      ] as never,
  });
  const view = await renderComponent(
    <OpenGeniLinkProvider resolveLink={() => ({ href: "/host-file-panel" })}>
      <SessionConversation
        client={client}
        workspaceId={WORKSPACE_ID}
        sessionId={SESSION_ID}
        modelPicker={false}
        renderMessageText={() => (
          <Markdown>{"[File](artifact:33333333-3333-4333-8333-333333333333)"}</Markdown>
        )}
      />
    </OpenGeniLinkProvider>,
  );
  try {
    await flush(100);
    expect(view.container.querySelector('a[href="/host-file-panel"]')).not.toBeNull();
    expect(view.container.querySelector('button[title="Open file"]')).toBeNull();
  } finally {
    await view.unmount();
  }
});

test("proxy sandbox capability disables default downloads in the complete conversation", async () => {
  const base = fakeClient({});
  for (const enabled of [false, true]) {
    const client = fakeClient({
      getClientConfig: async () => ({ ...(await base.getClientConfig()), sandboxFiles: enabled }),
      getSession: async () => ({ id: SESSION_ID, status: "idle" }) as never,
      getQueue: async () => ({ items: [], pendingInputs: [] }) as never,
      streamEvents: async function* () {},
      listEvents: async () =>
        [
          {
            id: "33333333-3333-4333-8333-333333333333",
            workspaceId: WORKSPACE_ID,
            sessionId: SESSION_ID,
            sequence: 1,
            type: "user.message",
            occurredAt: "2026-09-30T10:00:00Z",
            payload: { text: "Show code" },
          },
        ] as never,
    });
    const view = await renderComponent(
      <SessionConversation
        client={client}
        workspaceId={WORKSPACE_ID}
        sessionId={SESSION_ID}
        modelPicker={false}
        renderMessageText={() => <Markdown>{"[Code](sandbox:src/a)"}</Markdown>}
      />,
    );
    try {
      await flush(100);
      expect(view.container.querySelector('button[title="Open src/a"]') !== null).toBe(enabled);
      expect(view.container.querySelector('a[href^="sandbox:"]')).toBeNull();
    } finally {
      await view.unmount();
    }
  }
});

test("contextual navigation stays unavailable when initial history has no mounted prompt", async () => {
  const fixture = latestQuestionClient("pending");
  const listEvents = fixture.client.listEvents;
  let releaseHistory!: () => void;
  const history = new Promise<void>((resolve) => {
    releaseHistory = resolve;
  });
  fixture.client.listEvents = async (...args) => {
    if (!args[2]?.includeTypes) await history;
    return listEvents(...args);
  };
  const view = await renderComponent(
    <SessionConversation
      client={fixture.client}
      workspaceId={WORKSPACE_ID}
      sessionId={SESSION_ID}
    />,
  );
  try {
    await flush(100);
    expect(view.container.querySelector("[data-og-jump-to-question]")).toBeNull();
    releaseHistory();
    await waitFor(
      () => view.container.querySelector("[data-og-wide-table-message]") !== null,
      "history did not render",
    );
    expect(view.container.querySelector("[data-og-jump-to-question]")).toBeNull();
    expect(fixture.reads.some((read) => read.includeTypes?.includes("user.message"))).toBe(false);
  } finally {
    releaseHistory();
    await view.unmount();
  }
});

for (const mode of [
  "pending",
  "started",
  "withdrawn",
  "legacy-running",
  "legacy-settled",
] as const) {
  test(`unmounted ${mode} prompts do not cause global navigation through SessionConversation`, async () => {
    const { client, turn, reads } = latestQuestionClient(mode);
    const view = await renderComponent(
      <SessionConversation client={client} workspaceId={WORKSPACE_ID} sessionId={SESSION_ID} />,
    );
    try {
      await waitFor(
        () => view.container.querySelector("[data-og-wide-table-message]") !== null,
        "history did not render",
      );
      if (mode === "pending") {
        const queueButton = [...view.container.querySelectorAll<HTMLButtonElement>("button")].find(
          (button) => button.textContent?.includes("1\u00a0queued"),
        );
        if (queueButton?.getAttribute("aria-expanded") === "true")
          await actRun(() => queueButton.click());
      }
      expect(view.container.querySelector("[data-og-prompt]")).toBeNull();
      expect(view.container.querySelector("[data-og-jump-to-question]")).toBeNull();
      expect(reads.some((read) => read.includeTypes?.includes("user.message"))).toBe(false);
      expect((document.activeElement as HTMLElement)?.dataset.queueTurnId).not.toBe(turn.id);
    } finally {
      await view.unmount();
    }
  });
}

test("Jump to start loads history without redirecting focus to a pending queue item", async () => {
  const fixture = latestQuestionClient("pending");
  const view = await renderComponent(
    <SessionConversation
      client={fixture.client}
      workspaceId={WORKSPACE_ID}
      sessionId={SESSION_ID}
    />,
  );
  try {
    await flush(100);
    const queueButton = view.container.querySelector<HTMLButtonElement>(
      '[data-og-session-chrome-signal="queue"]',
    )!;
    if (queueButton.getAttribute("aria-expanded") === "true")
      await actRun(() => queueButton.click());
    const scroller = view.container.querySelector<HTMLElement>("[data-og-timeline-scroller]")!;
    await actRun(() =>
      scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true })),
    );
    await flush(20);
    const start = view.container.querySelector<HTMLButtonElement>("[data-og-jump-to-start]");
    expect(start).not.toBeNull();
    expect(view.container.querySelector("[data-og-jump-to-question]")).toBeNull();
    await actRun(() => start!.click());
    await flush(40);
    await flush(80);
    expect((document.activeElement as HTMLElement)?.dataset.queueTurnId).not.toBe(fixture.turn.id);
    expect(view.container.querySelector('[data-og-session-chrome-open="true"]')).toBeNull();
    expect(view.container.querySelector("[data-og-prompt]")?.textContent).toContain(
      "Previous valid question",
    );
  } finally {
    await view.unmount();
  }
});

test("queued delivery failures remain visible and retryable; acknowledged queue items are not duplicated", () => {
  const turn = fakeTurn();
  const message: ComposerOptimisticMessage = {
    clientEventId: "client-event",
    delivery: "send",
    destination: "queue",
    text: "queued test",
    annotations: [],
    resources: [],
    occurredAt: "2026-09-07T00:00:00Z",
    state: "failed",
    error: "Offline",
  };
  let retried = "";
  const failed = conversationTimeline(
    [],
    { queue: [], snapshot: null },
    {
      optimisticMessages: [message],
      retryOptimisticMessage: (id) => {
        retried = id;
      },
    },
  );
  expect(failed).toHaveLength(1);
  const item = failed[0]!;
  if (item.kind !== "user-message") throw Error("Expected visible delivery failure");
  item.delivery?.onRetry?.();
  expect(retried).toBe(message.clientEventId);
  expect(
    conversationTimeline(
      [],
      { queue: [], snapshot: null },
      {
        optimisticMessages: [{ ...message, state: "sending" }],
      },
    ),
  ).toHaveLength(0);
  expect(
    conversationTimeline(
      [],
      { queue: [turn], snapshot: null },
      {
        optimisticMessages: [{ ...message, state: "queued", turnId: turn.id }],
      },
    ),
  ).toHaveLength(0);
});

test("a failed send stays above anything newer the person sent", () => {
  const failedSend = {
    clientEventId: "failed-at-17",
    text: "shorten it",
    annotations: [],
    resources: [],
    occurredAt: "2026-11-01T17:45:33Z",
    state: "failed" as const,
    delivery: "send" as const,
    destination: "chat" as const,
    error: "Service unavailable",
  };
  const earlier = {
    kind: "user-message" as const,
    id: "earlier",
    reconciliationKey: "user-message:earlier",
    text: "first",
    resources: [],
    tools: [],
    occurredAt: "2026-10-30T12:09:27Z",
  };
  const answer = {
    kind: "system" as const,
    id: "answer",
    text: "done",
    occurredAt: "2026-10-30T12:40:00Z",
  } as unknown as TimelineItem;
  const newer = {
    ...earlier,
    id: "newer",
    reconciliationKey: "user-message:newer",
    text: "shorten it",
    occurredAt: "2026-11-01T18:53:38Z",
  };
  const work = {
    kind: "system" as const,
    id: "work",
    text: "working",
    occurredAt: "2026-11-01T18:54:00Z",
  } as unknown as TimelineItem;
  const pending = { queue: [], snapshot: null };
  const ids = (items: TimelineItem[]) => items.map((item) => item.id);

  // Something newer was sent: the failure keeps its place before that message.
  expect(
    ids(
      conversationTimeline([earlier, answer, newer, work], pending, {
        optimisticMessages: [failedSend],
      }),
    ),
  ).toEqual(["earlier", "answer", "optimistic:failed-at-17", "newer", "work"]);

  // Nothing newer was sent, even with the agent still working: it stays last,
  // next to the composer, where its recovery actions are seen.
  expect(
    ids(
      conversationTimeline([earlier, answer, work], pending, {
        optimisticMessages: [failedSend],
      }),
    ),
  ).toEqual(["earlier", "answer", "work", "optimistic:failed-at-17"]);

  // A send still on its way stays last; only the failure moves.
  expect(
    ids(
      conversationTimeline([earlier, newer], pending, {
        optimisticMessages: [
          failedSend,
          {
            ...failedSend,
            clientEventId: "sending-now",
            state: "sending" as const,
            occurredAt: "2026-11-01T19:00:00Z",
            error: undefined,
          },
        ],
      }),
    ),
  ).toEqual(["earlier", "optimistic:failed-at-17", "newer", "optimistic:sending-now"]);
});

test("definitively refused messages offer editing, not an unchanged retry", () => {
  let edits = 0;
  const items = conversationTimeline(
    [],
    { queue: [], snapshot: null },
    {
      optimisticMessages: [
        {
          clientEventId: "refused-credit-message",
          delivery: "send",
          destination: "chat",
          text: "preserved prompt",
          annotations: [],
          resources: [],
          occurredAt: new Date(0).toISOString(),
          state: "failed",
          error: "Out of credits",
          retryable: false,
        },
      ],
      retryOptimisticMessage: () => {
        throw Error("A credit refusal must not expose Retry");
      },
      restoreOptimisticMessage: () => {
        edits += 1;
      },
    },
  );
  const item = items[0]!;
  if (item.kind !== "user-message") throw Error("Expected refused message");
  expect(item.delivery?.onRetry).toBeUndefined();
  item.delivery?.onEdit?.();
  expect(edits).toBe(1);
});

test("complete conversation loads queue and provides queue actions beside composer", async () => {
  let streams = 0;
  let latestQuestionLookups = 0;
  let snapshot: SessionQueueSnapshot = {
    version: 1,
    effectiveControl: {
      state: "active",
      controlVersion: 1,
      controlEtag: "control-1",
      directState: "active",
      primaryBlocker: null,
      additionalBlockerCount: 0,
      blockers: [],
      resumeOptions: [],
      override: null,
      settlement: null,
    },
    activePersonalConnections: [],
    stoppingPreviousAttempt: false,
    items: [
      fakeTurn({ prompt: "first queued prompt" }),
      fakeTurn({ prompt: "second queued prompt" }),
    ],
    pendingInputs: [],
    pendingInputAttachment: null,
  };
  const client = fakeClient({
    listEvents: async (_workspace, _session, options) => {
      if (options?.includeTypes?.includes("user.message")) {
        latestQuestionLookups++;
        expect(options.mode).toBe("forensic");
      }
      return [
        {
          id: "33333333-3333-4333-8333-333333333333",
          sessionId: SESSION_ID,
          workspaceId: WORKSPACE_ID,
          sequence: 1,
          type: "user.message",
          occurredAt: "2026-09-07T00:00:00Z",
          payload: { text: "A complete long message. ".repeat(80) },
        },
      ] as never;
    },
    getSession: async () =>
      ({
        id: SESSION_ID,
        status: "running",
        activeTurnId: "active",
        effectiveControl: snapshot.effectiveControl,
      }) as never,
    getQueue: async () => snapshot,
    getWorkspaceModelCatalog: async () => ({ models: [] }) as never,
    deleteQueueItem: async (_workspace, _session, id) => {
      snapshot = {
        ...snapshot,
        version: snapshot.version + 1,
        items: snapshot.items.filter((turn) => turn.id !== id),
      };
      return { snapshot, replay: false } as never;
    },
    listHumanInputRequests: async () => [],
    streamEvents: async function* (_workspace, _session, options) {
      streams++;
      await new Promise<void>((resolve) =>
        options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
      );
      yield* [];
    },
  });
  const view = await renderComponent(
    <SessionConversation
      sessionId={SESSION_ID}
      client={client}
      workspaceId={WORKSPACE_ID}
      userMessageDisclosureLabels={{ showMore: "Afficher davantage", showLess: "Réduire" }}
    />,
  );
  try {
    await flush(100);
    const latestQuestion = view.container.querySelector<HTMLButtonElement>(
      "[data-og-jump-to-question]",
    );
    expect(latestQuestion).toBeNull();
    expect(latestQuestionLookups).toBe(0);
    const disclosure = view.container.querySelector<HTMLButtonElement>(
      "[data-og-user-message-disclosure]",
    )!;
    expect(disclosure.textContent).toBe("Afficher davantage");
    await actRun(() => disclosure.click());
    expect(disclosure.textContent).toBe("Réduire");
    await view.rerender(
      <SessionConversation sessionId={SESSION_ID} client={client} workspaceId={WORKSPACE_ID} />,
    );
    expect(disclosure.textContent).toBe("Show less");
    expect(disclosure.getAttribute("aria-expanded")).toBe("true");
    await actRun(() => disclosure.click());
    expect(disclosure.textContent).toBe("Show more");
    expect(streams).toBe(1);
    expect(view.container.querySelector("textarea")).not.toBeNull();
    const surface = view.container.querySelector("[data-og-conversation]");
    expect(surface?.classList.contains("bg-og-bg")).toBe(true);
    expect(surface?.classList.contains("text-og-fg")).toBe(true);
    expect(view.container.textContent).toContain("2\u00a0queued");
    const button = [...view.container.querySelectorAll("button")].find((node) =>
      node.textContent?.includes("2\u00a0queued"),
    );
    expect(button).toBeDefined();
    if (button!.getAttribute("aria-expanded") !== "true") {
      await actRun(() => button!.click());
    }
    await flush(50);
    expect(view.container.textContent).toContain("first queued prompt");
    expect(view.container.textContent).toContain("second queued prompt");
    await flush(300);
    const remove = view.container.querySelector<HTMLButtonElement>(
      "[aria-label='Remove queued prompt 1']",
    )!;
    await actRun(() => remove.click());
    await flush(400);
    expect(view.container.textContent).not.toContain("first queued prompt");
    expect(view.container.textContent).toContain("second queued prompt");
  } finally {
    await view.unmount();
  }
});

test("complete conversation surfaces tool approvals and wires attachments when uploads are enabled", async () => {
  const decisions: unknown[] = [];
  const base = fakeClient({});
  const client = fakeClient({
    getClientConfig: async () => ({
      ...(await base.getClientConfig()),
      fileUploads: { enabled: true, maxSizeBytes: 1_000_000 },
    }),
    listEvents: async () =>
      [
        {
          id: "33333333-3333-4333-8333-333333333334",
          sessionId: SESSION_ID,
          workspaceId: WORKSPACE_ID,
          sequence: 1,
          type: "session.requiresAction",
          turnId: "44444444-4444-4444-8444-444444444444",
          occurredAt: "2026-09-07T00:00:00Z",
          payload: {
            approvals: [
              {
                rawItem: {
                  callId: "call-1",
                  name: "deploy",
                  arguments: { environment: "test" },
                },
                name: "deploy",
              },
            ],
          },
        },
      ] as never,
    getSession: async () => ({ id: SESSION_ID, status: "requires_action" }) as never,
    getQueue: async () =>
      ({ version: 1, effectiveControl: null, items: [], pendingInputs: [] }) as never,
    getWorkspaceModelCatalog: async () => ({ models: [] }) as never,
    listHumanInputRequests: async () => [],
    sendApprovalDecision: async (_workspace, _session, decision) => {
      decisions.push(decision);
      return {} as never;
    },
    streamEvents: async function* (_workspace, _session, options) {
      await new Promise<void>((resolve) =>
        options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
      );
      yield* [];
    },
  });
  const view = await renderComponent(
    <SessionConversation sessionId={SESSION_ID} client={client} workspaceId={WORKSPACE_ID} />,
  );
  try {
    await flush(200);
    expect(view.container.querySelector("[aria-label='Attach files']")).not.toBeNull();
    const approve = [...view.container.querySelectorAll("button")].find(
      (node) => node.textContent === "Approve action",
    );
    expect(approve).toBeDefined();
    await actRun(() => approve!.click());
    await flush(50);
    expect(decisions).toMatchObject([{ approvalId: "call-1", decision: "approve" }]);
  } finally {
    await view.unmount();
  }
});

test("Approve all names a refused approval, keeps it waiting and never sends a decided one again", async () => {
  const sent: string[] = [];
  const approval = (callId: string) => ({
    rawItem: { callId, name: "deploy", arguments: { environment: callId } },
    name: "deploy",
  });
  const client = fakeClient({
    listEvents: async () =>
      [
        {
          id: "33333333-3333-4333-8333-333333333335",
          sessionId: SESSION_ID,
          workspaceId: WORKSPACE_ID,
          sequence: 1,
          type: "session.requiresAction",
          turnId: "44444444-4444-4444-8444-444444444444",
          occurredAt: "2026-09-07T00:00:00Z",
          payload: { approvals: [approval("call-1"), approval("call-2"), approval("call-3")] },
        },
      ] as never,
    getSession: async () => ({ id: SESSION_ID, status: "requires_action" }) as never,
    getQueue: async () =>
      ({ version: 1, effectiveControl: null, items: [], pendingInputs: [] }) as never,
    getWorkspaceModelCatalog: async () => ({ models: [] }) as never,
    listHumanInputRequests: async () => [],
    sendApprovalDecision: async (_workspace, _session, decision) => {
      sent.push(decision.approvalId);
      if (decision.approvalId === "call-2")
        throw new OpenGeniApiError(403, "Only the account's owner can approve this action.");
      return {} as never;
    },
    streamEvents: async function* (_workspace, _session, options) {
      await new Promise<void>((resolve) =>
        options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
      );
      yield* [];
    },
  });
  const view = await renderComponent(
    <SessionConversation sessionId={SESSION_ID} client={client} workspaceId={WORKSPACE_ID} />,
  );
  const button = (label: string) =>
    [...view.container.querySelectorAll("button")].find((node) => node.textContent === label);
  try {
    await flush(200);
    await actRun(() => button("Approve all 3")!.click());
    await flush(200);
    expect(sent).toEqual(["call-1", "call-2", "call-3"]);
    // The refusal is named, its card is shown and can be decided again.
    const alert = view.container.querySelector("[data-og-approval-surface] ul[role='alert']");
    expect(alert?.textContent).toContain("Couldn't approve");
    expect(view.container.querySelector("[data-approval-id='call-2']")).not.toBeNull();
    // The decided ones are still listed until the server's events remove
    // them, yet nothing offers them again.
    expect(button("Approve all 3")).toBeUndefined();
    expect(button("Approve all 2")).toBeUndefined();
  } finally {
    await view.unmount();
  }
});

test("Approve all shows no error when its last action was already decided elsewhere", async () => {
  const sent: string[] = [];
  const approval = (callId: string) => ({
    rawItem: { callId, name: "deploy", arguments: { environment: callId } },
    name: "deploy",
  });
  const client = fakeClient({
    listEvents: async () =>
      [
        {
          id: "33333333-3333-4333-8333-333333333335",
          sessionId: SESSION_ID,
          workspaceId: WORKSPACE_ID,
          sequence: 1,
          type: "session.requiresAction",
          turnId: "44444444-4444-4444-8444-444444444444",
          occurredAt: "2026-09-07T00:00:00Z",
          payload: { approvals: [approval("call-1"), approval("call-2"), approval("call-3")] },
        },
      ] as never,
    getSession: async () => ({ id: SESSION_ID, status: "requires_action" }) as never,
    getQueue: async () =>
      ({ version: 1, effectiveControl: null, items: [], pendingInputs: [] }) as never,
    getWorkspaceModelCatalog: async () => ({ models: [] }) as never,
    listHumanInputRequests: async () => [],
    sendApprovalDecision: async (_workspace, _session, decision) => {
      sent.push(decision.approvalId);
      if (decision.approvalId === "call-3")
        throw new OpenGeniApiError(409, "This approval was already decided.");
      return {} as never;
    },
    streamEvents: async function* (_workspace, _session, options) {
      await new Promise<void>((resolve) =>
        options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
      );
      yield* [];
    },
  });
  const view = await renderComponent(
    <SessionConversation sessionId={SESSION_ID} client={client} workspaceId={WORKSPACE_ID} />,
  );
  const button = (label: string) =>
    [...view.container.querySelectorAll("button")].find((node) => node.textContent === label);
  try {
    await flush(200);
    await actRun(() => button("Approve all 3")!.click());
    await flush(200);
    expect(sent).toEqual(["call-1", "call-2", "call-3"]);
    // Already decided is done, not a failure: neither the list nor the
    // session's own error says otherwise.
    expect(view.container.querySelector("[data-og-approval-surface] [role='alert']")).toBeNull();
  } finally {
    await view.unmount();
  }
});

test("the model picker follows the proxy's modelSelection flag and the modelPicker prop", async () => {
  const base = fakeClient({});
  const clientWith = (modelSelection: boolean | undefined) =>
    fakeClient({
      getClientConfig: async () =>
        ({
          ...(await base.getClientConfig()),
          ...(modelSelection === undefined ? {} : { modelSelection }),
        }) as never,
      getSession: async () => ({ id: SESSION_ID, status: "idle" }) as never,
      getQueue: async () =>
        ({ version: 1, effectiveControl: null, items: [], pendingInputs: [] }) as never,
      getWorkspaceModelCatalog: async () => ({ models: [] }) as never,
      listHumanInputRequests: async () => [],
      streamEvents: async function* (_workspace, _session, options) {
        await new Promise<void>((resolve) =>
          options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
        );
        yield* [];
      },
    });
  const picker = (container: HTMLElement) =>
    container.querySelector(
      "[aria-label='Model and effort'], [aria-label='Loading model catalog…']",
    );
  for (const [modelSelection, prop, expected] of [
    // End users only see the picker on an explicit offer.
    [undefined, undefined, false],
    [true, undefined, true],
    [false, undefined, false],
    [false, true, true],
    [undefined, true, true],
    [true, false, false],
  ] as const) {
    const view = await renderComponent(
      <SessionConversation
        sessionId={SESSION_ID}
        client={clientWith(modelSelection)}
        workspaceId={WORKSPACE_ID}
        modelPickerProps={{
          messages: { label: "Model and effort" },
          groupPresentation: { opengeni_credits: { label: "Host models" } },
        }}
        {...(prop === undefined ? {} : { modelPicker: prop })}
      />,
    );
    try {
      await flush(150);
      expect(picker(view.container) !== null).toBe(expected);
    } finally {
      await view.unmount();
    }
  }
});

test("the complete conversation forwards only picker appearance without replacing policy callbacks", async () => {
  let modelMutations = 0;
  const client = fakeClient({
    getSession: async () => ({ id: SESSION_ID, status: "idle" }) as never,
    getQueue: async () =>
      ({ version: 1, effectiveControl: null, items: [], pendingInputs: [] }) as never,
    getWorkspaceModelCatalog: async () => ({ models: [] }) as never,
    listHumanInputRequests: async () => [],
    streamEvents: async function* (_workspace, _session, options) {
      await new Promise<void>((resolve) =>
        options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
      );
      yield* [];
    },
  });
  for (const customized of [false, true]) {
    // Extra JS properties must not take over the conversation's policy wiring.
    const appearance = {
      groupPresentation: {
        opengeni_credits: { label: "Host models", icon: <svg data-testid="host-model-mark" /> },
      },
      messages: { label: "Choose a model" },
      model: "untrusted/model",
      onModelChange: () => {
        modelMutations++;
      },
    };
    const view = await renderComponent(
      <SessionConversation
        sessionId={SESSION_ID}
        client={client}
        workspaceId={WORKSPACE_ID}
        modelPicker
        {...(customized ? { modelPickerProps: appearance } : {})}
      />,
    );
    try {
      await flush(150);
      const trigger = view.container.querySelector(
        `button[aria-label="${customized ? "Choose a model" : "Model and effort"}"]`,
      )!;
      expect(trigger).not.toBeNull();
      expect(trigger.textContent).toContain("Model X");
      expect(trigger.textContent).not.toContain("untrusted/model");
      expect(
        trigger.querySelector(
          customized
            ? '[aria-label="Host models"] [data-testid="host-model-mark"]'
            : '[aria-label="Models"] .lucide-sparkles',
        ),
      ).not.toBeNull();
      expect(modelMutations).toBe(0);
    } finally {
      await view.unmount();
    }
  }
});

test("host levels replace the full picker, and no levels keep it", async () => {
  const client = fakeClient({
    getSession: async () => ({ id: SESSION_ID, status: "idle" }) as never,
    getQueue: async () =>
      ({ version: 1, effectiveControl: null, items: [], pendingInputs: [] }) as never,
    getWorkspaceModelCatalog: async () => ({ models: LEVEL_MODELS }) as never,
    listHumanInputRequests: async () => [],
    streamEvents: async function* (_workspace, _session, options) {
      await new Promise<void>((resolve) =>
        options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
      );
      yield* [];
    },
  });
  for (const levels of [LEVELS, [], undefined]) {
    const view = await renderComponent(
      <SessionConversation
        sessionId={SESSION_ID}
        client={client}
        workspaceId={WORKSPACE_ID}
        modelPicker
        modelPickerProps={{ messages: { label: "Model and effort" }, levels }}
      />,
    );
    try {
      await flush(150);
      const slider = view.container.querySelector("[role='slider'][aria-label='Thinking level']");
      const full = view.container.querySelector("button[aria-label='Model and effort']");
      if (levels?.length) {
        expect(slider).not.toBeNull();
        expect(full).toBeNull();
        // The chat runs a model outside the levels: it keeps it and says so.
        expect(slider!.getAttribute("aria-valuetext")).toContain("Model X");
      } else {
        expect(slider).toBeNull();
        expect(full).not.toBeNull();
      }
    } finally {
      await view.unmount();
    }
  }
});

test("live voice is opt-in and needs an available voice model", async () => {
  // Loading the actual voice boundary settles through React's native scheduler,
  // not the logical clock used by the conversation's polling tests.
  jest.useRealTimers();
  const base = fakeClient({});
  const voiceModel = {
    id: "opengeni-azure/gpt-live-1",
    label: "GPT Live 1",
    provider: "OpenGeni",
    description: "Realtime voice with session delegation",
    available: true,
    unavailableReason: null,
    recommended: true,
  } as const;
  const effectiveControl = {
    state: "active",
    controlVersion: 0,
    controlEtag: "active-0",
    directState: "active",
    primaryBlocker: null,
    additionalBlockerCount: 0,
    blockers: [],
    resumeOptions: [],
    override: null,
    settlement: null,
  };
  const scenario = (input: {
    realtimeVoice?: boolean;
    models?: Array<typeof voiceModel | Record<string, unknown>> | null;
  }) => {
    let catalogReads = 0;
    const client = fakeClient({
      getClientConfig: async () =>
        ({
          ...(await base.getClientConfig()),
          ...(input.realtimeVoice === undefined ? {} : { realtimeVoice: input.realtimeVoice }),
        }) as never,
      getSession: async () => ({ id: SESSION_ID, status: "idle", effectiveControl }) as never,
      getQueue: async () =>
        ({ version: 1, effectiveControl, items: [], pendingInputs: [] }) as never,
      listHumanInputRequests: async () => [],
      streamEvents: async function* (
        _workspace: string,
        _session: string,
        options?: { signal?: AbortSignal },
      ) {
        await new Promise<void>((resolve) =>
          options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
        );
        yield* [];
      },
      ...(input.models === null
        ? {}
        : {
            getWorkspaceRealtimeModelCatalog: async () => {
              catalogReads++;
              return { models: input.models ?? [voiceModel] } as never;
            },
          }),
    } as never);
    return { client, reads: () => catalogReads };
  };
  const voiceButton = (container: HTMLElement) =>
    container.querySelector(
      "[data-og-conversation-composer] [data-testid='realtime-primary-action']",
    );
  for (const [label, input, prop, shown, read] of [
    // Opt-in: a call spends credits and prompts for the microphone.
    ["off by default", {}, undefined, false, false],
    ["host prop on", {}, true, true, true],
    ["proxy offers voice", { realtimeVoice: true }, undefined, true, true],
    ["proxy turned voice off", { realtimeVoice: false }, undefined, false, false],
    ["proxy off beats host prop", { realtimeVoice: false }, true, false, false],
    ["host prop off beats proxy offer", { realtimeVoice: true }, false, false, false],
    [
      "only unavailable models",
      { models: [{ ...voiceModel, available: false, unavailableReason: "Add credits" }] },
      true,
      false,
      true,
    ],
    ["client without voice", { models: null }, true, false, false],
  ] as const) {
    const { client, reads } = scenario(input as never);
    const view = await renderComponent(
      <SessionConversation
        sessionId={SESSION_ID}
        client={client}
        workspaceId={WORKSPACE_ID}
        {...(prop === undefined ? {} : { realtimeVoice: prop })}
      />,
    );
    try {
      if (shown) {
        await waitFor(() => voiceButton(view.container) !== null, `${label}: voice button`);
        expect(voiceButton(view.container)!.getAttribute("aria-label")).toBe("Start voice");
      } else {
        await flush(200);
        expect(voiceButton(view.container)).toBeNull();
      }
      expect(reads() > 0).toBe(read);
    } finally {
      await view.unmount();
    }
  }
});

test("the embedded working indicator uses neutral copy unless the host overrides it", async () => {
  const turnId = "44444444-4444-4444-8444-444444444444";
  const startedAt = new Date().toISOString();
  const event = (sequence: number, type: string, payload: Record<string, unknown> = {}) => ({
    id: `55555555-5555-4555-8555-${String(sequence).padStart(12, "0")}`,
    workspaceId: WORKSPACE_ID,
    sessionId: SESSION_ID,
    sequence,
    type,
    turnId,
    occurredAt: startedAt,
    payload,
  });
  const client = fakeClient({
    getSession: async () => ({ id: SESSION_ID, status: "running" }) as never,
    getQueue: async () => ({ items: [], pendingInputs: [] }) as never,
    listHumanInputRequests: async () => [],
    streamEvents: async function* () {},
    listEvents: async () =>
      [
        event(1, "user.message", { text: "Hi" }),
        event(2, "turn.queued", { turnId }),
        event(3, "turn.started"),
      ] as never,
  });
  const phrase = (container: HTMLElement) =>
    container.querySelector(".og-genie-phrase")?.textContent ?? null;
  for (const [genieLoading, expected] of [
    [undefined, "Thinking…"],
    [{ phrases: [] }, "Thinking…"],
    [{ phrases: ["Un instant…"] }, "Un instant…"],
  ] as const) {
    const view = await renderComponent(
      <SessionConversation
        sessionId={SESSION_ID}
        client={client}
        workspaceId={WORKSPACE_ID}
        modelPicker={false}
        {...(genieLoading ? { genieLoading } : {})}
      />,
    );
    try {
      await waitFor(() => phrase(view.container) !== null, "working indicator");
      expect(phrase(view.container)).toBe(expected);
    } finally {
      await view.unmount();
    }
  }
});
