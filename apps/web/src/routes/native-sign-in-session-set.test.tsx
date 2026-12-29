import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { configureClientAuth, configureManagedActorEpoch, createOpenGeniClient } from "@/api";
import { NativeSignInProvider, type NativeSignInSearch } from "@/lib/native-sign-in-context";
import { NativeSignInRoute } from "./native-sign-in";

const originalFetch = globalThis.fetch;
let root: Root | undefined;
let container: HTMLElement;
let assign: ReturnType<typeof spyOn>;

beforeAll(() => {
  GlobalRegistrator.register({ url: "https://opengeni.example.test/native-sign-in?state=s1" });
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  configureClientAuth({ mode: "managedSession", session: "cookie", socialProviders: [] });
});
// Leaving for the app would take the page the next test needs with it.
beforeEach(() => {
  assign = spyOn(window.location, "assign").mockImplementation(() => {});
});
afterEach(async () => {
  assign.mockRestore();
  await act(async () => root?.unmount());
  root = undefined;
  container?.remove();
  globalThis.fetch = originalFetch;
  configureManagedActorEpoch(null);
});
afterAll(() => {
  GlobalRegistrator.unregister();
});

const pages: Record<string, { search: NativeSignInSearch; path: string }> = {
  "an app": {
    search: {
      redirect_uri: "opengeni://auth/callback",
      code_challenge: "a".repeat(43),
      state: "s1",
      platform: "macos",
    },
    path: "/v1/native-app/authorize",
  },
  "the Excel add-in": {
    search: { platform: "office", relay: "r".repeat(43) },
    path: "/v1/native-app/relays/approve",
  },
};

function answerRequests(projection: Record<string, unknown> = {}) {
  const calls: { path: string; method: string; headers: Headers; credentials: unknown }[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(input instanceof Request ? input.url : String(input), location.origin)
      .pathname;
    calls.push({
      path,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      credentials: init?.credentials,
    });
    if (path.endsWith("/session-set")) {
      return Response.json({
        mode: "broker",
        generation: "3",
        actorEpoch: "7",
        csrfToken: "c".repeat(43),
        selectedSlotId: "00000000-0000-4000-8000-000000000001",
        state: "ready",
        slots: [
          {
            id: "00000000-0000-4000-8000-000000000001",
            displayName: "Ada",
            verifiedClaim: { kind: "email", value: "ada@example.test" },
            state: "active",
          },
        ],
        ...projection,
      });
    }
    return Response.json({ redirectUrl: "opengeni://auth/callback?code=x", approved: true });
  }) as typeof fetch;
  return calls;
}

async function allow(search: NativeSignInSearch) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <NativeSignInProvider
        value={{
          client: createOpenGeniClient(),
          email: "ada@example.test",
          signOutHere: async () => {},
        }}
      >
        <NativeSignInRoute search={search} />
      </NativeSignInProvider>,
    ),
  );
  const input = container.querySelector("input");
  if (input) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "ab3x7k",
      );
      // happy-dom's input events don't reach React's change tracking.
      const propsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"))!;
      (input as unknown as Record<string, { onChange(event: unknown): void }>)[propsKey]!.onChange({
        target: input,
      });
    });
  }
  const submit = [...container.querySelectorAll("button")].find(({ type }) => type === "submit")!;
  await act(async () => {
    submit.click();
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

for (const [name, page] of Object.entries(pages)) {
  test(`allowing ${name} proves the selected browser account`, async () => {
    configureManagedActorEpoch("7");
    const calls = answerRequests();
    await allow(page.search);
    const approvals = calls.filter(({ path }) => path === page.path);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]!.method).toBe("POST");
    expect(approvals[0]!.credentials).toBe("include");
    expect(approvals[0]!.headers.get("x-opengeni-session-csrf")).toBe("c".repeat(43));
    expect(approvals[0]!.headers.get("x-opengeni-actor-epoch")).toBe("7");
    expect(approvals[0]!.headers.has("authorization")).toBe(false);
  });

  test(`allowing ${name} asks for no session set where the browser keeps one sign-in`, async () => {
    const calls = answerRequests();
    await allow(page.search);
    expect(calls.map(({ path }) => path)).toEqual([page.path]);
    expect(calls[0]!.headers.has("x-opengeni-session-csrf")).toBe(false);
  });

  test(`${name} isn't allowed once another browser account is selected`, async () => {
    configureManagedActorEpoch("7");
    const calls = answerRequests({ actorEpoch: "8" });
    await allow(page.search);
    expect(calls.some(({ path }) => path === page.path)).toBe(false);
    expect(container.textContent).toContain("The browser account changed");
  });
}
