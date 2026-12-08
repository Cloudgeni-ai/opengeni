import { expect, test } from "bun:test";
import type { ReactNode } from "react";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import type { InboxItem, ListInboxResponse } from "@opengeni/sdk";
import { AppContext, type AppContextValue } from "@opengeni/react/app/app-context";
import { inboxAttentionCount, inboxStoreFor } from "@opengeni/react/app/lib/inbox";
import { actRun, registerDom, renderComponent } from "../../../../packages/react/test/render-hook";
import { InboxSettingsSections } from "../components/settings/inbox-settings-sections";
import { InboxRoute } from "./inbox";

registerDom();
const accountId = "11111111-1111-4111-8111-111111111111";
const workspaceId = "22222222-2222-4222-8222-222222222222";
const DAY = 86_400_000;

function item(index: number, fields: Partial<InboxItem> = {}): InboxItem {
  const at = new Date(Date.now() - (index + 1) * DAY).toISOString();
  return {
    id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    workspaceId,
    // A schedule that starts a chat per run: each run's chat has the schedule's name.
    sessionId: `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    sessionTitle: "Daily abuse check",
    kind: "notification",
    sourceKey: `abuse-${index}`,
    title: "No abuse found",
    subtitle: "",
    body: "Checked 412 new accounts and 38 workspaces. Nothing to block.\n\n- Signups: normal\n- Spend: normal",
    facts: [],
    link: null,
    eventSequence: null,
    choices: [],
    urgency: "normal",
    status: "open",
    unread: true,
    snoozedUntil: null,
    createdAt: at,
    updatedAt: at,
    resolvedAt: null,
    ...fields,
  };
}

function fixture(items: InboxItem[]) {
  const updates: [string, unknown][] = [];
  let listed = items;
  const context = {
    client: {
      listInbox: async (): Promise<ListInboxResponse> => ({
        items: listed,
        unreadCount: listed.filter((each) => each.unread).length,
        needsYouCount: listed.filter((each) => each.kind === "question").length,
      }),
      updateInboxItem: async (id: string, update: { dismissed?: true }) => {
        updates.push([id, update]);
        if (update.dismissed) listed = listed.filter((each) => each.id !== id);
        return { ok: true };
      },
      getInboxSettings: async () => ({
        tidyPolicy: "own_sessions",
        pausedGoals: false,
        replies: true,
        timeSensitiveNeedsYou: false,
      }),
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
      accountGrants: [],
    },
    workspaces: [{ id: workspaceId, accountId, name: "Personal" }],
  } as unknown as AppContextValue;
  return { context, updates };
}

async function render(context: AppContextValue, page: () => ReactNode) {
  const router = createRouter({
    routeTree: createRootRoute({ component: page }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return await renderComponent(
    // oxlint-disable-next-line react/jsx-no-constructed-context-values -- one stable fixture created outside React rendering
    <AppContext.Provider value={context}>
      <RouterProvider router={router} />
    </AppContext.Provider>,
  );
}

const rows = (container: Element, label: string) =>
  [...container.querySelectorAll(`ul[aria-label="${label}"] > li`)] as HTMLElement[];

test("a schedule's fourteen daily notes are one row with a count, and one dismiss clears them all", async () => {
  const daily = Array.from({ length: 14 }, (_, index) => item(index + 1));
  const question = item(20, {
    kind: "question",
    sourceKey: "which-region",
    title: "Which region should we use?",
    sessionTitle: "Staging cluster",
    body: "",
    unread: false,
  });
  const research = item(0, { sessionTitle: "Research", title: "Research is ready", body: "Done." });
  const { context, updates } = fixture([research, ...daily, question]);
  const view = await render(context, () => <InboxRoute workspaceId={workspaceId} />);
  try {
    const notes = rows(view.container, "From your agents");
    expect(notes).toHaveLength(2);
    expect(notes[0]!.textContent).toContain("Research is ready");
    const grouped = notes[1]!;
    expect(grouped.textContent).toContain("14 notes");
    expect(grouped.textContent).toContain("Daily abuse check");
    // The rail still counts items, not rows: the question and fifteen unread notes.
    expect(inboxAttentionCount(inboxStoreFor(context).snapshot.data)).toBe(16);

    const dismiss = grouped.querySelector<HTMLButtonElement>(
      'button[aria-label^="Dismiss all 14"]',
    );
    expect(dismiss).not.toBeNull();
    await actRun(() => dismiss!.click());
    await actRun(() => new Promise((resolve) => setTimeout(resolve, 0)));
    const dismissed = updates.filter(([, update]) => (update as { dismissed?: true }).dismissed);
    expect(dismissed.map(([id]) => id).sort()).toEqual(daily.map((each) => each.id).sort());
    expect(rows(view.container, "From your agents")).toHaveLength(1);
    expect(rows(view.container, "Needs you")).toHaveLength(1);
  } finally {
    await view.unmount();
  }
});

test("a note shows two lines, and its whole text and facts are one tap away", async () => {
  const note = item(1, {
    sessionTitle: "Deploys",
    facts: [{ label: "Version", value: "6.48.0" }],
  });
  const { context } = fixture([note]);
  const view = await render(context, () => <InboxRoute workspaceId={workspaceId} />);
  try {
    const [row] = rows(view.container, "From your agents");
    const clamp = row!.querySelector<HTMLElement>('[data-inbox-clamp="2"]');
    expect(clamp?.className).toContain("line-clamp-2");
    expect(clamp?.textContent).toContain("Checked 412 new accounts");
    // Until asked, neither the bullets nor the facts show.
    expect(row!.querySelector("dl")).toBeNull();
    expect(row!.querySelector("li li")).toBeNull();
    const more = row!.querySelector<HTMLButtonElement>("button[aria-expanded]");
    expect(more?.textContent).toBe("More");
    await actRun(() => more!.click());
    expect(more!.getAttribute("aria-expanded")).toBe("true");
    expect(more!.textContent).toBe("Less");
    expect(row!.querySelector("dl")?.textContent).toContain("6.48.0");
    expect(row!.querySelectorAll("li li")).toHaveLength(2);
    expect(row!.querySelector('[data-inbox-clamp="2"]')).toBeNull();
  } finally {
    await view.unmount();
  }
});

test("Inbox settings live in Preferences; the Inbox page has no subtitle and one settings icon", async () => {
  const { context } = fixture([item(1)]);
  const inbox = await render(context, () => <InboxRoute workspaceId={workspaceId} />);
  try {
    const text = inbox.container.textContent ?? "";
    expect(text).not.toContain("Questions, updates and billing notices for you.");
    expect(text).not.toContain("What agents can do");
    expect(text).not.toContain("Paused goals");
    expect(inbox.container.querySelectorAll('button[aria-label="Inbox settings"]')).toHaveLength(1);
    expect(inbox.container.querySelector('[data-slot="page-header-description"]')).toBeNull();
  } finally {
    await inbox.unmount();
  }
  const preferences = await render(context, () => (
    <InboxSettingsSections workspaceId={workspaceId} workspaceName="Personal" />
  ));
  try {
    await actRun(() => new Promise((resolve) => setTimeout(resolve, 0)));
    const section = preferences.container.querySelector("section#inbox");
    expect(section).not.toBeNull();
    expect(section!.textContent).toContain("Paused goals");
    expect(section!.textContent).toContain("Questions and approvals are time-sensitive");
    expect(preferences.container.textContent).toContain("What agents can do in your inbox");
  } finally {
    await preferences.unmount();
  }
});
