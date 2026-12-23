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
import { listPendingComposerSendTargets } from "../src/hooks/use-composer/stored-operations";
import { subscribeComposerSends } from "../src/hooks/use-composer/send-notifications";
import { useComposer } from "../src/hooks/use-composer";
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
    /** The next status check never gets an answer (caught by a connection change). */
    hangNextCheck: false,
    /** Hung status checks whose request was aborted. */
    abortedChecks: 0,
    /**
     * Offline requests wait until the test fails them, as a phone's do: a
     * try can still be under way when the connection comes back.
     */
    slowOffline: false,
    failSlowRequest: null as (() => void) | null,
    attempts: [] as string[],
    accepted: [] as SessionEvent[],
  };
  const slowFailure = async () => {
    await new Promise<void>((resolve) => {
      state.failSlowRequest = resolve;
    });
    state.failSlowRequest = null;
  };
  const client = fakeClient({
    sendMessage: async (_workspaceId, _sessionId, request) => {
      const input = typeof request === "string" ? { text: request } : request;
      state.attempts.push(input.text);
      if (!state.online && state.slowOffline) {
        await slowFailure();
        throw unreachableWrite();
      }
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
    listEvents: async (_workspaceId, _sessionId, options) => {
      if (!state.online && state.slowOffline) {
        await slowFailure();
        throw state.readFailure();
      }
      if (!state.online) throw state.readFailure();
      if (state.hangNextCheck) {
        state.hangNextCheck = false;
        const signal = options?.signal;
        return await new Promise<never>((_, reject) => {
          signal?.addEventListener("abort", () => {
            state.abortedChecks += 1;
            reject(new DOMException("aborted", "AbortError"));
          });
        });
      }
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
        "earlier",
        "earlier",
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
        "earlier",
        "earlier",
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

  test("a try that outlasts the connection's return goes again at once, not after a backoff", async () => {
    // Found on an Android emulator: offline tries only fail at the request
    // time limit, so the connection was often back while one was under way.
    const server = phoneServer();
    server.state.slowOffline = true;
    const hook = await composer(server.client);
    try {
      await flush();
      server.state.online = false;
      await sendText(hook, "first");
      // Several slow failed tries: the backoff has grown to its longest.
      for (let attempt = 0; attempt < 4; attempt += 1) {
        await flush(10);
        await actRun(() => server.state.failSlowRequest?.());
        await flush(10_000);
      }
      expect(server.state.failSlowRequest).not.toBeNull();

      // Back while a try that started offline is still under way.
      server.state.online = true;
      await actRun(() => window.dispatchEvent(new Event("online")));
      await actRun(() => server.state.failSlowRequest?.());
      await flush(500);
      expect(server.state.accepted.map((event) => event.payload)).toEqual([{ text: "first" }]);
    } finally {
      await hook.unmount();
    }
  });

  test("a status check that never answers after reconnect does not hold the queue", async () => {
    // Found on an Android emulator: after airplane mode went off, messages
    // stayed "Waiting for connection" until the chat was reopened. The check
    // of the unconfirmed first message never got an answer, and every
    // message waited behind it.
    const server = phoneServer();
    const hook = await composer(server.client);
    try {
      await flush();
      server.state.online = false;
      await sendText(hook, "first");
      await sendText(hook, "second");
      await flush(30_000);
      expect(hook.result.current.optimisticMessages!.map((message) => message.waiting)).toEqual([
        "connection",
        "earlier",
      ]);

      server.state.online = true;
      server.state.hangNextCheck = true;
      await actRun(() => window.dispatchEvent(new Event("online")));
      await flush(60_000);
      // The check given up on is aborted, not left open.
      expect(server.state.abortedChecks).toBe(1);
      expect(server.state.accepted.map((event) => event.payload)).toEqual([
        { text: "first" },
        { text: "second" },
      ]);
      expect(hook.result.current.optimisticMessages!.filter((m) => m.state !== "queued")).toEqual(
        [],
      );
    } finally {
      await hook.unmount();
    }
  });

  test("leaving the chat aborts a status check still waiting; the message stays unconfirmed", async () => {
    const server = phoneServer();
    const storage = new Map<string, string>();
    const restore = swapStorage(storage);
    const hook = await composer(server.client);
    try {
      await flush();
      server.state.online = false;
      await sendText(hook, "first");
      await flush(30_000);
      server.state.online = true;
      server.state.hangNextCheck = true;
      await actRun(() => window.dispatchEvent(new Event("online")));
      await flush(1_000);
      expect(server.state.abortedChecks).toBe(0);
    } finally {
      await hook.unmount();
    }
    try {
      await flush();
      expect(server.state.abortedChecks).toBe(1);
      // Nothing was sent twice or lost: a new mount still holds it, unconfirmed.
      expect(server.state.accepted).toEqual([]);
      const again = await composer(server.client);
      try {
        await flush(60_000);
        expect(server.state.accepted.map((event) => event.payload)).toEqual([{ text: "first" }]);
      } finally {
        await again.unmount();
      }
    } finally {
      restore();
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

  test("a message waiting behind another can be removed; one already tried cannot", async () => {
    const server = phoneServer();
    const hook = await composer(server.client);
    try {
      await flush();
      server.state.online = false;
      await sendText(hook, "first");
      await sendText(hook, "second");
      await sendText(hook, "third");
      await flush(10_000);
      const [first, second] = hook.result.current.optimisticMessages!;
      expect(hook.result.current.optimisticMessages!.map((message) => message.waiting)).toEqual([
        "connection",
        "earlier",
        "earlier",
      ]);
      // "first" was tried and its answer never came: it may be on the server
      // already, so it stays, even between tries.
      await actRun(() => hook.result.current.removeOptimisticMessage?.(first!.clientEventId));
      // "second" was never tried: it goes.
      await actRun(() => hook.result.current.removeOptimisticMessage?.(second!.clientEventId));
      expect(hook.result.current.optimisticMessages!.map((message) => message.text)).toEqual([
        "first",
        "third",
      ]);

      server.state.online = true;
      await actRun(() => window.dispatchEvent(new Event("online")));
      await flush(30_000);
      expect(server.state.accepted.map((event) => event.payload)).toEqual([
        { text: "first" },
        { text: "third" },
      ]);
    } finally {
      await hook.unmount();
    }
  });

  test("a restored send waits through an offline draft read on the phone's fetch, then goes", async () => {
    await restoredWithoutDraft(async (server, second) => {
      await flush(2_000);
      // The connection comes back with the app in front and no other signal.
      server.state.online = true;
      await flush(60_000);
      expect(server.state.accepted.map((event) => event.payload)).toEqual([
        { text: "written offline" },
      ]);
      expect(second.result.current.optimisticMessages ?? []).toEqual([]);
    });
  });

  test("when the system says the connection is back, the draft is read again at once", async () => {
    await restoredWithoutDraft(async (server) => {
      // Long offline: the draft read's own retry is now far off.
      await flush(120_000);
      server.state.online = true;
      await actRun(() => window.dispatchEvent(new Event("online")));
      await flush(1_500);
      expect(server.state.accepted.map((event) => event.payload)).toEqual([
        { text: "written offline" },
      ]);
    });
  });

  /**
   * A send restored with no draft revision (its draft save was blocked
   * offline) into a chat mounted while still offline, where the phone's
   * fetch fails the draft read with Expo's error.
   */
  async function restoredWithoutDraft(
    check: (
      server: ReturnType<typeof phoneServer>,
      second: Awaited<ReturnType<typeof composer>>,
    ) => Promise<void>,
  ) {
    const server = phoneServer();
    server.state.readFailure = expoUnreachableRead;
    const first = await composer(server.client);
    await flush();
    server.state.online = false;
    await sendText(first, "written offline");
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
    const restore = swapStorage(new Map([[storageKey, JSON.stringify(kept)]]));
    // Mounted still offline: its first draft read fails with Expo's error.
    const second = await composer(server.client);
    try {
      await check(server, second);
    } finally {
      await second.unmount();
      restore();
    }
  }

  test("without the option, a restored send whose draft cannot be read does not wait for it", async () => {
    const server = phoneServer();
    const first = await composer(server.client, false);
    await flush();
    server.state.online = false;
    await actRun(() => first.result.current.setValue("restored"));
    await actRun(() => first.result.current.send());
    await flush(1_000);
    await first.unmount();
    const storageKey = `opengeni.optimistic-sends.v1:${encodeURIComponent(
      `${WORKSPACE_ID}\u0000${sessionId}`,
    )}`;
    const kept = JSON.parse(window.sessionStorage.getItem(storageKey) ?? "[]") as Array<
      Record<string, unknown>
    >;
    expect(kept).toHaveLength(1);
    delete kept[0]!.expectedDraftRevision;
    const restore = swapStorage(new Map([[storageKey, JSON.stringify(kept)]]));
    server.state.online = true;
    // The draft read fails for good (a plain 500 the API does not retry).
    server.client.getComposerDraft = async () => {
      throw new OpenGeniApiError(500, "", { retryable: false });
    };
    const second = await composer(server.client, false);
    try {
      await flush(SERVICE_UPDATING_CALM_WINDOW_MS + 30_000);
      expect(
        (second.result.current.optimisticMessages ?? []).filter((m) => m.state === "sending"),
      ).toEqual([]);
    } finally {
      await second.unmount();
      restore();
    }
  });

  test("editing a refused message keeps the ones behind it waiting; the edit goes first", async () => {
    const server = phoneServer();
    server.state.refuse = (text) => text === "too long";
    const hook = await composer(server.client);
    try {
      await flush();
      await sendText(hook, "too long");
      await sendText(hook, "after");
      await flush(30_000);
      const [failed] = hook.result.current.optimisticMessages!;
      expect(failed).toMatchObject({ text: "too long", state: "failed" });

      await actRun(() => hook.result.current.restoreOptimisticMessage?.(failed!.clientEventId));
      await flush(10_000);
      expect(hook.result.current.value).toBe("too long");
      expect(
        hook.result.current.optimisticMessages!.map((message) => [message.text, message.waiting]),
      ).toEqual([["after", "earlier"]]);
      expect(server.state.attempts).not.toContain("after");

      await sendText(hook, "short");
      await flush(30_000);
      expect(server.state.accepted.map((event) => event.payload)).toEqual([
        { text: "short" },
        { text: "after" },
      ]);
    } finally {
      await hook.unmount();
    }
  });

  test("clearing the box to retype an edit keeps its place; leaving it empty lets the rest go", async () => {
    const server = phoneServer();
    server.state.refuse = (text) => text === "too long";
    const hook = await composer(server.client);
    try {
      await flush();
      await sendText(hook, "too long");
      await sendText(hook, "after");
      await flush(30_000);
      const [failed] = hook.result.current.optimisticMessages!;
      await actRun(() => hook.result.current.restoreOptimisticMessage?.(failed!.clientEventId));
      await flush(1_000);
      expect(server.state.attempts).not.toContain("after");

      // Select all, delete, retype: the edit still goes first.
      await actRun(() => hook.result.current.setValue(""));
      await flush(3_000);
      expect(server.state.attempts).not.toContain("after");
      await sendText(hook, "fixed");
      await flush(30_000);
      expect(server.state.accepted.map((event) => event.payload)).toEqual([
        { text: "fixed" },
        { text: "after" },
      ]);

      // Taken back again and left empty: the ones behind it go.
      server.state.refuse = (text) => text === "again too long";
      await sendText(hook, "again too long");
      await sendText(hook, "later");
      await flush(30_000);
      const refused = hook.result.current.optimisticMessages!.find(
        (message) => message.state === "failed",
      );
      await actRun(() => hook.result.current.restoreOptimisticMessage?.(refused!.clientEventId));
      await flush(1_000);
      await actRun(() => hook.result.current.setValue(""));
      await flush(90_000);
      expect(server.state.accepted.map((event) => event.payload)).toEqual([
        { text: "fixed" },
        { text: "after" },
        { text: "later" },
      ]);
    } finally {
      await hook.unmount();
    }
  });

  test("after a restart, a message never tried can still be removed; the one tried cannot", async () => {
    const server = phoneServer();
    const first = await composer(server.client);
    await flush();
    server.state.online = false;
    await sendText(first, "tried");
    await sendText(first, "never tried");
    await flush(5_000);
    await first.unmount();

    const second = await composer(server.client);
    try {
      await flush(100);
      const removable = conversationTimeline(
        [],
        { queue: [], snapshot: null, acceptedSteers: [] },
        second.result.current,
      ).map((item) => item.kind === "user-message" && item.delivery?.onRemove !== undefined);
      expect(second.result.current.optimisticMessages!.map((m) => m.waiting)).toEqual([
        "connection",
        "earlier",
      ]);
      expect(removable).toEqual([false, true]);
      await actRun(() =>
        second.result.current.removeOptimisticMessage?.(
          second.result.current.optimisticMessages![1]!.clientEventId,
        ),
      );
      await actRun(() =>
        second.result.current.removeOptimisticMessage?.(
          second.result.current.optimisticMessages![0]!.clientEventId,
        ),
      );
      expect(second.result.current.optimisticMessages!.map((m) => m.text)).toEqual(["tried"]);

      server.state.online = true;
      await actRun(() => window.dispatchEvent(new Event("online")));
      await flush(30_000);
      expect(server.state.accepted.map((event) => event.payload)).toEqual([{ text: "tried" }]);
    } finally {
      await second.unmount();
    }
  });

  test("after a restart, a message that waited for the connection says so before its next try", async () => {
    const server = phoneServer();
    const first = await composer(server.client);
    await flush();
    server.state.online = false;
    await sendText(first, "still offline");
    await flush(5_000);
    await first.unmount();

    // The next try is slow to settle: the status must not vanish meanwhile.
    const slow =
      <A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
      async (...args: A): Promise<R> => {
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        return await call(...args);
      };
    server.client.sendMessage = slow(server.client.sendMessage.bind(server.client));
    server.client.listEvents = slow(server.client.listEvents.bind(server.client));
    const second = await composer(server.client);
    try {
      await flush(100);
      expect(second.result.current.optimisticMessages![0]).toMatchObject({
        text: "still offline",
        state: "sending",
        waiting: "connection",
      });
    } finally {
      await second.unmount();
    }
  });

  test("a restored send whose draft read is refused for good fails with Retry; the rest wait", async () => {
    const server = phoneServer();
    const first = await composer(server.client);
    await flush();
    server.state.online = false;
    await sendText(first, "first");
    await sendText(first, "second");
    await flush(1_000);
    await first.unmount();
    const storageKey = `opengeni.optimistic-sends.v1:${encodeURIComponent(
      `${WORKSPACE_ID}\u0000${sessionId}`,
    )}`;
    const kept = JSON.parse(window.sessionStorage.getItem(storageKey) ?? "[]") as Array<
      Record<string, unknown>
    >;
    expect(kept).toHaveLength(2);
    for (const entry of kept) delete entry.expectedDraftRevision;
    const restore = swapStorage(new Map([[storageKey, JSON.stringify(kept)]]));
    server.state.online = true;
    const draftRead = server.client.getComposerDraft.bind(server.client);
    // A plain 500 the API does not retry.
    server.client.getComposerDraft = async () => {
      throw new OpenGeniApiError(500, "", { retryable: false });
    };
    const failures: string[] = [];
    const second = await renderHook(
      () =>
        useComposer(sessionId, {
          client: server.client,
          workspaceId: WORKSPACE_ID,
          offlineSendQueue: true,
          onDeliveryError: (_error, input, delivery) =>
            void failures.push(`${delivery}:${input.text}`),
        }),
      undefined,
    );
    try {
      await flush(SERVICE_UPDATING_CALM_WINDOW_MS + 30_000);
      const messages = second.result.current.optimisticMessages!;
      expect(messages.map((m) => [m.text, m.state])).toEqual([
        ["first", "failed"],
        ["second", "sending"],
      ]);
      expect(messages[0]!.retryable).toBe(true);
      const actions = conversationTimeline(
        [],
        { queue: [], snapshot: null, acceptedSteers: [] },
        second.result.current,
      ).map((item) =>
        item.kind === "user-message"
          ? [item.delivery?.onRetry !== undefined, item.delivery?.onRemove !== undefined]
          : null,
      );
      expect(actions[0]).toEqual([true, true]);
      expect(failures).toEqual(["send:first"]);
      expect(server.state.accepted).toEqual([]);

      // Once the draft can be read, Retry sends both, in order.
      server.client.getComposerDraft = draftRead;
      await actRun(() =>
        second.result.current.retryOptimisticMessage?.(messages[0]!.clientEventId),
      );
      await flush(30_000);
      expect(server.state.accepted.map((event) => event.payload)).toEqual([
        { text: "first" },
        { text: "second" },
      ]);
    } finally {
      await second.unmount();
      restore();
    }
  });

  test("after a restart, a status check refused for good is reported, and stays unconfirmed", async () => {
    const server = phoneServer();
    const first = await composer(server.client);
    await flush();
    server.state.online = false;
    await sendText(first, "tried before the restart");
    await flush(5_000);
    await first.unmount();

    server.state.online = true;
    server.client.listEvents = async () => {
      throw new OpenGeniApiError(
        403,
        JSON.stringify({ error: { code: "forbidden", message: "Forbidden" } }),
        {},
      );
    };
    const failures: string[] = [];
    const second = await renderHook(
      () =>
        useComposer(sessionId, {
          client: server.client,
          workspaceId: WORKSPACE_ID,
          offlineSendQueue: true,
          onDeliveryError: (_error, input, delivery) =>
            void failures.push(`${delivery}:${input.text}`),
        }),
      undefined,
    );
    try {
      await flush(30_000);
      expect(second.result.current.optimisticMessages![0]).toMatchObject({
        text: "tried before the restart",
        state: "failed",
        outcomeUnknown: true,
      });
      expect(failures).toEqual(["send:tried before the restart"]);
      expect(server.state.accepted).toEqual([]);
    } finally {
      await second.unmount();
    }
  });

  test("an unconfirmed message on the phone reads plainly; its reference stays stored", async () => {
    const storedUnconfirmed = (id: string) => {
      const key = `${WORKSPACE_ID}\u0000${id}`;
      window.sessionStorage.setItem(
        `opengeni.optimistic-sends.v1:${encodeURIComponent(key)}`,
        JSON.stringify([
          {
            clientEventId: crypto.randomUUID(),
            delivery: "send",
            destination: "chat",
            text: "check the logs",
            annotations: [],
            resources: [],
            occurredAt: new Date().toISOString(),
            state: "failed",
            outcomeUnknown: true,
            correlationId: "ref-1234",
            input: { text: "check the logs" },
            hasMcpCredentialUpdates: false,
          },
        ]),
      );
    };
    const server = phoneServer();
    server.state.online = false;
    storedUnconfirmed(sessionId);
    const phone = await composer(server.client);
    try {
      await flush(10);
      expect(phone.result.current.optimisticMessages![0]).toMatchObject({
        error: "Couldn't confirm it was sent.",
        correlationId: "ref-1234",
      });
    } finally {
      await phone.unmount();
    }

    // Elsewhere the line keeps its reference, as before.
    sessionId = crypto.randomUUID();
    storedUnconfirmed(sessionId);
    const web = await composer(server.client, false);
    try {
      await flush(10);
      expect(web.result.current.optimisticMessages![0]!.error).toBe(
        "Couldn't confirm it was sent. Reference: ref-1234.",
      );
    } finally {
      await web.unmount();
    }
  });

  test("a send that settles after another account's storage is in place writes nothing there", async () => {
    // The phone app installs the next account's storage while the previous
    // account's chat may still have a request in flight.
    const server = phoneServer();
    const hook = await composer(server.client);
    // Every key ever written there, even one removed again later.
    const written: string[] = [];
    const other = new (class extends Map<string, string> {
      override set(key: string, value: string) {
        written.push(key);
        return super.set(key, value);
      }
    })();
    let restore = () => undefined as void;
    try {
      await flush();
      server.state.online = false;
      await sendText(hook, "first");
      await sendText(hook, "second");
      await flush(1_000);

      server.state.online = true;
      const send = server.client.sendMessage.bind(server.client);
      server.client.sendMessage = async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        return await send(...args);
      };
      await actRun(() => window.dispatchEvent(new Event("online")));
      await flush(500);
      restore = swapStorage(other);
      await flush(10_000);
      expect(
        written.filter(
          (key) =>
            key.startsWith("opengeni.optimistic-sends.v1:") ||
            key.startsWith("opengeni.pending-composer.v1:"),
        ),
      ).toEqual([]);
      expect(listPendingComposerSendTargets()).not.toContainEqual({
        workspaceId: WORKSPACE_ID,
        sessionId,
      });
    } finally {
      await hook.unmount();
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

  test("a message waiting behind another that an earlier version may have tried is not removable", () => {
    const waitingMessage = (clientEventId: string, outcomeUnknown: boolean) => ({
      clientEventId,
      delivery: "send" as const,
      destination: "chat" as const,
      text: clientEventId,
      annotations: [],
      resources: [],
      occurredAt: new Date().toISOString(),
      state: "sending" as const,
      waiting: "earlier" as const,
      outcomeUnknown,
    });
    const items = conversationTimeline(
      [],
      { queue: [], snapshot: null, acceptedSteers: [] },
      {
        optimisticMessages: [waitingMessage("never-tried", false), waitingMessage("tried", true)],
        removeOptimisticMessage: () => undefined,
      },
    );
    const removable = items.map(
      (item) => item.kind === "user-message" && item.delivery?.onRemove !== undefined,
    );
    expect(removable).toEqual([true, false]);
  });
});
