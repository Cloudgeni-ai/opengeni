/* ----------------------------------------------------------------------------
   The composer's offline send queue (`offlineSendQueue`, used by the phone
   app): a message sent without a connection waits on the device for as long
   as that lasts, goes out once with its idempotency key when the connection
   is back, keeps the order messages were written in, survives a remount,
   and lists the chats a host must send for while no screen has them open.
   -------------------------------------------------------------------------- */
import { beforeEach, describe, expect, test } from "bun:test";
import { OpenGeniApiError, type SessionEvent } from "@opengeni/sdk";

import { conversationTimeline } from "../src/conversation-timeline";
import {
  listPendingComposerSendTargets,
  subscribeComposerSends,
  useComposer,
} from "../src/hooks/use-composer";
import { SERVICE_UPDATING_CALM_WINDOW_MS } from "../src/lib/transient-retry";
import { fakeClient, WORKSPACE_ID } from "./fake-client";
import { actRun, flush, registerDom, renderHook } from "./render-hook";

registerDom({ clock: "virtual" });

// Unsent messages are kept per workspace and session for the life of the
// page; a session of each test's own keeps them from reaching later tests.
let sessionId = crypto.randomUUID();
beforeEach(() => {
  sessionId = crypto.randomUUID();
});

/** What the SDK throws for a write whose request never got an answer. */
const unreachableWrite = () =>
  new OpenGeniApiError(0, "", {
    code: "network_error",
    retryable: true,
    outcomeUnknown: true,
    mutation: true,
  });
/** What fetch throws on a phone with no connection. */
const unreachableRead = () => new TypeError("Network request failed");
/** What Expo's fetch (the phone app's) throws for a read with no connection. */
const expoUnreachableRead = () =>
  new Error('fetch failed: java.net.UnknownHostException: Unable to resolve host "example"');

function accepted(clientEventId: string | undefined, text: string, sequence = 1): SessionEvent {
  return {
    id: crypto.randomUUID(),
    sessionId,
    workspaceId: WORKSPACE_ID,
    sequence,
    type: "user.message",
    payload: { text },
    clientEventId,
    createdAt: new Date().toISOString(),
  } as unknown as SessionEvent;
}

/**
 * A server reached through a connection that can drop. It keeps every
 * accepted message once per client event ID, as the real API does, so a
 * test can tell a duplicate from a replay.
 */
function phoneServer() {
  const state = {
    online: true,
    /** The next write is accepted, but its answer never reaches the phone. */
    loseNextAnswer: false,
    /** Refuse writes for good (for example a message the API rejects). */
    refuse: null as ((text: string) => boolean) | null,
    /** How a read fails while offline. */
    readFailure: unreachableRead as () => Error,
    attempts: [] as string[],
    accepted: [] as SessionEvent[],
  };
  const client = fakeClient({
    sendMessage: async (_workspaceId, _sessionId, request) => {
      const input = typeof request === "string" ? { text: request } : request;
      state.attempts.push(input.text);
      if (!state.online) throw unreachableWrite();
      if (state.refuse?.(input.text)) {
        throw new OpenGeniApiError(
          400,
          JSON.stringify({ error: { code: "invalid_request", message: "Refused" } }),
          { mutation: true },
        );
      }
      let event = state.accepted.find((each) => each.clientEventId === input.clientEventId);
      if (!event) {
        event = accepted(input.clientEventId, input.text, state.accepted.length + 1);
        state.accepted.push(event);
      }
      if (state.loseNextAnswer) {
        state.loseNextAnswer = false;
        throw unreachableWrite();
      }
      return event as never;
    },
    listEvents: async () => {
      if (!state.online) throw state.readFailure();
      return [...state.accepted];
    },
    getComposerDraft: async () => {
      if (!state.online) throw state.readFailure();
      return {
        revision: 0,
        text: "",
        resources: [],
        model: "model-x",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sourceTurnId: null,
        sourceTurnVersion: null,
        updatedAt: null,
      } as never;
    },
  });
  return { state, client };
}

async function composer(client: ReturnType<typeof phoneServer>["client"], offline = true) {
  return await renderHook(
    () =>
      useComposer(sessionId, {
        client,
        workspaceId: WORKSPACE_ID,
        ...(offline ? { offlineSendQueue: true } : {}),
      }),
    undefined,
  );
}

/**
 * Put another storage object in place, as the phone app does per signed-in
 * account and per app process. Returns the way back.
 */
function swapStorage(entries: Map<string, string>): () => void {
  const original = Object.getOwnPropertyDescriptor(window, "sessionStorage");
  const storage = {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => void entries.set(key, value),
    removeItem: (key: string) => void entries.delete(key),
    clear: () => entries.clear(),
    key: (index: number) => [...entries.keys()][index] ?? null,
    get length() {
      return entries.size;
    },
  };
  Object.defineProperty(window, "sessionStorage", { configurable: true, value: storage });
  return () => {
    if (original) Object.defineProperty(window, "sessionStorage", original);
  };
}

async function sendText(hook: Awaited<ReturnType<typeof composer>>, text: string) {
  await actRun(() => hook.result.current.setValue(text));
  await actRun(() => hook.result.current.send());
  await flush(10);
}

describe("offline send queue", () => {
  test("a message sent offline waits past the update window and goes once when back", async () => {
    const server = phoneServer();
    const deliveryErrors: Error[] = [];
    const hook = await renderHook(
      () =>
        useComposer(sessionId, {
          client: server.client,
          workspaceId: WORKSPACE_ID,
          offlineSendQueue: true,
          onDeliveryError: (error) => void deliveryErrors.push(error),
        }),
      undefined,
    );
    try {
      await flush();
      server.state.online = false;
      await sendText(hook, "Sent from the tunnel");

      // Far longer than an update may take: still waiting, never failed.
      await flush(SERVICE_UPDATING_CALM_WINDOW_MS * 5);
      expect(hook.result.current.optimisticMessages).toHaveLength(1);
      expect(hook.result.current.optimisticMessages![0]).toMatchObject({
        text: "Sent from the tunnel",
        state: "sending",
        waiting: "connection",
      });
      expect(deliveryErrors).toEqual([]);
      expect(server.state.accepted).toEqual([]);

      // Back online: the next try comes at once, not after the backoff.
      server.state.online = true;
      await actRun(() => window.dispatchEvent(new Event("online")));
      await flush(50);
      expect(server.state.accepted.map((event) => event.payload)).toEqual([
        { text: "Sent from the tunnel" },
      ]);
      expect(hook.result.current.optimisticMessages).toEqual([]);
      expect(deliveryErrors).toEqual([]);
    } finally {
      await hook.unmount();
    }
  });

  test("messages written offline arrive once each, in the order written", async () => {
    const server = phoneServer();
    const hook = await composer(server.client);
    try {
      await flush();
      server.state.online = false;
      await sendText(hook, "first");
      await sendText(hook, "second");
      await sendText(hook, "third");
      await flush(60_000);
      expect(hook.result.current.optimisticMessages!.map((message) => message.waiting)).toEqual([
        "connection",
        "connection",
        "connection",
      ]);
      // Only the first was ever tried: the rest wait behind it.
      expect(new Set(server.state.attempts)).toEqual(new Set(["first"]));

      server.state.online = true;
      // The first answer is lost: the retry must find it, not post it again.
      server.state.loseNextAnswer = true;
      await flush(30_000);
      expect(server.state.accepted.map((event) => event.payload)).toEqual([
        { text: "first" },
        { text: "second" },
        { text: "third" },
      ]);
      expect(hook.result.current.optimisticMessages!.filter((m) => m.state !== "queued")).toEqual(
        [],
      );
    } finally {
      await hook.unmount();
    }
  });

  test("a failed message holds the ones behind it until it is removed", async () => {
    const server = phoneServer();
    server.state.refuse = (text) => text === "refused";
    const hook = await composer(server.client);
    try {
      await flush();
      await sendText(hook, "refused");
      await sendText(hook, "after");
      await flush(30_000);
      const [failed, behind] = hook.result.current.optimisticMessages!;
      expect(failed).toMatchObject({ text: "refused", state: "failed" });
      expect(behind).toMatchObject({ text: "after", state: "sending", waiting: "earlier" });
      expect(server.state.attempts).not.toContain("after");

      await actRun(() => hook.result.current.removeOptimisticMessage?.(failed!.clientEventId));
      await flush(1_000);
      expect(server.state.accepted.map((event) => event.payload)).toEqual([{ text: "after" }]);
    } finally {
      await hook.unmount();
    }
  });

  test("without the option a send still fails after the update window, as before", async () => {
    const server = phoneServer();
    const hook = await composer(server.client, false);
    try {
      await flush();
      server.state.online = false;
      await sendText(hook, "web send");
      await flush(SERVICE_UPDATING_CALM_WINDOW_MS * 2);
      expect(hook.result.current.optimisticMessages![0]).toMatchObject({ state: "failed" });
      expect(hook.result.current.optimisticMessages![0]!.waiting).toBeUndefined();
    } finally {
      await hook.unmount();
    }
  });

  test("on the phone app's fetch, offline status checks keep messages waiting, then all go in order", async () => {
    // Found on an Android emulator: Expo's fetch fails a read with a plain
    // Error, so the check of an unconfirmed send failed the message (and held
    // the ones behind it) instead of waiting for the connection.
    const server = phoneServer();
    server.state.readFailure = expoUnreachableRead;
    const hook = await composer(server.client);
    try {
      await flush();
      server.state.online = false;
      await sendText(hook, "first");
      await sendText(hook, "second");
      await sendText(hook, "third");
      // Several retries, each first checking whether "first" already arrived.
      await flush(SERVICE_UPDATING_CALM_WINDOW_MS * 3);
      expect(hook.result.current.optimisticMessages!.map((message) => message.state)).toEqual([
        "sending",
        "sending",
        "sending",
      ]);
      expect(hook.result.current.optimisticMessages!.map((message) => message.waiting)).toEqual([
        "connection",
        "connection",
        "connection",
      ]);

      server.state.online = true;
      await actRun(() => window.dispatchEvent(new Event("online")));
      await flush(30_000);
      expect(server.state.accepted.map((event) => event.payload)).toEqual([
        { text: "first" },
        { text: "second" },
        { text: "third" },
      ]);
      expect(hook.result.current.optimisticMessages!.filter((m) => m.state !== "queued")).toEqual(
        [],
      );
    } finally {
      await hook.unmount();
    }
  });

  test("a remount sends what an earlier mount left, exactly once", async () => {
    const server = phoneServer();
    const first = await composer(server.client);
    await flush();
    server.state.online = false;
    await sendText(first, "kept across a restart");
    await flush(5_000);
    await first.unmount();

    // Listed for a host to send while no screen has the chat open.
    expect(listPendingComposerSendTargets()).toContainEqual({
      workspaceId: WORKSPACE_ID,
      sessionId,
    });

    server.state.online = true;
    // The answer to the remount's send is lost once; it must still land once.
    server.state.loseNextAnswer = true;
    const second = await composer(server.client);
    try {
      await flush(30_000);
      expect(server.state.accepted.map((event) => event.payload)).toEqual([
        { text: "kept across a restart" },
      ]);
      expect(second.result.current.optimisticMessages!.filter((m) => m.state !== "queued")).toEqual(
        [],
      );
      expect(listPendingComposerSendTargets()).not.toContainEqual({
        workspaceId: WORKSPACE_ID,
        sessionId,
      });
    } finally {
      await second.unmount();
    }
  });

  test("a restored send waits for the chat's draft instead of failing", async () => {
    const server = phoneServer();
    const first = await composer(server.client);
    await flush();
    server.state.online = false;
    await sendText(first, "sent before the draft loads");
    await flush(1_000);
    await first.unmount();
    // As a send whose draft save was blocked leaves it: no revision yet.
    const storageKey = `opengeni.optimistic-sends.v1:${encodeURIComponent(
      `${WORKSPACE_ID}\u0000${sessionId}`,
    )}`;
    const kept = JSON.parse(window.sessionStorage.getItem(storageKey) ?? "[]") as Array<
      Record<string, unknown>
    >;
    expect(kept).toHaveLength(1);
    delete kept[0]!.expectedDraftRevision;
    // A new app process: the same stored entries in a fresh storage object.
    const restore = swapStorage(new Map([[storageKey, JSON.stringify(kept)]]));

    // Back online, but the chat's draft answers slowly after the remount.
    server.state.online = true;
    const draftRead = server.client.getComposerDraft.bind(server.client);
    server.client.getComposerDraft = async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      return await draftRead(...args);
    };
    const second = await composer(server.client);
    try {
      await flush(1_000);
      expect(second.result.current.optimisticMessages![0]).toMatchObject({ state: "sending" });
      await flush(10_000);
      expect(server.state.accepted.map((event) => event.payload)).toEqual([
        { text: "sent before the draft loads" },
      ]);
      expect(second.result.current.optimisticMessages!.filter((m) => m.state === "failed")).toEqual(
        [],
      );
    } finally {
      await second.unmount();
      restore();
    }
  });

  test("a chat whose next message failed is not listed for background sending", async () => {
    const server = phoneServer();
    server.state.refuse = () => true;
    const notified: number[] = [];
    const stop = subscribeComposerSends(() => void notified.push(1));
    const hook = await composer(server.client);
    try {
      await flush();
      await sendText(hook, "refused");
      await flush(1_000);
      expect(hook.result.current.optimisticMessages![0]).toMatchObject({ state: "failed" });
      expect(notified.length).toBeGreaterThan(0);
      expect(listPendingComposerSendTargets()).not.toContainEqual({
        workspaceId: WORKSPACE_ID,
        sessionId,
      });
    } finally {
      stop();
      await hook.unmount();
    }
  });

  test("another storage (another signed-in account) never sees these messages", async () => {
    const server = phoneServer();
    const hook = await composer(server.client);
    await flush();
    server.state.online = false;
    await sendText(hook, "only mine");
    await flush(1_000);
    await hook.unmount();
    const restore = swapStorage(new Map());
    try {
      expect(listPendingComposerSendTargets()).not.toContainEqual({
        workspaceId: WORKSPACE_ID,
        sessionId,
      });
      const otherAccount = await composer(server.client);
      try {
        await flush();
        expect(otherAccount.result.current.optimisticMessages).toEqual([]);
      } finally {
        await otherAccount.unmount();
      }
    } finally {
      restore();
    }
  });

  test("a message waiting on the device shows in the chat, even when it would queue", () => {
    const items = conversationTimeline(
      [],
      { queue: [], snapshot: null, acceptedSteers: [] },
      {
        optimisticMessages: [
          {
            clientEventId: "c1",
            delivery: "send",
            destination: "queue",
            text: "while the agent works",
            annotations: [],
            resources: [],
            occurredAt: new Date().toISOString(),
            state: "sending",
            waiting: "connection",
          },
          {
            clientEventId: "c2",
            delivery: "send",
            destination: "queue",
            text: "queued as usual",
            annotations: [],
            resources: [],
            occurredAt: new Date().toISOString(),
            state: "sending",
          },
        ],
      },
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "user-message",
      text: "while the agent works",
      delivery: { state: "sending", waiting: "connection" },
    });
  });
});
