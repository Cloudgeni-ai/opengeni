import { afterAll, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

import {
  APP_DRAG_TYPE,
  APP_HREF_DRAG_TYPE,
  PANE_DRAG_TYPE,
  SESSION_DRAG_TYPE,
  SESSION_WORKSPACE_DRAG_TYPE,
  type PaneItem,
  type Workbench,
} from "../../lib/workbench";
import {
  PAGE_PANE_ID,
  SINGLE_PAGE,
  layoutRects,
  type DropZone,
  type LayoutNode,
} from "../../lib/workbench-layout";
import { AppContext, type AppContextValue } from "../../app-context";
import { consumeSessionComposerFocusIntent } from "../../lib/session-focus";
import { isOpenToSideClick } from "./session-list/open-to-side";
import { PaneDivider, WorkbenchDropZone, useClosePane } from "./workbench-grid";

beforeAll(() => {
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  GlobalRegistrator.unregister();
});

const WORKSPACE = "0f1e2d3c-4b5a-4968-8776-655443322110";
const OTHER_WORKSPACE = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const PAGE_CHAT = "7d1e9c2a-4b3f-4e6a-8c5d-0a1b2c3d4e5f";
const CHAT_TWO = "2b0c6a3e-5d1f-4c8a-9e7b-1f2d3c4b5a69";
const APP = "4d5e6f7a-8b9c-4d4e-9f5a-6b7c8d9e0f1a";
const ROOM = { width: 1000, height: 600 };

function WithAppContext(props: { value: AppContextValue; children: ReactNode }) {
  return <AppContext.Provider value={props.value}>{props.children}</AppContext.Provider>;
}

function dragEvent(
  type: string,
  point: { x: number; y: number },
  data: Record<string, string>,
): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clientX", { value: point.x });
  Object.defineProperty(event, "clientY", { value: point.y });
  Object.defineProperty(event, "dataTransfer", {
    value: {
      types: Object.keys(data),
      getData: (format: string) => data[format] ?? "",
      dropEffect: "none",
    },
  });
  return event;
}

type Call = [string, ...unknown[]];

function fakeWorkbench(calls: Call[], room = ROOM): Workbench {
  return {
    workspaceId: WORKSPACE,
    room,
    open: (item: PaneItem, target: string, zone: DropZone) =>
      calls.push(["open", item, target, zone]),
    movePane: (id: string, target: string, zone: DropZone) =>
      calls.push(["move", id, target, zone]),
  } as unknown as Workbench;
}

async function mountDropZone(options: {
  calls: Call[];
  layout?: LayoutNode;
  routeItem?: PaneItem | null;
  room?: { width: number; height: number };
}) {
  const room = options.room ?? ROOM;
  const canvas = document.createElement("div");
  canvas.getBoundingClientRect = () =>
    ({
      left: 0,
      top: 0,
      width: room.width,
      height: room.height,
      right: room.width,
      bottom: room.height,
    }) as DOMRect;
  const layout = options.layout ?? SINGLE_PAGE;
  const split = layout.type === "split";
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <WorkbenchDropZone
        workbench={fakeWorkbench(options.calls, room)}
        layout={layout}
        rects={split ? layoutRects(layout, room.width, room.height).panes : null}
        canvasRef={{ current: canvas }}
        routeItem={options.routeItem ?? { kind: "chat", sessionId: PAGE_CHAT }}
        splitShown={split}
        onOpenOnPage={(item) => options.calls.push(["page", item])}
      />,
    ),
  );
  const cover = () => container.querySelector("[data-workbench-drop-cover]");
  return {
    container,
    cover,
    preview: () => container.querySelector<HTMLElement>("[data-workbench-drop-preview]"),
    start: (data: Record<string, string>, source?: Element) =>
      act(async () => {
        if (source) source.dispatchEvent(dragEvent("dragstart", { x: 0, y: 0 }, data));
        else window.dispatchEvent(dragEvent("dragenter", { x: 500, y: 300 }, data));
      }),
    over: (point: { x: number; y: number }, data: Record<string, string>) =>
      act(async () => {
        cover()!.dispatchEvent(dragEvent("dragover", point, data));
      }),
    drop: (point: { x: number; y: number }, data: Record<string, string>) =>
      act(async () => {
        cover()!.dispatchEvent(dragEvent("drop", point, data));
      }),
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

const chatDrag = { [SESSION_DRAG_TYPE]: CHAT_TWO, [SESSION_WORKSPACE_DRAG_TYPE]: WORKSPACE };

test("a chat dragged onto a pane's edge shows that half and splits it there", async () => {
  const calls: Call[] = [];
  const view = await mountDropZone({ calls });
  // Nothing covers the page until something is dragged.
  expect(view.cover()).toBeNull();
  await view.start(chatDrag);
  expect(view.cover()).not.toBeNull();
  for (const [point, zone, box] of [
    [{ x: 950, y: 300 }, "right", { left: "508px", width: "484px" }],
    [{ x: 50, y: 300 }, "left", { left: "8px", width: "484px" }],
    [{ x: 500, y: 20 }, "top", { top: "8px", height: "284px" }],
    [{ x: 500, y: 580 }, "bottom", { top: "308px", height: "284px" }],
  ] as const) {
    await view.over(point, chatDrag);
    expect(view.preview()?.getAttribute("data-workbench-drop-preview")).toBe(zone);
    for (const [key, value] of Object.entries(box))
      expect(view.preview()!.style.getPropertyValue(key)).toBe(value);
    // The preview says nothing: the shape is the message.
    expect(view.preview()!.textContent).toBe("");
  }
  await view.drop({ x: 500, y: 580 }, chatDrag);
  expect(calls).toEqual([["open", { kind: "chat", sessionId: CHAT_TWO }, PAGE_PANE_ID, "bottom"]]);
  expect(view.cover()).toBeNull();
  await view.unmount();
});

test("with six panes open, an edge offers no seventh, though a centre still opens there", async () => {
  const calls: Call[] = [];
  const room = { width: 3000, height: 1200 };
  const layout: LayoutNode = {
    type: "split",
    id: "s",
    direction: "row",
    children: [
      SINGLE_PAGE,
      ...[1, 2, 3, 4, 5].map((index) => ({
        type: "pane" as const,
        id: `p${index}`,
        item: { kind: "chat" as const, sessionId: CHAT_TWO.replace(/.$/, String(index)) },
      })),
    ],
    sizes: [1, 1, 1, 1, 1, 1].map(() => 1 / 6),
  };
  const view = await mountDropZone({ calls, layout, room });
  const appDrag = { [APP_DRAG_TYPE]: APP };
  await view.start(appDrag);
  // The page's right edge has room, but six panes are the most.
  await view.over({ x: 480, y: 600 }, appDrag);
  expect(view.preview()).toBeNull();
  await view.over({ x: 250, y: 600 }, appDrag);
  expect(view.preview()?.getAttribute("data-workbench-drop-preview")).toBe("center");
  await act(async () => {
    window.dispatchEvent(new Event("dragend"));
  });
  // A chat already in a pane moves there instead: no seventh pane needed.
  const open = CHAT_TWO.replace(/.$/, "2");
  const row = document.createElement("div");
  row.setAttribute("data-session-row", open);
  row.setAttribute("draggable", "true");
  document.body.append(row);
  const rowDrag = { [SESSION_DRAG_TYPE]: open, [SESSION_WORKSPACE_DRAG_TYPE]: WORKSPACE };
  await view.start(rowDrag, row);
  await view.over({ x: 250, y: 20 }, rowDrag);
  expect(view.preview()?.getAttribute("data-workbench-drop-preview")).toBe("top");
  await view.drop({ x: 250, y: 20 }, rowDrag);
  expect(calls).toEqual([["open", { kind: "chat", sessionId: open }, PAGE_PANE_ID, "top"]]);
  row.remove();
  await view.unmount();
});

test("another window's pane header moves nothing here", async () => {
  const calls: Call[] = [];
  const layout: LayoutNode = {
    type: "split",
    id: "s",
    direction: "row",
    children: [
      SINGLE_PAGE,
      { type: "pane", id: "p1", item: { kind: "chat", sessionId: CHAT_TWO } },
    ],
    sizes: [0.5, 0.5],
  };
  const view = await mountDropZone({ calls, layout });
  // Every window's page pane has the same id; this drag started elsewhere.
  const foreign = { [PANE_DRAG_TYPE]: PAGE_PANE_ID };
  await view.start(foreign);
  await view.over({ x: 750, y: 20 }, foreign);
  expect(view.preview()).toBeNull();
  await view.drop({ x: 750, y: 20 }, foreign);
  expect(calls).toEqual([]);
  // Nor after this window's own page header was dragged and that drag ended.
  const header = document.createElement("header");
  header.setAttribute("data-pane-drag", PAGE_PANE_ID);
  document.body.append(header);
  await view.start(foreign, header);
  await act(async () => {
    header.dispatchEvent(new Event("dragend", { bubbles: true }));
  });
  await view.start(foreign);
  await view.over({ x: 750, y: 20 }, foreign);
  expect(view.preview()).toBeNull();
  await view.drop({ x: 750, y: 20 }, foreign);
  expect(calls).toEqual([]);
  header.remove();
  await view.unmount();
});

test("the page's centre opens it on the page; an app's drag opens the app", async () => {
  const calls: Call[] = [];
  const view = await mountDropZone({ calls });
  const appDrag = { [APP_DRAG_TYPE]: APP };
  await view.start(appDrag);
  await view.over({ x: 500, y: 300 }, appDrag);
  expect(view.preview()?.getAttribute("data-workbench-drop-preview")).toBe("center");
  await view.drop({ x: 500, y: 300 }, appDrag);
  expect(calls).toEqual([["page", { kind: "app", appId: APP }]]);
  await view.unmount();
});

test("a pane's header dragged elsewhere moves the pane; onto itself it goes nowhere", async () => {
  const calls: Call[] = [];
  const layout: LayoutNode = {
    type: "split",
    id: "s",
    direction: "row",
    children: [
      SINGLE_PAGE,
      { type: "pane", id: "p1", item: { kind: "chat", sessionId: CHAT_TWO } },
    ],
    sizes: [0.5, 0.5],
  };
  const view = await mountDropZone({ calls, layout });
  const header = document.createElement("header");
  header.setAttribute("data-pane-drag", "p1");
  document.body.append(header);
  const paneDrag = { [PANE_DRAG_TYPE]: "p1" };
  await view.start(paneDrag, header);
  // Over its own pane, edge or middle: no target.
  await view.over({ x: 900, y: 300 }, paneDrag);
  expect(view.preview()).toBeNull();
  await view.over({ x: 750, y: 300 }, paneDrag);
  expect(view.preview()).toBeNull();
  // The page's top edge: the pane goes above it.
  await view.over({ x: 250, y: 20 }, paneDrag);
  expect(view.preview()?.getAttribute("data-workbench-drop-preview")).toBe("top");
  await view.drop({ x: 250, y: 20 }, paneDrag);
  expect(calls).toEqual([["move", "p1", PAGE_PANE_ID, "top"]]);
  header.remove();
  await view.unmount();
});

test("the page's own chat moves with the page's pane, and alone it offers nowhere to go", async () => {
  const calls: Call[] = [];
  const view = await mountDropZone({ calls });
  const row = document.createElement("div");
  row.setAttribute("data-session-row", PAGE_CHAT);
  row.setAttribute("draggable", "true");
  document.body.append(row);
  const pageDrag = { [SESSION_DRAG_TYPE]: PAGE_CHAT };
  await act(async () => {
    row.dispatchEvent(dragEvent("dragstart", { x: 0, y: 0 }, pageDrag));
    window.dispatchEvent(dragEvent("dragenter", { x: 500, y: 300 }, pageDrag));
  });
  expect(view.cover()).toBeNull();
  // Once that drag ends, another chat's drag offers the canvas again.
  await act(async () => {
    window.dispatchEvent(new Event("dragend"));
  });
  await view.start(chatDrag);
  expect(view.cover()).not.toBeNull();
  row.remove();
  await view.unmount();
});

test("a chat from another workspace's window, or a file, opens nothing", async () => {
  const calls: Call[] = [];
  const view = await mountDropZone({ calls });
  const foreign = { [SESSION_DRAG_TYPE]: CHAT_TWO, [SESSION_WORKSPACE_DRAG_TYPE]: OTHER_WORKSPACE };
  await view.start(foreign);
  await view.drop({ x: 950, y: 300 }, foreign);
  expect(calls).toEqual([]);
  // A file dragged in from outside is the composer's.
  await act(async () => {
    window.dispatchEvent(dragEvent("dragenter", { x: 500, y: 300 }, { Files: "" }));
  });
  expect(view.cover()).toBeNull();
  await view.unmount();
});

test("a divider resizes its two panes by keyboard and shares the room evenly on double click", async () => {
  const layout: LayoutNode = {
    type: "split",
    id: "s",
    direction: "row",
    children: [
      SINGLE_PAGE,
      { type: "pane", id: "p1", item: { kind: "chat", sessionId: CHAT_TWO } },
    ],
    sizes: [0.5, 0.5],
  };
  const { dividers } = layoutRects(layout, 1000, 600);
  const committed: number[][] = [];
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <PaneDivider
        divider={dividers[0]!}
        layout={layout}
        onDraft={() => undefined}
        onCommit={(_, sizes) => committed.push(sizes.map((size) => Math.round(size * 1000)))}
      />,
    ),
  );
  const divider = container.querySelector<HTMLElement>("[data-pane-divider]")!;
  expect(divider.getAttribute("role")).toBe("separator");
  expect(divider.getAttribute("aria-orientation")).toBe("vertical");
  expect(divider.getAttribute("aria-valuenow")).toBe("50");
  await act(async () => {
    divider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  });
  await act(async () => {
    divider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
  });
  await act(async () => {
    divider.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  });
  // Up isn't this divider's axis.
  expect(committed).toEqual([
    [532, 468],
    [500, 500],
  ]);
  await act(async () => root.unmount());
  container.remove();
});

test("⌥-click alone opens a chat to the side", () => {
  const click = { metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, button: 0 };
  expect(isOpenToSideClick({ ...click, altKey: true })).toBe(true);
  expect(isOpenToSideClick(click)).toBe(false);
  expect(isOpenToSideClick({ ...click, altKey: true, metaKey: true })).toBe(false);
  expect(isOpenToSideClick({ ...click, altKey: true, shiftKey: true })).toBe(false);
  expect(isOpenToSideClick({ ...click, altKey: true, button: 1 })).toBe(false);
});

test("closing a pane returns the cursor to the page's chat; closing the page's opens its neighbour there", async () => {
  const pageChat = { id: PAGE_CHAT, workspaceId: "w" };
  const appContext = { session: pageChat } as unknown as AppContextValue;
  const calls: Call[] = [];
  const workbench = {
    closePane: (id: string) => calls.push(["close", id]),
    closePagePane: () => {
      calls.push(["close page"]);
      return { kind: "chat", sessionId: CHAT_TWO } satisfies PaneItem;
    },
  };
  let close: ((id: string) => void) | null = null;
  function Probe() {
    close = useClosePane(workbench, (item) => calls.push(["page", item]));
    return null;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <WithAppContext value={appContext}>
        <Probe />
      </WithAppContext>,
    ),
  );
  await act(async () => {
    close!("p1");
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
  });
  expect(consumeSessionComposerFocusIntent(window, "w", PAGE_CHAT)?.source).toBe("keyboard");
  await act(async () => close!(PAGE_PANE_ID));
  expect(calls).toEqual([
    ["close", "p1"],
    ["close page"],
    ["page", { kind: "chat", sessionId: CHAT_TWO }],
  ]);
  await act(async () => root.unmount());
  container.remove();
});

test("an open app's entry for another of its pages opens that page, in its pane or on the page", async () => {
  const calls: Call[] = [];
  const layout: LayoutNode = {
    type: "split",
    id: "s",
    direction: "row",
    children: [
      SINGLE_PAGE,
      { type: "pane", id: "p1", item: { kind: "app", appId: APP, href: "/reports" } },
    ],
    sizes: [0.5, 0.5],
  };
  const view = await mountDropZone({ calls, layout });
  const entry = (href: string) => {
    const row = document.createElement("a");
    row.setAttribute("data-app-drag", APP);
    row.setAttribute("data-app-href", href);
    document.body.append(row);
    return row;
  };
  const drag = (href: string) => ({ [APP_DRAG_TYPE]: APP, [APP_HREF_DRAG_TYPE]: href });
  // The page it already shows, onto its own pane: nowhere to go.
  let row = entry("/reports");
  await view.start(drag("/reports"), row);
  await view.start(drag("/reports"));
  await view.over({ x: 750, y: 300 }, drag("/reports"));
  expect(view.preview()).toBeNull();
  row.remove();
  await act(async () => {
    window.dispatchEvent(new Event("dragend"));
  });
  // Another of its pages, onto its own pane's centre: that page there.
  row = entry("/admin?tab=users");
  await view.start(drag("/admin?tab=users"), row);
  await view.start(drag("/admin?tab=users"));
  await view.over({ x: 750, y: 300 }, drag("/admin?tab=users"));
  expect(view.preview()?.getAttribute("data-workbench-drop-preview")).toBe("center");
  await view.drop({ x: 750, y: 300 }, drag("/admin?tab=users"));
  expect(calls).toEqual([
    ["open", { kind: "app", appId: APP, href: "/admin?tab=users" }, "p1", "center"],
  ]);
  row.remove();
  await view.unmount();

  // The app is the page: another of its pages opens on the page.
  const onPage: Call[] = [];
  const page = await mountDropZone({
    calls: onPage,
    layout,
    routeItem: { kind: "app", appId: APP, href: "/reports" },
  });
  await page.start(drag("/team"));
  await page.drop({ x: 250, y: 300 }, drag("/team"));
  expect(onPage).toEqual([["page", { kind: "app", appId: APP, href: "/team" }]]);
  await page.unmount();
});

test("an app another pane shows, dropped on the page's centre, swaps with the page", async () => {
  const calls: Call[] = [];
  const layout: LayoutNode = {
    type: "split",
    id: "s",
    direction: "row",
    children: [SINGLE_PAGE, { type: "pane", id: "p1", item: { kind: "app", appId: APP } }],
    sizes: [0.5, 0.5],
  };
  const view = await mountDropZone({ calls, layout });
  const row = document.createElement("a");
  row.setAttribute("data-app-drag", APP);
  document.body.append(row);
  const drag = { [APP_DRAG_TYPE]: APP };
  await view.start(drag, row);
  await view.start(drag);
  await view.over({ x: 250, y: 300 }, drag);
  expect(view.preview()?.getAttribute("data-workbench-drop-preview")).toBe("center");
  await view.drop({ x: 250, y: 300 }, drag);
  // Not a navigation the page would follow back into the app's old place.
  expect(calls).toEqual([["open", { kind: "app", appId: APP }, PAGE_PANE_ID, "center"]]);
  row.remove();
  await view.unmount();
});

test("an app alone on the page offers only another of its pages, at its centre", async () => {
  const calls: Call[] = [];
  const view = await mountDropZone({
    calls,
    routeItem: { kind: "app", appId: APP, href: "/reports" },
  });
  const entry = (href: string) => {
    const row = document.createElement("a");
    row.setAttribute("data-app-drag", APP);
    row.setAttribute("data-app-href", href);
    document.body.append(row);
    return row;
  };
  const drag = (href: string) => ({ [APP_DRAG_TYPE]: APP, [APP_HREF_DRAG_TYPE]: href });
  // The page it shows: neither an edge nor the centre does anything.
  let row = entry("/reports");
  await view.start(drag("/reports"), row);
  await view.start(drag("/reports"));
  await view.over({ x: 20, y: 300 }, drag("/reports"));
  expect(view.preview()).toBeNull();
  await view.over({ x: 500, y: 300 }, drag("/reports"));
  expect(view.preview()).toBeNull();
  row.remove();
  await act(async () => {
    window.dispatchEvent(new Event("dragend"));
  });
  // Another of its pages: the centre opens it there; an edge still doesn't.
  row = entry("/team");
  await view.start(drag("/team"), row);
  await view.start(drag("/team"));
  await view.over({ x: 20, y: 300 }, drag("/team"));
  expect(view.preview()).toBeNull();
  await view.over({ x: 500, y: 300 }, drag("/team"));
  expect(view.preview()?.getAttribute("data-workbench-drop-preview")).toBe("center");
  await view.drop({ x: 500, y: 300 }, drag("/team"));
  expect(calls).toEqual([["page", { kind: "app", appId: APP, href: "/team" }]]);
  row.remove();
  await view.unmount();
});
