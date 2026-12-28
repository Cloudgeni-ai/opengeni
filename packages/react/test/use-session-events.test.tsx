import { describe, expect, jest, test } from "bun:test";
import type {
  GetSessionOptions,
  SessionEvent,
  SessionEventPayloadMode,
  SessionQueueSnapshot,
} from "@opengeni/sdk";
import { actRun, registerDom, renderHook, flush } from "./render-hook";
import { fakeClient, fakeTurn, SESSION_ID, WORKSPACE_ID } from "./fake-client";
import {
  SESSION_EVENT_BROWSER_MAX_BYTES,
  SESSION_EVENT_BROWSER_MAX_COUNT,
  SESSION_EVENT_BROWSER_PENDING_MAX_BYTES,
  SESSION_EVENT_BROWSER_PENDING_MAX_COUNT,
  boundBrowserSessionEventWindow,
  appendBrowserSessionEventWindow,
} from "../src/hooks/use-session-events/browser-window";
import { type UseSessionEventsResult } from "../src/hooks/use-session-events/types";
import { useSessionEvents } from "../src/hooks/use-session-events";
import { buildTimeline, type TimelineItem } from "../src/timeline";
import { timelineQuestionPlacement } from "../src/timeline/projection/human-input";
import { TIMELINE_TURN_ANCHOR_EVENT_TYPES } from "../src/hooks/latest-question";
import {
  OpenGeniApiError,
  SESSION_EVENT_COMPAT_EXCLUDED_STEP_TYPES,
  SESSION_EVENT_TYPES,
  streamSessionEvents,
  type SessionEventStreamTransport,
} from "@opengeni/sdk";
import {
  invokeOlderHistoryLoaderWithReceiptCapture,
  type OlderHistoryLoadReceipt,
} from "../src/older-history";
import { createOpenGeniText } from "../src/messages/runtime";

const englishText = createOpenGeniText();

registerDom();

const SECOND_SESSION_ID = "33333333-3333-4333-8333-333333333333";
// First paint stays inside the server's single-query page; scroll and
// catch-up pages are larger.
const SESSION_FIRST_WINDOW_PAGE_SIZE = 32;
const SESSION_FIRST_WINDOW_BOUNDARY_PAGE_SIZE = 255;
const SESSION_HISTORY_PAGE_SIZE = 1000;
// Windowed history reads the conversation; a turn's steps load when opened.
// These fakes have no listEventPage, so they cannot see the server announce
// its conversation filter: tool calls are read and dropped by the reader.
const CONVERSATION_READ = {
  excludeTypes: [...SESSION_EVENT_COMPAT_EXCLUDED_STEP_TYPES],
  presentedToolCalls: "include",
} as const;

function event(
  sequence: number,
  type: SessionEvent["type"] = "user.message",
  payload: unknown = {
    text: `m-${sequence}`,
    routing: "accepted_for_execution",
  },
): SessionEvent {
  const coalescedUntil = Number(
    payload && typeof payload === "object"
      ? (payload as Record<string, unknown>).coalescedUntil
      : Number.NaN,
  );
  return {
    id: `evt-${sequence}`,
    workspaceId: WORKSPACE_ID,
    sessionId: SESSION_ID,
    sequence,
    ...(Number.isSafeInteger(coalescedUntil) && coalescedUntil >= sequence
      ? { coveredThrough: coalescedUntil }
      : {}),
    type,
    payload,
    occurredAt: new Date(1_750_000_000_000 + sequence).toISOString(),
    clientEventId: null,
    turnId: null,
  };
}

type ListOptions = {
  includeTypes?: string[];
  after?: number;
  before?: number;
  limit?: number;
  compact?: boolean;
  direction?: "after" | "before";
  payloadMode?: SessionEventPayloadMode;
  mode?: "forensic" | "monitoring";
};

function listPage(store: SessionEvent[], options: ListOptions = {}): SessionEvent[] {
  const after = options.after ?? 0;
  const limit = options.limit ?? 500;
  let candidates = store.filter((item) => item.sequence > after);
  if (options.includeTypes)
    candidates = candidates.filter((item) => options.includeTypes!.includes(item.type));
  if (options.before !== undefined) {
    const before = options.before;
    candidates = candidates.filter((item) => item.sequence < before);
    return options.direction === "after" ? candidates.slice(0, limit) : candidates.slice(-limit);
  }
  return options.direction === "before" ? candidates.slice(-limit) : candidates.slice(0, limit);
}

function scriptedClient(input: {
  store: SessionEvent[];
  streamEvents?: SessionEvent[];
  listEvents?: (options: ListOptions) => Promise<SessionEvent[]>;
  getQueue?: () => Promise<SessionQueueSnapshot>;
}) {
  const listCalls: ListOptions[] = [];
  const streamCalls: number[] = [];
  const client = fakeClient({
    getQueue: input.getQueue ?? (async () => ({ items: [] }) as unknown as SessionQueueSnapshot),
    listEvents: async (_workspaceId, _sessionId, options = {}) => {
      listCalls.push(options);
      return input.listEvents ? await input.listEvents(options) : listPage(input.store, options);
    },
    streamEvents: (_workspaceId, _sessionId, options = {}) => {
      const after = options.after ?? 0;
      streamCalls.push(after);
      const streamed = input.streamEvents ?? [];
      return (async function* () {
        for (const item of streamed) {
          if (options.signal?.aborted) {
            return;
          }
          if (item.sequence > after) yield item;
        }
      })();
    },
  });
  return { client, listCalls, streamCalls };
}

describe("useSessionEvents", () => {
  for (const target of ["sequence", "latest", "oldest"] as const) {
    test(`Latest question cancelled by ${target} while importing does not start a lookup`, async () => {
      const { client, listCalls } = scriptedClient({
        store: Array.from({ length: 2000 }, (_, index) => event(index + 1)),
      });
      const hook = await renderHook(
        () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
        undefined,
      );
      try {
        await flush(20);
        expect(listCalls.some((call) => call.includeTypes)).toBe(false);
        const onQueuedQuestion = jest.fn();
        await actRun(async () => {
          const lookup = hook.result.current.jumpToLatestQuestion({ onQueuedQuestion });
          // No await: supersede while even a cached dynamic import is pending.
          const navigation =
            target === "sequence"
              ? hook.result.current.jumpToSequence(1)
              : target === "latest"
                ? hook.result.current.jumpToLatest()
                : hook.result.current.loadOldest();
          expect(await lookup).toBeNull();
          await navigation;
        });
        expect(listCalls.some((call) => call.includeTypes)).toBe(false);
        expect(onQueuedQuestion).not.toHaveBeenCalled();
        // Cancellation does not poison the optional resolver for a later click.
        await actRun(async () =>
          expect(await hook.result.current.jumpToLatestQuestion()).toBe(2000),
        );
      } finally {
        await hook.unmount();
      }
    });
  }

  test("navigation evidence includes every registry type accepted by canonical queued-turn projection", () => {
    const question = event(1, "user.message", { text: "queued" });
    const queued = {
      ...event(2, "turn.queued", { triggerEventId: question.id, turnId: "turn" }),
      turnId: "turn",
    };
    const expected = SESSION_EVENT_TYPES.filter((type) => {
      const placement = timelineQuestionPlacement(question, [
        queued,
        { ...event(3, type, {}), turnId: "turn" },
      ]);
      return placement.kind === "visible" && placement.sequence === 3;
    });
    expect(expected).toContain("agent.toolCall.created");
    expect(expected).toContain("turn.capacity_waiting");
    expect(expected.every((type) => TIMELINE_TURN_ANCHOR_EVENT_TYPES.includes(type))).toBe(true);
    expect(TIMELINE_TURN_ANCHOR_EVENT_TYPES.length).toBeLessThanOrEqual(100);
  });

  for (const executionType of [
    "agent.toolCall.created",
    "agent.toolCall.output",
    "agent.message.delta",
    "sandbox.operation.started",
    "turn.startup.phase.started",
    "rig.setup.started",
    "turn.recovery.requested",
    "turn.capacity_waiting",
    "codex.capacity.waiting",
    "turn.completed",
  ] as const) {
    test(`Latest question uses canonical ${executionType} fallback without turn.started`, async () => {
      const store = [
        event(1, "user.message", { text: "Legacy queued prompt" }),
        { ...event(2, "turn.queued", { triggerEventId: "evt-1", turnId: "turn" }), turnId: "turn" },
        {
          ...event(3, executionType, {
            id: "tool",
            name: "exec_command",
            arguments: {},
            text: "Running",
            output: "Done",
          }),
          turnId: "turn",
        },
      ];
      expect(
        buildTimeline(englishText, store).some(
          (item) => item.kind === "user-message" && item.id === "evt-1",
        ),
      ).toBe(true);
      const { client, listCalls } = scriptedClient({ store });
      const hook = await renderHook(
        () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
        undefined,
      );
      try {
        await flush(20);
        await actRun(async () => expect(await hook.result.current.jumpToLatestQuestion()).toBe(1));
        expect(
          hook.result.current.timeline.some(
            (item) => item.kind === "user-message" && item.id === "evt-1",
          ),
        ).toBe(true);
        expect(
          listCalls.some((call) => call.compact && call.includeTypes?.includes(executionType)),
        ).toBe(true);
      } finally {
        await hook.unmount();
      }
    });
  }

  for (const target of ["sequence", "latest"] as const) {
    test(`queued callback guard revokes focus permission during host refresh when navigating to ${target}`, async () => {
      const turn = fakeTurn({ triggerEventId: "evt-2" });
      let release!: () => void;
      const refresh = new Promise<void>((resolve) => {
        release = resolve;
      });
      const { client } = scriptedClient({
        store: [event(1), event(2)],
        getQueue: async () => ({ items: [turn] }) as unknown as SessionQueueSnapshot,
      });
      const hook = await renderHook(
        () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
        undefined,
      );
      try {
        await flush(20);
        let focus = false;
        let navigation: { isCurrent: () => boolean } | undefined;
        const lookup = hook.result.current.jumpToLatestQuestion({
          onQueuedQuestion: async (_turn, guard) => {
            navigation = guard;
            await refresh;
            if (guard.isCurrent()) focus = true;
          },
        });
        await flush(20);
        expect(navigation?.isCurrent()).toBe(true);
        await actRun(async () => {
          if (target === "sequence") await hook.result.current.jumpToSequence(1);
          else await hook.result.current.jumpToLatest();
        });
        expect(navigation?.isCurrent()).toBe(false);
        release();
        await actRun(async () => expect(await lookup).toBeNull());
        expect(focus).toBe(false);
      } finally {
        release();
        await hook.unmount();
      }
    });
  }

  test("canonical evidence paging advances through compact delta coverage", async () => {
    const store = [
      event(1, "user.message", { text: "queued" }),
      { ...event(2, "turn.queued", { triggerEventId: "evt-1", turnId: "turn" }), turnId: "turn" },
      {
        ...event(3, "agent.reasoning.delta", { text: "Other turn", coalescedUntil: 9000 }),
        turnId: "other",
      },
      {
        ...event(9001, "agent.toolCall.created", {
          id: "tool",
          name: "exec_command",
          arguments: {},
        }),
        turnId: "turn",
      },
    ];
    const { client, listCalls } = scriptedClient({
      store,
      listEvents: async (options) =>
        options.includeTypes?.includes("turn.queued")
          ? listPage(store, { ...options, limit: 1 })
          : listPage(store, options),
    });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    try {
      await flush(20);
      await actRun(async () => expect(await hook.result.current.jumpToLatestQuestion()).toBe(1));
      expect(
        listCalls
          .filter((call) => call.includeTypes?.includes("turn.queued"))
          .map((call) => call.after),
      ).toEqual([1, 2, 9000]);
    } finally {
      await hook.unmount();
    }
  });

  test("Latest question resolves durable newest user input beyond both old and live-tail windows", async () => {
    const store = Array.from({ length: 12000 }, (_, index) => {
      const sequence = index + 1;
      return sequence === 1 || sequence === 3000 || sequence === 9000
        ? event(sequence)
        : event(sequence, "agent.reasoning.delta", {
            text: "Thinking",
            itemId: `reason-${sequence}`,
          });
    });
    const { client, listCalls } = scriptedClient({ store });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    try {
      await flush(30);
      expect(hook.result.current.events.some((item) => item.sequence === 9000)).toBe(false);
      await actRun(async () => expect(await hook.result.current.jumpToSequence(3000)).toBe(true));
      await flush(20);
      expect(hook.result.current.hasNewer).toBe(true);
      const reads = listCalls.length;
      await actRun(async () => expect(await hook.result.current.jumpToLatestQuestion()).toBe(9000));
      await flush(20);
      expect(listCalls.slice(reads)).toEqual([
        {
          direction: "before",
          includeTypes: ["user.message"],
          limit: 1,
          payloadMode: "full",
          mode: "forensic",
        },
        { ...CONVERSATION_READ, before: 9001, limit: 128, compact: true, payloadMode: "full" },
        {
          ...CONVERSATION_READ,
          after: 9000,
          limit: 128,
          compact: true,
          direction: "after",
          payloadMode: "full",
        },
      ]);
      expect(hook.result.current.events.some((item) => item.sequence === 9000)).toBe(true);
      expect(hook.result.current.events.length).toBeLessThanOrEqual(256);
    } finally {
      await hook.unmount();
    }
  });

  test("Latest question already loaded needs only one lookup; empty sessions have no target", async () => {
    const { client, listCalls } = scriptedClient({ store: [event(1), event(2)] });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    try {
      await flush(20);
      const reads = listCalls.length;
      await actRun(async () => expect(await hook.result.current.jumpToLatestQuestion()).toBe(2));
      expect(listCalls.length - reads).toBe(1);
    } finally {
      await hook.unmount();
    }
    const empty = scriptedClient({ store: [] });
    const emptyHook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client: empty.client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    try {
      await flush(20);
      await actRun(async () =>
        expect(await emptyHook.result.current.jumpToLatestQuestion()).toBeNull(),
      );
    } finally {
      await emptyHook.unmount();
    }
  });

  test("Latest question pages past legacy worker completions without scanning activity", async () => {
    const worker = (sequence: number) =>
      event(sequence, "user.message", {
        text: "Worker finished",
        childCompletion: { childSessionId: SECOND_SESSION_ID, status: "idle" },
      });
    const store = [event(1), event(2), ...Array.from({ length: 130 }, (_, i) => worker(i + 3))];
    const { client, listCalls } = scriptedClient({ store });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    try {
      await flush(20);
      const reads = listCalls.length;
      await actRun(async () => expect(await hook.result.current.jumpToLatestQuestion()).toBe(2));
      expect(listCalls.slice(reads).map(({ before, limit }) => ({ before, limit }))).toEqual([
        { before: undefined, limit: 1 },
        { before: 132, limit: 64 },
        { before: 68, limit: 64 },
        { before: 4, limit: 64 },
        // The actual question is older than the opening window; fetch a
        // context window around it only after the filtered lookup finds it.
        { before: 3, limit: 128 },
        { before: undefined, limit: 128 },
      ]);
      expect(
        listCalls
          .slice(reads, reads + 4)
          .every((call) => call.mode === "forensic" && call.includeTypes?.[0] === "user.message"),
      ).toBe(true);
      expect(hook.result.current.events.some((item) => item.sequence === 2)).toBe(true);
    } finally {
      await hook.unmount();
    }
  });

  test("Latest question retains malformed legacy payloads as ordinary visible messages", async () => {
    const { client } = scriptedClient({
      store: [
        event(1),
        event(2, "user.message", {
          text: "Still readable",
          childCompletion: { childSessionId: SECOND_SESSION_ID },
        }),
      ],
    });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    try {
      await flush(20);
      await actRun(async () => expect(await hook.result.current.jumpToLatestQuestion()).toBe(2));
    } finally {
      await hook.unmount();
    }
  });

  test("Latest question directs pending human input to the queue, not an invisible sequence", async () => {
    const turn = fakeTurn({ triggerEventId: "evt-2" });
    const { client } = scriptedClient({
      getQueue: async () => ({ items: [turn] }) as unknown as SessionQueueSnapshot,
      store: [
        event(1),
        event(2, "user.message", {
          text: "Newest human request",
          routing: "queued_for_execution",
        }),
      ],
    });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    try {
      await flush(20);
      expect(
        hook.result.current.timeline.filter((item) => item.kind === "user-message"),
      ).toHaveLength(1);
      await actRun(async () => {
        await expect(hook.result.current.jumpToLatestQuestion()).rejects.toMatchObject({
          name: "LatestQuestionQueuedError",
        });
      });
      const focused: string[] = [];
      await actRun(async () =>
        expect(
          await hook.result.current.jumpToLatestQuestion({
            onQueuedQuestion: (queued) => {
              focused.push(queued.id);
            },
          }),
        ).toBeNull(),
      );
      expect(focused).toEqual([turn.id]);
    } finally {
      await hook.unmount();
    }
  });

  test("a queue claim during host focus resolves the actual started question rather than a vanished queue row", async () => {
    const turn = fakeTurn({ triggerEventId: "evt-2" });
    let pending = true;
    const store = [
      event(1),
      event(2, "user.message", { text: "Claimed during focus", routing: "queued_for_execution" }),
      {
        ...event(3, "turn.queued", { triggerEventId: turn.triggerEventId, turnId: turn.id }),
        turnId: turn.id,
      },
    ];
    const { client } = scriptedClient({
      store,
      getQueue: async () => ({ items: pending ? [turn] : [] }) as unknown as SessionQueueSnapshot,
    });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    try {
      await flush(20);
      await actRun(async () =>
        expect(
          await hook.result.current.jumpToLatestQuestion({
            onQueuedQuestion: () => {
              pending = false;
              store.push({
                ...event(4, "turn.started", { triggerEventId: turn.triggerEventId }),
                turnId: turn.id,
              });
            },
          }),
        ).toBe(2),
      );
      await flush(20);
      expect(
        hook.result.current.timeline.some(
          (item) => item.kind === "user-message" && item.id === "evt-2",
        ),
      ).toBe(true);
    } finally {
      await hook.unmount();
    }
  });

  test("unstarted admission missing from the queue is retryable, never replaced with an older human question", async () => {
    const { client } = scriptedClient({
      store: [
        event(1),
        event(2, "user.message", { text: "Admission in flight", routing: "queued_for_execution" }),
      ],
    });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    try {
      await flush(20);
      await actRun(async () => {
        await expect(hook.result.current.jumpToLatestQuestion()).rejects.toThrow(
          "changing queue state",
        );
      });
      expect(
        hook.result.current.timeline
          .filter((item) => item.kind === "user-message")
          .map((item) => item.id),
      ).toEqual(["evt-1"]);
    } finally {
      await hook.unmount();
    }
  });

  for (const routing of [undefined, "queued_for_execution"]) {
    test(`Latest question restores a distant started queued prompt at its turn boundary (${routing ?? "legacy"})`, async () => {
      const question = event(2, "user.message", {
        text: "Started queued request",
        ...(routing ? { routing } : {}),
      });
      const turnId = "queued-turn";
      const store = [
        event(1),
        question,
        { ...event(3, "turn.queued", { triggerEventId: question.id, turnId }), turnId },
        ...Array.from({ length: 1197 }, (_, index) =>
          event(index + 4, "agent.reasoning.delta", { text: "unrelated", itemId: "old" }),
        ),
        { ...event(1201, "turn.started", { triggerEventId: question.id }), turnId },
        {
          ...event(1202, "agent.message.completed", { text: "Response", messageId: "answer" }),
          turnId,
        },
      ];
      const { client, listCalls } = scriptedClient({ store });
      const hook = await renderHook(
        () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
        undefined,
      );
      try {
        await flush(20);
        await actRun(async () => {
          await hook.result.current.jumpToSequence(1);
        });
        await actRun(async () => expect(await hook.result.current.jumpToLatestQuestion()).toBe(2));
        await flush(20);
        expect(hook.result.current.events.some((item) => item.id === question.id)).toBe(false);
        expect(hook.result.current.events.some((item) => item.sequence === 1201)).toBe(true);
        expect(hook.result.current.events.length).toBeLessThanOrEqual(256);
        const projected = hook.result.current.timeline.find(
          (item) => item.kind === "user-message" && item.id === question.id,
        );
        expect(projected).toBeDefined();
        expect(projected?.sourceEvents?.some((source) => source.sequence === 2)).toBe(true);
        expect(listCalls.some((call) => call.includeTypes?.includes("turn.started"))).toBe(true);
      } finally {
        await hook.unmount();
      }
    });
  }

  for (const withdrawal of ["delete", "edit", "cancel"] as const) {
    test(`Latest question skips ${withdrawal} before start and finds the previous durable question outside loaded history`, async () => {
      const turnId = "withdrawn-turn";
      const store = [
        event(1),
        event(2),
        event(3, "user.message", { text: "Withdrawn", routing: "queued_for_execution" }),
        { ...event(4, "turn.queued", { triggerEventId: "evt-3", turnId }), turnId },
        {
          ...event(5, withdrawal === "cancel" ? "turn.cancelled" : "session.queue.changed", {
            operation: withdrawal,
            turnId,
          }),
          turnId,
        },
        ...Array.from({ length: 2000 }, (_, index) =>
          event(index + 6, "agent.reasoning.delta", { text: "thinking", itemId: "old" }),
        ),
      ];
      const { client } = scriptedClient({ store });
      const hook = await renderHook(
        () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
        undefined,
      );
      try {
        await flush(20);
        expect(hook.result.current.events.some((item) => item.sequence === 2)).toBe(false);
        await actRun(async () => expect(await hook.result.current.jumpToLatestQuestion()).toBe(2));
        await flush(20);
        expect(
          hook.result.current.timeline.some(
            (item) => item.kind === "user-message" && item.id === "evt-2",
          ),
        ).toBe(true);
        expect(
          hook.result.current.timeline.some(
            (item) => item.kind === "user-message" && item.id === "evt-3",
          ),
        ).toBe(false);
      } finally {
        await hook.unmount();
      }
    });
  }

  test("a delayed queue lookup cannot focus a prompt after explicit history navigation", async () => {
    let release!: (snapshot: SessionQueueSnapshot) => void;
    const pending = new Promise<SessionQueueSnapshot>((resolve) => {
      release = resolve;
    });
    const { client } = scriptedClient({ store: [event(1), event(2)], getQueue: () => pending });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    try {
      await flush(20);
      let focused = false;
      const lookup = hook.result.current.jumpToLatestQuestion({
        onQueuedQuestion: () => {
          focused = true;
        },
      });
      await flush(10);
      await actRun(async () => {
        await hook.result.current.jumpToSequence(1);
      });
      release({ items: [fakeTurn({ triggerEventId: "evt-2" })] } as SessionQueueSnapshot);
      await actRun(async () => expect(await lookup).toBeNull());
      expect(focused).toBe(false);
    } finally {
      await hook.unmount();
    }
  });

  test("a stale Latest question lookup cannot replace a newer explicit history target", async () => {
    let release!: (events: SessionEvent[]) => void;
    const pending = new Promise<SessionEvent[]>((resolve) => {
      release = resolve;
    });
    const store = Array.from({ length: 2000 }, (_, index) => event(index + 1));
    const { client } = scriptedClient({
      store,
      listEvents: (options) =>
        options.includeTypes ? pending : Promise.resolve(listPage(store, options)),
    });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    try {
      await flush(20);
      const lookup = hook.result.current.jumpToLatestQuestion();
      await flush(20);
      await actRun(async () => expect(await hook.result.current.jumpToSequence(100)).toBe(true));
      release([event(2000)]);
      await actRun(async () => expect(await lookup).toBeNull());
      expect(hook.result.current.events.some((item) => item.sequence === 100)).toBe(true);
      expect(hook.result.current.events.some((item) => item.sequence === 2000)).toBe(false);
    } finally {
      await hook.unmount();
    }
  });

  test("an exact target supersedes the initial tail even when the client ignores abort", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const store = Array.from({ length: 3000 }, (_, i) => event(i + 1));
    const { client } = scriptedClient({
      store,
      listEvents: async (options) => {
        if (options.before === Number.MAX_SAFE_INTEGER) await gate;
        return listPage(store, options);
      },
    });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    expect(hook.result.current.initialLoading).toBe(true);
    expect(hook.result.current.initialHistoryReady).toBe(false);
    await actRun(async () => expect(await hook.result.current.jumpToSequence(50)).toBe(true));
    release();
    await flush(30);
    expect(hook.result.current.events.some((item) => item.sequence === 50)).toBe(true);
    expect(hook.result.current.events.at(-1)?.sequence).toBeLessThan(3000);
    expect(hook.result.current.initialLoading).toBe(false);
    expect(hook.result.current.initialHistoryReady).toBe(true);
    expect(hook.result.current.loadingTarget).toBe(false);
    await hook.unmount();
  });

  test.each(["resolve", "reject"] as const)(
    "a Latest question lookup cannot %s into a replacement session",
    async (outcome) => {
      let resolve!: (events: SessionEvent[]) => void;
      let reject!: (reason: Error) => void;
      const pending = new Promise<SessionEvent[]>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      const secondEvent = { ...event(2), sessionId: SECOND_SESSION_ID };
      const client = fakeClient({
        listEvents: async (_workspace, sessionId, options) =>
          options?.includeTypes ? pending : sessionId === SESSION_ID ? [event(1)] : [secondEvent],
        streamEvents: async function* () {},
      });
      const hook = await renderHook(
        ({ sessionId }) => useSessionEvents(sessionId, { client, workspaceId: WORKSPACE_ID }),
        { sessionId: SESSION_ID },
      );
      try {
        await flush(20);
        const lookup = hook.result.current.jumpToLatestQuestion();
        // Let the lazy module start its read; this case fences a late network
        // success/failure, separately from cancellation at the import boundary.
        await flush(20);
        await hook.rerender({ sessionId: SECOND_SESSION_ID });
        await flush(20);
        if (outcome === "resolve") resolve([event(1000)]);
        else reject(new Error("old session unavailable"));
        await actRun(async () => expect(await lookup).toBeNull());
        expect(hook.result.current.events).toEqual([secondEvent]);
        expect(hook.result.current.error).toBeNull();
      } finally {
        await hook.unmount();
      }
    },
  );

  test("Latest question propagates current lookup errors and permits retry", async () => {
    const failure = new Error("lookup unavailable");
    let fail = true;
    const { client } = scriptedClient({
      store: [event(1)],
      listEvents: async (options) => {
        if (options.includeTypes && fail) throw failure;
        return [event(1)];
      },
    });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    try {
      await flush(20);
      await actRun(async () =>
        expect(hook.result.current.jumpToLatestQuestion()).rejects.toBe(failure),
      );
      fail = false;
      await actRun(async () => expect(await hook.result.current.jumpToLatestQuestion()).toBe(1));
      expect(hook.result.current.events).toEqual([event(1)]);
    } finally {
      await hook.unmount();
    }
  });

  test("Latest question returns null when its resolved event is missing from exact context", async () => {
    const { client } = scriptedClient({
      store: [event(1)],
      listEvents: async (options) => (options.includeTypes ? [event(9000)] : [event(1)]),
    });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    try {
      await flush(20);
      await actRun(async () => expect(await hook.result.current.jumpToLatestQuestion()).toBeNull());
      expect(hook.result.current.events).toEqual([event(1)]);
    } finally {
      await hook.unmount();
    }
  });

  test("client replacement fences a pending target rejection without a session change", async () => {
    let reject!: (reason: Error) => void;
    const gate = new Promise<SessionEvent[]>((_resolve, rejectPromise) => {
      reject = rejectPromise;
    });
    const store = [event(1000)];
    const first = scriptedClient({
      store,
      listEvents: (options) => (options.limit === 128 ? gate : Promise.resolve(store)),
    });
    const second = scriptedClient({ store });
    const hook = await renderHook(
      ({ client }) => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      { client: first.client },
    );
    await flush(20);
    let stale!: Promise<boolean>;
    await actRun(async () => {
      stale = hook.result.current.jumpToSequence(10);
    });
    await hook.rerender({ client: second.client });
    reject(new Error("old client unauthorized"));
    await actRun(async () => expect(await stale).toBe(false));
    expect(hook.result.current.error).toBeNull();
    expect(hook.result.current.loadingTarget).toBe(false);
    expect(hook.result.current.events).toEqual(store);
    await hook.unmount();
  });

  test("exact far-old targets use two bounded reads and preserve adjacent paging", async () => {
    const store = Array.from({ length: 12_000 }, (_, i) => event(i + 1));
    const { client, listCalls, streamCalls } = scriptedClient({ store });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush(20);
    const reads = listCalls.length;
    const streams = streamCalls.length;
    await actRun(async () => expect(await hook.result.current.jumpToSequence(1000)).toBe(true));
    await flush(20);
    expect(listCalls.slice(reads)).toEqual([
      { ...CONVERSATION_READ, before: 1001, limit: 128, compact: true, payloadMode: "full" },
      {
        ...CONVERSATION_READ,
        after: 1000,
        limit: 128,
        compact: true,
        direction: "after",
        payloadMode: "full",
      },
    ]);
    expect(hook.result.current.events.some((item) => item.sequence === 1000)).toBe(true);
    expect(hook.result.current.events.length).toBeLessThanOrEqual(256);
    expect(hook.result.current.lastSequence).toBe(12_000);
    expect(hook.result.current.hasOlder).toBe(true);
    expect(hook.result.current.hasNewer).toBe(true);
    expect(streamCalls.length).toBe(streams);
    await actRun(() => hook.result.current.loadOlder());
    await actRun(() => hook.result.current.loadNewer());
    const sequences = hook.result.current.events.map((item) => item.sequence);
    expect(new Set(sequences).size).toBe(sequences.length);
    expect(sequences).toEqual([...sequences].sort((a, b) => a - b));
    expect(sequences).toContain(1000);
    await hook.unmount();
  });

  test("rapid target switching ignores stale completion and latest supersedes a target", async () => {
    const store = Array.from({ length: 5000 }, (_, i) => event(i + 1));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { client } = scriptedClient({
      store,
      listEvents: async (options) => {
        if (options.before === 101 || options.after === 100) await gate;
        return listPage(store, options);
      },
    });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush(20);
    let stale!: Promise<boolean>;
    await actRun(async () => {
      stale = hook.result.current.jumpToSequence(100);
    });
    expect(hook.result.current.loadingTarget).toBe(true);
    await actRun(async () => expect(await hook.result.current.jumpToSequence(800)).toBe(true));
    release();
    await actRun(async () => expect(await stale).toBe(false));
    expect(hook.result.current.events.some((item) => item.sequence === 800)).toBe(true);
    expect(hook.result.current.loadingTarget).toBe(false);
    await actRun(async () => {
      stale = hook.result.current.jumpToSequence(100);
      await hook.result.current.jumpToLatest();
      expect(await stale).toBe(false);
    });
    await flush(20);
    expect(hook.result.current.events.at(-1)?.sequence).toBe(5000);
    await hook.unmount();
  });

  test("a pre-aborted signal returns false without disturbing the current view", async () => {
    const store = Array.from({ length: 300 }, (_, i) => event(i + 1));
    const { client, listCalls } = scriptedClient({ store });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush(20);
    const reads = listCalls.length;
    const controller = new AbortController();
    controller.abort();
    await actRun(async () =>
      expect(
        await hook.result.current.jumpToSequence(50, {
          signal: controller.signal,
        }),
      ).toBe(false),
    );
    await flush(10);
    expect(listCalls.length).toBe(reads);
    expect(hook.result.current.loadingTarget).toBe(false);
    expect(hook.result.current.events.at(-1)?.sequence).toBe(300);
    await hook.unmount();
  });

  test("closing Find during the fetch fences the window replacement and settles loadingTarget", async () => {
    const store = Array.from({ length: 3000 }, (_, i) => event(i + 1));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { client } = scriptedClient({
      store,
      listEvents: async (options) => {
        if (options.before === 101 || options.after === 100) await gate;
        return listPage(store, options);
      },
    });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush(20);
    const controller = new AbortController();
    let pending!: Promise<boolean>;
    await actRun(async () => {
      pending = hook.result.current.jumpToSequence(100, { signal: controller.signal });
    });
    expect(hook.result.current.loadingTarget).toBe(true);
    // Find closes while the bounded reads are still in flight.
    controller.abort();
    release();
    await actRun(async () => expect(await pending).toBe(false));
    await flush(20);
    // The fetched window was never published; the live tip is restored.
    expect(hook.result.current.events.some((item) => item.sequence === 100)).toBe(false);
    expect(hook.result.current.loadingTarget).toBe(false);
    expect(hook.result.current.events.at(-1)?.sequence).toBe(3000);
    await hook.unmount();
  });

  test("cancelling a jump whose request never answers returns to live at once", async () => {
    const store = Array.from({ length: 3000 }, (_, i) => event(i + 1));
    const { client, streamCalls } = scriptedClient({
      store,
      listEvents: async (options) => {
        if (options.before === 101 || options.after === 100) await new Promise(() => undefined);
        return listPage(store, options);
      },
    });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush(20);
    const controller = new AbortController();
    let pending!: Promise<boolean>;
    await actRun(async () => {
      pending = hook.result.current.jumpToSequence(100, { signal: controller.signal });
    });
    expect(hook.result.current.loadingTarget).toBe(true);
    const streams = streamCalls.length;
    controller.abort();
    await actRun(async () => expect(await pending).toBe(false));
    await flush(20);
    // The live feed is read again, from the newest message already here.
    expect(streamCalls.length).toBeGreaterThan(streams);
    expect(streamCalls.at(-1)).toBe(3000);
    expect(hook.result.current.loadingTarget).toBe(false);
    expect(hook.result.current.events.at(-1)?.sequence).toBe(3000);
    await hook.unmount();
  });

  test("an aborted target does not disturb a newer navigation that superseded it", async () => {
    const store = Array.from({ length: 5000 }, (_, i) => event(i + 1));
    let releaseFirst!: () => void;
    const gateFirst = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const { client } = scriptedClient({
      store,
      listEvents: async (options) => {
        if (options.before === 101 || options.after === 100) await gateFirst;
        return listPage(store, options);
      },
    });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush(20);
    const controller = new AbortController();
    let stale!: Promise<boolean>;
    await actRun(async () => {
      stale = hook.result.current.jumpToSequence(100, { signal: controller.signal });
    });
    // A newer target supersedes the aborted one; only the newer window applies.
    await actRun(async () => expect(await hook.result.current.jumpToSequence(800)).toBe(true));
    controller.abort();
    releaseFirst();
    await actRun(async () => expect(await stale).toBe(false));
    await flush(20);
    expect(hook.result.current.events.some((item) => item.sequence === 800)).toBe(true);
    expect(hook.result.current.events.some((item) => item.sequence === 100)).toBe(false);
    expect(hook.result.current.loadingTarget).toBe(false);
    await hook.unmount();
  });

  test("a target cannot cross session or client identity and invalid targets do not navigate", async () => {
    const store = Array.from({ length: 3000 }, (_, i) => event(i + 1));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = scriptedClient({
      store,
      listEvents: async (options) => {
        if (options.limit === 128) await gate;
        return listPage(store, options);
      },
    });
    const second = scriptedClient({ store: [event(9000)] });
    const hook = await renderHook(
      ({ client, sessionId }) => useSessionEvents(sessionId, { client, workspaceId: WORKSPACE_ID }),
      { client: first.client, sessionId: SESSION_ID },
    );
    await flush(20);
    for (const invalid of [0, -1, NaN, Infinity, 1.5]) {
      expect(await hook.result.current.jumpToSequence(invalid)).toBe(false);
    }
    let stale!: Promise<boolean>;
    await actRun(async () => {
      stale = hook.result.current.jumpToSequence(10);
    });
    await hook.rerender({ client: second.client, sessionId: SECOND_SESSION_ID });
    release();
    await actRun(async () => expect(await stale).toBe(false));
    await flush(20);
    expect(hook.result.current.events.map((item) => item.sequence)).toEqual([9000]);
    expect(hook.result.current.loadingTarget).toBe(false);
    await hook.unmount();
  });

  test("oversized target stays exact and a missing sequence leaves the window intact", async () => {
    const huge = event(3, "user.message", {
      text: "x".repeat(SESSION_EVENT_BROWSER_MAX_BYTES + 100),
    });
    const store = [event(1), huge, event(4)];
    const { client } = scriptedClient({ store });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush(20);
    await actRun(async () => expect(await hook.result.current.jumpToSequence(3)).toBe(true));
    expect(hook.result.current.events).toEqual([huge]);
    expect(hook.result.current.hasNewer).toBe(true);
    await actRun(async () => expect(await hook.result.current.jumpToSequence(2)).toBe(false));
    expect(hook.result.current.events).toEqual([huge]);
    await hook.unmount();
  });

  test("paginating older history never reopens the live stream and keeps live events exact", async () => {
    const store = Array.from({ length: 4_000 }, (_, i) => event(i + 1));
    const live: SessionEvent[] = [];
    let wakeLive: (() => void) | null = null;
    const push = (item: SessionEvent) => {
      store.push(item);
      live.push(item);
      wakeLive?.();
    };
    let releaseOlder: (() => void) | null = null;
    const streamCalls: number[] = [];
    const streamSignals: AbortSignal[] = [];
    const states: string[] = [];
    const client = fakeClient({
      listEvents: async (_workspaceId, _sessionId, options = {}) => {
        const page = listPage(store, options);
        if (options.before !== undefined && options.before !== Number.MAX_SAFE_INTEGER) {
          await new Promise<void>((resolve) => {
            releaseOlder = resolve;
          });
        }
        return page;
      },
      streamEvents: (_workspaceId, _sessionId, options = {}) => {
        streamCalls.push(options.after ?? 0);
        const signal = options.signal!;
        streamSignals.push(signal);
        let cursor = options.after ?? 0;
        return (async function* () {
          options.onStateChange?.("connecting");
          options.onOpen?.();
          options.onStateChange?.("live");
          while (!signal.aborted) {
            const next = live.find((item) => item.sequence > cursor);
            if (next) {
              cursor = next.sequence;
              yield next;
              continue;
            }
            await new Promise<void>((resolve) => {
              wakeLive = resolve;
              signal.addEventListener("abort", () => resolve(), { once: true });
            });
          }
        })();
      },
    });
    const hook = await renderHook(() => {
      const result = useSessionEvents(SESSION_ID, {
        client,
        workspaceId: WORKSPACE_ID,
      });
      states.push(result.connectionState);
      return result;
    }, undefined);
    await flush(20);
    expect(streamCalls).toEqual([4_000]);
    expect(hook.result.current.connectionState).toBe("live");
    const statesAfterOpen = states.length;

    for (let page = 0; page < 2; page += 1) {
      let receipt!: ReturnType<typeof hook.result.current.loadOlder>;
      await actRun(async () => {
        receipt = hook.result.current.loadOlder();
      });
      await flush(5);
      // A live event lands while the older page is in flight, and another
      // after it is published: both must render once, in order.
      const base = store.length;
      await actRun(async () => push(event(base + 1)));
      await flush(5);
      await actRun(async () => {
        releaseOlder?.();
        await receipt;
      });
      await flush(5);
      await actRun(async () => push(event(base + 2)));
      await flush(20);
      expect(receipt.committed).toBe(true);
    }

    const sequences = hook.result.current.events.map((item) => item.sequence);
    expect(sequences.at(-1)).toBe(4_004);
    expect(sequences[0]).toBeLessThan(4_000 - SESSION_FIRST_WINDOW_PAGE_SIZE + 1);
    for (let index = 1; index < sequences.length; index += 1) {
      expect(sequences[index]).toBe(sequences[index - 1]! + 1);
    }
    expect(streamCalls).toEqual([4_000]);
    expect(streamSignals[0]!.aborted).toBe(false);
    expect(states.slice(statesAfterOpen).every((state) => state === "live")).toBe(true);
    expect(hook.result.current.hasNewer).toBe(false);
    await hook.unmount();
  });

  test("a real SSE reconnect resumes from the last sequence without clearing, duplicating, or skipping rows", async () => {
    const store = Array.from({ length: 1_500 }, (_, i) => event(i + 1));
    const encoder = new TextEncoder();
    const sse = (items: SessionEvent[]) =>
      items
        .map(
          (item) => `id: ${item.sequence}\nevent: ${item.type}\ndata: ${JSON.stringify(item)}\n\n`,
        )
        .join("");
    const opened: number[] = [];
    let pushLive: ((items: SessionEvent[]) => void) | null = null;
    const transport: SessionEventStreamTransport = {
      openStream: async (after, signal) => {
        opened.push(after);
        if (opened.length === 1) {
          // The first connection delivers two rows, then the server drops it.
          const rows = [event(1_501), event(1_502)];
          store.push(...rows);
          let sent = false;
          return new ReadableStream<Uint8Array>({
            pull: (controller) => {
              if (sent) {
                controller.close();
                return;
              }
              sent = true;
              controller.enqueue(encoder.encode(sse(rows)));
            },
          });
        }
        // The replacement replays an overlap (already-seen rows) before new
        // rows, then stays open for live delivery.
        let controllerRef!: ReadableStreamDefaultController<Uint8Array>;
        return new ReadableStream<Uint8Array>({
          start: (controller) => {
            controllerRef = controller;
            controller.enqueue(encoder.encode(sse(store.filter((item) => item.sequence > 1_500))));
            pushLive = (items) => {
              store.push(...items);
              controllerRef.enqueue(encoder.encode(sse(items)));
            };
            signal?.addEventListener(
              "abort",
              () => controllerRef.error(new DOMException("aborted", "AbortError")),
              {
                once: true,
              },
            );
          },
        });
      },
      listEvents: async (after, limit) =>
        store.filter((item) => item.sequence > after).slice(0, limit),
    };
    const client = fakeClient({
      listEvents: async (_workspaceId, _sessionId, options = {}) => listPage(store, options),
      streamEvents: (_workspaceId, _sessionId, options = {}) =>
        streamSessionEvents(transport, {
          ...options,
          reconnectDelayMs: 1,
          maxReconnectDelayMs: 2,
          reconnectJitterRatio: 0,
        }),
    });
    const states: string[] = [];
    const renderedCounts: number[] = [];
    const hook = await renderHook(() => {
      const result = useSessionEvents(SESSION_ID, {
        client,
        workspaceId: WORKSPACE_ID,
      });
      states.push(result.connectionState);
      if (!result.initialLoading) renderedCounts.push(result.events.length);
      return result;
    }, undefined);
    await flush(40);
    expect(opened).toEqual([1_500, 1_502]);
    expect(hook.result.current.connectionState).toBe("live");

    await actRun(async () => pushLive?.([event(1_503), event(1_504)]));
    await flush(20);

    const sequences = hook.result.current.events.map((item) => item.sequence);
    expect(sequences.at(-1)).toBe(1_504);
    for (let index = 1; index < sequences.length; index += 1) {
      expect(sequences[index]).toBe(sequences[index - 1]! + 1);
    }
    expect(hook.result.current.lastSequence).toBe(1_504);
    // Rendered content never shrinks (no clear/flash back to an empty or
    // shorter timeline) across the reconnect.
    for (let index = 1; index < renderedCounts.length; index += 1) {
      expect(renderedCounts[index]!).toBeGreaterThanOrEqual(renderedCounts[index - 1]!);
    }
    expect(renderedCounts.every((count) => count > 0)).toBe(true);
    // The reconnect (opened twice above) never reports a fresh connect or idle.
    const firstLive = states.indexOf("live");
    expect(states.slice(firstLive)).not.toContain("connecting");
    expect(states.slice(firstLive)).not.toContain("idle");
    await hook.unmount();
  });

  test("serviceUpdating follows the maintenance marker on reconnects and clears once live", async () => {
    const store = [event(1)];
    const encoder = new TextEncoder();
    type Step = "maintenance" | "network" | "live";
    const steps: Array<(step: Step) => void> = [];
    const nextStep = () => new Promise<Step>((resolve) => steps.push(resolve));
    let opened = 0;
    const transport: SessionEventStreamTransport = {
      openStream: async (_after, signal) => {
        opened += 1;
        // The first connection is live and then dropped by the server.
        if (opened > 1) {
          const step = await nextStep();
          if (step === "maintenance") {
            throw new OpenGeniApiError(503, JSON.stringify({ error: "maintenance" }));
          }
          if (step === "network") throw new TypeError("Failed to fetch");
        }
        return new ReadableStream<Uint8Array>({
          start: (controller) => {
            controller.enqueue(encoder.encode(": open\n\n"));
            if (opened === 1) controller.close();
            signal?.addEventListener(
              "abort",
              () => controller.error(new DOMException("aborted", "AbortError")),
              { once: true },
            );
          },
        });
      },
      listEvents: async (after, limit) =>
        store.filter((item) => item.sequence > after).slice(0, limit),
    };
    const client = fakeClient({
      listEvents: async (_workspaceId, _sessionId, options = {}) => listPage(store, options),
      streamEvents: (_workspaceId, _sessionId, options = {}) =>
        streamSessionEvents(transport, {
          ...options,
          reconnectDelayMs: 1,
          maxReconnectDelayMs: 2,
          reconnectJitterRatio: 0,
        }),
    });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    const answer = async (step: Step) => {
      for (let waited = 0; steps.length === 0 && waited < 100; waited += 1) await flush(5);
      await actRun(async () => steps.shift()?.(step));
      await flush(20);
    };
    await flush(20);
    expect(hook.result.current.serviceUpdating).toBe(false);
    await answer("maintenance");
    expect(hook.result.current.connectionState).toBe("reconnecting");
    expect(hook.result.current.serviceUpdating).toBe(true);
    // A plain network failure is no longer evidence of an update.
    await answer("network");
    expect(hook.result.current.serviceUpdating).toBe(false);
    await answer("maintenance");
    expect(hook.result.current.serviceUpdating).toBe(true);
    await answer("live");
    expect(hook.result.current.connectionState).toBe("live");
    expect(hook.result.current.serviceUpdating).toBe(false);
    await hook.unmount();
  });

  test("a second older page loads while the first page's live stream stays open", async () => {
    const store = Array.from({ length: 4000 }, (_, i) => event(i + 1));
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let holdNext = false;
    const { client, streamCalls } = scriptedClient({
      store,
      listEvents: async (options) => {
        if (holdNext) await held;
        return listPage(store, options);
      },
    });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush(20);
    const initialStreams = streamCalls.length;
    let second!: ReturnType<typeof hook.result.current.loadOlder>;
    await actRun(async () => {
      await hook.result.current.loadOlder();
      holdNext = true;
      second = hook.result.current.loadOlder();
    });
    await flush(20);
    expect(streamCalls.length).toBe(initialStreams);
    expect(hook.result.current.loadingOlder).toBe(true);
    const previousOldest = hook.result.current.events[0]!.sequence;
    release();
    await actRun(() => second);
    await flush(20);
    expect(second.committed).toBe(true);
    expect(hook.result.current.events[0]!.sequence).toBeLessThan(previousOldest);
    await hook.unmount();
  });

  test("projects authoritative capacity arm and resume statuses from the live stream", async () => {
    let resume: () => void = () => undefined;
    const resumeGate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const client = fakeClient({
      listEvents: async () => [event(1, "session.status.changed", { status: "running" })],
      streamEvents: (_workspaceId, _sessionId, options = {}) =>
        (async function* () {
          options.onOpen?.();
          yield event(2, "session.status.changed", { status: "waiting_capacity" });
          await resumeGate;
          yield event(3, "session.status.changed", { status: "recovering" });
        })(),
    });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush(20);
    expect(hook.result.current.sessionStatus).toBe("waiting_capacity");

    resume();
    await flush(20);
    expect(hook.result.current.sessionStatus).toBe("recovering");

    await hook.unmount();
  });

  test("a failed initial tail request exits the loading gate with an error", async () => {
    const client = fakeClient({
      listEvents: async () => {
        throw new Error("tail unavailable");
      },
    });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush(20);

    expect(hook.result.current.initialLoading).toBe(false);
    expect(hook.result.current.connectionState).toBe("error");
    expect(hook.result.current.error?.message).toBe("tail unavailable");
    expect(hook.result.current.initialHistoryReady).toBe(false);

    await hook.unmount();
  });

  test("an empty successful initial retry clears its stale error and publishes readiness", async () => {
    let release!: (events: SessionEvent[]) => void;
    const retry = new Promise<SessionEvent[]>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const client = fakeClient({
      listEvents: async () => {
        if (++calls === 1) throw new Error("tail unavailable");
        return retry;
      },
      streamEvents: async function* () {},
    });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    try {
      await flush(20);
      expect(hook.result.current.error?.message).toBe("tail unavailable");
      expect(hook.result.current.initialHistoryReady).toBe(false);
      await actRun(() => hook.result.current.jumpToLatest());
      expect(hook.result.current.initialLoading).toBe(true);
      expect(hook.result.current.error).toBeNull();
      expect(hook.result.current.initialHistoryReady).toBe(false);
      release([]);
      await flush(20);
      expect(hook.result.current.events).toEqual([]);
      expect(hook.result.current.initialLoading).toBe(false);
      expect(hook.result.current.initialHistoryReady).toBe(true);
      expect(hook.result.current.error).toBeNull();
    } finally {
      await hook.unmount();
    }
  });

  test("history readiness stays true through an SSE error and a pending later reload", async () => {
    let releaseStream!: () => void;
    const streamGate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    let releaseReload!: (events: SessionEvent[]) => void;
    const reload = new Promise<SessionEvent[]>((resolve) => {
      releaseReload = resolve;
    });
    let calls = 0;
    const client = fakeClient({
      listEvents: async () => (++calls === 1 ? [] : reload),
      streamEvents: async function* () {
        yield* [];
        await streamGate;
        throw new Error("stream unavailable");
      },
    });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    try {
      await flush(20);
      expect(hook.result.current.initialHistoryReady).toBe(true);
      releaseStream();
      await flush(20);
      expect(hook.result.current.error?.message).toBe("stream unavailable");
      expect(hook.result.current.initialHistoryReady).toBe(true);
      await actRun(() => hook.result.current.jumpToLatest());
      expect(hook.result.current.initialHistoryReady).toBe(true);
      expect(hook.result.current.initialLoading).toBe(true);
      releaseReload([]);
      await flush(20);
      expect(hook.result.current.initialHistoryReady).toBe(true);
    } finally {
      await hook.unmount();
    }
  });

  test.each(["resolve", "reject"] as const)(
    "a superseded initial tail cannot %s into a successful retry",
    async (outcome) => {
      let resolve!: (events: SessionEvent[]) => void;
      let reject!: (reason: Error) => void;
      const oldTail = new Promise<SessionEvent[]>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      let calls = 0;
      const client = fakeClient({
        listEvents: async () => (++calls === 1 ? oldTail : []),
        streamEvents: async function* () {},
      });
      const hook = await renderHook(
        () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
        undefined,
      );
      try {
        expect(hook.result.current.initialHistoryReady).toBe(false);
        await actRun(() => hook.result.current.jumpToLatest());
        await flush(20);
        expect(hook.result.current.initialHistoryReady).toBe(true);
        if (outcome === "resolve") resolve([event(99)]);
        else reject(new Error("old tail failed"));
        await flush(20);
        expect(hook.result.current.initialHistoryReady).toBe(true);
        expect(hook.result.current.error).toBeNull();
        expect(hook.result.current.events).toEqual([]);
      } finally {
        await hook.unmount();
      }
    },
  );

  test("new-session renders hide prior readiness and stale retry closures cannot clear its error", async () => {
    const calls: string[] = [];
    const client = fakeClient({
      listEvents: async (_workspace, sessionId) => {
        calls.push(sessionId);
        if (sessionId === SECOND_SESSION_ID) throw new Error("new tail failed");
        return [];
      },
      streamEvents: async function* () {},
    });
    const seen: Array<{ sessionId: string; ready: boolean }> = [];
    const hook = await renderHook(
      ({ sessionId }) => {
        const result = useSessionEvents(sessionId, { client, workspaceId: WORKSPACE_ID });
        seen.push({ sessionId, ready: result.initialHistoryReady });
        return result;
      },
      { sessionId: SESSION_ID },
    );
    try {
      await flush(20);
      expect(hook.result.current.initialHistoryReady).toBe(true);
      const staleRetry = hook.result.current.jumpToLatest;
      await hook.rerender({ sessionId: SECOND_SESSION_ID });
      await flush(20);
      expect(
        seen.filter((row) => row.sessionId === SECOND_SESSION_ID).every((row) => !row.ready),
      ).toBe(true);
      const readCount = calls.length;
      await actRun(() => staleRetry());
      expect(calls).toHaveLength(readCount);
      expect(hook.result.current.error?.message).toBe("new tail failed");
      expect(hook.result.current.initialHistoryReady).toBe(false);
    } finally {
      await hook.unmount();
    }
  });

  test("full replay does not claim a history snapshot completed merely because SSE yielded", async () => {
    const { client } = scriptedClient({ store: [], streamEvents: [event(1)] });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID, replay: "full" }),
      undefined,
    );
    try {
      await flush(20);
      expect(hook.result.current.events).toEqual([event(1)]);
      expect(hook.result.current.initialHistoryReady).toBe(false);
    } finally {
      await hook.unmount();
    }
  });

  test("initial windowed load uses compact tail pages and opens the stream after the newest event", async () => {
    const store = Array.from({ length: 1200 }, (_, index) => event(index + 1));
    const { client, listCalls, streamCalls } = scriptedClient({ store });
    const lengths: number[] = [];
    const hook = await renderHook(() => {
      const result = useSessionEvents(SESSION_ID, {
        client,
        workspaceId: WORKSPACE_ID,
      });
      lengths.push(result.events.length);
      return result;
    }, undefined);
    await flush(20);

    expect(listCalls).toEqual([
      {
        ...CONVERSATION_READ,
        before: Number.MAX_SAFE_INTEGER,
        limit: SESSION_FIRST_WINDOW_PAGE_SIZE,
        compact: true,
        payloadMode: "full",
      },
    ]);
    expect(hook.result.current.events).toHaveLength(SESSION_FIRST_WINDOW_PAGE_SIZE);
    expect(hook.result.current.events[0]?.sequence).toBe(1_169);
    expect(hook.result.current.hasOlder).toBe(true);
    expect(streamCalls).toEqual([1200]);
    expect(lengths.filter((length) => length === SESSION_FIRST_WINDOW_PAGE_SIZE)).toHaveLength(1);

    await hook.unmount();
  });

  test("foreground resume replays tiny gaps, appends missed conversation, and reloads only long backlogs", async () => {
    let visibility: DocumentVisibilityState = "visible";
    const visibilityDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });
    let store = [event(1), event(2)];
    let durableHead = 2;
    let failHeadRead = false;
    let delayedTail: Promise<SessionEvent[]> | null = null;
    let delayedOlder: Promise<void> | null = null;
    const headReadCalls: GetSessionOptions[] = [];
    const listCalls: ListOptions[] = [];
    const streamCalls: number[] = [];
    const client = fakeClient({
      getSession: async (_workspaceId, _sessionId, options = {}) => {
        headReadCalls.push(options);
        if (failHeadRead) throw new TypeError("session head unavailable");
        return { lastSequence: durableHead } as never;
      },
      listEvents: async (_workspaceId, _sessionId, options = {}) => {
        listCalls.push(options);
        if (delayedOlder && options.before === 3_469) {
          const page = listPage(store, options);
          await delayedOlder;
          return page;
        }
        if (delayedTail && options.before === Number.MAX_SAFE_INTEGER) {
          return await delayedTail;
        }
        if (durableHead === 200 && options.after === 4) {
          return [
            event(5, "agent.message.delta", {
              text: "one compact continuation",
              coalescedUntil: 200,
            }),
          ];
        }
        return listPage(store, options);
      },
      streamEvents: (_workspaceId, _sessionId, options = {}) => {
        streamCalls.push(options.after ?? 0);
        return (async function* () {
          options.onOpen?.();
          for (const item of store) {
            if (options.signal?.aborted) return;
            if (item.sequence > (options.after ?? 0) && item.sequence <= durableHead) {
              yield item;
            }
          }
          await new Promise<void>((resolve) => {
            if (options.signal?.aborted) {
              resolve();
              return;
            }
            options.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          yield* [] as SessionEvent[];
        })();
      },
    });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );

    try {
      const suspendAndResume = async () => {
        visibility = "hidden";
        await actRun(() => document.dispatchEvent(new Event("visibilitychange")));
        await actRun(() => jest.advanceTimersByTime(2_000));
        expect(hook.result.current.connectionState).toBe("idle");

        visibility = "visible";
        await actRun(() => document.dispatchEvent(new Event("visibilitychange")));
        await actRun(async () => {
          for (let tick = 0; tick < 200; tick += 1) await Promise.resolve();
          jest.advanceTimersByTime(20);
          for (let tick = 0; tick < 200; tick += 1) await Promise.resolve();
        });
      };

      await flush(20);
      expect(hook.result.current.events.map((item) => item.sequence)).toEqual([1, 2]);
      expect(streamCalls).toEqual([2]);

      jest.useFakeTimers();
      // Two missed durable events are below the direct-replay bound: no
      // history request and no visual reset, just one ordinary SSE catch-up.
      store = Array.from({ length: 4 }, (_, index) => event(index + 1));
      durableHead = 4;
      await suspendAndResume();
      expect(listCalls).toEqual([
        {
          ...CONVERSATION_READ,
          before: Number.MAX_SAFE_INTEGER,
          limit: SESSION_FIRST_WINDOW_PAGE_SIZE,
          compact: true,
          payloadMode: "full",
        },
      ]);
      expect(streamCalls).toEqual([2, 2]);
      expect(hook.result.current.events.map((item) => item.sequence)).toEqual([1, 2, 3, 4]);

      // A larger gap catches up the conversation up to the durable head (the
      // steps written meanwhile are not replayed), appends it to the kept
      // window, and resumes at the head.
      durableHead = 200;
      await suspendAndResume();
      expect(listCalls.at(-1)).toEqual({
        ...CONVERSATION_READ,
        after: 4,
        before: 201,
        limit: SESSION_HISTORY_PAGE_SIZE,
        compact: true,
        direction: "after",
        payloadMode: "full",
      });
      expect(streamCalls).toEqual([2, 2, 200]);
      expect(hook.result.current.events.map((item) => item.sequence)).toEqual([1, 2, 3, 4, 5]);
      expect(hook.result.current.events.at(-1)).toMatchObject({
        sequence: 5,
        coveredThrough: 200,
      });
      expect(hook.result.current.lastSequence).toBe(200);

      // Up to two pages of missed conversation are appended: the reader keeps
      // the history already loaded instead of a replacement tail.
      store = Array.from({ length: 1_400 }, (_, index) => event(index + 1));
      durableHead = 1_400;
      await suspendAndResume();
      expect(listCalls.slice(-2)).toEqual([
        {
          ...CONVERSATION_READ,
          after: 200,
          before: 1_401,
          limit: SESSION_HISTORY_PAGE_SIZE,
          compact: true,
          direction: "after",
          payloadMode: "full",
        },
        {
          ...CONVERSATION_READ,
          after: 1_200,
          before: 1_401,
          limit: SESSION_HISTORY_PAGE_SIZE,
          compact: true,
          direction: "after",
          payloadMode: "full",
        },
      ]);
      expect(streamCalls).toEqual([2, 2, 200, 1_400]);
      expect(hook.result.current.events[0]?.sequence).toBe(1);
      expect(hook.result.current.events.at(-1)?.sequence).toBe(1_400);
      expect(hook.result.current.events).toHaveLength(1_205);

      // A longer backlog reloads one latest tail. Keep enough history behind
      // that tail for the in-flight older-page invalidation check below.
      store = Array.from({ length: 3_500 }, (_, index) => event(index + 1));
      durableHead = 3_500;
      await suspendAndResume();
      expect(listCalls.slice(-3)).toEqual([
        {
          ...CONVERSATION_READ,
          after: 1_400,
          before: 3_501,
          limit: SESSION_HISTORY_PAGE_SIZE,
          compact: true,
          direction: "after",
          payloadMode: "full",
        },
        {
          ...CONVERSATION_READ,
          after: 2_400,
          before: 3_501,
          limit: SESSION_HISTORY_PAGE_SIZE,
          compact: true,
          direction: "after",
          payloadMode: "full",
        },
        {
          ...CONVERSATION_READ,
          before: Number.MAX_SAFE_INTEGER,
          limit: SESSION_FIRST_WINDOW_PAGE_SIZE,
          compact: true,
          payloadMode: "full",
        },
      ]);
      expect(streamCalls).toEqual([2, 2, 200, 1_400, 3_500]);
      expect(hook.result.current.events).toHaveLength(SESSION_FIRST_WINDOW_PAGE_SIZE);
      expect(hook.result.current.events[0]?.sequence).toBe(3_469);
      expect(hook.result.current.events.at(-1)?.sequence).toBe(3_500);

      let releaseOlder!: () => void;
      delayedOlder = new Promise<void>((resolve) => {
        releaseOlder = resolve;
      });
      let pendingOlder!: ReturnType<typeof hook.result.current.loadOlder>;
      await actRun(() => {
        pendingOlder = hook.result.current.loadOlder();
      });
      expect(hook.result.current.loadingOlder).toBe(true);

      // A gap beyond the catch-up budget reloads the latest compact tail.
      store = Array.from({ length: 6_000 }, (_, index) => event(index + 1));
      durableHead = 6_000;
      let releaseTail!: (events: SessionEvent[]) => void;
      delayedTail = new Promise<SessionEvent[]>((resolve) => {
        releaseTail = resolve;
      });
      await suspendAndResume();
      // A foreground replacement is atomic: the prior complete tip remains
      // visible while the bounded latest page is still in flight.
      expect(hook.result.current.events[0]?.sequence).toBe(3_469);
      expect(hook.result.current.events.at(-1)?.sequence).toBe(3_500);
      await actRun(() => releaseTail(listPage(store, listCalls.at(-1))));
      delayedTail = null;
      await actRun(async () => {
        await Promise.resolve();
        jest.advanceTimersByTime(20);
        await Promise.resolve();
      });
      expect(listCalls.at(-1)).toEqual({
        ...CONVERSATION_READ,
        before: Number.MAX_SAFE_INTEGER,
        limit: SESSION_FIRST_WINDOW_PAGE_SIZE,
        compact: true,
        payloadMode: "full",
      });
      expect(listCalls.some((call) => call.after === 2_500)).toBe(false);
      expect(streamCalls).toEqual([2, 2, 200, 1_400, 3_500, 6_000]);
      expect(hook.result.current.events).toHaveLength(SESSION_FIRST_WINDOW_PAGE_SIZE);
      expect(hook.result.current.events[0]?.sequence).toBe(5_969);
      expect(hook.result.current.events.at(-1)?.sequence).toBe(6_000);

      // Replacement retires navigation against the discarded window. The old
      // page must not splice old rows onto the replacement tail, leaving a gap.
      expect(hook.result.current.loadingOlder).toBe(false);
      releaseOlder();
      await actRun(() => pendingOlder);
      expect(pendingOlder.committed).toBe(false);
      expect(hook.result.current.events[0]?.sequence).toBe(5_969);
      expect(hook.result.current.events.at(-1)?.sequence).toBe(6_000);
      expect(hook.result.current.hasOlder).toBe(true);

      // The head read is only an optimization. A transient failure retries
      // with backoff (the network often returns just after a wake) rather
      // than replaying a backlog it could not size; one that keeps failing
      // falls back to the SDK's exact cursor replay and keeps the timeline.
      store = Array.from({ length: 6_002 }, (_, index) => event(index + 1));
      durableHead = 6_002;
      failHeadRead = true;
      const headReadsBefore = headReadCalls.length;
      await suspendAndResume();
      expect(headReadCalls).toHaveLength(headReadsBefore + 1);
      expect(streamCalls).toEqual([2, 2, 200, 1_400, 3_500, 6_000]);
      for (let step = 0; step < 40; step += 1) {
        await actRun(async () => {
          for (let tick = 0; tick < 200; tick += 1) await Promise.resolve();
          jest.advanceTimersByTime(500);
          for (let tick = 0; tick < 200; tick += 1) await Promise.resolve();
        });
      }
      // Five strict attempts (500 ms to 8 s apart), then one that replays
      // whatever it finds.
      expect(headReadCalls).toHaveLength(headReadsBefore + 6);
      expect(listCalls.at(-1)).toEqual({
        ...CONVERSATION_READ,
        before: Number.MAX_SAFE_INTEGER,
        limit: SESSION_FIRST_WINDOW_PAGE_SIZE,
        compact: true,
        payloadMode: "full",
      });
      expect(streamCalls).toEqual([2, 2, 200, 1_400, 3_500, 6_000, 6_000]);
      expect(hook.result.current.events.at(-2)?.sequence).toBe(6_001);
      expect(hook.result.current.events.at(-1)?.sequence).toBe(6_002);
      // One per foreground resume (six for the failing one), plus one for
      // each freshly loaded window (the first open and the two reloads),
      // which joins at the durable head.
      expect(headReadCalls).toHaveLength(14);
      for (const options of headReadCalls) {
        expect(options.fresh).toBe(true);
        expect(options.signal).toBeDefined();
      }
    } finally {
      await hook.unmount();
      jest.useRealTimers();
      if (visibilityDescriptor) {
        Object.defineProperty(document, "visibilityState", visibilityDescriptor);
      }
    }
  });

  test("a session switch never exposes the previous session's event log during render", async () => {
    let resolveSecond!: (events: SessionEvent[]) => void;
    const secondPage = new Promise<SessionEvent[]>((resolve) => {
      resolveSecond = resolve;
    });
    const firstEvent = event(1);
    const secondEvent: SessionEvent = {
      ...event(1),
      id: "evt-second-1",
      sessionId: SECOND_SESSION_ID,
    };
    const client = fakeClient({
      listEvents: async (_workspaceId, sessionId) =>
        sessionId === SESSION_ID ? [firstEvent] : await secondPage,
      streamEvents: () =>
        (async function* () {
          // Keep the stream contract without yielding additional events.
        })(),
    });
    const observed: Array<{ sessionId: string; eventSessionIds: string[] }> = [];
    const hook = await renderHook(
      (props: { sessionId: string }) => {
        const result = useSessionEvents(props.sessionId, {
          client,
          workspaceId: WORKSPACE_ID,
        });
        observed.push({
          sessionId: props.sessionId,
          eventSessionIds: result.events.map((item) => item.sessionId),
        });
        return result;
      },
      { sessionId: SESSION_ID },
    );
    await flush(20);
    expect(hook.result.current.events.map((item) => item.sessionId)).toEqual([SESSION_ID]);

    observed.length = 0;
    await hook.rerender({ sessionId: SECOND_SESSION_ID });
    expect(
      observed
        .filter(({ sessionId }) => sessionId === SECOND_SESSION_ID)
        .flatMap(({ eventSessionIds }) => eventSessionIds),
    ).not.toContain(SESSION_ID);
    expect(hook.result.current.events).toEqual([]);
    expect(hook.result.current.lastSequence).toBe(0);

    resolveSecond([secondEvent]);
    await flush(20);
    expect(hook.result.current.events.map((item) => item.sessionId)).toEqual([SECOND_SESSION_ID]);
    await hook.unmount();
  });

  test("an abort-insensitive old iterator cannot commit after a session switch", async () => {
    let releaseOld!: () => void;
    const oldReady = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    const oldEvent = event(1);
    const newEvent: SessionEvent = {
      ...event(1),
      id: "evt-new-stream",
      sessionId: SECOND_SESSION_ID,
    };
    const client = fakeClient({
      streamEvents: (_workspaceId, sessionId) =>
        (async function* () {
          if (sessionId === SESSION_ID) {
            // Deliberately ignore AbortSignal and yield after the old effect's cleanup.
            await oldReady;
            yield oldEvent;
            return;
          }
          yield newEvent;
        })(),
    });
    const hook = await renderHook(
      (props: { sessionId: string }) =>
        useSessionEvents(props.sessionId, {
          client,
          workspaceId: WORKSPACE_ID,
          replay: "full",
        }),
      { sessionId: SESSION_ID },
    );

    await hook.rerender({ sessionId: SECOND_SESSION_ID });
    await flush(20);
    expect(hook.result.current.events.map((item) => item.id)).toEqual(["evt-new-stream"]);

    releaseOld();
    await flush(20);
    expect(hook.result.current.events.map((item) => item.id)).toEqual(["evt-new-stream"]);
    expect(hook.result.current.events.map((item) => item.sessionId)).toEqual([SECOND_SESSION_ID]);

    await hook.unmount();
  });

  test("an abort-insensitive old backward fetch cannot replace the new session window", async () => {
    let releaseOlder!: (events: SessionEvent[]) => void;
    const olderPage = new Promise<SessionEvent[]>((resolve) => {
      releaseOlder = resolve;
    });
    const firstTail = event(101);
    const secondEvent: SessionEvent = {
      ...event(1, "session.created", {}),
      id: "evt-second-session",
      sessionId: SECOND_SESSION_ID,
    };
    const client = fakeClient({
      listEvents: async (_workspaceId, sessionId, options = {}) => {
        if (sessionId === SECOND_SESSION_ID) return [secondEvent];
        if (options.before === Number.MAX_SAFE_INTEGER) return [firstTail];
        if (options.before === 101) return await olderPage;
        return [];
      },
      streamEvents: () =>
        (async function* () {
          // Keep the stream open contract without yielding.
        })(),
    });
    const hook = await renderHook(
      (props: { sessionId: string }) =>
        useSessionEvents(props.sessionId, { client, workspaceId: WORKSPACE_ID }),
      { sessionId: SESSION_ID },
    );
    await flush(20);
    expect(hook.result.current.hasOlder).toBeTrue();

    let oldLoad!: ReturnType<typeof hook.result.current.loadOlder>;
    await actRun(() => {
      oldLoad = hook.result.current.loadOlder();
    });
    expect(oldLoad.committed).toBeFalse();
    expect(hook.result.current.loadingOlder).toBeTrue();

    await hook.rerender({ sessionId: SECOND_SESSION_ID });
    await flush(20);
    expect(hook.result.current.loadingOlder).toBeFalse();
    expect(hook.result.current.events.map((item) => item.id)).toEqual(["evt-second-session"]);

    releaseOlder([
      event(1, "session.created", {}),
      ...Array.from({ length: 99 }, (_, index) => event(index + 2)),
    ]);
    expect(await actRun(async () => await oldLoad)).toBeFalse();
    expect(oldLoad.committed).toBeFalse();
    await flush(20);
    expect(hook.result.current.loadingOlder).toBeFalse();
    expect(hook.result.current.events.map((item) => item.id)).toEqual(["evt-second-session"]);
    expect(hook.result.current.events.map((item) => item.sessionId)).toEqual([SECOND_SESSION_ID]);

    await hook.unmount();
  });

  test("boundary snap trims a mid-turn window top to the oldest user message in the buffer", async () => {
    const store = [
      event(1, "session.created", {}),
      ...Array.from({ length: 298 }, (_, index) =>
        event(index + 2, "agent.message.delta", { text: "older" }),
      ),
      event(300),
      ...Array.from({ length: 199 }, (_, index) =>
        event(index + 301, "agent.message.delta", { text: "middle" }),
      ),
      event(500),
      ...Array.from({ length: 20 }, (_, index) =>
        event(index + 501, "agent.message.delta", { text: "tail" }),
      ),
    ];
    const { client, listCalls } = scriptedClient({ store });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush(20);

    // One fetch: the tail page already contains a boundary, so the head is
    // TRIMMED to the oldest user message rather than fetching further down.
    // loadOlder's `before` cursor is the trimmed top, so the fragment is
    // refetched with its own turn.
    expect(listCalls).toEqual([
      {
        ...CONVERSATION_READ,
        before: Number.MAX_SAFE_INTEGER,
        limit: SESSION_FIRST_WINDOW_PAGE_SIZE,
        compact: true,
        payloadMode: "full",
      },
    ]);
    expect(hook.result.current.events[0]?.type).toBe("user.message");
    expect(hook.result.current.events[0]?.sequence).toBe(500);
    expect(hook.result.current.hasOlder).toBe(true);

    const more = await actRun(() => hook.result.current.loadOlder());
    await flush(20);
    // The older window starts exactly below the kept window and reaches the log
    // start within the older fetch cap.
    expect(more).toBe(false);
    expect(listCalls[1]).toEqual({
      ...CONVERSATION_READ,
      before: 500,
      limit: SESSION_HISTORY_PAGE_SIZE,
      compact: true,
      payloadMode: "full",
    });
    expect(hook.result.current.events[0]?.type).toBe("session.created");
    expect(hook.result.current.events[0]?.sequence).toBe(1);
    expect(hook.result.current.hasOlder).toBe(false);
    const sequences = hook.result.current.events.map((entry) => entry.sequence);
    expect(new Set(sequences).size).toBe(sequences.length);
    expect(sequences).toHaveLength(store.length);

    await hook.unmount();
  });

  test("loadOlder prepends one density-bounded window, preserves order, and guards concurrent calls", async () => {
    const store = [
      event(1, "session.created", {}),
      ...Array.from({ length: 5999 }, (_, index) => event(index + 2)),
    ];
    const initialOldest = store.length - SESSION_FIRST_WINDOW_PAGE_SIZE + 1;
    let releaseOlder: () => void = () => {
      throw new Error("older page was not requested");
    };
    const { client, listCalls } = scriptedClient({
      store,
      listEvents: async (options) => {
        if (options.before === initialOldest) {
          await new Promise<void>((resolve) => {
            releaseOlder = resolve;
          });
        }
        return listPage(store, options);
      },
    });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush(20);

    let first!: Promise<boolean>;
    let second!: Promise<boolean>;
    let receipt!: ReturnType<typeof hook.result.current.loadOlder>;
    await actRun(() => {
      receipt = hook.result.current.loadOlder();
      first = receipt;
      second = hook.result.current.loadOlder();
    });
    await flush();
    expect(listCalls.filter((call) => call.before === initialOldest)).toHaveLength(1);
    expect(receipt.committed).toBeFalse();
    const [firstResult, secondResult] = await actRun(async () => {
      releaseOlder();
      return await Promise.all([first, second]);
    });
    await flush(20);

    expect(firstResult).toBe(true);
    expect(secondResult).toBe(false);
    expect(hook.result.current.events.map((item) => item.sequence)).toEqual(
      store.slice(initialOldest - 33).map((item) => item.sequence),
    );
    expect(new Set(hook.result.current.events.map((item) => item.sequence)).size).toBe(
      SESSION_FIRST_WINDOW_PAGE_SIZE + 32,
    );
    expect(hook.result.current.events[0]?.sequence).toBe(initialOldest - 32);
    expect(hook.result.current.hasOlder).toBe(true);
    expect(receipt.committed).toBeTrue();

    await hook.unmount();
  });

  test("full replay and nonzero after keep the stream-only behavior", async () => {
    const full = scriptedClient({
      store: [],
      streamEvents: [event(1), event(2)],
    });
    const fullHook = await renderHook(
      () =>
        useSessionEvents(SESSION_ID, {
          client: full.client,
          workspaceId: WORKSPACE_ID,
          replay: "full",
        }),
      undefined,
    );
    await flush(20);
    expect(full.listCalls).toHaveLength(0);
    expect(full.streamCalls).toEqual([0]);
    expect(fullHook.result.current.events.map((item) => item.sequence)).toEqual([1, 2]);
    expect(fullHook.result.current.hasOlder).toBe(false);
    await fullHook.unmount();

    const resumed = scriptedClient({ store: [], streamEvents: [event(6)] });
    const resumedHook = await renderHook(
      () =>
        useSessionEvents(SESSION_ID, {
          client: resumed.client,
          workspaceId: WORKSPACE_ID,
          after: 5,
        }),
      undefined,
    );
    await flush(20);
    expect(resumed.listCalls).toHaveLength(0);
    expect(resumed.streamCalls).toEqual([5]);
    expect(resumedHook.result.current.events.map((item) => item.sequence)).toEqual([6]);
    expect(resumedHook.result.current.hasOlder).toBe(false);
    await resumedHook.unmount();
  });

  test("stream resume ignores producer-controlled coalescedUntil without trusted coverage", async () => {
    const spoofed = event(1, "turn.completed", { coalescedUntil: 1000 });
    delete spoofed.coveredThrough;
    const scripted = scriptedClient({ store: [], streamEvents: [spoofed, event(2)] });
    const hook = await renderHook(
      () =>
        useSessionEvents(SESSION_ID, {
          client: scripted.client,
          workspaceId: WORKSPACE_ID,
          replay: "full",
        }),
      undefined,
    );
    await flush(20);

    expect(hook.result.current.events.map((item) => item.sequence)).toEqual([1, 2]);
    expect(hook.result.current.lastSequence).toBe(2);
    await hook.unmount();
  });

  test("the initial window uses at most one extra bounded page to find a turn boundary", async () => {
    const store = Array.from({ length: 40_000 }, (_, index) =>
      event(index + 1, "agent.message.delta", { text: "x" }),
    );
    const { client, listCalls, streamCalls } = scriptedClient({ store });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush(20);

    // This synthetic log has no turn boundary in either page, so the initial
    // read stops after one bounded boundary probe and remains explicitly older.
    expect(hook.result.current.events).toHaveLength(
      SESSION_FIRST_WINDOW_PAGE_SIZE + SESSION_FIRST_WINDOW_BOUNDARY_PAGE_SIZE,
    );
    expect(hook.result.current.events[0]?.sequence).toBe(39_714);
    expect(hook.result.current.hasOlder).toBe(true);
    expect(streamCalls).toEqual([40_000]);
    expect(listCalls).toEqual([
      {
        ...CONVERSATION_READ,
        before: Number.MAX_SAFE_INTEGER,
        limit: SESSION_FIRST_WINDOW_PAGE_SIZE,
        compact: true,
        payloadMode: "full",
      },
      {
        ...CONVERSATION_READ,
        before: 39_969,
        limit: SESSION_FIRST_WINDOW_BOUNDARY_PAGE_SIZE,
        compact: true,
        payloadMode: "full",
      },
    ]);

    await hook.unmount();
  });

  test("the dense-turn boundary read hands an exact cursor to the live stream", async () => {
    const store = [
      event(1, "session.created", {}),
      event(2),
      ...Array.from({ length: 80 }, (_, index) =>
        event(index + 3, "agent.message.delta", { delta: "part", messageId: "answer" }),
      ),
    ];
    const boundary = Promise.withResolvers<void>();
    const streamed = [store.at(-1)!, event(83, "agent.message.completed", { text: "done" })];
    const { client, listCalls, streamCalls } = scriptedClient({
      store,
      streamEvents: streamed,
      listEvents: async (options) => {
        if (options.before === 51) await boundary.promise;
        return listPage(store, options);
      },
    });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    try {
      await flush(20);
      expect(listCalls.map(({ limit }) => limit)).toEqual([32, 255]);
      expect(streamCalls).toEqual([]);
      await actRun(() => boundary.resolve());
      await flush(20);
      expect(streamCalls).toEqual([82]);
      expect(hook.result.current.events.map(({ sequence }) => sequence)).toEqual(
        Array.from({ length: 83 }, (_, index) => index + 1),
      );
    } finally {
      boundary.resolve();
      await hook.unmount();
    }
  });

  test("coalesced tail opens the stream after coalescedUntil", async () => {
    const coalescedTail = [
      event(1, "session.created", {}),
      event(10, "agent.message.delta", {
        text: "streamed",
        coalescedUntil: 99,
      }),
    ];
    const { client, listCalls, streamCalls } = scriptedClient({
      store: [],
      listEvents: async () => coalescedTail,
    });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush(20);

    expect(listCalls).toEqual([
      {
        ...CONVERSATION_READ,
        before: Number.MAX_SAFE_INTEGER,
        limit: SESSION_FIRST_WINDOW_PAGE_SIZE,
        compact: true,
        payloadMode: "full",
      },
    ]);
    expect(hook.result.current.events.map((item) => item.sequence)).toEqual([1, 10]);
    expect(streamCalls).toEqual([99]);

    await hook.unmount();
  });

  test("loadOlder before an oldest synthetic sequence does not duplicate projected text", async () => {
    const calls: ListOptions[] = [];
    const { client } = scriptedClient({
      store: [],
      listEvents: async (options) => {
        calls.push(options);
        if (options.before === Number.MAX_SAFE_INTEGER) {
          return [event(8, "agent.message.delta", { text: "ghi", coalescedUntil: 9 })];
        }
        if (options.before === 8) {
          return [event(6, "agent.message.delta", { text: "ef", coalescedUntil: 7 })];
        }
        if (options.before === 6) {
          return [event(4, "agent.message.delta", { text: "cd", coalescedUntil: 5 })];
        }
        if (options.before === 4) {
          return [
            event(1, "session.created", {}),
            event(2, "agent.message.delta", { text: "ab", coalescedUntil: 3 }),
          ];
        }
        return [];
      },
    });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush(20);

    expect(hook.result.current.events.map((item) => item.sequence)).toEqual([6, 8]);
    expect(hook.result.current.hasOlder).toBe(true);
    expect(hook.result.current.lastSequence).toBe(9);

    const first = await actRun(() => hook.result.current.loadOlder());
    await flush(20);
    expect(first).toBe(false);
    expect(hook.result.current.events.map((item) => item.sequence)).toEqual([1, 2, 4, 6, 8]);
    expect(calls).toEqual([
      {
        ...CONVERSATION_READ,
        before: Number.MAX_SAFE_INTEGER,
        limit: SESSION_FIRST_WINDOW_PAGE_SIZE,
        compact: true,
        payloadMode: "full",
      },
      {
        ...CONVERSATION_READ,
        before: 8,
        limit: SESSION_FIRST_WINDOW_BOUNDARY_PAGE_SIZE,
        compact: true,
        payloadMode: "full",
      },
      {
        ...CONVERSATION_READ,
        before: 6,
        limit: SESSION_HISTORY_PAGE_SIZE,
        compact: true,
        payloadMode: "full",
      },
      {
        ...CONVERSATION_READ,
        before: 4,
        limit: SESSION_HISTORY_PAGE_SIZE,
        compact: true,
        payloadMode: "full",
      },
    ]);
    const agentText = hook.result.current.timeline
      .filter(
        (item): item is Extract<TimelineItem, { kind: "agent-message" }> =>
          item.kind === "agent-message",
      )
      .map((item) => item.text);
    expect(agentText).toEqual(["abcdefghi"]);
    const rawEquivalent = [
      event(1, "session.created", {}),
      ...Array.from("abcdefghi", (text, index) =>
        event(index + 2, "agent.message.delta", { text }),
      ),
    ];
    const rawText = buildTimeline(englishText, rawEquivalent)
      .filter(
        (item): item is Extract<TimelineItem, { kind: "agent-message" }> =>
          item.kind === "agent-message",
      )
      .map((item) => item.text);
    expect(agentText).toEqual(rawText);

    await hook.unmount();
  });

  test("group early-stop still works on many-turn logs", async () => {
    const store = Array.from({ length: 20_000 }, (_, index) =>
      event(index + 1, "user.message", { text: `m-${index + 1}` }),
    );
    const { client, listCalls } = scriptedClient({ store });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush(20);

    expect(listCalls).toEqual([
      {
        ...CONVERSATION_READ,
        before: Number.MAX_SAFE_INTEGER,
        limit: SESSION_FIRST_WINDOW_PAGE_SIZE,
        compact: true,
        payloadMode: "full",
      },
    ]);
    expect(hook.result.current.events).toHaveLength(SESSION_FIRST_WINDOW_PAGE_SIZE);
    expect(hook.result.current.events[0]?.sequence).toBe(19_969);
    expect(hook.result.current.hasOlder).toBe(true);

    await hook.unmount();
  });

  test("keeps a bounded live suffix, advances resume, and preserves status after its event is evicted", async () => {
    const streamed = [
      event(1, "session.status.changed", { status: "running" }),
      ...Array.from({ length: SESSION_EVENT_BROWSER_MAX_COUNT + 50 }, (_, index) =>
        event(index + 2, "machine.op.recovered", { attempt: index + 1 }),
      ),
    ];
    const { client, listCalls, streamCalls } = scriptedClient({
      store: streamed,
      streamEvents: streamed,
    });
    const hook = await renderHook(
      () =>
        useSessionEvents(SESSION_ID, {
          client,
          workspaceId: WORKSPACE_ID,
          replay: "full",
        }),
      undefined,
    );
    await flush(80);

    expect(hook.result.current.events).toHaveLength(SESSION_EVENT_BROWSER_MAX_COUNT);
    expect(hook.result.current.events[0]?.sequence).toBe(52);
    expect(hook.result.current.events.at(-1)?.sequence).toBe(streamed.length);
    expect(hook.result.current.lastSequence).toBe(streamed.length);
    expect(hook.result.current.windowTruncated).toBeTrue();
    expect(hook.result.current.windowBytes).toBeLessThanOrEqual(SESSION_EVENT_BROWSER_MAX_BYTES);
    expect(hook.result.current.hasOlder).toBeTrue();
    expect(hook.result.current.sessionStatus).toBe("running");

    const oldFirst = hook.result.current.events[0]!.sequence;
    const more = await actRun(() => hook.result.current.loadOlder());
    await flush(20);
    expect(more).toBeFalse();
    expect(listCalls).toEqual([
      {
        before: oldFirst,
        limit: SESSION_HISTORY_PAGE_SIZE,
        compact: true,
        payloadMode: "full",
      },
    ]);
    // The oldest-directed full window owns the first max-count events. Reconnecting here would
    // immediately newest-bound it and evict the history the reader requested.
    expect(streamCalls).toEqual([0]);
    expect(hook.result.current.events[0]?.sequence).toBe(1);
    expect(hook.result.current.events.at(-1)?.sequence).toBe(SESSION_EVENT_BROWSER_MAX_COUNT);
    expect(hook.result.current.lastSequence).toBe(streamed.length);
    expect(hook.result.current.hasOlder).toBeFalse();
    expect(hook.result.current.hasNewer).toBeTrue();
    expect(hook.result.current.sessionStatus).toBe("running");
    const recoveredSequences = hook.result.current.events.map((item) => item.sequence);
    expect(
      recoveredSequences.every(
        (sequence, index) => index === 0 || sequence === recoveredSequences[index - 1]! + 1,
      ),
    ).toBeTrue();

    await hook.unmount();
  }, 30_000);

  test("flushes a synchronously yielded pending batch at its count high-water mark", async () => {
    let releaseStream!: () => void;
    const blocked = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    const heldTimers = new Map<number, () => void>();
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    let nextTimer = 1_000_000;
    globalThis.setTimeout = ((callback: TimerHandler, delay?: number, ...args: unknown[]) => {
      if (delay === 16 && typeof callback === "function") {
        const timer = nextTimer++;
        heldTimers.set(timer, () => callback(...args));
        return timer;
      }
      return originalSetTimeout(callback, delay, ...args);
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((timer: ReturnType<typeof setTimeout>) => {
      if (typeof timer === "number" && heldTimers.delete(timer)) return;
      originalClearTimeout(timer);
    }) as typeof clearTimeout;

    let hook: Awaited<ReturnType<typeof renderHook<UseSessionEventsResult, undefined>>> | null =
      null;
    try {
      const client = fakeClient({
        streamEvents: () =>
          (async function* () {
            for (let index = 0; index < SESSION_EVENT_BROWSER_PENDING_MAX_COUNT + 1; index += 1) {
              yield event(index + 1, "machine.op.recovered", { attempt: index + 1 });
            }
            await blocked;
          })(),
      });
      hook = await renderHook(
        () =>
          useSessionEvents(SESSION_ID, {
            client,
            workspaceId: WORKSPACE_ID,
            replay: "full",
          }),
        undefined,
      );
      await flush(1);

      expect(heldTimers.size).toBeGreaterThan(0);
      expect(hook.result.current.events).toHaveLength(SESSION_EVENT_BROWSER_PENDING_MAX_COUNT);
      expect(hook.result.current.lastSequence).toBe(SESSION_EVENT_BROWSER_PENDING_MAX_COUNT);

      releaseStream();
      await flush(1);
      expect(hook.result.current.events).toHaveLength(SESSION_EVENT_BROWSER_PENDING_MAX_COUNT + 1);
    } finally {
      releaseStream();
      if (hook) await hook.unmount();
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    }
  });

  test("keeps one flush timer across a long synchronously yielded replay", async () => {
    let releaseStream!: () => void;
    const blocked = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    const heldTimers = new Map<number, () => void>();
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    let nextTimer = 1_500_000;
    let maxHeldTimers = 0;
    globalThis.setTimeout = ((callback: TimerHandler, delay?: number, ...args: unknown[]) => {
      if (delay === 16 && typeof callback === "function") {
        const timer = nextTimer++;
        heldTimers.set(timer, () => callback(...args));
        maxHeldTimers = Math.max(maxHeldTimers, heldTimers.size);
        return timer;
      }
      return originalSetTimeout(callback, delay, ...args);
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((timer: ReturnType<typeof setTimeout>) => {
      if (typeof timer === "number" && heldTimers.delete(timer)) return;
      originalClearTimeout(timer);
    }) as typeof clearTimeout;

    const streamedCount = SESSION_EVENT_BROWSER_PENDING_MAX_COUNT * 20;
    let hook: Awaited<ReturnType<typeof renderHook<UseSessionEventsResult, undefined>>> | null =
      null;
    try {
      const client = fakeClient({
        streamEvents: () =>
          (async function* () {
            for (let index = 0; index < streamedCount; index += 1) {
              yield event(index + 1, "machine.op.recovered", { attempt: index + 1 });
            }
            await blocked;
          })(),
      });
      hook = await renderHook(
        () =>
          useSessionEvents(SESSION_ID, {
            client,
            workspaceId: WORKSPACE_ID,
            replay: "full",
          }),
        undefined,
      );
      await flush(20);

      expect(maxHeldTimers).toBeLessThanOrEqual(1);
      expect(heldTimers.size).toBeLessThanOrEqual(1);
      expect(hook.result.current.lastSequence).toBe(streamedCount);
      expect(hook.result.current.events.length).toBeLessThanOrEqual(
        SESSION_EVENT_BROWSER_MAX_COUNT,
      );
      expect(hook.result.current.windowBytes).toBeLessThanOrEqual(SESSION_EVENT_BROWSER_MAX_BYTES);

      releaseStream();
      await flush(1);
      expect(hook.result.current.lastSequence).toBe(streamedCount);
    } finally {
      releaseStream();
      if (hook) await hook.unmount();
      const heldTimersAfterUnmount = heldTimers.size;
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
      expect(heldTimersAfterUnmount).toBe(0);
    }
  });

  test("preserves oversized events and flushes pending bytes before the timer can run", async () => {
    let releaseStream!: () => void;
    const blocked = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    const heldTimers = new Map<number, () => void>();
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    let nextTimer = 2_000_000;
    globalThis.setTimeout = ((callback: TimerHandler, delay?: number, ...args: unknown[]) => {
      if (delay === 16 && typeof callback === "function") {
        const timer = nextTimer++;
        heldTimers.set(timer, () => callback(...args));
        return timer;
      }
      return originalSetTimeout(callback, delay, ...args);
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((timer: ReturnType<typeof setTimeout>) => {
      if (typeof timer === "number" && heldTimers.delete(timer)) return;
      originalClearTimeout(timer);
    }) as typeof clearTimeout;

    let hook: Awaited<ReturnType<typeof renderHook<UseSessionEventsResult, undefined>>> | null =
      null;
    try {
      const streamed = [
        event(1, "agent.toolCall.output", {
          id: "multi-megabyte",
          output: `HEAD-${"界".repeat(1024 * 1024)}-TAIL`,
        }),
        ...Array.from({ length: 20 }, (_, index) =>
          event(index + 2, "agent.message.completed", { text: "x".repeat(80 * 1024) }),
        ),
      ];
      const client = fakeClient({
        streamEvents: () =>
          (async function* () {
            yield* streamed;
            await blocked;
          })(),
      });
      hook = await renderHook(
        () =>
          useSessionEvents(SESSION_ID, {
            client,
            workspaceId: WORKSPACE_ID,
            replay: "full",
          }),
        undefined,
      );
      await flush(1);

      expect(heldTimers.size).toBeGreaterThan(0);
      expect(hook.result.current.events.length).toBeGreaterThan(0);
      expect(hook.result.current.events.length).toBeLessThan(
        SESSION_EVENT_BROWSER_PENDING_MAX_COUNT,
      );
      expect(hook.result.current.lastSequence).toBeLessThan(streamed.length);
      expect(hook.result.current.windowBytes).toBeGreaterThan(
        SESSION_EVENT_BROWSER_PENDING_MAX_BYTES,
      );
      const firstPayload = hook.result.current.events[0]!.payload as Record<string, unknown>;
      expect(firstPayload).toBe(streamed[0]!.payload as Record<string, unknown>);

      releaseStream();
      await flush(1);
      expect(hook.result.current.lastSequence).toBe(streamed.length);
      expect(hook.result.current.windowBytes).toBeLessThanOrEqual(SESSION_EVENT_BROWSER_MAX_BYTES);
    } finally {
      releaseStream();
      if (hook) await hook.unmount();
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    }
  });

  test("backward paging keeps the loaded history when a full window evicts the live tail", async () => {
    const historical = Array.from({ length: SESSION_EVENT_BROWSER_MAX_COUNT + 51 }, (_, index) =>
      event(index + 1),
    );
    const throughLive = [...historical, event(SESSION_EVENT_BROWSER_MAX_COUNT + 52)];
    const listCalls: ListOptions[] = [];
    const streamCalls: number[] = [];
    const streamSignals: AbortSignal[] = [];
    let connection = 0;
    const client = fakeClient({
      listEvents: async (_workspaceId, _sessionId, options = {}) => {
        listCalls.push(options);
        return listPage(historical, options);
      },
      streamEvents: (_workspaceId, _sessionId, options = {}) => {
        const after = options.after ?? 0;
        streamCalls.push(after);
        streamSignals.push(options.signal!);
        connection += 1;
        const source = connection === 1 ? historical : throughLive;
        return (async function* () {
          for (const item of source) {
            if (options.signal?.aborted) return;
            if (item.sequence > after) yield item;
          }
          await new Promise<void>((resolve) => {
            if (options.signal?.aborted) {
              resolve();
              return;
            }
            options.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
        })();
      },
    });
    const hook = await renderHook(
      () =>
        useSessionEvents(SESSION_ID, {
          client,
          workspaceId: WORKSPACE_ID,
          replay: "full",
        }),
      undefined,
    );
    await flush(100);

    expect(hook.result.current.events[0]?.sequence).toBe(52);
    expect(hook.result.current.events.at(-1)?.sequence).toBe(SESSION_EVENT_BROWSER_MAX_COUNT + 51);
    expect(hook.result.current.lastSequence).toBe(SESSION_EVENT_BROWSER_MAX_COUNT + 51);

    let automatic!: OlderHistoryLoadReceipt;
    await actRun(async () => {
      invokeOlderHistoryLoaderWithReceiptCapture(
        () => {
          void hook.result.current.loadOlder();
        },
        (receipt) => {
          automatic = receipt;
        },
        true,
      );
      await automatic;
    });
    await flush();
    expect(automatic.committed).toBe(false);
    expect(automatic.tailPreserved).toBe(true);
    expect(hook.result.current.events[0]?.sequence).toBe(52);
    expect(hook.result.current.events.at(-1)?.sequence).toBe(SESSION_EVENT_BROWSER_MAX_COUNT + 51);
    expect(hook.result.current.hasNewer).toBe(false);
    expect(streamCalls).toEqual([0]);
    listCalls.length = 0;

    const more = await actRun(() => hook.result.current.loadOlder());
    await flush(100);

    expect(more).toBeTrue();
    expect(listCalls).toEqual([
      {
        before: 52,
        limit: SESSION_HISTORY_PAGE_SIZE,
        compact: true,
        payloadMode: "full",
      },
    ]);
    // The backward page keeps the nearest 32 complete groups. Reopening live
    // SSE here would newest-bound the browser window and evict them again.
    expect(streamCalls).toEqual([0]);
    // Leaving the live tip is the one prepend that closes the live iterator.
    expect(streamSignals[0]!.aborted).toBe(true);
    expect(hook.result.current.connectionState).toBe("idle");
    expect(hook.result.current.events[0]?.sequence).toBe(20);
    expect(hook.result.current.events.at(-1)?.sequence).toBe(SESSION_EVENT_BROWSER_MAX_COUNT + 19);
    expect(hook.result.current.lastSequence).toBe(SESSION_EVENT_BROWSER_MAX_COUNT + 51);
    expect(hook.result.current.hasOlder).toBe(true);
    expect(hook.result.current.hasNewer).toBe(true);
    const sequences = hook.result.current.events.map((item) => item.sequence);
    expect(
      sequences.every((sequence, index) => index === 0 || sequence === sequences[index - 1]! + 1),
    ).toBeTrue();
    expect(sequences).toContain(20);
    expect(sequences).not.toContain(1);
    expect(sequences).toContain(SESSION_EVENT_BROWSER_MAX_COUNT + 1);

    await hook.unmount();
  }, 30_000);

  test("loadOldest jumps to the durable start without walking the middle gap", async () => {
    const store = Array.from({ length: 5_000 }, (_, index) => event(index + 1));
    const { client, listCalls, streamCalls } = scriptedClient({ store });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush(20);

    expect(hook.result.current.events[0]?.sequence).toBe(4_969);
    expect(hook.result.current.hasOlder).toBe(true);
    expect(hook.result.current.hasNewer).toBe(false);
    expect(streamCalls).toEqual([5_000]);

    const jumped = await actRun(() => hook.result.current.loadOldest());
    await flush(20);

    expect(jumped).toBe(true);
    expect(listCalls).toEqual([
      {
        ...CONVERSATION_READ,
        before: Number.MAX_SAFE_INTEGER,
        limit: SESSION_FIRST_WINDOW_PAGE_SIZE,
        compact: true,
        payloadMode: "full",
      },
      {
        ...CONVERSATION_READ,
        after: 0,
        limit: SESSION_HISTORY_PAGE_SIZE,
        compact: true,
        direction: "after",
        payloadMode: "full",
      },
    ]);
    expect(hook.result.current.events[0]?.sequence).toBe(1);
    expect(hook.result.current.events).toHaveLength(32);
    expect(hook.result.current.events.at(-1)?.sequence).toBe(32);
    expect(hook.result.current.hasOlder).toBe(false);
    expect(hook.result.current.hasNewer).toBe(true);
    // History view must not reopen SSE from the start window (that would
    // replay the whole middle into the browser).
    expect(streamCalls).toEqual([5_000]);

    await hook.unmount();
  });

  for (const pending of ["loadOlder", "loadNewer"] as const) {
    test(`loadOldest takes over from a pending ${pending} instead of being ignored`, async () => {
      const store = Array.from({ length: 5_000 }, (_, index) => event(index + 1));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let hold = false;
      const { client } = scriptedClient({
        store,
        listEvents: async (options) => {
          const page = listPage(store, options);
          if (hold) {
            hold = false;
            await gate;
          }
          return page;
        },
      });
      const hook = await renderHook(
        () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
        undefined,
      );
      try {
        await flush(20);
        await actRun(() => hook.result.current.jumpToSequence(2_500));
        hold = true;
        let adjacent!: PromiseLike<boolean>;
        await actRun(() => {
          adjacent = hook.result.current[pending]();
        });
        expect(hook.result.current.loadingOlder).toBe(pending === "loadOlder");
        expect(hook.result.current.loadingNewer).toBe(pending === "loadNewer");

        await actRun(() => hook.result.current.loadOldest());
        expect(hook.result.current.events[0]?.sequence).toBe(1);
        expect(hook.result.current.hasOlder).toBe(false);
        expect(hook.result.current.loadingOlder).toBe(false);
        expect(hook.result.current.loadingNewer).toBe(false);
        expect(hook.result.current.loadingOldest).toBe(false);
        const atStart = hook.result.current.events;

        // The page it replaced lands late and must not touch the new window.
        release();
        await actRun(async () => expect(await adjacent).toBe(false));
        await flush(20);
        expect(hook.result.current.events).toBe(atStart);
        await actRun(() => hook.result.current.loadNewer());
        expect(hook.result.current.events[0]?.sequence).toBe(1);
        expect(hook.result.current.events.length).toBeGreaterThan(atStart.length);
      } finally {
        release();
        await hook.unmount();
      }
    });
  }

  for (const pending of ["loadOlder", "loadNewer", "loadOldest"] as const) {
    test(`jumpToLatest takes over from a pending ${pending} instead of being ignored`, async () => {
      const store = Array.from({ length: 5_000 }, (_, index) => event(index + 1));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let hold = false;
      const { client } = scriptedClient({
        store,
        listEvents: async (options) => {
          const page = listPage(store, options);
          if (hold) {
            hold = false;
            await gate;
          }
          return page;
        },
      });
      const hook = await renderHook(
        () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
        undefined,
      );
      try {
        await flush(20);
        await actRun(() => hook.result.current.jumpToSequence(2_500));
        hold = true;
        let superseded!: PromiseLike<boolean>;
        await actRun(() => {
          superseded = hook.result.current[pending]();
        });

        await actRun(() => hook.result.current.jumpToLatest());
        await flush(20);
        expect(hook.result.current.events.at(-1)?.sequence).toBe(5_000);
        expect(hook.result.current.hasNewer).toBe(false);
        expect(hook.result.current.loadingOlder).toBe(false);
        expect(hook.result.current.loadingNewer).toBe(false);
        expect(hook.result.current.loadingOldest).toBe(false);
        const atEnd = hook.result.current.events;

        // The page it replaced lands late and must not touch the new window.
        release();
        await actRun(async () => expect(await superseded).toBe(false));
        await flush(20);
        expect(hook.result.current.events).toBe(atEnd);
        await actRun(() => hook.result.current.loadOlder());
        expect(hook.result.current.events.at(-1)?.sequence).toBe(5_000);
        expect(hook.result.current.events.length).toBeGreaterThan(atEnd.length);
      } finally {
        release();
        await hook.unmount();
      }
    });
  }

  test("newer page rejection preserves history and publishes the original error until explicit recovery", async () => {
    const store = Array.from({ length: 2000 }, (_, index) => event(index + 1));
    const failure = new Error("Sign in again to read this session");
    let rejectNext = false;
    const { client, listCalls } = scriptedClient({
      store,
      listEvents: async (options) => {
        if (rejectNext) {
          rejectNext = false;
          throw failure;
        }
        return listPage(store, options);
      },
    });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush(20);
    await actRun(() => hook.result.current.loadOldest());
    const before = hook.result.current;
    rejectNext = true;
    await actRun(async () => {
      await expect(hook.result.current.loadNewer()).rejects.toBe(failure);
    });
    expect(hook.result.current.error).toBe(failure);
    expect(hook.result.current.events).toBe(before.events);
    expect(hook.result.current.lastSequence).toBe(before.lastSequence);
    expect(hook.result.current.hasNewer).toBe(true);
    expect(hook.result.current.loadingNewer).toBe(false);
    const failedCursor = listCalls.at(-1)?.after;
    await actRun(() => hook.result.current.loadNewer());
    expect(listCalls.at(-1)?.after).toBe(failedCursor);
    expect(hook.result.current.error).toBeNull();
    const sequences = hook.result.current.events.map((row) => row.sequence);
    expect(sequences).toEqual([...new Set(sequences)].sort((a, b) => a - b));
    expect(sequences.at(-1)).toBeGreaterThan(before.events.at(-1)!.sequence);
    await hook.unmount();
  });

  test("older rows do not resolve a newer failure, but explicit start/latest navigation clears it", async () => {
    const store = Array.from({ length: SESSION_EVENT_BROWSER_MAX_COUNT + 51 }, (_, index) =>
      event(index + 1),
    );
    const failure = new Error("Later history unavailable");
    let rejectNext = false;
    const { client } = scriptedClient({
      store,
      streamEvents: store,
      listEvents: async (options) => {
        if (rejectNext) {
          rejectNext = false;
          throw failure;
        }
        return listPage(store, options);
      },
    });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID, replay: "full" }),
      undefined,
    );
    await flush(100);
    await actRun(() => hook.result.current.loadOlder());
    expect(hook.result.current.hasNewer).toBe(true);
    rejectNext = true;
    await actRun(async () => {
      await expect(hook.result.current.loadNewer()).rejects.toBe(failure);
    });
    const oldest = hook.result.current.events[0]!.sequence;
    await actRun(() => hook.result.current.loadOlder());
    expect(hook.result.current.events[0]!.sequence).toBeLessThan(oldest);
    expect(hook.result.current.error).toBe(failure);
    await actRun(() => hook.result.current.jumpToLatest());
    expect(hook.result.current.error).toBeNull();
    await flush(100);
    await actRun(() => hook.result.current.loadOlder());
    expect(hook.result.current.hasOlder).toBe(true);
    rejectNext = true;
    await actRun(async () => {
      await expect(hook.result.current.loadNewer()).rejects.toBe(failure);
    });
    await actRun(() => hook.result.current.loadOldest());
    expect(hook.result.current.error).toBeNull();
    await hook.unmount();
  }, 30_000);

  test("late newer page rejection cannot publish into a replacement session", async () => {
    const store = Array.from({ length: 2000 }, (_, index) => event(index + 1));
    let reject!: (reason: Error) => void;
    let holdNext = false;
    const { client } = scriptedClient({
      store,
      listEvents: async (options) => {
        if (holdNext) {
          holdNext = false;
          return await new Promise<SessionEvent[]>((_resolve, rejectPromise) => {
            reject = rejectPromise;
          });
        }
        return listPage(store, options);
      },
    });
    const hook = await renderHook<UseSessionEventsResult, string>(
      (id: string) => useSessionEvents(id, { client, workspaceId: WORKSPACE_ID }),
      SESSION_ID,
    );
    await flush(20);
    await actRun(() => hook.result.current.loadOldest());
    holdNext = true;
    let pending!: Promise<boolean>;
    await actRun(() => {
      pending = hook.result.current.loadNewer();
    });
    await hook.rerender(SECOND_SESSION_ID);
    await flush(20);
    const replacement = hook.result.current.events;
    await actRun(async () => {
      reject(new Error("previous session unavailable"));
      expect(await pending).toBe(false);
    });
    expect(hook.result.current.error).toBeNull();
    expect(hook.result.current.events).toBe(replacement);
    expect(hook.result.current.loadingNewer).toBe(false);
    await hook.unmount();
  });

  test("loadNewer pages forward; jumpToLatest reloads the live tip", async () => {
    const store = Array.from({ length: 12_000 }, (_, index) => event(index + 1));
    const { client, listCalls, streamCalls } = scriptedClient({ store });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush(20);

    await actRun(() => hook.result.current.loadOldest());
    await flush(20);
    const afterOldest = hook.result.current.events.at(-1)!.sequence;
    expect(hook.result.current.hasNewer).toBe(true);

    const more = await actRun(() => hook.result.current.loadNewer());
    await flush(20);
    expect(more).toBe(true);
    expect(hook.result.current.events.at(-1)!.sequence).toBeGreaterThan(afterOldest);
    expect(hook.result.current.hasNewer).toBe(true);
    expect(
      listCalls.some(
        (call) => call.after === afterOldest && call.direction === "after" && call.compact === true,
      ),
    ).toBe(true);

    await actRun(() => hook.result.current.jumpToLatest());
    await flush(20);
    expect(hook.result.current.hasNewer).toBe(false);
    expect(hook.result.current.events.at(-1)?.sequence).toBe(12_000);
    expect(streamCalls.at(-1)).toBe(12_000);

    await hook.unmount();
  });

  test("compact forward paging advances by coalescedUntil and does not infer completeness from length", async () => {
    const listCalls: ListOptions[] = [];
    const streamCalls: number[] = [];
    const client = fakeClient({
      listEvents: async (_workspaceId, _sessionId, options = {}) => {
        listCalls.push(options);
        if (options.before === Number.MAX_SAFE_INTEGER) {
          return [event(21, "user.message", { text: "tail boundary" })];
        }
        if (options.after === 0) {
          return [
            event(1, "session.created", {}),
            event(2, "agent.message.delta", { text: "ab", coalescedUntil: 10 }),
          ];
        }
        if (options.after === 10) {
          return [event(11, "agent.message.delta", { text: "cd", coalescedUntil: 20 })];
        }
        if (options.after === 20) {
          return [event(21, "agent.message.delta", { text: "ef", coalescedUntil: 30 })];
        }
        return [];
      },
      streamEvents: (_workspaceId, _sessionId, options = {}) =>
        (async function* () {
          streamCalls.push(options.after ?? 0);
          // Keep the stream open contract without adding events.
          yield* [] as SessionEvent[];
        })(),
    });
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush(20);

    const newer = await actRun(() => hook.result.current.loadOldest());
    await flush(20);

    expect(newer).toBe(true);
    expect(
      listCalls.filter((call) => call.direction === "after").map((call) => call.after),
    ).toEqual([0, 10]);
    expect(hook.result.current.events.map((item) => item.sequence)).toEqual([1, 2, 11]);
    expect(buildTimeline(englishText, hook.result.current.events)).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "agent-message", text: "abcd" })]),
    );
    expect(hook.result.current.hasNewer).toBe(true);

    const caughtUp = await actRun(() => hook.result.current.loadNewer());
    await flush(20);

    expect(caughtUp).toBe(false);
    expect(
      listCalls.filter((call) => call.direction === "after").map((call) => call.after),
    ).toEqual([0, 10, 20, 30]);
    expect(buildTimeline(englishText, hook.result.current.events)).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "agent-message", text: "abcdef" })]),
    );
    expect(hook.result.current.hasNewer).toBe(false);
    expect(hook.result.current.lastSequence).toBe(30);
    expect(streamCalls.at(-1)).toBe(30);

    await hook.unmount();
  });
});

describe("appendBrowserSessionEventWindow", () => {
  test("matches full reduction across byte, count, oversized and multibyte boundaries", () => {
    const events = Array.from({ length: 30 }, (_, index) =>
      event(index + 1, "agent.toolCall.output", {
        output: index % 7 === 0 ? "界🙂".repeat(3000) : `output-${index}`,
      }),
    );
    for (const maxBytes of [1024, 5000, 100_000]) {
      for (const maxCount of [1, 3, 100]) {
        for (const batchSize of [1, 4, 30]) {
          const options = { maxBytes, maxCount };
          let current = boundBrowserSessionEventWindow([], options);
          for (let index = 0; index < events.length; index += batchSize) {
            const batch = events.slice(index, index + batchSize);
            const expected = boundBrowserSessionEventWindow([...current.events, ...batch], options);
            const next = appendBrowserSessionEventWindow(current, batch, options);
            expect(next).toEqual({
              ...expected,
              truncated: current.truncated || expected.truncated,
            });
            current = next;
          }
        }
      }
    }
  });

  test("does not serialize retained payloads when appending below the limits", () => {
    let reads = 0;
    const retained = event(1, "agent.toolCall.output", {
      get output() {
        reads += 1;
        return "existing payload";
      },
    });
    const current = boundBrowserSessionEventWindow([retained]);
    reads = 0;
    const next = appendBrowserSessionEventWindow(current, [event(2)]);
    expect(reads).toBe(0);
    expect(next.events[0]).toBe(retained);
    expect(next.bytes).toBe(new TextEncoder().encode(JSON.stringify(next.events)).byteLength);
    expect(current.events).toHaveLength(1);
  });
});

describe("boundBrowserSessionEventWindow", () => {
  test("retains both ends beyond the former count and byte limits", () => {
    const events = Array.from({ length: 10_100 }, (_, index) =>
      event(index + 1, "agent.toolCall.output", { output: "x".repeat(1024) }),
    );
    for (const direction of ["oldest", "newest"] as const) {
      const window = boundBrowserSessionEventWindow(events, { direction });
      expect(window.bytes).toBeGreaterThan(8 * 1024 * 1024);
      expect(window.events).toHaveLength(events.length);
      expect(window.events[0]).toBe(events[0]);
      expect(window.events.at(-1)).toBe(events.at(-1));
      expect(window.truncated).toBeFalse();
    }
  });
  test("preserves complete multibyte message and tool content above the old event limit", () => {
    const text = `START-${"界🙂 middle ".repeat(30_000)}-END`;
    const events = [
      event(1, "user.message", { text }),
      event(2, "agent.message.completed", { text }),
      event(3, "agent.toolCall.output", { id: "large-output", output: text }),
    ];
    const window = boundBrowserSessionEventWindow(events);
    expect(window.events).toEqual(events);
    expect(window.events[1]).toBe(events[1]);
    expect(window.truncated).toBeFalse();
    expect(buildTimeline(englishText, window.events)).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "agent-message", text })]),
    );
  });

  test("retains an event larger than the window alone without losing paging progress", () => {
    const huge = event(2, "agent.message.completed", {
      text: `START-${"x".repeat(SESSION_EVENT_BROWSER_MAX_BYTES + 1)}-END`,
    });
    for (const direction of ["newest", "oldest"] as const) {
      const events = direction === "newest" ? [event(1), huge] : [huge, event(3)];
      const window = boundBrowserSessionEventWindow(events, { direction });
      expect(window.events).toEqual([huge]);
      expect(window.events[0]).toBe(huge);
      expect(window.bytes).toBeGreaterThan(SESSION_EVENT_BROWSER_MAX_BYTES);
      expect(window.truncated).toBeTrue();
    }
  });

  test("preserves an oversized compact event and its exact cursor coverage", () => {
    const compact = event(9, "agent.message.delta", {
      coalescedUntil: 40_000,
      text: "界".repeat(100_000),
    });
    const window = boundBrowserSessionEventWindow([compact]);
    expect(window.events[0]).toBe(compact);
    expect(window.truncated).toBeFalse();
  });

  test("preserves a normal bounded retained receipt while enforcing the browser window", () => {
    const artifactId = "44444444-4444-4444-8444-444444444444";
    const receipt = {
      available: true as const,
      artifactId,
      kind: "tool_result" as const,
      contentType: "application/json",
      originalBytes: 4 * 1024 * 1024,
      sha256: "a".repeat(64),
      retainedAt: "2026-07-21T00:00:00.000Z",
      retention: { policy: "workspace_file" as const, expiresAt: null },
      retrieval: {
        method: "GET" as const,
        path: `/v1/workspaces/${WORKSPACE_ID}/artifacts/${artifactId}/content`,
        acceptRanges: "bytes" as const,
        maxRangeBytes: 1024 * 1024,
      },
    };
    const bounded = event(6, "agent.toolCall.output", {
      id: "call-retained",
      output: "bounded human preview",
      truncation: {
        truncated: true,
        surface: "durable_audit",
        reason: "payload_bytes_exceeded",
        originalBytes: 4 * 1024 * 1024,
        deliveredBytes: 1_024,
        omittedBytes: 4 * 1024 * 1024 - 1_024,
        estimatedOriginalTokens: 1024 * 1024,
        estimatedDeliveredTokens: 256,
        fullEvidence: receipt,
        details: [],
      },
    });
    const window = boundBrowserSessionEventWindow(
      [event(1), event(2), event(3), event(4), event(5), bounded],
      { maxCount: 3, maxBytes: 16 * 1024 },
    );

    expect(window.truncated).toBeTrue();
    expect(window.events).toHaveLength(3);
    expect(window.events.at(-1)).toBe(bounded);
    const latestPayload = window.events.at(-1)!.payload as Record<string, unknown>;
    expect(
      (
        latestPayload.truncation as {
          fullEvidence: unknown;
        }
      ).fullEvidence,
    ).toEqual(receipt);
    expect(window.bytes).toBeLessThanOrEqual(16 * 1024);
  });

  test("retains the newest exact byte-bounded suffix independently of the count cap", () => {
    const events = Array.from({ length: 3_000 }, (_, index) =>
      event(index + 1, "agent.message.completed", { text: "x".repeat(4_000) }),
    );
    const window = boundBrowserSessionEventWindow(events, { maxBytes: 8 * 1024 * 1024 });

    expect(window.truncated).toBeTrue();
    expect(window.events.length).toBeLessThan(events.length);
    expect(window.events.at(-1)?.sequence).toBe(3_000);
    expect(window.events[0]!.sequence).toBe(3_001 - window.events.length);
    expect(window.bytes).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(new TextEncoder().encode(JSON.stringify(window.events)).byteLength).toBe(window.bytes);
  });

  test("retains the oldest exact byte-bounded prefix for backward paging", () => {
    const events = Array.from({ length: 3_000 }, (_, index) =>
      event(index + 1, "agent.message.completed", { text: "x".repeat(4_000) }),
    );
    const window = boundBrowserSessionEventWindow(events, {
      direction: "oldest",
      maxBytes: 8 * 1024 * 1024,
    });

    expect(window.truncated).toBeTrue();
    expect(window.events.length).toBeLessThan(events.length);
    expect(window.events[0]?.sequence).toBe(1);
    expect(window.events.at(-1)?.sequence).toBe(window.events.length);
    expect(window.bytes).toBeLessThanOrEqual(8 * 1024 * 1024);
  });
});
