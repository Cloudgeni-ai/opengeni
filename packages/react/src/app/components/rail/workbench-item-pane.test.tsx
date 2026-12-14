import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";

import type { PaneItem, Workbench } from "../../lib/workbench";
import type { LayoutNode } from "../../lib/workbench-layout";

// Each AppPage instance gets its own id, as its state (an open chat) would.
let instances = 0;
// The last pane-local location callback an AppPage was given.
let paneLocation: ((href: string) => void) | undefined;
mock.module("../../routes/app-page-view", () => ({
  AppPage: (props: {
    appId: string;
    siteHref: string;
    onPaneLocationChange?: (href: string) => void;
  }) => {
    const [instance] = useState(() => (instances += 1));
    paneLocation = props.onPaneLocationChange;
    return <div data-app={props.appId} data-href={props.siteHref} data-instance={instance} />;
  },
}));

beforeAll(() => {
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  GlobalRegistrator.unregister();
});

const APP_A = "4d5e6f7a-8b9c-4d4e-9f5a-6b7c8d9e0f1a";
const APP_B = "5e6f7a8b-9c0d-4e5f-8a6b-7c8d9e0f1a2b";

test("another app dropped on an app pane starts fresh; the same app keeps its state", async () => {
  const { default: WorkbenchItemPane } = await import("./workbench-item-pane");
  const workbench = {
    workspaceId: "0f1e2d3c-4b5a-4968-8776-655443322110",
    focusedPaneRef: () => "p1",
  } as unknown as Workbench;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const show = async (item: PaneItem) => {
    await act(async () => {
      root.render(<WorkbenchItemPane paneId="p1" item={item} workbench={workbench} />);
    });
    for (let tries = 0; tries < 50 && !container.querySelector("[data-app]"); tries++)
      await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    return container.querySelector("[data-app]")!;
  };
  const first = await show({ kind: "app", appId: APP_A });
  const instance = first.getAttribute("data-instance");
  expect(first.getAttribute("data-href")).toBe("/");
  // Shown again (as when the pane moves): the same page, its state kept.
  expect((await show({ kind: "app", appId: APP_A })).getAttribute("data-instance")).toBe(instance);
  // Another app in its place: a new page, nothing carried over.
  const next = await show({ kind: "app", appId: APP_B });
  expect(next.getAttribute("data-app")).toBe(APP_B);
  expect(next.getAttribute("data-instance")).not.toBe(instance);
  // An app opened at one of its pages shows that page.
  const atPage = await show({ kind: "app", appId: APP_B, href: "/reports?tab=monthly" });
  expect(atPage.getAttribute("data-href")).toBe("/reports?tab=monthly");
  act(() => root.unmount());
});

test("an app's own moves in a pane update that pane's page, not the address", async () => {
  const { default: WorkbenchItemPane } = await import("./workbench-item-pane");
  let layout: LayoutNode = {
    type: "split",
    id: "s",
    direction: "row",
    children: [
      { type: "pane", id: "main", item: null },
      { type: "pane", id: "p1", item: { kind: "app", appId: APP_A, href: "/reports" } },
    ],
    sizes: [0.5, 0.5],
  };
  const workbench = {
    workspaceId: "0f1e2d3c-4b5a-4968-8776-655443322110",
    focusedPaneRef: () => "p1",
    change: (next: (current: LayoutNode) => LayoutNode, options?: { whole?: boolean }) => {
      expect(options?.whole).toBe(true);
      layout = next(layout);
    },
  } as unknown as Workbench;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <WorkbenchItemPane
        paneId="p1"
        item={{ kind: "app", appId: APP_A, href: "/reports" }}
        workbench={workbench}
      />,
    );
  });
  for (let tries = 0; tries < 50; tries++) {
    if (paneLocation) break;
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  }
  const pane = () =>
    layout.type === "split" ? layout.children.find((child) => child.id === "p1") : null;
  paneLocation!("/admin?tab=users");
  expect(pane()).toEqual({
    type: "pane",
    id: "p1",
    item: { kind: "app", appId: APP_A, href: "/admin?tab=users" },
  });
  // The app's root is the app with no page.
  paneLocation!("/");
  expect(pane()).toEqual({ type: "pane", id: "p1", item: { kind: "app", appId: APP_A } });
  // An address the pane can't keep leaves it at its last page.
  paneLocation!("/reports");
  paneLocation!("//evil.example");
  paneLocation!(`/reports?f=${"x".repeat(2100)}`);
  expect(pane()).toEqual({
    type: "pane",
    id: "p1",
    item: { kind: "app", appId: APP_A, href: "/reports" },
  });
  act(() => root.unmount());
});
