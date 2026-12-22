import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { freePort } from "@opengeni/testing/compose";
import { startProcess, type StartedProcess } from "@opengeni/testing/process";
import { chromium, type Browser } from "playwright";

const repoRoot = new URL("../..", import.meta.url).pathname;

describe("composer connector account controls (local fixture)", () => {
  let browser: Browser;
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
        cwd: `${repoRoot}/apps/web`,
        env: { VITE_API_BASE_URL: "" },
        ready: async () =>
          (
            await fetch(`${baseUrl}/test/connector-menu.html`, {
              signal: AbortSignal.timeout(2_000),
            }).catch(() => null)
          )?.ok === true,
        timeoutMs: 45_000,
      },
    );
    browser = await chromium.launch({
      headless: true,
      ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
        ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
        : {}),
    });
  }, 60_000);
  afterAll(async () => {
    await Promise.allSettled([browser?.close(), web?.stop()]);
  }, 30_000);

  test.each([
    { width: 1280, hasTouch: false },
    { width: 390, hasTouch: true },
  ])(
    "connector controls load on demand and preserve Back while loading at $width px",
    async ({ width, hasTouch }) => {
      const page = await browser.newPage({
        viewport: { width, height: 900 },
        hasTouch,
        isMobile: hasTouch,
      });
      page.setDefaultTimeout(10_000);
      let release!: () => void;
      const moduleReady = new Promise<void>((resolve) => {
        release = resolve;
      });
      let moduleRequests = 0;
      await page.route(
        /\/src\/app\/components\/session-connectors-menu-body\.tsx(?:\?|$)/,
        async (route) => {
          moduleRequests++;
          await moduleReady;
          await route.continue();
        },
      );
      try {
        await page.goto(`${baseUrl}/test/connector-menu.html?customizing`);
        const trigger = page.getByRole("button", { name: "More composer actions" });
        await trigger.waitFor();
        expect(moduleRequests).toBe(0);
        await trigger.click();
        await page.getByRole("menuitem", { name: /Connectors/ }).click();
        const loading = page.getByRole("status", { name: "Loading connectors", exact: true });
        await loading.waitFor();
        // First-load placeholders preserve the row geometry and announce loading
        // without putting a loading sentence into the action menu.
        expect(await loading.locator(':scope > [aria-hidden="true"]').count()).toBe(4);
        expect(await loading.innerText()).toBe("");
        expect(moduleRequests).toBe(1);
        const menuHeight = async () => (await page.getByRole("menu").boundingBox())!.height;
        const loadingHeight = await menuHeight();
        await page.getByRole("menuitem", { name: "Back", exact: true }).click();
        await page.getByRole("menuitem", { name: /Connectors/ }).waitFor();
        release();
        await page.getByRole("menuitem", { name: /Connectors/ }).click();
        await page.getByRole("menuitem", { name: "Slack account settings" }).waitFor();
        expect(await loading.count()).toBe(0);
        await page.getByRole("menuitem", { name: "Use workspace defaults" }).waitFor();
        await page.getByRole("menuitem", { name: "Manage connectors" }).waitFor();
        // The menu opened at its final size.
        expect(await menuHeight()).toBe(loadingHeight);
      } finally {
        release();
        await page.close();
      }
    },
    45_000,
  );

  for (const viewport of [
    { width: 1280, height: 900 },
    { width: 390, height: 844 },
  ]) {
    test(`turning off a disconnected connector doesn't reconnect it at ${viewport.width}px`, async () => {
      const page = await browser.newPage({ viewport });
      page.setDefaultTimeout(10_000);
      page.setDefaultNavigationTimeout(15_000);
      try {
        await page.goto(`${baseUrl}/test/connector-menu.html`);
        await page.getByRole("button", { name: "More composer actions" }).click();
        await page.getByRole("menuitem", { name: /Connectors/ }).click();
        // Every row is a switch; there is no separate Customize switch.
        expect(
          await page.getByRole("menuitemcheckbox", { name: "Customize connectors" }).count(),
        ).toBe(0);
        const connector = page.getByRole("menuitemcheckbox", { name: "Linear", exact: true });
        const slack = page.getByRole("menuitemcheckbox", { name: "Slack", exact: true });
        const settings = page.getByRole("menuitem", { name: "Slack account settings" });
        // Both controls are read at one moment: the menu repositions itself
        // when its content changes height, and two separate reads can fall on
        // either side of that.
        await settings.waitFor();
        const measure = () =>
          slack.evaluate((toggle) => {
            const gear = toggle.parentElement!.querySelector(
              '[aria-label="Slack account settings"]',
            )!;
            const { x, y, width } = toggle.getBoundingClientRect();
            const box = gear.getBoundingClientRect();
            return { toggle: { x, y, width }, settings: { x: box.x, y: box.y } };
          });
        const before = await measure();
        // The account settings gear sits after the row's switch.
        expect(before.toggle.x + before.toggle.width).toBeLessThanOrEqual(before.settings.x);
        await slack.click();
        // Turning a connector off adds "Use workspace defaults" below the
        // list, and the menu opens upward, so the whole list may shift; the
        // row and its gear keep their size and place relative to each other.
        await page.getByRole("menuitem", { name: "Use workspace defaults" }).waitFor();
        const after = await measure();
        expect(after.settings.x).toBe(before.settings.x);
        expect(after.toggle.x).toBe(before.toggle.x);
        expect(after.toggle.width).toBe(before.toggle.width);
        expect(after.settings.y - after.toggle.y).toBe(before.settings.y - before.toggle.y);
        await slack.click();
        expect(await connector.getAttribute("aria-checked")).toBe("true");
        if (process.env.CONNECTOR_SCREENSHOT_DIR) {
          await page.screenshot({
            path: `${process.env.CONNECTOR_SCREENSHOT_DIR}/connector-unavailable-${viewport.width}.png`,
            animations: "disabled",
          });
        }
        await connector.focus();
        await page.keyboard.press("Space");
        await connector.waitFor({ state: "detached" });
        // Off, the row itself offers Reconnect; nothing reconnected.
        expect(await page.getByRole("menuitem", { name: "Reconnect Linear" }).count()).toBe(1);
        expect(await page.getByRole("status", { includeHidden: true }).textContent()).toBe(
          "Preview connections use sample data.",
        );
        expect(
          await page
            .getByRole("menuitemcheckbox", { name: "Slack", exact: true })
            .getAttribute("aria-checked"),
        ).toBe("true");
      } finally {
        await page.close();
      }
    }, 45_000);
    test(`multiple accounts can be narrowed with keyboard and pointer at ${viewport.width}px`, async () => {
      const page = await browser.newPage({ viewport });
      try {
        await page.goto(`${baseUrl}/test/connector-menu.html`);
        await page.getByRole("button", { name: "More composer actions" }).click();
        await page.getByRole("menuitem", { name: /Connectors/ }).click();
        await page.getByRole("menuitem", { name: "Slack account settings" }).click();
        const personal = page.getByRole("menuitemcheckbox", { name: "alex@example.com, Yours" });
        const workspace = page.getByRole("menuitemcheckbox", {
          name: "Support team, Shared",
        });
        expect(await personal.getAttribute("aria-checked")).toBe("true");
        expect(await workspace.getAttribute("aria-checked")).toBe("true");
        await personal.focus();
        await page.keyboard.press("Space");
        expect(await personal.getAttribute("aria-checked")).toBe("false");
        expect(await workspace.getAttribute("aria-checked")).toBe("true");
        await page.getByRole("menuitem", { name: "Back to connectors" }).click();
        await page.getByRole("menuitem", { name: "Slack account settings" }).click();
        expect(await personal.getAttribute("aria-checked")).toBe("false");
        await workspace.click();
        await page.getByText("No accounts selected.").waitFor();
        await personal.click();
        expect(await personal.getAttribute("aria-checked")).toBe("true");
        expect(await workspace.getAttribute("aria-checked")).toBe("false");
        if (process.env.CONNECTOR_SCREENSHOT_DIR) {
          await page.screenshot({
            path: `${process.env.CONNECTOR_SCREENSHOT_DIR}/connector-accounts-${viewport.width}.png`,
            animations: "disabled",
          });
        }
        const menu = await page.getByRole("menu").boundingBox();
        expect(menu!.x).toBeGreaterThanOrEqual(0);
        expect(menu!.x + menu!.width).toBeLessThanOrEqual(viewport.width);
        expect(await page.getByRole("menuitem", { name: "Connect another account" }).count()).toBe(
          0,
        );
        expect(await page.getByRole("menuitemcheckbox").count()).toBe(2);
        // No setup action replaces the removed footer in the account list: the
        // only plain menu item is Back.
        expect(await page.getByRole("menuitem").count()).toBe(1);
        expect(await page.getByRole("menuitem", { name: "Back to connectors" }).count()).toBe(1);
      } finally {
        await page.close();
      }
    }, 45_000);
  }
});
