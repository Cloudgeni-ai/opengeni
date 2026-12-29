import { afterAll, afterEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { AppPackageUpgradePlan } from "@opengeni/contracts";
import type { Root } from "react-dom/client";
import type { UpgradeSource } from "../src/app/components/artifacts/app-package";

GlobalRegistrator.register();
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UpgradeAppDialog, useAppUpgrade } =
  await import("../src/app/components/artifacts/app-package");
const { AppContext } = await import("../src/app/app-context");

afterAll(() => GlobalRegistrator.unregister());

let mounted: { root: Root; container: HTMLElement } | null = null;
afterEach(async () => {
  if (!mounted) return;
  const current = mounted;
  await act(async () => current.root.unmount());
  current.container.remove();
  mounted = null;
});

// A saved state whose only difference is who a collection is for, which
// going back never clears: nothing to restore, and the plan says why.
const plan: AppPackageUpgradePlan = {
  version: { changed: false, html: false, source: false, tools: false },
  tools: { added: [], removed: [] },
  collections: { added: [], changed: [], unchanged: ["tasks"], kept: [] },
  migrations: { applied: [], new: [], conflicting: [] },
  queries: { added: [], changed: [], removed: [], unchanged: [] },
  syncs: { added: [], changed: [], unchanged: [], kept: [] },
  destructive: [],
  conflicts: [],
  problems: [
    {
      part: "collection",
      name: "tasks",
      reason:
        "Stays for workspace members only: the saved state didn't say who it is for, so the choice made since is kept",
    },
  ],
};

async function show(source: UpgradeSource, shown: AppPackageUpgradePlan = plan) {
  const calls: boolean[] = [];
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  mounted = { root, container };
  await act(async () =>
    root.render(
      <UpgradeAppDialog
        state={{ phase: "ready", source, plan: shown, key: "k" }}
        onOpenChange={() => {}}
        onUpgrade={async (allowDestructive) => {
          calls.push(allowDestructive);
        }}
      />,
    ),
  );
  const buttons = [...document.body.querySelectorAll("button")];
  return { calls, text: document.body.textContent ?? "", buttons };
}

test("going back to a saved state with nothing to restore says what is kept and offers to move past it", async () => {
  const { calls, text, buttons } = await show({
    kind: "previous",
    title: "Team board",
    version: null,
    request: { previous: "s1" },
  });
  expect(text).toContain("Restore previous version");
  expect(text).toContain(
    "Nothing in this saved state changes the app now. Move past it so that Restore previous version goes back to the saved state before it.",
  );
  expect(text).toContain(
    "tasks: Stays for workspace members only: the saved state didn't say who it is for",
  );
  expect(text).not.toContain("already matches");
  const move = buttons.find((button) => button.textContent === "Move past it");
  expect(move?.disabled).toBe(false);
  await act(async () => {
    move!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(calls).toEqual([false]);
});

test("going back with only another app's package to confirm is an ordinary restore, behind its confirmation", async () => {
  const { calls, text, buttons } = await show(
    { kind: "previous", title: "Team board", version: null, request: { previous: "s1" } },
    { ...plan, destructive: [{ part: "package", reason: "This package is from a different app" }] },
  );
  expect(text).toContain("This package is from a different app");
  expect(text).not.toContain("Nothing in this saved state");
  expect(buttons.some((button) => button.textContent === "Move past it")).toBe(false);
  const restore = buttons.find((button) => button.textContent === "Restore");
  expect(restore?.disabled).toBe(true);
  const confirm = document.body.querySelector<HTMLElement>('[aria-label="Apply these changes"]');
  await act(async () => confirm!.click());
  const enabled = [...document.body.querySelectorAll("button")].find(
    (button) => button.textContent === "Restore",
  );
  expect(enabled?.disabled).toBe(false);
  await act(async () => {
    enabled!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(calls).toEqual([true]);
});

test("going back with a conflict and nothing else keeps Restore disabled", async () => {
  const { text, buttons } = await show(
    { kind: "previous", title: "Team board", version: null, request: { previous: "s1" } },
    {
      ...plan,
      conflicts: [{ part: "migration", name: "create_items", reason: "Changed since it ran" }],
    },
  );
  expect(text).toContain("create_items: Changed since it ran");
  expect(text).not.toContain("Nothing in this saved state");
  expect(buttons.some((button) => button.textContent === "Move past it")).toBe(false);
  expect(buttons.find((button) => button.textContent === "Restore")?.disabled).toBe(true);
});

test("a package the app already matches has nothing to do", async () => {
  const { text, buttons } = await show({
    kind: "file",
    title: "Team board",
    request: { package: {} },
  });
  expect(text).toContain("This app already matches the package.");
  expect(buttons.some((button) => button.textContent === "Move past it")).toBe(false);
  const upgrade = buttons.find((button) => button.textContent === "Upgrade");
  expect(upgrade?.disabled).toBe(true);
});

// The real hook and dialog with a client that records what it sends: moving
// past only names the saved state to skip; it never asks to apply it, so a
// stale dialog can't restore anything over a newer change.
const sent: unknown[] = [];
const fakeContext = {
  client: {
    upgradeAppPackage: async (_workspaceId: string, _appId: string, request: unknown) => {
      sent.push(request);
      return { plan, notUpgraded: [], upgraded: {}, applied: false, dryRun: true };
    },
  },
} as never;

test("moving past a saved state sends only the saved state to skip", async () => {
  let start: ((appId: string, source: UpgradeSource) => Promise<void>) | null = null;
  function Harness() {
    const upgrade = useAppUpgrade("w1");
    start = upgrade?.start ?? null;
    return upgrade?.element ?? null;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  mounted = { root, container };
  await act(async () =>
    root.render(
      <AppContext.Provider value={fakeContext}>
        <Harness />
      </AppContext.Provider>,
    ),
  );
  await act(async () => {
    await start!("a1", {
      kind: "previous",
      title: "Team board",
      version: null,
      request: { previous: "3f0f3c8e-6a4f-4b8e-9d3c-2f0a1b2c3d4e" },
    });
  });
  const move = [...document.body.querySelectorAll("button")].find(
    (button) => button.textContent === "Move past it",
  );
  expect(move?.disabled).toBe(false);
  await act(async () => {
    move!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(sent).toHaveLength(2);
  expect(sent[0]).toEqual({ previous: "3f0f3c8e-6a4f-4b8e-9d3c-2f0a1b2c3d4e", dryRun: true });
  expect(sent[1]).toEqual({
    skipPrevious: "3f0f3c8e-6a4f-4b8e-9d3c-2f0a1b2c3d4e",
    idempotencyKey: expect.any(String),
  });
});
