import { afterAll, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

import { AppContext, createSessionEventFeedStore, type AppContextValue } from "../../app-context";
import { AppHostProvider, type AppHost } from "../../lib/app-host";
import { useMemoryNavigation } from "../../embed/memory-navigation";
import type { Workbench } from "../../lib/workbench";
import type { Session } from "../../types";

import { SidePaneHeader } from "./side-chat-pane";

beforeAll(() => {
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  GlobalRegistrator.unregister();
});

const context = {
  accessContext: { subjectId: "viewer-subject" },
  workspaces: [{ id: "team-1", kind: "team", name: "Platform team" }],
  managedSelfContext: null,
  clientConfig: { auth: { mode: "apiKey" } },
  authSession: null,
  client: {},
  captureWorkspaceInvocation: () => null,
  ownsWorkspaceInvocation: () => false,
  updateSessionTitle: async () => null,
} as unknown as AppContextValue;

function Host({ children }: { children: ReactNode }) {
  const navigation = useMemoryNavigation({
    initialPath: "/workspaces/team-1/sessions/page-chat",
    consoleOrigin: "https://app.example.test",
    handles: () => true,
  });
  return (
    <AppHostProvider host={{ navigation } as unknown as AppHost}>
      <AppContext.Provider value={context}>{children}</AppContext.Provider>
    </AppHostProvider>
  );
}

const side = {
  id: "side-chat",
  workspaceId: "team-1",
  title: "Weekly API change summary",
  tenancy: { visibility: "private", authorityEpoch: 1 },
} as unknown as Session;

test("the chat beside says who can see it between its title and …, and narrows like the page's header", async () => {
  const workbench = {
    sideSession: side,
    layout: { swapped: false },
    swap: () => undefined,
    closeSide: () => undefined,
  } as unknown as Workbench;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <Host>
          <SidePaneHeader
            chat={{ workspaceId: "team-1", sessionId: "side-chat" }}
            workbench={workbench}
            eventFeed={createSessionEventFeedStore()}
            onClose={() => undefined}
          />
        </Host>,
      ),
    );
    // Let the access control load in place of its read-only face.
    await act(async () => {
      await import("../session/session-tenancy-control");
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const header = container.querySelector("[data-side-pane-header]")!;
    // A narrow pane is a title bar of its own: its items keep just their icons there.
    expect(header.className).toContain("@container/titlebar");
    const title = header.querySelector("[data-side-pane-title]")!;
    const access = header.querySelector("[data-side-pane-access] [data-session-visibility]");
    const more = header.querySelector('[aria-label="More actions for the chat beside"]')!;
    expect(access?.getAttribute("data-session-visibility")).toBe("private");
    // Just the lock, as in the page's header; whatever holds it names it Only me.
    expect(access?.querySelector("svg.lucide-lock")).not.toBeNull();
    expect(access?.textContent).toBe("");
    expect(title.compareDocumentPosition(access!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(access!.compareDocumentPosition(more) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Panes stay lean: no agent or model there.
    expect(header.querySelector("[data-session-header-model]")).toBeNull();
    expect(header.querySelector("[data-session-agent]")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
