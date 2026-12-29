import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { AccountDeletionPreview } from "@opengeni/contracts";
import { OpenGeniApiError } from "@opengeni/sdk/browser";

GlobalRegistrator.register({ url: "https://app.example/settings/security" });
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

// React DOM loads after the DOM is registered, so later files in the same
// process get working events too.
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const realApi = { ...(await import("@/lib/account-deletion-api")) };
const nothing: AccountDeletionPreview = {
  closeOrganizations: [],
  leaveOrganizations: [],
  blockers: [],
  request: null,
};
let preview: AccountDeletionPreview = nothing;
let refuse: Error | null = null;
const loadPreview = mock(async () => preview);
const start = mock(async (_operationId: string) => {
  if (refuse) throw refuse;
});
mock.module("@/lib/account-deletion-api", () => ({
  ...realApi,
  createAccountDeletionApi: () => ({ preview: loadPreview, start }),
}));
const { AccountDeletionSection } = await import("./account-deletion");
afterAll(() => {
  mock.module("@/lib/account-deletion-api", () => realApi);
  mock.restore();
  GlobalRegistrator.unregister();
});

const onReauthenticate = mock(() => undefined);
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

beforeEach(() => {
  document.body.replaceChildren();
  sessionStorage.clear();
  preview = nothing;
  refuse = null;
  for (const fn of [loadPreview, start, onReauthenticate]) fn.mockClear();
});

async function render(
  props: { mode?: "legacy" | "dual" | "broker"; userId?: string; reauthError?: string } = {},
) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <AccountDeletionSection
        mode="legacy"
        userId="user-1"
        emailAvailable
        onReauthenticate={onReauthenticate}
        {...props}
      />,
    );
    await settle();
  });
  return async () => {
    await act(async () => root.unmount());
    container.remove();
  };
}

const dialog = () => document.body.querySelector<HTMLElement>('[role="dialog"]');
function button(label: string, inside: ParentNode = document.body) {
  return [...inside.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
}
async function click(label: string) {
  await act(async () => {
    button(label)!.click();
    await settle();
  });
}
async function typeDelete() {
  await act(async () => {
    const input = dialog()!.querySelector("input")!;
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    set.call(input, "DELETE");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
  });
}

test("an old sign-in is asked to sign in again before anything can be confirmed", async () => {
  preview = { ...nothing, signInAgainRequired: true };
  const unmount = await render();
  await click("Review deletion");
  expect(dialog()!.textContent).toContain("Sign in again to delete your account.");
  // The other way out is named before the click, which can sign them out.
  expect(dialog()!.textContent).toContain(
    "Can’t sign in? Delete your account in the Opengeni app.",
  );
  expect(dialog()!.querySelector("input")).toBeNull();
  expect(button("Permanently delete account")).toBeUndefined();
  await click("Sign in again");
  expect(onReauthenticate).toHaveBeenCalledTimes(1);
  expect(start).not.toHaveBeenCalled();
  await unmount();
});

test("after signing in again the dialog is open and deletion can be confirmed", async () => {
  preview = { ...nothing, signInAgainRequired: true };
  const leave = await render();
  await click("Review deletion");
  await click("Sign in again");
  await leave();

  preview = { ...nothing, signInAgainRequired: false };
  // The page can load more than once while the new sign-in settles.
  const again = await render();
  expect(dialog()).not.toBeNull();
  await again();
  const unmount = await render();
  expect(dialog()!.textContent).toContain("Type DELETE to confirm");
  await typeDelete();
  await click("Permanently delete account");
  expect(start).toHaveBeenCalledTimes(1);
  await unmount();

  // Done: the next visit doesn't open it by itself.
  const later = await render();
  expect(dialog()).toBeNull();
  await later();
});

test("the dialog opens by itself only for the same person, soon, and until it is closed", async () => {
  const opens = async (userId: string) => {
    const unmount = await render({ userId });
    const open = dialog() !== null;
    await unmount();
    return open;
  };
  expect(await opens("user-1")).toBe(false);
  realApi.retainAccountDeletionReturn("user-1");
  expect(await opens("user-2")).toBe(false);
  expect(await opens("user-1")).toBe(true);
  const unmount = await render();
  await click("Cancel");
  await unmount();
  expect(await opens("user-1")).toBe(false);
  sessionStorage.setItem(
    "opengeni:account-deletion-return",
    JSON.stringify({ userId: "user-1", expiresAt: Date.now() - 1 }),
  );
  expect(await opens("user-1")).toBe(false);
});

test("a sign-in that got too old while the dialog was open leads to the same step", async () => {
  const unmount = await render();
  await click("Review deletion");
  await typeDelete();
  refuse = new OpenGeniApiError(
    403,
    JSON.stringify({
      error: {
        code: "forbidden",
        message: "Sign in again to delete your account.",
        details: { code: "SIGN_IN_METHOD_REAUTHENTICATION_REQUIRED" },
      },
    }),
  );
  await click("Permanently delete account");
  expect(dialog()!.textContent).toContain("Sign in again to delete your account.");
  expect(dialog()!.textContent).not.toContain("couldn’t verify");
  expect(button("Sign in again")).toBeDefined();
  await unmount();
});

test("a sign-in that couldn't start says why, in the dialog", async () => {
  preview = { ...nothing, signInAgainRequired: true };
  const unmount = await render({ reauthError: "Couldn't open sign-in." });
  await click("Review deletion");
  expect(dialog()!.querySelector('[role="alert"]')!.textContent).toBe(
    "Couldn't open sign-in.Can’t sign in? Delete your account in the Opengeni app.",
  );
  expect(button("Sign in again")).toBeDefined();
  await unmount();
});

test("an older server, which doesn't say, asks for DELETE as before", async () => {
  const unmount = await render();
  await click("Review deletion");
  expect(dialog()!.querySelector("input")).not.toBeNull();
  expect(button("Sign in again")).toBeUndefined();
  await unmount();
});
