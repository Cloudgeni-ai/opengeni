import { describe, expect, test } from "bun:test";
import type { BrowserSession, BrowserTarget } from "@opengeni/contracts";
import { orderBrowserTargets, replaceBrowserTarget } from "./browser-target-order";

const target = (id: string, createdAt: string): BrowserTarget => ({
  id,
  browserSessionId: "00000000-0000-4000-8000-000000000001",
  controllerGeneration: "c1",
  targetGeneration: "t1",
  documentGeneration: "d1",
  kind: "page",
  title: id,
  url: `https://example.test/${id}`,
  selected: false,
  attached: false,
  createdAt,
});

const attached = {
  placement: { kind: "attached_device", deviceId: "00000000-0000-4000-8000-000000000002" },
} as unknown as Pick<BrowserSession, "placement">;
const managed = {
  placement: { kind: "sandbox_group", sandboxGroupId: "00000000-0000-4000-8000-000000000003" },
} as unknown as Pick<BrowserSession, "placement">;

// The person's Chrome lists its tab strip: the tab first seen last can be first.
const strip = [
  target("dashboard", "2026-11-28T20:16:05.000Z"),
  target("docs", "2026-11-28T20:16:01.000Z"),
  target("app", "2026-11-28T20:16:02.000Z"),
];

describe("browser tab order", () => {
  test("a page update keeps every tab of the person's Chrome in its tab-strip place", () => {
    const listed = orderBrowserTargets(strip, attached).map((tab) => tab.id);
    const updated = replaceBrowserTarget(strip, { ...strip[0]!, title: "Dashboard, loaded" });
    expect(orderBrowserTargets(updated, attached).map((tab) => tab.id)).toEqual(listed);
    expect(listed).toEqual(["dashboard", "docs", "app"]);
  });

  test("a managed browser shows tabs in the order they opened, however it lists them", () => {
    // Chrome's DevTools list puts the tab brought to the front first.
    const afterActivatingApp = [strip[2]!, strip[0]!, strip[1]!];
    const afterActivatingDashboard = [strip[0]!, strip[2]!, strip[1]!];
    const shown = (targets: BrowserTarget[]) =>
      orderBrowserTargets(targets, managed).map((tab) => tab.id);
    expect(shown(afterActivatingApp)).toEqual(["docs", "app", "dashboard"]);
    expect(shown(afterActivatingDashboard)).toEqual(shown(afterActivatingApp));
  });

  test("a tab not listed yet is added at the end", () => {
    const opened = target("new", "2026-11-28T20:17:00.000Z");
    expect(replaceBrowserTarget(strip, opened).map((tab) => tab.id)).toEqual([
      "dashboard",
      "docs",
      "app",
      "new",
    ]);
  });
});
