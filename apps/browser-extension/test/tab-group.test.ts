import { describe, expect, test } from "bun:test";
import {
  GROUP_TITLE_MARK,
  TabGroup,
  parseTabGroupState,
  type GroupedTab,
  type TabGroupColor,
  type TabGroupChrome,
  type TabGroupState,
} from "../src/tab-group";

type Group = {
  id: number;
  windowId: number;
  title: string;
  color: TabGroupColor;
  collapsed?: boolean;
};

/** Chrome's tab strip as far as groups go: a group disappears with its last
 * tab, a group's tabs stay in its window, and pinned tabs or tabs of popup
 * windows cannot be grouped. */
class TabStrip {
  readonly tabs = new Map<number, Omit<GroupedTab, "index"> & { id: number }>();
  // Every tab, in tab strip order; a tab's index counts its window's tabs.
  readonly order: number[] = [];
  readonly groups = new Map<number, Group>();
  readonly popupWindows = new Set<number>();
  private nextGroup = 100;
  dragging = 0;
  failTitles = false;
  // Chrome hides tabGroups once the person removes the permission.
  tabGroupsHidden = false;

  constructor(tabs: { id: number; windowId?: number; groupId?: number; pinned?: boolean }[]) {
    for (const tab of tabs)
      this.tabs.set(tab.id, {
        id: tab.id,
        windowId: tab.windowId ?? 1,
        groupId: tab.groupId ?? -1,
        pinned: tab.pinned ?? false,
      });
    this.order.push(...tabs.map((tab) => tab.id));
  }

  /** The window's tabs, in order. */
  strip(windowId = 1): number[] {
    return this.order.filter((id) => this.tabs.get(id)!.windowId === windowId);
  }

  private indexOf(tabId: number): number {
    return this.strip(this.tabs.get(tabId)!.windowId).indexOf(tabId);
  }

  private view(tabId: number): GroupedTab & { id: number } {
    return { ...this.tab(tabId), index: this.indexOf(tabId) };
  }

  /** Puts a tab at an index of its window. */
  private place(tabId: number, index: number) {
    const windowTabs = this.strip(this.tabs.get(tabId)!.windowId).filter((id) => id !== tabId);
    this.order.splice(this.order.indexOf(tabId), 1);
    const before = windowTabs[index];
    this.order.splice(
      before === undefined ? this.order.length : this.order.indexOf(before),
      0,
      tabId,
    );
  }

  /** A group of the indicator's that an earlier run left, or Chrome opened
   * again from the person's saved groups, holding these tabs. */
  leftGroup(tabIds: number[], windowId = 1): number {
    const id = this.userGroup(windowId, OURS);
    this.groups.get(id)!.color = "grey";
    for (const tabId of tabIds) this.move(tabId, id);
    return id;
  }

  /** The groups with the indicator's title. */
  ours(): Group[] {
    return [...this.groups.values()].filter((group) => group.title === OURS);
  }

  userGroup(windowId: number, title: string): number {
    const id = this.nextGroup++;
    this.groups.set(id, { id, windowId, title, color: "green" });
    return id;
  }

  /** What a person does: move a tab to a group, or out of any. */
  move(tabId: number, groupId: number) {
    this.tabs.get(tabId)!.groupId = groupId;
    this.prune();
  }

  /** What a person does: drag a whole group to another window, where Chrome
   * gives it a new id. */
  moveGroup(groupId: number, windowId: number): number {
    const old = this.groups.get(groupId)!;
    const id = this.nextGroup++;
    this.groups.set(id, { ...old, id, windowId });
    for (const tab of this.tabs.values())
      if (tab.groupId === groupId) Object.assign(tab, { groupId: id, windowId });
    this.prune();
    return id;
  }

  close(tabId: number) {
    this.tabs.delete(tabId);
    this.order.splice(this.order.indexOf(tabId), 1);
    this.prune();
  }

  groupOf(tabId: number): Group | null {
    return this.groups.get(this.tabs.get(tabId)?.groupId ?? -1) ?? null;
  }

  private prune() {
    for (const id of this.groups.keys()) {
      if (![...this.tabs.values()].some((tab) => tab.groupId === id)) this.groups.delete(id);
    }
  }

  private tab(tabId: number) {
    const tab = this.tabs.get(tabId);
    if (!tab) throw new Error(`No tab with id: ${tabId}.`);
    return tab;
  }

  private hidden(): undefined {
    if (this.tabGroupsHidden)
      throw new TypeError("Cannot read properties of undefined (reading 'get')");
    return undefined;
  }

  private busy() {
    if (this.dragging > 0) {
      this.dragging -= 1;
      throw new Error("Tabs cannot be edited right now (user may be dragging a tab).");
    }
  }

  readonly api: TabGroupChrome = {
    tabs: {
      get: async (tabId) => this.view(tabId),
      query: async (query) =>
        [...this.tabs.values()]
          .filter((tab) =>
            "groupId" in query ? tab.groupId === query.groupId : tab.windowId === query.windowId,
          )
          .map((tab) => this.view(tab.id)),
      move: async (tabId, { index }) => {
        this.busy();
        const count = this.strip(this.tab(tabId).windowId).length;
        if (index < 0 || index >= count) throw new Error("Invalid index.");
        this.place(tabId, index);
        // A tab moved between two tabs of a group joins it.
        const strip = this.strip(this.tab(tabId).windowId);
        const at = strip.indexOf(tabId);
        const before = this.tabs.get(strip[at - 1] ?? -1)?.groupId ?? -1;
        const after = this.tabs.get(strip[at + 1] ?? -1)?.groupId ?? -1;
        this.tab(tabId).groupId = before !== -1 && before === after ? before : -1;
        this.prune();
        return this.view(tabId);
      },
      group: async ({ tabIds, groupId, createProperties }) => {
        this.busy();
        const tabs = tabIds.map((id) => this.tab(id));
        if (tabs.some((tab) => tab.pinned)) throw new Error("Cannot group pinned tabs.");
        if (tabs.some((tab) => this.popupWindows.has(tab.windowId)))
          throw new Error("Tabs can only be moved to and from normal windows.");
        let id = groupId;
        if (id === undefined) {
          id = this.nextGroup++;
          this.groups.set(id, {
            id,
            windowId: createProperties?.windowId ?? tabs[0]!.windowId,
            title: "",
            color: "grey",
          });
        }
        const group = this.groups.get(id);
        if (!group) throw new Error(`No group with id: ${id}.`);
        for (const tab of tabs) {
          // Joining a group moves a tab next to the group's other tabs.
          const members = this.strip(group.windowId).filter(
            (other) => other !== tab.id && this.tabs.get(other)!.groupId === id,
          );
          tab.windowId = group.windowId;
          tab.groupId = id;
          if (members.length > 0) this.place(tab.id, this.indexOf(members.at(-1)!) + 1);
        }
        this.prune();
        return id;
      },
      ungroup: async (tabIds) => {
        this.busy();
        for (const id of tabIds) this.tab(id).groupId = -1;
        this.prune();
      },
    },
    tabGroups: {
      get: async (groupId) => {
        this.hidden();
        const group = this.groups.get(groupId);
        if (!group) throw new Error(`No group with id: ${groupId}.`);
        return group;
      },
      query: async ({ title, color, windowId }) =>
        this.hidden() ??
        [...this.groups.values()].filter(
          (group) =>
            group.title === title &&
            group.color === color &&
            (windowId === undefined || group.windowId === windowId),
        ),
      update: async (groupId, properties) => {
        this.hidden();
        if (this.failTitles) throw new Error("Could not update the group.");
        Object.assign(this.groups.get(groupId)!, properties);
        return this.groups.get(groupId);
      },
    },
  };
}

function indicator(strip: TabStrip, saved: TabGroupState[] = []) {
  const timers: (() => void)[] = [];
  const instance = new TabGroup(strip.api, {
    title: "Opengeni",
    color: "grey",
    releaseDelayMs: 2_000,
    onChange: (state) => saved.push(state),
    setTimeout: (callback, ms) => {
      // Drag retries run at once; release delays wait for `elapse`.
      if (ms < 2_000) {
        queueMicrotask(callback);
        return -1;
      }
      timers.push(callback);
      return timers.length - 1;
    },
    clearTimeout: (timer) => {
      if (typeof timer === "number" && timer >= 0) timers[timer] = () => {};
    },
  });
  return {
    indicator: instance,
    /** The release delay passes. */
    elapse: async () => {
      for (const run of timers.splice(0)) run();
      await instance.settled();
    },
  };
}

/** Our group's title as Chrome shows it. */
const OURS = `Opengeni${GROUP_TITLE_MARK}`;

describe("the controlled tabs' group", () => {
  test("a controlled tab joins a group named after the product, and leaves it when released", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }, { id: 3 }]);
    const { indicator: tabs, elapse } = indicator(strip);
    await tabs.show(2);
    expect(strip.groupOf(2)).toMatchObject({ title: OURS, color: "grey", windowId: 1 });
    expect(strip.groupOf(1)).toBeNull();
    expect(strip.groupOf(3)).toBeNull();

    tabs.release(2);
    await tabs.settled();
    // Still shown until control stays ended for the release delay.
    expect(strip.groupOf(2)?.title).toBe(OURS);
    await elapse();
    expect(strip.groupOf(2)).toBeNull();
    expect(strip.groups.size).toBe(0);
    expect(tabs.state()).toEqual({ tabs: {}, declined: [] });
  });

  test("control that ends for a moment keeps the tab in the group", async () => {
    const strip = new TabStrip([{ id: 1 }]);
    const { indicator: tabs, elapse } = indicator(strip);
    await tabs.show(1);
    const group = strip.groupOf(1)!.id;
    tabs.release(1);
    await tabs.show(1);
    await elapse();
    expect(strip.groupOf(1)?.id).toBe(group);
  });

  test("one group per window, shared by every controlled tab in it", async () => {
    const strip = new TabStrip([
      { id: 1 },
      { id: 2 },
      { id: 3, windowId: 2 },
      { id: 4, windowId: 2 },
    ]);
    const { indicator: tabs, elapse } = indicator(strip);
    await Promise.all([tabs.show(1), tabs.show(2), tabs.show(3), tabs.show(4)]);
    expect(strip.groupOf(1)!.id).toBe(strip.groupOf(2)!.id);
    expect(strip.groupOf(3)!.id).toBe(strip.groupOf(4)!.id);
    expect(strip.groupOf(1)!.id).not.toBe(strip.groupOf(3)!.id);
    expect(strip.groupOf(3)).toMatchObject({ title: OURS, windowId: 2 });

    // Releasing one keeps the group for the other.
    tabs.release(1);
    await elapse();
    expect(strip.groupOf(1)).toBeNull();
    expect(strip.groupOf(2)?.title).toBe(OURS);
  });

  test("a tab taken from the person's own group goes back to it", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }, { id: 3 }]);
    const work = strip.userGroup(1, "Work");
    strip.move(1, work);
    strip.move(2, work);
    const { indicator: tabs, elapse } = indicator(strip);
    await tabs.show(2);
    expect(strip.groupOf(2)?.title).toBe(OURS);
    expect(strip.groupOf(1)?.title).toBe("Work");
    tabs.release(2);
    await elapse();
    expect(strip.groupOf(2)?.id).toBe(work);
  });

  test("a tab the group moved goes back to where it was", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]);
    const { indicator: tabs } = indicator(strip);
    await tabs.show(4);
    await tabs.show(2);
    expect(strip.strip()).toEqual([1, 3, 4, 2]);
    await tabs.releaseNow(2);
    expect(strip.strip()).toEqual([1, 2, 3, 4]);
    expect(strip.groupOf(2)).toBeNull();
    // A tab the group did not move stays where it is.
    await tabs.releaseNow(4);
    expect(strip.strip()).toEqual([1, 2, 3, 4]);
  });

  test("a tab that was its own group's only one gets that group back", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }]);
    const work = strip.userGroup(1, "Work");
    strip.groups.get(work)!.collapsed = true;
    strip.move(1, work);
    const { indicator: tabs } = indicator(strip);
    await tabs.show(1);
    // Chrome deletes a group with its last tab.
    expect(strip.groups.has(work)).toBe(false);
    await tabs.releaseNow(1);
    expect(strip.groupOf(1)).toMatchObject({ title: "Work", color: "green", collapsed: true });
    expect(strip.groups.size).toBe(1);
  });

  test("an active tab's group comes back open, so it stays the active tab", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }]);
    const work = strip.userGroup(1, "Work");
    strip.groups.get(work)!.collapsed = true;
    strip.move(1, work);
    strip.tabs.get(1)!.active = true;
    const { indicator: tabs } = indicator(strip);
    await tabs.show(1);
    await tabs.releaseNow(1);
    expect(strip.groupOf(1)).toMatchObject({ title: "Work", collapsed: false });
  });

  test("a tab whose own group the person removed meanwhile is just ungrouped", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }]);
    const work = strip.userGroup(1, "Work");
    strip.move(1, work);
    strip.move(2, work);
    const { indicator: tabs } = indicator(strip);
    await tabs.show(1);
    strip.move(2, -1);
    expect(strip.groups.has(work)).toBe(false);
    await tabs.releaseNow(1);
    expect(strip.groupOf(1)).toBeNull();
    expect(strip.groups.size).toBe(0);
  });

  test("a tab opened from a controlled tab leaves the group unless an agent takes it", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }, { id: 3 }]);
    const { indicator: tabs, elapse } = indicator(strip);
    await tabs.show(1);
    const group = strip.groupOf(1)!.id;
    // Chrome put the tabs opened from tab 1 in its group.
    strip.move(2, group);
    strip.move(3, group);
    tabs.opened(2);
    tabs.opened(3);
    await tabs.show(3);
    await elapse();
    expect(strip.groupOf(2)).toBeNull();
    expect(strip.groupOf(3)?.id).toBe(group);
    expect(strip.groupOf(1)?.id).toBe(group);
  });

  test("a tab the person drags out stays out until control ends", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }]);
    const saved: TabGroupState[] = [];
    const { indicator: tabs, elapse } = indicator(strip, saved);
    await tabs.show(1);
    await tabs.show(2);
    strip.move(1, -1);
    await tabs.groupChanged(1);
    await tabs.show(1);
    expect(strip.groupOf(1)).toBeNull();
    expect(saved.at(-1)!.declined).toEqual([1]);
    // Releasing it does not touch where the person put it, nor the group.
    tabs.release(1);
    await elapse();
    expect(strip.groupOf(1)).toBeNull();
    expect(strip.groupOf(2)?.title).toBe(OURS);
    // The next control shows it again.
    await tabs.show(1);
    expect(strip.groupOf(1)?.title).toBe(OURS);
  });

  test("its own group changes are not taken for the person's", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }]);
    const { indicator: tabs } = indicator(strip);
    await tabs.show(1);
    // Chrome reports every group change, including the indicator's own.
    await tabs.groupChanged(1);
    await tabs.show(2);
    await tabs.groupChanged(2);
    expect(tabs.state().declined).toEqual([]);
    expect(Object.keys(tabs.state().tabs)).toEqual(["1", "2"]);
  });

  test("the last controlled tab leaving dissolves the group, with tabs the person dragged in", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }]);
    const { indicator: tabs } = indicator(strip);
    await tabs.show(1);
    strip.move(2, strip.groupOf(1)!.id);
    await tabs.releaseNow(1);
    expect(strip.groups.size).toBe(0);
    expect(strip.groupOf(2)).toBeNull();
  });

  test("a closed tab is forgotten, and the group goes with its last controlled tab", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }]);
    const { indicator: tabs } = indicator(strip);
    await tabs.show(1);
    strip.move(2, strip.groupOf(1)!.id);
    strip.close(1);
    await tabs.closed(1);
    expect(tabs.state().tabs).toEqual({});
    expect(strip.groupOf(2)).toBeNull();
  });

  test("pinned tabs and tabs of popup windows are left as they are", async () => {
    const strip = new TabStrip([
      { id: 1, pinned: true },
      { id: 2, windowId: 9 },
    ]);
    strip.popupWindows.add(9);
    const { indicator: tabs } = indicator(strip);
    await tabs.show(1);
    await tabs.show(2);
    expect(strip.groups.size).toBe(0);
    expect(tabs.state().tabs).toEqual({});
  });

  test("waits for the person to finish dragging a tab", async () => {
    const strip = new TabStrip([{ id: 1 }]);
    strip.dragging = 2;
    const { indicator: tabs } = indicator(strip);
    await tabs.show(1);
    expect(strip.groupOf(1)?.title).toBe(OURS);
  });

  test("a released tab put back by its old index never lands inside a group", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
    const { indicator: tabs } = indicator(strip);
    await tabs.show(5);
    await tabs.show(2);
    expect(strip.strip()).toEqual([1, 3, 4, 5, 2]);
    // Meanwhile the person groups the tabs around its old place.
    const work = strip.userGroup(1, "Work");
    strip.move(1, work);
    strip.move(3, work);
    await tabs.releaseNow(2);
    expect(strip.groupOf(2)).toBeNull();
    expect(strip.groupOf(1)?.id).toBe(work);
    expect(strip.groupOf(3)?.id).toBe(work);
  });

  test("a group the person drags to another window stays the group", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }, { id: 3, windowId: 2 }]);
    const { indicator: tabs } = indicator(strip);
    await tabs.show(1);
    await tabs.show(2);
    const moved = strip.moveGroup(strip.groupOf(1)!.id, 2);
    await tabs.groupChanged(1);
    await tabs.groupChanged(2);
    expect(tabs.state().declined).toEqual([]);
    await tabs.releaseNow(1);
    await tabs.releaseNow(2);
    expect(strip.groups.has(moved)).toBe(false);
    expect(strip.groups.size).toBe(0);
  });

  test("a release refused while the person drags a tab is tried again", async () => {
    const strip = new TabStrip([{ id: 1 }]);
    const { indicator: tabs, elapse } = indicator(strip);
    await tabs.show(1);
    strip.dragging = 20;
    await tabs.releaseNow(1);
    expect(strip.groupOf(1)?.title).toBe(OURS);
    expect(Object.keys(tabs.state().tabs)).toEqual(["1"]);
    strip.dragging = 0;
    await elapse();
    expect(strip.groupOf(1)).toBeNull();
    expect(tabs.state().tabs).toEqual({});
  });

  test("control that starts again while a refused release waits keeps the tab", async () => {
    const strip = new TabStrip([{ id: 1 }]);
    const { indicator: tabs, elapse } = indicator(strip);
    await tabs.show(1);
    strip.dragging = 20;
    const released = tabs.releaseNow(1);
    const shown = tabs.show(1);
    await released;
    await shown;
    strip.dragging = 0;
    await elapse();
    expect(strip.groupOf(1)?.title).toBe(OURS);
    expect(Object.keys(tabs.state().tabs)).toEqual(["1"]);
  });

  test("control that ends before its start was handled still ends", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }]);
    const { indicator: tabs, elapse } = indicator(strip);
    void tabs.show(1);
    void tabs.show(2);
    tabs.release(2);
    await tabs.settled();
    await elapse();
    expect(strip.groupOf(1)?.title).toBe(OURS);
    expect(strip.groupOf(2)).toBeNull();
  });

  test("the person's own grey group named after the product is theirs", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }, { id: 3 }]);
    const theirs = strip.userGroup(1, "Opengeni");
    strip.groups.get(theirs)!.color = "grey";
    strip.move(3, theirs);
    const { indicator: tabs } = indicator(strip);
    await tabs.show(1);
    // The person drags the controlled tab into their group.
    strip.move(1, theirs);
    await tabs.groupChanged(1);
    expect(tabs.state().declined).toEqual([1]);
    await tabs.releaseNow(1);
    expect(strip.groupOf(1)?.id).toBe(theirs);
    expect(strip.groupOf(3)?.id).toBe(theirs);
  });

  test("a tab whose group cannot be titled goes back to the person's group", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }]);
    const work = strip.userGroup(1, "Work");
    strip.move(1, work);
    strip.move(2, work);
    strip.failTitles = true;
    const { indicator: tabs } = indicator(strip);
    await tabs.show(1);
    expect(strip.groupOf(1)?.id).toBe(work);
    expect(strip.groups.size).toBe(1);
    expect(tabs.state().tabs).toEqual({});
  });

  test("a group it cannot title is not left behind", async () => {
    const strip = new TabStrip([{ id: 1 }]);
    strip.failTitles = true;
    const { indicator: tabs } = indicator(strip);
    await tabs.show(1);
    expect(strip.groups.size).toBe(0);
    expect(tabs.state().tabs).toEqual({});
  });

  test("a new worker carries on without touching the person's groups", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
    const saved: TabGroupState[] = [];
    const first = indicator(strip, saved).indicator;
    await first.show(5);
    await first.show(2);
    // The person's own group with the same title and colour.
    const theirs = strip.userGroup(1, "Opengeni");
    strip.groups.get(theirs)!.color = "grey";
    strip.move(1, theirs);

    const state = parseTabGroupState(JSON.parse(JSON.stringify(saved.at(-1))))!;
    // Tab 5 is still controlled; tab 2 no longer; tab 3 became controlled.
    const second = indicator(strip).indicator;
    await second.resume(state, () => [5, 3]);
    expect(strip.groupOf(5)?.title).toBe(OURS);
    expect(strip.groupOf(3)?.id).toBe(strip.groupOf(5)!.id);
    expect(strip.groupOf(2)).toBeNull();
    expect(strip.strip().indexOf(2)).toBe(1);
    expect(strip.groupOf(1)?.id).toBe(theirs);
    expect(Object.keys(second.state().tabs).sort()).toEqual(["3", "5"]);
  });

  test("a tab attached while a new run checks the record keeps its group", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }]);
    const saved: TabGroupState[] = [];
    await indicator(strip, saved).indicator.show(1);
    const live: number[] = [];
    let reads = 0;
    const next = indicator(strip).indicator;
    await next.resume(saved.at(-1)!, () => {
      // The agent attaches again right after the first read.
      if (reads++ === 1) live.push(1);
      return [...live];
    });
    expect(strip.groupOf(1)?.title).toBe(OURS);
    expect(Object.keys(next.state().tabs)).toEqual(["1"]);
  });

  test("a tab detached while a new run checks the record leaves the group", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }]);
    const saved: TabGroupState[] = [];
    await indicator(strip, saved).indicator.show(1);
    let reads = 0;
    const next = indicator(strip).indicator;
    // Controlled when the record is read, no longer right after.
    await next.resume(saved.at(-1)!, () => (reads++ === 0 ? [1] : []));
    expect(strip.groupOf(1)).toBeNull();
    expect(next.state().tabs).toEqual({});
  });

  test("after an update or reload, tabs go back to the person's groups", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }]);
    const work = strip.userGroup(1, "Work");
    strip.move(1, work);
    strip.move(2, work);
    const saved: TabGroupState[] = [];
    await indicator(strip, saved).indicator.show(2);
    expect(strip.groupOf(2)?.title).toBe(OURS);
    // Reloading ended every control.
    await indicator(strip).indicator.resume(saved.at(-1)!, () => []);
    expect(strip.groupOf(2)?.id).toBe(work);
  });

  test("after Chrome restarts, groups left behind are found by title and colour", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }, { id: 3 }]);
    const saved: TabGroupState[] = [];
    await indicator(strip, saved).indicator.show(1);
    const recorded = saved.at(-1)!;
    // Chrome restored the group under a new id, and the person has a group
    // with the same title in another colour.
    const restored = strip.moveGroup(strip.groupOf(1)!.id, 1);
    const theirs = strip.userGroup(1, "Opengeni");
    strip.move(3, theirs);
    await indicator(strip).indicator.resume(recorded, () => []);
    expect(strip.groups.has(restored)).toBe(false);
    expect(strip.groupOf(1)).toBeNull();
    expect(strip.groupOf(3)?.id).toBe(theirs);
  });

  test("after Chrome restarts, the person's grey group named after the product stays", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }]);
    const saved: TabGroupState[] = [];
    await indicator(strip, saved).indicator.show(1);
    const recorded = saved.at(-1)!;
    const restored = strip.moveGroup(strip.groupOf(1)!.id, 1);
    const theirs = strip.userGroup(1, "Opengeni");
    strip.groups.get(theirs)!.color = "grey";
    strip.move(2, theirs);
    await indicator(strip).indicator.resume(recorded, () => []);
    expect(strip.groups.has(restored)).toBe(false);
    expect(strip.groupOf(2)?.id).toBe(theirs);
  });

  test("a new run keeps only the declines of tabs still controlled", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }]);
    const tabs = indicator(strip).indicator;
    await tabs.resume({ tabs: {}, declined: [1, 2] }, () => [2]);
    expect(tabs.state().declined).toEqual([2]);
    // Tab 1 is no longer declined, so the next control groups it.
    await tabs.show(1);
    expect(strip.groupOf(1)?.title).toBe(OURS);
    expect(strip.groupOf(2)).toBeNull();
  });

  test("with nothing recorded, no group is touched", async () => {
    const strip = new TabStrip([{ id: 1 }]);
    const theirs = strip.userGroup(1, "Opengeni");
    strip.groups.get(theirs)!.color = "grey";
    strip.move(1, theirs);
    await indicator(strip).indicator.resume(null, () => []);
    expect(strip.groupOf(1)?.id).toBe(theirs);
  });

  test("a group left behind in the window is reused, never joined by another", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4, windowId: 2 }]);
    const left = strip.leftGroup([1]);
    const { indicator: tabs, elapse } = indicator(strip);
    await tabs.show(2);
    await tabs.show(3);
    expect(strip.groupOf(2)?.id).toBe(left);
    expect(strip.groupOf(3)?.id).toBe(left);
    // The tab left in it is not controlled, so it leaves, once no agent took
    // it within the release delay.
    expect(strip.groupOf(1)?.id).toBe(left);
    await elapse();
    expect(strip.groupOf(1)).toBeNull();
    expect(strip.groupOf(2)?.id).toBe(left);
    // Another window has its own group.
    await tabs.show(4);
    expect(strip.groupOf(4)).toMatchObject({ title: OURS, windowId: 2 });
    expect(
      strip
        .ours()
        .map((group) => group.windowId)
        .sort(),
    ).toEqual([1, 2]);

    tabs.release(2);
    tabs.release(3);
    tabs.release(4);
    await elapse();
    expect(strip.groups.size).toBe(0);
  });

  test("of several groups left behind in a window, one is reused and the others dissolved", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]);
    strip.leftGroup([1]);
    strip.leftGroup([2]);
    const { indicator: tabs, elapse } = indicator(strip);
    await tabs.show(3);
    await elapse();
    expect(strip.ours()).toHaveLength(1);
    expect(strip.groupOf(3)?.title).toBe(OURS);
    expect(strip.groupOf(1)).toBeNull();
    expect(strip.groupOf(2)).toBeNull();
  });

  test("a controlled tab in a group left behind keeps that group", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }]);
    const left = strip.leftGroup([2]);
    const { indicator: tabs, elapse } = indicator(strip);
    await tabs.show(2);
    expect(strip.groupOf(2)?.id).toBe(left);
    // It is not the person's group to go back to: none is made again.
    tabs.release(2);
    await elapse();
    expect(strip.groupOf(2)).toBeNull();
    expect(strip.groups.size).toBe(0);
  });

  test("a group left behind is never taken for the person's own group", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }, { id: 3 }]);
    const { indicator: tabs, elapse } = indicator(strip);
    await tabs.show(1);
    // A group of the indicator's this run does not know, as after Chrome
    // restored one, holding a tab that becomes controlled.
    strip.leftGroup([3]);
    await tabs.show(3);
    expect(strip.groupOf(3)?.id).toBe(strip.groupOf(1)!.id);
    tabs.release(1);
    tabs.release(3);
    await elapse();
    expect(strip.groups.size).toBe(0);
  });

  test("a new run dissolves groups left behind even when its record is intact", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }, { id: 3, windowId: 2 }]);
    const saved: TabGroupState[] = [];
    await indicator(strip, saved).indicator.show(1);
    const recorded = saved.at(-1)!;
    // Left by a run whose record was lost, or opened again by Chrome.
    strip.leftGroup([2]);
    strip.leftGroup([3], 2);
    const next = indicator(strip).indicator;
    await next.resume(recorded, () => [1]);
    expect(strip.groupOf(1)?.title).toBe(OURS);
    expect(strip.groupOf(2)).toBeNull();
    expect(strip.groupOf(3)).toBeNull();
    expect(strip.ours()).toHaveLength(1);
  });

  test("a new run keeps a group left behind that holds a controlled tab, as the window's group", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }, { id: 3 }]);
    const left = strip.leftGroup([1, 2, 3]);
    const { indicator: next, elapse } = indicator(strip);
    const live = [1];
    await next.resume(null, () => live);
    // An agent takes tab 3 within the release delay: it stays.
    live.push(3);
    await next.show(3);
    await elapse();
    expect(strip.groupOf(1)?.id).toBe(left);
    expect(strip.groupOf(3)?.id).toBe(left);
    expect(strip.groupOf(2)).toBeNull();
    expect(strip.ours()).toHaveLength(1);
  });

  test("control ending leaves no group of the indicator's behind", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }, { id: 3, windowId: 2 }]);
    const { indicator: tabs, elapse } = indicator(strip);
    await tabs.show(1);
    strip.leftGroup([3], 2);
    tabs.release(1);
    await elapse();
    expect(strip.groups.size).toBe(0);

    await tabs.show(2);
    strip.leftGroup([3], 2);
    strip.close(2);
    await tabs.closed(2);
    expect(strip.groups.size).toBe(0);
  });

  test("a group Chrome opens again holding no controlled tab is dissolved", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }, { id: 3 }]);
    const { indicator: tabs, elapse } = indicator(strip);
    const reopened = strip.leftGroup([1, 2]);
    tabs.appeared(strip.groups.get(reopened)!);
    await tabs.settled();
    // Not until the release delay: an agent may be taking one of its tabs.
    expect(strip.groupOf(1)?.id).toBe(reopened);
    await elapse();
    expect(strip.groups.size).toBe(0);

    // One holding a tab an agent took meanwhile is the window's group.
    const again = strip.leftGroup([3]);
    tabs.appeared(strip.groups.get(again)!);
    await tabs.show(3);
    await elapse();
    expect(strip.groupOf(3)?.id).toBe(again);

    // The person's own groups are never touched.
    const theirs = strip.userGroup(1, "Opengeni");
    strip.groups.get(theirs)!.color = "grey";
    strip.move(1, theirs);
    tabs.appeared(strip.groups.get(theirs)!);
    await elapse();
    expect(strip.groupOf(1)?.id).toBe(theirs);
  });

  test("turned off, its tabs go back as when control ends, and it changes nothing more", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]);
    const work = strip.userGroup(1, "Work");
    strip.move(1, work);
    strip.move(2, work);
    const saved: TabGroupState[] = [];
    const { indicator: tabs, elapse } = indicator(strip, saved);
    await tabs.show(2);
    await tabs.show(3);
    tabs.release(3);
    await tabs.dispose();
    expect(strip.groupOf(2)?.id).toBe(work);
    expect(strip.groupOf(3)).toBeNull();
    expect(strip.ours()).toHaveLength(0);
    expect(saved.at(-1)).toEqual({ tabs: {}, declined: [] });

    // A release timer still running, and later calls, change nothing.
    await tabs.show(4);
    await elapse();
    expect(strip.groupOf(4)).toBeNull();
    expect(strip.groups.size).toBe(1);
  });

  test("turned off while Chrome hides tabGroups, tabs still go back to the person's groups", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
    const work = strip.userGroup(1, "Work");
    strip.move(1, work);
    strip.move(2, work);
    // The only tab of another group of theirs.
    strip.move(5, strip.userGroup(1, "Solo"));
    const { indicator: tabs } = indicator(strip);
    await tabs.show(2);
    await tabs.show(3);
    await tabs.show(5);
    // A tab opened from a controlled tab, still in the group.
    strip.move(4, strip.groupOf(3)!.id);
    strip.tabGroupsHidden = true;
    await tabs.dispose();
    strip.tabGroupsHidden = false;
    expect(strip.groupOf(2)?.id).toBe(work);
    expect(strip.groupOf(3)).toBeNull();
    expect(strip.groupOf(4)).toBeNull();
    // Its group cannot be made again as it looked: no untitled one instead.
    expect(strip.groupOf(5)).toBeNull();
    expect(strip.ours()).toHaveLength(0);
    expect([...strip.groups.values()].map((group) => group.title)).toEqual(["Work"]);
  });

  test("a tab an agent took that is not shown yet keeps the group when its opener is released", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }]);
    const { indicator: tabs } = indicator(strip);
    const live = [1];
    await tabs.resume(null, () => live);
    await tabs.show(1);
    const group = strip.groupOf(1)!.id;
    // Opened from tab 1 into its group, and taken by an agent.
    strip.move(2, group);
    live.splice(0, 1, 2);
    await tabs.releaseNow(1);
    expect(strip.groupOf(2)?.id).toBe(group);
    await tabs.show(2);
    expect(strip.groupOf(2)?.id).toBe(group);
    expect(strip.ours()).toHaveLength(1);
  });

  test("a tab the person drags out and back in does not keep the group once control ends", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }]);
    const { indicator: tabs, elapse } = indicator(strip);
    const live = [1, 2];
    await tabs.resume(null, () => live);
    const group = strip.groupOf(1)!.id;
    strip.move(2, -1);
    await tabs.groupChanged(2);
    strip.move(2, group);
    await tabs.groupChanged(2);
    live.splice(0, 1);
    tabs.release(1);
    await elapse();
    // The group's last tab it holds left: the group goes, with the tab the
    // person dragged into it.
    expect(strip.groupOf(2)).toBeNull();
    expect(strip.groups.size).toBe(0);
    live.splice(0);
    tabs.release(2);
    await elapse();
    expect(strip.groups.size).toBe(0);
  });

  test("the person dragging out its last controlled tab dissolves the group", async () => {
    const strip = new TabStrip([{ id: 1 }, { id: 2 }, { id: 3 }]);
    const { indicator: tabs, elapse } = indicator(strip);
    await tabs.show(1);
    const group = strip.groupOf(1)!.id;
    // Opened from tab 1 into the group, and a tab the person dragged in.
    strip.move(2, group);
    strip.move(3, group);
    strip.move(1, -1);
    await tabs.groupChanged(1);
    await elapse();
    expect(strip.groups.size).toBe(0);
    expect(tabs.state().declined).toEqual([1]);
  });

  test("parses only well-formed recorded state", () => {
    expect(parseTabGroupState(null)).toBeNull();
    expect(
      parseTabGroupState({
        tabs: {
          "4": { groupId: 7, restoreGroupId: "x", restoreIndex: 2 },
          "6": { groupId: 8, restoreGroupId: 9, restoreGroup: { title: "Work", color: "green" } },
          "7": { groupId: 8, restoreGroupId: 9, restoreGroup: { color: "beige" } },
          x: { groupId: 1 },
          "5": { groupId: "y" },
        },
        declined: [3, "z"],
      }),
    ).toEqual({
      tabs: {
        "4": { groupId: 7, restoreGroupId: null, restoreGroup: null, restoreIndex: 2 },
        "6": {
          groupId: 8,
          restoreGroupId: 9,
          restoreGroup: { title: "Work", color: "green", collapsed: false },
          restoreIndex: null,
        },
        "7": { groupId: 8, restoreGroupId: 9, restoreGroup: null, restoreIndex: null },
      },
      declined: [3],
    });
  });
});
