import { expect, mock, spyOn, test } from "bun:test";
import { act } from "react";
import { registerDom, renderHook } from "../../react/test/render-hook";

registerDom();

mock.module("react-native", () => ({
  AppState: { addEventListener: () => ({ remove: () => undefined }) },
}));

const { useNativeInbox } = await import("../src/timeline/inbox-state");

function inboxClient(title: string, pending?: Promise<void>) {
  return {
    listInbox: async () => {
      await pending;
      return {
        items: [
          {
            id: title,
            kind: "question",
            title,
            sessionId: "s1",
            workspaceId: "w1",
            createdAt: "2026-11-17T10:00:00.000Z",
          },
        ],
      };
    },
  } as unknown as Parameters<typeof useNativeInbox>[0];
}

test("another account's client starts empty instead of showing the last account's rows", async () => {
  const first = inboxClient("from-a");
  let release!: () => void;
  const second = inboxClient("from-b", new Promise<void>((resolve) => (release = resolve)));
  const hook = await renderHook((client) => useNativeInbox(client), first);
  await act(async () => {
    await Promise.resolve();
  });
  expect(hook.result.current.data?.items.map((item) => item.id)).toEqual(["from-a"]);

  await hook.rerender(second);
  // B's first read has not landed: nothing from A may show meanwhile.
  expect(hook.result.current.data).toBeNull();
  expect(hook.result.current.loading).toBe(true);

  await act(async () => {
    release();
    await Promise.resolve();
  });
  expect(hook.result.current.data?.items.map((item) => item.id)).toEqual(["from-b"]);
  await hook.unmount();
});

test("a late answer for the last account never shows for the new one", async () => {
  let releaseA!: () => void;
  const first = inboxClient("from-a", new Promise<void>((resolve) => (releaseA = resolve)));
  const second = inboxClient("from-b");
  const hook = await renderHook(
    (props: { client: Parameters<typeof useNativeInbox>[0]; enabled: boolean }) =>
      useNativeInbox(props.client, { enabled: props.enabled }),
    { client: first, enabled: true },
  );
  // B is signed out (nothing reads for it), so only A's late answer can arrive.
  await hook.rerender({ client: second, enabled: false });
  await act(async () => {
    releaseA();
    await Promise.resolve();
  });
  expect(hook.result.current.data).toBeNull();
  await hook.unmount();
});

test("disabled (signed out): nothing is read", async () => {
  let reads = 0;
  const client = {
    listInbox: async () => {
      reads += 1;
      return { items: [] };
    },
  } as unknown as Parameters<typeof useNativeInbox>[0];
  const hook = await renderHook(() => useNativeInbox(client, { enabled: false }), undefined);
  await act(async () => {
    await hook.result.current.refresh();
  });
  expect(reads).toBe(0);
  expect(hook.result.current.data).toBeNull();
  await hook.unmount();
});

test("a notice about something other than a chat shows in the list with the chat items", async () => {
  const client = {
    listInbox: async () => ({
      items: [
        {
          id: "item",
          kind: "question",
          title: "Which branch?",
          sessionId: "s1",
          workspaceId: "w1",
          createdAt: "2026-11-17T10:00:00.000Z",
          updatedAt: "2026-11-17T10:00:00.000Z",
        },
      ],
      notices: [
        {
          id: "notice",
          kind: "notification",
          title: "Sign in to Claude again",
          sessionId: null,
          workspaceId: "w1",
          link: {
            url: "https://console.example.test/workspaces/w1/organization",
            label: "Sign in again",
          },
          createdAt: "2026-11-18T10:00:00.000Z",
          updatedAt: "2026-11-18T10:00:00.000Z",
        },
      ],
    }),
  } as unknown as Parameters<typeof useNativeInbox>[0];
  const hook = await renderHook(() => useNativeInbox(client), undefined);
  await act(async () => {
    await Promise.resolve();
  });
  expect(hook.result.current.data?.items.map((item) => item.id)).toEqual(["notice", "item"]);
  await hook.unmount();
});

/** A client whose workspace live stream the test drives. */
function liveInboxClient() {
  let reads = 0;
  let aborted = false;
  const queue: unknown[] = [];
  let wake: (() => void) | null = null;
  let setState: (state: string) => void = () => undefined;
  const client = {
    listInbox: async () => {
      reads += 1;
      return { items: [] };
    },
    streamWorkspaceLiveEvents: (
      workspaceId: string,
      options: { signal: AbortSignal; onStateChange?: (state: string) => void },
    ) =>
      (async function* () {
        expect(workspaceId).toBe("w1");
        setState = (state) => options.onStateChange?.(state);
        options.signal.addEventListener("abort", () => {
          aborted = true;
          wake?.();
        });
        setState("live");
        while (!options.signal.aborted) {
          if (queue.length > 0) {
            yield queue.shift();
            continue;
          }
          await new Promise<void>((resolve) => (wake = resolve));
        }
      })(),
  } as unknown as Parameters<typeof useNativeInbox>[0];
  return {
    client,
    reads: () => reads,
    aborted: () => aborted,
    hint: () => {
      queue.push({ type: "workspace.inbox.changed", workspaceId: "w1" });
      wake?.();
    },
    setState: (state: string) => setState(state),
  };
}

test("a live inbox hint re-reads at once, and the stream stops with the hook", async () => {
  const live = liveInboxClient();
  const heard: boolean[] = [];
  const hook = await renderHook(
    () =>
      useNativeInbox(live.client, {
        liveWorkspaceId: "w1",
        onRead: (hinted) => void heard.push(hinted),
      }),
    undefined,
  );
  await act(async () => {
    await Bun.sleep(10);
  });
  expect(live.reads()).toBe(1);
  await act(async () => {
    live.hint();
    await Bun.sleep(10);
  });
  expect(live.reads()).toBe(2);
  // What is read beside it learns which read the server asked for.
  await act(async () => void hook.result.current.refresh());
  expect(heard).toEqual([false, true, false]);
  await hook.unmount();
  expect(live.aborted()).toBe(true);
});

test("the live stream coming back after a drop re-reads once; its first connect does not", async () => {
  const random = spyOn(Math, "random").mockReturnValue(0);
  try {
    const live = liveInboxClient();
    const hook = await renderHook(
      () => useNativeInbox(live.client, { liveWorkspaceId: "w1" }),
      undefined,
    );
    await act(async () => {
      await Bun.sleep(10);
    });
    expect(live.reads()).toBe(1);
    await act(async () => {
      live.setState("reconnecting");
      live.setState("live");
      await Bun.sleep(10);
    });
    expect(live.reads()).toBe(2);
    await hook.unmount();
  } finally {
    random.mockRestore();
  }
});

test("without a workspace no live stream opens", async () => {
  const live = liveInboxClient();
  const hook = await renderHook(
    () => useNativeInbox(live.client, { liveWorkspaceId: null }),
    undefined,
  );
  await act(async () => {
    await Bun.sleep(10);
    live.hint();
  });
  expect(live.reads()).toBe(1);
  await hook.unmount();
});

test("a hint during a pending reconnect re-read reads at once", async () => {
  // The longest spread: the reconnect re-read waits almost 5 s.
  const random = spyOn(Math, "random").mockReturnValue(0.99);
  try {
    const live = liveInboxClient();
    const hook = await renderHook(
      () => useNativeInbox(live.client, { liveWorkspaceId: "w1" }),
      undefined,
    );
    await act(async () => {
      await Bun.sleep(10);
    });
    expect(live.reads()).toBe(1);
    await act(async () => {
      live.setState("reconnecting");
      live.setState("live");
      await Bun.sleep(10);
    });
    expect(live.reads()).toBe(1);
    await act(async () => {
      live.hint();
      await Bun.sleep(10);
    });
    expect(live.reads()).toBe(2);
    await hook.unmount();
  } finally {
    random.mockRestore();
  }
});
