import { afterAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";

import {
  connectedAgentDefaultPolicy,
  everydayPermissions,
  ORGANIZATION_PERMISSION_GROUPS,
  presetPermissions,
  type OrganizationAccessPolicy,
} from "@/lib/organization-access";

GlobalRegistrator.register();
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;
const { AccessPresetFields } = await import("./organization-access-fields");

afterAll(() => {
  GlobalRegistrator.unregister();
});

/** The fields with the parent's state, as the sign-in page holds it. */
async function render(initial: OrganizationAccessPolicy) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const seen: { policy: OrganizationAccessPolicy } = { policy: initial };
  let replace: (next: OrganizationAccessPolicy) => void = () => undefined;
  function Host() {
    const [policy, setPolicy] = useState(initial);
    seen.policy = policy;
    replace = setPolicy;
    return <AccessPresetFields policy={policy} onPolicyChange={setPolicy} />;
  }
  await act(async () => root.render(<Host />));
  const card = (label: string) =>
    Array.from(container.querySelectorAll<HTMLElement>('[role="radio"]')).find((each) =>
      each.textContent?.startsWith(label),
    );
  const checkbox = (label: string) =>
    Array.from(container.querySelectorAll<HTMLLabelElement>("label"))
      .find((each) => each.textContent === label)
      ?.parentElement?.parentElement?.querySelector<HTMLInputElement>('input[type="checkbox"]');
  const button = (label: string) =>
    Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (each) => each.textContent === label,
    );
  const click = async (element: HTMLElement | null | undefined) => {
    if (!element) throw new Error("Missing element");
    await act(async () => element.click());
  };
  const checked = () =>
    container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:checked').length;
  return {
    container,
    seen,
    card,
    checkbox,
    button,
    click,
    checked,
    replace: async (next: OrganizationAccessPolicy) => act(async () => replace(next)),
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe("access choice", () => {
  test("offers three presets, with permissions one click away and raw scopes off the page", async () => {
    const view = await render(connectedAgentDefaultPolicy());
    const cards = Array.from(view.container.querySelectorAll('[role="radio"]')).map(
      (each) => each.textContent ?? "",
    );
    expect(cards).toHaveLength(3);
    expect(cards[0]).toStartWith("Full access");
    expect(cards[1]).toStartWith("Everyday work");
    expect(cards[2]).toStartWith("Read only");
    // Today's sign-in default reads as Everyday work, with the same permissions.
    expect(view.card("Everyday work")?.getAttribute("aria-checked")).toBe("true");
    expect(view.checked()).toBe(0);
    await view.click(view.button("Choose permissions"));
    expect(view.checked()).toBe(everydayPermissions().length);
    expect(view.container.textContent).not.toContain("sessions:read");
    await view.unmount();
  });

  test("Full access and back starts from today's default, never everything", async () => {
    const view = await render(connectedAgentDefaultPolicy());
    await view.click(view.card("Full access"));
    expect(view.seen.policy.preset).toBe("full");
    await view.click(view.button("Choose permissions"));
    expect(view.checked()).toBe(everydayPermissions().length);
    expect([...view.seen.policy.permissions].sort()).toEqual([...everydayPermissions()].sort());
    await view.unmount();
  });

  test("Full access never overwrites the permissions picked one by one", async () => {
    const view = await render(connectedAgentDefaultPolicy());
    await view.click(view.button("Choose permissions"));
    const everyday = everydayPermissions().length;
    expect(view.checked()).toBe(everyday);
    // Untick one, then pass through Full access.
    await view.click(view.checkbox("Start sessions"));
    expect(view.checked()).toBe(everyday - 1);
    expect(view.seen.policy.permissions).not.toContain("sessions:create");
    await view.click(view.card("Full access"));
    expect(view.seen.policy.preset).toBe("full");
    expect(view.button("Choose permissions")).toBeDefined();
    // Back to choosing: the own picks, not everything.
    await view.click(view.button("Choose permissions"));
    expect(view.checked()).toBe(everyday - 1);
    expect(view.seen.policy.preset).toBe("custom");
    expect(view.seen.policy.permissions).not.toContain("sessions:create");
    expect(view.seen.policy.permissions).not.toContain("members:manage");
    // No card claims a custom set.
    for (const label of ["Full access", "Everyday work", "Read only"])
      expect(view.card(label)?.getAttribute("aria-checked")).toBe("false");
    await view.unmount();
  });

  test("the checklist starts from the access it opened with", async () => {
    const view = await render({
      preset: "read_only",
      permissions: presetPermissions("read_only"),
      workspaceScope: { kind: "all" },
    });
    await view.click(view.button("Choose permissions"));
    const shown = new Set(ORGANIZATION_PERMISSION_GROUPS.flatMap((group) => group.permissions));
    const readOnlyShown = presetPermissions("read_only").filter((permission) =>
      shown.has(permission),
    );
    expect(view.checked()).toBe(readOnlyShown.length);
    expect([...view.seen.policy.permissions].sort()).toEqual([...readOnlyShown].sort());
    await view.unmount();
  });

  test("permissions the checklist doesn't show are never sent from it", async () => {
    const view = await render({
      preset: "full",
      permissions: presetPermissions("full"),
      workspaceScope: { kind: "all" },
    });
    await view.click(view.button("Choose permissions"));
    const shown = new Set(ORGANIZATION_PERMISSION_GROUPS.flatMap((group) => group.permissions));
    expect(view.seen.policy.preset).toBe("custom");
    expect(view.seen.policy.permissions.every((permission) => shown.has(permission))).toBe(true);
    expect(view.checked()).toBe(view.seen.policy.permissions.length);
    await view.unmount();
  });

  test("a saved custom set that opens in the checklist drops hidden permissions on the next tick", async () => {
    const view = await render({
      preset: "custom",
      permissions: ["sessions:read", "agents:read"],
      workspaceScope: { kind: "all" },
    });
    expect(view.button("Choose permissions")).toBeUndefined();
    await view.click(view.checkbox("Start sessions"));
    expect([...view.seen.policy.permissions].sort()).toEqual(["sessions:create", "sessions:read"]);
    await view.unmount();
  });

  test("a preset sends its exact permissions; Everyday work goes as Custom", async () => {
    const view = await render(connectedAgentDefaultPolicy());
    await view.click(view.card("Read only"));
    expect(view.seen.policy.preset).toBe("read_only");
    await view.click(view.card("Everyday work"));
    expect(view.seen.policy.preset).toBe("custom");
    expect([...view.seen.policy.permissions].sort()).toEqual([...everydayPermissions()].sort());
    await view.unmount();
  });

  test("access replaced from outside starts over", async () => {
    const view = await render(connectedAgentDefaultPolicy());
    await view.click(view.button("Choose permissions"));
    await view.click(view.checkbox("Start sessions"));
    await view.replace(connectedAgentDefaultPolicy());
    expect(view.card("Everyday work")?.getAttribute("aria-checked")).toBe("true");
    await view.click(view.button("Choose permissions"));
    expect(view.checked()).toBe(everydayPermissions().length);
    await view.unmount();
  });
});
