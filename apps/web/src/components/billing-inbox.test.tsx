import { expect, test } from "bun:test";
import type { BillingCreditNotification } from "@opengeni/sdk";
import { BillingInboxSection } from "./billing-inbox";
import { actRun, registerDom, renderComponent } from "../../../../packages/react/test/render-hook";

registerDom();
const accountId = "11111111-1111-4111-8111-111111111111";
const workspaceId = "22222222-2222-4222-8222-222222222222";
const notice: BillingCreditNotification = {
  id: "33333333-3333-4333-8333-333333333333",
  accountId,
  kind: "exhausted",
  eventType: "billing.credits.exhausted",
  details: { availableBalanceMicros: 0 },
  createdAt: "2026-11-03T08:00:00Z",
  read: false,
  action: {
    label: "Manage billing",
    path: `/workspaces/${workspaceId}/organization?section=billing`,
  },
};

test("a usage notice opens the usage view, keeps billing in its menu and acknowledges the read", async () => {
  const reads: string[] = [];
  const navigations: string[] = [];
  const props = {
    notifications: [notice],
    workspaces: [{ id: workspaceId, accountId }],
    markRead: async (item: BillingCreditNotification) => {
      reads.push(item.id);
    },
    onOpen: (path: string) => {
      navigations.push(path);
    },
  };
  const usage = `/workspaces/${workspaceId}/organization?section=insights&view=spend`;
  const view = await renderComponent(<BillingInboxSection {...props} />);
  expect(view.container.querySelector('[aria-label="Billing notifications"]')).not.toBeNull();
  expect(view.container.querySelectorAll("a").length).toBe(1);
  const action = view.container.querySelector("a")!;
  expect(action.textContent).toBe("See usage");
  expect(action.getAttribute("href")).toBe(usage);
  expect(view.container.querySelector('[aria-label="Unread billing notice"]')).not.toBeNull();
  expect(view.container.textContent).not.toContain("Open session");
  // Billing stays one step away, in the row's menu.
  expect(
    view.container.querySelector('[aria-label="More actions for General credits are used up"]'),
  ).not.toBeNull();
  await actRun(() =>
    action.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })),
  );
  expect(reads).toEqual([notice.id]);
  expect(navigations).toEqual([usage]);
  await view.rerender(
    <BillingInboxSection {...props} notifications={[{ ...notice, read: true }]} />,
  );
  expect(view.container.querySelector('[aria-label="Unread billing notice"]')).toBeNull();
  // Read usage notices keep the menu while it still holds Manage billing.
  expect(
    view.container.querySelector('[aria-label="More actions for General credits are used up"]'),
  ).not.toBeNull();
  // A payment notice opens billing directly.
  await view.rerender(
    <BillingInboxSection
      {...props}
      notifications={[
        { ...notice, kind: "topup_failed", eventType: "billing.credits.topup_failed", read: true },
      ]}
    />,
  );
  expect(view.container.querySelector("a")!.textContent).toBe("Manage billing");
  expect(view.container.querySelector("a")!.getAttribute("href")).toBe(notice.action.path);
  expect(view.container.querySelector('[aria-label^="More actions"]')).toBeNull();
  await view.rerender(<BillingInboxSection {...props} workspaces={[]} />);
  expect(view.container.querySelector("a")).toBeNull();
  await view.unmount();
});
