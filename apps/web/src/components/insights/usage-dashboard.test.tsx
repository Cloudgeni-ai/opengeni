import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import { createRoot } from "react-dom/client";

import type { UsageResponse, UsageScope } from "./usage-contract";
import { fixtureUsage } from "./usage-fixtures";
import type { UsageSearch } from "./usage-search";

let nextUsage: UsageResponse;
let nextAutomationPage: Pick<UsageResponse, "automations" | "automationNextCursor"> | null = null;
let nextError: unknown = null;
let nextCalls: unknown[] = [];
const requests: Array<{ path: string; query: Record<string, string> }> = [];

const requestJson = mock(
  async (_method: string, path: string, _body: unknown, query: Record<string, string>) => {
    requests.push({ path, query });
    if (nextError) throw nextError;
    if (path.endsWith("/calls")) return { calls: nextCalls, nextCursor: null };
    if (query.automationCursor && nextAutomationPage) return nextAutomationPage;
    return nextUsage;
  },
);
const context = {
  client: {
    requestJson,
    getWorkspaceInsightsSiteUsage: async () => ({ rows: [] }),
    getSitePlatformUsage: async () => ({
      workspaceId: "ws",
      periodStart: "2026-10-01",
      billingMode: "usage_only",
      meters: [],
      estimatedMicros: 0,
      chargedMicros: 0,
      shadowMicros: 0,
      brake: { engaged: false, engagedAt: null },
    }),
  },
};
mock.module("@opengeni/react/app/app-context", () => ({ useAppContext: () => context }));

beforeAll(() => {
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
});

afterAll(() => {
  mock.restore();
  GlobalRegistrator.unregister();
});

beforeEach(() => {
  nextUsage = fixtureUsage();
  nextAutomationPage = null;
  nextError = null;
  nextCalls = [];
  resetUsageSourceMemo();
  requests.length = 0;
  requestJson.mockClear();
});

const { UsageDashboard } = await import("./usage-dashboard");
const { resetUsageSourceMemo } = await import("./usage-source");

const WORKSPACE: UsageScope = {
  kind: "workspace",
  workspaceId: "11111111-1111-4111-8111-111111111111",
  accountId: "22222222-2222-4222-8222-222222222222",
};

async function render(search: UsageSearch = {}, scope: UsageScope = WORKSPACE) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const changes: UsageSearch[] = [];
  const opened: Array<[string, string | null]> = [];
  await act(async () => {
    root.render(
      <UsageDashboard
        scope={scope}
        search={search}
        onSearchChange={(next) => changes.push(next)}
        onOpenSession={(sessionId, workspaceId) => opened.push([sessionId, workspaceId])}
        deniedMessage="No access."
      />,
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return {
    container,
    changes,
    opened,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

function breakdownTitles(container: HTMLElement): string[] {
  const table = container.querySelector('[role="table"][aria-label^="Usage by"]');
  return [...(table?.querySelectorAll('[role="rowgroup"]:last-child > [role="row"]') ?? [])].map(
    (row) => row.querySelector('[role="rowheader"] [id]')?.textContent ?? "",
  );
}

function rowAction(container: HTMLElement, title: string): HTMLButtonElement | null {
  return (
    [...container.querySelectorAll<HTMLButtonElement>("button[data-row-action]")].find(
      (button) => button.textContent === title,
    ) ?? null
  );
}

/** The browser's local YYYY-MM-DDTHH:MM for an instant, as a datetime-local input shows it. */
function localInput(iso: string): string {
  const date = new Date(iso);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Types into a controlled input; happy-dom's input events do not reach React, so call its handler. */
function typeInto(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  const key = Object.keys(input).find((property) => property.startsWith("__reactProps$"))!;
  (input as unknown as Record<string, { onChange: (event: { target: HTMLInputElement }) => void }>)[
    key
  ]!.onChange({ target: input });
}

describe("Insights usage dashboard", () => {
  test("asks the usage API with the selection and shows KPIs with token classes", async () => {
    const view = await render({
      range: "30d",
      group: "model",
      model: "codex-subscription/codex/gpt-6.1-sol",
    });
    try {
      expect(requests[0]?.path).toBe(`/v1/workspaces/${WORKSPACE.workspaceId}/insights/usage`);
      expect(requests[0]?.query).toMatchObject({
        range: "30d",
        groupBy: "model",
        model: "codex-subscription/codex/gpt-6.1-sol",
      });
      const text = view.container.textContent ?? "";
      expect(text).toContain("Spend");
      expect(text).toContain("Cache hit rate");
      // Every token class with its share of cost.
      for (const label of ["Input", "Cache reads", "Cache writes", "Output"]) {
        expect(text).toContain(label);
      }
      expect(
        view.container.querySelector('[role="table"][aria-label="Tokens and cost by type"]'),
      ).not.toBeNull();
    } finally {
      await view.unmount();
    }
  });

  test("names models and providers for people, never raw ids", async () => {
    const view = await render();
    try {
      const titles = breakdownTitles(view.container);
      expect(titles).toContain("GPT-6.1 Sol");
      expect(titles).toContain("Opus 5.5");
      expect(titles).toContain("Grok 4.6");
      const text = view.container.textContent ?? "";
      expect(text).not.toContain("codex/gpt-6.1-sol");
      expect(text).not.toContain("organization-claude-subscription");
      expect(text).toContain("ChatGPT plan");
      expect(text).toContain("Claude plan");
    } finally {
      await view.unmount();
    }
  });

  test("an unpriced model reads as a dash, not $0.00 or Unknown", async () => {
    const view = await render();
    try {
      const grok = [...view.container.querySelectorAll('[role="row"]')].find((row) =>
        row.textContent?.includes("Grok 4.6"),
      );
      expect(grok?.textContent).toContain("—");
      expect(grok?.textContent).not.toContain("$0.00");
      expect(view.container.textContent).not.toContain("Unknown");
    } finally {
      await view.unmount();
    }
  });

  test("spend says how many calls in the period have no price, past ones included", async () => {
    const totals = nextUsage.totals;
    nextUsage = {
      ...nextUsage,
      totals: {
        ...totals,
        calls: totals.calls + 360,
        byPayer: {
          ...totals.byPayer,
          own_key: {
            calls: (totals.byPayer?.own_key?.calls ?? 0) + 360,
            chargedMicros: totals.byPayer?.own_key?.chargedMicros ?? 0,
            listMicros: totals.byPayer?.own_key?.listMicros ?? 0,
          },
        },
      },
    };
    const unpriced = nextUsage.totals.calls - nextUsage.totals.pricedCalls;
    const view = await render();
    try {
      expect(view.container.textContent).toContain(
        `estimated · ${unpriced.toLocaleString("en-US")} calls not priced`,
      );
    } finally {
      await view.unmount();
    }
  });

  test("selecting a row filters to it and drills one level down", async () => {
    const view = await render();
    try {
      await act(async () => rowAction(view.container, "GPT-6.1 Sol")?.click());
      expect(view.changes.at(-1)).toEqual({
        group: "rootSession",
        model: "codex-subscription/codex/gpt-6.1-sol",
      });
    } finally {
      await view.unmount();
    }
  });

  test("native session rows drill down using the session UUID", async () => {
    const sessionId = "33333333-3333-4333-8333-333333333333";
    nextUsage = fixtureUsage({ groupBy: "rootSession" });
    nextUsage.groups = [
      {
        ...nextUsage.groups.find((group) => group.kind === "item")!,
        key: `item:${sessionId}`,
        label: "Example chat",
      },
    ];
    const view = await render({ group: "rootSession" });
    try {
      await act(async () => rowAction(view.container, "Example chat")?.click());
      expect(view.changes.at(-1)).toEqual({ root: sessionId });
      const menu = view.container.querySelector<HTMLButtonElement>(
        '[aria-label="More for Example chat"]',
      );
      expect(menu).not.toBeNull();
    } finally {
      await view.unmount();
    }
  });

  test("agent rows show each agent's own avatar, and initials only without one", async () => {
    nextUsage = fixtureUsage({ groupBy: "agent" });
    const listAgents = mock(async (workspaceId: string) => [
      {
        id: "66666666-0000-4000-8000-000000000001",
        workspaceId,
        name: "PR reviewer",
        avatar: { kind: "icon", icon: "bot", hue: 210 },
      },
      {
        id: "66666666-0000-4000-8000-000000000002",
        workspaceId,
        name: "Release notes",
        avatar: null,
      },
    ]);
    (context.client as Record<string, unknown>).listAgents = listAgents;
    const view = await render({ group: "agent" });
    try {
      expect(listAgents).toHaveBeenCalledWith(WORKSPACE.workspaceId);
      const kinds = [
        ...view.container.querySelectorAll('[role="table"] [role="row"] [data-session-avatar]'),
      ].map((tile) => tile.getAttribute("data-session-avatar"));
      expect(kinds.sort()).toEqual(["icon", "letters"]);
    } finally {
      delete (context.client as Record<string, unknown>).listAgents;
      await view.unmount();
    }
  });

  test("organization agent rows show avatars from the workspaces the usage covers", async () => {
    const ORG = {
      kind: "organization" as const,
      accountId: "22222222-2222-4222-8222-222222222222",
      workspaceId: null,
    };
    nextUsage = fixtureUsage({ groupBy: "agent", scope: ORG });
    const orgAgents = mock(async (workspaceId: string) =>
      workspaceId === "33333333-0000-4000-8000-000000000001"
        ? [
            {
              id: "66666666-0000-4000-8000-000000000001",
              workspaceId,
              name: "PR reviewer",
              avatar: { kind: "icon", icon: "bot", hue: 210 },
            },
          ]
        : [],
    );
    (context.client as Record<string, unknown>).listAgents = orgAgents;
    // Across an organization the rows carry no workspace: the covered workspaces are read.
    const org = await render({ group: "agent" }, ORG);
    try {
      expect(orgAgents).toHaveBeenCalledWith("33333333-0000-4000-8000-000000000001");
      const kinds = [
        ...org.container.querySelectorAll('[role="table"] [role="row"] [data-session-avatar]'),
      ].map((tile) => tile.getAttribute("data-session-avatar"));
      expect(kinds).toContain("icon");
    } finally {
      delete (context.client as Record<string, unknown>).listAgents;
      await org.unmount();
    }
  });

  test("other groupings read no agents", async () => {
    const listAgents = mock(async () => []);
    (context.client as Record<string, unknown>).listAgents = listAgents;
    const view = await render({ group: "model" });
    try {
      expect(listAgents).not.toHaveBeenCalled();
    } finally {
      delete (context.client as Record<string, unknown>).listAgents;
      await view.unmount();
    }
  });

  test("switching the group-by keeps the filters", async () => {
    nextUsage = fixtureUsage({ groupBy: "payer" });
    const view = await render({ group: "payer", prov: "anthropic" });
    try {
      expect(breakdownTitles(view.container)).toEqual([
        "Plans",
        "Opengeni credits",
        "Your API keys",
      ]);
      expect(requests[0]?.query).toMatchObject({ groupBy: "payer", provider: "anthropic" });
    } finally {
      await view.unmount();
    }
  });

  test("other people's private chats are amount rows that filter to the person, never to a chat", async () => {
    nextUsage = fixtureUsage({ groupBy: "rootSession" });
    const view = await render({ group: "rootSession" });
    try {
      const titles = breakdownTitles(view.container);
      expect(titles).toContain("Private chats");
      expect(titles).toContain("Deleted chats");
      expect(titles).toContain("Insights redesign");
      const privateRow = [...view.container.querySelectorAll('[role="row"]')].find((row) =>
        row.textContent?.startsWith("Private chats"),
      );
      // Names the person only; no session id, no "Open session".
      expect(privateRow?.textContent).toContain("Ada Lovelace");
      expect(privateRow?.querySelector('[aria-label^="More for"]')).toBeNull();
      expect(view.container.innerHTML).not.toContain("private:owner-1");
      await act(async () => rowAction(view.container, "Private chats")?.click());
      expect(view.changes.at(-1)).toEqual({ who: "person-2" });
      const deletedRow = [...view.container.querySelectorAll('[role="row"]')].find((row) =>
        row.textContent?.startsWith("Deleted chats"),
      );
      expect(deletedRow?.querySelector("button[data-row-action]")).toBeNull();
      expect(deletedRow?.textContent).not.toContain("Private");
      // Readable sessions drill into their models.
      await act(async () => rowAction(view.container, "Insights redesign")?.click());
      expect(view.changes.at(-1)).toEqual({
        root: "aaaaaaaa-0000-4000-8000-000000000002",
      });
    } finally {
      await view.unmount();
    }
  });

  test("filters combine, show as chips and travel to the server", async () => {
    const filtered = await render({ who: "person-2", src: "slack" });
    try {
      expect(requests.at(-1)?.query).toMatchObject({ person: "person-2", source: "slack" });
      const chips = [
        ...filtered.container.querySelectorAll('[aria-label="Active filters"] li'),
      ].map((chip) => chip.textContent);
      expect(chips).toEqual(["Person:Ada Lovelace", "Source:Slack", "Clear all"]);
      await act(async () =>
        filtered.container
          .querySelector<HTMLButtonElement>('[aria-label="Remove filter Source: Slack"]')
          ?.click(),
      );
      expect(filtered.changes.at(-1)).toEqual({ who: "person-2" });
    } finally {
      await filtered.unmount();
    }
  });

  test("a custom date range travels to the server", async () => {
    const view = await render({ range: "custom", start: "2026-09-01", end: "2026-09-15" });
    try {
      expect(requests[0]?.query).toMatchObject({
        range: "custom",
        from: "2026-09-01",
        to: "2026-09-15",
      });
    } finally {
      await view.unmount();
    }
  });

  test("a period from More checks no Period option, and every option stays one click away", async () => {
    nextUsage = { ...fixtureUsage(), range: "today" };
    const view = await render({ range: "today" });
    try {
      const period = view.container.querySelector(
        '[data-slot="segmented-control"][aria-label="Period"]',
      )!;
      const options = [...period.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
      expect(options.map((option) => option.textContent)).toEqual([
        "24 hours",
        "7 days",
        "30 days",
        "90 days",
      ]);
      expect(options.filter((option) => option.getAttribute("aria-checked") === "true")).toEqual(
        [],
      );
      await act(async () => options[0]!.click());
      expect(view.changes.at(-1)).toMatchObject({ range: "24h" });
    } finally {
      await view.unmount();
    }
  });

  test("a few periods are all in the Period control, with no More menu", async () => {
    const base = fixtureUsage();
    nextUsage = {
      ...base,
      range: "today",
      capabilities: { ...base.capabilities, ranges: ["today", "week", "month", "ytd"] },
    };
    const view = await render({ range: "today" });
    try {
      const period = view.container.querySelector(
        '[data-slot="segmented-control"][aria-label="Period"]',
      )!;
      const options = [...period.querySelectorAll('[role="radio"]')];
      expect(options.map((option) => option.textContent)).toEqual([
        "Today",
        "7 days",
        "Month",
        "Year",
      ]);
      expect(options[0]!.getAttribute("aria-checked")).toBe("true");
      expect(view.container.querySelector('[aria-label="More periods"]')).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  test("the last hour charts 5-minute buckets and compares with the hour before", async () => {
    const base = fixtureUsage();
    const start = Date.parse("2026-10-30T10:25:00Z");
    nextUsage = {
      ...base,
      range: "1h",
      bucket: "five_minutes",
      windowStart: new Date(start).toISOString(),
      windowEnd: new Date(start + 59 * 60_000).toISOString(),
      priorWindowStart: new Date(start - 59 * 60_000).toISOString(),
      priorWindowEnd: new Date(start).toISOString(),
      series: Array.from({ length: 12 }, (_, index) => ({
        start: new Date(start + index * 300_000).toISOString(),
        measures: base.totals,
      })),
    };
    const view = await render({ range: "1h" });
    try {
      expect(requests[0]?.query).toMatchObject({ range: "1h" });
      expect(requests[0]?.query.from).toBeUndefined();
      const text = view.container.textContent ?? "";
      expect(text).toContain("per 5 minutes");
      expect(text).toContain("vs the hour before");
    } finally {
      await view.unmount();
    }
  });

  test("a custom range sends exact instants and keeps its edges in order", async () => {
    const view = await render({
      range: "custom",
      start: "2026-10-30T09:00Z",
      end: "2026-10-30T11:00Z",
    });
    try {
      expect(requests[0]?.query).toMatchObject({
        range: "custom",
        from: "2026-10-30T09:00Z",
        to: "2026-10-30T11:00Z",
      });
      const startInput = view.container.querySelector<HTMLInputElement>(
        'input[aria-label="Start"]',
      );
      const endInput = view.container.querySelector<HTMLInputElement>('input[aria-label="End"]');
      expect(startInput?.getAttribute("type")).toBe("datetime-local");
      expect(startInput?.value).toBe(localInput("2026-10-30T09:00:00Z"));
      expect(endInput?.value).toBe(localInput("2026-10-30T11:00:00Z"));
      // A start after the end moves the end, keeping the window's length.
      await act(async () => typeInto(startInput!, localInput("2026-10-30T12:00:00Z")));
      expect(view.changes.at(-1)).toEqual({
        range: "custom",
        start: "2026-10-30T12:00Z",
        end: "2026-10-30T14:00Z",
      });
      await act(async () => typeInto(endInput!, localInput("2026-10-30T10:30:00Z")));
      expect(view.changes.at(-1)).toEqual({
        range: "custom",
        start: "2026-10-30T09:00Z",
        end: "2026-10-30T10:30Z",
      });
      // A half-typed value is ignored.
      await act(async () => typeInto(endInput!, ""));
      expect(view.changes).toHaveLength(2);
    } finally {
      await view.unmount();
    }
  });

  test("Organization Insights shows zero-use automations even with no model calls", async () => {
    const scope = {
      kind: "organization",
      accountId: WORKSPACE.accountId!,
      workspaceId: null,
    } as const;
    const usage = fixtureUsage({ scope, groupBy: "workspace" });
    nextUsage = {
      ...usage,
      totals: { ...usage.totals, calls: 0 },
      automationNextCursor: "fixture-cursor",
      automations: [
        {
          id: "first",
          name: "Waiting for an event",
          workspaceId: WORKSPACE.workspaceId,
          workspaceName: "Support",
          fires: 0,
          triggerKind: "clock",
          status: "active",
          ownerSubjectId: null,
          createdByKind: "subject",
          chatId: null,
          lastRunAt: null,
          recent: {
            "24h": { runs: 0, failures: 0, providerCostMicros: 0 },
            "7d": { runs: 0, failures: 0, providerCostMicros: 0 },
            "30d": { runs: 0, failures: 0, providerCostMicros: 0 },
          },
        },
        {
          id: "second",
          name: "Daily summary",
          workspaceId: WORKSPACE.workspaceId,
          workspaceName: "Support",
          fires: 3,
          triggerKind: "clock",
          status: "active",
          ownerSubjectId: null,
          createdByKind: "subject",
          chatId: null,
          lastRunAt: null,
          recent: {
            "24h": { runs: 0, failures: 0, providerCostMicros: 0 },
            "7d": { runs: 0, failures: 0, providerCostMicros: 0 },
            "30d": { runs: 0, failures: 0, providerCostMicros: 0 },
          },
        },
      ],
    };
    const view = await render({ group: "workspace" }, scope);
    const inventory = view.container.querySelector('section[aria-label="Automations"]');
    expect(inventory?.textContent).toContain("Daily summary");
    expect(inventory?.textContent).toContain("Waiting for an event");
    expect(inventory?.textContent).toContain("Support");
    expect(inventory?.textContent).toContain("0");
    expect(inventory?.textContent?.indexOf("Daily summary")).toBeLessThan(
      inventory?.textContent?.indexOf("Waiting for an event") ?? -1,
    );
    nextAutomationPage = {
      automations: [
        {
          id: "third",
          name: "Export reports",
          workspaceId: WORKSPACE.workspaceId,
          workspaceName: "Support",
          fires: 1,
          triggerKind: "clock",
          status: "active",
          ownerSubjectId: null,
          createdByKind: "subject",
          chatId: null,
          lastRunAt: null,
          recent: {
            "24h": { runs: 0, failures: 0, providerCostMicros: 0 },
            "7d": { runs: 0, failures: 0, providerCostMicros: 0 },
            "30d": { runs: 0, failures: 0, providerCostMicros: 0 },
          },
        },
      ],
      automationNextCursor: null,
    };
    const button = (label: string) =>
      Array.from(inventory!.querySelectorAll("button")).find((b) => b.textContent === label)!;
    await act(async () => button("Next").click());
    expect(requests.at(-1)?.query.automationCursor).toBe("fixture-cursor");
    expect(inventory?.textContent).toContain("Export reports");
    expect(inventory?.textContent).not.toContain("Waiting for an event");
    expect(button("Next").disabled).toBe(true);
    await act(async () => button("Previous").click());
    expect(inventory?.textContent).toContain("Waiting for an event");
    await view.unmount();
  });

  test("organization scope groups by workspace with Personal workspaces as amounts", async () => {
    nextUsage = fixtureUsage({
      groupBy: "workspace",
      scope: {
        kind: "organization",
        accountId: "22222222-2222-4222-8222-222222222222",
        workspaceId: null,
      },
    });
    const view = await render(
      { group: "workspace" },
      {
        kind: "organization",
        accountId: "22222222-2222-4222-8222-222222222222",
        workspaceId: null,
      },
    );
    try {
      expect(requests[0]?.path).toBe(
        "/v1/organizations/22222222-2222-4222-8222-222222222222/insights/usage",
      );
      const titles = breakdownTitles(view.container);
      expect(titles).toEqual(
        expect.arrayContaining([
          "Platform engineering",
          "Customer success",
          "Ada Lovelace's Personal",
        ]),
      );
      const personal = [...view.container.querySelectorAll('[role="row"]')].find((row) =>
        row.textContent?.startsWith("Ada Lovelace's Personal"),
      );
      expect(personal?.querySelector("button[data-row-action]")).toBeNull();
      await act(async () => rowAction(view.container, "Customer success")?.click());
      // Model is the default group-by, so the URL leaves it out.
      expect(view.changes.at(-1)).toEqual({ ws: "33333333-0000-4000-8000-000000000002" });
    } finally {
      await view.unmount();
    }
  });

  test("no comparison when the prior window had no calls", async () => {
    nextUsage = fixtureUsage({ prior: false });
    const view = await render();
    try {
      expect(view.container.textContent).not.toContain("vs the 30 days before");
    } finally {
      await view.unmount();
    }
  });

  test("recent calls never link other people's private or deleted chats", async () => {
    const call = (
      id: string,
      sessionKind: string,
      sessionId: string | null,
      title: string | null,
    ) => ({
      id,
      occurredAt: "2026-10-03T10:00:00.000Z",
      workspaceId: WORKSPACE.workspaceId,
      sessionId,
      sessionTitle: title,
      sessionKind,
      provider: "codex-subscription",
      model: "codex/gpt-6.1-sol",
      payer: "subscription",
      tokens: { uncachedInput: 10, cacheRead: 90, cacheWrite: 0, output: 5, reasoning: 1 },
      chargedMicros: 0,
      listMicros: 1_000,
    });
    nextCalls = [
      call("c1", "visible", "aaaaaaaa-0000-4000-8000-000000000009", "Ship it"),
      call("c2", "private", null, null),
      call("c3", "deleted", null, null),
    ];
    const view = await render({ tab: "calls" });
    try {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(requests.some((request) => request.path.endsWith("/insights/calls"))).toBe(true);
      const text = view.container.textContent ?? "";
      expect(text).toContain("Private chat");
      expect(text).toContain("Deleted chat");
      const actions = [
        ...view.container.querySelectorAll<HTMLButtonElement>("button[data-row-action]"),
      ];
      expect(actions.map((button) => button.textContent)).toEqual(["Ship it"]);
      await act(async () => actions[0]?.click());
      expect(view.opened).toEqual([
        ["aaaaaaaa-0000-4000-8000-000000000009", WORKSPACE.workspaceId],
      ]);
    } finally {
      await view.unmount();
    }
  });

  test("one filter option per model name applies every id behind it", async () => {
    nextUsage = fixtureUsage();
    nextUsage.facets.models = [
      { provider: "organization-claude-subscription", model: "claude-opus-5-5" },
      { provider: "workspace-claude-subscription", model: "claude-opus-5-5" },
      { provider: "anthropic", model: "claude-opus-5-5" },
    ];
    const view = await render({
      model:
        "organization-claude-subscription/claude-opus-5-5,workspace-claude-subscription/claude-opus-5-5",
    });
    try {
      const chips = [...view.container.querySelectorAll('[aria-label="Active filters"] li')].map(
        (chip) => chip.textContent,
      );
      expect(chips).toEqual(["Model:Opus 5.5 · Claude plan"]);
      await act(async () =>
        view.container
          .querySelector<HTMLButtonElement>('[aria-label^="Remove filter Model"]')
          ?.click(),
      );
      expect(view.changes.at(-1)).toEqual({});
    } finally {
      await view.unmount();
    }
  });

  test("a different workspace never shows the previous one's numbers", async () => {
    const view = await render();
    try {
      expect(breakdownTitles(view.container)).toContain("GPT-6.1 Sol");
    } finally {
      await view.unmount();
    }
    nextError = Object.assign(new Error("denied"), { status: 403 });
    const other = await render(
      {},
      { ...WORKSPACE, workspaceId: "99999999-9999-4999-8999-999999999999" },
    );
    try {
      expect(breakdownTitles(other.container)).toEqual([]);
    } finally {
      await other.unmount();
    }
  });

  test("falls back to the older Insights endpoint only when the route is missing", async () => {
    // The SDK's error: a display message, with the server's envelope in `body`.
    nextError = Object.assign(new Error("Opengeni API 404: Resource not found. Reference: r1."), {
      status: 404,
      body: JSON.stringify({
        error: { status: 404, code: "not_found", message: "Resource not found." },
      }),
    });
    const getWorkspaceInsights = mock(async () => ({
      snapshot: {
        range: "week",
        windowStart: "2026-09-26T00:00:00.000Z",
        windowEnd: "2026-10-03T00:00:00.000Z",
        generatedAt: "2026-10-03T00:00:00.000Z",
        models: [
          {
            id: "m",
            model: "codex/gpt-6.1-sol",
            provider: "codex-subscription",
            billing: "external",
            calls: 10,
            inputTokens: 1_000,
            outputTokens: 100,
            cachedTokens: 900,
            cacheInputTokens: 1_000,
            cacheWriteTokens: 0,
            reasoningTokens: 20,
            totalTokens: 1_100,
            tokenKnownCalls: 10,
            cacheKnownCalls: 10,
            creditUsd: 0,
            estimatedProviderUsd: 2.5,
            estimatedProviderCostKnownCalls: 10,
            equivalentCreditUsd: 2.6,
            equivalentCreditCostKnownCalls: 10,
          },
        ],
        projects: [],
        drivers: [],
        privateChats: [],
        schedules: [],
        series: [],
        recentCalls: [],
        facets: [],
        priorCalls: 0,
        priorTotalTokens: 0,
        priorCreditUsd: 0,
        priorEstimatedProviderUsd: 0,
        priorEstimatedProviderCostKnownCalls: 0,
        driverGroups: 0,
        driversTruncated: false,
        dataThrough: null,
      },
    }));
    (context.client as Record<string, unknown>).getWorkspaceInsights = getWorkspaceInsights;
    const view = await render({ payer: "own_key" });
    try {
      expect(getWorkspaceInsights).toHaveBeenCalledTimes(1);
      expect(breakdownTitles(view.container)).toEqual(["GPT-6.1 Sol"]);
      expect(view.container.textContent).toContain("~$2.50");
      // The older endpoint can't filter by payer, and the page says so.
      expect(view.container.textContent).toContain("can't filter by paid with yet");
    } finally {
      await view.unmount();
    }
    // A handler's own 404 (an unknown workspace) is an error, not a missing route.
    resetUsageSourceMemo();
    nextError = Object.assign(new Error("Opengeni API 404: workspace not found"), {
      status: 404,
      body: JSON.stringify({
        error: { status: 404, code: "not_found", message: "workspace not found" },
      }),
    });
    getWorkspaceInsights.mockClear();
    const missing = await render();
    try {
      expect(getWorkspaceInsights).not.toHaveBeenCalled();
      expect(missing.container.textContent).toContain("Insights couldn't load");
    } finally {
      await missing.unmount();
    }
  });
});
