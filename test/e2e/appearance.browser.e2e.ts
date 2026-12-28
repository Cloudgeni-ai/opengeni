import AxeBuilder from "@axe-core/playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { freePort } from "@opengeni/testing/compose";
import { startProcess, type StartedProcess } from "@opengeni/testing/process";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";

describe("Appearance in Chromium", () => {
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let web: StartedProcess;
  let baseUrl: string;

  beforeAll(async () => {
    const port = await freePort();
    baseUrl = `http://127.0.0.1:${port}`;
    web = await startProcess(
      [
        "bun",
        "run",
        "vite",
        "dev",
        ".",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--strictPort",
      ],
      {
        cwd: `${new URL("../..", import.meta.url).pathname}/apps/web`,
        ready: async () =>
          (
            await fetch(`${baseUrl}/test/appearance.html`, {
              signal: AbortSignal.timeout(2_000),
            }).catch(() => null)
          )?.ok === true,
        timeoutMs: 45_000,
      },
    );
    browser = await chromium.launch({ headless: true });
  }, 60_000);

  beforeEach(async () => {
    // Storage, media preferences and pages must not leak between test cases.
    context = await browser.newContext({ viewport: { width: 1120, height: 760 } });
    // Fail at the stalled operation, not at Bun's aggregate test deadline,
    // which kills the shared browser and cascades into unrelated cases.
    context.setDefaultTimeout(5_000);
    context.setDefaultNavigationTimeout(10_000);
    page = await context.newPage();
  }, 10_000);

  afterEach(async () => {
    await context?.close();
  }, 10_000);

  afterAll(async () => {
    await Promise.allSettled([browser?.close(), web?.stop()]);
  }, 30_000);

  async function openAppearance() {
    const trigger = page.getByRole("button", {
      name: "Example user",
      exact: true,
      includeHidden: true,
    });
    if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click();
    await page.getByRole("menuitem", { name: /^Appearance/ }).click();
    await page.getByRole("menuitem", { name: "Light", exact: true }).waitFor();
  }

  async function theme(value: string) {
    await page.waitForFunction(
      (expected) => document.documentElement.dataset.ogTheme === expected,
      value,
    );
    expect(await page.locator("html").evaluate((el) => el.classList.contains("dark"))).toBe(
      value === "dark",
    );
  }

  test("saved choices, live system changes, keyboard and cross-tab synchronization", async () => {
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto(`${baseUrl}/test/appearance.html`);
    await theme("light");
    await openAppearance();
    expect(
      await page
        .getByRole("menuitem", { name: "System", exact: true })
        .locator('[data-slot="dropdown-menu-check"] svg')
        .count(),
    ).toBe(1);
    await page.getByRole("menuitem", { name: "Dark", exact: true }).click();
    await theme("dark");
    await page.reload();
    await theme("dark");
    await page.emulateMedia({ colorScheme: "light" });
    await theme("dark");
    await openAppearance();
    await page.getByRole("menuitem", { name: "Light", exact: true }).focus();
    await page.keyboard.press("Enter");
    await theme("light");
    await openAppearance();
    await page.getByRole("menuitem", { name: "System", exact: true }).click();
    await page.emulateMedia({ colorScheme: "dark" });
    await theme("dark");
    await page.emulateMedia({ colorScheme: "light" });
    await theme("light");
    const other = await page.context().newPage();
    await other.goto(`${baseUrl}/test/appearance.html`);
    await other.evaluate(() => localStorage.setItem("opengeni.appearance", "dark"));
    await theme("dark");
    await other.evaluate(() => localStorage.clear());
    await theme("light");
    await other.close();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Show notification" }).click();
    expect(await page.locator("[data-sonner-toaster]").getAttribute("data-sonner-theme")).toBe(
      "light",
    );
  }, 30_000);

  for (const width of [1120, 390]) {
    for (const colorScheme of ["light", "dark"] as const) {
      test(`menu fits a ${width}px viewport in the ${colorScheme} palette`, async () => {
        const phone = width < 640;
        if (phone) {
          await context.close();
          context = await browser.newContext({
            viewport: { width, height: 760 },
            hasTouch: true,
            isMobile: true,
          });
          page = await context.newPage();
        }
        await page.emulateMedia({ colorScheme });
        await page.goto(`${baseUrl}/test/appearance.html`);
        const accessibility = await new AxeBuilder({ page })
          .withRules(["color-contrast"])
          .analyze();
        expect(accessibility.violations).toEqual([]);
        await openAppearance();
        const submenu = page.locator('[data-slot="dropdown-menu-sub-content"]');
        await submenu.evaluate(async (element) => {
          await Promise.all(element.getAnimations().map((animation) => animation.finished));
        });
        const box = (await submenu.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(width);
        const row = (await page
          .getByRole("menuitem", { name: "System", exact: true })
          .boundingBox())!;
        expect(row.height).toBeGreaterThanOrEqual(phone ? 44 : 32);
        await page.screenshot({ path: `/tmp/opengeni-appearance-${width}-${colorScheme}.png` });
      }, 15_000);
    }
  }
});
