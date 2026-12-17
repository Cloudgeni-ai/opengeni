import { describe, expect, test } from "bun:test";

import { navEntryKey } from "./hidden-nav-entries";
import { arrangeNav } from "./nav-order";
import { defaultFullNavOrder, navEntryPinChange, navEntryPinned } from "./pin-nav-entry";
import { navItemKey, primaryWorkspaceItems } from "./workspace-nav-data";

/** The full console's rail with these options, as the rail arranges it (no group). */
function railWith(options: { navOrder?: string[] | null }) {
  const pinned = navEntryPinned(options, "meetings");
  return arrangeNav(
    {
      top: [
        "new_session",
        "inbox",
        ...primaryWorkspaceItems(false, pinned).map((item) => navEntryKey(navItemKey(item))),
      ],
      group: [],
    },
    options.navOrder,
    null,
  ).top;
}

describe("pinning Meetings to the sidebar from the Apps page", () => {
  test("the full console's own order has no group and no Meetings", () => {
    expect(defaultFullNavOrder()).toEqual([
      "new_session",
      "inbox",
      ...primaryWorkspaceItems(false).map((item) => navEntryKey(navItemKey(item))),
    ]);
    expect(defaultFullNavOrder()).toEqual([
      "new_session",
      "inbox",
      "agents",
      "apps",
      "capabilities",
      "knowledge",
      "artifacts",
    ]);
    expect(railWith({})).not.toContain("meetings");
  });

  test("without an order of their own, Meetings goes just after Apps", () => {
    expect(navEntryPinned(null, "meetings")).toBe(false);
    const change = navEntryPinChange(null, "meetings", true);
    expect(change).toEqual({
      op: "options",
      navOrder: [
        "new_session",
        "inbox",
        "agents",
        "apps",
        "meetings",
        "capabilities",
        "knowledge",
        "artifacts",
      ],
    });
    expect(navEntryPinned(change, "meetings")).toBe(true);
    expect(railWith(change)).toEqual(change.navOrder);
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
    // Without Apps in it, Meetings goes last.
    expect(navEntryPinChange({ navOrder: ["inbox"] }, "meetings", true).navOrder).toEqual([
      "inbox",
      "meetings",
    ]);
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

  test("unpinning takes it off the rail again", () => {
    const pinned = navEntryPinChange(null, "meetings", true);
    const unpinned = navEntryPinChange(pinned, "meetings", false);
    expect(unpinned.navOrder).not.toContain("meetings");
    expect(navEntryPinned(unpinned, "meetings")).toBe(false);
    expect(railWith(unpinned)).not.toContain("meetings");
  });
});
