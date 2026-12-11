import { expect, test } from "bun:test";
import { act } from "react";
import { MessageTimeline } from "../src/components/message-timeline";
import type { TimelineItem } from "../src/session";
import { registerDom, renderComponent } from "./render-hook";

/*
 * Under the composer's offline queue (`offlineSendQueue`), a message still on
 * the device says why it waits, the same on web as in the phone app; one
 * waiting behind another can be removed.
 */
registerDom();

function userMessage(
  id: string,
  text: string,
  delivery: NonNullable<Extract<TimelineItem, { kind: "user-message" }>["delivery"]>,
): TimelineItem {
  return {
    kind: "user-message",
    id: `optimistic:${id}`,
    reconciliationKey: `user-message:${id}`,
    text,
    annotations: [],
    resources: [],
    tools: [],
    occurredAt: new Date(1718000000000).toISOString(),
    delivery,
  } as TimelineItem;
}

test("a waiting message says why, and only one waiting behind another offers Remove", async () => {
  const removed: string[] = [];
  const view = await renderComponent(
    <MessageTimeline
      items={[
        userMessage("a", "first", { state: "sending", waiting: "connection" }),
        userMessage("b", "second", {
          state: "sending",
          waiting: "earlier",
          onRemove: () => removed.push("second"),
        }),
      ]}
    />,
  );
  try {
    const statuses = [...view.container.querySelectorAll("[role='status']")].map(
      (each) => each.textContent,
    );
    expect(statuses).toEqual(["Waiting for connection", "Waiting to sendRemove"]);
    const remove = [...view.container.querySelectorAll("button")].find(
      (each) => each.textContent === "Remove",
    );
    await act(async () => remove!.click());
    expect(removed).toEqual(["second"]);
  } finally {
    await view.unmount();
  }
});
