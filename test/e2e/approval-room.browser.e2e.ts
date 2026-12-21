// Real-browser layout of the approval card in a session conversation.
//
// The card used to sit in a stack capped at 40% of the conversation column,
// and the whole stack scrolled, so on a laptop window a five-row card hid its
// buttons while the chat above it was nearly empty. It must be as tall as its
// review, up to the room above the composer; only then do its rows scroll,
// with the title and buttons in view.
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chromium, type Browser, type Page } from "playwright";
import { freePort } from "@opengeni/testing/compose";
import { startProcess, type StartedProcess } from "@opengeni/testing/process";

const repoRoot = new URL("../..", import.meta.url).pathname;
type Metrics = NonNullable<ReturnType<NonNullable<Window["approvalRoom"]>["metrics"]>>;

describe("approval card room", () => {
  let browser: Browser;
  let demo: StartedProcess;
  let baseUrl: string;

  beforeAll(async () => {
    const port = await freePort();
    baseUrl = `http://127.0.0.1:${port}`;
    const configuredChromium = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    const sandboxChromium = "/usr/local/bin/chromium";
    const executablePath =
      configuredChromium ?? (existsSync(sandboxChromium) ? sandboxChromium : undefined);
    browser = await chromium.launch(executablePath ? { executablePath } : undefined);
    demo = await startProcess(
      [
        "bun",
        "run",
        "vite",
        "dev",
        "demo",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--strictPort",
        "--force",
      ],
      {
        cwd: `${repoRoot}/packages/react`,
        ready: async () =>
          (
            await fetch(`${baseUrl}/approval-room.html`, {
              signal: AbortSignal.timeout(2_000),
            }).catch(() => null)
          )?.ok === true,
        timeoutMs: 45_000,
      },
    );
  }, 60_000);

  afterAll(async () => {
    await Promise.allSettled([demo?.stop(), browser?.close()]);
  }, 30_000);

  async function open(
    viewport: { width: number; height: number },
    query: string,
  ): Promise<{ page: Page; metrics: Metrics }> {
    const page = await browser.newPage({ viewport });
    await page.goto(`${baseUrl}/approval-room.html?${query}`);
    await page.waitForFunction(
      () => {
        const metrics = window.approvalRoom?.metrics();
        return Boolean(metrics && metrics.buttons.length === 2 && metrics.body.height > 0);
      },
      undefined,
      { timeout: 30_000 },
    );
    // Two frames, so late layout (fonts, the composer) has settled.
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    const metrics = (await page.evaluate(() => window.approvalRoom!.metrics()))!;
    return { page, metrics };
  }

  function expectInView(metrics: Metrics) {
    // The title is below the host's header and both buttons above the
    // composer; nothing in the stack scrolls them away.
    expect(metrics.title.top).toBeGreaterThanOrEqual(metrics.header.bottom);
    for (const button of metrics.buttons) {
      expect(button.height).toBeGreaterThan(0);
      expect(button.bottom).toBeLessThanOrEqual(metrics.composer.top + 0.5);
      expect(button.bottom).toBeLessThanOrEqual(metrics.inputs.bottom + 0.5);
    }
    expect(metrics.inputs.scrollHeight).toBeLessThanOrEqual(metrics.inputs.clientHeight + 1);
  }

  const short = { width: 1280, height: 720 };
  const tall = { width: 1280, height: 1200 };

  for (const [name, viewport] of [
    ["a short laptop window", short],
    ["a tall window", tall],
  ] as const) {
    test(`on ${name} a five-row card shows every row`, async () => {
      const { page, metrics } = await open(viewport, "rows=5");
      try {
        expect(metrics.body.scrollHeight).toBeLessThanOrEqual(metrics.body.clientHeight + 1);
        expectInView(metrics);
        // The chat keeps the rest of the room.
        expect(metrics.timeline.height).toBeGreaterThan(80);
      } finally {
        await page.close();
      }
    }, 60_000);
  }

  test("a review taller than the room scrolls its rows between the title and buttons", async () => {
    const { page, metrics } = await open(short, "rows=8&long=1");
    try {
      expect(metrics.body.scrollHeight).toBeGreaterThan(metrics.body.clientHeight + 20);
      // It took the whole room: the conversation above has given way.
      expect(metrics.timeline.height).toBeLessThan(2);
      expectInView(metrics);
      // This host supplies the review but no Details view. Its last field
      // must be reachable in the card without moving either decision.
      const fields = page.locator("[data-og-review-field]");
      expect(await fields.count()).toBe(8);
      await fields.last().scrollIntoViewIfNeeded();
      const last = (await fields.last().boundingBox())!;
      const scrolled = (await page.evaluate(() => window.approvalRoom!.metrics()))!;
      expect(last.y).toBeGreaterThanOrEqual(scrolled.body.top - 1);
      expect(last.y + last.height).toBeLessThanOrEqual(scrolled.body.bottom + 1);
      expectInView(scrolled);
    } finally {
      await page.close();
    }
  }, 60_000);

  test("an expanded review keeps its title gap and indicates which edges have more to read", async () => {
    const { page } = await open({ width: 390, height: 844 }, "rows=4&expand=1");
    try {
      const body = page.locator("[data-og-review-body]");
      const mask = () => body.evaluate((node) => getComputedStyle(node).maskImage);
      expect(await mask()).toBe("none");
      await page.getByRole("button", { name: "Show all" }).click();
      await page.waitForFunction(
        () => document.querySelector("[data-og-review-body]")?.getAttribute("tabindex") === "0",
      );
      const first = await mask();
      expect(first).not.toBe("none");
      // Tab backwards from the expanded field. The scroller's own mask clips
      // external outlines, so its visible ring must be on the unmasked frame.
      const ring = () =>
        body.evaluate((node) => {
          const frame = getComputedStyle(node.parentElement!);
          return [frame.maskImage, frame.outlineStyle, frame.outlineWidth, frame.outlineOffset];
        });
      await page.getByRole("button", { name: "Show less" }).press("Shift+Tab");
      expect(await body.evaluate((node) => node.matches(":focus-visible"))).toBe(true);
      expect(await ring()).toEqual(["none", "solid", "2px", "-3px"]);
      expect(await mask()).toBe(first);
      await body.evaluate((node) => {
        node.scrollTop = 20;
      });
      await page.waitForFunction(
        (before) =>
          getComputedStyle(document.querySelector("[data-og-review-body]")!).maskImage !== before,
        first,
      );
      const middle = await mask();
      const metrics = (await page.evaluate(() => window.approvalRoom!.metrics()))!;
      expect(metrics.body.top - metrics.title.bottom).toBeGreaterThanOrEqual(8);
      expectInView(metrics);
      await page.keyboard.press("End");
      await page.waitForFunction(
        (before) =>
          getComputedStyle(document.querySelector("[data-og-review-body]")!).maskImage !== before,
        middle,
      );
      expect(await mask()).not.toBe(first);
      const last = (await page.locator("[data-og-review-field]").last().boundingBox())!;
      expect(last.y + last.height).toBeLessThanOrEqual(metrics.body.bottom + 1);
      expect(last.y).toBeGreaterThan(metrics.body.top);
      await page.keyboard.press("Tab");
      expect((await ring())[1]).toBe("none");
      expect(
        await page
          .getByRole("button", { name: "Show less" })
          .evaluate((node) => node.matches(":focus-visible")),
      ).toBe(true);
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        () => !document.querySelector("[data-og-review-body]")?.hasAttribute("tabindex"),
      );
      expect(await mask()).toBe("none");
      expectInView((await page.evaluate(() => window.approvalRoom!.metrics()))!);
    } finally {
      await page.close();
    }
  }, 60_000);

  test("the room comes from the layout, not a share of the column", async () => {
    // Six long rows overflowed the old 40% cap on a 1200-pixel window.
    const { page, metrics } = await open(tall, "rows=6&long=1");
    try {
      const column = metrics.composer.bottom - metrics.header.bottom;
      expect(metrics.inputs.height).toBeGreaterThan(column * 0.4 + 20);
      expect(metrics.body.scrollHeight).toBeLessThanOrEqual(metrics.body.clientHeight + 1);
      expectInView(metrics);
    } finally {
      await page.close();
    }
  }, 60_000);

  for (const [name, viewport] of [
    ["a short laptop window", short],
    ["a tall window", tall],
  ] as const) {
    test(`several approvals keep the pager and the card's buttons in view on ${name}`, async () => {
      const { page, metrics } = await open(viewport, "count=3&rows=6&long=1");
      try {
        expect(metrics.pager).not.toBeNull();
        expect(metrics.pager!.top).toBeGreaterThanOrEqual(metrics.header.bottom);
        // It sits in the card's status line, above the heading.
        expect(metrics.pager!.top).toBeGreaterThanOrEqual(metrics.card.top);
        expect(metrics.pager!.bottom).toBeLessThanOrEqual(metrics.title.top + 0.5);
        expectInView(metrics);
      } finally {
        await page.close();
      }
    }, 60_000);
  }
});
