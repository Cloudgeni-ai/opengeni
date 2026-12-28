import { expect, mock, test } from "bun:test";
import * as React from "../../../packages/react/node_modules/react";
import { actRun, registerDom, renderHook } from "../../../packages/react/test/render-hook";

mock.module("react", () => React);

/** The Inbox's address, as the router keeps it. */
let params: { card?: string } = {};
let changed: () => void = () => {};
const setParams = (next: { card?: string }) => {
  params = { ...params, ...next };
  changed();
};
mock.module("expo-router", () => ({
  router: { setParams },
  useLocalSearchParams: () => {
    const [, again] = React.useReducer((count: number) => count + 1, 0);
    changed = again;
    return params;
  },
}));
const { useAskedCard } = await import("./asked-card");
registerDom();

test("a second tap on the same notification opens its card again", async () => {
  const asked: string[] = [];
  const store = { leaveChat: () => undefined, open: (id: string) => void asked.push(id) };
  const view = await renderHook(() => useAskedCard(store), undefined);
  expect(asked).toEqual([]);
  await actRun(() => setParams({ card: "a" }));
  expect(asked).toEqual(["a"]);
  // The person looked at another card in between.
  await actRun(() => setParams({ card: "a" }));
  expect(asked).toEqual(["a", "a"]);
  await view.unmount();
});
