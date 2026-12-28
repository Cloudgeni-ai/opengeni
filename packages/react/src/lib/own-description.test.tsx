import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { ReactElement } from "react";
import type { Root } from "react-dom/client";

// Register the DOM before React DOM and Radix load, so Radix uses real layout effects.
GlobalRegistrator.register();
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;
const { act, createRef } = await import("react");
const { createRoot } = await import("react-dom/client");
const { SessionGroup } = await import("../app/components/rail/session-list/group");
const { DisabledReason, ReasonTooltip } = await import("../ui/disabled-reason");
const { StatusBadge } = await import("../ui/status-badge");
const { IconButton } = await import("../ui/icon-button");
const { NavItem } = await import("../ui/settings-nav");
const { SelectMenu } = await import("../ui/select-menu");
const { TooltipProvider } = await import("../ui/tooltip");

afterAll(() => GlobalRegistrator.unregister());

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const REASON = "Only an admin can change this.";
const render = (element: ReactElement) => act(async () => root.render(element));
async function openTooltip(trigger: HTMLElement) {
  await act(async () => {
    trigger.focus();
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
  expect(document.querySelector('[role="tooltip"]')).not.toBeNull();
}
const described = (trigger: HTMLElement) =>
  (trigger.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent);

describe("an open tooltip doesn't repeat a control's own description", () => {
  test("a disabled control keeps its hint and its reason, once each", async () => {
    await render(
      <>
        <DisabledReason reason={REASON}>
          <button type="button" aria-describedby="hint">
            Save
          </button>
        </DisabledReason>
        <span id="hint">Saves for everyone.</span>
      </>,
    );
    const button = container.querySelector("button")!;
    await openTooltip(button);
    expect(described(button)).toEqual(["Saves for everyone.", REASON]);
  });

  test("a status badge whose text already holds the reason gets no description", async () => {
    await render(<StatusBadge status="unavailable" reason={REASON} />);
    const badge = container.querySelector<HTMLElement>('[data-slot="status-badge"]')!;
    await openTooltip(badge);
    expect(badge.hasAttribute("aria-describedby")).toBe(false);
  });

  test("a project's section toggle is described once", async () => {
    const toggle = mock();
    const props = {
      label: "Launch",
      channelHeader: true,
      sectionExpanded: false,
      onToggleSection: toggle,
      project: { id: "p1", name: "Launch", description: "Everything for launch." },
      nodes: [],
      flat: [],
      channels: [],
      expanded: new Set(),
      childPages: new Map(),
      localDeliveryAttention: new Map(),
      activeSessionId: null,
      focusIndex: -1,
      allowNewSession: false,
    } as unknown as Parameters<typeof SessionGroup>[0];
    await render(
      <TooltipProvider>
        <SessionGroup {...props} />
      </TooltipProvider>,
    );
    const button = container.querySelector<HTMLElement>("button[aria-expanded]")!;
    expect(described(button)).toEqual(["Everything for launch."]);
    await openTooltip(button);
    expect(described(button)).toEqual(["Everything for launch."]);
    await act(async () => button.click());
    expect(toggle).toHaveBeenCalledTimes(1);
  });

  test("a collapsed nav item isn't described by its own name", async () => {
    await render(<NavItem href="/schedules" label="Schedules" icon={<svg />} collapsed />);
    const link = container.querySelector("a")!;
    await openTooltip(link);
    expect(link.textContent).toBe("Schedules");
    expect(link.hasAttribute("aria-describedby")).toBe(false);
  });

  test("an icon menu isn't described by its own name", async () => {
    await render(
      <SelectMenu
        trigger="icon"
        variant="combobox"
        aria-label="Add a tool"
        options={[{ value: "a", label: "A" }]}
        value={null}
        onValueChange={() => {}}
      />,
    );
    const button = container.querySelector("button")!;
    await openTooltip(button);
    expect(button.getAttribute("aria-label")).toBe("Add a tool");
    expect(button.hasAttribute("aria-describedby")).toBe(false);
  });

  test("a control without a description still gets the tooltip's, with its ref and clicks", async () => {
    await render(<IconButton label="Edit agent">x</IconButton>);
    const icon = container.querySelector("button")!;
    await openTooltip(icon);
    expect(icon.getAttribute("aria-describedby")).toBe(
      document.querySelector('[role="tooltip"]')!.id,
    );

    const ref = createRef<HTMLButtonElement>();
    const click = mock();
    await render(
      <ReasonTooltip reason={REASON} openOnClick={false}>
        <button ref={ref} type="button" onClick={click}>
          Info
        </button>
      </ReasonTooltip>,
    );
    const button = container.querySelector("button")!;
    expect(ref.current).toBe(button);
    await openTooltip(button);
    expect(button.getAttribute("aria-describedby")).toBe(
      document.querySelector('[role="tooltip"]')!.id,
    );
    await act(async () => button.click());
    expect(click).toHaveBeenCalledTimes(1);
  });
});
