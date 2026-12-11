import { expect, mock, test } from "bun:test";
import * as React from "../../../packages/react/node_modules/react";
import * as JsxDevRuntime from "../../../packages/react/node_modules/react/jsx-dev-runtime";
import * as JsxRuntime from "../../../packages/react/node_modules/react/jsx-runtime";
import { registerDom, renderHook } from "../../../packages/react/test/render-hook";

mock.module("react", () => React);
mock.module("react/jsx-dev-runtime", () => JsxDevRuntime);
mock.module("react/jsx-runtime", () => JsxRuntime);
registerDom();

// The phone's app state, switched by the test as the OS would.
const listeners = new Set<(state: string) => void>();
const AppState = {
  currentState: "active",
  addEventListener: (_type: "change", listener: (state: string) => void) => {
    listeners.add(listener);
    return { remove: () => listeners.delete(listener) };
  },
};
mock.module("react-native", () => ({ AppState }));

const { useChatShown } = await import("./chat-shown");

async function setAppState(state: string) {
  AppState.currentState = state;
  await React.act(async () => {
    for (const listener of listeners) listener(state);
  });
}

test("a reply laid out after the phone backgrounds counts as shown only once the person is back", async () => {
  const hook = await renderHook(({ focused }: { focused: boolean }) => useChatShown("c", focused), {
    focused: true,
  });
  await React.act(async () => hook.result.current.onNewestInView(true, 10));
  expect(hook.result.current.shownThrough).toBe(10);
  // The phone locks; the reply lays out before the app re-renders.
  AppState.currentState = "background";
  await React.act(async () => hook.result.current.onNewestInView(true, 12));
  await setAppState("background");
  expect(hook.result.current.shownThrough).toBe(10);
  // Back in front with the reply still in view: now it is shown.
  await setAppState("active");
  expect(hook.result.current.shownThrough).toBe(12);
  // Covered by another screen: a reply is not shown until it is back in focus.
  await hook.rerender({ focused: false });
  await React.act(async () => hook.result.current.onNewestInView(true, 14));
  expect(hook.result.current.shownThrough).toBe(12);
  await hook.rerender({ focused: true });
  expect(hook.result.current.shownThrough).toBe(14);
  // Scrolled away from the newest while in the background: nothing on return.
  await setAppState("background");
  await React.act(async () => hook.result.current.onNewestInView(false, 16));
  await setAppState("active");
  expect(hook.result.current.shownThrough).toBe(14);
  await hook.unmount();
});
