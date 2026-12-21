import { afterAll, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { SitePlatformUsage } from "@opengeni/contracts";

let module: typeof import("./site-platform-usage-section");
let ownsDom = false;
let previousActEnvironment: PropertyDescriptor | undefined;
beforeAll(async () => {
  ownsDom = !GlobalRegistrator.isRegistered;
  if (ownsDom) GlobalRegistrator.register({ url: "https://example.test" });
  previousActEnvironment = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  module = await import("./site-platform-usage-section");
});
afterAll(async () => {
  if (ownsDom) await GlobalRegistrator.unregister();
  if (previousActEnvironment)
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", previousActEnvironment);
  else Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

const platformUsage = (patch: Partial<SitePlatformUsage> = {}): SitePlatformUsage => ({
  workspaceId: "00000000-0000-4000-8000-000000000001",
  periodStart: "2026-10-01",
  billingMode: "usage_only",
  meters: [
    meter("requests", 250_000, 1_000_000),
    meter("sql_rows_read", 1_200_000, 10_000_000),
    meter("sql_rows_written", 4_000, 100_000),
    meter("storage_bytes", 350_000_000, 1_000_000_000),
  ],
  estimatedMicros: 0,
  chargedMicros: 0,
  shadowMicros: 0,
  brake: { engaged: false, engagedAt: null },
  ...patch,
});

function meter(
  name: SitePlatformUsage["meters"][number]["meter"],
  used: number,
  allowance: number,
) {
  return {
    meter: name,
    used,
    peak: used,
    allowance,
    priceMicros: 1,
    priceUnit: 1_000_000,
    estimatedMicros: 0,
  };
}

async function render(node: React.ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(node);
  });
  return {
    container,
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

function tiles(container: HTMLElement): string[] {
  return [...container.querySelectorAll('[data-slot="stat-tile"]')].map((tile) =>
    [...tile.querySelectorAll("p")].map((line) => line.textContent ?? "").join("|"),
  );
}

test("usage_only shows plain values like the KPI tiles, with no bars or limits", async () => {
  const view = await render(<module.SitePlatformUsageView usage={platformUsage()} />);
  const { container } = view;
  expect(container.querySelector('[data-slot="stat-group"]')).not.toBeNull();
  expect(tiles(container)).toEqual([
    "Requests|250K",
    "Rows read|1.2M",
    "Rows written|4K",
    "Storage|350 MB",
  ]);
  expect(container.querySelector('[data-slot="usage-meter"], [role="progressbar"]')).toBeNull();
  const text = container.textContent ?? "";
  expect(text).toContain("Platform activity this month. Not charged.");
  expect(text).not.toContain("included");
  expect(text).not.toContain("Apps are paused");
  await view.unmount();
});

test("credits mode shows what's included and charged, and an engaged brake explains the pause", async () => {
  const view = await render(
    <module.SitePlatformUsageView
      usage={platformUsage({
        billingMode: "credits",
        chargedMicros: 1_500_000,
        meters: [
          meter("requests", 250_000, 1_000_000),
          meter("sql_rows_read", 12_000_000, 10_000_000),
        ],
        brake: { engaged: true, engagedAt: "2026-10-14T10:00:00.000Z" },
      })}
    />,
  );
  // Going past what's included stays visible without a bar.
  expect(tiles(view.container)).toEqual([
    "Requests|250K|of 1M included",
    "Rows read|12M|of 10M included · 2M over",
  ]);
  const text = view.container.textContent ?? "";
  expect(text).toContain("Use above what's included is paid with credits; $1.50 charged so far.");
  expect(text).toContain("Apps are paused");
  await view.unmount();
});

test("app server code usage shows in its own row, not charged, with no allowance or overage", async () => {
  const usage = platformUsage({
    billingMode: "credits",
    chargedMicros: 0,
    meters: [
      meter("requests", 250_000, 1_000_000),
      meter("sql_rows_read", 12_000_000, 10_000_000),
      meter("sql_rows_written", 4_000, 100_000),
      meter("storage_bytes", 350_000_000, 1_000_000_000),
    ],
    recorded: [
      { meter: "server_run_ms", used: 30 },
      { meter: "server_host_calls", used: 2_000 },
      { meter: "server_outbound_bytes", used: 250_000_000 },
    ],
  });
  const view = await render(<module.SitePlatformUsageView usage={usage} />);
  expect(tiles(view.container)).toEqual([
    "Requests|250K|of 1M included",
    "Rows read|12M|of 10M included · 2M over",
    "Rows written|4K|of 100K included",
    "Storage|350 MB|of 1 GB included",
    "Server code time|30 ms|Not charged",
    "Server code calls|2K|Not charged",
    "Server code traffic|250 MB|Not charged",
  ]);
  const groups = [...view.container.querySelectorAll('[data-slot="stat-group"]')].map((group) =>
    group.getAttribute("aria-label"),
  );
  expect(groups).toEqual(["App platform activity this month", "App server code this month"]);
  await view.unmount();
  // Shadow mode too; usage_only shows plain values as for every meter.
  const shadow = await render(
    <module.SitePlatformUsageView usage={{ ...usage, billingMode: "shadow" }} />,
  );
  expect(tiles(shadow.container).slice(4)).toEqual([
    "Server code time|30 ms|Not charged",
    "Server code calls|2K|Not charged",
    "Server code traffic|250 MB|Not charged",
  ]);
  await shadow.unmount();
  const plain = await render(
    <module.SitePlatformUsageView usage={{ ...usage, billingMode: "usage_only" }} />,
  );
  expect(tiles(plain.container).slice(4)).toEqual([
    "Server code time|30 ms",
    "Server code calls|2K",
    "Server code traffic|250 MB",
  ]);
  await plain.unmount();
  // A server before `recorded` shows its meters only, as before.
  const { recorded: _recorded, ...older } = usage;
  const before = await render(<module.SitePlatformUsageView usage={older} />);
  expect(tiles(before.container)).toHaveLength(4);
  expect(before.container.querySelectorAll('[data-slot="stat-group"]')).toHaveLength(1);
  await before.unmount();
});

test("shadow mode shows what would have been charged", async () => {
  const view = await render(
    <module.SitePlatformUsageView
      usage={platformUsage({ billingMode: "shadow", shadowMicros: 400_000 })}
    />,
  );
  expect(view.container.textContent).toContain("Not charged yet; $0.40 would have been charged.");
  await view.unmount();
});

test("no meters draws no empty tile frame", async () => {
  const view = await render(<module.SitePlatformUsageView usage={platformUsage({ meters: [] })} />);
  expect(view.container.querySelector('[data-slot="stat-group"]')).toBeNull();
  await view.unmount();
});
