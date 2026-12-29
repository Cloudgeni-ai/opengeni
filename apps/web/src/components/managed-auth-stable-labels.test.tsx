import { afterAll, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { AccountAuthRoute } from "@/routes/account-auth";
import { ConsoleSignedOutPanel } from "./console-signed-out-panel";
import { ManagedAuthPanel } from "./managed-auth-panel";

// Sign-in buttons swap their icon for a spinner while they work. Something
// outside React can replace a button's bare label text with its own elements
// (page translators wrap text in <font>). React then inserts the new icon
// before the detached text node and the page crashes with insertBefore
// NotFoundError. Each label sits in its own element, so these swaps keep
// working; the tests simulate that external mutation on every such button.

beforeAll(() => {
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});
afterAll(() => GlobalRegistrator.unregister());

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** Replace every text node inside the button, as a page translator does. */
function wrapTextLikeATranslator(button: HTMLButtonElement) {
  const walker = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  expect(nodes.length).toBeGreaterThan(0);
  for (const node of nodes) {
    const outer = document.createElement("font");
    const inner = document.createElement("font");
    inner.textContent = node.nodeValue;
    outer.append(inner);
    node.parentNode!.replaceChild(outer, node);
  }
}

async function mount(element: ReactNode) {
  const host = document.createElement("div");
  document.body.append(host);
  const errors: unknown[] = [];
  const root = createRoot(host, {
    onUncaughtError: (error) => errors.push(error),
    onCaughtError: (error) => errors.push(error),
  });
  await act(async () => root.render(element));
  // The last match: the Sign in tab comes before the Sign in submit button.
  const button = (name: string) =>
    Array.from(host.querySelectorAll("button"))
      .filter((b) => b.textContent?.trim() === name)
      .at(-1);
  return {
    host,
    errors,
    button,
    /** The named button, translated, still names itself and shows a spinner or not. */
    expectButton(name: string, spinning: boolean) {
      expect(errors).toEqual([]);
      const found = button(name);
      expect(found).toBeDefined();
      expect(found!.querySelector(".animate-spin") !== null).toBe(spinning);
      expect(found!.querySelectorAll("svg")).toHaveLength(1);
      return found!;
    },
    async unmount() {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

function setInput(host: HTMLElement, id: string, value: string) {
  const input = host.querySelector<HTMLInputElement>(`#${id}`)!;
  const propsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"))!;
  (input as unknown as Record<string, { onChange: (event: unknown) => void }>)[propsKey]!.onChange({
    target: { value },
  });
}

async function submitForm(host: HTMLElement) {
  await act(async () =>
    host
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
}

test("a translated Sign in button shows its spinner and returns to its icon", async () => {
  let pending = deferred();
  const panel = await mount(
    <ManagedAuthPanel
      onSubmit={async () => {
        await pending.promise;
      }}
    />,
  );
  try {
    await act(async () => {
      setInput(panel.host, "managed-auth-email", "member@example.test");
      setInput(panel.host, "managed-auth-password", "correct-horse-battery");
    });
    const submit = panel.expectButton("Sign in", false);
    expect(submit.type).toBe("submit");
    wrapTextLikeATranslator(submit);
    await submitForm(panel.host);
    expect(panel.expectButton("Sign in", true).disabled).toBe(true);
    await act(async () => pending.reject(new Error("Unavailable")));
    expect(panel.expectButton("Sign in", false).disabled).toBe(false);
    // A second attempt works the same way on the same translated button.
    pending = deferred();
    await submitForm(panel.host);
    panel.expectButton("Sign in", true);
    await act(async () => pending.reject(new Error("Unavailable")));
    panel.expectButton("Sign in", false);
  } finally {
    await panel.unmount();
  }
});

test("translated Continue with buttons show their spinner and return to their logos", async () => {
  const pending = deferred();
  const starts: string[] = [];
  const panel = await mount(
    <ManagedAuthPanel
      socialProviders={["google", "github"]}
      onSocialSubmit={async (provider) => {
        starts.push(provider);
        await pending.promise;
      }}
      onSubmit={async () => undefined}
    />,
  );
  try {
    wrapTextLikeATranslator(panel.expectButton("Continue with Google", false));
    wrapTextLikeATranslator(panel.expectButton("Continue with GitHub", false));
    await act(async () => panel.button("Continue with Google")!.click());
    expect(starts).toEqual(["google"]);
    expect(panel.expectButton("Continue with Google", true).disabled).toBe(true);
    expect(panel.expectButton("Continue with GitHub", false).disabled).toBe(true);
    await act(async () => pending.reject(new Error("Unavailable")));
    expect(panel.expectButton("Continue with Google", false).disabled).toBe(false);
    expect(panel.expectButton("Continue with GitHub", false).disabled).toBe(false);
  } finally {
    await panel.unmount();
  }
});

test("a translated passkey button shows its spinner and returns to its icon", async () => {
  const scope = globalThis as unknown as Record<string, unknown>;
  const previous = scope.PublicKeyCredential;
  scope.PublicKeyCredential = function PublicKeyCredential() {};
  if (!navigator.credentials) {
    Object.defineProperty(navigator, "credentials", {
      configurable: true,
      value: { get: async () => null, create: async () => null },
    });
  }
  const pending = deferred();
  const panel = await mount(
    <ManagedAuthPanel
      passkeySignIn
      onPasskeySubmit={async () => {
        await pending.promise;
      }}
      onSubmit={async () => undefined}
    />,
  );
  try {
    wrapTextLikeATranslator(panel.expectButton("Sign in with a passkey", false));
    await act(async () => panel.button("Sign in with a passkey")!.click());
    panel.expectButton("Sign in with a passkey", true);
    await act(async () => pending.reject(new Error("Unavailable")));
    panel.expectButton("Sign in with a passkey", false);
  } finally {
    await panel.unmount();
    scope.PublicKeyCredential = previous;
  }
});

test("a translated Continue button on Console's signed-out page shows its spinner and leaves", async () => {
  let starts = 0;
  const page = await mount(
    <ConsoleSignedOutPanel
      search=""
      signedOut
      lastAutoStartedAt={null}
      onContinue={() => {
        starts += 1;
      }}
      fallback={null}
    />,
  );
  try {
    wrapTextLikeATranslator(page.expectButton("Continue", false));
    await act(async () => page.button("Continue")!.click());
    expect(page.errors).toEqual([]);
    expect(starts).toBe(1);
    const leaving = page.host.querySelector("button")!;
    expect(leaving.disabled).toBe(true);
    expect(leaving.querySelector(".animate-spin")).not.toBeNull();
    // The translator's text goes with the old label, so the new one stands alone.
    expect(leaving.textContent).toBe("Continuing…");
  } finally {
    await page.unmount();
  }
});

test("a translated Continue button in the add-account window shows its spinner and returns", async () => {
  const originalFetch = globalThis.fetch;
  const pending = deferred();
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    if (new URL(url, "https://opengeni.test").pathname === "/v1/config/client") {
      return Response.json({
        auth: { mode: "managedSession", session: "cookie", socialProviders: [] },
      });
    }
    await pending.promise;
    return Response.json({});
  }) as typeof fetch;
  const page = await mount(
    <AccountAuthRoute transactionId="00000000-0000-4000-8000-000000000001" />,
  );
  try {
    await act(async () => {
      setInput(page.host, "account-auth-email", "member@example.test");
      setInput(page.host, "account-auth-password", "correct-horse-battery");
    });
    wrapTextLikeATranslator(page.button("Continue")!);
    await submitForm(page.host);
    expect(page.expectButton("Continue", true).disabled).toBe(true);
    await act(async () => {
      pending.reject(new TypeError("Unavailable"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(page.errors).toEqual([]);
    expect(page.button("Continue")!.querySelector(".animate-spin")).toBeNull();
    expect(page.host.querySelector('[role="alert"]')).not.toBeNull();
  } finally {
    await page.unmount();
    globalThis.fetch = originalFetch;
  }
});
