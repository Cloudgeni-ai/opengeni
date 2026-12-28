/* ----------------------------------------------------------------------------
   `OpenGeniProvider` `toolRows="static"`: every tool-call row, stock or custom,
   is a single line that never opens; a row that shows a failure still opens,
   because its body is the only place the error shows. Non-tool rows and the
   default (`"expandable"`) are unchanged.
   -------------------------------------------------------------------------- */
import { describe, expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import { flush, registerDom, renderComponent } from "./render-hook";
import { fakeClient, WORKSPACE_ID } from "./fake-client";
import { OpenGeniProvider } from "../src/provider";
import {
  ActivityDisclosure,
  ActivityRail,
  createToolRegistry,
  defaultToolRegistry,
  type ActivityItem,
  type ToolCallItem,
  type ToolRendererProps,
} from "../src/timeline";
import { ToolRowsProvider } from "../src/timeline/tool-details";
import { DisclosureDefaultsProvider } from "../src/timeline/disclosure-context";
import { isStaticToolRow } from "../src/timeline-model";

registerDom();

describe("isStaticToolRow (shared with the native timeline)", () => {
  test("only static rows without a failure or a result stay closed", () => {
    expect(isStaticToolRow("expandable", {})).toBe(false);
    expect(isStaticToolRow("static", {})).toBe(true);
    expect(isStaticToolRow("static", { failed: true })).toBe(false);
    expect(isStaticToolRow("static", { iconTone: "failed" })).toBe(false);
    expect(isStaticToolRow("static", { chipTone: "bad" })).toBe(false);
    expect(isStaticToolRow("static", { defaultOpen: true })).toBe(false);
    expect(isStaticToolRow("static", { iconTone: "accent", chipTone: "muted" })).toBe(true);
  });

  test("a failure keeps only a row that can open from staying static", () => {
    expect(isStaticToolRow("static", { failed: true, expandable: true })).toBe(false);
    expect(isStaticToolRow("static", { failed: true, expandable: false })).toBe(true);
    expect(isStaticToolRow("static", { chipTone: "bad", expandable: false })).toBe(true);
    expect(isStaticToolRow("static", { defaultOpen: true, expandable: false })).toBe(false);
  });
});

function toolItem(overrides: Partial<ToolCallItem>): ToolCallItem {
  return {
    kind: "tool-call",
    id: "tc-1",
    turnId: "turn-1",
    callId: "call-1",
    name: "exec_command",
    arguments: {},
    output: undefined,
    raw: undefined,
    status: "complete",
    occurredAt: new Date(0).toISOString(),
    ...overrides,
  };
}

const openedPage = toolItem({
  id: "page",
  name: "web_search_call",
  raw: {
    type: "hosted_tool_call",
    status: "completed",
    providerData: { action: { type: "open_page", url: "https://example.com/rules" } },
  },
});

const mcpLookup = toolItem({
  id: "lookup",
  name: "crm__find_customer",
  arguments: JSON.stringify({ name: "Ada" }),
  output: JSON.stringify({ id: "c-1", name: "Ada" }),
});

const failedCommand = toolItem({
  id: "failed",
  name: "exec_command",
  arguments: JSON.stringify({ cmd: "npm test" }),
  output: "build exploded",
  status: "failed",
});

const badExit = toolItem({
  id: "exit",
  name: "exec_command",
  arguments: JSON.stringify({ cmd: "npm test" }),
  output: "Process exited with code 1\nOutput:\nassertion failed",
});

function rows(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>('[role="button"]')];
}

async function renderRail(
  items: ActivityItem[],
  wrap: (node: ReactNode) => ReactNode = (node) => node,
  registry = defaultToolRegistry,
) {
  const r = await renderComponent(
    <>{wrap(<ActivityRail items={items} toolRegistry={registry} />)}</>,
  );
  await flush(5);
  return r;
}

const asStatic = (node: ReactNode) => <ToolRowsProvider value="static">{node}</ToolRowsProvider>;

describe("toolRows", () => {
  test("by default a tool-call row with details opens", async () => {
    const r = await renderRail([openedPage, mcpLookup]);
    const [row, lookup] = rows(r.container);
    expect(lookup).toBeDefined();
    await act(async () => row!.click());
    expect(row!.getAttribute("aria-expanded")).toBe("true");
    await r.unmount();
  });

  test("static keeps stock tool-call rows a line without a toggle", async () => {
    const r = await renderRail([openedPage, mcpLookup], asStatic);
    expect(r.container.textContent).toContain("Opened web page");
    expect(rows(r.container)).toHaveLength(0);
    expect(r.container.querySelector("[aria-expanded]")).toBeNull();
    await r.unmount();
  });

  test("static still lets a failed row open to show its error", async () => {
    const r = await renderRail([openedPage, failedCommand], asStatic);
    const toggles = rows(r.container);
    expect(toggles).toHaveLength(1);
    expect(toggles[0]!.getAttribute("data-status")).toBe("failed");
    await act(async () => toggles[0]!.click());
    expect(r.container.textContent).toContain("build exploded");
    await r.unmount();
  });

  test("static still lets a row that exited badly open", async () => {
    const r = await renderRail([badExit], asStatic);
    const toggles = rows(r.container);
    expect(toggles).toHaveLength(1);
    await act(async () => toggles[0]!.click());
    expect(r.container.textContent).toContain("assertion failed");
    await r.unmount();
  });

  test("static applies to a custom renderer, which keeps its own expandable={false}", async () => {
    function Custom({ item }: ToolRendererProps) {
      return (
        <ActivityDisclosure icon={<span>i</span>} title={`custom ${item.id}`}>
          <div>custom body</div>
        </ActivityDisclosure>
      );
    }
    function NeverOpens({ item }: ToolRendererProps) {
      return (
        <ActivityDisclosure
          icon={<span>i</span>}
          title={`closed ${item.id}`}
          failed
          expandable={false}
        >
          <div>never shown</div>
        </ActivityDisclosure>
      );
    }
    const registry = createToolRegistry([], defaultToolRegistry.fallback, {
      entries: [
        { match: "name", name: "custom_tool", render: Custom },
        { match: "name", name: "closed_tool", render: NeverOpens },
      ],
    });
    const custom = toolItem({ id: "c", name: "custom_tool" });
    const closed = toolItem({ id: "x", name: "closed_tool", status: "failed" });

    const open = await renderRail([custom, closed], (node) => node, registry);
    expect(rows(open.container)).toHaveLength(1);
    await open.unmount();

    const shut = await renderRail([custom, closed], asStatic, registry);
    expect(shut.container.textContent).toContain("custom c");
    expect(rows(shut.container)).toHaveLength(0);
    await shut.unmount();
  });

  test("static keeps a failed expandable={false} row a line even when its line is cut off", async () => {
    function FailedLine({ item }: ToolRendererProps) {
      return (
        <ActivityDisclosure
          icon={<span>i</span>}
          title={`a failed step whose title is far too long for one narrow line ${item.id}`}
          failed
          expandable={false}
        />
      );
    }
    const registry = createToolRegistry([], defaultToolRegistry.fallback, {
      entries: [{ match: "name", name: "failed_line", render: FailedLine }],
    });
    const item = toolItem({ id: "f", name: "failed_line", status: "failed" });
    // A narrow width: every line is cut off.
    const proto = HTMLElement.prototype;
    const scrollWidth = Object.getOwnPropertyDescriptor(proto, "scrollWidth");
    const clientWidth = Object.getOwnPropertyDescriptor(proto, "clientWidth");
    Object.defineProperty(proto, "scrollWidth", { configurable: true, get: () => 400 });
    Object.defineProperty(proto, "clientWidth", { configurable: true, get: () => 120 });
    try {
      // By default a cut-off line still opens, to show its whole title.
      const open = await renderRail([item], (node) => node, registry);
      expect(rows(open.container)).toHaveLength(1);
      await open.unmount();

      const shut = await renderRail([item], asStatic, registry);
      expect(shut.container.textContent).toContain("a failed step");
      expect(rows(shut.container)).toHaveLength(0);
      expect(shut.container.querySelector("[aria-expanded]")).toBeNull();
      await shut.unmount();
    } finally {
      if (scrollWidth) Object.defineProperty(proto, "scrollWidth", scrollWidth);
      else delete (proto as { scrollWidth?: unknown }).scrollWidth;
      if (clientWidth) Object.defineProperty(proto, "clientWidth", clientWidth);
      else delete (proto as { clientWidth?: unknown }).clientWidth;
    }
  });

  test("static leaves rows that are not tool calls alone", async () => {
    const r = await renderComponent(
      asStatic(
        <ActivityDisclosure icon={<span>i</span>} title="not a tool call">
          <div>body</div>
        </ActivityDisclosure>,
      ),
    );
    await flush();
    expect(rows(r.container)).toHaveLength(1);
    await r.unmount();
  });

  test("static keeps a row its renderer opens by default, which shows the result", async () => {
    function Result({ item }: ToolRendererProps) {
      return (
        <ActivityDisclosure icon={<span>i</span>} title={`result ${item.id}`} defaultOpen>
          <div>the result</div>
        </ActivityDisclosure>
      );
    }
    const registry = createToolRegistry([], defaultToolRegistry.fallback, {
      entries: [{ match: "name", name: "result_tool", render: Result }],
    });
    const r = await renderRail([toolItem({ id: "r", name: "result_tool" })], asStatic, registry);
    expect(r.container.textContent).toContain("the result");
    expect(rows(r.container)).toHaveLength(1);
    await r.unmount();
  });

  test("a static row stays closed, keeping its header, when something seeds it open", async () => {
    function Media({ item }: ToolRendererProps) {
      return (
        <ActivityDisclosure
          icon={<span>i</span>}
          title={`media ${item.id}`}
          preview="a note"
          media={<span data-testid="thumb">thumb</span>}
        >
          <div>details</div>
        </ActivityDisclosure>
      );
    }
    const registry = createToolRegistry([], defaultToolRegistry.fallback, {
      entries: [{ match: "name", name: "media_tool", render: Media }],
    });
    const r = await renderRail(
      [toolItem({ id: "m", name: "media_tool" }), openedPage],
      (node) =>
        asStatic(<DisclosureDefaultsProvider defaultOpen>{node}</DisclosureDefaultsProvider>),
      registry,
    );
    expect(r.container.querySelector('[data-testid="thumb"]')).not.toBeNull();
    expect(r.container.textContent).not.toContain("details");
    expect(r.container.textContent).toContain("Opened web page");
    expect(rows(r.container)).toHaveLength(0);
    await r.unmount();
  });

  test("OpenGeniProvider passes toolRows to the timeline", async () => {
    const client = fakeClient({
      getWorkspace: async () => ({ inferenceControl: { revision: 0 } }) as never,
      streamWorkspaceLiveEvents: async function* () {},
    });
    const r = await renderComponent(
      <OpenGeniProvider client={client} workspaceId={WORKSPACE_ID} toolRows="static">
        <ActivityRail items={[openedPage, failedCommand]} />
      </OpenGeniProvider>,
    );
    await flush(5);
    expect(r.container.textContent).toContain("Opened web page");
    expect(rows(r.container)).toHaveLength(1);
    await r.unmount();
  });
});

describe("a declined call's row", () => {
  const declined = toolItem({
    id: "declined",
    name: "shop__update_delivery_address",
    display: { toolName: "update_delivery_address", title: "Update delivery address for order" },
    approvalRejected: "person",
  });

  for (const mode of ["expandable", "static"] as const) {
    test(`shows the whole outcome, on its own line when it must (${mode})`, async () => {
      const r = await renderRail([declined], (node) => (
        <ToolRowsProvider value={mode}>{node}</ToolRowsProvider>
      ));
      const outcome = [...r.container.querySelectorAll<HTMLElement>("span")].find(
        (span) => span.childElementCount === 0 && span.textContent === "You declined this",
      )!;
      expect(outcome.className).not.toContain("truncate");
      expect(outcome.className).not.toContain("w-3/5");
      expect(outcome.parentElement!.className).toContain("flex-wrap");
      await r.unmount();
    });
  }

  test("other rows keep one line", async () => {
    const r = await renderRail([mcpLookup, failedCommand, openedPage], asStatic);
    expect(r.container.innerHTML).not.toContain("flex-wrap gap-y-0!");
    await r.unmount();
  });
});
