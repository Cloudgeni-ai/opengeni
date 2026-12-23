// Quiet text on raised fills, as a browser paints it.
//
// The token tests prove the colours. This one proves they reach the screen: a
// selected, hovered or highlighted row paints its quiet text a step stronger,
// in the stock themes and in a root blended into a host page.
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chromium, type Browser, type Page } from "playwright";
import { freePort } from "@opengeni/testing/compose";
import { startProcess, type StartedProcess } from "@opengeni/testing/process";
import type { PaintedText } from "../../packages/react/demo/text-surfaces-test";

const repoRoot = new URL("../..", import.meta.url).pathname;
const MIN_CONTRAST = 4.5;

describe("text on raised surfaces", () => {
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
            await fetch(`${baseUrl}/text-surfaces.html`, {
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

  async function open(query: string): Promise<Page> {
    // Reduced motion: a colour is read at rest, never halfway through a fade.
    const page = await browser.newPage({
      viewport: { width: 720, height: 900 },
      reducedMotion: "reduce",
    });
    await page.goto(`${baseUrl}/text-surfaces.html?${query}`);
    await page
      .getByText(/^(Water the office plants|Cancelled)$/)
      .first()
      .waitFor();
    return page;
  }

  /** Every painted text, once the page's colour transitions have finished. */
  async function read(page: Page): Promise<PaintedText[]> {
    return page.evaluate(async () => {
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      await Promise.allSettled(document.getAnimations().map((animation) => animation.finished));
      return window.textSurfaces!.read();
    });
  }

  function expectReadable(texts: PaintedText[], state: string) {
    // On a middle grey no colour of the theme's reaches the limit; there the
    // text must be the strongest the theme has, its own text colour.
    const faint = texts.filter(
      ({ ratio, ink, themeText }) => ratio < MIN_CONTRAST && ink !== themeText,
    );
    expect(faint, state).toEqual([]);
  }

  const find = (texts: PaintedText[], text: string) => {
    // The last one: an open menu is painted after the field and the cards that
    // repeat its texts.
    const found = texts.findLast((candidate) => candidate.text === text);
    if (!found) throw new Error(`"${text}" is not on the page`);
    return found;
  };

  const hosts: Array<[theme: string, background?: string]> = [
    ["dark"],
    ["light"],
    ["dark", "#302e2c"],
    ["light", "#f4efe6"],
    ["dark", "#656565"],
    ["dark", "#757575"],
    ["light", "#848484"],
    ["light", "#9a9a9a"],
  ];
  for (const [theme, background] of hosts) {
    test(`${theme} on ${background ?? "the stock surfaces"}`, async () => {
      const query = new URLSearchParams({ theme, ...(background ? { bg: background } : {}) });
      const page = await open(String(query));
      try {
        const rest = await read(page);
        expectReadable(rest, "at rest");
        const quiet = find(rest, "Updated yesterday");
        const selected = find(rest, "Updated today");
        expect(selected.fill).not.toBe(quiet.fill);
        // Where the page leaves room for the steps, the row at rest keeps the
        // quiet step and only the selected row takes the stronger one.
        if (!background) {
          expect(selected.ink).not.toBe(quiet.ink);
          expect(quiet.ink).not.toBe(quiet.themeText);
          expect(selected.ink).not.toBe(selected.themeText);
        }

        for (const text of ["Water the office plants", "Collect the lunch orders"]) {
          await page.getByText(text).hover();
          expectReadable(await read(page), `hovering ${text}`);
        }
        for (const option of await page.getByRole("radio").all()) {
          await option.hover();
          expectReadable(await read(page), "hovering a choice");
        }

        await page.getByRole("combobox", { name: "Schedule" }).click();
        await page.getByRole("option").first().waitFor();
        const menu = await read(page);
        expectReadable(menu, "menu open");
        // The highlighted option lies on a fill of its own.
        expect(find(menu, "52 a year").fill).not.toBe(find(menu, "12 a year").fill);
        for (let step = 0; step < 3; step += 1) {
          await page.keyboard.press("ArrowDown");
          expectReadable(await read(page), `menu, ${step + 1} down`);
        }
      } finally {
        await page.close();
      }
    }, 60_000);
  }

  // Text on a wash of a tone, whose own colour eats into the contrast.
  for (const theme of ["dark", "light"]) {
    test(`${theme}: text on a tinted fill`, async () => {
      const page = await open(`theme=${theme}&tinted=1`);
      try {
        const rest = await read(page);
        expect(rest.filter(({ text }) => text === "12")).toHaveLength(3);
        expectReadable(rest, "at rest");
        for (const label of [/Open/, /Run/]) {
          const targets = await page.locator("button").filter({ hasText: label }).all();
          expect(targets).toHaveLength(3);
          for (const target of targets) {
            await target.hover();
            expectReadable(await read(page), `hovering ${label}`);
          }
        }
      } finally {
        await page.close();
      }
    }, 60_000);
  }
});
