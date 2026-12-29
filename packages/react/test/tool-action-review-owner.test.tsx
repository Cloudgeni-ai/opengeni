import { afterEach, expect, test } from "bun:test";
import type { ToolActionReview } from "@opengeni/sdk";
import { flush, registerDom, renderComponent, type RenderedComponent } from "./render-hook";

registerDom();

// Radix picks its layout-effect implementation at import time: load after the DOM exists.
const { ToolActionReviewCard } = await import("../src/components/tool-action-review");
const { OpenGeniMessagesProvider } = await import("../src/messages/runtime");

let mounted: RenderedComponent | null = null;

afterEach(async () => {
  if (!mounted) return;
  const current = mounted;
  mounted = null;
  await current.unmount();
});

function review(overrides: Partial<ToolActionReview>): ToolActionReview {
  return {
    version: 1,
    id: "approval-1",
    actionDigest: "digest",
    revision: "revision-1",
    status: "pending",
    title: "Post a message to the channel",
    accountLabel: "alice@example.test",
    effects: [],
    samples: [],
    fields: [],
    moreFields: 0,
    reason: "This action asks first by default.",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    approveLabel: "Post",
    availableActions: ["approve", "reject"],
    detailsAvailable: true,
    ...overrides,
  } as ToolActionReview;
}

async function render(value: ToolActionReview): Promise<HTMLElement> {
  mounted = await renderComponent(
    <ToolActionReviewCard review={value} onApprove={() => undefined} onReject={() => undefined} />,
  );
  await flush();
  return mounted.container;
}

function buttons(container: HTMLElement): string[] {
  return [...container.querySelectorAll("button")].map((button) => button.textContent ?? "");
}

test("an action on another person's own account offers only Decline and says who approves", async () => {
  const container = await render(
    review({
      availableActions: ["reject"],
      approvedBy: "account_owner",
      accountOwnerLabel: "Alice Example",
    }),
  );
  expect(buttons(container).some((label) => label.includes("Post"))).toBe(false);
  expect(container.textContent).toContain("Only Alice Example can approve this");
  expect(container.textContent).not.toContain("couldn't be recovered");
});

test("without the owner's name it still says who approves", async () => {
  const container = await render(
    review({ availableActions: ["reject"], approvedBy: "account_owner" }),
  );
  expect(container.textContent).toContain("Only the person whose own account this runs on");
});

test("the account's owner keeps Approve", async () => {
  const container = await render(review({}));
  expect(buttons(container).some((label) => label.includes("Post"))).toBe(true);
  expect(container.textContent).not.toContain("can approve this");
});

test("the owner is told when an action in a shared chat waits for them", async () => {
  const container = await render(review({ approvedBy: "you" }));
  expect(buttons(container).some((label) => label.includes("Post"))).toBe(true);
  expect(container.textContent).toContain("only you can approve it");
});

/*
 * A current review may offer only Decline for the host's own reasons. That
 * says nothing about the action's age: the card says why only from what the
 * review states, its reason beside Decline, or a neutral line when it has none.
 */
test("a current review that offers only Decline keeps the host's reason alone, never calling it old", async () => {
  const container = await render(
    review({
      availableActions: ["reject"],
      consequence: "Everyone in the channel sees it.",
      reason: "Posts to this channel need a moderator.",
    }),
  );
  expect(buttons(container).some((label) => label.includes("Post"))).toBe(false);
  expect(buttons(container)).toContain("Decline");
  expect(container.textContent).toContain("Posts to this channel need a moderator.");
  expect(container.textContent).not.toContain("couldn't be recovered");
  expect(container.textContent).not.toContain("older");
  expect(container.textContent).not.toContain("can't be approved here");
});

test("a current review that offers only Decline and gives no reason gets a neutral line", async () => {
  const container = await render(review({ availableActions: ["reject"], reason: "" }));
  expect(container.textContent).toContain(
    "This action can't be approved here. You can decline it.",
  );
  expect(container.textContent).not.toContain("couldn't be recovered");
});

/*
 * A server review always carries a coded policy reason. It says why the action
 * asks first, not why it can't be approved, so the card adds the neutral line
 * and keeps the policy reason, in the host's words, beside Decline.
 */
test("a server review that offers only Decline keeps its coded policy reason and adds the neutral line", async () => {
  const container = await render(
    review({
      availableActions: ["reject"],
      reason: "This action asks first by default.",
      reasonCode: "asks_by_default",
    }),
  );
  expect(buttons(container).some((label) => label.includes("Post"))).toBe(false);
  expect(container.textContent).toContain(
    "This action can't be approved here. You can decline it.",
  );
  expect(container.textContent).toContain("This action asks first by default.");
  expect(container.textContent).not.toContain("couldn't be recovered");
});

test("a host's own words for a coded reason don't stand in for why it can't be approved", async () => {
  mounted = await renderComponent(
    <OpenGeniMessagesProvider
      messages={{ "toolActionReview.reason.asksBySetting": "Your settings ask first." }}
    >
      <ToolActionReviewCard
        review={review({
          availableActions: ["reject"],
          reason: "Your permission settings ask first for this action.",
          reasonCode: "asks_by_setting",
        })}
        onApprove={() => undefined}
        onReject={() => undefined}
      />
    </OpenGeniMessagesProvider>,
  );
  await flush();
  const text = mounted.container.textContent ?? "";
  expect(text).toContain("Your settings ask first.");
  expect(text).not.toContain("Your permission settings ask first for this action.");
  expect(text).toContain("This action can't be approved here. You can decline it.");
});

test("a host that passes no approve callback is not told the action is old", async () => {
  mounted = await renderComponent(
    <ToolActionReviewCard review={review({ reason: "" })} onReject={() => undefined} />,
  );
  await flush();
  const container = mounted.container;
  expect(buttons(container).some((label) => label.includes("Post"))).toBe(false);
  expect(container.textContent).toContain("can't be approved here");
  expect(container.textContent).not.toContain("couldn't be recovered");
});
