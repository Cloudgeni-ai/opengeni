import { expect, mock, test } from "bun:test";
import * as React from "../../../packages/react/node_modules/react";
import * as JsxDevRuntime from "../../../packages/react/node_modules/react/jsx-dev-runtime";
import * as JsxRuntime from "../../../packages/react/node_modules/react/jsx-runtime";
import { registerDom, renderHook } from "../../../packages/react/test/render-hook";

mock.module("react", () => React);
mock.module("react/jsx-dev-runtime", () => JsxDevRuntime);
mock.module("react/jsx-runtime", () => JsxRuntime);
registerDom();

const { useDownloadSlot } = await import("./download-slot");

/** A download that waits for `finish`, then hands over unless it was stopped. */
function slowDownload() {
  const handed: string[] = [];
  let finish: () => void = () => undefined;
  const work = (name: string) => (signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      finish = () => {
        if (!signal.aborted) handed.push(name);
        resolve();
      };
    });
  return { handed, work, finish: () => finish() };
}

test("leaving the screen while a download runs hands nothing over afterwards", async () => {
  const client = {};
  const hook = await renderHook(({ c }: { c: object }) => useDownloadSlot(c), { c: client });
  const slow = slowDownload();
  let done: Promise<void> | undefined;
  await React.act(async () => {
    done = hook.result.current.start(slow.work("first"));
  });
  expect(hook.result.current.busy).toBe(true);
  // The screen loses focus (Open chat pushes over it) while it stays mounted.
  await React.act(async () => hook.result.current.cancel());
  expect(hook.result.current.busy).toBe(false);
  slow.finish();
  await React.act(async () => done);
  expect(slow.handed).toEqual([]);
  await hook.unmount();
});

test("a second download is ignored while one runs, then allowed", async () => {
  const hook = await renderHook(({ c }: { c: object }) => useDownloadSlot(c), { c: {} });
  const slow = slowDownload();
  const second = mock(async () => undefined);
  let done: Promise<void> | undefined;
  await React.act(async () => {
    done = hook.result.current.start(slow.work("first"));
  });
  await React.act(async () => hook.result.current.start(second));
  expect(second).not.toHaveBeenCalled();
  slow.finish();
  await React.act(async () => done);
  expect(slow.handed).toEqual(["first"]);
  expect(hook.result.current.busy).toBe(false);
  await React.act(async () => hook.result.current.start(second));
  expect(second).toHaveBeenCalledTimes(1);
  await hook.unmount();
});

test("switching account or closing the screen stops the download", async () => {
  const hook = await renderHook(({ c }: { c: object }) => useDownloadSlot(c), { c: {} });
  const slow = slowDownload();
  let done: Promise<void> | undefined;
  await React.act(async () => {
    done = hook.result.current.start(slow.work("first"));
  });
  await hook.rerender({ c: {} });
  slow.finish();
  await React.act(async () => done);
  expect(slow.handed).toEqual([]);

  const closing = slowDownload();
  await React.act(async () => {
    done = hook.result.current.start(closing.work("second"));
  });
  await hook.unmount();
  closing.finish();
  await done;
  expect(closing.handed).toEqual([]);
});

test("a failure is reported unless the download was stopped", async () => {
  const hook = await renderHook(({ c }: { c: object }) => useDownloadSlot(c), { c: {} });
  let failure: unknown;
  await React.act(async () => {
    await hook.result.current
      .start(async () => {
        throw new Error("Couldn't export");
      })
      .catch((caught: unknown) => {
        failure = caught;
      });
  });
  expect((failure as Error).message).toBe("Couldn't export");
  expect(hook.result.current.busy).toBe(false);
  await hook.unmount();
});
