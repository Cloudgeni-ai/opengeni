import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import { createRoot } from "react-dom/client";

import type { CreditsSearch } from "./credits-summary";
import { emptyMeasures, type UsageGroup, type UsageResponse } from "./usage-contract";

const ACCOUNT = "22222222-2222-4222-8222-222222222222";
const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const SPIKE_CHAT = "33333333-3333-4333-8333-333333333333";
const NOW = new Date("2026-12-07T15:30:00Z");

const requests: Array<Record<string, string> & { path: string }> = [];
let denied = false;
let spendMissing = false;
let usageMissing = false;
let withSources = true;
let spendFails = false;
let usageFails = false;
let quiet = false;
let spendGate: Promise<void> | null = null;
let privateMicros = 4_000_000;
const measures = (chargedMicros: number) => ({ ...emptyMeasures(), calls: 1, chargedMicros });

function respond(query: Record<string, string>): UsageResponse {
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
        measures: measures(privateMicros),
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
  return {
    scope: { kind: "organization", accountId: ACCOUNT, workspaceId: null },
    range: "custom",
    windowStart: query.from!,
    windowEnd: query.to!,
    priorWindowStart: null,
    priorWindowEnd: null,
    bucket: "hour",
    generatedAt: NOW.toISOString(),
    dataThrough: null,
    totals: measures(30_000_000),
    prior: null,
    groupBy: query.groupBy as UsageResponse["groupBy"],
    groups: groups[query.groupBy!] ?? [],
    groupCount: 2,
    groupsTruncated: false,
    series: [],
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

const DAY = 86_400_000;
/** The spike's split: people chatting (some by workers), automations, apps. */
const spikeSources = [
  { source: "interactive" as const, spendMicros: 22_000_000, workerMicros: 4_000_000 },
  { source: "schedule" as const, spendMicros: 8_000_000, workerMicros: 0 },
  { source: "app" as const, spendMicros: 1_000_000, workerMicros: 0 },
];
const quietSources = [{ source: "interactive" as const, spendMicros: 2_000_000, workerMicros: 0 }];
const context = {
  client: {
    getBillingCreditDailySpend: mock(
      async (query: { accountId?: string; from: string; to: string; hourEndingAt?: string }) => {
        requests.push({ path: "/v1/billing/credit-spend", ...query });
        if (spendGate) await spendGate;
        if (denied) throw Object.assign(new Error("Forbidden"), { status: 403 });
        if (spendMissing) throw Object.assign(new Error("Not Found"), { status: 404 });
        if (spendFails) throw Object.assign(new Error("Unavailable"), { status: 503 });
        // The server leaves out days without spend.
        const days = Array.from({ length: quiet ? 0 : 14 }, (_, index) => {
          const day = new Date(Date.parse(`${query.from}T00:00:00Z`) + index * DAY)
            .toISOString()
            .slice(0, 10);
          return {
            day,
            spendMicros: index === 13 ? 31_000_000 : 2_000_000,
            nonModelMicros: index === 13 ? 1_000_000 : 0,
            ...(withSources ? { sources: index === 13 ? spikeSources : quietSources } : {}),
          };
        });
        return {
          accountId: ACCOUNT,
          from: query.from,
          to: query.to,
          days,
          hour: query.hourEndingAt
            ? {
                start: new Date(Date.parse(query.hourEndingAt) - 3_600_000).toISOString(),
                end: query.hourEndingAt,
                spendMicros: quiet ? 0 : 31_000_000,
                nonModelMicros: quiet ? 0 : 1_000_000,
                ...(withSources ? { sources: quiet ? [] : spikeSources } : {}),
              }
            : null,
        };
      },
    ),
    requestJson: mock(
      async (_method: string, path: string, _body: unknown, query: Record<string, string>) => {
        requests.push({ path, ...query });
        if (denied) throw Object.assign(new Error("Forbidden"), { status: 403 });
        if (usageMissing) throw Object.assign(new Error("Not Found"), { status: 404 });
        if (usageFails) throw Object.assign(new Error("Unavailable"), { status: 503 });
        return respond(query);
      },
    ),
    getOrganizationModelUsage: mock(async () => {
      throw new Error("the year-to-date fallback isn't this window");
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
  requests.length = 0;
  denied = false;
  spendMissing = false;
  usageMissing = false;
  withSources = true;
  spendFails = false;
  usageFails = false;
  quiet = false;
  spendGate = null;
  privateMicros = 4_000_000;
  resetUsageSourceMemo();
});

const { CreditsView } = await import("./credits-view");
const { resetUsageSourceMemo } = await import("./usage-source");

async function render(search: CreditsSearch) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const changes: CreditsSearch[] = [];
  const opened: Array<[string, string]> = [];
  const details: Array<{ from: string; to: string; group?: string }> = [];
  const show = async (shown: CreditsSearch) => {
    await act(async () => {
      root.render(
        <CreditsView
          accountId={ACCOUNT}
          search={shown}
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
  };
  await show(search);
  return {
    container,
    changes,
    opened,
    details,
    show,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

const AT = "2026-12-07T13:07:15Z";
const HOUR_WORDS = `in the hour to ${new Date(AT).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`;

test("a spike opens on its hour: credits per day against a usual day, and the chats behind it", async () => {
  const view = await render({ at: AT, group: "rootSession", filters: {} });
  // Two bounded reads: the ledger's 14 days plus the noticed hour, and that hour's chats.
  expect(requests.map((request) => [request.path, request.from, request.to])).toEqual([
    ["/v1/billing/credit-spend", "2026-11-24", "2026-12-07"],
    [
      `/v1/organizations/${ACCOUNT}/insights/usage`,
      "2026-12-07T12:07:15.000Z",
      "2026-12-07T13:07:15.001Z",
    ],
  ]);
  expect(requests[0]).toMatchObject({
    accountId: ACCOUNT,
    hourEndingAt: "2026-12-07T13:07:15.000Z",
  });
  expect(requests[1]).toMatchObject({ payer: "opengeni_credits", groupBy: "rootSession" });
  expect(view.container.querySelector("h2")?.textContent).toBe(
    `$31.00 ${HOUR_WORDS}, more than a usual day ($2.00).`,
  );
  expect(view.container.querySelector("[data-chart-reference]")?.textContent).toBe(
    "Usual day $2.00",
  );
  expect(view.container.querySelectorAll("[data-emphasis]")).toHaveLength(1);
  expect(view.container.textContent).toContain(`Where it went ${HOUR_WORDS}`);
  // Media spend is counted in the total and named, since it has no chat rows.
  expect(view.container.textContent).toContain(
    "$1.00 went to images, video, search and other services, which aren't listed here.",
  );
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
  // The hour's rows add up to the ledger's model credits, so no timing note.
  expect(view.container.textContent).not.toContain("differ slightly");
  await act(async () => {
    link!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });
  expect(view.opened).toEqual([[SPIKE_CHAT, WORKSPACE]]);
  const details = [...view.container.querySelectorAll("button")].find(
    (button) => button.textContent === "All usage details",
  )!;
  await act(async () => details.click());
  expect(view.details).toEqual([
    { from: "2026-12-07T12:07Z", to: "2026-12-07T13:08Z", group: "rootSession" },
  ]);
  await view.unmount();
});

test("people narrow the list to their chats", async () => {
  const view = await render({ group: "person", filters: {} });
  expect(requests.map((request) => [request.path, request.from, request.to])).toEqual([
    ["/v1/billing/credit-spend", "2026-11-24", "2026-12-07"],
    [`/v1/organizations/${ACCOUNT}/insights/usage`, "2026-11-24", "2026-12-07"],
  ]);
  expect(requests[0]!.hourEndingAt).toBeUndefined();
  expect(view.container.querySelector("h2")?.textContent).toBe(
    "$57.00 in the last 14 days, about $2.00 on a usual day.",
  );
  expect(view.container.textContent).toContain("Where it went in the last 14 days");
  // The window's media spend is named too, since the list can't split it by chat.
  expect(view.container.textContent).toContain(
    "$1.00 went to images, video, search and other services, which aren't listed here.",
  );
  // Rows count calls when they ran; this fixture's ledger differs, so the list says so.
  expect(view.container.textContent).toContain(
    "Amounts are by when each call ran, so they can differ slightly from the total.",
  );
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

test("the list ranks by amount, private chats included, and a narrowed list doesn't claim media spend", async () => {
  privateMicros = 90_000_000;
  const view = await render({ at: AT, group: "rootSession", filters: {} });
  const names = [...view.container.querySelectorAll('[role="table"] [role="row"]')]
    .map((row) => row.textContent ?? "")
    .filter((text) => text.includes("$"));
  expect(names[0]).toContain("Private chats");
  expect(names[1]).toContain("Translate the help center");
  await view.unmount();
  const narrowed = await render({
    at: AT,
    group: "rootSession",
    filters: { person: ["user:ada"] },
  });
  expect(narrowed.container.textContent).not.toContain("went to images");
  expect(narrowed.container.textContent).not.toContain("differ slightly");
  await narrowed.unmount();
});

test("a server without the daily read still lists where credits went", async () => {
  spendMissing = true;
  const view = await render({ at: AT, group: "rootSession", filters: {} });
  expect(view.container.querySelector('[aria-label="Credits per day"]')).toBeNull();
  expect(view.container.querySelector('[role="alert"]')).toBeNull();
  expect(view.container.textContent).toContain("Translate the help center");
  await view.unmount();
});

test("a server without the usage query API shows the chart, not year-to-date rows", async () => {
  usageMissing = true;
  const view = await render({ at: AT, group: "rootSession", filters: {} });
  expect(view.container.querySelector('[aria-label="Credits per day"]')).not.toBeNull();
  expect(view.container.querySelector('[role="alert"]')).toBeNull();
  expect(view.container.textContent).toContain("can't show where credits went");
  expect(view.container.textContent).not.toContain("Translate the help center");
  expect(context.client.getOrganizationModelUsage).not.toHaveBeenCalled();
  // The ledger still answers by source, so the switch stays to reach it.
  expect(options(view.container)).toEqual(["Chats", "People", "Models", "Source"]);
  await view.unmount();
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

const options = (container: HTMLElement) =>
  [...container.querySelectorAll('[role="radiogroup"] [role="radio"]')].map(
    (radio) => radio.textContent,
  );

test("source says how the hour's credits came in, from the ledger alone", async () => {
  const view = await render({ at: AT, group: "source", filters: {} });
  expect(options(view.container)).toEqual(["Chats", "People", "Models", "Source"]);
  // Sources come with the daily totals: no Insights read.
  expect(requests.map((request) => request.path)).toEqual(["/v1/billing/credit-spend"]);
  const rows = [...view.container.querySelectorAll('[role="table"] [role="row"]')]
    .map((row) => row.textContent ?? "")
    .filter((text) => text.includes("$"));
  expect(rows).toHaveLength(3);
  expect(rows[0]).toContain("People in chat");
  expect(rows[0]).toContain("$22.00");
  expect(rows[0]).toContain("incl. $4.00 by workers");
  expect(rows[1]).toContain("Automations");
  expect(rows[1]).not.toContain("by workers");
  expect(rows[2]).toContain("Apps and API");
  expect(view.container.querySelector('[aria-label="Credits by source"] a')).toBeNull();
  // Sources hold media too, so nothing is left unlisted.
  expect(view.container.textContent).not.toContain("went to images");
  expect(view.container.textContent).not.toContain("differ slightly");
  await view.unmount();
});

test("choosing source drops drill-down filters; the window adds up its days", async () => {
  const view = await render({ group: "person", filters: { person: ["user:ada"] } });
  const source = [...view.container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
    (radio) => radio.textContent === "Source",
  )!;
  await act(async () => source.click());
  expect(view.changes).toEqual([{ group: "source", filters: {} }]);
  await view.unmount();
  const window = await render({ group: "source", filters: {} });
  const rows = [...window.container.querySelectorAll('[role="table"] [role="row"]')]
    .map((row) => row.textContent ?? "")
    .filter((text) => text.includes("$"));
  // 13 quiet days of $2.00 plus the spike day's $22.00, all from people chatting.
  expect(rows[0]).toContain("People in chat");
  expect(rows[0]).toContain("$48.00");
  await window.unmount();
});

test("a server without sources hides the option and lists chats", async () => {
  withSources = false;
  const view = await render({ at: AT, group: "source", filters: {} });
  expect(options(view.container)).toEqual(["Chats", "People", "Models"]);
  expect(view.container.querySelector('[aria-label="Credits by chat"]')).not.toBeNull();
  expect(view.container.textContent).toContain("Translate the help center");
  await clickDetails(view.container);
  // The dashboard opens on what the list showed.
  expect(view.details[0]?.group).toBe("rootSession");
  await view.unmount();
});

async function clickDetails(container: HTMLElement) {
  const button = [...container.querySelectorAll("button")].find(
    (each) => each.textContent === "All usage details",
  )!;
  await act(async () => button.click());
}

test("source offers all usage details without a grouping of its own", async () => {
  const view = await render({ at: AT, group: "source", filters: {} });
  await clickDetails(view.container);
  expect(view.details).toEqual([{ from: "2026-12-07T12:07Z", to: "2026-12-07T13:08Z" }]);
  await view.unmount();
});

test("source stays offered while the daily read loads", async () => {
  let release = () => {};
  spendGate = new Promise((resolve) => (release = resolve));
  const view = await render({ group: "source", filters: {} });
  expect(options(view.container)).toEqual(["Chats", "People", "Models", "Source"]);
  expect(
    view.container.querySelector('[aria-label="Where it went"]')?.getAttribute("aria-busy"),
  ).toBe("true");
  await act(async () => {
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(view.container.querySelector('[aria-label="Credits by source"]')).not.toBeNull();
  await view.unmount();
});

test("a window without spend still offers source and says so", async () => {
  quiet = true;
  const view = await render({ group: "source", filters: {} });
  expect(options(view.container)).toEqual(["Chats", "People", "Models", "Source"]);
  expect(view.container.textContent).toContain("No credits were used in the last 14 days.");
  await view.unmount();
});

test("a failed chats read keeps the switch, so source still answers", async () => {
  usageFails = true;
  const view = await render({ at: AT, group: "rootSession", filters: {} });
  expect(view.container.textContent).toContain("Usage couldn't load");
  expect(options(view.container)).toEqual(["Chats", "People", "Models", "Source"]);
  // Source and back: the chats read runs again, and its answer replaces the failure.
  await view.show({ at: AT, group: "source", filters: {} });
  expect(view.container.querySelector('[aria-label="Credits by source"]')).not.toBeNull();
  usageFails = false;
  await view.show({ at: AT, group: "rootSession", filters: {} });
  expect(view.container.textContent).not.toContain("Usage couldn't load");
  expect(view.container.textContent).toContain("Translate the help center");
  await view.unmount();
});

test("a failed daily read keeps source with a retry and reads no chats", async () => {
  spendFails = true;
  const view = await render({ group: "source", filters: {} });
  expect(options(view.container)).toEqual(["Chats", "People", "Models", "Source"]);
  expect(view.container.textContent).toContain("Usage couldn't load");
  expect(view.container.querySelector('[aria-label="Credits by chat"]')).toBeNull();
  expect(requests.map((request) => request.path)).toEqual(["/v1/billing/credit-spend"]);
  spendFails = false;
  const retry = [...view.container.querySelectorAll("button")].find(
    (each) => each.textContent === "Try again",
  )!;
  await act(async () => {
    retry.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(view.container.querySelector('[aria-label="Credits by source"]')).not.toBeNull();
  await view.unmount();
});
