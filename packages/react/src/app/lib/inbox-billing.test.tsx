import { describe, expect, test } from "bun:test";
import type {
  AccessContext,
  BillingCreditNotification,
  InboxItem,
  ListInboxResponse,
} from "@opengeni/sdk";
import { AppContext, type AppContextValue } from "../app-context";
import { InboxStore, inboxRailBadge, inboxStoreFor, useInbox } from "./inbox";
import {
  billingInboxActionPath,
  billingInboxCopy,
  billingGroupNeedsYou,
  billingInboxUsagePath,
  billingNoticesDismissedWith,
  currentBillingNotices,
  groupBillingNotices,
  inboxBillingAccountIds,
  isBlockingBillingNotice,
} from "./inbox-billing";
import { actRun, registerDom, renderComponent } from "../../../test/render-hook";

registerDom();
/** What the rail shows, as rows: its number plus the unread rows behind its dot. */
const railRows = (...args: Parameters<typeof inboxRailBadge>) => {
  const badge = inboxRailBadge(...args);
  return badge.count + badge.updates;
};
const accountId = "11111111-1111-4111-8111-111111111111";
const workspaceId = "22222222-2222-4222-8222-222222222222";
const otherAccountId = "33333333-3333-4333-8333-333333333333";
const otherWorkspaceId = "44444444-4444-4444-8444-444444444444";
const notice: BillingCreditNotification = {
  id: "55555555-5555-4555-8555-555555555555",
  accountId,
  kind: "low_balance",
  eventType: "billing.credits.low_balance",
  read: false,
  details: { availableBalanceMicros: 5_000_000 },
  createdAt: "2026-11-03T08:00:00Z",
  action: {
    label: "Manage billing",
    path: `/workspaces/${workspaceId}/organization?section=billing`,
  },
};
const response = (): ListInboxResponse => ({
  items: [],
  needsYouCount: 0,
  unreadCount: 0,
  billingNotifications: [notice],
});
const access = (): AccessContext => ({
  mode: "managed",
  subjectId: "user:one",
  defaultAccountId: accountId,
  defaultWorkspaceId: workspaceId,
  workspaceGrants: [],
  accountGrants: [
    { accountId, subjectId: "user:one", role: "owner", permissions: ["billing:read"] },
  ],
});
const context = (client: object): AppContextValue =>
  ({
    client,
    accessContext: access(),
    accessKeyVersion: 0,
    authSession: null,
    workspaces: [
      { id: workspaceId, accountId },
      { id: otherWorkspaceId, accountId: otherAccountId },
    ],
  }) as AppContextValue;

describe("billing inbox state", () => {
  test("chat patches preserve notices and their separate counts; only unread billing adds attention", async () => {
    const store = new InboxStore({ listInbox: async () => response() });
    await store.refresh();
    store.patchItems((items) => [...items]);
    expect(store.snapshot.data).toEqual(response());
    expect(railRows(store.snapshot.data)).toBe(1);
    expect(railRows({ ...response(), billingNotifications: [{ ...notice, read: true }] })).toBe(0);
    expect(railRows({ items: [], unreadCount: 0, needsYouCount: 0 })).toBe(0);
    const reply = {
      id: "chat-reply",
      kind: "reply",
      unread: true,
      snoozedUntil: null,
    } as InboxItem;
    store.patchItems(() => [reply]);
    expect(store.snapshot.data?.unreadCount).toBe(1);
    expect(store.snapshot.data?.needsYouCount).toBe(0);
    expect(railRows(store.snapshot.data)).toBe(2);
    store.patchItems((items) => items.map((item) => ({ ...item, unread: false })));
    expect(store.snapshot.data?.unreadCount).toBe(0);
    expect(railRows(store.snapshot.data)).toBe(1);
    store.patchItems(() => []);
    expect(store.snapshot.data?.billingNotifications).toEqual([notice]);
  });

  test("acknowledges via the billing SDK with the exact account, deduplicates and survives an older poll", async () => {
    const calls: unknown[] = [];
    let resolveRead!: (value: { ok: boolean }) => void;
    let resolvePoll!: (value: ListInboxResponse) => void;
    let polls = 0;
    const store = new InboxStore({
      listInbox: async () =>
        ++polls === 1
          ? response()
          : new Promise((resolve) => {
              resolvePoll = resolve;
            }),
      markBillingCreditNotificationRead: async (...args) => {
        calls.push(args);
        return new Promise((resolve) => {
          resolveRead = resolve;
        });
      },
    });
    await store.refresh();
    const poll = store.refresh();
    const first = store.markBillingRead(notice);
    const second = store.markBillingRead(notice);
    expect(store.snapshot.data?.billingNotifications?.[0]?.read).toBe(false);
    resolveRead({ ok: true });
    await Promise.all([first, second]);
    expect(calls).toEqual([[notice.id, { accountId }]]);
    resolvePoll(response());
    await poll;
    expect(store.snapshot.data?.billingNotifications?.[0]?.read).toBe(true);
    expect(railRows(store.snapshot.data)).toBe(0);
  });

  test("failed reads remain unread and can retry", async () => {
    let succeeds = false;
    const store = new InboxStore({
      listInbox: async () => response(),
      markBillingCreditNotificationRead: async () => ({ ok: succeeds }),
    });
    await store.refresh();
    await expect(store.markBillingRead(notice)).rejects.toThrow();
    expect(railRows(store.snapshot.data)).toBe(1);
    succeeds = true;
    await store.markBillingRead(notice);
    expect(railRows(store.snapshot.data)).toBe(0);
  });

  test("dismissing a row of repeats hides it at once, survives an older poll and asks the server once", async () => {
    const spend = (id: string, createdAt: string): BillingCreditNotification => ({
      ...notice,
      id,
      kind: "unusual_spend",
      eventType: "billing.credits.unusual_spend",
      createdAt,
    });
    const repeats = [
      spend("55555555-5555-4555-8555-000000000003", "2026-11-24T08:00:00Z"),
      spend("55555555-5555-4555-8555-000000000002", "2026-11-12T08:00:00Z"),
      spend("55555555-5555-4555-8555-000000000001", "2026-11-09T08:00:00Z"),
    ];
    const listed = (): ListInboxResponse => ({
      ...response(),
      billingNotifications: [...repeats, notice],
    });
    const calls: unknown[] = [];
    let resolveDismiss!: (value: { ok: boolean }) => void;
    let resolvePoll!: (value: ListInboxResponse) => void;
    let polls = 0;
    const store = new InboxStore({
      listInbox: async () =>
        ++polls === 1
          ? listed()
          : new Promise((resolve) => {
              resolvePoll = resolve;
            }),
      dismissBillingCreditNotification: async (...args) => {
        calls.push(args);
        return new Promise((resolve) => {
          resolveDismiss = resolve;
        });
      },
    });
    await store.refresh();
    expect(railRows(store.snapshot.data)).toBe(2);
    const poll = store.refresh();
    const dismissed = store.dismissBilling(
      groupBillingNotices(store.snapshot.data!.billingNotifications!)[0]!.notices,
    );
    expect(store.snapshot.data?.billingNotifications).toEqual([notice]);
    resolveDismiss({ ok: true });
    await dismissed;
    // The newest repeat stands for the group; the server dismisses the rest.
    expect(calls).toEqual([[repeats[0]!.id, { accountId }]]);
    resolvePoll(listed());
    await poll;
    expect(store.snapshot.data?.billingNotifications).toEqual([notice]);
    expect(railRows(store.snapshot.data)).toBe(1);
  });

  test("a failed dismissal brings the notices back", async () => {
    const store = new InboxStore({
      listInbox: async () => response(),
      dismissBillingCreditNotification: async () => ({ ok: false }),
    });
    await store.refresh();
    await expect(store.dismissBilling([notice])).rejects.toThrow();
    expect(store.snapshot.data?.billingNotifications).toEqual([notice]);
  });

  test("a failed dismissal brings the notices back even when the refresh fails too", async () => {
    let polls = 0;
    const store = new InboxStore({
      listInbox: async () => {
        if (++polls > 1) throw new Error("offline");
        return response();
      },
      dismissBillingCreditNotification: async () => {
        throw new Error("offline");
      },
    });
    await store.refresh();
    await expect(store.dismissBilling([notice])).rejects.toThrow();
    expect(store.snapshot.data?.billingNotifications).toEqual([notice]);
    await store.refresh();
    expect(store.snapshot.data?.billingNotifications).toEqual([notice]);
  });

  test("dismissing credits added takes the failure it resolved with it, so the failure never returns to Needs you", async () => {
    const at = (id: number, kind: BillingCreditNotification["kind"], day: number) => ({
      ...notice,
      id: `44444444-4444-4444-8444-${String(id).padStart(12, "0")}`,
      kind,
      eventType: `billing.credits.${kind}` as const,
      createdAt: `2026-11-${String(day).padStart(2, "0")}T08:00:00Z`,
      read: true,
    });
    const failed = at(1, "topup_failed", 2);
    const added = at(2, "topup_success", 3);
    const failedAgain = { ...at(3, "topup_failed", 4), accountId: otherAccountId };
    const calls: unknown[] = [];
    const store = new InboxStore({
      listInbox: async () => ({
        ...response(),
        billingNotifications: [failedAgain, added, failed],
      }),
      dismissBillingCreditNotification: async (...args) => {
        calls.push(args);
        return new Promise(() => undefined);
      },
    });
    await store.refresh();
    const groups = groupBillingNotices(store.snapshot.data!.billingNotifications!);
    expect(groups.map((group) => [group.latest.kind, group.blocking])).toEqual([
      ["topup_failed", true],
      ["topup_success", false],
      ["topup_failed", false],
    ]);
    void store.dismissBilling(groups[1]!.notices);
    // Hidden at once with what it resolved; another organization's failure stays.
    expect(store.snapshot.data?.billingNotifications).toEqual([failedAgain]);
    expect(calls).toEqual([[added.id, { accountId }]]);
    expect(billingNoticesDismissedWith(added, [failedAgain, added, failed])).toEqual([
      added,
      failed,
    ]);
  });

  test.each(["subject", "credential", "permissions", "organization"])(
    "%s changes retire cached data, stale polls and stale read actions",
    async (change) => {
      let finish!: (data: ListInboxResponse) => void;
      let reads = 0;
      const initial = context({
        listInbox: () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
        markBillingCreditNotificationRead: async () => {
          reads++;
          return { ok: true };
        },
      });
      const old = inboxStoreFor(initial);
      const pending = old.refresh();
      const next = { ...initial, accessContext: { ...initial.accessContext } };
      if (change === "subject") next.accessContext.subjectId = "user:two";
      if (change === "credential") next.accessKeyVersion++;
      if (change === "permissions") next.accessContext.accountGrants = [];
      if (change === "organization") next.accessContext.defaultAccountId = otherAccountId;
      const current = inboxStoreFor(next);
      expect(current).not.toBe(old);
      finish(response());
      await pending;
      await old.markBillingRead(notice);
      expect(reads).toBe(0);
      expect(current.snapshot.data).toBeNull();
      expect(old.snapshot.data).toBeNull();
    },
  );

  test("real hook filters billing by active org, never workspace authority, while retaining chat counts", async () => {
    const fresh = { ...notice, createdAt: new Date(Date.now() - 3_600_000).toISOString() };
    const ctx = context({
      listInbox: async () => ({ ...response(), billingNotifications: [fresh] }),
    });
    function Probe({ workspace }: { workspace: string }) {
      const inbox = useInbox({ workspaceId: workspace });
      return (
        <span>
          {railRows(inbox.data)}:{inbox.data?.unreadCount ?? 0}
        </span>
      );
    }
    const render = (value: AppContextValue, workspace = workspaceId) => (
      <AppContext.Provider value={value}>
        <Probe workspace={workspace} />
      </AppContext.Provider>
    );
    const view = await renderComponent(render(ctx));
    expect(view.container.textContent).toBe("1:0");
    await view.rerender(render(ctx, otherWorkspaceId));
    expect(view.container.textContent).toBe("0:0");
    const viewer = {
      ...ctx,
      accessContext: {
        ...ctx.accessContext,
        accountGrants: [],
        workspaceGrants: [
          { accountId, workspaceId, subjectId: "user:one", permissions: ["workspace:admin"] },
        ],
      },
    } as AppContextValue;
    await view.rerender(render(viewer));
    expect(view.container.textContent).toBe("0:0");
    await actRun(() => window.dispatchEvent(new Event("focus")));
    expect(view.container.textContent).toBe("0:0");
    await view.unmount();
  });
});

describe("billing presentation", () => {
  test("notices about a moment that has passed stop showing; blocking ones stay until resolved", () => {
    const now = Date.parse("2026-12-08T12:00:00Z");
    const hoursAgo = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
    let next = 0;
    const at = (kind: BillingCreditNotification["kind"], hours: number, account = accountId) => ({
      ...notice,
      id: `77777777-7777-4777-8777-${String(++next).padStart(12, "0")}`,
      accountId: account,
      kind,
      eventType: `billing.credits.${kind}` as const,
      createdAt: hoursAgo(hours),
    });
    const shown = (notices: BillingCreditNotification[]) =>
      currentBillingNotices(notices, now).map((each) => `${each.kind}@${each.createdAt}`);
    const key = (each: BillingCreditNotification) => `${each.kind}@${each.createdAt}`;
    // A spending spike and credits added show for a day.
    const spikes = [at("unusual_spend", 2), at("unusual_spend", 23.9), at("unusual_spend", 24)];
    expect(shown(spikes)).toEqual(spikes.slice(0, 2).map(key));
    expect(shown([at("unusual_spend", 24 * 29), at("unusual_spend", 24 * 14)])).toEqual([]);
    const added = at("topup_success", 30);
    expect(shown([added])).toEqual([]);
    // Low credits and a reached limit show for a week unless resolved first.
    const low = at("low_balance", 24 * 6);
    const cap = at("cap_reached", 24 * 6);
    expect(shown([low, cap])).toEqual([key(low), key(cap)]);
    expect(shown([at("low_balance", 24 * 7), at("cap_reached", 24 * 8)])).toEqual([]);
    // A top-up after low credits ends them, even once the top-up itself is old.
    expect(shown([at("low_balance", 50), at("topup_success", 40)])).toEqual([]);
    // Used-up credits after low credits replace them.
    const out = at("exhausted", 1);
    expect(shown([at("low_balance", 2), out])).toEqual([key(out)]);
    // Blocking notices have no time limit, only a resolution.
    const failed = at("topup_failed", 24 * 30);
    const used = at("exhausted", 24 * 30);
    expect(shown([failed, used])).toEqual([key(failed), key(used)]);
    expect(shown([at("topup_failed", 24 * 30), at("topup_success", 24 * 29)])).toEqual([]);
    expect(shown([at("exhausted", 24 * 30), at("low_balance", 1)])).toHaveLength(1);
    // Another organization's top-up never ends this one's failure.
    const elsewhere = at("topup_success", 1, otherAccountId);
    expect(shown([failed, elsewhere])).toEqual([key(failed), key(elsewhere)]);
    // Dismissing a top-up also dismisses the low credits it resolved, as the server does.
    const lowBefore = at("low_balance", 5);
    const topup = at("topup_success", 4);
    expect(billingNoticesDismissedWith(topup, [lowBefore, topup]).map(key)).toEqual([
      key(lowBefore),
      key(topup),
    ]);
    // Credits added never end, or dismiss, used-up credits on their own.
    const usedBefore = at("exhausted", 5);
    expect(shown([usedBefore, topup])).toEqual([key(usedBefore), key(topup)]);
    expect(billingNoticesDismissedWith(topup, [usedBefore, topup]).map(key)).toEqual([key(topup)]);
  });

  test("the real hook shows only current notices: weeks of old spikes are one fresh row or none", async () => {
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
    const spike = (id: number, hours: number): BillingCreditNotification => ({
      ...notice,
      id: `88888888-8888-4888-8888-${String(id).padStart(12, "0")}`,
      kind: "unusual_spend",
      eventType: "billing.credits.unusual_spend",
      details: { availableBalanceMicros: 0, lastHourSpendMicros: 11_000_000 },
      createdAt: hoursAgo(hours),
    });
    const old = [spike(2, 24 * 1.5), spike(3, 24 * 14), spike(4, 24 * 26), spike(5, 24 * 29)];
    let listed = [spike(1, 3), ...old];
    const ctx = context({
      listInbox: async () => ({ ...response(), billingNotifications: listed }),
    });
    function Probe() {
      const inbox = useInbox({ workspaceId });
      const groups = groupBillingNotices(inbox.data?.billingNotifications ?? []);
      return (
        <span>
          {groups.map((group) => group.notices.length).join(",")}|{railRows(inbox.data)}
        </span>
      );
    }
    const view = await renderComponent(
      <AppContext.Provider value={ctx}>
        <Probe />
      </AppContext.Provider>,
    );
    expect(view.container.textContent).toBe("1|1");
    listed = old;
    await actRun(() => window.dispatchEvent(new Event("focus")));
    expect(view.container.textContent).toBe("|0");
    await view.unmount();
  });

  test("repeats group by organization and kind, newest first, and only blocking kinds block", () => {
    const at = (id: number, kind: BillingCreditNotification["kind"], day: number, read = true) => ({
      ...notice,
      id: `55555555-5555-4555-8555-${String(id).padStart(12, "0")}`,
      kind,
      eventType: `billing.credits.${kind}` as const,
      createdAt: `2026-11-${String(day).padStart(2, "0")}T08:00:00Z`,
      read,
    });
    const groups = groupBillingNotices([
      at(1, "unusual_spend", 9),
      at(2, "low_balance", 20),
      at(3, "unusual_spend", 24, false),
      at(4, "unusual_spend", 12),
      { ...at(5, "unusual_spend", 25), accountId: otherAccountId },
      at(6, "topup_failed", 1),
    ]);
    expect(groups.map((group) => [group.latest.id.slice(-1), group.notices.length])).toEqual([
      ["5", 1],
      ["3", 3],
      ["2", 1],
      ["6", 1],
    ]);
    expect(groups[1]!.notices.map((each) => each.id.slice(-1))).toEqual(["3", "4", "1"]);
    expect(groups.map((group) => group.unread)).toEqual([false, true, false, false]);
    expect(groups.map((group) => group.blocking)).toEqual([false, false, false, true]);
    expect(
      (
        [
          "low_balance",
          "exhausted",
          "unusual_spend",
          "topup_success",
          "topup_failed",
          "cap_reached",
        ] as const
      ).filter((kind) => isBlockingBillingNotice({ kind })),
    ).toEqual(["exhausted", "topup_failed"]);
    // Three unread repeats are one row of attention; a blocking notice counts until dismissed.
    expect(
      railRows({
        items: [],
        unreadCount: 0,
        needsYouCount: 0,
        billingNotifications: [
          at(1, "unusual_spend", 9, false),
          at(3, "unusual_spend", 24, false),
          at(6, "topup_failed", 1),
        ],
      }),
    ).toBe(2);
  });
  test("a later recovery resolves a blocking notice, and one the person can't act on here doesn't need them", () => {
    const at = (id: number, kind: BillingCreditNotification["kind"], day: number) => ({
      ...notice,
      id: `66666666-6666-4666-8666-${String(id).padStart(12, "0")}`,
      kind,
      eventType: `billing.credits.${kind}` as const,
      createdAt: `2026-11-${String(day).padStart(2, "0")}T08:00:00Z`,
      read: true,
    });
    const blocking = (notices: BillingCreditNotification[]) =>
      Object.fromEntries(groupBillingNotices(notices).map((g) => [g.latest.kind, g.blocking]));
    // Credits added after a failed top-up resolve it; a failure after them doesn't.
    expect(blocking([at(1, "topup_failed", 2), at(2, "topup_success", 3)]).topup_failed).toBe(
      false,
    );
    expect(blocking([at(1, "topup_failed", 4), at(2, "topup_success", 3)]).topup_failed).toBe(true);
    // A balance above zero (low, or topped up) after used-up credits resolves them.
    expect(blocking([at(1, "exhausted", 2), at(2, "low_balance", 3)]).exhausted).toBe(false);
    expect(blocking([at(1, "exhausted", 2), at(2, "unusual_spend", 3)]).exhausted).toBe(true);
    // Credits added alone don't: the charge may have gone to debt, leaving zero.
    // The server drops used-up credits once its balance check sees credits again.
    expect(blocking([at(1, "exhausted", 2), at(2, "topup_success", 3)]).exhausted).toBe(true);
    // Another organization's recovery never resolves this one.
    expect(
      blocking([
        at(1, "topup_failed", 2),
        { ...at(2, "topup_success", 3), accountId: otherAccountId },
      ]).topup_failed,
    ).toBe(true);

    const [failed] = groupBillingNotices([at(1, "topup_failed", 2)]);
    const workspaces = [{ id: workspaceId, accountId }];
    expect(billingGroupNeedsYou(failed!, { showPurchasePrompts: true, workspaces })).toBe(true);
    expect(billingGroupNeedsYou(failed!, { showPurchasePrompts: false, workspaces })).toBe(false);
    expect(billingGroupNeedsYou(failed!, { showPurchasePrompts: true, workspaces: [] })).toBe(
      false,
    );
    // Once read, a blocking row the person can't act on no longer holds the badge.
    const data = {
      items: [],
      unreadCount: 0,
      needsYouCount: 0,
      billingNotifications: [at(1, "topup_failed", 2)],
    };
    expect(railRows(data)).toBe(1);
    expect(
      railRows(data, (group) =>
        billingGroupNeedsYou(group, { showPurchasePrompts: false, workspaces }),
      ),
    ).toBe(0);
  });
  test("workspace-only, member and another subject's grants never qualify", () => {
    expect(inboxBillingAccountIds(access())).toEqual([accountId]);
    for (const grant of [
      { ...access().accountGrants[0]!, subjectId: "user:two" },
      { ...access().accountGrants[0]!, role: "member" as const },
      { ...access().accountGrants[0]!, permissions: [] },
    ])
      expect(inboxBillingAccountIds({ ...access(), accountGrants: [grant] })).toEqual([]);
  });
  test("billing actions only resolve to a known same-org workspace, including the generic fallback", () => {
    const workspaces = [
      { id: workspaceId, accountId },
      { id: otherWorkspaceId, accountId: otherAccountId },
    ];
    expect(billingInboxActionPath(notice, workspaces)).toBe(notice.action.path);
    expect(
      billingInboxActionPath(
        { ...notice, action: { ...notice.action, path: "/billing" } },
        workspaces,
      ),
    ).toBe(notice.action.path);
    for (const path of [
      "https://example.com",
      "//example.com/billing",
      "javascript:alert(1)",
      `/workspaces/${otherWorkspaceId}/organization?section=billing`,
      `${notice.action.path}&accountId=${otherAccountId}`,
      `/workspaces/${workspaceId}/organization?section=members`,
    ]) {
      expect(
        billingInboxActionPath({ ...notice, action: { ...notice.action, path } }, workspaces),
      ).toBeNull();
    }
    expect(billingInboxActionPath(notice, [])).toBeNull();
  });
  test("usage notices open the usage view in the billing link's workspace; a spike carries its moment", () => {
    const workspaces = [
      { id: workspaceId, accountId },
      { id: otherWorkspaceId, accountId: otherAccountId },
    ];
    const usage = `/workspaces/${workspaceId}/organization?section=insights&view=credits`;
    expect(billingInboxUsagePath(notice, workspaces)).toBe(usage);
    expect(billingInboxUsagePath({ ...notice, kind: "exhausted" }, workspaces)).toBe(usage);
    expect(
      billingInboxUsagePath(
        { ...notice, kind: "unusual_spend", createdAt: "2026-12-07T13:07:15.123Z" },
        workspaces,
      ),
    ).toBe(`${usage}&at=2026-12-07T13:07:15.123Z`);
    // The generic fallback resolves to the same organization's workspace.
    expect(
      billingInboxUsagePath(
        { ...notice, action: { ...notice.action, path: "/billing" } },
        workspaces,
      ),
    ).toBe(usage);
    // Payment notices stay on billing; unknown or foreign workspaces open nothing.
    for (const kind of ["topup_success", "topup_failed", "cap_reached"] as const)
      expect(billingInboxUsagePath({ ...notice, kind }, workspaces)).toBeNull();
    expect(
      billingInboxUsagePath(
        {
          ...notice,
          action: {
            ...notice.action,
            path: `/workspaces/${otherWorkspaceId}/organization?section=billing`,
          },
        },
        workspaces,
      ),
    ).toBeNull();
    expect(billingInboxUsagePath(notice, [])).toBeNull();
  });
  test("all six kinds have concise, truthful copy with amounts in USD", () => {
    const kinds = [
      "low_balance",
      "exhausted",
      "unusual_spend",
      "topup_success",
      "topup_failed",
      "cap_reached",
    ] as const;
    for (const kind of kinds)
      expect(billingInboxCopy({ ...notice, kind }).title.length).toBeGreaterThan(0);
    expect(billingInboxCopy(notice).body).toContain("$5.00");
    expect(billingInboxCopy({ ...notice, kind: "exhausted" }).body).toContain(
      "Model-specific credits",
    );
    expect(
      billingInboxCopy({
        ...notice,
        kind: "unusual_spend",
        details: { ...notice.details, lastHourSpendMicros: 12_500_000 },
      }).body,
    ).toContain("$12.50");
    const paused = { ...notice, kind: "topup_failed", pauseReason: "dispute" } as const;
    expect(billingInboxCopy(paused)).toEqual({
      title: "Automatic top-up is off",
      body: "A payment was disputed. An owner can turn it on again.",
    });
    expect(billingInboxCopy(paused, false).body).toBe("A payment was disputed.");
  });

  test("a later purchase neither hides nor dismisses a top-up paused by a refund", () => {
    const paused = {
      ...notice,
      kind: "topup_failed",
      pauseReason: "refund",
      createdAt: "2026-12-01T10:00:00.000Z",
    } as const;
    const added = {
      ...notice,
      id: "00000000-0000-4000-8000-0000000000ff",
      kind: "topup_success",
      createdAt: "2026-12-01T11:00:00.000Z",
    } as const;
    const now = Date.parse("2026-12-01T12:00:00.000Z");
    expect(currentBillingNotices([paused, added], now)).toEqual([paused, added]);
    expect(billingNoticesDismissedWith(added, [paused, added])).toEqual([added]);
  });
});
