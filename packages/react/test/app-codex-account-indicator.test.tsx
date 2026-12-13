import { afterAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import { createRoot } from "react-dom/client";

import { fakeClient, WORKSPACE_ID } from "./fake-client";

{
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
}
const { OpenGeniProvider } = await import("../src");
const { SubscriptionAccountIndicator } =
  await import("../src/app/components/session/subscription-account-indicator");
const { retainSharedQueries } = await import("../src/app/lib/shared-query");
afterAll(() => GlobalRegistrator.unregister());

test("hides cached quotas when the live Codex check reports no data", async () => {
  const account = {
    id: "unavailable",
    label: "Team Codex",
    status: "active",
    plan: "Pro",
    allocatorEnabled: true,
    fiveHour: { percent: 10, remaining: 90 },
    weekly: { percent: 20, remaining: 80 },
  };
  const client = Object.assign(fakeClient({}), {
    listSessionCodexAccounts: async () => ({
      accounts: [account],
      currentAccount: account,
      currentSelection: { credentialId: account.id, waiting: false },
      pinnedAccountId: null,
      lastAccountId: account.id,
      activeAccountId: account.id,
      settings: {
        rotationEnabled: true,
        rotationStrategy: "sharded",
        activeCredentialId: account.id,
      },
    }),
    refreshCodexUsage: async () => ({ usage: { unavailable: { status: "no-data", usage: null } } }),
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <OpenGeniProvider client={client} workspaceId={WORKSPACE_ID}>
          <SubscriptionAccountIndicator
            workspaceId={WORKSPACE_ID}
            sessionId="no-data"
            organizationId={null}
            provider="codex"
            events={[]}
          />
        </OpenGeniProvider>,
      ),
    );
    await act(async () =>
      container
        .querySelector("button")!
        .dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false })),
    );
    // On touch the button's own box is the 44px target; the bordered pill
    // inside it is what shows, 24px tall as on a desktop.
    const trigger = container.querySelector<HTMLElement>("[data-subscription-account-trigger]")!;
    expect(trigger.className).toContain("pointer-coarse:min-h-11");
    expect(trigger.className).not.toContain("border");
    expect(trigger.className).not.toContain("after:");
    const face = trigger.querySelector<HTMLElement>("[data-subscription-account-face]")!;
    expect(face.className).toContain("h-6");
    expect(face.className).toContain("border");
    // The pill is 44px wide on touch, so the button around it is too.
    expect(face.className).toContain("pointer-coarse:min-w-11");
    expect(face.className).not.toContain("min-h-11");
    expect(document.body.textContent).toContain("Usage unavailable");
    expect(document.body.textContent).toContain("Team Codex");
    expect(document.body.textContent).toContain("Pro");
    expect(document.body.textContent).not.toContain("% used");
    expect(document.querySelector('[role="progressbar"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="billing-class-icon-codex_subscription"]'),
    ).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("running accepted account remains labeled while the switcher offers only the new pool", async () => {
  const client = Object.assign(fakeClient({}), {
    listSessionCodexAccounts: async () => ({
      accounts: [
        { id: "next", label: "New workspace account", status: "active", allocatorEnabled: true },
      ],
      currentAccount: {
        id: "accepted",
        label: "Accepted organization account",
        status: "active",
        allocatorEnabled: true,
      },
      currentSelection: { credentialId: "accepted", waiting: false },
      pinnedAccountId: null,
      lastAccountId: "accepted",
      activeAccountId: "next",
      settings: { rotationEnabled: true, rotationStrategy: "sharded", activeCredentialId: "next" },
    }),
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <OpenGeniProvider client={client} workspaceId={WORKSPACE_ID}>
          <SubscriptionAccountIndicator
            workspaceId={WORKSPACE_ID}
            sessionId="running"
            organizationId={null}
            provider="codex"
            events={[]}
          />
        </OpenGeniProvider>,
      ),
    );
    const trigger = container.querySelector("button")!;
    expect(trigger.getAttribute("aria-label")).toBe(
      "Codex account · Accepted organization account",
    );
    await act(async () =>
      trigger.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false }),
      ),
    );
    const choices = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map(
      (row) => row.textContent,
    );
    expect(choices.some((choice) => choice?.includes("New workspace account"))).toBe(true);
    expect(choices.some((choice) => choice?.includes("Accepted organization account"))).toBe(false);
    expect(document.body.textContent).toContain("Current account");
    expect(document.body.textContent).toContain("Use for next turn");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("shows the blocked account instead of a healthy default and permits repeating Auto", async () => {
  const calls: string[] = [];
  const client = Object.assign(fakeClient({}), {
    listCodexAccounts: async () => {
      throw new Error("workspace pool must not drive a session retry picker");
    },
    refreshCodexUsage: async () => ({
      usage: {
        blocked: {
          status: "limit_reached" as const,
          usage: {
            status: "limit_reached" as const,
            planType: "pro",
            fiveHour: {
              used: 100,
              limit: 100,
              remaining: 0,
              percent: 100,
              resetAt: null,
              resetAfterSeconds: null,
              limitWindowSeconds: 18000,
            },
            weekly: {
              used: 10,
              limit: 100,
              remaining: 90,
              percent: 10,
              resetAt: null,
              resetAfterSeconds: null,
              limitWindowSeconds: 604800,
            },
            limitReached: true,
            fetchedAt: new Date().toISOString(),
          },
        },
      },
    }),
    listSessionCodexAccounts: async () => ({
      pinnedAccountId: null,
      lastAccountId: null,
      currentAccount: null,
      currentSelection: { credentialId: "blocked", waiting: true },
      accounts: [
        {
          id: "blocked",
          label: "Blocked account",
          fiveHour: { percent: 100, remaining: 0 },
          weekly: { percent: 10, remaining: 90 },
          status: "active",
          plan: "pro",
          allocatorEnabled: true,
        },
        {
          id: "healthy",
          label: "Healthy default",
          status: "active",
          plan: "pro",
          allocatorEnabled: true,
        },
      ],
      activeAccountId: "healthy",
      settings: {
        rotationEnabled: true,
        rotationStrategy: "sharded",
        activeCredentialId: "healthy",
      },
    }),
    pinSessionCodexAccount: async (_workspace: string, _session: string, target: string) => {
      calls.push(target);
      return { pinned: target, appliedTo: "waiting_turn" };
    },
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <OpenGeniProvider client={client} workspaceId={WORKSPACE_ID}>
          <SubscriptionAccountIndicator
            workspaceId={WORKSPACE_ID}
            sessionId="session"
            organizationId={null}
            provider="codex"
            events={[]}
          />
        </OpenGeniProvider>,
      ),
    );
    const trigger = container.querySelector("button")!;
    expect(trigger.getAttribute("aria-label")).toBe(
      "Codex account · Blocked account · Limit reached",
    );
    await act(async () =>
      trigger.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false }),
      ),
    );
    expect(document.body.textContent).toContain("Retry with");
    const windows = document.querySelectorAll<HTMLElement>(
      '[data-slot="subscription-usage-window"]',
    );
    expect(windows.length).toBe(2);
    expect(windows[0]!.getAttribute("aria-label")).toBe("5h: Limit reached");
    expect(windows[0]!.getAttribute("aria-valuenow")).toBe("0");
    expect(windows[1]!.getAttribute("aria-label")).toBe("Week: 90% left");
    expect(windows[1]!.getAttribute("aria-valuenow")).toBe("90");
    const blockedOption = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (el) => el.textContent?.includes("Blocked account"),
    );
    // The selected account's quota is already shown in the summary above.
    expect(blockedOption).toBeDefined();
    expect(blockedOption?.textContent).not.toContain("left");
    const auto = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
      el.textContent?.includes("Automatic"),
    );
    expect(auto).toBeDefined();
    await act(async () => auto!.click());
    expect(calls).toEqual(["auto"]);
    expect(document.body.textContent).toContain("Selection saved. Capacity is being rechecked.");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("weekly-only live usage replaces a mislabeled cached 5-hour reading", async () => {
  const client = Object.assign(fakeClient({}), {
    listSessionCodexAccounts: async () => ({
      accounts: [
        {
          id: "weekly-only",
          label: "Weekly-only account",
          status: "active",
          plan: "pro",
          allocatorEnabled: true,
          fiveHour: { percent: 66, remaining: 34 },
          weekly: { percent: 0, remaining: 100 },
        },
      ],
      currentAccount: {
        id: "weekly-only",
        label: "Weekly-only account",
        status: "active",
        plan: "pro",
        allocatorEnabled: true,
        fiveHour: { percent: 66, remaining: 34 },
        weekly: { percent: 0, remaining: 100 },
      },
      currentSelection: { credentialId: "weekly-only", waiting: false },
      pinnedAccountId: "weekly-only",
      lastAccountId: "weekly-only",
      activeAccountId: "weekly-only",
      settings: {
        rotationEnabled: true,
        rotationStrategy: "sharded",
        activeCredentialId: "weekly-only",
      },
    }),
    refreshCodexUsage: async () => ({
      usage: {
        "weekly-only": {
          status: "ok" as const,
          usage: {
            status: "ok" as const,
            planType: "pro",
            fiveHour: null,
            weekly: {
              used: 66,
              limit: 100,
              remaining: 34,
              percent: 66,
              resetAt: null,
              resetAfterSeconds: null,
              limitWindowSeconds: 604800,
            },
            limitReached: false,
            fetchedAt: new Date().toISOString(),
          },
        },
      },
    }),
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <OpenGeniProvider client={client} workspaceId={WORKSPACE_ID}>
          <SubscriptionAccountIndicator
            workspaceId={WORKSPACE_ID}
            sessionId="weekly"
            organizationId={null}
            provider="codex"
            events={[]}
          />
        </OpenGeniProvider>,
      ),
    );
    await act(async () =>
      container
        .querySelector("button")!
        .dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false })),
    );
    const windows = document.querySelectorAll<HTMLElement>(
      '[data-slot="subscription-usage-window"]',
    );
    expect(windows).toHaveLength(1);
    expect(windows[0]!.getAttribute("aria-label")).toBe("Week: 34% left");
    expect(document.body.textContent).not.toContain("5h");
    expect(document.body.textContent).not.toContain("100% left");
    expect(document.body.textContent).toContain("Weekly-only account");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("navigating back and reopening keeps the last account and live usage on screen", async () => {
  let listReads = 0;
  let usageReads = 0;
  let releaseUsage: (() => void) | null = null;
  const reading = (remaining: number) => ({
    used: 100 - remaining,
    limit: 100,
    remaining,
    percent: 100 - remaining,
    resetAt: null,
    resetAfterSeconds: null,
    limitWindowSeconds: 604800,
  });
  const account = {
    id: "team",
    label: "Team account",
    status: "active",
    plan: "pro",
    allocatorEnabled: true,
    weekly: { percent: 10, remaining: 90 },
  };
  const client = Object.assign(fakeClient({}), {
    listSessionCodexAccounts: async () => {
      listReads += 1;
      return {
        accounts: [account],
        currentAccount: account,
        currentSelection: { credentialId: "team", waiting: false },
        pinnedAccountId: null,
        lastAccountId: "team",
        activeAccountId: "team",
        settings: {
          rotationEnabled: true,
          rotationStrategy: "sharded",
          activeCredentialId: "team",
        },
      };
    },
    refreshCodexUsage: async () => {
      usageReads += 1;
      // The second check is slow: the menu must not blank out meanwhile.
      if (usageReads > 1) await new Promise<void>((resolve) => (releaseUsage = resolve));
      return {
        usage: {
          team: {
            status: "ok" as const,
            usage: {
              status: "ok" as const,
              planType: "pro",
              fiveHour: null,
              weekly: reading(usageReads > 1 ? 55 : 72),
              limitReached: false,
              fetchedAt: new Date().toISOString(),
            },
          },
        },
      };
    },
  });
  const indicator = (
    <OpenGeniProvider client={client} workspaceId={WORKSPACE_ID}>
      <SubscriptionAccountIndicator
        workspaceId={WORKSPACE_ID}
        sessionId="cached"
        organizationId={null}
        provider="codex"
        events={[]}
      />
    </OpenGeniProvider>
  );
  const open = (container: HTMLElement) =>
    act(async () =>
      container
        .querySelector("button")!
        .dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false })),
    );
  const close = () =>
    act(async () =>
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
    );
  const weeklyBar = () =>
    document.querySelector<HTMLElement>(
      '[data-slot="subscription-usage-window"][aria-label^="Week:"]',
    );

  // The console retains reads for its client above the routed pages, so
  // leaving the session page (and its provider subtree) keeps them.
  const release = retainSharedQueries(client);
  const first = document.createElement("div");
  document.body.append(first);
  const firstRoot = createRoot(first);
  await act(async () => firstRoot.render(indicator));
  await open(first);
  expect(weeklyBar()?.getAttribute("aria-valuenow")).toBe("72");
  await close();
  // Let the post-check account re-read settle before leaving.
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  const readsBeforeLeaving = listReads;
  // Click away to another page: the session header unmounts.
  await act(async () => firstRoot.unmount());
  first.remove();

  // Back to the session: the first frame already shows the account control,
  // not the loading skeleton, and nothing waits on the network.
  const second = document.createElement("div");
  document.body.append(second);
  const secondRoot = createRoot(second);
  let skeletonOnFirstFrame: boolean | null = null;
  try {
    act(() => secondRoot.render(indicator));
    skeletonOnFirstFrame = second.querySelector('[aria-label="Loading Codex account"]') !== null;
    await act(async () => undefined);
    expect(skeletonOnFirstFrame).toBe(false);
    expect(second.querySelector("button")?.getAttribute("aria-label")).toContain(
      "Codex account · Team account",
    );
    expect(listReads).toBe(readsBeforeLeaving);

    // Reopening within the reuse window shows the last live reading at once
    // and does not ask the provider again.
    await open(second);
    expect(document.body.textContent).not.toContain("Checking usage");
    expect(weeklyBar()?.getAttribute("aria-valuenow")).toBe("72");
    expect(usageReads).toBe(1);
    await close();

    // A later re-check keeps the previous reading visible until the new one lands.
    // Age the retained reading past the reuse window.
    const realNow = Date.now;
    Date.now = () => realNow() + 60_000;
    try {
      await open(second);
      expect(usageReads).toBe(2);
      expect(document.body.textContent).not.toContain("Checking usage");
      expect(weeklyBar()?.getAttribute("aria-valuenow")).toBe("72");
    } finally {
      Date.now = realNow;
    }
    await act(async () => releaseUsage?.());
    await act(async () => undefined);
    expect(weeklyBar()?.getAttribute("aria-valuenow")).toBe("55");
  } finally {
    await act(async () => secondRoot.unmount());
    second.remove();
    release();
  }
});
