import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean | undefined }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => {
  mock.restore();
  GlobalRegistrator.unregister();
});

const toasts: string[] = [];
mock.module("../lib/toast", () => ({
  toast: {
    success: (title: string) => void toasts.push(`success: ${title}`),
    error: (title: string) => void toasts.push(`error: ${title}`),
  },
}));

// The page the gate reads its return from, and what it writes back.
let address = new URLSearchParams();
const replaced: string[] = [];
mock.module("../lib/navigation", () => ({
  usePage: () => ({
    readQuery: () => new URLSearchParams(address),
    replaceQuery: (query: URLSearchParams) => {
      address = new URLSearchParams(query);
      replaced.push(query.toString());
    },
  }),
}));

const confirmBillingCardVerification = mock(
  async (_request: { accountId: string; checkoutSessionId: string }) => ({
    accountId: "account-card",
    required: true,
    verified: true,
    canVerify: true,
    card: { brand: "visa", last4: "4242" },
  }),
);
mock.module("../app-context", () => ({
  useAppContext: () => ({ client: { confirmBillingCardVerification }, workspaces: [] }),
}));

const { createRoot } = await import("react-dom/client");
const { CardRequiredGate } = await import("./add-card");
const { CARD_VERIFIED_EVENT, rememberCardVerificationReturn, rememberedCardVerificationReturn } =
  await import("../lib/card-verification");

beforeEach(() => {
  document.body.replaceChildren();
  toasts.length = 0;
  replaced.length = 0;
  address = new URLSearchParams();
  confirmBillingCardVerification.mockClear();
  rememberCardVerificationReturn("");
});

async function mountGate() {
  const verified = mock(() => undefined);
  window.addEventListener(CARD_VERIFIED_EVENT, verified);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () => root.render(<CardRequiredGate />));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  window.removeEventListener(CARD_VERIFIED_EVENT, verified);
  await act(async () => root.unmount());
  return verified;
}

test("checkout returning to the page it started from confirms the card and drops its keys", async () => {
  address = new URLSearchParams(
    "draft=1&cardVerification=success&cardAccount=account-card&cardSession=cs_test_1",
  );
  const verified = await mountGate();
  expect(confirmBillingCardVerification.mock.calls).toEqual([
    [{ accountId: "account-card", checkoutSessionId: "cs_test_1" }],
  ]);
  expect(replaced).toEqual(["draft=1"]);
  expect(toasts).toEqual(["success: Card added"]);
  expect(verified).toHaveBeenCalledTimes(1);
});

test("a return to /billing, whose redirect dropped the keys before the app was ready, is still confirmed", async () => {
  rememberCardVerificationReturn(
    "?cardVerification=success&cardAccount=account-card&cardSession=cs_test_2",
  );
  // The redirect already replaced the address with the Billing page's own query.
  address = new URLSearchParams("section=billing");
  const verified = await mountGate();
  expect(confirmBillingCardVerification.mock.calls).toEqual([
    [{ accountId: "account-card", checkoutSessionId: "cs_test_2" }],
  ]);
  // The page's own query is left alone, and the return is confirmed once.
  expect(replaced).toEqual([]);
  expect(rememberedCardVerificationReturn()).toBeNull();
  expect(toasts).toEqual(["success: Card added"]);
  expect(verified).toHaveBeenCalledTimes(1);
});

test("a cancelled checkout confirms nothing", async () => {
  address = new URLSearchParams("cardVerification=cancelled&cardAccount=account-card");
  await mountGate();
  expect(confirmBillingCardVerification).not.toHaveBeenCalled();
  expect(replaced).toEqual([""]);
  expect(toasts).toEqual([]);
});

test("a page opened without a return confirms nothing", async () => {
  address = new URLSearchParams("section=billing");
  await mountGate();
  expect(confirmBillingCardVerification).not.toHaveBeenCalled();
  expect(replaced).toEqual([]);
});
