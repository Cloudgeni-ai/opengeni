// Test support (imported by tests only): mounts a page on a real in-memory
// router, so a list's search can be typed, left and come back to with Back.
import "@/navigation-host";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { act, createContext, useContext, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

import { forgetListSearches } from "@opengeni/react/app/lib/list-search";

export type ListRoute = {
  /** A route path such as `/workspaces/$workspaceId/apps`. */
  path: string;
  render: () => ReactNode;
};

export async function settle(rounds = 3) {
  for (let round = 0; round < rounds; round += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

const FrameChildren = createContext<ReactNode>(null);
function FrameRoot() {
  return <>{useContext(FrameChildren)}</>;
}

/** Renders `children` at `url` under a router, for pages that read their address. */
export function RouterFrame({ url = "/", children }: { url?: string; children?: ReactNode }) {
  const [router] = useState(() => {
    const root = createRootRoute({ component: FrameRoot });
    const any = createRoute({ getParentRoute: () => root, path: "$", component: () => null });
    return createRouter({
      routeTree: root.addChildren([any]),
      history: createMemoryHistory({ initialEntries: [url] }),
    });
  });
  return (
    <FrameChildren.Provider value={children}>
      <RouterProvider router={router} />
    </FrameChildren.Provider>
  );
}

/** Mounts `routes` (plus `/elsewhere`) on a memory router at `url`. */
export async function mountListRoutes(routes: readonly ListRoute[], url: string) {
  forgetListSearches();
  const root = createRootRoute({ component: Outlet });
  const children = [
    ...routes.map((each) =>
      createRoute({ getParentRoute: () => root, path: each.path, component: () => each.render() }),
    ),
    createRoute({
      getParentRoute: () => root,
      path: "/elsewhere",
      component: () => <h1>Elsewhere</h1>,
    }),
  ];
  const router = createRouter({
    routeTree: root.addChildren(children),
    history: createMemoryHistory({ initialEntries: [url] }),
  });
  const container = document.createElement("div");
  document.body.append(container);
  const reactRoot = createRoot(container);
  await act(async () => {
    await router.load();
    reactRoot.render(<RouterProvider router={router} />);
  });
  await settle();
  return {
    router,
    container,
    /** The first search box on the page, as the person sees it. */
    searchbox: () =>
      container.querySelector<HTMLInputElement>('input[type="search"], [role="searchbox"]'),
    /** Types `value` into `input` (or the page's search box), as a person would. */
    async type(value: string, input?: HTMLInputElement | null) {
      const field = input ?? this.searchbox();
      if (!field) throw new Error("Missing search box");
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      await act(async () => {
        setter.call(field, value);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await settle();
    },
    /** Leaves for another page, as opening an item does. */
    async leave(href = "/elsewhere") {
      await act(async () => {
        await router.navigate({ href });
      });
      await settle();
    },
    /** The browser's Back. */
    async back() {
      await act(async () => {
        router.history.back();
      });
      await settle(5);
    },
    search: () => new URLSearchParams(router.state.location.searchStr),
    text: () => container.textContent ?? "",
    async unmount() {
      await act(async () => reactRoot.unmount());
      container.remove();
      forgetListSearches();
    },
  };
}
