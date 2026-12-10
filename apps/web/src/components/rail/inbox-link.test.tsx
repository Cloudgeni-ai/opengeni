import { expect, mock, test } from "bun:test";
import type { ReactNode } from "react";
import type { InboxItem, ListInboxResponse } from "@opengeni/sdk";
import { AppContext, type AppContextValue } from "@opengeni/react/app/app-context";
import { inboxStoreFor } from "@opengeni/react/app/lib/inbox";
import {
  actRun,
  registerDom,
  renderComponent,
} from "../../../../../packages/react/test/render-hook";

/*
 * The rail's Inbox number counts only what waits on the person, read or not;
 * unread notes and replies are a dot, never a number.
 */
mock.module("@tanstack/react-router", () => ({
  useRouterState: ({ select }: { select: (state: unknown) => unknown }) =>
    select({ location: { pathname: "/workspaces/workspace-1/sessions/session-1" } }),
  Link: ({ children, ...props }: { children: ReactNode }) => (
    <a href="#inbox" {...props}>
      {children}
    </a>
  ),
}));
mock.module("@opengeni/react/app/components/rail/rail-context", () => ({
  useRail: () => ({
    workspaceId: "workspace-1",
    collapsed: false,
    isMobile: false,
    setDrawerOpen: () => undefined,
  }),
}));
registerDom();
const { InboxLink } = await import("./inbox-link");

const item = (id: string, kind: InboxItem["kind"], unread: boolean): InboxItem => ({
  id,
  workspaceId: "workspace-1",
  sessionId: "session-1",
  sessionTitle: "Daily digest",
  kind,
  sourceKey: id,
  title: id,
  subtitle: "",
  body: "",
  facts: [],
  link: null,
  eventSequence: null,
  choices: [],
  urgency: "normal",
  status: "open",
  unread,
  snoozedUntil: null,
  createdAt: "2026-12-09T08:00:00Z",
  updatedAt: "2026-12-09T08:00:00Z",
  resolvedAt: null,
});

test("the number counts what waits on the person; unread updates are a dot", async () => {
  let items: InboxItem[] = [item("note", "notification", true), item("reply", "reply", true)];
  const context = {
    client: {
      listInbox: async (): Promise<ListInboxResponse> => ({
        items,
        needsYouCount: items.filter((entry) => entry.kind === "question").length,
        unreadCount: items.filter((entry) => entry.unread).length,
      }),
    },
    accessKeyVersion: 0,
    authSession: null,
    accessContext: {
      mode: "managed",
      subjectId: "user:owner",
      defaultAccountId: "account-1",
      defaultWorkspaceId: "workspace-1",
      workspaceGrants: [],
      accountGrants: [],
    },
    workspaces: [{ id: "workspace-1", accountId: "account-1", name: "Personal" }],
  } as unknown as AppContextValue;
  const view = await renderComponent(
    // oxlint-disable-next-line react/jsx-no-constructed-context-values -- one stable fixture created outside React rendering
    <AppContext.Provider value={context}>
      <InboxLink />
    </AppContext.Provider>,
  );
  const link = () => view.container.querySelector("a")!;
  const badge = () => link().querySelector("[data-count-badge]")?.getAttribute("data-count-badge");
  try {
    await actRun(() => inboxStoreFor(context).refresh());
    // Two unread updates: a dot, no number.
    expect(link().getAttribute("aria-label")).toBe("Inbox, unread updates");
    expect(badge()).toBe("dot");

    // A question waits on the person, read or not: the number is 1, not 3.
    items = [...items, item("question", "question", false)];
    await actRun(() => inboxStoreFor(context).refresh());
    expect(link().getAttribute("aria-label")).toBe("Inbox, 1 waiting");
    expect(badge()).toBe("count");
    expect(link().textContent).toContain("1");

    // Reading the updates (as opening the Inbox does) leaves the number alone.
    inboxStoreFor(context).patchItems((current) =>
      current.map((entry) => ({ ...entry, unread: false })),
    );
    await actRun(async () => {});
    expect(link().getAttribute("aria-label")).toBe("Inbox, 1 waiting");

    // Past 99 the label caps like the badge itself.
    items = [
      ...items,
      ...Array.from({ length: 120 }, (_, index) => item(`ask-${index}`, "question", false)),
    ];
    await actRun(() => inboxStoreFor(context).refresh());
    expect(link().getAttribute("aria-label")).toBe("Inbox, 99+ waiting");
    items = items.filter((entry) => !entry.id.startsWith("ask-"));
    await actRun(() => inboxStoreFor(context).refresh());

    // Answered: nothing waits and nothing is unread.
    items = items
      .filter((entry) => entry.kind !== "question")
      .map((entry) => ({
        ...entry,
        unread: false,
      }));
    await actRun(() => inboxStoreFor(context).refresh());
    expect(link().getAttribute("aria-label")).toBe("Inbox");
    expect(badge()).toBeUndefined();
  } finally {
    await view.unmount();
  }
});
