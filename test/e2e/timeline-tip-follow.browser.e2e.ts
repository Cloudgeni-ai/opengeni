// Real-browser tip-follow convergence regression.
//
// The happy-dom shell tests store exact fractional scrollTop, so they cannot
// see the class of bug where the engine floors sub-device-pixel writes: the
// settle-phase camera slowed under 1px/frame, every write was discarded, and
// pinned follow parked 20-50px short of the tip forever (clipped under the
// SessionChrome dock, still inside the pin band — no Jump-to-latest). This
// suite drives the screenshot scenario end-to-end in Chromium: nested
// tool/late-layout growth inside a live step, an in-flow chrome dock shrinking
// the scroller mid-stream, then a pause — and asserts the camera lands on the
// exact tip.
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { freePort } from "@opengeni/testing/compose";
import { startProcess, type StartedProcess } from "@opengeni/testing/process";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";

const repoRoot = new URL("../..", import.meta.url).pathname;
const demoRoot = `${repoRoot}/packages/react/demo`;

function launchChromium(options: { ignoreDefaultArgs?: string[] } = {}): Promise<Browser> {
  const executablePath = [
    process.env.CHROMIUM_EXECUTABLE_PATH,
    "/opt/google/chrome/chrome",
    "/usr/local/bin/chromium",
  ].find((candidate): candidate is string => Boolean(candidate && existsSync(candidate)));
  return chromium.launch({
    ...options,
    ...(executablePath ? { executablePath } : {}),
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
}

async function waitForTip(page: Page): Promise<number> {
  // Two frames first: a change just made may not have moved the end yet.
  await nextPaint(page);
  await page.waitForFunction(
    () => window.tipFollowHarness!.metrics().distanceFromTip <= 1,
    undefined,
    { timeout: 8_000 },
  );
  return (await page.evaluate(() => window.tipFollowHarness!.metrics())).distanceFromTip;
}

async function nextPaint(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
}

async function pressScrollKeyAndWait(page: Page, key: "End" | "PageUp"): Promise<void> {
  const settled = page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const node = document.querySelector<HTMLElement>("[data-og-timeline-scroller]");
        if (!node) throw new Error("timeline scroller is unavailable");
        let finished = false;
        const finish = () => {
          if (finished) return;
          finished = true;
          resolve();
        };
        if ("onscrollend" in node) {
          node.addEventListener("scrollend", finish, { once: true });
        } else {
          let previous = node.scrollTop;
          let stableFrames = 0;
          const sample = () => {
            if (Math.abs(node.scrollTop - previous) < 0.5) {
              stableFrames += 1;
            } else {
              stableFrames = 0;
              previous = node.scrollTop;
            }
            if (stableFrames >= 3) finish();
            else requestAnimationFrame(sample);
          };
          requestAnimationFrame(sample);
        }
        setTimeout(finish, 2_000);
      }),
  );
  await page.keyboard.press(key);
  await settled;
}

type HarnessOptions = {
  viewport?: { width: number; height: number };
  deviceScaleFactor?: number;
  reducedMotion?: "no-preference" | "reduce";
  followOwnSend?: false | undefined;
  hasTouch?: boolean;
  /** Another browser than the shared one, which hides its scrollbars. */
  browser?: Browser;
};

const WIDE_PX = 1000;
const NARROW_PX = 390;
/** What happens in the chat while the reader does something. */
type Activity = "nothing" | "narrower" | "wider" | "answer";

/** An answer long enough to be a different height at another width. */
async function writeLongAnswer(page: Page, width: number): Promise<void> {
  await page.evaluate((px) => {
    document.querySelector<HTMLElement>("[data-tip-follow]")!.style.width = `${px}px`;
    window.tipFollowHarness!.appendStreamText(" This is what the answer says.".repeat(160));
  }, width);
  await waitForTip(page);
  // Let the camera's last scroll settle, so that each test starts at rest.
  await page.waitForTimeout(400);
}

/**
 * Changes the width a step at a time, as when a side panel slides open. It
 * writes the style and not the harness state: a React commit would bring the
 * reader back to the newest message by itself and hide a lost place.
 */
async function changeWidth(
  page: Page,
  to: number,
  options: { steps?: number; textWhileMoving?: boolean } = {},
): Promise<void> {
  await page.evaluate(
    async ({ target, steps, textWhileMoving }) => {
      const app = document.querySelector<HTMLElement>("[data-tip-follow]")!;
      const from = app.offsetWidth;
      for (let step = 1; step <= steps; step += 1) {
        await new Promise((resolve) => setTimeout(resolve, 16));
        app.style.width = `${from + ((target - from) * step) / steps}px`;
        if (textWhileMoving && step % 5 === 0) {
          window.tipFollowHarness!.appendStreamText(" More of the answer arrives.".repeat(6));
        }
      }
    },
    {
      target: to,
      steps: options.steps ?? 30,
      textWhileMoving: options.textWhileMoving ?? false,
    },
  );
}

/** Starts the activity and returns once it is under way. */
async function startActivity(page: Page, activity: Activity): Promise<{ done: Promise<void> }> {
  const done =
    activity === "nothing"
      ? Promise.resolve()
      : activity === "answer"
        ? page.evaluate(async () => {
            for (let step = 0; step < 60; step += 1) {
              window.tipFollowHarness!.appendStreamText(" More of the answer arrives.".repeat(4));
              await new Promise((resolve) => setTimeout(resolve, 30));
            }
          })
        : changeWidth(page, activity === "wider" ? WIDE_PX : NARROW_PX, { steps: 120 });
  await page.waitForTimeout(150);
  return { done };
}

/** Once a flick has stopped gliding and the browser's own easing is over. */
async function waitForStillness(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const node = window.tipFollowHarness!.scroller();
    let last = node.scrollTop;
    let still = performance.now();
    while (performance.now() - still < 400) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      if (node.scrollTop === last) continue;
      last = node.scrollTop;
      still = performance.now();
    }
  });
}

type PressScrollbar = { x: number; y: number };

/** Ways a person moves up, each through the browser's own input. */
const READER_MOVES: Record<
  "wheel" | "touch" | "keyboard" | "scrollbar",
  {
    before?: (page: Page) => Promise<PressScrollbar>;
    move: (page: Page, pressed: PressScrollbar | undefined) => Promise<void>;
  }
> = {
  wheel: {
    move: async (page) => {
      await page.locator("[data-og-timeline-scroller]").hover({ position: { x: 100, y: 200 } });
      await page.mouse.wheel(0, -500);
    },
  },
  keyboard: {
    move: async (page) => {
      await page.locator("[data-og-timeline-scroller]").focus();
      await page.keyboard.press("PageUp");
    },
  },
  touch: {
    move: async (page) => {
      const box = (await page.locator("[data-og-timeline-scroller]").boundingBox())!;
      const input = await page.context().newCDPSession(page);
      const x = box.x + 100;
      let y = box.y + 120;
      await input.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x, y }],
      });
      for (let step = 0; step < 15; step += 1) {
        y += 25;
        await input.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [{ x, y }],
        });
      }
      await input.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    },
  },
  scrollbar: {
    // Held before anything moves: the bar itself slides away with the width.
    before: async (page) => {
      const thumb = await page.evaluate(() => {
        const node = window.tipFollowHarness!.scroller();
        const box = node.getBoundingClientRect();
        const bar = node.offsetWidth - node.clientWidth;
        if (bar === 0) throw new Error("this browser hides its scrollbars");
        const length = (node.clientHeight * node.clientHeight) / node.scrollHeight;
        return { x: box.right - bar / 2, y: box.bottom - length / 2 };
      });
      await page.mouse.move(thumb.x, thumb.y);
      await page.mouse.down();
      return thumb;
    },
    move: async (page, pressed) => {
      for (let step = 1; step <= 12; step += 1) {
        await page.mouse.move(pressed!.x, pressed!.y - step * 10);
      }
      await nextPaint(page);
      await page.mouse.up();
    },
  },
};

describe("timeline tip-follow browser regression", () => {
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
    browser = await launchChromium();
  }, 60_000);

  afterAll(async () => {
    try {
      expect(browserErrors).toEqual([]);
    } finally {
      await Promise.allSettled([browser?.close(), web?.stop()]);
    }
  });

  async function openHarness(options: HarnessOptions = {}): Promise<{
    context: BrowserContext;
    page: Page;
  }> {
    const context = await (options.browser ?? browser).newContext({
      viewport: options.viewport ?? { width: 1280, height: 900 },
      deviceScaleFactor: options.deviceScaleFactor ?? 1,
      reducedMotion: options.reducedMotion ?? "no-preference",
      hasTouch: options.hasTouch ?? false,
    });
    const page = await context.newPage();
    page.on("pageerror", (error) => browserErrors.push(`pageerror: ${error.message}`));
    page.on("console", (message) => {
      if (message.type() !== "error") return;
      const location = message.location().url;
      if (location.endsWith("/favicon.ico")) return;
      browserErrors.push(`console: ${message.text()}`);
    });
    const query = options.followOwnSend === false ? "?followOwnSend=false" : "";
    await page.goto(`${baseUrl}/timeline-tip-follow-test.html${query}`);
    await page.waitForFunction(() => window.tipFollowHarness !== undefined);
    // First-paint park + reveal.
    await page.waitForTimeout(600);
    expect((await page.evaluate(() => window.tipFollowHarness!.metrics())).distanceFromTip).toBe(0);
    return { context, page };
  }

  for (const width of [390, 1280]) {
    test(`host own-send follow and manual jump work at ${width}px`, async () => {
      for (const followOwnSend of [undefined, false] as const) {
        const { context, page } = await openHarness({
          viewport: { width, height: 844 },
          followOwnSend,
        });
        try {
          await page.evaluate(
            (viewportWidth) =>
              window.tipFollowHarness!.setShellSize(Math.min(viewportWidth - 64, 900), 680),
            width,
          );
          await waitForTip(page);
          await page.locator("[data-og-timeline-scroller]").hover();
          await page.mouse.wheel(0, -480);
          await page.waitForFunction(
            () => window.tipFollowHarness!.metrics().distanceFromTip >= 300,
          );
          const before = await page.evaluate(() => window.tipFollowHarness!.metrics());

          await page.evaluate(() => window.tipFollowHarness!.send());
          await nextPaint(page);
          if (followOwnSend === false) {
            const after = await page.evaluate(() => window.tipFollowHarness!.metrics());
            expect(after.pinned).toBe(false);
            expect(Math.abs(after.scrollTop - before.scrollTop)).toBeLessThanOrEqual(1);
            await page.locator("[data-og-jump-to-latest]").click();
          }
          expect(await waitForTip(page)).toBeLessThanOrEqual(1);

          await page.evaluate(() => window.tipFollowHarness!.send());
          expect(await waitForTip(page)).toBeLessThanOrEqual(1);
        } finally {
          await context.close();
        }
      }
    }, 30_000);
  }

  test("streamed nested growth + mid-stream chrome dock + pause converges to the exact tip", async () => {
    const { context, page } = await openHarness();
    try {
      for (let beat = 0; beat < 40; beat += 1) {
        await page.evaluate(() => window.tipFollowHarness!.lateGrow(10));
        if (beat % 5 === 4) {
          await page.evaluate(() => window.tipFollowHarness!.appendToolRow());
        }
        if (beat === 20) {
          await page.evaluate(() => window.tipFollowHarness!.dockChrome(56));
        }
        await page.waitForTimeout(50);
      }
      expect(await waitForTip(page)).toBeLessThanOrEqual(1);
    } finally {
      await context.close();
    }
  }, 30_000);

  test("a single late-layout burst with a same-beat chrome dock still lands on the tip", async () => {
    const { context, page } = await openHarness();
    try {
      await page.evaluate(() => {
        window.tipFollowHarness!.lateGrow(300);
        window.tipFollowHarness!.dockChrome(56);
      });
      expect(await waitForTip(page)).toBeLessThanOrEqual(1);
    } finally {
      await context.close();
    }
  }, 30_000);

  test("pinned live growth is visible by the next paint instead of creating camera debt", async () => {
    const { context, page } = await openHarness();
    try {
      await page.evaluate(() => window.tipFollowHarness!.lateGrow(300));
      await nextPaint(page);
      expect((await page.evaluate(() => window.tipFollowHarness!.metrics())).distanceFromTip).toBe(
        0,
      );
    } finally {
      await context.close();
    }
  }, 30_000);

  test("content-shrink deadband is invariant to 3px and 6px animation cadences", async () => {
    const first = await openHarness();
    const second = await openHarness();
    const run = async (page: Page, steps: readonly number[]) => {
      await page.evaluate(() => window.tipFollowHarness!.lateGrow(120));
      expect(await waitForTip(page)).toBeLessThanOrEqual(1);
      const before = await page.evaluate(() => window.tipFollowHarness!.metrics());
      let maxDebt = 0;
      for (const step of steps) {
        await page.evaluate((amount) => window.tipFollowHarness!.lateGrow(-amount), step);
        await nextPaint(page);
        const metrics = await page.evaluate(() => window.tipFollowHarness!.metrics());
        maxDebt = Math.max(maxDebt, metrics.distanceFromTip);
      }
      return {
        before,
        after: await page.evaluate(() => window.tipFollowHarness!.metrics()),
        maxDebt,
      };
    };
    try {
      const fine = await run(
        first.page,
        Array.from({ length: 20 }, () => 3),
      );
      const coarse = await run(
        second.page,
        Array.from({ length: 10 }, () => 6),
      );
      for (const result of [fine, coarse]) {
        expect(result.after.scrollHeight).toBeCloseTo(result.before.scrollHeight - 60, 0);
        expect(result.after.scrollTop).toBeCloseTo(result.before.scrollTop - 60, 0);
        expect(result.after.distanceFromTip).toBeLessThanOrEqual(1);
        expect(result.maxDebt).toBeLessThanOrEqual(1);
      }
      expect(coarse.after.scrollTop).toBeCloseTo(fine.after.scrollTop, 0);
    } finally {
      await Promise.all([first.context.close(), second.context.close()]);
    }
  }, 30_000);

  test("wheel-up during the settle glide still unpins (echo counting stays honest)", async () => {
    const { context, page } = await openHarness();
    try {
      // Kick a settle glide, then wheel up mid-glide: the reader must win.
      await page.evaluate(() => window.tipFollowHarness!.lateGrow(200));
      await page.waitForTimeout(120);
      const scroller = page.locator("[data-tip-follow] [data-og-timeline-scroller]");
      await scroller.hover();
      await page.mouse.wheel(0, -240);
      await page.waitForTimeout(400);
      const metrics = await page.evaluate(() => window.tipFollowHarness!.metrics());
      expect(metrics.pinned).toBe(false);
      // Growth after leave must not yank the reader back to the tip.
      await page.evaluate(() => window.tipFollowHarness!.lateGrow(120));
      await page.waitForTimeout(400);
      const after = await page.evaluate(() => window.tipFollowHarness!.metrics());
      expect(after.scrollTop).toBeLessThanOrEqual(metrics.scrollTop + 1);
    } finally {
      await context.close();
    }
  }, 30_000);

  for (const scenario of [
    {
      name: "narrow mobile at DPR 3",
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 3,
      reducedMotion: "no-preference" as const,
      shell: { width: 326, height: 700 },
    },
    {
      name: "tablet with reduced motion",
      viewport: { width: 768, height: 1024 },
      deviceScaleFactor: 2,
      reducedMotion: "reduce" as const,
      shell: { width: 704, height: 820 },
    },
    {
      name: "desktop at fractional device scaling",
      viewport: { width: 1280, height: 900 },
      deviceScaleFactor: 1.25,
      reducedMotion: "no-preference" as const,
      shell: { width: 900, height: 680 },
    },
  ]) {
    test(`keeps pinned stream truth through responsive churn on ${scenario.name}`, async () => {
      const { context, page } = await openHarness(scenario);
      try {
        await page.evaluate((shell) => {
          window.tipFollowHarness!.setShellSize(shell.width, shell.height);
        }, scenario.shell);
        expect(await waitForTip(page)).toBeLessThanOrEqual(1);

        for (let beat = 0; beat < 24; beat += 1) {
          await page.evaluate((currentBeat) => {
            const harness = window.tipFollowHarness!;
            harness.appendStreamText(
              currentBeat % 4 === 0
                ? "\nA wrapped streaming line arrives with enough words to exercise responsive layout."
                : " token",
            );
            if (currentBeat % 3 === 0) harness.lateGrow(11);
            if (currentBeat % 6 === 5) harness.appendToolRow();
            if (currentBeat === 6) harness.setComposerHeight(148);
            if (currentBeat === 10) harness.dockChrome(58);
            if (currentBeat === 14) {
              harness.setShellSize(
                Math.max(300, Math.round(window.innerWidth * 0.68)),
                Math.max(520, Math.round(window.innerHeight * 0.72)),
              );
            }
            if (currentBeat === 19) harness.setShellSize(window.innerWidth - 64, 680);
          }, beat);
          await nextPaint(page);
          const metrics = await page.evaluate(() => window.tipFollowHarness!.metrics());
          expect(metrics.pinned).toBe(true);
          expect(metrics.distanceFromTip).toBeLessThanOrEqual(1);
        }

        expect(await waitForTip(page)).toBeLessThanOrEqual(1);
        const finalMetrics = await page.evaluate(() => window.tipFollowHarness!.metrics());
        expect(finalMetrics.horizontalOverflow).toBeLessThanOrEqual(1);
      } finally {
        await context.close();
      }
    }, 45_000);
  }

  test("keyboard leave, history prepend, late reflow, and End preserve reader ownership", async () => {
    const { context, page } = await openHarness();
    try {
      const scroller = page.locator("[data-og-timeline-scroller]");
      await scroller.focus();
      await pressScrollKeyAndWait(page, "PageUp");
      await page.waitForFunction(() => !window.tipFollowHarness!.metrics().pinned);
      const before = await page.evaluate(() => window.tipFollowHarness!.metrics());
      expect(before.scrollTop).toBeLessThan(before.maxScroll - 100);

      for (const operation of [
        "prepend",
        "grow-above",
        "append-tip",
        "late-grow-tip",
        "resize-shell",
      ] as const) {
        await page.evaluate((currentOperation) => {
          const harness = window.tipFollowHarness!;
          switch (currentOperation) {
            case "prepend":
              harness.prepend(8);
              break;
            case "grow-above":
              harness.growRowsAbove(29);
              break;
            case "append-tip":
              harness.appendStreamText(
                "\nLate content at the live tip must not yank an unpinned reader.",
              );
              break;
            case "late-grow-tip":
              harness.lateGrow(96);
              break;
            case "resize-shell":
              harness.setShellSize(760, 640);
          }
        }, operation);
        await nextPaint(page);
        const afterOperation = await page.evaluate(() => window.tipFollowHarness!.metrics());
        if (
          afterOperation.pinned ||
          afterOperation.visible.id !== before.visible.id ||
          Math.abs((afterOperation.visible.top ?? 0) - (before.visible.top ?? 0)) >= 1
        ) {
          throw new Error(
            `reader anchor changed after ${operation}: before=${JSON.stringify(before)} after=${JSON.stringify(afterOperation)}`,
          );
        }
      }

      await pressScrollKeyAndWait(page, "End");
      expect(await waitForTip(page)).toBeLessThanOrEqual(1);
      expect((await page.evaluate(() => window.tipFollowHarness!.metrics())).pinned).toBe(true);
    } finally {
      await context.close();
    }
  }, 30_000);

  test("coarse-pointer upward gesture unpins and later tip growth cannot yank the reader", async () => {
    const { context, page } = await openHarness({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 3,
    });
    try {
      await page.evaluate(() => {
        const node = document.querySelector<HTMLElement>("[data-og-timeline-scroller]");
        if (!node) throw new Error("timeline scroller is unavailable");
        node.dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            button: 0,
            isPrimary: true,
            pointerId: 1,
            pointerType: "touch",
          }),
        );
        node.scrollTop = Math.max(0, node.scrollTop - 320);
        node.dispatchEvent(
          new PointerEvent("pointermove", {
            bubbles: true,
            button: 0,
            isPrimary: true,
            pointerId: 1,
            pointerType: "touch",
          }),
        );
        node.dispatchEvent(
          new PointerEvent("pointerup", {
            bubbles: true,
            button: 0,
            isPrimary: true,
            pointerId: 1,
            pointerType: "touch",
          }),
        );
      });
      await page.waitForFunction(() => {
        const metrics = window.tipFollowHarness!.metrics();
        return !metrics.pinned && metrics.scrollTop < metrics.maxScroll - 100;
      });
      const before = await page.evaluate(() => window.tipFollowHarness!.metrics());

      await page.evaluate(() => {
        window.tipFollowHarness!.appendStreamText(
          "\nA coarse-pointer reader is still inspecting earlier content.",
        );
        window.tipFollowHarness!.lateGrow(180);
      });
      await nextPaint(page);
      const after = await page.evaluate(() => window.tipFollowHarness!.metrics());
      expect(after.pinned).toBe(false);
      expect(after.visible.id).toBe(before.visible.id);
      expect(after.visible.top).toBeCloseTo(before.visible.top ?? 0, 0);
    } finally {
      await context.close();
    }
  }, 30_000);

  test("cumulative one-pixel pointer scrolling leaves the tip", async () => {
    const { context, page } = await openHarness({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 3,
    });
    try {
      await page.evaluate(async () => {
        const node = document.querySelector<HTMLElement>("[data-og-timeline-scroller]");
        if (!node) throw new Error("timeline scroller is unavailable");
        node.dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            button: 0,
            isPrimary: true,
            pointerId: 2,
            pointerType: "touch",
          }),
        );
        for (let step = 0; step < 80; step += 1) {
          node.scrollTop = Math.max(0, node.scrollTop - 1);
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        }
        node.dispatchEvent(
          new PointerEvent("pointerup", {
            bubbles: true,
            button: 0,
            isPrimary: true,
            pointerId: 2,
            pointerType: "touch",
          }),
        );
      });
      await page.waitForFunction(() => !window.tipFollowHarness!.metrics().pinned);
      const before = await page.evaluate(() => window.tipFollowHarness!.metrics());
      expect(before.distanceFromTip).toBeGreaterThan(48);

      await page.evaluate(() => window.tipFollowHarness!.lateGrow(120));
      await nextPaint(page);
      const after = await page.evaluate(() => window.tipFollowHarness!.metrics());
      expect(after.pinned).toBe(false);
      expect(after.visible.id).toBe(before.visible.id);
      expect(after.visible.top).toBeCloseTo(before.visible.top ?? 0, 0);
    } finally {
      await context.close();
    }
  }, 30_000);

  test("a frozen page catches up to the exact tip after queued layout resumes", async () => {
    const { context, page } = await openHarness();
    const cdp = await context.newCDPSession(page);
    try {
      await page.evaluate(() => {
        setTimeout(() => {
          window.tipFollowHarness!.appendStreamText("\nbackground token wall");
          window.tipFollowHarness!.lateGrow(360);
        }, 100);
      });
      await cdp.send("Page.setWebLifecycleState", { state: "frozen" });
      await new Promise((resolve) => setTimeout(resolve, 250));
      await cdp.send("Page.setWebLifecycleState", { state: "active" });
      await page.waitForFunction(() => window.tipFollowHarness!.operations().length >= 2);
      expect(await waitForTip(page)).toBeLessThanOrEqual(1);
      const metrics = await page.evaluate(() => window.tipFollowHarness!.metrics());
      expect(metrics.pinned).toBe(true);
      expect(metrics.horizontalOverflow).toBeLessThanOrEqual(1);
    } finally {
      await cdp.detach().catch(() => {});
      await context.close();
    }
  }, 30_000);

  test("seeded mixed-operation stress keeps explicit reader and camera invariants", async () => {
    const { context, page } = await openHarness({
      viewport: { width: 1024, height: 768 },
      deviceScaleFactor: 2,
    });
    try {
      await page.evaluate(() => {
        const trace = { active: true, frames: [] as number[], longTasks: [] as number[] };
        window.tipFollowPerformanceTrace = trace;
        const sample = (timestamp: number) => {
          trace.frames.push(timestamp);
          if (trace.active) requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
        if (typeof PerformanceObserver !== "undefined") {
          const observer = new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) trace.longTasks.push(entry.duration);
          });
          try {
            observer.observe({ type: "longtask" });
          } catch {
            // Frame intervals remain the portable performance signal.
          }
        }
      });
      let seed = 0x51a7c0de;
      const next = () => {
        seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
        return seed / 0x1_0000_0000;
      };

      for (let step = 0; step < 60; step += 1) {
        const operation = Math.floor(next() * 6);
        const amount = 4 + Math.floor(next() * 24);
        await page.evaluate(
          ({ operation: currentOperation, amount: currentAmount, step: currentStep }) => {
            const harness = window.tipFollowHarness!;
            switch (currentOperation) {
              case 0:
                harness.appendStreamText(currentStep % 5 === 0 ? "\nseeded wrapped line" : " x");
                break;
              case 1:
                harness.lateGrow(currentAmount);
                break;
              case 2:
                harness.appendToolRow();
                break;
              case 3:
                harness.setComposerHeight(72 + currentAmount * 2);
                break;
              case 4:
                harness.dockChrome(36 + currentAmount);
                break;
              default:
                harness.setShellSize(620 + currentAmount * 6, 560 + currentAmount * 3);
            }
          },
          { operation, amount, step },
        );
        await nextPaint(page);
        const metrics = await page.evaluate(() => window.tipFollowHarness!.metrics());
        expect(metrics.pinned).toBe(true);
        if (metrics.distanceFromTip > 4) {
          const operations = await page.evaluate(() => window.tipFollowHarness!.operations());
          throw new Error(
            `seed 0x51a7c0de exceeded the viewport deadband at step ${step}: operation=${operation} amount=${amount} metrics=${JSON.stringify(metrics)} trace=${JSON.stringify(operations)}`,
          );
        }
        if (step % 10 === 9) {
          expect(await waitForTip(page)).toBeLessThanOrEqual(1);
        }
      }

      const operations = await page.evaluate(() => window.tipFollowHarness!.operations());
      expect(operations).toHaveLength(60);
      expect(await waitForTip(page)).toBeLessThanOrEqual(1);
      const performanceMetrics = await page.evaluate(() => {
        const trace = window.tipFollowPerformanceTrace!;
        trace.active = false;
        const intervals = trace.frames
          .slice(1)
          .map((timestamp, index) => timestamp - trace.frames[index]!)
          .sort((left, right) => left - right);
        return {
          frameCount: trace.frames.length,
          frameIntervalP95:
            intervals[Math.min(intervals.length - 1, Math.floor(intervals.length * 0.95))] ?? 0,
          longestTask: Math.max(0, ...trace.longTasks),
          ...window.tipFollowHarness!.metrics(),
        };
      });
      expect(performanceMetrics.frameCount).toBeGreaterThan(60);
      expect(performanceMetrics.frameIntervalP95).toBeLessThan(100);
      expect(performanceMetrics.longestTask).toBeLessThan(150);
      expect(performanceMetrics.renderedRows).toBeLessThan(100);
      expect(performanceMetrics.horizontalOverflow).toBeLessThanOrEqual(1);
    } finally {
      await context.close();
    }
  }, 60_000);

  async function openApprovalHarness(): Promise<{ context: BrowserContext; page: Page }> {
    const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
    const page = await context.newPage();
    page.on("pageerror", (error) => browserErrors.push(`pageerror: ${error.message}`));
    await page.goto(`${baseUrl}/approval-follow-test.html`);
    await page.waitForFunction(() => window.approvalFollowHarness !== undefined);
    await page.getByRole("button", { name: "Create draft" }).waitFor({ timeout: 10_000 });
    await page.waitForFunction(() => window.approvalFollowHarness!.metrics().distanceFromTip <= 1);
    return { context, page };
  }

  const approvalMetrics = (page: Page) =>
    page.evaluate(() => window.approvalFollowHarness!.metrics());

  test("answering queued approvals with a real mouse keeps each next card in view", async () => {
    const { context, page } = await openApprovalHarness();
    try {
      for (let round = 0; round < 4; round += 1) {
        const before = await approvalMetrics(page);
        expect(before.approveVisible).toBe(true);
        // A real press where the person sees the button: Chromium (and so the
        // Electron desktop app) focuses it on pointerdown.
        const box = (await page.getByRole("button", { name: "Create draft" }).boundingBox())!;
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        // The decision resolves, the next card mounts, then its review loads.
        await page
          .locator(`[data-approval-id="draft-${round + 1}"]`)
          .getByRole("button", { name: "Create draft" })
          .waitFor({ timeout: 5_000 });
        await page.waitForTimeout(400);
        const after = await approvalMetrics(page);
        expect(after.following).toBe(true);
        expect(after.distanceFromTip).toBeLessThanOrEqual(1);
        expect(after.approveVisible).toBe(true);
      }
    } finally {
      await context.close();
    }
  }, 60_000);

  test("approval, composer and content height changes keep a pinned reader at the bottom", async () => {
    const { context, page } = await openApprovalHarness();
    try {
      await page.evaluate(() => window.approvalFollowHarness!.setComposerHeight(220));
      await page.waitForTimeout(300);
      expect((await approvalMetrics(page)).distanceFromTip).toBeLessThanOrEqual(1);
      // Paging to another card swaps its height in place.
      await page.getByRole("button", { name: "Next action" }).click();
      await page.getByRole("button", { name: "Create draft" }).waitFor();
      await page.waitForTimeout(400);
      expect((await approvalMetrics(page)).distanceFromTip).toBeLessThanOrEqual(1);
      await page.evaluate(() => window.approvalFollowHarness!.setComposerHeight(112));
      await page.evaluate(() =>
        window.approvalFollowHarness!.appendAgentText(" Here is one more paragraph. ".repeat(20)),
      );
      await page.waitForTimeout(400);
      const metrics = await approvalMetrics(page);
      expect(metrics.following).toBe(true);
      expect(metrics.distanceFromTip).toBeLessThanOrEqual(1);
    } finally {
      await context.close();
    }
  }, 60_000);

  test("a reader who scrolled up is never pulled down by approvals or new content", async () => {
    const { context, page } = await openApprovalHarness();
    try {
      // Over the conversation, above the docked approval card.
      await page.mouse.move(550, 100);
      await page.mouse.wheel(0, -360);
      await page.waitForTimeout(400);
      const parked = await approvalMetrics(page);
      expect(parked.following).toBe(false);
      expect(parked.distanceFromTip).toBeGreaterThan(200);
      // A decision lands from elsewhere (another device), content streams and
      // the composer grows: the reader's place does not move.
      await page.evaluate(() =>
        [...document.querySelectorAll<HTMLButtonElement>("[data-approval-id] button")]
          .find((button) => button.textContent === "Create draft")
          ?.click(),
      );
      await page.locator('[data-approval-id="draft-1"]').waitFor({ state: "attached" });
      await page.evaluate(() =>
        window.approvalFollowHarness!.appendAgentText(" A later update. ".repeat(20)),
      );
      await page.evaluate(() => window.approvalFollowHarness!.setComposerHeight(180));
      await page.waitForTimeout(800);
      const after = await approvalMetrics(page);
      expect(after.following).toBe(false);
      expect(Math.abs(after.scrollTop - parked.scrollTop)).toBeLessThanOrEqual(1);
    } finally {
      await context.close();
    }
  }, 60_000);

  for (const [name, from, to] of [
    ["narrower", WIDE_PX, NARROW_PX],
    ["wider", NARROW_PX, WIDE_PX],
  ] as const) {
    test(`a chat that gets ${name} step by step stays at the newest message`, async () => {
      const { context, page } = await openHarness();
      try {
        await writeLongAnswer(page, from);
        await changeWidth(page, to);
        await waitForTip(page);
        expect((await page.evaluate(() => window.tipFollowHarness!.metrics())).pinned).toBe(true);

        await page.evaluate(() =>
          window.tipFollowHarness!.appendStreamText(" This came afterwards.".repeat(60)),
        );
        await waitForTip(page);
        expect((await page.evaluate(() => window.tipFollowHarness!.metrics())).pinned).toBe(true);
      } finally {
        await context.close();
      }
    }, 60_000);

    test(`text written while a chat gets ${name} is followed, and so is the text after`, async () => {
      const { context, page } = await openHarness();
      try {
        await writeLongAnswer(page, from);
        await changeWidth(page, to, { textWhileMoving: true });
        await waitForTip(page);
        await page.evaluate(() =>
          window.tipFollowHarness!.appendStreamText(" This came afterwards.".repeat(60)),
        );
        await waitForTip(page);
        expect((await page.evaluate(() => window.tipFollowHarness!.metrics())).pinned).toBe(true);
      } finally {
        await context.close();
      }
    }, 60_000);

    test(`someone reading further up keeps their place while the chat gets ${name}`, async () => {
      const { context, page } = await openHarness();
      try {
        await writeLongAnswer(page, from);
        await READER_MOVES.wheel.move(page, undefined);
        await page.waitForFunction(() => !window.tipFollowHarness!.metrics().pinned);
        // Up to the short messages above the long answer, clear of the top.
        await page.evaluate(() => {
          const node = window.tipFollowHarness!.scroller();
          const row = node.querySelector<HTMLElement>('[data-timeline-row="row-15"]')!;
          node.scrollTop += row.getBoundingClientRect().top - node.getBoundingClientRect().top;
        });
        await page.waitForTimeout(300);
        const before = await page.evaluate(() => window.tipFollowHarness!.metrics());
        expect(before.pinned).toBe(false);

        await changeWidth(page, to, { textWhileMoving: true });
        await page.waitForTimeout(400);
        const after = await page.evaluate(() => window.tipFollowHarness!.metrics());
        expect(after.pinned).toBe(false);
        expect(after.visible.id).toBe(before.visible.id);
        expect(after.visible.top).toBeCloseTo(before.visible.top ?? 0, 0);
      } finally {
        await context.close();
      }
    }, 60_000);
  }

  for (const [name, reader] of Object.entries(READER_MOVES)) {
    test(`someone who moves up by ${name} is left alone, whatever the chat is doing`, async () => {
      // Only the scrollbar needs a browser that shows it.
      const withScrollbars =
        name === "scrollbar"
          ? await launchChromium({ ignoreDefaultArgs: ["--hide-scrollbars"] })
          : undefined;
      try {
        for (const activity of ["nothing", "narrower", "wider", "answer"] as const) {
          const { context, page } = await openHarness({
            hasTouch: name === "touch",
            ...(withScrollbars ? { browser: withScrollbars } : {}),
          });
          try {
            await writeLongAnswer(page, activity === "wider" ? NARROW_PX : WIDE_PX);
            const pressed = await reader.before?.(page);
            const { done } = await startActivity(page, activity);
            await reader.move(page, pressed);
            await done;
            await waitForStillness(page);
            const left = await page.evaluate(() => window.tipFollowHarness!.metrics());
            expect({ activity, pinned: left.pinned }).toEqual({ activity, pinned: false });
            // In a much wider chat, all the text below them can come to fit. Then
            // they stand at the very end, where the browser itself keeps them.
            if (activity !== "wider") expect(left.distanceFromTip).toBeGreaterThan(100);

            await page.evaluate(() =>
              window.tipFollowHarness!.appendStreamText(" This came afterwards.".repeat(60)),
            );
            await page.waitForTimeout(300);
            const later = await page.evaluate(() => window.tipFollowHarness!.metrics());
            expect({ activity, pinned: later.pinned }).toEqual({ activity, pinned: false });
            if (left.distanceFromTip > 1) {
              expect({ activity, id: later.visible.id }).toEqual({ activity, id: left.visible.id });
              expect(later.visible.top).toBeCloseTo(left.visible.top ?? 0, 0);
            }
          } finally {
            await context.close();
          }
        }
      } finally {
        await withScrollbars?.close();
      }
    }, 120_000);
  }
});

declare global {
  interface Window {
    tipFollowPerformanceTrace?: {
      active: boolean;
      frames: number[];
      longTasks: number[];
    };
  }
}
