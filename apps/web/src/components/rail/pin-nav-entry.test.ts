import { describe, expect, test } from "bun:test";

import { navEntryKey } from "./hidden-nav-entries";
import { arrangeNav, NAV_GROUP_KEY, placeSidebarItems } from "./nav-order";
import { navEntryPinChange, navEntryPinned } from "./pin-nav-entry";
import {
  groupedWorkspaceItems,
  navItemKey,
  primaryWorkspaceItems,
  type WorkspaceConfigItem,
} from "./workspace-nav-data";

const keys = (items: readonly WorkspaceConfigItem[]) =>
  items.map((item) => navEntryKey(navItemKey(item)));

/** The full console's rail with these options, as the rail arranges it (no group). */
function fullRail(options: { navOrder?: string[] | null }) {
  // As the rail does: a hidden Meetings keeps its place, it just doesn't show.
  const pinned = (options.navOrder ?? []).includes("meetings");
  return arrangeNav(
    { top: ["new_session", "inbox", ...keys(primaryWorkspaceItems(false, pinned))], group: [] },
    options.navOrder,
    [],
  ).top;
}

/** The full console's rail with the sidebar's own items the order names placed among it. */
function railWithItems(options: { navOrder?: string[] | null }) {
  const order = options.navOrder ?? [];
  return placeSidebarItems(
    fullRail(options),
    order,
    order.filter((key) => key.startsWith("item:")),
  );
}

/** The simplified interface's rail with these options. */
function simplifiedRail(options: { navOrder?: string[] | null; navSetup?: string[] | null }) {
  return arrangeNav(
    {
      top: ["new_session", "inbox", ...keys(primaryWorkspaceItems(true)), NAV_GROUP_KEY],
      group: keys(groupedWorkspaceItems(true)?.items ?? []),
    },
    options.navOrder,
    options.navSetup,
  );
}

describe("pinning Meetings to the sidebar from the Apps page", () => {
  test("the full console's own rail has no Meetings", () => {
    expect(fullRail({})).toEqual([
      "new_session",
      "inbox",
      "agents",
      "apps",
      "capabilities",
      "knowledge",
      "artifacts",
    ]);
  });

  test("without an order of their own, only Meetings' place is saved, just after Apps", () => {
    expect(navEntryPinned(null, "meetings")).toBe(false);
    const change = navEntryPinChange(null, "meetings", true);
    expect(change).toEqual({ op: "options", navOrder: ["apps", "meetings"] });
    expect(navEntryPinned(change, "meetings")).toBe(true);
    expect(fullRail(change)).toEqual([
      "new_session",
      "inbox",
      "agents",
      "apps",
      "meetings",
      "capabilities",
      "knowledge",
      "artifacts",
    ]);
    // The simplified interface keeps its own rail, Advanced group and all.
    expect(simplifiedRail(change)).toEqual(simplifiedRail({}));
  });

  test("their own order keeps its shape", () => {
    const options = {
      navOrder: ["inbox", "new_session", "item:my-docs", "apps", "agents", "setup"],
    };
    const change = navEntryPinChange(options, "meetings", true);
    expect(change.navOrder).toEqual([
      "inbox",
      "new_session",
      "item:my-docs",
      "apps",
      "meetings",
      "agents",
      "setup",
    ]);
  });

  test("an order that leaves Apps out moves nothing else; Meetings shows just after Apps", () => {
    const options = { navOrder: ["agents", "artifacts"] };
    const shown = [
      "new_session",
      "inbox",
      "agents",
      "apps",
      "capabilities",
      "knowledge",
      "artifacts",
    ];
    expect(fullRail(options)).toEqual(shown);
    const change = navEntryPinChange(options, "meetings", true);
    // Only Meetings is written into the order; the rail shows it after Apps.
    expect(change.navOrder).toEqual(["agents", "artifacts", "meetings"]);
    expect(fullRail(change)).toEqual([...shown.slice(0, 4), "meetings", ...shown.slice(4)]);
    // The simplified interface, which shares the order, doesn't change.
    expect(simplifiedRail(change)).toEqual(simplifiedRail(options));
    // The sidebar's own items it places stay where they were too.
    const withItem = { navOrder: ["agents", "item:crm", "artifacts"] };
    expect(railWithItems(navEntryPinChange(withItem, "meetings", true))).toEqual([
      ...railWithItems(withItem).slice(0, 5),
      "meetings",
      ...railWithItems(withItem).slice(5),
    ]);
  });

  test("showing a hidden Meetings again moves nothing placed after it", () => {
    const options = {
      navOrder: ["agents", "meetings", "item:crm", "artifacts"],
      hiddenNavEntries: ["meetings"],
    };
    const before = railWithItems(options);
    expect(before.indexOf("item:crm")).toBeGreaterThan(before.indexOf("apps"));
    const change = navEntryPinChange(options, "meetings", true);
    expect(change.navOrder).toEqual(options.navOrder);
    expect(change.hiddenNavEntries).toEqual([]);
    expect(railWithItems({ ...options, ...change })).toEqual(before);
  });

  test("keeps the Advanced group in effect, as a personal order replaces both", () => {
    // A workspace default (no personal order) with Agents under Advanced.
    const inherited = {
      navOrder: ["new_session", "inbox", "capabilities", "apps", "artifacts", "setup"],
      navSetup: ["agents", "knowledge", "automations"],
    };
    const change = navEntryPinChange(inherited, "meetings", true);
    expect(change.navSetup).toEqual(inherited.navSetup);
    expect(simplifiedRail(change).group).toEqual(simplifiedRail(inherited).group);
    expect(simplifiedRail(change).group).toContain("agents");
    // An explicitly empty group stays empty, and taking Meetings off keeps it too.
    const empty = navEntryPinChange({ ...inherited, navSetup: [] }, "meetings", true);
    expect(empty.navSetup).toEqual([]);
    expect(navEntryPinChange(change, "meetings", false).navSetup).toEqual(inherited.navSetup);
    // Nothing in effect: nothing saved, so the default group applies.
    expect(navEntryPinChange(null, "meetings", true).navSetup).toBeUndefined();
  });

  test("a hidden Meetings shows again when pinned", () => {
    const options = { hiddenNavEntries: ["meetings", "inbox"] as const };
    expect(navEntryPinned({ ...options, navOrder: ["meetings"] }, "meetings")).toBe(false);
    const change = navEntryPinChange(
      { hiddenNavEntries: [...options.hiddenNavEntries] },
      "meetings",
      true,
    );
    expect(change.hiddenNavEntries).toEqual(["inbox"]);
  });

  test("unpinning takes it off the rail again, keeping its place for next time", () => {
    const pinned = navEntryPinChange(null, "meetings", true);
    const unpinned = navEntryPinChange(pinned, "meetings", false);
    expect(unpinned.navOrder).toEqual(pinned.navOrder);
    expect(unpinned.hiddenNavEntries).toEqual(["meetings"]);
    expect(navEntryPinned(unpinned, "meetings")).toBe(false);
  });

  test("switching Meetings off and on moves no shortcut placed after it", () => {
    const options = { navOrder: ["agents", "meetings", "item:my-crm", "artifacts"] };
    const before = railWithItems(options);
    expect(before.indexOf("item:my-crm")).toBe(before.indexOf("meetings") + 1);
    const off = { ...options, ...navEntryPinChange(options, "meetings", false) };
    expect(navEntryPinned(off, "meetings")).toBe(false);
    expect(railWithItems(off)).toEqual(before);
    const on = { ...off, ...navEntryPinChange(off, "meetings", true) };
    expect(navEntryPinned(on, "meetings")).toBe(true);
    expect(railWithItems(on)).toEqual(before);
  });
});
