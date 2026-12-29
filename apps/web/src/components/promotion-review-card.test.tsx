import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { CardVerificationClient } from "@opengeni/react/app/lib/card-verification";
import { CREDIT_BALANCE_CHANGED } from "@opengeni/react/app/lib/credit-balance-events";

GlobalRegistrator.register();
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;
const { PromotionReviewNotice } = await import("./promotion-review-notice");
// The button loads lazily in the notice; have it ready.
await import("@opengeni/react/app/components/add-card-button");
afterAll(() => {
  GlobalRegistrator.unregister();
});

const accountId = "11111111-1111-4111-8111-111111111111";
type Status = { required: boolean; verified: boolean; canVerify: boolean };
let status: Status | Error;
const getBillingCardVerification = mock(async () => {
  if (status instanceof Error) throw status;
  return { accountId, card: null, ...status };
});
const client = { getBillingCardVerification } as unknown as CardVerificationClient;
beforeEach(() => {
  document.body.replaceChildren();
  getBillingCardVerification.mockClear();
  status = { required: true, verified: false, canVerify: true };
});

async function show(decision: "verification_required" | "held" = "verification_required") {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const render = async () =>
    await act(async () => {
      root.render(
        <PromotionReviewNotice
          decision={decision}
          accountId={accountId}
          supportEmail="support@example.test"
          client={client}
        />,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  await render();
  await render();
  return { host, close: async () => await act(async () => root.unmount()) };
}

test("the owner is told what happened and adds the card that lifts the hold", async () => {
  const { host, close } = await show();
  expect(host.textContent).toContain("Verify a card to use Free credit");
  expect(host.textContent).toContain("Free credit is on hold");
  expect(host.textContent).toContain("Nothing is charged");
  expect(host.textContent).toContain("Enter the number of the physical card");
  expect(host.querySelector("button")?.textContent).toContain("Add a card");
  expect(host.textContent).toContain("Request review");
  // Nothing about which check matched.
  expect(host.textContent).not.toMatch(/network|domain|repeated|suspect|address/iu);
  await close();
});

test("another member is told to ask the owner", async () => {
  status = { required: true, verified: false, canVerify: false };
  const { host, close } = await show();
  expect(host.textContent).toContain(
    "Ask the organization owner to add their credit or debit card",
  );
  expect(host.querySelector("button")).toBeNull();
  await close();
});

test("a verified card that did not lift the hold says why it may be and what to do, after reading the balance again", async () => {
  const changed = mock((_event: Event) => {});
  window.addEventListener(CREDIT_BALANCE_CHANGED, changed);
  status = { required: false, verified: true, canVerify: true };
  const { host, close } = await show();
  expect(changed).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("may already have used Free credit in another organization");
  expect(host.textContent).toContain("You can buy credit, or request a review");
  expect(host.querySelector("button")).toBeNull();
  window.removeEventListener(CREDIT_BALANCE_CHANGED, changed);
  await close();
});

test("an operator's hold, or an unreadable card status, points to support as before", async () => {
  for (const next of [
    { required: false, verified: false, canVerify: true },
    new Error("offline"),
  ]) {
    status = next;
    const { host, close } = await show();
    expect(host.textContent).toContain("Contact support to request a review");
    expect(host.querySelector("button")).toBeNull();
    await close();
  }
  getBillingCardVerification.mockClear();
  const held = await show("held");
  expect(held.host.textContent).toContain("Free credit restricted");
  // A hold no card lifts never asks for the card status.
  expect(getBillingCardVerification).not.toHaveBeenCalled();
  await held.close();
});
