import { describe, expect, test } from "bun:test";
import { useEffect, useState, type ReactNode } from "react";
import type { Session, SessionEvent, SessionQueueSnapshot } from "@opengeni/sdk";
import { OpenGeniProvider } from "../../react/src/provider";
import { retainSharedQueries } from "../../react/src/hooks/shared-query";
import { mountWithRealScheduling, registerDom } from "../../react/test/render-hook";
import { fakeClient, SESSION_ID, WORKSPACE_ID } from "../../react/test/fake-client";
import { recordObservedSessionSequence } from "../../sdk/src/session-sequence";
import type { OpenGeniReactNativeAdapters } from "../src/adapters";
import { OpenGeniReactNativeProvider } from "../src/environment";
import {
  useOpenGeniNativeSession,
  type OpenGeniNativeSessionClient,
} from "../src/use-native-session";

registerDom();

// Every GET answers after this delay, like a network round trip.
const READ_DELAY_MS = 40;

function adapters(): OpenGeniReactNativeAdapters {
  const storage = new Map<string, string>();
  // Mounting the provider replaces the global with this adapter.
  const systemCrypto = globalThis.crypto;
  return {
    lifecycle: { currentState: () => "active", subscribe: () => () => undefined },
    persistence: {
      hydrate: async () => undefined,
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => void storage.set(key, value),
      removeItem: (key) => void storage.delete(key),
      clear: () => storage.clear(),
      flush: async () => undefined,
      invalidate: async () => undefined,
    },
    crypto: {
      randomUUID: () => systemCrypto.randomUUID(),
      sha256Hex: async () => "00".repeat(32),
    },
    files: {
      pickDocuments: async () => [],
      pickImages: async () => [],
      readBytes: async () => new Uint8Array(),
    },
    fetch: globalThis.fetch,
  };
}

function event(
  sequence: number,
  type: string,
  payload: Record<string, unknown> = {},
): SessionEvent {
  return {
    id: `event-${sequence}`,
    workspaceId: WORKSPACE_ID,
    sessionId: SESSION_ID,
    sequence,
    type,
    payload,
    occurredAt: "2026-10-17T00:00:00.000Z",
    clientEventId: null,
    turnId: type.startsWith("turn.") || type.startsWith("agent.") ? "turn-1" : null,
  } as SessionEvent;
}

// A settled conversation: a prompt, a reply, a title and status changes. Its
// tail contains events every read hook watches (turn, status and title).
const HISTORY: SessionEvent[] = [
  event(1, "session.created"),
  event(2, "user.message", { text: "Hello" }),
  event(3, "session.status.changed", { status: "running" }),
  event(4, "turn.started"),
  event(5, "agent.message.completed", { text: "Hi there", messageId: "m-1" }),
  event(6, "session.title_set", { title: "Greeting", source: "agent" }),
  event(7, "turn.completed"),
  event(8, "session.status.changed", { status: "idle" }),
];

const SESSION = {
  id: SESSION_ID,
  workspaceId: WORKSPACE_ID,
  status: "idle",
  lastSequence: 8,
  activeTurnId: null,
  title: "Greeting",
  titleSource: "agent",
} as unknown as Session;

function queueSnapshot(): SessionQueueSnapshot {
  return {
    version: 3,
    effectiveControl: { controlVersion: 1 },
    activePersonalConnections: [],
    stoppingPreviousAttempt: false,
    items: [],
    pendingInputs: [],
    pendingInputAttachment: null,
  } as unknown as SessionQueueSnapshot;
}

type Server = {
  client: OpenGeniNativeSessionClient;
  reads: string[];
  /** Reopen the live stream, as a reconnect does. */
  reconnect: () => void;
};

/**
 * A recording client. `observedSequence` is what the projection reads report
 * (the SDK records it from the X-OpenGeni-Session-Sequence header); null is a
 * server or proxy that does not report it.
 */
function server(observedSequence: number | null): Server {
  const reads: string[] = [];
  const opens = new Set<() => void>();
  const delayed =
    <T,>(method: string, value: () => T) =>
    async (..._args: unknown[]): Promise<T> => {
      reads.push(method);
      await new Promise((resolve) => setTimeout(resolve, READ_DELAY_MS));
      const result = value();
      if (observedSequence !== null) {
        recordObservedSessionSequence(result, String(observedSequence));
      }
      return result;
    };
  const client = fakeClient({
    getClientConfig: delayed("getClientConfig", () => ({}) as never),
    getSession: delayed("getSession", () => ({ ...SESSION })),
    getQueue: delayed("getQueue", queueSnapshot),
    getComposerDraft: delayed("getComposerDraft", () => ({
      revision: 0,
      text: "",
      resources: [],
      model: "model-x",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sourceTurnId: null,
      sourceTurnVersion: null,
      updatedAt: null,
    })) as never,
    listEvents: delayed("listEvents", () => [...HISTORY]) as never,
    listHumanInputRequests: delayed("listHumanInputRequests", () => []) as never,
    getGoal: delayed("getGoal", () => null) as never,
    getSessionLineage: delayed("getSessionLineage", () => ({
      ancestors: [],
      children: [],
      truncated: false,
    })) as never,
    streamEvents: ((_workspaceId: string, _sessionId: string, options: any) => {
      reads.push("streamEvents");
      // A live stream that opens, delivers nothing and ends when aborted.
      const announceOpen = () => options?.onOpen?.();
      return {
        [Symbol.asyncIterator]() {
          let opened = false;
          return {
            next: async (): Promise<IteratorResult<SessionEvent>> => {
              if (!opened) {
                opened = true;
                opens.add(announceOpen);
                announceOpen();
              }
              await new Promise<void>((resolve) =>
                options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
              );
              opens.delete(announceOpen);
              return { done: true, value: undefined };
            },
          };
        },
      };
    }) as never,
  }) as unknown as OpenGeniNativeSessionClient;
  return {
    client,
    reads,
    reconnect: () => {
      for (const announce of opens) announce();
    },
  };
}

type Open = {
  /** Reads per method, by name. */
  reads: Record<string, number>;
  /** The first render already showed the timeline (no spinner). */
  paintedAtFirstRender: boolean;
  /** Milliseconds from mount until the timeline was on screen. */
  firstPaintMs: number | null;
  unmount: () => Promise<void>;
};

function counts(reads: readonly string[]): Record<string, number> {
  const result: Record<string, number> = {};
  for (const read of reads) result[read] = (result[read] ?? 0) + 1;
  return result;
}

async function settle(ms = 400): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** Mount the native session screen's controller and let its reads settle. */
async function open(
  backend: Server,
  wrap: (node: ReactNode) => ReactNode = (node) => node,
): Promise<Open> {
  backend.reads.length = 0;
  const startedAt = performance.now();
  let firstPaintMs: number | null = null;
  let renders = 0;
  let paintedAtFirstRender = false;
  function Probe() {
    const controller = useOpenGeniNativeSession({
      client: backend.client,
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
    });
    const painted = !controller.initialLoading && controller.timeline.length > 0;
    renders += 1;
    if (renders === 1) paintedAtFirstRender = painted;
    useEffect(() => {
      if (painted && firstPaintMs === null) firstPaintMs = performance.now() - startedAt;
    }, [painted]);
    return null;
  }
  const mounted = mountWithRealScheduling(
    <OpenGeniReactNativeProvider adapters={nativeAdapters}>
      {wrap(<Probe />)}
    </OpenGeniReactNativeProvider>,
  );
  await settle();
  return {
    reads: counts(backend.reads),
    paintedAtFirstRender,
    firstPaintMs,
    unmount: async () => {
      await mounted.unmount();
      // The native provider restores its browser-compatible globals a tick later.
      await settle(10);
    },
  };
}

const nativeAdapters = adapters();

const ONE_READ_EACH = {
  listEvents: 1,
  getSession: 1,
  getQueue: 1,
  getComposerDraft: 1,
  listHumanInputRequests: 1,
  getGoal: 1,
  getSessionLineage: 1,
  streamEvents: 1,
};

describe("opening a conversation in the native session screen", () => {
  test("reads each resource once when every read reports the sequence it reflects", async () => {
    const backend = server(SESSION.lastSequence);
    const cold = await open(backend);
    await cold.unmount();
    expect(cold.reads).toEqual(ONE_READ_EACH);
    expect(cold.paintedAtFirstRender).toBe(false);
    expect(cold.firstPaintMs).not.toBeNull();
  });

  test("re-reads a projection once when the loaded tail holds an event after its read", async () => {
    // The projections were read at sequence 6; the tail then shows the turn
    // completing (7) and the session going idle (8). The detail row is at 8.
    const backend = server(6);
    const cold = await open(backend);
    await cold.unmount();
    expect(cold.reads).toEqual({
      ...ONE_READ_EACH,
      getQueue: 2,
      listHumanInputRequests: 2,
      getSessionLineage: 2,
    });
  });

  test("keeps re-reading after historical events when the server does not report a sequence", async () => {
    const backend = server(null);
    const cold = await open(backend);
    await cold.unmount();
    expect(cold.reads).toEqual({
      ...ONE_READ_EACH,
      getQueue: 2,
      listHumanInputRequests: 2,
      getSessionLineage: 2,
    });
  });

  test("reopening draws the last timeline at once and still reads each resource once", async () => {
    const backend = server(SESSION.lastSequence);
    const release = retainSharedQueries(backend.client);
    try {
      const cold = await open(backend);
      await cold.unmount();
      const reopen = await open(backend);
      await reopen.unmount();
      expect(cold.paintedAtFirstRender).toBe(false);
      expect(reopen.paintedAtFirstRender).toBe(true);
      expect(reopen.reads).toEqual(ONE_READ_EACH);
    } finally {
      release();
    }
  });

  test("keeps nothing for a reopen unless the host retains reads for its client", async () => {
    const backend = server(SESSION.lastSequence);
    const cold = await open(backend);
    await cold.unmount();
    const reopen = await open(backend);
    await reopen.unmount();
    expect(reopen.paintedAtFirstRender).toBe(false);
  });

  test("inside OpenGeniProvider the first stream open re-reads nothing, and a reconnect repairs", async () => {
    const backend = server(SESSION.lastSequence);
    const withProvider = (node: ReactNode) => (
      <OpenGeniProvider client={backend.client as never} workspaceId={WORKSPACE_ID}>
        {node}
      </OpenGeniProvider>
    );
    const opened = await open(backend, withProvider);
    // The provider's API-contract check reads the client config once.
    expect(opened.reads).toEqual({ ...ONE_READ_EACH, getClientConfig: 1 });
    backend.reads.length = 0;
    backend.reconnect();
    await settle();
    await opened.unmount();
    const repaired = counts(backend.reads);
    expect(repaired.getSession).toBe(1);
    expect(repaired.getQueue).toBe(1);
    expect(repaired.listHumanInputRequests).toBe(1);
    expect(repaired.getSessionLineage).toBe(1);
  });
});

describe("reading a conversation in the native session screen", () => {
  test("only what the reader has seen is acknowledged; a reply that arrives off screen stays unread", async () => {
    const backend = server(8);
    const acknowledged: unknown[] = [];
    Object.assign(backend.client, {
      getSession: async () => ({ ...SESSION, unread: true }),
      updateSessionAttention: async (
        _workspaceId: string,
        _sessionId: string,
        request: unknown,
      ) => {
        acknowledged.push(request);
        return {};
      },
    });
    let setSeen: (value: number | null) => void = () => undefined;
    function Probe() {
      const [seen, set] = useState<number | null>(null);
      setSeen = set;
      useOpenGeniNativeSession({
        client: backend.client,
        workspaceId: WORKSPACE_ID,
        sessionId: SESSION_ID,
        readThrough: seen,
      });
      return null;
    }
    const mounted = mountWithRealScheduling(
      <OpenGeniReactNativeProvider adapters={nativeAdapters}>
        <Probe />
      </OpenGeniReactNativeProvider>,
    );
    try {
      await settle();
      // Nothing shown yet (or the screen covered): nothing is acknowledged.
      expect(acknowledged).toEqual([]);
      // Shown through the question before the reply (5 is the answer, 7 its
      // turn's end): the reply stays unread, so its push can still go.
      setSeen(4);
      await settle(50);
      expect(acknowledged).toEqual([{ unread: false, acknowledgedThroughSequence: 4 }]);
      setSeen(8);
      await settle(50);
      expect(acknowledged.at(-1)).toEqual({ unread: false, acknowledgedThroughSequence: 8 });
    } finally {
      await mounted.unmount();
      await settle(10);
    }
  });
});

describe("uploads from the native session screen", () => {
  test("a private chat's attachments are Only me, as in the web app; a shared chat's are the workspace's", async () => {
    for (const [tenancy, expected] of [
      [{ visibility: "private" }, "personal"],
      [{ visibility: "workspace" }, "workspace"],
    ] as const) {
      const backend = server(8);
      const scopes: unknown[] = [];
      Object.assign(backend.client, {
        getSession: async () => ({ ...SESSION, tenancy }),
        uploadFile: async (_workspaceId: string, input: { scope?: unknown }) => {
          scopes.push(input.scope);
          return new Promise(() => undefined);
        },
      });
      let addFiles: ((files: never[]) => Promise<void>) | null = null;
      let loaded = false;
      function Probe() {
        const controller = useOpenGeniNativeSession({
          client: backend.client,
          workspaceId: WORKSPACE_ID,
          sessionId: SESSION_ID,
        });
        addFiles = controller.attachments.addFiles as never;
        loaded = controller.session.session !== null && controller.session.session !== undefined;
        return null;
      }
      const mounted = mountWithRealScheduling(
        <OpenGeniReactNativeProvider adapters={nativeAdapters}>
          <Probe />
        </OpenGeniReactNativeProvider>,
      );
      try {
        await settle();
        expect(loaded).toBe(true);
        // The upload never settles here: only its request matters.
        void addFiles!([
          {
            id: "doc-1",
            uri: "file:///doc-1.txt",
            name: "doc-1.txt",
            contentType: "text/plain",
            sizeBytes: 0,
            kind: "document",
          } as never,
        ]);
        await settle(50);
        expect(scopes).toEqual([expected]);
      } finally {
        await mounted.unmount();
        await settle(10);
      }
    }
  });
});

describe("returning to a conversation from the background", () => {
  /** A backend whose log grows, streaming whatever is after each cursor. */
  function growing() {
    const log = [...HISTORY];
    const backend = server(null);
    const cursors: number[] = [];
    const wakes = new Set<() => void>();
    Object.assign(backend.client, {
      getSession: async () => ({ ...SESSION, lastSequence: log.at(-1)!.sequence }),
      listEventPage: undefined,
      listEvents: async (
        _workspaceId: string,
        _sessionId: string,
        options: { after?: number; before?: number; limit?: number } = {},
      ) => {
        const limit = options.limit ?? 100;
        const rows = log.filter(
          (row) =>
            row.sequence > (options.after ?? 0) && row.sequence < (options.before ?? Infinity),
        );
        return options.after !== undefined && options.before === undefined
          ? rows.slice(0, limit)
          : rows.slice(-limit);
      },
      streamEvents: async function* (
        _workspaceId: string,
        _sessionId: string,
        options: { after?: number; signal?: AbortSignal; onOpen?: () => void },
      ) {
        let cursor = options.after ?? 0;
        cursors.push(cursor);
        options.onOpen?.();
        while (!options.signal?.aborted) {
          const next = log.find((row) => row.sequence > cursor);
          if (next) {
            cursor = next.sequence;
            yield next;
            continue;
          }
          await new Promise<void>((resolve) => {
            wakes.add(resolve);
            options.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
        }
      },
    });
    return {
      client: backend.client,
      cursors,
      append: (...rows: SessionEvent[]) => {
        log.push(...rows);
        for (const wake of wakes) wake();
        wakes.clear();
      },
      head: () => log.at(-1)!.sequence,
    };
  }

  test("opens at the newest messages, without streaming what it missed", async () => {
    const backend = growing();
    let state: "active" | "background" = "active";
    const listeners = new Set<(next: "active" | "background") => void>();
    const move = (next: "active" | "background") => {
      state = next;
      for (const listener of listeners) listener(next);
    };
    const lifecycleAdapters: OpenGeniReactNativeAdapters = {
      ...adapters(),
      lifecycle: {
        currentState: () => state,
        subscribe: (listener) => {
          listeners.add(listener as never);
          return () => listeners.delete(listener as never);
        },
      },
    };
    let shown: SessionEvent[] = [];
    function Probe() {
      const controller = useOpenGeniNativeSession({
        client: backend.client,
        workspaceId: WORKSPACE_ID,
        sessionId: SESSION_ID,
      });
      shown = controller.events;
      return null;
    }
    const mounted = mountWithRealScheduling(
      <OpenGeniReactNativeProvider adapters={lifecycleAdapters}>
        <Probe />
      </OpenGeniReactNativeProvider>,
    );
    try {
      await settle();
      expect(backend.cursors).toEqual([8]);
      move("background");
      await settle(50);
      // A long run of steps and its answer happen while the app is away.
      const steps = Array.from({ length: 3_000 }, (_, index) =>
        event(9 + index, "agent.toolCall.output", { id: `call-${index}`, output: "ok" }),
      );
      backend.append(
        ...steps,
        event(3_009, "agent.message.completed", { text: "All done", messageId: "m-2" }),
      );
      move("active");
      await settle();
      expect(backend.cursors.slice(1)).toEqual([backend.head()]);
      expect(shown.at(-1)?.payload).toMatchObject({ text: "All done" });
      // What happens next streams in once, after everything else.
      backend.append(event(3_010, "user.message", { text: "Thanks" }));
      await settle(200);
      const sequences = shown.map((row) => row.sequence);
      expect(sequences.at(-1)).toBe(3_010);
      expect(sequences).toEqual([...new Set(sequences)].sort((a, b) => a - b));
    } finally {
      await mounted.unmount();
      await settle(10);
    }
  });
});

test("an answer that came too late is not a session error, as refreshing can't clear it", async () => {
  const backend = server(SESSION.lastSequence);
  let failure: Error | null = null;
  Object.assign(backend.client, {
    submitHumanInputResponse: async () => {
      if (failure) throw failure;
      return {
        ...event(9, "user.humanInputResponse", {
          requestId: "request-1",
          response: { outcome: "answered", answers: [{ questionId: "color", values: ["red"] }] },
        }),
        clientEventId: "ann",
      };
    },
  });
  let controller!: ReturnType<typeof useOpenGeniNativeSession>;
  function Probe() {
    controller = useOpenGeniNativeSession({
      client: backend.client,
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
    });
    return null;
  }
  const mounted = mountWithRealScheduling(
    <OpenGeniReactNativeProvider adapters={nativeAdapters}>
      <Probe />
    </OpenGeniReactNativeProvider>,
  );
  await settle();
  const blue = {
    outcome: "answered" as const,
    answers: [{ questionId: "color", values: ["blue"] }],
  };
  expect(await controller.humanInput.respond("request-1", blue)).toBeNull();
  await settle(100);
  expect(controller.humanInput.mutationError?.name).toBe("AnswerNotUsedError");
  expect(controller.error).toBeNull();

  // Any other failed answer still is one.
  failure = new Error("offline");
  await controller.humanInput.respond("request-1", blue);
  await settle(100);
  expect(controller.error?.message).toBe("offline");
  await mounted.unmount();
  await settle(10);
});
