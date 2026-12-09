import { expect, test } from "bun:test";
import type { BillingCreditNotification } from "@opengeni/sdk";
import {
  groupBillingNotices,
  type BillingNoticeGroup,
} from "@opengeni/react/app/lib/inbox-billing";
import { BillingInboxRow, BillingInboxSection } from "./billing-inbox";
import { actRun, registerDom, renderComponent } from "../../../../packages/react/test/render-hook";

registerDom();
const accountId = "11111111-1111-4111-8111-111111111111";
const workspaceId = "22222222-2222-4222-8222-222222222222";
const billing = `/workspaces/${workspaceId}/organization?section=billing`;
const spend = (id: number, micros: number, createdAt: string): BillingCreditNotification => ({
  id: `33333333-3333-4333-8333-${String(id).padStart(12, "0")}`,
  accountId,
  kind: "unusual_spend",
  eventType: "billing.credits.unusual_spend",
  details: { availableBalanceMicros: 0, lastHourSpendMicros: micros },
  createdAt,
  read: false,
  action: { label: "Manage billing", path: billing },
});
const click = (element: Element) =>
  actRun(() => element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));

test("repeats are one row: the latest copy and a quiet count, See usage first, billing second, and a visible dismiss for the whole group", async () => {
  const [group] = groupBillingNotices([
    spend(1, 11_180_000, "2026-11-09T08:00:00Z"),
    spend(3, 10_740_000, "2026-11-24T08:00:00Z"),
    spend(2, 10_370_000, "2026-11-12T08:00:00Z"),
  ]);
  const opened: [string, string[]][] = [];
  const dismissed: BillingNoticeGroup[] = [];
  const props = {
    group: group!,
    workspaces: [{ id: workspaceId, accountId }],
    unread: true,
    onOpen: (path: string, notices: BillingCreditNotification[]) =>
      opened.push([path, notices.map((notice) => notice.id)]),
    onDismiss: (value: BillingNoticeGroup) => dismissed.push(value),
  };
  const view = await renderComponent(
    <ul>
      <BillingInboxRow {...props} />
    </ul>,
  );
  const text = view.container.textContent ?? "";
  expect(view.container.querySelectorAll("li").length).toBe(1);
  expect(text).toContain("Spending is higher than usual");
  expect(text).toContain("$10.74 used in the last hour");
  expect(text).not.toContain("$10.37");
  expect(text).toContain("3 notices");
  expect(view.container.querySelector('[aria-label="Unread"]')).not.toBeNull();
  // The spike's own usage view leads; billing stays one quiet step away.
  const links = [...view.container.querySelectorAll("a")];
  const usagePath = links[0]!.getAttribute("href")!;
  expect(usagePath).toStartWith(`/workspaces/${workspaceId}/organization?section=insights`);
  expect(links.map((link) => link.textContent)).toEqual(["See usage", "Manage billing"]);
  expect(links[1]!.getAttribute("href")).toBe(billing);
  await click(links[0]!);
  await click(links[1]!);
  const ids = group!.notices.map((notice) => notice.id);
  expect(opened).toEqual([
    [usagePath, ids],
    [billing, ids],
  ]);
  // The row itself opens what the first action opens.
  const open = view.container.querySelector<HTMLButtonElement>("[data-row-open]")!;
  expect(open.getAttribute("aria-label")).toBe("Spending is higher than usual. See usage");
  await actRun(() => open.click());
  expect(opened[2]).toEqual([usagePath, ids]);
  // Dismiss is always shown, not only on hover, and clears the whole group.
  const dismiss = view.container.querySelector<HTMLButtonElement>(
    '[aria-label="Dismiss: Spending is higher than usual"]',
  )!;
  expect(dismiss.className).not.toContain("opacity-0");
  await actRun(() => dismiss.click());
  expect(dismissed).toEqual([group!]);
  // A single notice shows no count; without a same-org destination the row
  // opens nothing but can still be dismissed.
  await view.rerender(
    <ul>
      <BillingInboxRow
        {...props}
        group={groupBillingNotices([spend(4, 10_000_000, "2026-11-25T08:00:00Z")])[0]!}
        workspaces={[]}
      />
    </ul>,
  );
  expect(view.container.textContent).not.toContain("notices");
  expect(view.container.querySelector("a")).toBeNull();
  await actRun(() => view.container.querySelector<HTMLButtonElement>("[data-row-open]")!.click());
  expect(opened.length).toBe(3);
  expect(view.container.querySelector('[aria-label^="Dismiss:"]')).not.toBeNull();
  await view.unmount();
});

test("a payment notice opens billing directly, and the section lists one row per group", async () => {
  const failed: BillingCreditNotification = {
    ...spend(5, 0, "2026-11-25T08:00:00Z"),
    kind: "topup_failed",
    eventType: "billing.credits.topup_failed",
    details: { availableBalanceMicros: 0 },
  };
  const view = await renderComponent(
    <BillingInboxSection
      groups={groupBillingNotices([
        failed,
        spend(6, 12_000_000, "2026-11-25T09:00:00Z"),
        spend(7, 13_000_000, "2026-11-25T10:00:00Z"),
      ])}
      workspaces={[{ id: workspaceId, accountId }]}
      onOpen={() => {}}
      onDismiss={() => {}}
    />,
  );
  const list = view.container.querySelector('ul[aria-label="Billing notifications"]')!;
  expect(list.querySelectorAll(":scope > li").length).toBe(2);
  const payment = [...list.querySelectorAll(":scope > li")].find((row) =>
    row.textContent?.includes("Credit top-up failed"),
  )!;
  const links = [...payment.querySelectorAll("a")];
  expect(links.map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
    ["Manage billing", billing],
  ]);
  await view.rerender(
    <BillingInboxSection
      groups={[]}
      workspaces={[{ id: workspaceId, accountId }]}
      onOpen={() => {}}
      onDismiss={() => {}}
    />,
  );
  expect(view.container.querySelector("ul")).toBeNull();
  await view.unmount();
});
