import { expect, test } from "bun:test";
import { act, useState } from "react";
import {
  OpenGeniApiError,
  type ChatClient,
  type FileAsset,
  type SendMessageInput,
  type SessionEvent,
  type SubmitComposerDraftRequest,
} from "@opengeni/sdk";
import { useComposer, type ComposerControllerState } from "@opengeni/react/session";
import { actRun, flush, registerDom, renderComponent } from "../../react/test/render-hook";
import { fakeClient, fakeTurn, WORKSPACE_ID } from "../../react/test/fake-client";
import {
  createHydratedPersistenceAdapter,
  type OpenGeniReactNativeAdapters,
} from "../src/adapters";
import { OpenGeniReactNativeProvider } from "../src/environment";
import { OpenGeniNativePendingSends, useNativeOpenChat } from "../src/pending-sends";
import {
  useOpenGeniNativeSession,
  type OpenGeniNativeSessionClient,
} from "../src/use-native-session";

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

async function openNative(
  composerOptions: Parameters<typeof useOpenGeniNativeSession>[0]["composerOptions"],
  storage = new Map<string, string>(),
  sessionId = crypto.randomUUID(),
  running = false,
  device = adapters(storage),
) {
  const { state, client } = server();
  const requests: SubmitComposerDraftRequest[] = [];
  const submit = client.submitComposerDraft;
  client.submitComposerDraft = async (workspace, session, request) => {
    requests.push(request);
    return submit(workspace, session, request);
  };
  client.getSession = async () =>
    ({ id: sessionId, status: running ? "running" : "idle" }) as never;
  client.getQueue = async () => ({ items: [], pendingInputs: [] }) as never;
  client.listHumanInputRequests = async () => [];
  client.findGoal = async () => null;
  client.getSessionLineage = async () => ({ ancestors: [], children: [], truncated: false });
  client.streamEvents = async function* (_workspace, _session, options) {
    await new Promise<void>((resolve) =>
      options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
    );
    yield* [];
  };
  client.steerMessage = async (workspace, session, input) => ({
    accepted: await client.sendMessage(workspace, session, input),
    turn: fakeTurn({ sessionId }),
    routing: "accepted_for_steering",
    replay: false,
    interruptionCount: 0,
    receipt: {} as never,
  });
  let current!: ReturnType<typeof useOpenGeniNativeSession>;
  function Probe() {
    current = useOpenGeniNativeSession({
      client: client as unknown as OpenGeniNativeSessionClient<ChatClient>,
      workspaceId: WORKSPACE_ID,
      sessionId,
      composerOptions,
      busySend: running ? "steer" : "queue",
      readThrough: null,
      offlineSendQueue: true,
    });
    return null;
  }
  const view = await renderComponent(
    <OpenGeniReactNativeProvider adapters={device}>
      <Probe />
    </OpenGeniReactNativeProvider>,
  );
  await flush(10);
  return { ...view, chat: () => current, requests, client, state, storage, sessionId };
}

function phone(storage: Map<string, string>, principal = "first") {
  const device = adapters(storage);
  const writes = {
    blocked: false,
    delay: Promise.resolve(),
  };
  device.persistence = createHydratedPersistenceAdapter(
    {
      getAllKeys: async () => [...storage.keys()],
      multiGet: async (keys) => keys.map((key) => [key, storage.get(key) ?? null] as const),
      setItem: async (key, value) => {
        await writes.delay;
        if (writes.blocked) throw new Error("write failed");
        storage.set(key, value);
      },
      removeItem: async (key) => void storage.delete(key),
    },
    principal,
  );
  const listeners = new Set<(state: "active" | "background") => void>();
  let state: "active" | "background" = "active";
  device.lifecycle = {
    currentState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    device,
    writes,
    background: () => {
      state = "background";
      for (const listener of listeners) listener(state);
    },
  };
}

for (const running of [false, true]) {
  test(`optional context is collected on tap and confirmed before ${running ? "Steer" : "Send"}`, async () => {
    const storage = new Map<string, string>();
    const { device, writes } = phone(storage);
    const submitted: SendMessageInput[] = [];
    const lookedUp: string[] = [];
    const base = JSON.stringify({ selection: "one" });
    const completed = JSON.stringify({ selection: "one", reading: 42 });
    let finish!: (value: string) => void;
    let persist!: () => void;
    const view = await openNative(
      {
        sendExtras: { modelContext: base, hostAttachmentId: "one" },
        prepareModelContext: ({ clientEventId, modelContext }) => {
          lookedUp.push(clientEventId);
          return new Promise<string>((resolve) => {
            finish = resolve;
          }).then((reading) =>
            JSON.stringify({ ...JSON.parse(modelContext!), reading: Number(reading) }),
          );
        },
        onSubmitted: (_text, input) => void submitted.push(input),
      },
      storage,
      undefined,
      running,
      device,
    );
    try {
      await actRun(() => view.chat().composer.setValue("question"));
      expect(lookedUp).toEqual([]);
      let sent!: Promise<boolean>;
      await actRun(() => {
        sent = view.chat().composer.send();
        expect(submitted).toHaveLength(1);
        expect(lookedUp).toEqual([submitted[0]!.clientEventId!]);
      });
      await flush(100);
      expect(view.chat().composer.value).toBe("");
      expect(view.chat().composer.optimisticMessages![0]?.text).toBe("question");
      expect(view.requests).toHaveLength(0);
      writes.delay = new Promise<void>((resolve) => {
        persist = resolve;
      });
      await actRun(() => finish("42"));
      await flush(100);
      expect(view.requests).toHaveLength(0);
      expect(JSON.stringify(view.chat().composer.optimisticMessages)).not.toContain("selection");
      await actRun(() => persist());
      await flush(100);
      expect(await sent).toBe(true);
      expect(view.requests).toHaveLength(1);
      expect(view.requests[0]).toMatchObject({
        clientEventId: lookedUp[0],
        modelContext: completed,
        delivery: running ? "steer_or_send" : "send",
      });
      expect(view.requests[0]).not.toHaveProperty("contextSnapshot");
      expect(submitted[0]!.modelContext).toBe(base);
    } finally {
      await view.unmount();
    }
  });
}

test("complete context is opaque; missing, blank, failed and oversized results retain the base", async () => {
  const storage = new Map<string, string>();
  const { device } = phone(storage);
  const base = "original selection";
  const limit = "x".repeat(32768);
  const results = [null, "  ", new Error("declined"), `${limit}x`, limit, "replacement"];
  const seen: (string | undefined)[] = [];
  const view = await openNative(
    {
      sendExtras: { modelContext: base },
      prepareModelContext: async ({ modelContext }) => {
        const result = results[seen.length];
        seen.push(modelContext);
        if (result instanceof Error) throw result;
        return result ?? null;
      },
    },
    storage,
    undefined,
    false,
    device,
  );
  try {
    for (const _result of results) {
      await actRun(() => view.chat().composer.send("question"));
      await flush(120);
    }
    expect(seen).toEqual(results.map(() => base));
    expect(view.requests.map((r) => r.modelContext)).toEqual([
      base,
      base,
      base,
      base,
      limit,
      "replacement",
    ]);
  } finally {
    await view.unmount();
  }
});

test("identical messages capture at tap even out of order; neither an error nor a late answer transfers context", async () => {
  const storage = new Map<string, string>();
  const { device } = phone(storage);
  const finish: ((value: string) => void)[] = [];
  const ids: string[] = [];
  const view = await openNative(
    {
      prepareModelContext: async ({ clientEventId }) => {
        ids.push(clientEventId);
        if (ids.length === 3) throw new Error("declined");
        return new Promise<string>((resolve) => finish.push(resolve));
      },
    },
    storage,
    undefined,
    false,
    device,
  );
  try {
    await actRun(async () => {
      const composer = view.chat().composer;
      await Promise.all([composer.send("same"), composer.send("same"), composer.send("same")]);
      expect(new Set(ids).size).toBe(3);
    });
    await actRun(() => finish[1]!("second"));
    await flush(200);
    expect(view.requests).toHaveLength(0);
    await actRun(() => finish[0]!("first"));
    await flush(500);
    expect(view.requests.map((r) => [r.clientEventId, r.modelContext])).toEqual([
      [ids[0], "first"],
      [ids[1], "second"],
      [ids[2], undefined],
    ]);
  } finally {
    await view.unmount();
  }
});

test("a legacy adapter cannot confirm a prepared message with flush alone", async () => {
  const view = await openNative({ prepareModelContext: async () => "optional" });
  try {
    await actRun(() => view.chat().composer.send("question"));
    await flush(100);
    expect(view.requests).toHaveLength(0);
    expect(view.chat().composer.optimisticMessages![0]).toMatchObject({
      state: "failed",
      retryable: true,
    });
  } finally {
    await view.unmount();
  }
});

test("an unconfirmed write stops delivery; Retry uses the original context", async () => {
  const storage = new Map<string, string>();
  const { device, writes } = phone(storage);
  let reads = 0;
  const view = await openNative(
    { prepareModelContext: async () => `read ${++reads}` },
    storage,
    undefined,
    false,
    device,
  );
  try {
    writes.blocked = true;
    await actRun(() => view.chat().composer.send("question"));
    await flush(200);
    expect(view.requests).toHaveLength(0);
    const row = view.chat().composer.optimisticMessages![0]!;
    expect(row.state).toBe("failed");
    expect(JSON.stringify(row)).not.toContain("read 1");
    writes.blocked = false;
    await actRun(() => view.chat().composer.retryOptimisticMessage!(row.clientEventId));
    await flush(200);
    expect(view.requests.map((request) => request.modelContext)).toEqual(["read 1"]);
    expect(reads).toBe(1);
  } finally {
    await view.unmount();
  }
});

test("a send with its own model context wins over prepared context, and a retry repeats it", async () => {
  const storage = new Map<string, string>();
  const { device } = phone(storage);
  let reads = 0;
  const view = await openNative(
    {
      sendExtras: { modelContext: "box context" },
      prepareModelContext: async () => `prepared ${++reads}`,
    },
    storage,
    undefined,
    false,
    device,
  );
  try {
    // A button in a host card sends the rows the person picked.
    view.state.refuse = true;
    await actRun(() =>
      view.chat().composer.send("Add these", { modelContext: "picked: order 1002" }),
    );
    await flush(200);
    expect(reads).toBe(0);
    const row = view.chat().composer.optimisticMessages![0]!;
    expect(row.state).toBe("failed");
    view.state.refuse = false;
    await actRun(() => view.chat().composer.retryOptimisticMessage!(row.clientEventId));
    await flush(200);
    // The refused attempt and its retry carry the same frozen context.
    expect(view.requests.map((request) => request.modelContext)).toEqual([
      "picked: order 1002",
      "picked: order 1002",
    ]);
    expect(reads).toBe(0);

    // An ordinary Send still prepares its own context.
    await actRun(() => view.chat().composer.send("And this"));
    await flush(200);
    expect(reads).toBe(1);
    expect(view.requests.at(-1)!.modelContext).toBe("prepared 1");
  } finally {
    await view.unmount();
  }
});

test("closed-chat replay after restart keeps the exact enriched input, isolated by principal", async () => {
  const storage = new Map<string, string>();
  const { device } = phone(storage);
  let reads = 0;
  const view = await openNative(
    { prepareModelContext: async () => `extra ${++reads}` },
    storage,
    undefined,
    false,
    device,
  );
  view.state.online = false;
  await actRun(() => view.chat().composer.send("question"));
  await flush(200);
  await device.persistence.flush();
  const first = view.requests[0]!;
  expect(first.modelContext).toBe("extra 1");
  expect(
    [...storage.entries()].filter(([, v]) => v.includes("extra 1")).map(([k]) => k.split(":")[1]),
  ).toEqual(["opengeni.optimistic-sends.v1"]);
  await view.unmount();
  await flush(10);
  view.state.online = true;
  for (const principal of ["other", "first"]) {
    const resumed = await renderComponent(
      <OpenGeniReactNativeProvider adapters={phone(storage, principal).device}>
        <OpenGeniNativePendingSends client={view.client as unknown as ChatClient} />
      </OpenGeniReactNativeProvider>,
    );
    try {
      await flush(2_000);
      expect(view.state.accepted).toHaveLength(principal === "first" ? 1 : 0);
      expect(view.requests.at(-1)).toEqual(first);
      expect(reads).toBe(1);
    } finally {
      await resumed.unmount();
      await flush(10);
    }
  }
});

test("unmount while preparing persists absence, never a new callback or late result", async () => {
  const storage = new Map<string, string>();
  const { device } = phone(storage);
  let finish!: (value: string) => void;
  let signal!: AbortSignal;
  const view = await openNative(
    {
      sendExtras: { modelContext: "selection" },
      prepareModelContext: (request) => {
        signal = request.signal;
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    },
    storage,
    undefined,
    false,
    device,
  );
  await actRun(() => view.chat().composer.send("question"));
  await device.persistence.flush();
  const id = view.chat().composer.optimisticMessages![0]!.clientEventId;
  await view.unmount();
  await flush(10);
  expect(signal.aborted).toBe(true);
  let reads = 0;
  const restarted = await openNative(
    { prepareModelContext: async () => `new ${++reads}` },
    storage,
    view.sessionId,
    false,
    phone(storage).device,
  );
  try {
    finish("late");
    await flush(500);
    expect(view.requests).toHaveLength(0);
    expect(reads).toBe(0);
    expect(restarted.requests).toHaveLength(1);
    expect(restarted.requests[0]).toMatchObject({ clientEventId: id, modelContext: "selection" });
  } finally {
    await restarted.unmount();
  }
});

test("backgrounding cancels the read and ignores a later answer", async () => {
  const storage = new Map<string, string>();
  const { device, background } = phone(storage);
  let finish!: (value: string) => void;
  let signal!: AbortSignal;
  const view = await openNative(
    {
      prepareModelContext: (request) => {
        signal = request.signal;
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    },
    storage,
    undefined,
    false,
    device,
  );
  try {
    await actRun(() => view.chat().composer.send("question"));
    await actRun(() => background());
    expect(signal.aborted).toBe(true);
    finish("late");
    await flush(500);
    expect(view.requests).toHaveLength(1);
    expect(view.requests[0]!.modelContext).toBeUndefined();
  } finally {
    await view.unmount();
  }
});

test("refusal preserves complete context on Retry; Edit restores only the selection and takes a new reading", async () => {
  const storage = new Map<string, string>();
  const { device } = phone(storage);
  let reads = 0;
  const selection = { hostAttachmentId: "one", modelContext: "selection" };
  let current: typeof selection | undefined = selection;
  const view = await openNative(
    {
      sendExtras: () => current ?? {},
      prepareModelContext: async ({ modelContext }) => `${modelContext}: reading ${++reads}`,
      restoreHostAttachment: () => {
        current = selection;
        return true;
      },
      onSubmitted: () => {
        current = undefined;
      },
    },
    storage,
    undefined,
    true,
    device,
  );
  try {
    view.state.refuse = true;
    await actRun(() => view.chat().composer.send("question"));
    await flush(100);
    const id = view.chat().composer.optimisticMessages![0]!.clientEventId;
    await actRun(() => view.chat().composer.retryOptimisticMessage!(id));
    await flush(100);
    const retried = view.chat().composer.optimisticMessages![0]!.clientEventId;
    expect(retried).not.toBe(id);
    expect(reads).toBe(1);
    await actRun(() => view.chat().composer.restoreOptimisticMessage!(retried));
    expect(view.chat().composer.value).toBe("question");
    view.state.refuse = false;
    await actRun(() => view.chat().composer.setValue("edited"));
    await actRun(() => view.chat().composer.send());
    await flush(100);
    expect(view.requests.map((r) => r.modelContext)).toEqual([
      "selection: reading 1",
      "selection: reading 1",
      "selection: reading 2",
    ]);
    expect(new Set(view.requests.map((r) => r.clientEventId)).size).toBe(3);
  } finally {
    await view.unmount();
  }
});

test("a refused native message can be identified and safely edited after restarting the app", async () => {
  const attachment = { hostAttachmentId: "choice-1", modelContext: "original record" };
  const first = await openNative({ sendExtras: attachment });
  try {
    first.state.refuse = true;
    await actRun(() => first.chat().composer.send("Explain this"));
    await flush(50);
    expect(first.chat().composer.optimisticMessages![0]?.state).toBe("failed");
    expect(first.requests[0]).not.toHaveProperty("hostAttachmentId");
  } finally {
    await first.unmount();
  }
  await flush(10);
  let current: typeof attachment | undefined;
  const second = await openNative(
    {
      sendExtras: () => current ?? {},
      restoreHostAttachment: (id: string) => {
        if (id !== attachment.hostAttachmentId) return false;
        current = attachment;
        return true;
      },
      onSubmitted: () => {
        current = undefined;
      },
    },
    first.storage,
    first.sessionId,
    true,
  );
  try {
    const row = second.chat().composer.optimisticMessages![0]!;
    expect(row).toMatchObject({ state: "failed", hostAttachmentId: "choice-1" });
    expect(JSON.stringify(row)).not.toContain("original record");
    expect(second.chat().composer.working).toBe(true);
    await actRun(() => second.chat().composer.sendToQueue!("After"));
    await actRun(() => second.chat().composer.restoreOptimisticMessage!(row.clientEventId));
    expect(second.chat().composer.value).toBe("Explain this");
    expect(current).toEqual(attachment);
    await actRun(() => second.chat().composer.setValue("Explain the totals"));
    await actRun(() => second.chat().composer.send());
    await flush(2_000);
    expect(second.requests[0]?.delivery).toBe("steer_or_send");
    expect(second.requests.map((input) => [input.text, input.modelContext])).toEqual([
      ["Explain the totals", "original record"],
      ["After", undefined],
    ]);
  } finally {
    await second.unmount();
  }
});

test("identical sends before a render bind the selection to the right local operation", async () => {
  const submitted: SendMessageInput[] = [];
  let selection: string | undefined;
  const view = await openNative({
    sendExtras: () => (selection ? { modelContext: selection } : {}),
    onSubmitted: (_text, input) => {
      submitted.push(input);
      selection = undefined;
    },
  });
  try {
    view.state.online = false;
    await actRun(async () => {
      const { composer } = view.chat();
      const first = composer.send("Explain this");
      selection = "second record";
      const second = composer.send("Explain this");
      expect(view.requests).toHaveLength(0);
      expect(submitted.map((input) => input.text)).toEqual(["Explain this", "Explain this"]);
      expect(submitted.map((input) => input.modelContext)).toEqual([undefined, "second record"]);
      expect(selection).toBeUndefined();
      selection = "another record";
      expect(await Promise.all([first, second])).toEqual([true, true]);
    });
    await flush(2_000);
    expect(view.state.accepted).toHaveLength(0);
    expect(view.requests.length).toBeGreaterThan(0);
    expect(submitted[0]!.clientEventId).toBeTruthy();
    expect(submitted[1]!.clientEventId).toBeTruthy();
    expect(submitted[1]!.clientEventId).not.toBe(submitted[0]!.clientEventId);
    const firstClientEventId = submitted[0]!.clientEventId as string;
    for (const request of view.requests) {
      expect(request.clientEventId).toBe(firstClientEventId);
      expect(request.modelContext).toBeUndefined();
    }
    const attempts = view.requests.length;
    view.state.online = true;
    await flush(10_000);
    expect(view.state.accepted).toHaveLength(2);
    expect(submitted).toHaveLength(2);
    expect(selection).toBe("another record");
    expect(
      view.requests
        .slice(attempts)
        .map(({ clientEventId, modelContext }) => [clientEventId, modelContext]),
    ).toEqual([
      [submitted[0]!.clientEventId, undefined],
      [submitted[1]!.clientEventId, "second record"],
    ]);
  } finally {
    await view.unmount();
  }
});

test("blocked uploads keep the selection; Queue merges files and Steer reports its own input", async () => {
  const submitted: SendMessageInput[] = [];
  const hostFile = { kind: "file" as const, fileId: crypto.randomUUID() };
  const photo = {
    id: crypto.randomUUID(),
    filename: "photo.jpg",
    contentType: "image/jpeg",
  } as FileAsset;
  const reported: unknown[] = [];
  const originalReport = globalThis.reportError;
  const observerError = new Error("observer failed");
  let selection = "selected record";
  const view = await openNative({
    sendExtras: () => (selection ? { modelContext: selection, resources: [hostFile] } : {}),
    onSubmitted: (_text, input) => {
      submitted.push(input);
      selection = "";
      if (submitted.length === 1) throw observerError;
      return Promise.reject(observerError);
    },
  });
  try {
    globalThis.reportError = (error) => void reported.push(error);
    let finishUpload!: (file: FileAsset) => void;
    view.client.uploadFile = () =>
      new Promise((resolve) => {
        finishUpload = resolve;
      });
    let adding!: Promise<void>;
    await actRun(() => {
      adding = view.chat().attachments.addFiles([
        {
          id: "upload",
          uri: "file:///photo.jpg",
          name: "photo.jpg",
          contentType: "image/jpeg",
          sizeBytes: 3,
          kind: "image",
        },
      ]);
    });
    expect(view.chat().attachments.hasUnresolved).toBe(true);
    expect(await actRun(() => view.chat().composer.send())).toBe(false);
    expect(await actRun(() => view.chat().composer.steer("Wait"))).toBe(false);
    expect(submitted).toHaveLength(0);
    await actRun(async () => {
      finishUpload(photo);
      await adding;
    });
    expect(await actRun(() => view.chat().composer.sendToQueue!())).toBe(true);
    expect(view.chat().attachments.readyResources).toEqual([]);
    await flush(50);
    selection = "next record";
    expect(await actRun(() => view.chat().composer.steer("Change direction"))).toBe(true);
    expect(submitted).toHaveLength(2);
    expect(reported).toEqual([observerError, observerError]);
    expect(view.state.accepted).toHaveLength(2);
    expect(view.requests[0]).toMatchObject({
      clientEventId: submitted[0]!.clientEventId,
      delivery: "send",
      modelContext: "selected record",
      resources: [hostFile, { kind: "file", fileId: photo.id }],
    });
    expect(view.requests[1]).toMatchObject({
      clientEventId: submitted[1]!.clientEventId,
      delivery: "steer",
      modelContext: "next record",
      resources: [hostFile],
    });
  } finally {
    globalThis.reportError = originalReport;
    await view.unmount();
  }
});

test("a native send with an unknown outcome keeps its ID and context after restart", async () => {
  const submitted: SendMessageInput[] = [];
  const view = await openNative({
    sendExtras: { modelContext: "original record", hostAttachmentId: "original" },
    onSubmitted: (_text, input) => void submitted.push(input),
  });
  try {
    view.state.online = false;
    expect(await actRun(() => view.chat().composer.send("Explain this"))).toBe(true);
    await flush(2_000);
    expect(view.chat().composer.optimisticMessages![0]).toMatchObject({
      waiting: "connection",
      hostAttachmentId: "original",
    });
    expect(view.requests.length).toBeGreaterThan(0);
    expect(submitted).toHaveLength(1);
  } finally {
    await view.unmount();
  }
  // The native provider restores the browser primitives after child cleanup.
  await flush(10);
  const attempts = view.requests.length;
  view.state.online = true;
  const restarted = await renderComponent(
    <OpenGeniReactNativeProvider adapters={adapters(view.storage)}>
      <OpenGeniNativePendingSends client={view.client as unknown as ChatClient} />
    </OpenGeniReactNativeProvider>,
  );
  try {
    await flush(10_000);
    expect(view.state.accepted).toHaveLength(1);
    expect(view.requests).toHaveLength(attempts + 1);
    for (const request of view.requests) {
      expect(request).not.toHaveProperty("hostAttachmentId");
      expect(request).toMatchObject({
        clientEventId: submitted[0]!.clientEventId,
        modelContext: "original record",
      });
    }
    expect(submitted).toHaveLength(1);
  } finally {
    await restarted.unmount();
  }
});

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
