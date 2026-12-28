import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { registerDom } from "../../../../test/render-hook";
import {
  ARCHIVE_QUICK_ACTION_ICON,
  PIN_QUICK_ACTION_ICON,
  RailRowQuickAction,
  UNPIN_QUICK_ACTION_ICON,
} from "./rail-row-quick-actions";

registerDom();

let root: Root | null = null;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.replaceChildren();
});

/** The props React last rendered the element with: a new object per render. */
function renderedProps(element: Element): unknown {
  const key = Object.keys(element).find((name) => name.startsWith("__reactProps$"));
  expect(key).toBeDefined();
  return (element as unknown as Record<string, unknown>)[key!];
}

test("a quick action stays still while its row re-renders, and runs the newest action", async () => {
  const calls: string[] = [];
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const render = (row: string, pinned = false) =>
    act(async () =>
      root!.render(
        <>
          <RailRowQuickAction
            label={pinned ? "Unpin session" : "Pin session"}
            tooltip={pinned ? "Unpin" : "Pin"}
            data-session-actions="chat-1"
            onActivate={() => calls.push(`pin ${row}`)}
          >
            {pinned ? UNPIN_QUICK_ACTION_ICON : PIN_QUICK_ACTION_ICON}
          </RailRowQuickAction>
          <RailRowQuickAction
            label="Archive session"
            onActivate={() => calls.push(`archive ${row}`)}
          >
            {ARCHIVE_QUICK_ACTION_ICON}
          </RailRowQuickAction>
        </>,
      ),
    );

  await render("first");
  const [pin, archive] = [...host.querySelectorAll("button")];
  const before = [renderedProps(pin!), renderedProps(archive!)];
  await render("second");
  expect(renderedProps(pin!)).toBe(before[0]);
  expect(renderedProps(archive!)).toBe(before[1]);

  await act(async () => {
    pin!.click();
    archive!.click();
  });
  expect(calls).toEqual(["pin second", "archive second"]);

  // What it shows still follows the row.
  await render("third", true);
  expect(host.querySelector("button")).toBe(pin!);
  expect(pin!.getAttribute("aria-label")).toBe("Unpin session");
  expect(pin!.getAttribute("data-session-actions")).toBe("chat-1");
  expect(pin!.querySelector("svg")!.getAttribute("class")).toContain("fill-current");
  expect(renderedProps(archive!)).toBe(before[1]);
});
