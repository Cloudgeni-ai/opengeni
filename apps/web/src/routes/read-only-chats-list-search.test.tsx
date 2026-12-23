// Archived chats: the search survives opening a chat and coming back with Back.
import { afterAll, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";

GlobalRegistrator.register({ url: "https://app.example.test" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const workspaceId = "00000000-0000-4000-8000-000000000001";
const chat = (id: string, displayTitle: string) => ({
  id,
  displayTitle,
  archivedAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
  channelId: null,
});
const chats = [
  chat("00000000-0000-4000-8000-000000000010", "Quarterly planning"),
  chat("00000000-0000-4000-8000-000000000020", "Invoice follow-up"),
];
const listSessionSummaryPage = mock(async (_workspace: string, request: { search?: string }) => ({
  sessions: chats.filter((each) =>
    each.displayTitle.toLowerCase().includes((request.search ?? "").toLowerCase()),
  ),
  nextCursor: null,
}));
const context = {
  client: { listSessionSummaryPage },
  clientConfig: { sessionArchive: { enabled: true, idleDays: 14, maxIdleDays: 60 } },
  workspaces: [
    { id: "00000000-0000-4000-8000-000000000002", settings: { sessionArchiveIdleDays: 3 } },
    { id: workspaceId, settings: { sessionArchiveIdleDays: 45 } },
  ],
};
const AppContextModule = await import("@opengeni/react/app/app-context");
mock.module("@opengeni/react/app/app-context", () => ({
  ...AppContextModule,
  useAppContext: () => context,
}));
const ReactPackage = await import("@opengeni/react");
mock.module("@opengeni/react", () => ({
  ...ReactPackage,
  useChannels: () => ({ channels: [], loading: false, error: null, refresh: async () => {} }),
}));

const { mountListRoutes, settle } = await import("@/lib/list-search-test-router");
const { ReadOnlyChatsRoute } = await import("./read-only-chats");

afterAll(() => {
  mock.restore();
  GlobalRegistrator.unregister();
});

async function waitFor(check: () => boolean) {
  for (let round = 0; round < 20 && !check(); round += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
  }
}

test("Archived chats: Back from an opened chat shows the same search and results", async () => {
  const view = await mountListRoutes(
    [
      {
        path: "/workspaces/$workspaceId/archived",
        render: () => <ReadOnlyChatsRoute workspaceId={workspaceId} />,
      },
      { path: "/workspaces/$workspaceId/sessions/$sessionId", render: () => <h1>Chat</h1> },
    ],
    `/workspaces/${workspaceId}/archived`,
  );
  try {
    await waitFor(() => view.text().includes("Invoice follow-up"));
    // This workspace's own time, not the deployment's or another workspace's.
    expect(view.text()).toContain("Chats with no activity for 45 days are archived too.");
    await view.type("quarterly");
    await waitFor(() => !view.text().includes("Invoice follow-up"));
    expect(view.search().get("q")).toBe("quarterly");
    const row = [...view.container.querySelectorAll<HTMLElement>("button, a")].find((each) =>
      each.textContent?.includes("Quarterly planning"),
    );
    await act(async () => row!.click());
    await settle();
    expect(view.router.state.location.pathname).toContain("/sessions/");
    await view.back();
    await waitFor(() => view.text().includes("Quarterly planning"));
    expect(view.searchbox()?.value).toBe("quarterly");
    expect(view.text()).not.toContain("Invoice follow-up");
  } finally {
    await view.unmount();
  }
});
