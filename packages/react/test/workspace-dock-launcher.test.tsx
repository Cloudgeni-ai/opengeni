import { describe, expect, mock, test } from "bun:test";
import { flush, registerDom, renderComponent } from "./render-hook";
import { dropdownMenuStub } from "./dropdown-menu-stub";

registerDom();

mock.module("../src/ui/dropdown-menu", dropdownMenuStub);

const { act, useState } = await import("react");
const { WorkspaceDock } = await import("../src/components/workspace-dock");
const { panelToolShortcut } = await import("../src/app/lib/panel-tools");

async function click(element: Element | null): Promise<void> {
  expect(element).not.toBeNull();
  await act(async () => {
    element!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

const TABS = [
  { id: "changes", label: "Changes", optional: true, content: <div>Changes content</div> },
  { id: "files", label: "Files", optional: true, content: <div>Files content</div> },
  { id: "details", label: "Details", optional: true, content: <div>Details content</div> },
];

describe("WorkspaceDock launcher", () => {
  test("lists the tools, opens one at a time by name, and its one close shows the list again", async () => {
    // Like the session panel: the list shows until a tool is picked, and
    // again once the open tool is closed.
    function Host(props: { request: { toolId: string; requestId: number } | null }) {
      const [picked, setPicked] = useState(false);
      return (
        <WorkspaceDock
          autoSaveId="og.test.workspace-dock-launcher"
          essentials
          launcher
          landing={!picked}
          onActiveTabChange={() => setPicked(true)}
          onStripEmptied={() => setPicked(false)}
          tabScope="chat-a"
          primary={<div>Chat pane</div>}
          tabs={TABS}
          toolShortcut={(id) => (id === "files" ? "⌥⌘2" : undefined)}
          toolRequest={props.request}
        />
      );
    }
    const dock = (request: { toolId: string; requestId: number } | null) => (
      <Host request={request} />
    );
    const rendered = await renderComponent(dock(null));
    const listed = () =>
      [...rendered.container.querySelectorAll<HTMLElement>("[data-dock-landing-tab]")].map((item) =>
        item.getAttribute("data-dock-landing-tab"),
      );
    expect(rendered.container.querySelector("[data-dock-launcher]")).not.toBeNull();
    expect(listed()).toEqual(["changes", "files", "details"]);
    // A short window scrolls the list rather than clipping it; auto margins
    // centre it only when it fits.
    const launcher = rendered.container.querySelector<HTMLElement>("[data-dock-launcher]");
    expect(launcher?.className).toContain("overflow-y-auto");
    expect(launcher?.className).not.toContain("justify-center");
    expect(launcher?.querySelector("ul")?.className).toContain("my-auto");
    // The shortcut sits beside its tool.
    expect(
      rendered.container.querySelector('[data-dock-landing-tab="files"]')?.textContent,
    ).toContain("⌥⌘2");
    // No tab strip, ever.
    expect(rendered.container.querySelector('[role="tab"]')).toBeNull();

    await click(rendered.container.querySelector('[data-dock-landing-tab="details"]'));
    await flush();
    expect(rendered.container.querySelector("[data-dock-launcher]")).toBeNull();
    expect(
      rendered.container
        .querySelector("[data-dock-tool-current]")
        ?.getAttribute("data-dock-tool-current"),
    ).toBe("details");
    expect(rendered.container.querySelector('[role="tab"]')).toBeNull();
    expect(rendered.container.textContent ?? "").toContain("Details content");
    // With no tabs drawn, the open tool is named by its own name.
    const panel = rendered.container.querySelector('[role="tabpanel"]:not([hidden])');
    expect(panel?.getAttribute("aria-labelledby")).toBeNull();
    expect(panel?.getAttribute("aria-label")).toBe("Details");

    // Switching by name: the switcher lists every tool.
    await click(rendered.container.querySelector('[data-dock-menu-tab="files"]'));
    await flush();
    expect(
      rendered.container
        .querySelector("[data-dock-tool-current]")
        ?.getAttribute("data-dock-tool-current"),
    ).toBe("files");

    // One close control in the header (no separate close-tool and hide).
    expect(rendered.container.querySelectorAll("[data-dock-close]")).toHaveLength(1);
    expect(rendered.container.querySelector("[data-dock-tool-close]")).toBeNull();
    // Closing the tool hides the panel and shows the list next time.
    await click(rendered.container.querySelector("[data-dock-close]"));
    await flush();
    expect(rendered.container.querySelector("[data-dock-launcher]")).not.toBeNull();
    expect(rendered.container.querySelector("[data-dock-tool-current]")).toBeNull();

    // A shortcut's request opens its tool, and a repeat of the same request is ignored.
    await rendered.rerender(dock({ toolId: "changes", requestId: 1 }));
    await flush();
    expect(
      rendered.container
        .querySelector("[data-dock-tool-current]")
        ?.getAttribute("data-dock-tool-current"),
    ).toBe("changes");
    await click(rendered.container.querySelector("[data-dock-close]"));
    await flush();
    await rendered.rerender(dock({ toolId: "changes", requestId: 1 }));
    await flush();
    expect(rendered.container.querySelector("[data-dock-launcher]")).not.toBeNull();
    await rendered.unmount();
  });

  test("each tool keeps its shortcut number whichever tools a chat has", () => {
    const files = panelToolShortcut("files");
    const details = panelToolShortcut("details");
    expect(files).toBeDefined();
    expect(details).toBeDefined();
    expect(files).not.toBe(details);
    expect(panelToolShortcut("linked")).toBeUndefined();
  });

  test("on a phone, the overlay's close closes the tool, so the panel comes back on its list", async () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes("max-width"),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof window.matchMedia;
    function Host() {
      const [picked, setPicked] = useState(false);
      const [collapsed, setCollapsed] = useState(false);
      return (
        <>
          <button type="button" data-test-reopen onClick={() => setCollapsed(false)} />
          <WorkspaceDock
            autoSaveId="og.test.workspace-dock-launcher-narrow"
            essentials
            launcher
            landing={!picked}
            onActiveTabChange={() => setPicked(true)}
            onStripEmptied={() => setPicked(false)}
            collapsed={collapsed}
            onCollapsedChange={setCollapsed}
            tabScope="chat-a"
            primary={<div>Chat pane</div>}
            tabs={TABS}
          />
        </>
      );
    }
    try {
      const rendered = await renderComponent(<Host />);
      await flush();
      await click(rendered.container.querySelector('[data-dock-landing-tab="details"]'));
      await flush();
      const close = rendered.container.querySelector("[data-dock-close]");
      expect(close?.getAttribute("aria-label")).toContain("Details");
      await click(close);
      await flush();
      await click(rendered.container.querySelector("[data-test-reopen]"));
      await flush();
      expect(rendered.container.querySelector("[data-dock-launcher]")).not.toBeNull();
      expect(rendered.container.querySelector("[data-dock-tool-current]")).toBeNull();
      await rendered.unmount();
    } finally {
      window.matchMedia = original;
    }
  });
});
