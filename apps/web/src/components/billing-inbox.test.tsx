import { expect, test } from "bun:test";
import type { BillingCreditNotification } from "@opengeni/sdk";
import {
  groupBillingNotices,
  type BillingNoticeGroup,
} from "@opengeni/react/app/lib/inbox-billing";
import { BillingInboxRow } from "./billing-inbox";
import { actRun, registerDom, renderComponent } from "../../../../packages/react/test/render-hook";

registerDom();
const accountId = "11111111-1111-4111-8111-111111111111";
const workspaceId = "22222222-2222-4222-8222-222222222222";
const spend = (id: number, micros: number, createdAt: string): BillingCreditNotification => ({
  id: `33333333-3333-4333-8333-${String(id).padStart(12, "0")}`,
  accountId,
  kind: "unusual_spend",
  eventType: "billing.credits.unusual_spend",
  details: { availableBalanceMicros: 0, lastHourSpendMicros: micros },
  createdAt,
  read: false,
  action: {
    label: "Manage billing",
    path: `/workspaces/${workspaceId}/organization?section=billing`,
  },
});

test("repeats are one compact row: the latest copy, a quiet count, no per-row button; the row opens billing and dismisses the group", async () => {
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
    dismissing: false,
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
  expect(text).toContain("3 alerts");
  expect(text).not.toContain("Manage billing");
  expect(view.container.querySelector("a")).toBeNull();
  expect(view.container.querySelector('[aria-label="Unread"]')).not.toBeNull();
  const open = view.container.querySelector<HTMLButtonElement>("[data-row-open]")!;
  expect(open.getAttribute("aria-label")).toBe("Spending is higher than usual. Open billing");
  await actRun(() => open.click());
  expect(opened).toEqual([
    [`/workspaces/${workspaceId}/organization?section=billing`, group!.notices.map((n) => n.id)],
  ]);
  const dismiss = view.container.querySelector<HTMLButtonElement>(
    '[aria-label="Dismiss: Spending is higher than usual"]',
  )!;
  await actRun(() => dismiss.click());
  expect(dismissed).toEqual([group!]);
  // A single notice shows no count; without a same-org destination the row opens nothing.
  await view.rerender(
    <ul>
      <BillingInboxRow
        {...props}
        group={groupBillingNotices([spend(4, 10_000_000, "2026-11-25T08:00:00Z")])[0]!}
        workspaces={[]}
      />
    </ul>,
  );
  expect(view.container.textContent).not.toContain("alerts");
  await actRun(() => view.container.querySelector<HTMLButtonElement>("[data-row-open]")!.click());
  expect(opened.length).toBe(1);
  await view.unmount();
});
