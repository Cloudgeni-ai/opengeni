import { afterAll, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

import { AppContext, type AppContextValue } from "../../app-context";
import { AppHostProvider, type AppHost } from "../../lib/app-host";
import { useMemoryNavigation } from "../../embed/memory-navigation";
import type { Session } from "../../types";

import { SessionAccessSlot } from "./session-access-slot";

beforeAll(() => {
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  GlobalRegistrator.unregister();
});

// A chat from a workspace that isn't the one this window acts in: its access
// control has nothing to act through, so it can only say who can see it.
const context = {
  accessContext: { subjectId: "viewer-subject" },
  workspaces: [
    { id: "team-1", kind: "team", name: "Platform team" },
    { id: "personal-1", kind: "personal", name: "Kari" },
  ],
  managedSelfContext: null,
  clientConfig: { auth: { mode: "apiKey" } },
  authSession: null,
  client: {},
  captureWorkspaceInvocation: () => null,
  ownsWorkspaceInvocation: () => false,
} as unknown as AppContextValue;

function Host({ children }: { children: ReactNode }) {
  const navigation = useMemoryNavigation({
    initialPath: "/workspaces/team-1/sessions/session-1",
    consoleOrigin: "https://app.example.test",
    handles: () => true,
  });
  return (
    <AppHostProvider host={{ navigation } as unknown as AppHost}>
      <AppContext.Provider value={context}>{children}</AppContext.Provider>
    </AppHostProvider>
  );
}

const base = {
  id: "session-1",
  workspaceId: "team-1",
  title: "Weekly API change summary",
} as unknown as Session;

async function renderSlot(session: Session) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <Host>
        <SessionAccessSlot session={session} />
      </Host>,
    ),
  );
  return {
    container,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

test("says who can see the chat while its control loads, and keeps saying it after", async () => {
  const session = {
    ...base,
    tenancy: { visibility: "private", authorityEpoch: 1 },
  } as unknown as Session;
  const { container, unmount } = await renderSlot(session);
  try {
    // At once: the face, read-only, a lock named Only me.
    expect(
      container.querySelector("[data-session-visibility]")?.getAttribute("data-session-visibility"),
    ).toBe("private");
    expect(container.querySelector("[data-session-visibility] svg.lucide-lock")).not.toBeNull();
    expect(container.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe(
      "Who can see it: Only me",
    );
    // The control has loaded: with nothing to act through it still says it, never nothing.
    await act(async () => {
      await import("../session/session-tenancy-control");
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const face = container.querySelector("[data-session-visibility]");
    expect(face?.getAttribute("data-session-visibility")).toBe("private");
    expect(face?.querySelector("svg.lucide-lock")).not.toBeNull();
    expect(face?.closest('[role="img"]')?.getAttribute("aria-label")).toBe(
      "Who can see it: Only me",
    );
  } finally {
    await unmount();
  }
});

test("a Personal workspace chat without a tenancy record is still Only me; others say nothing", async () => {
  const personal = await renderSlot({ ...base, workspaceId: "personal-1" } as Session);
  try {
    expect(personal.container.querySelector('[aria-label^="Only me."]')).not.toBeNull();
    expect(personal.container.querySelector("svg.lucide-lock")).not.toBeNull();
  } finally {
    await personal.unmount();
  }
  const team = await renderSlot(base);
  try {
    expect(team.container.textContent).toBe("");
    expect(team.container.querySelector("svg")).toBeNull();
  } finally {
    await team.unmount();
  }
});
