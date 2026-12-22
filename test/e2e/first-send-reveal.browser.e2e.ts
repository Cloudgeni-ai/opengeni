// Real-browser first-send and message-footer regression.
//
// A timeline that opens with a message the person just sent (a prompt shown
// while its chat is created or loaded, the accepted-create handoff, a send into
// an empty chat) must show that message in the first frame it paints, even on
// a slow CPU, while a loaded history still parks at its tip before it shows.
// happy-dom cannot see paint timing or layout, so this suite samples every
// animation frame in Chromium. It also checks that a short end-aligned message
// keeps its right edge on the row's edge when its footer is wider than it.
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { freePort } from "@opengeni/testing/compose";
import { startProcess, type StartedProcess } from "@opengeni/testing/process";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";

const repoRoot = new URL("../..", import.meta.url).pathname;
const demoRoot = `${repoRoot}/packages/react/demo`;

type Frame = {
  at: number;
  hidden: boolean;
  rows: number;
  scrollTop: number;
  distanceFromTip: number;
};

describe("first-send reveal and message footer edges in Chromium", () => {
  let web: StartedProcess;
  let browser: Browser;
  let baseUrl: string;
  const browserErrors: string[] = [];

  beforeAll(async () => {
    const port = await freePort();
    baseUrl = `http://127.0.0.1:${port}`;
    web = await startProcess(
      ["bun", "run", "vite", ".", "--port", String(port), "--strictPort", "--host", "127.0.0.1"],
      {
        cwd: demoRoot,
        ready: async () =>
          (await fetch(baseUrl, { signal: AbortSignal.timeout(2_000) }).catch(() => null))?.ok ===
          true,
        timeoutMs: 45_000,
      },
    );
    const executablePath = [
      process.env.CHROMIUM_EXECUTABLE_PATH,
      "/opt/google/chrome/chrome",
      "/usr/local/bin/chromium",
    ].find((candidate): candidate is string => Boolean(candidate && existsSync(candidate)));
    browser = await chromium.launch({
      ...(executablePath ? { executablePath } : {}),
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
  }, 60_000);

  afterAll(async () => {
    try {
      expect(browserErrors).toEqual([]);
    } finally {
      await Promise.allSettled([browser?.close(), web?.stop()]);
    }
  });

  async function openHarness(
    width: number,
    options: { coarse?: boolean } = {},
  ): Promise<{ context: BrowserContext; page: Page }> {
    const context = await browser.newContext({
      viewport: { width: width + 40, height: 760 },
      ...(options.coarse ? { hasTouch: true, isMobile: true } : {}),
    });
    const page = await context.newPage();
    page.on("pageerror", (error) => browserErrors.push(`pageerror: ${error.message}`));
    page.on("console", (message) => {
      if (message.type() !== "error") return;
      if (message.location().url.endsWith("/favicon.ico")) return;
      browserErrors.push(`console: ${message.text()}`);
    });
    await page.goto(`${baseUrl}/first-send-test.html`);
    await page.waitForFunction(() => window.firstSendHarness !== undefined);
    await page.evaluate((panelWidth) => window.firstSendHarness!.setWidth(panelWidth), width);
    return { context, page };
  }

  async function framesAfter(
    page: Page,
    mode: "mount" | "change",
    kind: string,
    count = 8,
  ): Promise<Frame[]> {
    return page.evaluate(
      ([changeMode, changeKind, frameCount]) =>
        window.firstSendHarness!.record(() => {
          if (changeMode === "mount") window.firstSendHarness!.mount(changeKind as never);
          else window.firstSendHarness!.change(changeKind as never);
        }, frameCount),
      [mode, kind, count] as const,
    );
  }

  const ownSendCases = [
    ["mount", "pending-prompt"],
    ["mount", "long-pending-prompt"],
    ["mount", "pending-first"],
    ["mount", "accepted-create"],
    ["mount", "optimistic"],
    ["change", "pending-prompt"],
    ["change", "long-pending-prompt"],
    ["change", "optimistic"],
    ["change", "accepted-create"],
  ] as const;

  for (const throttle of [1, 6]) {
    for (const width of [390, 1280]) {
      test(`own sends show in their first frame at ${width}px, CPU x${throttle}`, async () => {
        const { context, page } = await openHarness(width);
        try {
          const cdp = await context.newCDPSession(page);
          await cdp.send("Emulation.setCPUThrottlingRate", { rate: throttle });
          for (const [mode, kind] of ownSendCases) {
            await page.evaluate(() => window.firstSendHarness!.mount("empty"));
            await page.waitForTimeout(100);
            const frames = await framesAfter(page, mode, kind);
            const label = `${mode} ${kind}`;
            expect({ label, first: frames[0]!.rows > 0 }).toEqual({ label, first: true });
            expect({ label, hidden: frames.filter((frame) => frame.hidden).length }).toEqual({
              label,
              hidden: 0,
            });
            // The message lands at the tip, not wherever the window happened to be.
            expect({ label, gap: frames[0]!.distanceFromTip <= 1 }).toEqual({ label, gap: true });
          }
        } finally {
          await context.close();
        }
      }, 60_000);
    }
  }

  test("a loaded history still parks at its tip before it shows", async () => {
    const { context, page } = await openHarness(390);
    try {
      const frames = await framesAfter(page, "mount", "history");
      expect(frames[0]!.hidden).toBe(true);
      const firstShown = frames.find((frame) => !frame.hidden);
      expect(firstShown).toBeDefined();
      expect(firstShown!.rows).toBeGreaterThan(0);
      expect(firstShown!.distanceFromTip).toBeLessThanOrEqual(1);
    } finally {
      await context.close();
    }
  }, 30_000);

  for (const throttle of [1, 6]) {
    test(`history landing under a shown own send never leaves the tip, CPU x${throttle}`, async () => {
      const { context, page } = await openHarness(390);
      try {
        const cdp = await context.newCDPSession(page);
        await cdp.send("Emulation.setCPUThrottlingRate", { rate: throttle });
        await page.evaluate(() => window.firstSendHarness!.mount("pending-prompt"));
        await page.waitForTimeout(200);
        const frames = await framesAfter(page, "change", "history-with-send", 10);
        expect(frames.filter((frame) => frame.hidden)).toEqual([]);
        expect(frames.filter((frame) => frame.distanceFromTip > 1)).toEqual([]);
      } finally {
        await context.close();
      }
    }, 30_000);
  }

  type Edge = { text: string; content: [number, number]; frame: [number, number] };

  async function messageEdges(page: Page): Promise<Edge[]> {
    return page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>("[data-og-message-footer]")].map((footer) => {
        const frame = footer.parentElement!.getBoundingClientRect();
        const content = footer.parentElement!.firstElementChild!.getBoundingClientRect();
        return {
          text: (footer.parentElement!.firstElementChild!.textContent ?? "").slice(0, 24),
          content: [Math.round(content.left), Math.round(content.right)] as [number, number],
          frame: [Math.round(frame.left), Math.round(frame.right)] as [number, number],
        };
      }),
    );
  }

  function expectEdges(edges: Edge[]): void {
    const byText = (prefix: string) => edges.find((edge) => edge.text.startsWith(prefix))!;
    const shortUser = byText("ok");
    const answer = byText("You answered");
    const agent = byText("Done.");
    const wideUser = byText("A longer message");
    const rowRight = wideUser.content[1];
    for (const edge of [shortUser, answer, wideUser]) {
      // End-aligned content ends on the row's edge, whatever its footer's width.
      expect({ text: edge.text, right: edge.content[1] }).toEqual({
        text: edge.text,
        right: rowRight,
      });
    }
    // The assistant's message stays on the start edge.
    expect(agent.content[0]).toBe(agent.frame[0]);
  }

  for (const width of [419, 1280]) {
    test(`short end-aligned messages keep the row edge at ${width}px (fine pointer)`, async () => {
      const { context, page } = await openHarness(width);
      try {
        await page.evaluate(() => window.firstSendHarness!.mount("footers"));
        await page.waitForTimeout(400);
        expectEdges(await messageEdges(page));
        await page.getByText("ok", { exact: true }).hover();
        expectEdges(await messageEdges(page));
      } finally {
        await context.close();
      }
    }, 30_000);
  }

  test("a tapped short message keeps the row edge (coarse pointer)", async () => {
    const { context, page } = await openHarness(419, { coarse: true });
    try {
      await page.evaluate(() => window.firstSendHarness!.mount("footers"));
      await page.waitForTimeout(400);
      const before = await messageEdges(page);
      await page.getByText("ok", { exact: true }).tap();
      await page.waitForTimeout(250);
      const after = await messageEdges(page);
      expectEdges(after);
      // Revealing the footer does not move the message.
      expect(after.find((edge) => edge.text.startsWith("ok"))!.content).toEqual(
        before.find((edge) => edge.text.startsWith("ok"))!.content,
      );
    } finally {
      await context.close();
    }
  }, 30_000);
});
