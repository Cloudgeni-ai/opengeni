import { afterAll, beforeAll, expect, mock, spyOn, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

import { NativeSignInProvider, type NativeSignInContextValue } from "@/lib/native-sign-in-context";
import { ConsoleSignInRoute } from "./console-sign-in";
import { NativeSignInRoute } from "./native-sign-in";
import { SiteAuthorizeRoute } from "./site-auth";

beforeAll(() => {
  GlobalRegistrator.register({ url: "https://opengeni.example.test/native-sign-in?state=s1" });
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  GlobalRegistrator.unregister();
});

const request = {
  redirect_uri: "opengeni://auth/callback",
  code_challenge: "a".repeat(43),
  state: "s1",
  platform: "ios" as const,
};

const pages: Record<string, () => ReactNode> = {
  "the phone app": () => <NativeSignInRoute search={request} />,
  "the Excel add-in": () => (
    <NativeSignInRoute search={{ platform: "office", relay: "r".repeat(43) }} />
  ),
  "a published app": () => (
    <SiteAuthorizeRoute
      search={{
        host: "team-crm-4k9x.sites.example",
        state: "s".repeat(16),
        code_challenge: "c".repeat(43),
        code_challenge_method: "S256",
        redirect_uri: "https://team-crm-4k9x.sites.example/_og/auth/callback",
      }}
    />
  ),
  // Refused here (no API answers), which is when the page offers another account.
  Console: () => (
    <ConsoleSignInRoute
      search={{ console: "https://console.example.test", challenge: "c".repeat(43) }}
    />
  ),
};

for (const [name, page] of Object.entries(pages)) {
  test(`using another account for ${name} signs out without leaving the request`, async () => {
    const signOutHere = mock(async () => {});
    const replace = spyOn(window.location, "replace").mockImplementation(() => {});
    const assign = spyOn(window.location, "assign").mockImplementation(() => {});
    const fetchRefused = spyOn(globalThis, "fetch").mockImplementation((async () => {
      throw new TypeError("refused");
    }) as unknown as typeof fetch);
    const client = new Proxy(
      {
        getClientConfig: async () => ({ sites: { enabled: true, domain: "sites.example" } }),
      } as Record<string, unknown>,
      {
        get: (target, key) =>
          target[key as string] ??
          (async () => {
            throw new Error("refused");
          }),
      },
    ) as unknown as NativeSignInContextValue["client"];
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <NativeSignInProvider value={{ client, email: "ada@example.test", signOutHere }}>
            {page()}
          </NativeSignInProvider>,
        ),
      );
      const find = () =>
        [...container.querySelectorAll("button")].find((candidate) =>
          /another account/i.test(candidate.textContent ?? ""),
        );
      for (let i = 0; i < 100 && !find(); i++) {
        await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
      }
      const button = find();
      expect(button).toBeDefined();
      await act(async () => button!.click());
      expect(signOutHere).toHaveBeenCalledTimes(1);
      expect(replace).not.toHaveBeenCalled();
      expect(assign).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      container.remove();
      fetchRefused.mockRestore();
      replace.mockRestore();
      assign.mockRestore();
    }
  });
}
