import { expect, test } from "bun:test";
import { act, useState } from "react";
import { OpenGeniApiError, type ChatClient, type SessionEvent } from "@opengeni/sdk";
import { useComposer, type ComposerControllerState } from "@opengeni/react/session";
import { flush, registerDom, renderComponent } from "../../react/test/render-hook";
import { fakeClient, WORKSPACE_ID } from "../../react/test/fake-client";
import type { OpenGeniReactNativeAdapters } from "../src/adapters";
import { OpenGeniReactNativeProvider } from "../src/environment";
import { OpenGeniNativePendingSends, useNativeOpenChat } from "../src/pending-sends";

/*
 * Messages written without a connection are sent by the app once it is
 * back, while their chat is closed and after a restart, exactly once; a chat
 * that is open sends its own.
 */
registerDom({ clock: "virtual" });

// The environment replaces the global crypto with one that calls these
// adapters, so they must use the original.
const systemCrypto = globalThis.crypto;

/** One device's storage; a new adapters object over it is a new app process. */
function adapters(storage: Map<string, string>): OpenGeniReactNativeAdapters {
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
      keys: () => [...storage.keys()],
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

function server() {
  const state = { online: true, refuse: false, attempts: 0, accepted: [] as SessionEvent[] };
  const client = fakeClient({
    sendMessage: async (_workspaceId, sessionId, request) => {
      const input = typeof request === "string" ? { text: request } : request;
      state.attempts += 1;
      if (!state.online) {
        throw new OpenGeniApiError(0, "", {
          code: "network_error",
          retryable: true,
          outcomeUnknown: true,
          mutation: true,
        });
      }
      if (state.refuse) {
        throw new OpenGeniApiError(
          400,
          JSON.stringify({ error: { code: "invalid_request", message: "Refused" } }),
          { mutation: true },
        );
      }
      let event = state.accepted.find((each) => each.clientEventId === input.clientEventId);
      if (!event) {
        event = {
          id: crypto.randomUUID(),
          sessionId,
          workspaceId: WORKSPACE_ID,
          sequence: state.accepted.length + 1,
          type: "user.message",
          payload: { text: input.text },
          clientEventId: input.clientEventId,
          createdAt: new Date().toISOString(),
        } as unknown as SessionEvent;
        state.accepted.push(event);
      }
      return event as never;
    },
    listEvents: async () => {
      if (!state.online) throw new TypeError("Network request failed");
      return [...state.accepted];
    },
  });
  return { state, client };
}

function Chat({
  client,
  sessionId,
  onComposer,
}: {
  client: ReturnType<typeof server>["client"];
  sessionId: string;
  onComposer: (composer: ComposerControllerState) => void;
}) {
  onComposer(useComposer(sessionId, { client, workspaceId: WORKSPACE_ID, offlineSendQueue: true }));
  return null;
}

/** Write a message offline in a chat, then leave the chat. */
async function leaveUnsent(
  storage: Map<string, string>,
  api: ReturnType<typeof server>,
  sessionId: string,
  text: string,
) {
  let composer: ComposerControllerState | undefined;
  const view = await renderComponent(
    <OpenGeniReactNativeProvider adapters={adapters(storage)}>
      <Chat client={api.client} sessionId={sessionId} onComposer={(next) => (composer = next)} />
    </OpenGeniReactNativeProvider>,
  );
  await flush(10);
  api.state.online = false;
  await act(async () => composer!.setValue(text));
  await act(async () => void composer!.send());
  await flush(2_000);
  expect(composer!.optimisticMessages![0]).toMatchObject({ text, waiting: "connection" });
  await view.unmount();
  await flush(10);
}

test("after a restart, a closed chat's unsent message goes once when the connection is back", async () => {
  const storage = new Map<string, string>();
  const api = server();
  const sessionId = crypto.randomUUID();
  await leaveUnsent(storage, api, sessionId, "written in the tunnel");

  // A new app process, still offline: nothing is lost, nothing is sent.
  const restarted = await renderComponent(
    <OpenGeniReactNativeProvider adapters={adapters(storage)}>
      <OpenGeniNativePendingSends client={api.client as unknown as ChatClient} />
    </OpenGeniReactNativeProvider>,
  );
  try {
    await flush(60_000);
    expect(api.state.accepted).toEqual([]);

    api.state.online = true;
    await flush(10_000);
    expect(api.state.accepted.map((event) => event.payload)).toEqual([
      { text: "written in the tunnel" },
    ]);
    expect([...storage.keys()].some((key) => key.startsWith("opengeni.optimistic-sends"))).toBe(
      false,
    );
    await flush(60_000);
    expect(api.state.accepted).toHaveLength(1);
  } finally {
    await restarted.unmount();
  }
});

test("after a restart, a closed chat whose send check is refused for good is reported once", async () => {
  const storage = new Map<string, string>();
  const api = server();
  const sessionId = crypto.randomUUID();
  await leaveUnsent(storage, api, sessionId, "tried in the tunnel");
  api.state.online = true;
  // Whether the earlier try arrived cannot be checked: access was revoked.
  api.client.listEvents = async () => {
    throw new OpenGeniApiError(
      403,
      JSON.stringify({ error: { code: "forbidden", message: "Forbidden" } }),
      {},
    );
  };
  const failed: Array<{ workspaceId: string; sessionId: string }> = [];
  const view = await renderComponent(
    <OpenGeniReactNativeProvider adapters={adapters(storage)}>
      <OpenGeniNativePendingSends
        client={api.client as unknown as ChatClient}
        onSendFailed={(target) => void failed.push(target)}
      />
    </OpenGeniReactNativeProvider>,
  );
  try {
    await flush(60_000);
    expect(failed).toEqual([{ workspaceId: WORKSPACE_ID, sessionId }]);
    expect(api.state.accepted).toEqual([]);
  } finally {
    await view.unmount();
  }
});

function OpenChat({ sessionId }: { sessionId: string }) {
  useNativeOpenChat(WORKSPACE_ID, sessionId);
  return null;
}

test("a closed chat's message refused when sent later is reported once, and holds", async () => {
  const storage = new Map<string, string>();
  const api = server();
  const sessionId = crypto.randomUUID();
  await leaveUnsent(storage, api, sessionId, "refused later");
  api.state.online = true;
  api.state.refuse = true;
  const failed: Array<{ workspaceId: string; sessionId: string }> = [];
  const view = await renderComponent(
    <OpenGeniReactNativeProvider adapters={adapters(storage)}>
      <OpenGeniNativePendingSends
        client={api.client as unknown as ChatClient}
        onSendFailed={(target) => void failed.push(target)}
      />
    </OpenGeniReactNativeProvider>,
  );
  try {
    await flush(60_000);
    expect(failed).toEqual([{ workspaceId: WORKSPACE_ID, sessionId }]);
    expect(api.state.accepted).toEqual([]);
    // Kept for the person to retry or remove in the chat.
    expect([...storage.keys()].some((key) => key.startsWith("opengeni.optimistic-sends"))).toBe(
      true,
    );
  } finally {
    await view.unmount();
  }
});

test("the app leaves an open chat's messages to that chat", async () => {
  const storage = new Map<string, string>();
  const api = server();
  const sessionId = crypto.randomUUID();
  await leaveUnsent(storage, api, sessionId, "for the open chat");
  api.state.online = true;
  const attemptsBefore = api.state.attempts;

  let close: () => void = () => undefined;
  function App() {
    const [open, setOpen] = useState(true);
    close = () => setOpen(false);
    return (
      <>
        {open ? <OpenChat sessionId={sessionId} /> : null}
        <OpenGeniNativePendingSends client={api.client as unknown as ChatClient} />
      </>
    );
  }
  const view = await renderComponent(
    <OpenGeniReactNativeProvider adapters={adapters(storage)}>
      <App />
    </OpenGeniReactNativeProvider>,
  );
  try {
    await flush(10_000);
    expect(api.state.attempts).toBe(attemptsBefore);

    await act(async () => close());
    await flush(10_000);
    expect(api.state.accepted.map((event) => event.payload)).toEqual([
      { text: "for the open chat" },
    ]);
  } finally {
    await view.unmount();
  }
});
