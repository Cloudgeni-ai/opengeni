import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Browser } from "playwright";
import { createElement, lazy, type ComponentType, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { ActivityDisclosure, ActivityRail, createDefaultToolRegistry } from "../src/timeline";
import { RollingActivity } from "../src/timeline/rolling-activity";
import { ToolDetailsProvider, ToolRowsProvider } from "../src/timeline/tool-details";
import type { ToolRendererProps } from "../src/timeline/registry";
import type { ToolCallItem } from "../src/timeline/types";

/*
 * The rolling activity reel is a 24px window that shows one 20px line. A face
 * that grew taller (a host renderer's title that allows wrapping, a long
 * fallback label) was centred in the window and cut to two half lines. The
 * real component is rendered with the published compiled.css and measured in
 * Chromium, next to a host's own utilities: a Tailwind v4 one in a layer and
 * an unlayered one that comes later on the page.
 */

const compiledCss = await readFile(join(import.meta.dir, "../styles/compiled.css"), "utf8");
const hostCss = `
  @layer utilities { .whitespace-normal { white-space: normal; } }
  .host-wrap { white-space: normal; }
`;

const LONG =
  "Updating the quarterly planning document with the latest supplier figures and the revised delivery schedule";
/** Wider than the wide panel's whole line. */
const LONGER = `${LONG}, then checking every region's totals against last quarter's report`;

function running(name: string, args: unknown = {}): ToolCallItem {
  return {
    kind: "tool-call",
    id: `call-${name}`,
    turnId: "turn",
    callId: `call-${name}`,
    name,
    raw: undefined,
    arguments: args,
    output: undefined,
    status: "running",
    occurredAt: new Date(0).toISOString(),
  } as ToolCallItem;
}

function reel(item: ToolCallItem, render: ComponentType<ToolRendererProps>): string {
  const toolRegistry = createDefaultToolRegistry({
    entries: [{ match: "name", name: item.name, render }],
  });
  return renderToString(createElement(RollingActivity, { items: [item], toolRegistry }));
}

function disclosure(title: ReactNode, preview?: string) {
  return function HostRenderer() {
    return createElement(ActivityDisclosure, {
      icon: createElement("svg", { width: 14, height: 14 }),
      title,
      preview,
      running: true,
    });
  };
}

type Measured = {
  window: number;
  faceChildren: number[];
  title: { width: number; height: number; clipped: boolean; ellipsis: boolean } | null;
  line: number | null;
  preview: number | null;
  text: { height: number; clipped: boolean; ellipsis: boolean } | null;
};

let browser: Browser;

beforeAll(async () => {
  const executablePath = [
    process.env.CHROMIUM_EXECUTABLE_PATH,
    process.env.CHROME_BIN,
    "/opt/google/chrome/chrome",
    "/usr/bin/google-chrome",
    "/usr/local/bin/chromium",
  ].find((candidate): candidate is string => Boolean(candidate && existsSync(candidate)));
  browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  // The browser's first page is slow to open on a busy machine. Open one here,
  // so that it does not count against the first test's five seconds.
  await (await browser.newPage()).close();
}, 60_000);

afterAll(async () => {
  await browser?.close();
});

async function measure(markup: string, width: number): Promise<Measured> {
  const page = await browser.newPage({ viewport: { width: 1280, height: 400 } });
  try {
    await page.setContent(`
      <style>${compiledCss}</style>
      <style>${hostCss}</style>
      <div class="og-root" style="width: ${width}px">${markup}</div>
    `);
    return await page.evaluate(() => {
      const window = document.querySelector(".og-rolling-window")!;
      const face = window.querySelector(".og-rolling-face")!;
      // The visible title, not the shimmer's aria-hidden copy of it.
      const visible = (selector: string) =>
        [...face.querySelectorAll<HTMLElement>(selector)].find(
          (node) => !node.closest(".og-shimmer-beam"),
        ) ?? null;
      const title = visible(".og-reel-title");
      const line = visible(".og-command-reel");
      const preview = visible(".og-reel-preview");
      const label = face.querySelector(".og-rolling-label");
      const text = label?.lastElementChild instanceof HTMLElement ? label.lastElementChild : null;
      const cut = (node: HTMLElement) => ({
        height: node.getBoundingClientRect().height,
        clipped: node.scrollWidth > node.clientWidth,
        ellipsis: getComputedStyle(node).textOverflow === "ellipsis",
      });
      return {
        window: window.getBoundingClientRect().height,
        faceChildren: [...face.children].map((child) => child.getBoundingClientRect().height),
        title: title ? { width: title.getBoundingClientRect().width, ...cut(title) } : null,
        line: line ? line.getBoundingClientRect().width : null,
        preview: preview ? preview.getBoundingClientRect().width : null,
        text: text && !title ? cut(text) : null,
      };
    });
  } finally {
    await page.close();
  }
}

describe("rolling activity reel", () => {
  test.each([320, 900])(
    "a host title that allows wrapping keeps one line in a %i px panel",
    async (width) => {
      const title = createElement("span", { className: "whitespace-normal host-wrap" }, LONGER);
      const measured = await measure(reel(running("host_tool"), disclosure(title)), width);
      expect(measured.window).toBe(24);
      for (const height of measured.faceChildren) expect(height).toBeLessThanOrEqual(24);
      expect(measured.title?.height).toBe(20);
      expect(measured.title?.clipped).toBe(true);
      expect(measured.title?.ellipsis).toBe(true);
    },
  );

  test("a face a host renders without the shared row stays inside the window", async () => {
    const HostFace = () => createElement("div", { className: "whitespace-normal host-wrap" }, LONG);
    const measured = await measure(reel(running("host_tool"), HostFace), 320);
    expect(measured.faceChildren).toHaveLength(1);
    expect(measured.faceChildren[0]).toBeLessThanOrEqual(24);
  });

  test("the label shown while a renderer loads keeps one line with an ellipsis", async () => {
    const Loading = lazy(
      () => new Promise<{ default: ComponentType<ToolRendererProps> }>(() => {}),
    );
    const item = running(
      "reconcile_quarterly_supplier_figures_with_the_revised_north_region_delivery_schedule",
    );
    const measured = await measure(reel(item, Loading), 320);
    for (const height of measured.faceChildren) expect(height).toBeLessThanOrEqual(24);
    expect(measured.text?.height).toBe(20);
    expect(measured.text?.clipped).toBe(true);
    expect(measured.text?.ellipsis).toBe(true);
  });

  test("a title with nothing beside it uses the whole line", async () => {
    const measured = await measure(reel(running("host_tool"), disclosure(LONG)), 600);
    expect(measured.preview).toBeNull();
    expect(measured.title!.width).toBeGreaterThanOrEqual(measured.line! - 1);
  });

  test("a title followed by details leaves them at least a quarter of the line", async () => {
    const measured = await measure(
      reel(running("host_tool"), disclosure(LONG, "docs/planning/quarterly.md")),
      600,
    );
    expect(measured.title!.width).toBeLessThanOrEqual(measured.line! * 0.75 + 1);
    expect(measured.preview!).toBeGreaterThan(measured.line! * 0.2);
  });
});

test.each([390, 900])(
  "plain static tool rows keep their status visible at %i px",
  async (width) => {
    const title = "Update access to shared documents";
    const states: Partial<ToolCallItem>[] = [
      { awaitingApproval: true },
      { approvalRejected: "person", status: "complete" },
      { approvalRejected: "automatic", status: "complete" },
      { status: "running" },
      { status: "complete" },
    ];
    const items = states.map((state, index) => ({
      ...running(`host_action_${index}`, { file: "hidden-argument" }),
      display: { toolName: "host_action", title },
      ...state,
    }));
    const markup = renderToString(
      createElement(
        ToolDetailsProvider,
        { value: "plain" },
        createElement(
          ToolRowsProvider,
          { value: "static" },
          createElement(ActivityRail, { items }),
        ),
      ),
    );
    const page = await browser.newPage({
      viewport: { width, height: 400 },
      reducedMotion: "reduce",
    });
    try {
      await page.setContent(`
        <style>${compiledCss}</style>
        <div class="og-root" style="padding: 16px">${markup}</div>
      `);
      const rows = await page
        .locator(".og-command-reel:not(.og-shimmer-copy)")
        .evaluateAll((lines) =>
          lines.map((line) => {
            const [name, status] = line.children;
            // Where the text itself is drawn, one box per line it takes.
            const drawn = (node: Element) => {
              const range = document.createRange();
              range.selectNodeContents(node);
              const boxes = [...range.getClientRects()]
                .filter((box) => box.width > 0)
                .sort((a, b) => a.top - b.top);
              // One line can have boxes of several heights: a character the font
              // lacks ("…") comes from another. A new line starts below the last.
              let count = 0;
              let lineBottom = -Infinity;
              for (const box of boxes) {
                if (box.top >= lineBottom - 1) {
                  count += 1;
                  lineBottom = box.bottom;
                }
              }
              return {
                top: Math.min(...boxes.map((box) => box.top)),
                bottom: Math.max(...boxes.map((box) => box.bottom)),
                lines: count,
              };
            };
            const cut = (node: Element) =>
              node.scrollWidth > node.clientWidth || node.scrollHeight > node.clientHeight;
            const nameText = drawn(name!);
            const statusText = drawn(status!);
            const row = line.getBoundingClientRect();
            return {
              title: name!.textContent,
              status: status!.textContent,
              statusFits: status!.clientWidth > 0 && !cut(status!),
              titleClipped: cut(name!),
              titleWidth: name!.clientWidth,
              textLines: [nameText.lines, statusText.lines],
              // Side by side: the two texts share their height on the row.
              besideTitle: statusText.top < nameText.bottom && nameText.top < statusText.bottom,
              belowTitle: statusText.top >= nameText.bottom - 1,
              insideRow: nameText.top >= row.top - 1 && statusText.bottom <= row.bottom + 1,
              overflow: line.scrollWidth > line.clientWidth,
            };
          }),
        );
      expect(rows.map((row) => row.status)).toEqual([
        "Waiting for your approval",
        "You declined this",
        "Declined automatically",
        "Running…",
        "Done",
      ]);
      // Compared with the status beside it, so a failure names its row.
      for (const row of rows) {
        expect(row.title).toBe(title);
        expect(row.titleWidth).toBeGreaterThan(80);
        const declined = row.status !== null && /declined/i.test(row.status);
        // How a declined call ended goes on the line below only when the two
        // don't fit beside each other, and neither is ever cut.
        const below = declined && width === 390;
        expect({
          status: row.status,
          statusFits: row.statusFits,
          textLines: row.textLines,
          besideTitle: row.besideTitle,
          belowTitle: row.belowTitle,
          insideRow: row.insideRow,
          overflow: row.overflow,
          ...(declined ? { titleClipped: row.titleClipped } : {}),
        }).toEqual({
          status: row.status,
          statusFits: true,
          textLines: [1, 1],
          besideTitle: !below,
          belowTitle: below,
          insideRow: true,
          overflow: false,
          ...(declined ? { titleClipped: false } : {}),
        });
      }
      expect(rows[0]!.titleClipped).toBe(width === 390);
      expect(await page.locator("button, [role=button], [aria-expanded], a").count()).toBe(0);
      expect(await page.locator(".og-root").textContent()).not.toContain("hidden-argument");
    } finally {
      await page.close();
    }
  },
);
