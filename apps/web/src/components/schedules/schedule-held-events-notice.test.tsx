import { afterAll, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import { createRoot } from "react-dom/client";

beforeAll(() => {
  GlobalRegistrator.register();
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  GlobalRegistrator.unregister();
});

const { ScheduleHeldEventsNotice } = await import("./schedule-held-events-notice");

const now = new Date("2026-10-16T06:00:00.000Z");

async function render(
  props: Partial<Parameters<typeof ScheduleHeldEventsNotice>[0]> &
    Pick<Parameters<typeof ScheduleHeldEventsNotice>[0], "held">,
) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(<ScheduleHeldEventsNotice paused={false} now={now} busy={false} {...props} />),
  );
  const button = (name: string) =>
    [...host.querySelectorAll("button")].find((candidate) => candidate.textContent === name);
  return { host, button, unmount: () => act(async () => root.unmount()) };
}

test("events only a person can start say so, and can be run or dismissed", async () => {
  const asked: string[] = [];
  const { host, button, unmount } = await render({
    held: { retrying: 0, waiting: 3, nextRetryAt: null },
    onRun: () => asked.push("run"),
    onDismiss: () => asked.push("dismiss"),
  });
  expect(host.textContent).toContain("3 events weren't handled");
  expect(host.textContent).toContain("they aren't tried again by themselves");
  await act(async () => button("Run now")?.click());
  await act(async () => button("Dismiss")?.click());
  expect(asked).toEqual(["run", "dismiss"]);
  await unmount();
});

test("events that are tried again say when", async () => {
  const { host, button, unmount } = await render({
    held: { retrying: 1, waiting: 0, nextRetryAt: "2026-10-16T06:40:00.000Z" },
  });
  expect(host.textContent).toContain("1 event waiting to be tried again");
  expect(host.textContent).toContain("It's tried again for 24 hours after it arrived. Next try: ");
  // Without the right to, neither button is there.
  expect(button("Run now")).toBeUndefined();
  expect(button("Dismiss")).toBeUndefined();
  await unmount();
});

test("a paused automation must be turned on before its events run", async () => {
  const { host, button, unmount } = await render({
    held: { retrying: 0, waiting: 1, nextRetryAt: null },
    paused: true,
    onRun: () => undefined,
    onDismiss: () => undefined,
  });
  expect(host.textContent).toContain("1 event wasn't handled");
  expect(host.textContent).toContain("Turn the automation on to run it.");
  expect(button("Run now")?.disabled).toBe(true);
  expect(button("Dismiss")?.disabled).toBe(false);
  await unmount();
});

test("both kinds together name how many are still tried", async () => {
  const { host, unmount } = await render({
    held: { retrying: 2, waiting: 1, nextRetryAt: "2026-10-16T06:40:00.000Z" },
  });
  expect(host.textContent).toContain("1 event wasn't handled");
  expect(host.textContent).toContain("2 more are still being tried.");
  await unmount();
});
