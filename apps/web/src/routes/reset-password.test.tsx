import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot } from "react-dom/client";

import { ResetPasswordRoute } from "./reset-password";

beforeAll(() => {
  GlobalRegistrator.register({ url: "https://opengeni.example.test/reset-password?token=t1" });
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  GlobalRegistrator.unregister();
});

for (const [name, status, body, shown] of [
  [
    "a busy account keeps the link",
    409,
    { code: "PASSWORD_RESET_BUSY", message: "Busy." },
    "try again with this link",
  ],
  [
    "a changed password with a device left says so",
    409,
    { code: "PASSWORD_RESET_SESSIONS_REMAIN", message: "Changed." },
    "Your password was changed, but a device may still be signed in.",
  ],
  [
    "a used link asks for a new one",
    400,
    { code: "INVALID_TOKEN", message: "Invalid token" },
    "This reset link is invalid or has expired.",
  ],
] as const) {
  test(name, async () => {
    const answer = spyOn(globalThis, "fetch").mockImplementation((async () =>
      Response.json(body, { status })) as unknown as typeof fetch);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const router = createRouter({
      routeTree: createRootRoute({ component: () => <ResetPasswordRoute token="t1" /> }),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    try {
      await act(async () => {
        await router.load();
        root.render(<RouterProvider router={router as never} />);
      });
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      for (const input of container.querySelectorAll("input")) {
        await act(async () => {
          setValue.call(input, "fixture-password-456");
          // happy-dom's input events don't reach React's change tracking.
          const propsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"))!;
          (input as unknown as Record<string, { onChange(event: unknown): void }>)[
            propsKey
          ]!.onChange({ target: input });
        });
      }
      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(container.textContent).toContain(shown);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      answer.mockRestore();
    }
  });
}
