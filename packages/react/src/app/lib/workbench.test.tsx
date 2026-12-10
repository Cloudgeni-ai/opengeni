import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { pageBesideAt, type PageHost } from "./navigation";
import { PaneEventTarget } from "./pane-ui-events";
import {
  FOCUS_SESSION_COMPOSER_EVENT,
  consumeSessionComposerFocusIntent,
  requestSessionComposerFocus,
} from "./session-focus";
import { createPaneScopedStore } from "./pane-scoped-store";
import { OPEN_PANEL_TOOL_EVENT, requestPanelTool } from "./panel-tools";
import {
  SESSION_DRAG_TYPE,
  SESSION_WORKSPACE_DRAG_TYPE,
  SIDE_PANE_DEFAULT_WIDTH,
  SIDE_PANE_MIN_WIDTH,
  WorkbenchProvider,
  canOpenToSide,
  dragCarriesChat,
  readWorkbenchLayout,
  readSessionDrag,
  sidePaneWidth,
  useSideOpener,
  useWorkbench,
  rememberSideReturn,
  takeSideReturn,
  useSideArrival,
  type SideChat,
  type Workbench,
} from "./workbench";

const WORKSPACE = "0d9f1c2b-3a4e-4f5a-8b6c-7d8e9f0a1b2c";
const CHAT_A = "1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d";

beforeAll(() => {
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  GlobalRegistrator.unregister();
});

beforeEach(() => {
  window.localStorage.clear();
});

async function mountWorkbench(children?: React.ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const seen: { current: Workbench | null } = { current: null };
  function Probe() {
    seen.current = useWorkbench();
    return null;
  }
  await act(async () =>
    root.render(
      <WorkbenchProvider subjectId={null}>
        <Probe />
        {children}
      </WorkbenchProvider>,
    ),
  );
  return {
    workbench: () => seen.current!,
    rerender: async (next?: React.ReactNode) =>
      act(async () =>
        root.render(
          <WorkbenchProvider subjectId={null}>
            <Probe />
            {next}
          </WorkbenchProvider>,
        ),
      ),
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe("the workbench layout", () => {
  test("keeps the side pane's width within the room there is", () => {
    expect(sidePaneWidth(100, 900)).toBe(SIDE_PANE_MIN_WIDTH);
    expect(sidePaneWidth(600, 900)).toBe(600);
    expect(sidePaneWidth(1200, 700)).toBe(700);
    // With less room than the minimum, the minimum still holds.
    expect(sidePaneWidth(500, 200)).toBe(SIDE_PANE_MIN_WIDTH);
  });

  test("reads anything unreadable as the default", () => {
    expect(readWorkbenchLayout("person")).toEqual({
      side: null,
      swapped: false,
      width: SIDE_PANE_DEFAULT_WIDTH,
    });
    window.localStorage.setItem("opengeni.workbench:person", "{not json");
    expect(readWorkbenchLayout("person").side).toBeNull();
    window.localStorage.setItem(
      "opengeni.workbench:person",
      JSON.stringify({ side: { workspaceId: 1, sessionId: "s" }, swapped: "yes", width: 10 }),
    );
    expect(readWorkbenchLayout("person")).toEqual({
      side: null,
      swapped: false,
      width: SIDE_PANE_MIN_WIDTH,
    });
    // Stored ids go into API paths, so only id-shaped ones are read.
    window.localStorage.setItem(
      "opengeni.workbench:person",
      JSON.stringify({ side: { workspaceId: WORKSPACE, sessionId: "../admin" } }),
    );
    expect(readWorkbenchLayout("person").side).toBeNull();
  });

  test("opening to the side is remembered, `at` picks the side, and closing focuses the page's chat", async () => {
    const mounted = await mountWorkbench();
    const chat: SideChat = { workspaceId: WORKSPACE, sessionId: CHAT_A };
    await act(async () => mounted.workbench().openToSide(chat));
    expect(mounted.workbench().layout.side).toEqual(chat);
    expect(mounted.workbench().layout.swapped).toBe(false);
    expect(mounted.workbench().focused).toBe("side");
    expect(readWorkbenchLayout(null).side).toEqual(chat);

    await act(async () => mounted.workbench().openToSide(chat, { at: "left" }));
    expect(mounted.workbench().layout.swapped).toBe(true);
    await act(async () => mounted.workbench().swap());
    expect(mounted.workbench().layout.swapped).toBe(false);
    await act(async () => mounted.workbench().setWidth(611.6));
    expect(readWorkbenchLayout(null).width).toBe(612);

    await act(async () => mounted.workbench().closeSide());
    expect(mounted.workbench().layout.side).toBeNull();
    expect(mounted.workbench().focused).toBe("main");
    await mounted.unmount();
  });

  test("a page with its own side takes chats opened to the side while it is shown, newest first", async () => {
    const opened: string[] = [];
    function Page(props: { name: string; on: boolean }) {
      useSideOpener(props.on ? (chat) => opened.push(`${props.name}:${chat.sessionId}`) : null);
      return null;
    }
    const mounted = await mountWorkbench(<Page name="app" on />);
    expect(mounted.workbench().pageHasSide).toBe(true);
    await mounted.rerender(
      <>
        <Page name="app" on />
        <Page name="panel" on />
      </>,
    );
    await act(async () => mounted.workbench().openToSide({ workspaceId: "w", sessionId: "a" }));
    expect(opened).toEqual(["panel:a"]);
    // The newer one gone, the older takes over; the layout never changed.
    await mounted.rerender(<Page name="app" on />);
    await act(async () => mounted.workbench().openToSide({ workspaceId: "w", sessionId: "b" }));
    expect(opened).toEqual(["panel:a", "app:b"]);
    expect(mounted.workbench().layout.side).toBeNull();
    await mounted.rerender(<Page name="app" on={false} />);
    expect(mounted.workbench().pageHasSide).toBe(false);
    await mounted.unmount();
  });

  test("only a chat's drag carries a chat", () => {
    const transfer = (types: string[]) => ({ types }) as unknown as DataTransfer;
    expect(dragCarriesChat(transfer([SESSION_DRAG_TYPE, "text/plain"]))).toBe(true);
    expect(dragCarriesChat(transfer(["Files"]))).toBe(false);
    expect(dragCarriesChat(null)).toBe(false);
  });

  test("a drop opens only an id-shaped chat, in its own workspace when it names one", () => {
    const drop = (data: Record<string, string>) => ({
      getData: (type: string) => data[type] ?? "",
    });
    expect(readSessionDrag(drop({ [SESSION_DRAG_TYPE]: CHAT_A }))).toEqual({
      sessionId: CHAT_A,
      workspaceId: null,
    });
    expect(
      readSessionDrag(
        drop({ [SESSION_DRAG_TYPE]: CHAT_A, [SESSION_WORKSPACE_DRAG_TYPE]: WORKSPACE }),
      ),
    ).toEqual({ sessionId: CHAT_A, workspaceId: WORKSPACE });
    expect(readSessionDrag(drop({ [SESSION_DRAG_TYPE]: "x/../y" }))).toBeNull();
    expect(
      readSessionDrag(drop({ [SESSION_DRAG_TYPE]: CHAT_A, [SESSION_WORKSPACE_DRAG_TYPE]: "w?" })),
    ).toEqual({ sessionId: CHAT_A, workspaceId: null });
  });

  test("a chat opens to the side only where a side can show it", async () => {
    function App() {
      useSideOpener(() => undefined);
      return null;
    }
    const mounted = await mountWorkbench();
    // A page without a chat, or too narrow for two, has no side.
    expect(canOpenToSide(mounted.workbench())).toBe(false);
    await act(async () => mounted.workbench().setSideRoom(true));
    expect(canOpenToSide(mounted.workbench())).toBe(true);
    await act(async () => mounted.workbench().setSideRoom(false));
    // An app's own chat panel is a side too.
    await mounted.rerender(<App />);
    expect(canOpenToSide(mounted.workbench())).toBe(true);
    await mounted.unmount();
  });
});

describe("pane event targets", () => {
  test("page requests reach the focused pane, and a pane's own requests reach only it", () => {
    const page = new EventTarget();
    let focused = "main";
    const main = new PaneEventTarget(page, "main", () => focused);
    const side = new PaneEventTarget(page, "side", () => focused);
    const heard: string[] = [];
    const onMain = () => heard.push("main");
    const onSide = () => heard.push("side");
    main.addEventListener("find", onMain);
    side.addEventListener("find", onSide);

    page.dispatchEvent(new Event("find"));
    expect(heard).toEqual(["main"]);
    focused = "side";
    page.dispatchEvent(new Event("find"));
    expect(heard).toEqual(["main", "side"]);
    // The main pane's own header asks only the main pane, whichever is focused.
    main.dispatchEvent(new Event("find"));
    expect(heard).toEqual(["main", "side", "main"]);

    // Page-wide listeners still hear a pane's request.
    let pageHeard = 0;
    page.addEventListener("find", () => pageHeard++);
    side.dispatchEvent(new Event("find"));
    expect(pageHeard).toBe(1);

    main.removeEventListener("find", onMain);
    side.removeEventListener("find", onSide);
    focused = "main";
    page.dispatchEvent(new Event("find"));
    expect(heard).toEqual(["main", "side", "main", "side"]);
  });

  test("a panel tool shortcut opens the page chat's panel while the chat beside is focused", () => {
    const page = new EventTarget();
    const main = new PaneEventTarget(page, "main", () => "side");
    const side = new PaneEventTarget(page, "side", () => "side");
    const heard: string[] = [];
    main.addEventListener(OPEN_PANEL_TOOL_EVENT, () => heard.push("main"));
    side.addEventListener(OPEN_PANEL_TOOL_EVENT, () => heard.push("side"));
    // From the page (a shortcut, the desktop menu bar) and from either pane.
    requestPanelTool(page, 6);
    requestPanelTool(side, 6);
    expect(heard).toEqual(["main", "main"]);
  });

  test("a pane's `once` listener counts only events the pane hears, and a signal removes it", () => {
    const page = new EventTarget();
    let focused = "main";
    const side = new PaneEventTarget(page, "side", () => focused);
    let heard = 0;
    side.addEventListener("find", () => heard++, { once: true });
    page.dispatchEvent(new Event("find"));
    expect(heard).toBe(0);
    focused = "side";
    page.dispatchEvent(new Event("find"));
    page.dispatchEvent(new Event("find"));
    expect(heard).toBe(1);

    const controller = new AbortController();
    let signalled = 0;
    side.addEventListener("find", () => signalled++, { signal: controller.signal });
    page.dispatchEvent(new Event("find"));
    controller.abort();
    page.dispatchEvent(new Event("find"));
    expect(signalled).toBe(1);
  });

  test("a composer focus asked for through a pane is found through the page and the other pane", () => {
    const page = new EventTarget();
    const main = new PaneEventTarget(page, "main", () => "main");
    const side = new PaneEventTarget(page, "side", () => "main");
    requestSessionComposerFocus(side, WORKSPACE, CHAT_A);
    // Another chat's composer does not take it.
    expect(consumeSessionComposerFocusIntent(main, WORKSPACE, WORKSPACE)).toBeNull();
    expect(consumeSessionComposerFocusIntent(main, WORKSPACE, CHAT_A)?.sessionId).toBe(CHAT_A);
    // One-shot.
    expect(consumeSessionComposerFocusIntent(page, WORKSPACE, CHAT_A)).toBeNull();
  });

  test("a focus request for the page's chat reaches it while the chat beside is in use", () => {
    const page = new EventTarget();
    const main = new PaneEventTarget(page, "main", () => "side");
    const heard: string[] = [];
    main.addEventListener(FOCUS_SESSION_COMPOSER_EVENT, (event) =>
      heard.push((event as CustomEvent<{ sessionId: string }>).detail.sessionId),
    );
    requestSessionComposerFocus(page, WORKSPACE, CHAT_A);
    expect(heard).toEqual([CHAT_A]);
  });

  test("state each pane announces is read per pane, and the page reads the focused pane's", () => {
    const store = createPaneScopedStore<string>();
    const page = new EventTarget();
    let focused = "main";
    const main = new PaneEventTarget(page, "main", () => focused);
    const side = new PaneEventTarget(page, "side", () => focused);
    let changes = 0;
    const unsubscribe = store.subscribe(page, () => changes++);
    store.publish(main, "main picker");
    store.publish(side, "side picker");
    expect(changes).toBe(2);
    expect(store.read(main)).toBe("main picker");
    expect(store.read(side)).toBe("side picker");
    expect(store.read(page)).toBe("main picker");
    focused = "side";
    expect(store.read(page)).toBe("side picker");
    // Withdrawing a stale value leaves the current one.
    store.withdraw(side, "old");
    expect(store.read(side)).toBe("side picker");
    store.withdraw(side, "side picker");
    expect(store.read(page)).toBeNull();
    unsubscribe();

    // With a fallback, the only announced value serves the page whichever pane is focused.
    const meetings = createPaneScopedStore<string>({ fallback: true });
    meetings.publish(main, "meeting");
    expect(meetings.read(page)).toBe("meeting");
    // A page without panes reads and writes its own.
    const plain = new EventTarget();
    store.publish(plain, "embed picker");
    expect(store.read(plain)).toBe("embed picker");
  });
});

describe("the page as the chat beside sees it", () => {
  test("its address is its own chat's, and it never reads the page's returns", () => {
    let replaced = 0;
    const page = {
      href: () => "https://app.example/workspaces/w/sessions/page-chat?integration_oauth=success",
      origin: () => "https://app.example",
      readQuery: () => new URLSearchParams("integration_oauth=success&capability_auth=c"),
      replaceQuery: () => void replaced++,
      assign: () => undefined,
      opensBeside: false,
      open: () => undefined,
      openTab: () => null,
    } satisfies PageHost;
    const beside = pageBesideAt(page, "/workspaces/w/sessions/side-chat");
    expect(beside.href()).toBe("https://app.example/workspaces/w/sessions/side-chat");
    expect(beside.origin()).toBe("https://app.example");
    expect(beside.readQuery().size).toBe(0);
    beside.replaceQuery(new URLSearchParams());
    expect(replaced).toBe(0);
  });

  test("leaving the page from the chat beside puts the page's chat back beside it on return", () => {
    const assigned: string[] = [];
    let left = 0;
    const page = {
      href: () => "https://app.example/workspaces/w/sessions/page-chat",
      origin: () => "https://app.example",
      readQuery: () => new URLSearchParams(),
      replaceQuery: () => undefined,
      assign: (url: string) => void assigned.push(url),
      opensBeside: false,
      open: () => undefined,
      openTab: () => null,
    } satisfies PageHost;
    pageBesideAt(page, "/workspaces/w/sessions/side", () => left++).assign("https://idp.example");
    expect(assigned).toEqual(["https://idp.example"]);
    expect(left).toBe(1);
    // An embed opens the flow beside the page, which stays: nothing to restore.
    pageBesideAt({ ...page, opensBeside: true }, "/x", () => left++).assign("https://idp.example");
    expect(left).toBe(1);

    rememberSideReturn({ workspaceId: WORKSPACE, pageChatId: CHAT_A, sideChatId: "side" });
    // Only the chat that left takes it, once.
    expect(takeSideReturn(WORKSPACE, "other")).toBeNull();
    rememberSideReturn({ workspaceId: WORKSPACE, pageChatId: CHAT_A, sideChatId: "side" });
    expect(takeSideReturn(WORKSPACE, "side")).toBe(CHAT_A);
    expect(takeSideReturn(WORKSPACE, "side")).toBeNull();
  });
});

describe("arriving back on the chat beside after a sign-in", () => {
  const SIDE = "9f8e7d6c-5b4a-4392-8a1b-0c9d8e7f6a5b";

  async function arrive(props: { routeChatId: string; sideIsPageChat: boolean; calls: string[] }) {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const workbench = {
      openToSide: (chat: SideChat) => props.calls.push(`open ${chat.sessionId}`),
      closeSide: () => props.calls.push("close"),
    };
    function Probe({
      routeChatId,
      sideIsPageChat,
    }: {
      routeChatId: string;
      sideIsPageChat: boolean;
    }) {
      useSideArrival({ workbench, workspaceId: WORKSPACE, routeChatId, sideIsPageChat });
      return null;
    }
    await act(async () =>
      root.render(
        <StrictMode>
          <Probe routeChatId={props.routeChatId} sideIsPageChat={props.sideIsPageChat} />
        </StrictMode>,
      ),
    );
    return {
      rerender: (next: { routeChatId: string; sideIsPageChat: boolean }) =>
        act(async () =>
          root.render(
            <StrictMode>
              <Probe {...next} />
            </StrictMode>,
          ),
        ),
      unmount: async () => {
        await act(async () => root.unmount());
        container.remove();
      },
    };
  }

  test("under StrictMode the page's chat goes back beside, once, and the side isn't closed", async () => {
    window.sessionStorage.clear();
    rememberSideReturn({ workspaceId: WORKSPACE, pageChatId: CHAT_A, sideChatId: SIDE });
    const calls: string[] = [];
    const view = await arrive({ routeChatId: SIDE, sideIsPageChat: true, calls });
    expect(calls).toEqual([`open ${CHAT_A}`]);
    // The layout catching up (CHAT_A now beside) changes nothing more.
    await view.rerender({ routeChatId: SIDE, sideIsPageChat: false });
    expect(calls).toEqual([`open ${CHAT_A}`]);
    await view.unmount();
  });

  test("restores even when the saved layout no longer has the returning chat beside", async () => {
    window.sessionStorage.clear();
    rememberSideReturn({ workspaceId: WORKSPACE, pageChatId: CHAT_A, sideChatId: SIDE });
    const calls: string[] = [];
    const view = await arrive({ routeChatId: SIDE, sideIsPageChat: false, calls });
    expect(calls).toEqual([`open ${CHAT_A}`]);
    await view.unmount();
  });

  test("without a note, the page's own chat leaves the side; another arrival drops a stale note", async () => {
    window.sessionStorage.clear();
    rememberSideReturn({ workspaceId: WORKSPACE, pageChatId: CHAT_A, sideChatId: SIDE });
    const calls: string[] = [];
    // Arriving on a different chat first reads (and forgets) the note.
    const view = await arrive({ routeChatId: CHAT_A, sideIsPageChat: false, calls });
    await view.rerender({ routeChatId: SIDE, sideIsPageChat: true });
    expect(calls).toEqual(["close"]);
    await view.unmount();
  });
});
