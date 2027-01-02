import { afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
import * as React from "../../../packages/react/node_modules/react";
import * as JsxDevRuntime from "../../../packages/react/node_modules/react/jsx-dev-runtime";
import * as JsxRuntime from "../../../packages/react/node_modules/react/jsx-runtime";
import { registerDom, renderHook } from "../../../packages/react/test/render-hook";

mock.module("react", () => React);
mock.module("react/jsx-dev-runtime", () => JsxDevRuntime);
mock.module("react/jsx-runtime", () => JsxRuntime);
registerDom();

const { useUntilShown } = await import("./until-shown");

beforeEach(() => void jest.useFakeTimers());
afterEach(() => void jest.useRealTimers());

const render = () =>
  renderHook(({ open }: { open: boolean }) => useUntilShown(open), { open: true });
const wait = (ms: number) => React.act(async () => void jest.advanceTimersByTime(ms));

test("a modal the phone never showed is mounted again until it is", async () => {
  const hook = await render();
  const first = hook.result.current.key;
  await wait(2_000);
  const second = hook.result.current.key;
  expect(second).not.toBe(first);
  await wait(2_000);
  const third = hook.result.current.key;
  expect(third).not.toBe(second);
  await React.act(async () => hook.result.current.onShow());
  await wait(60_000);
  expect(hook.result.current.key).toBe(third);
  await hook.unmount();
});

test("a modal shown in time is never mounted again while it is open", async () => {
  const hook = await render();
  const first = hook.result.current.key;
  await wait(600);
  await React.act(async () => hook.result.current.onShow());
  await wait(60_000);
  expect(hook.result.current.key).toBe(first);
  await hook.unmount();
});

test("nothing is mounted again while closed, and the next opening is watched anew", async () => {
  const hook = await render();
  await React.act(async () => hook.result.current.onShow());
  await hook.rerender({ open: false });
  const closed = hook.result.current.key;
  await wait(60_000);
  expect(hook.result.current.key).toBe(closed);
  await hook.rerender({ open: true });
  await wait(2_000);
  expect(hook.result.current.key).not.toBe(closed);
  await hook.unmount();
});

test("a modal reported shown just before its time runs out stays", async () => {
  const hook = await render();
  const first = hook.result.current.key;
  await React.act(async () => {
    hook.result.current.onShow();
    jest.advanceTimersByTime(2_000);
  });
  expect(hook.result.current.key).toBe(first);
  await wait(60_000);
  expect(hook.result.current.key).toBe(first);
  await hook.unmount();
});

test("a report for a replaced modal doesn't count for the new one", async () => {
  const hook = await render();
  const first = hook.result.current;
  await React.act(async () => {
    jest.advanceTimersByTime(2_000);
    first.onShow();
  });
  const second = hook.result.current.key;
  expect(second).not.toBe(first.key);
  await wait(2_000);
  const third = hook.result.current.key;
  expect(third).not.toBe(second);
  await React.act(async () => hook.result.current.onShow());
  await wait(60_000);
  expect(hook.result.current.key).toBe(third);
  await hook.unmount();
});
