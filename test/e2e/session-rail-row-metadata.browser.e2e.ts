import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { freePort } from "@opengeni/testing/compose";
import { startProcess, type StartedProcess } from "@opengeni/testing/process";
import { chromium, type Browser, type Page } from "playwright";

const longTitle =
  "Now I am testing your workspace rail and this title should use every available pixel";

describe("Session rail row metadata in Chromium", () => {
  let browser: Browser;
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
            await fetch(`${baseUrl}/test/session-rail-row-metadata.html`, {
              signal: AbortSignal.timeout(2_000),
            }).catch(() => null)
          )?.ok === true,
        timeoutMs: 45_000,
      },
    );
    browser = await chromium.launch({ headless: true });
    page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(`${baseUrl}/test/session-rail-row-metadata.html`, { waitUntil: "networkidle" });
    expect(pageErrors).toEqual([]);
  }, 60_000);

  afterAll(async () => {
    await Promise.allSettled([browser?.close(), web?.stop()]);
  }, 30_000);

  test("offers compact status, independent sorting, grouping and empty groups by keyboard", async () => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByRole("button", { name: "Session view", exact: true }).click();
    const menu = page.getByRole("menu").first();
    const text = await menu.innerText();
    expect(text.indexOf("Status")).toBeLessThan(text.indexOf("Group by"));
    expect(text.indexOf("Group by")).toBeLessThan(text.indexOf("Sort by"));
    expect(text).toContain("Last activity");
    expect(text).not.toContain("Sort order is fixed.");
    expect(await page.getByRole("menuitemradio").count()).toBe(0);
    await page.getByRole("menuitem", { name: /Group by/ }).focus();
    await page.keyboard.press("ArrowRight");
    await page.getByRole("menuitemradio", { name: "Created date", exact: true }).click();
    await page.getByRole("button", { name: "Session view", exact: true }).click();
    expect(await menu.innerText()).toContain("Created date");
    expect(await menu.innerText()).toContain("Last activity");
    await page.getByRole("menuitem", { name: /Sort by/ }).focus();
    await page.keyboard.press("ArrowRight");
    await page.getByRole("menuitemradio", { name: "Name", exact: true }).click();
    await page.getByRole("button", { name: "Session view", exact: true }).click();
    expect(await menu.innerText()).toContain("Name");
    await page.getByRole("menuitem", { name: /Group by/ }).focus();
    await page.keyboard.press("ArrowRight");
    await page.getByRole("menuitemradio", { name: "None", exact: true }).click();
    await page.getByRole("button", { name: "Session view", exact: true }).click();
    expect(
      await page
        .getByRole("menuitemcheckbox", { name: "Show empty groups" })
        .getAttribute("aria-disabled"),
    ).toBe("true");
    expect(await menu.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({
      path: "test-results/compact-session-menu-desktop.png",
      fullPage: true,
    });
    expect(await Bun.file("test-results/compact-session-menu-desktop.png").exists()).toBe(true);
    await page.keyboard.press("Escape");
    // Radix restores trigger focus after the menu's close lifecycle completes.
    await page
      .getByRole("button", { name: "Session view", exact: true })
      .and(page.locator(":focus"))
      .waitFor();
  });

  // One test per width: each reloads the whole dev-server fixture (about a
  // thousand modules), which is most of a test's default time limit.
  for (const width of [1280, 390]) {
    test(`shows scheduled work and overdue rechecks, then clears waiting on completion at ${width}px`, async () => {
      const preview = page.getByTestId("wait-preview");
      await page.setViewportSize({ width, height: 850 });
      await page.reload({ waitUntil: "networkidle" });
      const waitChip = preview.getByTestId("session-chrome-wait");
      expect(await waitChip.getAttribute("aria-label")).toContain("Checks again at");
      expect(await preview.locator("header").innerText()).not.toContain("recheck");
      // The wait chip above the composer says it; the calm header shows no status.
      expect(await preview.locator("header [data-session-wait-badge]").count()).toBe(0);
      expect(await waitChip.count()).toBe(1);
      const row = page.getByTestId("waiting-row");
      expect(await row.locator("[data-session-row-state]").count()).toBe(0);
      expect((await row.boundingBox())?.height).toBe(32);
      expect(await row.locator(".animate-og-tw-spin").count()).toBe(1);
      expect(await row.locator(".sr-only").textContent()).toContain("Waiting · ");
      expect(await preview.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      await page.screenshot({ path: `/tmp/opengeni-wait-status-${width}.png`, fullPage: true });
      await page.getByRole("button", { name: "Recheck due", exact: true }).click();
      await page.waitForFunction(() =>
        document
          .querySelector('[data-testid="wait-preview"]')
          ?.textContent?.includes("Recheck due · waiting to resume"),
      );
      expect(await row.locator("[data-session-row-state]").count()).toBe(0);
      expect((await row.boundingBox())?.height).toBe(32);
      expect(await row.locator(".animate-og-tw-spin").count()).toBe(1);
      expect(await row.locator(".sr-only").textContent()).toContain("Recheck due");
      await page.getByRole("button", { name: "Complete work", exact: true }).click();
      expect(await preview.innerText()).not.toContain("Waiting ·");
      expect(await preview.innerText()).not.toContain("Checks again at");
      expect(await waitChip.count()).toBe(0);
      expect(await preview.locator("[data-session-wait-badge]").count()).toBe(0);
      expect((await row.boundingBox())?.height).toBe(32);
      expect(await row.locator(".animate-og-tw-spin").count()).toBe(0);
      await page.setViewportSize({ width: 1280, height: 800 });
    });
  }

  test("keeps compact-menu choices reachable on a coarse touch pointer", async () => {
    const touchPage = await browser.newPage({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    try {
      await touchPage.goto(`${baseUrl}/test/session-rail-row-metadata.html`, {
        waitUntil: "networkidle",
      });
      await touchPage.getByRole("button", { name: "Session view", exact: true }).tap();
      const status = touchPage.getByRole("menuitem", { name: /^Status/ });
      expect((await status.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await status.tap();
      const archived = touchPage.getByRole("menuitemradio", { name: "Archived", exact: true });
      expect((await archived.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await archived.tap();
      await touchPage.getByRole("button", { name: "Session view", exact: true }).tap();
      expect(await touchPage.getByRole("menuitem", { name: /^Status/ }).innerText()).toContain(
        "Archived",
      );
      await touchPage.screenshot({
        path: "test-results/compact-session-menu-touch.png",
        fullPage: true,
      });
      expect(await Bun.file("test-results/compact-session-menu-touch.png").exists()).toBe(true);
    } finally {
      await touchPage.close();
    }
  });

  test("contains every production-width row and ends title fades before metadata", async () => {
    const rail = page.getByTestId("production-session-rail");
    expect((await rail.boundingBox())?.width).toBe(244);
    expect(await rail.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);

    for (const id of [
      "time-only",
      "status-time",
      "schedule-date",
      "no-metadata",
      "selected-child",
      "unselected-child",
    ]) {
      const row = page.locator(`[data-row-case="${id}"]`);
      const link = row.locator("a");
      expect(await row.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
        true,
      );
      expect(await link.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
        true,
      );
      expect(await link.getAttribute("aria-label")).toContain(
        "Now I am testing your workspace rail",
      );

      const metadata = row.locator("[data-session-row-metadata]");
      if ((await metadata.count()) === 0) continue;
      const titleBox = await row.locator("[data-session-row-title]").boundingBox();
      const metadataBox = await metadata.boundingBox();
      expect(titleBox).not.toBeNull();
      expect(metadataBox).not.toBeNull();
      // The fade stays inside the title column with a clear 4px gap before
      // the first metadata slot; no title text paints beneath icons.
      expect(titleBox!.x + titleBox!.width).toBeCloseTo(metadataBox!.x - 4, 0);
      const style = await row.locator("[data-session-row-title]").evaluate((element) => {
        const computed = getComputedStyle(element);
        return { mask: computed.maskImage, overflow: computed.textOverflow };
      });
      expect(style.mask).toContain("linear-gradient");
      expect(style.overflow).toBe("clip");
    }
  });

  test("uses extra title width when metadata shrinks beyond the minimum action slots", async () => {
    const width = async (id: string) =>
      (await page.locator(`[data-row-case="${id}"] [data-session-row-title]`).boundingBox())!.width;

    expect(await width("time-only")).toBeGreaterThan(await width("status-time"));
    expect(await width("no-metadata")).toBe(await width("time-only"));
    expect(await width("unselected-child")).toBeLessThan(await width("selected-child"));
    expect(await page.locator('[data-row-case="selected-child"]').getAttribute("class")).toContain(
      "bg-surface-3",
    );
  });

  test("opens useful session context promptly without a delayed native tooltip", async () => {
    const row = page.locator('[data-row-case="time-only"]');
    const link = row.locator("a");
    expect(await row.getAttribute("title")).toBeNull();
    expect(await link.getAttribute("title")).toBeNull();
    expect(await row.locator("[data-creator-monogram]").getAttribute("title")).toBeNull();

    const hoveredAt = Date.now();
    await link.hover();
    const hoverCard = page.locator('[data-slot="hover-card-content"]');
    await hoverCard.waitFor({ state: "visible", timeout: 600 });
    expect(Date.now() - hoveredAt).toBeLessThan(600);

    const text = await hoverCard.innerText();
    expect(text).toContain(longTitle);
    expect(text).toContain("Example Owner");
    expect(text).toContain("Created");
    expect(text).toContain("Updated");
    expect(text).toContain("3 sub-agents");
    expect(text).toContain("Done");
    expect(text).not.toContain("Read");

    const rowBox = await row.boundingBox();
    const cardBox = await hoverCard.boundingBox();
    expect(rowBox).not.toBeNull();
    expect(cardBox).not.toBeNull();
    expect(cardBox!.x).toBeGreaterThan(rowBox!.x + rowBox!.width);
    expect(cardBox!.x + cardBox!.width).toBeLessThanOrEqual(1280);
  });

  test("contains long hover titles, creator names, and age within the card", async () => {
    await page.mouse.move(1000, 700);
    await page.locator('[data-row-case="overflow"] a').hover();
    const card = page.locator('[data-slot="hover-card-content"]');
    await card.waitFor({ state: "visible" });
    await card.getByText("Long_unbroken_session_title_".repeat(8), { exact: true }).waitFor();
    expect(await card.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    const cardBox = (await card.boundingBox())!;
    const contents = card.locator("[data-session-row-hover-details], p, [aria-label], span");
    for (const element of await contents.all()) {
      const box = (await element.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(cardBox.x);
      expect(box.x + box.width).toBeLessThanOrEqual(cardBox.x + cardBox.width);
    }
    expect(await card.locator("p").first().innerText()).toBe(
      "Long_unbroken_session_title_".repeat(8),
    );
    await page.screenshot({ path: "/tmp/opengeni-session-hover-overflow.png", fullPage: true });
  });

  test("swaps only trailing slots without moving titles or remaining metadata", async () => {
    for (const id of [
      "time-only",
      "status-time",
      "schedule-date",
      "no-metadata",
      "selected-child",
      "unselected-child",
    ]) {
      const row = page.locator(`[data-row-case="${id}"]`);
      await page.locator("main").click({ position: { x: 900, y: 600 } });
      const titleBefore = await row.locator("[data-session-row-title]").boundingBox();
      const slots = row.locator("[data-session-row-slot]");
      const before = await Promise.all((await slots.all()).map((slot) => slot.boundingBox()));
      const actionCount = await row.locator("[data-session-quick-actions] button").count();
      for (const interaction of ["hover", "focus"] as const) {
        await page.mouse.move(1000, 700);
        if (interaction === "hover") await row.hover();
        else await row.getByRole("button", { name: "Pin session", exact: true }).focus();
        await page.waitForFunction((rowId) => {
          const actions = document.querySelector(
            `[data-row-case="${rowId}"] [data-session-quick-actions]`,
          );
          return actions instanceof HTMLElement && getComputedStyle(actions).opacity === "1";
        }, id);
        const actions = (await row.locator("[data-session-quick-actions]").boundingBox())!;
        const rowBox = (await row.boundingBox())!;
        expect(actions.width).toBeGreaterThan(0);
        expect(await row.locator("[data-session-row-title]").boundingBox()).toEqual(titleBefore);
        for (let index = 0; index < before.length; index++) {
          const slot = slots.nth(index);
          expect(await slot.boundingBox()).toEqual(before[index]);
          expect(await slot.evaluate((element) => getComputedStyle(element).visibility)).toBe(
            index >= before.length - actionCount ? "hidden" : "visible",
          );
          if (index < before.length - actionCount) {
            expect(before[index]!.x + before[index]!.width).toBeLessThanOrEqual(actions.x);
          }
        }
        expect(actions.x + actions.width).toBeLessThanOrEqual(rowBox.x + rowBox.width);
        await page.locator("main").click({ position: { x: 900, y: 600 } });
      }
    }
  });

  test("reveals direct pin and archive controls on hover and keyboard focus", async () => {
    const row = page.locator('[data-row-case="time-only"]');
    const link = row.locator("a");
    const quickActions = row.locator('[data-session-quick-actions="quick-actions"]');

    await page.mouse.move(1000, 700);
    await page.waitForFunction(() => {
      const actions = document.querySelector('[data-session-quick-actions="quick-actions"]');
      return actions instanceof HTMLElement && getComputedStyle(actions).opacity === "0";
    });
    expect(await quickActions.evaluate((element) => getComputedStyle(element).opacity)).toBe("0");

    await link.hover();
    await page.waitForFunction(() => {
      const actions = document.querySelector('[data-session-quick-actions="quick-actions"]');
      return actions instanceof HTMLElement && getComputedStyle(actions).opacity === "1";
    });
    await row.getByRole("button", { name: "Pin session", exact: true }).waitFor();
    await row.getByRole("button", { name: "Archive session", exact: true }).waitFor();
    await page.screenshot({
      path: "/tmp/opengeni-session-row-quick-actions.png",
      fullPage: true,
    });

    await page.mouse.move(1000, 700);
    await page.waitForFunction(() => {
      const actions = document.querySelector('[data-session-quick-actions="quick-actions"]');
      return actions instanceof HTMLElement && getComputedStyle(actions).opacity === "0";
    });
    const pinButton = row.getByRole("button", { name: "Pin session", exact: true });
    await pinButton.focus();
    await page.waitForFunction(() => {
      const actions = document.querySelector('[data-session-quick-actions="quick-actions"]');
      return actions instanceof HTMLElement && getComputedStyle(actions).opacity === "1";
    });
    await pinButton.press("Enter");
    await row.getByRole("button", { name: "Unpin session", exact: true }).waitFor();
    const titleBefore = await row.locator("[data-session-row-title]").boundingBox();
    await row.getByRole("button", { name: "Archive session", exact: true }).click();
    // An archived chat has no row actions: there is no Restore, and it cannot be pinned.
    await row.getByRole("button", { name: "Archive session", exact: true }).waitFor({
      state: "detached",
    });
    expect(await row.getByRole("button", { name: /Pin session/ }).count()).toBe(0);
    expect(await row.getByRole("button", { name: /Restore/ }).count()).toBe(0);
    await page.locator("main").click({ position: { x: 900, y: 600 } });
    expect(await row.locator("[data-session-row-title]").boundingBox()).toEqual(titleBefore);
  });

  test("coarse pointers retain metadata instead of showing desktop quick actions", async () => {
    const touch = await browser.newContext({
      hasTouch: true,
      viewport: { width: 1280, height: 800 },
    });
    try {
      const touchPage = await touch.newPage();
      await touchPage.goto(`${baseUrl}/test/session-rail-row-metadata.html`, {
        waitUntil: "networkidle",
      });
      const row = touchPage.locator('[data-row-case="status-time"]');
      await row.locator("a").focus();
      expect(await row.locator("[data-session-quick-actions]").isVisible()).toBe(false);
      for (const slot of await row.locator("[data-session-row-slot]").all()) {
        expect(await slot.evaluate((element) => getComputedStyle(element).visibility)).toBe(
          "visible",
        );
      }
    } finally {
      await touch.close();
    }
  });
});
