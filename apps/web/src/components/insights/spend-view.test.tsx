import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import { createRoot } from "react-dom/client";

import type { SpendSearch } from "./spend-summary";
import { emptyMeasures, type UsageGroup, type UsageResponse } from "./usage-contract";

const ACCOUNT = "22222222-2222-4222-8222-222222222222";
const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const SPIKE_CHAT = "33333333-3333-4333-8333-333333333333";
const NOW = new Date("2026-12-07T15:30:00Z");

const requests: Array<Record<string, string> & { path: string }> = [];
let denied = false;
const measures = (chargedMicros: number) => ({ ...emptyMeasures(), calls: 1, chargedMicros });

function respond(query: Record<string, string>): UsageResponse {
  const day = query.from === query.to;
  const groups: Record<string, UsageGroup[]> = {
    rootSession: [
      {
        key: `item:${SPIKE_CHAT}`,
        kind: "item",
        label: "Translate the help center",
        workspaceId: WORKSPACE,
        measures: measures(26_000_000),
      },
      {
        key: "private:user:linus",
        kind: "private",
        label: "Private chats",
        personKey: "user:linus",
        measures: measures(4_000_000),
      },
    ],
    person: [
      {
        key: "item:user:ada",
        kind: "item",
        label: "Ada",
        measures: measures(30_000_000),
      },
    ],
    model: [],
    agent: [],
  };
  const series = day
    ? []
    : Array.from({ length: 14 }, (_, index) => ({
        start: new Date(Date.parse(`${query.from}T00:00:00Z`) + index * 86_400_000).toISOString(),
        measures: measures(index === 13 ? 30_000_000 : 2_000_000),
      }));
  return {
    scope: { kind: "organization", accountId: ACCOUNT, workspaceId: null },
    range: "custom",
    windowStart: `${query.from}T00:00:00Z`,
    windowEnd: `${query.to}T00:00:00Z`,
    priorWindowStart: null,
    priorWindowEnd: null,
    bucket: day ? "hour" : "day",
    generatedAt: NOW.toISOString(),
    dataThrough: null,
    totals: measures(30_000_000),
    prior: null,
    groupBy: query.groupBy as UsageResponse["groupBy"],
    groups: groups[query.groupBy!] ?? [],
    groupCount: 2,
    groupsTruncated: false,
    series,
    facets: {
      workspaces: [],
      providers: [],
      models: [],
      payers: ["opengeni_credits"],
      projects: [],
      people: [{ key: "user:ada", name: "Ada", you: false }],
      schedules: [],
      agents: [],
    },
    capabilities: undefined as unknown as UsageResponse["capabilities"],
  };
}

const context = {
  client: {
    requestJson: mock(
      async (_method: string, path: string, _body: unknown, query: Record<string, string>) => {
        requests.push({ path, ...query });
        if (denied) throw Object.assign(new Error("Forbidden"), { status: 403 });
        return respond(query);
      },
    ),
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
  requests.length = 0;
  denied = false;
});

const { SpendView } = await import("./spend-view");

async function render(search: SpendSearch) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const changes: SpendSearch[] = [];
  const opened: Array<[string, string]> = [];
  const details: Array<{ from: string; to: string }> = [];
  await act(async () => {
    root.render(
      <SpendView
        accountId={ACCOUNT}
        search={search}
        onSearchChange={(next) => changes.push(next)}
        onOpenSession={(sessionId, workspaceId) => opened.push([sessionId, workspaceId])}
        onOpenDetails={(window) => details.push(window)}
        deniedMessage="Only owners can see usage."
        now={NOW}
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
    details,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

test("a spike opens on its day: credits per day against a usual day, and the chats behind it", async () => {
  const view = await render({ at: "2026-12-07T13:07Z", group: "rootSession", filters: {} });
  // Two bounded queries, both credits only: 14 days for the chart, the spike day for the list.
  const usage = requests.filter((request) => request.path?.endsWith("/insights/usage"));
  expect(usage.map((request) => [request.from, request.to, request.payer])).toEqual([
    ["2026-11-24", "2026-12-07", "opengeni_credits"],
    ["2026-12-07", "2026-12-07", "opengeni_credits"],
  ]);
  expect(usage[0]!.path).toBe(`/v1/organizations/${ACCOUNT}/insights/usage`);
  expect(view.container.querySelector("h2")?.textContent).toBe("$30.00 today, 15× a usual day.");
  expect(view.container.querySelector("[data-chart-reference]")?.textContent).toBe(
    "Usual day $2.00",
  );
  expect(view.container.querySelectorAll("[data-emphasis]")).toHaveLength(1);
  expect(view.container.textContent).toContain("Where it went today");
  // The chat links to itself; other people's private chats are amounts only.
  const link = view.container.querySelector<HTMLAnchorElement>(
    `a[href="/workspaces/${WORKSPACE}/sessions/${SPIKE_CHAT}"]`,
  );
  expect(link).not.toBeNull();
  expect(view.container.querySelectorAll('[role="table"] a')).toHaveLength(1);
  expect(view.container.textContent).toContain("Private chats");
  expect(view.container.textContent).toContain(
    "Other people's private chats show as amounts only.",
  );
  await act(async () => {
    link!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });
  expect(view.opened).toEqual([[SPIKE_CHAT, WORKSPACE]]);
  const details = [...view.container.querySelectorAll("button")].find(
    (button) => button.textContent === "All usage details",
  )!;
  await act(async () => details.click());
  expect(view.details).toEqual([{ from: "2026-11-24", to: "2026-12-07" }]);
  await view.unmount();
});

test("people narrow the list to their chats", async () => {
  const view = await render({ group: "person", filters: {} });
  // Without a focus one query answers both the chart and the list.
  expect(requests.filter((request) => request.path?.endsWith("/insights/usage"))).toHaveLength(1);
  expect(view.container.querySelector("h2")?.textContent).toBe(
    "$56.00 in the last 14 days, about $4.00 a day.",
  );
  expect(view.container.querySelector("[data-chart-reference]")).toBeNull();
  const ada = [
    ...view.container.querySelectorAll<HTMLButtonElement>("button[data-row-action]"),
  ].find((button) => button.textContent === "Ada")!;
  await act(async () => ada.click());
  expect(view.changes).toEqual([{ group: "rootSession", filters: { person: ["user:ada"] } }]);
  await view.unmount();
  const filtered = await render({ group: "rootSession", filters: { person: ["user:ada"] } });
  expect(requests.at(-1)?.person).toBe("user:ada");
  expect(
    filtered.container.querySelector('[aria-label="Remove filter Person: Ada"]'),
  ).not.toBeNull();
  await filtered.unmount();
});

test("people without billing access see who can, not numbers", async () => {
  denied = true;
  const view = await render({ group: "rootSession", filters: {} });
  expect(view.container.querySelector('[role="alert"]')?.textContent).toBe(
    "Only owners can see usage.",
  );
  expect(view.container.textContent).not.toContain("$");
  await view.unmount();
});
