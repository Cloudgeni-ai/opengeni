import { expect, test } from "bun:test";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import type { BillingCreditNotification, InboxItem, ListInboxResponse } from "@opengeni/sdk";
import { AppContext, type AppContextValue } from "@opengeni/react/app/app-context";
import { inboxStoreFor, inboxRailBadge } from "@opengeni/react/app/lib/inbox";
import { actRun, registerDom, renderComponent } from "../../../../packages/react/test/render-hook";
import { InboxRoute } from "./inbox";

registerDom();
/** What the rail shows, as rows: its number plus the unread rows behind its dot. */
const railRows = (...args: Parameters<typeof inboxRailBadge>) => {
  const badge = inboxRailBadge(...args);
  return badge.count + badge.updates;
};
const accountId = "11111111-1111-4111-8111-111111111111";
const workspaceId = "22222222-2222-4222-8222-222222222222";
const otherWorkspaceId = "33333333-3333-4333-8333-333333333333";
const notice: BillingCreditNotification = {
  id: "44444444-4444-4444-8444-444444444444",
  accountId,
  kind: "low_balance",
  eventType: "billing.credits.low_balance",
  read: false,
  details: { availableBalanceMicros: 5_000_000 },
  // Current: the inbox shows only notices about something still current.
  createdAt: new Date(Date.now() - 3_600_000).toISOString(),
  action: {
    label: "Manage billing",
    path: `/workspaces/${workspaceId}/organization?section=billing`,
  },
};

test("billing remains reachable when a workspace filter outlives the final chat item", async () => {
  let data: ListInboxResponse = {
    items: [
      {
        id: "55555555-5555-4555-8555-555555555555",
        workspaceId: otherWorkspaceId,
        sessionId: "66666666-6666-4666-8666-666666666666",
        sessionTitle: "Research",
        kind: "notification",
        sourceKey: "research-ready",
        title: "Research is ready",
        subtitle: "",
        body: "Your summary is ready.",
        unread: false,
        snoozedUntil: null,
        choices: [],
        facts: [],
        link: null,
        eventSequence: null,
        urgency: "normal",
        status: "open",
        resolvedAt: null,
        createdAt: notice.createdAt,
        updatedAt: notice.createdAt,
      },
    ],
    billingNotifications: [notice],
    unreadCount: 0,
    needsYouCount: 0,
  };
  const context = {
    client: {
      listInbox: async () => data,
      getInboxSettings: async () => ({ tidyPolicy: "own_sessions" }),
      listWorkspaceMembers: async () => [],
      getMemberNotifications: async () => ({ allowOthers: false }),
    },
    accessKeyVersion: 0,
    authSession: null,
    accessContext: {
      mode: "managed",
      subjectId: "user:owner",
      defaultAccountId: accountId,
      defaultWorkspaceId: workspaceId,
      workspaceGrants: [],
      accountGrants: [
        { accountId, subjectId: "user:owner", role: "owner", permissions: ["billing:read"] },
      ],
    },
    workspaces: [
      { id: workspaceId, accountId, name: "Personal" },
      { id: otherWorkspaceId, accountId, name: "Team" },
    ],
  } as unknown as AppContextValue;
  const router = createRouter({
    routeTree: createRootRoute({ component: () => <InboxRoute workspaceId={workspaceId} /> }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const view = await renderComponent(
    // oxlint-disable-next-line react/jsx-no-constructed-context-values -- one stable fixture created outside React rendering
    <AppContext.Provider value={context}>
      <RouterProvider router={router} />
    </AppContext.Provider>,
  );
  try {
    expect(view.container.querySelector('ul[aria-label="Billing notifications"]')).not.toBeNull();
    const radio = (label: string) =>
      [...view.container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
        (node) => node.textContent?.trim() === label,
      )!;
    await actRun(() => radio("Personal").click());
    expect(view.container.querySelector('ul[aria-label="Billing notifications"]')).toBeNull();
    // Another tab clears the last chat item; this mounted route polls again.
    data = { ...data, items: [] };
    await actRun(() => inboxStoreFor(context).refresh());
    expect(radio("All workspaces")).toBeDefined();
    expect(railRows(inboxStoreFor(context).snapshot.data)).toBe(1);
    await actRun(() => radio("All workspaces").click());
    expect(view.container.querySelector('ul[aria-label="Billing notifications"]')).not.toBeNull();
    expect(view.container.textContent).not.toContain("Nothing is waiting on you");
  } finally {
    await view.unmount();
  }
});

test("what needs the person comes first: repeated billing alerts are one dismissable row last, below replies; only blocking billing joins it; old spikes are gone", async () => {
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
  const spend = (id: number, micros: number, hours: number): BillingCreditNotification => ({
    ...notice,
    id: `77777777-7777-4777-8777-${String(id).padStart(12, "0")}`,
    kind: "unusual_spend",
    eventType: "billing.credits.unusual_spend",
    details: { availableBalanceMicros: 50_000_000, lastHourSpendMicros: micros },
    createdAt: hoursAgo(hours),
  });
  // Today's spikes collapse into one row; the ones from earlier weeks (as in
  // a real inbox: yesterday, 24 Nov, 12 Nov, 9 Nov) no longer show at all.
  const repeats = [spend(3, 10_740_000, 2), spend(2, 10_370_000, 10), spend(1, 11_180_000, 20)];
  const outdated = [
    spend(4, 11_280_000, 30),
    spend(5, 9_990_000, 24 * 14),
    spend(6, 10_370_000, 24 * 26),
    spend(7, 11_180_000, 24 * 29),
  ];
  const failedTopUp: BillingCreditNotification = {
    ...notice,
    id: "88888888-8888-4888-8888-888888888888",
    kind: "topup_failed",
    eventType: "billing.credits.topup_failed",
    read: true,
    // Blocking: stays until resolved, however old.
    createdAt: hoursAgo(24 * 30),
  };
  const chat = {
    workspaceId,
    sessionTitle: "Research",
    subtitle: "",
    body: "",
    unread: false,
    snoozedUntil: null,
    choices: [],
    facts: [],
    link: null,
    eventSequence: null,
    urgency: "normal" as const,
    status: "open" as const,
    resolvedAt: null,
    createdAt: notice.createdAt,
    updatedAt: notice.createdAt,
  } satisfies Partial<InboxItem>;
  let billing = [...repeats, ...outdated, failedTopUp];
  const dismissals: unknown[] = [];
  const reads: string[] = [];
  const context = {
    client: {
      listInbox: async (): Promise<ListInboxResponse> => ({
        items: [
          {
            ...chat,
            id: "99999999-9999-4999-8999-000000000001",
            sessionId: "99999999-9999-4999-8999-100000000001",
            kind: "question",
            sourceKey: "which-region",
            title: "Which region should we use?",
          },
          {
            ...chat,
            id: "99999999-9999-4999-8999-000000000002",
            sessionId: "99999999-9999-4999-8999-100000000002",
            kind: "notification",
            sourceKey: "research-ready",
            title: "Research is ready",
          },
          {
            ...chat,
            id: "99999999-9999-4999-8999-000000000003",
            sessionId: "99999999-9999-4999-8999-100000000003",
            kind: "reply",
            sourceKey: "reply",
            title: "Deploy notes",
          },
        ],
        billingNotifications: billing,
        unreadCount: 0,
        needsYouCount: 1,
      }),
      dismissBillingCreditNotification: async (id: string, options: { accountId: string }) => {
        dismissals.push([id, options]);
        // The server dismisses the latest with every earlier one of its kind.
        billing = billing.filter((each) => each.kind !== "unusual_spend");
        return { ok: true };
      },
      markBillingCreditNotificationRead: async (id: string) => {
        reads.push(id);
        return { ok: true };
      },
      getInboxSettings: async () => ({ tidyPolicy: "own_sessions" }),
      listWorkspaceMembers: async () => [],
      getMemberNotifications: async () => ({ allowOthers: false }),
    },
    accessKeyVersion: 1,
    authSession: null,
    accessContext: {
      mode: "managed",
      subjectId: "user:billing-owner",
      defaultAccountId: accountId,
      defaultWorkspaceId: workspaceId,
      workspaceGrants: [],
      accountGrants: [
        {
          accountId,
          subjectId: "user:billing-owner",
          role: "owner",
          permissions: ["billing:read"],
        },
      ],
    },
    workspaces: [{ id: workspaceId, accountId, name: "Personal" }],
  } as unknown as AppContextValue;
  const router = createRouter({
    routeTree: createRootRoute({ component: () => <InboxRoute workspaceId={workspaceId} /> }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const view = await renderComponent(
    // oxlint-disable-next-line react/jsx-no-constructed-context-values -- one stable fixture created outside React rendering
    <AppContext.Provider value={context}>
      <RouterProvider router={router} />
    </AppContext.Provider>,
  );
  try {
    const lists = () =>
      [...view.container.querySelectorAll<HTMLUListElement>("ul[aria-label]")].map((list) => ({
        label: list.getAttribute("aria-label"),
        rows: [...list.querySelectorAll(":scope > li")].map((row) => row.textContent ?? ""),
      }));
    expect(lists().map((list) => list.label)).toEqual([
      "Needs you",
      "From your agents",
      "Replies",
      "Billing notifications",
    ]);
    const [needsYou, , , billingList] = lists();
    expect(needsYou!.rows[0]).toContain("Credit top-up failed");
    expect(needsYou!.rows[1]).toContain("Which region should we use?");
    expect(billingList!.rows).toHaveLength(1);
    expect(billingList!.rows[0]).toContain("$10.74 used in the last hour");
    expect(billingList!.rows[0]).toContain("3 notices");
    expect(view.container.textContent).not.toContain("$11.28");
    expect(view.container.textContent).not.toContain("7 notices");
    // The spike leads to where the credits went; billing is the quiet second action.
    expect(billingList!.rows[0]).toContain("See usage");
    expect(billingList!.rows[0]).toContain("Manage billing");
    // Open, the actions and dismiss cover everything; a billing row has no "more" menu.
    expect(
      view.container.querySelector('[aria-label="More actions for Spending is higher than usual"]'),
    ).toBeNull();
    // Unread repeats are one row of attention; the failed top-up counts until dismissed.
    expect(railRows(inboxStoreFor(context).snapshot.data)).toBe(3);
    // Shown notices are read, like an agent's note.
    await actRun(() => new Promise((resolve) => setTimeout(resolve, 1600)));
    expect([...reads].sort()).toEqual(repeats.map((repeat) => repeat.id).sort());

    const dismiss = view.container.querySelector<HTMLButtonElement>(
      'ul[aria-label="Billing notifications"] [aria-label="Dismiss: Spending is higher than usual"]',
    )!;
    await actRun(() => dismiss.click());
    expect(dismissals).toEqual([[repeats[0]!.id, { accountId }]]);
    await actRun(() => inboxStoreFor(context).refresh());
    expect(lists().map((list) => list.label)).toEqual(["Needs you", "From your agents", "Replies"]);
    expect(view.container.textContent).toContain("Credit top-up failed");
  } finally {
    await view.unmount();
  }
});
