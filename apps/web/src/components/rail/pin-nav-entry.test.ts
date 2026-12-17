import { describe, expect, test } from "bun:test";

import { arrangeNav, NAV_GROUP_KEY } from "./nav-order";
import { defaultFullNavOrder, navEntryPinChange, navEntryPinned } from "./pin-nav-entry";

/** The full console's rail with these options, as the rail arranges it. */
function railWith(options: { navOrder?: string[] | null; navSetup?: string[] | null }) {
  return arrangeNav(
    { top: defaultFullNavOrder(), group: ["get_started", "meetings"] },
    options.navOrder,
    options.navSetup,
  );
}

describe("putting Meetings in the sidebar from the Apps page", () => {
  test("the full console's own order has Capabilities, Knowledge and Artifacts before More", () => {
    expect(defaultFullNavOrder()).toEqual([
      "new_session",
      "inbox",
      "agents",
      "apps",
      "capabilities",
      "knowledge",
      "artifacts",
      NAV_GROUP_KEY,
    ]);
  });

  test("without an order of their own, Meetings goes just before More", () => {
    expect(navEntryPinned(null, "meetings")).toBe(false);
    const change = navEntryPinChange(null, "meetings", true);
    expect(change).toEqual({
      op: "options",
      navOrder: [
        "new_session",
        "inbox",
        "agents",
        "apps",
        "capabilities",
        "knowledge",
        "artifacts",
        "meetings",
        NAV_GROUP_KEY,
      ],
    });
    expect(navEntryPinned(change, "meetings")).toBe(true);
    const rail = railWith(change);
    expect(rail.top).toContain("meetings");
    expect(rail.group).toEqual(["get_started"]);
  });

  test("their own order keeps its shape, and Meetings leaves their More", () => {
    const options = {
      navOrder: ["inbox", "new_session", "item:my-docs", "agents", NAV_GROUP_KEY, "apps"],
      navSetup: ["meetings", "get_started"],
    };
    const change = navEntryPinChange(options, "meetings", true);
    expect(change.navOrder).toEqual([
      "inbox",
      "new_session",
      "item:my-docs",
      "agents",
      "meetings",
      NAV_GROUP_KEY,
      "apps",
    ]);
    expect(change.navSetup).toEqual(["get_started"]);
  });

  test("a hidden Meetings shows again when put in the sidebar", () => {
    const options = { hiddenNavEntries: ["meetings", "inbox"] as const };
    expect(navEntryPinned({ ...options, navOrder: ["meetings"] }, "meetings")).toBe(false);
    const change = navEntryPinChange(
      { hiddenNavEntries: [...options.hiddenNavEntries] },
      "meetings",
      true,
    );
    expect(change.hiddenNavEntries).toEqual(["inbox"]);
  });

  test("taking it out puts it back under More", () => {
    const pinned = navEntryPinChange(null, "meetings", true);
    const unpinned = navEntryPinChange(pinned, "meetings", false);
    expect(unpinned.navOrder).not.toContain("meetings");
    expect(unpinned.navSetup).toBeUndefined();
    expect(railWith(unpinned).group).toEqual(["get_started", "meetings"]);
    // With a More of their own, it goes back to its end.
    const own = navEntryPinChange(
      { navOrder: [...pinned.navOrder], navSetup: ["get_started"] },
      "meetings",
      false,
    );
    expect(own.navSetup).toEqual(["get_started", "meetings"]);
    expect(railWith(own).group).toEqual(["get_started", "meetings"]);
  });
});
