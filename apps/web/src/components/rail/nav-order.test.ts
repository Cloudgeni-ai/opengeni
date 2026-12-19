import { describe, expect, test } from "bun:test";
import {
  arrangeNav,
  itemIdsIn,
  itemsInOrderOf,
  keepSavedElsewhere,
  layoutPlacement,
  moveNavEntry,
  NAV_GROUP_KEY,
  navArrangementToSave,
  placeSidebarItems,
  replayNavMove,
  restoreNavKey,
  stepNavEntry,
  storedNavOrder,
} from "./nav-order";

const defaults = {
  top: ["new_session", "inbox", "agents", "apps", NAV_GROUP_KEY],
  group: ["get_started", "capabilities", "automations"],
};

describe("rail entry order", () => {
  test("without a saved order the rail keeps its own", () => {
    expect(arrangeNav(defaults, null, null)).toEqual(defaults);
  });

  test("a saved order wins, and entries it doesn't name keep their place", () => {
    expect(
      arrangeNav(defaults, ["agents", "new_session", NAV_GROUP_KEY, "gone"], ["automations"]),
    ).toEqual({
      // inbox and apps follow the entry before them in the rail's own order.
      top: ["agents", "apps", "new_session", "inbox", NAV_GROUP_KEY],
      group: ["get_started", "capabilities", "automations"],
    });
  });

  test("an entry moved out of the group stays out", () => {
    expect(arrangeNav(defaults, ["capabilities", ...defaults.top], [])).toEqual({
      top: ["capabilities", ...defaults.top],
      group: ["get_started", "automations"],
    });
  });

  test("a drop moves an entry before or after another, or into the group", () => {
    expect(moveNavEntry(defaults, "apps", "new_session", "before")?.top).toEqual([
      "apps",
      "new_session",
      "inbox",
      "agents",
      NAV_GROUP_KEY,
    ]);
    expect(moveNavEntry(defaults, "agents", NAV_GROUP_KEY, "into")).toEqual({
      top: ["new_session", "inbox", "apps", NAV_GROUP_KEY],
      group: ["get_started", "capabilities", "automations", "agents"],
    });
    expect(moveNavEntry(defaults, "automations", "inbox", "after")).toEqual({
      top: ["new_session", "inbox", "automations", "agents", "apps", NAV_GROUP_KEY],
      group: ["get_started", "capabilities"],
    });
    // The group never goes inside itself: next to one of its entries is where it already is.
    expect(moveNavEntry(defaults, NAV_GROUP_KEY, "capabilities", "before")).toBeNull();
    expect(moveNavEntry(defaults, NAV_GROUP_KEY, "inbox", "before")?.top).toEqual([
      "new_session",
      NAV_GROUP_KEY,
      "inbox",
      "agents",
      "apps",
    ]);
    expect(moveNavEntry(defaults, "apps", "apps", "before")).toBeNull();
  });

  test("Alt+Arrow steps one place, into and out of an open group", () => {
    expect(stepNavEntry(defaults, "inbox", -1, false)?.top).toEqual([
      "inbox",
      "new_session",
      "agents",
      "apps",
      NAV_GROUP_KEY,
    ]);
    expect(stepNavEntry(defaults, "new_session", -1, false)).toBeNull();
    // Down past the open group's name goes inside it, first.
    expect(stepNavEntry(defaults, "apps", 1, true)).toEqual({
      top: ["new_session", "inbox", "agents", NAV_GROUP_KEY],
      group: ["apps", "get_started", "capabilities", "automations"],
    });
    // Closed, it passes the group.
    expect(stepNavEntry(defaults, "apps", 1, false)?.top).toEqual([
      "new_session",
      "inbox",
      "agents",
      NAV_GROUP_KEY,
      "apps",
    ]);
    // Up from the group's first entry leaves the group, above its name.
    expect(stepNavEntry(defaults, "get_started", -1, true)).toEqual({
      top: ["new_session", "inbox", "agents", "apps", "get_started", NAV_GROUP_KEY],
      group: ["capabilities", "automations"],
    });
  });

  test("New session and Inbox never go inside the group", () => {
    expect(moveNavEntry(defaults, "inbox", NAV_GROUP_KEY, "into")).toBeNull();
    // Dropped next to one of the group's entries, it stays next to the group instead.
    expect(moveNavEntry(defaults, "new_session", "capabilities", "after")).toEqual({
      top: ["inbox", "agents", "apps", NAV_GROUP_KEY, "new_session"],
      group: defaults.group,
    });
    // Stepping down past the open group passes it.
    const atEnd = { top: ["agents", "apps", "inbox", NAV_GROUP_KEY], group: defaults.group };
    expect(stepNavEntry(atEnd, "inbox", 1, true)?.top).toEqual([
      "agents",
      "apps",
      NAV_GROUP_KEY,
      "inbox",
    ]);
    // A saved order that put them inside is read with them at the top.
    expect(arrangeNav(defaults, null, ["inbox", "capabilities"]).group).not.toContain("inbox");
  });

  test("Alt+Arrow steps over entries the rail doesn't show", () => {
    const shown = (key: string) => key !== "agents";
    expect(stepNavEntry(defaults, "inbox", 1, false, shown)?.top).toEqual([
      "new_session",
      "agents",
      "apps",
      "inbox",
      NAV_GROUP_KEY,
    ]);
    // In a group, too.
    expect(
      stepNavEntry(defaults, "get_started", 1, true, (key) => key !== "capabilities")?.group,
    ).toEqual(["capabilities", "automations", "get_started"]);
    // Nothing shown beyond it: no move.
    expect(stepNavEntry(defaults, "apps", 1, false, (key) => key !== NAV_GROUP_KEY)).toBeNull();
  });

  test("a move in one interface keeps the saved places of entries only the other shows", () => {
    // Saved in the full interface: meetings at the top after agents, rigs in the group.
    const savedTop = ["new_session", "agents", "meetings", "inbox", "apps", NAV_GROUP_KEY];
    const savedGroup = ["get_started", "rigs", "capabilities", "automations"];
    // The simplified interface has neither; it moves apps up.
    const shown = arrangeNav(defaults, savedTop, savedGroup);
    const moved = moveNavEntry(shown, "apps", "new_session", "before")!;
    expect(keepSavedElsewhere(moved, savedTop, savedGroup)).toEqual({
      top: ["apps", "new_session", "agents", "meetings", "inbox", NAV_GROUP_KEY],
      group: ["get_started", "rigs", "capabilities", "automations"],
    });
    expect(keepSavedElsewhere(moved, null, null)).toEqual(moved);
  });
});

describe("sidebar items among the entries", () => {
  const top = ["new_session", "inbox", "agents", "apps", NAV_GROUP_KEY];
  const items = ["item:crm", "item:work", "item:abuse"];

  test("a layout saved before items could move shows them after the entries, as before", () => {
    const saved = ["new_session", "inbox", "agents", "apps", NAV_GROUP_KEY];
    expect(placeSidebarItems(top, saved, items)).toEqual([...top, ...items]);
    expect(placeSidebarItems(top, null, items)).toEqual([...top, ...items]);
    // Saving that unchanged keeps an order of entries only.
    expect(storedNavOrder(placeSidebarItems(top, saved, items))).toEqual(saved);
  });

  test("an item moved above Inbox stays there, and the others keep following the entries", () => {
    const saved = ["new_session", "item:crm", "inbox", "agents", "apps", NAV_GROUP_KEY];
    expect(placeSidebarItems(top, saved, items)).toEqual([
      "new_session",
      "item:crm",
      "inbox",
      "agents",
      "apps",
      NAV_GROUP_KEY,
      "item:work",
      "item:abuse",
    ]);
  });

  test("a key places the item it names, whatever the layout's order; gone items are skipped", () => {
    const saved = ["item:gone", "new_session", "item:crm", "inbox"];
    expect(placeSidebarItems(top, saved, ["item:work", "item:crm"])).toEqual([
      "new_session",
      "item:crm",
      "inbox",
      "agents",
      "apps",
      NAV_GROUP_KEY,
      "item:work",
    ]);
    // A key after an entry this view lacks follows the last entry it has.
    expect(
      placeSidebarItems(
        ["agents", "apps"],
        ["new_session", "inbox", "item:crm", "agents"],
        ["item:crm"],
      ),
    ).toEqual(["item:crm", "agents", "apps"]);
  });

  test("items stay at the top: never into the folded group", () => {
    const arrangement = { top: [...top, ...items], group: ["capabilities"] };
    expect(moveNavEntry(arrangement, "item:crm", NAV_GROUP_KEY, "into")).toBeNull();
    const next = moveNavEntry(arrangement, "item:crm", "capabilities", "before")!;
    expect(next.group).toEqual(["capabilities"]);
    expect(next.top).toContain("item:crm");
    expect(arrangeNav({ top, group: [] }, null, ["item:crm"]).group).toEqual([]);
  });

  test("helpers read the items' order and where a moved item goes", () => {
    const moved = ["item:work", "new_session", "inbox", "item:crm", "item:abuse"];
    expect(itemIdsIn(moved)).toEqual(["work", "crm", "abuse"]);
    expect(itemsInOrderOf(["item:crm", "item:work", "item:new"], moved)).toEqual([
      "item:work",
      "item:crm",
      "item:new",
    ]);
    const before = ["crm", "work", "abuse"];
    expect(layoutPlacement(moved, before, "work")).toEqual({ beforeId: "crm" });
    // crm's neighbours changed (work left from before it); abuse's didn't.
    expect(layoutPlacement(moved, before, "crm")).toEqual({ beforeId: "abuse" });
    expect(layoutPlacement(moved, ["work", "crm", "abuse"], "crm")).toBeNull();
    expect(layoutPlacement(["item:abuse", "item:crm"], ["crm", "abuse"], "crm")).toEqual({
      afterId: "abuse",
    });
    expect(layoutPlacement(["item:only"], [], "only")).toEqual({});
    expect(layoutPlacement(moved, before, "missing")).toBeNull();
  });
});

test("Undo puts an item's key back after what came before it, in the order as it is now", () => {
  const before = ["new_session", "item:my-b", "inbox", "agents"];
  // Entries moved since: the key still follows new_session.
  expect(restoreNavKey(["inbox", "new_session", "agents"], before, "item:my-b")).toEqual([
    "inbox",
    "new_session",
    "item:my-b",
    "agents",
  ]);
  expect(restoreNavKey(["new_session", "inbox"], ["item:x", "inbox"], "item:x")).toEqual([
    "item:x",
    "new_session",
    "inbox",
  ]);
  // Nothing to do when it had no key, or has it already.
  expect(restoreNavKey(["inbox"], ["inbox"], "item:my-b")).toBeNull();
  expect(restoreNavKey(before, before, "item:my-b")).toBeNull();
});

describe("a move in the full console, which shows no group", () => {
  const full = {
    top: ["new_session", "inbox", "agents", "apps", "capabilities", "knowledge", "artifacts"],
    group: [],
  };
  const simplified = {
    top: ["new_session", "inbox", "capabilities", "agents", "apps", "artifacts", NAV_GROUP_KEY],
    group: ["knowledge", "automations"],
  };
  const savedTop = ["new_session", "inbox", "capabilities", "agents", "apps", NAV_GROUP_KEY];
  const savedGroup = ["knowledge", "automations"];
  /** The full console's drop of `key` before `target`, saved as the rail saves it. */
  const saveFullMove = (
    key: string,
    target: string,
    saved = { top: savedTop, group: savedGroup },
  ) => {
    const shown = arrangeNav(full, saved.top, []);
    const moved = moveNavEntry(shown, key, target, "before")!;
    const next = navArrangementToSave(moved, saved.top, saved.group, false);
    return { shown: moved.top, navOrder: storedNavOrder(next.top), navSetup: next.group };
  };

  test("keeps what is under Advanced there for the simplified interface", () => {
    const saved = saveFullMove("agents", "inbox");
    expect(saved.navSetup).toEqual(["knowledge", "automations"]);
    expect(arrangeNav(simplified, saved.navOrder, saved.navSetup).group).toEqual([
      "knowledge",
      "automations",
    ]);
    expect(arrangeNav(full, saved.navOrder, []).top).toEqual(saved.shown);
    // Entries only the simplified interface shows keep their place.
    expect(saved.navOrder).toContain(NAV_GROUP_KEY);
  });

  test("shows a drop next to an entry under Advanced where it was dropped", () => {
    const saved = saveFullMove("artifacts", "knowledge");
    expect(saved.shown.indexOf("artifacts")).toBe(saved.shown.indexOf("knowledge") - 1);
    expect(arrangeNav(full, saved.navOrder, []).top).toEqual(saved.shown);
    expect(arrangeNav(simplified, saved.navOrder, saved.navSetup).group).toContain("knowledge");
  });

  test("with nothing saved, the simplified interface keeps its default Advanced", () => {
    const saved = saveFullMove("agents", "inbox", { top: null!, group: null! });
    expect(saved.navSetup).toBeNull();
    expect(arrangeNav(simplified, saved.navOrder, saved.navSetup).group).toEqual([
      "knowledge",
      "automations",
    ]);
  });
});

test("an entry inside the group stays there when the order names it too", () => {
  expect(arrangeNav(defaults, ["capabilities", ...defaults.top], ["capabilities"])).toEqual({
    top: defaults.top,
    group: ["get_started", "capabilities", "automations"],
  });
  // With no group saved, the rail's own group keeps its entries.
  expect(arrangeNav(defaults, ["capabilities", ...defaults.top], null).group).toEqual(
    defaults.group,
  );
});

describe("a rail move and the Meetings switch, both saving at once", () => {
  const full = (pinned: boolean) => ({
    top: [
      "new_session",
      "inbox",
      "agents",
      "apps",
      ...(pinned ? ["meetings"] : []),
      "capabilities",
      "knowledge",
      "artifacts",
    ],
    group: [],
  });
  const defaultsFor = (order: readonly string[] | null) =>
    full(order?.includes("meetings") ?? false);
  /** The rail's save of "Agents above Inbox", sent once `latest` is saved. */
  const railSave = (latest: string[] | null, items: string[] = []) => {
    const { saved } = replayNavMove(
      latest ? { navOrder: latest } : null,
      defaultsFor,
      items,
      false,
      (arrangement) => moveNavEntry(arrangement, "agents", "inbox", "before"),
    );
    return saved && storedNavOrder(saved.top);
  };
  const base = ["new_session", "inbox", "agents", "apps", "capabilities", "knowledge", "artifacts"];

  test("a move saved after a pin keeps Meetings", () => {
    expect(railSave([...base.slice(0, 4), "meetings", ...base.slice(4)])).toEqual([
      "new_session",
      "agents",
      "inbox",
      "apps",
      "meetings",
      "capabilities",
      "knowledge",
      "artifacts",
    ]);
  });

  test("a move saved after an unpin doesn't bring Meetings back", () => {
    expect(railSave(base)).not.toContain("meetings");
  });

  test("a move keeps where a re-pin put Meetings", () => {
    // Meetings was last, then hidden; pinning it again placed it after Apps.
    const repinned = [...base.slice(0, 4), "meetings", ...base.slice(4)];
    expect(railSave(repinned)?.indexOf("meetings")).toBe(repinned.indexOf("meetings"));
  });

  test("a move after a pin into no saved order saves the whole order", () => {
    // The pin saved only ["apps", "meetings"]; the move fills in the rest.
    expect(railSave(["apps", "meetings"])).toEqual([
      "new_session",
      "agents",
      "inbox",
      "apps",
      "meetings",
      "capabilities",
      "knowledge",
      "artifacts",
    ]);
  });

  test("the sidebar's items keep their places", () => {
    // An app moved above Apps stays there.
    const saved = railSave([...base.slice(0, 3), "item:crm", ...base.slice(3)], ["item:crm"]);
    expect(saved?.indexOf("item:crm")).toBe(saved!.indexOf("apps") - 1);
  });

  test("a move that no longer changes anything saves nothing", () => {
    const moved = ["new_session", "agents", "inbox", ...base.slice(3)];
    expect(railSave(moved)).toBeNull();
  });

  test("a move is made on the items' order saved by then", () => {
    // Links A, B and C after Artifacts; C was moved above A (a layout move,
    // not in the order), then Artifacts is moved after A.
    const { saved } = replayNavMove(
      { navOrder: base },
      defaultsFor,
      ["item:c", "item:a", "item:b"],
      false,
      (arrangement) => moveNavEntry(arrangement, "artifacts", "item:a", "after"),
    );
    expect(saved?.top.slice(-4)).toEqual(["item:c", "item:a", "artifacts", "item:b"]);
  });
});
