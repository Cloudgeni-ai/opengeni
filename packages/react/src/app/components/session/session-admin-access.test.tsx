import { expect, test } from "bun:test";
import type { SessionAdminAccess } from "@opengeni/sdk";
import { act } from "react";

import { registerDom, renderComponent } from "../../../../test/render-hook";

registerDom();

const { GrantSessionAdminAccessDialog } = await import("./session-admin-access");

const none = { active: false, grantedBy: null, grantedAt: null, expiresAt: null };
const state = (values: object = {}) =>
  ({
    ...none,
    allowed: true,
    canGrant: true,
    canRevoke: false,
    workspaceAccess: none,
    ended: null,
    ...values,
  }) as SessionAdminAccess;

const buttons = () => [...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button")];
const labelled = (label: string) => buttons().find((each) => each.textContent?.trim() === label);
const chosen = () =>
  buttons()
    .filter((each) => each.getAttribute("aria-checked") === "true")
    .map((each) => each.textContent);
const press = async (button: HTMLElement | undefined) => await act(async () => button!.click());
const words = () => document.querySelector("[role=dialog]")?.textContent ?? "";

async function openDialog(value: SessionAdminAccess, initialReach?: "workspace" | "everywhere") {
  const given: unknown[] = [];
  const control = {
    state: value,
    busy: false,
    grant: async (...choice: unknown[]) => void given.push(choice),
    approve: async () => {},
    revoke: () => {},
    dismissEnded: () => {},
  };
  const view = await renderComponent(
    <GrantSessionAdminAccessDialog
      control={control}
      open
      onOpenChange={() => {}}
      initialReach={initialReach}
    />,
  );
  return { given, close: view.unmount };
}

test("with nothing given yet, the person chooses how far it reaches", async () => {
  const { given, close } = await openDialog(state());
  const give = () => labelled("Give full access")!;
  expect(chosen()).toEqual([]);
  expect(give().disabled).toBe(true);
  expect(words()).toContain("still asks you before it reads or changes anything outside it");
  // Enter in the form gives nothing either.
  await act(async () => {
    const form = document.querySelector("[role=dialog] form")!;
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(given).toEqual([]);

  await press(labelled("This workspace"));
  expect(chosen()).toEqual(["This workspace", "No limit"]);
  expect(words()).toContain("or reads or changes anything outside it");
  await press(labelled("Everywhere"));
  expect(chosen()).toEqual(["Everywhere", "1 hour"]);
  await press(give());
  expect(given).toEqual([["everywhere", "1"]]);
  await close();
});

test("a time limit chosen first is kept, and is not enough by itself", async () => {
  const { given, close } = await openDialog(state());
  await press(labelled("8 hours"));
  expect(chosen()).toEqual(["8 hours"]);
  expect(labelled("Give full access")!.disabled).toBe(true);
  await press(labelled("This workspace"));
  expect(chosen()).toEqual(["This workspace", "8 hours"]);
  await press(labelled("Give full access"));
  expect(given).toEqual([["workspace", "8"]]);
  await close();
});

test("access that is on or just ended keeps its reach", async () => {
  const here = state({ canRevoke: true, workspaceAccess: { ...none, active: true } });
  const everywhere = state({ canRevoke: true, active: true });
  const ended = (reach: string) => state({ ended: { reach, endedAt: "2026-12-26T10:00:00.000Z" } });
  for (const [value, initialReach, reach, duration] of [
    [here, undefined, "This workspace", "No limit"],
    [everywhere, undefined, "Everywhere", "1 hour"],
    [ended("workspace"), undefined, "This workspace", "No limit"],
    [ended("everywhere"), undefined, "Everywhere", "1 hour"],
    // "Give it again" while the workspace's own access is still on.
    [here, "everywhere", "Everywhere", "1 hour"],
  ] as const) {
    const { close } = await openDialog(value, initialReach);
    expect(chosen()).toEqual([reach, duration]);
    expect((labelled("Save") ?? labelled("Give full access"))!.disabled).toBe(false);
    await close();
  }
});

test("a server that only gives it everywhere asks only how long", async () => {
  const { given, close } = await openDialog(state({ workspaceAccess: undefined }));
  expect(labelled("This workspace")).toBeUndefined();
  expect(chosen()).toEqual(["1 hour"]);
  await press(labelled("Give full access"));
  expect(given).toEqual([["everywhere", "1"]]);
  await close();
});
