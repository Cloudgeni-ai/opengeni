import { afterEach, describe, expect, mock, test } from "bun:test";
import type { SidebarLayoutResponse } from "@opengeni/sdk";

import {
  actRun,
  flush,
  registerDom,
  renderHook,
} from "../../../../../packages/react/test/render-hook";

const context: { client: unknown; accessContext: { subjectId: string } } = {
  client: {},
  accessContext: { subjectId: "user:ada" },
};

mock.module("@opengeni/react/app/app-context", () => ({ useAppContext: () => context }));

const { useSidebarLayout, resetSidebarLayoutCache, SIDEBAR_OPTIONS_WAIT_MS } =
  await import("./use-sidebar-layout");

const { updateAppAvatar, updatePin } = await import("@opengeni/react/app/lib/app-pins");

registerDom();
afterEach(() => {
  resetSidebarLayoutCache();
  window.localStorage.clear();
  document.body.replaceChildren();
});

function layout(label: string, personal: number, workspace: number): SidebarLayoutResponse {
  return {
    items: [{ id: label, origin: "personal", type: "link", url: "https://x.example.com", label }],
    hidden: [],
    personal: { available: true, revision: personal, customized: true },
    workspace: { revision: workspace, canEdit: false },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const labels = (value: SidebarLayoutResponse | null) => value?.items.map((item) => item.label);

describe("useSidebarLayout", () => {
  test("two overlapping updates finishing out of order keep the newer answer", async () => {
    const answers = [deferred<SidebarLayoutResponse>(), deferred<SidebarLayoutResponse>()];
    let call = 0;
    context.client = {
      getSidebarLayout: mock(async () => layout("start", 1, 0)),
      updateSidebarLayout: mock(() => answers[call++]!.promise),
    };
    const hook = await renderHook(() => useSidebarLayout("w"), {});
    try {
      await flush();
      expect(labels(hook.result.current.layout)).toEqual(["start"]);
      const request = { scope: "personal" as const, changes: [{ op: "reset" as const }] };
      let first!: Promise<unknown>;
      let second!: Promise<unknown>;
      await actRun(() => {
        first = hook.result.current.update(request);
        second = hook.result.current.update(request);
      });
      await actRun(async () => {
        answers[1]!.resolve(layout("second", 3, 0));
        await second;
        answers[0]!.resolve(layout("first", 2, 0));
        await first;
      });
      expect(labels(hook.result.current.layout)).toEqual(["second"]);
    } finally {
      await hook.unmount();
    }
  });

  test("an app pinned anywhere shows at once, never from a read that began before", async () => {
    const answers = [deferred<SidebarLayoutResponse>(), deferred<SidebarLayoutResponse>()];
    let reads = 0;
    const client = {
      getSidebarLayout: mock(() => answers[reads++]!.promise),
      updateArtifactPin: mock(async () => ({})),
    };
    context.client = client;
    // The rail and the Sessions list both use the layout.
    const hook = await renderHook(
      () => [useSidebarLayout("w"), useSidebarLayout("w")] as const,
      {},
    );
    try {
      let pin!: Promise<unknown>;
      await actRun(() => {
        pin = updatePin(client, "w", { kind: "site", id: "app-1" }, true);
      });
      await flush();
      expect(reads).toBe(2);
      await actRun(async () => {
        answers[1]!.resolve(layout("pinned", 0, 0));
        await pin;
        answers[0]!.resolve(layout("before", 0, 0));
      });
      expect(labels(hook.result.current[0].layout)).toEqual(["pinned"]);
      expect(labels(hook.result.current[1].layout)).toEqual(["pinned"]);
    } finally {
      await hook.unmount();
    }
  });

  describe("an app's pin in the shown layout", () => {
    const withApps = (label: string, one: boolean, two: boolean): SidebarLayoutResponse => ({
      ...layout(label, 0, 0),
      apps: [
        { appId: "app-1", pinned: one },
        { appId: "app-2", pinned: two },
      ],
    });
    const pins = (value: SidebarLayoutResponse | null) => value?.apps?.map((app) => app.pinned);

    test("two apps pinned within one read both show, and the later read stays", async () => {
      const answers = [deferred<SidebarLayoutResponse>(), deferred<SidebarLayoutResponse>()];
      let reads = 0;
      const client = {
        getSidebarLayout: mock(async () => {
          reads += 1;
          return reads === 1 ? withApps("start", false, false) : answers[reads - 2]!.promise;
        }),
        updateArtifactPin: mock(async () => ({})),
      };
      context.client = client;
      const hook = await renderHook(() => useSidebarLayout("w"), {});
      try {
        await flush();
        await actRun(() => void updatePin(client, "w", { kind: "site", id: "app-1" }, true));
        await flush();
        await actRun(() => void updatePin(client, "w", { kind: "site", id: "app-2" }, true));
        await flush();
        expect(reads).toBe(3);
        // Shown before any read answers.
        expect(pins(hook.result.current.layout)).toEqual([true, true]);
        await actRun(() => answers[0]!.resolve(withApps("between", true, false)));
        await flush();
        expect(pins(hook.result.current.layout)).toEqual([true, true]);
        await actRun(() => answers[1]!.resolve(withApps("after", true, true)));
        await flush();
        expect(labels(hook.result.current.layout)).toEqual(["after"]);
      } finally {
        await hook.unmount();
      }
    });

    test("a pin or icon stays shown when the read after it fails", async () => {
      let reads = 0;
      const client = {
        getSidebarLayout: mock(async () => {
          reads += 1;
          if (reads === 2 || reads === 3) throw new Error("synthetic failure");
          return withApps("start", false, false);
        }),
        updateArtifactPin: mock(async () => ({})),
      };
      context.client = client;
      const hook = await renderHook(() => useSidebarLayout("w"), {});
      try {
        await flush();
        await actRun(async () => updatePin(client, "w", { kind: "site", id: "app-1" }, true));
        expect(reads).toBe(2);
        expect(pins(hook.result.current.layout)).toEqual([true, false]);
        const avatar = { kind: "emoji", emoji: "📈", hue: 150 } as const;
        const saveIcon = { updateWorkspaceArtifactAvatar: async () => ({ artifact: { avatar } }) };
        await actRun(
          async () => void (await updateAppAvatar(saveIcon as never, "w", "app-1", avatar)),
        );
        expect(reads).toBe(3);
        expect(hook.result.current.layout?.apps?.[0]).toEqual({
          appId: "app-1",
          pinned: true,
          avatar,
        });
        // Unpinned elsewhere since: the next read decides.
        await actRun(async () => hook.result.current.reload());
        expect(pins(hook.result.current.layout)).toEqual([false, false]);
      } finally {
        await hook.unmount();
      }
    });

    test("a pin made while a sidebar change saves is kept, and read again", async () => {
      const saving = deferred<SidebarLayoutResponse>();
      let reads = 0;
      const client = {
        getSidebarLayout: mock(async () => {
          reads += 1;
          return withApps(`read ${reads}`, reads > 1, false);
        }),
        updateSidebarLayout: mock(() => saving.promise),
        updateArtifactPin: mock(async () => ({})),
      };
      context.client = client;
      const hook = await renderHook(() => useSidebarLayout("w"), {});
      try {
        await flush();
        let update!: Promise<unknown>;
        await actRun(() => {
          update = hook.result.current.update({ scope: "personal", changes: [{ op: "reset" }] });
        });
        await actRun(async () => updatePin(client, "w", { kind: "site", id: "app-1" }, true));
        expect(reads).toBe(2);
        await actRun(async () => {
          saving.resolve(withApps("saved", false, false));
          expect(pins((await update) as SidebarLayoutResponse)).toEqual([true, false]);
        });
        await flush();
        expect(reads).toBe(3);
        expect(labels(hook.result.current.layout)).toEqual(["read 3"]);
        expect(pins(hook.result.current.layout)).toEqual([true, false]);
      } finally {
        await hook.unmount();
      }
    });
  });

  test("reading again reports when the read is done, so Try again can show it", async () => {
    const answer = deferred<SidebarLayoutResponse>();
    let reads = 0;
    context.client = {
      getSidebarLayout: mock(async () => {
        reads += 1;
        if (reads === 1) throw new Error("synthetic failure");
        return answer.promise;
      }),
    };
    const hook = await renderHook(() => useSidebarLayout("w"), {});
    try {
      await flush();
      expect(hook.result.current.layout).toBeNull();
      let done = false;
      let read!: Promise<unknown>;
      await actRun(() => {
        read = Promise.resolve(hook.result.current.reload()).then(() => (done = true));
      });
      await flush();
      expect(done).toBe(false);
      await actRun(async () => {
        answer.resolve(layout("again", 1, 0));
        await read;
      });
      expect(labels(hook.result.current.layout)).toEqual(["again"]);
    } finally {
      await hook.unmount();
    }
  });

  test("queued changes go one at a time, each made from what the one before saved", async () => {
    const answers = [deferred<SidebarLayoutResponse>(), deferred<SidebarLayoutResponse>()];
    let call = 0;
    const updateSidebarLayout = mock(() => answers[call++]!.promise);
    context.client = {
      getSidebarLayout: mock(async () => layout("start", 1, 0)),
      updateSidebarLayout,
    };
    const hook = await renderHook(() => useSidebarLayout("w"), {});
    try {
      await flush();
      const seen: (string | undefined)[] = [];
      let pin!: Promise<unknown>;
      let reset!: Promise<unknown>;
      await actRun(() => {
        // A slow change (the Meetings switch), then a Reset made while it saves.
        pin = hook.result.current.updateFrom(() => ({
          scope: "personal",
          changes: [{ op: "options", navOrder: ["apps", "meetings"] }],
        }));
        reset = hook.result.current.updateFrom((_options, latest) => {
          seen.push(latest?.items[0]?.label);
          return { scope: "personal", changes: [{ op: "reset" }] };
        });
      });
      await flush();
      expect(updateSidebarLayout).toHaveBeenCalledTimes(1);
      await actRun(async () => {
        answers[0]!.resolve(layout("pinned", 2, 0));
        await pin;
      });
      await flush();
      // The Reset is sent only after the pin saved, so the pin can't land after it.
      expect(updateSidebarLayout).toHaveBeenCalledTimes(2);
      expect(seen).toEqual(["pinned"]);
      await actRun(async () => {
        answers[1]!.resolve(layout("reset", 3, 0));
        await reset;
      });
      expect(labels(hook.result.current.layout)).toEqual(["reset"]);
    } finally {
      await hook.unmount();
    }
  });

  test("an update answer behind in the other scope reads again", async () => {
    let read = 0;
    const getSidebarLayout = mock(async () =>
      read++ === 0 ? layout("admin", 0, 1) : layout("both", 1, 1),
    );
    context.client = {
      getSidebarLayout,
      // Written on top of personal 0 while the workspace was read at 0.
      updateSidebarLayout: mock(async () => layout("mine", 1, 0)),
    };
    const hook = await renderHook(() => useSidebarLayout("w"), {});
    try {
      await flush();
      expect(labels(hook.result.current.layout)).toEqual(["admin"]);
      await actRun(async () => {
        await hook.result.current.update({ scope: "personal", changes: [{ op: "reset" }] });
      });
      await flush();
      expect(getSidebarLayout).toHaveBeenCalledTimes(2);
      expect(labels(hook.result.current.layout)).toEqual(["both"]);
    } finally {
      await hook.unmount();
    }
  });
});

describe("options before the layout arrives", () => {
  const appsOff = (): SidebarLayoutResponse => ({
    ...layout("x", 1, 0),
    options: { sessionsShowApps: false, hiddenNavEntries: ["meetings"], settingsMore: null },
  });

  test("unknown at first, so the rail waits; then remembered for the next load", async () => {
    const answer = deferred<SidebarLayoutResponse>();
    context.client = { getSidebarLayout: mock(() => answer.promise) };
    const first = await renderHook(() => useSidebarLayout("w"), {});
    try {
      expect(first.result.current.options).toBeNull();
      await actRun(async () => {
        answer.resolve(appsOff());
        await answer.promise;
      });
      await flush();
      expect(first.result.current.options?.sessionsShowApps).toBe(false);
    } finally {
      await first.unmount();
    }
    // A reload: nothing in memory, the read still under way.
    resetSidebarLayoutCache();
    context.client = { getSidebarLayout: mock(() => new Promise(() => undefined)) };
    const reload = await renderHook(() => useSidebarLayout("w"), {});
    try {
      expect(reload.result.current.layout).toBeNull();
      expect(reload.result.current.options).toEqual({
        sessionsShowApps: false,
        appsPlacement: "hidden",
        hiddenNavEntries: ["meetings"],
        settingsMore: null,
        navOrder: null,
        navSetup: null,
      });
    } finally {
      await reload.unmount();
    }
  });

  test("another person or workspace doesn't get the remembered options", async () => {
    context.client = { getSidebarLayout: mock(async () => appsOff()) };
    const hook = await renderHook(() => useSidebarLayout("w"), {});
    await flush();
    await hook.unmount();
    resetSidebarLayoutCache();
    context.client = { getSidebarLayout: mock(() => new Promise(() => undefined)) };
    const other = await renderHook(() => useSidebarLayout("other"), {});
    try {
      expect(other.result.current.options).toBeNull();
    } finally {
      await other.unmount();
    }
  });

  test("a layout that can't be read draws the defaults", async () => {
    context.client = {
      getSidebarLayout: mock(async () => {
        throw new Error("offline");
      }),
    };
    const hook = await renderHook(() => useSidebarLayout("w"), {});
    try {
      await flush();
      expect(hook.result.current.options).toEqual({
        sessionsShowApps: true,
        appsPlacement: "sessions",
        hiddenNavEntries: [],
        settingsMore: null,
        navOrder: null,
        navSetup: null,
      });
    } finally {
      await hook.unmount();
    }
  });

  test("a read that never answers draws the defaults after the wait", async () => {
    context.client = { getSidebarLayout: mock(() => new Promise(() => undefined)) };
    const hook = await renderHook(() => useSidebarLayout("w"), {});
    try {
      expect(hook.result.current.options).toBeNull();
      await actRun(() => new Promise((done) => setTimeout(done, SIDEBAR_OPTIONS_WAIT_MS + 100)));
      expect(hook.result.current.options?.sessionsShowApps).toBe(true);
    } finally {
      await hook.unmount();
    }
  });

  test("without a known person nothing is remembered", async () => {
    const person = context.accessContext.subjectId;
    context.accessContext.subjectId = "";
    try {
      context.client = { getSidebarLayout: mock(async () => appsOff()) };
      const hook = await renderHook(() => useSidebarLayout("w"), {});
      await flush();
      expect(hook.result.current.options?.sessionsShowApps).toBe(false);
      await hook.unmount();
      expect(window.localStorage.length).toBe(0);
    } finally {
      context.accessContext.subjectId = person;
    }
  });
});
