import { afterAll, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createRef } from "react";
import { createRoot } from "react-dom/client";

import {
  SESSION_DRAG_TYPE,
  SESSION_WORKSPACE_DRAG_TYPE,
  type SideChat,
  type Workbench,
} from "../../lib/workbench";
import { AppContext, type AppContextValue } from "../../app-context";
import { consumeSessionComposerFocusIntent } from "../../lib/session-focus";
import { isOpenToSideClick } from "./session-list";
import { SideDropZone } from "./session-shell";
import { useCloseSide } from "./side-chat-pane";

beforeAll(() => {
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  GlobalRegistrator.unregister();
});

const CHAT_TWO = "2b0c6a3e-5d1f-4c8a-9e7b-1f2d3c4b5a69";

function dragEvent(type: string, clientX: number, data: Record<string, string>): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clientX", { value: clientX });
  Object.defineProperty(event, "dataTransfer", {
    value: {
      types: Object.keys(data),
      getData: (format: string) => data[format] ?? "",
      dropEffect: "none",
    },
  });
  return event;
}

test("a chat dragged from the sidebar onto the page's right half opens to the side", async () => {
  const opened: Array<{ chat: SideChat; at: string | undefined }> = [];
  const workbench = {
    openToSide: (chat: SideChat, options?: { at?: "left" | "right" }) =>
      opened.push({ chat, at: options?.at }),
  } as unknown as Workbench;
  const canvas = document.createElement("div");
  canvas.getBoundingClientRect = () =>
    ({ left: 200, width: 800, top: 0, height: 600, right: 1000, bottom: 600 }) as DOMRect;
  const canvasRef = createRef<HTMLDivElement>() as { current: HTMLDivElement | null };
  canvasRef.current = canvas;
  const row = document.createElement("div");
  row.setAttribute("data-session-row", "");
  row.setAttribute("draggable", "true");
  const container = document.createElement("div");
  document.body.append(row, container);
  const root = createRoot(container);
  const data = { [SESSION_DRAG_TYPE]: CHAT_TWO, "text/plain": "Chat two" };
  try {
    await act(async () =>
      root.render(<SideDropZone workbench={workbench} workspaceId="w" canvasRef={canvasRef} />),
    );
    // Nothing covers the page until a chat is dragged.
    expect(container.querySelector("[data-side-drop-cover]")).toBeNull();
    await act(async () => {
      row.dispatchEvent(dragEvent("dragstart", 50, data));
    });
    const cover = container.querySelector("[data-side-drop-cover]");
    expect(cover).not.toBeNull();

    // The left half is not a target.
    await act(async () => {
      cover!.dispatchEvent(dragEvent("dragover", 300, data));
    });
    expect(container.querySelector("[data-side-drop-zone]")).toBeNull();
    await act(async () => {
      cover!.dispatchEvent(dragEvent("dragover", 800, data));
    });
    expect(container.querySelector("[data-side-drop-zone]")?.textContent).toBe("Open to the side");

    await act(async () => {
      cover!.dispatchEvent(dragEvent("drop", 800, data));
    });
    expect(opened).toEqual([{ chat: { workspaceId: "w", sessionId: CHAT_TWO }, at: "right" }]);
    expect(container.querySelector("[data-side-drop-cover]")).toBeNull();

    // A drop on the left half opens nothing.
    await act(async () => {
      row.dispatchEvent(dragEvent("dragstart", 50, data));
    });
    await act(async () => {
      container
        .querySelector("[data-side-drop-cover]")!
        .dispatchEvent(dragEvent("drop", 300, data));
    });
    expect(opened).toHaveLength(1);
    expect(container.querySelector("[data-side-drop-cover]")).toBeNull();

    // A file dragged in from outside is the composer's, not the side's.
    await act(async () => {
      window.dispatchEvent(dragEvent("dragenter", 800, { Files: "" }));
    });
    expect(container.querySelector("[data-side-drop-cover]")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    row.remove();
  }
});

test("dropping the page's own chat keeps the chat beside it", async () => {
  const opened: SideChat[] = [];
  const workbench = {
    openToSide: (chat: SideChat) => opened.push(chat),
  } as unknown as Workbench;
  const canvas = document.createElement("div");
  canvas.getBoundingClientRect = () =>
    ({ left: 0, width: 1000, top: 0, height: 600, right: 1000, bottom: 600 }) as DOMRect;
  const canvasRef = { current: canvas };
  const row = document.createElement("div");
  row.setAttribute("data-session-row", "");
  row.setAttribute("draggable", "true");
  const container = document.createElement("div");
  document.body.append(row, container);
  const root = createRoot(container);
  const pageChat = "7d1e9c2a-4b3f-4e6a-8c5d-0a1b2c3d4e5f";
  try {
    await act(async () =>
      root.render(
        <SideDropZone
          workbench={workbench}
          workspaceId="w"
          pageChatId={pageChat}
          canvasRef={canvasRef}
        />,
      ),
    );
    for (const sessionId of [pageChat, CHAT_TWO]) {
      const data = { [SESSION_DRAG_TYPE]: sessionId };
      await act(async () => {
        row.dispatchEvent(dragEvent("dragstart", 50, data));
      });
      await act(async () => {
        container
          .querySelector("[data-side-drop-cover]")!
          .dispatchEvent(dragEvent("drop", 800, data));
      });
    }
    expect(opened).toEqual([{ workspaceId: "w", sessionId: CHAT_TWO }]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    row.remove();
  }
});

test("dragging the page's own chat from the sidebar offers no side", async () => {
  const workbench = { openToSide: () => undefined } as unknown as Workbench;
  const canvasRef = { current: document.createElement("div") };
  const pageChat = "7d1e9c2a-4b3f-4e6a-8c5d-0a1b2c3d4e5f";
  const row = document.createElement("div");
  row.setAttribute("data-session-row", pageChat);
  row.setAttribute("draggable", "true");
  const container = document.createElement("div");
  document.body.append(row, container);
  const root = createRoot(container);
  const data = { [SESSION_DRAG_TYPE]: pageChat };
  try {
    await act(async () =>
      root.render(
        <SideDropZone
          workbench={workbench}
          workspaceId="w"
          pageChatId={pageChat}
          canvasRef={canvasRef}
        />,
      ),
    );
    await act(async () => {
      row.dispatchEvent(dragEvent("dragstart", 50, data));
      window.dispatchEvent(dragEvent("dragenter", 800, data));
    });
    expect(container.querySelector("[data-side-drop-cover]")).toBeNull();
    // Once that drag ends, another chat's drag offers the side again.
    await act(async () => {
      window.dispatchEvent(new Event("dragend"));
      window.dispatchEvent(dragEvent("dragenter", 800, { [SESSION_DRAG_TYPE]: CHAT_TWO }));
    });
    expect(container.querySelector("[data-side-drop-cover]")).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    row.remove();
  }
});

test("a chat dragged in from another workspace's window doesn't replace the chat beside", async () => {
  const opened: SideChat[] = [];
  const workbench = {
    openToSide: (chat: SideChat) => opened.push(chat),
  } as unknown as Workbench;
  const canvas = document.createElement("div");
  canvas.getBoundingClientRect = () =>
    ({ left: 0, width: 1000, top: 0, height: 600, right: 1000, bottom: 600 }) as DOMRect;
  const canvasRef = { current: canvas };
  const workspace = "0f1e2d3c-4b5a-4968-8776-655443322110";
  const otherWorkspace = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <SideDropZone workbench={workbench} workspaceId={workspace} canvasRef={canvasRef} />,
      ),
    );
    for (const from of [otherWorkspace, workspace]) {
      const data = { [SESSION_DRAG_TYPE]: CHAT_TWO, [SESSION_WORKSPACE_DRAG_TYPE]: from };
      await act(async () => {
        window.dispatchEvent(dragEvent("dragenter", 800, data));
      });
      await act(async () => {
        container
          .querySelector("[data-side-drop-cover]")!
          .dispatchEvent(dragEvent("drop", 800, data));
      });
    }
    expect(opened).toEqual([{ workspaceId: workspace, sessionId: CHAT_TWO }]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("⌥-click alone opens a chat to the side", () => {
  const click = { metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, button: 0 };
  expect(isOpenToSideClick({ ...click, altKey: true })).toBe(true);
  expect(isOpenToSideClick(click)).toBe(false);
  expect(isOpenToSideClick({ ...click, altKey: true, metaKey: true })).toBe(false);
  expect(isOpenToSideClick({ ...click, altKey: true, shiftKey: true })).toBe(false);
  expect(isOpenToSideClick({ ...click, altKey: true, button: 1 })).toBe(false);
});

const pageChat = { id: "7d1e9c2a-4b3f-4e6a-8c5d-0a1b2c3d4e5f", workspaceId: "w" };
const appContext = { session: pageChat } as unknown as AppContextValue;

test("closing the chat beside (× or Enter on its splitter) returns the cursor to the page's chat", async () => {
  let closed = 0;
  const workbench = { closeSide: () => closed++ } as unknown as Workbench;
  let close: (() => void) | null = null;
  function Probe() {
    close = useCloseSide(workbench);
    return null;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <AppContext.Provider value={appContext}>
          <Probe />
        </AppContext.Provider>,
      ),
    );
    await act(async () => {
      close!();
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    });
    expect(closed).toBe(1);
    expect(consumeSessionComposerFocusIntent(window, "w", pageChat.id)?.source).toBe("keyboard");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
