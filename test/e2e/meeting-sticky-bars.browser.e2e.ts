import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { freePort } from "@opengeni/testing/compose";
import { startProcess, type StartedProcess } from "@opengeni/testing/process";
import { chromium, firefox, webkit, type Browser, type Page } from "playwright";

// A meeting's page pins its player to the top and its Ask field to the bottom.
// In a host that pads its scroller, each paints the page's color over the strip
// between itself and the window's edge. The Ask field's cover used to reach
// 100vh down always, and on a narrow page hid the side column stacked under it.
//
// The covers ignore the pointer, so elementFromPoint can't see them. These
// tests read pixels: the page is captured with and without the covers.

const demoRoot = new URL("../../packages/react/demo", import.meta.url).pathname;
const SCROLLERS = ["padded", "flush", "page"] as const;
/** A corner is drawn a shade differently when the browser splits its layers anew. */
const ANTIALIASING = 4;
type Scroller = (typeof SCROLLERS)[number];
type Pixels = { width: number; height: number; data: Buffer };
type Box = { left: number; right: number; top: number; bottom: number };

describe("a meeting's sticky bars", () => {
  let web: StartedProcess;
  let browser: Browser;
  let decoder: Page;
  let url: string;

  beforeAll(async () => {
    const port = await freePort();
    url = `http://127.0.0.1:${port}/embedded-meeting.html`;
    web = await startProcess(
      ["bun", "run", "vite", ".", "--port", String(port), "--strictPort", "--host", "127.0.0.1"],
      {
        cwd: demoRoot,
        ready: async () =>
          (await fetch(url, { signal: AbortSignal.timeout(2_000) }).catch(() => null))?.ok === true,
        timeoutMs: 45_000,
      },
    );
    const engine = process.env.MEETING_STICKY_BARS_BROWSER_ENGINE;
    browser = await (
      engine === "webkit" ? webkit : engine === "firefox" ? firefox : chromium
    ).launch();
    decoder = await browser.newPage();
  }, 60_000);

  afterAll(async () => {
    await Promise.allSettled([browser?.close(), web?.stop()]);
  }, 30_000);

  async function open(options: {
    width: number;
    height?: number;
    scroller?: Scroller;
    theme?: "light" | "dark";
  }): Promise<Page> {
    const page = await browser.newPage({
      viewport: { width: options.width, height: options.height ?? 844 },
      reducedMotion: "reduce",
    });
    await page.goto(
      `${url}?scroller=${options.scroller ?? "padded"}&theme=${options.theme ?? "light"}`,
      { timeout: 90_000 },
    );
    await loaded(page);
    // The host's floating button and the text caret are no part of the page.
    await page.addStyleTag({
      content: "[data-host-floating]{display:none!important} *{caret-color:transparent!important}",
    });
    return page;
  }

  /**
   * The meeting, its notes, transcript, pictures, audio and models are separate
   * requests, so one part on the page doesn't mean that the others are. Each
   * that is still to come would move what a test measures.
   */
  async function loaded(page: Page): Promise<void> {
    const card = page.locator('[data-slot="detail-aside"]');
    for (const part of [
      page.locator('.sticky input[type="range"]'),
      page.locator('[data-meeting-tab="summary"]'),
      page.locator('form:has([data-og-sticky-edge="bottom"])'),
      card.locator("img").first(),
      card.getByText("Tomas Eriksen", { exact: true }).first(),
      // The version's line has the model's id until the models are there.
      card.getByText("Scribe v2"),
      card.getByRole("button", { name: "Transcribe again" }),
    ]) {
      await part.waitFor({ timeout: 90_000 });
    }
    await page.waitForFunction(() => !document.querySelector('[aria-busy="true"]'));
  }

  /** Pictures load when they come into view: waits for those that are. */
  const picturesShown = (page: Page) =>
    page.waitForFunction(() =>
      [...document.images].every((image) => {
        const { width, top, bottom } = image.getBoundingClientRect();
        const inView = width > 0 && bottom > 0 && top < window.innerHeight;
        return !inView || (image.complete && image.naturalWidth > 0);
      }),
    );

  async function pixels(page: Page): Promise<Pixels> {
    await picturesShown(page);
    const png = (await page.screenshot({ animations: "disabled" })).toString("base64");
    const decoded = await decoder.evaluate(async (source) => {
      const image = new Image();
      image.src = `data:image/png;base64,${source}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0);
      const bytes = context.getImageData(0, 0, image.width, image.height).data;
      let text = "";
      for (let at = 0; at < bytes.length; at += 32_768) {
        text += String.fromCharCode(...bytes.subarray(at, at + 32_768));
      }
      return { width: image.width, height: image.height, data: btoa(text) };
    }, png);
    return { ...decoded, data: Buffer.from(decoded.data, "base64") };
  }

  /**
   * Scrolls to `part` of the way down (0 to 1), and then `past` px further.
   * Again if the page changed height meanwhile, so it ends up where it was asked.
   */
  const scrollTo = (page: Page, part: number, past = 0) =>
    page.evaluate(
      async (to) => {
        const frame = document.querySelector("[data-host-scroll-frame]")!;
        const scroller =
          getComputedStyle(frame).overflowY === "auto" ? frame : document.scrollingElement!;
        const twoFrames = () =>
          new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
        let height: number;
        do {
          height = scroller.scrollHeight;
          scroller.scrollTop = to.part * (height - scroller.clientHeight) + to.past;
          await twoFrames();
        } while (scroller.scrollHeight !== height);
      },
      { part, past },
    );

  const geometry = (page: Page) =>
    page.evaluate(() => {
      const box = (element: Element) => {
        const { left, right, top, bottom } = element.getBoundingClientRect();
        return { left, right, top, bottom };
      };
      const ask = document.querySelector('form:has([data-og-sticky-edge="bottom"])');
      const player = document.querySelector('.sticky input[type="range"]')!.closest(".sticky")!;
      const aside = document.querySelector('[data-slot="detail-aside"]')!;
      const body = document.querySelector('[data-slot="detail-page-body"]')!;
      return {
        ask: ask ? box(ask) : null,
        askColumn: ask ? box(ask.parentElement!) : null,
        player: box(player),
        playerColumn: box(player.parentElement!),
        aside: box(aside),
        columns: getComputedStyle(body).gridTemplateColumns.split(" ").length,
        height: window.innerHeight,
      };
    });

  /** The rows where the two captures differ by more than a rounding of an antialiased edge. */
  function changedRows(a: Pixels, b: Pixels): number[] {
    const rows: number[] = [];
    const stride = a.width * 4;
    for (let y = 0; y < a.height; y += 1) {
      const row = y * stride;
      if (a.data.compare(b.data, row, row + stride, row, row + stride) === 0) continue;
      for (let at = row; at < row + stride; at += 1) {
        if (Math.abs(a.data[at]! - b.data[at]!) <= ANTIALIASING) continue;
        rows.push(y);
        break;
      }
    }
    return rows;
  }

  /** How many pixels in `box` aren't `color` (the box's first pixel by default). */
  function ink(capture: Pixels, box: Box, color?: number): number {
    const [left, top] = [Math.max(0, Math.ceil(box.left)), Math.max(0, Math.ceil(box.top))];
    const right = Math.min(capture.width, Math.floor(box.right));
    const bottom = Math.min(capture.height, Math.floor(box.bottom));
    let count = 0;
    for (let y = top; y < bottom; y += 1) {
      for (let x = left; x < right; x += 1) {
        const pixel = capture.data.readUInt32BE((y * capture.width + x) * 4);
        color ??= pixel;
        if (pixel !== color) count += 1;
      }
    }
    return count;
  }

  /**
   * The rule, wherever the page is scrolled: a cover hides its own bar's column
   * between the bar and the window's edge, completely, and nothing else.
   */
  async function expectCoversOnlyTheStrips(page: Page, at: Record<string, unknown>) {
    const withCovers = await pixels(page);
    const without = await page.addStyleTag({
      content: "[data-og-sticky-edge]{display:none!important}",
    });
    const plain = await pixels(page);
    await without.evaluate((style) => (style as Element).remove());
    const { ask, askColumn, player, playerColumn, height } = await geometry(page);
    // A row the edge crosses is shared by both sides.
    const inStrip = (y: number) =>
      (y + 1 > playerColumn.top && y < player.top) ||
      (ask !== null && y + 1 > ask.bottom && y < askColumn!.bottom);
    const hidden = changedRows(withCovers, plain).filter((y) => !inStrip(y));
    expect({ ...at, hiddenOutsideTheStrips: hidden }).toEqual({
      ...at,
      hiddenOutsideTheStrips: [],
    });
    // Page color from inside the player's bar, at its left padding.
    const background = withCovers.data.readUInt32BE(
      (Math.round(player.top + 3) * withCovers.width + Math.round(player.left + 1)) * 4,
    );
    const above = { ...player, top: Math.max(0, playerColumn.top), bottom: player.top };
    const below = ask && {
      ...ask,
      top: ask.bottom,
      bottom: Math.min(height, askColumn!.bottom),
    };
    expect({
      ...at,
      shownAbovePlayer: ink(withCovers, above, background),
      shownBelowAsk: below ? ink(withCovers, below, background) : 0,
    }).toEqual({ ...at, shownAbovePlayer: 0, shownBelowAsk: 0 });
  }

  for (const theme of ["light", "dark"] as const) {
    test(`at 390 px, scrolled to the end, what follows the Ask field is visible (${theme})`, async () => {
      for (const scroller of SCROLLERS) {
        const page = await open({ width: 390, scroller, theme });
        await scrollTo(page, 1);
        const { ask, aside, height } = await geometry(page);
        expect(aside.top).toBeGreaterThanOrEqual(ask!.bottom);
        expect(aside.bottom).toBeLessThanOrEqual(height);
        const capture = await pixels(page);
        const card = page.locator('[data-slot="detail-aside"]');
        const parts = {
          pictures: card.locator("img").first(),
          speaker: card.getByText("Tomas Eriksen", { exact: true }).first(),
          transcription: card.getByRole("button", { name: "Transcribe again" }),
        };
        for (const [part, locator] of Object.entries(parts)) {
          const box = (await locator.boundingBox())!;
          const painted = ink(capture, {
            left: box.x,
            right: box.x + box.width,
            top: box.y,
            bottom: box.y + box.height,
          });
          expect({ scroller, part, painted: painted > 50 }).toEqual({
            scroller,
            part,
            painted: true,
          });
        }
        await page.close();
      }
    }, 180_000);
  }

  test("the covers hide the strips at the window's edges and nothing else, all the way down", async () => {
    for (const [scroller, width, height] of [
      ["padded", 390, 844],
      ["padded", 768, 1024],
      ["padded", 1440, 700],
      ["flush", 390, 844],
      ["page", 390, 844],
    ] as const) {
      const page = await open({ width, height, scroller });
      await scrollTo(page, 0);
      const { ask, askColumn, player, playerColumn } = await geometry(page);
      expect(player.top).toBe(playerColumn.top);
      // How far the page scrolls before each bar meets its own place: the
      // moments a cover appears, is partly used, and is gone.
      const askLeaves = askColumn!.bottom - ask!.bottom;
      const playerPins = player.top - (scroller === "padded" ? 12 : 0);
      const stops = [
        0,
        ...[-1, 1, 6, 30].map((past) => playerPins + past),
        ...[-120, -60, -20, -1, 0, 1, 40].map((past) => askLeaves + past),
        100_000,
      ];
      for (const top of stops) {
        await scrollTo(page, 0, top);
        await expectCoversOnlyTheStrips(page, { scroller, width, top });
      }
      await page.close();
    }
  }, 300_000);

  test("on each side of the width where the side column moves beside the page", async () => {
    const page = await open({ width: 1200 });
    const columns = async (width: number) => {
      await page.setViewportSize({ width, height: 844 });
      return (await geometry(page)).columns;
    };
    let [stacked, beside] = [700, 1200];
    expect([await columns(stacked), await columns(beside)]).toEqual([1, 2]);
    while (beside - stacked > 1) {
      const middle = Math.floor((stacked + beside) / 2);
      if ((await columns(middle)) === 1) stacked = middle;
      else beside = middle;
    }
    for (const width of [stacked, beside, stacked]) {
      expect(await columns(width)).toBe(width === stacked ? 1 : 2);
      for (const part of [0, 0.5, 0.9, 1]) {
        await scrollTo(page, part);
        await expectCoversOnlyTheStrips(page, { width, part });
      }
    }
    await page.close();
  }, 180_000);

  test("content that grows or shrinks without a scroll moves the covers with it", async () => {
    const page = await open({ width: 390 });
    await scrollTo(page, 1);
    const resize = (height: number) =>
      page.locator('[data-meeting-tab="summary"]').evaluate((summary, to) => {
        (summary as HTMLElement).style.height = to ? `${to}px` : "";
      }, height);
    for (const height of [2_000, 700, 60, 1_100, 0]) {
      await resize(height);
      await expectCoversOnlyTheStrips(page, { height });
    }
    for (const tab of ["Transcript", "Notepad", "Summary"]) {
      await page.getByRole("radio", { name: tab }).click();
      await expectCoversOnlyTheStrips(page, { tab });
      await scrollTo(page, 1);
      await expectCoversOnlyTheStrips(page, { tab, scrolled: true });
    }
    // Opening the notes to edit them.
    await scrollTo(page, 0.5);
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await page.locator('[data-meeting-tab="summary"] textarea').first().waitFor();
    await expectCoversOnlyTheStrips(page, { editing: true });
    await page.close();
  }, 180_000);

  test("the pinned bars rest against the scroller's edges while it scrolls", async () => {
    const page = await open({ width: 1440, height: 700 });
    await scrollTo(page, 0.5);
    const { ask, player, height } = await geometry(page);
    // The host pads its scroller by 12 px above and 88 px below.
    expect([Math.round(player.top), Math.round(height - ask!.bottom)]).toEqual([12, 88]);
    await page.close();
  }, 120_000);
});
