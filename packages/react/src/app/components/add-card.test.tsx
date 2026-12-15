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
/** The action the newest error toast offered, if any, and that toast's id. */
let offered: { label: string; onClick: (event: Event) => void } | undefined;
let offeredId: string | undefined;
/** What the newest success toast says under its title. */
let said: string | undefined;
mock.module("../lib/toast", () => ({
  toast: {
    success: (title: string, options?: { description?: string }) => {
      toasts.push(`success: ${title}`);
      said = options?.description;
    },
    error: (
      title: string,
      options?: { id?: string; action?: { label: string; onClick: (event: Event) => void } },
    ) => {
      toasts.push(`error: ${title}`);
      offered = options?.action;
      offeredId = options?.id;
    },
    loading: () => undefined,
    dismiss: () => undefined,
  },
}));

// The page the gate reads its return from, and what it writes back.
let address = new URLSearchParams();
const replaced: string[] = [];
mock.module("../lib/navigation", () => ({
  usePage: () => ({
    href: () => window.location.href,
    origin: () => window.location.origin,
    assign: (url: string) => window.location.assign(url),
    opensBeside: false,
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
const appClient = {
  confirmBillingCardVerification,
  getBillingCardVerification: async () => ({
    accountId: "account-card",
    required: true,
    verified: false,
    canVerify: true,
    card: null,
  }),
  createBillingCardVerificationSession: async (_request: { successUrl: string }) => ({
    url: "https://checkout.stripe.test/c/pay",
  }),
};
mock.module("../app-context", () => ({
  useAppContext: () => ({ client: appClient, workspaces: [] }),
}));

const { createRoot } = await import("react-dom/client");
const { CardRequiredGate } = await import("./add-card");
const { OpenGeniApiError } = await import("@opengeni/sdk");
const {
  CARD_REQUIRED_EVENT,
  CARD_VERIFIED_EVENT,
  heldCardConfirmation,
  rememberCardVerificationReturn,
  rememberedCardVerificationReturn,
  startCardVerification,
  takeCardContinue,
} = await import("../lib/card-verification");

const chat = "33333333-3333-4333-8333-333333333333";
/** Add a card pressed in a chat; resolves the query that checkout returns with. */
async function pressInChat(outcome: "success" | "cancelled"): Promise<URLSearchParams> {
  let returns = { successUrl: "", cancelUrl: "" };
  await startCardVerification(
    {
      createBillingCardVerificationSession: async (request: typeof returns) => {
        returns = request;
        return { url: "https://checkout.stripe.test/c/pay" };
      },
    } as never,
    "account-card",
    { continues: { sessionId: chat, by: "retry" } },
  );
  const url = outcome === "success" ? returns.successUrl : returns.cancelUrl;
  return new URL(url.replace("{CHECKOUT_SESSION_ID}", "cs_test_chat")).searchParams;
}

beforeEach(() => {
  document.body.replaceChildren();
  toasts.length = 0;
  offered = undefined;
  offeredId = undefined;
  replaced.length = 0;
  address = new URLSearchParams();
  confirmBillingCardVerification.mockClear();
  window.sessionStorage.clear();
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
  // No press on this page started it (an agent's card page, or a chat
  // embedded elsewhere): the person is told where to continue.
  expect(said).toBe("Go back to the chat you came from and send a message to continue.");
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

test("the chat that asked for the card continues only after its own checkout returns verified", async () => {
  address = await pressInChat("success");
  // Not before the return is confirmed.
  expect(takeCardContinue(chat)).toBeNull();
  address = await pressInChat("success");
  const attempt = address.get("cardAttempt");
  await mountGate();
  expect(replaced).toEqual([""]);
  expect(takeCardContinue(chat)).toBe(attempt);
  // Once.
  expect(takeCardContinue(chat)).toBeNull();
});

test("a cancelled or unverified return leaves the chat as it is", async () => {
  address = await pressInChat("cancelled");
  await mountGate();
  expect(window.sessionStorage.length).toBe(0);
  expect(takeCardContinue(chat)).toBeNull();

  address = await pressInChat("success");
  confirmBillingCardVerification.mockImplementationOnce(async () => {
    throw new OpenGeniApiError(
      422,
      JSON.stringify({ error: { code: "invalid_request", message: "Card refused" } }),
      { mutation: true },
    );
  });
  await mountGate();
  expect(toasts).toEqual(["error: Couldn't verify the card"]);
  // The server refused it: nothing is kept to try again.
  expect(offered).toBeUndefined();
  expect(heldCardConfirmation()).toBeNull();
  expect(takeCardContinue(chat)).toBeNull();
});

test("a confirmation that never reached the server is kept, and the next load confirms it", async () => {
  address = await pressInChat("success");
  const attempt = address.get("cardAttempt");
  confirmBillingCardVerification.mockImplementationOnce(async () => {
    throw new Error("Failed to fetch");
  });
  await mountGate();
  expect(toasts).toEqual(["error: Couldn't verify the card"]);
  expect(offered?.label).toBe("Try again");
  // The address no longer names the return, and the chat is not forgotten.
  expect(replaced).toEqual([""]);
  expect(takeCardContinue(chat)).toBeNull();

  // The page loads again: the same checkout is confirmed, and the chat continues.
  const verified = await mountGate();
  expect(confirmBillingCardVerification.mock.calls).toEqual([
    [{ accountId: "account-card", checkoutSessionId: "cs_test_chat" }],
    [{ accountId: "account-card", checkoutSessionId: "cs_test_chat" }],
  ]);
  expect(verified).toHaveBeenCalledTimes(1);
  expect(heldCardConfirmation()).toBeNull();
  expect(takeCardContinue(chat)).toBe(attempt);

  // Nothing is left for a later load.
  await mountGate();
  expect(confirmBillingCardVerification).toHaveBeenCalledTimes(2);
});

test("a rejected card is final, and a server failure keeps the checkout with Try again on every load", async () => {
  // 409: the route's answer for a card Stripe does not confirm or that is not accepted.
  address = await pressInChat("success");
  confirmBillingCardVerification.mockImplementationOnce(async () => {
    throw new OpenGeniApiError(
      409,
      JSON.stringify({ error: { code: "conflict", message: "Try another card." } }),
      { mutation: true },
    );
  });
  await mountGate();
  expect(offered).toBeUndefined();
  expect(heldCardConfirmation()).toBeNull();

  // 500: the route's answer when Stripe or the database failed.
  address = await pressInChat("success");
  const attempt = address.get("cardAttempt");
  confirmBillingCardVerification.mockImplementation(async () => {
    throw new OpenGeniApiError(500, "", { mutation: true });
  });
  toasts.length = 0;
  try {
    await mountGate();
    expect(toasts).toEqual(["error: Couldn't verify the card"]);
    expect(offered?.label).toBe("Try again");
    expect(heldCardConfirmation()?.checkoutSessionId).toBe("cs_test_chat");
    const firstId = offeredId;
    // The next load tries again by itself. Still failing: Try again is
    // offered for the same checkout, in the same toast.
    offered = undefined;
    await mountGate();
    expect(confirmBillingCardVerification).toHaveBeenCalledTimes(3);
    expect(toasts).toEqual(["error: Couldn't verify the card", "error: Couldn't verify the card"]);
    expect(offered).toMatchObject({ label: "Try again" });
    expect(offeredId).toBe("card-confirm:cs_test_chat");
    expect(offeredId).toBe(firstId);
    expect(heldCardConfirmation()?.attempt).toBe(attempt);
    // Try again from that load confirms the same checkout, not a new one.
    await act(async () => {
      offered!.onClick(new Event("click", { cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(confirmBillingCardVerification.mock.calls.at(-1)).toEqual([
      { accountId: "account-card", checkoutSessionId: "cs_test_chat" },
    ]);
    toasts.length = 1;
  } finally {
    confirmBillingCardVerification.mockImplementation(async () => ({
      accountId: "account-card",
      required: true,
      verified: true,
      canVerify: true,
      card: { brand: "visa", last4: "4242" },
    }));
  }
  await mountGate();
  expect(toasts).toEqual(["error: Couldn't verify the card", "success: Card added"]);
  expect(takeCardContinue(chat)).toBe(attempt);
});

test("Try again confirms the same checkout without another one", async () => {
  address = await pressInChat("success");
  const attempt = address.get("cardAttempt");
  confirmBillingCardVerification.mockImplementationOnce(async () => {
    throw new OpenGeniApiError(503, "", { mutation: true });
  });
  await mountGate();
  expect(offered?.label).toBe("Try again");
  await act(async () => {
    offered!.onClick(new Event("click", { cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  expect(confirmBillingCardVerification).toHaveBeenCalledTimes(2);
  expect(toasts).toEqual(["error: Couldn't verify the card", "success: Card added"]);
  expect(takeCardContinue(chat)).toBe(attempt);
});

test("a return from another checkout does not continue the chat", async () => {
  await pressInChat("success");
  // Billing's own return: no press named, or another one.
  address = new URLSearchParams(
    "cardVerification=success&cardAccount=account-card&cardSession=cs_test_3&cardAttempt=44444444-4444-4444-8444-444444444444",
  );
  await mountGate();
  expect(toasts).toEqual(["success: Card added"]);
  // A press on a page named this return: nothing more to say.
  expect(said).toBeUndefined();
  expect(takeCardContinue(chat)).toBeNull();
});

test("a card added from the dialog a refused chat opened continues that chat", async () => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () => root.render(<CardRequiredGate />));
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent(CARD_REQUIRED_EVENT, {
        detail: { workspaceId: "workspace-card", accountId: "account-card", sessionId: chat },
      }),
    );
  });
  // The dialog loads on demand, then reads whether this person may add a card.
  const addCard = () =>
    [...document.body.querySelectorAll("button")].find(
      (candidate) => candidate.textContent === "Add a card" && !candidate.disabled,
    );
  for (let waited = 0; waited < 100 && !addCard(); waited += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
  const button = addCard();
  expect(button).toBeDefined();
  await act(async () => {
    button!.click();
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  const kept = JSON.parse(window.sessionStorage.getItem("opengeni:card-continue") ?? "null");
  expect(kept).toMatchObject({ sessionId: chat, confirmed: false, by: "retry" });
  await act(async () => root.unmount());
});

test("the launch leaf reads the same key the contract names", async () => {
  const { CARD_RETURN_OUTCOME_KEY } = await import("../lib/card-verification-return");
  const { CARD_VERIFICATION_RETURN_QUERY } = await import("@opengeni/contracts");
  expect(CARD_RETURN_OUTCOME_KEY).toBe(CARD_VERIFICATION_RETURN_QUERY.outcome);
});
