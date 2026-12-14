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
import {
  APP_DRAG_TYPE,
  APP_HREF_DRAG_TYPE,
  PANE_DRAG_TYPE,
  SESSION_DRAG_TYPE,
  SESSION_WORKSPACE_DRAG_TYPE,
  WorkbenchProvider,
  canOpenToSide,
  dragCarriesWorkbenchItem,
  pageCanSplit,
  readSessionDrag,
  readStoredWorkbench,
  readWorkbenchDrag,
  rememberSideReturn,
  routeAtOf,
  routeItemOf,
  takeSideReturn,
  useWorkbench,
  useWorkbenchRoute,
  type Workbench,
} from "./workbench";
import { PAGE_PANE_ID, leaves, type LayoutNode } from "./workbench-layout";

const WORKSPACE = "0d9f1c2b-3a4e-4f5a-8b6c-7d8e9f0a1b2c";
const OTHER_WORKSPACE = "5e6f7a8b-9c0d-4e5f-8a6b-7c8d9e0f1a2b";
const CHAT_A = "1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d";
const CHAT_B = "2b3c4d5e-6f7a-4b2c-9d3e-4f5a6b7c8d9e";
const CHAT_C = "3c4d5e6f-7a8b-4c3d-8e4f-5a6b7c8d9e0f";
const APP = "4d5e6f7a-8b9c-4d4e-9f5a-6b7c8d9e0f1a";
const ROOM = { width: 1400, height: 900 };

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
  window.sessionStorage.clear();
});

/** The arrangement's shape in short: page `P`, chats and apps by their first characters. */
function shape(node: LayoutNode): string {
  if (node.type === "pane") {
    if (node.id === PAGE_PANE_ID) return "P";
    return node.item?.kind === "chat"
      ? node.item.sessionId.slice(0, 2)
      : `app:${node.item?.appId.slice(0, 2)}`;
  }
  return `${node.direction === "row" ? "row" : "col"}(${node.children.map(shape).join(",")})`;
}

async function mountWorkbench(options?: {
  subjectId?: string | null;
  workspaceId?: string;
  room?: { width: number; height: number } | null;
}) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const seen: { current: Workbench | null } = { current: null };
  function Probe() {
    seen.current = useWorkbench();
    return null;
  }
  const draw = (workspaceId: string) =>
    act(async () =>
      root.render(
        <WorkbenchProvider subjectId={options?.subjectId ?? null} workspaceId={workspaceId}>
          <Probe />
        </WorkbenchProvider>,
      ),
    );
  await draw(options?.workspaceId ?? WORKSPACE);
  const room = options?.room === undefined ? ROOM : options.room;
  await act(async () => {
    seen.current!.setRoom(room);
    seen.current!.setSplitShown(true);
  });
  return {
    workbench: () => seen.current!,
    /** Runs a workbench action and lets it settle. */
    run: (action: (workbench: Workbench) => void) => act(async () => action(seen.current!)),
    switchWorkspace: (workspaceId: string) => draw(workspaceId),
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe("the workbench", () => {
  test("opens a pane at any edge of any pane, nested, and focuses it", async () => {
    const view = await mountWorkbench();
    await view.run((workbench) =>
      workbench.open({ kind: "chat", sessionId: CHAT_A }, PAGE_PANE_ID, "right"),
    );
    expect(shape(view.workbench().layout)).toBe("row(P,1a)");
    const first = leaves(view.workbench().layout)[1]!.id;
    expect(view.workbench().focused).toBe(first);
    await view.run((workbench) => workbench.open({ kind: "app", appId: APP }, first, "bottom"));
    expect(shape(view.workbench().layout)).toBe("row(P,col(1a,app:4d))");
    await view.run((workbench) =>
      workbench.open({ kind: "chat", sessionId: CHAT_B }, PAGE_PANE_ID, "top"),
    );
    expect(shape(view.workbench().layout)).toBe("row(col(2b,P),col(1a,app:4d))");
    // At a pane's centre, the chat takes that pane's place.
    await view.run((workbench) =>
      workbench.open({ kind: "chat", sessionId: CHAT_C }, first, "center"),
    );
    expect(shape(view.workbench().layout)).toBe("row(col(2b,P),col(3c,app:4d))");
    // Something already open moves there instead of opening twice.
    await view.run((workbench) =>
      workbench.open({ kind: "chat", sessionId: CHAT_B }, PAGE_PANE_ID, "bottom"),
    );
    expect(shape(view.workbench().layout)).toBe("row(col(P,2b),col(3c,app:4d))");
    await view.unmount();
  });

  test("an open app dropped from an entry for one of its pages shows that page", async () => {
    const view = await mountWorkbench();
    await view.run((workbench) =>
      workbench.open({ kind: "app", appId: APP }, PAGE_PANE_ID, "right"),
    );
    const pane = leaves(view.workbench().layout)[1]!.id;
    const appAt = () => leaves(view.workbench().layout).find((each) => each.id === pane)!.item;
    // Onto itself: same pane, now at that page.
    await view.run((workbench) =>
      workbench.open({ kind: "app", appId: APP, href: "/reports" }, pane, "center"),
    );
    expect(shape(view.workbench().layout)).toBe("row(P,app:4d)");
    expect(appAt()).toEqual({ kind: "app", appId: APP, href: "/reports" });
    // Onto another pane's edge: moved there, at that page.
    await view.run((workbench) =>
      workbench.open({ kind: "app", appId: APP, href: "/team?tab=2" }, PAGE_PANE_ID, "left"),
    );
    expect(shape(view.workbench().layout)).toBe("row(app:4d,P)");
    expect(appAt()).toEqual({ kind: "app", appId: APP, href: "/team?tab=2" });
    // From the app's own entry: moved, at its root, as clicking that entry opens it.
    await view.run((workbench) =>
      workbench.open({ kind: "app", appId: APP }, PAGE_PANE_ID, "right"),
    );
    expect(shape(view.workbench().layout)).toBe("row(P,app:4d)");
    expect(appAt()).toEqual({ kind: "app", appId: APP });
    await view.unmount();
  });

  test("makes no split the room can't hold", async () => {
    const view = await mountWorkbench({ room: { width: 700, height: 900 } });
    await view.run((workbench) =>
      workbench.open({ kind: "chat", sessionId: CHAT_A }, PAGE_PANE_ID, "right"),
    );
    expect(shape(view.workbench().layout)).toBe("row(P,1a)");
    // 3 × 320px don't fit in 700px; top/bottom still does.
    await view.run((workbench) =>
      workbench.open({ kind: "chat", sessionId: CHAT_B }, PAGE_PANE_ID, "left"),
    );
    expect(shape(view.workbench().layout)).toBe("row(P,1a)");
    await view.run((workbench) =>
      workbench.open({ kind: "chat", sessionId: CHAT_B }, PAGE_PANE_ID, "bottom"),
    );
    expect(shape(view.workbench().layout)).toBe("row(col(P,2b),1a)");
    await view.unmount();
  });

  test("in a smaller window it shows the panes that fit, and splitting still works there", async () => {
    const view = await mountWorkbench({ subjectId: "me" });
    await view.run((workbench) =>
      workbench.open({ kind: "chat", sessionId: CHAT_A }, PAGE_PANE_ID, "right"),
    );
    const first = leaves(view.workbench().layout)[1]!.id;
    await view.run((workbench) =>
      workbench.open({ kind: "chat", sessionId: CHAT_B }, first, "right"),
    );
    expect(shape(view.workbench().layout)).toBe("row(P,1a,2b)");
    // Arranged on a big monitor, opened on a laptop: the last pane waits.
    await view.run((workbench) => workbench.setRoom({ width: 700, height: 900 }));
    expect(shape(view.workbench().layout)).toBe("row(P,1a)");
    expect(canOpenToSide(view.workbench())).toBe(true);
    await view.run((workbench) =>
      workbench.open({ kind: "chat", sessionId: CHAT_C }, PAGE_PANE_ID, "bottom"),
    );
    expect(shape(view.workbench().layout)).toBe("row(col(P,3c),1a)");
    // The pane the smaller window hides is kept for when it widens again.
    expect(shape(readStoredWorkbench("me").byWorkspace[WORKSPACE]!)).toBe("row(col(P,3c),1a,2b)");
    await view.run((workbench) => workbench.setRoom(ROOM));
    expect(shape(view.workbench().layout)).toBe("row(col(P,3c),1a,2b)");
    await view.unmount();
  });

  test("in a smaller window, a hidden chat dropped on a pane's centre moves there, never in two panes", async () => {
    const view = await mountWorkbench({ subjectId: "me" });
    await view.run((workbench) =>
      workbench.open({ kind: "chat", sessionId: CHAT_A }, PAGE_PANE_ID, "right"),
    );
    const first = leaves(view.workbench().layout)[1]!.id;
    await view.run((workbench) =>
      workbench.open({ kind: "chat", sessionId: CHAT_B }, first, "right"),
    );
    await view.run((workbench) => workbench.setRoom({ width: 700, height: 900 }));
    expect(shape(view.workbench().layout)).toBe("row(P,1a)");
    await view.run((workbench) =>
      workbench.open({ kind: "chat", sessionId: CHAT_B }, first, "center"),
    );
    expect(shape(view.workbench().layout)).toBe("row(P,2b)");
    await view.run((workbench) => workbench.setRoom(ROOM));
    expect(shape(view.workbench().layout)).toBe("row(P,2b)");
    // Open to the side without room: the same.
    await view.run((workbench) =>
      workbench.open({ kind: "chat", sessionId: CHAT_C }, PAGE_PANE_ID, "left"),
    );
    expect(shape(view.workbench().layout)).toBe("row(3c,P,2b)");
    await view.run((workbench) => workbench.setRoom({ width: 700, height: 900 }));
    expect(shape(view.workbench().layout)).toBe("row(3c,P)");
    await view.run((workbench) => workbench.focusPane(PAGE_PANE_ID));
    await view.run((workbench) =>
      workbench.openToSide({ workspaceId: WORKSPACE, sessionId: CHAT_B }),
    );
    expect(shape(view.workbench().layout)).toBe("row(2b,P)");
    const stored = readStoredWorkbench("me").byWorkspace[WORKSPACE]!;
    expect(
      leaves(stored).filter((each) => each.item?.kind === "chat" && each.item.sessionId === CHAT_B),
    ).toHaveLength(1);
    await view.unmount();
  });

  test("resizing in a smaller window keeps the panes it hides", async () => {
    const view = await mountWorkbench({ subjectId: "me" });
    await view.run((workbench) =>
      workbench.open({ kind: "chat", sessionId: CHAT_A }, PAGE_PANE_ID, "right"),
    );
    const first = leaves(view.workbench().layout)[1]!.id;
    await view.run((workbench) =>
      workbench.open({ kind: "chat", sessionId: CHAT_B }, first, "right"),
    );
    await view.run((workbench) => workbench.setRoom({ width: 700, height: 900 }));
    const shown = view.workbench().layout;
    expect(shape(shown)).toBe("row(P,1a)");
    await view.run((workbench) => workbench.resize(shown.id, [0.4, 0.6]));
    await view.run((workbench) => workbench.setRoom(ROOM));
    expect(shape(view.workbench().layout)).toBe("row(P,1a,2b)");
    await view.unmount();
  });

  test("closing a pane in a smaller window keeps the panes it hides", async () => {
    const view = await mountWorkbench({ subjectId: "me" });
    await view.run((workbench) =>
      workbench.open({ kind: "chat", sessionId: CHAT_A }, PAGE_PANE_ID, "right"),
    );
    const first = leaves(view.workbench().layout)[1]!.id;
    await view.run((workbench) =>
      workbench.open({ kind: "chat", sessionId: CHAT_B }, first, "right"),
    );
    await view.run((workbench) => workbench.setRoom({ width: 700, height: 900 }));
    expect(shape(view.workbench().layout)).toBe("row(P,1a)");
    await view.run((workbench) => workbench.closePane(first));
    expect(shape(view.workbench().layout)).toBe("row(P,2b)");
    await view.run((workbench) => workbench.setRoom(ROOM));
    expect(shape(view.workbench().layout)).toBe("row(P,2b)");
    // Closing the page: its neighbour on screen takes its place, the hidden pane stays.
    await view.run((workbench) =>
      workbench.open({ kind: "chat", sessionId: CHAT_C }, PAGE_PANE_ID, "right"),
    );
    expect(shape(view.workbench().layout)).toBe("row(P,3c,2b)");
    await view.run((workbench) => workbench.setRoom({ width: 700, height: 900 }));
    expect(shape(view.workbench().layout)).toBe("row(P,3c)");
    let promoted: unknown = null;
    await view.run((workbench) => {
      promoted = workbench.closePagePane();
    });
    expect(promoted).toEqual({ kind: "chat", sessionId: CHAT_C });
    await view.run((workbench) => workbench.setRoom(ROOM));
    expect(shape(view.workbench().layout)).toBe("row(P,2b)");
    await view.unmount();
  });

  test("two windows keep each other's workspaces' arrangements", async () => {
    const other = await mountWorkbench({ subjectId: "me", workspaceId: OTHER_WORKSPACE });
    const view = await mountWorkbench({ subjectId: "me" });
    await view.run((workbench) =>
      workbench.open({ kind: "chat", sessionId: CHAT_A }, PAGE_PANE_ID, "right"),
    );
    await other.run((workbench) =>
      workbench.open({ kind: "chat", sessionId: CHAT_B }, PAGE_PANE_ID, "bottom"),
    );
    const stored = readStoredWorkbench("me").byWorkspace;
    expect(shape(stored[WORKSPACE]!)).toBe("row(P,1a)");
    expect(shape(stored[OTHER_WORKSPACE]!)).toBe("col(P,2b)");
    await other.unmount();
    await view.unmount();
  });

  test("open to the side splits beside the pane in use, shows a chat already open, and reuses a pane without room", async () => {
    const view = await mountWorkbench({ room: { width: 700, height: 900 } });
    expect(canOpenToSide(view.workbench())).toBe(true);
    await view.run((workbench) =>
      workbench.openToSide({ workspaceId: WORKSPACE, sessionId: CHAT_A }),
    );
    expect(shape(view.workbench().layout)).toBe("row(P,1a)");
    const beside = leaves(view.workbench().layout)[1]!.id;
    await view.run((workbench) => workbench.focusPane(PAGE_PANE_ID));
    await view.run((workbench) =>
      workbench.openToSide({ workspaceId: WORKSPACE, sessionId: CHAT_A }),
    );
    expect(view.workbench().focused).toBe(beside);
    // No room for a third: the chat beside gives its place.
    await view.run((workbench) =>
      workbench.openToSide({ workspaceId: WORKSPACE, sessionId: CHAT_B }),
    );
    expect(shape(view.workbench().layout)).toBe("row(P,2b)");
    // Another workspace's chat doesn't open here.
    await view.run((workbench) =>
      workbench.openToSide({ workspaceId: OTHER_WORKSPACE, sessionId: CHAT_C }),
    );
    expect(shape(view.workbench().layout)).toBe("row(P,2b)");
    await view.unmount();
  });

  test("closing a pane gives its room to its neighbour; closing the page's hands the page to its neighbour", async () => {
    const view = await mountWorkbench();
    await view.run((workbench) =>
      workbench.open({ kind: "chat", sessionId: CHAT_A }, PAGE_PANE_ID, "right"),
    );
    const a = leaves(view.workbench().layout)[1]!.id;
    await view.run((workbench) => workbench.open({ kind: "chat", sessionId: CHAT_B }, a, "bottom"));
    const b = leaves(view.workbench().layout)[2]!.id;
    expect(view.workbench().focused).toBe(b);
    await view.run((workbench) => workbench.closePane(b));
    expect(shape(view.workbench().layout)).toBe("row(P,1a)");
    // The closed pane was in use: the page's is now.
    expect(view.workbench().focused).toBe(PAGE_PANE_ID);
    let promoted: unknown = null;
    await view.run((workbench) => {
      promoted = workbench.closePagePane();
    });
    expect(promoted).toEqual({ kind: "chat", sessionId: CHAT_A });
    expect(shape(view.workbench().layout)).toBe("P");
    await view.unmount();
  });

  test("resizes and moves panes", async () => {
    const view = await mountWorkbench();
    await view.run((workbench) =>
      workbench.open({ kind: "chat", sessionId: CHAT_A }, PAGE_PANE_ID, "right"),
    );
    const layout = view.workbench().layout;
    if (layout.type !== "split") throw new Error("expected a split");
    await view.run((workbench) => workbench.resize(layout.id, [0.7, 0.3]));
    const resized = view.workbench().layout;
    expect(resized.type === "split" ? resized.sizes : null).toEqual([0.7, 0.3]);
    const a = leaves(resized)[1]!.id;
    await view.run((workbench) => workbench.movePane(a, PAGE_PANE_ID, "top"));
    expect(shape(view.workbench().layout)).toBe("col(1a,P)");
    await view.unmount();
  });

  test("is remembered per person and per workspace, and reads the first version's layout", async () => {
    const view = await mountWorkbench({ subjectId: "me" });
    await view.run((workbench) =>
      workbench.open({ kind: "chat", sessionId: CHAT_A }, PAGE_PANE_ID, "bottom"),
    );
    await view.unmount();
    expect(Object.keys(readStoredWorkbench("me").byWorkspace)).toEqual([WORKSPACE]);
    expect(readStoredWorkbench("someone else").byWorkspace).toEqual({});
    const again = await mountWorkbench({ subjectId: "me" });
    expect(shape(again.workbench().layout)).toBe("col(P,1a)");
    // Another workspace has its own arrangement.
    await again.switchWorkspace(OTHER_WORKSPACE);
    expect(shape(again.workbench().layout)).toBe("P");
    await again.switchWorkspace(WORKSPACE);
    expect(shape(again.workbench().layout)).toBe("col(P,1a)");
    // Closing the last pane forgets the workspace's arrangement.
    await again.run((workbench) => workbench.closePane(leaves(workbench.layout)[1]!.id));
    expect(readStoredWorkbench("me").byWorkspace).toEqual({});
    await again.unmount();

    window.localStorage.setItem(
      "opengeni.workbench:old",
      JSON.stringify({
        side: { workspaceId: WORKSPACE, sessionId: CHAT_B },
        swapped: false,
        width: 520,
      }),
    );
    const migrated = await mountWorkbench({ subjectId: "old" });
    expect(shape(migrated.workbench().layout)).toBe("row(P,2b)");
    await migrated.unmount();
  });

  test("a chat opens to the side only where panes can show", async () => {
    const view = await mountWorkbench({ room: null });
    // A page that can't be split (settings) or a phone has no room reported.
    expect(canOpenToSide(view.workbench())).toBe(false);
    await view.run((workbench) => workbench.setRoom({ width: 500, height: 900 }));
    // Too narrow for two panes.
    expect(canOpenToSide(view.workbench())).toBe(false);
    await view.run((workbench) => workbench.setRoom(ROOM));
    expect(canOpenToSide(view.workbench())).toBe(true);
    await view.unmount();
  });
});

describe("dragging onto the workbench", () => {
  const drop = (data: Record<string, string>) => ({
    types: Object.keys(data),
    getData: (type: string) => data[type] ?? "",
  });

  test("carries chats, apps, Site rows and panes, nothing else", () => {
    const transfer = (types: string[]) => ({ types }) as unknown as DataTransfer;
    expect(dragCarriesWorkbenchItem(transfer([SESSION_DRAG_TYPE, "text/plain"]))).toBe(true);
    expect(dragCarriesWorkbenchItem(transfer([APP_DRAG_TYPE]))).toBe(true);
    expect(dragCarriesWorkbenchItem(transfer(["application/x-opengeni-site"]))).toBe(true);
    expect(dragCarriesWorkbenchItem(transfer([PANE_DRAG_TYPE]))).toBe(true);
    expect(dragCarriesWorkbenchItem(transfer(["Files"]))).toBe(false);
    expect(dragCarriesWorkbenchItem(null)).toBe(false);
  });

  test("a drop opens only id-shaped chats and apps, in their own workspace when they name one", () => {
    expect(readSessionDrag(drop({ [SESSION_DRAG_TYPE]: CHAT_A }))).toEqual({
      sessionId: CHAT_A,
      workspaceId: null,
    });
    expect(
      readWorkbenchDrag(
        drop({ [SESSION_DRAG_TYPE]: CHAT_A, [SESSION_WORKSPACE_DRAG_TYPE]: WORKSPACE }),
      ),
    ).toEqual({ kind: "item", item: { kind: "chat", sessionId: CHAT_A }, workspaceId: WORKSPACE });
    expect(readWorkbenchDrag(drop({ [SESSION_DRAG_TYPE]: "x/../y" }))).toBeNull();
    expect(readWorkbenchDrag(drop({ [APP_DRAG_TYPE]: APP }))).toEqual({
      kind: "item",
      item: { kind: "app", appId: APP },
      workspaceId: null,
    });
    expect(
      readWorkbenchDrag(
        drop({ "application/x-opengeni-site": JSON.stringify({ siteId: APP, title: "x" }) }),
      ),
    ).toEqual({ kind: "item", item: { kind: "app", appId: APP }, workspaceId: null });
    expect(readWorkbenchDrag(drop({ "application/x-opengeni-site": "{" }))).toBeNull();
    // A sidebar entry for one of the app's pages carries that page.
    expect(
      readWorkbenchDrag(
        drop({ [APP_DRAG_TYPE]: APP, [APP_HREF_DRAG_TYPE]: "/reports?tab=monthly" }),
      ),
    ).toEqual({
      kind: "item",
      item: { kind: "app", appId: APP, href: "/reports?tab=monthly" },
      workspaceId: null,
    });
    // Anything but an app-relative path opens the app at its root.
    for (const href of [
      "https://evil.example/",
      "//evil.example",
      "/\\evil",
      "reports",
      "/a\nb",
      "/",
    ])
      expect(readWorkbenchDrag(drop({ [APP_DRAG_TYPE]: APP, [APP_HREF_DRAG_TYPE]: href }))).toEqual(
        {
          kind: "item",
          item: { kind: "app", appId: APP },
          workspaceId: null,
        },
      );
    expect(readWorkbenchDrag(drop({ [PANE_DRAG_TYPE]: "p1" }))).toEqual({
      kind: "pane",
      paneId: "p1",
    });
    expect(readWorkbenchDrag(drop({ [PANE_DRAG_TYPE]: "<script>" }))).toBeNull();
  });

  test("chats and apps share the canvas; other pages fill it", () => {
    expect(routeItemOf(`/workspaces/${WORKSPACE}/sessions/${CHAT_A}`)).toEqual({
      kind: "chat",
      sessionId: CHAT_A,
    });
    expect(routeItemOf(`/workspaces/${WORKSPACE}/apps/${APP}/releases`)).toEqual({
      kind: "app",
      appId: APP,
      href: "/releases",
    });
    // An app page keeps its own page, so moved into a pane it opens there.
    expect(routeItemOf(`/workspaces/${WORKSPACE}/apps/${APP}/reports`, "?tab=monthly")).toEqual({
      kind: "app",
      appId: APP,
      href: "/reports?tab=monthly",
    });
    expect(routeItemOf(`/workspaces/${WORKSPACE}/apps/${APP}`, "not-a-rest")).toEqual({
      kind: "app",
      appId: APP,
    });
    expect(routeItemOf(`/workspaces/${WORKSPACE}/sites/${APP}`)).toEqual({
      kind: "app",
      appId: APP,
    });
    // The Site view keeps its page too, checked like any app address.
    expect(routeItemOf(`/workspaces/${WORKSPACE}/sites/${APP}`, "/reports?tab=2")).toEqual({
      kind: "app",
      appId: APP,
      href: "/reports?tab=2",
    });
    expect(routeItemOf(`/workspaces/${WORKSPACE}/sites/${APP}`, "//evil.example")).toEqual({
      kind: "app",
      appId: APP,
    });
    const appPath = `/workspaces/${WORKSPACE}/apps/${APP}/reports`;
    const sitePath = `/workspaces/${WORKSPACE}/sites/${APP}`;
    expect(routeAtOf(appPath, { at: "?tab=2" })).toBe("?tab=2");
    expect(routeAtOf(sitePath, { page: "/reports" })).toBe("/reports");
    // Each route reads only its own key, whatever else the address carries.
    expect(routeAtOf(sitePath, { page: "/reports", at: "?tab=old" })).toBe("/reports");
    expect(routeAtOf(appPath, { page: "/admin", at: "?tab=2" })).toBe("?tab=2");
    expect(
      routeAtOf(`/workspaces/${WORKSPACE}/sessions/${CHAT_A}`, { at: "?tab=2", page: "/x" }),
    ).toBeUndefined();
    expect(routeAtOf(sitePath, { page: 3 })).toBeUndefined();
    expect(routeAtOf(sitePath, undefined)).toBeUndefined();
    expect(pageCanSplit(`/workspaces/${WORKSPACE}/sessions`)).toBe(true);
    expect(pageCanSplit(`/workspaces/${WORKSPACE}/sites/${APP}`)).toBe(true);
    expect(pageCanSplit(`/workspaces/${WORKSPACE}/settings/general`)).toBe(false);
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

describe("the page as a chat in a pane sees it", () => {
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

  test("leaving the page from a pane's chat puts what the page showed back beside it on return", () => {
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

    const pageItem = { kind: "app" as const, appId: APP };
    rememberSideReturn({ workspaceId: WORKSPACE, page: pageItem, sideChatId: CHAT_B });
    // Only the chat that left takes it, once.
    expect(takeSideReturn(WORKSPACE, CHAT_C)).toBeNull();
    rememberSideReturn({ workspaceId: WORKSPACE, page: pageItem, sideChatId: CHAT_B });
    expect(takeSideReturn(WORKSPACE, CHAT_B)).toEqual(pageItem);
    expect(takeSideReturn(WORKSPACE, CHAT_B)).toBeNull();
  });
});

describe("the panes follow the page", () => {
  async function arrive(subjectId: string, initialPath: string, initialAt?: string) {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const seen: { current: Workbench | null } = { current: null };
    function Probe({ pathname, at }: { pathname: string; at?: string | undefined }) {
      const workbench = useWorkbench();
      seen.current = workbench;
      useWorkbenchRoute({ workbench, pathname, at });
      return null;
    }
    const draw = (pathname: string, at?: string) =>
      act(async () =>
        root.render(
          <StrictMode>
            <WorkbenchProvider subjectId={subjectId} workspaceId={WORKSPACE}>
              <Probe pathname={pathname} at={at} />
            </WorkbenchProvider>
          </StrictMode>,
        ),
      );
    await draw(initialPath, initialAt);
    return {
      workbench: () => seen.current!,
      navigate: draw,
      unmount: async () => {
        await act(async () => root.unmount());
        container.remove();
      },
    };
  }
  const chatPath = (id: string) => `/workspaces/${WORKSPACE}/sessions/${id}`;
  const store = (tree: LayoutNode) =>
    window.localStorage.setItem(
      "opengeni.workbench:me",
      JSON.stringify({ v: 2, byWorkspace: { [WORKSPACE]: tree } }),
    );
  const beside = (id: string): LayoutNode => ({
    type: "split",
    id: "s1",
    direction: "row",
    children: [
      { type: "pane", id: PAGE_PANE_ID, item: null },
      { type: "pane", id: "p1", item: { kind: "chat", sessionId: id } },
    ],
    sizes: [0.5, 0.5],
  });

  test("opening on the page the chat beside swaps the two, under StrictMode once", async () => {
    store(beside(CHAT_B));
    const view = await arrive("me", chatPath(CHAT_A));
    expect(shape(view.workbench().layout)).toBe("row(P,2b)");
    await view.navigate(chatPath(CHAT_B));
    // Chat B stays where it was on screen, now as the page; chat A takes the page's place.
    expect(shape(view.workbench().layout)).toBe("row(1a,P)");
    await view.unmount();
  });

  test("a chat a narrow window hides beside the page, opened on the page, isn't shown twice once it widens", async () => {
    store(beside(CHAT_B));
    const view = await arrive("me", chatPath(CHAT_A));
    await act(async () => view.workbench().setRoom({ width: 500, height: 900 }));
    expect(shape(view.workbench().layout)).toBe("P");
    await view.navigate(chatPath(CHAT_B));
    await act(async () => view.workbench().setRoom({ width: 1400, height: 900 }));
    expect(shape(view.workbench().layout)).toBe("row(1a,P)");
    await view.unmount();
  });

  test("arriving fresh on the chat beside closes its pane", async () => {
    store(beside(CHAT_B));
    const view = await arrive("me", chatPath(CHAT_B));
    expect(shape(view.workbench().layout)).toBe("P");
    await view.unmount();
  });

  test("an app the page showed at one of its pages keeps that page in the pane it moves to", async () => {
    store(beside(CHAT_B));
    const view = await arrive("me", `/workspaces/${WORKSPACE}/apps/${APP}`);
    // Within the app, from page to page: nothing moves.
    await view.navigate(`/workspaces/${WORKSPACE}/apps/${APP}/reports`, "?tab=2");
    expect(shape(view.workbench().layout)).toBe("row(P,2b)");
    await view.navigate(chatPath(CHAT_B));
    expect(shape(view.workbench().layout)).toBe("row(app:4d,P)");
    expect(leaves(view.workbench().layout)[0]!.item).toEqual({
      kind: "app",
      appId: APP,
      href: "/reports?tab=2",
    });
    await view.unmount();
  });

  test("a Site view the page showed at one of its pages keeps that page in the pane it moves to", async () => {
    store(beside(CHAT_B));
    const sitePath = `/workspaces/${WORKSPACE}/sites/${APP}`;
    const view = await arrive("me", sitePath);
    // An extra `at` the Site view ignores doesn't change its page.
    await view.navigate(sitePath, routeAtOf(sitePath, { page: "/reports?tab=2", at: "?tab=old" }));
    expect(shape(view.workbench().layout)).toBe("row(P,2b)");
    await view.navigate(chatPath(CHAT_B));
    expect(shape(view.workbench().layout)).toBe("row(app:4d,P)");
    expect(leaves(view.workbench().layout)[0]!.item).toEqual({
      kind: "app",
      appId: APP,
      href: "/reports?tab=2",
    });
    await view.unmount();
  });

  test("back from a pane's sign-in, what the page showed returns beside it, even when the arrangement is gone", async () => {
    store(beside(CHAT_B));
    rememberSideReturn({
      workspaceId: WORKSPACE,
      page: { kind: "chat", sessionId: CHAT_A },
      sideChatId: CHAT_B,
    });
    const view = await arrive("me", chatPath(CHAT_B));
    expect(shape(view.workbench().layout)).toBe("row(1a,P)");
    await view.unmount();

    window.localStorage.clear();
    rememberSideReturn({
      workspaceId: WORKSPACE,
      page: { kind: "chat", sessionId: CHAT_A },
      sideChatId: CHAT_B,
    });
    const fresh = await arrive("me", chatPath(CHAT_B));
    expect(shape(fresh.workbench().layout)).toBe("row(P,1a)");
    await fresh.unmount();
  });
});
