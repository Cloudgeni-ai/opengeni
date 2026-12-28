import { expect, test } from "bun:test";
import type { ReactNode } from "react";
import {
  toolReviewFields,
  type InboxItem,
  type ListInboxResponse,
  type ToolActionReview,
} from "@opengeni/sdk";
import type { AppContextValue } from "@opengeni/react/app/app-context";
import { actRun, registerDom, renderComponent } from "../../../../packages/react/test/render-hook";

// Radix portals (the ⋯ menu) decide at import time whether a DOM exists.
registerDom();
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { AppContext } = await import("@opengeni/react/app/app-context");
const { inboxRailBadge, inboxStoreFor } = await import("@opengeni/react/app/lib/inbox");
const { PreferencesPage } = await import("../components/settings/preferences-page");
const { InboxRoute } = await import("./inbox");
const { settleToolReviewDraft, useToolReviewEdit } =
  await import("@opengeni/react/approval-review-model");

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

type Update = { dismissed?: true; snoozedUntil?: string | null; seen?: true };

function fixture(
  items: InboxItem[],
  options: {
    refuse?: Set<string>;
    hold?: Promise<void>;
    /** While set, a list read answers with the list as it was when it started, once this settles. */
    holdRead?: { current: Promise<void> | null };
    /**
     * The server's review of the one waiting approval, or how reading it ends;
     * without it the server has none.
     */
    review?: unknown;
  } = {},
) {
  const updates: [string, unknown][] = [];
  const decisions: unknown[] = [];
  let listed = items;
  let reads = 0;
  const reviewReads: string[] = [];
  const context = {
    client: {
      getToolActionReview: async (_workspace: string, _session: string, approvalId: string) => {
        reviewReads.push(approvalId);
        if (typeof options.review === "function") return options.review();
        if (options.review) return options.review;
        throw Object.assign(new Error("Review not found"), { status: 404 });
      },
      sendApprovalDecision: async (_workspaceId: string, _sessionId: string, decision: unknown) => {
        decisions.push(decision);
        return {};
      },
      listInbox: async (): Promise<ListInboxResponse> => {
        reads += 1;
        const then = listed;
        await options.holdRead?.current;
        return {
          items: then,
          unreadCount: then.filter((each) => each.unread).length,
          needsYouCount: then.filter((each) => each.kind === "question").length,
        };
      },
      updateInboxItem: async (id: string, update: Update) => {
        updates.push([id, update]);
        await options.hold;
        if (options.refuse?.has(id)) throw new Error("refused");
        if (update.dismissed) listed = listed.filter((each) => each.id !== id);
        if (update.snoozedUntil !== undefined) {
          listed = listed.map((each) =>
            each.id === id ? { ...each, snoozedUntil: update.snoozedUntil ?? null } : each,
          );
        }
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
      getAgentLearningSettings: async () => {
        throw new Error("not in this test");
      },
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
  /** Someone settled it elsewhere, so the server stops listing it. */
  const drop = (id: string) => {
    listed = listed.filter((each) => each.id !== id);
  };
  return { context, updates, decisions, reviewReads, reads: () => reads, drop };
}

async function render(context: AppContextValue, page: () => ReactNode, at = "/") {
  const router = createRouter({
    routeTree: createRootRoute({ component: page }),
    history: createMemoryHistory({ initialEntries: [at] }),
  });
  const view = await renderComponent(
    // oxlint-disable-next-line react/jsx-no-constructed-context-values -- one stable fixture created outside React rendering
    <AppContext.Provider value={context}>
      <RouterProvider router={router} />
    </AppContext.Provider>,
  );
  return Object.assign(view, { router });
}

const rows = (container: Element, label: string) =>
  [...container.querySelectorAll(`ul[aria-label="${label}"] > li`)] as HTMLElement[];

const settle = () => actRun(() => new Promise((resolve) => setTimeout(resolve, 0)));

/** Opens a row's ⋯ menu and picks `label`. */
async function pick(row: HTMLElement, label: string) {
  const trigger = row.querySelector<HTMLButtonElement>('button[aria-label^="More actions for"]')!;
  await actRun(() => {
    trigger.dispatchEvent(
      new PointerEvent("pointerdown", { button: 0, ctrlKey: false, bubbles: true }),
    );
  });
  await settle();
  const entry = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (each) => each.textContent?.trim() === label,
  );
  expect(entry).toBeDefined();
  await actRun(() => entry!.click());
  await settle();
}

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
    // Two rows, but the rail still counts items: the question waits on the person, and
    // fifteen unread notes are updates.
    const attention = () => inboxRailBadge(inboxStoreFor(context).snapshot.data);
    expect(attention()).toEqual({ count: 1, updates: 15 });

    const dismiss = grouped.querySelector<HTMLButtonElement>(
      'button[aria-label^="Dismiss all 14"]',
    );
    expect(dismiss).not.toBeNull();
    await actRun(() => dismiss!.click());
    await settle();
    const dismissed = updates.filter(([, update]) => (update as { dismissed?: true }).dismissed);
    expect(dismissed.map(([id]) => id).sort()).toEqual(daily.map((each) => each.id).sort());
    expect(rows(view.container, "From your agents")).toHaveLength(1);
    expect(rows(view.container, "Needs you")).toHaveLength(1);
    // All fourteen left the updates with the row.
    expect(attention()).toEqual({ count: 1, updates: 1 });
  } finally {
    await view.unmount();
  }
});

test("a row of repeats snoozes as one, waits as one row and comes back as one", async () => {
  const daily = Array.from({ length: 14 }, (_, index) => item(index + 1));
  const { context, updates } = fixture(daily);
  const view = await render(context, () => <InboxRoute workspaceId={workspaceId} />);
  try {
    await pick(rows(view.container, "From your agents")[0]!, "Snooze for 1 hour");
    const snoozes = updates.filter(([, update]) => (update as Update).snoozedUntil);
    expect(snoozes.map(([id]) => id).sort()).toEqual(daily.map((each) => each.id).sort());
    expect(rows(view.container, "From your agents")).toHaveLength(0);
    const snoozed = rows(view.container, "Snoozed");
    expect(snoozed).toHaveLength(1);
    expect(snoozed[0]!.textContent).toContain("14 notes");

    updates.length = 0;
    await pick(snoozed[0]!, "Unsnooze");
    expect(updates).toHaveLength(14);
    expect(updates.every(([, update]) => (update as Update).snoozedUntil === null)).toBe(true);
    expect(rows(view.container, "From your agents")).toHaveLength(1);
  } finally {
    await view.unmount();
  }
});

test("while a row's notes are being snoozed, its menu offers nothing that could race them", async () => {
  const daily = Array.from({ length: 14 }, (_, index) => item(index + 1));
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { context, updates } = fixture(daily, { hold });
  const view = await render(context, () => <InboxRoute workspaceId={workspaceId} />);
  try {
    await pick(rows(view.container, "From your agents")[0]!, "Snooze for 1 hour");
    // The first six are in flight; the row already waits under Snoozed.
    expect(updates).toHaveLength(6);
    const [snoozed] = rows(view.container, "Snoozed");
    const trigger = snoozed!.querySelector<HTMLButtonElement>(
      'button[aria-label^="More actions for"]',
    )!;
    await actRun(() => {
      trigger.dispatchEvent(
        new PointerEvent("pointerdown", { button: 0, ctrlKey: false, bubbles: true }),
      );
    });
    await settle();
    const unsnooze = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (each) => each.textContent?.trim() === "Unsnooze",
    );
    expect(unsnooze?.getAttribute("aria-disabled")).toBe("true");
    await actRun(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    release();
    await settle();
    await settle();
    expect(updates).toHaveLength(14);
  } finally {
    await view.unmount();
  }
});

test("a read that started before a row's dismiss can't bring the row back", async () => {
  const daily = Array.from({ length: 14 }, (_, index) => item(index + 1));
  const holdRead: { current: Promise<void> | null } = { current: null };
  const { context, updates, reads } = fixture(daily, { holdRead });
  const view = await render(context, () => <InboxRoute workspaceId={workspaceId} />);
  try {
    let release!: () => void;
    holdRead.current = new Promise<void>((resolve) => {
      release = resolve;
    });
    // A poll starts and reads the fourteen notes, then waits.
    void inboxStoreFor(context).refresh();
    const before = reads();
    const grouped = rows(view.container, "From your agents")[0]!;
    await actRun(() =>
      grouped.querySelector<HTMLButtonElement>('button[aria-label^="Dismiss all 14"]')!.click(),
    );
    await settle();
    expect(updates).toHaveLength(14);
    expect(rows(view.container, "From your agents")).toHaveLength(0);
    // The old read lands after the writes, while the next read still waits:
    // the row stays gone.
    let releaseNext!: () => void;
    holdRead.current = new Promise<void>((resolve) => {
      releaseNext = resolve;
    });
    await actRun(() => release());
    await settle();
    expect(rows(view.container, "From your agents")).toHaveLength(0);
    expect(reads()).toBeGreaterThan(before);
    holdRead.current = null;
    await actRun(() => releaseNext());
    await settle();
    expect(rows(view.container, "From your agents")).toHaveLength(0);
    expect(inboxStoreFor(context).snapshot.data?.items).toEqual([]);
  } finally {
    await view.unmount();
  }
});

test("snoozed notes that come back at different times wait in separate rows", async () => {
  const soon = new Date(Date.now() + 3_600_000).toISOString();
  const later = new Date(Date.now() + 2 * DAY).toISOString();
  const { context } = fixture([
    item(1, { snoozedUntil: soon }),
    item(2, { snoozedUntil: later }),
    item(3, { snoozedUntil: later }),
  ]);
  const view = await render(context, () => <InboxRoute workspaceId={workspaceId} />);
  try {
    const snoozed = rows(view.container, "Snoozed");
    expect(snoozed).toHaveLength(2);
    expect(snoozed.map((row) => row.textContent?.includes("2 notes"))).toEqual([false, true]);
  } finally {
    await view.unmount();
  }
});

test("a note the server refuses comes back at once, in the same row", async () => {
  const daily = Array.from({ length: 14 }, (_, index) => item(index + 1));
  const refused = daily[3]!;
  const { context, reads } = fixture(daily, { refuse: new Set([refused.id]) });
  const view = await render(context, () => <InboxRoute workspaceId={workspaceId} />);
  try {
    const before = reads();
    const grouped = rows(view.container, "From your agents")[0]!;
    await actRun(() =>
      grouped.querySelector<HTMLButtonElement>('button[aria-label^="Dismiss all 14"]')!.click(),
    );
    await settle();
    expect(reads()).toBeGreaterThan(before);
    const [left] = rows(view.container, "From your agents");
    expect(left).toBeDefined();
    expect(left!.textContent).not.toContain("notes ·");
    expect(inboxStoreFor(context).snapshot.data?.items.map((each) => each.id)).toEqual([
      refused.id,
    ]);
  } finally {
    await view.unmount();
  }
});

test("a schedule's current note counts the earlier runs' notes it replaced, in one count", async () => {
  const note = item(1, { thread: { key: "schedule:daily-abuse", earlierCount: 13, earlier: [] } });
  const { context } = fixture([note]);
  const view = await render(context, () => <InboxRoute workspaceId={workspaceId} />);
  try {
    const [row] = rows(view.container, "From your agents");
    expect(row!.textContent).toContain("14 notes");
    expect(row!.textContent).not.toContain("earlier");
    // Only the current note is open, so there is nothing more to dismiss.
    expect(row!.querySelector('button[aria-label^="Dismiss all"]')).toBeNull();
  } finally {
    await view.unmount();
  }
});

test("one run's two open notes in a schedule's thread count its earlier notes once", async () => {
  const thread = { key: "schedule:daily-abuse", earlierCount: 3, earlier: [] };
  const { context } = fixture([item(1, { thread }), item(2, { thread })]);
  const view = await render(context, () => <InboxRoute workspaceId={workspaceId} />);
  try {
    const [row] = rows(view.container, "From your agents");
    expect(row!.textContent).toContain("5 notes");
  } finally {
    await view.unmount();
  }
});

test("a schedule thread past the server's count of 1000 earlier notes reads 1000+", async () => {
  const thread = { key: "schedule:hourly", earlierCount: 1000, earlier: [] };
  const { context } = fixture([item(1, { thread })]);
  const view = await render(context, () => <InboxRoute workspaceId={workspaceId} />);
  try {
    const [row] = rows(view.container, "From your agents");
    expect(row!.textContent).toContain("1000+ notes");
    expect(row!.textContent).not.toContain("1001");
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
    const more = row!.querySelector<HTMLButtonElement>('button[aria-label^="More: "]');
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

test("a short note's link is one tap away, though its text fits in two lines", async () => {
  const note = item(1, {
    sessionTitle: "Reports",
    body: "[Open report](https://example.com/report)",
  });
  const { context } = fixture([note]);
  const view = await render(context, () => <InboxRoute workspaceId={workspaceId} />);
  try {
    const [row] = rows(view.container, "From your agents");
    expect(row!.querySelector("a")).toBeNull();
    const more = row!.querySelector<HTMLButtonElement>('button[aria-label^="More: "]');
    expect(more?.textContent).toBe("More");
    await actRun(() => more!.click());
    expect(row!.querySelector("a")?.getAttribute("href")).toBe("https://example.com/report");
  } finally {
    await view.unmount();
  }
});

test("a long reply opens in place; a short one offers nothing more", async () => {
  // Happy DOM lays nothing out: a body over 120 characters is taller than its two lines.
  const heights = {
    scrollHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight"),
    clientHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight"),
  };
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return (this.textContent?.length ?? 0) > 120 ? 120 : 40;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get: () => 40,
  });
  const long = item(1, {
    kind: "reply",
    sessionTitle: "Landing page copy",
    title: "Landing page copy",
    // The inbox keeps a reply's first 600 characters; this one was longer.
    body: `Here are three shorter hero lines. ${"I'd pick the second one. ".repeat(30)}`.slice(
      0,
      600,
    ),
  });
  const short = item(2, {
    kind: "reply",
    sessionTitle: "Q4 board deck",
    title: "Q4 board deck",
    body: "I tightened the deck to 12 slides.",
  });
  const { context, updates } = fixture([long, short]);
  const view = await render(context, () => <InboxRoute workspaceId={workspaceId} />);
  try {
    const [longRow, shortRow] = rows(view.container, "Replies");
    expect(shortRow!.querySelector('button[aria-label^="More: "]')).toBeNull();
    const more = longRow!.querySelector<HTMLButtonElement>('button[aria-label^="More: "]');
    expect(more?.textContent).toBe("More");
    await actRun(() => more!.click());
    expect(longRow!.querySelector('[data-inbox-clamp="2"]')).toBeNull();
    expect(longRow!.textContent).toContain("I'd pick the second one.");
    // Cut by the inbox: it says so, and the row opens the whole reply.
    expect(longRow!.textContent).toContain(`${long.body.trimEnd()}…`);
    // Read in full here, it is read.
    expect(updates).toContainEqual([long.id, { seen: true }]);
    expect(updates.some(([id]) => id === short.id)).toBe(false);
  } finally {
    await view.unmount();
    for (const [name, descriptor] of Object.entries(heights)) {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
    }
  }
});

test("an inbox refresh behind the Answer dialog keeps the person at the question they reached", async () => {
  const question = item(1, {
    kind: "question",
    title: "Which region?",
    sourceKey: "30000000-0000-4000-8000-000000000001",
  });
  const { context, reads } = fixture([question]);
  const ask = (id: string, kind: "single_select" | "text", labels: string[] = []) => ({
    id,
    kind,
    prompt: id,
    label: null,
    helpText: null,
    options: labels.map((label) => ({ id: label, label, description: null })),
    required: true,
  });
  let loads = 0;
  Object.assign(context.client, {
    getHumanInputRequest: async () => {
      loads += 1;
      return {
        id: question.sourceKey,
        workspaceId,
        sessionId: question.sessionId,
        status: "pending",
        allowSkip: true,
        questions: [ask("region", "single_select", ["eu", "us"]), ask("reason", "text")],
      };
    },
  });
  const view = await render(context, () => <InboxRoute workspaceId={workspaceId} />);
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
  const press = (root: Element, label: string) =>
    actRun(() =>
      [...root.querySelectorAll("button")]
        .find((button) => button.textContent?.trim() === label)!
        .click(),
    );
  try {
    await settle();
    await press(view.container, "Answer");
    await settle();
    await actRun(() => dialog().querySelector<HTMLInputElement>('input[type="radio"]')!.click());
    await press(dialog(), "Next");
    expect(dialog().textContent).toMatch(/Question\s2\sof\s2/);
    const field = dialog().querySelector("textarea");
    expect(field).not.toBeNull();
    const before = reads();
    await actRun(() => inboxStoreFor(context).refresh());
    await settle();
    expect(reads()).toBeGreaterThan(before);
    expect(loads).toBe(1);
    expect(dialog().textContent).toMatch(/Question\s2\sof\s2/);
    // The same field, so what is typed and the cursor stay where they were.
    expect(dialog().querySelector("textarea")).toBe(field);
  } finally {
    await view.unmount();
  }
});

/** The Answer dialog open on one question, with `submit` standing in for the server. */
async function answering(
  submit: (clientEventId: string | undefined) => Promise<{ clientEventId: string | null }>,
  statusAfter = "answered",
  pendingReads = 1,
) {
  const question = item(1, {
    kind: "question",
    title: "Why did it fail?",
    sourceKey: "30000000-0000-4000-8000-000000000002",
    choices: [],
  });
  const { context, drop } = fixture([question]);
  let reads = 0;
  Object.assign(context.client, {
    getHumanInputRequest: async () => ({
      id: question.sourceKey,
      workspaceId,
      sessionId: question.sessionId,
      status: reads++ < pendingReads ? "pending" : statusAfter,
      allowSkip: true,
      questions: [
        {
          id: "reason",
          kind: "text",
          prompt: "Why did it fail?",
          label: null,
          helpText: null,
          options: [],
          required: true,
        },
      ],
    }),
    submitHumanInputResponse: async (
      _workspaceId: string,
      _sessionId: string,
      _requestId: string,
      _response: unknown,
      options?: { clientEventId?: string },
    ) => {
      const event = await submit(options?.clientEventId);
      drop(question.id);
      return event;
    },
  });
  const toasts: string[] = [];
  const { toast } = await import("sonner");
  const seen = new Set(toast.getHistory().map((each) => each.id));
  const view = await render(context, () => <InboxRoute workspaceId={workspaceId} />);
  await settle();
  const press = async (root: Element, label: RegExp) => {
    await actRun(() =>
      [...root.querySelectorAll("button")]
        .find((button) => label.test(button.textContent?.trim() ?? ""))!
        .click(),
    );
    await settle();
  };
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
  await press(view.container, /^Answer$/);
  const type = async (text: string) => {
    const field = dialog()!.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, text);
    const key = Object.keys(field).find((name) => name.startsWith("__reactProps$"))!;
    await actRun(() =>
      (field as unknown as Record<string, { onChange: (event: unknown) => void }>)[key]!.onChange({
        target: field,
        currentTarget: field,
      }),
    );
  };
  await type("The disk was full");
  return {
    view,
    dialog,
    type,
    reopen: async () => {
      await press(dialog()!, /^Close$/);
      expect(dialog()).toBeNull();
      await press(view.container, /^Answer$/);
    },
    send: () => press(dialog()!, /^(Send|Submit)/),
    toasts: () => {
      for (const each of toast.getHistory()) {
        if (!seen.has(each.id) && "title" in each) {
          seen.add(each.id);
          toasts.push(String(each.title));
        }
      }
      return toasts;
    },
  };
}

test("an answer that came after someone else's says so, keeps the text and claims no success", async () => {
  // The server accepts it and returns the earlier answer's event.
  const { view, dialog, send, toasts } = await answering(async () => ({
    clientEventId: "someone-else",
  }));
  try {
    await send();
    expect(dialog()!.textContent).toContain(
      "This question was already answered. Your answer wasn't sent.",
    );
    expect(dialog()!.textContent).toContain("The disk was full");
    expect(dialog()!.querySelector("textarea")).toBeNull();
    expect(toasts()).not.toContain("Answer sent");
    expect(rows(view.container, "Needs you")).toHaveLength(0);
  } finally {
    await view.unmount();
  }
});

/** An answer still on its way when the person tries to leave the question. */
async function sendingSlowly() {
  let finish!: {
    resolve: (event: { clientEventId: string }) => void;
    reject: (error: Error) => void;
  };
  let sends = 0;
  const open = await answering(() => {
    sends += 1;
    return new Promise((resolve, reject) => {
      finish = { resolve, reject };
    });
  });
  await open.send();
  const act = async (run: () => void) => {
    await actRun(run);
    await settle();
  };
  const close = async () => {
    await act(() =>
      [...open.dialog()!.querySelectorAll("button")]
        .find((button) => button.textContent?.trim() === "Close")!
        .click(),
    );
    await act(() =>
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
    );
  };
  return {
    ...open,
    close,
    sends: () => sends,
    late: () => act(() => finish.resolve({ clientEventId: "someone-else" })),
    fail: () => act(() => finish.reject(new Error("network"))),
  };
}

test("the dialog stays until its answer is settled, so a late result can't land elsewhere", async () => {
  const { view, dialog, close, late, sends } = await sendingSlowly();
  try {
    await close();
    expect(dialog()).not.toBeNull();
    await late();
    expect(dialog()!.textContent).toContain(
      "This question was already answered. Your answer wasn't sent.",
    );
    expect(dialog()!.textContent).toContain("The disk was full");
    expect(sends()).toBe(1);
    await close();
    expect(dialog()).toBeNull();
  } finally {
    await view.unmount();
  }
});

test("after a failed send the dialog keeps the text and can be closed", async () => {
  const { view, dialog, close, fail } = await sendingSlowly();
  try {
    await close();
    await fail();
    expect(dialog()!.querySelector("textarea")!.value).toBe("The disk was full");
    await close();
    expect(dialog()).toBeNull();
  } finally {
    await view.unmount();
  }
});

test("leaving the page mid-send still says the answer wasn't sent", async () => {
  const { view, late, toasts } = await sendingSlowly();
  await view.unmount();
  await late();
  expect(toasts()).toContain("This question was already answered. Your answer wasn't sent.");
});

test("an answer to a question that closed says it is no longer open", async () => {
  const { view, dialog, send, toasts } = await answering(async () => {
    throw Object.assign(new Error("conflict"), { status: 409 });
  }, "cancelled");
  try {
    await send();
    expect(dialog()!.textContent).toContain(
      "This question is no longer open. Your answer wasn't sent.",
    );
    expect(dialog()!.textContent).toContain("The disk was full");
    expect(toasts()).not.toContain("Answer sent");
  } finally {
    await view.unmount();
  }
});

test("sending again after a lost reply counts as sent: it is the same answer", async () => {
  const ids: (string | undefined)[] = [];
  const { view, dialog, send, toasts } = await answering(async (clientEventId) => {
    ids.push(clientEventId);
    if (ids.length === 1) throw new Error("network");
    return { clientEventId: clientEventId ?? null };
  });
  try {
    await send();
    expect(dialog()!.querySelector("textarea")!.value).toBe("The disk was full");
    await send();
    expect(ids[0]).toBeTruthy();
    expect(ids[1]).toBe(ids[0]);
    expect(dialog()).toBeNull();
    expect(toasts()).toContain("Answer sent");
  } finally {
    await view.unmount();
  }
});

test("the same answer still counts as sent after closing and reopening the question", async () => {
  let kept: string | undefined;
  const { view, dialog, reopen, type, send, toasts } = await answering(
    async (clientEventId) => {
      if (kept) return { clientEventId: kept };
      kept = clientEventId;
      throw new Error("network");
    },
    "answered",
    2,
  );
  try {
    await send();
    await reopen();
    await type("The disk was full");
    await send();
    expect(dialog()).toBeNull();
    expect(toasts()).toContain("Answer sent");
  } finally {
    await view.unmount();
  }
});

test("an answer edited after a lost reply never passes for the one the server kept", async () => {
  let kept: string | undefined;
  const { view, dialog, type, send, toasts } = await answering(async (clientEventId) => {
    if (kept) return { clientEventId: kept };
    kept = clientEventId;
    throw new Error("network");
  });
  try {
    await send();
    await type("The network was down");
    await send();
    expect(dialog()!.textContent).toContain(
      "This question was already answered. Your answer wasn't sent.",
    );
    expect(dialog()!.textContent).toContain("The network was down");
    expect(toasts()).not.toContain("Answer sent");
  } finally {
    await view.unmount();
  }
});

test("the same one-tap answer after a lost reply counts as sent", async () => {
  const question = item(1, {
    kind: "question",
    sourceKey: "30000000-0000-4000-8000-000000000002",
    choices: [{ id: "north", label: "North" }],
  });
  const { context, drop } = fixture([question]);
  let kept: string | undefined;
  Object.assign(context.client, {
    getHumanInputRequest: async () => ({
      status: kept ? "answered" : "pending",
      questions: [{ id: "region" }],
    }),
    submitHumanInputResponse: async (
      _workspaceId: string,
      _sessionId: string,
      _requestId: string,
      _response: unknown,
      options?: { clientEventId?: string },
    ) => {
      if (kept) {
        drop(question.id);
        return { clientEventId: kept };
      }
      kept = options?.clientEventId;
      throw new Error("network");
    },
  });
  const { toast } = await import("sonner");
  const seen = new Set(toast.getHistory().map((each) => each.id));
  const view = await render(context, () => <InboxRoute workspaceId={workspaceId} />);
  const tap = async () => {
    await actRun(() =>
      [...view.container.querySelectorAll("button")]
        .find((button) => button.textContent?.trim() === "North")!
        .click(),
    );
    await settle();
  };
  try {
    await settle();
    await tap();
    await tap();
    const titles = toast
      .getHistory()
      .filter((each) => !seen.has(each.id))
      .map((each) => ("title" in each ? each.title : null));
    expect(titles).toContain("Answered: North");
    expect(titles).not.toContain("That question was already answered");
  } finally {
    await view.unmount();
  }
});

test("a one-tap answer that came after someone else's claims no success", async () => {
  const question = item(1, {
    kind: "question",
    sourceKey: "30000000-0000-4000-8000-000000000002",
    choices: [{ id: "north", label: "North" }],
  });
  const { context, drop } = fixture([question]);
  let status = "pending";
  Object.assign(context.client, {
    getHumanInputRequest: async () => ({ status, questions: [{ id: "region" }] }),
    submitHumanInputResponse: async () => {
      status = "answered";
      drop(question.id);
      return { clientEventId: "someone-else" };
    },
  });
  const { toast } = await import("sonner");
  const seen = new Set(toast.getHistory().map((each) => each.id));
  const view = await render(context, () => <InboxRoute workspaceId={workspaceId} />);
  try {
    await settle();
    await actRun(() =>
      [...view.container.querySelectorAll("button")]
        .find((button) => button.textContent?.trim() === "North")!
        .click(),
    );
    await settle();
    const titles = toast
      .getHistory()
      .filter((each) => !seen.has(each.id))
      .map((each) => ("title" in each ? each.title : null));
    expect(titles).toEqual(["That question was already answered"]);
    expect(rows(view.container, "Needs you")).toHaveLength(0);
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
    // The icon opens Preferences at its Inbox settings.
    await actRun(() =>
      inbox.container
        .querySelector<HTMLButtonElement>('button[aria-label="Inbox settings"]')!
        .click(),
    );
    await settle();
    const location = inbox.router.state.location;
    expect(location.pathname).toBe(`/workspaces/${workspaceId}/settings`);
    expect(location.search).toEqual({ section: "preferences" });
    expect(location.hash).toBe("inbox");
  } finally {
    await inbox.unmount();
  }
  const scrolled: Element[] = [];
  const scrollIntoView = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this);
  };
  const preferences = await render(
    context,
    () => <PreferencesPage workspaceId={workspaceId} />,
    "/#inbox",
  );
  try {
    await settle();
    const section = preferences.container.querySelector("section#inbox");
    expect(section).not.toBeNull();
    expect(section!.textContent).toContain("Paused goals");
    expect(section!.textContent).toContain("Questions and approvals are time-sensitive");
    expect(preferences.container.textContent).toContain("What agents can do in your inbox");
    // Opened from the icon, the page starts at its Inbox settings.
    expect(scrolled.length).toBeGreaterThan(0);
    expect(scrolled.every((each) => each === section)).toBe(true);
  } finally {
    Element.prototype.scrollIntoView = scrollIntoView;
    await preferences.unmount();
  }
  // Someone without an Inbox (an API key's session) sees no Inbox settings.
  const keyed = fixture([]).context;
  (keyed as { accessContext: { credential?: string } }).accessContext.credential = "api_key";
  const without = await render(keyed, () => <PreferencesPage workspaceId={workspaceId} />);
  try {
    await settle();
    expect(without.container.querySelector("section#inbox")).toBeNull();
  } finally {
    await without.unmount();
  }
});

const sendEmail = item(1, {
  kind: "approval",
  sourceKey: "approval-1",
  title: "Send email",
  sessionTitle: "Reply to Kari",
  body: "Gmail",
});
const field = (key: string, label: string, preview: string, more = {}) => ({
  path: `/$email/${key}`,
  key,
  label,
  preview,
  truncated: false,
  ...more,
});
const emailReview = (fields: unknown[], more = {}) => ({
  version: 1,
  id: "approval-1",
  actionDigest: "digest-1",
  status: "pending",
  title: "Send email",
  toolName: "send_message",
  effects: [],
  fields,
  moreFields: 0,
  availableActions: ["approve", "reject"],
  detailsAvailable: true,
  ...more,
});
const toKari = [
  field("from", "From", "sam@example.com"),
  field("to", "To", "Kari <kari@example.com>"),
  field("subject", "Subject", "Lunch on Friday"),
  field("textBody", "Message", "See you at noon."),
];
const actionButton = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (each) => each.textContent?.trim() === label,
  );
const approveButton = () => actionButton("Approve")!;
/** The row's facts, "Label: value" each. */
const factsOf = (container: Element) =>
  [...container.querySelectorAll("dt")].map(
    (each) => `${each.textContent}: ${each.nextElementSibling?.textContent}`,
  );

/** Shows the inbox with the one waiting email and `review`, its row on screen, then runs `check`. */
async function withApproval(
  review: unknown,
  check: (
    view: Awaited<ReturnType<typeof render>>,
    made: ReturnType<typeof fixture>,
  ) => Promise<void> | void,
  /** Called with how to scroll the row into view; without it the row is on screen. */
  offScreen?: (scrollTo: () => void) => void,
) {
  const made = fixture([sendEmail], { review });
  const original = globalThis.IntersectionObserver;
  globalThis.IntersectionObserver = class {
    show: () => void;
    constructor(callback: IntersectionObserverCallback) {
      this.show = () =>
        callback(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        );
    }
    observe() {
      if (offScreen) offScreen(this.show);
      else this.show();
    }
    disconnect() {}
  } as unknown as typeof IntersectionObserver;
  const view = await render(made.context, () => <InboxRoute workspaceId={workspaceId} />);
  try {
    await settle();
    await settle();
    await check(view, made);
  } finally {
    await view.unmount();
    globalThis.IntersectionObserver = original;
  }
}

test("approving from the inbox never uses up an action whose account lacks the access", async () => {
  await withApproval(
    emailReview(toKari, {
      accessNeeded: {
        connectionId: "conn-1",
        providerDomain: "gmailmcp.googleapis.com",
        scopes: ["https://www.googleapis.com/auth/gmail.compose"],
      },
    }),
    async (view, { decisions }) => {
      await actRun(() => approveButton().click());
      await settle();
      await actRun(() => new Promise((resolve) => setTimeout(resolve, 50)));
      // Its card in the chat asks the provider first, so the chat opens instead.
      expect(decisions).toEqual([]);
      expect(view.router.state.location.pathname).toBe(
        `/workspaces/${workspaceId}/sessions/${sendEmail.sessionId}`,
      );
    },
  );
});

test("an email approval says who gets it and its subject before Approve", async () => {
  const fields = [
    toKari[0],
    toKari[1],
    field("cc", "Cc", "board@example.com"),
    field("bcc", "Bcc", "archive@example.com"),
    field("replyTo", "Reply-To", "ir@example.com"),
    toKari[2],
    toKari[3],
  ];
  await withApproval(emailReview(fields), async (view, { decisions }) => {
    expect(factsOf(view.container)).toEqual([
      "To: Kari <kari@example.com>",
      "Cc: board@example.com",
      "Bcc: archive@example.com",
      "Reply-To: ir@example.com",
      "Subject: Lunch on Friday",
    ]);
    expect(actionButton("Open session")).toBeUndefined();
    await actRun(() => approveButton().click());
    await settle();
    expect(decisions).toEqual([{ approvalId: "approval-1", decision: "approve" }]);
    expect(view.router.state.location.pathname).toBe("/");
  });
});

test("the row says what the action's card warns of or explains", async () => {
  const review = emailReview([], {
    toolName: "admin_action_call",
    consequence: "Sent by the agent: role admin.",
  });
  await withApproval(review, async (view) => {
    expect(view.container.textContent).toContain("Sent by the agent: role admin.");
    expect(approveButton()).toBeDefined();
  });
});

test("the row says how the first message of a chat it would start begins", async () => {
  const fields = [
    {
      ...field(
        "message",
        "First message, written by the agent",
        "Delete old branches.\n\nThen stop.",
      ),
      path: "/body/initialMessage",
    },
  ];
  const review = emailReview(fields, { toolName: "admin_action_call" });
  await withApproval(review, async (view) => {
    expect(view.container.textContent).toContain(
      "First message, written by the agent: Delete old branches. Then stop.",
    );
    expect(approveButton()).toBeDefined();
  });
});

test("a long recipient list says exactly how many more there are and shows them all on request", async () => {
  const everyone = Array.from({ length: 12 }, (_, index) => `person${index + 1}@example.com`);
  const review = emailReview([field("to", "To", everyone.join(", ")), toKari[2]]);
  await withApproval(review, async (view) => {
    expect(factsOf(view.container)[0]).toBe(
      `To: ${everyone.slice(0, 3).join(", ")} and 9\u00a0more`,
    );
    const more = actionButton("and 9\u00a0more")!;
    expect(more.getAttribute("aria-expanded")).toBe("false");
    await actRun(() => more.click());
    expect(factsOf(view.container)[0]).toBe(`To: ${everyone.join(", ")} Show less`);
    expect(actionButton("Show less")!.getAttribute("aria-expanded")).toBe("true");
  });
});

test("an address may break after its @ or before a dot, and nowhere else", async () => {
  const to = "kari.nordmann@mail.example.com, Ola Berg <ola@example.com>";
  await withApproval(emailReview([field("to", "To", to), toKari[2]]), async (view) => {
    expect(factsOf(view.container)[0]).toBe(`To: ${to}`);
    const addresses = [...view.container.querySelectorAll("dd span:has(> wbr)")];
    expect(addresses.map((each) => each.innerHTML)).toEqual([
      "kari<wbr>.nordmann@<wbr>mail<wbr>.example<wbr>.com,",
      "&lt;ola@<wbr>example<wbr>.com&gt;",
    ]);
  });
});

test("an event update says its new title and time before Approve", async () => {
  const saved = toolReviewFields(
    { eventId: "e1", title: "Budget review, part 2", start: "2027-01-06T10:00" },
    { kind: "api", title: "Update event" },
    "update_event",
  );
  const review = emailReview([], { ...saved, toolName: "update_event", title: "Update event" });
  await withApproval(review, async (view) => {
    expect(factsOf(view.container).map((fact) => fact.replace(/\s/g, " "))).toEqual([
      "Title: Budget review, part 2",
      "Start: Wed 6 Jan 2027, 10:00",
    ]);
  });
});

for (const [name, review, note, deny] of [
  ["there is no saved review", undefined, "Couldn't load these details.", true],
  [
    "the review can't be read",
    () => Promise.reject(Object.assign(new Error("Unavailable"), { status: 503 })),
    "Couldn't load these details.",
    true,
  ],
  [
    "a saved draft's recipients are unknown",
    emailReview([], { toolName: "me_messages_message_send" }),
    "Couldn't load the recipients.",
    true,
  ],
  [
    "the event couldn't be loaded",
    emailReview(
      [
        { path: "/$target/0", label: "Calendar", preview: "Team", truncated: false },
        ...["Event", "Organizer"].map((label, index) => ({
          path: `/$unread/${index}`,
          label,
          preview: "Couldn't be loaded",
          truncated: false,
        })),
      ],
      { toolName: "delete_event" },
    ),
    "Couldn't load: Event, Organizer.",
    true,
  ],
  [
    "the recipient list was cut",
    emailReview([
      field("to", "To", "a@example.com, b@example.com, c@exam", { truncated: true }),
      toKari[2],
    ]),
    "Some recipients aren't shown here.",
    true,
  ],
  [
    "only the account's owner can approve",
    emailReview(toKari, {
      availableActions: ["reject"],
      approvedBy: "account_owner",
      accountOwnerLabel: "Kari",
    }),
    "Only Kari can approve this, because it runs on their own account. You can decline it.",
    true,
  ],
  [
    "the person can't see the chat's details",
    () => Promise.reject(Object.assign(new Error("Forbidden"), { status: 403 })),
    "You don't have access to review this action. Ask someone with access to this chat to decide.",
    false,
  ],
] as const)
  test(`the inbox offers no Approve when ${name}`, async () => {
    await withApproval(review, async (view, { decisions }) => {
      expect(view.container.textContent).toContain(note);
      expect(view.container.textContent).not.toContain("Couldn't be loaded");
      expect(approveButton()).toBeUndefined();
      expect(Boolean(actionButton("Deny"))).toBe(deny);
      expect(Boolean(actionButton("Open session"))).toBe(deny);
      if (!deny) return;
      await actRun(() => actionButton("Open session")!.click());
      await settle();
      expect(decisions).toEqual([]);
      expect(view.router.state.location.pathname).toBe(
        `/workspaces/${workspaceId}/sessions/${sendEmail.sessionId}`,
      );
    });
  });

test("Approve waits for the details, Deny doesn't", async () => {
  const review = Promise.withResolvers<unknown>();
  await withApproval(
    () => review.promise,
    async (view, { decisions }) => {
      expect(approveButton().disabled).toBe(true);
      expect(factsOf(view.container)).toEqual([]);
      expect(actionButton("Deny")!.disabled).toBe(false);
      review.resolve(emailReview(toKari));
      await settle();
      expect(approveButton().disabled).toBe(false);
      expect(factsOf(view.container)[0]).toBe("To: Kari <kari@example.com>");
      await actRun(() => actionButton("Deny")!.click());
      await settle();
      expect(decisions).toEqual([{ approvalId: "approval-1", decision: "reject" }]);
    },
  );
});

test("a press that began while Approve was still waiting doesn't approve", async () => {
  const review = Promise.withResolvers<unknown>();
  await withApproval(
    () => review.promise,
    async (_view, { decisions }) => {
      const press = (type: string) =>
        approveButton().dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1 }));
      const click = () =>
        approveButton().dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      await actRun(() => void press("pointerdown"));
      review.resolve(emailReview(toKari));
      await settle();
      await actRun(() => {
        press("pointerup");
        click();
      });
      await settle();
      expect(decisions).toEqual([]);
      await actRun(() => {
        press("pointerdown");
        press("pointerup");
        click();
      });
      await settle();
      expect(decisions).toHaveLength(1);
    },
  );
});

test("an approval's details are read when its row is near the screen, and once", async () => {
  let scrollTo: (() => void) | undefined;
  await withApproval(
    emailReview(toKari),
    async (view, { context, reviewReads, reads }) => {
      expect(reviewReads).toEqual([]);
      await actRun(() => scrollTo!());
      await settle();
      expect(reviewReads).toEqual(["approval-1"]);
      const before = reads();
      await actRun(() => inboxStoreFor(context).refresh());
      await settle();
      expect(reads()).toBeGreaterThan(before);
      expect(reviewReads).toEqual(["approval-1"]);
      expect(factsOf(view.container)[0]).toBe("To: Kari <kari@example.com>");
    },
    (show) => {
      scrollTo = show;
    },
  );
});

test("a row that can approve an email leads to its message in the chat", async () => {
  await withApproval(emailReview(toKari), async (view, { decisions }) => {
    expect(approveButton().disabled).toBe(false);
    await actRun(() => actionButton("Read the message in the chat")!.click());
    await settle();
    expect(decisions).toEqual([]);
    expect(view.router.state.location.pathname).toBe(
      `/workspaces/${workspaceId}/sessions/${sendEmail.sessionId}`,
    );
  });
});

test("an email the person already changed is sent from its chat, never from a row that shows the old one", async () => {
  const waiting = emailReview(toKari, {
    editable: { kind: "email", to: ["kari@example.com"], cc: [], bcc: [], subject: [], body: [] },
  });
  let write!: (text: string) => void;
  const card = await render(fixture([]).context, () => {
    const edit = useToolReviewEdit(waiting as unknown as ToolActionReview, { enabled: true });
    write = (text) => edit!.set("to", text);
    return null;
  });
  await actRun(() => write("ola@example.com"));
  await card.unmount();
  try {
    await withApproval(waiting, async (view, { decisions }) => {
      expect(approveButton()).toBeUndefined();
      expect(view.container.textContent).toContain(
        "You changed this email. Open the chat to read and send your version.",
      );
      expect(factsOf(view.container)).toEqual([]);
      await actRun(() => actionButton("Open session")!.click());
      await settle();
      expect(decisions).toEqual([]);
      expect(view.router.state.location.pathname).toBe(
        `/workspaces/${workspaceId}/sessions/${sendEmail.sessionId}`,
      );
    });
  } finally {
    settleToolReviewDraft(sendEmail.sourceKey);
  }
});
