import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  useRouter,
} from "@tanstack/react-router";
import { act, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";

import { useLeaveSignInPathWithoutPage } from "./onboarding-return";

beforeAll(() => {
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  GlobalRegistrator.unregister();
});

type AuthState = "loading" | "signed-out" | "signed-in";

/** The web shell's auth state, which a test moves through sign-in. */
function authStore(initial: AuthState) {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    set(next: AuthState) {
      state = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** The app's routes that matter here: home, a deep link and a sign-in handoff page. */
function appRouter(initialPath: string, auth: ReturnType<typeof authStore>) {
  function Root() {
    const router = useRouter();
    const state = useSyncExternalStore(auth.subscribe, auth.get);
    useLeaveSignInPathWithoutPage(router, {
      signedOut: state === "signed-out",
      signedIn: state === "signed-in",
    });
    return state === "signed-in" ? <Outlet /> : <p>Sign in</p>;
  }
  const rootRoute = createRootRoute({
    component: Root,
    notFoundComponent: () => <p>Page not found</p>,
  });
  const page = (path: string, text: string) =>
    createRoute({ getParentRoute: () => rootRoute, path, component: () => <p>{text}</p> });
  return createRouter({
    routeTree: rootRoute.addChildren([
      page("/", "Home"),
      page("workspaces/$workspaceId/sessions/$sessionId", "Chat"),
      page("native-sign-in", "Approve the phone app"),
    ]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function render(initialPath: string, initialAuth: AuthState) {
  const auth = authStore(initialAuth);
  const router = appRouter(initialPath, auth);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<RouterProvider router={router} />);
    await router.load();
  });
  await settle();
  return {
    router,
    container,
    /** Sign-in reads the new session (loading), then shows the app. */
    async signIn() {
      await act(async () => auth.set("loading"));
      await act(async () => auth.set("signed-in"));
      await settle();
    },
    unmount() {
      act(() => root.unmount());
      container.remove();
    },
  };
}

describe("signing in on a path the app has no page for", () => {
  test("signing in on /sign-in ends on home, not Page not found", async () => {
    const view = await render("/sign-in?utm_source=site", "signed-out");
    expect(view.container.textContent).toBe("Sign in");
    await view.signIn();
    expect(view.router.state.location.pathname).toBe("/");
    expect(view.container.textContent).toBe("Home");
    // Replaced, so Back does not return to the missing page.
    expect(view.router.history.length).toBe(1);
    view.unmount();
  });

  test("signing up on another path without a page also ends on home", async () => {
    const view = await render("/welcome", "signed-out");
    await view.signIn();
    expect(view.container.textContent).toBe("Home");
    view.unmount();
  });

  test("a deep link opened while signed out is kept after sign-in", async () => {
    const view = await render("/workspaces/w1/sessions/s1?message=m1", "signed-out");
    await view.signIn();
    expect(view.router.state.location.pathname).toBe("/workspaces/w1/sessions/s1");
    expect(view.router.state.location.searchStr).toBe("?message=m1");
    expect(view.container.textContent).toBe("Chat");
    view.unmount();
  });

  test("a sign-in handoff page keeps its continuation after sign-in", async () => {
    const view = await render("/native-sign-in?platform=ios&code=c1", "signed-out");
    await view.signIn();
    expect(view.router.state.location.pathname).toBe("/native-sign-in");
    expect(view.router.state.location.searchStr).toBe("?platform=ios&code=c1");
    expect(view.container.textContent).toBe("Approve the phone app");
    view.unmount();
  });
});

describe("opening a path without a page while already signed in", () => {
  test("each sign-in entry path goes home", async () => {
    for (const path of [
      "/sign-in",
      "/sign-in/",
      "/Sign-In",
      "/signin",
      "/login",
      "/log-in",
      "/sign-up",
      "/signup",
      "/register",
    ]) {
      const view = await render(path, "loading");
      await view.signIn();
      expect(view.container.textContent).toBe("Home");
      view.unmount();
    }
  });

  test("a mistyped address still shows Page not found", async () => {
    const view = await render("/no-such-page", "loading");
    await view.signIn();
    expect(view.router.state.location.pathname).toBe("/no-such-page");
    expect(view.container.textContent).toBe("Page not found");
    view.unmount();
  });
});
