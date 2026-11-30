import { describe, expect, test } from "bun:test";
import { createDrawerStore } from "./sessions-drawer-store";

describe("sessions drawer store", () => {
  test("a search open focuses search only for that showing", () => {
    const store = createDrawerStore();
    store.show();
    store.requestSearch();
    expect(store.get()).toMatchObject({ visible: true, focusSearch: 1 });
    store.hide();
    expect(store.get()).toMatchObject({ visible: false, focusSearch: 0 });
    store.show();
    expect(store.get().focusSearch).toBe(0);
  });

  test("every showing refreshes once and notifies subscribers", () => {
    const store = createDrawerStore();
    let calls = 0;
    const unsubscribe = store.subscribe(() => calls++);
    store.show();
    store.show();
    expect(store.get().refresh).toBe(1);
    store.hide();
    store.hide();
    store.show();
    expect(store.get().refresh).toBe(2);
    expect(calls).toBe(3);
    expect(unsubscribe()).toBeUndefined();
    store.hide();
    expect(calls).toBe(3);
  });
});
