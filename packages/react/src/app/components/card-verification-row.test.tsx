import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import { createRoot } from "react-dom/client";

import { CARD_VERIFIED_EVENT, type CardVerificationClient } from "../lib/card-verification";

GlobalRegistrator.register();
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;
const { CardVerificationRow } = await import("./card-verification-row");
afterAll(() => {
  GlobalRegistrator.unregister();
});

const accountId = "11111111-1111-4111-8111-111111111111";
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
const client = { getBillingCardVerification } as unknown as CardVerificationClient;

beforeEach(() => {
  document.body.replaceChildren();
  getBillingCardVerification.mockClear();
  status = { accountId, required: true, verified: false, canVerify: true, card: null };
});

async function render() {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => {
    root.render(<CardVerificationRow client={client} accountId={accountId} />);
  });
  return { host, root };
}

test("an owner whose Free organization needs a card gets Add a card on Billing", async () => {
  const { host, root } = await render();
  expect(host.textContent).toContain("Verify your card");
  expect(host.textContent).toContain("A card saved under Payment details doesn't count.");
  expect(host.querySelector("button")?.textContent).toContain("Add a card");
  await act(async () => root.unmount());
});

test("another member is told to ask the owner", async () => {
  status = { ...status, canVerify: false };
  const { host, root } = await render();
  expect(host.textContent).toContain("Ask the organization owner to add a card.");
  expect(host.querySelector("button")).toBeNull();
  await act(async () => root.unmount());
});

test("nothing shows when no card is needed, or it is already verified", async () => {
  status = { ...status, required: false };
  const notRequired = await render();
  expect(notRequired.host.textContent).toBe("");
  await act(async () => notRequired.root.unmount());
  status = { ...status, required: true, verified: true };
  const verified = await render();
  expect(verified.host.textContent).toBe("");
  await act(async () => verified.root.unmount());
});

test("the row goes away once checkout returns and the card is confirmed", async () => {
  const { host, root } = await render();
  expect(host.textContent).toContain("Verify your card");
  status = { ...status, verified: true };
  await act(async () => {
    window.dispatchEvent(new Event(CARD_VERIFIED_EVENT));
  });
  expect(host.textContent).toBe("");
  await act(async () => root.unmount());
});

test("a failed status read shows nothing rather than a wrong prompt", async () => {
  getBillingCardVerification.mockImplementationOnce(async () => {
    throw new Error("offline");
  });
  const { host, root } = await render();
  expect(host.textContent).toBe("");
  await act(async () => root.unmount());
});

test("a late answer from an older status read never brings the row back", async () => {
  let releaseFirst: (value: typeof status) => void = () => undefined;
  getBillingCardVerification.mockImplementationOnce(
    () => new Promise<typeof status>((resolve) => (releaseFirst = resolve)),
  );
  const { host, root } = await render();
  const stale = { ...status };
  status = { ...status, verified: true };
  await act(async () => {
    window.dispatchEvent(new Event(CARD_VERIFIED_EVENT));
  });
  expect(host.textContent).toBe("");
  await act(async () => releaseFirst(stale));
  expect(host.textContent).toBe("");
  await act(async () => root.unmount());
});

test("an owner whose card is from another organization is told why this one needs its own", async () => {
  status = { ...status, required: false, ownCardMissing: true };
  const { host, root } = await render();
  expect(host.textContent).toContain("Verify your card");
  expect(host.textContent).toContain("Other members' work needs one verified here.");
  // One card gets Free credit once, so this never promises it.
  expect(host.textContent).not.toContain("Free credit");
  expect(host.querySelector("button")?.textContent).toContain("Add a card");
  status = { ...status, ownCardMissing: false, verified: true };
  await act(async () => {
    window.dispatchEvent(new Event(CARD_VERIFIED_EVENT));
  });
  expect(host.textContent).toBe("");
  await act(async () => root.unmount());
});

test("only the owner sees that the organization has no card of its own, and only when the API says so", async () => {
  for (const partial of [
    { ownCardMissing: true, canVerify: false },
    { ownCardMissing: false },
    {},
  ]) {
    status = {
      accountId,
      required: false,
      verified: false,
      canVerify: true,
      card: null,
      ...partial,
    };
    const { host, root } = await render();
    expect(host.textContent).toBe("");
    await act(async () => root.unmount());
  }
});
