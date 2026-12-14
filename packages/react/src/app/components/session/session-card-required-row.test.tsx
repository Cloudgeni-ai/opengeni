import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import { createRoot } from "react-dom/client";

import { CARD_VERIFIED_EVENT } from "../../lib/card-verification";
import type { ChatSendContext } from "../capabilities/session-github-repositories";

GlobalRegistrator.register({ url: "https://app.opengeni.test/workspaces/w/sessions/s" });
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;
const { CARD_ADDED_MESSAGE, SessionCardRequiredRow, rememberCardContinue } =
  await import("./session-card-required-row");
afterAll(() => {
  GlobalRegistrator.unregister();
});

const accountId = "11111111-1111-4111-8111-111111111111";
const workspaceId = "22222222-2222-4222-8222-222222222222";
const sessionId = "33333333-3333-4333-8333-333333333333";
let status = { accountId, required: true, verified: false, canVerify: true, card: null };
const getBillingCardVerification = mock(async () => status);
const createBillingCardVerificationSession = mock(async () => ({
  url: "https://checkout.stripe.test/c/pay",
}));
const sendMessage = mock(async (..._request: unknown[]) => ({}));
const client = {
  getBillingCardVerification,
  createBillingCardVerificationSession,
  sendMessage,
} as unknown as Parameters<typeof SessionCardRequiredRow>[0]["client"];
let chat: ChatSendContext = { blocked: null, awaitingHuman: false, extras: { model: "m" } };

beforeEach(() => {
  document.body.replaceChildren();
  window.sessionStorage.clear();
  getBillingCardVerification.mockClear();
  createBillingCardVerificationSession.mockClear();
  sendMessage.mockClear();
  sendMessage.mockImplementation(async () => ({}));
  status = { accountId, required: true, verified: false, canVerify: true, card: null };
  chat = { blocked: null, awaitingHuman: false, extras: { model: "m" } };
});

async function render(canMessage = true) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <SessionCardRequiredRow
        client={client}
        accountId={accountId}
        workspaceId={workspaceId}
        sessionId={sessionId}
        canMessage={canMessage}
        sendContext={() => chat}
      />,
    );
  });
  return { host, root };
}

test("a refused step shows Add a card first, and remembers the chat to continue", async () => {
  const { host, root } = await render();
  expect(host.textContent).toContain("Add a card to continue");
  expect(host.textContent).toContain("You won't be charged.");
  const button = host.querySelector("button");
  expect(button?.textContent).toContain("Add a card");
  await act(async () => button?.click());
  expect(createBillingCardVerificationSession).toHaveBeenCalledTimes(1);
  expect(window.sessionStorage.getItem("opengeni:card-continue-session")).toContain(sessionId);
  // Nothing is sent until the card is verified.
  expect(sendMessage).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});

test("back from adding the card, it is verified and the chat continues by itself, once", async () => {
  rememberCardContinue(sessionId);
  const { host, root } = await render();
  expect(host.textContent).toContain("Add a card to continue");
  status = { ...status, verified: true };
  await act(async () => {
    window.dispatchEvent(new Event(CARD_VERIFIED_EVENT));
  });
  expect(host.textContent).toContain("Card added");
  expect(host.querySelector("button")).toBeNull();
  expect(sendMessage.mock.calls).toEqual([
    [
      workspaceId,
      sessionId,
      { text: CARD_ADDED_MESSAGE, model: "m", clientEventId: expect.any(String) },
    ],
  ]);
  await act(async () => root.unmount());
  // Opening the chat again sends nothing more.
  const again = await render();
  expect(again.host.textContent).toContain("Card added");
  expect(sendMessage).toHaveBeenCalledTimes(1);
  await act(async () => again.root.unmount());
});

test("a card verified from somewhere else leaves the chat as it is", async () => {
  rememberCardContinue("44444444-4444-4444-8444-444444444444");
  status = { ...status, verified: true };
  const { host, root } = await render();
  expect(host.textContent).toContain("Card added");
  expect(sendMessage).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});

test("a chat waiting on the person's answer offers Continue instead of sending", async () => {
  rememberCardContinue(sessionId);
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

test("a send that fails says so and offers Continue", async () => {
  rememberCardContinue(sessionId);
  sendMessage.mockImplementationOnce(async () => {
    throw new Error("offline");
  });
  status = { ...status, verified: true };
  const { host, root } = await render();
  expect(sendMessage).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("Couldn't continue.");
  expect(host.querySelector("button")?.textContent).toBe("Continue");
  await act(async () => root.unmount());
});

test("someone who cannot write in the chat never sends, and another member asks the owner", async () => {
  rememberCardContinue(sessionId);
  status = { ...status, canVerify: false };
  const member = await render(false);
  expect(member.host.textContent).toContain("Ask the organization owner to add a card.");
  await act(async () => member.root.unmount());
  status = { ...status, verified: true };
  const reader = await render(false);
  expect(reader.host.textContent).toContain("Card added");
  expect(sendMessage).not.toHaveBeenCalled();
  await act(async () => reader.root.unmount());
});
