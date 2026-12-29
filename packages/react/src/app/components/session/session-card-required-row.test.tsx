import { afterAll, beforeEach, expect, jest, mock, spyOn, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import { createRoot } from "react-dom/client";

import { OpenGeniApiError } from "@opengeni/sdk";

import {
  CARD_STATUS_FRESH_MS,
  CARD_VERIFIED_EVENT,
  pendingCardContinue,
  settleCardContinue,
  startCardVerification,
} from "../../lib/card-verification";
import { browserPage, pageBesideAt, ScopedPage } from "../../lib/navigation";
import { BESIDE_CHECKOUT_WAIT_MS } from "../add-card-button";
import { CardVerificationRow } from "../card-verification-row";
import type { ChatSendContext } from "../capabilities/session-github-repositories";

GlobalRegistrator.register({ url: "https://app.opengeni.test/workspaces/w/sessions/s" });
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;
const { CARD_ADDED_MESSAGE, SessionCardContinue, SessionCardRequiredRow } =
  await import("./session-card-required-row");
afterAll(() => {
  GlobalRegistrator.unregister();
});

const accountId = "11111111-1111-4111-8111-111111111111";
const workspaceId = "22222222-2222-4222-8222-222222222222";
const sessionId = "33333333-3333-4333-8333-333333333333";
type Status = {
  accountId: string;
  required: boolean;
  verified: boolean;
  canVerify: boolean;
  card: null;
  ownCardMissing?: boolean;
};
let status: Status = { accountId, required: true, verified: false, canVerify: true, card: null };
const getBillingCardVerification = mock(async () => status);
const createBillingCardVerificationSession = mock(
  async (_request: { idempotencyKey: string; successUrl: string; cancelUrl: string }) => ({
    url: "https://checkout.stripe.test/c/pay",
  }),
);
const sendMessage = mock(async (..._request: unknown[]) => ({}));
const client = {
  getBillingCardVerification,
  createBillingCardVerificationSession,
  sendMessage,
} as unknown as Parameters<typeof SessionCardRequiredRow>[0]["client"] &
  Parameters<typeof SessionCardContinue>[0]["client"];
let chat: ChatSendContext = { blocked: null, awaitingHuman: false, extras: { model: "m" } };

beforeEach(() => {
  document.body.replaceChildren();
  window.sessionStorage.clear();
  getBillingCardVerification.mockClear();
  createBillingCardVerificationSession.mockClear();
  createBillingCardVerificationSession.mockImplementation(async () => ({
    url: "https://checkout.stripe.test/c/pay",
  }));
  sendMessage.mockClear();
  sendMessage.mockImplementation(async () => ({}));
  status = { accountId, required: true, verified: false, canVerify: true, card: null };
  chat = { blocked: null, awaitingHuman: false, extras: { model: "m" } };
});

/**
 * A chat as its page shows it: the pane's continue step, and the refused
 * step's row unless the page left that step out (`steps: 0`, as a chat opened
 * again after its turn settled does).
 */
async function render(canMessage = true, steps = 1) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <>
        {Array.from({ length: steps }, (_, step) => (
          <SessionCardRequiredRow
            key={step}
            client={client}
            accountId={accountId}
            sessionId={sessionId}
          />
        ))}
        <SessionCardContinue
          client={client}
          workspaceId={workspaceId}
          sessionId={sessionId}
          canMessage={canMessage}
          sendContext={() => chat}
        />
      </>,
    );
  });
  return { host, root };
}

/** The press a chat started, as the return address names it. */
function pressed(): string {
  const [request] = createBillingCardVerificationSession.mock.calls.at(-1)!;
  return new URL(request.successUrl.replace("{CHECKOUT_SESSION_ID}", "cs_x")).searchParams.get(
    "cardAttempt",
  )!;
}

/** Add a card pressed in a chat; `verified` says how that checkout returned. */
async function chatCheckout(chatSessionId: string, verified: boolean | null): Promise<string> {
  await startCardVerification(client!, accountId, {
    continues: { sessionId: chatSessionId, by: "message" },
  });
  const attempt = pressed();
  if (verified !== null) settleCardContinue(attempt, verified);
  return attempt;
}

test("a refused step shows Add a card first, and names the press in its return address", async () => {
  const { host, root } = await render();
  expect(host.textContent).toContain("Add a card to continue");
  expect(host.textContent).toContain("You won't be charged.");
  const button = host.querySelector("button");
  expect(button?.textContent).toContain("Add a card");
  await act(async () => button?.click());
  expect(createBillingCardVerificationSession).toHaveBeenCalledTimes(1);
  const [request] = createBillingCardVerificationSession.mock.calls[0]!;
  expect(request.idempotencyKey).toBe(pressed());
  expect(request.cancelUrl).toContain(`cardAttempt=${pressed()}`);
  // Nothing is sent until that checkout returns verified.
  expect(sendMessage).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});

test("back from adding the card, it is verified and the chat continues by itself, once", async () => {
  const attempt = await chatCheckout(sessionId, null);
  const { host, root } = await render();
  expect(host.textContent).toContain("Add a card to continue");
  status = { ...status, verified: true };
  await act(async () => {
    settleCardContinue(attempt, true);
    window.dispatchEvent(new Event(CARD_VERIFIED_EVENT));
  });
  expect(host.textContent).toContain("Card added");
  expect(host.querySelector("button")).toBeNull();
  expect(sendMessage.mock.calls).toEqual([
    [workspaceId, sessionId, { text: CARD_ADDED_MESSAGE, model: "m", clientEventId: attempt }],
  ]);
  await act(async () => root.unmount());
  // Opening the chat again sends nothing more.
  const again = await render();
  expect(again.host.textContent).toContain("Card added");
  expect(sendMessage).toHaveBeenCalledTimes(1);
  await act(async () => again.root.unmount());
});

test("a status that already read verified still continues when the return is confirmed", async () => {
  // The webhook recorded the card before this page confirmed the return.
  const attempt = await chatCheckout(sessionId, null);
  status = { ...status, verified: true };
  const { root } = await render();
  expect(sendMessage).not.toHaveBeenCalled();
  await act(async () => {
    settleCardContinue(attempt, true);
    window.dispatchEvent(new Event(CARD_VERIFIED_EVENT));
  });
  expect(sendMessage).toHaveBeenCalledTimes(1);
  await act(async () => root.unmount());
});

test("a status read that fails after the verified return still continues the chat", async () => {
  const { host, root } = await render();
  expect(host.textContent).toContain("Add a card to continue");
  const attempt = await chatCheckout(sessionId, true);
  // The read the verified return starts fails; this chat's own return is enough.
  getBillingCardVerification.mockImplementation(async () => {
    throw new Error("offline");
  });
  try {
    await act(async () => window.dispatchEvent(new Event(CARD_VERIFIED_EVENT)));
    expect(host.textContent).toContain("Card added");
    expect(host.textContent).not.toContain("Add a card to continue");
    expect(sendMessage.mock.calls).toEqual([
      [workspaceId, sessionId, { text: CARD_ADDED_MESSAGE, model: "m", clientEventId: attempt }],
    ]);
  } finally {
    getBillingCardVerification.mockImplementation(async () => status);
  }
  await act(async () => root.unmount());
});

test("a failed status read with another chat's verified return leaves this chat as it is", async () => {
  const { host, root } = await render();
  await chatCheckout("44444444-4444-4444-8444-444444444444", true);
  getBillingCardVerification.mockImplementation(async () => {
    throw new Error("offline");
  });
  try {
    await act(async () => window.dispatchEvent(new Event(CARD_VERIFIED_EVENT)));
    expect(host.textContent).toContain("Add a card to continue");
    expect(sendMessage).not.toHaveBeenCalled();
  } finally {
    getBillingCardVerification.mockImplementation(async () => status);
  }
  await act(async () => root.unmount());
});

test("a checkout the failed turn's banner started is never answered with a message", async () => {
  await startCardVerification(client!, accountId, {
    continues: { sessionId, by: "retry", failureEventId: "event-failed" },
  });
  settleCardContinue(pressed(), true);
  // Even with the status read failing, the row knows the card is there.
  getBillingCardVerification.mockImplementation(async () => {
    throw new Error("offline");
  });
  try {
    const { host, root } = await render();
    await act(async () => window.dispatchEvent(new Event(CARD_VERIFIED_EVENT)));
    expect(host.textContent).toContain("Card added");
    expect(host.querySelector("button")).toBeNull();
    expect(sendMessage).not.toHaveBeenCalled();
    // The banner's retry is still its own to take.
    expect(window.sessionStorage.getItem("opengeni:card-continue")).toContain('"taken":false');
    await act(async () => root.unmount());
  } finally {
    getBillingCardVerification.mockImplementation(async () => status);
  }
});

test("a cancelled checkout never continues the chat, even once the card is verified elsewhere", async () => {
  await chatCheckout(sessionId, false);
  // The owner then verifies the card from Billing, in the same tab.
  await startCardVerification(client!, accountId);
  status = { ...status, verified: true };
  const { host, root } = await render();
  await act(async () => {
    settleCardContinue(pressed(), true);
    window.dispatchEvent(new Event(CARD_VERIFIED_EVENT));
  });
  expect(host.textContent).toContain("Card added");
  expect(sendMessage).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});

test("a checkout left open is forgotten by a later one started elsewhere", async () => {
  // Add a card pressed in the chat, never returned; then Billing's own checkout.
  await chatCheckout(sessionId, null);
  await startCardVerification(client!, accountId);
  settleCardContinue(pressed(), true);
  status = { ...status, verified: true };
  const { root } = await render();
  expect(sendMessage).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});

test("a checkout that could not start leaves nothing to continue", async () => {
  createBillingCardVerificationSession.mockImplementationOnce(async () => {
    throw new Error("offline");
  });
  await startCardVerification(client!, accountId, {
    continues: { sessionId, by: "message" },
  }).catch(() => undefined);
  expect(window.sessionStorage.length).toBe(0);
});

test("a card verified for another chat leaves this chat as it is", async () => {
  await chatCheckout("44444444-4444-4444-8444-444444444444", true);
  status = { ...status, verified: true };
  const { host, root } = await render();
  expect(host.textContent).toContain("Card added");
  expect(sendMessage).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});

test("a chat waiting on the person's answer offers Continue instead of sending", async () => {
  await chatCheckout(sessionId, true);
  chat = { ...chat, awaitingHuman: true };
  status = { ...status, verified: true };
  const { host, root } = await render();
  expect(sendMessage).not.toHaveBeenCalled();
  const button = host.querySelector("button");
  expect(button?.textContent).toBe("Continue");
  chat = { ...chat, awaitingHuman: false };
  await act(async () => button?.click());
  expect(sendMessage).toHaveBeenCalledTimes(1);
  expect(host.querySelector("button")).toBeNull();
  await act(async () => root.unmount());
});

test("an unclear send failure offers Continue, which repeats the same request", async () => {
  const attempt = await chatCheckout(sessionId, true);
  sendMessage.mockImplementationOnce(async () => {
    throw new Error("offline");
  });
  status = { ...status, verified: true };
  const { host, root } = await render();
  expect(sendMessage).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("Couldn't continue.");
  // What a Send would carry has changed since; the retry does not.
  chat = { ...chat, extras: { model: "other" } };
  const button = host.querySelector("button");
  expect(button?.textContent).toBe("Continue");
  await act(async () => button?.click());
  const sent = { text: CARD_ADDED_MESSAGE, model: "m", clientEventId: attempt };
  expect(sendMessage.mock.calls).toEqual([
    [workspaceId, sessionId, sent],
    [workspaceId, sessionId, sent],
  ]);
  await act(async () => root.unmount());
});

test("a reload after an unclear send failure offers Continue with the same request", async () => {
  const attempt = await chatCheckout(sessionId, true);
  sendMessage.mockImplementationOnce(async () => {
    throw new Error("offline");
  });
  status = { ...status, verified: true };
  const first = await render();
  expect(sendMessage).toHaveBeenCalledTimes(1);
  await act(async () => first.root.unmount());
  document.body.replaceChildren();

  // The page loads again: nothing is sent by itself, and Continue is there.
  chat = { ...chat, extras: { model: "other" } };
  const { host, root } = await render();
  expect(sendMessage).toHaveBeenCalledTimes(1);
  const button = host.querySelector("button");
  expect(button?.textContent).toBe("Continue");
  await act(async () => button?.click());
  const sent = { text: CARD_ADDED_MESSAGE, model: "m", clientEventId: attempt };
  expect(sendMessage.mock.calls).toEqual([
    [workspaceId, sessionId, sent],
    [workspaceId, sessionId, sent],
  ]);
  expect(host.querySelector("button")).toBeNull();
  await act(async () => root.unmount());
  document.body.replaceChildren();

  // The server took it: another load has nothing left to continue.
  const after = await render();
  expect(sendMessage).toHaveBeenCalledTimes(2);
  expect(after.host.querySelector("button")).toBeNull();
  await act(async () => after.root.unmount());
});

test("another checkout, or any wait, never erases a continuation that was already tried", async () => {
  const attempt = await chatCheckout(sessionId, true);
  sendMessage.mockImplementationOnce(async () => {
    throw new Error("offline");
  });
  status = { ...status, verified: true };
  const first = await render();
  await act(async () => first.root.unmount());
  document.body.replaceChildren();

  // Billing's Add a card, then another chat's, one of which could not start.
  await startCardVerification(client!, accountId);
  createBillingCardVerificationSession.mockImplementationOnce(async () => {
    throw new Error("no checkout");
  });
  await startCardVerification(client!, accountId, {
    continues: { sessionId: "44444444-4444-4444-8444-444444444444", by: "message" },
  }).catch(() => undefined);
  await chatCheckout("44444444-4444-4444-8444-444444444444", true);

  const { host, root } = await render();
  expect(sendMessage).toHaveBeenCalledTimes(1);
  const button = host.querySelector("button");
  expect(button?.textContent).toBe("Continue");
  await act(async () => button?.click());
  expect(sendMessage.mock.calls.at(-1)).toEqual([
    workspaceId,
    sessionId,
    { text: CARD_ADDED_MESSAGE, model: "m", clientEventId: attempt },
  ]);
  // The other chat's own checkout is still its own to continue.
  expect(window.sessionStorage.getItem("opengeni:card-continue")).toContain(
    "44444444-4444-4444-8444-444444444444",
  );
  await act(async () => root.unmount());
});

test("a verified checkout nobody acted on lapses after half an hour", async () => {
  await chatCheckout(sessionId, true);
  const kept = JSON.parse(window.sessionStorage.getItem("opengeni:card-continue")!);
  window.sessionStorage.setItem(
    "opengeni:card-continue",
    JSON.stringify({ ...kept, at: kept.at - 31 * 60_000 }),
  );
  status = { ...status, verified: true };
  const { host, root } = await render();
  expect(sendMessage).not.toHaveBeenCalled();
  expect(host.querySelector("button")).toBeNull();
  await act(async () => root.unmount());
});

test("a reload after a refused send offers Continue, built anew under the same id", async () => {
  const attempt = await chatCheckout(sessionId, true);
  sendMessage.mockImplementationOnce(async () => {
    throw new OpenGeniApiError(
      409,
      JSON.stringify({ error: { code: "conflict", message: "Stale" } }),
      { mutation: true },
    );
  });
  status = { ...status, verified: true };
  const first = await render();
  await act(async () => first.root.unmount());
  document.body.replaceChildren();
  chat = { ...chat, extras: { model: "other" } };
  const { host, root } = await render();
  expect(sendMessage).toHaveBeenCalledTimes(1);
  await act(async () => host.querySelector("button")?.click());
  expect(sendMessage.mock.calls.at(-1)).toEqual([
    workspaceId,
    sessionId,
    { text: CARD_ADDED_MESSAGE, model: "other", clientEventId: attempt },
  ]);
  await act(async () => root.unmount());
});

test("two refused steps in one chat continue it once", async () => {
  await chatCheckout(sessionId, true);
  sendMessage.mockImplementationOnce(async () => {
    throw new Error("offline");
  });
  status = { ...status, verified: true };
  const { host, root } = await render(true, 2);
  expect(sendMessage).toHaveBeenCalledTimes(1);
  expect(host.querySelectorAll("[data-og-card-required='done']")).toHaveLength(2);
  expect([...host.querySelectorAll("button")].map((button) => button.textContent)).toEqual([
    "Continue",
  ]);
  await act(async () => root.unmount());
});

test("ten refused steps read the organization's card status once, and once more when a card is verified", async () => {
  const { host, root } = await render(true, 10);
  // Ten rows, each with its own Add a card button: one read between them.
  expect(host.querySelectorAll("[data-og-card-required='needed']")).toHaveLength(10);
  expect(getBillingCardVerification).toHaveBeenCalledTimes(1);
  expect([...host.querySelectorAll("button")].every((button) => !button.disabled)).toBe(true);
  status = { ...status, verified: true };
  await act(async () => {
    window.dispatchEvent(new Event(CARD_VERIFIED_EVENT));
  });
  expect(getBillingCardVerification).toHaveBeenCalledTimes(2);
  expect(host.querySelectorAll("[data-og-card-required='done']")).toHaveLength(10);
  await act(async () => root.unmount());
  // Nothing shows the status any more: the next chat to show it reads it anew.
  const again = await render();
  expect(getBillingCardVerification).toHaveBeenCalledTimes(3);
  await act(async () => again.root.unmount());
});

test("a chat opened beside one that shows an old status reads it again, once", async () => {
  const now = spyOn(Date, "now");
  const start = 1_800_000_000_000;
  now.mockImplementation(() => start);
  try {
    // A chat with a refused step stays open (a side pane).
    const beside = await render();
    expect(getBillingCardVerification).toHaveBeenCalledTimes(1);
    // Another chat opened right away takes the answer as it is.
    const soon = await render(true, 10);
    expect(getBillingCardVerification).toHaveBeenCalledTimes(1);
    await act(async () => soon.root.unmount());
    // Later the card is verified where this page does not hear of it (another
    // tab), and another chat with ten refused steps is opened.
    now.mockImplementation(() => start + CARD_STATUS_FRESH_MS);
    status = { ...status, verified: true };
    const opened = await render(true, 10);
    expect(getBillingCardVerification).toHaveBeenCalledTimes(2);
    expect(opened.host.querySelectorAll("[data-og-card-required='done']")).toHaveLength(10);
    expect(beside.host.querySelectorAll("[data-og-card-required='done']")).toHaveLength(1);
    await act(async () => opened.root.unmount());
    await act(async () => beside.root.unmount());
  } finally {
    now.mockRestore();
  }
});

test("coming back to the page reads an old status again, once", async () => {
  const now = spyOn(Date, "now");
  const start = 1_800_000_000_000;
  now.mockImplementation(() => start);
  try {
    const { host, root } = await render(true, 10);
    expect(getBillingCardVerification).toHaveBeenCalledTimes(1);
    // Back at once: the answer is still current.
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(getBillingCardVerification).toHaveBeenCalledTimes(1);
    // Back after verifying the card in another tab.
    now.mockImplementation(() => start + CARD_STATUS_FRESH_MS);
    status = { ...status, verified: true };
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(getBillingCardVerification).toHaveBeenCalledTimes(2);
    expect(host.querySelectorAll("[data-og-card-required='done']")).toHaveLength(10);
    await act(async () => root.unmount());
  } finally {
    now.mockRestore();
  }
});

test("of two Add a card presses still waiting, only the later one opens its checkout", async () => {
  const opened = spyOn(window.location, "assign").mockImplementation(() => {});
  try {
    const answers: Array<(url: string) => void> = [];
    createBillingCardVerificationSession.mockImplementation(
      () => new Promise<{ url: string }>((resolve) => answers.push((url) => resolve({ url }))),
    );
    // Add a card on this chat's refused step, then, while Stripe is slow, on
    // another chat's.
    const other = "44444444-4444-4444-8444-444444444444";
    const first = startCardVerification(client!, accountId, {
      continues: { sessionId, by: "message" },
    });
    const second = startCardVerification(client!, accountId, {
      continues: { sessionId: other, by: "message" },
    });
    const [firstPress, secondPress] = createBillingCardVerificationSession.mock.calls.map(
      ([request]) => request.idempotencyKey,
    );
    // The earlier answer arrives, first or last: it opens nothing.
    answers[0]!("https://checkout.stripe.test/c/first");
    expect(await first).toBe(false);
    expect(opened).not.toHaveBeenCalled();
    answers[1]!("https://checkout.stripe.test/c/second");
    expect(await second).toBe(true);
    expect(opened.mock.calls).toEqual([["https://checkout.stripe.test/c/second"]]);
    // Only the later press's return continues a chat: the one it was made in.
    settleCardContinue(firstPress!, true);
    expect(pendingCardContinue(sessionId)).toBeNull();
    expect(pendingCardContinue(other)).toBeNull();
    settleCardContinue(secondPress!, true);
    expect(pendingCardContinue(sessionId)).toBeNull();
    expect(pendingCardContinue(other)).toMatchObject({ attempt: secondPress, tried: false });
  } finally {
    opened.mockRestore();
  }
});

test("a press taken over by Billing's own opens nothing, and its button is ready again", async () => {
  const opened = spyOn(window.location, "assign").mockImplementation(() => {});
  try {
    const answers: Array<(url: string) => void> = [];
    createBillingCardVerificationSession.mockImplementation(
      () => new Promise<{ url: string }>((resolve) => answers.push((url) => resolve({ url }))),
    );
    const { host, root } = await render();
    const button = host.querySelector("button")!;
    await act(async () => button.click());
    expect(button.disabled).toBe(true);
    // Billing's Verify your card, pressed while the chat's own still waits.
    const billing = startCardVerification(client!, accountId);
    await act(async () => answers[0]!("https://checkout.stripe.test/c/chat"));
    expect(opened).not.toHaveBeenCalled();
    expect(host.querySelector("button")?.disabled).toBe(false);
    answers[1]!("https://checkout.stripe.test/c/billing");
    expect(await billing).toBe(true);
    expect(opened.mock.calls).toEqual([["https://checkout.stripe.test/c/billing"]]);
    await act(async () => root.unmount());
  } finally {
    opened.mockRestore();
  }
});

test("Add a card in a chat open beside another returns to that chat, and tells its pane", async () => {
  const opened = spyOn(window.location, "assign").mockImplementation(() => {});
  try {
    // The address is the main chat's; this chat is open beside it.
    const beside = `/workspaces/${workspaceId}/sessions/${sessionId}`;
    let left = 0;
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <ScopedPage page={pageBesideAt(browserPage, beside, () => (left += 1))}>
          <SessionCardRequiredRow client={client} accountId={accountId} sessionId={sessionId} />
        </ScopedPage>,
      );
    });
    await act(async () => host.querySelector("button")?.click());
    const [request] = createBillingCardVerificationSession.mock.calls[0]!;
    for (const url of [request.successUrl, request.cancelUrl]) {
      expect(new URL(url).pathname).toBe(beside);
      expect(url).toContain(`cardAttempt=${request.idempotencyKey}`);
    }
    expect(window.location.pathname).not.toBe(beside);
    // The pane hears the tab is leaving, then the tab leaves for checkout.
    expect(left).toBe(1);
    expect(opened.mock.calls).toEqual([["https://checkout.stripe.test/c/pay"]]);
    await act(async () => root.unmount());
  } finally {
    opened.mockRestore();
  }
});

test("an embed opens the card page beside it, watches for the card, and continues nothing by itself", async () => {
  jest.useFakeTimers();
  try {
    // An embed (the Excel pane): the card page opens in the system browser,
    // whose return this page never sees.
    const assigned: string[] = [];
    const embed = {
      ...browserPage,
      assign: (url: string) => void assigned.push(url),
      opensBeside: true,
    };
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <ScopedPage page={embed}>
          <SessionCardRequiredRow
            client={client}
            accountId={accountId}
            sessionId={sessionId}
            opensBeside
          />
          <SessionCardContinue
            client={client}
            workspaceId={workspaceId}
            sessionId={sessionId}
            canMessage
            sendContext={() => chat}
          />
        </ScopedPage>,
      );
    });
    // It says up front that the person continues by hand.
    expect(host.textContent).toContain("come back here and send a message to continue");
    expect(getBillingCardVerification).toHaveBeenCalledTimes(1);
    await act(async () => host.querySelector("button")?.click());
    // No return page is named: checkout ends on the console's Billing page,
    // which confirms the card and says how it went.
    const [request] = createBillingCardVerificationSession.mock.calls[0]!;
    expect(request.successUrl).toBeUndefined();
    expect(request.cancelUrl).toBeUndefined();
    expect(assigned).toEqual(["https://checkout.stripe.test/c/pay"]);
    // Nothing is kept as a checkout that continues this chat, and the button
    // is ready again: the page stayed.
    expect(window.sessionStorage.getItem("opengeni:card-continue")).toBeNull();
    expect(host.querySelector("button")?.disabled).toBe(false);
    // Back in the embed before the card is recorded: the status is read
    // again at once, however fresh the last answer, and still asks for one.
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(getBillingCardVerification).toHaveBeenCalledTimes(2);
    expect(host.querySelector("[data-og-card-required='needed']")).not.toBeNull();
    // The card is recorded a moment later, with no other focus: the embed's
    // own recheck finds it.
    status = { ...status, verified: true };
    await act(async () => {
      jest.advanceTimersByTime(3_000);
    });
    expect(getBillingCardVerification).toHaveBeenCalledTimes(3);
    expect(host.querySelector("[data-og-card-required='done']")?.textContent).toContain(
      "Card added",
    );
    // The card is there: the watch is over, and nothing was sent.
    await act(async () => {
      jest.advanceTimersByTime(10 * 60_000);
    });
    expect(getBillingCardVerification).toHaveBeenCalledTimes(3);
    expect(pendingCardContinue(sessionId)).toBeNull();
    expect(host.querySelector("[data-og-card-continue]")).toBeNull();
    expect(sendMessage).not.toHaveBeenCalled();
    await act(async () => root.unmount());
  } finally {
    jest.useRealTimers();
  }
});

test("an embed keeps watching for the card while another chat is open", async () => {
  jest.useFakeTimers();
  try {
    const embed = { ...browserPage, assign: () => {}, opensBeside: true };
    const show = async () => {
      const host = document.body.appendChild(document.createElement("div"));
      const root = createRoot(host);
      await act(async () => {
        root.render(
          <ScopedPage page={embed}>
            <SessionCardRequiredRow
              client={client}
              accountId={accountId}
              sessionId={sessionId}
              opensBeside
            />
          </ScopedPage>,
        );
      });
      return { host, root };
    };
    const first = await show();
    await act(async () => first.host.querySelector("button")?.click());
    // The person opens a chat with no card prompt while Stripe is open:
    // nothing shows the status, so nothing is read.
    await act(async () => first.root.unmount());
    getBillingCardVerification.mockClear();
    for (let passed = 0; passed < 20_000; passed += 1_000) {
      await act(async () => {
        jest.advanceTimersByTime(1_000);
      });
    }
    expect(getBillingCardVerification).not.toHaveBeenCalled();
    // Back at the chat before the card is recorded: it still asks for one.
    const again = await show();
    expect(getBillingCardVerification).toHaveBeenCalledTimes(1);
    expect(again.host.querySelector("[data-og-card-required='needed']")).not.toBeNull();
    // The card is recorded a moment later: the watch, still on, finds it.
    status = { ...status, verified: true };
    for (let passed = 0; passed < 15_000; passed += 1_000) {
      await act(async () => {
        jest.advanceTimersByTime(1_000);
      });
    }
    expect(again.host.querySelector("[data-og-card-required='done']")?.textContent).toContain(
      "Card added",
    );
    // And is over once the card is there.
    const read = getBillingCardVerification.mock.calls.length;
    for (let passed = 0; passed < 60_000; passed += 1_000) {
      await act(async () => {
        jest.advanceTimersByTime(1_000);
      });
    }
    expect(getBillingCardVerification.mock.calls.length).toBe(read);
    await act(async () => again.root.unmount());
  } finally {
    jest.useRealTimers();
  }
});

test("an embed stops watching for a card that never comes", async () => {
  jest.useFakeTimers();
  try {
    const embed = { ...browserPage, assign: () => {}, opensBeside: true };
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <ScopedPage page={embed}>
          <SessionCardRequiredRow
            client={client}
            accountId={accountId}
            sessionId={sessionId}
            opensBeside
          />
        </ScopedPage>,
      );
    });
    await act(async () => host.querySelector("button")?.click());
    // Rechecks slow from every 3 seconds to every 15, for half an hour.
    const pass = async (ms: number) => {
      for (let passed = 0; passed < ms; passed += 1_000) {
        await act(async () => {
          jest.advanceTimersByTime(1_000);
        });
      }
    };
    await pass(60_000);
    const early = getBillingCardVerification.mock.calls.length;
    expect(early).toBeGreaterThanOrEqual(6);
    expect(early).toBeLessThanOrEqual(10);
    await pass(BESIDE_CHECKOUT_WAIT_MS);
    const read = getBillingCardVerification.mock.calls.length;
    expect(read).toBeGreaterThan(100);
    expect(read).toBeLessThan(130);
    // The checkout was abandoned or the card refused: the watch is over.
    await pass(10 * 60_000);
    expect(getBillingCardVerification.mock.calls.length).toBe(read);
    expect(host.querySelector("[data-og-card-required='needed']")).not.toBeNull();
    await act(async () => root.unmount());
  } finally {
    jest.useRealTimers();
  }
});

test("an embed's Billing watches for the organization's own card though a chat needs none", async () => {
  jest.useFakeTimers();
  try {
    status = { ...status, required: false, ownCardMissing: true };
    const embed = { ...browserPage, assign: () => {}, opensBeside: true };
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <ScopedPage page={embed}>
          <CardVerificationRow client={client!} accountId={accountId} />
        </ScopedPage>,
      );
    });
    await act(async () => host.querySelector("button")?.click());
    await act(async () => {
      jest.advanceTimersByTime(4_000);
    });
    expect(host.textContent).toContain("Verify your card");
    status = { ...status, ownCardMissing: false, verified: true };
    for (let passed = 0; passed < 15_000; passed += 1_000) {
      await act(async () => {
        jest.advanceTimersByTime(1_000);
      });
    }
    expect(host.textContent).toBe("");
    await act(async () => root.unmount());
  } finally {
    jest.useRealTimers();
  }
});

test("a chat asks for no card while only the organization's own is missing", async () => {
  status = { ...status, required: false, ownCardMissing: true };
  const { host, root } = await render();
  expect(host.querySelector("[data-og-card-required='needed']")).toBeNull();
  expect(host.querySelector("button")).toBeNull();
  await act(async () => root.unmount());
});

test("the same chat shown twice on a page continues once, from one of them", async () => {
  await chatCheckout(sessionId, true);
  sendMessage.mockImplementationOnce(async () => {
    throw new Error("offline");
  });
  const first = await render();
  const second = await render();
  expect(sendMessage).toHaveBeenCalledTimes(1);
  expect(first.host.querySelector("button")?.textContent).toBe("Continue");
  expect(second.host.querySelector("button")).toBeNull();
  await act(async () => first.root.unmount());
  await act(async () => second.root.unmount());
});

test("a chat opened again without its refused step still continues by itself", async () => {
  // The turn settled before the person came back: the page shows no refused
  // step, so no row is there to continue the chat.
  const attempt = await chatCheckout(sessionId, true);
  const { host, root } = await render(true, 0);
  expect(host.querySelector("[data-og-card-required]")).toBeNull();
  expect(sendMessage.mock.calls).toEqual([
    [workspaceId, sessionId, { text: CARD_ADDED_MESSAGE, model: "m", clientEventId: attempt }],
  ]);
  // Sent: nothing is left to show.
  expect(host.textContent).toBe("");
  await act(async () => root.unmount());
});

test("a chat opened again without its refused step hears the return confirmed", async () => {
  const attempt = await chatCheckout(sessionId, null);
  const { host, root } = await render(true, 0);
  expect(sendMessage).not.toHaveBeenCalled();
  expect(host.textContent).toBe("");
  await act(async () => {
    settleCardContinue(attempt, true);
    window.dispatchEvent(new Event(CARD_VERIFIED_EVENT));
  });
  expect(sendMessage).toHaveBeenCalledTimes(1);
  await act(async () => root.unmount());
});

test("a chat opened again without its refused step offers a saved Continue", async () => {
  const attempt = await chatCheckout(sessionId, true);
  sendMessage.mockImplementationOnce(async () => {
    throw new Error("offline");
  });
  const before = await render(true, 0);
  expect(before.host.textContent).toContain("Couldn't continue.");
  await act(async () => before.root.unmount());
  // Opened again: Continue is offered with the request as it was sent.
  const { host, root } = await render(true, 0);
  expect(sendMessage).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("Card added");
  const button = host.querySelector("button");
  expect(button?.textContent).toBe("Continue");
  await act(async () => button?.click());
  expect(sendMessage.mock.calls.at(-1)).toEqual([
    workspaceId,
    sessionId,
    { text: CARD_ADDED_MESSAGE, model: "m", clientEventId: attempt },
  ]);
  expect(host.textContent).toBe("");
  await act(async () => root.unmount());
});

test("a send the server refused is retried with what a Send carries now, under the same id", async () => {
  const attempt = await chatCheckout(sessionId, true);
  sendMessage.mockImplementationOnce(async () => {
    throw new OpenGeniApiError(
      409,
      JSON.stringify({ error: { code: "conflict", message: "Stale" } }),
      {
        mutation: true,
      },
    );
  });
  status = { ...status, verified: true };
  const { host, root } = await render();
  chat = { ...chat, extras: { model: "other" } };
  await act(async () => host.querySelector("button")?.click());
  expect(sendMessage.mock.calls.at(-1)).toEqual([
    workspaceId,
    sessionId,
    { text: CARD_ADDED_MESSAGE, model: "other", clientEventId: attempt },
  ]);
  await act(async () => root.unmount());
});

test("a late answer from an older status read never brings Add a card back", async () => {
  const attempt = await chatCheckout(sessionId, null);
  let releaseFirst: (value: typeof status) => void = () => undefined;
  getBillingCardVerification.mockImplementationOnce(
    () => new Promise<typeof status>((resolve) => (releaseFirst = resolve)),
  );
  const { host, root } = await render();
  const stale = { ...status };
  status = { ...status, verified: true };
  await act(async () => {
    settleCardContinue(attempt, true);
    window.dispatchEvent(new Event(CARD_VERIFIED_EVENT));
  });
  expect(host.textContent).toContain("Card added");
  await act(async () => releaseFirst(stale));
  expect(host.textContent).toContain("Card added");
  await act(async () => root.unmount());
});

test("a member whose status read is refused for permission is told to ask the owner", async () => {
  // A regular member has no billing access: the read answers 403.
  getBillingCardVerification.mockImplementation(async () => {
    throw new OpenGeniApiError(
      403,
      JSON.stringify({ error: { code: "forbidden", message: "Missing billing:read" } }),
      { mutation: false },
    );
  });
  try {
    const { host, root } = await render();
    expect(host.textContent).toContain("Add a card to continue");
    expect(host.textContent).toContain("Ask the organization owner to add a card.");
    expect(host.querySelector("button")).toBeNull();
    await act(async () => root.unmount());
  } finally {
    getBillingCardVerification.mockImplementation(async () => status);
  }
});

test("a status read that failed for another reason still offers Add a card", async () => {
  getBillingCardVerification.mockImplementation(async () => {
    throw new Error("offline");
  });
  try {
    const { host, root } = await render();
    const button = host.querySelector("button");
    expect(button?.textContent).toBe("Add a card");
    expect(button?.disabled).toBe(false);
    await act(async () => root.unmount());
  } finally {
    getBillingCardVerification.mockImplementation(async () => status);
  }
});

test("someone who cannot write in the chat never sends, and another member asks the owner", async () => {
  status = { ...status, canVerify: false };
  const member = await render(false);
  expect(member.host.textContent).toContain("Ask the organization owner to add a card.");
  await act(async () => member.root.unmount());
  // The owner added the card from this chat; someone who only reads it sends nothing.
  await chatCheckout(sessionId, true);
  status = { ...status, verified: true };
  const reader = await render(false);
  expect(reader.host.textContent).toContain("Card added");
  expect(sendMessage).not.toHaveBeenCalled();
  await act(async () => reader.root.unmount());
});
