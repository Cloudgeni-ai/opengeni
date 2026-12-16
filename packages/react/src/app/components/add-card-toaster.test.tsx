import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";

// The card confirmation's toast with the real Toaster: what stays on screen
// after Try again is pressed.
GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean | undefined }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => {
  mock.restore();
  GlobalRegistrator.unregister();
});

mock.module("../lib/navigation", () => ({
  usePage: () => ({ readQuery: () => new URLSearchParams(), replaceQuery: () => undefined }),
}));
const verifiedStatus = {
  accountId: "account-card",
  required: true,
  verified: true,
  canVerify: true,
  card: { brand: "visa", last4: "4242" },
};
const confirmBillingCardVerification = mock(async (_request: unknown) => verifiedStatus);
mock.module("../app-context", () => ({
  useAppContext: () => ({ client: { confirmBillingCardVerification }, workspaces: [] }),
}));

const { OpenGeniApiError } = await import("@opengeni/sdk");
const { createRoot } = await import("react-dom/client");
const { Toaster, toast } = await import("sonner");
const { CardRequiredGate } = await import("./add-card");
const { heldCardConfirmation, holdCardConfirmation } = await import("../lib/card-verification");

beforeEach(() => {
  document.body.replaceChildren();
  window.sessionStorage.clear();
  confirmBillingCardVerification.mockClear();
  toast.dismiss();
});

const settle = (ms: number) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
const tryAgain = () =>
  [...document.body.querySelectorAll("button")].find(
    (button) => button.textContent === "Try again",
  );

test("Try again stays until the checkout is answered, then the toast closes by itself", async () => {
  // A checkout whose confirmation got no definite answer before this load.
  holdCardConfirmation({
    accountId: "account-card",
    checkoutSessionId: "cs_test_kept",
    attempt: null,
  });
  confirmBillingCardVerification.mockImplementation(async () => {
    throw new OpenGeniApiError(500, "", { mutation: true });
  });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(
      <>
        {/* A short default lifetime, so "stays" and "closes by itself" show quickly. */}
        <Toaster duration={300} />
        <CardRequiredGate />
      </>,
    ),
  );
  await settle(50);
  expect(confirmBillingCardVerification).toHaveBeenCalledTimes(1);
  expect(tryAgain()).toBeDefined();
  // Left alone well past a toast's lifetime, it is still there: the checkout
  // is still kept, and this is the way to confirm it without a reload.
  await settle(1500);
  expect(tryAgain()).toBeDefined();
  expect(document.body.querySelector("[data-close-button]")).not.toBeNull();

  // Pressed, and the server fails again at once: longer than a dismissed
  // toast takes to leave, Try again is still there for the same checkout.
  await act(async () => tryAgain()!.click());
  await settle(600);
  expect(confirmBillingCardVerification).toHaveBeenCalledTimes(2);
  expect(heldCardConfirmation()?.checkoutSessionId).toBe("cs_test_kept");
  expect(tryAgain()).toBeDefined();
  expect(document.body.textContent).toContain("Couldn't verify the card");

  // The server answers: the same toast says so, with nothing left to retry.
  confirmBillingCardVerification.mockImplementation(async () => verifiedStatus);
  await act(async () => tryAgain()!.click());
  await settle(100);
  expect(document.body.textContent).toContain("Card added");
  expect(confirmBillingCardVerification.mock.calls).toEqual([
    [{ accountId: "account-card", checkoutSessionId: "cs_test_kept" }],
    [{ accountId: "account-card", checkoutSessionId: "cs_test_kept" }],
    [{ accountId: "account-card", checkoutSessionId: "cs_test_kept" }],
  ]);
  expect(heldCardConfirmation()).toBeNull();
  expect(document.body.textContent).not.toContain("Couldn't verify the card");
  expect(tryAgain()).toBeUndefined();
  // The answer closes by itself, like any other toast.
  await settle(1500);
  expect(document.body.textContent).not.toContain("Card added");
  await act(async () => root.unmount());
}, 30_000);
