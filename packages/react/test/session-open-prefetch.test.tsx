// Opening a chat from the rail reads its detail and newest conversation window
// while the pointer rests on the link. The chat's own first reads take those
// reads once, within a few seconds, instead of reading again; the detail read
// keeps its real start for causal ordering; later reads (refreshes) always
// read anew; a failed read ahead is read again by the open.
import type { ChatSession as Session, GetSessionOptions, SessionEvent } from "@opengeni/sdk";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";

import { SessionChannelProjectionAuthority } from "../src/app/lib/session-pins";
import {
  keepSessionOpenReads,
  prefetchSessionOpen,
  SESSION_OPEN_HOVER_INTENT_MS,
  useSessionOpenPrefetch,
} from "../src/app/lib/session-open-prefetch";
import { prefetchLatestSessionWindow } from "../src/hooks/use-session-events/prefetch";
import { useSessionEvents } from "../src/hooks/use-session-events";
import { useSession } from "../src/hooks/use-session";
import {
  prefetchSessionDetail,
  readFreshSessionDetail,
  SESSION_OPEN_PREFETCH_TTL_MS,
} from "../src/lib/session-detail-read";
import { createOpenGeniText } from "../src/messages/runtime";
import { fakeClient, SESSION_ID, WORKSPACE_ID } from "./fake-client";
import { actRun, flush, registerDom, renderHook } from "./render-hook";

registerDom();

const t = createOpenGeniText();

afterEach(() => {
  setSystemTime();
});

function session(lastSequence: number): Session {
  return {
    id: SESSION_ID,
    workspaceId: WORKSPACE_ID,
    lastSequence,
    status: "idle",
    title: "Chat",
  } as unknown as Session;
}

/** A detail source whose reads are counted and stamped like the app's client. */
function detailSource(options: { fail?: number } = {}) {
  let reads = 0;
  let clock = 100;
  const source = {
    getSession: async (_workspaceId: string, _sessionId: string, read?: GetSessionOptions) => {
      reads += 1;
      read?.onRequestStart?.(++clock);
      if (options.fail === reads) throw new Error("read failed");
      return session(reads);
    },
  };
  return { source, reads: () => reads };
}

describe("session detail read ahead", () => {
  test("the open's first read takes it once, with its real start", async () => {
    const { source, reads } = detailSource();
    prefetchSessionDetail(source, WORKSPACE_ID, SESSION_ID);
    // A second rest on the link does not read again.
    prefetchSessionDetail(source, WORKSPACE_ID, SESSION_ID);
    expect(reads()).toBe(1);
    const starts: Array<number | undefined> = [];
    let adopted = 0;
    const opened = await readFreshSessionDetail(source, WORKSPACE_ID, SESSION_ID, {
      opening: true,
      onRequestStart: (startedAt) => starts.push(startedAt),
      onAdoptedPrefetch: () => (adopted += 1),
    });
    expect(opened.lastSequence).toBe(1);
    expect(reads()).toBe(1);
    expect(starts).toEqual([101]);
    expect(adopted).toBe(1);
    // Taken once: the next open reads anew.
    await readFreshSessionDetail(source, WORKSPACE_ID, SESSION_ID, { opening: true });
    expect(reads()).toBe(2);
  });

  test("a refresh never takes a read started before it", async () => {
    const { source, reads } = detailSource();
    prefetchSessionDetail(source, WORKSPACE_ID, SESSION_ID);
    const refreshed = await readFreshSessionDetail(source, WORKSPACE_ID, SESSION_ID);
    expect(reads()).toBe(2);
    expect(refreshed.lastSequence).toBe(2);
  });

  test("a failed or expired read ahead is read again by the open", async () => {
    const failing = detailSource({ fail: 1 });
    prefetchSessionDetail(failing.source, WORKSPACE_ID, SESSION_ID);
    let adopted = false;
    const opened = await readFreshSessionDetail(failing.source, WORKSPACE_ID, SESSION_ID, {
      opening: true,
      onAdoptedPrefetch: () => (adopted = true),
    });
    expect(opened.lastSequence).toBe(2);
    expect(failing.reads()).toBe(2);
    // The open read the chat itself, so it is its own read, not an adopted one.
    expect(adopted).toBe(false);

    const stale = detailSource();
    const now = Date.now();
    setSystemTime(new Date(now));
    prefetchSessionDetail(stale.source, WORKSPACE_ID, SESSION_ID);
    setSystemTime(new Date(now + SESSION_OPEN_PREFETCH_TTL_MS + 1));
    const fresh = await readFreshSessionDetail(stale.source, WORKSPACE_ID, SESSION_ID, {
      opening: true,
    });
    expect(stale.reads()).toBe(2);
    expect(fresh.lastSequence).toBe(2);
  });

  test("an aborted open stops waiting for the read ahead", async () => {
    let release: (value: Session) => void = () => {};
    const source = {
      getSession: () =>
        new Promise<Session>((resolve) => {
          release = resolve;
        }),
    };
    prefetchSessionDetail(source, WORKSPACE_ID, SESSION_ID);
    const controller = new AbortController();
    const read = readFreshSessionDetail(source, WORKSPACE_ID, SESSION_ID, {
      opening: true,
      signal: controller.signal,
    });
    controller.abort();
    await expect(read).rejects.toBeDefined();
    release(session(1));
  });

  test("a detail read keeps the start the client stamped on the shared clock", () => {
    const authority = new SessionChannelProjectionAuthority();
    const owner = {};
    const startedAt = authority.beginRead();
    // A project move commits between the read's start and the open.
    const move = authority.beginRead();
    const generation = authority.beginDetailRead(
      owner,
      { id: SESSION_ID, workspaceId: WORKSPACE_ID },
      startedAt,
    );
    expect(generation).toBe(startedAt);
    expect(generation).toBeLessThan(move);
    // Without a stamp (or with one the clock never gave) the read starts now.
    expect(authority.beginDetailRead(owner, { id: SESSION_ID, workspaceId: WORKSPACE_ID })).toBe(
      move + 1,
    );
    expect(
      authority.beginDetailRead(owner, { id: SESSION_ID, workspaceId: WORKSPACE_ID }, 10_000),
    ).toBe(move + 2);
  });

  test("useSession's first read takes the read ahead and passes its start to beginRead", async () => {
    const { source, reads } = detailSource();
    const client = fakeClient({ getSession: source.getSession as never });
    prefetchSessionDetail(client, WORKSPACE_ID, SESSION_ID);
    const starts: Array<number | undefined> = [];
    const beginRead = (startedAt?: number) => {
      starts.push(startedAt);
      return startedAt ?? 0;
    };
    const hook = await renderHook(
      () => useSession(SESSION_ID, { client, workspaceId: WORKSPACE_ID, events: [], beginRead }),
      undefined,
    );
    try {
      await flush(10);
      // The read ahead (started at 101) draws the chat; one read of the
      // open's own confirms it in the background, and only that one may
      // decide uploads.
      expect(starts).toEqual([101, 102]);
      expect(hook.result.current.session?.lastSequence).toBe(2);
      expect(reads()).toBe(2);
      expect(hook.result.current.readRevision).toBeGreaterThan(0);
      expect(hook.result.current.ownReadRevision).toBeGreaterThan(0);
      await actRun(async () => await hook.result.current.refresh());
      expect(reads()).toBe(3);
    } finally {
      await hook.unmount();
    }
  });

  test("a read taken from the read ahead is not the open's own", async () => {
    let finishConfirm!: (value: Session) => void;
    let calls = 0;
    const client = fakeClient({
      getSession: (async () => {
        calls += 1;
        if (calls === 1) return session(1);
        return await new Promise<Session>((resolve) => {
          finishConfirm = resolve;
        });
      }) as never,
    });
    prefetchSessionDetail(client, WORKSPACE_ID, SESSION_ID);
    const hook = await renderHook(
      () => useSession(SESSION_ID, { client, workspaceId: WORKSPACE_ID, events: [] }),
      undefined,
    );
    try {
      await flush(10);
      expect(hook.result.current.session?.lastSequence).toBe(1);
      expect(hook.result.current.ownReadRevision).toBe(0);
      await actRun(async () => finishConfirm(session(2)));
      await flush(10);
      expect(hook.result.current.session?.lastSequence).toBe(2);
      expect(hook.result.current.ownReadRevision).toBeGreaterThan(0);
    } finally {
      await hook.unmount();
    }
  });
});

function event(sequence: number): SessionEvent {
  return {
    id: `evt-${sequence}`,
    workspaceId: WORKSPACE_ID,
    sessionId: SESSION_ID,
    sequence,
    type: "user.message",
    payload: { text: `m-${sequence}`, routing: "accepted_for_execution" },
    occurredAt: new Date(1_750_000_000_000 + sequence).toISOString(),
    clientEventId: null,
    turnId: null,
  } as SessionEvent;
}

function eventClient() {
  const store = Array.from({ length: 5 }, (_, index) => event(index + 1));
  const windowReads: number[] = [];
  const client = fakeClient({
    getQueue: async () => ({ items: [] }) as never,
    getSession: async () => session(5),
    listEvents: async (_workspaceId, _sessionId, options = {}) => {
      if (options.before === Number.MAX_SAFE_INTEGER) windowReads.push(Date.now());
      const before = options.before ?? Number.MAX_SAFE_INTEGER;
      return store.filter((item) => item.sequence < before).slice(-(options.limit ?? 500));
    },
    streamEvents: () => (async function* () {})(),
  });
  return { client, windowReads };
}

describe("conversation window read ahead", () => {
  test("the open's first window is the one read ahead", async () => {
    const { client, windowReads } = eventClient();
    prefetchLatestSessionWindow(t, client, WORKSPACE_ID, SESSION_ID);
    prefetchLatestSessionWindow(t, client, WORKSPACE_ID, SESSION_ID);
    expect(windowReads).toHaveLength(1);
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    try {
      await flush(20);
      expect(hook.result.current.events.map((item) => item.sequence)).toEqual([1, 2, 3, 4, 5]);
      expect(windowReads).toHaveLength(1);
      // A read ahead that arrives once the chat is open reads nothing.
      prefetchLatestSessionWindow(t, client, WORKSPACE_ID, SESSION_ID);
      expect(windowReads).toHaveLength(1);
    } finally {
      await hook.unmount();
    }
  });

  test("without a read ahead the open reads its window itself", async () => {
    const { client, windowReads } = eventClient();
    const hook = await renderHook(
      () => useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    try {
      await flush(20);
      expect(windowReads).toHaveLength(1);
    } finally {
      await hook.unmount();
    }
  });
});

describe("rail link read ahead", () => {
  test("a resting mouse reads ahead after the intent delay; passing over reads nothing", async () => {
    let reads = 0;
    const client = fakeClient({
      getSession: async () => {
        reads += 1;
        return session(1);
      },
    });
    const hook = await renderHook(
      () => useSessionOpenPrefetch(client, WORKSPACE_ID, SESSION_ID, true),
      undefined,
    );
    try {
      const mouse = { pointerType: "mouse" } as never;
      hook.result.current.onPointerEnter?.(mouse);
      hook.result.current.onPointerLeave?.();
      await new Promise((resolve) => setTimeout(resolve, SESSION_OPEN_HOVER_INTENT_MS + 20));
      expect(reads).toBe(0);
      hook.result.current.onPointerEnter?.(mouse);
      await new Promise((resolve) => setTimeout(resolve, SESSION_OPEN_HOVER_INTENT_MS + 20));
      expect(reads).toBe(1);
    } finally {
      await hook.unmount();
    }
  });

  test("a press reads ahead at once, and an open chat's link reads nothing", async () => {
    let reads = 0;
    const client = fakeClient({
      getSession: async () => {
        reads += 1;
        return session(1);
      },
    });
    const other = "33333333-3333-4333-8333-333333333333";
    const hook = await renderHook(
      () => ({
        open: useSessionOpenPrefetch(client, WORKSPACE_ID, SESSION_ID, false),
        other: useSessionOpenPrefetch(client, WORKSPACE_ID, other, true),
      }),
      undefined,
    );
    try {
      expect(hook.result.current.open).toEqual({});
      hook.result.current.other.onPointerDown?.({ pointerType: "mouse", button: 0 } as never);
      expect(reads).toBe(1);
      prefetchSessionOpen(t, client, WORKSPACE_ID, other);
      expect(reads).toBe(1);
    } finally {
      await hook.unmount();
    }
  });

  test("a finger reads ahead when it lifts on the link, never while it scrolls the list", async () => {
    let reads = 0;
    const client = fakeClient({
      getSession: async () => {
        reads += 1;
        return session(1);
      },
    });
    const hook = await renderHook(
      () => useSessionOpenPrefetch(client, WORKSPACE_ID, SESSION_ID, true),
      undefined,
    );
    try {
      const touch = { pointerType: "touch", button: 0 } as never;
      // A scroll: the finger lands on the row, then the browser cancels the pointer.
      hook.result.current.onPointerDown?.(touch);
      expect(reads).toBe(0);
      // A tap: the finger lifts on the row, just before the link opens.
      hook.result.current.onPointerDown?.(touch);
      hook.result.current.onPointerUp?.(touch);
      expect(reads).toBe(1);
    } finally {
      await hook.unmount();
    }
  });

  test("a right-click or a new-tab click reads nothing ahead", async () => {
    let reads = 0;
    const client = fakeClient({
      getSession: async () => {
        reads += 1;
        return session(1);
      },
    });
    const hook = await renderHook(
      () => useSessionOpenPrefetch(client, WORKSPACE_ID, SESSION_ID, true),
      undefined,
    );
    try {
      hook.result.current.onPointerDown?.({ pointerType: "mouse", button: 2 } as never);
      hook.result.current.onPointerDown?.({ pointerType: "mouse", button: 1 } as never);
      hook.result.current.onPointerDown?.({
        pointerType: "mouse",
        button: 0,
        metaKey: true,
      } as never);
      hook.result.current.onPointerDown?.({
        pointerType: "mouse",
        button: 0,
        ctrlKey: true,
      } as never);
      expect(reads).toBe(0);
    } finally {
      await hook.unmount();
    }
  });

  test("resting on another link cancels the reads the last rest started", async () => {
    const signals = new Map<string, AbortSignal | undefined>();
    const client = fakeClient({
      getSession: async (_workspaceId: string, sessionId: string, read?: GetSessionOptions) => {
        signals.set(sessionId, read?.signal);
        return session(1);
      },
    });
    const other = "44444444-4444-4444-8444-444444444444";
    const hook = await renderHook(
      () => ({
        first: useSessionOpenPrefetch(client, WORKSPACE_ID, SESSION_ID, true),
        second: useSessionOpenPrefetch(client, WORKSPACE_ID, other, true),
      }),
      undefined,
    );
    try {
      const mouse = { pointerType: "mouse" } as never;
      hook.result.current.first.onPointerEnter?.(mouse);
      await new Promise((resolve) => setTimeout(resolve, SESSION_OPEN_HOVER_INTENT_MS + 20));
      expect(signals.get(SESSION_ID)?.aborted).toBe(false);
      hook.result.current.first.onPointerLeave?.();
      hook.result.current.second.onPointerEnter?.(mouse);
      await new Promise((resolve) => setTimeout(resolve, SESSION_OPEN_HOVER_INTENT_MS + 20));
      expect(signals.get(SESSION_ID)?.aborted).toBe(true);
      expect(signals.get(other)?.aborted).toBe(false);
      // A press keeps the second link's reads: the open is about to take them.
      hook.result.current.second.onPointerDown?.({ pointerType: "mouse", button: 0 } as never);
      hook.result.current.first.onPointerEnter?.(mouse);
      await new Promise((resolve) => setTimeout(resolve, SESSION_OPEN_HOVER_INTENT_MS + 20));
      expect(signals.get(other)?.aborted).toBe(false);
    } finally {
      await hook.unmount();
    }
  });

  test("a chat opened without pressing its link keeps the reads its rest started", async () => {
    const signals = new Map<string, AbortSignal | undefined>();
    const client = fakeClient({
      getSession: async (_workspaceId: string, sessionId: string, read?: GetSessionOptions) => {
        signals.set(sessionId, read?.signal);
        return session(1);
      },
    });
    const first = "55555555-5555-4555-8555-555555555555";
    const other = "66666666-6666-4666-8666-666666666666";
    const hook = await renderHook(
      () => ({
        first: useSessionOpenPrefetch(client, WORKSPACE_ID, first, true),
        second: useSessionOpenPrefetch(client, WORKSPACE_ID, other, true),
      }),
      undefined,
    );
    try {
      const mouse = { pointerType: "mouse" } as never;
      hook.result.current.first.onPointerEnter?.(mouse);
      await new Promise((resolve) => setTimeout(resolve, SESSION_OPEN_HOVER_INTENT_MS + 20));
      // Opened with Enter on the row, or from another link: the page claims them.
      keepSessionOpenReads(WORKSPACE_ID, first);
      hook.result.current.first.onPointerLeave?.();
      hook.result.current.second.onPointerEnter?.(mouse);
      await new Promise((resolve) => setTimeout(resolve, SESSION_OPEN_HOVER_INTENT_MS + 20));
      expect(signals.get(first)?.aborted).toBe(false);
      expect(signals.get(other)?.aborted).toBe(false);
    } finally {
      await hook.unmount();
    }
  });
});
