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
import type { DecisionActionsMeasure } from "../../packages/react/demo/decision-actions-test";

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

  test("no decision button covers the text beside it at any card width", async () => {
    // A long reason used to run under the buttons on every card wide enough
    // for one row: the button group shrank with the reason, but its buttons
    // kept their least width and spilled over the text.
    const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
    try {
      await page.goto(`${baseUrl}/decision-actions.html`);
      await page.waitForFunction(
        () => (window.decisionActions?.measure(640).length ?? 0) > 0,
        undefined,
        { timeout: 30_000 },
      );
      await page.evaluate(() => document.fonts.ready);
      // The buttons join the text's row at a card width of about 450.
      const widths = [280, 320, 390, 430, 445, 448, 449, 450, 451, 455];
      for (let width = 470; width <= 900; width += 16) widths.push(width);
      const measured = await page.evaluate(
        (all) => all.map((width) => ({ width, rows: window.decisionActions!.measure(width) })),
        widths,
      );
      type Rect = DecisionActionsMeasure["room"];
      const overlaps = (a: Rect, b: Rect) =>
        Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 &&
        Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5;
      const within = (inner: Rect, outer: Rect) =>
        inner.left >= outer.left - 0.5 && inner.right <= outer.right + 0.5;
      const problems: string[] = [];
      for (const { width, rows } of measured) {
        expect(rows.length).toBeGreaterThanOrEqual(18);
        for (const { name, room, lead, buttons } of rows) {
          expect([name, buttons.length > 0]).toEqual([name, true]);
          expect([name, lead.length > 0]).toEqual([
            name,
            /lead|details|three|label|reason/.test(name),
          ]);
          const note = (what: string) => problems.push(`${name} at ${width}: ${what}`);
          for (const line of lead) if (!within(line, room)) note("text leaves the card");
          buttons.forEach((button, index) => {
            if (lead.some((line) => overlaps(line, button.box)))
              note(`"${button.label}" covers text`);
            if (buttons.slice(index + 1).some((other) => overlaps(button.box, other.box)))
              note(`"${button.label}" covers a button`);
            if (!within(button.box, room)) note(`"${button.label}" leaves the card`);
            if (button.text.some((line) => !within(line, button.box)))
              note(`"${button.label}" spills out of its button`);
          });
        }
      }
      expect(problems).toEqual([]);

      // Room is shared, not just separated: at a floating chat's width the
      // reason stays beside the buttons, and short rows keep to one line.
      const floating = measured.find(({ width }) => width === 662)!.rows;
      const beside = (name: string) => {
        const { lead, buttons } = floating.find((row) => row.name === name)!;
        return buttons.every(({ box }) =>
          lead.some((line) => line.right <= box.left && overlapsVertically(line, box)),
        );
      };
      const overlapsVertically = (a: Rect, b: Rect) => a.top < b.bottom && b.top < a.bottom;
      for (const name of [
        "review-reject-long-reason",
        "pair-reject-short-lead",
        "pair-reject-long-lead",
        "pair-both-details",
        "pair-both-long-lead",
      ])
        expect([name, beside(name)]).toEqual([name, true]);
    } finally {
      await page.close();
    }
  }, 60_000);

  test("a refusal's own reason reads as the card's text and keeps clear of Decline", async () => {
    const luminance = (rgb: readonly number[]) => {
      const [r, g, b] = rgb.map((value) => {
        const channel = value / 255;
        return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const contrast = (a: readonly number[], b: readonly number[]) => {
      const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y);
      return (high! + 0.05) / (low! + 0.05);
    };
    const names = ["review-reject-long-reason", "review-reject-reason-long-word"];
    const page = await browser.newPage({ viewport: { width: 760, height: 900 } });
    try {
      // A white host page, and a warm dark one whose cards are blended lighter.
      for (const host of ["#ffffff", "#2a2826"]) {
        await page.goto(`${baseUrl}/decision-actions.html?host=${encodeURIComponent(host)}`);
        await page.waitForFunction(
          () => (window.decisionActions?.measure(662).length ?? 0) > 0,
          undefined,
          { timeout: 30_000 },
        );
        await page.evaluate(() => document.fonts.ready);
        for (const name of names) {
          const { reason, body } = await page.evaluate(
            (shown) => window.decisionActions!.ink(shown),
            name,
          );
          expect([host, name, reason]).toEqual([host, name, body]);
          expect(contrast(reason.color, reason.ground)).toBeGreaterThanOrEqual(7);
        }
        for (const width of [358, 390, 480, 640, 662, 800]) {
          const rows = await page.evaluate((size) => window.decisionActions!.measure(size), width);
          for (const name of names) {
            const { lead, buttons } = rows.find((row) => row.name === name)!;
            const decline = buttons[0]!.box;
            const right = Math.max(...lead.map((line) => line.right));
            const bottom = Math.max(...lead.map((line) => line.bottom));
            // Beside the button, or above it on a narrow card.
            const gap = Math.max(decline.left - right, decline.top - bottom);
            expect([host, name, width, gap >= 7.5]).toEqual([host, name, width, true]);
          }
        }
      }
    } finally {
      await page.close();
    }
  }, 60_000);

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

  /** The darkest and lightest luminance in a region of the page, as painted. */
  async function ink(page: Page, clip: { x: number; y: number; width: number; height: number }) {
    const png = (await page.screenshot({ clip })).toString("base64");
    return page.evaluate(async (data) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0);
      const { data: pixels } = context.getImageData(0, 0, image.width, image.height);
      let min = 255;
      let max = 0;
      for (let index = 0; index < pixels.length; index += 4) {
        const value =
          0.2126 * pixels[index]! + 0.7152 * pixels[index + 1]! + 0.0722 * pixels[index + 2]!;
        min = Math.min(min, value);
        max = Math.max(max, value);
      }
      return { min, max };
    }, png);
  }

  /** What the card shows at the review's edges, as painted on screen. */
  async function edges(page: Page) {
    const metrics = (await page.evaluate(() => window.approvalRoom!.metrics()))!;
    const card = (await page.locator("article[data-og-tool-review]").boundingBox())!;
    // The gap between the title and the review holds nothing but the edge cue.
    const gap = { x: card.x + 2, y: metrics.title.bottom + 2, width: card.width - 4 };
    const above = await ink(page, { ...gap, height: Math.max(1, metrics.body.top - gap.y) });
    const cue = page.getByText("More below", { exact: true });
    const below =
      (await cue.count()) > 0 && (await cue.isVisible()) ? await cue.boundingBox() : null;
    return { metrics, lineAbove: above.max - above.min > 12, below };
  }

  test("a long review in a floating chat says what is below without fading it, and what is above once scrolled", async () => {
    // A host's floating chat: eleven fields, the third long and clamped.
    const { page, metrics } = await open(
      { width: 1440, height: 900 },
      "rows=11&longAt=3&frame=680x576&theme=light",
    );
    try {
      expect(metrics.body.scrollHeight).toBeGreaterThan(metrics.body.clientHeight + 100);
      expectInView(metrics);
      const top = await edges(page);
      expect(top.lineAbove).toBe(false);
      // More is below: the card says so between the review and its buttons,
      // over neither, and it is not a stop on the way to the decision.
      expect(top.below).not.toBeNull();
      expect(top.below!.y).toBeGreaterThanOrEqual(metrics.body.bottom - 0.5);
      for (const button of metrics.buttons)
        expect(top.below!.y + top.below!.height).toBeLessThanOrEqual(button.top + 0.5);
      expect(
        await page
          .getByText("More below", { exact: true })
          .evaluate((node) => node.closest("[tabindex], button, a, input") === null),
      ).toBe(true);

      // Nothing in the review fades at its edge: a control at the bottom edge
      // is painted as dark as the same control in the middle.
      const body = page.locator("[data-og-review-body]");
      const showAll = page.getByRole("button", { name: "Show all" });
      const place = async (offsetFromBottom: number) => {
        await body.evaluate((node, offset) => {
          const link = [...node.querySelectorAll("button")].find(
            (b) => b.textContent === "Show all",
          )!;
          const viewport = node.getBoundingClientRect();
          const target = link.getBoundingClientRect();
          node.scrollTop += Math.round(target.bottom - (viewport.bottom - offset));
        }, offsetFromBottom);
        await page.evaluate(
          () =>
            new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
        );
        const box = (await showAll.boundingBox())!;
        return ink(page, box);
      };
      const middle = await place(Math.round(metrics.body.height / 2));
      const edge = await place(2);
      expect(edge.min).toBeLessThanOrEqual(middle.min + 10);

      // Scrolled into the middle: both edges have more.
      const both = await edges(page);
      expect(both.lineAbove).toBe(true);
      expect(both.below).not.toBeNull();

      // At the end nothing is below; the cue's room stays, so nothing moves.
      await body.evaluate((node) => {
        node.scrollTop = node.scrollHeight;
      });
      await page.getByText("More below", { exact: true }).waitFor({ state: "hidden" });
      const end = await edges(page);
      expect(end.below).toBeNull();
      expect(end.lineAbove).toBe(true);
      expect(end.metrics.buttons.map((button) => button.top)).toEqual(
        metrics.buttons.map((button) => button.top),
      );
      expect(end.metrics.body.top).toBe(both.metrics.body.top);
      const last = (await page.locator("[data-og-review-field]").last().boundingBox())!;
      expect(last.y + last.height).toBeLessThanOrEqual(end.metrics.body.bottom + 1);
      expectInView(end.metrics);
    } finally {
      await page.close();
    }
  }, 60_000);

  test("an expanded review keeps its title gap and indicates which edges have more to read", async () => {
    const { page } = await open({ width: 390, height: 844 }, "rows=4&expand=1");
    try {
      const body = page.locator("[data-og-review-body]");
      // It fits: no cue at either edge.
      const fits = await edges(page);
      expect(fits.lineAbove).toBe(false);
      expect(fits.below).toBeNull();
      await page.getByRole("button", { name: "Show all" }).click();
      await page.waitForFunction(
        () => document.querySelector("[data-og-review-body]")?.getAttribute("tabindex") === "0",
      );
      const first = await edges(page);
      expect(first.lineAbove).toBe(false);
      expect(first.below).not.toBeNull();
      await body.evaluate((node) => {
        node.scrollTop = 20;
      });
      await page.waitForFunction(
        () => document.querySelector("[data-og-review-body]")!.scrollTop >= 20,
      );
      const middle = await edges(page);
      expect(middle.lineAbove).toBe(true);
      expect(middle.below).not.toBeNull();
      expect(middle.metrics.body.top - middle.metrics.title.bottom).toBeGreaterThanOrEqual(8);
      expectInView(middle.metrics);
      // Tab backwards from the expanded field: the review itself takes focus
      // and shows a ring inside the card.
      const ring = () =>
        body.evaluate((node) => {
          const frame = getComputedStyle(node.parentElement!);
          return [frame.outlineStyle, frame.outlineWidth, frame.outlineOffset];
        });
      await page.getByRole("button", { name: "Show less" }).press("Shift+Tab");
      expect(await body.evaluate((node) => node.matches(":focus-visible"))).toBe(true);
      expect(await ring()).toEqual(["solid", "2px", "-3px"]);
      await page.keyboard.press("End");
      await page.waitForFunction(() => {
        const node = document.querySelector<HTMLElement>("[data-og-review-body]")!;
        return node.scrollHeight - node.clientHeight - node.scrollTop <= 1;
      });
      await page.getByText("More below", { exact: true }).waitFor({ state: "hidden" });
      const end = await edges(page);
      expect(end.below).toBeNull();
      const last = (await page.locator("[data-og-review-field]").last().boundingBox())!;
      expect(last.y + last.height).toBeLessThanOrEqual(end.metrics.body.bottom + 1);
      expect(last.y).toBeGreaterThan(end.metrics.body.top);
      await page.keyboard.press("Tab");
      expect((await ring())[0]).toBe("none");
      expect(
        await page
          .getByRole("button", { name: "Show less" })
          .evaluate((node) => node.matches(":focus-visible")),
      ).toBe(true);
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        () => !document.querySelector("[data-og-review-body]")?.hasAttribute("tabindex"),
      );
      const collapsed = await edges(page);
      expect(collapsed.lineAbove).toBe(false);
      expect(collapsed.below).toBeNull();
      expectInView(collapsed.metrics);
    } finally {
      await page.close();
    }
  }, 60_000);

  test("a review that fits again without its cues drops them, after collapsing or a resize", async () => {
    // The cues take their room from the review. A review that fits only
    // without them must lose them again, or they keep it scrolling.
    const room = { width: 390, height: 688 };
    const { page, metrics: fresh } = await open(room, "rows=4&expand=1");
    try {
      const body = page.locator("[data-og-review-body]");
      const scrolls = (yes: boolean) =>
        page.waitForFunction(
          (want) =>
            document.querySelector("[data-og-review-body]")?.hasAttribute("tabindex") === want,
          yes,
          { timeout: 5_000 },
        );
      const frames = () =>
        page.evaluate(
          () =>
            new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
        );
      /** Attribute changes in the card while nothing happens: none once settled. */
      const churn = () =>
        page.evaluate(
          () =>
            new Promise<number>((resolve) => {
              let changes = 0;
              const observer = new MutationObserver((records) => {
                changes += records.length;
              });
              observer.observe(document.querySelector("article[data-og-tool-review]")!, {
                attributes: true,
                childList: true,
                subtree: true,
              });
              setTimeout(() => {
                observer.disconnect();
                resolve(changes);
              }, 400);
            }),
        );
      const expectFitsAsFresh = async () => {
        await frames();
        const state = await edges(page);
        expect(state.lineAbove).toBe(false);
        expect(state.below).toBeNull();
        expect(await page.locator("[data-og-review-edge]").count()).toBe(0);
        const [overflow, scrollTop] = await body.evaluate((node) => [
          node.scrollHeight - node.clientHeight,
          node.scrollTop,
        ]);
        expect(overflow).toBeLessThanOrEqual(1);
        expect(scrollTop).toBe(0);
        expect(Math.abs(state.metrics.body.height - fresh.body.height)).toBeLessThanOrEqual(0.5);
        expectInView(state.metrics);
        expect(await churn()).toBe(0);
      };

      // Fresh, it fits with less spare room than the cues would take.
      expect(fresh.body.scrollHeight).toBeLessThanOrEqual(fresh.body.clientHeight + 1);
      await page.getByRole("button", { name: "Show all" }).click();
      await scrolls(true);
      const expanded = await edges(page);
      expect(expanded.below).not.toBeNull();
      const cues = await page
        .locator("[data-og-review-edge]")
        .evaluateAll((nodes) =>
          nodes.reduce((sum, node) => sum + node.getBoundingClientRect().height, 0),
        );
      expect(fresh.timeline.height).toBeLessThan(cues);
      expect(await churn()).toBe(0);

      await page.getByRole("button", { name: "Show less" }).click();
      await scrolls(false);
      await expectFitsAsFresh();

      // A shorter window makes it scroll; back at full height it fits again.
      await page.setViewportSize({ width: room.width, height: room.height - 50 });
      await scrolls(true);
      const squeezed = await edges(page);
      expect(squeezed.below).not.toBeNull();
      expectInView(squeezed.metrics);
      expect(await churn()).toBe(0);
      await page.setViewportSize(room);
      await scrolls(false);
      await expectFitsAsFresh();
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
