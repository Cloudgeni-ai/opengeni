import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import type { ChatClient } from "@opengeni/sdk";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  SubscriptionUsagePoolView,
  ConnectedSubscriptionUsagePool,
  ProviderGroupHeading,
} from "./subscription-usage-pool";
import { pooledLimitsFixture, POOL_PREVIEW_NOW } from "@/dev/ui-kit/pages/models/pooled-limits";
import { ExhaustedClaudePreview } from "@/dev/ui-kit/pages/models/claude-exhausted";
import {
  retainSharedQueries,
  invalidateSharedQueries,
  invalidateSubscriptionAccountQueries,
} from "@opengeni/react/app/lib/shared-query";
import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";

let root: Root;
let container: HTMLDivElement;
beforeAll(() => {
  GlobalRegistrator.register();
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});
afterAll(() => GlobalRegistrator.unregister());

test("shows weekly utilization and one weighted total bar without an account breakdown", async () => {
  await act(async () =>
    root.render(
      <SubscriptionUsagePoolView
        pool={pooledLimitsFixture("organization")}
        now={POOL_PREVIEW_NOW}
      />,
    ),
  );
  expect(container.textContent).toContain(
    "At this pace you'll use about 50% of this week's included usage.",
  );
  expect(container.textContent).toContain("Last 7 days, adjusted to this week's pace.");
  expect(container.textContent).toContain("Team Plus is at its 5h limit until");
  expect(container.textContent).not.toContain("Team Pro 1");
  expect(container.textContent).not.toContain("Team Pro 2");
  expect(container.querySelectorAll('[role="meter"]')).toHaveLength(1);
  expect(container.querySelector('[role="meter"]')?.getAttribute("aria-valuenow")).toBe("65.61");
  expect(container.querySelector('[aria-label="Account limits"]')).toBeNull();
  expect(container.querySelectorAll("li")).toHaveLength(0);
  expect(container.textContent).toContain("Available now");
  expect(container.textContent).toContain("66% left");
  expect(container.textContent).toContain("Read 3\u00a0min ago");
  expect(container.textContent).not.toContain("Bar sizes");
  expect(container.textContent).not.toMatch(/\$|dollars|cost|tokens/i);
  expect(container.querySelectorAll("button")).toHaveLength(0);
  expect(container.textContent).not.toContain("of the pool left");
  expect(container.textContent).not.toContain("will go unused");
});

test("run-out headline names the time and gap to the next reset", async () => {
  const pool = pooledLimitsFixture("organization", false, true);
  const weekly = pool.windows.find((window) => window.id === "weekly")!;
  expect(Date.parse(weekly.forecast.nextResetAt!)).toBe(
    Math.min(...weekly.accounts.map((account) => Date.parse(account.resetsAt!))),
  );
  await act(async () =>
    root.render(<SubscriptionUsagePoolView pool={pool} now={POOL_PREVIEW_NOW} />),
  );
  expect(container.textContent).toContain("At this pace you'll run out");
  expect(container.textContent).toContain("1 day before the next reset.");
});

test("an exhausted pool shows its next usable reset, never a future run-out, on both pages", async () => {
  const now = Date.now();
  const pool = pooledLimitsFixture("workspace");
  const weekly = pool.windows.find((window) => window.id === "weekly")!;
  weekly.remainingPercent = 0;
  weekly.forecast = {
    ...weekly.forecast,
    kind: "runs_out",
    basis: "Observed pool exhaustion.",
    runsOutAt: new Date(now - 60_000).toISOString(),
    nextResetAt: new Date(now + 2 * 3_600_000).toISOString(),
  };
  await act(async () =>
    root.render(
      <ul>
        <li>
          <SubscriptionUsagePoolView pool={pool} now={now} />
        </li>
        <ProviderGroupHeading
          title="Claude"
          facts={["2 accounts"]}
          pool={{ pool, loading: false }}
        />
      </ul>,
    ),
  );
  expect(container.textContent).toContain("No capacity available.");
  expect(container.textContent).toContain("Next reset");
  expect(container.textContent).not.toContain("At this pace");
  expect(container.textContent).toContain("Available now");
  expect(container.querySelector('[role="meter"]')?.getAttribute("aria-valuenow")).toBe("0");
  expect(container.textContent).toContain("Limit reached");
  expect(container.textContent!.match(/Next reset/g)).toHaveLength(2);
});

test("an exhausted pool with an unknown or elapsed return time waits for updated limits", async () => {
  for (const nextResetAt of [null, new Date(POOL_PREVIEW_NOW - 1).toISOString()]) {
    const pool = pooledLimitsFixture("workspace");
    const weekly = pool.windows[0]!;
    weekly.remainingPercent = 0;
    weekly.forecast = {
      ...weekly.forecast,
      kind: "runs_out",
      basis: "Observed pool exhaustion.",
      runsOutAt: new Date(POOL_PREVIEW_NOW).toISOString(),
      nextResetAt,
    };
    await act(async () =>
      root.render(<SubscriptionUsagePoolView pool={pool} now={POOL_PREVIEW_NOW} />),
    );
    expect(container.textContent).toContain("No capacity available. Waiting for updated limits.");
    expect(container.textContent).not.toContain("you'll run out");
    expect(container.textContent).not.toContain("Next reset");
  }
});

test("the real Claude rows and pool agree in the six-account regression preview", async () => {
  const now = Date.now();
  await act(async () => root.render(<ExhaustedClaudePreview now={now} />));
  const rows = () => [...container.querySelectorAll("li")].slice(1);
  expect(rows()).toHaveLength(6);
  expect(rows().every((row) => row.textContent!.includes("Limit reached"))).toBe(true);
  expect(container.textContent).toContain("No capacity available. Next reset");
  expect(container.textContent).not.toContain("8% left");
  await act(async () => root.render(<ExhaustedClaudePreview now={now} mixed />));
  expect(container.textContent).toContain("12% left");
  expect(rows().filter((row) => row.textContent!.includes("Limit reached"))).toHaveLength(5);
  expect(rows()[1]!.textContent).toContain("60% left");
  expect(container.textContent).not.toContain("No capacity available.");
});

test("the provider heading reads the pool total as capacity left now", async () => {
  const pool = pooledLimitsFixture("workspace");
  const total = Math.round(pool.windows.find((item) => item.id === "weekly")!.remainingPercent!);
  await act(async () =>
    root.render(
      <ul>
        <ProviderGroupHeading
          title="Claude"
          facts={["2 accounts"]}
          pool={{ pool, loading: false }}
        />
      </ul>,
    ),
  );
  expect(container.textContent).toContain(`${total}% left now`);
  expect(container.textContent).not.toContain("left available now");
});

test("a projected run-out whose time passed does not declare a positive observed pool exhausted", async () => {
  const pool = pooledLimitsFixture("workspace", false, true);
  const weekly = pool.windows[0]!;
  weekly.forecast.runsOutAt = new Date(POOL_PREVIEW_NOW - 1).toISOString();
  await act(async () =>
    root.render(<SubscriptionUsagePoolView pool={pool} now={POOL_PREVIEW_NOW} />),
  );
  expect(container.textContent).toContain("62% left");
  expect(container.textContent).toContain("Waiting for updated limits.");
  expect(container.textContent).not.toContain("No capacity available");
  expect(container.textContent).not.toContain("you'll run out");
});

test("workspace scope and sparse/unknown readings remain truthful", async () => {
  const pool = pooledLimitsFixture("workspace", true);
  pool.windows[0]!.remainingPercent = null;
  pool.windows[0]!.accounts[0]!.remainingPercent = null;
  await act(async () =>
    root.render(<SubscriptionUsagePoolView pool={pool} now={POOL_PREVIEW_NOW} />),
  );
  expect(container.textContent).not.toContain("Team Pro 2");
  expect(container.textContent).toContain("No account has reported its limit yet");
  expect(container.textContent).toContain("Not reported");
  expect(container.querySelectorAll('[role="meter"]')).toHaveLength(0);
  expect(
    container.querySelector('[data-slot="usage-meter"]')?.getAttribute("aria-valuenow"),
  ).toBeNull();
});

test("limited history remains visible without a fabricated utilization number", async () => {
  await act(async () =>
    root.render(
      <SubscriptionUsagePoolView
        pool={pooledLimitsFixture("organization", true)}
        now={POOL_PREVIEW_NOW}
      />,
    ),
  );
  expect(container.textContent).toContain("Not enough history to forecast");
  expect(container.textContent).not.toContain("you'll use about");
});

test("workspace preview combines shared and owned accounts in one total without splitting their usage", async () => {
  const pool = pooledLimitsFixture("workspace");
  const organization = pooledLimitsFixture("organization");
  for (const account of pool.windows[0]!.accounts) {
    expect(account).toEqual(
      organization.windows[0]!.accounts.find((entry) => entry.id === account.id)!,
    );
  }
  await act(async () =>
    root.render(<SubscriptionUsagePoolView pool={pool} now={POOL_PREVIEW_NOW} />),
  );
  expect(container.textContent).not.toContain("Team Pro 1");
  expect(container.textContent).not.toContain("Team Pro 2");
  expect(container.querySelectorAll('[role="meter"]')).toHaveLength(1);
  expect(container.querySelector('[role="meter"]')?.getAttribute("aria-valuenow")).toBe("61.82");
  expect(container.querySelectorAll("li")).toHaveLength(0);
  expect(container.textContent!.match(/this week's included usage/g)).toHaveLength(1);
});

test("empty and full reported totals retain a single bounded meter", async () => {
  for (const percent of [0, 100]) {
    const pool = pooledLimitsFixture("organization");
    pool.windows[0]!.remainingPercent = percent;
    await act(async () =>
      root.render(<SubscriptionUsagePoolView pool={pool} now={POOL_PREVIEW_NOW} />),
    );
    expect(container.querySelectorAll('[role="meter"]')).toHaveLength(1);
    expect(container.querySelector('[role="meter"]')?.getAttribute("aria-valuenow")).toBe(
      String(percent),
    );
  }
});

test("expired five-hour blockers disappear and a workspace with no available accounts shows nothing", async () => {
  const pool = pooledLimitsFixture("workspace");
  for (const account of pool.windows.find((window) => window.id === "five_hour")!.accounts)
    account.resetsAt = new Date(POOL_PREVIEW_NOW - 1).toISOString();
  await act(async () =>
    root.render(<SubscriptionUsagePoolView pool={pool} now={POOL_PREVIEW_NOW} />),
  );
  expect(container.textContent).not.toContain("5-hour");
  pool.windows.forEach((window) => {
    window.accounts = [];
  });
  await act(async () =>
    root.render(<SubscriptionUsagePoolView pool={pool} now={POOL_PREVIEW_NOW} />),
  );
  expect(container.textContent).toBe("");
});

test("all providers share one client-scoped request and refresh invalidation", async () => {
  let reads = 0;
  const client = {
    getWorkspaceSubscriptionUsagePools: async () => {
      reads++;
      return { pools: [pooledLimitsFixture("workspace")], checkedAt: new Date().toISOString() };
    },
  } as unknown as ChatClient<OpenGeniBrowserClient>;
  const release = retainSharedQueries(client);
  await act(async () =>
    root.render(
      <ul>
        <ConnectedSubscriptionUsagePool client={client} scope="workspace" id="w" provider="codex" />
        <ConnectedSubscriptionUsagePool
          client={client}
          scope="workspace"
          id="w"
          provider="claude"
        />
      </ul>,
    ),
  );
  expect(reads).toBe(1);
  await act(async () => invalidateSubscriptionAccountQueries(client, false));
  expect(reads).toBe(1);
  await act(async () => invalidateSharedQueries(client, ["subscription-usage-pools"]));
  expect(reads).toBe(2);
  release();
});

test("workspace loading and failure show no pool until available accounts are established", async () => {
  let reject!: (reason: Error) => void;
  const pending = new Promise<never>((_resolve, fail) => {
    reject = fail;
  });
  const client = {
    getWorkspaceSubscriptionUsagePools: () => pending,
  } as unknown as ChatClient<OpenGeniBrowserClient>;
  await act(async () =>
    root.render(
      <ul>
        <ConnectedSubscriptionUsagePool client={client} scope="workspace" id="w" provider="codex" />
      </ul>,
    ),
  );
  expect(container.textContent).toBe("");
  await act(async () => reject(new Error("unavailable")));
  expect(container.textContent).toBe("");
});

test("an unreported account is named as left out of a total the others still give, aligned with the account rows", async () => {
  const pool = pooledLimitsFixture("organization");
  const weekly = pool.windows.find((window) => window.id === "weekly")!;
  weekly.accounts = weekly.accounts.map((account, index) =>
    index === 1 ? { ...account, remainingPercent: null } : account,
  );
  weekly.remainingPercent = 61.82;
  await act(async () =>
    root.render(<SubscriptionUsagePoolView pool={pool} now={POOL_PREVIEW_NOW} />),
  );
  expect(container.textContent).toContain("62% left");
  expect(container.textContent).toContain(
    "Leaves out Team Pro 2, which hasn't reported its limit yet.",
  );
  expect(container.textContent).toContain("Read 3\u00a0min ago.");
  // The same inset as list rows, so the bar lines up with their dividers.
  expect(container.querySelector("section")!.className).toContain("px-3");
});

test("usage credits: the card names accounts with them on and those that haven't said", async () => {
  const now = Date.parse("2026-11-11T08:20:00Z");
  await act(async () => root.render(<ExhaustedClaudePreview now={now} mixed />));
  expect(container.textContent).toContain(
    "Usage credits are on for max-a@example.com: Claude can bill usage past the plan limits to it.",
  );
  expect(container.textContent).toContain(
    "Claude subscription hasn't reported whether usage credits are on.",
  );
  // Only that account's row carries the chip.
  const rows = [...container.querySelectorAll("li")].slice(1);
  expect(rows.map((row) => row.textContent!.includes("Usage credits on"))).toEqual([
    false,
    true,
    false,
    false,
    false,
    false,
  ]);
  // Every account off (or another provider, which reports none): nothing is said.
  await act(async () => root.render(<ExhaustedClaudePreview now={now} />));
  expect(container.textContent).not.toContain("Usage credits");
  expect(container.textContent).not.toContain("usage credits");
});

test("usage credits: the provider heading counts accounts with them on", async () => {
  const pool = pooledLimitsFixture("organization");
  const accounts = pool.windows[0]!.accounts;
  pool.usageCredits = accounts.map((account, index) => ({
    id: account.id,
    label: account.label,
    state: index === 2 ? "unknown" : "on",
  }));
  await act(async () =>
    root.render(
      <ul>
        <ProviderGroupHeading
          title="Claude"
          facts={["3 accounts", null]}
          pool={{ pool, loading: false }}
        />
      </ul>,
    ),
  );
  expect(container.textContent).toContain("3 accounts · 2 with usage credits on");
});
